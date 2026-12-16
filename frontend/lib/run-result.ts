import type { FlowGraph, FlowRunError, FlowRunResult, FlowRunStep, LiveFallbackReason, ResultDelivery, RunContract } from "./api";
import { makesText } from "./flow-output";
import { uploadFieldLabel } from "./flow-session";
import { formatTimeOfDay } from "./format";
import { inputFilesRemoved, runInputFiles } from "./run-files";
import { ofContractVersion } from "./run-progress";
import { uploadFieldSteps } from "./upload";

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

/**
 * The codes of a failure where the flow could not use what it was given, so the same audio or files cannot help and the
 * way on is new input. What each says is the failed run's own text (run-failure.ts), which has one for every code here.
 */
const INPUT_CODES = [
  "typed_io_transcription_empty",
  "typed_io_empty_extraction",
  "typed_io_audio_exceeds_limit",
  "typed_io_transcript_too_large",
  "typed_io_input_too_large",
  "typed_io_input_exceeds_model_window",
] as const;
export type InputCode = (typeof INPUT_CODES)[number];

/** Whether a run's error says the input itself has to change. */
export const inputMustChange = (error: Pick<FlowRunError, "code"> | null | undefined): boolean =>
  !!error && (INPUT_CODES as readonly string[]).includes(error.code);

/**
 * The files the step a run failed at was given: how many (null once Eneo has removed any of them, since only what is left
 * can be counted), and the name of the upload field they were chosen in (null for the audio step, and for a contract that
 * is not the run's).
 */
export interface FailedStepFiles {
  given: number | null;
  field: string | null;
}

/**
 * What the step a run failed at was given, read from the run's own steps (Eneo lists every step of a run, also one that
 * never ran, with the files it was started with) and the run's version of the contract. An error always has its step's
 * order but not always its id, so the order finds the step where there is none. Null when the error names no step, or the
 * run's steps do not list it: nothing is then said of its files.
 */
export function failedStepFiles(
  error: Pick<FlowRunError, "step_id" | "step_order"> | null | undefined,
  contract: RunContract | null,
  steps: readonly FlowRunStep[],
): FailedStepFiles | null {
  if (!error?.step_id && error?.step_order == null) return null;
  const failed = steps.find((step) => (error.step_id ? step.step_id === error.step_id : step.step_order === error.step_order));
  if (!failed) return null;
  const given = inputFilesRemoved([failed]) ? null : (runInputFiles([failed])[0]?.fileIds.length ?? 0);
  const fields = uploadFieldSteps(contract);
  const field = fields.find((step) => step.step_id === failed.step_id);
  return { given, field: field ? uploadFieldLabel(field, fields) : null };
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
