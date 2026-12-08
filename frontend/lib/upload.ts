import type {
  FlowRuntimeUploadPolicy,
  RunContract,
  RunContractStepInput,
} from "./api";

const MEBIBYTE_BYTES = 1024 * 1024;
const FALLBACK_UPLOAD_MIN_TIMEOUT_SECONDS = 120;
const FALLBACK_UPLOAD_SECONDS_PER_MEBIBYTE = 4;
const FALLBACK_UPLOAD_MAX_TIMEOUT_SECONDS = 1800;
const FALLBACK_UPLOAD_IDLE_TIMEOUT_SECONDS = 120;

function positiveFinite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : null;
}

export function resolveRuntimeUploadInitialTimeoutMs(
  fileSizeBytes: number,
  policy: FlowRuntimeUploadPolicy | null | undefined,
): number {
  const minSeconds =
    positiveFinite(policy?.min_timeout_seconds) ??
    FALLBACK_UPLOAD_MIN_TIMEOUT_SECONDS;
  const secondsPerMebibyte =
    positiveFinite(policy?.seconds_per_mebibyte) ??
    FALLBACK_UPLOAD_SECONDS_PER_MEBIBYTE;
  const maxSeconds =
    positiveFinite(policy?.max_timeout_seconds) ??
    FALLBACK_UPLOAD_MAX_TIMEOUT_SECONDS;

  const sizeMebibytes = Math.max(0, fileSizeBytes) / MEBIBYTE_BYTES;
  const estimatedSeconds = Math.ceil(sizeMebibytes * secondsPerMebibyte);
  const clampedSeconds = Math.min(
    maxSeconds,
    Math.max(minSeconds, estimatedSeconds),
  );
  return clampedSeconds * 1000;
}

export function resolveRuntimeUploadIdleTimeoutMs(
  policy: FlowRuntimeUploadPolicy | null | undefined,
): number {
  const idleSeconds =
    positiveFinite(policy?.idle_timeout_seconds) ??
    FALLBACK_UPLOAD_IDLE_TIMEOUT_SECONDS;
  return idleSeconds * 1000;
}

/**
 * How long to wait for the answer once every byte is sent: Eneo measures audio before it answers and says how long
 * that may take. An Eneo that says nothing gets the longer of the start and idle waits.
 */
export function resolveRuntimeUploadResponseTimeoutMs(
  fileSizeBytes: number,
  policy: FlowRuntimeUploadPolicy | null | undefined,
): number {
  const seconds = positiveFinite(policy?.response_timeout_seconds);
  return seconds !== null
    ? seconds * 1000
    : Math.max(resolveRuntimeUploadInitialTimeoutMs(fileSizeBytes, policy), resolveRuntimeUploadIdleTimeoutMs(policy));
}

export function baseMimetype(mime: string): string {
  return mime.split(";")[0].trim().toLowerCase();
}

export function isMimeAllowed(
  mime: string,
  accepted: string[] | undefined,
): boolean {
  if (!accepted || accepted.length === 0) return true;
  const normalized = mime.trim().toLowerCase();
  const base = baseMimetype(normalized);
  return accepted.some((candidate) => {
    const allowed = candidate.trim().toLowerCase();
    if (allowed === "*/*") return true;
    if (allowed.endsWith("/*")) return base.startsWith(allowed.slice(0, -1));
    return allowed === normalized || allowed === base;
  });
}

export function pickSupportedAudioMimetype(
  accepted: string[] | undefined,
  isTypeSupported: (mime: string) => boolean,
): string | null {
  const preferred = [
    "audio/webm;codecs=opus",
    "audio/webm",
    "audio/ogg;codecs=opus",
    "audio/ogg",
    "audio/mp4",
    "audio/mpeg",
  ];
  const candidates = [...preferred, ...(accepted ?? [])].filter(
    (mime, index, all) =>
      all.indexOf(mime) === index && isMimeAllowed(mime, accepted),
  );

  for (const mime of candidates) {
    try {
      if (isTypeSupported(mime)) return mime;
    } catch {
      // Some browser implementations throw for unknown MIME strings.
    }
  }
  return null;
}

export function extensionForAudioMime(mime: string): string {
  if (mime.includes("webm")) return "webm";
  if (mime.includes("ogg")) return "ogg";
  if (mime.includes("mp4")) return "m4a";
  if (mime.includes("mpeg")) return "mp3";
  if (mime.includes("wav")) return "wav";
  return "bin";
}

export function isRuntimeFileInput(
  inputFormat: string | null | undefined,
): boolean {
  return ["audio", "document", "file", "image"].includes(
    inputFormat?.toLowerCase() ?? "",
  );
}

/** Whether a step takes audio: the one kind of input that can be recorded, and that Eneo measures and transcribes. */
export function isAudioInput(step: Pick<RunContractStepInput, "input_format"> | null | undefined): boolean {
  return step?.input_format?.toLowerCase() === "audio";
}

/** The steps a run gives input to, in the flow's order. */
function inputSteps(contract: RunContract | null): RunContractStepInput[] {
  return [...(contract?.steps_requiring_input ?? [])].sort((a, b) => {
    const aOrder = a.step_order ?? Number.MAX_SAFE_INTEGER;
    const bOrder = b.step_order ?? Number.MAX_SAFE_INTEGER;
    if (aOrder !== bOrder) return aOrder - bOrder;
    return a.step_id.localeCompare(b.step_id);
  });
}

/** Every step of the flow that takes files, in the flow's order. A run sends each its own files (`step_inputs`). */
export function uploadSteps(contract: RunContract | null): RunContractStepInput[] {
  return inputSteps(contract).filter((step) => isRuntimeFileInput(step.input_format));
}

/**
 * The flow's primary input step: the one a recording belongs to, and whose limits the recorder, live text and the
 * transcript's views read. Its audio step when it has one, wherever that stands among the flow's steps; else its first
 * step that takes files. The flow's other file steps are `uploadFieldSteps`.
 */
export function selectRuntimeInputStep(
  contract: RunContract | null,
): RunContractStepInput | null {
  const files = uploadSteps(contract);
  return files.find(isAudioInput) ?? files[0] ?? inputSteps(contract)[0] ?? null;
}

/**
 * The steps the setup shows as upload fields, one each, in the flow's order: every step that takes files but an audio
 * primary step, whose ways in are the recorder and its own drop zone. A flow without audio is a list of these.
 */
export function uploadFieldSteps(contract: RunContract | null): RunContractStepInput[] {
  const primary = selectRuntimeInputStep(contract);
  return uploadSteps(contract).filter((step) => !(isAudioInput(primary) && step.step_id === primary?.step_id));
}

// Which step's upload an error was the answer to, for the errors of the flow's upload fields: what the person is told
// (the step's own limit, what it takes) is that step's, never the primary step's.
const failedUploadSteps = new WeakMap<object, string>();

export function markUploadStep(error: unknown, stepId: string): void {
  if (typeof error === "object" && error !== null) failedUploadSteps.set(error, stepId);
}

/** The upload field's step a failed send stopped at (`markUploadStep`), or null: the primary step's, or no upload's. */
export function uploadStepOf(error: unknown): string | null {
  return typeof error === "object" && error !== null ? (failedUploadSteps.get(error) ?? null) : null;
}
