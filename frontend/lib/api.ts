// Every request goes to same-origin /api/*: the Vite dev server proxies it to the backend, and in production the backend
// serves the page and the API. The backend proxies /api/eneo/* to Eneo with the module's service key and, in Eneo SSO
// mode, the short-lived module-user token from its HttpOnly session.

import { loginState } from "./login-state";
import { limitedToModule } from "./upload-limit";
import { onlineStatus } from "./online-status";
import {
  extensionForAudioMime,
  resolveRuntimeUploadIdleTimeoutMs,
  resolveRuntimeUploadInitialTimeoutMs,
  resolveRuntimeUploadResponseTimeoutMs,
} from "./upload";
import type { NamedBlob } from "./zip";

export type Json = Record<string, unknown>;

/** How long a request waits for the module's answer. The module's own wait for Eneo is 60 s, so this ends only what it never answers. */
export const REQUEST_TIMEOUT_MS = 90_000;

export class ApiError extends Error {
  status: number;
  code?: string;
  body: unknown;
  /** How long the answer asked to wait before trying again (its Retry-After, in seconds), when it said. */
  retryAfterMs?: number;

  constructor(status: number, message: string, body: unknown, code?: string) {
    super(message);
    this.status = status;
    this.body = body;
    this.code = code;
  }
}

/**
 * The error an answer stands for. Eneo answers `{ code, detail }`; the module's own proxy answers
 * `{ error: "upstream_unreachable", detail }`. Both name their `code`.
 */
function apiErrorFrom(status: number, text: string, retryAfter: string | null): ApiError {
  let body: unknown = text || null;
  let code: string | undefined;
  let detail: string | undefined;
  try {
    body = text ? JSON.parse(text) : null;
    if (body && typeof body === "object") {
      let b = body as Record<string, unknown>;
      // The module's own refusal that carries Eneo's answer (a file's signed address) nests it under `detail`: Eneo's
      // answer is read there. FastAPI's 422 list and an answer with a code of its own stay as they are.
      if (typeof b.code !== "string" && typeof b.error !== "string" && b.detail && typeof b.detail === "object" && !Array.isArray(b.detail)) {
        body = b = b.detail as Record<string, unknown>;
      }
      if (typeof b.code === "string") code = b.code;
      else if (typeof b.error === "string") code = b.error;
      if (typeof b.detail === "string") detail = b.detail;
      else if (typeof b.message === "string") detail = b.message;
    }
  } catch {
    // Not JSON: the body stays its text.
  }
  const error = new ApiError(status, detail || code || `HTTP ${status}`, body, code);
  // The module says seconds; a date (which it never sends) is left out, and the caller's own pace applies.
  if (retryAfter && /^\d{1,6}$/.test(retryAfter.trim())) error.retryAfterMs = Number(retryAfter.trim()) * 1_000;
  return error;
}

async function parseError(res: Response): Promise<ApiError> {
  return apiErrorFrom(res.status, await res.text().catch(() => ""), res.headers.get("Retry-After"));
}

/** Safe to send twice: a read, or a request Eneo answers once per Idempotency-Key. */
function replayable(init: RequestInit): boolean {
  const method = (init.method ?? "GET").toUpperCase();
  return method === "GET" || method === "HEAD" || new Headers(init.headers).has("Idempotency-Key");
}

/** What a request our login's end refused says; the same whether the backend or the page refused it. */
const sessionEnded = () => new ApiError(401, "Session expired", { detail: "Session expired" });

/**
 * A browser has one cookie for every tab: another person's login in one tab puts their session under this page.
 * The page names the user it was opened for, and the module answers 409 user_changed to a request for another.
 */
function expectedUserHeader(): Record<string, string> {
  const user = loginState.expectedUser;
  return user ? { "X-Expected-User": user } : {};
}

function isUserChanged(error: ApiError): boolean {
  return error.status === 409 && (error.body as { detail?: unknown } | null)?.detail === "user_changed";
}

const requestTimedOut = () =>
  new ApiError(408, "Det tog för lång tid att få svar. Försök igen.", null, "request_timed_out");

/**
 * fetch, ended when no answer has begun within REQUEST_TIMEOUT_MS (the module accepted the request and went quiet): a
 * wait that would never end is a timeout the page can say and try again. The page's own signal still aborts it, its
 * body included, until `unlink` (once the body is read): a signal one request keeps for many collects no listeners.
 */
async function fetchWithin(path: string, init: RequestInit): Promise<{ res: Response; unlink: () => void }> {
  const limit = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    limit.abort();
  }, REQUEST_TIMEOUT_MS);
  const cancel = () => limit.abort();
  const unlink = () => init.signal?.removeEventListener("abort", cancel);
  if (init.signal?.aborted) cancel();
  else init.signal?.addEventListener("abort", cancel, { once: true });
  try {
    return { res: await fetch(path, { ...init, signal: limit.signal }), unlink };
  } catch (error) {
    unlink();
    throw timedOut ? requestTimedOut() : error;
  } finally {
    clearTimeout(timer);
  }
}

async function request<T>(
  path: string,
  init: RequestInit = {},
  again = false,
  read: (response: Response) => Promise<T> = readResponse<T>,
): Promise<T> {
  // Signed out, or someone else signed in here: nothing leaves the page until its own user is back.
  if (loginState.signedOut && !path.startsWith("/api/auth/")) {
    if (replayable(init) && (await loginState.whenRenewed(init.signal))) return request<T>(path, init, again, read);
    throw sessionEnded();
  }
  // Asked as it goes out: a late answer about an older login never changes the login (loginState.ask), and one that
  // left before the network went never brings the network back (onlineStatus.sending).
  const question = loginState.ask();
  const sent = onlineStatus.sending();
  let res: Response;
  let unlink: () => void;
  try {
    ({ res, unlink } = await fetchWithin(path, {
      ...init,
      credentials: "include",
      headers: {
        Accept: "application/json",
        ...(init.body && !(init.body instanceof FormData)
          ? { "Content-Type": "application/json" }
          : {}),
        ...(path.startsWith("/api/eneo/") || path.startsWith("/api/uploads/") ? expectedUserHeader() : {}),
        ...init.headers,
      },
    }));
  } catch (error) {
    // fetch rejects with a TypeError when the network is down (not on abort).
    if (error instanceof TypeError) onlineStatus.reportNetworkFailure();
    throw error;
  }
  onlineStatus.reportReachable(sent);

  // The page's abort ends the body's read too, and is said as the abort it is, not as the answer's error (readResponse
  // and parseError would make it one). Unlinked before anything waits, so a replay links afresh.
  let error: ApiError;
  try {
    if (res.ok) return await read(res);
    error = await parseError(res);
  } catch (failure) {
    throw init.signal?.aborted ? init.signal.reason : failure;
  } finally {
    unlink();
  }
  if (init.signal?.aborted) throw init.signal.reason;
  // Only the backend's own mark says OUR login ended (X-Auth-Required: session); Eneo's 401 (a wrong API key,
  // say) is an error to show. The page stays, and asks for a new login in place (loginState): a request that
  // is safe to send twice waits for it and goes again.
  if (res.status === 401 && res.headers.get("X-Auth-Required") === "session" && !path.startsWith("/api/auth/")) {
    loginState.ended(question);
    if (!again && replayable(init) && (await loginState.whenRenewed(init.signal))) {
      return request<T>(path, init, true, read);
    }
  } else if (isUserChanged(error)) {
    // The session is another person's. Never sent again by this page, whoever signs in next: it fails as a
    // session end, and the user decides.
    loginState.userChanged(question);
    throw sessionEnded();
  }
  throw error;
}

async function readResponse<T>(res: Response): Promise<T> {
  if (res.status === 204) return undefined as T;

  const ctype = res.headers.get("content-type") || "";
  if (ctype.includes("application/json")) {
    try {
      return (await res.json()) as T;
    } catch (error) {
      // As the upload client does: a whole body that is not the JSON it claims is the request's own error. A body that
      // broke off on the way (a TypeError) is not: it leaves as the network failure it is, which withRetry tries again.
      // The module's answer did arrive (reportReachable above), so the connection is not reported as lost.
      if (!(error instanceof SyntaxError)) throw error;
      throw new ApiError(res.status, "Servern svarade med ogiltig JSON.", null, "invalid_json_response");
    }
  }
  return (await res.text()) as unknown as T;
}

// ---------- Auth ----------

export interface AuthenticatedUser {
  id: string;
  email: string;
  username?: string;
}

export interface AuthStatus {
  authenticated: boolean;
  user: AuthenticatedUser | null;
  /** Sekunder tills backend vill förnya Eneo-token; saknas när inget ska förnyas. */
  refresh_in?: number;
  /** Sekunder tills inloggningen tar slut (Eneos tak eller modulens eget); en ny inloggning flyttar det. */
  session_ends_in?: number;
  /** Det mesta modulen tar emot i en uppladdning; en större fil nekas medan den skickas. Bara för en inloggad sida. */
  max_upload_bytes?: number;
}

export async function logout() {
  return request<{ ok: true }>("/api/auth/logout", { method: "POST" });
}

/** `signal`: the caller's own end for the question, when a newer one replaces it. */
export async function authStatus(signal?: AbortSignal) {
  return request<AuthStatus>("/api/auth/status", { signal });
}

// ---------- The build ----------

/** Which build answers: the backend's health route says it (backend/app/main.py). Each is null when it is not known. */
export interface BuildIdentity {
  /** The source commit, 40 hexadecimal characters. */
  revision: string | null;
  /** When the image was built, in UTC: "2026-01-31T12:00:00Z". */
  build_date: string | null;
  /** The release the deployment runs it as, "vX.Y.Z". */
  release: string | null;
}

export async function buildIdentity() {
  return request<BuildIdentity>("/api/healthz");
}

// ---------- Eneo ----------

interface PaginatedResponse<T> {
  items: T[];
  count?: number;
  total_count?: number;
}

export interface FlowSparsePublic {
  id: string;
  name: string;
  description?: string | null;
  published_version?: number | null;
  is_published?: boolean;
  /** The flow's space; discovery lists every space the user belongs to. */
  space_id: string;
  space_name: string;
  /** How the flow takes its input: "audio", "document" or "file". */
  input_type?: FlowRuntimeInputFormat | string | null;
  /** How a run gives its result, as the run contract's `final_output.delivery`. */
  delivery?: "payload" | "artifact" | "outbound_http" | null;
}

export interface FormField {
  name: string;
  label?: string | null;
  type?: string;
  required?: boolean;
  options?: unknown;
  order?: number;
  description?: string;
  default?: unknown;
}

export interface RunContractStepInput {
  step_id: string;
  step_order?: number;
  label?: string;
  description?: string;
  required?: boolean;
  input_format?: string;
  /** The most files the step takes in one run; null or left out, the step has no limit of its own. */
  max_files?: number | null;
  max_file_size_bytes?: number;
  /** The longest audio Eneo takes per file, for an audio input; null otherwise. */
  max_duration_seconds?: number | null;
  /** The longest recording, all parts together, when they go as one recording (`single_recording`). An Eneo admin
   *  sets it; older Eneo versions do not send it. */
  max_recording_seconds?: number | null;
  /** The part length at which `max_files` parts hold a recording of `max_recording_seconds`. */
  recording_part_seconds?: number | null;
  accepted_mimetypes?: string[];
}

export interface FlowRuntimeUploadPolicy {
  min_timeout_seconds: number;
  seconds_per_mebibyte: number;
  max_timeout_seconds: number;
  idle_timeout_seconds: number;
  /** How long to wait for the answer once every byte is sent (Eneo measures audio first); older Eneo says nothing. */
  response_timeout_seconds?: number;
}

/**
 * Steg som kan pausa körningen i en review-checkpoint. Finns i run-kontraktet
 * så klienten kan förbereda granskningen innan körningen når awaiting_review.
 */
export interface FlowReviewStepContract {
  step_id: string;
  step_order: number;
  label?: string | null;
  review_mode: FlowStepReviewMode | string;
  output_type: FlowOutputType | string;
  expires_after_seconds?: number;
  output_contract?: Json | null;
}

type LiveTranscriptionUnavailableReason =
  | "transcription_disabled"
  | "model_unavailable"
  | "live_model_unavailable"
  | "model_not_realtime";

/**
 * Val för ett flöde som transkriberar inspelat ljud. `live` säger om ljudsteget
 * kan visa live-text medan man spelar in. Körningen skickar `speaker_labels`
 * (boolean) i POST …/runs/ bara när `speaker_labels.selectable` är sant;
 * utan val gäller flödets `default`.
 */
export interface FlowTranscriptionContract {
  live: { available: boolean; reason: LiveTranscriptionUnavailableReason | null };
  speaker_labels: {
    selectable: boolean;
    required: boolean;
    default: boolean;
    /**
     * Why the labels the flow asks for cannot be made now: its space has no service for them, none of its services
     * can be used, or the one the flow chose cannot. A run of a flow that requires them then fails at its
     * transcription; any other runs without them. An older Eneo does not say, and a newer one may give a reason not
     * listed here, so only whether there is one is read (lib/flow-session speakerLabelsGap).
     */
    unavailable_reason?: "not_chosen" | "picked_unavailable" | string | null;
  };
  /**
   * Finns när en transkriptionstjänst märker upp talare: körningen får skicka `max_speakers`, ett heltal ≥ 1
   * som övre gräns. `form_field` namnger flödets eget fält som redan frågar efter antalet; då frågar appen inte igen.
   * `participants_field` namnger fältet med deltagarna som talar-kopplingssteget läser; null utan ett sådant steg.
   */
  max_speakers?: { form_field: string | null; participants_field?: string | null } | null;
  /**
   * Sant när Eneo tar emot `single_recording` på ett ljudsteg: filerna är delar av samma inspelning, så talarna
   * märks upp en gång över alla delar och en röst behåller sin etikett. Saknas i äldre Eneo; skicka det då inte.
   */
  single_recording?: boolean;
}

/**
 * Säkerhetsklassningen för flödets space: vilken information flödet får ta
 * emot, med namn och beskrivning som organisationen skrev dem.
 */
export interface FlowSecurityClassification {
  name: string;
  description: string | null;
  /** Högre nivå tillåter känsligare information. */
  security_level: number;
}

export interface RunContract {
  flow_id: string;
  published_flow_version: number;
  form_fields?: FormField[];
  steps_requiring_input?: RunContractStepInput[];
  /** The most files one run takes across all its steps; null when a step has no limit of its own (the steps' limits hold). */
  aggregate_max_files?: number | null;
  steps_requiring_review?: FlowReviewStepContract[];
  runtime_upload_policy?: FlowRuntimeUploadPolicy | null;
  /** Null när flödet inte transkriberar ljud. */
  transcription?: FlowTranscriptionContract | null;
  /**
   * Vad körningen slutar i. `delivery` säger hur resultatet lämnas: "payload" som text i körningen, "artifact" som
   * en fil, "outbound_http" skickat vidare till en mottagare. Null för ett flöde utan steg.
   */
  final_output?: {
    output_type: FlowOutputType | string;
    delivery?: "payload" | "artifact" | "outbound_http" | null;
  } | null;
  /** Null när spacet saknar klassning eller organisationen stängt av klassningar. */
  security_classification?: FlowSecurityClassification | null;
}

export interface FlowPublished {
  id: string;
  name: string;
  description?: string | null;
  published_version: number;
}

interface FilePublic {
  id: string;
  filename?: string;
  mimetype?: string;
  size?: number;
}

export interface ResultFile {
  file_id: string;
  name?: string;
  mimetype?: string | null;
  size?: number;
  file_type?: FileType | string;
  step_id?: string;
  step_order?: number;
  attempt_no?: number;
  ordinal?: number;
  source?: string;
  checksum?: string;
  availability?: string;
}

/**
 * Körningens typade slutresultat, diskriminerat på `kind`. Eneo sätter det
 * bara när körningen blev klar; annars är det null.
 */
export type FlowRunResult =
  | { kind: "inline_text"; text: string }
  | { kind: "file_backed_text"; preview: string; file: ResultFile }
  | { kind: "structured"; value: unknown; output_contract: Json | null }
  | { kind: "artifact"; files: ResultFile[] }
  // A finished run's result can still be on its way: `pending` until the receiver confirms it, `dead_lettered` when Eneo
  // gave up. An older Eneo always says `delivered`.
  | { kind: "outbound_http"; delivery_status: "pending" | "delivered" | "dead_lettered" };

/**
 * Körningens typade slutfel. Förgrena på `code`; `message` är teknisk detalj
 * för support och ska inte tolkas. `retryable` säger om en ny körning är säker.
 */
export interface FlowRunError {
  schema_version?: number;
  code: string;
  message: string;
  source?: string | null;
  step_id?: string | null;
  step_order?: number | null;
  details?: { step_description?: string | null; [k: string]: unknown } | null;
  retryable: boolean;
}

export interface FlowRunPublic {
  id: string;
  flow_id: string;
  status: string;
  result?: FlowRunResult | null;
  result_files?: ResultFile[];
  error?: FlowRunError | null;
  created_at?: string;
  updated_at?: string;
  started_at?: string;
  finished_at?: string;
  flow_version?: number;
  trace_id?: string;
  revision?: number;
  cancelled_at?: string | null;
  input_payload_json?: Json | null;
  job_id?: string | null;
  /** Körningens eget val av talaruppmärkning; null när den tog flödets standard. */
  speaker_labels?: boolean | null;
  /** Den övre gräns för antalet talare som körningen fick; null betyder automatiskt eller ingen. */
  max_speakers?: number | null;
}

export interface FlowRunStep {
  id: string;
  step_id: string;
  step_order?: number;
  status: string; // se FlowStepResultStatus
  started_at?: string;
  completed_at?: string;
  finished_at?: string;
  /** Sant när körningen skickade stegets filer som delar av samma inspelning. */
  runtime_input_single_recording?: boolean;
  /** When Eneo first removed a file the step was given (the flow's own time for uploads); `runtime_input_file_ids` has what is left. */
  runtime_input_files_removed_at?: string | null;
  /** The run sent the step's audio as streamed while it was recorded (`streamed`). */
  runtime_input_streamed?: boolean;
  /** The live transcript the run named for the step (`live_transcript_id`), whether or not it could be used. */
  runtime_input_live_transcript_id?: string | null;
  /** Who wrote the step's transcript, once written: the live text, or the transcription model ("batch"). */
  transcript_origin?: "live" | "batch" | null;
  /** Why the transcription model transcribes audio that was streamed instead of using its live text; set as the step decides. */
  live_fallback_reason?: LiveFallbackReason | null;
  /** The model that wrote the step's transcript, or that the step chose to write it when live_fallback_reason is set. */
  transcript_model_name?: string | null;
  /** What Eneo noted of the step; `message` is technical and in English (the words a person reads: lib/input-loss.ts). */
  diagnostics?: { code: string; message: string; severity?: "info" | "warning" | "error" }[];
  [k: string]: unknown;
}

export type LiveFallbackReason =
  | "not_received"
  | "not_found"
  | "already_bound"
  | "files_mismatch"
  | "unavailable"
  | "no_timing"
  | "duration_mismatch";

// ---------- Nya typer för refaktorerade Eneo-flows ----------

type FlowStepResultStatus =
  | "pending"
  | "running"
  | "completed"
  | "failed"
  | "cancelled";

type FlowStepReviewMode = "view" | "edit";

type FlowOutputType = "text" | "json" | "pdf" | "docx";
type FlowRuntimeInputFormat = "document" | "audio" | "file";
export type FileType = "text" | "image" | "audio" | "document";

type FlowRunReviewCheckpointState =
  | "awaiting_review"
  | "edited"
  | "approved"
  | "rejected"
  | "resumed"
  | "cancelled"
  | "expired";

export interface OffsetPaginatedResponse<T> {
  items: T[];
  has_more: boolean;
  count: number;
}

export interface FlowRunReviewCheckpointPublic {
  id: string;
  flow_id: string;
  flow_run_id: string;
  step_id: string;
  step_order: number;
  attempt_no: number;
  state: FlowRunReviewCheckpointState;
  revision: number;
  schema_version: number;
  original_payload_json?: Json | null;
  current_payload_json?: Json | null;
  step_label?: string | null;
  review_mode?: FlowStepReviewMode | null;
  output_type?: FlowOutputType | null;
  step_snapshot_available?: boolean;
  output_contract?: Json | null;
  next_step_ids?: string[] | null;
  approved_at?: string | null;
  rejected_at?: string | null;
  resumed_at?: string | null;
  cancelled_at?: string | null;
  expires_at?: string | null;
  created_at: string;
  updated_at: string;
}

/**
 * `edited_value` är stegets korrigerade output i sig — en sträng för ett
 * `text`-steg, ett JSON-objekt/array för ett `json`-steg — inte payload-
 * kuvertet. Eneo härleder `text`/`structured` server-side och avvisar
 * okända fält (extra="forbid").
 */
export type ReviewEditedValue = string | Json | unknown[];

interface ReviewEditRequest {
  expected_checkpoint_revision: number;
  edited_value: ReviewEditedValue;
}

interface ReviewApproveRequest {
  expected_checkpoint_revision: number;
}
interface ReviewRejectRequest {
  expected_checkpoint_revision: number;
  reason: string;
}
interface ReviewResumeRequest {
  expected_checkpoint_revision: number;
}
interface ReviewResumeResponse {
  checkpoint: FlowRunReviewCheckpointPublic;
  run: FlowRunPublic;
}

export function isReviewCheckpointApproved(checkpoint: FlowRunReviewCheckpointPublic | null | undefined): boolean {
  return checkpoint?.state === "approved" || checkpoint?.state === "resumed";
}

export function reviewResumeIdempotencyKey(
  runId: string,
  checkpointId: string,
): string {
  return `review-resume:${runId}:${checkpointId}`;
}

/**
 * Run-kontraktet exponerar inte stegets output_mode, men Eneo pinnar ett
 * speaker-mapping-steg till ett fast output_contract vars `speakers[]`-items
 * har en `label` med mönstret `^SPEAKER_\d{2,}$`. Det räcker för att känna
 * igen steget innan körningen startar.
 */
export function isSpeakerMappingReviewStep(
  step: FlowReviewStepContract | null | undefined,
): boolean {
  if (!step || step.review_mode !== "edit" || step.output_type !== "json") {
    return false;
  }
  const contract = step.output_contract as
    | { properties?: Record<string, unknown> }
    | null
    | undefined;
  const speakers = contract?.properties?.speakers as
    | { items?: { properties?: Record<string, unknown> } }
    | undefined;
  const label = speakers?.items?.properties?.label as
    | { pattern?: unknown }
    | undefined;
  return (
    typeof label?.pattern === "string" && label.pattern.includes("SPEAKER_")
  );
}

export function speakerMappingReviewSteps(
  contract: RunContract | null | undefined,
): FlowReviewStepContract[] {
  return (contract?.steps_requiring_review ?? []).filter(
    isSpeakerMappingReviewStep,
  );
}

export interface UploadProgress {
  loaded: number;
  total: number | null;
  percent: number | null;
}

type RuntimeUploadTimeoutReason =
  | "not_started"
  | "stalled"
  | "server_not_responding";

interface UploadRequestOptions {
  signal?: AbortSignal;
  onProgress?: (progress: UploadProgress) => void;
  runtimeUploadPolicy?: FlowRuntimeUploadPolicy | null;
}

/** An upload the page itself stopped. */
export const uploadAborted = () => new ApiError(0, "Uppladdningen avbröts.", null, "upload_aborted");

function formatTimeoutReason(reason: RuntimeUploadTimeoutReason): string {
  switch (reason) {
    case "not_started":
      return "Uppladdningen kom inte igång. Kontrollera anslutningen och försök igen.";
    case "stalled":
      return "Uppladdningen stannade: inget har skickats på en stund. Kontrollera anslutningen och försök igen.";
    case "server_not_responding":
      return "Filen skickades, men servern svarade inte i tid.";
  }
}

const parseXhrError = (xhr: XMLHttpRequest) => apiErrorFrom(xhr.status, xhr.responseText, xhr.getResponseHeader("Retry-After"));

function requestUploadWithProgress<T>(
  path: string,
  body: FormData | Blob,
  opts: UploadRequestOptions & { fileSizeBytes: number; offset?: number } = {
    fileSizeBytes: 0,
  },
): Promise<T> {
  const initialTimeoutMs = resolveRuntimeUploadInitialTimeoutMs(
    opts.fileSizeBytes,
    opts.runtimeUploadPolicy,
  );
  const idleTimeoutMs = resolveRuntimeUploadIdleTimeoutMs(opts.runtimeUploadPolicy);
  const responseTimeoutMs = resolveRuntimeUploadResponseTimeoutMs(opts.fileSizeBytes, opts.runtimeUploadPolicy);

  // Signed out, or someone else signed in here: the upload is the user's to send again once back.
  if (opts.signal?.aborted) return Promise.reject(uploadAborted());
  if (loginState.signedOut) return Promise.reject(sessionEnded());
  // Asked as it goes out: a late answer about an older login never changes the login (loginState.ask).
  const question = loginState.ask();
  return new Promise<T>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    let timeoutId: ReturnType<typeof setTimeout> | null = null;
    let lastUploadedBytes = 0;
    let settled = false;
    const cancel = () => xhr.abort();

    const clearScheduledTimeout = () => {
      if (timeoutId) clearTimeout(timeoutId);
      timeoutId = null;
    };
    const cleanup = () => {
      clearScheduledTimeout();
      opts.signal?.removeEventListener("abort", cancel);
    };

    const rejectOnce = (error: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };

    const scheduleTimeout = (
      timeoutMs: number,
      reason: RuntimeUploadTimeoutReason,
    ) => {
      clearScheduledTimeout();
      timeoutId = setTimeout(() => {
        // Settled first: abort() fires "abort" before it returns, which would read as a cancel.
        rejectOnce(new ApiError(408, formatTimeoutReason(reason), null, reason));
        xhr.abort();
      }, timeoutMs);
    };

    scheduleTimeout(initialTimeoutMs, "not_started");

    xhr.upload.onprogress = (event) => {
      if (event.loaded <= lastUploadedBytes) return;
      lastUploadedBytes = event.loaded;
      const total = event.lengthComputable && event.total > 0 ? event.total : null;
      const percent = total ? Math.round((event.loaded / total) * 100) : null;
      opts.onProgress?.({ loaded: event.loaded, total, percent });

      const uploadComplete = total != null && event.loaded >= total;
      scheduleTimeout(
        uploadComplete ? responseTimeoutMs : idleTimeoutMs,
        uploadComplete ? "server_not_responding" : "stalled",
      );
    };

    // When the upload leaves (below): an answer to one that left before the network went says nothing of the network now.
    let sent: number | undefined;
    xhr.onload = () => {
      onlineStatus.reportReachable(sent);
      // The login ended: the dialog asks for a new one, and the send is the user's to start again.
      if (xhr.status === 401 && xhr.getResponseHeader("X-Auth-Required") === "session") loginState.ended(question);
      // The session is another person's: the upload is the user's to send again, as for a session end.
      const changed = xhr.status === 409 && isUserChanged(parseXhrError(xhr));
      if (changed) loginState.userChanged(question);
      if (settled) return;
      settled = true;
      cleanup();
      if (xhr.status >= 200 && xhr.status < 300) {
        if (xhr.status === 204 || !xhr.responseText) {
          resolve(undefined as T);
          return;
        }
        const ctype = xhr.getResponseHeader("content-type") || "";
        try {
          resolve(
            ctype.includes("application/json")
              ? (JSON.parse(xhr.responseText) as T)
              : (xhr.responseText as T),
          );
        } catch {
          reject(
            new ApiError(
              xhr.status,
              "Servern svarade med ogiltig JSON.",
              xhr.responseText,
              "invalid_json_response",
            ),
          );
        }
        return;
      }
      reject(changed ? sessionEnded() : parseXhrError(xhr));
    };

    xhr.onerror = () => {
      onlineStatus.reportNetworkFailure();
      rejectOnce(
        new ApiError(
          0,
          "Nätverksfel vid uppladdning. Kontrollera anslutningen och försök igen.",
          null,
          "network_error",
        ),
      );
    };

    xhr.onabort = () => rejectOnce(uploadAborted());

    opts.signal?.addEventListener("abort", cancel, { once: true });

    xhr.open(opts.offset === undefined ? "POST" : "PATCH", path);
    xhr.withCredentials = true;
    xhr.setRequestHeader("Accept", "application/json");
    for (const [name, value] of Object.entries(expectedUserHeader())) xhr.setRequestHeader(name, value);
    if (opts.offset !== undefined) {
      xhr.setRequestHeader("Content-Type", "application/octet-stream");
      xhr.setRequestHeader("Upload-Offset", String(opts.offset));
    }
    // The module's proxy holds Eneo's answer this long: through the upload and Eneo's measuring after it.
    xhr.setRequestHeader(
      "X-Upload-Timeout-Seconds",
      String(Math.ceil(Math.max(initialTimeoutMs, responseTimeoutMs) / 1000)),
    );
    sent = onlineStatus.sending();
    xhr.send(body);
  });
}

function stableSortJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableSortJson);
  if (value && typeof value === "object") {
    return Object.keys(value as Record<string, unknown>)
      .sort()
      .reduce<Record<string, unknown>>((acc, key) => {
        acc[key] = stableSortJson((value as Record<string, unknown>)[key]);
        return acc;
      }, {});
  }
  return value;
}

async function sha256Hex(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

// ---------- API-anrop ----------

/**
 * One page of the published flows the user can run, across every space they
 * belong to; items come oldest first and `has_more` says whether another page
 * follows.
 */
export async function listPublishedFlows({ limit, offset }: { limit: number; offset: number }) {
  const query = new URLSearchParams({ published_only: "true", limit: String(limit), offset: String(offset) });
  return request<OffsetPaginatedResponse<FlowSparsePublic>>(`/api/eneo/flows/?${query}`);
}

export async function getPublishedFlow(flowId: string) {
  return request<FlowPublished>(`/api/eneo/flows/${flowId}/published/`);
}

export async function getRunContract(flowId: string) {
  return limitedToModule(await request<RunContract>(`/api/eneo/flows/${flowId}/run-contract/`), loginState.maxUploadBytes);
}

// ---------- Flow graph ----------

export interface FlowGraphNode {
  id: string;
  label: string;
  type: string; // "input" | "output" | "llm" | ...
  step_order: number | null;
  input_source: string | null;
  input_type: string | null;
  output_type: string | null; // "text" | "json" | "docx" | "pdf" | ...
  output_mode: string | null;
  /** Only on a run-pinned graph (`?run_id=`): the step's status in that run, null before it has one. */
  run_status?: FlowStepResultStatus | string | null;
  /** Only on a run-pinned graph, audio steps: why the run's streamed audio is transcribed instead, as the step decides. */
  live_fallback_reason?: LiveFallbackReason | null;
}

interface FlowGraphEdge {
  source: string;
  target: string;
  kind: string; // "flow_input" | "previous_step" | "flow_output" | "input_bindings.X"
  label: string | null;
}

export interface FlowGraph {
  nodes: FlowGraphNode[];
  edges: FlowGraphEdge[];
}

/**
 * The graph of the version a run pinned, each step annotated with its status
 * in that run. Unlike the step results it is not audited per read, so it is
 * what a progress poll reads.
 */
export async function getRunGraph(flowId: string, runId: string) {
  const query = new URLSearchParams({ run_id: runId });
  return request<FlowGraph>(`/api/eneo/flows/${flowId}/graph/?${query}`);
}

export async function startRun(
  flowId: string,
  body: Json,
  idempotencyKey: string,
  signal?: AbortSignal,
) {
  return request<FlowRunPublic>(`/api/eneo/flows/${flowId}/runs/`, {
    method: "POST",
    headers: { "Idempotency-Key": idempotencyKey },
    body: JSON.stringify(body),
    signal,
  });
}

/**
 * A run start's key: the same send (`submissionId`, FlowSession's) of the same request gets Eneo's run back, while a new
 * send of the same form, or changed details after a failed one, is a run of its own.
 */
export async function deriveRunIdempotencyKey(params: {
  flowId: string;
  expectedFlowVersion: number;
  body: Json;
  submissionId: string;
}): Promise<string> {
  const normalized = stableSortJson({
    flow_id: params.flowId,
    expected_flow_version: params.expectedFlowVersion,
    body: params.body,
    submission_id: params.submissionId,
  });
  return `flow-run:${await sha256Hex(JSON.stringify(normalized))}`;
}

/**
 * Lättviktig status för polling. Eneo audit-loggar varje läsning av
 * körningens detalj (`GET …/runs/{id}/`), men inte status-endpointen, så
 * polla den här och hämta detaljen först när körningen är klar.
 */
export interface FlowRunSummary {
  id: string;
  flow_id: string;
  status: string;
  flow_version?: number;
  revision?: number;
  trace_id?: string;
  created_at?: string;
  updated_at?: string;
  /** The run's name: what its starter typed, or the value of the flow's form field that names runs. */
  run_label?: string | null;
  /** The day the run is about (a meeting's, "2026-10-01"), from the flow's form field that dates runs. */
  run_date?: string | null;
  /**
   * Where the run's result stands on its way to the flow's receiver; null when the run sends nothing (yet), and absent
   * on an older Eneo. A finished run stops asking to be followed while this can still change.
   */
  result_delivery?: ResultDelivery | null;
  [k: string]: unknown;
}

/** The part of Eneo's sending of a result that the page reads; branch on `state`, never on the attempts. */
export interface ResultDelivery {
  /** `sending` (not tried yet, being tried, or due now), `retry_scheduled` (a try failed), or the end: `delivered`, `dead_lettered`. */
  state: "sending" | "retry_scheduled" | "delivered" | "dead_lettered";
  /** When the next try is planned, while it is `retry_scheduled`. */
  next_delivery_at?: string | null;
}

/**
 * An asked id as Eneo spells it back: a UUID in a spelling an address may give it (capitals, no hyphens, `{…}`,
 * `urn:uuid:`) in lower case as 8-4-4-4-12; any other id as it is.
 */
function eneoId(id: string): string {
  const digits = id.toLowerCase().replace(/^urn:uuid:|[{}-]/g, "");
  return /^[0-9a-f]{32}$/.test(digits) ? digits.replace(/^(.{8})(.{4})(.{4})(.{4})/, "$1-$2-$3-$4-") : id;
}

/**
 * `signal` calls off the read, also one that waits for a new login to be sent again. An answer that is no status of
 * the run asked for (no object with `id`, `flow_id` and `status` as strings: `null`, `{}`, a string, a 204; the ids of
 * another run or flow; or the asked ones spelled other than Eneo spells them) is the server's error, which the follows
 * try again: the page reads the run on by the answer's own id.
 */
export async function getRunStatus(flowId: string, runId: string, signal?: AbortSignal): Promise<FlowRunSummary> {
  const status = await request<unknown>(`/api/eneo/flows/${flowId}/runs/${runId}/status/`, { signal });
  const read = status && typeof status === "object" && !Array.isArray(status) ? (status as Record<string, unknown>) : null;
  if (!read || typeof read.status !== "string" || read.id !== eneoId(runId) || read.flow_id !== eneoId(flowId)) {
    throw new ApiError(502, "Servern svarade med en ogiltig körningsstatus.", null, "invalid_json_response");
  }
  return read as FlowRunSummary;
}

export async function getRun(flowId: string, runId: string) {
  return request<FlowRunPublic>(`/api/eneo/flows/${flowId}/runs/${runId}/`);
}

export async function getRunSteps(flowId: string, runId: string) {
  // Eneo returns a bare list here, not a paginated wrapper.
  const res = await request<FlowRunStep[] | PaginatedResponse<FlowRunStep>>(
    `/api/eneo/flows/${flowId}/runs/${runId}/steps/`,
  );
  if (Array.isArray(res)) return res;
  return res.items ?? [];
}

// --- Cancel / retry / list ---

export async function cancelRun(flowId: string, runId: string) {
  return request<FlowRunPublic>(
    `/api/eneo/flows/${flowId}/runs/${runId}/cancel/`,
    { method: "POST" },
  );
}

/** Eneo's answer to a retry: the child run, and which completed steps it reuses. */
interface FlowRunRetryPublic {
  run: FlowRunPublic;
  /** False when the same key replays a retry Eneo already accepted. */
  created: boolean;
  source_run_id: string;
  first_executed_step_order: number;
  reused_step_orders: number[];
}

/**
 * Continues a failed run from its first unfinished step: Eneo creates a child
 * run that reuses the completed steps (a long recording is not transcribed
 * again) and keeps the source's inputs, files and choices.
 */
export async function retryFlowRunFromFailedStep(flowId: string, runId: string, idempotencyKey: string) {
  return request<FlowRunRetryPublic>(`/api/eneo/flows/${flowId}/runs/${runId}/retry/`, {
    method: "POST",
    headers: { "Idempotency-Key": idempotencyKey },
  });
}

/**
 * The caller's latest runs of a flow. `mine=true` keeps a colleague's runs
 * out, which Eneo would otherwise list for a space admin or the flow's owner;
 * a module session counts as its signed-in user.
 */
export async function listOwnRuns(flowId: string, { limit, offset }: { limit: number; offset: number }) {
  const qs = new URLSearchParams({ mine: "true", limit: String(limit), offset: String(offset) });
  return request<OffsetPaginatedResponse<FlowRunSummary>>(
    `/api/eneo/flows/${flowId}/runs/?${qs.toString()}`,
  );
}

// --- Step runtime-files ---

const UPLOAD_PART_BYTES = 4 * 1024 * 1024;
interface UploadStatus {
  offset: number;
  chunk_size: number;
  state: "receiving" | "forwarding" | "complete" | "failed";
  file_id: string | null;
  failure: { status: number; detail: string; code: string | null } | null;
}

/**
 * A file's upload in parts, as much of it as another page needs to address the module's resource again: the user,
 * flow, step and file name it was made for (`key`), its id and the file's size. Another key or size is another upload.
 */
export interface UploadHandle {
  key: string;
  id: string;
  size: number;
  /** Its completion was asked: Eneo may hold the file, so the resource is only read again, never made anew. */
  completionRequested: boolean;
}

interface FileUploadOptions extends UploadRequestOptions {
  /** The handle `onHandle` last kept for this file: an upload in parts continues it where the module has it. */
  resume?: UploadHandle | null;
  /**
   * Keeps the handle for a later page: once the module has made the upload, and again before its completion is asked;
   * null once it is gone.
   */
  onHandle?: (handle: UploadHandle | null) => Promise<void>;
}

// The Blob already survives submitRun's retries. Its upload id does too, without retaining discarded recordings.
const resumableUploads = new WeakMap<Blob, Map<string, UploadHandle>>();

async function uploadInParts(flowId: string, stepId: string, file: Blob, filename: string, opts: FileUploadOptions): Promise<FilePublic> {
  if (opts.signal?.aborted) throw uploadAborted();
  if (loginState.signedOut) throw sessionEnded();
  const key = JSON.stringify([loginState.expectedUser, flowId, stepId, filename]);
  let uploads = resumableUploads.get(file);
  if (!uploads) {
    // A Blob new to this page (after a reload, or read again for another send) takes up the kept upload once.
    const kept = opts.resume?.key === key && opts.resume.size === file.size ? opts.resume : null;
    uploads = new Map(kept ? [[key, { ...kept }]] : []);
    resumableUploads.set(file, uploads);
  }
  const handle = uploads.get(key) ?? { key, id: crypto.randomUUID(), size: file.size, completionRequested: false };
  uploads.set(key, handle);
  const { id } = handle;
  const path = `/api/uploads/${flowId}/${stepId}/${id}`;
  const forget = () => { if (uploads.get(key) === handle) uploads.delete(key); };
  // Gone for good (Eneo refused the file, or its receipt is gone): the kept handle goes too, so no later send asks again.
  const drop = async () => {
    forget();
    await opts.onHandle?.(null);
  };
  const cancel = async () => {
    // A forward already started keeps its receipt. Otherwise release the partial file immediately when possible.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        await request<void>(path, { method: "DELETE" });
        forget();
        return;
      } catch (error) {
        // The disconnected part may still be rolling back. No indefinite cleanup retry when the server is gone.
        if (!(error instanceof ApiError) || error.status !== 503) return;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
  };
  // Makes the resource, or says where it stands: the module answers this id only for the same file's metadata.
  const make = async () => {
    const made = await request<UploadStatus>(path, { method: "PUT", signal: opts.signal,
      body: JSON.stringify({ filename, content_type: file.type || "application/octet-stream", size: file.size }) });
    await opts.onHandle?.({ ...handle });
    return made;
  };
  // Asked to complete before this call: Eneo may hold the file, so a missing receipt is never made anew by itself.
  const askedBefore = handle.completionRequested;
  let madeAgain = false;
  try {
    let status = askedBefore ? await request<UploadStatus>(path, { signal: opts.signal }) : await make();
    for (;;) {
      try {
        while (status.state === "receiving" && status.offset < file.size) {
          if (!Number.isSafeInteger(status.offset) || status.offset < 0 || !Number.isSafeInteger(status.chunk_size) || status.chunk_size <= 0) {
            throw new ApiError(502, "Servern svarade med en ogiltig uppladdningsposition.", null, "invalid_json_response");
          }
          const offset = status.offset;
          opts.onProgress?.({ loaded: offset, total: file.size, percent: Math.round(offset / file.size * 100) });
          const part = file.slice(offset, offset + Math.min(UPLOAD_PART_BYTES, status.chunk_size));
          try {
            status = await requestUploadWithProgress<UploadStatus>(path, part, { ...opts, offset, fileSizeBytes: part.size,
              onProgress: ({ loaded }) => opts.onProgress?.({ loaded: offset + loaded, total: file.size,
                percent: Math.round((offset + loaded) / file.size * 100) }) });
            if (status.offset !== offset + part.size) {
              throw new ApiError(502, "Servern bekräftade inte den skickade delen.", null, "invalid_json_response");
            }
          } catch (error) {
            if (!(error instanceof ApiError) || error.status !== 409) throw error;
            // A lost acknowledgement may have committed the part; the server's offset is authoritative.
            status = await request<UploadStatus>(path, { signal: opts.signal });
            if (status.offset === offset) throw error;
          }
        }
        opts.onProgress?.({ loaded: file.size, total: file.size, percent: 100 });
        if (status.state === "receiving") {
          handle.completionRequested = true;
          // Kept before it is asked: from here on only the module's receipt can say whether Eneo holds the file.
          await opts.onHandle?.({ ...handle });
          try {
            // Sent once: request() repeats only a read or a request with an Idempotency-Key (replayable).
            status = await request<UploadStatus>(`${path}/complete`, { method: "POST", signal: opts.signal,
              headers: { "X-Upload-Timeout-Seconds": String(Math.ceil(resolveRuntimeUploadResponseTimeoutMs(file.size, opts.runtimeUploadPolicy) / 1000)) } });
          } catch (error) {
            // A definitive contract rejection removes the resource without forwarding it to Eneo.
            if (error instanceof ApiError && [413, 422].includes(error.status)) await drop();
            throw error;
          }
        }
        break;
      } catch (error) {
        // Until this call's completion is taken, a 404 means the module let the receipt go (its idle window, or a
        // restart) and forwarded nothing: a part, a status read and the completion each look the receipt up before
        // anything goes on to Eneo (backend/app/main.py). Made again once a call; a second loss ends it below.
        if (askedBefore || madeAgain || !(error instanceof ApiError) || error.status !== 404) throw error;
        madeAgain = true;
        if (handle.completionRequested) {
          handle.completionRequested = false;
          await opts.onHandle?.({ ...handle });
        }
        status = await make();
      }
    }
    const pollUntil = Date.now() + resolveRuntimeUploadResponseTimeoutMs(file.size, opts.runtimeUploadPolicy) + REQUEST_TIMEOUT_MS;
    while (status.state === "forwarding") {
      if (Date.now() >= pollUntil) throw new ApiError(408, "Servern svarade inte i tid. Försök igen.", null, "server_not_responding");
      await new Promise<void>((resolve, reject) => {
        const stop = () => { clearTimeout(timer); reject(uploadAborted()); };
        const timer = setTimeout(() => { opts.signal?.removeEventListener("abort", stop); resolve(); }, 1000);
        opts.signal?.addEventListener("abort", stop, { once: true });
        if (opts.signal?.aborted) stop();
      });
      status = await request<UploadStatus>(path, { signal: opts.signal });
    }
    if (status.state === "complete" && status.file_id) return { id: status.file_id };
    await drop();
    const failure = status.failure;
    if (failure && failure.status < 500 && failure.status !== 408) throw new ApiError(failure.status, failure.detail, failure, failure.code ?? undefined);
    // Eneo may already have stored the file. Only an explicit new send starts another resource.
    throw new ApiError(failure?.status ?? 502,
      "Det gick inte att bekräfta att Eneo tog emot filen. Inget flöde har startats. Försök igen när du vill.",
      failure, "upload_forward_failed");
  } catch (error) {
    if (!((handle.completionRequested || madeAgain) && error instanceof ApiError && error.status === 404)) throw error;
    await drop();
    throw new ApiError(502, "Uppladdningens kvittens finns inte kvar. Inget flöde har startats. Försök igen när du vill.",
      null, "upload_forward_failed");
  } finally {
    if (opts.signal?.aborted) void cancel();
  }
}

/** A file larger than one part goes in parts, asking the module for its place before any byte; a smaller one in one request. */
export const sendsInParts = (file: Blob) => file.size > UPLOAD_PART_BYTES;

export async function uploadStepRuntimeFile(
  flowId: string,
  stepId: string,
  file: Blob,
  filename: string,
  opts: FileUploadOptions = {},
) {
  if (sendsInParts(file)) return uploadInParts(flowId, stepId, file, filename, opts);
  const fd = new FormData();
  fd.append("upload_file", file, filename);
  return requestUploadWithProgress<FilePublic>(
    `/api/eneo/flows/${flowId}/steps/${stepId}/runtime-files/`,
    fd,
    { ...opts, fileSizeBytes: file.size },
  );
}

// --- Transkribering: ordtider och ljud ---

interface TranscriptWordsResponse {
  flow_run_id: string;
  step_id: string;
  segments_hash: string;
  alignment: string | null;
  stale: boolean;
  segments: {
    segment_index: number;
    words: { word: string; start: number; end: number; probability: number | null }[];
  }[];
}

/** Ordtider för ett transkriberingssteg. Eneo svarar 404 när inga finns. */
export async function getTranscriptWords(
  flowId: string,
  runId: string,
  stepId: string,
) {
  return request<TranscriptWordsResponse>(
    `/api/eneo/flows/${flowId}/runs/${runId}/steps/${stepId}/transcript-words/`,
  );
}

/** A text file the run produced (its content as text), through the module's artifact route. */
export async function getRunArtifactText(flowId: string, runId: string, fileId: string) {
  return request<string>(`/api/eneo/flows/${flowId}/runs/${runId}/artifacts/${fileId}/content`);
}

/**
 * One page (200 segments) of the transcript an attempt stored. Present: the
 * segments with their absolute index, the source hash corrections must carry,
 * and on the first page the speaker review. Omitted: Eneo kept no segments
 * (the step's text is then the transcript). Unavailable: written before Eneo
 * kept sources.
 */
type TranscriptSourcePage =
  | {
      status: "present";
      source_hash: string;
      next_segment_index: number | null;
      segments: Record<string, unknown>[];
      speaker_review?: unknown;
    }
  | { status: "omitted"; reason: number }
  | { status: "unavailable_pre_row" };

export async function getTranscriptSource(
  flowId: string,
  runId: string,
  stepId: string,
  attemptNo: number,
  startSegmentIndex: number,
) {
  const query = new URLSearchParams({ start_segment_index: String(startSegmentIndex) });
  return request<TranscriptSourcePage>(
    `/api/eneo/flows/${flowId}/runs/${runId}/steps/${stepId}/attempts/${attemptNo}/transcript-source/?${query}`,
  );
}

/**
 * Same-origin ljudkälla för en av körningens inmatade filer. Modulens backend
 * hämtar den signerade Eneo-URL:en med sina egna credentials och strömmar
 * ljudet vidare med Range-stöd, så browsern aldrig ser Eneos token.
 */
export function inputFileAudioUrl(
  flowId: string,
  runId: string,
  fileId: string,
): string {
  return `/api/eneo/flows/${flowId}/runs/${runId}/input-files/${fileId}/audio`;
}

/** Older Eneo document routes reject Range; check availability without consuming the file's body. */
export async function checkRunArtifact(flowId: string, runId: string, fileId: string): Promise<void> {
  await request<void>(runArtifactUrl(flowId, runId, fileId), { headers: { Accept: "*/*" } }, false,
    async (response) => { await response.body?.cancel(); });
}

/** Whether Eneo still has the audio the run was given (retention may have purged it), reading none of it. */
export async function checkInputFileAudio(flowId: string, runId: string, fileId: string): Promise<void> {
  await request<void>(inputFileAudioUrl(flowId, runId, fileId), { headers: { Accept: "*/*", Range: "bytes=0-0" } }, false,
    async (response) => { await response.body?.cancel(); });
}

/** The name a download's Content-Disposition gives it: the UTF-8 `filename*` before the plain `filename` (RFC 6266). */
function dispositionName(header: string | null): string | null {
  const encoded = header && /filename\*\s*=\s*UTF-8''([^;\s]+)/i.exec(header)?.[1];
  if (encoded) {
    try {
      return decodeURIComponent(encoded);
    } catch {
      // A malformed escape: the plain name follows.
    }
  }
  return (header && /filename\s*=\s*"?([^";]+)"?/i.exec(header)?.[1].trim()) || null;
}

/** How long a body may send nothing before its read ends as a timeout to try again. */
export const BODY_IDLE_MS = 60_000;

/**
 * A response's body read to its end, while bytes keep coming: one that stops for BODY_IDLE_MS fails as a timeout, never
 * a wait without end, and `signal` cancels it at any point. A healthy large body takes as long as it takes.
 */
async function readBody(response: Response, signal?: AbortSignal): Promise<Blob> {
  const reader = response.body!.getReader();
  const parts: BlobPart[] = [];
  let stalled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancel = () => void reader.cancel().catch(() => undefined);
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    for (;;) {
      if (signal?.aborted) throw signal.reason;
      timer = setTimeout(() => ((stalled = true), cancel()), BODY_IDLE_MS);
      const { done, value } = await reader.read();
      clearTimeout(timer);
      if (signal?.aborted) throw signal.reason;
      if (stalled) throw requestTimedOut();
      if (done) return new Blob(parts, { type: response.headers.get("content-type") ?? "" });
      // A body's bytes are an ArrayBuffer's, never shared memory.
      parts.push(value as Uint8Array<ArrayBuffer>);
    }
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
  }
}

/**
 * Part `index` of the audio a run was given, read whole into the page with the name Eneo gave it, to be saved with the
 * other parts in one download. A part is at most the flow's largest file. `signal` ends the read, its body included.
 */
export async function readInputFileAudio(flowId: string, runId: string, fileId: string, index: number, signal?: AbortSignal): Promise<NamedBlob> {
  return request(inputFileAudioUrl(flowId, runId, fileId), { headers: { Accept: "*/*" }, signal }, false, async (response) => {
    const blob = await readBody(response, signal);
    const filename = dispositionName(response.headers.get("content-disposition"));
    return { blob, filename: filename ?? `inspelning-del-${index + 1}.${extensionForAudioMime(blob.type)}` };
  });
}

/**
 * Same-origin address of a file the run generated. The module backend streams
 * it from Eneo the same way, under the name Eneo gave it; a PDF can open
 * inline (a frame on this origin, or a new tab), anything else downloads.
 */
export function runArtifactUrl(flowId: string, runId: string, fileId: string, inline = false): string {
  const query = new URLSearchParams({ disposition: inline ? "inline" : "attachment" });
  return `/api/eneo/flows/${flowId}/runs/${runId}/artifacts/${fileId}/content?${query}`;
}

// --- Transkriptkorrigeringar ---

export interface TranscriptCorrectionsPublic {
  schema_version?: number;
  segments_hash?: string | null;
  flow_run_id: string;
  step_id: string;
  occurrences: {
    segment_index: number;
    char_start: number;
    char_end: number;
    original: string;
    corrected: string;
  }[];
  speaker_edits: {
    segment_index: number;
    char_start: number | null;
    char_end: number | null;
    original: string | null;
    original_speaker: string | null;
    speaker: string | null;
    decision?: "confirmed" | "unresolved";
  }[];
  /** Names given after the run, per raw label: a name, or null for none over a naming step's ({} when none). */
  speaker_names?: Record<string, string | null>;
  revision: number;
  stale: boolean;
  edited_by_principal_type?: string;
  created_at?: string;
  updated_at?: string;
}

/** Alla korrigeringsuppsättningar för körningen, en per transkriberingssteg. */
export async function listTranscriptCorrections(flowId: string, runId: string) {
  const res = await request<
    TranscriptCorrectionsPublic[] | PaginatedResponse<TranscriptCorrectionsPublic>
  >(`/api/eneo/flows/${flowId}/runs/${runId}/transcript-corrections/`);
  if (Array.isArray(res)) return res;
  return res.items ?? [];
}

interface TranscriptCorrectionsEditRequest {
  schema_version?: 2 | 3;
  segments_hash?: string;
  /** null skapar den första uppsättningen; annars senast kända revision. */
  expected_revision: number | null;
  occurrences: TranscriptCorrectionsPublic["occurrences"];
  speaker_edits: TranscriptCorrectionsPublic["speaker_edits"];
  /** Replaces the stored names; omitted, Eneo keeps them (and drops those no speaker has any more). */
  speaker_names?: Record<string, string | null>;
}

/** Ersätter hela uppsättningen för steget (replace-semantik). */
export async function saveTranscriptCorrections(
  flowId: string,
  runId: string,
  stepId: string,
  body: TranscriptCorrectionsEditRequest,
) {
  // Loaded where corrections are saved, not with every page: the transcript that saves them has already loaded it.
  const { correctionWriteProblem } = await import("./transcript-corrections");
  const problem = correctionWriteProblem({ ...body, schemaVersion: body.schema_version, segmentsHash: body.segments_hash, revision: body.expected_revision, speakerNames: body.speaker_names });
  if (problem) throw new Error(problem);
  return request<TranscriptCorrectionsPublic>(
    `/api/eneo/flows/${flowId}/runs/${runId}/steps/${stepId}/transcript-corrections/`,
    { method: "PATCH", body: JSON.stringify(body) },
  );
}

interface FlowTranscriptRegenerationPublic {
  /** The new run: the source run, its document and files stay as they were. */
  run: FlowRunPublic;
  /** False when the same request and key replayed an accepted run. */
  created: boolean;
  source_run_id: string;
  correction_revision: number | null;
  first_regenerated_step_id: string;
}

/**
 * A new run of the same published flow version from the reviewed transcript:
 * the transcription step (and a speaker naming step after it) is taken as
 * reviewed, the steps after it run again. The same key and request replay the
 * accepted run; stale revisions, a changed publication or an unsupported flow
 * layout are refused before anything is created.
 */
export async function regenerateTranscript(
  flowId: string,
  runId: string,
  stepId: string,
  body: { expected_run_revision: number; expected_correction_revision: number | null; segments_hash: string },
  idempotencyKey: string,
) {
  return request<FlowTranscriptRegenerationPublic>(
    `/api/eneo/flows/${flowId}/runs/${runId}/steps/${stepId}/transcript-regenerations/`,
    { method: "POST", headers: { "Idempotency-Key": idempotencyKey }, body: JSON.stringify(body) },
  );
}

// --- Review checkpoints ---

export async function getActiveReviewCheckpoint(flowId: string, runId: string) {
  return request<FlowRunReviewCheckpointPublic | null>(
    `/api/eneo/flows/${flowId}/runs/${runId}/review-checkpoints/active/`,
  );
}

export async function editReviewCheckpoint(
  flowId: string,
  runId: string,
  checkpointId: string,
  body: ReviewEditRequest,
) {
  return request<FlowRunReviewCheckpointPublic>(
    `/api/eneo/flows/${flowId}/runs/${runId}/review-checkpoints/${checkpointId}/`,
    { method: "PATCH", body: JSON.stringify(body) },
  );
}

export async function approveReviewCheckpoint(
  flowId: string,
  runId: string,
  checkpointId: string,
  body: ReviewApproveRequest,
) {
  return request<FlowRunReviewCheckpointPublic>(
    `/api/eneo/flows/${flowId}/runs/${runId}/review-checkpoints/${checkpointId}/approve/`,
    { method: "POST", body: JSON.stringify(body) },
  );
}

export async function rejectReviewCheckpoint(
  flowId: string,
  runId: string,
  checkpointId: string,
  body: ReviewRejectRequest,
) {
  return request<FlowRunReviewCheckpointPublic>(
    `/api/eneo/flows/${flowId}/runs/${runId}/review-checkpoints/${checkpointId}/reject/`,
    { method: "POST", body: JSON.stringify(body) },
  );
}

export async function resumeReviewCheckpoint(
  flowId: string,
  runId: string,
  checkpointId: string,
  body: ReviewResumeRequest,
  idempotencyKey: string,
) {
  return request<ReviewResumeResponse>(
    `/api/eneo/flows/${flowId}/runs/${runId}/review-checkpoints/${checkpointId}/resume/`,
    {
      method: "POST",
      headers: { "Idempotency-Key": idempotencyKey },
      body: JSON.stringify(body),
    },
  );
}
