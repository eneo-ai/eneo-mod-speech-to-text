import assert from "node:assert/strict";
import test, { afterEach } from "node:test";

import { ApiError, deriveRunIdempotencyKey, type FormField, type Json, type RunContract } from "./api";
import { openRecordingStore, type RecordingStore } from "./recording-store";
import { createOnlineStatus } from "./online-status";
import { submitRecording } from "./submit-run";
import { LiveTranscriber, type LiveSnapshot, type LiveSocket } from "./live-transcriber";
import type { CaptureDeps } from "./recording-session";
import type { DraftStorage } from "./drafts";
import {
  FlowSession,
  availableModes,
  missingModesNote,
  acceptedFormats,
  fileAccept,
  primaryActionLabel,
  readSpeakerCount,
  oneRecordingLimitSeconds,
  captureLimits,
  speakerLabelsFor,
  speakerLabelsGap,
  SPEAKERS_UNAVAILABLE,
  storageLine,
  uploadFieldLabel,
  uploadFieldTakes,
  type DetailValue,
  type LiveClient,
  type SubmitRequest,
} from "./flow-session";
import type { KeyValueStorage } from "./browser-storage";
import { markUploadStep } from "./upload";
import { createActionLabel, makesText } from "./flow-output";
import { lastUsedFlow, withLastUsedFirst } from "./last-used-flow";

const settle = () => new Promise((resolve) => setImmediate(resolve));

async function until(condition: () => boolean, what = "condition") {
  for (let i = 0; i < 1_000; i += 1) {
    if (condition()) return;
    await settle();
  }
  assert.fail(`${what} never happened`);
}

class FakeTrack extends EventTarget {
  readonly kind = "audio";
  readyState: MediaStreamTrackState = "live";
  muted = false;
  stop() {
    this.readyState = "ended";
  }
}

class FakeStream {
  readonly track = new FakeTrack();
  getTracks() {
    return [this.track];
  }
  getAudioTracks() {
    return [this.track];
  }
}

class FakeRecorder extends EventTarget {
  state: "inactive" | "recording" | "paused" = "inactive";
  start() {
    this.state = "recording";
  }
  pause() {
    this.state = "paused";
  }
  resume() {
    this.state = "recording";
  }
  requestData() {}
  emit(text: string) {
    this.dispatchEvent(Object.assign(new Event("dataavailable"), { data: new Blob([text]) }));
  }
  stop() {
    if (this.state === "inactive") return;
    this.state = "inactive";
    setImmediate(() => {
      this.emit(".");
      this.dispatchEvent(new Event("stop"));
    });
  }
}

function memoryStorage(initial: Record<string, string> = {}): KeyValueStorage & { data: Record<string, string> } {
  const data = { ...initial };
  return {
    data,
    getItem: (key) => data[key] ?? null,
    setItem: (key, value) => void (data[key] = value),
  };
}

const audioContract = (overrides: Partial<RunContract> = {}): RunContract => ({
  flow_id: "flow-1",
  published_flow_version: 3,
  form_fields: [
    { name: "deltagare", label: "Deltagare", type: "list", required: false },
    { name: "motesnamn", label: "Mötets namn", type: "text", required: true, default: "Kommunstyrelsen" },
  ],
  steps_requiring_input: [
    {
      step_id: "step-audio",
      input_format: "audio",
      max_files: 10,
      max_file_size_bytes: 50 * 1024 * 1024,
      accepted_mimetypes: ["audio/webm", "audio/mpeg"],
    },
  ],
  transcription: {
    live: { available: true, reason: null },
    speaker_labels: { selectable: true, required: false, default: true },
  },
  ...overrides,
});

/** A live-text session as far as the flow session drives it. */
function fakeLiveClient() {
  const calls: string[] = [];
  const opened: string[] = [];
  const recordingIds: Array<string | undefined> = [];
  const earlier: unknown[] = [];
  const streams: unknown[] = [];
  const listeners = new Set<() => void>();
  let snapshot: LiveSnapshot = { status: "connecting", pieces: [], pending: "", started: false };
  const client: LiveClient = {
    open(stepId, recordingId, pieces) {
      opened.push(stepId);
      recordingIds.push(recordingId);
      earlier.push(pieces);
      return {
        getSnapshot: () => snapshot,
        subscribe: (listener) => {
          listeners.add(listener);
          return () => void listeners.delete(listener);
        },
        listen: (stream) => void streams.push(stream),
        setRecording: (on) => void calls.push(on ? "recording" : "paused"),
        markPart: () => void calls.push("part"),
        stop: () => void calls.push("stop"),
        dispose: () => void calls.push("dispose"),
      };
    },
  };
  /** What the relay's last message made of the session. */
  const report = (patch: Partial<LiveSnapshot>) => {
    snapshot = { ...snapshot, ...patch };
    listeners.forEach((listener) => listener());
  };
  return {
    client,
    calls,
    opened,
    recordingIds,
    earlier,
    streams,
    report,
    get snapshot() {
      return snapshot;
    },
  };
}

/** A tab's sessionStorage, which the page's drafts live in across a reload. */
function memoryDrafts(): DraftStorage {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    key: (index) => [...data.keys()][index] ?? null,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
    removeItem: (key) => void data.delete(key),
  };
}

// A page always goes away in the end, and a recording left running goes with it: so does every test's.
const sessions: FlowSession[] = [];
afterEach(() => sessions.splice(0).forEach((session) => session.dispose()));

async function setup(
  options: {
    store?: RecordingStore;
    storage?: KeyValueStorage;
    getStream?: CaptureDeps["getStream"];
    live?: LiveClient | null;
    drafts?: DraftStorage;
  } = {},
) {
  const store = options.store ?? (await openRecordingStore({}));
  const streams: FakeStream[] = [];
  const recorders: FakeRecorder[] = [];
  const session = new FlowSession({
    flowId: "flow-1",
    flowName: "Nämndmöte till rapport",
    ownerId: "user-1",
    openStore: () => store,
    captureDeps: {
      getStream:
        options.getStream ??
        (async () => {
          const stream = new FakeStream();
          streams.push(stream);
          return stream as unknown as MediaStream;
        }),
      createRecorder: () => {
        const recorder = new FakeRecorder();
        recorders.push(recorder);
        return recorder as unknown as MediaRecorder;
      },
    },
    pickMimeType: () => "audio/webm;codecs=opus",
    storage: options.storage ?? memoryStorage(),
    live: options.live === undefined ? fakeLiveClient().client : options.live,
    drafts: options.drafts,
  });
  sessions.push(session);
  return { session, store, streams, recorders };
}

test("a way the flow would offer but this browser or Eneo cannot give is said, not silently left out", () => {
  const withLive = audioContract();
  const live = (reason: "model_unavailable" | "model_not_realtime") =>
    audioContract({ transcription: { live: { available: false, reason }, speaker_labels: { selectable: true, required: false, default: true } } });
  assert.equal(missingModesNote(withLive, { canRecord: true, liveClient: true }), null, "every way is there");
  assert.equal(
    missingModesNote(withLive, { canRecord: false, liveClient: true }),
    "Inspelning fungerar inte här. Öppna sidan via en säker adress (https) i en uppdaterad webbläsare, eller ladda upp en fil i stället.",
  );
  assert.equal(missingModesNote(withLive, { canRecord: true, liveClient: false }), "Livetext är inte tillgänglig just nu. Du kan spela in som vanligt.");
  assert.equal(missingModesNote(live("model_unavailable"), { canRecord: true, liveClient: true }), "Livetext är inte tillgänglig just nu. Du kan spela in som vanligt.");
  assert.equal(missingModesNote(live("model_not_realtime"), { canRecord: true, liveClient: true }), null, "a flow that never streams has nothing missing");
  const documentFlow = audioContract({ steps_requiring_input: [{ step_id: "step-doc", input_format: "document" }], transcription: null });
  assert.equal(missingModesNote(documentFlow, { canRecord: false, liveClient: false }), null, "a document flow records nothing");
});

test("the flow offers Strömma only when its live text is available, Spela in only when the browser can record, and Ladda upp always", () => {
  const withLive = audioContract();
  assert.deepEqual(availableModes(withLive, { canRecord: true, liveClient: true }), ["stromma", "spela-in", "ladda-upp"]);
  const noLive = audioContract({
    transcription: {
      live: { available: false, reason: "model_not_realtime" },
      speaker_labels: { selectable: true, required: false, default: true },
    },
  });
  assert.deepEqual(availableModes(noLive, { canRecord: true, liveClient: true }), ["spela-in", "ladda-upp"]);
  assert.deepEqual(availableModes(withLive, { canRecord: true, liveClient: false }), ["spela-in", "ladda-upp"]);
  assert.deepEqual(availableModes(withLive, { canRecord: false, liveClient: true }), ["ladda-upp"]);
  const documentFlow = audioContract({
    steps_requiring_input: [{ step_id: "step-doc", input_format: "document" }],
    transcription: null,
  });
  assert.deepEqual(availableModes(documentFlow, { canRecord: true, liveClient: true }), ["ladda-upp"]);
  assert.deepEqual(
    availableModes(audioContract({ steps_requiring_input: [] }), { canRecord: true, liveClient: true }),
    [],
  );
});

test("choosing a card only selects the mode; the microphone is asked for on the explicit start", async () => {
  let asked = 0;
  const { session } = await setup({
    getStream: async () => {
      asked += 1;
      return new FakeStream() as unknown as MediaStream;
    },
  });
  session.setContract(audioContract());
  session.selectMode("spela-in");
  session.selectMode("stromma");
  session.selectMode("spela-in");
  await settle();
  assert.equal(asked, 0, "choosing never asks for the microphone");
  assert.equal(session.getSnapshot().phase, "setup");

  await session.start();
  assert.equal(asked, 1);
  assert.equal(session.getSnapshot().phase, "recording");
});

test("a recording keeps each file within the time the contract gives Eneo's audio, and without one only bytes count", async (t) => {
  const [audio] = audioContract().steps_requiring_input!;
  const recordFor = async (max_duration_seconds: number | null) => {
    const { session } = await setup();
    t.after(() => session.dispose());
    session.setContract(
      audioContract({ steps_requiring_input: [{ ...audio, max_files: 1, max_file_size_bytes: 10 ** 12, max_duration_seconds }] }),
    );
    session.selectMode("spela-in");
    await session.start();
    return session.capture.timeLeftMs()!;
  };
  const timed = await recordFor(90 * 60);
  assert.ok(timed <= 89 * 60_000 && timed > 89 * 60_000 - 10_000, `${timed} ms: bytes alone would allow days`);
  assert.ok((await recordFor(null)) > 24 * 3_600_000, "no time limit: the bytes decide");
});

test("the last chosen mode is remembered per flow and used when it is still offered", async () => {
  const storage = memoryStorage();
  const first = await setup({ storage });
  first.session.setContract(audioContract());
  assert.equal(first.session.getSnapshot().mode, "stromma", "the first offered mode by default");
  first.session.selectMode("ladda-upp");

  const again = await setup({ storage });
  again.session.setContract(audioContract());
  assert.equal(again.session.getSnapshot().mode, "ladda-upp");

  storage.setItem("tal-till-text:mode:flow-1", "stromma");
  const liveGone = await setup({ storage });
  liveGone.session.setContract(
    audioContract({
      transcription: {
        live: { available: false, reason: "model_unavailable" },
        speaker_labels: { selectable: true, required: false, default: true },
      },
    }),
  );
  assert.equal(liveGone.session.getSnapshot().mode, "spela-in", "a remembered mode no longer offered falls back");
});

test("the mode is fixed while recording and paused", async () => {
  const { session } = await setup();
  session.setContract(audioContract());
  session.selectMode("spela-in");
  await session.start();
  session.selectMode("ladda-upp");
  assert.equal(session.getSnapshot().mode, "spela-in");
  session.togglePause();
  assert.equal(session.getSnapshot().phase, "paused");
  session.selectMode("stromma");
  assert.equal(session.getSnapshot().mode, "spela-in");
});

test("speaker labels: the flow's default in every mode, Strömma included, and an explicit choice survives mode changes", async () => {
  const option = { selectable: true, required: false, default: true };
  assert.equal(speakerLabelsFor(option, null), true);
  assert.equal(speakerLabelsFor({ ...option, default: false }, null), false);
  assert.equal(speakerLabelsFor(option, false), false);
  assert.equal(speakerLabelsFor({ ...option, selectable: false }, true), null, "not offered: nothing is sent");
  assert.equal(speakerLabelsFor(null, null), null);

  const { session } = await setup();
  session.setContract(audioContract());
  assert.equal(session.getSnapshot().mode, "stromma", "Strömma is selected first");
  assert.equal(session.getSnapshot().speakerLabels, true, "the flow promises speaker labels, so Strömma keeps them");
  session.setSpeakerLabels(false);
  session.selectMode("ladda-upp");
  assert.equal(session.getSnapshot().speakerLabels, false, "the explicit choice is kept");
  session.setSpeakerLabels(true);
  session.selectMode("stromma");
  assert.equal(session.getSnapshot().speakerLabels, true);
});

/** A flow whose transcription service labels speakers, and whose form asks no count of its own. */
const countContract = (transcription: Partial<NonNullable<RunContract["transcription"]>> = {}) =>
  audioContract({
    transcription: {
      live: { available: true, reason: null },
      speaker_labels: { selectable: true, required: false, default: true },
      max_speakers: { form_field: null },
      ...transcription,
    },
  });

test("Antal talare is asked only when the flow's form asks no count and the run labels speakers", async () => {
  const { session } = await setup();
  session.setContract(countContract());
  assert.equal(session.getSnapshot().speakerCount, "", "labels on by the flow's default: asked, and empty");
  session.setSpeakerLabels(false);
  assert.equal(session.getSnapshot().speakerCount, null, "Märk upp talare off: not asked");
  session.setSpeakerLabels(true);
  session.setSpeakerCount("4");
  assert.equal(session.getSnapshot().speakerCount, "4");
  session.setContract(countContract({ max_speakers: { form_field: "antal_talare" } }));
  assert.equal(session.getSnapshot().speakerCount, null, "the flow's own form asks for the count");
  session.setContract(countContract({ max_speakers: null }));
  assert.equal(session.getSnapshot().speakerCount, null, "no service labels speakers");
  session.setContract(audioContract());
  assert.equal(session.getSnapshot().speakerCount, null, "an Eneo that offers no max_speakers");
  session.setContract(countContract({ speaker_labels: { selectable: false, required: true, default: true } }));
  assert.equal(session.getSnapshot().speakerCount, "4", "a flow that requires labels asks too, with what was typed");
});

test("speaker labels Eneo cannot make now block a flow that requires them and leave another unlabelled; no reason says nothing", () => {
  const required = { selectable: false, required: true, default: true };
  const optional = { selectable: true, required: false, default: true };
  for (const reason of ["not_chosen", "picked_unavailable", "a_reason_from_a_newer_eneo"]) {
    assert.equal(speakerLabelsGap({ ...required, unavailable_reason: reason }), "blocked", reason);
    assert.equal(speakerLabelsGap({ ...optional, unavailable_reason: reason }), "unlabelled", reason);
  }
  assert.equal(speakerLabelsGap(required), null, "an older Eneo, which does not say");
  assert.equal(speakerLabelsGap({ ...required, unavailable_reason: null }), null, "nothing is in the way");
  assert.equal(speakerLabelsGap({ ...optional, unavailable_reason: null }), null);
  assert.equal(speakerLabelsGap(null), null, "a flow that transcribes nothing");
});

test("optional speaker labels Eneo cannot make now leave the run as it is: no choice and no count are asked or sent, and the person's are back with the labels", async () => {
  const sent: SubmitRequest[] = [];
  const { session } = await setup();
  session.setHandlers({ submit: async (request) => void sent.push(request) });
  const unlabelled = countContract({ speaker_labels: { selectable: true, required: false, default: true, unavailable_reason: "picked_unavailable" } });
  const choices = () => [session.getSnapshot().speakerLabels, session.getSnapshot().speakerCount];
  session.setContract(countContract());
  session.setSpeakerLabels(true);
  session.setSpeakerCount("4");
  session.setContract(unlabelled);
  assert.deepEqual(choices(), [null, null], "a switch that could not be kept is not offered");
  session.setContract(countContract());
  assert.deepEqual(choices(), [true, "4"], "what the person chose, once it can be done");
  session.setContract(unlabelled);
  session.selectMode("ladda-upp");
  session.chooseFile(new File(["x"], "mote.webm", { type: "audio/webm" }));
  assert.equal(await session.createDocument(), true, "nothing is in the run's way");
  assert.deepEqual([sent[0].speakerLabels, sent[0].maxSpeakers], [undefined, undefined]);
  assert.equal(session.getSnapshot().problem, null);
});

test("a flow that requires speaker labels Eneo cannot make now takes no way in, and a recording made ready before stays and says why", async () => {
  const blocked = countContract({ speaker_labels: { selectable: false, required: true, default: true, unavailable_reason: "not_chosen" } });
  const sent: SubmitRequest[] = [];
  const { session, store, streams, recorders } = await setup();
  session.setHandlers({ submit: async (request) => void sent.push(request) });
  session.setContract(blocked);
  assert.deepEqual(session.getSnapshot().problem, SPEAKERS_UNAVAILABLE);
  session.selectMode("spela-in");
  await session.start();
  assert.equal(streams.length, 0, "the microphone is not asked for");
  session.selectMode("ladda-upp");
  session.chooseFile(new File(["x"], "mote.webm", { type: "audio/webm" }));
  assert.equal(await session.createDocument(), false, "a file is not sent");
  const earlier = await store.create({
    ownerId: "user-1",
    flowId: "flow-1",
    flowName: "Nämndmöte till rapport",
    stepId: "step-audio",
    inputMode: "record",
    mimeType: "audio/webm",
  });
  await store.startPart(earlier.id);
  await store.append(earlier.id, 0, new Blob(["before the reload"]), 60_000);
  store.release(earlier.id); // the tab that recorded it is gone
  await session.continueCutOff((await store.get(earlier.id))!);
  assert.equal(streams.length, 0, "nor is a recording a reload cut off recorded on");
  session.adopt(earlier);
  assert.equal(await session.createDocument(), false);
  assert.equal(session.getSnapshot().phase, "setup", "a recording made earlier stays in its list");
  assert.equal(sent.length, 0);

  // Recorded while the flow could run, and the flow changed before the send.
  session.setContract(countContract());
  assert.equal(session.getSnapshot().problem, null, "usable again: nothing left to say");
  session.selectMode("spela-in");
  await session.start();
  recorders[0].emit("audio");
  await session.stop();
  await until(() => session.getSnapshot().phase === "ready");
  const recording = session.getSnapshot().recording;
  session.setContract(blocked);
  assert.equal(await session.createDocument(), false);
  await session.continueStopped();
  assert.deepEqual([session.getSnapshot().phase, session.getSnapshot().recording], ["ready", recording], "kept, and not recorded on");
  assert.equal(session.getSnapshot().problem?.title, "Flödet kan inte användas just nu.");
  assert.equal(sent.length, 0);
});

test("advice from before the flow became blocked gives way to the reason, and what a press answers while it is blocked is said and kept", async () => {
  const blocked = () => countContract({ speaker_labels: { selectable: false, required: true, default: true, unavailable_reason: "picked_unavailable" } });
  const { session, store, recorders } = await setup();
  session.setContract(countContract());
  session.setHandlers({
    submit: async () => {
      throw new ApiError(409, "The flow has a newer published version.", null, "flow_run_stale_version");
    },
    // The newer version requires speaker labels that cannot be made now.
    reloadFlow: async () => session.setContract(blocked()),
  });
  session.selectMode("spela-in");
  await session.start();
  recorders[0].emit("audio");
  await session.stop();
  await until(() => session.getSnapshot().phase === "ready");
  assert.equal(await session.createDocument(), false);
  // "Kontrollera uppgifterna och välj Skapa dokument igen" would send the person to an action that is no longer there.
  assert.deepEqual(session.getSnapshot().problem, SPEAKERS_UNAVAILABLE, "nothing can be tried again, so the reason stands");

  store.remove = async () => {
    throw new Error("the device refused");
  };
  await session.discard();
  const refused = { title: "Inspelningen kunde inte tas bort.", detail: "Försök igen." };
  assert.deepEqual(session.getSnapshot().problem, refused, "the deletion's own answer, not the flow's standing reason");
  session.setContract(blocked());
  assert.deepEqual(session.getSnapshot().problem, refused, "kept through a newer contract that is blocked too");
  assert.equal(session.getSnapshot().phase, "ready", "and the recording is kept");
});

test("Antal talare takes a whole number from 1 to 20, or nothing", () => {
  for (const [text, count] of [["", undefined], ["  ", undefined], ["1", 1], [" 4 ", 4], ["20", 20]] as const) {
    assert.equal(readSpeakerCount(text), count, JSON.stringify(text));
  }
  for (const text of ["0", "21", "2.5", "-1", "1e1", "tre"]) assert.equal(readSpeakerCount(text), "invalid", text);
  assert.equal(readSpeakerCount(null), undefined, "not asked: nothing");
  assert.equal(readSpeakerCount("21", Infinity), 21, "a flow's own field has no ceiling");
  for (const text of ["9".repeat(400), `${"0".repeat(5000)}1`]) {
    assert.equal(readSpeakerCount(text, Infinity), "invalid", "but no longer than 15 digits");
  }
});

test("a count goes with the run as maxSpeakers; empty or not asked sends none, and one that is no count starts and sends nothing", async () => {
  const sent: SubmitRequest[] = [];
  const { session, recorders } = await setup();
  session.setHandlers({ submit: async (request) => void sent.push(request) });
  session.setContract(countContract());
  session.selectMode("spela-in");
  session.setSpeakerCount("25");
  await session.start();
  assert.equal(session.getSnapshot().phase, "setup", "never a recording whose count cannot be sent or put right");
  session.setSpeakerCount("4");
  await session.start();
  recorders[0].emit("audio");
  await session.stop();
  await until(() => session.getSnapshot().phase === "ready");
  assert.equal(await session.createDocument(), true);
  assert.equal(sent[0].maxSpeakers, 4);

  const upload = () => session.chooseFile(new File(["x"], "mote.webm", { type: "audio/webm" }));
  session.selectMode("ladda-upp");
  upload();
  session.setSpeakerCount("0");
  assert.equal(await session.createDocument(), false);
  assert.equal(sent.length, 1, "a count that is no count is never sent");
  session.setSpeakerCount("");
  assert.equal(await session.createDocument(), true);
  assert.equal(sent[1].maxSpeakers, undefined, "empty: automatic");
  upload();
  session.setSpeakerCount("3");
  session.setSpeakerLabels(false);
  assert.equal(await session.createDocument(), true);
  assert.equal(sent[2].maxSpeakers, undefined, "labels off: no count, whatever was typed");
});

test("two presses of Skapa dokument at once send the recording once", async () => {
  const sent: SubmitRequest[] = [];
  const { session, recorders } = await setup();
  session.setHandlers({ submit: async (request) => void sent.push(request) });
  session.setContract(audioContract());
  session.selectMode("spela-in");
  await session.start();
  recorders[0].emit("audio");
  await session.stop();
  await until(() => session.getSnapshot().phase === "ready");
  const answers = await Promise.all([session.createDocument(), session.createDocument()]);
  assert.equal(sent.length, 1, "one run is asked for");
  assert.deepEqual(answers.slice().sort(), [false, true]);
});

test("a file whose length cannot be read is not left checking: its length is Eneo's to judge", async () => {
  const sent: SubmitRequest[] = [];
  const { session } = await setup();
  session.setHandlers({ submit: async (request) => void sent.push(request) });
  session.setProbeDuration(() => Promise.reject(new Error("the browser could not read it")));
  session.setContract(audioContract());
  session.selectMode("ladda-upp");
  session.chooseFile(new File(["audio"], "mote.mp3", { type: "audio/mpeg" }));
  await until(() => !session.getSnapshot().fileChecking, "the check over");
  assert.equal(await session.createDocument(), true);
  assert.equal(sent.length, 1);
});

const PEOPLE: FormField = { name: "motesdeltagare", label: "Vilka deltar?", type: "list", required: false };
/** Eneo names the speaker-mapping step's participants field; the count follows only that one. */
const PARTICIPANTS = { form_field: null, participants_field: "motesdeltagare" };

test("Antal talare follows the number of names until the person edits it, and the run gets what it shows", async () => {
  const sent: SubmitRequest[] = [];
  const { session } = await setup();
  session.setContract({ ...countContract({ max_speakers: PARTICIPANTS }), form_fields: [PEOPLE] });
  const count = () => [session.getSnapshot().speakerCount, session.getSnapshot().speakerCountFromNames];
  assert.deepEqual(count(), ["", false], "no names: empty, no hint");
  session.setDetail("motesdeltagare", ["Gunnar", "Maria"]);
  assert.deepEqual(count(), ["2", true], "the participants field Eneo names");
  session.setDetail("motesdeltagare", ["Gunnar", "Maria", "Sara"]);
  assert.deepEqual(count(), ["3", true]);
  session.setDetail("motesdeltagare", []);
  assert.deepEqual(count(), ["", false], "no names again: empty");
  session.setDetail("motesdeltagare", Array.from({ length: 21 }, (_, i) => `Person ${i}`));
  assert.deepEqual(count(), ["", false], "never a prefill the field would refuse");
  session.setDetail("motesdeltagare", ["Gunnar", "Maria"]);
  session.setSpeakerCount("4");
  assert.deepEqual(count(), ["4", false], "edited: the person's, and the hint goes");
  session.setDetail("motesdeltagare", ["Gunnar"]);
  assert.deepEqual(count(), ["4", false], "the names no longer change it");
  session.setSpeakerCount("");
  session.setDetail("motesdeltagare", ["Gunnar", "Maria"]);
  assert.equal(session.getSnapshot().speakerCount, "", "cleared stays cleared");

  const other = await setup();
  other.session.setHandlers({ submit: async (request) => void sent.push(request) });
  other.session.setContract({ ...countContract({ max_speakers: PARTICIPANTS }), form_fields: [PEOPLE] });
  other.session.setDetail("motesdeltagare", ["Gunnar", "Maria"]);
  other.session.selectMode("ladda-upp");
  other.session.chooseFile(new File(["x"], "mote.webm", { type: "audio/webm" }));
  assert.equal(await other.session.createDocument(), true);
  assert.equal(sent[0].maxSpeakers, 2, "the prefill is sent as max_speakers");
});

test("a count the person edited comes back as typed after a reload, with their labels choice, and a recovered recording sends it", async () => {
  const drafts = memoryDrafts();
  const store = await openRecordingStore({});
  // Labels off unless the person switches them on: the count is asked only then.
  const contract = {
    ...countContract({ speaker_labels: { selectable: true, required: false, default: false }, max_speakers: PARTICIPANTS }),
    form_fields: [PEOPLE],
  };
  const before = await setup({ drafts, store });
  before.session.setContract(contract);
  before.session.setSpeakerLabels(true);
  before.session.setDetail("motesdeltagare", ["Gunnar", "Maria"]);
  before.session.setSpeakerCount("4");
  before.session.dispose(); // the page reloaded before the send

  const sent: SubmitRequest[] = [];
  const after = await setup({ drafts, store });
  after.session.setHandlers({ submit: async (request) => void sent.push(request) });
  after.session.setContract(contract);
  const count = () => [after.session.getSnapshot().speakerCount, after.session.getSnapshot().speakerCountFromNames];
  assert.equal(after.session.getSnapshot().speakerLabels, true, "the labels choice the person made");
  assert.deepEqual(count(), ["4", false], "as typed, and still theirs");
  after.session.setDetail("motesdeltagare", ["Gunnar", "Maria", "Sara"]);
  assert.deepEqual(count(), ["4", false], "the names do not change it");

  const recording = await store.create({
    ownerId: "user-1",
    flowId: "flow-1",
    flowName: "Nämndmöte till rapport",
    stepId: "step-audio",
    inputMode: "record",
    mimeType: "audio/webm",
  });
  after.session.adopt(recording);
  assert.equal(await after.session.createDocument(), true);
  assert.deepEqual([sent[0].speakerLabels, sent[0].maxSpeakers], [true, 4], "the bound the person saw");
});

test("a send that goes through keeps the names of each list field for the flow's next setup; one that is refused keeps none", async () => {
  const { lastNames } = await import("./participants");
  const storage = memoryStorage();
  const refused = await setup({ storage });
  refused.session.setHandlers({ submit: async () => Promise.reject(new Error("Nätverket svarade inte.")) });
  refused.session.setContract(audioContract());
  refused.session.setDetail("deltagare", ["Gunnar", "Maria"]);
  refused.session.selectMode("ladda-upp");
  refused.session.chooseFile(new File(["x"], "mote.webm", { type: "audio/webm" }));
  assert.equal(await refused.session.createDocument(), false);
  assert.deepEqual(lastNames(storage, "user-1", "flow-1", "deltagare"), [], "nothing was sent");

  refused.session.setHandlers({ submit: async () => undefined });
  assert.equal(await refused.session.createDocument(), true);
  assert.deepEqual(lastNames(storage, "user-1", "flow-1", "deltagare"), ["Gunnar", "Maria"]);
  assert.deepEqual(lastNames(storage, "user-1", "flow-1", "motesnamn"), [], "a field of text keeps no names");
});

test("Märk upp talare switched on is the flow's next setup's too, after the send has cleared the draft", async () => {
  const storage = memoryStorage();
  const drafts = memoryDrafts();
  // The flow's own default is off.
  const contract = audioContract({ transcription: { live: { available: true, reason: null }, speaker_labels: { selectable: true, required: false, default: false } } });
  const first = await setup({ storage, drafts });
  first.session.setHandlers({ submit: async () => undefined });
  first.session.setContract(contract);
  first.session.setSpeakerLabels(true);
  first.session.selectMode("ladda-upp");
  first.session.chooseFile(new File(["x"], "mote.webm", { type: "audio/webm" }));
  first.session.setDetail("motesnamn", "Kommunstyrelsen");
  assert.equal(await first.session.createDocument(), true);
  first.session.dispose();

  const next = await setup({ storage, drafts });
  next.session.setContract(contract);
  assert.equal(next.session.getSnapshot().speakerLabels, true, "on, as the person left it");
});

test("Märk upp talare switched off stays off against a flow whose default is on, and is ignored where the flow stops offering it", async () => {
  const storage = memoryStorage();
  const first = await setup({ storage });
  first.session.setContract(audioContract());
  assert.equal(first.session.getSnapshot().speakerLabels, true, "the flow's default");
  first.session.setSpeakerLabels(false);
  first.session.dispose();

  const next = await setup({ storage });
  next.session.setContract(audioContract());
  assert.equal(next.session.getSnapshot().speakerLabels, false, "off, as the person left it");

  const other = await setup({ storage });
  other.session.setContract(audioContract({ transcription: { live: { available: true, reason: null }, speaker_labels: { selectable: false, required: false, default: false } } }));
  assert.equal(other.session.getSnapshot().speakerLabels, null, "a flow that offers no switch sends no choice");
});

test("a count that followed the names is worked out again from the restored names after a reload", async () => {
  const drafts = memoryDrafts();
  const contract = { ...countContract({ max_speakers: PARTICIPANTS }), form_fields: [PEOPLE] };
  const before = await setup({ drafts });
  before.session.setContract(contract);
  before.session.setDetail("motesdeltagare", ["Gunnar", "Maria"]);
  before.session.dispose();

  const after = await setup({ drafts });
  after.session.setContract(contract);
  const count = () => [after.session.getSnapshot().speakerCount, after.session.getSnapshot().speakerCountFromNames];
  assert.deepEqual(count(), ["2", true], "from the restored names, with its hint");
  after.session.setDetail("motesdeltagare", ["Gunnar", "Maria", "Sara"]);
  assert.deepEqual(count(), ["3", true], "and it still follows them");
});

test("only the participants field Eneo names fills the count: an agenda list, a missing field or a text field fill nothing", async () => {
  const AGENDA: FormField = { name: "dagordning", label: "Dagordning", type: "list", required: false };
  const fills = async (participantsField: string | null, fields: FormField[], name: string, value: DetailValue) => {
    const { session } = await setup();
    session.setContract({
      ...countContract({ max_speakers: { form_field: null, participants_field: participantsField } }),
      form_fields: fields,
    });
    session.setDetail(name, value);
    return session.getSnapshot().speakerCount;
  };
  assert.equal(await fills(null, [AGENDA], "dagordning", ["Budget", "Skolskjuts"]), "", "an agenda is no list of speakers");
  assert.equal(await fills("motesdeltagare", [AGENDA], "dagordning", ["Budget"]), "", "a field the form does not have");
  const text: FormField = { name: "namn", label: "Vilka deltar?", type: "text", required: false };
  assert.equal(await fills("namn", [text], "namn", "Gunnar, Maria"), "", "names in free text are not counted");
  assert.equal(await fills("motesdeltagare", [AGENDA, PEOPLE], "motesdeltagare", ["Gunnar", "Maria"]), "2", "the named field, beside another list");
});

test("the flow's own count field is prefilled from the names in its place, and sent as that field", async () => {
  const sent: SubmitRequest[] = [];
  const { session } = await setup();
  session.setHandlers({ submit: async (request) => void sent.push(request) });
  const antal: FormField = { name: "antal", label: "Antal talare", type: "number", required: false };
  const contract = countContract({ max_speakers: { form_field: "antal", participants_field: "motesdeltagare" } });
  session.setContract({ ...contract, form_fields: [PEOPLE, antal] });
  session.setDetail("motesdeltagare", ["Gunnar", "Maria"]);
  assert.equal(session.getSnapshot().details.antal, "2");
  assert.equal(session.getSnapshot().speakerCount, null, "no second count field");
  assert.equal(session.getSnapshot().speakerCountFromNames, true);
  session.selectMode("ladda-upp");
  session.chooseFile(new File(["x"], "mote.webm", { type: "audio/webm" }));
  assert.equal(await session.createDocument(), true);
  assert.equal(sent[0].payload.antal, "2", "sent as the flow's own field");
  assert.equal(sent[0].maxSpeakers, undefined);

  session.setDetail("antal", "");
  session.setDetail("motesdeltagare", ["Gunnar", "Maria", "Sara"]);
  assert.deepEqual([session.getSnapshot().details.antal, session.getSnapshot().speakerCountFromNames], ["", false]);

  const preset = await setup();
  preset.session.setContract({ ...contract, form_fields: [PEOPLE, { ...antal, default: 5 }] });
  preset.session.setDetail("motesdeltagare", ["Gunnar", "Maria"]);
  assert.equal(preset.session.getSnapshot().details.antal, "5", "a count already there (the flow's default, a restored draft) is kept");
});

test("details start from the flow's defaults, and a refreshed contract keeps the compatible ones", async () => {
  const { session } = await setup();
  session.setContract(audioContract());
  assert.deepEqual(session.getSnapshot().details, { motesnamn: "Kommunstyrelsen" });
  session.setDetail("deltagare", ["Anna Berg", "Erik Lund"]);
  session.setDetail("motesnamn", "Byggnadsnämnden");

  session.setContract(
    audioContract({
      published_flow_version: 4,
      form_fields: [
        { name: "deltagare", label: "Deltagare", type: "list" },
        { name: "motesnamn", label: "Mötets namn", type: "select", options: ["KS", "BN"] },
        { name: "datum", label: "Datum", type: "date", default: "2026-09-23" },
      ],
    }),
  );
  assert.deepEqual(session.getSnapshot().details, {
    deltagare: ["Anna Berg", "Erik Lund"],
    datum: "2026-09-23",
  });
});

test("a multiple choice starts from the flow's default, keeps a list, and lets go of what is no longer an option", async () => {
  const { session } = await setup();
  const choice = { name: "livsomraden", label: "Livsområden", type: "multiselect", options: ["Lärande", "Rörlighet"] };
  session.setContract(audioContract({ form_fields: [{ ...choice, default: "Lärande, Rörlighet" }] }));
  assert.deepEqual(session.getSnapshot().details, { livsomraden: ["Lärande", "Rörlighet"] }, "Eneo reads a default with commas as the choices");
  session.setContract(audioContract({ published_flow_version: 4, form_fields: [choice] }));
  session.setDetail("livsomraden", ["Rörlighet"]);
  session.setContract(audioContract({ published_flow_version: 5, form_fields: [choice] }));
  assert.deepEqual(session.getSnapshot().details, { livsomraden: ["Rörlighet"] }, "a refreshed contract keeps the choice");
  session.setContract(audioContract({ published_flow_version: 6, form_fields: [{ ...choice, options: ["Lärande"] }] }));
  assert.deepEqual(session.getSnapshot().details, {}, "a choice the flow no longer has is not sent");
  session.setDetail("livsomraden", "Lärande");
  session.setContract(audioContract({ published_flow_version: 7, form_fields: [choice] }));
  assert.deepEqual(session.getSnapshot().details, {}, "text kept from when the field was typed in is no choice");

  const sent: SubmitRequest[] = [];
  session.setHandlers({ submit: async (request) => void sent.push(request) });
  session.setDetail("livsomraden", ["Rörlighet", "Lärande"]);
  session.selectMode("ladda-upp");
  session.chooseFile(new File(["x"], "mote.webm", { type: "audio/webm" }));
  assert.equal(await session.createDocument(), true);
  assert.deepEqual(sent[0].payload.livsomraden, ["Rörlighet", "Lärande"], "Eneo gets a list, so an option may hold a comma");
});

test("the storage line says the recording is kept on the device only when the device store keeps it", () => {
  assert.equal(storageLine(true), "Inspelningen sparas på enheten medan du spelar in.");
  assert.equal(storageLine(false), "Låt sidan vara öppen under inspelningen.");
  assert.equal(storageLine(null), "Låt sidan vara öppen under inspelningen.", "unknown is never claimed");
  assert.equal(
    storageLine(true, true),
    "Inspelningen sparas på enheten medan du spelar in. Webbläsaren kan ta bort den om du väntar länge efter att du har stoppat.",
    "a browser that may delete it says so",
  );
  assert.equal(storageLine(false, true), "Låt sidan vara öppen under inspelningen.", "a recording only in this tab says that");
  assert.equal(
    storageLine(true, false, 2 * 3600_000),
    "Inspelningen sparas på enheten medan du spelar in. Inspelningen kan vara högst 2\u00a0h.",
    "the flow's longest recording, before the start",
  );
});

test("each mode has its own primary action", () => {
  assert.equal(primaryActionLabel("stromma", false), "Starta strömning");
  assert.equal(primaryActionLabel("spela-in", false), "Starta inspelning");
  assert.equal(primaryActionLabel("ladda-upp", false), "Välj ljudfil");
  assert.equal(primaryActionLabel("ladda-upp", true), "Skapa dokument");
  assert.equal(primaryActionLabel("ladda-upp", true, true), "Skapa text");
});

test("the action says text exactly when Eneo gives the result back as text in the run, else a document", () => {
  const label = (finalOutput: RunContract["final_output"]) => createActionLabel(makesText(finalOutput));
  assert.equal(label({ output_type: "text", delivery: "payload" }), "Skapa text");
  assert.equal(label({ output_type: "json", delivery: "payload" }), "Skapa text", "data the result view shows as text");
  for (const type of ["pdf", "docx"]) assert.equal(label({ output_type: type, delivery: "artifact" }), "Skapa dokument", type);
  assert.equal(label({ output_type: "json", delivery: "outbound_http" }), "Skapa dokument", "sent on to a receiver");
  assert.equal(label({ output_type: "text" }), "Skapa dokument", "an Eneo that does not say how");
  assert.equal(label(null), "Skapa dokument", "a flow without steps");
  assert.equal(label(undefined), "Skapa dokument");
});

test("a denied or missing microphone says what happened and what to do next, and nothing is recorded", async () => {
  const denied = await setup({
    getStream: async () => {
      throw new DOMException("Permission denied", "NotAllowedError");
    },
  });
  denied.session.setContract(audioContract());
  denied.session.selectMode("spela-in");
  await denied.session.start();
  assert.equal(denied.session.getSnapshot().phase, "setup");
  assert.deepEqual(denied.session.getSnapshot().problem, {
    title: "Mikrofonen är blockerad.",
    detail: "Tillåt mikrofonen för den här sidan i webbläsaren, till exempel via symbolen vid adressfältet, och försök igen.",
    retry: true,
  });
  assert.deepEqual(await denied.store.listUnsent("user-1"), []);

  const missing = await setup({
    getStream: async () => {
      throw new DOMException("Requested device not found", "NotFoundError");
    },
  });
  missing.session.setContract(audioContract());
  await missing.session.start();
  assert.deepEqual(missing.session.getSnapshot().problem, {
    title: "Ingen mikrofon hittades.",
    detail: "Anslut en mikrofon eller välj Ladda upp.",
  });

  // Choosing another mode clears the problem; so does a start that works.
  missing.session.selectMode("ladda-upp");
  assert.equal(missing.session.getSnapshot().problem, null);

  // Held by another app (Teams in a meeting room), and a reason the page does not know.
  for (const [name, problem] of [
    ["NotReadableError", { title: "Mikrofonen kunde inte startas.", detail: "Stäng andra appar som använder mikrofonen och försök igen.", retry: true }],
    ["AbortError", { title: "Inspelningen kunde inte starta.", detail: "Försök igen eller välj Ladda upp.", retry: true }],
  ] as const) {
    const refused = await setup({
      getStream: async () => {
        throw new DOMException("The microphone could not start", name);
      },
    });
    refused.session.setContract(audioContract());
    await refused.session.start();
    assert.deepEqual(refused.session.getSnapshot().problem, problem, name);
  }
});

test("Fortsätt spela in after a lost microphone says why the recorder refused it, and a second press while it waits says nothing", async () => {
  /** A session recording in `contract` whose microphone went away, and the microphone's next answer held until `grant`. */
  async function interrupted(contract: RunContract) {
    let grant = () => {};
    let waiting = false;
    const made = await setup({
      getStream: async () => {
        if (waiting) await new Promise<void>((resolve) => (grant = resolve));
        const stream = new FakeStream();
        made.streams.push(stream);
        return stream as unknown as MediaStream;
      },
    });
    made.session.setContract(contract);
    made.session.selectMode("spela-in");
    await made.session.start();
    made.recorders[0].emit("audio");
    made.streams[0].track.readyState = "ended";
    made.streams[0].track.dispatchEvent(new Event("ended")); // another app takes the microphone
    await until(() => made.session.getSnapshot().phase === "interrupted", "the interruption");
    waiting = true;
    return { ...made, grant: () => grant() };
  }
  const contract = audioContract();
  const oneFile = await interrupted({ ...contract, steps_requiring_input: [{ ...contract.steps_requiring_input![0], max_files: 1 }] });
  await oneFile.session.continueRecording();
  assert.deepEqual(oneFile.session.getSnapshot().problem, { title: "Flödet tar emot högst 1 fil, och inspelningen har redan så många delar." });
  assert.equal(oneFile.streams.length, 1, "no microphone was asked for");

  const { session, grant } = await interrupted(contract);
  const continuing = session.continueRecording(); // waits for the microphone
  await session.continueRecording();
  assert.equal(session.getSnapshot().problem, null, "the first press is still going on");
  grant();
  await continuing;
  assert.equal(session.getSnapshot().phase, "recording");
});

test("stop leads to the ready state with the recording, never back to setup", async () => {
  const { session, recorders } = await setup();
  session.setContract(audioContract());
  session.selectMode("spela-in");
  await session.start();
  assert.equal(session.getSnapshot().phase, "recording");
  recorders[0].emit("audio");
  await session.stop();
  await until(() => session.getSnapshot().phase === "ready", "the ready state");
  const { recording } = session.getSnapshot();
  assert.equal(recording?.state, "stopped");
  assert.equal(recording?.flowId, "flow-1");
});

test("required details are checked when the document is made, not when recording starts", async () => {
  const sent: unknown[] = [];
  const { session, recorders } = await setup();
  session.setHandlers({ submit: async (request) => void sent.push(request) });
  session.setContract(audioContract());
  session.selectMode("spela-in");
  session.setDetail("motesnamn", "  ");
  await session.start();
  assert.equal(session.getSnapshot().phase, "recording", "an empty required field never blocks recording");
  recorders[0].emit("audio");
  await session.stop();
  await until(() => session.getSnapshot().phase === "ready");

  assert.equal(await session.createDocument(), false);
  assert.deepEqual(session.getSnapshot().invalid, ["motesnamn"]);
  assert.equal(sent.length, 0);

  session.setDetail("motesnamn", "Kommunstyrelsen");
  assert.deepEqual(session.getSnapshot().invalid, [], "filling the field clears its error");
});

test("the flow's own speaker count is a whole number from 1, or empty when optional; a required one is asked for", async () => {
  const sent: SubmitRequest[] = [];
  const { session, recorders } = await setup();
  session.setHandlers({ submit: async (request) => void sent.push(request) });
  const withCount = (required: boolean): RunContract => {
    const own = countContract({ max_speakers: { form_field: "antal_talare" } });
    return {
      ...own,
      form_fields: [...(own.form_fields ?? []), { name: "antal_talare", label: "Antal talare", type: "number", required }],
    };
  };
  session.setContract(withCount(false));
  session.selectMode("spela-in");
  await session.start();
  recorders[0].emit("audio");
  await session.stop();
  await until(() => session.getSnapshot().phase === "ready");
  const count = () => sent.at(-1)?.payload.antal_talare;

  for (const text of ["2.5", "0", "-1", "tre"]) {
    session.setDetail("antal_talare", text);
    assert.equal(await session.createDocument(), false, text);
    assert.ok(session.getSnapshot().invalid.includes("antal_talare"), `${text} is no count`);
  }
  assert.equal(sent.length, 0);

  session.setDetail("antal_talare", "");
  assert.ok(!session.getSnapshot().invalid.includes("antal_talare"), "an optional count may be left empty");
  assert.equal(await session.createDocument(), true);
  assert.ok(!("antal_talare" in sent[0].payload), "sent without a count");

  // The flow's field takes any whole count: the 20 of this module's own field is not the flow's rule.
  await session.selectMode("spela-in");
  await session.start();
  recorders.at(-1)!.emit("audio");
  await session.stop();
  await until(() => session.getSnapshot().phase === "ready");
  session.setDetail("antal_talare", "21");
  assert.equal(await session.createDocument(), true);
  assert.equal(String(count()), "21");

  session.setContract(withCount(true));
  await session.selectMode("spela-in");
  await session.start();
  recorders.at(-1)!.emit("audio");
  await session.stop();
  await until(() => session.getSnapshot().phase === "ready");
  session.setDetail("antal_talare", "");
  assert.equal(await session.createDocument(), false, "a required count left empty");
  assert.deepEqual(session.getSnapshot().invalid, ["antal_talare"]);
});

test("Skapa dokument sends the recording with the details and the speaker choice, then starts over with the details kept", async () => {
  const sent: Array<Parameters<Parameters<FlowSession["setHandlers"]>[0]["submit"]>[0]> = [];
  const { session, recorders } = await setup();
  session.setHandlers({ submit: async (request) => void sent.push(request) });
  session.setContract(audioContract());
  session.selectMode("spela-in");
  session.setDetail("deltagare", ["Anna Berg", "Erik Lund"]);
  await session.start();
  recorders[0].emit("audio");
  await session.stop();
  await until(() => session.getSnapshot().phase === "ready");

  assert.equal(await session.createDocument(), true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].input?.kind, "recording");
  assert.deepEqual(sent[0].payload, { deltagare: ["Anna Berg", "Erik Lund"], motesnamn: "Kommunstyrelsen" });
  assert.equal(sent[0].speakerLabels, true);
  const after = session.getSnapshot();
  assert.equal(after.phase, "setup");
  assert.equal(after.recording, null);
  assert.deepEqual(after.details.deltagare, ["Anna Berg", "Erik Lund"], "the participants stay for the next recording");
});

test("a file the flow marks optional may be left out: Skapa dokument sends the details alone; a required one still waits", async () => {
  const sent: Array<Parameters<Parameters<FlowSession["setHandlers"]>[0]["submit"]>[0]> = [];
  const { session } = await setup();
  session.setHandlers({ submit: async (request) => void sent.push(request) });
  const step = audioContract().steps_requiring_input![0];
  session.setContract(audioContract({ steps_requiring_input: [{ ...step, required: false }] }));
  session.selectMode("ladda-upp");
  assert.equal(await session.createDocument(), true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].input, null);

  session.setContract(audioContract());
  session.selectMode("ladda-upp");
  assert.equal(await session.createDocument(), false);
  assert.equal(sent.length, 1, "a required file is never skipped");
});

test("an optional file never turns a send from the unsent list into an empty run while a recording is starting", async () => {
  const sent: unknown[] = [];
  let grant: (stream: MediaStream) => void = () => undefined;
  const { session, store } = await setup({ getStream: () => new Promise((resolve) => (grant = resolve)) });
  session.setHandlers({ submit: async (request) => void sent.push(request) });
  const step = audioContract().steps_requiring_input![0];
  session.setContract(audioContract({ steps_requiring_input: [{ ...step, required: false }] }));
  session.selectMode("spela-in");
  const starting = session.start();
  await until(() => session.getSnapshot().phase === "starting");
  const unsent = await store.create({
    ownerId: "user-1",
    flowId: "flow-1",
    flowName: "Nämndmöte till rapport",
    stepId: "step-audio",
    inputMode: "record",
    mimeType: "audio/webm",
  });
  session.adopt(unsent);
  assert.equal(await session.createDocument(), false);
  assert.equal(sent.length, 0);
  grant(new FakeStream() as unknown as MediaStream);
  await starting;
});

test("Avbryt while the browser still asks for the microphone ends the wait at once, and an answer that comes later records nothing and says nothing", async () => {
  let grant: (stream: MediaStream) => void = () => undefined;
  const stream = new FakeStream();
  const { session, store } = await setup({ getStream: () => new Promise((resolve) => (grant = resolve)) });
  session.setContract(audioContract());
  session.selectMode("spela-in");
  const starting = session.start();
  await until(() => session.getSnapshot().phase === "starting");

  session.cancelStart();
  assert.equal(session.getSnapshot().phase, "setup", "the page stops waiting: the person may start again, or choose something else");
  grant(stream as unknown as MediaStream);
  await starting;
  await settle();
  const after = session.getSnapshot();
  assert.deepEqual([after.phase, after.problem], ["setup", null], "nothing recorded, no problem for an answer nobody waits for");
  assert.equal(stream.track.readyState, "ended", "a microphone that was granted late is let go");
  assert.deepEqual(await store.listUnsent("user-1"), [], "no empty recording is left");
});

test("after cancelling an unanswered microphone question, a new recording starts before the old question is answered", async () => {
  for (const answer of ["grant", "deny"] as const) {
    let grant: (stream: MediaStream) => void = () => undefined;
    let deny: (error: Error) => void = () => undefined;
    const oldStream = new FakeStream();
    const newStream = new FakeStream();
    let requests = 0;
    const { session, store } = await setup({
      getStream: () => ++requests === 1
        ? new Promise((resolve, reject) => { grant = resolve; deny = reject; })
        : Promise.resolve(newStream as unknown as MediaStream),
    });
    session.setContract(audioContract());
    session.selectMode("spela-in");
    const first = session.start();
    await until(() => requests === 1);
    session.cancelStart();
    await settle();

    await session.start();
    assert.equal(session.getSnapshot().phase, "recording", "the unanswered question does not block the new attempt");
    if (answer === "grant") grant(oldStream as unknown as MediaStream);
    else deny(new DOMException("Permission denied", "NotAllowedError"));
    await first;
    await settle();
    assert.equal(session.getSnapshot().phase, "recording", "the old answer does not stop the new recording");
    assert.equal(session.getSnapshot().problem, null);
    assert.equal(newStream.track.readyState, "live", "the new microphone stays on");
    if (answer === "grant") assert.equal(oldStream.track.readyState, "ended", "only the old stream is released");
    await session.stop();
    assert.equal((await store.listUnsent("user-1")).length, 1, "only the new recording is kept");
  }
});

test("a chosen file becomes the document's input in Ladda upp; an unsent recording from the list goes the same way", async () => {
  const sent: Array<Parameters<Parameters<FlowSession["setHandlers"]>[0]["submit"]>[0]> = [];
  const { session, store } = await setup();
  session.setHandlers({ submit: async (request) => void sent.push(request) });
  session.setContract(audioContract());
  session.selectMode("ladda-upp");
  session.chooseFile(new File(["audio"], "mote.mp3", { type: "audio/mpeg" }));
  assert.equal(session.getSnapshot().file?.filename, "mote.mp3");
  assert.equal(await session.createDocument(), true);
  assert.equal(sent[0].input?.kind, "file");
  assert.equal(session.getSnapshot().file, null);

  const unsent = await store.create({
    ownerId: "user-1",
    flowId: "flow-1",
    flowName: "Nämndmöte till rapport",
    stepId: "step-audio",
    inputMode: "record",
    mimeType: "audio/webm",
  });
  session.adopt(unsent);
  assert.equal(session.getSnapshot().phase, "ready");
  assert.equal(session.getSnapshot().recording?.id, unsent.id);
  assert.equal(await session.createDocument(), true);
  assert.equal(sent[1].input?.kind, "recording");
});

test("a part longer than Eneo takes is not sent, whatever the page's copy of the recording says: it stays on the device, with why and how to keep it", async () => {
  const { session, store } = await setup();
  const [audio] = audioContract().steps_requiring_input!;
  const contract = audioContract({ steps_requiring_input: [{ ...audio, max_duration_seconds: 90 * 60 }] });
  session.setContract(contract);
  let uploads = 0;
  session.setHandlers({
    submit: async ({ input, payload }) => {
      if (input?.kind !== "recording") return;
      await submitRecording(
        store,
        input.recording.id,
        { flowId: "flow-1", contract, stepId: "step-audio", inputPayload: payload, online: createOnlineStatus() },
        { upload: async () => ({ id: `file-${++uploads}` }), startRun: async () => ({ id: "run-1", flow_id: "flow-1", status: "queued" }) },
      );
    },
  });
  const recording = await store.create({
    ownerId: "user-1",
    flowId: "flow-1",
    flowName: "Nämndmöte till rapport",
    stepId: "step-audio",
    inputMode: "record",
    mimeType: "audio/webm",
  });
  await store.startPart(recording.id);
  await store.append(recording.id, 0, new Blob(["x"]), 60_000);
  await store.setState(recording.id, "stopped");
  session.adopt((await store.get(recording.id))!); // the page's copy: one minute
  // Meanwhile another tab recorded on, past the flow's 90 minutes (a page the browser suspended past its handover).
  await store.append(recording.id, 0, new Blob(["y"]), 91 * 60_000);
  store.release(recording.id);
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(await session.createDocument(), false);
  assert.equal(uploads, 0, "nothing uploaded for Eneo to take and refuse later");
  assert.equal(
    session.getSnapshot().problem?.title,
    "Inspelningen är för lång för en fil: en del är längre än flödet tar emot (1\u00a0h\u00a030\u00a0min). Spara den som fil för att behålla den.",
  );
  assert.equal((await store.get(recording.id))?.state, "stopped", "kept on the device, not sealed");
});

test("a recording of minutes that holds a few bytes is no sound: it is not sent, it stays on the device, and the page says so", async () => {
  const { session, store } = await setup();
  const contract = audioContract();
  session.setContract(contract);
  let uploads = 0;
  session.setHandlers({
    submit: async ({ input, payload }) => {
      if (input?.kind !== "recording") return;
      await submitRecording(
        store,
        input.recording.id,
        { flowId: "flow-1", contract, stepId: "step-audio", inputPayload: payload, online: createOnlineStatus() },
        { upload: async () => ({ id: `file-${++uploads}` }), startRun: async () => ({ id: "run-1", flow_id: "flow-1", status: "queued" }) },
      );
    },
  });
  // A microphone that gave nothing (a simulator's, one that ended under the recorder): 5 bytes in 2 min 17 s.
  const recording = await store.create({
    ownerId: "user-1",
    flowId: "flow-1",
    flowName: "Nämndmöte till rapport",
    stepId: "step-audio",
    inputMode: "record",
    mimeType: "audio/webm",
  });
  await store.startPart(recording.id);
  await store.append(recording.id, 0, new Blob(["12345"]), 137_000);
  await store.setState(recording.id, "stopped");
  store.release(recording.id);
  session.adopt((await store.get(recording.id))!);

  assert.equal(await session.createDocument(), false);
  assert.equal(uploads, 0, "nothing uploaded for Eneo to fail on");
  assert.equal(session.getSnapshot().problem?.title, "Inspelningen innehåller inget ljud.");
  assert.equal((await store.get(recording.id))?.state, "stopped", "kept on the device, not sealed");
});

test("a recording whose run request Eneo may already have answered is sent again as it was, whatever the details say now", async () => {
  const sent: Array<Parameters<Parameters<FlowSession["setHandlers"]>[0]["submit"]>[0]> = [];
  const { session, store } = await setup();
  session.setHandlers({ submit: async (request) => void sent.push(request) });
  session.setContract(audioContract());
  session.setDetail("motesnamn", ""); // a reload started the details over, and emptied a required one
  const unsent = await store.create({
    ownerId: "user-1",
    flowId: "flow-1",
    flowName: "Nämndmöte till rapport",
    stepId: "step-audio",
    inputMode: "record",
    mimeType: "audio/webm",
  });
  await store.startSubmission(unsent.id, { body: { expected_flow_version: 3 }, idempotencyKey: `flow-run:recording:${unsent.id}` });
  session.adopt((await store.get(unsent.id))!);
  assert.equal(await session.createDocument(), true);
  assert.equal(sent.length, 1, "the stored request carries its own details");
  assert.deepEqual(session.getSnapshot().invalid, []);
});

test("after a send whose answer never came, the stored request goes again even when a required detail was cleared since", async () => {
  const { session, store, recorders } = await setup();
  let sends = 0;
  session.setHandlers({
    submit: async (request) => {
      sends += 1;
      if (sends > 1 || request.input?.kind !== "recording") return;
      // The send asked Eneo for the run, and the answer was lost.
      await store.startSubmission(request.input.recording.id, { body: { expected_flow_version: 3 }, idempotencyKey: "key" });
      throw new TypeError("Failed to fetch");
    },
  });
  session.setContract(audioContract());
  session.selectMode("spela-in");
  await session.start();
  recorders[0].emit("audio");
  await session.stop();
  await until(() => session.getSnapshot().phase === "ready");
  assert.equal(await session.createDocument(), false);
  assert.equal(session.getSnapshot().recording?.state, "uploaded", "shown as sealed, so no Fortsätt spela in");

  session.setDetail("motesnamn", "");
  assert.equal(await session.createDocument(), true);
  assert.equal(sends, 2, "the stored request carries its own details");
  assert.deepEqual(session.getSnapshot().invalid, []);
});

test("a page left while Skapa dokument reads the store sends nothing, and the recording stays", async () => {
  const { session, store, recorders } = await setup();
  let sends = 0;
  session.setHandlers({ submit: async () => void (sends += 1) });
  session.setContract(audioContract());
  session.selectMode("spela-in");
  await session.start();
  recorders[0].emit("audio");
  await session.stop();
  await until(() => session.getSnapshot().phase === "ready");
  const { id } = session.getSnapshot().recording!;

  const get = store.get.bind(store);
  let read: (() => void) | null = null;
  store.get = (recordingId) => new Promise((resolve) => (read = () => resolve(get(recordingId))));
  const creating = session.createDocument();
  await until(() => read !== null, "the store read");
  session.dispose(); // the page goes, and its cleanup runs
  read!();
  assert.equal(await creating, false);
  assert.equal(sends, 0, "no run is asked for");
  store.get = get;
  assert.notEqual(await store.get(id), null, "the recording stays on the device");
});

test("republished with a new required detail: the form asks for it before Eneo is asked again, then one request goes under the key", async () => {
  const { session, store, recorders } = await setup();
  let contract = audioContract();
  const requests: Array<{ body: Record<string, unknown>; key: string }> = [];
  let uploads = 0;
  session.setHandlers({
    submit: async ({ input, payload }) => {
      if (input?.kind !== "recording") return;
      await submitRecording(
        store,
        input.recording.id,
        { flowId: "flow-1", contract, stepId: "step-audio", inputPayload: payload, online: createOnlineStatus() },
        {
          upload: async () => ({ id: `file-${++uploads}` }),
          startRun: async (_flowId, body, key) => {
            requests.push({ body, key });
            // Published again with a required "datum": the old version is refused.
            if (body.expected_flow_version !== 4) throw new ApiError(409, "stale", null, "flow_run_stale_version");
            return { id: "run-1", flow_id: "flow-1", status: "queued" };
          },
        },
      );
    },
    reloadFlow: async () => {
      contract = audioContract({
        published_flow_version: 4,
        form_fields: [...(audioContract().form_fields ?? []), { name: "datum", label: "Datum", type: "text", required: true }],
      });
      session.setContract(contract);
    },
  });
  session.setContract(contract);
  session.selectMode("spela-in");
  await session.start();
  recorders[0].emit("audio");
  await session.stop();
  await until(() => session.getSnapshot().phase === "ready");
  const { id } = session.getSnapshot().recording!;

  assert.equal(await session.createDocument(), false);
  assert.deepEqual(session.getSnapshot().problem, {
    title: "Flödet har uppdaterats sedan sidan öppnades.",
    detail: "Kontrollera uppgifterna och välj Skapa dokument igen.",
  });
  assert.equal(await session.createDocument(), false, "the refreshed form asks for the new detail");
  assert.deepEqual(session.getSnapshot().invalid, ["datum"]);
  assert.equal(requests.length, 1, "Eneo is not asked meanwhile");

  session.setDetail("datum", "2026-09-23");
  assert.equal(await session.createDocument(), true);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].key, `flow-run:recording:${id}`, "the same key");
  assert.equal(requests[1].body.expected_flow_version, 4);
  assert.equal(uploads, 1, "the audio went up once");
});

test("after a cleanup the page set up again (React Strict Mode) still makes documents", async () => {
  const { session, recorders } = await setup();
  let sends = 0;
  session.setHandlers({ submit: async () => void (sends += 1) });
  session.setContract(audioContract());
  session.dispose(); // Strict Mode runs the effect's cleanup once, then sets it up again with the same session
  session.selectMode("spela-in");
  await session.start();
  recorders[0].emit("audio");
  await session.stop();
  await until(() => session.getSnapshot().phase === "ready");
  assert.equal(await session.createDocument(), true);
  assert.equal(sends, 1);
});

test("a recording Eneo already has says so, has the earlier runs read again, and stays to be deleted", async () => {
  const { session, recorders } = await setup();
  let refreshed = 0;
  session.setHandlers({
    submit: async () => {
      throw new Error("Inspelningen har redan skickats. Körningen finns under Tidigare körningar.");
    },
    refreshEarlierRuns: () => void (refreshed += 1),
  });
  session.setContract(audioContract());
  session.selectMode("spela-in");
  await session.start();
  recorders[0].emit("audio");
  await session.stop();
  await until(() => session.getSnapshot().phase === "ready");

  assert.equal(await session.createDocument(), false);
  const { phase, problem } = session.getSnapshot();
  assert.equal(phase, "ready", "the recording stays, to be deleted from the device");
  assert.deepEqual(problem, { title: "Inspelningen har redan skickats. Körningen finns under Tidigare körningar.", sent: true });
  assert.equal(refreshed, 1, "the earlier runs are read again, with the run Eneo has");
});

test("details typed before a lost login come back after it for the same person, not another; a sent document clears them", async () => {
  const data = new Map<string, string>();
  const drafts = {
    get length() {
      return data.size;
    },
    key: (index: number) => [...data.keys()][index] ?? null,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
    removeItem: (key: string) => void data.delete(key),
  };
  const session = (ownerId: string, flowId = "flow-1") =>
    new FlowSession({
      flowId,
      flowName: "Nämndmöte till rapport",
      ownerId,
      openStore: () => openRecordingStore({}),
      captureDeps: { getStream: async () => new FakeStream() as unknown as MediaStream, createRecorder: () => new FakeRecorder() as unknown as MediaRecorder },
      pickMimeType: () => "audio/webm;codecs=opus",
      storage: memoryStorage(),
      drafts,
    });
  const before = session("user-1");
  before.setContract(audioContract());
  before.setDetail("motesnamn", "Byggnadsnämnden");
  before.setDetail("deltagare", ["Anna Berg"]);
  before.dispose(); // the page reloaded after the login was lost

  const after = session("user-1");
  after.setContract(null); // the page sets the flow's contract once it has loaded
  after.setContract(audioContract());
  assert.equal(after.getSnapshot().details.motesnamn, "Byggnadsnämnden");
  assert.deepEqual(after.getSnapshot().details.deltagare, ["Anna Berg"]);
  const other = session("user-2");
  other.setContract(audioContract());
  assert.equal(other.getSnapshot().details.motesnamn, "Kommunstyrelsen", "another person starts from the flow's defaults");
  const otherFlow = session("user-1", "flow-2");
  otherFlow.setContract(audioContract());
  assert.equal(otherFlow.getSnapshot().details.motesnamn, "Kommunstyrelsen", "and another flow too");

  after.setHandlers({ submit: async () => {} });
  after.selectMode("ladda-upp");
  after.chooseFile(new File(["audio"], "mote.mp3", { type: "audio/mpeg" }));
  assert.equal(await after.createDocument(), true);
  const again = session("user-1");
  again.setContract(audioContract());
  assert.equal(again.getSnapshot().details.motesnamn, "Kommunstyrelsen", "sent: the draft is gone");
});

test("a send that fails keeps the recording and the details, and says why", async () => {
  const { session, recorders, store } = await setup();
  session.setHandlers({
    submit: async () => {
      throw new TypeError("Failed to fetch");
    },
  });
  session.setContract(audioContract());
  session.selectMode("spela-in");
  session.setDetail("deltagare", ["Anna Berg"]);
  await session.start();
  recorders[0].emit("audio");
  await session.stop();
  await until(() => session.getSnapshot().phase === "ready");
  const recording = session.getSnapshot().recording!;

  assert.equal(await session.createDocument(), false);
  const after = session.getSnapshot();
  assert.equal(after.phase, "ready");
  assert.equal(after.recording?.id, recording.id);
  assert.deepEqual(after.details.deltagare, ["Anna Berg"]);
  assert.deepEqual(after.problem, {
    title: "Anslutningen avbröts. Kontrollera nätverket och försök igen.",
    detail: "Inspelningen finns kvar på enheten. Välj Skapa dokument när du vill försöka igen.",
  });
  assert.ok(await store.get(recording.id), "the audio is still on the device");
});

test("a send the module had no place for says that many are sending, with the recording kept to send again", async () => {
  const { session, recorders, store } = await setup();
  session.setHandlers({
    submit: async () => {
      throw new ApiError(503, "Too many heavy operations are running.", { error: "uploads_busy" }, "uploads_busy");
    },
  });
  session.setContract(audioContract());
  session.selectMode("spela-in");
  await session.start();
  recorders[0].emit("audio");
  await session.stop();
  await until(() => session.getSnapshot().phase === "ready");
  const recording = session.getSnapshot().recording!;

  assert.equal(await session.createDocument(), false);
  assert.deepEqual(session.getSnapshot().problem, {
    title: "Många skickar just nu. Försök igen om en stund.",
    detail: "Inspelningen finns kvar på enheten. Välj Skapa dokument när du vill försöka igen.",
  });
  assert.ok(await store.get(recording.id), "the audio is still on the device");
});

test("a recording Eneo refuses for its size or format is kept, and the page does not ask to send the same again", async () => {
  for (const [what, error, title] of [
    ["too large", new ApiError(400, "Too large", null, "flow_run_step_input_file_too_large"), "Inspelningen är större än flödet tar emot (högst 50\u00a0MB)."],
    ["wrong type", new ApiError(415, "Unsupported", null, "unsupported_media_type"), "Flödet tar inte emot inspelningens format."],
  ] as const) {
    const { session, recorders, store } = await setup();
    session.setHandlers({
      submit: async () => {
        throw error;
      },
    });
    session.setContract(audioContract());
    session.selectMode("spela-in");
    await session.start();
    recorders[0].emit("audio");
    await session.stop();
    await until(() => session.getSnapshot().phase === "ready");
    const recording = session.getSnapshot().recording!;

    assert.equal(await session.createDocument(), false, what);
    const problem = session.getSnapshot().problem;
    assert.equal(problem?.title, title, what);
    assert.equal(problem?.detail, "Inspelningen finns kvar. Spara den som fil om du vill behålla den.", what);
    assert.doesNotMatch(problem?.detail ?? "", /försöka igen/, `${what}: the same would be refused again`);
    assert.ok(await store.get(recording.id), `${what}: the audio is still on the device`);
  }
});

test("the flow list offers the flow this user last recorded or uploaded with first", async () => {
  const storage = memoryStorage();
  const { session } = await setup({ storage });
  session.setContract(audioContract());
  assert.equal(lastUsedFlow(storage, "user-1"), null, "opening a flow is not using it");
  session.selectMode("spela-in");
  await session.start();
  assert.equal(lastUsedFlow(storage, "user-1"), "flow-1");
  assert.equal(lastUsedFlow(storage, "user-2"), null);

  const flows = [{ id: "flow-0" }, { id: "flow-1" }, { id: "flow-2" }];
  assert.deepEqual(withLastUsedFirst(flows, "flow-1").map((flow) => flow.id), ["flow-1", "flow-0", "flow-2"]);
  assert.deepEqual(withLastUsedFirst(flows, "gone").map((flow) => flow.id), ["flow-0", "flow-1", "flow-2"]);
  assert.deepEqual(withLastUsedFirst(flows, null), flows);
});

test("a recording a reload cut off continues from the unsent list as a new part of the same recording", async () => {
  const { session, store, recorders } = await setup();
  session.setContract(audioContract());
  const earlier = await store.create({
    ownerId: "user-1",
    flowId: "flow-1",
    flowName: "Nämndmöte till rapport",
    stepId: "step-audio",
    inputMode: "record",
    mimeType: "audio/webm;codecs=opus",
  });
  await store.startPart(earlier.id);
  await store.append(earlier.id, 0, new Blob(["before the reload"]), 60_000);
  store.release(earlier.id); // the tab that recorded it is gone

  await session.continueCutOff((await store.get(earlier.id))!);
  const snapshot = session.getSnapshot();
  assert.equal(snapshot.phase, "recording");
  assert.equal(snapshot.mode, "spela-in");
  assert.equal(snapshot.recording?.id, earlier.id);
  assert.equal(recorders.length, 1, "one new part");

  recorders[0].emit("after");
  await session.stop();
  await until(() => session.getSnapshot().phase === "ready");
  assert.equal(session.getSnapshot().recording?.id, earlier.id);
  assert.equal(session.getSnapshot().recording?.parts.length, 2);
});

test("Fortsätt spela in after Stoppa records on in a new part of the same recording; the next stop shows the whole", async () => {
  const { session, recorders } = await setup();
  session.setContract(audioContract());
  session.selectMode("spela-in");
  await session.start();
  recorders[0].emit("first");
  await session.stop();
  await until(() => session.getSnapshot().phase === "ready");
  const first = session.getSnapshot().recording!;

  await session.continueStopped();
  assert.equal(session.getSnapshot().phase, "recording");
  assert.equal(session.getSnapshot().recording?.id, first.id, "the same recording");
  assert.equal(recorders.length, 2, "a new part");
  recorders[1].emit("second");
  await session.stop();
  await until(() => session.getSnapshot().phase === "ready");
  const whole = session.getSnapshot().recording!;
  assert.equal(whole.id, first.id);
  assert.equal(whole.parts.length, 2, "the ready state shows both parts, not the first stop's copy");
});

test("once a send of the recording has begun, Fortsätt spela in says why and the ready state stays", async () => {
  const { session, store, recorders } = await setup();
  session.setContract(audioContract());
  session.selectMode("spela-in");
  await session.start();
  recorders[0].emit("audio");
  await session.stop();
  await until(() => session.getSnapshot().phase === "ready");
  await store.setState(session.getSnapshot().recording!.id, "uploading");

  await session.continueStopped();
  const snapshot = session.getSnapshot();
  assert.equal(snapshot.phase, "ready");
  assert.equal(snapshot.problem?.title, "Inspelningen skickas eller har redan skickats och kan inte fortsätta.");
  assert.equal(recorders.length, 1, "no new part");
});

test("a Strömma recording continued after a reload or after Stoppa streams live text again", async () => {
  const live = fakeLiveClient();
  const { session, store, streams, recorders } = await setup({ live: live.client });
  session.setContract(audioContract());
  const earlier = await store.create({
    ownerId: "user-1",
    flowId: "flow-1",
    flowName: "Nämndmöte till rapport",
    stepId: "step-audio",
    inputMode: "stream",
    mimeType: "audio/webm;codecs=opus",
  });
  await store.startPart(earlier.id);
  await store.append(earlier.id, 0, new Blob(["before the reload"]), 60_000);
  store.release(earlier.id);

  await session.continueCutOff((await store.get(earlier.id))!);
  assert.equal(session.getSnapshot().mode, "stromma");
  assert.ok(session.getSnapshot().live, "live text beside the recording");
  assert.deepEqual(live.streams, [streams[0]]);

  recorders[0].emit("after");
  await session.stop();
  await until(() => session.getSnapshot().phase === "ready");
  live.snapshot.pieces = [{ text: "Före Stoppa.", opensParagraph: true }];
  await session.continueStopped();
  assert.equal(session.getSnapshot().phase, "recording");
  assert.deepEqual(live.opened, ["step-audio", "step-audio"], "a new live session for the new part");
  assert.deepEqual(live.earlier, [undefined, [{ text: "Före Stoppa.", opensParagraph: true }]], "the draft from before Stoppa goes on");
  assert.deepEqual(live.streams, [streams[0], streams[1]]);
  assert.ok(session.getSnapshot().live);
});

/** Live text as the browser runs it (the real transcriber), with a relay the test speaks for. */
function relayedLiveClient() {
  const relays: Array<{ say(payload: object): void }> = [];
  const client: LiveClient = {
    open(_stepId, _recordingId, earlier) {
      const transcriber = new LiveTranscriber(
        {
          openSocket: () => {
            const socket: LiveSocket & { say(payload: object): void } = {
              binaryType: "",
              bufferedAmount: 0,
              send: () => undefined,
              close: () => undefined,
              onopen: null,
              onmessage: null,
              onclose: null,
              onerror: null,
              say: (payload) => socket.onmessage?.({ data: JSON.stringify(payload) }),
            };
            relays.push(socket);
            return socket;
          },
          setTimer: () => null,
          clearTimer: () => undefined,
        },
        earlier,
      );
      transcriber.start();
      return {
        getSnapshot: transcriber.getSnapshot,
        subscribe: transcriber.subscribe,
        listen: () => undefined,
        setRecording: (on) => transcriber.setRecording(on),
        markPart: () => transcriber.markPart(0),
        stop: () => transcriber.stop(),
        dispose: () => transcriber.dispose(),
      };
    },
  };
  return { client, relays };
}

test("Fortsätt spela in keeps every word of the live draft: words that came after Stoppa, and all of it when the microphone is refused", async () => {
  const live = relayedLiveClient();
  let calls = 0;
  const { session, recorders } = await setup({
    live: live.client,
    getStream: async () => {
      calls += 1;
      if (calls === 3) throw new DOMException("refused", "NotAllowedError");
      return new FakeStream() as unknown as MediaStream;
    },
  });
  const draft = () => session.getSnapshot().live?.getSnapshot().pieces.map((piece) => piece.text);
  session.setContract(audioContract());
  session.selectMode("stromma");
  await session.start();
  live.relays[0].say({ type: "ready" });
  live.relays[0].say({ type: "transcript.delta", text: "Första delen." });
  recorders[0].emit("audio");
  await session.stop();
  await until(() => session.getSnapshot().phase === "ready");
  live.relays[0].say({ type: "transcript.delta", text: " Sista orden" }); // after Stoppa, before the final text

  await session.continueStopped();
  assert.equal(session.getSnapshot().phase, "recording");
  assert.deepEqual(draft(), ["Första delen.", "Sista orden"], "the new part's live text goes on from all of it");

  live.relays[1].say({ type: "ready" });
  live.relays[1].say({ type: "transcript.delta", text: " Andra delen." });
  recorders[1].emit("audio");
  await session.stop();
  await until(() => session.getSnapshot().phase === "ready");
  await session.continueStopped(); // the microphone is refused
  assert.equal(session.getSnapshot().phase, "ready");
  assert.deepEqual(draft(), ["Första delen.", "Sista orden", "Andra delen."], "a refused continuation keeps the draft");
  // What to do, as on a first start; trying again is the recording's own Fortsätt spela in, not a new recording.
  const problem = session.getSnapshot().problem;
  assert.equal(problem?.title, "Mikrofonen är blockerad.");
  assert.match(problem?.detail ?? "", /Tillåt mikrofonen/);
  assert.equal(problem?.retry, false);
});

test("when live text cannot be set up again on Fortsätt spela in, the recording goes on and the earlier draft stays", async () => {
  const live = relayedLiveClient();
  let opens = 0;
  const client = {
    ...live.client,
    open: (...args: Parameters<typeof live.client.open>) => {
      opens += 1;
      if (opens === 2) throw new Error("no live text now");
      return live.client.open(...args);
    },
  };
  const { session, recorders } = await setup({ live: client });
  const draft = () => session.getSnapshot().live?.getSnapshot().pieces.map((piece) => piece.text);
  session.setContract(audioContract());
  session.selectMode("stromma");
  await session.start();
  live.relays[0].say({ type: "ready" });
  live.relays[0].say({ type: "transcript.delta", text: "Hela mötets text." });
  recorders[0].emit("audio");
  await session.stop();
  await until(() => session.getSnapshot().phase === "ready");

  await session.continueStopped();
  assert.equal(session.getSnapshot().phase, "recording");
  assert.equal(session.getSnapshot().live?.getSnapshot().status, "unavailable");
  assert.deepEqual(draft(), ["Hela mötets text."]);
});

test("Ta bort removes the recording from the device for good and starts over with the details kept", async () => {
  const { session, recorders, store } = await setup();
  session.setContract(audioContract());
  session.selectMode("spela-in");
  session.setDetail("deltagare", ["Anna Berg"]);
  await session.start();
  recorders[0].emit("audio");
  await session.stop();
  await until(() => session.getSnapshot().phase === "ready");
  const { id } = session.getSnapshot().recording!;

  await session.discard();
  assert.equal(session.getSnapshot().phase, "setup");
  assert.equal(session.getSnapshot().recording, null);
  assert.equal(await store.get(id), null);
  assert.deepEqual(await store.listUnsent("user-1"), []);
  assert.deepEqual(session.getSnapshot().details.deltagare, ["Anna Berg"]);
});

test("Ta bort says so when another tab is using the recording, and keeps it", async () => {
  const { session, recorders, store } = await setup();
  session.setContract(audioContract());
  session.selectMode("spela-in");
  await session.start();
  recorders[0].emit("audio");
  await session.stop();
  await until(() => session.getSnapshot().phase === "ready");
  const { id } = session.getSnapshot().recording!;
  assert.ok(await store.lease(id), "another tab takes it, e.g. to send it");

  await session.discard();
  assert.deepEqual(session.getSnapshot().problem, { title: "Inspelningen används i en annan flik." });
  assert.equal(session.getSnapshot().phase, "ready");
  assert.ok(await store.get(id));
});

test("a chosen file is checked against the flow's types and size before anything is sent; a bad pick keeps the earlier file", async () => {
  const probed: string[] = [];
  const { session } = await setup();
  session.setProbeDuration(async (file) => {
    probed.push((file as File).name);
    return 32 * 60_000;
  });
  session.setContract(audioContract());
  session.selectMode("ladda-upp");

  session.chooseFile(new File(["audio"], "mote.mp3", { type: "audio/mpeg" }));
  assert.equal(session.getSnapshot().file?.filename, "mote.mp3");
  await until(() => session.getSnapshot().file?.durationMs != null, "the duration");
  assert.equal(session.getSnapshot().file?.durationMs, 32 * 60_000);
  assert.deepEqual(probed, ["mote.mp3"]);

  session.chooseFile(new File(["text"], "protokoll.pdf", { type: "application/pdf" }));
  assert.deepEqual(session.getSnapshot().problem, {
    title: "Filtypen stöds inte.",
    detail: "Flödet tar emot MP3 och WebM.",
  });
  assert.equal(session.getSnapshot().file?.filename, "mote.mp3", "the earlier file stays");

  const big = new File(["x"], "lang.mp3", { type: "audio/mpeg" });
  Object.defineProperty(big, "size", { value: 60 * 1024 * 1024 });
  session.chooseFile(big);
  assert.deepEqual(session.getSnapshot().problem, {
    title: "Filen är större än flödet tar emot (högst 50\u00a0MB).",
    detail: "Välj en kortare inspelning eller dela upp den.",
  });
  assert.equal(session.getSnapshot().file?.filename, "mote.mp3");

  // A file the browser gives no type is judged by its name.
  session.chooseFile(new File(["audio"], "inspelning.flac"));
  assert.equal(session.getSnapshot().problem?.title, "Filtypen stöds inte.");
  session.chooseFile(new File(["audio"], "Intervju.MP3"));
  assert.equal(session.getSnapshot().file?.filename, "Intervju.MP3");
  assert.equal(session.getSnapshot().problem, null);
});

test("Ladda upp refuses an empty file, and a file longer than the flow takes once its length is known", async () => {
  let length = 30 * 60_000;
  const { session } = await setup();
  session.setProbeDuration(async () => length);
  const [step] = audioContract().steps_requiring_input!;
  session.setContract(audioContract({ steps_requiring_input: [{ ...step, max_duration_seconds: 5 * 3_600 }] }));
  session.selectMode("ladda-upp");

  session.chooseFile(new File([], "tom.mp3", { type: "audio/mpeg" }));
  assert.deepEqual(session.getSnapshot().problem, { title: "Filen är tom.", detail: "Välj en annan fil." });
  assert.equal(session.getSnapshot().file, null);

  session.chooseFile(new File(["audio"], "mote.mp3", { type: "audio/mpeg" }));
  await until(() => session.getSnapshot().file?.durationMs != null, "the duration");
  length = 6 * 3_600_000; // a whole day
  session.chooseFile(new File(["audio"], "heldag.mp3", { type: "audio/mpeg" }));
  await until(() => session.getSnapshot().problem !== null, "the refusal");
  assert.deepEqual(session.getSnapshot().problem, {
    title: "Filen är längre än flödet tar emot (högst 5\u00a0h).",
    detail: "Välj en kortare fil eller dela upp den.",
  });
  assert.equal(session.getSnapshot().file?.filename, "mote.mp3", "the earlier file stays");
});

test("a file whose length is still being read cannot be sent yet; once known to fit it is, and a length never known does not stop it", async () => {
  const sent: Array<Parameters<Parameters<FlowSession["setHandlers"]>[0]["submit"]>[0]> = [];
  const lengths: Array<(ms: number | null) => void> = [];
  const { session } = await setup();
  session.setHandlers({ submit: async (request) => void sent.push(request) });
  session.setProbeDuration(() => new Promise((resolve) => lengths.push(resolve)));
  const [step] = audioContract().steps_requiring_input!;
  session.setContract(audioContract({ steps_requiring_input: [{ ...step, max_duration_seconds: 60 }] }));
  session.selectMode("ladda-upp");
  const settled = () => new Promise((resolve) => setImmediate(resolve));

  session.chooseFile(new File(["audio"], "tva-minuter.mp3", { type: "audio/mpeg" }));
  assert.equal(session.getSnapshot().fileChecking, true);
  // Pressed twice before the browser has read the length: nothing goes, and nothing waits to go later.
  assert.equal(await session.createDocument(), false);
  assert.equal(await session.createDocument(), false);
  lengths[0](2 * 60_000);
  await settled();
  assert.equal(sent.length, 0, "a file over the flow's limit is never sent");
  assert.equal(session.getSnapshot().problem?.title, "Filen är längre än flödet tar emot (högst 1\u00a0min).");

  session.chooseFile(new File(["audio"], "okand.mp3", { type: "audio/mpeg" }));
  lengths[1](null); // the browser cannot tell: Eneo decides
  await settled();
  assert.equal(session.getSnapshot().fileChecking, false);
  assert.equal(await session.createDocument(), true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].input?.kind === "file" && sent[0].input.filename, "okand.mp3");
});

test("a refused file gives back the last file that fitted, never another pick still being read", async () => {
  const lengths: Array<(ms: number | null) => void> = [];
  const { session } = await setup();
  session.setProbeDuration(() => new Promise((resolve) => lengths.push(resolve)));
  const [step] = audioContract().steps_requiring_input!;
  session.setContract(audioContract({ steps_requiring_input: [{ ...step, max_duration_seconds: 60 }] }));
  session.selectMode("ladda-upp");
  const settled = () => new Promise((resolve) => setImmediate(resolve));

  session.chooseFile(new File(["audio"], "kort.mp3", { type: "audio/mpeg" }));
  lengths[0](30_000);
  await settled();
  session.chooseFile(new File(["audio"], "lang-a.mp3", { type: "audio/mpeg" }));
  session.chooseFile(new File(["audio"], "lang-b.mp3", { type: "audio/mpeg" }));
  lengths[1](2 * 60_000);
  await settled();
  lengths[2](3 * 60_000);
  await settled();
  assert.equal(session.getSnapshot().problem?.title, "Filen är längre än flödet tar emot (högst 1\u00a0min).");
  assert.equal(session.getSnapshot().file?.filename, "kort.mp3");
  assert.equal(session.getSnapshot().file?.durationMs, 30_000);
});

type StepInput = NonNullable<RunContract["steps_requiring_input"]>[number];

/** An upload field's step as a flow author publishes it: documents, as many as Eneo's step takes. */
const documentStep = (step_id: string, step_order: number, overrides: Partial<StepInput> = {}): StepInput => ({
  step_id,
  step_order,
  input_format: "document",
  max_files: 1000,
  max_file_size_bytes: 1024,
  accepted_mimetypes: ["text/markdown", "text/plain", "application/pdf"],
  ...overrides,
});

/** The reported flow: two steps that each take documents, and no audio. */
const twoFields = (overrides: Partial<RunContract> = {}, underlag: Partial<StepInput> = {}, asi: Partial<StepInput> = {}) =>
  audioContract({
    form_fields: [],
    transcription: null,
    aggregate_max_files: 2000,
    steps_requiring_input: [
      documentStep("step-asi", 2, { label: "ASI", description: "Ladda upp ASI-intervjun", required: false, ...asi }),
      documentStep("step-underlag", 1, { label: "Underlag", description: "Utredningens underlag.", required: false, ...underlag }),
    ],
    ...overrides,
  });

const pdf = (name: string, size?: number) => {
  const file = new File(["%PDF"], name, { type: "application/pdf" });
  if (size != null) Object.defineProperty(file, "size", { value: size });
  return file;
};

const held = (session: FlowSession, stepId: string) => (session.getSnapshot().stepFiles[stepId] ?? []).map((file) => file.filename);

test("each upload field takes several files: more are added later, one is removed, and each field keeps its own", async () => {
  const { session } = await setup();
  session.setContract(twoFields());
  assert.deepEqual(session.getSnapshot().modes, ["ladda-upp"], "a flow without audio only takes files");
  assert.deepEqual(session.getSnapshot().stepFiles, {});

  session.addFiles("step-underlag", [pdf("utredning.pdf"), pdf("samtal.pdf")]);
  session.addFiles("step-asi", [pdf("asi.pdf")]);
  session.addFiles("step-underlag", [pdf("journal.pdf")]);
  assert.deepEqual(held(session, "step-underlag"), ["utredning.pdf", "samtal.pdf", "journal.pdf"], "a later pick joins the earlier ones");
  assert.deepEqual(held(session, "step-asi"), ["asi.pdf"]);
  assert.deepEqual(session.getSnapshot().stepProblems, {});

  session.removeFile("step-underlag", session.getSnapshot().stepFiles["step-underlag"][1]);
  assert.deepEqual(held(session, "step-underlag"), ["utredning.pdf", "journal.pdf"]);
  assert.deepEqual(held(session, "step-asi"), ["asi.pdf"], "the other field is untouched");
  session.removeFile("step-asi", session.getSnapshot().stepFiles["step-asi"][0]);
  assert.deepEqual(Object.keys(session.getSnapshot().stepFiles), ["step-underlag"], "a field emptied holds nothing");

  session.addFiles("step-okant", [pdf("vilse.pdf")]);
  assert.deepEqual(Object.keys(session.getSnapshot().stepFiles), ["step-underlag"], "a step the flow does not have takes nothing");
  session.chooseFile(pdf("vilse.pdf"));
  assert.equal(session.getSnapshot().file, null, "and a flow without audio has no file of the audio step's kind");
});

test("a field's file is sent under the type its step takes, whatever name the browser gave it", async () => {
  const { session } = await setup();
  session.setContract(twoFields());
  const type = () => session.getSnapshot().stepFiles["step-underlag"].at(-1)?.blob.type;

  session.addFiles("step-underlag", [new File(["# Plan"], "underlag.md")]);
  assert.equal(type(), "text/markdown", "no type from the browser: the name says Markdown, and Eneo refuses a part without the type");
  session.addFiles("step-underlag", [new File(["# Plan"], "Underlag.MD", { type: "text/x-markdown" })]);
  assert.equal(type(), "text/markdown", "another spelling of a type the step takes");
  session.addFiles("step-underlag", [pdf("plan.pdf")]);
  assert.equal(type(), "application/pdf");
  assert.deepEqual(held(session, "step-underlag"), ["underlag.md", "Underlag.MD", "plan.pdf"]);
});

test("each picked file is checked against its own field's step, and the field says by name what it did not take", async () => {
  const { session } = await setup();
  session.setContract(twoFields({}, {}, { accepted_mimetypes: ["application/pdf"], max_file_size_bytes: 4096 }));
  const said = (stepId: string) => session.getSnapshot().stepProblems[stepId];

  session.addFiles("step-underlag", [pdf("stor.pdf", 4096), new File(["img"], "bild.png", { type: "image/png" }), pdf("plan.pdf"), new File([], "tom.pdf", { type: "application/pdf" })]);
  assert.deepEqual(held(session, "step-underlag"), ["plan.pdf"], "the file that fits is taken, whatever came with it");
  assert.equal(
    said("step-underlag"),
    "”stor.pdf” lades inte till: den är större än 1 kB. ”bild.png” lades inte till: filtypen stöds inte. ”tom.pdf” lades inte till: filen är tom.",
  );
  assert.equal(session.getSnapshot().problem, null, "said under the field, not as the page's problem");

  // The other field has its own limits: the size the first refused fits, and Markdown does not.
  session.addFiles("step-asi", [pdf("stor.pdf", 4096), new File(["# Plan"], "underlag.md")]);
  assert.deepEqual(held(session, "step-asi"), ["stor.pdf"]);
  assert.equal(said("step-asi"), "”underlag.md” lades inte till: filtypen stöds inte.");
  assert.equal(said("step-underlag")?.startsWith("”stor.pdf”"), true, "each field's answer is its own");

  session.addFiles("step-underlag", [pdf("till.pdf")]);
  assert.equal(said("step-underlag"), undefined, "a pick that was taken whole answers the earlier one");

  const images = ["a", "b", "c", "d", "e"].map((name) => new File(["img"], `${name}.png`, { type: "image/png" }));
  session.addFiles("step-asi", images);
  assert.equal(
    said("step-asi"),
    "”a.png” lades inte till: filtypen stöds inte. ”b.png” lades inte till: filtypen stöds inte. ”c.png” lades inte till: filtypen stöds inte. 2 filer till lades inte heller till.",
    "a long list is counted after the first three",
  );
  session.removeFile("step-asi", session.getSnapshot().stepFiles["step-asi"][0]);
  assert.equal(said("step-asi"), undefined, "an answer about an earlier pick goes when the field's files change");
});

test("a field holds no more files than its step takes, and a field for one file takes a new pick in the earlier one's place", async () => {
  const { session } = await setup();
  session.setContract(twoFields({}, { max_files: 2 }, { max_files: 1 }));
  const said = (stepId: string) => session.getSnapshot().stepProblems[stepId];

  session.addFiles("step-underlag", [pdf("ett.pdf"), pdf("tva.pdf"), pdf("tre.pdf")]);
  assert.deepEqual(held(session, "step-underlag"), ["ett.pdf", "tva.pdf"]);
  assert.equal(said("step-underlag"), "Fältet tar högst 2 filer. En fil lades inte till.");
  session.addFiles("step-underlag", [pdf("fyra.pdf"), pdf("fem.pdf")]);
  assert.deepEqual(held(session, "step-underlag"), ["ett.pdf", "tva.pdf"], "a full field keeps what it has");
  assert.equal(said("step-underlag"), "Fältet tar högst 2 filer. 2 filer lades inte till.");

  session.addFiles("step-asi", [pdf("asi.pdf")]);
  session.addFiles("step-asi", [pdf("asi-ny.pdf")]);
  assert.deepEqual(held(session, "step-asi"), ["asi-ny.pdf"], "the new pick replaces the earlier file");
  assert.equal(said("step-asi"), undefined);
  session.addFiles("step-asi", [pdf("forsta.pdf"), pdf("andra.pdf")]);
  assert.deepEqual(held(session, "step-asi"), ["forsta.pdf"]);
  assert.equal(said("step-asi"), "Fältet tar bara en fil. En fil lades inte till.");
  session.addFiles("step-asi", [new File(["img"], "bild.png", { type: "image/png" })]);
  assert.deepEqual(held(session, "step-asi"), ["forsta.pdf"], "a pick the field refuses leaves the earlier file");
});

test("the run's files stay within what Eneo takes for all steps together, the audio file counted", async () => {
  const { session } = await setup();
  session.setContract(twoFields({ aggregate_max_files: 3 }));
  session.addFiles("step-underlag", [pdf("ett.pdf"), pdf("tva.pdf")]);
  session.addFiles("step-asi", [pdf("tre.pdf"), pdf("fyra.pdf")]);
  assert.deepEqual(held(session, "step-asi"), ["tre.pdf"]);
  assert.equal(session.getSnapshot().stepProblems["step-asi"], "Flödet tar högst 3 filer sammanlagt. En fil lades inte till.");
  session.removeFile("step-underlag", session.getSnapshot().stepFiles["step-underlag"][0]);
  session.addFiles("step-asi", [pdf("fyra.pdf")]);
  assert.deepEqual(held(session, "step-asi"), ["tre.pdf", "fyra.pdf"], "room that was given back is room");

  const withAudio = await setup();
  const [audio] = audioContract().steps_requiring_input!;
  withAudio.session.setContract(audioContract({ aggregate_max_files: 2, steps_requiring_input: [{ ...audio, step_order: 2 }, documentStep("step-bilagor", 1, { label: "Bilagor" })] }));
  withAudio.session.selectMode("ladda-upp");
  withAudio.session.chooseFile(new File(["audio"], "mote.mp3", { type: "audio/mpeg" }));
  withAudio.session.addFiles("step-bilagor", [pdf("ett.pdf"), pdf("tva.pdf")]);
  assert.deepEqual(held(withAudio.session, "step-bilagor"), ["ett.pdf"], "the audio file is one of the run's files");
  assert.equal(withAudio.session.getSnapshot().stepProblems["step-bilagor"], "Flödet tar högst 2 filer sammanlagt. En fil lades inte till.");
});

test("every field's files go with the send, per step in the flow's order, and a confirmed send empties the fields", async () => {
  const sent: SubmitRequest[] = [];
  const { session } = await setup();
  session.setHandlers({ submit: async (request) => void sent.push(request) });
  session.setContract(twoFields());
  session.addFiles("step-asi", [pdf("asi.pdf")]);
  session.addFiles("step-underlag", [pdf("utredning.pdf"), pdf("samtal.pdf")]);
  assert.equal(await session.createDocument(), true);
  assert.equal(sent[0].input, null, "a flow without audio has no file of the audio step's kind");
  assert.deepEqual(
    sent[0].stepFiles.map(({ stepId, files }) => [stepId, files.map((file) => file.filename)]),
    [
      ["step-underlag", ["utredning.pdf", "samtal.pdf"]],
      ["step-asi", ["asi.pdf"]],
    ],
  );
  assert.deepEqual(session.getSnapshot().stepFiles, {}, "Eneo has them");

  session.addFiles("step-asi", [pdf("asi.pdf")]);
  assert.equal(await session.createDocument(), true);
  assert.deepEqual(sent[1].stepFiles.map(({ stepId }) => stepId), ["step-asi"], "an optional field left empty is left out");
  assert.equal(await session.createDocument(), true, "optional fields, all empty: the form alone is the run's input");
  assert.deepEqual(sent[2].stepFiles, []);
});

test("a required upload field left empty is said in the form before anything is sent, for a file and for a recording", async () => {
  const sent: SubmitRequest[] = [];
  const [audio] = audioContract().steps_requiring_input!;
  // A document step before the audio step: the recording is the audio step's, the documents a field's.
  const contract = audioContract({
    form_fields: [],
    steps_requiring_input: [documentStep("step-bilagor", 1, { label: "Bilagor" }), { ...audio, step_order: 2 }],
  });
  const { session, recorders } = await setup();
  session.setHandlers({ submit: async (request) => void sent.push(request) });
  session.setContract(contract);
  assert.deepEqual(session.getSnapshot().modes, ["stromma", "spela-in", "ladda-upp"], "the audio step still offers recording");

  session.selectMode("ladda-upp");
  session.chooseFile(new File(["audio"], "mote.mp3", { type: "audio/mpeg" }));
  assert.equal(session.getSnapshot().file?.filename, "mote.mp3", "the chosen file is the audio step's");
  assert.equal(await session.createDocument(), false);
  assert.deepEqual(session.getSnapshot().missingFiles, ["step-bilagor"], "required unless Eneo says it is not");
  assert.equal(sent.length, 0, "nothing was uploaded for a run Eneo would refuse");
  assert.equal(session.getSnapshot().file?.filename, "mote.mp3");

  session.addFiles("step-bilagor", [pdf("bilaga.pdf")]);
  assert.deepEqual(session.getSnapshot().missingFiles, [], "a file in the field answers it");
  assert.equal(await session.createDocument(), true);
  assert.equal(sent[0].input?.kind, "file");
  assert.deepEqual(sent[0].stepFiles.map(({ stepId, files }) => [stepId, files.length]), [["step-bilagor", 1]]);

  session.selectMode("spela-in");
  await session.start();
  recorders[0].emit("audio");
  await session.stop();
  await until(() => session.getSnapshot().phase === "ready");
  assert.equal(await session.createDocument(), false, "a recording waits for the field too");
  assert.deepEqual(session.getSnapshot().missingFiles, ["step-bilagor"]);
  assert.equal(session.getSnapshot().phase, "ready", "and is kept");
  session.addFiles("step-bilagor", [pdf("bilaga.pdf")]);
  assert.equal(await session.createDocument(), true);
  assert.equal(sent[1].input?.kind, "recording");
  assert.deepEqual(sent[1].stepFiles.map(({ stepId }) => stepId), ["step-bilagor"]);
});

test("a file Eneo refuses for an upload field is answered with that field's limits and its name, and the files stay", async () => {
  const { session } = await setup();
  let refusal: unknown = null;
  session.setHandlers({
    submit: async () => {
      if (refusal) throw refusal;
    },
  });
  session.setContract(twoFields({}, {}, { max_file_size_bytes: 4096, accepted_mimetypes: ["application/pdf"] }));
  session.addFiles("step-underlag", [pdf("utredning.pdf")]);
  session.addFiles("step-asi", [pdf("asi.pdf")]);

  refusal = new ApiError(413, "too large", null, "file_too_large");
  markUploadStep(refusal, "step-asi");
  assert.equal(await session.createDocument(), false);
  assert.deepEqual(session.getSnapshot().problem, {
    title: "Filen är större än flödet tar emot (högst 4 kB).",
    detail: "Det gäller fältet ASI. Välj en mindre fil eller dela upp den.",
  });
  assert.deepEqual(held(session, "step-asi"), ["asi.pdf"]);
  assert.deepEqual(held(session, "step-underlag"), ["utredning.pdf"]);

  refusal = new ApiError(415, "wrong type", null, "unsupported_media_type");
  markUploadStep(refusal, "step-asi");
  assert.equal(await session.createDocument(), false);
  assert.deepEqual(session.getSnapshot().problem, { title: "Filtypen stöds inte.", detail: "Det gäller fältet ASI. Flödet tar emot PDF." });

  refusal = new Error("Nätverket svarade inte.");
  assert.equal(await session.createDocument(), false);
  assert.match(session.getSnapshot().problem?.detail ?? "", /^Filerna finns kvar\./, "several files are kept, and said so");

  // Eneo names the steps that lack a file it requires: a contract read before the author made the step required.
  refusal = new ApiError(
    400,
    "missing",
    { code: "flow_run_required_step_input_missing", context: { step_ids: ["step-asi", "step-nagot-annat"] } },
    "flow_run_required_step_input_missing",
  );
  assert.equal(await session.createDocument(), false);
  assert.deepEqual(session.getSnapshot().missingFiles, ["step-asi"], "the field says it, as when the form finds it first");

  refusal = null;
  assert.equal(await session.createDocument(), true);
  assert.deepEqual(session.getSnapshot().missingFiles, []);
});

test("a field the newer flow no longer has takes its files with it; the others keep theirs", async () => {
  const { session } = await setup();
  session.setContract(twoFields());
  session.addFiles("step-underlag", [pdf("utredning.pdf")]);
  session.addFiles("step-asi", [pdf("asi.pdf")]);
  const contract = twoFields();
  session.setContract({ ...contract, steps_requiring_input: contract.steps_requiring_input!.filter((step) => step.step_id === "step-asi") });
  assert.deepEqual(Object.keys(session.getSnapshot().stepFiles), ["step-asi"]);
  session.setContract(null);
  assert.deepEqual(Object.keys(session.getSnapshot().stepFiles), ["step-asi"], "a contract being read again takes nothing away");
});

test("an upload field is named by its author, else neutrally, and says what its own step takes", () => {
  const underlag = documentStep("u", 1, { label: " Underlag " });
  const unnamed = documentStep("a", 2);
  const one = documentStep("b", 3, { max_files: 1 });
  const sound = documentStep("c", 4, { input_format: "audio" });
  assert.equal(uploadFieldLabel(underlag, [underlag, unnamed]), "Underlag");
  assert.equal(uploadFieldLabel(unnamed, [underlag, unnamed]), "Filer", "the only unnamed field needs no number");
  assert.equal(uploadFieldLabel(unnamed, [underlag, unnamed, one]), "Filer till steg 2", "two unnamed fields are told apart by their step");
  assert.equal(uploadFieldLabel(one, [underlag, unnamed, one]), "Fil till steg 3");
  assert.equal(uploadFieldLabel(sound, [sound]), "Ljudfiler");
  assert.equal(uploadFieldLabel({ ...sound, max_files: 1 }, [sound]), "Ljudfil");

  assert.equal(uploadFieldTakes(underlag), "Tar emot PDF, text och Markdown, högst 1 kB per fil, högst 1 000 filer.");
  assert.equal(uploadFieldTakes(one), "Tar emot PDF, text och Markdown, en fil, högst 1 kB.");
  assert.equal(uploadFieldTakes({ step_id: "d", input_format: "document", max_files: 5 }), "Tar emot filer, högst 5 filer.");
  assert.equal(uploadFieldTakes({ step_id: "e", input_format: "document" }), null, "a step that says nothing of it");
});

test("the file chooser offers the flow's types by extension too, so the dialog does not grey out a known file", () => {
  assert.equal(
    fileAccept(["text/markdown", "application/pdf", "application/vnd.ms-excel", "audio/amr"]),
    "text/markdown,.md,.markdown,application/pdf,.pdf,application/vnd.ms-excel,.xls,audio/amr,.amr",
  );
  assert.equal(fileAccept([]), undefined);
  assert.equal(fileAccept(undefined), undefined);
});

test("accepted types are said in plain words", () => {
  assert.equal(acceptedFormats(["audio/mpeg", "audio/mp3", "audio/wav", "audio/x-m4a", "audio/mp4", "audio/webm"]), "MP3, WAV, M4A och WebM");
  assert.equal(
    acceptedFormats([
      "text/markdown",
      "text/plain",
      "application/pdf",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "text/csv",
      "application/csv",
      "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "application/vnd.ms-excel",
      "application/json",
      "text/xml",
      "application/xml",
    ]),
    "Word, PDF, PowerPoint, Excel, CSV, text, Markdown, JSON och XML",
    "documents by the names people know, once each, in one order",
  );
  assert.equal(acceptedFormats(["audio/amr"]), ".amr", "an unknown type by its file extension, never an uppercased subtype");
  assert.equal(acceptedFormats(["application/x-yaml", "application/pdf"]), "PDF och .yaml");
  assert.equal(acceptedFormats([]), null);
});

test("a stale version refreshes the flow in place and keeps the audio and the details that still fit", async () => {
  let reloads = 0;
  const { session, recorders, store } = await setup();
  session.setContract(audioContract());
  session.setHandlers({
    submit: async () => {
      throw new ApiError(409, "The flow has a newer published version.", null, "flow_run_stale_version");
    },
    reloadFlow: async () => {
      reloads += 1;
      session.setContract(
        audioContract({
          published_flow_version: 4,
          form_fields: [{ name: "deltagare", label: "Deltagare", type: "list" }],
        }),
      );
    },
  });
  session.selectMode("spela-in");
  session.setDetail("deltagare", ["Anna Berg"]);
  await session.start();
  recorders[0].emit("audio");
  await session.stop();
  await until(() => session.getSnapshot().phase === "ready");
  const { id } = session.getSnapshot().recording!;

  assert.equal(await session.createDocument(), false);
  assert.equal(reloads, 1);
  const after = session.getSnapshot();
  assert.deepEqual(after.problem, {
    title: "Flödet har uppdaterats sedan sidan öppnades.",
    detail: "Kontrollera uppgifterna och välj Skapa dokument igen.",
  });
  assert.equal(after.phase, "ready");
  assert.equal(after.recording?.id, id);
  assert.ok(await store.get(id));
  assert.deepEqual(after.details, { deltagare: ["Anna Berg"] });
});

test("a flow that is no longer published says so, with a way back, and the recording stays", async () => {
  const { session, recorders } = await setup();
  session.setContract(audioContract());
  session.setDetail("motesnamn", "KS");
  session.setHandlers({
    submit: async () => {
      throw new ApiError(404, "Flow not found.", null, "flow_not_found");
    },
  });
  session.selectMode("spela-in");
  await session.start();
  recorders[0].emit("audio");
  await session.stop();
  await until(() => session.getSnapshot().phase === "ready");
  assert.equal(await session.createDocument(), false);
  assert.deepEqual(session.getSnapshot().problem, {
    title: "Flödet är inte längre tillgängligt.",
    detail: "Inspelningen finns kvar. Spara den som fil om du vill behålla den.",
    back: true,
  });
  assert.equal(session.getSnapshot().phase, "ready");
});

test("Strömma streams live text beside the recording: pause, a lost microphone and stop reach it; Spela in opens none", async () => {
  const live = fakeLiveClient();
  const { session, streams, recorders } = await setup({ live: live.client });
  session.setContract(audioContract());
  assert.equal(session.getSnapshot().mode, "stromma");
  await session.start();
  assert.deepEqual(live.opened, ["step-audio"], "one live session for the audio step");
  assert.deepEqual(live.streams, [streams[0]], "the recorder's own microphone stream");
  assert.ok(session.getSnapshot().live, "the page reads the draft from it");

  session.togglePause();
  session.togglePause();
  streams[0].track.dispatchEvent(new Event("ended")); // a phone call takes the microphone
  await until(() => session.getSnapshot().phase === "interrupted", "the interruption");
  await session.continueRecording();
  assert.deepEqual(live.streams, [streams[0], streams[1]], "the new microphone stream feeds live text");
  recorders[1].emit("audio");
  await session.stop();
  await until(() => session.getSnapshot().phase === "ready");
  assert.deepEqual(live.calls, ["recording", "paused", "recording", "paused", "recording", "stop"]);

  const spelaIn = fakeLiveClient();
  const other = await setup({ live: spelaIn.client });
  other.session.setContract(audioContract());
  other.session.selectMode("spela-in");
  await other.session.start();
  assert.deepEqual(spelaIn.opened, []);
});

test("Strömma names the new recording to live text, and a clean session's stored transcript stays with it", async () => {
  const live = fakeLiveClient();
  const { session, store, recorders } = await setup({ live: live.client });
  session.setContract(audioContract());
  await session.start();
  const id = session.getSnapshot().recording!.id;
  assert.deepEqual(live.recordingIds, [id], "named before the microphone was asked for");
  recorders[0].emit("audio");
  await session.stop();
  await until(() => session.getSnapshot().phase === "ready");

  live.report({ status: "ended", transcriptId: "transcript-1" });
  await settle();
  assert.equal((await store.get(id))?.liveTranscriptId, "transcript-1");
});

test("Skapa dokument pressed while Strömma's final text is on its way is kept, and sends once its transcript is kept with the recording", async () => {
  const sent: unknown[] = [];
  const live = fakeLiveClient();
  const { session, store, recorders } = await setup({ live: live.client });
  session.setHandlers({ submit: async (request) => void sent.push(request) });
  session.setContract(audioContract());
  await session.start();
  const id = session.getSnapshot().recording!.id;
  recorders[0].emit("audio");
  live.report({ finishing: true }); // the stop counted the recording: its final text may name a transcript
  await session.stop();
  await until(() => session.getSnapshot().phase === "ready");

  assert.equal(session.getSnapshot().finishing, true);
  assert.equal(session.getSnapshot().finishQueued, false, "nothing asked for yet");
  assert.equal(await session.createDocument(), false, "a press now sends nothing yet");
  assert.deepEqual(sent, []);
  assert.equal(session.getSnapshot().finishQueued, true, "but it is kept, and the page says so");
  assert.equal(await session.createDocument(), false);

  live.report({ transcriptId: "transcript-1" });
  await until(() => !session.getSnapshot().finishing, "the transcript kept");
  assert.equal((await store.get(id))?.liveTranscriptId, "transcript-1", "kept before a send could seal the recording");
  await until(() => sent.length === 1, "the kept press sent");
  assert.equal(session.getSnapshot().finishQueued, false);
  assert.equal(sent.length, 1, "one document, however many presses");
});

test("Skapa dokument waits for Strömma's text as long as live text does, with no clock of its own: a transcript after 20 s still goes with the run", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const sent: SubmitRequest[] = [];
  const live = fakeLiveClient();
  const { session, store, recorders } = await setup({ live: live.client });
  session.setHandlers({ submit: async (request) => void sent.push(request) });
  session.setContract(audioContract());
  await session.start();
  const id = session.getSnapshot().recording!.id;
  recorders[0].emit("audio");
  live.report({ finishing: true });
  await session.stop();
  await until(() => session.getSnapshot().phase === "ready");
  assert.equal(await session.createDocument(), false, "kept for when the text is in");

  t.mock.timers.tick(60_000);
  await settle();
  assert.equal(session.getSnapshot().finishing, true, "the page sets no limit of its own");
  assert.deepEqual(sent, []);
  live.report({ status: "ended", finishing: false, transcriptId: "transcript-1" });
  await until(() => sent.length === 1, "the kept press sent");
  assert.equal((await store.get(id))?.liveTranscriptId, "transcript-1", "kept before the send");
});

test("a Strömma recording stays streamed whatever became of its live text: not set up, no text in time, or a text not kept, which is said", async (t) => {
  const warnings: string[] = [];
  t.mock.method(console, "warn", (message: string) => void warnings.push(message));
  /** Records with Strömma, stops, lets live text end as `end` says, and sends: the recording the page hands on. */
  async function streamed(client: LiveClient, end: () => void, store?: RecordingStore) {
    const sent: SubmitRequest[] = [];
    const { session, recorders } = await setup({ live: client, store });
    session.setHandlers({ submit: async (request) => void sent.push(request) });
    session.setContract(audioContract());
    await session.start();
    recorders[0].emit("audio");
    await session.stop();
    await until(() => session.getSnapshot().phase === "ready");
    end();
    await until(() => !session.getSnapshot().finishing, "the wait over");
    assert.equal(await session.createDocument(), true);
    const input = sent[0]?.input;
    assert.equal(input?.kind, "recording");
    return input.kind === "recording" ? input.recording : null;
  }
  const failing: LiveClient = {
    open: () => {
      throw new Error("the browser has no AudioWorklet");
    },
  };
  const notSetUp = await streamed(failing, () => undefined);
  assert.deepEqual([notSetUp?.inputMode, notSetUp?.liveTranscriptId ?? null], ["stream", null], "live text never started");

  const late = fakeLiveClient();
  late.report({ finishing: true });
  const noText = await streamed(late.client, () => late.report({ status: "ended", finishing: false }));
  assert.deepEqual([noText?.inputMode, noText?.liveTranscriptId ?? null], ["stream", null], "the final text did not come in time");

  for (const [what, keep] of [
    [
      "the device refused it",
      async () => {
        throw new Error("the device refused the write");
      },
    ],
    ["another tab holds the recording", async () => "in_use" as const],
  ] as const) {
    const store = await openRecordingStore({});
    store.keepLiveTranscript = keep;
    const kept = fakeLiveClient();
    kept.report({ finishing: true });
    const notKept = await streamed(kept.client, () => kept.report({ status: "ended", finishing: false, transcriptId: "transcript-1" }), store);
    assert.deepEqual([notKept?.inputMode, notKept?.liveTranscriptId ?? null], ["stream", null], what);
    assert.match(warnings.at(-1) ?? "", /live transcript/i, `${what}: said in the console`);
  }
});

test("a final text that comes while the stopped recording is still being stored is kept once it is", async () => {
  const live = fakeLiveClient();
  const store = await openRecordingStore({});
  const setState = store.setState.bind(store);
  let stored: (() => void) | undefined;
  // The capture holds the recording's lease until its stop is stored.
  store.setState = async (recordingId, state) => {
    if (state === "stopped") await new Promise<void>((resolve) => (stored = resolve));
    return setState(recordingId, state);
  };
  const { session, recorders } = await setup({ live: live.client, store });
  session.setContract(audioContract());
  await session.start();
  const id = session.getSnapshot().recording!.id;
  recorders[0].emit("audio");
  live.report({ finishing: true });
  const stopping = session.stop();
  await until(() => stored !== undefined, "the stop being stored");
  live.report({ status: "ended", finishing: false, transcriptId: "transcript-1" });
  await settle();
  stored!();
  await stopping;
  await until(() => session.getSnapshot().phase === "ready" && !session.getSnapshot().finishing);
  assert.equal((await store.get(id))?.liveTranscriptId, "transcript-1");
});

test("live text stops with the recorder, before the stopped recording is stored", async () => {
  const live = fakeLiveClient();
  const { session, recorders } = await setup({ live: live.client });
  session.setContract(audioContract());
  await session.start();
  recorders[0].emit("audio");
  const stopping = session.stop();
  assert.equal(live.calls.at(-1), "stop", "no audio after the recorder's own stop reaches live text");
  await stopping;
});

test("a part on a new microphone is no handover: live text hears the new stream, which leaves its text a preview", async () => {
  const live = fakeLiveClient();
  const { session, streams, recorders } = await setup({ live: live.client });
  session.setContract(audioContract());
  await session.start();
  recorders[0].emit("first");
  streams[0].track.dispatchEvent(new Event("ended")); // a phone call takes the microphone
  await until(() => session.getSnapshot().phase === "interrupted");
  await session.continueRecording();
  recorders[1].emit("second");
  await session.stop();
  assert.deepEqual(live.streams, [streams[0], streams[1]]);
  assert.ok(!live.calls.includes("part"));
});

test("a recording handed over to new parts tells live text where each began, waits for its text, and keeps it for all its parts until one is added", async () => {
  const live = fakeLiveClient();
  const { session, store, streams, recorders } = await setup({ live: live.client });
  const [audio] = audioContract().steps_requiring_input!;
  // Room for 10 bytes beside a part's headroom (two chunks and the overlap at 4 bytes a millisecond).
  session.setContract(audioContract({ steps_requiring_input: [{ ...audio, max_files: 3, max_file_size_bytes: 16_610 }] }));
  await session.start();
  const id = session.getSnapshot().recording!.id;
  recorders[0].emit("x".repeat(20));
  assert.equal(recorders.length, 2, "a new part on the same microphone");
  assert.deepEqual(live.streams, [streams[0]]);
  assert.deepEqual(live.calls.filter((call) => call === "part"), ["part"], "marked as it began");
  recorders[1].emit("second");
  live.report({ finishing: true });
  await session.stop();
  await until(() => session.getSnapshot().phase === "ready");
  assert.equal(session.getSnapshot().finishing, true, "the text of both parts is waited for");

  live.report({ status: "ended", finishing: false, transcriptId: "transcript-1" });
  await until(() => !session.getSnapshot().finishing, "the transcript kept");
  const stored = await store.get(id);
  assert.deepEqual([stored?.parts.length, stored?.liveTranscriptId], [2, "transcript-1"]);

  await session.continueStopped();
  assert.equal((await store.get(id))?.liveTranscriptId, null, "a part added later forgets it");
  assert.deepEqual(live.recordingIds, [id, undefined], "the new part's live text is a preview only");
});

test("a microphone that cannot start leaves no live session behind", async () => {
  const live = fakeLiveClient();
  const { session } = await setup({
    live: live.client,
    getStream: async () => {
      throw new DOMException("Permission denied", "NotAllowedError");
    },
  });
  session.setContract(audioContract());
  await session.start();
  assert.deepEqual(live.calls, ["dispose"]);
  assert.equal(session.getSnapshot().live, null);
});

test("live text that cannot even be set up never keeps the recording from starting; the sheet says so", async () => {
  const { session, recorders } = await setup({
    live: {
      open() {
        throw new DOMException("The browser has no audio for this page.", "NotSupportedError");
      },
    },
  });
  session.setContract(audioContract());
  assert.equal(session.getSnapshot().mode, "stromma");
  await session.start();
  assert.equal(session.getSnapshot().phase, "recording", "the recording runs");
  assert.equal(recorders.length, 1);
  assert.equal(session.getSnapshot().live?.getSnapshot().status, "unavailable", "the preview says it could not start");
});

test("a flow its owner must republish says so in Swedish, with a way back, and the recording stays", async (t) => {
  t.mock.method(console, "warn", () => undefined);
  const { session, recorders } = await setup();
  session.setContract(audioContract());
  session.setDetail("motesnamn", "KS");
  session.setHandlers({
    submit: async () => {
      throw new ApiError(
        409,
        "Step 1 (Transkribera ljud): Assistant snapshot is missing. Republish the flow before running it.",
        null,
        "flow_assistant_snapshot_republish_required",
      );
    },
  });
  session.selectMode("spela-in");
  await session.start();
  recorders[0].emit("audio");
  await session.stop();
  await until(() => session.getSnapshot().phase === "ready");
  assert.equal(await session.createDocument(), false);
  assert.deepEqual(session.getSnapshot().problem, {
    title: "Flödet kan inte användas just nu. Den som ansvarar för det behöver publicera det på nytt.",
    detail: "Inspelningen finns kvar. Spara den som fil om du vill behålla den.",
    back: true,
  });
});

test("the longest recording is Eneo's, for parts it takes as one recording; an older Eneo's time per file stands in", () => {
  const step = { step_id: "s", input_format: "audio", max_duration_seconds: 18_000 };
  const together = { flow_id: "f", published_flow_version: 1, transcription: { single_recording: true } } as RunContract;
  assert.equal(oneRecordingLimitSeconds(together, { ...step, max_recording_seconds: 21_600 }), 21_600);
  assert.equal(oneRecordingLimitSeconds(together, step), 18_000, "a contract without the field: the per-file time");
  assert.equal(oneRecordingLimitSeconds({ ...together, transcription: null }, step), undefined, "parts sent apart");
  assert.equal(oneRecordingLimitSeconds(together, null), undefined);
});

test("Eneo's part length applies only to parts it takes as one recording; parts sent apart run to their own limits", () => {
  const step = { step_id: "s", input_format: "audio", max_files: 10, max_file_size_bytes: 10 ** 9, max_duration_seconds: 18_000, max_recording_seconds: 18_000, recording_part_seconds: 1_800 };
  const together = { flow_id: "f", published_flow_version: 1, transcription: { single_recording: true } } as RunContract;
  assert.deepEqual(captureLimits(together, step), {
    maxBytes: 10 ** 9,
    maxDurationMs: 18_000_000,
    maxFiles: 10,
    partMs: 1_800_000,
    maxRecordingMs: 18_000_000,
  });
  assert.deepEqual(captureLimits({ ...together, transcription: null }, step), {
    maxBytes: 10 ** 9,
    maxDurationMs: 18_000_000,
    maxFiles: 10,
    partMs: undefined,
    maxRecordingMs: undefined,
  });
});

test("the details and speaker choices kept through a reload come back only in the shape the session reads: any other is dropped from the storage and counts as none", async () => {
  const detailsKey = "tal-till-text:draft:user-1:flow:flow-1";
  const choicesKey = `${detailsKey}:talare`;
  const contract = { ...countContract({ max_speakers: PARTICIPANTS }), form_fields: [PEOPLE] };
  const opened = async (kept: Record<string, string>) => {
    const drafts = memoryDrafts();
    for (const [key, raw] of Object.entries(kept)) drafts.setItem(key, raw);
    const { session } = await setup({ drafts });
    session.setContract(contract);
    const { details, speakerLabels, speakerCount, speakerCountFromNames } = session.getSnapshot();
    return { drafts, details, choices: [speakerLabels, speakerCount, speakerCountFromNames] };
  };
  const none = await opened({});

  for (const [what, raw] of [
    ["null", "null"],
    ["a list", '["Anna", 2]'],
    ["a number", "3"],
    ["a detail of the wrong type", '{"motesdeltagare": 5}'],
    ["a list of the wrong things", '{"motesdeltagare": [1, 2]}'],
  ]) {
    const got = await opened({ [detailsKey]: raw });
    assert.deepEqual(got.details, none.details, `${what} is no details`);
    assert.equal(got.drafts.getItem(detailsKey), null, `${what} is removed, not left to fail again`);
  }
  const typed = await opened({ [detailsKey]: '{"motesdeltagare": ["Gunnar", "Maria"]}' });
  assert.deepEqual(typed.details, { motesdeltagare: ["Gunnar", "Maria"] }, "details of the right shape come back");
  assert.notEqual(typed.drafts.getItem(detailsKey), null, "and stay");
  const empty = await opened({ [detailsKey]: "{}" });
  assert.deepEqual(empty.details, none.details, "an empty record is details, with nothing in them");

  for (const [what, raw] of [
    ["null", "null"],
    ["a list", '[true, "3"]'],
    ["a choice of the wrong type", '{"labels": "yes", "count": "3"}'],
    ["a count that is a number", '{"count": 3}'],
  ]) {
    const got = await opened({ [choicesKey]: raw });
    assert.deepEqual(got.choices, none.choices, `${what} is no choices`);
    assert.equal(got.drafts.getItem(choicesKey), null, `${what} is removed`);
  }
  assert.equal(none.choices[0], true, "the contract has the labels on");
  const off = await opened({ [choicesKey]: JSON.stringify({ labels: false }) });
  assert.equal(off.choices[0], false, "a choice of the right shape comes back");
  assert.notEqual(off.drafts.getItem(choicesKey), null, "and stays");
  const counted = await opened({ [choicesKey]: JSON.stringify({ labels: true, count: "7", edited: true }) });
  assert.deepEqual(counted.choices, [true, "7", false], "with the count as the person's own");
});

test("the ready session follows late-only audio and clears the stop warning when confirmation finally arrives", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const { session, recorders } = await setup();
  session.setContract(audioContract());
  session.selectMode("spela-in");
  await session.start();
  recorders[0].stop = () => void (recorders[0].state = "inactive");
  const stopping = session.stop();
  t.mock.timers.tick(4_000);
  await stopping;
  assert.equal(session.getSnapshot().phase, "ready");
  assert.match(session.getSnapshot().problem?.title ?? "", /bekräftade inte/);
  recorders[0].emit("late-only");
  await until(() => session.getSnapshot().recording?.parts[0]?.bytes === 9);
  recorders[0].dispatchEvent(new Event("stop"));
  await until(() => session.getSnapshot().recording?.parts[0]?.endConfirmed === true);
  assert.equal(session.getSnapshot().problem, null);
});

/** A flow whose file is optional, sent as a form alone from Ladda upp. */
const formOnly = () => audioContract({ steps_requiring_input: [{ step_id: "step-audio", input_format: "audio", required: false }] });

async function formSession(
  drafts: DraftStorage | null,
  submit: (request: SubmitRequest) => Promise<void>,
  options: { storage?: KeyValueStorage; contract?: RunContract } = {},
) {
  const { session } = await setup({ drafts: drafts ?? undefined, storage: options.storage });
  session.setHandlers({ submit });
  session.setContract(options.contract ?? formOnly());
  session.selectMode("ladda-upp");
  return session;
}

test("each confirmed send of the same form is a send of its own; a press again after one that failed is the same send", async () => {
  const sent: string[] = [];
  let fail = false;
  const session = await formSession(memoryDrafts(), async (request) => {
    sent.push(request.submissionId);
    if (fail) throw new Error("Nätverket svarade inte.");
  });
  assert.equal(await session.createDocument(), true);
  assert.equal(await session.createDocument(), true);
  assert.notEqual(sent[0], sent[1], "a second confirmed send of the same form is a new one");
  fail = true;
  assert.equal(await session.createDocument(), false);
  fail = false;
  assert.equal(await session.createDocument(), true);
  assert.equal(sent[2], sent[3], "the press after a failed or unanswered send is that same send");
  assert.notEqual(sent[2], sent[1]);
});

test("the send survives a reload before it was confirmed, and an earlier draft without one is still read", async () => {
  const drafts = memoryDrafts();
  drafts.setItem("tal-till-text:draft:user-1:flow:flow-1", JSON.stringify({ motesnamn: "Nämnden" }));
  const sent: string[] = [];
  const before = await formSession(drafts, async (request) => {
    sent.push(request.submissionId);
    throw new ApiError(0, "Uppladdningen avbröts.", null, "upload_aborted");
  });
  assert.equal(before.getSnapshot().details.motesnamn, "Nämnden", "the details of a draft written before sends were kept");
  assert.equal(await before.createDocument(), false);
  before.dispose(); // the page reloaded with the answer still out

  const after = await formSession(drafts, async (request) => void sent.push(request.submissionId));
  assert.equal(await after.createDocument(), true);
  assert.equal(sent[1], sent[0], "the same send after the reload");
  assert.equal(drafts.getItem("tal-till-text:draft:user-1:flow:flow-1:sandning"), null, "confirmed, it is gone with the draft");
});

test("a send whose answer was lost goes again after a reload as the same request, also after an earlier send was confirmed", async () => {
  // Eneo as it keeps keys: one run per key, the same run back for a key it has.
  const runs = new Map<string, string>();
  const calls: { body: Json; key: string }[] = [];
  let loseAnswer = false;
  const send = async ({ payload, speakerLabels, maxSpeakers, submissionId }: SubmitRequest) => {
    const body: Json = {
      expected_flow_version: 3,
      input_payload_json: payload as Json,
      speaker_labels: speakerLabels ?? null,
      max_speakers: maxSpeakers ?? null,
    };
    const key = await deriveRunIdempotencyKey({ flowId: "flow-1", expectedFlowVersion: 3, body, submissionId });
    calls.push({ body, key });
    if (!runs.has(key)) runs.set(key, `run-${runs.size + 1}`);
    if (loseAnswer) throw new Error("Nätverket svarade inte.");
  };
  // A reload keeps the tab's storage and its drafts: the two sessions share both, as the page before and after does.
  const drafts = memoryDrafts();
  const storage = memoryStorage();
  // A form with nothing to upload, whose run labels speakers and asks Antal talare: a count lives only in the drafts.
  const contract = { ...countContract(), steps_requiring_input: formOnly().steps_requiring_input };
  const before = await formSession(drafts, send, { storage, contract });
  before.setDetail("motesnamn", "Byggnadsnämnden");
  before.setSpeakerCount("4");
  assert.equal(await before.createDocument(), true, "the first send is confirmed");
  assert.equal((calls[0].body as { max_speakers: unknown }).max_speakers, 4, "the count is in the request");
  loseAnswer = true;
  assert.equal(await before.createDocument(), false, "the same form again: Eneo takes it, the answer is lost");
  before.dispose(); // the page reloaded with the answer still out

  loseAnswer = false;
  const after = await formSession(drafts, send, { storage, contract });
  assert.equal(await after.createDocument(), true);
  assert.equal(runs.size, 2, "two sends, two runs: the press after the reload is the send whose answer was lost");
  assert.deepEqual(calls[2], calls[1], "the same details, speaker count and key");
  const { unstoredDrafts } = await import("./drafts");
  assert.equal(unstoredDrafts.any(), false, "stored drafts ask nothing on leaving");
  for (const name of ["", ":talare", ":sandning"]) {
    assert.equal(drafts.getItem(`tal-till-text:draft:user-1:flow:flow-1${name}`), null, `confirmed: the draft${name} is gone`);
  }
});

test("a send the tab cannot store is kept on the page, which says it holds unsaved work", async () => {
  const { unstoredDrafts } = await import("./drafts");
  const refusing = { ...memoryDrafts(), setItem: () => { throw new DOMException("full", "QuotaExceededError"); } };
  const sent: string[] = [];
  let fail = true;
  const session = await formSession(refusing, async (request) => {
    sent.push(request.submissionId);
    if (fail) throw new Error("Nätverket svarade inte.");
  });
  assert.equal(await session.createDocument(), false);
  assert.equal(unstoredDrafts.any(), true, "leaving the page asks first");
  fail = false;
  assert.equal(await session.createDocument(), true);
  assert.equal(sent[1], sent[0], "the same send, held in memory");
  assert.equal(unstoredDrafts.any(), false);
});
