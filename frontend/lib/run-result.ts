import type { FlowGraph, FlowRunError, FlowRunResult, FlowRunStep, LiveFallbackReason, ResultDelivery, RunContract, RunContractStepInput } from "./api";
import { REVIEW_EXPIRED, REVIEW_REJECTED } from "./errors";
import { makesText } from "./flow-output";
import { uploadFieldLabel } from "./flow-session";
import { formatDuration, formatTimeOfDay } from "./format";
import { runInputFiles } from "./run-files";
import { ofContractVersion } from "./run-progress";
import { isAudioInput, selectRuntimeInputStep, uploadFieldSteps } from "./upload";

interface RunResultView {
  /** Markdown att visa, eller null när resultatet inte är text. */
  text: string | null;
  /** Kort förklaring som visas före resultatet. */
  note: string | null;
}

/** Vad resultatvyn visar för Eneos typade slutresultat (`run.result`). */
export function runResultView(
  result: FlowRunResult | null | undefined,
): RunResultView {
  switch (result?.kind) {
    case "inline_text":
      return { text: result.text, note: null };
    case "file_backed_text":
      // `preview` är bara början; hela texten finns i resultatets fil, som visas under förhandsvisningen.
      return {
        text: result.preview,
        note:
          result.file.availability === "content_purged"
            ? "Texten är för lång för att visas i sin helhet, så här visas bara början. Hela texten har tagits bort och går inte längre att hämta."
            : "Texten är för lång för att visas i sin helhet, så här visas bara början. Hela texten finns i filen nedanför.",
      };
    case "structured":
      return {
        text:
          typeof result.value === "string"
            ? result.value
            : "```json\n" + JSON.stringify(result.value, null, 2) + "\n```",
        note: null,
      };
    default:
      // En artefakt är dokumentets egen fil (resultFileIds), inte text att visa. Ett resultat till en mottagare har
      // ingen text här; var utskicket står säger deliveryView.
      return { text: null, note: null };
  }
}

type DeliveryState = ResultDelivery["state"];

type DetailStatus = Extract<FlowRunResult, { kind: "outbound_http" }>["delivery_status"];

/**
 * The detail's own word, read only where the status has no state: an older Eneo, or a status row without one. A word
 * from a newer Eneo is outside the type and finds nothing here, so it stays neutral.
 */
const FROM_DETAIL: Record<DetailStatus, DeliveryState> = { pending: "sending", delivered: "delivered", dead_lettered: "dead_lettered" };

/**
 * Where a result sent to the flow's receiver stands, as the page says it: the heading and Eneo's own sentence (its
 * web's words). The status's `state` decides, the detail's `delivery_status` only when the status has none; a value the
 * module does not know is neutral (`state` null), never "sent". Null for a result that is not sent to a receiver.
 */
export function deliveryView(
  result: FlowRunResult | null | undefined,
  delivery: ResultDelivery | null | undefined,
): { state: DeliveryState | null; heading: string; note: string } | null {
  if (result?.kind !== "outbound_http") return null;
  const state = delivery?.state != null ? delivery.state : (FROM_DETAIL[result.delivery_status] ?? null);
  switch (state) {
    case "sending":
      return { state, heading: "Skickas", note: "Körningen är klar och resultatet är på väg till mottagaren." };
    case "retry_scheduled": {
      // A time that cannot be read is left out, not guessed.
      const time = delivery?.next_delivery_at ? formatTimeOfDay(delivery.next_delivery_at) : "";
      const retry = time ? `Nytt försök kl. ${time}` : "Nytt försök";
      return { state, heading: retry, note: `Mottagaren har inte bekräftat att resultatet kom fram. ${retry}.` };
    }
    case "delivered":
      return { state, heading: "Resultatet är skickat", note: "Resultatet skickades till mottagaren." };
    case "dead_lettered":
      return { state, heading: "Kunde inte skickas", note: "Eneo fick ingen bekräftelse från mottagaren. Inga fler försök är planerade." };
    default:
      return { state: null, heading: "Körningen är klar", note: "Resultatet går till mottagaren som är inställd i flödet." };
  }
}

/** The result is still on its way, and may change without the run changing (Eneo's own rule): it is worth reading again. */
export const deliveryUnderWay = (delivery: ResultDelivery | null | undefined): boolean =>
  delivery?.state === "sending" || delivery?.state === "retry_scheduled";

/** What a run makes: text (JSON shown as text), a document, or null where neither can be said. */
type RunOutput = "text" | "document" | null;

/**
 * What a run makes, for its page's words. A finished run says so in its own result, whatever version it ran:
 * text (inline, file-backed or structured) or a file. A run without one (failed, cancelled) is read from the
 * contract, only of its own version and only as it states the delivery (`makesText`). Null, neutral words, where
 * neither says: an output sent on, another version, a delivery not stated.
 */
export function runOutput(
  run: { flow_version?: number | null; result?: FlowRunResult | null },
  contract: Pick<RunContract, "published_flow_version" | "final_output"> | null | undefined,
): RunOutput {
  switch (run.result?.kind) {
    case "inline_text":
    case "file_backed_text":
    case "structured":
      return "text";
    case "artifact":
      return "document";
    case "outbound_http":
      return null;
  }
  if (!ofContractVersion(run, contract)) return null;
  return makesText(contract?.final_output) ? "text" : contract?.final_output?.delivery === "artifact" ? "document" : null;
}

/** The words for what a run makes: "texten", "dokumentet" or, neutral, "resultatet"; its tab and its two headings. */
export function outputWords(output: RunOutput) {
  const [thing, tab, gender] =
    output === "text" ? ["texten", "Text", "klar"] : output === "document" ? ["dokumentet", "Dokument", "klart"] : ["resultatet", "Resultat", "klart"];
  const named = thing[0].toUpperCase() + thing.slice(1);
  return { thing, named, tab, ready: `${named} är ${gender}`, failed: `${named} kunde inte skapas` };
}

/** The files Eneo names as the run's result (the final step's, or the whole text's), apart from every other run file. */
export function resultFileIds(result: FlowRunResult | null | undefined): string[] {
  if (result?.kind === "artifact") return result.files.map((file) => file.file_id);
  if (result?.kind === "file_backed_text") return [result.file.file_id];
  return [];
}

const CANCELLED = "Körningen avbröts innan den blev klar.";
const TOO_LARGE = "Inspelningen eller filen är större än flödet klarar.";
// Eneo's audio ceilings (a duration, or the decoded bytes it stands for) both measure how long the audio is.
const TOO_LONG = "Inspelningen eller filen är längre än flödet klarar.";
const SERVICE_UNAVAILABLE = "Tjänsten svarade inte eller var överbelastad.";
const STOPPED = "Körningen tog för lång tid eller slutade svara och avbröts.";

// Vad som hände, för Eneos slutfelskoder som användaren av modulen kan förstå.
// Råd om att köra igen står inte här: det följer bara `retryable`.
const RUN_ERROR_EXPLANATIONS: Record<string, string> = {
  flow_run_cancelled: CANCELLED,
  flow_run_user_cancelled: CANCELLED,
  flow_review_rejected: REVIEW_REJECTED,
  flow_review_expired: REVIEW_EXPIRED,
  flow_run_abandoned:
    "Körningen väntade för länge på att fortsätta och avslutades.",
  typed_io_transcription_failed: "Transkriberingen av ljudet misslyckades.",
  typed_io_transcription_empty: "Transkriberingen gav ingen text.",
  // The text is there and only the labelling failed; whether running again can help is Eneo's `retryable`.
  typed_io_speaker_identification_failed: "Transkriberingen blev klar, men talarna kunde inte märkas upp.",
  // One sentence whichever service is missing (`details.speaker_service_gap`): the way on is the same.
  typed_io_speaker_service_unavailable:
    "Flödet behöver märka upp talare, men tjänsten som gör det gick inte att använda. Bara den som ansvarar för flödet kan rätta det.",
  typed_io_empty_extraction: "Ingen text kunde läsas ur filen.",
  typed_io_audio_exceeds_limit: TOO_LONG,
  typed_io_transcript_too_large: TOO_LARGE,
  typed_io_input_too_large: TOO_LARGE,
  typed_io_input_exceeds_model_window: TOO_LARGE,
  flow_provider_rate_limited: SERVICE_UNAVAILABLE,
  flow_provider_unavailable: SERVICE_UNAVAILABLE,
  typed_io_transcription_model_unavailable: SERVICE_UNAVAILABLE,
  flow_worker_stalled: STOPPED,
  flow_task_timeout: STOPPED,
  flow_step_timeout: STOPPED,
  flow_llm_request_timeout: STOPPED,
};

// Hur indata kan ändras när flödet inte kunde använda den. Det säger inget om
// att köra igen: arbete kan redan ha gjorts, så det rådet följer `retryable`.
const SHORTER_PARTS = "Dela upp inspelningen eller filen i kortare delar.";
const INPUT_HINTS: Record<string, string> = {
  typed_io_transcription_empty: "Inspelningen kan sakna tal.",
  typed_io_empty_extraction: "Filen behöver innehålla läsbar text.",
  typed_io_audio_exceeds_limit: SHORTER_PARTS,
  typed_io_transcript_too_large: SHORTER_PARTS,
  typed_io_input_too_large: SHORTER_PARTS,
  typed_io_input_exceeds_model_window: SHORTER_PARTS,
};

// Eneo sätter `retryable` bara när inget arbete hann tas emot och inget
// hände utanför Eneo; annars kan en ny körning göra om arbete som redan gjorts.
const RETRY_ADVICE = "Det går bra att försöka igen om en stund.";
const CHECK_FIRST_ADVICE =
  "Titta efter vad som hann bli klart innan du försöker igen, eller kontakta den som ansvarar för Eneo i din verksamhet och uppge körnings-ID:t.";

/**
 * The files the step a run failed at was given: how many, and the name of the upload field they were chosen in (null
 * for the audio step, and for a contract that is not the run's).
 */
export interface FailedStepFiles {
  given: number;
  field: string | null;
}

/**
 * What the step a run failed at was given, read from the run's own steps (Eneo lists every step of a run, also one that
 * never ran, with the files it was started with) and the run's version of the contract. Null when the error names no
 * step, or the run's steps do not list it: nothing is then said of its files.
 */
export function failedStepFiles(
  error: Pick<FlowRunError, "step_id"> | null | undefined,
  contract: RunContract | null,
  steps: readonly FlowRunStep[],
): FailedStepFiles | null {
  const stepId = error?.step_id;
  if (!stepId || !steps.some((step) => step.step_id === stepId)) return null;
  const given = runInputFiles(steps).find(({ step }) => step.step_id === stepId)?.fileIds.length ?? 0;
  const fields = uploadFieldSteps(contract);
  const field = fields.find((step) => step.step_id === stepId);
  return { given, field: field ? uploadFieldLabel(field, fields) : null };
}

/**
 * What a failed run's ways on call the run's input: the button back to the form, and what a new run uses again. The
 * button names what has to change (the failed field's files, else the audio); a flow without audio has only files.
 */
export function failureInputWords(contract: RunContract | null, failed: FailedStepFiles | null): { choose: string; same: string } {
  // A run whose contract is not known, and a flow that takes no file at all, read as they always have.
  const primary = contract ? selectRuntimeInputStep(contract) : null;
  const audio = !primary || isAudioInput(primary);
  const files = uploadFieldSteps(contract).length > 0;
  return {
    choose: failed?.field != null || !audio ? "Välj nya filer" : "Välj nytt ljud",
    same: !audio ? "samma filer" : files ? "samma ljud och filer" : "samma ljud",
  };
}

/** What a field's step could not use, in the field's name: Eneo names the step, never the file. */
function fieldExplanation(code: string, field: { label: string; given: number }): { what: string; hint: string } | null {
  if (code === "typed_io_empty_extraction") {
    // The same code is what a step that reads each file on its own gives when its field was left empty.
    if (field.given === 0) return { what: `Fältet ${field.label} lämnades tomt, och steget behöver minst en fil.`, hint: "Lägg till en fil med läsbar text." };
    return field.given === 1
      ? { what: `Ingen text kunde läsas ur filen i fältet ${field.label}.`, hint: "Filen behöver innehålla läsbar text." }
      : {
          what: `Ingen text kunde läsas ur minst en av filerna i fältet ${field.label}.`,
          hint: "Varje fil behöver innehålla läsbar text. Eneo säger inte vilken fil det gäller.",
        };
  }
  // More files than the step reads, or more text than it takes: fewer or smaller files, never "shorter parts".
  if (code === "typed_io_input_too_large" || code === "typed_io_input_exceeds_model_window") {
    return { what: `Filerna i fältet ${field.label} är fler eller större än steget klarar.`, hint: "Välj färre eller mindre filer." };
  }
  return null;
}

/**
 * How far a step that reads its files one at a time got (`details.completed_items` of `total_items`), which Eneo says
 * only once the run has failed. Eneo counts whatever a step works through in turn (files, the items of a list, the
 * parts of a long text), so the count is files only when it is of as many as the step was given. The step's try is all
 * or nothing: run again, it starts from its first file.
 */
function filesRead(error: FlowRunError, failed: FailedStepFiles | null): string | null {
  const done = error.details?.completed_items;
  const total = error.details?.total_items;
  if (typeof done !== "number" || typeof total !== "number" || !Number.isInteger(done) || !Number.isInteger(total)) return null;
  if (total < 1 || done < 0 || done >= total || total !== failed?.given) return null;
  const read = done > 0 ? `läsa ${done} av ${total} filer` : total === 1 ? "inte läsa filen" : `inte läsa någon av de ${total} filerna`;
  return `Steget hann ${read}, och börjar om från den första när det körs igen.`;
}

export interface RunErrorView {
  /** Vad som hände och ev. hur indata kan ändras, valt utifrån `code`; råd om att köra igen utifrån `retryable`. */
  summary: string;
  /** "Steg 2, Sammanfattning" när felet hör till ett steg. */
  step: string | null;
  /** Eneos tekniska beskrivning. Visas som detalj, tolkas aldrig. */
  detail: string;
  /** Flödet kunde inte använda indata, så en ny körning med samma ljud hjälper inte. */
  inputMustChange: boolean;
}

/**
 * Vad resultatvyn visar för Eneos typade slutfel (`run.error`); stegens namn efter deras ordning. `input` is the
 * audio step of the run's own version of the contract, whose limit a run that was too long is told. `failed` is what
 * the failed step was given (failedStepFiles): the files of an upload field are then what the sentence is about.
 */
export function runErrorView(
  error: FlowRunError,
  stepLabels: Record<number, string> = {},
  input: Pick<RunContractStepInput, "max_duration_seconds"> | null = null,
  failed: FailedStepFiles | null = null,
): RunErrorView {
  const limit = input?.max_duration_seconds;
  const ofField = failed && failed.field !== null ? fieldExplanation(error.code, { label: failed.field, given: failed.given }) : null;
  const explanation =
    ofField?.what ??
    (error.code === "typed_io_audio_exceeds_limit" && limit
      ? `${TOO_LONG.slice(0, -1)} (högst ${formatDuration(limit * 1_000)}).`
      : (RUN_ERROR_EXPLANATIONS[error.code] ?? "Körningen kunde inte slutföras."));
  const summary = [
    explanation,
    ofField?.hint ?? INPUT_HINTS[error.code],
    // A count is how far the work got; where the input itself has to change there was no work to count.
    error.code in INPUT_HINTS ? null : filesRead(error, failed),
    error.retryable ? RETRY_ADVICE : CHECK_FIRST_ADVICE,
  ]
    .filter(Boolean)
    .join(" ");
  const stepName =
    error.details?.step_description ??
    (error.step_order ? stepLabels[error.step_order] : undefined);
  const step = error.step_order
    ? [`Steg ${error.step_order}`, stepName].filter(Boolean).join(", ")
    : null;
  return { summary, step, detail: error.message, inputMustChange: error.code in INPUT_HINTS };
}

// Eneo's own words for each reason (web-next's run page), so a person reads the same in both.
const LIVE_FALLBACK_REASONS: Record<LiveFallbackReason, string> = {
  not_received: "Körningen fick ingen färdig livetext.",
  not_found: "Livetexten hittades inte.",
  already_bound: "Livetexten hör redan till andra ljudfiler.",
  files_mismatch: "Livetexten stämmer inte med ljudfilerna.",
  unavailable: "Modellen som skrev livetexten är inte längre tillgänglig.",
  no_timing: "Livetexten saknar tidsstämplar.",
  duration_mismatch: "Ljudfilerna är inte lika långa som ljudet livetexten skrevs från.",
};

/**
 * Why a step's streamed audio was not written by its live text, and which model wrote it, writes it (`going`, while the
 * run goes and the step runs) or was to: on a finished run and on one that failed or was cancelled. It says the files
 * were transcribed only once Eneo says the transcription model wrote the transcript. Null when no step's live text went
 * unused.
 */
export function liveFallbackNotice(steps: readonly FlowRunStep[], going = false): { title: string; description: string } | null {
  const step = steps.find((candidate) => candidate.live_fallback_reason);
  if (!step?.live_fallback_reason) return null;
  const model = step.transcript_model_name;
  const transcribed = !model
    ? null
    : step.transcript_origin === "batch"
      ? `Ljudfilerna transkriberades med ${model} i stället.`
      : going && step.status === "running"
        ? `Ljudfilerna transkriberas med ${model} i stället.`
        : `Ljudfilerna skulle transkriberas med ${model} i stället.`;
  return {
    title: "Livetexten kunde inte användas",
    description: [LIVE_FALLBACK_REASONS[step.live_fallback_reason], transcribed].filter(Boolean).join(" "),
  };
}

/**
 * The same while the run goes: the run-pinned graph says which step decided against its live text and how far the step
 * is, and the step results read when it decided (RunSnapshot) name the model.
 */
export function goingLiveFallbackNotice(graph: FlowGraph | null, steps: readonly FlowRunStep[]) {
  const node = graph?.nodes.find((candidate) => candidate.live_fallback_reason);
  if (!node) return null;
  const read = steps.find((step) => step.step_id === node.id);
  const status = node.run_status ?? "";
  const step: FlowRunStep = {
    id: node.id,
    step_id: node.id,
    status,
    live_fallback_reason: node.live_fallback_reason,
    // A step that decided against its live text and is done was transcribed by the model.
    transcript_origin: status === "completed" ? "batch" : null,
    transcript_model_name: read?.transcript_model_name,
  };
  return liveFallbackNotice([step], true);
}
