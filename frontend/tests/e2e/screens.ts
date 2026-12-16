/**
 * How to reach every screen and state of the app against the stub backend
 * (stub-server.py): each state is a name and the steps a user takes to get there.
 */
import { expect, test, type Locator, type Page, type TestInfo } from "@playwright/test";
import ids from "../fixtures/ids.json";
import { declare, REAL, type Expectation } from "./sentinel";

/**
 * A muted microphone for an init script: digital silence that flows, as a muted input gives it (a destination with
 * nothing feeding it gives a recorder no audio at all, which is a different state). Set on the prototype: WebKit lets go
 * of the object that `navigator.mediaDevices` gives once nothing holds it, and a method set on that object goes with it.
 */
export function mutedMicrophone() {
  MediaDevices.prototype.getUserMedia = async () => {
    const context = new AudioContext();
    const out = context.createMediaStreamDestination();
    const zero = context.createConstantSource();
    zero.offset.value = 0;
    zero.connect(out);
    zero.start();
    return out.stream;
  };
}

export const isPhone = (info: TestInfo) => info.project.name.startsWith("phone") || info.project.name === "reduced-motion";
export const isLaptop = (info: TestInfo) => (info.project.use.viewport?.width ?? 0) >= 1024;
/** A PDF opens in a dialog from a laptop's width with a mouse; on a touch screen in a tab of its own at every width. */
export const pdfInDialog = (info: TestInfo) => isLaptop(info) && !info.project.use.hasTouch;

/**
 * Whether a project's browser can record. Every one the gate has can, but Playwright's WebKit for Linux: it is built
 * without MediaRecorder. The app then offers the upload alone and says why, which is right, and is what the gate expects
 * there: the state `setup-upload-only` requires that page, `setup` and `chooseMode` take its one way in, and a test that
 * asks for a recording is left out (`needsRecording`). Everywhere else a recording that is missing fails the test.
 */
export const records = (info: TestInfo) => !(process.platform === "linux" && info.project.use.browserName === "webkit");

/** Leaves the running test out where the browser cannot record (`records`): called before a recording way in is asked for. */
export const needsRecording = () =>
  test.skip(!records(test.info()), "this browser cannot record, so the setup offers the upload alone: the state setup-upload-only is what is expected here");

/** The setup has loaded: its question about the ways in or, where the upload is the only one, the heading that names it. */
const setupShown = (page: Page) =>
  records(test.info()) ? heading(page, "Hur vill du lägga till ljudet?") : expect(page.getByRole("heading", { name: "Ladda upp", exact: true })).toBeVisible();

const heading = (page: Page, name: string | RegExp) => expect(page.getByRole("heading", { name })).toBeVisible();

export async function signIn(page: Page, query = "") {
  await page.route("**/api/auth/status", (route) => route.fulfill({ json: { authenticated: false, user: null } }));
  await page.goto(`/${query}`);
  await expect(page.getByRole("button", { name: "Logga in med Eneo" })).toBeVisible();
}

async function loading(page: Page, path: string) {
  await page.route("**/api/auth/status", () => {});
  const requested = page.waitForRequest("**/api/auth/status");
  await page.goto(path);
  await requested;
  await expect(page.getByRole("status", { name: "Laddar" })).toBeVisible();
}

/** The flow list five minutes before the login ends: the warning is open. */
export async function sessionWarning(page: Page) {
  await page.route("**/api/auth/status", (route) =>
    route.fulfill({
      json: {
        authenticated: true,
        user: { id: "user-1", email: "erik.lund@sundsvall.se", username: "Erik Lund" },
        session_ends_in: 200,
      },
    }),
  );
  await page.goto("/flows");
  await expect(page.getByRole("alertdialog", { name: "Du loggas snart ut" })).toBeVisible();
}

async function foundation(page: Page) {
  await page.goto("/dev/foundation");
  await heading(page, "Grundkontroll");
}

export async function flows(page: Page) {
  await page.goto("/flows");
  await expect(page.getByRole("link", { name: /Nämndmöte till rapport/ })).toBeVisible();
}

/** Release v0.1.0's commit, as the stub answers which build runs. */
const REVISION = "c5d54608d5833737677157bde44b95b969e67bbb";

/**
 * The flow list with Version open, for the build `build` names: the module's own answer with these three values. Made
 * here, not in the stub, because on the gate's real target the backend answers, and its checkout knows none of them.
 */
async function version(page: Page, build: { release: string | null; revision: string | null; build_date: string | null }) {
  await page.route("**/api/healthz", async (route) => route.fulfill({ json: { ...(await (await route.fetch()).json()), ...build } }));
  await flows(page);
  await page.getByRole("button", { name: "Version" }).click();
  await expect(page.getByRole("button", { name: "Kopiera supportinformation" })).toBeVisible();
}

/**
 * The transcript scrolled by hand while it plays: it stops following the playhead, and the player offers "Följ
 * uppspelningen", which this returns. A scroll the page made by itself a moment ago is not the person's, so the wheel
 * comes again until it counts.
 */
export async function scrollWhilePlaying(page: Page) {
  await page.locator("[data-docked-player]").getByRole("button", { name: "Spela upp", exact: true }).click();
  const follow = page.getByRole("button", { name: "Följ uppspelningen" });
  await expect(async () => {
    await page.locator("[data-turn-index]").first().dispatchEvent("wheel");
    await expect(follow).toBeVisible({ timeout: 250 });
  }).toPass();
  return follow;
}

/**
 * The result's playhead on a word: pressing "punkten" plays from it, and the audio is paused at once, so the state stands
 * still with the word lit where it stopped (punkten, or one just after it) and its colours settled.
 */
export async function playedFromWord(page: Page) {
  await page.locator("[data-word-start]").filter({ hasText: /^punkten$/ }).first().click();
  await page.getByRole("button", { name: "Pausa uppspelningen" }).click();
  await expect(page.getByRole("button", { name: "Spela upp", exact: true })).toBeVisible();
  const lit = page.locator('[data-word-start][aria-current="true"]');
  await expect(lit).toHaveCount(1);
  await expect.poll(() => lit.evaluate((word) => word.getAnimations().length)).toBe(0);
  return lit;
}

export async function setup(page: Page, flow = ids.flows.flow1) {
  await page.goto(`/flows/${flow}`);
  await setupShown(page);
}

/**
 * The flow's page reached from the flow list by its link: Back then has a page of the app to go to, which the router
 * asks about. Opened by its address instead, Back leaves the app, and only the browser's own question is asked.
 */
export async function setupFromList(page: Page) {
  await page.goto("/flows");
  await page.getByRole("link", { name: /^Nämndmöte till rapport/ }).click();
  await setupShown(page);
}

export async function chooseMode(page: Page, mode: "Strömma" | "Spela in" | "Ladda upp") {
  if (mode !== "Ladda upp") needsRecording();
  // Where the browser cannot record the upload is the only way in: there is nothing to choose.
  else if (!records(test.info())) return;
  await page.getByRole("radio", { name: new RegExp(`^${mode}`) }).click();
}

export async function addParticipants(page: Page, names: string[]) {
  const input = page.getByRole("textbox", { name: /^Deltagare/ });
  for (const name of names) {
    await input.fill(name);
    await input.press("Enter");
  }
  await expect(page.getByRole("button", { name: `Ta bort ${names.at(-1)}` })).toBeVisible();
}

export async function record(page: Page, mode: "Strömma" | "Spela in") {
  await chooseMode(page, mode);
  await page.getByRole("button", { name: mode === "Strömma" ? "Starta strömning" : "Starta inspelning" }).click();
  await expect(page.getByRole("button", { name: "Stoppa" })).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: "Spelar in." })).toBeAttached();
  // Pausa and Stoppa ignore a double tap's second tap for 700 ms after they appear.
  await page.waitForTimeout(800);
}

export async function stop(page: Page) {
  await page.getByRole("button", { name: "Stoppa" }).click();
  await heading(page, "Inspelningen är klar");
}

/** The flow takes audio in `files` files of at most `seconds` each (Eneo's max_duration_seconds). */
export async function limitAudio(page: Page, seconds: number, files: number) {
  await page.route(/\/run-contract\/?(\?|$)/, async (route) => {
    const contract = await (await route.fetch()).json();
    contract.steps_requiring_input = contract.steps_requiring_input.map((step: object) => ({
      ...step,
      max_duration_seconds: seconds,
      max_files: files,
    }));
    return route.fulfill({ json: contract });
  });
}

/** The flow also asks for several choices among its options (Eneo's `multiselect`). */
async function askForChoices(page: Page, options = ["Lärande och att tillämpa kunskap", "Allmänna uppgifter och krav", "Kommunikation"]) {
  await page.route(/\/run-contract\/?(\?|$)/, async (route) => {
    const contract = await (await route.fetch()).json();
    contract.form_fields.push({ name: "livsomraden", label: "Livsområden", type: "multiselect", options, required: false, order: 0 });
    return route.fulfill({ json: contract });
  });
}

/** Eneo cannot make the speaker labels the flow asks for now: its run contract says why (`unavailable_reason`). */
async function speakerLabelsUnavailable(page: Page) {
  await page.route(/\/run-contract\/?(\?|$)/, async (route) => {
    const contract = await (await route.fetch()).json();
    contract.transcription.speaker_labels.unavailable_reason = "picked_unavailable";
    return route.fulfill({ json: contract });
  });
}

/** A recording with a line in the recording bar, `line`, once `start` has set the scene. */
async function recordingSays(page: Page, line: string | RegExp, start?: () => Promise<unknown>) {
  await setup(page);
  await record(page, "Spela in");
  await start?.();
  await expect(page.getByText(line)).toBeVisible({ timeout: 30_000 });
}

/** The login ends while the page is open: the page is covered and a dialog asks for a new login in place. */
export async function endLogin(page: Page) {
  await page.route("**/api/auth/status", (route) => route.fulfill({ json: { authenticated: false, user: null } }));
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(page.getByRole("alertdialog", { name: "Du behöver logga in igen" })).toBeVisible();
}

/** The way back to the flow list that the current width shows. */
export function backLink(page: Page) {
  return page.getByRole("link", { name: "Alla flöden" }).filter({ visible: true }).first();
}

/** A speaker correction kept in the page after Eneo could not save it. */
export async function unsavedCorrections(page: Page, view: "review" | "result" = "review") {
  const reviewing = view === "review";
  await run(page, reviewing ? ids.runs.review : ids.runs.done, reviewing ? ids.flows.flow2 : ids.flows.flow1);
  if (!reviewing) {
    await heading(page, "Dokumentet är klart");
    const tab = page.getByRole("tab", { name: "Transkribering", exact: true });
    if (await tab.isVisible()) await tab.click();
  }
  await page.route("**/transcript-corrections**", (route) => route.request().method() === "GET" ? route.fallback() : route.abort());
  await page.getByRole("button", { name: reviewing ? "Anna Berg, ändra talare" : "Talare 1, ändra talare" }).first().click();
  const picker = page.getByRole("dialog", { name: "Ändra talare" });
  await picker.getByRole("radio", { name: reviewing ? /^Erik Lund\b/ : /^Talare 2\b/ }).click();
  await picker.getByRole("button", { name: "Spara", exact: true }).click();
  await expect(page.getByRole("button", { name: "Hämta osparade rättningar" })).toBeVisible();
}

/** A tab of the result below a laptop's width, chosen where there are tabs; beside each other from it, there are none. */
export async function resultTab(page: Page, name: "Dokument" | "Transkribering") {
  const tab = page.getByRole("tab", { name, exact: true });
  if ((await tab.isVisible()) && (await tab.getAttribute("aria-selected")) !== "true") await tab.click();
}

/** The result's Ny inspelning: on a phone it ends the document's tab. */
export async function startOver(page: Page) {
  await resultTab(page, "Dokument");
  await page.getByRole("button", { name: "Ny inspelning", exact: true }).click();
}

/** A recording left on the device: recorded, stopped, and the page left through "Lämna sidan?". */
export async function leaveRecording(page: Page) {
  await setup(page);
  await record(page, "Spela in");
  await page.waitForTimeout(1_500);
  await stop(page);
  await backLink(page).click();
  await page.getByRole("alertdialog", { name: "Lämna sidan?" }).getByRole("button", { name: "Lämna sidan" }).click();
  await expect(page.getByRole("heading", { name: "En inspelning har inte skickats" })).toBeVisible();
}

/**
 * A recording of `parts` parts of `bytes` bytes each for flow 1, kept on this device as the recorder keeps one
 * (lib/recording-store.ts): stopped, or cut off by a reload ("recording"), under the name the flow had then. The page
 * must be on the app's origin, whose database it is.
 */
export async function keptRecording(
  page: Page,
  bytes: number,
  state: "stopped" | "recording" = "stopped",
  flowName = "Nämndmöte till rapport",
  parts = 1,
): Promise<string> {
  return page.evaluate(
    async ({ bytes, flowId, flowName, stepId, state, parts }) => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const opening = indexedDB.open("tal-till-text", 1);
        opening.onupgradeneeded = () => {
          opening.result.createObjectStore("recordings", { keyPath: "id" });
          opening.result.createObjectStore("chunks", { keyPath: ["recordingId", "part", "seq"] });
        };
        opening.onsuccess = () => resolve(opening.result);
        opening.onerror = () => reject(opening.error);
      });
      const id = crypto.randomUUID();
      const startedAt = Date.now();
      const writing = db.transaction(["recordings", "chunks"], "readwrite");
      writing.objectStore("recordings").put({
        id, ownerId: "user-1", flowId, flowName, stepId, inputMode: "record", mimeType: "audio/wav",
        startedAt, durationMs: 280_000, state, runId: null,
        parts: Array.from({ length: parts }, (_, index) => ({ index, startedAt, durationMs: 280_000, bytes, chunks: 1, fileId: null })),
      });
      for (let part = 0; part < parts; part += 1) {
        writing.objectStore("chunks").put({ recordingId: id, part, seq: 0, data: new Uint8Array(bytes).fill(part).buffer });
      }
      await new Promise((resolve, reject) => {
        writing.oncomplete = resolve;
        writing.onerror = () => reject(writing.error);
      });
      db.close();
      return id;
    },
    { bytes, flowId: ids.flows.flow1, flowName, stepId: ids.steps.audio, state, parts },
  );
}

/** A short silent WAV file. */
export function wav(seconds = 1): Buffer {
  const rate = 8_000;
  const data = Buffer.alloc(rate * seconds * 2);
  const head = Buffer.alloc(44);
  head.write("RIFF", 0);
  head.writeUInt32LE(36 + data.length, 4);
  head.write("WAVEfmt ", 8);
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(rate, 24);
  head.writeUInt32LE(rate * 2, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write("data", 36);
  head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}

export async function chooseFile(page: Page, name = "kommunstyrelsen-mote.wav") {
  await chooseMode(page, "Ladda upp");
  // The audio step's own chooser: a flow's other file steps have an upload field each, with a chooser of its own.
  await page.locator('input[type="file"]:not([data-upload-field])').setInputFiles({ name, mimeType: "audio/wav", buffer: wav() });
  await expect(page.getByRole("button", { name: "Byt fil" })).toBeVisible();
}

/** The setup of the flow without audio, whose two steps each take documents (flow6): an upload field for each. */
export async function uploadFields(page: Page) {
  await page.goto(`/flows/${ids.flows.flow6}`);
  // The field's own button is the design system's: a drop zone with a mouse, a button named for its action with a finger.
  await expect(page.getByRole("region", { name: "Filerna" }).getByText("Alla typer av utredningsunderlag förutom ASI.", { exact: false })).toBeVisible();
  await expect(page.locator(`input[data-upload-field="${ids.steps.asi}"]`)).toBeAttached();
}

/** Documents chosen in the upload field of a step (ids.steps), added to what the field holds. */
export async function chooseDocuments(page: Page, step: keyof typeof ids.steps, names: string[]) {
  await page
    .locator(`input[data-upload-field="${ids.steps[step]}"]`)
    .setInputFiles(names.map((name) => ({ name, mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4\n%%EOF\n") })));
  await expect(page.getByRole("button", { name: `Ta bort ${names.at(-1)}` })).toBeVisible();
}

/** The view while the file goes to Eneo, held there by the stub's slow answer to a "langsam" file. */
export async function sending(page: Page) {
  await setup(page);
  await chooseFile(page, "langsam-uppladdning.wav");
  await page.getByRole("button", { name: "Skapa dokument" }).click();
  // The stub holds its answer once every byte has arrived: the stage says Eneo is taking the file.
  await expect(page.getByRole("status").filter({ hasText: "Eneo tar emot filen…" })).toBeVisible();
}

/**
 * A run's transcript asks Eneo for the words a person has confirmed, and Eneo answers 404 when none are: the page reads that
 * as "none yet". The browser logs every failed resource as a console error all the same. Optional: a run without a
 * transcript does not ask.
 */
export const NO_CONFIRMED_WORDS: Expectation = { console: /status of 404.*\/transcript-words\//, optional: true };

/** The run's transcription step as Eneo gives it when the live text of streamed audio was not used, and why. */
async function liveTextNotUsed(page: Page, runId: string, source: { live_fallback_reason: string; transcript_origin: string | null }) {
  await page.route(new RegExp(`/runs/${runId}/steps/?$`), async (route) => {
    const response = await route.fetch();
    const [transcription, ...rest] = await response.json();
    await route.fulfill({ response, json: [{ ...transcription, ...source, transcript_model_name: "KB Whisper" }, ...rest] });
  });
}

export async function run(page: Page, id: string, flow = ids.flows.flow1) {
  declare(page, [NO_CONFIRMED_WORDS]);
  await page.goto(`/flows/${flow}?run=${id}`);
}

/** A request as the page's own code makes one: from its origin, naming its user (the real backend asks it of a write). */
export function api(page: Page, method: string, path: string, body?: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  return page.evaluate(
    async ({ method, path, body }) => {
      const response = await fetch(`/api/eneo/flows/${path}`, {
        method,
        headers: { "Content-Type": "application/json", "X-Expected-User": "user-1" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: response.status, json: await response.json() };
    },
    { method, path, body },
  );
}

/**
 * A run of `flow`, started as the page starts one, and the stub's answer to its status read until it is done. The stub
 * keeps the corrections of a run started this way, names too.
 */
export async function startedRun(page: Page, flow = ids.flows.flow1): Promise<{ id: string; finish: () => Promise<void> }> {
  await page.goto(`/flows/${flow}`);
  const { json: started } = await api(page, "POST", `${flow}/runs/`, {});
  const id = String(started.id);
  return { id, finish: async () => void (await Promise.all([0, 1, 2].map(() => api(page, "GET", `${flow}/runs/${id}/status/`)))) };
}

/**
 * Holds the requests to `url`: the module took them and says nothing. `letThrough` lets the requests made after it go on
 * as they would; the held ones stay held.
 */
export async function hold(page: Page, url: string | RegExp) {
  let holding = true;
  await page.route(url, (route) => (holding ? undefined : route.fallback()));
  return { letThrough: () => void (holding = false) };
}

/** The page's own clock, past the point where a wait that has no answer says so (components/SlowWait). */
export const pastSlowWait = (page: Page) => page.clock.fastForward(15_000);
export const slowWaitSays = async (page: Page) => {
  // Said by the status region that was there from the start, and shown beside it.
  await expect(page.getByRole("status").filter({ hasText: /^Det tar längre tid än vanligt\.$/ })).toBeAttached();
  await expect(page.locator("p[aria-hidden]").filter({ hasText: /^Det tar längre tid än vanligt\.$/ })).toBeVisible();
};

/** A flow's page whose reads of the flow get no answer, for more than 15 s. */
export async function flowSlow(page: Page) {
  await page.clock.install();
  const held = await hold(page, `**/api/eneo/flows/${ids.flows.flow1}/published/`);
  await page.goto(`/flows/${ids.flows.flow1}`);
  await expect(page.getByRole("status").filter({ hasText: "Laddar flödet…" })).toBeAttached();
  await pastSlowWait(page);
  await slowWaitSays(page);
  return held;
}

/** The flow list whose reads get no answer, for more than 15 s. */
export async function flowsSlow(page: Page) {
  await page.clock.install();
  const held = await hold(page, "**/api/eneo/flows/?*");
  await page.goto("/flows");
  await expect(page.getByRole("status").filter({ hasText: "Laddar flödena…" })).toBeAttached();
  await pastSlowWait(page);
  await slowWaitSays(page);
  return held;
}

/** An earlier run opened by its address, its status reads answered by nothing, for more than 15 s. */
export async function runOpeningSlow(page: Page) {
  await page.clock.install();
  const held = await hold(page, `**/runs/${ids.runs.done}/status/**`);
  await run(page, ids.runs.done);
  await expect(page.getByRole("status").filter({ hasText: "Hämtar körningen…" })).toBeAttached();
  await pastSlowWait(page);
  await slowWaitSays(page);
  return held;
}

/**
 * A run that is shown going on, whose status then cannot be read: the page says it tries again, and then that it takes
 * long. `mend` lets the reads through again.
 */
export async function runReconnecting(page: Page) {
  declare(page, [{ console: /status of 503.*\/status\// }]);
  await page.clock.install({ time: new Date("2026-09-24T09:00:00Z") });
  let failing = false;
  await page.route(`**/runs/${ids.runs.running}/status/**`, (route) =>
    failing ? route.fulfill({ status: 503, json: { code: "internal_error" } }) : route.fallback(),
  );
  await run(page, ids.runs.running);
  await heading(page, "Dokumentet skapas");
  failing = true;
  // The next poll is two seconds on, and fails.
  await page.clock.fastForward(2_000);
  // Said by the status region that was there from the start, and shown beside it.
  await expect(page.getByRole("status").filter({ hasText: "Försöker igen. Körningen fortsätter i Eneo." })).toBeAttached();
  await expect(page.locator("p[aria-hidden]").filter({ hasText: "Försöker igen. Körningen fortsätter i Eneo." })).toBeVisible();
  await pastSlowWait(page);
  await slowWaitSays(page);
  return { mend: () => void (failing = false) };
}

/**
 * A finished run whose result is blank, its audio in Eneo so that a new run can use it (the stub's runs say neither;
 * its steps do not name the file that went in).
 */
export async function emptyResult(page: Page) {
  await page.route(`**/runs/${ids.runs.plain}/`, async (route) => {
    const body = await (await route.fetch()).json();
    return route.fulfill({ json: { ...body, result: { kind: "inline_text", text: "" } } });
  });
  await page.route(`**/runs/${ids.runs.plain}/steps/`, async (route) => {
    const steps: object[] = await (await route.fetch()).json();
    return route.fulfill({ json: steps.map((step) => ({ ...step, runtime_input_file_ids: [ids.files.audioA] })) });
  });
  await run(page, ids.runs.plain);
  await heading(page, "Resultatet är tomt");
}

/** The finished run with its transcript loaded. */
export async function result(page: Page) {
  await run(page, ids.runs.done);
  await heading(page, "Dokumentet är klart");
  // Below a laptop's width the transcript waits in its tab.
  await expect(page.getByRole("button", { name: /^Spela från/, includeHidden: true }).first()).toBeAttached();
}

/**
 * The long run's transcript on screen, every passage in the page: a meeting of about two hours, whose passage `i` is
 * Talare `i % 3 + 1`'s and starts at 3.6 s × `i` (the stub's `long`). Below a laptop's width it waits in its tab.
 */
export async function longTranscript(page: Page, info: TestInfo) {
  await run(page, ids.runs.long);
  await heading(page, "Dokumentet är klart");
  if (!isLaptop(info)) await page.getByRole("tab", { name: "Transkribering" }).click();
  await expect(page.locator("[data-turn-index]")).toHaveCount(2_000, { timeout: 30_000 });
}

/** Where the browser skips a long transcript's passages a group at a time, and finds, focuses and shows them its own way. */
export const GROUP_ENGINES = ["laptop-1440-light", "phone-390-light", "laptop-1440-firefox", "phone-390-webkit"];

/** Shows one speaker's passages, or everyone's ("Alla"): chips from 640 px, on a phone the list in the speakers' row. */
export const chooseSpeaker = (page: Page, info: TestInfo, speaker: string) =>
  info.project.use.viewport!.width < 640
    ? pick(page.getByRole("combobox", { name: "Talare" }), speaker === "Alla" ? "Alla talare" : speaker)
    : page.getByRole("button", { name: speaker, exact: true }).click();

/** A text result whose full content is in a file, with its preview on the page. */
export async function fileBackedText(page: Page) {
  await run(page, ids.runs.fileText);
  await heading(page, "Texten är klar");
  await expect(page.getByRole("link", { name: /^Ladda ner textfilen, Resultat\.txt$/ })).toBeVisible();
}

/**
 * The speaker-review editor (docs/eneo-integration.md, "Granskning och talarmappning"): the development page's
 * fixtures, the "bulk" case with its test audio. The setting that shows the editor in a run is off by default, so no
 * run reaches it; this page does.
 */
export async function reviewEditor(page: Page, testCase = "bulk") {
  await page.goto("/dev/speaker-review");
  await pick(page.getByRole("combobox", { name: "Testfall" }), testCase);
  await page.getByRole("checkbox", { name: "Tillgängligt testljud" }).check();
  await expect(page.getByRole("textbox", { name: "Transkribering, markera ord för att redigera" })).toBeVisible();
}

/**
 * The text at the top of the screen. A tall page scanned from its top has the docked player over whatever lies in the
 * screen's last 70 px, and a time button half under it is a target "partly obscured" that no one meets by scrolling.
 */
const readingTheText = (page: Page) => page.locator("[data-turn-index]").first().evaluate((turn) => turn.scrollIntoView({ block: "start" }));

/** Chooses `option` in one of the design system's selectors. */
export async function pick(field: Locator, option: string) {
  await field.click();
  await field.page().getByRole("option", { name: option, exact: true }).click();
}

export interface State {
  name: string;
  go: (page: Page, info: TestInfo) => Promise<void>;
  /** Only where the state exists, e.g. the PDF dialog is a new tab on a phone, the upload-only setup where the browser cannot record. */
  only?: (info: TestInfo) => boolean;
  /**
   * The console errors and failed requests the state is meant to cause (the 503 of the flow list's error, an aborted
   * request). On the gate's real target the sentinel fails a test for any it was not told about, and for a declared one
   * that did not happen.
   */
  expects?: Expectation[];
}

/**
 * The states that do not run on the gate's real target, each with its reason. A state runs there unless it is listed; none
 * is listed to make a run pass.
 */
export const REAL_SKIP: Record<string, string> = {};

/** Every screen and state the gate visits. */
export const STATES: State[] = [
  // The design system's parts on one page (routes/dev/FoundationCheck).
  { name: "foundation", go: (page) => foundation(page) },
  {
    name: "foundation-dialog",
    go: async (page) => {
      await foundation(page);
      await page.getByRole("button", { name: "Primär" }).click();
      await expect(page.getByRole("alertdialog", { name: "Du behöver logga in igen" })).toBeVisible();
    },
  },
  {
    name: "foundation-alert",
    go: async (page) => {
      await foundation(page);
      await page.getByRole("button", { name: "Liten" }).click();
      await expect(page.getByRole("alertdialog", { name: "Lämna sidan?" })).toBeVisible();
    },
  },
  {
    name: "foundation-menu",
    go: async (page) => {
      await foundation(page);
      await page.getByRole("button", { name: "Konto" }).click();
      await expect(page.getByRole("menu")).toBeVisible();
    },
  },
  {
    name: "foundation-selector",
    go: async (page) => {
      await foundation(page);
      await page.getByRole("combobox", { name: "Talare" }).click();
      await expect(page.getByRole("option", { name: "Erik Lund" })).toBeVisible();
    },
  },
  { name: "signin-sso", go: (page) => signIn(page) },
  {
    name: "signin-after-logout",
    go: async (page) => {
      await flows(page);
      await page.route("**/api/auth/status", (route) => route.fulfill({ json: { authenticated: false, user: null } }));
      await page.getByRole("button", { name: /^Öppna konto för/ }).click();
      await page.getByRole("menuitem", { name: "Logga ut", exact: true }).click();
      await heading(page, "Du är utloggad");
    },
  },
  {
    name: "signin-error",
    go: async (page) => {
      await signIn(page, "?auth_error=1");
      await expect(page.getByRole("alert").filter({ hasText: "Inloggningen kunde inte" })).toBeVisible();
    },
  },
  {
    name: "signin-unreachable",
    expects: [{ console: /net::ERR_FAILED.*\/api\/auth\/status/ }, { requestFailed: /GET .*\/api\/auth\/status: net::ERR_FAILED/ }],
    go: async (page) => {
      await page.route("**/api/auth/status", (route) => route.abort());
      await page.goto("/");
      await expect(page.getByRole("alert").filter({ hasText: "Tal till text svarar inte just nu" })).toBeVisible();
      await expect(page.getByRole("button", { name: "Försök igen" })).toBeVisible();
    },
  },
  {
    // A page behind AuthGate whose first status read fails keeps its address: a link into a run is still there when the
    // module is back.
    name: "flows-unreachable",
    expects: [{ console: /net::ERR_FAILED.*\/api\/auth\/status/ }, { requestFailed: /GET .*\/api\/auth\/status: net::ERR_FAILED/ }],
    go: async (page) => {
      await page.route("**/api/auth/status", (route) => route.abort());
      await page.goto("/flows");
      await expect(page.getByRole("alert").filter({ hasText: "Tal till text svarar inte just nu" })).toBeVisible();
      await expect(page.getByRole("button", { name: "Försök igen" })).toBeVisible();
      await expect(page).toHaveURL(/\/flows$/);
    },
  },
  // An address that is no page of the module.
  { name: "not-found", go: async (page) => (await page.goto("/finns-inte"), heading(page, "Sidan finns inte.")) },
  // The sign-in page and a signed-in page while the session is still being asked for.
  { name: "signin-loading", go: (page) => loading(page, "/") },
  { name: "page-loading", go: (page) => loading(page, "/flows") },
  ...(["signin", "page"] as const).map((kind) => ({
    name: `${kind}-loading-slow`,
    go: async (page: Page) => {
      await page.clock.install();
      await loading(page, kind === "signin" ? "/" : "/flows");
      await pastSlowWait(page);
    },
  })),
  { name: "flow-list", go: flows },
  { name: "session-warning", go: sessionWarning },
  {
    name: "signed-in-again",
    go: async (page, info) => {
      // The page closes its window, as the login window it is made for. Firefox lets a script close a window whose history
      // holds this page alone (HTML's rule for a window no script opened), so there the page comes second and stays to
      // be measured. Elsewhere it is reached by its address alone, as still.spec.ts needs.
      if (info.project.use.browserName === "firefox") await page.goto("/flows");
      await page.goto("/inloggad");
      await heading(page, "Du är inloggad igen");
    },
  },
  {
    // A login window whose sign-in failed: it stays, and says so.
    name: "signed-in-again-failed",
    go: async (page) => {
      await page.goto("/inloggad?auth_error=invalid_state");
      await heading(page, "Inloggningen kunde inte slutföras");
    },
  },
  {
    name: "flow-list-error",
    expects: [{ console: /status of 503.*\/api\/eneo\/flows\// }],
    go: async (page) => {
      await page.route("**/api/eneo/flows/?*", (route) => route.fulfill({ status: 503, json: { code: "internal_error" } }));
      await page.goto("/flows");
      await expect(page.getByRole("alert")).toBeVisible();
    },
  },
  {
    name: "account-menu",
    go: async (page) => {
      await flows(page);
      await page.getByRole("button", { name: /^Öppna konto för/ }).click();
      await expect(page.getByRole("menu")).toBeVisible();
    },
  },
  {
    name: "account-menu-logout-failed",
    expects: [{ console: /status of 500.*\/api\/auth\/logout/ }],
    go: async (page) => {
      await flows(page);
      await page.route("**/api/auth/logout", (route) => route.fulfill({ status: 500, json: { code: "internal_error" } }));
      await page.getByRole("button", { name: /^Öppna konto för/ }).click();
      await page.getByRole("menuitem", { name: "Logga ut", exact: true }).click();
      await expect(page.getByRole("menuitem", { name: "Det gick inte att logga ut. Försök igen." })).toBeVisible();
    },
  },
  {
    // A long name and a long address, every word of a Swedish compound whole: the menu wraps them, and Logga ut, the
    // last row, is still in view inside the menu with nothing to scroll to (the identity may end in an ellipsis).
    name: "account-menu-long-name",
    go: async (page) => {
      await page.route("**/api/auth/status", (route) =>
        route.fulfill({
          json: {
            authenticated: true,
            user: {
              id: "user-1",
              email: "gunnar.bostadsforvaltningsnamndsordforande.langefternamnsson@sundsvallskommunsstjansteorganisation.se",
              username: "Gunnar Bostadsförvaltningsnämndsordförande Långefternamnsson-Östergren",
            },
          },
        }),
      );
      await flows(page);
      await page.getByRole("button", { name: /^Öppna konto för/ }).click();
      const menu = page.getByRole("menu");
      await expect(menu).toBeVisible();
      await expect
        .poll(() =>
          menu.evaluate((element) => {
            const row = [...element.querySelectorAll('[role="menuitem"]')].find((item) => item.textContent?.includes("Logga ut"))!.getBoundingClientRect();
            const box = element.getBoundingClientRect();
            return {
              scrolls: element.scrollHeight > element.clientHeight + 1,
              insideMenu: row.top >= box.top - 0.5 && row.bottom <= box.bottom + 0.5,
              inView: row.top >= 0 && row.bottom <= window.innerHeight,
            };
          }),
        )
        .toEqual({ scrolls: false, insideMenu: true, inView: true });
    },
  },
  // Version at the end of the flow list, opened: a release; a build no release names (a deployment of `latest` or of a
  // commit's tag); a build with nothing known (a checkout's own).
  { name: "version", go: (page) => version(page, { release: "v0.1.0", revision: REVISION, build_date: "2026-10-08T08:04:12Z" }) },
  { name: "version-commit-only", go: (page) => version(page, { release: null, revision: REVISION, build_date: "2026-10-08T08:04:12Z" }) },
  { name: "version-nothing-known", go: (page) => version(page, { release: null, revision: null, build_date: null }) },
  { name: "unsent-recordings", go: leaveRecording },
  {
    // A flow's name longer than a phone's line wraps in the card; the recording's date and time and its length stay whole.
    name: "unsent-recordings-long-flow-name",
    go: async (page) => {
      // The list first, whole: a reload while its code and its flows are still on their way cancels them, and WebKit
      // reports each cancel as an error of the page it leaves.
      await flows(page);
      await keptRecording(page, 1_000, "stopped", "Nämndmöte till strukturerat protokoll med beslut, reservationer och bilagor");
      await page.reload();
      await expect(page.getByRole("heading", { name: "En inspelning har inte skickats" })).toBeVisible();
    },
  },
  {
    name: "unsent-recording-delete-question",
    go: async (page) => {
      await leaveRecording(page);
      await page.getByRole("button", { name: "Ta bort" }).click();
      await expect(page.getByRole("button", { name: "Avbryt" })).toBeFocused();
    },
  },
  {
    name: "setup",
    go: async (page) => {
      await setup(page);
      await expect(page.getByRole("heading", { name: "Tidigare körningar" })).toBeVisible();
    },
  },
  {
    // Where the browser cannot record (`records`): the upload alone, and the sentence that says why. The state exists only
    // there. A browser that should record and shows this page fails the states that record instead.
    name: "setup-upload-only",
    only: (info) => !records(info),
    go: async (page) => {
      await setup(page);
      await expect(page.getByText("Inspelning fungerar inte här. Öppna sidan via en säker adress (https) i en uppdaterad webbläsare, eller ladda upp en fil i stället.")).toBeVisible();
      await expect(page.getByRole("radio"), "no choice of ways in").toHaveCount(0);
      await expect(page.getByRole("button", { name: "Välj ljudfil" })).toBeVisible();
    },
  },
  {
    name: "setup-participants",
    go: async (page) => {
      await setup(page);
      await chooseMode(page, "Strömma");
      await addParticipants(page, ["Anna Berg", "Erik Lund"]);
    },
  },
  {
    name: "setup-multiple-choice",
    go: async (page) => {
      await askForChoices(page);
      await setup(page);
      await page.getByRole("checkbox", { name: "Kommunikation" }).check();
    },
  },
  {
    // More options than the list shows at once: it scrolls in its place, and the form goes on under it.
    name: "setup-multiple-choice-long",
    go: async (page) => {
      await askForChoices(page, Array.from({ length: 24 }, (_, index) => `Livsområde ${index + 1}`));
      await setup(page);
      await page.getByRole("checkbox", { name: "Livsområde 1", exact: true }).check();
    },
  },
  {
    // Names longer than a phone's line beside names of two letters: each chip keeps to the field's column, its remove
    // button in reach.
    name: "setup-participants-long",
    go: async (page) => {
      await setup(page);
      await chooseMode(page, "Strömma");
      await addParticipants(page, [
        "Anna-Karin Bostadsförvaltningsnämndsordförande-Östergren",
        "Li",
        "Maria Magdalena Christina Andersson-Svensson",
        "Åsa",
        "Karl-Johan von Sydow af Ekenstierna",
        "Erik Lund",
      ]);
    },
  },
  {
    name: "setup-microphone-check",
    go: async (page) => {
      await setup(page);
      await chooseMode(page, "Spela in");
      await page.getByRole("button", { name: "Testa mikrofonen" }).click();
      await expect(page.getByRole("button", { name: "Sluta testa" })).toBeVisible();
    },
  },
  // The browser refuses the microphone when Starta inspelning asks for it: blocked for the page, no device, or held by
  // another app. Each says why and what to do above the setup, which stays as it was.
  ...([
    ["setup-microphone-blocked", "NotAllowedError", "Mikrofonen är blockerad."],
    ["setup-microphone-missing", "NotFoundError", "Ingen mikrofon hittades."],
    ["setup-microphone-in-use", "NotReadableError", "Mikrofonen kunde inte startas."],
  ] as const).map(([name, refusal, title]) => ({
    name,
    go: async (page: Page) => {
      await page.addInitScript((error) => {
        if (typeof MediaDevices === "undefined") return;
        MediaDevices.prototype.getUserMedia = () => Promise.reject(new DOMException("The microphone could not be used", error));
      }, refusal);
      await setup(page);
      await chooseMode(page, "Spela in");
      await page.getByRole("button", { name: "Starta inspelning" }).click();
      await expect(page.getByRole("alert").filter({ hasText: title })).toBeVisible();
    },
  })),
  {
    name: "setup-count-from-names",
    go: async (page) => {
      await setup(page);
      await chooseMode(page, "Spela in");
      await addParticipants(page, ["Anna Berg", "Erik Lund"]);
      await page.getByRole("switch", { name: "Märk upp talare" }).click();
      // Deltagare is the contract's participants field: the count follows the names.
      await expect(page.getByRole("textbox", { name: /^Antal talare/ })).toHaveValue("2");
    },
  },
  {
    name: "setup-count-invalid",
    go: async (page) => {
      await setup(page);
      await chooseMode(page, "Spela in");
      await page.getByRole("switch", { name: "Märk upp talare" }).click();
      await page.getByRole("textbox", { name: /^Antal talare/ }).fill("e");
      await page.getByRole("button", { name: "Starta inspelning" }).click();
      // The sentence is also in a live region of the design system, outside the page's main region.
      await expect(page.getByRole("main").getByText("Skriv ett heltal från 1 till 20, eller lämna fältet tomt.")).toBeVisible();
    },
  },
  {
    name: "upload-chosen-file",
    go: async (page) => {
      await setup(page);
      await chooseFile(page);
    },
  },
  {
    name: "setup-required-detail",
    go: async (page) => {
      await setup(page, ids.flows.flow3);
      await chooseFile(page);
      await page.getByRole("button", { name: "Skapa dokument" }).click();
      // The sentence is also in a live region of the design system, outside the page's main region.
      await expect(page.getByRole("main").getByText("Fyll i det här för att skapa dokumentet.")).toBeVisible();
    },
  },
  {
    // A flow without audio whose two steps each take documents: a field for each, under the author's name and help text.
    name: "setup-upload-fields",
    go: (page) => uploadFields(page),
  },
  {
    name: "setup-upload-fields-chosen",
    go: async (page) => {
      await uploadFields(page);
      await chooseDocuments(page, "underlag", ["utredning-2026-09-24.pdf", "samtal-med-skolan.pdf"]);
      await chooseDocuments(page, "asi", ["asi-intervju.pdf"]);
    },
  },
  {
    // A document step before the audio step, which requires files: found empty when the document is asked for.
    name: "setup-upload-field-missing",
    go: async (page) => {
      await setup(page, ids.flows.flow7);
      await chooseFile(page);
      await page.getByRole("button", { name: "Skapa dokument" }).click();
      // The sentence is also in a live region of the design system, outside the page's main region.
      await expect(page.getByRole("main").getByText("Lägg till minst en fil för att skapa dokumentet.")).toBeVisible();
    },
  },
  {
    // A field whose step takes three files, given four: three are kept, and the field says how many were left out.
    name: "setup-upload-field-full",
    go: async (page) => {
      await setup(page, ids.flows.flow7);
      await page
        .locator(`input[data-upload-field="${ids.steps.bilagor}"]`)
        .setInputFiles(
          ["kallelse.pdf", "dagordning.pdf", "budget-2027.pdf", "tjansteskrivelse.pdf"].map((name) => ({ name, mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4\n%%EOF\n") })),
        );
      await expect(page.getByRole("button", { name: "Ta bort budget-2027.pdf" })).toBeVisible();
      await expect(page.getByRole("main").getByText("Fältet tar högst 3 filer. En fil lades inte till.")).toBeVisible();
    },
  },
  {
    name: "setup-own-count-invalid",
    go: async (page) => {
      await setup(page, ids.flows.flow3);
      await chooseFile(page);
      await page.getByRole("textbox", { name: "Ärende" }).fill("Samråd om detaljplan");
      await page.getByRole("textbox", { name: "Antal talare" }).fill("2,5");
      await page.getByRole("button", { name: "Skapa dokument" }).click();
      // The sentence is also in a live region of the design system, outside the page's main region.
      await expect(page.getByRole("main").getByText("Skriv ett heltal från 1, eller lämna fältet tomt.")).toBeVisible();
    },
  },
  {
    // A flow that asks a date: the calendar is its own chunk, loaded when the field is first shown, and here opened. A finger
    // gets the browser's own date field instead, which is not the page's to open.
    name: "setup-date",
    go: async (page) => {
      await setup(page, ids.flows.flow5);
      if (await page.evaluate(() => matchMedia("(pointer: coarse)").matches)) {
        await expect(page.getByLabel("Mötesdatum")).toBeVisible();
        return;
      }
      await page.getByRole("button", { name: "Öppna kalender" }).click();
      await expect(page.getByRole("dialog", { name: "Välj datum" })).toBeVisible();
    },
  },
  {
    // A flow that requires speaker labels Eneo cannot make now: the reason stands in place of every way in.
    name: "setup-speakers-blocked",
    go: async (page) => {
      await speakerLabelsUnavailable(page);
      await page.goto(`/flows/${ids.flows.flow2}`);
      await heading(page, "Flödet kan inte användas just nu.");
    },
  },
  {
    // A run of the flow waits for this person's review: first among the setup's latest runs, with its Granska.
    name: "setup-review-waiting",
    go: async (page) => {
      await page.goto(`/flows/${ids.flows.flow2}`);
      await setupShown(page);
      await expect(page.getByRole("button", { name: /^Granska, körningen / }).first()).toBeVisible();
    },
  },
  {
    // A flow that only offers them: a line in the switch's place, and every way in as usual.
    name: "setup-speakers-unlabelled",
    go: async (page) => {
      await speakerLabelsUnavailable(page);
      await setup(page);
      await expect(page.getByText("Talare kan inte märkas upp just nu.")).toBeVisible();
    },
  },
  {
    name: "setup-republished",
    expects: [{ console: /status of 409.*\/runs\// }],
    go: async (page) => {
      await setup(page, ids.flows.flow3);
      await chooseFile(page);
      await page.getByRole("textbox", { name: "Ärende" }).fill("Samråd om detaljplan");
      await page.getByRole("button", { name: "Skapa dokument" }).click();
      const alert = page.getByRole("alert").filter({ hasText: "Flödet har uppdaterats" });
      await expect(alert).toBeVisible();
      // The answer to the docked button is brought into view, above the dock.
      await expect(alert).toBeInViewport();
      const dock = page.locator("[data-docked-action]");
      if (await dock.isVisible()) {
        await expect
          .poll(async () => (await alert.boundingBox())!.y + (await alert.boundingBox())!.height <= (await dock.boundingBox())!.y)
          .toBe(true);
      }
    },
  },
  {
    name: "recording",
    go: async (page) => {
      await setup(page);
      await addParticipants(page, ["Anna Berg"]);
      await record(page, "Spela in");
    },
  },
  {
    name: "recording-paused",
    go: async (page) => {
      await setup(page);
      await record(page, "Spela in");
      await page.getByRole("button", { name: "Pausa" }).click();
      await expect(page.getByRole("button", { name: "Fortsätt" })).toBeVisible();
    },
  },
  {
    name: "recording-details-open",
    only: (info) => !isLaptop(info),
    go: async (page) => {
      await setup(page);
      await addParticipants(page, ["Anna Berg", "Erik Lund"]);
      await record(page, "Spela in");
      await page.getByRole("button", { name: /^Uppgifter, Deltagare: Anna Berg/ }).click();
      await expect(page.getByRole("button", { name: "Ta bort Erik Lund" })).toBeVisible();
    },
  },
  {
    name: "stromma",
    go: async (page) => {
      await setup(page);
      await record(page, "Strömma");
      // The stub's first word, not the placeholder: live text has arrived.
      await expect(page.getByRole("log", { name: "Preliminär text" })).toContainText("Välkomna", { timeout: 15_000 });
    },
  },
  {
    // Strömma shown to a room (a projector, a screen on the wall): the recording's section alone on the whole screen. From a
    // tablet's width: a phone is not offered it.
    name: "stromma-room",
    only: (info) => (info.project.use.viewport?.width ?? 0) >= 768,
    go: async (page) => {
      await setup(page);
      await record(page, "Strömma");
      await expect(page.getByRole("log", { name: "Preliminär text" })).toContainText("Välkomna", { timeout: 15_000 });
      await page.getByRole("button", { name: "Visa i helskärm" }).click();
      await expect.poll(() => page.evaluate(() => document.fullscreenElement !== null)).toBe(true);
      await expect(page.getByRole("heading", { name: "Preliminär text, kan innehålla fel" })).toBeVisible();
    },
  },
  {
    name: "leave-dialog",
    go: async (page) => {
      await setup(page);
      await record(page, "Spela in");
      await backLink(page).click();
      await expect(page.getByRole("alertdialog", { name: "Lämna sidan?" })).toBeVisible();
    },
  },
  {
    name: "corrections-leave-dialog",
    expects: [{ console: /net::ERR_FAILED.*\/transcript-corrections/ }, { requestFailed: /PATCH .*\/transcript-corrections.*: net::ERR_FAILED/ }],
    go: async (page) => {
      await unsavedCorrections(page);
      await backLink(page).click();
      await expect(page.getByRole("alertdialog", { name: "Lämna sidan?" })).toBeVisible();
    },
  },
  {
    name: "result-corrections-leave-dialog",
    expects: [{ console: /net::ERR_FAILED.*\/transcript-corrections/ }, { requestFailed: /PATCH .*\/transcript-corrections.*: net::ERR_FAILED/ }],
    go: async (page) => {
      await unsavedCorrections(page, "result");
      await startOver(page);
      await expect(page.getByRole("alertdialog", { name: "Lämna sidan?" })).toBeVisible();
    },
  },
  {
    name: "ready",
    go: async (page) => {
      await setup(page);
      await record(page, "Spela in");
      // Well past 2 s, which the ready view calls very short.
      await page.waitForTimeout(2_000);
      await stop(page);
      await expect(page.getByRole("slider", { name: "Position" })).toBeVisible();
    },
  },
  {
    // Strömma stopped: its live text kept to read and copy until the document brings the final text, under the decision
    // on a phone.
    name: "ready-stromma",
    go: async (page) => {
      await setup(page);
      await record(page, "Strömma");
      // Well past 2 s, which the ready view calls very short (its actions then swap places): the live text can come sooner.
      await page.waitForTimeout(2_000);
      await expect(page.getByRole("log", { name: "Preliminär text" })).toContainText("Välkomna", { timeout: 15_000 });
      await stop(page);
      await expect(page.getByRole("region", { name: "Preliminär text" })).toContainText("Välkomna");
    },
  },
  {
    name: "ready-delete-dialog",
    go: async (page) => {
      await setup(page);
      await record(page, "Spela in");
      await stop(page);
      await page.getByRole("button", { name: "Ta bort" }).click();
      await expect(page.getByRole("alertdialog", { name: "Ta bort inspelningen från enheten?" })).toBeVisible();
    },
  },
  {
    name: "unsent-on-setup",
    go: async (page) => {
      await leaveRecording(page);
      await setup(page);
      await expect(page.getByRole("heading", { name: "En inspelning har inte skickats" })).toBeVisible();
    },
  },
  { name: "sending", go: sending },
  {
    name: "time-left-15",
    go: async (page) => {
      await limitAudio(page, 12 * 60, 1);
      await recordingSays(page, /^Mindre än 15 minuter kvar till flödets maxlängd\./);
    },
  },
  {
    name: "time-left-5",
    go: async (page) => {
      await limitAudio(page, 4 * 60, 1);
      await recordingSays(page, /^Mindre än 5 minuter kvar till flödets maxlängd\./);
    },
  },
  {
    name: "too-long-for-one-file",
    go: async (page) => {
      // A page the browser held still past the handover (a laptop lid): its part runs past Eneo's time per file.
      await page.clock.install();
      await limitAudio(page, 60, 5);
      await setup(page);
      await record(page, "Spela in");
      // The recorder hands its audio over in real time, a chunk every 2 s: some audio first, then the lid.
      await page.waitForTimeout(3_000);
      await page.clock.fastForward("02:00");
      // The new part's first chunk, so the recording has its two files on every machine: a part stopped the moment it
      // began may have handed over nothing, and be no file.
      await page.waitForTimeout(2_500);
      await stop(page);
      await page.getByRole("button", { name: "Skapa dokument" }).click();
      await expect(page.getByText(/Inspelningen är för lång för en fil/)).toBeVisible();
    },
  },
  {
    name: "silent-microphone",
    go: async (page) => {
      await page.addInitScript(mutedMicrophone);
      await recordingSays(page, "Vi hör inget från mikrofonen.");
    },
  },
  {
    name: "disk-full",
    go: async (page) => {
      await page.addInitScript(() => {
        const put = IDBObjectStore.prototype.put;
        IDBObjectStore.prototype.put = function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore["put"]>) {
          if ((window as unknown as { diskFull?: boolean }).diskFull) throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
          return put.apply(this, args);
        };
      });
      await recordingSays(page, /^Enheten är full\./, () =>
        page.evaluate(() => ((window as unknown as { diskFull?: boolean }).diskFull = true)),
      );
    },
  },
  {
    name: "stop-question",
    go: async (page) => {
      // A flow of one file: a stop cannot be taken back with Fortsätt spela in, so Stoppa asks first.
      await limitAudio(page, 60 * 60, 1);
      await setup(page);
      await record(page, "Spela in");
      await page.getByRole("toolbar", { name: "Inspelningen" }).getByRole("button", { name: "Stoppa" }).click();
      await expect(page.getByRole("alertdialog", { name: "Stoppa inspelningen?" })).toBeVisible();
    },
  },
  {
    name: "microphone-muted",
    go: async (page) => {
      // No engine's fake microphone can be muted: the track says it is and tells those who listen for it, as a headset's
      // route change does. The recording goes on, and the bar says so. The listeners are kept and told directly, since
      // Firefox does not hand an event that a script made to a listener a track got through addEventListener.
      await page.addInitScript(() => {
        const listening = new Map<MediaStreamTrack, EventListener[]>();
        const add = MediaStreamTrack.prototype.addEventListener;
        MediaStreamTrack.prototype.addEventListener = function (this: MediaStreamTrack, ...args: Parameters<typeof add>) {
          const [type, listener] = args;
          if (type === "mute" && typeof listener === "function") listening.set(this, [...(listening.get(this) ?? []), listener]);
          return add.apply(this, args);
        };
        (window as unknown as { muteMicrophone(): void }).muteMicrophone = () => {
          for (const [track, listeners] of listening) {
            Object.defineProperty(track, "muted", { configurable: true, get: () => true });
            for (const listener of listeners) listener.call(track, new Event("mute"));
          }
        };
      });
      await recordingSays(page, "Mikrofonen är tillfälligt borta.", () => page.evaluate(() => (window as unknown as { muteMicrophone(): void }).muteMicrophone()));
    },
  },
  {
    name: "signed-out",
    go: async (page) => {
      await setup(page);
      await endLogin(page);
    },
  },
  {
    name: "signed-out-recording",
    go: async (page) => {
      await setup(page);
      await record(page, "Spela in");
      await endLogin(page);
      // A recording's Pausa and Stoppa need no login: they stay in reach in the sign-in dialog.
      await expect(page.getByRole("alertdialog").getByRole("button", { name: "Pausa" })).toBeVisible();
    },
  },
  {
    name: "signed-out-leave",
    go: async (page) => {
      await setupFromList(page);
      await record(page, "Spela in");
      await endLogin(page);
      await page.goBack();
      await expect(page.getByRole("alertdialog", { name: "Lämna sidan?" })).toBeVisible();
    },
  },
  {
    name: "run-progress",
    go: async (page) => {
      await run(page, ids.runs.running);
      await heading(page, "Dokumentet skapas");
      await expect(page.getByRole("status").filter({ hasText: "Skriv rapporten" })).toBeVisible();
    },
  },
  {
    // Streamed audio whose live text the run decided not to use, said while the transcription model transcribes it: the
    // graph carries the reason, and the step results read then name the model.
    name: "run-progress-live-fallback",
    go: async (page) => {
      await page.route(new RegExp(`/graph/\\?run_id=${ids.runs.running}`), async (route) => {
        const response = await route.fetch();
        const graph = await response.json();
        graph.nodes[0] = { ...graph.nodes[0], run_status: "running", live_fallback_reason: "not_received" };
        graph.nodes[1] = { ...graph.nodes[1], run_status: null };
        await route.fulfill({ response, json: graph });
      });
      const transcribing = { id: ids.results.transcribe, step_id: ids.steps.audio, step_order: 1, status: "running" };
      await page.route(new RegExp(`/runs/${ids.runs.running}/steps/?$`), (route) =>
        route.fulfill({ json: [{ ...transcribing, live_fallback_reason: "not_received", transcript_origin: null, transcript_model_name: "KB Whisper" }] }),
      );
      await run(page, ids.runs.running);
      await heading(page, "Dokumentet skapas");
      await expect(page.getByRole("note").filter({ hasText: "Livetexten kunde inte användas" })).toBeVisible();
    },
  },
  { name: "flow-slow", go: async (page) => void (await flowSlow(page)) },
  { name: "flows-slow", go: async (page) => void (await flowsSlow(page)) },
  { name: "run-opening-slow", go: async (page) => void (await runOpeningSlow(page)) },
  {
    name: "run-reconnecting",
    go: async (page) => void (await runReconnecting(page)),
  },
  {
    name: "run-started",
    go: async (page) => {
      await setup(page);
      await chooseFile(page);
      await page.getByRole("button", { name: "Skapa dokument" }).click();
      await heading(page, "Dokumentet skapas");
    },
  },
  { name: "result", go: result },
  {
    // A report with a table: the Markdown component draws it, its header row and its cells.
    name: "result-table",
    go: async (page) => {
      await run(page, ids.runs.table);
      await heading(page, "Dokumentet är klart");
      await expect(page.getByRole("table")).toBeVisible();
      await expect(page.getByRole("columnheader", { name: "Ärende" })).toBeVisible();
    },
  },
  { name: "result-empty", go: emptyResult },
  {
    name: "result-steps-open",
    go: async (page) => {
      await result(page);
      await page.getByRole("button", { name: /^Hur resultatet togs fram/ }).click();
      await expect(page.getByText("Flödets version 3")).toBeVisible();
    },
  },
  {
    name: "result-pdf-dialog",
    // Below a laptop's width, and on a touch screen, the document's PDF opens in a new tab instead.
    only: pdfInDialog,
    go: async (page) => {
      await result(page);
      await page.getByRole("button", { name: /^Öppna Protokoll .*\.pdf$/ }).click();
      await expect(page.getByRole("dialog")).toBeVisible();
    },
  },
  {
    // The module cannot get the document's file from Eneo: said in words, never as its raw answer.
    name: "file-missing",
    expects: [{ console: /status of 404.*\/artifacts\// }],
    go: async (page) => {
      let gone = true;
      await page.route("**/artifacts/*/content*", (route) => gone
        ? route.fulfill({ status: 404, json: { detail: "File not found" } })
        : route.fallback());
      await result(page);
      await page.getByRole("link", { name: /^(Ladda ner|Öppna) PDF/ }).click();
      await expect(page.getByRole("alert").filter({ hasText: "Filen finns inte kvar hos Eneo." })).toBeVisible();
      // The page stays on its notice until asked again; its recovery controls can now prove that they recover.
      gone = false;
    },
  },
  {
    name: "result-transcript-tab",
    only: (info) => !isLaptop(info),
    go: async (page) => {
      await result(page);
      await page.getByRole("tab", { name: "Transkribering" }).click();
      await expect(page.getByRole("tab", { name: "Transkribering" })).toHaveAttribute("aria-selected", "true");
    },
  },
  {
    name: "result-word-selected",
    go: async (page, info) => {
      await result(page);
      if (!isLaptop(info)) await page.getByRole("tab", { name: "Transkribering" }).click();
      await playedFromWord(page);
    },
  },
  {
    name: "result-search-and-playhead",
    go: async (page, info) => {
      await result(page);
      if (!isLaptop(info)) await page.getByRole("tab", { name: "Transkribering" }).click();
      await playedFromWord(page);
      await page.getByRole("textbox", { name: "Sök i transkriberingen" }).fill("höjs");
      await expect(page.locator('[data-hit="current"]')).toContainText("höjs");
    },
  },
  {
    name: "result-correction-open",
    go: async (page, info) => {
      await result(page);
      if (!isLaptop(info)) await page.getByRole("tab", { name: "Transkribering" }).click();
      await page.getByRole("button", { name: "Rätta repliken från 0:03" }).first().click();
      await expect(page.getByRole("textbox", { name: /Rätta repliken/ })).toBeVisible();
    },
  },
  {
    name: "result-docked-player",
    only: (info) => !isLaptop(info),
    go: async (page) => {
      await result(page);
      await page.getByRole("tab", { name: "Transkribering" }).click();
      await page.getByRole("button", { name: "Spela upp", exact: true }).first().click();
      await page.getByRole("tab", { name: "Dokument" }).click();
      await expect(page.getByRole("button", { name: "Pausa uppspelningen" })).toBeVisible();
    },
  },
  {
    name: "result-regenerate",
    go: async (page) => {
      await run(page, ids.runs.corrected);
      await expect(page.getByText("Dokumentet skapades före dina ändringar")).toBeVisible();
    },
  },
  {
    // "Ändra talare" on a finished run's passage: the picker's rows and its way to rename the passage's speaker.
    name: "result-change-speaker",
    go: async (page, info) => {
      await result(page);
      if (!isLaptop(info)) await page.getByRole("tab", { name: "Transkribering" }).click();
      await page.getByRole("button", { name: "Talare 1, ändra talare" }).first().click();
      await expect(page.getByRole("dialog", { name: "Ändra talare" }).getByRole("button", { name: "Byt namn på Talare 1" })).toBeVisible();
    },
  },
  {
    // "Namnge talare" after the run, from the transcript's speakers' row: the naming dialog without the review's proposals.
    name: "result-naming-dialog",
    go: async (page, info) => {
      await result(page);
      if (!isLaptop(info)) await page.getByRole("tab", { name: "Transkribering" }).click();
      await page.getByRole("button", { name: "Namnge talare" }).click();
      await expect(page.getByRole("dialog", { name: "Namnge talarna" })).toBeVisible();
    },
  },
  {
    // A finished run whose step lost what it was to read: the notice over the document, and the sentence under the step.
    name: "result-input-loss",
    go: async (page) => {
      await run(page, ids.runs.inputLoss);
      await expect(page.getByRole("note").filter({ hasText: "Klar, men kontrollera resultatet" })).toBeVisible();
      await page.getByRole("button", { name: /Hur resultatet togs fram/ }).click();
      await expect(page.getByRole("list", { name: "Flödets steg" }).getByText("hade ingen läsbar text")).toBeVisible();
    },
  },
  {
    name: "result-pdf-preview-whole",
    go: async (page) => {
      await run(page, ids.runs.pdfLong);
      await heading(page, "Dokumentet är klart");
      await page.getByRole("button", { name: "Visa hela texten" }).click();
      await expect(page.getByRole("button", { name: "Visa mindre" })).toBeVisible();
    },
  },
  {
    name: "result-file-backed-text",
    go: fileBackedText,
  },
  {
    name: "result-without-transcript",
    go: async (page) => {
      await run(page, ids.runs.plain);
      // Its result is text, so the page says so.
      await heading(page, "Texten är klar");
    },
  },
  {
    name: "failure",
    go: async (page) => {
      await run(page, ids.runs.failed);
      await heading(page, "Dokumentet kunde inte skapas");
      await page.getByRole("button", { name: "Visa teknisk information" }).click();
    },
  },
  {
    // A run the person stopped (Avbryt körningen), as Eneo answers it: cancelled, with no error. Its way on is a new run of
    // the same audio, or back to a new recording or file.
    name: "failure-cancelled",
    go: async (page) => {
      await page.route(new RegExp(`/runs/${ids.runs.failed}/(status/)?$`), async (route) => {
        const response = await route.fetch();
        await route.fulfill({ response, json: { ...(await response.json()), status: "cancelled", error: null } });
      });
      await run(page, ids.runs.failed);
      await heading(page, "Körningen avbröts");
    },
  },
  {
    // A run that failed where an upload field's files are read (flow7), with no readable text in them: the field is named,
    // and the way on is back to the form for new files.
    name: "failure-field-unreadable",
    go: async (page) => {
      await run(page, ids.runs.fieldUnreadable, ids.flows.flow7);
      await heading(page, "Dokumentet kunde inte skapas");
      await expect(page.getByRole("main").getByText("i fältet Bilagor", { exact: false })).toBeVisible();
      await expect(page.getByRole("button", { name: "Välj nya filer" })).toBeVisible();
    },
  },
  {
    // The same step stopped by its time limit: how many of the field's files it had read, as Eneo counts them.
    name: "failure-field-stopped",
    go: async (page) => {
      await run(page, ids.runs.fieldStopped, ids.flows.flow7);
      await heading(page, "Dokumentet kunde inte skapas");
      await expect(page.getByRole("main").getByText("Steget hann läsa 2 av 3 filer", { exact: false })).toBeVisible();
    },
  },
  {
    // Streamed audio whose live text Eneo could not use: the transcription model wrote the text, and the result says why.
    name: "result-live-fallback",
    go: async (page) => {
      await liveTextNotUsed(page, ids.runs.done, { live_fallback_reason: "not_received", transcript_origin: "batch" });
      await run(page, ids.runs.done);
      await heading(page, "Dokumentet är klart");
      await expect(page.getByRole("note").filter({ hasText: "Livetexten kunde inte användas" })).toBeVisible();
    },
  },
  {
    // The same on a run whose transcription went through and whose report failed: said above the steps.
    name: "failure-live-fallback",
    go: async (page) => {
      await liveTextNotUsed(page, ids.runs.failed, { live_fallback_reason: "duration_mismatch", transcript_origin: "batch" });
      await run(page, ids.runs.failed);
      await heading(page, "Dokumentet kunde inte skapas");
      await expect(page.getByRole("note").filter({ hasText: "Livetexten kunde inte användas" })).toBeVisible();
    },
  },
  {
    name: "review",
    go: async (page) => {
      await run(page, ids.runs.review, ids.flows.flow2);
      await heading(page, "Vem är vem?");
      await expect(page.getByRole("button", { name: /^Spela från/ }).first()).toBeVisible();
    },
  },
  {
    name: "naming-dialog",
    go: async (page) => {
      await run(page, ids.runs.review, ids.flows.flow2);
      // With the transcript read, each speaker's sample can be played, so the dialog opens on the first one's button.
      await expect(page.getByRole("button", { name: /^Spela från/ }).first()).toBeVisible();
      await page.getByRole("button", { name: "Namnge talarna" }).click();
      await expect(page.getByRole("dialog", { name: "Namnge talarna" })).toBeVisible();
    },
  },
  {
    // "Ändra talare" on a passage: the popover's rows, whose touch targets the gate measures where it is open.
    name: "review-change-speaker",
    go: async (page) => {
      await run(page, ids.runs.review, ids.flows.flow2);
      await page.getByRole("button", { name: "Anna Berg, ändra talare" }).first().click();
      await expect(page.getByRole("dialog", { name: "Ändra talare" }).getByRole("heading", { name: "Ändra talare" })).toBeFocused();
    },
  },
  {
    name: "review-reject",
    go: async (page) => {
      await run(page, ids.runs.review, ids.flows.flow2);
      await page.getByRole("button", { name: "Avvisa körningen" }).click();
      await expect(page.getByRole("button", { name: "Bekräfta avvisning" })).toBeVisible();
    },
  },
  {
    name: "review-text-edit",
    go: async (page) => {
      await run(page, ids.runs.reviewText);
      await heading(page, "Sammanfattning");
      await page.getByRole("button", { name: "Redigera" }).click();
      await expect(page.getByRole("main").locator("textarea")).toBeVisible();
    },
  },
  {
    // A change in the editor: Spara ändring is there only now, and the decision says Spara och fortsätt.
    name: "review-text-changed",
    go: async (page) => {
      await run(page, ids.runs.reviewText);
      await heading(page, "Sammanfattning");
      await page.getByRole("button", { name: "Redigera" }).click();
      await page.getByRole("main").locator("textarea").fill("Kommunstyrelsen beslutade att höja budgetramen med tre procent.");
      await expect(page.getByRole("button", { name: "Spara ändring" })).toBeVisible();
    },
  },
  {
    name: "review-din-version",
    go: async (page) => {
      await run(page, ids.runs.reviewText);
      await heading(page, "Sammanfattning");
      await page.getByRole("button", { name: "Redigera" }).click();
      await page.getByRole("main").locator("textarea").fill("Kommunstyrelsen beslutade att höja budgetramen med tre procent.");
      // Someone else saves the review meanwhile: the page opens on the newer revision, and the edit waits beside it.
      await page.route("**/review-checkpoints/active**", async (route) => {
        const checkpoint = await (await route.fetch()).json();
        return route.fulfill({ json: { ...checkpoint, revision: checkpoint.revision + 1 } });
      });
      await page.reload();
      await expect(page.getByRole("button", { name: "Använd din version" })).toBeVisible();
    },
  },
  { name: "review-editor", go: (page) => reviewEditor(page) },
  {
    // A passage marked, and the field for correcting it.
    name: "review-editor-selection",
    go: async (page) => {
      await reviewEditor(page);
      await page.getByRole("button", { name: "Nästa passage som behöver talarbeslut" }).click();
      await page.getByRole("button", { name: "Rätta text", exact: true }).click();
      await expect(page.getByRole("textbox", { name: "Rätta markerad text" })).toBeFocused();
      await readingTheText(page);
    },
  },
  {
    // A passage marked, and what the text says about it.
    name: "review-editor-details",
    go: async (page) => {
      await reviewEditor(page);
      await page.getByRole("button", { name: "Nästa passage som behöver talarbeslut" }).click();
      await page.getByRole("button", { name: "Detaljer" }).click();
      await expect(page.getByText("Om markeringen")).toBeVisible();
      await readingTheText(page);
    },
  },
  {
    // The widest the editor gets: six speakers, a word with no break point, a passage chosen by its speaker's name.
    name: "review-editor-speakers",
    go: async (page) => {
      await reviewEditor(page, "accessibility");
      await page.getByRole("button", { name: /^Markera stycket: / }).first().click();
      await expect(page.getByRole("group", { name: "Markerade ord" })).toBeVisible();
      await readingTheText(page);
    },
  },
  {
    name: "review-editor-confirmed",
    go: async (page) => {
      await reviewEditor(page);
      await page.getByRole("button", { name: /^Bekräfta alla förslag/ }).click();
      await expect(page.getByRole("button", { name: "Ångra", exact: true })).toBeVisible();
      await expect(page.getByText("Inga väntande talarbeslut")).toBeVisible();
      await readingTheText(page);
    },
  },
  {
    name: "review-editor-readonly",
    go: async (page) => {
      await reviewEditor(page);
      await page.getByRole("checkbox", { name: "Skrivskyddat" }).check();
      await page.getByRole("button", { name: "Nästa passage som behöver talarbeslut" }).click();
      await expect(page.getByText("Talargranskningen är skrivskyddad.")).toBeVisible();
    },
  },
  {
    name: "flow-gone",
    expects: [{ console: /status of 404.*\/run-contract\// }, { console: /status of 404.*\/published\// }],
    go: async (page) => {
      await page.goto("/flows/flow-gone");
      await heading(page, "Flödet är inte längre tillgängligt.");
    },
  },
  {
    name: "flow-republish-required",
    expects: [{ console: /status of 409.*\/published\// }, { console: /status of 409.*\/run-contract\// }],
    go: async (page) => {
      await page.goto(`/flows/${ids.flows.flow4}`);
      await heading(page, /^Flödet (kan inte användas just nu|kunde inte laddas)\.$/);
    },
  },
];

/**
 * A deployment with an organisation of its own and a green accent. The stub serves it when STUB_BRANDING is set, so
 * these states exist only in `npm run test:a11y:branding`; they take the default states' steps. "custom": wide logos
 * for both colour modes. "name": no logo, a long name as text.
 */
const BRANDED: Record<string, string[]> = {
  custom: [
    "signin-sso",
    "flow-list",
    "account-menu",
    "setup",
    "setup-participants",
    "setup-microphone-check",
    "recording",
    "result-transcript-tab",
  ],
  name: ["signin-sso", "flow-list", "setup"],
};
for (const name of BRANDED[process.env.STUB_BRANDING ?? ""] ?? []) {
  STATES.push({ ...STATES.find((state) => state.name === name)!, name: `branding-${process.env.STUB_BRANDING}-${name}` });
}

// On the gate's real target a state that cannot be an Eneo answer is left out (REAL_SKIP), and a state tells the sentinel
// what it is meant to cause.
for (const name of Object.keys(REAL_SKIP)) {
  const at = STATES.findIndex((state) => state.name === name);
  if (at < 0) throw new Error(`REAL_SKIP names ${name}, which is no state`);
  if (REAL) STATES.splice(at, 1);
}
for (const state of STATES) {
  const { go, expects } = state;
  if (expects) state.go = async (page, info) => (declare(page, expects), go(page, info));
}
