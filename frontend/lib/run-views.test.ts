import assert from "node:assert/strict";
import test, { before } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Text } from "@astryxdesign/core/Text";

import { AuthenticatedUserContext } from "../components/AuthGate";
import { EarlierRuns } from "../components/flow/EarlierRuns";
import type { EarlierRunsSnapshot } from "./earlier-runs";

/** The signed-in person a page behind AuthGate has. */
const person = { id: "user-1", email: "anna@example.se", username: "Anna Berg" };

const listed = (runs: EarlierRunsSnapshot["runs"]): EarlierRunsSnapshot => ({ runs, hasMore: false, loading: false, failed: null });
import { ResultFiles } from "../components/flow/ResultFiles";
import { RunFailure } from "../components/flow/RunFailure";
import { preloadStepList, RunOpening, RunProgress, RunUnread } from "../components/flow/RunProgress";
import { SubmittingView, type SubmissionState } from "../components/flow/SubmittingView";
import { RunResult } from "../components/flow/RunResult";
import { StepDetails } from "../components/flow/StepDetails";
import { RunTranscriptView } from "../components/flow/RunTranscript";
import type { TranscriptContext } from "./transcript-context";
import { EMPTY_CORRECTIONS } from "./transcript-corrections";
import { listOwnRuns, type FlowGraph, type FlowRunStep, type LiveFallbackReason, type ResultDelivery } from "./api";
import { goingLiveFallbackNotice } from "./run-result";
import { inStaticRouter } from "./test-router";
import type { ResultFileView } from "./run-files";
import type { StepView } from "./run-progress";

// The run's step list is fetched when its view first draws (RunProgress): here it is there before, as on a page that sent.
before(preloadStepList);

/** Markup as the page renders it once, inside the router that its way-back link needs. */
const markup = (element: import("react").ReactElement) => renderToStaticMarkup(inStaticRouter(element));
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
// The words of every status region (a paragraph) in the markup, in order: what a screen reader is told when they change.
// A region waiting for its words is there from the start, empty; it says nothing yet.
const statuses = (html: string) =>
  [...html.matchAll(/<p[^>]*role="status"[^>]*>(.*?)<\/p>/g)].map(([, inner]) => text(inner)).filter(Boolean);

const running: StepView[] = [
  { order: 1, label: "Transkribera mötet", state: "done", transcribes: true, note: null },
  { order: 2, label: "Analysera mötesinnehållet", state: "running", transcribes: false, note: null },
  { order: 3, label: "Skapa rapport", state: "waiting", transcribes: false, note: "Här granskar du resultatet." },
];

test("the running view names the stage once in a status region and says each step's state in words", () => {
  const html = markup(
    createElement(RunProgress, { flowName: "Nämndmöte", steps: running, stage: "Analysera mötesinnehållet", onCancel: async () => undefined }),
  );

  assert.match(html, /<h1[^>]*tabindex="-1"[^>]*>Dokumentet skapas<\/h1>/);
  // A step's name is its author's, often an order ("Skriv rapporten"): heard alone it is said to the listener, so the
  // status says it as the list shows it, under way.
  assert.deepEqual(statuses(html), ["Pågår: Analysera mötesinnehållet"], "the stage, once, in the only status region");
  const words = text(html);
  // A finished step also carries the design system's own word for a screen reader, between its name and the page's.
  assert.match(words, /Transkribera mötet (?:\S+ )?Klar/);
  assert.match(words, /Analysera mötesinnehållet Pågår/);
  assert.match(words, /Skapa rapport Väntar Här granskar du resultatet\./, "a step that will stop for the person says so");
  assert.doesNotMatch(words, /I kö/);
  // The review ahead stops the run until the person answers: where to find it, and no promise that it finishes alone.
  assert.match(words, /Körningen väntar på dig när det är dags att granska\. Om du stänger sidan hittar du den bland körningarna i flödet\./);
  assert.doesNotMatch(words, /även om du stänger sidan/);
  assert.doesNotMatch(words, /Du kan stänga sidan/, "reassurance, not an instruction to close");
  assert.match(words, /Avbryt körningen/);
  // The step list is an ordered list, so a screen reader hears position and state.
  assert.match(html, /<ol[^>]*>(\s*<li)/);
});

test("a run not known to finish alone is promised only to go on, with no review in sight either", () => {
  // An older flow version or one with no graph yet: no review notes, and nothing known of reviews (finishesUnattended).
  const unknown = running.map((step) => ({ ...step, note: null }));
  const words = text(
    markup(createElement(RunProgress, { flowName: "Nämndmöte", steps: unknown, stage: "Analysera mötesinnehållet", onCancel: async () => undefined })),
  );
  assert.match(words, /Körningen fortsätter i Eneo om du stänger sidan\. Du hittar den bland körningarna i flödet\./);
  assert.doesNotMatch(words, /blir klart|väntar på dig/);
});

test("a flow that makes text says the text will be ready, as its action says Skapa text", () => {
  // No review ahead, and known to finish without the person.
  const unattended = running.map((step) => ({ ...step, note: null }));
  const words = text(
    markup(
      createElement(RunProgress, {
        flowName: "Intervju",
        steps: unattended,
        stage: "Analysera mötesinnehållet",
        makesText: true,
        unattended: true,
        onCancel: async () => undefined,
      }),
    ),
  );
  assert.doesNotMatch(words, /väntar på dig/);
  assert.match(words, /Texten blir klar även om du stänger sidan\. Du hittar den sedan bland körningarna i flödet\./);
  assert.doesNotMatch(words, /Dokumentet blir klart/);
  assert.match(words, /^Texten skapas /, "the heading");
  assert.doesNotMatch(words, /[Dd]okument/);
  const sending = markup(
    createElement(SubmittingView, { submission: { kind: "starting", wait: null }, onCancelSubmission: () => undefined, makesText: true }),
  );
  assert.match(sending, /<h1[^>]*>Texten skapas<\/h1>/, "the same heading while it is sent, so nothing changes when the run starts");
});

test("a long wait says how long the run has gone on and that it can take minutes, outside the stage's status region", () => {
  const view = (startedAt?: string) =>
    markup(
      createElement(RunProgress, { flowName: "Nämndmöte", steps: running, stage: "Tar fram texten", startedAt, onCancel: async () => undefined }),
    );
  const html = view(new Date(Date.now() - 12 * 60_000 - 5_000).toISOString());
  assert.match(text(html), /Tar fram texten Har pågått i 12 min\. Det kan ta några minuter\./);
  // The minutes count on without being read out on every change.
  assert.ok(statuses(html).every((status) => !/Har pågått/.test(status)), "the elapsed time is in no status region");
  assert.match(text(view(undefined)), /Tar fram texten Det kan ta några minuter\./, "before the start is known");
});

test("a run with no steps shown yet has no step region, and one that could not be stopped says so once, as an alert", () => {
  const view = (extra: Record<string, unknown>) =>
    markup(createElement(RunProgress, { flowName: "Nämndmöte", steps: [], stage: "Startar körningen", onCancel: async () => undefined, ...extra }));
  assert.doesNotMatch(view({}), /Flödets steg/);
  assert.doesNotMatch(view({}), /role="alert"/);
  const failed = view({ error: "Körningen kunde inte avbrytas just nu." });
  assert.equal(failed.match(/role="alert"/g)?.length, 1, "one alert");
  assert.match(failed, /role="alert"(?:(?!<button).)*Körningen kunde inte avbrytas just nu\./, "the sentence is in the alert");
});

test("opening an earlier run is a busy placeholder that says so once, with the page's one h1 out of sight", () => {
  const html = markup(createElement(RunOpening));
  assert.match(html, /aria-busy="true"/);
  assert.deepEqual(statuses(html), ["Hämtar körningen…"]);
  assert.deepEqual([...html.matchAll(/<h([1-6])[^>]*>(.*?)<\/h\1>/g)].map(([, level, words]) => `${level} ${text(words)}`), ["1 Tal till text"]);
});

const uploading = (extra: Partial<Extract<SubmissionState, { kind: "uploading" }>> = {}) =>
  markup(
    createElement(SubmittingView, {
      submission: { kind: "uploading", filename: "möte.wav", loaded: 512, total: 2048, percent: 25, wait: null, ...extra },
      onCancelSubmission: () => undefined,
    }),
  );

test("an upload names its bar, shows the bytes and the percent, and ends with Avbryt uppladdningen, as the run ends with its own", () => {
  const html = uploading({ percent: 33 });
  assert.match(html, /role="progressbar"[^>]*aria-valuenow="33"|aria-valuenow="33"[^>]*role="progressbar"/);
  const words = text(html);
  assert.match(words, /Stäng inte sidan och lås inte skärmen förrän flödet har startat\. möte\.wav Uppladdning/, "what a closed page does, read before the bar");
  assert.match(words, /512 B av 2 kB 33 %/);
  assert.match(words, /Avbryt uppladdningen$/, "the card's last row");
  assert.deepEqual(statuses(html).slice(0, 1), ["Laddar upp filen…"], "the stage once, first");
});

test("an upload, and the run's start after it, say to keep the page open until the flow has started", () => {
  for (const html of [uploading({ percent: 33 }), uploading({ loaded: 2048, total: 2048, percent: 100 })]) {
    assert.match(text(html), /Stäng inte sidan och lås inte skärmen förrän flödet har startat\./);
  }
});

test("once every byte has left, the bar stands full while the stage's spinner says Eneo takes the file, and its words stay", () => {
  const value = (html: string) => /aria-valuenow="(\d+)"/.exec(html)?.[1] ?? null;
  const sent = uploading({ loaded: 2048, total: 2048, percent: 100 });
  // A moving bar's fill slides past its track's clipped edge: the gate's reflow check reads that as content cut off.
  assert.equal(value(sent), "100", "full and still, not moving");
  assert.match(text(sent), /2 kB av 2 kB 100 %/);
});

test("once every byte has left, the stage says Eneo is taking the file, and a recording is called a recording", () => {
  assert.equal(statuses(uploading({ loaded: 2048, total: 2048, percent: 100 }))[0], "Eneo tar emot filen…");
  assert.equal(statuses(uploading({ loaded: 2047, total: 2048, percent: 100 }))[0], "Laddar upp filen…", "a rounded 100 % is not the end");
  assert.equal(statuses(uploading({ recording: true }))[0], "Laddar upp inspelningen…");
  assert.equal(statuses(uploading({ recording: true, loaded: 2048, total: 2048, percent: 100 }))[0], "Eneo tar emot inspelningen…");
  assert.equal(statuses(uploading({ percent: null, total: null, loaded: 4096 }))[0], "Laddar upp filen…", "an unknown size never ends early");
});

test("while the module has no free place for an upload whose bytes have all gone, the stage still says it is being uploaded", () => {
  const wait = { busySince: Date.now(), retryAt: Date.now() + 5_000 };
  // The module refused the whole file: Eneo is not taking it, the upload is to be made again.
  assert.equal(statuses(uploading({ recording: true, loaded: 2048, total: 2048, percent: 100, wait }))[0], "Laddar upp inspelningen…");
  assert.equal(statuses(uploading({ loaded: 2048, total: 2048, percent: 100, wait }))[0], "Laddar upp filen…");
});

test("the counting bytes and percent hold still: tabular figures, and the percent sign kept with its number", () => {
  // What the design system draws for supporting text with tabular figures, so a digit that changes keeps its width.
  const drawn = (html: string) => /class="([^"]*)"/.exec(html)?.[1];
  const tabular = drawn(renderToStaticMarkup(createElement(Text, { type: "supporting", hasTabularNumbers: true, children: "0" })));
  assert.notEqual(tabular, drawn(renderToStaticMarkup(createElement(Text, { type: "supporting", children: "0" }))));
  const html = uploading({ percent: 33 });
  for (const words of ["512 B av 2 kB", "33 %"]) {
    const span = [...html.matchAll(/<span ([^>]*)>([^<]*)<\/span>/g)].find(([, , inner]) => inner === words);
    assert.ok(span, `"${words}" is drawn as it is written`);
    assert.equal(drawn(span[0]), tabular, `"${words}" in tabular figures`);
  }
});

test("an upload of unknown size moves without a value and says Pågår, never a made-up percent", () => {
  const html = uploading({ percent: null, total: null, loaded: 4096 });
  assert.match(html, /role="progressbar"/);
  assert.doesNotMatch(html, /aria-valuenow/);
  const words = text(html);
  assert.match(words, /Pågår/);
  assert.doesNotMatch(words, / av |%/);
});

test("an upload whose place the module has not yet said shows no bytes and no percent, only Pågår, with its wait and Avbryt", () => {
  const html = uploading({ percent: null, total: null, loaded: null, recording: true, wait: { busySince: Date.now(), retryAt: Date.now() + 5_000 } });
  assert.doesNotMatch(html, /aria-valuenow/);
  const words = text(html);
  assert.match(words, /Pågår/);
  assert.doesNotMatch(words, / B |%/, "no position, not even nought");
  assert.match(words, /Många skickar just nu\. Vi försöker igen\./);
  assert.match(words, /Avbryt uppladdningen$/);
});

test("a percent outside 0 to 100 is held to it, in the bar and in the words beside it", () => {
  for (const [percent, shown] of [[140, 100], [-5, 0]] as const) {
    const html = uploading({ percent });
    assert.match(html, new RegExp(`aria-valuenow="${shown}"`), `${percent} on the bar`);
    assert.match(text(html), new RegExp(`${shown} %`), `${percent} in words`);
  }
});

test("every quarter of an upload is said once, and the counting percent never is", () => {
  const said = (percent: number | null) => statuses(uploading({ percent }))[1] ?? "";
  assert.equal(said(null), "");
  assert.equal(said(24), "", "before the first quarter");
  assert.equal(said(25), "25 % uppladdat.");
  assert.equal(said(74), "50 % uppladdat.");
  assert.equal(said(99), "75 % uppladdat.");
  assert.equal(said(100), "100 % uppladdat.");
  assert.ok(statuses(uploading({ percent: 33 })).every((status) => !/33/.test(status)));
});

test("before the file moves there is no bar and no Avbryt; once the run is being started there is Avbryt, and a wait says the file is uploaded", () => {
  const send = (submission: SubmissionState) =>
    markup(createElement(SubmittingView, { submission, onCancelSubmission: () => undefined }));
  const idle = send({ kind: "idle" });
  assert.deepEqual(statuses(idle), ["Skickar…"]);
  assert.doesNotMatch(idle, /progressbar|Avbryt/);

  const starting = send({ kind: "starting", wait: null });
  assert.equal(statuses(starting)[0], "Startar flödet…");
  assert.match(text(starting), /Avbryt/, "a way out from the first moment: the answer may never come");
  assert.doesNotMatch(text(starting), /uppladdad|Spara ljudfil/, "nothing has gone wrong yet to explain");

  const waiting = send({ kind: "starting", wait: { retryAt: Date.now() + 5_000, retryNow: () => undefined } });
  assert.equal(statuses(waiting)[0], "Startar flödet…");
  assert.match(text(waiting), /Filen är uppladdad\. Vi försöker starta flödet igen\./);
  assert.match(text(waiting), /Försöker igen om \d+ s\. Försök nu Avbryt/);
  assert.doesNotMatch(waiting, /progressbar/);

  const stopped = send({ kind: "starting", wait: { retryAt: null, retryNow: () => undefined } });
  assert.match(text(stopped), /Filen är uppladdad\. Flödet startar inte just nu\./);
  assert.match(text(stopped), /Det går fortfarande inte att skicka\. Försök igen när du vill\. Försök igen Avbryt/);

  const recording = send({ kind: "starting", wait: { retryAt: Date.now() + 5_000, retryNow: () => undefined }, recording: { id: "rec-1", files: 1 } });
  assert.match(text(recording), /Inspelningen är uppladdad\. Vi försöker starta flödet igen\./);
  assert.match(text(recording), /Avbryt starten Spara ljudfil/, "a recording can be kept as a file meanwhile");
  assert.match(text(recording), /Stäng inte sidan förrän flödet har startat\./);
});

const created = new Date(2026, 8, 23, 16, 2).toISOString();
const steps: StepView[] = [
  { order: 1, label: "Transkribera mötet", state: "done", transcribes: true, note: null },
  { order: 2, label: "Analysera mötesinnehållet", state: "failed", transcribes: false, note: null },
  { order: 3, label: "Skriv sammanfattning", state: "not_run", transcribes: false, note: null },
  { order: 4, label: "Skapa rapport", state: "not_run", transcribes: false, note: null },
];
const report: ResultFileView = {
  fileId: "file-1",
  name: "Nämndmöte till rapport 2026-09-23.pdf",
  kind: "pdf",
  typeLabel: "PDF",
  mimeType: "application/pdf",
  sizeBytes: 13_619,
  meta: "PDF, 13,3\u00a0kB",
  available: true,
  previewable: true,
  stepId: null,
};

/** The attributes of every tag with this name in some markup, as the browser would read them. */
const tagsOf = (html: string, tag: string) =>
  [...html.matchAll(new RegExp(`<${tag}\\b([^>]*)>`, "g"))].map(([, attrs]) =>
    Object.fromEntries([...attrs.matchAll(/([\w-]+)(?:="([^"]*)")?/g)].map(([, name, value]) => [name, value ?? ""])),
  );

test("a generated file is a row with Eneo's name and its size, opened and downloaded on this origin", () => {
  const html = markup(createElement(ResultFiles, { flowId: "flow-1", runId: "run-1", files: [report] }));
  const words = text(html);

  // text() folds the no-break space in "13,3 kB" like any other space.
  assert.match(words, /Nämndmöte till rapport 2026-09-23\.pdf PDF, 13,3 kB/);
  // The module's route names the file from Eneo's response; the page passes no name.
  const inline = "/api/eneo/flows/flow-1/runs/run-1/artifacts/file-1/content?disposition=inline";
  const attachment = "/api/eneo/flows/flow-1/runs/run-1/artifacts/file-1/content?disposition=attachment";
  // Before the window is read it is taken to be a laptop's: the PDF opens in a titled dialog (its trigger here, and its
  // own link to a tab); the phone's link comes with a narrower window (result-document.test.ts).
  const links = tagsOf(html, "a");
  assert.ok(links.some((a) => a.href === inline && a.target === "_blank"), "the dialog's way to a tab of its own");
  assert.ok(links.some((a) => a.href === attachment && "download" in a), "the download saves the file");
  assert.ok(tagsOf(html, "button").some((b) => b["aria-haspopup"] === "dialog" && b["aria-label"] === `Öppna ${report.name}`));
  assert.doesNotMatch(html, /filename=/);
  assert.ok(!html.includes("<iframe"), "the file is fetched only once the dialog is open");
});

test("a Word file downloads; only a PDF offers Öppna", () => {
  const word: ResultFileView = { ...report, fileId: "file-2", name: "Nämndmöte till rapport 2026-09-23.docx", kind: "word", meta: "Word, 85,8\u00a0kB", previewable: false };
  const words = text(markup(createElement(ResultFiles, { flowId: "flow-1", runId: "run-1", files: [word] })));
  assert.doesNotMatch(words, /Öppna/);
  assert.match(words, /Ladda ner/);
});

test("the result names its time like a person, keeps the steps behind plain words and offers a new recording", () => {
  const html = markup(
    createElement(AuthenticatedUserContext.Provider, { value: person }, createElement(RunResult, {
      flowId: "flow-1",
      flowName: "Nämndmöte till rapport",
      run: { id: "run-1", flow_id: "flow-1", status: "completed", created_at: created, finished_at: created, result: { kind: "artifact", files: [] } },
      steps: steps.map((step) => ({ ...step, state: "done" as const })),
      stepResults: [],
      files: [report],
      onNewRecording: () => undefined,
      onRegenerated: () => undefined,
    })),
  );
  const words = text(html);

  assert.match(html, /<h1[^>]*>Dokumentet är klart<\/h1>/);
  assert.match(words, /Skapad (i dag|i går|\d+ \w+) 16:02/);
  assert.match(words, /Hur resultatet togs fram 4 steg/);
  assert.match(words, /Ny inspelning/);
  assert.doesNotMatch(words, /Alla flöden/, "the way back is the page's bar, not the result's own");
  assert.doesNotMatch(html, /eyebrow|uppercase/);
  // The page's frame supplies the one main region and its width; the result is what goes in it.
  assert.doesNotMatch(html, /<main|role="main"/);
});

const resultOf = (
  run: Record<string, unknown>,
  files: ResultFileView[] = [],
  extra: { onStartAgain?: () => void; steps?: StepView[]; stepResults?: FlowRunStep[]; delivery?: ResultDelivery | null; deliveryStale?: boolean } = {},
) =>
  markup(
    createElement(AuthenticatedUserContext.Provider, { value: person }, createElement(RunResult, {
      flowId: "flow-1",
      flowName: "Nämndmöte till rapport",
      run: { id: "run-1", flow_id: "flow-1", status: "completed", ...run } as never,
      steps: [],
      stepResults: [],
      files,
      showTranscript: false,
      onNewRecording: () => undefined,
      onRegenerated: () => undefined,
      ...extra,
    })),
  );

test("a finished run with nothing to show says so and offers a new run; it never says the result is ready", () => {
  for (const result of [{ kind: "inline_text", text: "" }, { kind: "inline_text", text: "  \n" }, null, undefined]) {
    const html = resultOf({ created_at: created, result }, [], { onStartAgain: () => undefined });
    const words = text(html);
    assert.match(html, /<h1[^>]*>Resultatet är tomt<\/h1>/, JSON.stringify(result));
    assert.doesNotMatch(words, /är klar|är klart/, "no success heading over a blank page");
    assert.match(words, /Körningen blev klar, men flödet gav inget att visa\./);
    assert.match(words, /Starta en ny körning/);
    assert.doesNotMatch(html, /aria-label="Dokumentet"|aria-label="Texten"/, "no empty document card");
  }
});

test("an empty result of a run with no audio to start again with offers only the header's new recording", () => {
  const words = text(resultOf({ created_at: created, result: { kind: "inline_text", text: "" } }));
  assert.match(words, /Resultatet är tomt/);
  assert.doesNotMatch(words, /Starta en ny körning/);
  assert.match(words, /Ny inspelning/);
});

test("a result with something to show, or that was sent on, or whose files cannot be fetched, is not called empty", () => {
  const text_ = resultOf({ created_at: created, result: { kind: "inline_text", text: "Protokollet är klart." } }, [], { onStartAgain: () => undefined });
  assert.match(text_, /<h1[^>]*>Texten är klar<\/h1>/);
  assert.doesNotMatch(text(text_), /Starta en ny körning|Resultatet är tomt/);
  const sent = resultOf({ created_at: created, result: { kind: "outbound_http", delivery_status: "pending" } }, [], { onStartAgain: () => undefined, delivery: { state: "sending" } });
  assert.match(sent, /<h1[^>]*>Skickas<\/h1>/);
  assert.doesNotMatch(text(sent), /Starta en ny körning|Resultatet är tomt/);
  const purged = { ...report, available: false, previewable: false, meta: "Filen har tagits bort." };
  const document_ = resultOf({ created_at: created, result: { kind: "artifact", files: [] } }, [purged], { onStartAgain: () => undefined });
  assert.match(document_, /<h1[^>]*>Dokumentet är klart<\/h1>/);
  assert.match(text(document_), /Filen har tagits bort\./, "the file is there, with why it cannot be had");
});

const sentOn = (delivery_status: string, delivery?: ResultDelivery | null, extra: { deliveryStale?: boolean } = {}) =>
  resultOf({ created_at: created, result: { kind: "outbound_http", delivery_status } }, [], { delivery, ...extra });
/** The heading's tile: the green check that says a result is there, or none. */
const tile = (html: string) => /data-icon-tile="([^"]+)"/.exec(html)?.[1] ?? null;
/** The status of the note on the sending (the banner's). */
const noteStatus = (html: string) => /astryx-banner-frame.*?data-status="(\w+)"/s.exec(html)?.[1] ?? null;

test("a run whose result goes to a receiver says where the sending stands, in Eneo's words, with no document", () => {
  const states = [
    ["sending", "Skickas", "Körningen är klar och resultatet är på väg till mottagaren.", "info"],
    ["retry_scheduled", "Nytt försök", "Mottagaren har inte bekräftat att resultatet kom fram. Nytt försök.", "warning"],
    ["delivered", "Resultatet är skickat", "Resultatet skickades till mottagaren.", "success"],
    ["dead_lettered", "Kunde inte skickas", "Eneo fick ingen bekräftelse från mottagaren. Inga fler försök är planerade.", "error"],
  ] as const;
  for (const [state, heading, note, status] of states) {
    const html = sentOn("pending", { state });
    assert.match(html, new RegExp(`<h1[^>]*>${heading}</h1>`), state);
    assert.match(text(html), new RegExp(escaped(note)), state);
    assert.equal(noteStatus(html), status, state);
    // The design system makes a warning or an error an alert: the note is there when the page opens and is not
    // announced; a change is said once, by the page's own status region.
    assert.doesNotMatch(html, /role="alert"/, state);
    assert.match(html, /<div (?=[^>]*role="note")[^>]*astryx-banner-frame/, state);
    assert.deepEqual(statuses(html), [], `${state}: nothing is announced on the first draw`);
    assert.equal((html.match(/<p[^>]*role="status"/g) ?? []).length, 1, `${state}: one status region of the page's, waiting for a change`);
    assert.equal(tile(html), state === "delivered" ? "green" : null, `${state}: only a delivered result has the check`);
    assert.doesNotMatch(html, /aria-label="Dokumentet"/, "nothing to show but the note");
  }
});

test("an older Eneo's result, with no status row and always delivered, reads as today: sent, with the check", () => {
  const html = sentOn("delivered", undefined);
  assert.match(html, /<h1[^>]*>Resultatet är skickat<\/h1>/);
  assert.match(text(html), /Resultatet skickades till mottagaren\./);
  assert.equal(tile(html), "green");
  assert.match(text(html), /Skapad (i dag|i går|\d+ \w+) 16:02/, "finished_at is missing: the start is the time");
  assert.doesNotMatch(text(resultOf({ result: { kind: "outbound_http", delivery_status: "delivered" } })), /Skapad/, "no time at all: none said");
});

test("a state the module does not know is neutral beside a detail that says delivered: never sent, never the check", () => {
  const html = sentOn("delivered", { state: "parked" as never });
  assert.match(html, /<h1[^>]*>Körningen är klar<\/h1>/);
  assert.match(text(html), /Resultatet går till mottagaren som är inställd i flödet\./);
  assert.doesNotMatch(text(html), /skickat|skickades/i);
  assert.equal(tile(html), null);
});

test("a plain result keeps its check and says nothing of a sending, also with a status row that is null", () => {
  const html = resultOf({ created_at: created, result: { kind: "inline_text", text: "Protokollet är klart." } }, [], { delivery: null });
  assert.match(html, /<h1[^>]*>Texten är klar<\/h1>/);
  assert.equal(tile(html), "green");
  assert.doesNotMatch(text(html), /mottagaren|skickas/i);
});

test("a finished run whose step got nothing to read says so over the result, and stays finished", () => {
  const lost: FlowRunStep = {
    id: "result-1", step_id: "step-1", step_order: 1, status: "completed",
    diagnostics: [{ code: "empty_flow_input", message: "Step 1: input_source 'flow_input' resolved to empty text.", severity: "warning" }],
  };
  const steps: StepView[] = [{ order: 1, label: "Intervju", state: "done", transcribes: true, note: null }];
  const shown = { created_at: created, result: { kind: "inline_text", text: "Protokollet är klart." } };
  const html = resultOf(shown, [], { steps, stepResults: [lost] });
  assert.match(html, /<h1[^>]*>Texten är klar<\/h1>/);
  assert.match(text(html), /Klar, men kontrollera resultatet Steget (?:"|&quot;)Intervju(?:"|&quot;) fick inget underlag\..*Protokollet är klart\./, "before the text");
  assert.equal(noteStatus(html), "warning");
  assert.doesNotMatch(html, /role="alert"/, "there when the page opens: not announced");
  assert.doesNotMatch(text(html), /flow_input/, "Eneo's technical words are not shown");
  assert.doesNotMatch(text(resultOf(shown, [], { steps, stepResults: [{ ...lost, diagnostics: [] }] })), /kontrollera resultatet/);
  // A run with nothing to show says why.
  assert.match(text(resultOf({ created_at: created, result: null }, [], { steps, stepResults: [lost] })), /Resultatet är tomt.*fick inget underlag/);
});

test("a sending whose state could not be read again keeps its last state, and says it could not be updated", () => {
  const html = sentOn("pending", { state: "sending" }, { deliveryStale: true });
  assert.match(html, /<h1[^>]*>Skickas<\/h1>/);
  // In the head with the heading, which no tab hides, before the sending's note.
  assert.match(text(html), /Läget kunde inte uppdateras just nu\. Sidan försöker igen av sig själv\..*Körningen är klar och resultatet är på väg till mottagaren\./);
  assert.doesNotMatch(text(html), /kunde inte skickas/i, "a failed read is not a failed sending");
  assert.doesNotMatch(sentOn("pending", { state: "sending" }), /kunde inte uppdateras/);
});

/** The transcription step's result, as Eneo's steps endpoint gives it. */
const transcription = (fields: Partial<FlowRunStep>): FlowRunStep => ({ id: "result-1", step_id: "step-audio", step_order: 1, status: "completed", ...fields });
// Each reason Eneo gives, in its own words.
const FALLBACK_REASONS = {
  not_received: "Körningen fick ingen färdig livetext.",
  not_found: "Livetexten hittades inte.",
  already_bound: "Livetexten hör redan till andra ljudfiler.",
  files_mismatch: "Livetexten stämmer inte med ljudfilerna.",
  unavailable: "Modellen som skrev livetexten är inte längre tillgänglig.",
  no_timing: "Livetexten saknar tidsstämplar.",
  duration_mismatch: "Ljudfilerna är inte lika långa som ljudet livetexten skrevs från.",
} as const;
const escaped = (words: string) => words.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

test("a result whose streamed audio the transcription model wrote says why and with which model, in the open, as a note", () => {
  for (const [reason, sentence] of Object.entries(FALLBACK_REASONS)) {
    const html = resultOf({ created_at: created, result: { kind: "inline_text", text: "Protokollet är klart." } }, [], {
      stepResults: [transcription({ live_fallback_reason: reason as keyof typeof FALLBACK_REASONS, transcript_origin: "batch", transcript_model_name: "KB Whisper" })],
    });
    assert.match(
      text(html),
      new RegExp(`Livetexten kunde inte användas ${escaped(sentence)} Ljudfilerna transkriberades med KB Whisper i stället\\.`),
      reason,
    );
    // A state that lasts, read where it stands: no live region, and nothing to open first.
    const frame = html.lastIndexOf("<div", html.lastIndexOf("astryx-banner-frame", html.indexOf("Livetexten kunde inte användas")));
    const banner = html.slice(frame, html.indexOf("i stället."));
    assert.match(banner, /^<div (?=[^>]*role="note")[^>]*astryx-banner-frame/, reason);
    assert.doesNotMatch(banner, /role="(alert|status)"|aria-live|aria-expanded|<button/, reason);
  }
  const used = resultOf({ created_at: created, result: { kind: "inline_text", text: "Protokollet är klart." } }, [], {
    stepResults: [transcription({ transcript_origin: "live", transcript_model_name: "Voxtral" }), transcription({ id: "result-2", step_id: "step-report", step_order: 2 })],
  });
  assert.doesNotMatch(text(used), /Livetexten/, "the live text was used: nothing to say");
  const nameless = resultOf({ created_at: created, result: { kind: "inline_text", text: "Protokollet är klart." } }, [], {
    stepResults: [transcription({ live_fallback_reason: "no_timing", transcript_origin: "batch", transcript_model_name: null })],
  });
  assert.match(text(nameless), /Livetexten kunde inte användas Livetexten saknar tidsstämplar\./, "no model named: the reason alone");
  assert.doesNotMatch(text(nameless), /Ljudfilerna|i stället/, "and no model guessed");
});

test("a failed or cancelled run says which model was to write the text, unless it wrote it", () => {
  const failure = (stepResults: FlowRunStep[], status = "failed") =>
    text(markup(createElement(RunFailure, { flowId: "flow-1", flowName: "Flöde", run: { id: "run-1", status, created_at: created }, failure: null, steps, stepResults, files: [] })));
  for (const status of ["failed", "cancelled"]) {
    for (const stepStatus of ["failed", "cancelled", "running"]) {
      assert.match(
        failure([transcription({ status: stepStatus, live_fallback_reason: "duration_mismatch", transcript_origin: null, transcript_model_name: "KB Whisper" })], status),
        /Livetexten kunde inte användas Ljudfilerna är inte lika långa som ljudet livetexten skrevs från\. Ljudfilerna skulle transkriberas med KB Whisper i stället\./,
        `${status}, its step ${stepStatus}`,
      );
    }
  }
  // Transcribed, and a later part of the run failed.
  assert.match(
    failure([transcription({ status: "completed", live_fallback_reason: "not_received", transcript_origin: "batch", transcript_model_name: "KB Whisper" })]),
    /Körningen fick ingen färdig livetext\. Ljudfilerna transkriberades med KB Whisper i stället\./,
  );
  assert.doesNotMatch(failure([transcription({ status: "failed" })]), /Livetexten/);
});

test("while the run goes, a step that decided against its live text says so under the steps, with the model once it is read", () => {
  const node = (run_status: string, live_fallback_reason: LiveFallbackReason | null = "not_received"): FlowGraph => ({
    nodes: [{ id: "step-audio", label: "Transkribera", type: "llm", step_order: 1, input_source: null, input_type: "audio", output_type: null, output_mode: null, run_status, live_fallback_reason }],
    edges: [],
  });
  const read = [transcription({ status: "running", live_fallback_reason: "not_received", transcript_model_name: "KB Whisper" })];
  const going = (graph: FlowGraph, steps: FlowRunStep[] = read) =>
    markup(
      createElement(RunProgress, {
        flowName: "Nämndmöte",
        steps: running,
        stage: "Analysera mötesinnehållet",
        liveFallback: goingLiveFallbackNotice(graph, steps),
        onCancel: async () => undefined,
      }),
    );

  const html = going(node("running"));
  assert.match(text(html), /Livetexten kunde inte användas Körningen fick ingen färdig livetext\. Ljudfilerna transkriberas med KB Whisper i stället\./);
  assert.match(html, /<div (?=[^>]*role="note")[^>]*astryx-banner-frame/, "a note, not announced");
  assert.deepEqual(statuses(html), ["Pågår: Analysera mötesinnehållet"], "the stage stays the one status region");
  assert.match(text(going(node("completed"))), /Ljudfilerna transkriberades med KB Whisper i stället\./, "its step done: transcribed");
  assert.match(text(going(node("running"), [])), /Körningen fick ingen färdig livetext\.(?! Ljudfilerna)/, "results not read: the reason alone");
  assert.doesNotMatch(text(going(node("running", null))), /Livetexten/, "no reason: nothing");
});

test("a failure names the step, says Kördes inte for the rest, keeps the run id copyable and retries only with the same audio", () => {
  const failed = {
    id: "3f1c2a9e-0000-4000-8000-000000000001",
    flow_id: "flow-1",
    status: "failed",
    created_at: created,
    error: { code: "flow_provider_unavailable", message: "Upstream 503", retryable: true, step_order: 2 },
  };
  const render = (onRetry?: () => void) =>
    markup(
      createElement(RunFailure, {
        flowId: "flow-1",
        flowName: "Nämndmöte till rapport",
        run: failed,
        failure: { step: "Steg 2, Analysera mötesinnehållet", summary: "Tjänsten svarade inte eller var överbelastad. Det går bra att försöka igen om en stund.", detail: "Upstream 503", inputMustChange: false },
        steps,
        stepResults: [],
        files: [],
        onRetry,
      }),
    );

  const words = text(render(() => undefined));
  // Without the flow's contract nothing says what the run makes: the words stay neutral.
  assert.match(words, /Resultatet kunde inte skapas/);
  assert.match(words, /Steg 2, Analysera mötesinnehållet/);
  assert.match(words, /Skriv sammanfattning Kördes inte/);
  assert.match(words, /Skapa rapport Kördes inte/);
  assert.equal(words.match(/Misslyckades/g)?.length, 1, "only the failed step says Misslyckades");
  assert.match(words, /3f1c2a9e-0000-4000-8000-000000000001/);
  assert.match(words, /Kopiera körnings-ID/);
  assert.match(words, /Försök igen/);
  // The page's own way back is beside the card; the card holds the next step only.
  assert.doesNotMatch(words, /Alla flöden/);
  assert.doesNotMatch(text(render(undefined)), /Försök igen/);
  assert.match(words, /Startad .*16:02/);
  // The callout is a note the heading's focus has already announced, not an alert that interrupts it.
  assert.match(render(undefined), /role="note"/);
  assert.doesNotMatch(render(undefined), /role="alert"/);
});

test("the failed run's heading and its start time are no banner of their own inside the page's main region", () => {
  const html = markup(
    createElement(RunFailure, { flowId: "flow-1", flowName: "Flöde", run: { id: "run-1", status: "failed", created_at: "2026-09-23T16:02:00Z" }, failure: null, steps: [], stepResults: [], files: [] }),
  );
  assert.doesNotMatch(html, /<header/);
});

test("a failure Eneo said nothing about still says what happened, and shows no start time it was not given", () => {
  const html = markup(
    createElement(RunFailure, { flowId: "flow-1", flowName: "Flöde", run: { id: "run-1", status: "failed", error: null }, failure: null, steps: [], stepResults: [], files: [] }),
  );
  const words = text(html);
  assert.match(words, /Körningen kunde inte slutföras Körningen kunde inte slutföras\./, "the callout's title, then its sentence");
  assert.doesNotMatch(words, /Startad/);
  assert.doesNotMatch(words, /Visa teknisk information|Stegen/, "no folded detail without Eneo's, no empty step list");
  assert.match(words, /Behöver du hjälp\? Kontakta den som ansvarar för Eneo i din verksamhet och uppge körnings-ID:t\. Körnings-ID run-1 Kopiera körnings-ID/, "the run id to quote, always");
});

test("an Eneo detail with nothing in it offers no folded technical information", () => {
  const html = markup(
    createElement(RunFailure, {
      flowId: "flow-1",
      flowName: "Flöde",
      run: { id: "run-1", status: "failed", error: { code: "x", message: "", retryable: false } },
      failure: { step: null, summary: "Körningen kunde inte slutföras.", detail: "", inputMustChange: false },
      steps,
      stepResults: [],
      files: [],
    }),
  );
  assert.doesNotMatch(html, /teknisk information/);
});

test("the same sentence from a refusal and from a failed new run is said once, not twice", () => {
  const message = "Det gick inte att starta en ny körning just nu.";
  const html = markup(
    createElement(RunFailure, {
      flowId: "flow-1",
      flowName: "Flöde",
      run: { id: "run-1", status: "failed", error: { code: "x", message: "x", retryable: false } },
      failure: null,
      steps,
      stepResults: [],
      files: [],
      refusal: { message, startAgain: true },
      error: message,
    }),
  );
  assert.equal(text(html).split(message).length - 1, 1);
  assert.equal(html.match(/role="alert"/g)?.length, 1);
});

test("a failure the same input cannot pass offers another file as its one filled action, with Eneo's words calm, not red", () => {
  const html = markup(
    createElement(RunFailure, {
      flowId: "flow-1",
      flowName: "Nämndmöte till rapport",
      run: { id: "run-1", status: "failed", created_at: created, error: { code: "typed_io_audio_exceeds_limit", message: "x", retryable: false, step_order: 1 } },
      failure: { step: "Steg 1, Transkribera ljud", summary: "Inspelningen eller filen är längre än flödet klarar.", detail: "x", inputMustChange: true },
      steps,
      stepResults: [],
      files: [],
      onChooseInput: () => undefined,
    }),
  );
  const words = text(html);
  assert.match(words, /Steg 1, Transkribera ljud/);
  assert.match(words, /Välj nytt ljud/, "a recording or a file, whichever it was");
  assert.doesNotMatch(words, /Försök igen|Starta en ny körning|Alla flöden/);
  assert.equal([...html.matchAll(/<button[^>]*data-variant="primary"/g)].length, 1, "one filled action");
  // Eneo's words come as a note, not an alert: the heading's focus has announced the view already.
  assert.match(html, /role="note"(?:(?!<button).)*Inspelningen eller filen är längre/);
  assert.doesNotMatch(html, /role="alert"/);
  assert.match(html, /data-status="warning"/, "a file to change is a warning, not an error");
});

test("earlier runs list this flow's runs by when and status, each one tap from its result", () => {
  const today = new Date();
  today.setHours(10, 12, 0, 0);
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  yesterday.setHours(15, 40);
  const opened: string[] = [];
  const html = markup(
    createElement(EarlierRuns, {
      list: listed([
        { id: "run-3", flow_id: "flow-1", status: "running", created_at: today.toISOString() },
        { id: "run-2", flow_id: "flow-1", status: "completed", created_at: yesterday.toISOString() },
        { id: "run-t", flow_id: "flow-1", status: "completed", created_at: yesterday.toISOString(), purpose: "test" },
        { id: "run-1", flow_id: "flow-1", status: "failed", created_at: yesterday.toISOString() },
      ]),
      onOpen: (id: string) => opened.push(id),
    }),
  );
  const words = text(html);

  assert.match(html, /<h2[^>]*>Tidigare körningar<\/h2>/);
  assert.match(words, /I dag 10:12 Pågår Följ/);
  assert.match(words, /I går 15:40 Klar Öppna/);
  assert.match(words, /I går 15:40 Misslyckades Öppna/);
  // Test runs from Eneo's editor are not this user's documents.
  assert.equal(words.match(/I går 15:40/g)?.length, 2);
  assert.equal(markup(createElement(EarlierRuns, { list: listed([]), onOpen: () => undefined })), "");
  const allShown = markup(
    createElement(EarlierRuns, { list: listed([{ id: "run-1", flow_id: "flow-1", status: "completed" }]), onOpen: () => undefined, onMore: () => undefined }),
  );
  assert.doesNotMatch(allShown, /Visa fler körningar/, "no more to show");
});

test("an earlier run with a name is listed by its name, with when and its state under it", () => {
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  yesterday.setHours(15, 40, 0, 0);
  const html = markup(
    createElement(EarlierRuns, {
      list: listed([
        { id: "run-3", flow_id: "flow-1", status: "completed", created_at: yesterday.toISOString(), run_label: "Testmöte 2", run_date: "2025-10-01" },
        { id: "run-2", flow_id: "flow-1", status: "completed", created_at: yesterday.toISOString(), run_label: "Testmöte 2" },
        { id: "run-1", flow_id: "flow-1", status: "completed", created_at: yesterday.toISOString(), run_label: null },
      ]),
      onOpen: () => undefined,
    }),
  );
  const words = text(html);

  // The meeting's name over its day and when it ran, each said for what it is, and the state on a line of its own
  // (Kaltron's rows).
  assert.match(words, /Testmöte 2 Möte 1 okt 2025 · startad i går 15:40 Klar Öppna/);
  assert.match(html, /aria-label="Öppna, Testmöte 2, möte 1 okt 2025, startad i går 15:40"/);
  assert.match(words, /Testmöte 2 Startad i går 15:40 Klar Öppna/);
  assert.match(words, /I går 15:40 Klar Öppna/, "a run without a name keeps when as its title");
  // Two runs may share a name (a weekly meeting): the button says which by when too.
  assert.match(html, /aria-label="Öppna, Testmöte 2, startad i går 15:40"/);
  assert.match(html, /aria-label="Öppna, körningen i går 15:40"/);
  // Without its start time a named row says its state alone, and its button no empty part.
  const undated = markup(createElement(EarlierRuns, { list: listed([{ id: "run-9", flow_id: "flow-1", status: "completed", run_label: "Testmöte 3" }]), onOpen: () => undefined }));
  assert.match(text(undated), /Testmöte 3 Klar Öppna/);
  assert.match(undated, /aria-label="Öppna, Testmöte 3"/);
  // A run dated by its form but not named keeps when it ran as its title, its meeting's day under it.
  const dayOnly = markup(createElement(EarlierRuns, { list: listed([{ id: "run-8", flow_id: "flow-1", status: "completed", created_at: yesterday.toISOString(), run_date: "2025-10-01" }]), onOpen: () => undefined }));
  assert.match(text(dayOnly), /I går 15:40 Möte 1 okt 2025 Klar Öppna/);
  assert.match(dayOnly, /aria-label="Öppna, körningen i går 15:40, möte 1 okt 2025"/);
});

test("a named run waiting for review is said by its name in the setup's status", async () => {
  const { pendingReviewSaid } = await import("../components/flow/EarlierRuns");
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  yesterday.setHours(15, 40, 0, 0);
  const list = listed([
    { id: "run-2", flow_id: "flow-1", status: "awaiting_review", created_at: yesterday.toISOString(), run_label: "Testmöte 2" },
  ]);
  assert.equal(pendingReviewSaid(list), "En körning väntar på din granskning. Testmöte 2, startad i går 15:40. Den avbryts om den inte granskas i tid.");
  assert.equal(pendingReviewSaid(listed([])), "");
});

test("the latest runs: those waiting for review first, then the newest, three at most, in the rows of the earlier runs", async () => {
  const { LatestRuns } = await import("../components/flow/EarlierRuns");
  const { latestRuns, listsMore } = await import("./earlier-runs");
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  yesterday.setHours(15, 40, 0, 0);
  const at = yesterday.toISOString();
  const runs = [
    { id: "new", flow_id: "flow-1", status: "completed", created_at: at, run_label: "Styrelsemöte", run_date: "2025-10-01" },
    { id: "test", flow_id: "flow-1", status: "awaiting_review", created_at: at, purpose: "test" },
    { id: "failed", flow_id: "flow-1", status: "failed", created_at: at },
    { id: "waiting", flow_id: "flow-1", status: "awaiting_review", created_at: at, run_label: "Testmöte 2" },
    { id: "old", flow_id: "flow-1", status: "completed", created_at: at },
  ];
  const ids = (list: { id: string }[]) => list.map((run) => run.id);
  assert.deepEqual(ids(latestRuns(runs)), ["waiting", "new", "failed"], "waiting first, then the newest; a test run never");
  assert.deepEqual(ids(latestRuns(runs, { count: 2 })), ["waiting", "new"], "a phone: two");
  assert.deepEqual(ids(latestRuns(runs, { waitingOnly: true })), ["waiting"], "a short screen: only those waiting");
  assert.deepEqual(latestRuns(runs.filter((run) => run.status !== "awaiting_review"), { waitingOnly: true }), []);
  const waitingAll = [
    { id: "live", flow_id: "flow-1", status: "running", created_at: at },
    { id: "done", flow_id: "flow-1", status: "completed", created_at: at },
    { id: "w3", flow_id: "flow-1", status: "awaiting_review", created_at: at },
    { id: "w2", flow_id: "flow-1", status: "awaiting_review", created_at: at },
    { id: "w1", flow_id: "flow-1", status: "awaiting_review", created_at: at },
  ];
  assert.deepEqual(ids(latestRuns(waitingAll)), ["w1", "w2", "live"], "the oldest waiting first, and the newest other run keeps its row");
  assert.deepEqual(ids(latestRuns(waitingAll, { count: 2 })), ["w1", "live"], "on a phone too");
  assert.deepEqual(ids(latestRuns(waitingAll.slice(2))), ["w1", "w2", "w3"], "nothing else to show: every row waits");
  assert.equal(listsMore(listed(runs), latestRuns(runs)), true, "a fourth run: the list has more");
  const three = runs.slice(0, 4);
  assert.equal(listsMore(listed(three), latestRuns(three)), false, "the latest runs are the list (a test run is none of it)");
  assert.equal(listsMore({ ...listed(three), hasMore: true }, latestRuns(three)), true, "Eneo has more");
  assert.equal(listsMore({ ...listed([]), failed: "first" }, []), true, "a read to try again");

  const html = markup(createElement(LatestRuns, { runs: latestRuns(runs), waiting: 1, more: true, onOpen: () => undefined }));
  const words = text(html);
  assert.match(words, /^En körning väntar på din granskning Den avbryts om den inte granskas i tid\. Testmöte 2 Startad i går 15:40 Väntar på granskning Granska Senaste körningar Styrelsemöte Möte 1 okt 2025 · startad i går 15:40 Klar Öppna I går 15:40 Misslyckades Öppna Visa alla$/);
  assert.match(html, /aria-label="Granska, Testmöte 2, startad i går 15:40"/);
  assert.match(html, /aria-label="Visa alla körningar"/);
  const hidden = text(markup(createElement(LatestRuns, { runs: latestRuns(waitingAll), waiting: 3, more: true, onOpen: () => undefined })));
  assert.match(hidden, /^3 körningar väntar på din granskning De avbryts om de inte granskas i tid\. /, "the count says those a row does not show");
  const short = text(markup(createElement(LatestRuns, { runs: latestRuns(runs, { waitingOnly: true }), waiting: 1, more: true, waitingOnly: true, onOpen: () => undefined })));
  assert.match(short, /En körning väntar på din granskning\. Den avbryts om den inte granskas i tid\. .* Visa alla$/, "a short screen: the line says what the heading would, and Visa alla stays");
  const none = text(markup(createElement(LatestRuns, { runs: latestRuns(three).filter((run) => run.status !== "awaiting_review"), waiting: 0, more: false, onOpen: () => undefined })));
  assert.doesNotMatch(none, /Visa alla/, "nothing more to show");
  assert.doesNotMatch(none, /avbryts/, "none waits: no word on cancelling");
  assert.equal(markup(createElement(LatestRuns, { runs: [], waiting: 0, more: true, onOpen: () => undefined })), "", "no runs, no list");
});

test("more earlier runs than a page: 'Visa fler körningar' below the list, with its own waiting and failure", () => {
  const run = { id: "run-1", flow_id: "flow-1", status: "completed", created_at: new Date().toISOString() };
  const render = (state: Partial<EarlierRunsSnapshot>) =>
    markup(
      createElement(EarlierRuns, { list: { ...listed([run]), hasMore: true, ...state }, onOpen: () => undefined, onMore: () => undefined }),
    );
  // The design system's button holds its words in a span or two and a live region after them.
  const labelled = (name: string) => new RegExp(`<button[^>]*>(?:<[^>]+>)*${name}(?:<[^>]+>)*</button>`);
  assert.match(render({}), labelled("Visa fler körningar"));
  assert.match(render({ loading: true }), /<button[^>]*disabled=""[^>]*>(?:<[^>]+>)*Hämtar körningar…(?:<[^>]+>)*<\/button>/);
  const failed = render({ failed: "next" });
  assert.match(failed, /Fler körningar kunde inte hämtas\./);
  assert.match(failed, labelled("Visa fler körningar"), "another try");

  // The first page failed: said even with no run shown, with a try again whatever Eneo said about more.
  const firstFailed = markup(
    createElement(EarlierRuns, { list: { ...listed([]), failed: "first" }, onOpen: () => undefined, onMore: () => undefined }),
  );
  assert.match(firstFailed, /Tidigare körningar kunde inte hämtas\./);
  assert.match(firstFailed, labelled("Försök igen"));
});

test("earlier runs ask Eneo for the user's own runs only, never a colleague's", async (t) => {
  const urls: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL | Request) => {
    urls.push(String(url));
    return new Response(JSON.stringify({ items: [], count: 0, has_more: false }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = original;
  });

  await listOwnRuns("flow-1", { limit: 10, offset: 0 });
  await listOwnRuns("flow-1", { limit: 10, offset: 10 });

  assert.deepEqual(urls, [
    "/api/eneo/flows/flow-1/runs/?mine=true&limit=10&offset=0",
    "/api/eneo/flows/flow-1/runs/?mine=true&limit=10&offset=10",
  ]);
});

test("folded panels start closed, and the steps' own lines say what is and is not there", () => {
  const failed = markup(
    createElement(RunFailure, {
      flowId: "flow-1",
      flowName: "Flöde",
      run: { id: "run-1", status: "failed", error: { code: "x", message: "detail", retryable: false } },
      failure: { step: null, summary: "Körningen kunde inte slutföras.", detail: "detail", inputMustChange: false },
      steps,
      stepResults: [],
      files: [],
    }),
  );
  const details = markup(createElement(StepDetails, { steps, version: 4 }));
  // What a screen reader hears of a folded panel: its trigger, collapsed. (Whether the content is then out of sight is CSS: tests/e2e.)
  const triggers = (html: string) => [...html.matchAll(/<button[^>]*aria-expanded="(\w+)"[^>]*>(.*?)<\/button>/g)].map(([, expanded, inner]) => [expanded, text(inner)]);
  assert.deepEqual(triggers(details), [["false", "Hur resultatet togs fram 4 steg"]]);
  assert.deepEqual(triggers(failed), [["false", "Visa teknisk information"]]);

  // Nothing to fold: no steps, no panel; a step without a note has no note; no version, no version line.
  assert.equal(markup(createElement(StepDetails, { steps: [], version: 4 })), "");
  assert.doesNotMatch(text(markup(createElement(StepDetails, { steps }))), /Flödets version/);
  assert.match(text(details), /Flödets version 4/);
  const plain = markup(createElement(StepDetails, { steps: [{ order: 1, label: "Transkribera", state: "done", transcribes: true, note: null }] }));
  assert.equal(plain.match(/data-type="supporting"/g)?.length, 2, "the step count and the step's state, no note");
});

test("Försök igen continues where the run stopped; a refusal says why and offers a new run only when that helps", () => {
  const failedRun = { id: "run-1", status: "failed", error: { code: "flow_task_timeout", message: "x", retryable: false, step_order: 2 } };
  const failure = { step: "Steg 2, Analysera mötesinnehållet", summary: "Körningen tog för lång tid.", detail: "x", inputMustChange: false };
  const view = (extra: Record<string, unknown>) =>
    text(
      markup(
        createElement(RunFailure, { flowId: "flow-1", flowName: "Flöde", run: failedRun, failure, steps, stepResults: [], files: [], ...extra }),
      ),
    );

  const offered = view({ onRetry: async () => undefined, onStartAgain: () => undefined });
  assert.match(offered, /Försök igen fortsätter där körningen stannade\. Det som redan blev klart görs inte om\./);
  // Eneo marks this retry as not safe: the button stays secondary, as the advice to check first says.
  const retryButton = (run: typeof failedRun) =>
    markup(
      createElement(RunFailure, { flowId: "flow-1", flowName: "Flöde", run, failure, steps, stepResults: [], files: [], onRetry: async () => undefined }),
    ).match(/<button[^>]*data-variant="(\w+)"[^>]*>(?:(?!<\/button>).)*Försök igen/)![1];
  assert.equal(retryButton(failedRun), "secondary");
  assert.equal(retryButton({ ...failedRun, error: { ...failedRun.error, retryable: true } }), "primary");
  assert.doesNotMatch(offered, /Starta en ny körning/, "a new run is the fallback, not a second choice up front");

  const stale = view({
    onRetry: async () => undefined,
    onStartAgain: () => undefined,
    refusal: { message: "Flödet har ändrats sedan körningen och kan inte fortsätta där den stannade.", startAgain: true },
  });
  assert.match(stale, /Flödet har ändrats sedan körningen/);
  assert.match(stale, /Starta en ny körning/);

  const denied = view({
    onRetry: async () => undefined,
    onStartAgain: () => undefined,
    refusal: { message: "Bara den som startade körningen kan fortsätta den.", startAgain: false },
  });
  assert.match(denied, /Bara den som startade körningen/);

  const gone = view({
    onRetry: async () => undefined,
    onChooseInput: () => undefined,
    refusal: { message: "Filer från den förra körningen finns inte kvar hos Eneo.", startAgain: false, chooseInput: true },
  });
  assert.match(gone, /Välj nytt ljud/);
  assert.doesNotMatch(gone, /Försök igen|Starta en ny körning/, "neither can read files that are gone");
  assert.doesNotMatch(denied, /Starta en ny körning/);

  // Eneo continues only failed runs; after a cancellation the way on is a new run.
  const cancelled = text(
    markup(
      createElement(RunFailure, {
        flowId: "flow-1",
        flowName: "Flöde",
        run: { id: "run-1", status: "cancelled", error: null },
        failure: null,
        steps,
        stepResults: [],
        files: [],
        onStartAgain: () => undefined,
      }),
    ),
  );
  assert.match(cancelled, /Starta en ny körning/);
  assert.match(cancelled, /En ny körning använder samma ljud och uppgifter och gör om alla steg\./);
  assert.doesNotMatch(cancelled, /Försök igen/);
  // A cancellation is not an error: its callout is information, and the one filled action is the new run.
  const cancelledHtml = markup(
    createElement(RunFailure, { flowId: "flow-1", flowName: "Flöde", run: { id: "run-1", status: "cancelled", error: null }, failure: null, steps, stepResults: [], files: [], onStartAgain: () => undefined }),
  );
  assert.match(cancelledHtml, /role="note"[^>]*>(?:(?!<button).)*Körningen stoppades/);
  assert.match(cancelledHtml, /data-status="info"/);
  assert.doesNotMatch(cancelledHtml, /data-status="error"/);
  assert.equal([...cancelledHtml.matchAll(/<button[^>]*data-variant="primary"/g)].length, 1);
  // The person stopped it: no word that it could not be finished, and a way back to a new recording or file beside the
  // new run, which stays the one filled action.
  assert.doesNotMatch(text(cancelledHtml), /kunde inte slutföras/);
  const backToSetup = markup(
    createElement(RunFailure, { flowId: "flow-1", flowName: "Flöde", run: { id: "run-1", status: "cancelled", error: null }, failure: null, steps, stepResults: [], files: [], onStartAgain: () => undefined, onChooseInput: () => undefined }),
  );
  assert.match(text(backToSetup), /Välj nytt ljud/);
  assert.deepEqual([...backToSetup.matchAll(/<button[^>]*data-variant="primary"[^>]*>/g)].length, 1, "one filled action");
  assert.doesNotMatch(backToSetup, /<button[^>]*data-variant="primary"[^>]*aria-label="Välj nytt ljud"/);
  const onlyBack = markup(
    createElement(RunFailure, { flowId: "flow-1", flowName: "Flöde", run: { id: "run-1", status: "cancelled", error: null }, failure: null, steps, stepResults: [], files: [], onChooseInput: () => undefined }),
  );
  assert.match(text(onlyBack), /Välj nytt ljud/, "a run that cannot be started again still has the way back");
});

/**
 * Every button of the markup by what a screen reader hears, and whether it is off. The design system names a button by
 * its `aria-label` where the visible words say less ("Kopiera" for "Kopiera transkriberingen").
 */
const buttonsIn = (html: string) =>
  [...html.matchAll(/<button([^>]*)>((?:(?!<\/button>).)*)<\/button>/g)].map(
    ([, attrs, inner]) =>
      [/\saria-label="([^"]*)"/.exec(attrs)?.[1] ?? inner.replace(/<[^>]+>/g, "").trim(), /\sdisabled=""/.test(attrs)] as const,
  );
const exportButtons = (html: string) => buttonsIn(html).filter(([name]) => /^(Kopiera|Ladda ner)/.test(name));
const names = (html: string) => buttonsIn(html).map(([name]) => name);

test("the transcript is not copied or downloaded while its saved corrections could not be read", () => {
  const transcript = {
    pending: false,
    speakerReviews: [],
    correctionProblem: null as string | null,
    segments: [{ fileIndex: 0, start: 0, end: 2, speaker: null, text: "Välkomna till mötet." }],
    fromMetadata: true,
    fileIds: [],
    stepId: "step-1",
    corrections: EMPTY_CORRECTIONS,
    speakerNames: {},
    textPreview: false,
    wordTimingFailed: false,
  };
  const editing = {
    corrections: EMPTY_CORRECTIONS,
    saveState: "idle" as const,
    localError: null,
    saveQueue: { current: Promise.resolve(true) },
    onCorrectionsChange: async () => null,
    saveNow: async () => null,
    retryCorrections: async () => undefined,
    downloadUnsavedCorrections: () => undefined,
    hasDropped: false,
    downloadDropped: () => undefined,
    readAgain: () => undefined,
  };
  const render = (correctionProblem: string | null) =>
    markup(
      createElement(RunTranscriptView, {
        flowId: "flow-1",
        runId: "run-1",
        fileName: "transkribering.txt",
        transcript: { ...transcript, correctionProblem },
        confirmedWords: new Set<string>(),
        editing,
        onReload: () => undefined,
      }),
    );

  const readable = render(null);
  assert.deepEqual(exportButtons(readable), [["Kopiera transkriberingen", false], ["Ladda ner som text, transkriberingen", false]]);
  assert.ok(!names(readable).includes("Läs in igen"));

  // The hook's own words when reading the saved corrections failed; exporting now would drop them.
  const unread = render("Kunde inte läsa sparade rättningar. Ladda om sidan innan du redigerar eller godkänner.");
  assert.deepEqual(exportButtons(unread), [["Kopiera transkriberingen", true], ["Ladda ner som text, transkriberingen", true]]);
  assert.match(unread, /när rättningarna har lästs in/);
  assert.ok(names(unread).includes("Läs in igen"));
});

test("under the result's tabs the transcript's copy and download end the speakers' row, after Namnge talare: no row holds them alone", () => {
  const html = markup(
    createElement(RunTranscriptView, {
      flowId: "flow-1",
      runId: "run-1",
      fileName: "transkribering.txt",
      transcript: {
        pending: false,
        speakerReviews: [],
        correctionProblem: null,
        segments: [
          { fileIndex: 0, start: 0, end: 2, speaker: "SPEAKER_00", text: "Välkomna till mötet." },
          { fileIndex: 0, start: 2, end: 4, speaker: "SPEAKER_01", text: "Första punkten." },
        ],
        fromMetadata: true,
        fileIds: [],
        stepId: "step-1",
        corrections: EMPTY_CORRECTIONS,
        speakerNames: {},
        textPreview: false,
        wordTimingFailed: false,
      },
      confirmedWords: new Set<string>(),
      editing: {
        corrections: EMPTY_CORRECTIONS,
        saveState: "idle" as const,
        localError: null,
        saveQueue: { current: Promise.resolve(true) },
        onCorrectionsChange: async () => null,
        saveNow: async () => null,
        retryCorrections: async () => undefined,
        downloadUnsavedCorrections: () => undefined,
        hasDropped: false,
        downloadDropped: () => undefined,
        readAgain: () => undefined,
      },
      onReload: () => undefined,
      headingHidden: true,
      naming: { draftKey: { ownerId: "user-1", name: "names:run-1" }, thing: "dokumentet", toReceiver: false, hasDocument: true, participants: [] },
    }),
  );
  assert.deepEqual(
    names(html).filter((name) => /^(Namnge talare|Kopiera transkriberingen|Ladda ner som text, transkriberingen)$/.test(name)),
    ["Namnge talare", "Kopiera transkriberingen", "Ladda ner som text, transkriberingen"],
  );
  // From the speakers' word to the download, one row: the filter (a group) only after it.
  const row = html.slice(html.indexOf(">Talare<"), html.indexOf("Ladda ner som text</"));
  assert.ok(row.length > 0 && !/role="group"/.test(row), "the speakers' word, Namnge talare and the two in one row");
  assert.match(html, /<h2[^>]*id="run-transcript"[^>]*>Transkribering<\/h2>/, "the card's heading, heard");
});

test("a finished run whose result could not be read says so and offers to read it again, never 'klart'", () => {
  const html = markup(
    createElement(RunUnread, { message: "Servern kunde inte nås just nu. Försök igen om en stund.", onRetry: () => undefined }),
  );
  assert.match(html, /<h1[^>]*>Resultatet kunde inte hämtas<\/h1>/);
  assert.match(html, /Servern kunde inte nås just nu\./);
  // The design system's button holds a live region after its label.
  assert.match(html, /<button[^>]*>(?:(?!<\/button>).)*Försök igen(?:<[^>]+>)*<\/button>/);
  assert.match(html, /href="\/flows"/);
  assert.doesNotMatch(html, /klart|Dokumentet/i);
});

function transcriptView(overrides: Record<string, unknown>) {
  return markup(
    createElement(RunTranscriptView, {
      flowId: "flow-1",
      runId: "run-1",
      fileName: "transkribering.txt",
      transcript: {
        pending: false,
        speakerReviews: [],
        correctionProblem: null,
        segments: [{ fileIndex: 0, start: 0, end: 300, speaker: null, text: "Välkomna till mötet." }],
        fromMetadata: false,
        fileIds: [],
        stepId: "step-1",
        corrections: EMPTY_CORRECTIONS,
        speakerNames: {},
        textPreview: false,
        wordTimingFailed: false,
        ...overrides,
      } as TranscriptContext,
      confirmedWords: new Set<string>(),
      editing: {
        corrections: EMPTY_CORRECTIONS,
        saveState: "idle" as const,
        localError: null,
        saveQueue: { current: Promise.resolve(true) },
        onCorrectionsChange: async () => null,
        saveNow: async () => null,
        retryCorrections: async () => undefined,
        downloadUnsavedCorrections: () => undefined,
        hasDropped: false,
        downloadDropped: () => undefined,
        readAgain: () => undefined,
      },
      onReload: () => undefined,
    }),
  );
}

test("a preview of a longer transcript says so and is neither copied nor downloaded as the whole", () => {
  const html = transcriptView({ textPreview: true });
  assert.match(html, /Förhandsvisning, hela transkriberingen kunde inte hämtas/);
  assert.deepEqual(exportButtons(html), [["Kopiera transkriberingen", true], ["Ladda ner som text, transkriberingen", true]]);
  assert.ok(names(html).includes("Läs in igen"));
});

test("words the flow's service could not time are said quietly, only where there is audio to click into", () => {
  const note = /Ordtiderna kunde inte tas fram den här gången\. Ett klick i texten spelar från början av avsnittet\./;
  assert.match(transcriptView({ wordTimingFailed: true, fileIds: ["file-1"] }), note);
  assert.doesNotMatch(transcriptView({ wordTimingFailed: true, fileIds: [] }), note, "no audio, no click to explain");
  assert.doesNotMatch(transcriptView({ fileIds: ["file-1"] }), note, "a flow without a service chose text only");
});

test("a transcript that could not be read shows why and Läs in igen, even with nothing to show", () => {
  const html = transcriptView({ segments: [], correctionProblem: "Kunde inte läsa transkriberingens underlag. Ladda om sidan innan du godkänner." });
  assert.match(html, /Kunde inte läsa transkriberingens underlag/);
  assert.deepEqual(names(html), ["Läs in igen"]);
  const empty = transcriptView({ segments: [] });
  assert.match(empty, /Inget tal hittades i ljudet\./, "read and empty: said where the transcript stands, not an empty panel");
  assert.deepEqual(names(empty), []);
});

test("a transcript still being read shows only skeletons the screen reader skips", () => {
  const html = transcriptView({ pending: true, segments: [] });
  assert.match(html, /^<div[^>]*aria-hidden="true"/, "hidden from the start");
  assert.deepEqual(names(html), []);
  assert.equal(html.replace(/<[^>]*>/g, ""), "", "no words, no heading");
});

test("the stage is said once: read out from its status region, shown by the step list where there is one", () => {
  const html = markup(createElement(RunProgress, { flowName: "Nämndmöte", steps: running, stage: "Tar fram texten", onCancel: async () => undefined }));
  assert.equal(text(html).split("Tar fram texten").length - 1, 1, "once in the page's text");
  assert.ok(statuses(html).some((status) => status === "Tar fram texten"), "and that once is the status region");
});
