/**
 * The one path from input to an Eneo run: upload each file to the step it is
 * for (the primary input step's, then each upload field's), then start the run
 * with every step's files in order. Network failures, 408,
 * 429 and 5xx are retried with backoff (1 s doubling to 60 s), sooner when the
 * connection comes back; any other 4xx stops with Eneo's typed error. A module
 * whose upload places are all taken (uploads_busy) is waited for at its own pace:
 * without an end where the try sends no file (an upload in parts asks for its
 * place first), within the four tries where it sends the file again. Run creation
 * keeps one idempotency key across retries, so a lost response never starts a second run.
 */

import {
  ApiError,
  deriveRunIdempotencyKey,
  getRunContract,
  retryFlowRunFromFailedStep,
  sendsInParts,
  startRun,
  uploadAborted,
  uploadStepRuntimeFile,
  type FlowRunPublic,
  type FlowRunStep,
  type Json,
  type RunContract,
  type UploadHandle,
} from "./api";
import { friendlyError, INPUT_GONE, TOO_MANY_RUNS } from "./errors";
import { filledValue, labelsSpeakers, oneRecordingLimitSeconds, speakerLabelsFor } from "./flow-session";
import type { OnlineStatus } from "./online-status";
import { formatBytes, formatDuration } from "./format";
import { ALREADY_SENT, IN_USE_ELSEWHERE, NOT_ON_DEVICE, type RecordingStore, type RunRequest } from "./recording-store";
import { inputFilesRemoved, runInputFiles } from "./run-files";
import { markUploadStep, selectRuntimeInputStep, uploadSteps } from "./upload";

const MAX_RETRY_DELAY_MS = 60_000;

export type RetryWait =
  | {
      /** When the next try is made by itself; null when it waits for the person (`retryNow`). */
      retryAt: number | null;
      retryNow: () => void;
      busySince?: undefined;
    }
  | {
      /**
       * The module's upload places are all taken (uploads_busy), since then: the next try is made by itself, and only a
       * cancel ends the wait. Nothing to press: the network is not the cause, and a try sooner finds no place either.
       */
      busySince: number;
      retryAt: number;
      retryNow?: undefined;
    };

interface RetryOptions {
  online: OnlineStatus;
  signal?: AbortSignal;
  /** A wait before the next attempt began (or ended, with null). */
  onWait?: (wait: RetryWait | null) => void;
  /** Tries a server answering with errors gets; unlimited unless given. An answer that the module is full is one only with `fileInEachTry`. */
  maxServerErrorTries?: number;
  /** Each try sends the whole file again, so waiting for a place without end would send it without end. */
  fileInEachTry?: boolean;
  /** Tries made by themselves; after them the wait is the person's (`retryNow`), with nothing given up. Unlimited unless given. */
  maxAutoTries?: number;
}

function isRetryable(error: unknown): boolean {
  if (error instanceof ApiError) {
    if (error.code === "upload_forward_failed") return false;
    if (error.status === 0) return error.code === "network_error";
    return error.status === 408 || error.status === 429 || error.status >= 500;
  }
  // fetch rejects with a TypeError when the network is down.
  return error instanceof TypeError;
}

// Bound retries against a failing server. Large uploads resume at the last confirmed byte;
// small multipart uploads send the file again. Polling and run requests can wait longer.
const UPLOAD_SERVER_ERROR_TRIES = 4;

/**
 * An upload that never began, or stopped moving before its last byte (`api.ts`), waits as a lost connection does: on a
 * weak link `navigator.onLine` stays true, and progress between stalls is no server failing. The module's word for the
 * same, when it heard no byte for its quiet time first (upload_receive_idle), is waited out alike. One that sent every
 * byte and heard nothing (server_not_responding), or that the module's receipt ran out of time for, counts.
 */
const STALLS = new Set(["not_started", "stalled", "upload_receive_idle"]);

const serverError = (error: unknown) =>
  error instanceof ApiError && (error.status === 408 || error.status >= 500) && !STALLS.has(error.code ?? "");

/**
 * The module has no free upload place: it works, and is full. A place can rightly stay taken for up to an hour (the
 * receipt and the forward to Eneo, 1800 s each), so no end of a wait that sends no file can be derived; the person sees
 * how long it has waited, and cancels when they choose.
 */
const uploadsBusy = (error: unknown): error is ApiError => error instanceof ApiError && error.code === "uploads_busy";
const BUSY_PACE_MS = [5_000, 15_000, 30_000];
const BUSY_CAP_MS = 30_000;

/**
 * The wait before the next try for a place: 5 s, 15 s, then 30 s on, spread, never sooner than the module asks, and
 * never past half a minute, whatever the module asks or the spread adds.
 */
const busyDelay = (waited: number, error: ApiError) => {
  const asked = error.retryAfterMs ?? 0;
  const wait = Math.max(asked, spread(Math.max(asked, BUSY_PACE_MS[Math.min(waited, BUSY_PACE_MS.length - 1)])));
  return Math.min(BUSY_CAP_MS, wait);
};

/** Spread by about a fifth either way, so many who wait do not all ask again at the same moment. */
const spread = (delayMs: number) => Math.round(delayMs * (0.8 + 0.4 * Math.random()));

export async function withRetry<T>(op: () => Promise<T>, opts: RetryOptions): Promise<T> {
  let serverErrors = 0;
  let attempt = 0;
  let busyWaits = 0;
  let busySince: number | null = null;
  for (;;) {
    // A cancel between attempts, or before the first, sends nothing more.
    if (opts.signal?.aborted) throw uploadAborted();
    try {
      return await op();
    } catch (error) {
      if (opts.signal?.aborted || !isRetryable(error)) throw error;
      const full = uploadsBusy(error);
      const counted = serverError(error) && (!full || opts.fileInEachTry);
      if (counted && ++serverErrors >= (opts.maxServerErrorTries ?? Infinity)) throw error;
      if (full) {
        busySince ??= Date.now();
        await waitForPlace(busyDelay(busyWaits++, error), busySince, opts);
        continue;
      }
      const byItself = attempt + 1 < (opts.maxAutoTries ?? Infinity);
      await waitToRetry(byItself ? Math.min(MAX_RETRY_DELAY_MS, 1_000 * 2 ** attempt) : null, opts);
      attempt += 1;
    }
  }
}

/** A wait that a timer ends, a cancel ends at once with uploadAborted, and `listen` may end sooner. */
function wait(
  delayMs: number | null,
  shown: (end: () => void) => RetryWait,
  { signal, onWait }: RetryOptions,
  listen: (end: () => void) => () => void = () => () => undefined,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error?: ApiError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stopListening();
      signal?.removeEventListener("abort", cancel);
      onWait?.(null);
      if (error) reject(error);
      else resolve();
    };
    const end = () => finish();
    const cancel = () => finish(uploadAborted());
    const timer = delayMs === null ? undefined : setTimeout(end, delayMs);
    const stopListening = listen(end);
    signal?.addEventListener("abort", cancel, { once: true });
    onWait?.(shown(end));
  });
}

function waitToRetry(delayMs: number | null, opts: RetryOptions): Promise<void> {
  return wait(
    delayMs,
    (retryNow) => ({ retryAt: delayMs === null ? null : Date.now() + delayMs, retryNow }),
    opts,
    // The connection back ends the wait: a network failure was its cause.
    (end) => opts.online.subscribe((isOnline) => isOnline && end()),
  );
}

/** Neither the connection coming back nor a press ends it: the module is full, not unreachable. */
function waitForPlace(delayMs: number, busySince: number, opts: RetryOptions): Promise<void> {
  return wait(delayMs, () => ({ busySince, retryAt: Date.now() + delayMs }), opts);
}

interface SubmitFile {
  blob: Blob;
  filename: string;
  /** Set when an earlier send already uploaded this file. */
  fileId?: string | null;
  /** An earlier send's upload in parts of this file, unfinished: continued where the module has it. */
  upload?: UploadHandle | null;
}

/** How far the send's files have gone; all null while an upload an earlier send began waits before the module has said. */
export type SubmitProgress =
  | { filename: string; loaded: number; total: number; percent: number }
  | { filename: string; loaded: null; total: null; percent: null };

export interface SubmitDeps {
  upload: typeof uploadStepRuntimeFile;
  startRun: typeof startRun;
}

/** The files for one of the flow's upload fields: uploaded to that step, and sent in its own entry of step_inputs. */
export interface StepFiles {
  stepId: string;
  files: Pick<SubmitFile, "blob" | "filename" | "fileId">[];
}

interface SubmitBase extends RetryOptions {
  flowId: string;
  contract: RunContract;
  /** The primary input step (selectRuntimeInputStep), which `files` are for. */
  stepId: string | null;
  files: SubmitFile[];
  /** The upload fields' files, per step. Sent after the primary step's, so a recording's parts go first. */
  stepFiles?: StepFiles[];
  inputPayload: Record<string, unknown>;
  onProgress?: (progress: SubmitProgress) => void;
  onUploaded?: (index: number, fileId: string) => void | Promise<void>;
  /** One of an upload field's files is uploaded. Its id belongs to that step. */
  onStepFileUploaded?: (stepId: string, index: number, fileId: string) => void | Promise<void>;
  /** The file's upload in parts was made or asked to complete (its handle to keep), or is gone (null). */
  onUploadHandle?: (index: number, handle: UploadHandle | null) => Promise<void>;
  /** The run's speaker-label choice; only when the contract makes it selectable. */
  speakerLabels?: boolean;
  /** An upper bound on the speakers, as max_speakers; left out, Eneo uses the flow's own count field or decides. */
  maxSpeakers?: number;
  /**
   * The files are a recording streamed to live text as it was made (Strömma): its live text is the transcript asked
   * for, and when Eneo cannot use it the run says why. Whatever became of the live session.
   */
  streamed?: boolean;
  /** Eneo's stored live transcript of the streamed files, the parts of one recording in order; sent only with `streamed`. */
  liveTranscriptId?: string | null;
  /** The files are the parts of one recording; sent as such only where the contract offers it. */
  singleRecording?: boolean;
  /** Every file is uploaded, and this is the run request Eneo is about to be asked. */
  onStarting?: (request: RunRequest) => void | Promise<void>;
}

/**
 * The run's key: a recording's own (`idempotencyKey`), or one derived from the request and which send this is
 * (`submissionId`, FlowSession's), so a new send of the same form is a new run.
 */
type RunKey = { idempotencyKey: string; submissionId?: never } | { submissionId: string; idempotencyKey?: never };

export type SubmitParams = SubmitBase & RunKey;

export async function submitRun(
  params: SubmitParams,
  deps: SubmitDeps = { upload: uploadStepRuntimeFile, startRun },
): Promise<FlowRunPublic> {
  const { flowId, contract, stepId, files } = params;
  const step = contract.steps_requiring_input?.find((s) => s.step_id === stepId);
  if (files.length > 0 && !stepId) {
    throw new Error("Flödet saknar ett runtime-input-steg för filen.");
  }
  if (step?.max_files != null && files.length > step.max_files) {
    throw new Error(
      `Inspelningen består av ${files.length} delar, men flödet tar bara emot ${step.max_files} filer. Spara den som filer i stället.`,
    );
  }
  const maxBytes = step?.max_file_size_bytes;
  const tooLarge = maxBytes ? files.find((file) => file.blob.size > maxBytes) : undefined;
  if (tooLarge && maxBytes) {
    throw new Error(
      `Filen är för stor (${formatBytes(tooLarge.blob.size)}). Max: ${formatBytes(maxBytes)}.`,
    );
  }

  const stepFiles = (params.stepFiles ?? []).filter((step) => step.files.length > 0);
  const everyFile = [...files, ...stepFiles.flatMap((step) => step.files)];
  const total = everyFile.reduce((sum, file) => sum + (file.fileId ? 0 : file.blob.size), 0);
  let sent = 0;
  // Whether the page has been told the send is uploading: it shows a wait, and Avbryt, only once it has.
  let reported = false;
  // The browser counts the request's own bytes (the form around a file) with the file's: never more than the files.
  const report = (filename: string, sentBytes: number) => {
    const loaded = Math.min(sentBytes, total);
    reported = true;
    params.onProgress?.({ filename, loaded, total, percent: total > 0 ? Math.round((loaded / total) * 100) : 100 });
  };

  /** One file to its own step; the id Eneo gave it, an earlier send's when it has one. */
  const uploadTo = async (
    toStep: string,
    file: SubmitFile,
    onHandle?: (handle: UploadHandle | null) => Promise<void> | undefined,
  ): Promise<string> => {
    if (file.fileId) return file.fileId;
    // An upload an earlier send began shows its progress from where the module has it, once it has said.
    if (!file.upload) report(file.filename, sent);
    // A wait before the module has said (no place for it, or no connection) is still the upload's, shown with Avbryt:
    // without a position, never a made-up one.
    const onWait = (wait: RetryWait | null) => {
      if (wait && !reported) {
        reported = true;
        params.onProgress?.({ filename: file.filename, loaded: null, total: null, percent: null });
      }
      params.onWait?.(wait);
    };
    const uploaded = await withRetry(
      () =>
        deps.upload(flowId, toStep, file.blob, file.filename, {
          signal: params.signal,
          runtimeUploadPolicy: contract.runtime_upload_policy,
          onProgress: ({ loaded }) => report(file.filename, sent + loaded),
          resume: file.upload,
          onHandle: async (handle) => onHandle?.(handle),
        }),
      // A lost connection is still waited out; the file stays on the device either way.
      { ...params, onWait, maxServerErrorTries: UPLOAD_SERVER_ERROR_TRIES, fileInEachTry: !sendsInParts(file.blob) },
    );
    sent += file.blob.size;
    return uploaded.id;
  };

  const fileIds: string[] = [];
  for (const [index, file] of files.entries()) {
    const fileId = await uploadTo(stepId!, file, (handle) => params.onUploadHandle?.(index, handle));
    fileIds.push(fileId);
    if (!file.fileId) await params.onUploaded?.(index, fileId);
  }
  const stepInputs: Record<string, Json> = {};
  if (fileIds.length > 0) {
    // What only a recording says of its files goes on the primary step's entry, never on a field's.
    const input: Json = { file_ids: fileIds };
    if (params.streamed) {
      input.streamed = true;
      if (params.liveTranscriptId) input.live_transcript_id = params.liveTranscriptId;
    }
    if (fileIds.length > 1 && params.singleRecording && contract.transcription?.single_recording) {
      input.single_recording = true;
    }
    stepInputs[stepId!] = input;
  }
  for (const step of stepFiles) {
    const ids: string[] = [];
    for (const [index, file] of step.files.entries()) {
      try {
        const fileId = await uploadTo(step.stepId, file);
        ids.push(fileId);
        if (!file.fileId) await params.onStepFileUploaded?.(step.stepId, index, fileId);
      } catch (error) {
        // Whoever words the failure reads the limits of the step it was for (uploadStepOf).
        markUploadStep(error, step.stepId);
        throw error;
      }
    }
    // A step is one entry: a field that is the primary step itself (a flow without audio) has no other.
    stepInputs[step.stepId] = { file_ids: ids };
  }

  const body: Json = { expected_flow_version: contract.published_flow_version };
  if (Object.keys(stepInputs).length > 0) body.step_inputs = stepInputs;
  if (Object.keys(params.inputPayload).length > 0) body.input_payload_json = params.inputPayload;
  if (params.speakerLabels !== undefined) body.speaker_labels = params.speakerLabels;
  if (params.maxSpeakers !== undefined) body.max_speakers = params.maxSpeakers;
  // A recording's own key wins: the page hands a recording's send the same params as any other.
  const key =
    params.idempotencyKey !== undefined
      ? params.idempotencyKey
      : await deriveRunIdempotencyKey({
          flowId,
          expectedFlowVersion: contract.published_flow_version,
          body,
          submissionId: params.submissionId,
        });
  await params.onStarting?.({ body, idempotencyKey: key });
  return askRun(() => deps.startRun(flowId, body, key, params.signal), params);
}

/** The run request, tried by itself for about five minutes (1 s doubling to 60 s), then the person's to repeat. */
const RUN_START_AUTO_TRIES = 10;

/** A run request is repeated until Eneo answers, or the person cancels: giving up could leave a run the page never learned of. */
const askRun = <T>(op: () => Promise<T>, opts: RetryOptions) => withRetry(op, { ...opts, maxAutoTries: RUN_START_AUTO_TRIES });


/**
 * Sends a stored recording through `submitRun`, holding its lease so no other
 * tab sends or deletes it meanwhile. The run's idempotency key is the
 * recording's, whatever was uploaded, so Eneo makes one run per recording
 * even for a tab without Web Locks, or a send retried after a reload. Uploaded
 * parts are remembered, so a send that stops uploads only the rest next time,
 * and so is a part's unfinished upload in parts, which the next send continues
 * where the module has it; the local copy is deleted once Eneo has accepted the run.
 */
/**
 * A recording of a minute or more with under a kilobyte a minute holds no sound: Opus spends more than that on silence.
 * A microphone that gave nothing (one that ended under the recorder, a simulator's) leaves a few bytes for a whole
 * meeting, which Eneo could only fail to transcribe.
 */
function soundless(files: readonly { blob: Blob }[], parts: readonly { durationMs: number }[]) {
  const minutes = parts.reduce((sum, part) => sum + part.durationMs, 0) / 60_000;
  return minutes >= 1 && files.reduce((sum, file) => sum + file.blob.size, 0) < 1024 * minutes;
}

/** A recording is its own send: the run's key names the recording. */
type RecordingParams = Omit<SubmitBase, "files" | "onUploaded" | "onUploadHandle">;

export async function submitRecording(
  store: RecordingStore,
  id: string,
  params: RecordingParams,
  deps?: SubmitDeps,
): Promise<FlowRunPublic> {
  if (!(await store.lease(id))) throw new Error(IN_USE_ELSEWHERE);
  try {
    return await sendLeased(store, id, params, deps);
  } finally {
    store.release(id);
  }
}

/**
 * Eneo refused the parts as uploaded before it measured audio. It checks the request's key before the audio, so it
 * made no run even when an earlier answer was lost: the uploads are forgotten and go once more.
 */
const lengthUnknown = (error: unknown) =>
  error instanceof ApiError && error.code === "flow_run_audio_length_unknown";

/** Eneo's own refusal of an attempt: it looked at the request and made no run for it. */
const refusedByEneo = (error: unknown) =>
  error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 408;

async function sendLeased(
  store: RecordingStore,
  id: string,
  params: RecordingParams,
  deps?: SubmitDeps,
  uploadedAgain = false,
): Promise<FlowRunPublic> {
  const recording = await store.get(id);
  if (!recording) throw new Error(NOT_ON_DEVICE);
  // Set once Eneo is asked for the run; until it answers, the run may exist.
  let asked = recording.submission ?? null;
  // Eneo may have made the run: an earlier send asked, or an attempt here went unanswered.
  let mayExist = asked !== null;
  const attempt: SubmitDeps["startRun"] = async (...args) => {
    try {
      return await (deps?.startRun ?? startRun)(...args);
    } catch (error) {
      if (!refusedByEneo(error)) mayExist = true;
      throw error;
    }
  };
  const ask = (request: RunRequest) =>
    askRun(() => attempt(params.flowId, request.body, request.idempotencyKey, params.signal), params);
  let run: FlowRunPublic;
  try {
    if (asked) {
      // An earlier send never heard Eneo's answer: the same request gets the run it made.
      await params.onStarting?.(asked);
      run = await ask(asked);
    } else {
      // A part that ran past Eneo's time per file (a page the browser suspended past the handover) would be
      // refused only after Eneo took the run, and the device's copy with it: the recording as it is stored now
      // stays here, unsealed, where Spara ljudfil keeps it.
      const step = params.contract.steps_requiring_input?.find((input) => input.step_id === params.stepId);
      const limit = step?.max_duration_seconds;
      if (limit && recording.parts.some((part) => part.durationMs > limit * 1000)) {
        throw new Error(
          `Inspelningen är för lång för en fil: en del är längre än flödet tar emot (${formatDuration(limit * 1000)}). Spara den som fil för att behålla den.`,
        );
      }
      // Parts that go as one recording take Eneo's longest recording together.
      const whole = recording.parts.length > 1 ? oneRecordingLimitSeconds(params.contract, step) : undefined;
      if (whole && recording.parts.reduce((sum, part) => sum + part.durationMs, 0) > whole * 1000) {
        throw new Error(
          `Inspelningen är längre än flödet tar emot (${formatDuration(whole * 1000)}). Spara den som fil för att behålla den.`,
        );
      }
      // Every chunk of every part, or the integrity error: before the recording is sealed, so it stays as it is.
      const files = await store.readPartsToSend(id);
      if (files.length === 0 || soundless(files, recording.parts)) throw new Error("Inspelningen innehåller inget ljud.");
      // Sealed from here on: see `sealed`.
      await store.setState(id, "uploading");
      run = await submitRun(
        {
          ...params,
          idempotencyKey: `flow-run:recording:${id}`,
          // As it was recorded, however the live session went: Eneo uses the transcript where it can, and otherwise says why.
          streamed: recording.inputMode === "stream",
          liveTranscriptId: recording.liveTranscriptId,
          singleRecording: true,
          files: files.map((file) => {
            const { fileId, upload } = recording.parts[file.index];
            return { ...file, fileId, upload };
          }),
          onUploaded: (index, fileId) => store.setPartFileId(id, files[index].index, fileId),
          onUploadHandle: (index, handle) => store.setPartUpload(id, files[index].index, handle),
          onStarting: async (request) => {
            await store.startSubmission(id, request);
            asked = request;
            await params.onStarting?.(request);
          },
        },
        { upload: deps?.upload ?? uploadStepRuntimeFile, startRun: attempt },
      );
    }
  } catch (error) {
    // The recording's key already made a run, from another request: it is
    // sent. The copy is left as it is, sealed.
    if (error instanceof ApiError && error.code === "flow_run_idempotency_conflict") {
      throw new Error(ALREADY_SENT);
    }
    if (asked && error instanceof ApiError && error.code === "flow_run_stale_version") {
      // The flow was published again, and Eneo said so before it looked at the key, so the run may
      // exist. The request is dropped and the uploads kept: the next send, from the refreshed form
      // at the current version under the same key, makes the run if there was none, and gets a
      // conflict (already sent) if there is one. The recording stays sealed.
      await store.forgetSubmission(id);
    } else if (asked && (lengthUnknown(error) || (!mayExist && refusedByEneo(error)))) {
      // Eneo refused every attempt of this request, or refused the audio's length (see lengthUnknown),
      // so it made no run; its uploads may be what it refused. The next send uploads and asks anew;
      // the recording stays sealed.
      await store.clearFileIds(id);
      await store.setState(id, "uploading");
    }
    // Otherwise the run may exist (a 401 or 403 says nothing about it): the recording stays
    // "uploaded" with its request, which the next send repeats. A send that ended before Eneo was
    // asked stays "uploading" with what it uploaded.
    // Parts uploaded before Eneo measured audio: their uploads are forgotten above, so they go up
    // once more by themselves and the run is asked again.
    if (asked && lengthUnknown(error) && !uploadedAgain) return sendLeased(store, id, params, deps, true);
    throw error;
  }
  // Eneo has the run; tidying up the local copy must not turn it into a failure.
  await store.accept(id, run.id).catch(() => undefined);
  return run;
}

const START_AGAIN = "Starta en ny körning med samma ljud och uppgifter.";

// Why Eneo would not continue a failed run, and whether a new run with the same audio is the way on.
const RETRY_REFUSALS: Record<string, [message: string, startAgain: boolean]> = {
  flow_run_retry_source_version_stale: [
    `Flödet har ändrats sedan körningen och kan inte fortsätta där den stannade. ${START_AGAIN}`,
    true,
  ],
  flow_run_retry_nothing_to_reuse: [
    `Inget steg hann bli klart, så det finns inget att fortsätta från. ${START_AGAIN}`,
    true,
  ],
  flow_run_retry_prefix_unsupported: [
    `Det som blev klart kan inte återanvändas, så en ny körning gör om alla steg. ${START_AGAIN}`,
    true,
  ],
  flow_run_retry_source_not_failed: [`Bara en misslyckad körning kan fortsätta där den stannade. ${START_AGAIN}`, true],
  flow_run_access_denied: ["Bara den som startade körningen kan fortsätta den.", false],
  flow_run_concurrency_limit_reached: [TOO_MANY_RUNS, false],
  not_found: ["Körningen finns inte längre och kan inte fortsätta.", false],
};

type RetryOutcome =
  | { kind: "started"; run: FlowRunPublic }
  | { kind: "refused"; message: string; startAgain: boolean; chooseInput?: boolean };

/**
 * "Försök igen": Eneo continues the failed run from its first unfinished step
 * in a child run. The key names the failure, so a second press or a lost
 * response returns the same child. A refusal says why in Swedish; the
 * network and the server's own trouble keep the answer "try again later".
 * Where Eneo has removed the files the run would read again, or a new run
 * would (`steps`, the failed run's), the way on is new ones (`chooseInput`).
 */
export async function retryFailedRun(
  flowId: string,
  failedRunId: string,
  steps: readonly FlowRunStep[],
  retry: typeof retryFlowRunFromFailedStep = retryFlowRunFromFailedStep,
): Promise<RetryOutcome> {
  try {
    const { run } = await retry(flowId, failedRunId, `flow-run-retry:${failedRunId}`);
    return { kind: "started", run };
  } catch (error) {
    if (error instanceof ApiError) {
      const known = error.code ? RETRY_REFUSALS[error.code] : undefined;
      if (error.code === "flow_run_input_files_removed" || (known?.[1] && inputFilesRemoved(steps))) {
        return { kind: "refused", message: INPUT_GONE, startAgain: false, chooseInput: true };
      }
      if (known) return { kind: "refused", message: known[0], startAgain: known[1] };
      // Only the refusals above say a new run with the same input is the way on; another may be about
      // the input itself or who may run the flow, which the same input cannot answer.
      if (error.status >= 400 && error.status < 500 && error.status !== 408) {
        return { kind: "refused", message: "Körningen kunde inte fortsätta där den stannade.", startAgain: false };
      }
    }
    return { kind: "refused", message: friendlyError(error), startAgain: false };
  }
}

const INPUT_CHANGED =
  "Flödet har ändrats sedan körningen och tar nu emot andra uppgifter eller filer. Gör en ny inspelning eller välj filerna på nytt.";

/**
 * A new run with the failed run's files, already in Eneo, each at the step it was given to, its details and its
 * speaker choices, against `contract`: the way on when Eneo cannot continue the
 * run (the flow changed since, or nothing finished) and after a cancelled run.
 * Its key names the source, apart from the retry's, since the source was keyed
 * on this same body. When any step no longer fits (it takes no files now, or fewer, a step that requires files got
 * none, the run takes fewer in all) or the flow asks a detail the run lacks, the input needs another look: `review`
 * says so. Null when the run was given no files to start again with, or Eneo has removed any of them: what is left would
 * make a run of half the input that reads as if it had all of it.
 */
export function startAgainRequest(
  failed: Pick<FlowRunPublic, "id" | "input_payload_json" | "speaker_labels" | "max_speakers">,
  steps: readonly FlowRunStep[],
  contract: RunContract,
): RunRequest | { review: string } | null {
  const given = runInputFiles(steps);
  if (given.length === 0 || inputFilesRemoved(steps)) return null;
  const takes = uploadSteps(contract);
  const primary = selectRuntimeInputStep(contract);
  const payload = failed.input_payload_json ?? {};
  const fits =
    given.every(({ step, fileIds }) => {
      const now = takes.find((input) => input.step_id === step.step_id);
      return now !== undefined && fileIds.length <= (now.max_files ?? Infinity);
    }) &&
    takes.every((input) => input.required === false || given.some(({ step }) => step.step_id === input.step_id)) &&
    given.reduce((sum, { fileIds }) => sum + fileIds.length, 0) <= (contract.aggregate_max_files ?? Infinity) &&
    (contract.form_fields ?? []).every((field) => !field.required || filledValue(payload[field.name]));
  if (!fits) return { review: INPUT_CHANGED };
  const stepInputs: Record<string, Json> = {};
  for (const { step, fileIds } of given) {
    const input: Json = { file_ids: fileIds };
    // What a recording said of its files is said again only on the primary step's entry, where a recording goes.
    if (step.step_id === primary?.step_id) {
      // Parts of one recording stay one recording where the flow still takes the flag.
      if (fileIds.length > 1 && step.runtime_input_single_recording === true && contract.transcription?.single_recording === true) {
        input.single_recording = true;
      }
      // Audio streamed while recorded goes as it went, with the live transcript the run named: Eneo uses it or says why not.
      if (step.runtime_input_streamed === true) {
        input.streamed = true;
        if (step.runtime_input_live_transcript_id) input.live_transcript_id = step.runtime_input_live_transcript_id;
      }
    }
    stepInputs[step.step_id] = input;
  }
  const body: Json = { expected_flow_version: contract.published_flow_version, step_inputs: stepInputs };
  if (Object.keys(payload).length > 0) body.input_payload_json = payload;
  // The run's own choices, where the flow still lets a run make them; a choice it no longer offers is dropped.
  const option = contract.transcription?.speaker_labels;
  const labels = option?.selectable && typeof failed.speaker_labels === "boolean" ? failed.speaker_labels : null;
  if (labels !== null) body.speaker_labels = labels;
  // A bound goes top level only where the flow asks no count of its own (that one travels in the details), and only
  // to a run that labels speakers, which Eneo requires of one.
  const bound = typeof failed.max_speakers === "number" ? failed.max_speakers : null;
  if (bound !== null && contract.transcription?.max_speakers?.form_field === null && labelsSpeakers(option, speakerLabelsFor(option, labels))) {
    body.max_speakers = bound;
  }
  return { body, idempotencyKey: `flow-run-again:${failed.id}` };
}

// What Eneo answers a run started with a file it no longer has.
const INPUT_GONE_CODES = new Set(["flow_run_file_not_accessible", "flow_run_input_file_not_found"]);

type StartAgainOutcome =
  | { kind: "started"; run: FlowRunPublic; contract: RunContract }
  | { kind: "review"; message: string; contract: RunContract };

/**
 * "Starta en ny körning", against the flow as it is published now, for as
 * long as the page that asked lives: a signal that ends before, during or just
 * after a request gives null, so the page sends nothing more and neither
 * shows nor follows a run. Null too when the run was given no files to start again with.
 */
export async function startAgain(
  flowId: string,
  failed: Pick<FlowRunPublic, "id" | "input_payload_json" | "speaker_labels" | "max_speakers">,
  steps: readonly FlowRunStep[],
  opts: RetryOptions,
  deps: { getContract: typeof getRunContract } & Pick<SubmitDeps, "startRun"> = {
    getContract: getRunContract,
    startRun,
  },
): Promise<StartAgainOutcome | null> {
  try {
    // A flow published again since the run takes the new run only at its current version.
    const contract = await withRetry(() => deps.getContract(flowId), opts);
    if (opts.signal?.aborted) return null;
    const request = startAgainRequest(failed, steps, contract);
    if (!request) return null;
    if ("review" in request) return { kind: "review", message: request.review, contract };
    try {
      const run = await askRun(() => deps.startRun(flowId, request.body, request.idempotencyKey, opts.signal), opts);
      return opts.signal?.aborted ? null : { kind: "started", run, contract };
    } catch (error) {
      // Eneo no longer keeps one of the run's files, removed since the page read its steps: starting again cannot work, so
      // the page goes back to a new recording or file rather than offer the same button again.
      if (error instanceof ApiError && INPUT_GONE_CODES.has(error.code ?? "") && !opts.signal?.aborted) {
        return { kind: "review", message: INPUT_GONE, contract };
      }
      throw error;
    }
  } catch (error) {
    if (opts.signal?.aborted) return null;
    throw error;
  }
}
