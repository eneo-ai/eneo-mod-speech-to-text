/**
 * The one owner of the flow page's input side: how the audio comes in
 * (Strömma, Spela in, Ladda upp), the files of the flow's upload fields (one
 * field for each further step that takes files, and for every file step of a
 * flow without audio), the details the flow asks for, the speaker choice, and
 * the phase from setup to a recording that is ready to become a document.
 * Capturing belongs to the RecordingCapture this class owns; the phase is
 * read from it and never copied. Upload, run and result belong to the page's
 * run code.
 */

import {
  ApiError,
  type FlowTranscriptionContract,
  type FormField,
  type RunContract,
  type RunContractStepInput,
} from "./api";
import { clearDraft, readDraft, writeDraft, type DraftStorage } from "./drafts";
import { isRecord } from "./is-record";
import { errorAdvice } from "./errors";
import { keepLastNames, participantsOf, splitNames } from "./participants";
import { END_UNCONFIRMED, RecordingCapture, type CaptureDeps, type CaptureLimits } from "./recording-session";
import { ALREADY_SENT, IN_USE_ELSEWHERE, type RecordingStore, type StoredRecording } from "./recording-store";
import { formatBytes, formatDuration } from "./format";
import type { LivePiece, LiveSnapshot } from "./live-transcriber";
import { baseMimetype, isAudioInput, isMimeAllowed, isRuntimeFileInput, selectRuntimeInputStep, uploadFieldSteps, uploadStepOf } from "./upload";
import type { KeyValueStorage } from "./browser-storage";
import { createActionLabel, makesText } from "./flow-output";
import { lastFlowKey } from "./last-used-flow";

export type InputMode = "stromma" | "spela-in" | "ladda-upp";
export type SessionPhase = "setup" | "starting" | "recording" | "paused" | "interrupted" | "ready";
export type DetailValue = string | string[];

/** What happened, and what to do next. */
export interface Problem {
  title: string;
  detail?: string;
  /** Offer "Försök igen". */
  retry?: boolean;
  /** Offer the way back to the flows. */
  back?: boolean;
  /** Eneo already has a run for the recording: show the earlier runs, and offer deleting the copy. */
  sent?: boolean;
}

export interface ChosenFile {
  blob: Blob;
  filename: string;
  /** Known once the browser has read the file's header. */
  durationMs?: number | null;
}

export interface SubmitRequest {
  input: { kind: "recording"; recording: StoredRecording } | ({ kind: "file" } & ChosenFile) | null;
  /** The files of the flow's upload fields (uploadFieldSteps), per step in the flow's order; a field with none is left out. */
  stepFiles: { stepId: string; files: readonly ChosenFile[] }[];
  /** The details as the run's input_payload_json. */
  payload: Record<string, unknown>;
  /** Sent only when the contract lets the run choose. */
  speakerLabels: boolean | undefined;
  /** The run's upper bound on the speakers, as max_speakers; only when the setup asks for it and one is given. */
  maxSpeakers: number | undefined;
  /**
   * Which send this is, for the run's key: the same until a send is confirmed, across a failure, a lost answer and a
   * reload of this tab; a new one after. A new send of the same form is then a new run.
   */
  submissionId: string;
}

interface SessionHandlers {
  /** Uploads and starts the run; throws when it could not. */
  submit: (request: SubmitRequest) => Promise<void>;
  /** Loads the published flow and its run contract again. */
  reloadFlow?: () => Promise<void>;
  /** Reads this user's earlier runs of the flow again. */
  refreshEarlierRuns?: () => void;
}

// Every type Eneo takes as a flow's file input: the name people know it by and the
// extensions it comes as. The rows' order is the order the names are said in.
const FILE_TYPES: [name: string, mime: string, ...extensions: string[]][] = [
  ["Word", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "docx"],
  ["PDF", "application/pdf", "pdf"],
  ["PowerPoint", "application/vnd.openxmlformats-officedocument.presentationml.presentation", "pptx"],
  ["Excel", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "xlsx"],
  ["Excel", "application/vnd.ms-excel", "xls"],
  ["CSV", "text/csv", "csv"],
  ["CSV", "application/csv", "csv"],
  ["text", "text/plain", "txt"],
  ["Markdown", "text/markdown", "md", "markdown"],
  ["Markdown", "text/x-markdown", "md", "markdown"],
  ["JSON", "application/json", "json"],
  ["XML", "text/xml", "xml"],
  ["XML", "application/xml", "xml"],
  ["MP3", "audio/mpeg", "mp3"],
  ["MP3", "audio/mp3", "mp3"],
  ["WAV", "audio/wav", "wav"],
  ["WAV", "audio/x-wav", "wav"],
  ["WAV", "audio/wave", "wav"],
  ["WAV", "audio/vnd.wave", "wav"],
  ["M4A", "audio/mp4", "m4a", "mp4"],
  ["M4A", "audio/x-m4a", "m4a"],
  ["M4A", "audio/m4a", "m4a"],
  ["M4A", "video/mp4", "mp4"],
  ["AAC", "audio/aac", "aac"],
  ["WebM", "audio/webm", "webm", "weba"],
  ["WebM", "video/webm", "webm"],
  ["Ogg", "audio/ogg", "ogg", "oga"],
  ["FLAC", "audio/flac", "flac"],
  ["FLAC", "audio/x-flac", "flac"],
  ["PNG", "image/png", "png"],
  ["JPEG", "image/jpeg", "jpg", "jpeg"],
  ["WebP", "image/webp", "webp"],
  ["AVIF", "image/avif", "avif"],
  ["HEIC", "image/heic", "heic"],
  ["HEIC", "image/heif", "heif"],
];

/** The row for a type the table knows, else a guess at its extension from the subtype ("audio/x-amr" is ".amr"). */
function fileType(mime: string): { name: string; order: number; extensions: string[] } | null {
  const base = baseMimetype(mime);
  const order = FILE_TYPES.findIndex((row) => row[1] === base);
  if (order >= 0) {
    const [name, , ...extensions] = FILE_TYPES[order];
    return { name, order, extensions: extensions.map((extension) => `.${extension}`) };
  }
  // ponytail: a subtype that is no plain word (a "vnd." name, a wildcard) is left unnamed; add a row when Eneo takes one.
  const extension = base.split("/")[1]?.replace(/^x-/, "") ?? "";
  if (!/^[a-z0-9]+$/.test(extension)) return null;
  return { name: `.${extension}`, order: FILE_TYPES.length, extensions: [`.${extension}`] };
}

/** "Word, PDF och Markdown": the flow's accepted types in plain words, each named once. */
export function acceptedFormats(mimetypes: string[] | undefined): string | null {
  const known = (mimetypes ?? []).flatMap((mime) => fileType(mime) ?? []);
  const names = [...new Set(known.sort((a, b) => a.order - b.order).map((type) => type.name))];
  if (names.length === 0) return null;
  return names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} och ${names[names.length - 1]}`;
}

/** The file chooser's `accept`: each type and its extensions, since a dialog may not know a type's extension. */
export function fileAccept(mimetypes: string[] | undefined): string | undefined {
  const accept = [...new Set((mimetypes ?? []).flatMap((mime) => [mime, ...(fileType(mime)?.extensions ?? [])]))];
  return accept.length > 0 ? accept.join(",") : undefined;
}

/** The type a file is sent as: the browser's when the flow takes it, else the flow's type for the file's extension. */
function uploadType(file: { name: string; type: string }, accepted: string[] | undefined): string {
  if (file.type && isMimeAllowed(file.type, accepted)) return file.type;
  const extension = file.name.split(".").pop()?.toLowerCase() ?? "";
  const matches = FILE_TYPES.filter(([, , ...extensions]) => extensions.includes(extension)).map((row) => row[1]);
  return matches.find((mime) => isMimeAllowed(mime, accepted)) ?? (file.type || matches[0] || "");
}

function oversized(maxBytes: number, inputFormat: string | undefined): Problem {
  return {
    title: `Filen är större än flödet tar emot (högst ${formatBytes(maxBytes)}).`,
    detail: inputFormat === "audio" ? "Välj en kortare inspelning eller dela upp den." : "Välj en mindre fil eller dela upp den.",
  };
}

/** Known only once the browser has read the file's length; Eneo refuses it too, but only after the upload. */
function tooLong(maxSeconds: number): Problem {
  return {
    title: `Filen är längre än flödet tar emot (högst ${formatDuration(maxSeconds * 1000)}).`,
    detail: "Välj en kortare fil eller dela upp den.",
  };
}

function unsupported(accepted: string[] | undefined): Problem {
  const formats = acceptedFormats(accepted);
  return { title: "Filtypen stöds inte.", detail: formats ? `Flödet tar emot ${formats}.` : undefined };
}

/** Why a step does not take a file, or null when it does: the one check of a pick, for the primary step and for a field. */
function fileFault(file: { name: string; type: string; size: number }, step: RunContractStepInput | null): "type" | "empty" | "size" | null {
  const accepted = step?.accepted_mimetypes;
  const type = uploadType(file, accepted);
  if (type && !isMimeAllowed(type, accepted)) return "type";
  if (file.size === 0) return "empty";
  if (step?.max_file_size_bytes && file.size > step.max_file_size_bytes) return "size";
  return null;
}

/** Whether the flow's input step takes this file, said in plain words when it does not. */
function fileProblem(
  file: { name: string; type: string; size: number },
  step: RunContractStepInput | null,
): Problem | null {
  const fault = fileFault(file, step);
  if (fault === "type") return unsupported(step?.accepted_mimetypes);
  if (fault === "empty") return { title: "Filen är tom.", detail: "Välj en annan fil." };
  if (fault === "size") return oversized(step?.max_file_size_bytes ?? 0, step?.input_format);
  return null;
}

/** An upload field's name: the flow author's words for it, else a neutral one, which names the step where several have none. */
export function uploadFieldLabel(step: RunContractStepInput, steps: readonly RunContractStepInput[]): string {
  const own = step.label?.trim();
  if (own) return own;
  const one = step.max_files === 1;
  const name = isAudioInput(step) ? (one ? "Ljudfil" : "Ljudfiler") : one ? "Fil" : "Filer";
  const unnamed = steps.filter((other) => !other.label?.trim()).length;
  return unnamed > 1 && step.step_order != null ? `${name} till steg ${step.step_order}` : name;
}

const wholeNumber = new Intl.NumberFormat("sv-SE");

/**
 * "Tar emot PDF och Word, högst 10 MB per fil, högst 5 filer.": what an upload field's own step takes, said under the
 * field. Null for a step that says nothing of it.
 */
export function uploadFieldTakes(step: RunContractStepInput): string | null {
  const one = step.max_files === 1;
  const formats = acceptedFormats(step.accepted_mimetypes);
  const size = step.max_file_size_bytes ? `högst ${formatBytes(step.max_file_size_bytes)}${one ? "" : " per fil"}` : null;
  const files = one ? "en fil" : step.max_files ? `högst ${wholeNumber.format(step.max_files)} filer` : null;
  if (!formats && !size && !files) return null;
  const parts = one ? [formats, files, size] : [formats ?? "filer", size, files];
  return `Tar emot ${parts.filter(Boolean).join(", ")}.`;
}

/** How many picks an upload field says by name that it did not take; the rest are counted. */
const REFUSALS_NAMED = 3;

/** "En fil" or "3 filer", as a sentence begins. */
const filesCount = (count: number) => (count === 1 ? "En fil" : `${wholeNumber.format(count)} filer`);

/** A failed send in the product's words, with the next step. */
function submitProblem(
  error: unknown,
  step: RunContractStepInput | null,
  inputKind: "recording" | "file" | null,
  createLabel: string,
  severalFiles = false,
): Problem {
  if (error instanceof Error && error.message === ALREADY_SENT) return { title: ALREADY_SENT, sent: true };
  if (error instanceof ApiError) {
    if (error.code === "flow_run_stale_version") {
      return { title: "Flödet har uppdaterats sedan sidan öppnades.", detail: `Kontrollera uppgifterna och välj ${createLabel} igen.` };
    }
    const kept =
      inputKind === "recording" ? "Inspelningen finns kvar. Spara den som fil om du vill behålla den." : "Välj ett annat flöde.";
    if (error.status === 404 || error.code === "flow_not_published") {
      return { title: "Flödet är inte längre tillgängligt.", detail: kept, back: true };
    }
    const advice = errorAdvice(error);
    if (advice.ownerMustFix) return { title: advice.message, detail: kept, back: true };
    // Refused for its size or type, as this module says it or as Eneo does: the flow's limit or what it takes, and for
    // a recording that it is kept. Sending the same again would be refused again, so neither asks for it.
    const tooLarge = error.status === 413 || error.code === "file_too_large" || error.code === "flow_run_step_input_file_too_large";
    if (tooLarge && step?.max_file_size_bytes) {
      return inputKind === "recording"
        ? { title: `Inspelningen är större än flödet tar emot (högst ${formatBytes(step.max_file_size_bytes)}).`, detail: kept }
        : oversized(step.max_file_size_bytes, step.input_format);
    }
    const wrongType =
      error.status === 415 || error.code === "unsupported_media_type" || error.code === "flow_run_step_input_mimetype_rejected";
    if (wrongType) {
      return inputKind === "recording" ? { title: "Flödet tar inte emot inspelningens format.", detail: kept } : unsupported(step?.accepted_mimetypes);
    }
  }
  // What the person has is still here, and, where trying again can help, the button that sends it again.
  const { message, retry } = errorAdvice(error);
  const again = retry ? `Välj ${createLabel} när du vill försöka igen.` : "";
  return { title: message, detail: [keptNote(inputKind, severalFiles), again].filter(Boolean).join(" ") || undefined };
}

/** That what is being sent is still here: after a send that failed, and while one waits for a free place. */
export function keptNote(inputKind: "recording" | "file" | null, severalFiles = false): string {
  if (inputKind === "recording") return "Inspelningen finns kvar på enheten.";
  return inputKind === "file" ? (severalFiles ? "Filerna finns kvar." : "Filen finns kvar.") : "";
}

/** The steps Eneo names as lacking a file they require (flow_run_required_step_input_missing, `context.step_ids`). */
function stepsMissingInput(error: unknown): string[] {
  if (!(error instanceof ApiError) || error.code !== "flow_run_required_step_input_missing" || !isRecord(error.body)) return [];
  const ids = isRecord(error.body.context) ? error.body.context.step_ids : null;
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
}

interface SessionSnapshot {
  modes: InputMode[];
  /** Why a way the flow takes is missing here (missingModesNote), or null. */
  modesNote: string | null;
  mode: InputMode | null;
  phase: SessionPhase;
  details: Record<string, DetailValue>;
  /** Details that block sending, as found when the document was asked for: a required one empty, or no count. */
  invalid: string[];
  /** The effective choice; null when the flow does not let the run choose. */
  speakerLabels: boolean | null;
  /** "Antal talare" as typed; null when the setup does not ask (labels off, or the flow's form asks, or none can). */
  speakerCount: string | null;
  /** The count shown, this field or the flow's own, is the number of names: said under it until the person edits it. */
  speakerCountFromNames: boolean;
  /** The recording being captured, or the stopped one that is ready. */
  recording: StoredRecording | null;
  /** The ready recording is the capture's, as it was before a Stoppa the device has not answered: its audio is not known. */
  awaitingDevice: boolean;
  /** The file chosen in Ladda upp. */
  file: ChosenFile | null;
  /** The files chosen in each upload field (uploadFieldSteps), by step id; a field with none has no entry. */
  stepFiles: Record<string, readonly ChosenFile[]>;
  /** What a field's last pick was answered, by step id: the files it did not take, and why. */
  stepProblems: Record<string, string>;
  /** Upload fields that block sending, by step id, as found when the document was asked for: a required one empty. */
  missingFiles: string[];
  /** Its length is still being read; it cannot be sent yet. */
  fileChecking: boolean;
  /** Strömma's live text for the recording, when there is one. */
  live: LiveSession | null;
  /** Strömma's final text may still let the run use the streamed text: Skapa dokument waits for it, as long as Eneo said it may take. */
  finishing: boolean;
  /** Skapa dokument was pressed while the final text is being finished: it sends once that is done. */
  finishQueued: boolean;
  problem: Problem | null;
}

/** The ways this flow can take its audio, in the order the cards show them. */
export function availableModes(
  contract: RunContract | null,
  { canRecord, liveClient }: { canRecord: boolean; liveClient: boolean },
): InputMode[] {
  const step = selectRuntimeInputStep(contract);
  if (!step || !isRuntimeFileInput(step.input_format)) return [];
  if (!isAudioInput(step)) return ["ladda-upp"];
  const modes: InputMode[] = [];
  if (canRecord && liveClient && contract?.transcription?.live.available) modes.push("stromma");
  if (canRecord) modes.push("spela-in");
  modes.push("ladda-upp");
  return modes;
}

/**
 * Why a way of giving the audio that this flow takes is not offered, when the reason is the browser's or a passing one
 * of Eneo's: said under the choice rather than left out silently. Nothing for a flow that never streams or records.
 */
export function missingModesNote(
  contract: RunContract | null,
  { canRecord, liveClient }: { canRecord: boolean; liveClient: boolean },
): string | null {
  const step = selectRuntimeInputStep(contract);
  if (!isAudioInput(step)) return null;
  if (!canRecord) return "Inspelning fungerar inte här. Öppna sidan via en säker adress (https) i en uppdaterad webbläsare, eller ladda upp en fil i stället.";
  const live = contract?.transcription?.live;
  if ((live?.available && !liveClient) || live?.reason === "model_unavailable") {
    return "Livetext är inte tillgänglig just nu. Du kan spela in som vanligt.";
  }
  return null;
}

/**
 * What it means for a run that Eneo cannot make the speaker labels the flow asks for (`unavailable_reason`): "blocked"
 * where the flow requires them, since the run would fail at its transcription, and "unlabelled" where it runs without
 * them. Any reason counts, also one this module does not know; an Eneo that gives none has nothing in the way.
 */
export function speakerLabelsGap(
  option: FlowTranscriptionContract["speaker_labels"] | null | undefined,
): "blocked" | "unlabelled" | null {
  if (!option?.unavailable_reason) return null;
  return option.required ? "blocked" : "unlabelled";
}

/**
 * What the page says of a flow that is blocked (speakerLabelsGap): in place of the setup's ways in, and over a
 * recording that was made ready before.
 */
export const SPEAKERS_UNAVAILABLE: Problem = {
  title: "Flödet kan inte användas just nu.",
  detail: "Flödet behöver märka upp talare, men tjänsten som gör det går inte att använda. Kontakta den som ansvarar för flödet.",
  back: true,
};

/**
 * The flow's own default in every mode, Strömma included, until the person chooses. No choice while the labels
 * cannot be made: the run then says nothing of them, and the person's choice is back when they can.
 */
export function speakerLabelsFor(
  option: FlowTranscriptionContract["speaker_labels"] | null | undefined,
  explicit: boolean | null,
): boolean | null {
  if (!option?.selectable || speakerLabelsGap(option)) return null;
  return explicit ?? option.default;
}

/** Whether the run labels speakers: the switch where the flow offers one, else whether the flow requires it. */
export function labelsSpeakers(
  option: FlowTranscriptionContract["speaker_labels"] | null | undefined,
  choice: boolean | null,
): boolean {
  return choice ?? Boolean(option?.required);
}

/**
 * Claims the recording is kept on the device only when the device store keeps it, and says when the browser may clear it.
 * The flow's longest recording (`captureLimits`' maxRecordingMs) is said here, before the start, not only near its end.
 */
export function storageLine(persistent: boolean | null, evictable = false, longestMs?: number): string {
  const kept = !persistent
    ? "Låt sidan vara öppen under inspelningen."
    : evictable
      ? "Inspelningen sparas på enheten medan du spelar in. Webbläsaren kan ta bort den om du väntar länge efter att du har stoppat."
      : "Inspelningen sparas på enheten medan du spelar in.";
  return longestMs ? `${kept} Inspelningen kan vara högst ${formatDuration(longestMs)}.` : kept;
}

/** Whether the setup asks "Antal talare": the run labels speakers, and the flow's own form asks no count. */
function asksSpeakerCount(transcription: FlowTranscriptionContract | null | undefined, choice: boolean | null): boolean {
  return transcription?.max_speakers?.form_field === null && labelsSpeakers(transcription.speaker_labels, choice);
}

// ponytail: a sensible ceiling for a meeting, not Eneo's (which takes any count); raise it if a larger one is asked for.
export const MAX_SPEAKER_COUNT = 20;

/**
 * A speaker count as the run gets it: nothing when not asked or left empty (Eneo decides), else a whole number from 1
 * to `ceiling` (this module's own Antal talare stops at MAX_SPEAKER_COUNT; a flow's own field has no ceiling).
 */
export function readSpeakerCount(text: string | null, ceiling = MAX_SPEAKER_COUNT): number | undefined | "invalid" {
  const trimmed = text?.trim() ?? "";
  if (trimmed === "") return undefined;
  const count = Number(trimmed);
  // At most 15 digits: the text Eneo gets stays short and the number exact.
  return /^\d{1,15}$/.test(trimmed) && count >= 1 && count <= ceiling ? count : "invalid";
}

/**
 * The longest recording Eneo takes as the parts of one recording, in seconds: its `max_recording_seconds`, or, from
 * an older Eneo without it, its time per file (the same decode budget there). None when Eneo takes the parts apart
 * (no `single_recording`): then each part has only its own limits.
 */
export function oneRecordingLimitSeconds(contract: RunContract | null, step: RunContractStepInput | null | undefined) {
  if (!step || contract?.transcription?.single_recording !== true) return undefined;
  return step.max_recording_seconds ?? step.max_duration_seconds ?? undefined;
}

/**
 * The audio step's limits for a recording, all from Eneo's run contract. Eneo's part length and longest recording
 * hold for parts it takes as one recording; parts it takes apart run to their own per-file limits.
 */
export function captureLimits(contract: RunContract | null, step: RunContractStepInput | null | undefined): CaptureLimits {
  const ms = (seconds: number | null | undefined) => (seconds ? seconds * 1000 : undefined);
  const whole = oneRecordingLimitSeconds(contract, step);
  return {
    maxBytes: step?.max_file_size_bytes,
    maxDurationMs: ms(step?.max_duration_seconds),
    maxFiles: step?.max_files ?? undefined,
    partMs: whole ? ms(step?.recording_part_seconds) : undefined,
    maxRecordingMs: ms(whole),
  };
}

export function primaryActionLabel(mode: InputMode, hasFile: boolean, text = false): string {
  if (mode === "stromma") return "Starta strömning";
  if (mode === "spela-in") return "Starta inspelning";
  return hasFile ? createActionLabel(text) : "Välj ljudfil";
}

export function microphoneProblem(errorName: string | null): Problem {
  switch (errorName) {
    case "NotAllowedError":
    case "SecurityError":
      return {
        title: "Mikrofonen är blockerad.",
        detail: "Tillåt mikrofonen för den här sidan i webbläsaren, till exempel via symbolen vid adressfältet, och försök igen.",
        retry: true,
      };
    case "NotFoundError":
    case "OverconstrainedError":
      return {
        title: "Ingen mikrofon hittades.",
        detail: "Anslut en mikrofon eller välj Ladda upp.",
      };
    case "NotReadableError":
      return {
        title: "Mikrofonen kunde inte startas.",
        detail: "Stäng andra appar som använder mikrofonen och försök igen.",
        retry: true,
      };
    default:
      return {
        title: "Inspelningen kunde inte starta.",
        detail: "Försök igen eller välj Ladda upp.",
        retry: true,
      };
  }
}

function stringOptions(field: FormField): string[] {
  return Array.isArray(field.options)
    ? field.options.filter((option): option is string => typeof option === "string")
    : [];
}

function fits(field: FormField, value: DetailValue): boolean {
  const options = stringOptions(field);
  if (field.type === "multiselect") return Array.isArray(value) && value.every((choice) => options.includes(choice));
  if (field.type === "list") return Array.isArray(value);
  if (Array.isArray(value)) return false;
  return field.type !== "select" || options.length === 0 || options.includes(value);
}

function defaultValue(field: FormField): DetailValue | undefined {
  if (field.default == null) return undefined;
  if (field.type !== "list" && field.type !== "multiselect") return String(field.default);
  return Array.isArray(field.default)
    ? field.default.filter((name): name is string => typeof name === "string")
    : splitNames(String(field.default));
}

/** The details that still fit the flow's fields; new fields start from their defaults. */
function fittingDetails(
  fields: FormField[],
  current: Record<string, DetailValue>,
): Record<string, DetailValue> {
  const next: Record<string, DetailValue> = {};
  for (const field of fields) {
    const value = current[field.name] ?? defaultValue(field);
    if (value !== undefined && fits(field, value)) next[field.name] = value;
  }
  return next;
}

/**
 * Whether a detail has a value Eneo takes for a required field: blank text and
 * an empty list do not, and a number (0 too) or a choice does. Eneo keeps an
 * optional detail left empty as "" or [].
 */
export function filledValue(value: unknown): boolean {
  if (typeof value === "string") return value.trim() !== "";
  if (Array.isArray(value)) return value.some(filledValue);
  return value != null;
}

/** The details as the run's input_payload_json; empty ones are left out. */
function detailsPayload(
  fields: FormField[],
  details: Record<string, DetailValue>,
): Record<string, unknown> {
  const payload: Record<string, unknown> = {};
  for (const field of fields) {
    const value = details[field.name];
    if (filledValue(value)) payload[field.name] = value;
  }
  return payload;
}

const modeKey = (flowId: string) => `tal-till-text:mode:${flowId}`;
/** Märk upp talare as the person last left it on this flow, which its next setup starts from. */
const speakerLabelsKey = (flowId: string) => `tal-till-text:speaker-labels:${flowId}`;

/** Strömma's live text for one recording, as the session drives it. */
export interface LiveSession {
  getSnapshot(): LiveSnapshot;
  subscribe(listener: () => void): () => void;
  /** Feeds a microphone stream's audio to the live text. */
  listen(stream: MediaStream): void;
  setRecording(on: boolean): void;
  /** A new part of the recording began on the same microphone: the stop says where. */
  markPart(): void;
  stop(): void;
  dispose(): void;
}

export interface LiveClient {
  /**
   * Called in the start gesture, so the browser lets its audio run. `recordingId` names the recording the session
   * hears from its start, so Eneo can keep the session's text for the run; without it the text is a preview only.
   * `earlier` is the draft to go on from.
   */
  open(stepId: string, recordingId?: string, earlier?: LivePiece[]): LiveSession;
}

/** Live text that could not be set up at all, as the sheet shows it; a continued recording keeps its earlier draft. */
const unavailableLive = (earlier: LivePiece[] = []): LiveSession => {
  const snapshot: LiveSnapshot = { status: "unavailable", pieces: earlier, pending: "", started: false };
  return {
    getSnapshot: () => snapshot,
    subscribe: () => () => undefined,
    listen: () => undefined,
    setRecording: () => undefined,
    markPart: () => undefined,
    stop: () => undefined,
    dispose: () => undefined,
  };
};

/** The speaker choices a draft keeps: the labels switch, and this module's count with whether the person set it. */
interface SpeakerChoices {
  labels: boolean | null;
  count: string;
  edited: boolean;
}

// What a draft kept before a reload must be to be read: the details as the form's fields take them, and each speaker
// choice, when it is there, of its own type. Any other is dropped by readDraft.
const isDetails = (value: unknown): value is Record<string, DetailValue> =>
  isRecord(value) &&
  Object.values(value).every((detail) => typeof detail === "string" || (Array.isArray(detail) && detail.every((item) => typeof item === "string")));
const isSpeakerChoices = (value: unknown): value is Partial<SpeakerChoices> =>
  isRecord(value) &&
  (value.labels === undefined || value.labels === null || typeof value.labels === "boolean") &&
  (value.count === undefined || typeof value.count === "string") &&
  (value.edited === undefined || typeof value.edited === "boolean");
const isSubmissionId = (value: unknown): value is string => typeof value === "string" && value.length > 0;

interface FlowSessionOptions {
  flowId: string;
  flowName: string;
  ownerId: string;
  /** Called on the first start, never while rendering. */
  openStore: () => RecordingStore | Promise<RecordingStore>;
  captureDeps: CaptureDeps;
  /** A recording format the browser has and the flow takes, or null. */
  pickMimeType: (accepted: string[] | undefined) => string | null;
  storage?: KeyValueStorage | null;
  /** Where the details typed so far are kept for this person until the document is made. */
  drafts?: DraftStorage | null;
  /** Streams live text (Strömma), when the browser can. */
  live?: LiveClient | null;
}

export class FlowSession {
  readonly capture: RecordingCapture;
  private listeners = new Set<() => void>();
  private flowName: string;
  private contract: RunContract | null = null;
  private modes: InputMode[] = [];
  private modesNote: string | null = null;
  private mode: InputMode | null = null;
  private details: Record<string, DetailValue> = {};
  private explicitSpeakerLabels: boolean | null = null;
  private speakerCountText = "";
  // The count, this field or the flow's own, is the number of names until the person edits it; a visible prefill
  // only, since a bound from a list that misses someone would merge voices.
  private countFollowsNames = true;
  private starting = false;
  /** Which start the page is waiting for; a cancelled one is no longer it. */
  private startAttempt = 0;
  private ready: StoredRecording | null = null;
  // The file shown: the latest pick, while its length is read, else the last one that fitted (`accepted`).
  private file: ChosenFile | null = null;
  private accepted: ChosenFile | null = null;
  // The upload fields' files, what each field's last pick was answered, and the required fields a send found empty.
  private stepFiles: Record<string, readonly ChosenFile[]> = {};
  private stepProblems: Record<string, string> = {};
  private missingFiles: string[] = [];
  private invalid: string[] = [];
  private problem: Problem | null = null;
  private handlers: SessionHandlers | null = null;
  // Bumped when the page goes away: a document prepared before that is not sent. A page set up
  // again (React Strict Mode runs a cleanup between two setups) sends documents again.
  private generation = 0;
  private probeDuration: ((file: Blob) => Promise<number | null>) | null = null;
  // Strömma: the live session, the stream it hears and what it was last told.
  private live: LiveSession | null = null;
  private liveStream: MediaStream | null = null;
  private liveRecording: boolean | null = null;
  // The capture's parts begun when live text last heard of one: the first on its stream, or a handover since.
  private livePart = 0;
  // Whether live text names the recording, so its final text may bring a transcript, and whether that is awaited.
  private liveNamed = false;
  private finishing = false;
  /** A press of Skapa dokument made during the wait, sent when the wait ends. */
  private sendQueued = false;
  // Keeps a named session's transcript once there is one and the stopped capture has let the recording go.
  private keepTranscript: (() => void) | null = null;
  private creating = false;
  // The send not yet confirmed (SubmitRequest.submissionId), kept in the drafts beside the details; null until one begins.
  private submissionId: string | null = null;
  // The browser's reason the microphone was refused, for the problem shown.
  private microphoneError: string | null = null;
  private snapshot: SessionSnapshot;

  constructor(private readonly options: FlowSessionOptions) {
    this.flowName = options.flowName;
    // What this person typed before a reload (a lost login, a tab put to sleep); the contract decides what fits.
    this.details = readDraft(options.drafts, options.ownerId, this.draftName(), isDetails) ?? {};
    // And their speaker choices, so a recording sent after the reload gets the labels and the bound they saw.
    const choices = readDraft(options.drafts, options.ownerId, this.choicesDraftName(), isSpeakerChoices);
    if (typeof choices?.labels === "boolean") this.explicitSpeakerLabels = choices.labels;
    else {
      // No draft (none yet, or the last send cleared it): the switch as the person last left it on this flow. A flow that
      // stops offering the switch sends no choice whatever is kept (speakerLabelsFor).
      const kept = this.read(speakerLabelsKey(options.flowId));
      if (kept === "on" || kept === "off") this.explicitSpeakerLabels = kept === "on";
    }
    if (typeof choices?.count === "string") this.speakerCountText = choices.count;
    if (choices?.edited === true) this.countFollowsNames = false;
    // A send that began before the reload and was never confirmed: a press again is that send.
    this.submissionId = readDraft(options.drafts, options.ownerId, this.submissionDraftName(), isSubmissionId);
    this.capture = new RecordingCapture(options.openStore, {
      ...options.captureDeps,
      getStream: async (constraints) => {
        const attempt = this.startAttempt;
        try {
          return await options.captureDeps.getStream(constraints);
        } catch (error) {
          if (attempt === this.startAttempt) this.microphoneError = error instanceof DOMException ? error.name : null;
          throw error;
        }
      },
    });
    this.snapshot = this.derive();
    this.capture.subscribe(this.onCapture);
  }

  getSnapshot = (): SessionSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** The run contract, first or refreshed: the modes, and the details that still fit. */
  setContract(contract: RunContract | null): void {
    const wasBlocked = this.blocked();
    this.contract = contract;
    // The flow became blocked: what an earlier press was answered (check and try again, after a newer version) names
    // an action that is no longer there, so it gives way to the standing reason. What is answered from here on is kept.
    if (this.blocked() && !wasBlocked) this.problem = null;
    const capabilities = {
      canRecord: this.options.pickMimeType(this.inputStep()?.accepted_mimetypes) != null,
      liveClient: this.options.live != null,
    };
    this.modes = availableModes(contract, capabilities);
    this.modesNote = missingModesNote(contract, capabilities);
    const remembered = this.read(modeKey(this.options.flowId));
    this.mode =
      this.modes.find((mode) => mode === this.mode) ??
      this.modes.find((mode) => mode === remembered) ??
      this.modes[0] ??
      null;
    // No contract yet (still loading): nothing to fit, and a restored draft waits for it.
    if (contract) this.details = fittingDetails(contract.form_fields ?? [], this.details);
    // A field the newer flow no longer has takes its files with it; what the others hold, Eneo judges when they are sent.
    const fields = new Set(this.fieldSteps().map((step) => step.step_id));
    if (contract && Object.keys(this.stepFiles).some((id) => !fields.has(id))) {
      this.stepFiles = Object.fromEntries(Object.entries(this.stepFiles).filter(([id]) => fields.has(id)));
    }
    if (contract) this.missingFiles = this.missingFiles.filter((id) => fields.has(id));
    // A count already there that the names did not give (the flow's default, a restored draft) is the person's.
    const own = this.ownCountField();
    if (own && filledValue(this.details[own]) && this.details[own] !== this.namesCount()) this.countFollowsNames = false;
    // A count that followed the names follows the names restored with it.
    if (contract && this.countFollowsNames) this.followNames();
    this.emit();
  }

  /** The published flow's name, which recordings carry for recovery. */
  setFlowName(name: string): void {
    this.flowName = name;
  }

  /** Choosing only selects: nothing starts, and the choice is fixed once recording begins. */
  selectMode(mode: InputMode): void {
    if (this.snapshot.phase !== "setup" || !this.modes.includes(mode)) return;
    this.mode = mode;
    this.problem = null;
    this.write(modeKey(this.options.flowId), mode);
    this.emit();
  }

  setDetail(name: string, value: DetailValue): void {
    this.details = { ...this.details, [name]: value };
    if (name === this.ownCountField()) this.countFollowsNames = false;
    else if (this.countFollowsNames && name === this.participantsField()) this.followNames();
    writeDraft(this.options.drafts, this.options.ownerId, this.draftName(), this.details);
    if (name === this.ownCountField() || name === this.participantsField()) this.keepChoices();
    const required = (field: string) => this.contract?.form_fields?.find((f) => f.name === field)?.required;
    this.invalid = this.invalid.filter((field) => this.detailWrong(field, required(field)));
    this.emit();
  }

  setSpeakerCount(text: string): void {
    this.speakerCountText = text;
    this.countFollowsNames = false;
    this.keepChoices();
    this.emit();
  }

  setSpeakerLabels(on: boolean): void {
    this.explicitSpeakerLabels = on;
    this.keepChoices();
    this.write(speakerLabelsKey(this.options.flowId), on ? "on" : "off");
    this.emit();
  }

  /** "Starta inspelning" / "Starta strömning": the microphone is asked for here. */
  async start(): Promise<void> {
    const { phase, mode } = this.snapshot;
    if (phase !== "setup" || (mode !== "spela-in" && mode !== "stromma") || this.countInvalid() || this.blocked()) return;
    const step = this.inputStep();
    const mimeType = this.options.pickMimeType(step?.accepted_mimetypes);
    if (!step || !mimeType) {
      this.problem = {
        title: "Webbläsaren kan inte spela in ljud som flödet tar emot.",
        detail: "Välj Ladda upp i stället.",
      };
      this.emit();
      return;
    }
    this.problem = null;
    this.microphoneError = null;
    this.starting = true;
    const attempt = ++this.startAttempt;
    this.write(lastFlowKey(this.options.ownerId), this.options.flowId);
    // Named ahead, so live text names the recording to Eneo from its first sample.
    const recordingId = crypto.randomUUID();
    try {
      // Opened in the start gesture, so the browser lets its audio run; it connects while the microphone is asked for.
      if (mode === "stromma") this.openLive(step.step_id, { recordingId });
      this.emit();
      await this.capture.start(
        {
          id: recordingId,
          ownerId: this.options.ownerId,
          flowId: this.options.flowId,
          flowName: this.flowName,
          stepId: step.step_id,
          inputMode: mode === "stromma" ? "stream" : "record",
          mimeType,
        },
        this.limits(),
      );
    } finally {
      if (attempt === this.startAttempt) this.starting = false;
    }
    // Cancelled meanwhile (`cancelStart`): its answer is nobody's to wait for.
    if (attempt !== this.startAttempt) return;
    if (this.capture.getSnapshot().status !== "recording") {
      this.problem = microphoneProblem(this.microphoneError);
      this.closeLive();
    }
    this.emit();
  }

  /**
   * Avbryt while the browser still asks for the microphone: the page stops waiting at once (the question is the
   * browser's, and may never be answered). An answer that comes later starts no recording and says nothing.
   */
  cancelStart(): void {
    if (!this.starting) return;
    this.startAttempt += 1;
    this.starting = false;
    void this.capture.stop();
    this.closeLive();
    this.emit();
  }

  /** The page's run code, which the document is handed to. */
  setHandlers(handlers: SessionHandlers): void {
    this.handlers = handlers;
  }

  /** Reads a chosen file's length, when the browser can. */
  setProbeDuration(probe: (file: Blob) => Promise<number | null>): void {
    this.probeDuration = probe;
  }

  /**
   * Ladda upp: the file that becomes the document's input, checked first; a bad pick keeps the earlier one.
   * Its length is checked once the browser has read it; too long, it gives back the last file that fitted.
   */
  chooseFile(file: File): void {
    // A flow without audio takes its files in its upload fields (addFiles), its primary step's too.
    if (!isAudioInput(this.inputStep())) return;
    this.problem = fileProblem(file, this.inputStep());
    if (!this.problem) {
      const type = uploadType(file, this.inputStep()?.accepted_mimetypes);
      const blob = type === file.type ? file : file.slice(0, file.size, type);
      const chosen: ChosenFile = { blob, filename: file.name, durationMs: null };
      this.file = chosen;
      const check = this.probeDuration?.(file)
        .catch(() => null)
        .then((durationMs) => {
          if (this.file !== chosen) return;
          const maxSeconds = this.inputStep()?.max_duration_seconds;
          if (durationMs != null && maxSeconds && durationMs > maxSeconds * 1000) {
            this.file = this.accepted;
            this.problem = tooLong(maxSeconds);
          } else {
            // A length the browser cannot tell is Eneo's to judge.
            this.file = this.accepted = durationMs == null ? chosen : { ...chosen, durationMs };
          }
          this.emit();
        });
      if (!check) this.accepted = chosen;
    }
    this.emit();
  }

  /**
   * An upload field's pick or drop: each file is checked against the field's own step, and those that fit join its files,
   * up to the most the step and the whole run take. A field that takes one file takes the pick in the earlier one's
   * place. What was not taken is said under the field, by name; a length is Eneo's to judge.
   */
  addFiles(stepId: string, files: readonly File[]): void {
    const step = this.fieldSteps().find((field) => field.step_id === stepId);
    if (!step || files.length === 0) return;
    const one = step.max_files === 1;
    const held = this.stepFiles[stepId] ?? [];
    const kept = one ? [] : held;
    const ownRoom = (step.max_files ?? Infinity) - kept.length;
    // The run's most, across every step: what the other fields hold, the chosen audio file and a recording's parts count.
    const runRoom = (this.contract?.aggregate_max_files ?? Infinity) - (this.filesHeld() - held.length) - kept.length;
    const room = Math.max(0, Math.min(ownRoom, runRoom));
    const added: ChosenFile[] = [];
    const refused: string[] = [];
    let over = 0;
    for (const file of files) {
      const fault = fileFault(file, step);
      if (fault) {
        const why =
          fault === "type" ? "filtypen stöds inte" : fault === "empty" ? "filen är tom" : `den är större än ${formatBytes(step.max_file_size_bytes ?? 0)}`;
        refused.push(`”${file.name}” lades inte till: ${why}.`);
      } else if (added.length >= room) {
        over += 1;
      } else {
        const type = uploadType(file, step.accepted_mimetypes);
        added.push({ blob: type === file.type ? file : file.slice(0, file.size, type), filename: file.name, durationMs: null });
      }
    }
    const said = refused.slice(0, REFUSALS_NAMED);
    if (refused.length > REFUSALS_NAMED) said.push(`${filesCount(refused.length - REFUSALS_NAMED)} till lades inte heller till.`);
    if (over > 0) {
      const most =
        ownRoom <= runRoom
          ? one
            ? "Fältet tar bara en fil."
            : `Fältet tar högst ${wholeNumber.format(step.max_files ?? 0)} filer.`
          : `Flödet tar högst ${wholeNumber.format(this.contract?.aggregate_max_files ?? 0)} filer sammanlagt.`;
      said.push(`${most} ${filesCount(over)} lades inte till.`);
    }
    if (added.length > 0) {
      this.stepFiles = { ...this.stepFiles, [stepId]: [...kept, ...added] };
      this.missingFiles = this.missingFiles.filter((id) => id !== stepId);
    }
    const { [stepId]: _answered, ...others } = this.stepProblems;
    this.stepProblems = said.length > 0 ? { ...others, [stepId]: said.join(" ") } : others;
    this.emit();
  }

  /** "Ta bort" on one of an upload field's files; the field's other files and the details stay. */
  removeFile(stepId: string, file: ChosenFile): void {
    const held = this.stepFiles[stepId] ?? [];
    if (!held.includes(file)) return;
    const { [stepId]: _held, ...others } = this.stepFiles;
    const rest = held.filter((other) => other !== file);
    this.stepFiles = rest.length > 0 ? { ...others, [stepId]: rest } : others;
    // What the last pick was answered is about files that are no longer the question.
    const { [stepId]: _answered, ...problems } = this.stepProblems;
    this.stepProblems = problems;
    this.emit();
  }

  /** "Ta bort": the recording leaves the device for good; the details stay. True once it is gone. */
  async discard(): Promise<boolean> {
    const recording = this.ready;
    if (!recording || this.snapshot.phase !== "ready") return false;
    try {
      await (await this.options.openStore()).remove(recording.id);
    } catch (error) {
      this.problem =
        error instanceof Error && error.message === IN_USE_ELSEWHERE
          ? { title: IN_USE_ELSEWHERE }
          : { title: "Inspelningen kunde inte tas bort.", detail: "Försök igen." };
      this.emit();
      return false;
    }
    this.ready = null;
    this.problem = null;
    this.capture.reset();
    this.closeLive();
    this.emit();
    return true;
  }

  /** An unsent recording from the list, made ready to become a document. */
  adopt(recording: StoredRecording): void {
    if ((this.snapshot.phase !== "setup" && this.snapshot.phase !== "ready") || this.countInvalid() || this.blocked()) return;
    this.ready = recording;
    this.problem = null;
    this.emit();
  }

  /**
   * "Skapa dokument": the details are checked here, where they matter (a required one filled, a count a count).
   * A send that fails keeps the recording, the file and the details.
   */
  async createDocument(): Promise<boolean> {
    // A second press while the first is still checking or sending asks for no second run.
    if (this.creating) return false;
    this.creating = true;
    try {
      return await this.send();
    } finally {
      this.creating = false;
    }
  }

  private async send(): Promise<boolean> {
    // A run would fail at its transcription: none is asked for, and what was recorded or chosen stays.
    if (this.blocked()) return false;
    // The button says it waits; a press meanwhile is kept, and sends when the text is in.
    if (this.finishing) {
      this.sendQueued = true;
      this.emit();
      return false;
    }
    const { phase, mode, fileChecking, speakerCount } = this.snapshot;
    // Ladda upp: a file whose length is still being read is not sent; the action says it is checking.
    if (phase === "setup" && mode === "ladda-upp" && fileChecking) return false;
    const maxSpeakers = readSpeakerCount(speakerCount);
    if (maxSpeakers === "invalid") return false;
    const input: SubmitRequest["input"] =
      phase === "ready" && this.ready
        ? { kind: "recording", recording: this.ready }
        : phase === "setup" && mode === "ladda-upp" && this.file
          ? { kind: "file", ...this.file }
          : null;
    // Without audio or a file, only Ladda upp in setup sends, and only for a flow whose file is optional
    // (Eneo reads required: false): a send from the unsent list while a recording starts never goes empty.
    // A flow without audio gives its files in its upload fields, where a required one left empty is found below.
    const primary = this.inputStep();
    const withoutFile = phase === "setup" && mode === "ladda-upp" && (!isAudioInput(primary) || primary?.required === false);
    if (!input && this.modes.length > 0 && !withoutFile) return false;
    const fields = this.contract?.form_fields ?? [];
    const fieldSteps = this.fieldSteps();
    // A run request Eneo may already have answered is sent again as it was, with its own details.
    // The store says whether there is one: an earlier send here may have kept one since.
    const generation = this.generation;
    const repeated = input?.kind === "recording" && !!(await this.stored(input.recording.id))?.submission;
    // The page went away meanwhile: its run code is gone, and nothing may be sent for it.
    if (generation !== this.generation) return false;
    this.invalid = repeated
      ? []
      : fields.filter((field) => this.detailWrong(field.name, field.required)).map((field) => field.name);
    // An upload field is required as the primary step is: unless Eneo says it is not (required: false).
    this.missingFiles = repeated
      ? []
      : fieldSteps.filter((step) => step.required !== false && !this.stepFiles[step.step_id]?.length).map((step) => step.step_id);
    this.problem = null;
    this.emit();
    if (this.invalid.length > 0 || this.missingFiles.length > 0 || !this.handlers) return false;
    // The request as stored went with its own files; a new one takes each field's, in the flow's order.
    const stepFiles = repeated
      ? []
      : fieldSteps.flatMap((step) => {
          const files = this.stepFiles[step.step_id] ?? [];
          return files.length > 0 ? [{ stepId: step.step_id, files }] : [];
        });
    this.write(lastFlowKey(this.options.ownerId), this.options.flowId);
    // Kept before anything is sent, with the details and speaker choices it goes with, so a reload while the answer is
    // out presses again as the same send of the same request (a confirmed send cleared them). A tab that cannot store
    // them holds them here, and writeDraft says the page has unsaved work.
    const submissionId = (this.submissionId ??= crypto.randomUUID());
    writeDraft(this.options.drafts, this.options.ownerId, this.draftName(), this.details);
    this.keepChoices();
    writeDraft(this.options.drafts, this.options.ownerId, this.submissionDraftName(), submissionId);
    try {
      await this.handlers.submit({
        input,
        stepFiles,
        payload: detailsPayload(fields, this.details),
        speakerLabels: this.snapshot.speakerLabels ?? undefined,
        maxSpeakers,
        submissionId,
      });
    } catch (error) {
      // The input and the details stay for the next try; a recording as the send left it, sealed.
      if (input?.kind === "recording") this.ready = (await this.stored(input.recording.id)) ?? this.ready;
      const createLabel = createActionLabel(makesText(this.contract?.final_output));
      // An upload field's file that was refused is answered with that field's own limits, and the field is named.
      const field = fieldSteps.find((step) => step.step_id === uploadStepOf(error)) ?? null;
      const chosen = stepFiles.reduce((sum, { files }) => sum + files.length, 0) + (input?.kind === "file" ? 1 : 0);
      const kind = field ? "file" : (input?.kind ?? (chosen > 0 ? "file" : null));
      const answer = submitProblem(error, field ?? primary, kind, createLabel, chosen > 1);
      // This send's own answer: the newer contract read below may take it away again (setContract).
      const problem = (this.problem = field
        ? { ...answer, detail: [`Det gäller fältet ${uploadFieldLabel(field, fieldSteps)}.`, answer.detail].filter(Boolean).join(" ") }
        : answer);
      // Eneo names the steps that lack a file they require: their fields say so, as when the form finds it first.
      const lacking = stepsMissingInput(error);
      this.missingFiles = fieldSteps.filter((step) => lacking.includes(step.step_id)).map((step) => step.step_id);
      if (error instanceof ApiError && error.code === "flow_run_stale_version") {
        // The newer version's contract decides which details still fit.
        await this.handlers.reloadFlow?.().catch(() => undefined);
      }
      // The run Eneo has is among the earlier runs, which may have been read before it existed.
      if (problem.sent) this.handlers.refreshEarlierRuns?.();
      this.emit();
      return false;
    }
    // Eneo has the run: a sent recording is no longer on the device.
    if (input?.kind === "recording") {
      this.ready = null;
      this.capture.reset();
      this.closeLive();
    }
    if (input?.kind === "file") this.file = this.accepted = null;
    this.stepFiles = {};
    this.stepProblems = {};
    // The names each list field was sent with: the flow's next setup offers them in one press (ParticipantsInput).
    for (const field of fields.filter((f) => f.type === "list")) {
      keepLastNames(this.options.storage, this.options.ownerId, this.options.flowId, field.name, participantsOf(this.details[field.name]));
    }
    clearDraft(this.options.drafts, this.options.ownerId, this.draftName());
    clearDraft(this.options.drafts, this.options.ownerId, this.choicesDraftName());
    // Confirmed: the next send is a new one.
    this.submissionId = null;
    clearDraft(this.options.drafts, this.options.ownerId, this.submissionDraftName());
    this.emit();
    return true;
  }

  /**
   * "Fortsätt spela in" on a recording a reload cut off: the recorder takes it
   * over and records on in a new part, so the meeting still becomes one run.
   */
  async continueCutOff(recording: StoredRecording): Promise<void> {
    if (this.snapshot.phase !== "setup" || this.countInvalid() || this.blocked()) return;
    await this.recordOn(recording, (shown, limits) => this.capture.adopt(shown, limits));
  }

  /** "Fortsätt spela in" after Stoppa: a new part of the same recording, until a send of it has begun. */
  async continueStopped(): Promise<void> {
    const recording = this.ready;
    if (this.snapshot.phase !== "ready" || !recording || this.blocked()) return;
    await this.recordOn(recording, (shown, limits) => this.capture.continueStopped(shown, limits));
  }

  togglePause(): void {
    this.capture.togglePause();
  }

  /** Stoppa ends capture and leads to the ready state; it never discards. */
  async stop(): Promise<void> {
    await this.capture.stop();
  }

  /** "Fortsätt spela in" after the microphone went away: a new part of the same recording. */
  async continueRecording(): Promise<void> {
    this.microphoneError = null;
    // What the last press answered is old once this one tries again.
    this.problem = null;
    this.emit();
    await this.capture.continueRecording();
    const { status, error } = this.capture.getSnapshot();
    // No reason: nothing new was tried (a press while the first still waits for the microphone).
    if (status !== "interrupted" || !error) return;
    // The browser's reason for a refused microphone says what to do; any other is the recorder's own (the flow's limits).
    this.problem = this.microphoneError ? microphoneProblem(this.microphoneError) : { title: error };
    this.emit();
  }

  /** The page goes away: what was recorded stays on the device for recovery. */
  dispose(): void {
    this.generation += 1;
    this.capture.dispose();
    this.closeLive();
  }

  private async stored(recordingId: string): Promise<StoredRecording | null> {
    try {
      return await (await this.options.openStore()).get(recordingId);
    } catch {
      return null;
    }
  }

  /**
   * A count that is no count is put right in setup, next to its error: the setup's ways to a recording refuse it,
   * since the field is gone once there is one, and it is never sent.
   */
  private countInvalid() {
    return readSpeakerCount(this.snapshot.speakerCount) === "invalid";
  }

  /**
   * The flow cannot run now (speakerLabelsGap): the setup offers no way in, and the session takes none either, since
   * a recording from the flow list is sent without the setup.
   */
  private blocked() {
    return speakerLabelsGap(this.contract?.transcription?.speaker_labels) === "blocked";
  }

  /**
   * A detail the run cannot go with: a required one left empty, or the flow's own speaker count holding anything but
   * a whole number the run can bound the speakers with.
   */
  private detailWrong(name: string, required: boolean | undefined): boolean {
    const value = this.details[name];
    if (!filledValue(value)) return Boolean(required);
    return name === this.ownCountField() && readSpeakerCount(String(value), Infinity) === "invalid";
  }

  /** The flow's own field that asks for the speaker count, when it has one. */
  private ownCountField(): string | null {
    return this.contract?.transcription?.max_speakers?.form_field ?? null;
  }

  /**
   * The field Eneo names as the one the speaker-mapping step reads the participants from, when the form has it.
   * Never guessed from the field types: an agenda is a list too, and a wrong count would set a wrong bound.
   */
  private participantsField(): string | null {
    const name = this.contract?.transcription?.max_speakers?.participants_field;
    return name && (this.contract?.form_fields ?? []).some((field) => field.name === name) ? name : null;
  }

  /**
   * The count the names give: their number, when the participants field holds a list of names; nothing without
   * names, for names in free text, or past what this module's field takes.
   */
  private namesCount(): string {
    const field = this.participantsField();
    const names = field ? this.details[field] : undefined;
    const count = Array.isArray(names) ? names.length : 0;
    return count > 0 && (this.ownCountField() !== null || count <= MAX_SPEAKER_COUNT) ? String(count) : "";
  }

  /** The count field shown, the flow's own or this module's, takes the number of names. */
  private followNames() {
    const own = this.ownCountField();
    if (own) this.details = { ...this.details, [own]: this.namesCount() };
    else this.speakerCountText = this.namesCount();
  }

  private draftName() {
    return `flow:${this.options.flowId}`;
  }

  /** Beside the details' draft, in the same store and key family. */
  private choicesDraftName() {
    return `${this.draftName()}:talare`;
  }

  /** The unconfirmed send's id, beside the details' draft: a draft from before it existed reads as it did. */
  private submissionDraftName() {
    return `${this.draftName()}:sandning`;
  }

  private keepChoices() {
    const choices: SpeakerChoices = {
      labels: this.explicitSpeakerLabels,
      count: this.speakerCountText,
      edited: !this.countFollowsNames,
    };
    writeDraft(this.options.drafts, this.options.ownerId, this.choicesDraftName(), choices);
  }

  private inputStep() {
    return selectRuntimeInputStep(this.contract);
  }

  /** The flow's upload fields (uploadFieldSteps), in the flow's order. */
  private fieldSteps() {
    return uploadFieldSteps(this.contract);
  }

  /** The files the page holds for a run, all steps together: the fields', and the chosen audio file or the recording's parts. */
  private filesHeld(): number {
    const inFields = Object.values(this.stepFiles).reduce((sum, files) => sum + files.length, 0);
    return inFields + (this.ready ? this.ready.parts.length : this.file ? 1 : 0);
  }

  private limits(): CaptureLimits {
    return captureLimits(this.contract, this.inputStep());
  }

  /**
   * Records on in a new part of a stored recording, in the mode it was made in; a refusal says why. Its live text
   * hears only the new part, so it names no recording: a preview only.
   */
  private async recordOn(
    recording: StoredRecording,
    takeOver: (recording: StoredRecording, limits: CaptureLimits) => Promise<void>,
  ) {
    const live = recording.inputMode === "stream" && this.modes.includes("stromma");
    this.mode = live ? "stromma" : "spela-in";
    this.problem = null;
    this.microphoneError = null;
    // After Stoppa, the live text so far goes on above the new part's. Closed first, so words still arriving
    // after Stoppa are part of it.
    const earlier = this.live;
    this.closeLive();
    if (live) this.openLive(recording.stepId, { earlier: earlier?.getSnapshot().pieces });
    this.emit();
    await takeOver(recording, this.limits());
    const { status, error } = this.capture.getSnapshot();
    if (status === "recording") return;
    this.closeLive();
    // Refused: the draft stays with the stopped recording. A refused microphone says what to do, as on a first start;
    // trying again is the recording's own Fortsätt spela in, not a new recording.
    this.live = earlier;
    if (error) this.problem = this.microphoneError ? { ...microphoneProblem(this.microphoneError), retry: false } : { title: error };
    this.emit();
  }

  private openLive(stepId: string, { recordingId, earlier }: { recordingId?: string; earlier?: LivePiece[] } = {}) {
    this.closeLive();
    this.liveNamed = recordingId !== undefined;
    try {
      this.live = this.options.live?.open(stepId, recordingId, earlier) ?? null;
    } catch {
      // Live text could not even be set up: the recording goes on, and the sheet says so.
      this.live = unavailableLive(earlier);
    }
  }

  private closeLive() {
    this.live?.dispose();
    this.live = null;
    this.liveStream = null;
    this.liveRecording = null;
    this.liveNamed = false;
    this.keepTranscript = null;
    this.clearFinishing();
  }

  /** Live text follows the recorder: its microphone, pauses and the stop; its own failures never reach back. */
  private followLive() {
    const live = this.live;
    if (!live) return;
    const { status, stream, recording, stopping, partsBegun } = this.capture.getSnapshot();
    if (stopping || status === "stopped") {
      if (status === "stopped") this.keepTranscript?.();
      // With the recorder's own stop, before the recording is stored: live text hears what the file has.
      if (this.liveStream === null) return;
      this.liveStream = null;
      this.liveRecording = false;
      if (recording && this.liveNamed) this.stopKeepingTranscript(live, recording.id);
      else live.stop();
      return;
    }
    if (stream && stream !== this.liveStream) {
      this.liveStream = stream;
      this.livePart = partsBegun;
      live.listen(stream);
    } else if (stream && partsBegun !== this.livePart) {
      // A new part on the same microphone: live text marks where it began, so Eneo can place its text on each part.
      this.livePart = partsBegun;
      live.markPart();
    }
    if (status === "recording" || status === "paused" || status === "interrupted") {
      const recording = status === "recording";
      if (recording !== this.liveRecording) {
        this.liveRecording = recording;
        live.setRecording(recording);
      }
    }
  }

  /**
   * Stops live text that named the recording. A clean session's stored transcript goes with the recording, so its
   * run need not transcribe the audio again; while live text awaits it (for as long as Eneo said, LiveTranscriber),
   * and until it is kept, Skapa dokument waits. Without it the recording is sent as streamed all the same, and the run
   * says why the transcription model wrote the text: a transcript not kept is said in the console, for support.
   */
  private stopKeepingTranscript(live: LiveSession, recordingId: string) {
    let kept = false;
    const done = () => {
      if (this.live !== live || !this.finishing) return;
      const queued = this.sendQueued;
      this.clearFinishing();
      this.emit();
      if (queued) void this.createDocument();
    };
    // The capture holds the recording's lease until its stop is stored: the keep runs once both are there.
    const keep = (this.keepTranscript = () => {
      const { transcriptId } = live.getSnapshot();
      const { status, recording } = this.capture.getSnapshot();
      if (kept || !transcriptId || status !== "stopped" || recording?.id !== recordingId) return;
      kept = true;
      this.keepTranscript = null;
      // The text is of the parts recorded until the stop, in order.
      const parts = recording.parts.length;
      void Promise.resolve(this.options.openStore())
        .then((store) => store.keepLiveTranscript(recordingId, transcriptId, parts))
        .then(
          (outcome) => {
            if (outcome !== "kept") console.warn(`The live transcript was not kept with the recording (${outcome}).`);
          },
          (error: unknown) => console.warn(`The live transcript was not kept with the recording (${String(error)}).`),
        )
        .finally(done);
    });
    const unsubscribe = live.subscribe(() => {
      const { status, transcriptId, finishing } = live.getSnapshot();
      keep();
      if (!transcriptId && !finishing) done();
      if (status === "ended") unsubscribe();
    });
    live.stop();
    if (live.getSnapshot().finishing) this.finishing = true;
  }

  private clearFinishing() {
    this.finishing = false;
    this.sendQueued = false;
  }

  private onCapture = () => {
    this.followLive();
    const { status, recording, error } = this.capture.getSnapshot();
    // Each stop gives the whole recording again, also after "Fortsätt spela in".
    if (status === "stopped" && recording && this.ready !== recording) {
      this.ready = recording;
      // A stop at the flow's size limit says so; what was recorded is kept.
      if (error) this.problem = { title: error };
      else if (this.problem?.title === END_UNCONFIRMED) this.problem = null;
    }
    if (status === "recording") this.problem = null;
    this.emit();
  };

  private derive(): SessionSnapshot {
    const capture = this.capture.getSnapshot();
    const capturing =
      capture.status === "recording" || capture.status === "paused" || capture.status === "interrupted";
    const transcription = this.contract?.transcription;
    const speakerLabels = speakerLabelsFor(transcription?.speaker_labels, this.explicitSpeakerLabels);
    const speakerCount = asksSpeakerCount(transcription, speakerLabels) ? this.speakerCountText : null;
    const own = this.ownCountField();
    return {
      modes: this.modes,
      modesNote: this.modesNote,
      mode: this.mode,
      phase: capturing
        ? (capture.status as "recording" | "paused" | "interrupted")
        : this.starting
          ? "starting"
          : this.ready
            ? "ready"
            : "setup",
      details: this.details,
      invalid: this.invalid,
      speakerLabels,
      speakerCount,
      speakerCountFromNames:
        this.countFollowsNames &&
        (own ? filledValue(this.details[own]) : speakerCount !== null && speakerCount !== ""),
      recording: capturing ? capture.recording : this.ready,
      awaitingDevice: capture.awaitingDevice && this.ready === capture.recording,
      file: this.file,
      stepFiles: this.stepFiles,
      stepProblems: this.stepProblems,
      missingFiles: this.missingFiles,
      // The latest pick while its length is read: the file shown is not yet the last one that fitted.
      fileChecking: this.file !== null && this.file !== this.accepted,
      live: this.live,
      finishing: this.finishing,
      finishQueued: this.sendQueued,
      // What a press just answered comes first (a deletion the device refused). Blocked, with nothing else to say, the
      // reason stands for as long as it holds: over a recording made ready before, in place of its ways on.
      problem: this.problem ?? (this.blocked() ? SPEAKERS_UNAVAILABLE : null),
    };
  }

  private emit() {
    const next = this.derive();
    const changed = (Object.keys(next) as (keyof SessionSnapshot)[]).some(
      (key) => next[key] !== this.snapshot[key],
    );
    if (!changed) return;
    this.snapshot = next;
    this.listeners.forEach((listener) => listener());
  }

  private read(key: string): string | null {
    try {
      return this.options.storage?.getItem(key) ?? null;
    } catch {
      return null;
    }
  }

  private write(key: string, value: string) {
    try {
      this.options.storage?.setItem(key, value);
    } catch {
      // Blocked storage: the choice is only a convenience.
    }
  }
}
