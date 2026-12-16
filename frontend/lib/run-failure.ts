// The one owner of what a failed run says to the person: what happened, by Eneo's error code, how the input can change,
// and what the ways on call that input. Only the failed run's view reads it, so it comes with the run views
// (components/flow/RunViews) and is no part of a page that records or uploads. Which codes mean the input has to change
// is run-result.ts's (inputMustChange), which the page asks before the views have arrived.
import type { FlowRunError, RunContract, RunContractStepInput } from "./api";
import { REVIEW_EXPIRED, REVIEW_REJECTED } from "./errors";
import { formatDuration } from "./format";
import { inputMustChange, type FailedStepFiles, type InputCode } from "./run-result";
import { isAudioInput, selectRuntimeInputStep, uploadFieldSteps } from "./upload";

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
const INPUT_HINTS: Record<InputCode, string> = {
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
function fieldExplanation(code: string, field: { label: string; given: number | null }): { what: string; hint: string } | null {
  if (code === "typed_io_empty_extraction") {
    // The same code is what a step that reads each file on its own gives when its field was left empty.
    if (field.given === 0) return { what: `Fältet ${field.label} lämnades tomt, och steget behöver minst en fil.`, hint: "Lägg till en fil med läsbar text." };
    if (field.given === null) return { what: `Ingen text kunde läsas ur filerna i fältet ${field.label}.`, hint: "Varje fil behöver innehålla läsbar text." };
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
    ofField?.hint ?? (INPUT_HINTS as Record<string, string>)[error.code],
    // A count is how far the work got; where the input itself has to change there was no work to count.
    inputMustChange(error) ? null : filesRead(error, failed),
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
  return { summary, step, detail: error.message, inputMustChange: inputMustChange(error) };
}
