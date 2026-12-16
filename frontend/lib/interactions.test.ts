import assert from "node:assert/strict";
import test from "node:test";

import { button, installDom, mount, type } from "./test-dom";
import { EarlierRunsList } from "./earlier-runs";
import { withRouter } from "./test-router";

installDom();

test("participants: moving from the field to Lägg till and on keeps the typed name", async () => {
  const { createElement } = await import("react");
  const { ParticipantsInput } = await import("../components/flow/ParticipantsInput");
  const changes: string[][] = [];
  const outside = document.createElement("button");
  document.body.append(outside);
  const view = await mount(
    createElement(ParticipantsInput, { label: "Deltagare", fieldName: "namn", names: [], onChange: (names: string[]) => changes.push(names), suggestions: [] }),
  );
  const field = view.container.querySelector<HTMLInputElement>('[data-detail-field="namn"]')!;
  assert.equal(button(view.container, "Lägg till")?.disabled, true, "Lägg till is there, and off, while nothing is typed");
  await view.act(async () => field.focus());
  await view.act(async () => type(field, "Anna Berg"));
  const add = button(view.container, "Lägg till")!;
  assert.equal(add.disabled, false, "and on while a name is typed");
  // Tab to the button: not yet added, the button adds it.
  await view.act(async () => add.focus());
  assert.deepEqual(changes, []);
  // Tab on past it: the name is not lost.
  await view.act(async () => outside.focus());
  assert.deepEqual(changes, [["Anna Berg"]]);
  await view.unmount();
  outside.remove();
});

test("participants: a name typed when the field goes (a tablet turned moves the flow's details) is kept", async () => {
  const { createElement } = await import("react");
  const { ParticipantsInput } = await import("../components/flow/ParticipantsInput");
  const changes: string[][] = [];
  const view = await mount(
    createElement(ParticipantsInput, { label: "Deltagare", fieldName: "namn3", names: [], onChange: (names: string[]) => changes.push(names), suggestions: [] }),
  );
  const field = view.container.querySelector<HTMLInputElement>('[data-detail-field="namn3"]')!;
  await view.act(async () => field.focus());
  await view.act(async () => type(field, "Anna Berg"));
  await view.unmount();
  assert.deepEqual(changes, [["Anna Berg"]]);
});

test("participants: Tab to Lägg till and Enter adds the name, and focus goes back to the field", async () => {
  const { createElement } = await import("react");
  const { ParticipantsInput } = await import("../components/flow/ParticipantsInput");
  const changes: string[][] = [];
  const view = await mount(
    createElement(ParticipantsInput, { label: "Deltagare", fieldName: "namn2", names: [], onChange: (names: string[]) => changes.push(names), suggestions: [] }),
  );
  const field = view.container.querySelector<HTMLInputElement>('[data-detail-field="namn2"]')!;
  await view.act(async () => field.focus());
  await view.act(async () => type(field, "Erik Lund"));
  const add = button(view.container, "Lägg till")!;
  await view.act(async () => add.focus());
  await view.act(async () => add.click());
  assert.deepEqual(changes, [["Erik Lund"]], "added once");
  assert.equal(document.activeElement, field);
  assert.equal(add.disabled, true, "and Lägg till is off again, beside the empty field");
  await view.unmount();
});

/** A participants field with a record of what it hands back, the browser's own typing and pasting done to its input. */
async function mountParticipants(suggestions: string[] = []) {
  const { createElement } = await import("react");
  const { ParticipantsInput } = await import("../components/flow/ParticipantsInput");
  const changes: string[][] = [];
  const view = await mount(
    createElement(ParticipantsInput, { label: "Deltagare", fieldName: "namn3", names: [], onChange: (names: string[]) => changes.push(names), suggestions }),
  );
  const field = view.container.querySelector<HTMLInputElement>('[data-detail-field="namn3"]')!;
  return { view, field, changes };
}

test("participants: a pasted list is split on commas, semicolons and line breaks, and one name without a separator is typed as usual", async () => {
  const { view, field, changes } = await mountParticipants();
  const paste = (text: string) => {
    const event = new window.Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: { getData: () => text } });
    field.dispatchEvent(event);
    return event.defaultPrevented;
  };
  await view.act(async () => field.focus());
  let prevented = true;
  await view.act(async () => {
    prevented = paste("Anna Berg");
  });
  assert.equal(prevented, false, "a single name is left for the field to take");
  assert.deepEqual(changes, []);
  await view.act(async () => void paste("Anna Berg, Erik Lund;Sara Holm\nanna berg"));
  // Added once each: a name already there, in another case, is not added again.
  assert.deepEqual(changes.at(-1), ["Anna Berg", "Erik Lund", "Sara Holm"]);
  await view.unmount();
});

test("participants: a name picked from the browser's suggestions is added at once, a typed one waits for its comma", async () => {
  const { view, field, changes } = await mountParticipants(["Sara Holm"]);
  const typeAs = (value: string, inputType: string) => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new window.InputEvent("input", { bubbles: true, inputType }));
  };
  await view.act(async () => typeAs("sara holm", "insertText"));
  assert.deepEqual(changes, [], "typed in full, it is still only text");
  await view.act(async () => typeAs("Sara Holm", "insertReplacementText"));
  assert.deepEqual(changes.at(-1), ["Sara Holm"], "picked from the list: added, as typed in the list");
  assert.equal(field.value, "");
  await view.unmount();
});

async function mountEditableTranscript(onChange: (next: unknown) => void) {
  const { createElement } = await import("react");
  const { TranscriptPlayer } = await import("../components/TranscriptPlayer");
  const view = await mount(
    createElement(TranscriptPlayer, {
      segments: [
        { fileIndex: 0, start: 0, end: 2, speaker: "SPEAKER_00", text: "Välkomna till mötet." },
        { fileIndex: 0, start: 2, end: 4, speaker: "SPEAKER_01", text: "Tack, vi börjar." },
      ],
      fileCount: 0,
      audioSrcFor: () => "",
      speakerNames: {},
      textFallback: "",
      reviewEnabled: false,
      editable: true,
      corrections: { occurrences: [], speaker_edits: [], revision: null },
      onCorrectionsChange: onChange,
    }),
  );
  await view.act(async () => button(view.container, "Rätta repliken från 0:00")!.click());
  const { computeAccessibleName } = await import("dom-accessibility-api");
  const editor = [...view.container.querySelectorAll<HTMLTextAreaElement>("textarea")].find((area) => computeAccessibleName(area) === "Rätta repliken från 0:00")!;
  assert.ok(editor, "the line editor is open");
  await view.act(async () => type(editor, "Välkomna allihop."));
  return { view, editor };
}

test("transcript: while one of its text fields has the focus the player says so, so a touch screen's dock stays in the text", async () => {
  const { view, editor } = await mountEditableTranscript(() => undefined);
  const player = view.container.querySelector<HTMLElement>('section[aria-label="Inspelning och transkribering"]')!;
  assert.ok(player.hasAttribute("data-typing"), "a line's editor");
  await view.act(async () => button(view.container, "Avbryt")!.focus());
  assert.ok(!player.hasAttribute("data-typing"), "the editor's own button types nothing");
  await view.act(async () => editor.focus());
  await view.act(async () => void editor.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  assert.equal(view.container.querySelector("textarea"), null, "closed from inside");
  assert.ok(!player.hasAttribute("data-typing"), "the focus is back on the passage's Rätta");
  const { computeAccessibleName } = await import("dom-accessibility-api");
  const search = [...view.container.querySelectorAll<HTMLInputElement>("input")].find((input) => computeAccessibleName(input) === "Sök i transkriberingen")!;
  await view.act(async () => search.focus());
  assert.ok(player.hasAttribute("data-typing"), "the search");
  const outside = document.createElement("button");
  document.body.append(outside);
  await view.act(async () => outside.focus());
  assert.ok(!player.hasAttribute("data-typing"), "the focus left the player");
  await view.unmount();
  outside.remove();
});

test("transcript: Tab to Avbryt and activate it leaves the text as it was", async () => {
  const changes: unknown[] = [];
  const { view } = await mountEditableTranscript((next) => changes.push(next));
  const cancel = button(view.container, "Avbryt")!;
  await view.act(async () => cancel.focus());
  assert.deepEqual(changes, [], "moving to the editor's own buttons saves nothing");
  assert.ok(button(view.container, "Avbryt"), "the editor stays open");
  await view.act(async () => cancel.click());
  assert.deepEqual(changes, []);
  assert.equal(view.container.querySelector("textarea"), null, "closed, unchanged");
  await view.unmount();
});

test("transcript: Tab to Spara and activate it saves once; leaving the editor saves too", async () => {
  const saved: unknown[] = [];
  const { view } = await mountEditableTranscript((next) => saved.push(next));
  const save = button(view.container, "Spara")!;
  await view.act(async () => save.focus());
  assert.deepEqual(saved, []);
  await view.act(async () => save.click());
  assert.equal(saved.length, 1);
  await view.unmount();

  const left: unknown[] = [];
  const outside = document.createElement("button");
  document.body.append(outside);
  const again = await mountEditableTranscript((next) => left.push(next));
  await again.view.act(async () => outside.focus());
  assert.equal(left.length, 1, "focus leaving the whole editor saves the edit");
  await again.view.unmount();
  outside.remove();
});

test("transcript: the search is no word to correct, and a phone's key says Sök; Enter steps to the next hit", async () => {
  const { view } = await mountEditableTranscript(() => undefined);
  const { computeAccessibleName } = await import("dom-accessibility-api");
  const search = [...view.container.querySelectorAll<HTMLInputElement>("input")].find((input) => computeAccessibleName(input) === "Sök i transkriberingen")!;
  const hints = Object.fromEntries(["autocorrect", "autocapitalize", "spellcheck", "enterkeyhint"].map((name) => [name, search.getAttribute(name)]));
  assert.deepEqual(hints, { autocorrect: "off", autocapitalize: "none", spellcheck: "false", enterkeyhint: "search" });
  await view.act(async () => type(search, "t"));
  const status = () => [...view.container.querySelectorAll("span, p")].map((el) => el.textContent).find((words) => /^\d+ av \d+$/.test(words ?? ""));
  const total = /^1 av (\d+)$/.exec(status() ?? "")?.[1];
  assert.ok(Number(total) > 1, "several hits to step through");
  await view.act(async () => void search.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  assert.equal(status(), `2 av ${total}`, "Enter steps to the next hit");
  await view.unmount();
});

test("transcript: a line editor's key says Klar, as Enter saves the line", async () => {
  const saved: unknown[] = [];
  const { view, editor } = await mountEditableTranscript((next) => saved.push(next));
  assert.equal(editor.getAttribute("enterkeyhint"), "done");
  await view.act(async () => void editor.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  assert.equal(saved.length, 1, "Enter saves");
  assert.equal(view.container.querySelector("textarea"), null, "and closes the editor");
  await view.unmount();
});

test("transcript: closing a line's editor from inside it gives the focus back to that passage's Rätta", async () => {
  for (const close of ["Enter", "Escape", "Spara", "Avbryt"]) {
    const { view, editor } = await mountEditableTranscript(() => undefined);
    await view.act(async () => {
      if (close === "Enter" || close === "Escape") editor.dispatchEvent(new window.KeyboardEvent("keydown", { key: close, bubbles: true }));
      else {
        button(view.container, close)!.focus();
        button(view.container, close)!.click();
      }
    });
    assert.equal(view.container.querySelector("textarea"), null, `${close} closes the editor`);
    const focused = document.activeElement;
    assert.ok(focused === button(view.container, "Rätta repliken från 0:00"), `${close}: focus on ${focused?.tagName} "${focused?.textContent}"`);
    await view.unmount();
  }
  // Leaving the editor for another control keeps the focus there.
  const outside = document.createElement("button");
  document.body.append(outside);
  const { view } = await mountEditableTranscript(() => undefined);
  await view.act(async () => outside.focus());
  assert.ok(document.activeElement === outside);
  await view.unmount();
  outside.remove();
});

test("a choice field keeps every option Eneo sends, also one that reads like 'no choice'", async () => {
  const { createElement } = await import("react");
  const { DetailsForm } = await import("../components/flow/DetailsForm");
  const changes: [string, unknown][] = [];
  const mountWith = (value: string) =>
    mount(
      createElement(DetailsForm, {
        fields: [{ name: "svar", label: "Svar", type: "select", options: ["inget-val", "Ja", "opt:0"], required: false }],
        details: { svar: value },
        invalid: [],
        onChange: (name: string, next: unknown) => changes.push([name, next]),
        suggestions: [],
        onNamesAdded: () => {},
      }),
    );
  const open = async (view: Awaited<ReturnType<typeof mountWith>>) => {
    const trigger = view.container.querySelector<HTMLButtonElement>('[data-detail-field="svar"]')!;
    await view.act(async () => trigger.click());
    return [...document.querySelectorAll<HTMLElement>('[role="option"]')];
  };

  const chosen = await mountWith("inget-val");
  assert.equal(chosen.container.querySelector('[data-detail-field="svar"]')?.textContent?.trim(), "inget-val", "the chosen option, not 'no choice'");
  assert.deepEqual((await open(chosen)).map((option) => option.textContent?.trim()), ["Inget val", "inget-val", "Ja", "opt:0"]);
  await chosen.unmount();

  // Choosing each one hands back its own value, and "Inget val" the empty one.
  for (const [start, label, expected] of [
    ["", "opt:0", "opt:0"],
    ["", "Ja", "Ja"],
    ["", "inget-val", "inget-val"],
    ["Ja", "Inget val", ""],
  ] as const) {
    const view = await mountWith(start);
    const option = (await open(view)).find((o) => o.textContent?.trim() === label)!;
    await view.act(async () => option.click());
    assert.deepEqual(changes.at(-1), ["svar", expected], label);
    await view.unmount();
  }
});

test("a refused start puts focus on the first detail that blocks it, whatever kind of field it is", async () => {
  const { createElement } = await import("react");
  const { DetailsForm, createDocument } = await import("../components/flow/DetailsForm");
  const fields = [
    { name: "arende", label: "Ärende", type: "text", required: true },
    { name: "typ", label: "Mötestyp", type: "select", options: ["Nämnd", "Styrelse"], required: true },
    { name: "deltagare", label: "Deltagare", type: "list", required: true },
    { name: "livsomraden", label: "Livsområden", type: "multiselect", options: ["Lärande", "Rörlighet"], required: true },
  ] as import("./api").FormField[];
  const view = await mount(
    createElement(DetailsForm, { fields, details: {}, invalid: [], onChange: () => {}, suggestions: [], onNamesAdded: () => {} }),
  );
  for (const [name, role] of [["arende", "INPUT"], ["typ", "BUTTON"], ["deltagare", "INPUT"], ["livsomraden", "INPUT"]] as const) {
    const session = { createDocument: async () => false, getSnapshot: () => ({ invalid: [name], missingFiles: [] }) } as unknown as import("./flow-session").FlowSession;
    await view.act(async () => {
      await createDocument(session);
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
    assert.equal(document.activeElement?.tagName, role, name);
    assert.equal(document.activeElement?.closest("[data-detail-field], [role=group]")?.querySelector("[data-detail-field]")?.getAttribute("data-detail-field") ?? document.activeElement?.closest("[data-detail-field]")?.getAttribute("data-detail-field"), name);
  }
  await view.unmount();
});

test("a multiple choice is a checkbox per option: each press adds to or takes from what is chosen", async () => {
  const { createElement, useState } = await import("react");
  const { DetailsForm } = await import("../components/flow/DetailsForm");
  const fields = [{ name: "livsomraden", label: "Livsområden", type: "multiselect", options: ["Lärande", "Kommunikation", "Rörlighet"], required: false }] as import("./api").FormField[];
  const sent: unknown[] = [];
  function Form() {
    const [details, setDetails] = useState<Record<string, string | string[]>>({});
    return createElement(DetailsForm, {
      fields,
      details,
      invalid: [],
      onChange: (name, value) => {
        sent.push(value);
        setDetails({ ...details, [name]: value });
      },
      suggestions: [],
      onNamesAdded: () => {},
    });
  }
  const view = await mount(createElement(Form));
  const boxes = () => [...view.container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
  assert.equal(boxes().length, 3);
  assert.equal(view.container.querySelector('input[type="text"]'), null, "no field to type the options in");
  await view.act(async () => boxes()[2].click());
  await view.act(async () => boxes()[0].click());
  await view.act(async () => boxes()[2].click());
  assert.deepEqual(sent.map((value) => [...(value as string[])].sort()), [["Rörlighet"], ["Lärande", "Rörlighet"], ["Lärande"]]);
  await view.unmount();
});

test("the microphone test uses the device recording will use, and shows it, also before the names are known", async () => {
  const { createElement } = await import("react");
  const { MicrophoneCheck } = await import("../components/flow/MicrophoneCheck");
  let allowed = false;
  const asked: MediaStreamConstraints[] = [];
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: {
      addEventListener() {},
      removeEventListener() {},
      enumerateDevices: async () =>
        [
          ["default", "Standard – MacBook Pro-mikrofon", "g1"],
          ["mac", "MacBook Pro-mikrofon", "g1"],
          ["usb", "Jabra Speak 510", "g2"],
        ].map(([deviceId, label, groupId]) => ({
          kind: "audioinput",
          deviceId: allowed ? deviceId : "",
          label: allowed ? label : "",
          groupId,
        })),
      getUserMedia: async (constraints: MediaStreamConstraints) => {
        asked.push(constraints);
        allowed = true;
        return { getTracks: () => [{ stop() {} }], getAudioTracks: () => [] };
      },
    },
  });
  localStorage.setItem("tal-till-text:microphone", "usb");
  const view = await mount(createElement(MicrophoneCheck, { active: true }));
  const trigger = () => view.container.querySelector<HTMLButtonElement>('[role="combobox"]')!.textContent?.trim();
  assert.equal(trigger(), "Senast vald mikrofon", "the remembered choice, before the browser names it");

  await view.act(async () => button(view.container, "Testa mikrofonen")!.click());
  await view.act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  assert.deepEqual((asked[0].audio as MediaTrackConstraints).deviceId, { ideal: "usb" }, "as recording asks for it");
  assert.equal(trigger(), "Jabra Speak 510", "the device under test, by name");
  await view.unmount();
  localStorage.clear();
});

/** A microphone the browser has, by what it answers: devices (named once allowed) and what asking for one does. */
function stubMicrophones(devices: [string, string][], getUserMedia: () => Promise<unknown>) {
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: {
      addEventListener() {},
      removeEventListener() {},
      enumerateDevices: async () => devices.map(([deviceId, label]) => ({ kind: "audioinput", deviceId, label, groupId: deviceId })),
      getUserMedia,
    },
  });
}

/** A microphone stream whose tracks a test can look at. */
function listeningStream() {
  const track = { stopped: false, stop() { this.stopped = true; } };
  return { track, stream: { getTracks: () => [track], getAudioTracks: () => [] } };
}

test("the tips for good sound are folded under the microphone's test, and there only where they are given", async () => {
  const { createElement } = await import("react");
  const { MicrophoneCheck } = await import("../components/flow/MicrophoneCheck");
  stubMicrophones([["usb", "Jabra Speak 510"]], () => new Promise(() => undefined));
  const tips = ["Ställ en enhet mitt på bordet.", "Stäng dörrar och fönster om du kan."];
  const view = await mount(createElement(MicrophoneCheck, { active: true, tips }));
  const fold = button(view.container, "Tips för bra ljud")!;
  assert.equal(fold.getAttribute("aria-expanded"), "false", "folded");
  await view.act(async () => fold.click());
  assert.deepEqual([...view.container.querySelectorAll("ul li")].map((li) => li.textContent), tips);
  await view.unmount();
  const without = await mount(createElement(MicrophoneCheck, { active: true }));
  assert.equal(button(without.container, "Tips för bra ljud"), null, "no tips, no fold");
  await without.unmount();
});

test("Visa alla under the latest runs brings the whole list's heading into view and gives it the focus", async () => {
  const { createElement, Fragment } = await import("react");
  const { EarlierRuns, LatestRuns } = await import("../components/flow/EarlierRuns");
  const { latestRuns } = await import("./earlier-runs");
  const run = (id: string) => ({ id, flow_id: "flow-1", status: "completed", created_at: "2026-10-27T10:35:00Z" });
  const list = { runs: ["a", "b", "c", "d"].map(run), hasMore: false, loading: false, failed: null };
  const scrolled: Element[] = [];
  const realScroll = window.HTMLElement.prototype.scrollIntoView;
  window.HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
    scrolled.push(this);
  };
  try {
    const view = await mount(
      createElement(
        Fragment,
        null,
        createElement(LatestRuns, { runs: latestRuns(list.runs), waiting: 0, more: true, onOpen: () => undefined }),
        createElement(EarlierRuns, { list, onOpen: () => undefined }),
      ),
    );
    await view.act(async () => button(view.container, "Visa alla körningar")!.click());
    const heading = view.container.querySelector("#earlier-runs");
    assert.deepEqual(scrolled, [heading], "the list's heading is brought into view");
    assert.equal(document.activeElement, heading, "and has the focus");
    await view.unmount();
  } finally {
    window.HTMLElement.prototype.scrollIntoView = realScroll;
  }
});

test("a microphone the browser grants after Sluta testa is let go at once, not turned on again", async () => {
  const { createElement } = await import("react");
  const { MicrophoneCheck } = await import("../components/flow/MicrophoneCheck");
  const first = listeningStream();
  const late = listeningStream();
  const grants: Array<(stream: unknown) => void> = [];
  stubMicrophones([["usb", "Jabra Speak 510"]], () => new Promise((resolve) => grants.push(resolve)));
  const view = await mount(createElement(MicrophoneCheck, { active: true }));
  const settleAll = () => view.act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

  await view.act(async () => button(view.container, "Testa mikrofonen")!.click()); // asks the browser...
  // ...and again before it has answered, after Sluta testa: the test is under way while the browser asks.
  await view.act(async () => button(view.container, "Sluta testa")!.click());
  await view.act(async () => button(view.container, "Testa mikrofonen")!.click());
  assert.equal(grants.length, 2, "two requests are pending");
  await view.act(async () => grants[1](first.stream)); // the newer one answers first and is under test
  await settleAll();
  assert.ok(button(view.container, "Sluta testa"), "it is under test");

  await view.act(async () => button(view.container, "Sluta testa")!.click());
  assert.equal(first.track.stopped, true, "Sluta testa lets that one go");
  await view.act(async () => grants[0](late.stream)); // the older request, still pending, answers now
  await settleAll();
  assert.equal(late.track.stopped, true, "the one that arrives after it is let go at once");
  assert.ok(button(view.container, "Testa mikrofonen"), "and nothing is under test");
  assert.equal(button(view.container, "Sluta testa"), null);
  await view.unmount();
});

test("a microphone request that a newer one has replaced is let go when it arrives, and the newer one is the test", async () => {
  const { createElement } = await import("react");
  const { MicrophoneCheck } = await import("../components/flow/MicrophoneCheck");
  const older = listeningStream();
  const newer = listeningStream();
  const grants: Array<(stream: unknown) => void> = [];
  stubMicrophones([["usb", "Jabra Speak 510"]], () => new Promise((resolve) => grants.push(resolve)));
  const view = await mount(createElement(MicrophoneCheck, { active: true }));
  await view.act(async () => button(view.container, "Testa mikrofonen")!.click());
  await view.act(async () => button(view.container, "Sluta testa")!.click());
  await view.act(async () => button(view.container, "Testa mikrofonen")!.click());

  await view.act(async () => grants[1](newer.stream)); // the newer answers first
  await view.act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  await view.act(async () => grants[0](older.stream)); // the older one, too late
  await view.act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  assert.equal(older.track.stopped, true, "the replaced request's microphone is let go");
  assert.equal(newer.track.stopped, false, "the test runs on the newer one");
  assert.ok(button(view.container, "Sluta testa"));
  await view.unmount();
  assert.equal(newer.track.stopped, true, "and the page going lets that go too");
});

test("a request that failed after Sluta testa says nothing", async () => {
  const { createElement } = await import("react");
  const { MicrophoneCheck } = await import("../components/flow/MicrophoneCheck");
  const first = listeningStream();
  const grants: Array<{ ok: (stream: unknown) => void; fail: (error: unknown) => void }> = [];
  stubMicrophones([["usb", "Jabra Speak 510"]], () => new Promise((ok, fail) => grants.push({ ok, fail })));
  const view = await mount(createElement(MicrophoneCheck, { active: true }));
  await view.act(async () => button(view.container, "Testa mikrofonen")!.click());
  await view.act(async () => button(view.container, "Sluta testa")!.click());
  await view.act(async () => button(view.container, "Testa mikrofonen")!.click());
  await view.act(async () => grants[1].ok(first.stream));
  await view.act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  await view.act(async () => button(view.container, "Sluta testa")!.click());
  await view.act(async () => grants[0].fail(new DOMException("denied", "NotAllowedError")));
  await view.act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  assert.doesNotMatch(view.container.textContent ?? "", /Mikrofonen är blockerad/, "a test that was ended has no error to show");
  await view.unmount();
});

test("a microphone the browser refuses is said with what to do, and Försök igen asks again", async () => {
  const { createElement } = await import("react");
  const { MicrophoneCheck } = await import("../components/flow/MicrophoneCheck");
  let asked = 0;
  stubMicrophones([], async () => {
    asked += 1;
    throw new DOMException("denied", "NotAllowedError");
  });
  const view = await mount(createElement(MicrophoneCheck, { active: true }));
  await view.act(async () => button(view.container, "Testa mikrofonen")!.click());
  await view.act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  assert.match(view.container.textContent ?? "", /Mikrofonen är blockerad\.Tillåt mikrofonen för den här sidan i webbläsaren/);
  assert.equal(button(view.container, "Testa mikrofonen") !== null, true, "no test is running");
  await view.act(async () => button(view.container, "Försök igen")!.click());
  assert.equal(asked, 2);
  await view.unmount();
});

test("a remembered microphone that is gone falls back to Standard and says so", async () => {
  const { createElement } = await import("react");
  const { MicrophoneCheck } = await import("../components/flow/MicrophoneCheck");
  stubMicrophones(
    [["default", "Standard – Inbyggd mikrofon"], ["mac", "Inbyggd mikrofon"]],
    async () => ({ getTracks: () => [], getAudioTracks: () => [] }),
  );
  localStorage.setItem("tal-till-text:microphone", "gone");
  const view = await mount(createElement(MicrophoneCheck, { active: true }));
  await view.act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  assert.match(view.container.textContent ?? "", /Den valda mikrofonen hittades inte\. Standard används\./);
  await view.unmount();
  localStorage.clear();
});

test("the microphone test lets go of the microphone when recording starts", async () => {
  const { createElement, useState } = await import("react");
  const { MicrophoneCheck } = await import("../components/flow/MicrophoneCheck");
  let stopped = 0;
  stubMicrophones([["default", "Standard"]], async () => ({ getTracks: () => [{ stop: () => (stopped += 1) }], getAudioTracks: () => [] }));
  let setActive: (on: boolean) => void = () => {};
  function Page() {
    const [active, set] = useState(true);
    setActive = set;
    return createElement(MicrophoneCheck, { active });
  }
  const view = await mount(createElement(Page));
  await view.act(async () => button(view.container, "Testa mikrofonen")!.click());
  await view.act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  assert.ok(button(view.container, "Sluta testa"), "the test is running");
  assert.equal(stopped, 0);
  await view.act(async () => setActive(false));
  assert.equal(stopped, 1, "the recording gets the microphone");
  assert.ok(button(view.container, "Testa mikrofonen"));
  await view.unmount();
});

test("earlier runs: Visa fler körningar puts the focus on the first run it added, so the keyboard goes on from there", async () => {
  const { createElement, useState } = await import("react");
  const { EarlierRuns } = await import("../components/flow/EarlierRuns");
  const run = (id: string) => ({ id, flow_id: "flow-1", status: "completed", created_at: new Date().toISOString() });
  function Page() {
    const [runs, setRuns] = useState([run("a")]);
    return createElement(EarlierRuns, {
      list: { runs, hasMore: runs.length < 3, loading: false, failed: null },
      onOpen: () => {},
      onMore: () => setRuns([run("a"), run("b"), run("c")]),
    });
  }
  const view = await mount(createElement(Page));
  await view.act(async () => button(view.container, "Visa fler körningar")!.click());
  const opens = [...view.container.querySelectorAll("[data-open-run]")];
  assert.equal(opens.length, 3);
  assert.equal(document.activeElement, opens[1], "the first of the added runs, not the top of the list");
  assert.equal(button(view.container, "Visa fler körningar"), null, "all shown: no more to show");
  await view.unmount();
});

test("upload: the whole drop zone opens the file chooser, the chooser knows the flow's extensions, and the zone is no extra Tab stop", async () => {
  const { createElement, createRef } = await import("react");
  const { UploadPanel } = await import("../components/flow/UploadPanel");
  const inputRef = createRef<HTMLInputElement>();
  const chosen: string[] = [];
  const step = { step_id: "step-audio", input_format: "audio", accepted_mimetypes: ["audio/mpeg", "audio/ogg"] };
  const view = await mount(
    createElement(UploadPanel, { step, file: null, inputRef, onChoose: (file: File) => chosen.push(file.name) }),
  );
  const input = inputRef.current!;
  let opened = 0;
  input.addEventListener("click", () => (opened += 1));

  const zone = view.container.querySelector<HTMLElement>("[data-drop-zone]")!;
  await view.act(async () => zone.querySelector("span")!.click());
  assert.equal(opened, 1, "a click anywhere on the zone opens the chooser");
  assert.equal(input.accept, "audio/mpeg,.mp3,audio/ogg,.ogg,.oga");
  assert.equal(zone.tabIndex, -1, "the zone takes no focus: the primary button is the one keyboard stop");
  assert.equal(input.tabIndex, -1);

  Object.defineProperty(input, "files", { value: [new File(["ljud"], "mote.mp3")], configurable: true });
  await view.act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
  assert.deepEqual(chosen, ["mote.mp3"]);
  await view.unmount();
});

/** Two upload fields over files a page holds: Underlag takes many documents, ASI one. */
async function uploadFields(missing: string[] = []) {
  const { createElement, useState } = await import("react");
  const { UploadFields } = await import("../components/flow/UploadFields");
  type Chosen = import("./flow-session").ChosenFile;
  const steps = [
    { step_id: "step-underlag", step_order: 1, input_format: "document", label: "Underlag", description: "Utredningens underlag", required: false, max_files: 1000, accepted_mimetypes: ["application/pdf"] },
    { step_id: "step-asi", step_order: 2, input_format: "document", label: "ASI", description: "Ladda upp ASI-intervjun.", max_files: 1, max_file_size_bytes: 1024, accepted_mimetypes: ["application/pdf"] },
  ];
  const calls: string[] = [];
  function Fields() {
    const [files, setFiles] = useState<Record<string, Chosen[]>>({});
    return createElement(UploadFields, {
      steps,
      files,
      problems: { "step-underlag": "”bild.png” lades inte till: filtypen stöds inte." },
      missing,
      onAdd: (stepId: string, picked: File[]) => {
        calls.push(`add ${stepId}: ${picked.map((file) => file.name).join(", ")}`);
        setFiles((held) => ({ ...held, [stepId]: [...(held[stepId] ?? []), ...picked.map((file) => ({ blob: file, filename: file.name }))] }));
      },
      onRemove: (stepId: string, file: Chosen) => {
        calls.push(`remove ${stepId}: ${file.filename}`);
        setFiles((held) => ({ ...held, [stepId]: (held[stepId] ?? []).filter((other) => other !== file) }));
      },
    });
  }
  const view = await mount(createElement(Fields));
  const chooser = (stepId: string) => view.container.querySelector<HTMLInputElement>(`[data-upload-field="${stepId}"]`)!;
  const choose = async (stepId: string, names: string[]) => {
    const input = chooser(stepId);
    Object.defineProperty(input, "files", { value: names.map((name) => new File(["%PDF"], name, { type: "application/pdf" })), configurable: true });
    await view.act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
  };
  return { view, calls, chooser, choose };
}

test("upload fields: each step has its own field with the author's name and words, what it takes, and its own chooser", async () => {
  const { view, calls, chooser, choose } = await uploadFields(["step-asi"]);
  const text = view.container.textContent ?? "";
  assert.match(text, /Underlag/);
  assert.match(text, /Utredningens underlag\. Tar emot PDF, högst 1 000 filer\./, "the author's words end as a sentence before what the step takes");
  assert.match(text, /Ladda upp ASI-intervjun\. Tar emot PDF, en fil, högst 1 kB\./);
  assert.match(text, /”bild\.png” lades inte till: filtypen stöds inte\./, "what the last pick was answered stands under its field");
  assert.match(text, /Lägg till en fil för att skapa dokumentet\./, "a required field a send found empty says so");
  assert.equal(chooser("step-underlag").multiple, true);
  assert.equal(chooser("step-asi").multiple, false, "a step that takes one file offers one");
  assert.equal(chooser("step-underlag").accept, "application/pdf,.pdf");

  await choose("step-underlag", ["utredning.pdf", "samtal.pdf"]);
  await choose("step-asi", ["asi.pdf"]);
  assert.deepEqual(calls, ["add step-underlag: utredning.pdf, samtal.pdf", "add step-asi: asi.pdf"]);
  assert.ok(button(view.container, "Ta bort utredning.pdf") && button(view.container, "Ta bort samtal.pdf") && button(view.container, "Ta bort asi.pdf"), "each file has its own Ta bort");
  await view.unmount();
});

test("upload fields: Ta bort takes one file, says so, and keeps the focus in the field", async () => {
  const { uploadFieldControl } = await import("../components/flow/upload-field-controls");
  const { view, calls, choose } = await uploadFields();
  await choose("step-underlag", ["ett.pdf", "tva.pdf", "tre.pdf"]);
  const frame = () => view.act(async () => void (await new Promise((resolve) => requestAnimationFrame(resolve))));
  const remove = async (name: string) => {
    await view.act(async () => button(view.container, `Ta bort ${name}`)!.click());
    await frame();
  };

  await remove("tva.pdf");
  assert.equal(calls.at(-1), "remove step-underlag: tva.pdf");
  assert.equal(button(view.container, "Ta bort tva.pdf"), null);
  assert.equal(view.container.querySelector('[role="status"]')?.textContent, "tva.pdf togs bort.");
  assert.equal(document.activeElement, button(view.container, "Ta bort tre.pdf"), "the file that took the removed one's place");
  await remove("tre.pdf");
  assert.equal(document.activeElement, button(view.container, "Ta bort ett.pdf"), "the last file, when the one removed was last");
  await remove("ett.pdf");
  const control = uploadFieldControl("step-underlag");
  assert.ok(control, "the field has a control to return to");
  assert.equal(document.activeElement, control, "no file left: the field's own button");
  assert.equal(view.container.querySelectorAll("[data-remove-file]").length, 0);
  await view.unmount();
});

test("a refused start puts focus on the upload field that lacks a file, before any detail", async () => {
  const { createElement } = await import("react");
  const { DetailsForm, createDocument } = await import("../components/flow/DetailsForm");
  const { UploadFields } = await import("../components/flow/UploadFields");
  const { uploadFieldControl } = await import("../components/flow/upload-field-controls");
  const steps = [
    { step_id: "step-underlag", step_order: 1, input_format: "document", label: "Underlag", required: false },
    { step_id: "step-asi", step_order: 2, input_format: "document", label: "ASI" },
  ];
  const fields = [{ name: "arende", label: "Ärende", type: "text", required: true }] as import("./api").FormField[];
  const view = await mount(
    createElement(DetailsForm, {
      fields,
      details: {},
      invalid: ["arende"],
      onChange: () => {},
      suggestions: [],
      onNamesAdded: () => {},
      uploads: createElement(UploadFields, { steps, files: {}, problems: {}, missing: ["step-asi"], onAdd: () => {}, onRemove: () => {} }),
    }),
  );
  const session = { createDocument: async () => false, getSnapshot: () => ({ invalid: ["arende"], missingFiles: ["step-asi"] }) } as unknown as import("./flow-session").FlowSession;
  await view.act(async () => {
    await createDocument(session);
    await new Promise((resolve) => requestAnimationFrame(resolve));
  });
  assert.ok(uploadFieldControl("step-asi"));
  assert.equal(document.activeElement, uploadFieldControl("step-asi"), "the fields stand first in the form, so the first thing in the way is the empty one");
  await view.unmount();
});

test("upload: a file dropped on the zone is chosen, the first of several; something dragged that is no file is left alone", async () => {
  const { createElement, createRef } = await import("react");
  const { UploadPanel } = await import("../components/flow/UploadPanel");
  const chosen: string[] = [];
  const view = await mount(
    createElement(UploadPanel, { step: null, file: null, inputRef: createRef<HTMLInputElement>(), onChoose: (file: File) => chosen.push(file.name) }),
  );
  const zone = view.container.querySelector<HTMLElement>("[data-drop-zone]")!;
  const drag = (type: string, types: string[], files: File[] = []) => {
    const event = new window.Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, "dataTransfer", { value: { types, files } });
    zone.dispatchEvent(event);
    return event.defaultPrevented;
  };
  let over = true;
  await view.act(async () => {
    over = drag("dragover", ["text/plain"]);
  });
  assert.equal(over, false, "a dragged text is not taken: the browser's own handling stays");
  await view.act(async () => void drag("drop", ["text/plain"]));
  // Dropping with no file in it (the guard was only on the drag over) chooses nothing.
  assert.deepEqual(chosen, []);
  await view.act(async () => {
    over = drag("dragover", ["Files"]);
  });
  assert.equal(over, true, "a file is welcome");
  await view.act(async () => void drag("drop", ["Files"], [new File(["a"], "forst.mp3"), new File(["b"], "andra.mp3")]));
  assert.deepEqual(chosen, ["forst.mp3"], "the first file only");
  await view.unmount();
});

/** A page's router, colour mode and signed-in user, as the app gives them; `visited` is where the router went. */
async function signedIn(element: import("react").ReactElement, where?: { path?: string; entries?: string[] }) {
  const { createElement } = await import("react");
  const { AuthenticatedUserContext } = await import("../components/AuthGate");
  const { ColorModeProvider } = await import("@/kit/ColorModeProvider");
  const user = { id: "user-1", email: "anna@example.se", username: "Anna" };
  return withRouter(createElement(ColorModeProvider, null, createElement(AuthenticatedUserContext.Provider, { value: user }, element)), where);
}

const exits = (container: HTMLElement) => ({
  links: container.querySelectorAll('a[href="/flows"]').length,
  account: [...container.querySelectorAll("button")].filter((b) => b.getAttribute("aria-label")?.startsWith("Öppna konto")).length,
});

const IBIC = {
  id: "flow-6",
  name: "Genomförandeplan IBIC",
  description: "Skapar en genomförandeplan ur en utredning.",
  published_version: 2,
} as import("./api").FlowPublished;
const IBIC_CONTRACT = {
  flow_id: "flow-6",
  published_flow_version: 2,
  form_fields: [
    { name: "deltagare", label: "Deltagare", type: "list" },
    { name: "talare", label: "Antal talare", type: "text" },
    { name: "arende", label: "Ärende", type: "text" },
  ],
  steps_requiring_input: [],
} as unknown as import("./api").RunContract;

test("a run's states keep the flow's page: the way back, the flow, and the details it was started with, read only", async () => {
  const { createElement } = await import("react");
  const { FlowRunPage } = await import("../components/flow/FlowRunPage");
  const view = await mount(
    (
      await signedIn(
        createElement(
          FlowRunPage,
          { published: IBIC, contract: IBIC_CONTRACT, input: { deltagare: ["Max", "Alexander"], talare: "4", okand: "x" }, version: 2 },
          createElement("h1", null, "Dokumentet skapas"),
        ),
      )
    ).tree,
  );
  // The shell's one main region: a div with the role, not a <main> element.
  const main = view.container.querySelector('[role="main"]')!;
  const bar = view.container.querySelector('[role="banner"]')!;
  assert.ok([...bar.querySelectorAll('a[href="/flows"]')].some((a) => a.textContent?.trim() === "Alla flöden"), "the way back is the bar's");
  assert.match(main.textContent ?? "", /Genomförandeplan IBIC/);
  assert.match(main.textContent ?? "", /Skapar en genomförandeplan ur en utredning\./);
  const rows = [...main.querySelectorAll("dt")].map((dt) => `${dt.textContent}: ${dt.nextElementSibling?.textContent}`);
  assert.deepEqual(rows, ["Deltagare: Max, Alexander", "Antal talare: 4"], "the filled details in the form's order, nothing Eneo added");
  assert.equal(main.querySelectorAll("input, textarea, select").length, 0, "no editable form");
  const headings = [...view.container.querySelectorAll("h1")].map((h) => h.textContent);
  assert.deepEqual(headings, ["Dokumentet skapas"], "the state's heading stays the page's one h1");
  await view.unmount();
});

test("setup in place of a run's view focuses its heading, also for a flow that takes one kind of file; a first load does not", async () => {
  const { createElement } = await import("react");
  const { FlowInput } = await import("../components/flow/FlowInput");
  const { useFlowSession } = await import("../components/flow/useFlowSession");
  // One way to give the input (a document to upload), so there is no "Hur vill du lägga till ljudet?" to focus.
  const contract = { ...IBIC_CONTRACT, steps_requiring_input: [{ step_id: "step-doc", input_format: "document" }] } as unknown as import("./api").RunContract;
  function Setup({ afterRun }: { afterRun: boolean }) {
    const input = useFlowSession({ flowId: "flow-6", flowName: IBIC.name, ownerId: "user-1", contract });
    return createElement(FlowInput, {
      published: IBIC,
      contract,
      input,
      ownerId: "user-1",
      notice: null,
      earlier: new EarlierRunsList("flow-6", async () => ({ items: [], has_more: false, count: 0 })),
      onOpenRun: () => undefined,
      unsent: { recordings: [], unreadable: false, retry: () => undefined },
      afterRun,
    });
  }
  for (const afterRun of [false, true]) {
    const view = await mount((await signedIn(createElement(Setup, { afterRun }))).tree);
    const focused = document.activeElement;
    const where = `${focused?.tagName} "${focused?.textContent?.slice(0, 40)}"`;
    if (afterRun) assert.ok(focused?.matches("h2[data-phase-heading]") && focused.textContent === "Ladda upp", `after a run: focus on ${where}`);
    else assert.ok(focused === document.body, `first load: focus on ${where}`);
    await view.unmount();
  }
});

/**
 * The setup of a flow that takes audio, as the page mounts it in place of a run's view, with one recording made earlier
 * on the device. This browser cannot record, so the flow's one way in is a file. `publish` is Eneo saying something
 * else of the speaker labels while the page is open, and `makeReady` the earlier recording taken up to become a document.
 */
async function mountAudioSetup(
  speaker_labels: Record<string, unknown>,
  {
    step = {},
    parts = [{ index: 0, startedAt: 0, durationMs: 60_000, bytes: 240_000, chunks: 30, fileId: null }],
    state = "stopped",
    contract: extra = {},
  }: {
    step?: Record<string, unknown>;
    /** More of the run contract (what the flow ends in, say). */
    contract?: Record<string, unknown>;
    parts?: import("./recording-store").StoredRecording["parts"];
    state?: import("./recording-store").StoredRecording["state"];
  } = {},
) {
  const { createElement, useState } = await import("react");
  const { FlowInput } = await import("../components/flow/FlowInput");
  const { useFlowSession } = await import("../components/flow/useFlowSession");
  const contractWith = (labels: Record<string, unknown>) =>
    ({
      ...IBIC_CONTRACT,
      steps_requiring_input: [{ step_id: "step-audio", input_format: "audio", ...step }],
      transcription: { live: { available: false, reason: null }, speaker_labels: labels },
      ...extra,
    }) as unknown as import("./api").RunContract;
  const earlier = { id: "rec-1", ownerId: "user-1", flowId: "flow-6", flowName: IBIC.name, stepId: "step-audio", inputMode: "record", mimeType: "audio/webm", startedAt: 0, durationMs: 60_000, state, parts, runId: null } as import("./recording-store").StoredRecording;
  let publish: (labels: Record<string, unknown>) => void = () => undefined;
  let makeReady = () => {};
  function Setup() {
    const [contract, setContract] = useState(() => contractWith(speaker_labels));
    const input = useFlowSession({ flowId: "flow-6", flowName: IBIC.name, ownerId: "user-1", contract });
    publish = (labels) => setContract(contractWith(labels));
    makeReady = () => input.session.adopt(earlier);
    return createElement(FlowInput, {
      published: IBIC,
      contract,
      input,
      ownerId: "user-1",
      notice: null,
      earlier: new EarlierRunsList("flow-6", async () => ({ items: [], has_more: false, count: 0 })),
      onOpenRun: () => undefined,
      unsent: { recordings: [earlier], unreadable: false, retry: () => undefined },
      afterRun: true,
    });
  }
  const view = await mount((await signedIn(createElement(Setup))).tree);
  const audio = view.container.querySelector('section[aria-label="Ljudet"]')!;
  /** What the person can act on beside the details: each button, link and field by its words; a closed question's are not there. */
  const offered = () =>
    [...audio.querySelectorAll("button, a, input")].filter((el) => !el.closest("dialog:not([open])")).map((el) => el.textContent?.trim() || el.getAttribute("type"));
  /** The details the flow asks for, by their field names. */
  const details = () => [...view.container.querySelectorAll("[data-detail-field]")].map((el) => el.getAttribute("data-detail-field"));
  return { view, audio, offered, details, publish: (labels: Record<string, unknown>) => publish(labels), makeReady: () => makeReady() };
}

test("a flow that sends its result on says so beside the action that sends, not only in the folded overview", async () => {
  const forwarded = "Resultatet skickas vidare till en mottagare.";
  const { view, audio } = await mountAudioSetup(
    { selectable: true, required: false, default: false },
    { contract: { final_output: { output_type: "json", delivery: "outbound_http" } } },
  );
  try {
    const action = audio.querySelector('[data-docked-action]') ?? audio;
    assert.ok(action.textContent?.includes(forwarded), "beside the setup's action");
    const overview = [...document.querySelectorAll("button")].find((b) => b.textContent?.startsWith("Så fungerar det"));
    assert.equal(overview?.getAttribute("aria-expanded"), "false", "with the overview folded");
  } finally {
    await view.unmount();
  }
});

test("a flow that requires speaker labels Eneo cannot make now says so in place of every way in, and keeps an earlier recording to save", async () => {
  const usable = await mountAudioSetup({ selectable: false, required: true, default: true });
  const usual = {
    ways: usable.offered(),
    details: usable.details(),
    docked: usable.view.container.querySelector("[data-docked-action]")?.textContent ?? "",
  };
  await usable.view.unmount();
  // In one column the flow's details follow the way in, before the file (FlowInput, choiceFirst); "Så fungerar det" is
  // folded above the work, after the recording to go on with, and the action is docked at the page's bottom.
  assert.deepEqual(
    usual.ways,
    ["Skapa dokument av inspelningen", "Spara ljudfil", "Ta bort", "Så fungerar det 3 steg", "file", "text", "Lägg till", "text", "text"],
    "the flow as it is when the labels can be made",
  );
  assert.ok(usual.docked.includes("Välj ljudfil"), "its action docked");
  assert.ok(usual.details.includes("arende"), "with the details it asks for");

  const { view, audio, offered, details } = await mountAudioSetup({ selectable: false, required: true, default: true, unavailable_reason: "picked_unavailable" });
  try {
    assert.deepEqual(offered(), ["Alla flöden", "Spara ljudfil", "Ta bort"], "nothing to record, choose or send: the way to another flow, and the recording to save");
    assert.deepEqual(details(), [], "and no details to fill in for a run that cannot be made");
    const heading = audio.querySelector("h2[data-phase-heading]");
    assert.equal(heading?.textContent, "Flödet kan inte användas just nu.");
    assert.equal(document.activeElement, heading, "the state's heading takes the focus a run's view had");
    assert.equal(
      heading?.nextElementSibling?.textContent,
      "Flödet behöver märka upp talare, men tjänsten som gör det går inte att använda. Kontakta den som ansvarar för flödet.",
    );
    assert.equal(audio.querySelector('[role="alert"]'), null, "the page's own content, not an interruption");
  } finally {
    await view.unmount();
  }
});

test("optional speaker labels Eneo cannot make now are one line where the switch would be, and the flow's ways in stay", async () => {
  const line = "Talare kan inte märkas upp just nu. Transkriberingen fungerar som vanligt.";
  const usable = await mountAudioSetup({ selectable: true, required: false, default: true });
  const usual = { switch: usable.audio.querySelector('[role="switch"]') !== null, text: usable.audio.textContent ?? "", ways: usable.offered() };
  await usable.view.unmount();
  assert.equal(usual.switch, true, "Märk upp talare, while the labels can be made");
  assert.ok(!usual.text.includes(line));
  // The switch is the one thing that goes.
  const ways = usual.ways.filter((name) => name !== "checkbox");

  const { view, audio, offered } = await mountAudioSetup({ selectable: true, required: false, default: true, unavailable_reason: "picked_unavailable" });
  try {
    assert.equal(audio.querySelector('[role="switch"]'), null, "no switch that could not be kept");
    assert.equal([...audio.querySelectorAll("p")].filter((p) => p.textContent === line).length, 1);
    assert.deepEqual(offered(), ways, "every way in is still there");
  } finally {
    await view.unmount();
  }
});

test("a recording that was ready when the flow became blocked keeps Spara ljudfil and Ta bort under the reason and neither way on, and a deletion the device refuses says so", async () => {
  // A browser that records, so the ready state has "Fortsätt spela in" to offer as well.
  const microphones = Object.getOwnPropertyDescriptor(navigator, "mediaDevices");
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { addEventListener() {}, removeEventListener() {}, enumerateDevices: async () => [] } });
  const recorder = { isTypeSupported: () => true };
  Object.assign(window, { MediaRecorder: recorder });
  Object.assign(globalThis, { MediaRecorder: recorder });
  const required = { selectable: false, required: true, default: true };
  const store = await (await import("./recording-store")).recordingStore();
  const remove = store.remove;
  const { view, audio, offered, makeReady, publish } = await mountAudioSetup(required);
  try {
    await view.act(async () => makeReady());
    const before = offered();
    assert.deepEqual(before, ["Spara ljudfil", "Ta bort", "Fortsätt spela in", "Skapa dokument"], "ready, while the labels can be made: the quiet ways, then the decision");

    await view.act(async () => publish({ ...required, unavailable_reason: "picked_unavailable" }));
    assert.equal(audio.querySelector("h2")?.textContent, "Inspelningen är klar", "the recording keeps its place");
    // Neither press could do anything: the session takes no run and no new part of a flow that cannot run.
    assert.deepEqual(offered(), ["Alla flöden", "Spara ljudfil", "Ta bort"], "on to another flow, or saved or deleted");
    const reasons = [...audio.querySelectorAll('[role="alert"]')].filter((alert) => alert.textContent?.includes("Flödet kan inte användas just nu."));
    assert.equal(reasons.length, 1, "the reason, as the answer to the flow's change");
    assert.match(reasons[0].textContent ?? "", /tjänsten som gör det går inte att använda\. Kontakta den som ansvarar för flödet\./);

    // Ta bort is still the person's, and its answer is theirs to read: the device refuses the deletion.
    store.remove = async () => {
      throw new Error("the device refused");
    };
    await view.act(async () => button(audio, "Ta bort")!.click());
    await view.act(async () => button(audio.querySelector('dialog[role="alertdialog"]')!, "Ta bort")!.click());
    await view.act(async () => undefined);
    const said = [...audio.querySelectorAll('[role="alert"]')].map((alert) => alert.textContent);
    assert.ok(said.some((text) => text?.includes("Inspelningen kunde inte tas bort.") && text.includes("Försök igen.")), `the deletion's own answer, as outside a blocked flow: ${said.join(" | ")}`);
    assert.equal(audio.querySelector("h2")?.textContent, "Inspelningen är klar", "and the recording is still there");
    assert.deepEqual(offered(), ["Spara ljudfil", "Ta bort"], "to save or to delete again, and still neither way on");

    await view.act(async () => publish(required));
    assert.deepEqual(offered(), before, "and both are back when the flow can run again");
  } finally {
    store.remove = remove;
    await view.unmount();
    delete (window as { MediaRecorder?: unknown }).MediaRecorder;
    delete (globalThis as { MediaRecorder?: unknown }).MediaRecorder;
    if (microphones) Object.defineProperty(navigator, "mediaDevices", microphones);
    else delete (navigator as { mediaDevices?: unknown }).mediaDevices;
  }
});

test("Ta bort on a ready recording says it was removed without moving the page, and the focus goes to the setup's heading", async () => {
  // The device deletes it (here the fixture's recording is not this tab's own, which a browser without Web Locks refuses).
  const store = await (await import("./recording-store")).recordingStore();
  const remove = store.remove;
  store.remove = async () => undefined;
  const { view, audio, makeReady } = await mountAudioSetup({ selectable: true, required: false, default: true });
  try {
    await view.act(async () => makeReady());
    await view.act(async () => button(audio, "Ta bort")!.click());
    await view.act(async () => button(audio.querySelector('dialog[role="alertdialog"]')!, "Ta bort")!.click());
    await view.act(async () => undefined);
    const said = [...view.container.querySelectorAll('[role="status"]')].map((region) => region.textContent);
    assert.ok(said.includes("Inspelningen togs bort."), `said once it is gone: ${said.join(" | ")}`);
    // The page's announcer stands in the section (so it is heard in Strömma's room view); outside it nothing says so.
    const shown = audio.cloneNode(true) as HTMLElement;
    shown.querySelectorAll('[role="status"]').forEach((region) => region.remove());
    assert.doesNotMatch(shown.textContent ?? "", /Inspelningen togs bort\./, "said, not shown: nothing pushes the setup down");
    assert.ok(document.activeElement?.matches("[data-phase-heading]"), "with the focus on the setup's heading");
  } finally {
    store.remove = remove;
    await view.unmount();
  }
});

test("a recording a reload cut off stands first on the page in one column, under the flow's name, and in the work beside it in two", async () => {
  // A browser that records, so the cut-off recording's Fortsätt spela in is the page's filled action.
  const microphones = Object.getOwnPropertyDescriptor(navigator, "mediaDevices");
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { addEventListener() {}, removeEventListener() {}, enumerateDevices: async () => [] } });
  const recorder = { isTypeSupported: () => true };
  Object.assign(window, { MediaRecorder: recorder });
  Object.assign(globalThis, { MediaRecorder: recorder });
  const matchMedia = window.matchMedia;
  try {
    for (const twoColumns of [false, true]) {
      window.matchMedia = ((query: string) => ({ ...matchMedia(query), matches: twoColumns && query === "(min-width: 1024px)" })) as typeof window.matchMedia;
      const { view, audio } = await mountAudioSetup({ selectable: true, required: false, default: true }, { state: "recording" });
      try {
        const recovery = [...view.container.querySelectorAll('[role="region"]')].find((region) => region.textContent?.includes("Inspelningen avbröts"))!;
        const details = view.container.querySelector("[data-detail-field]")!;
        const filled = [...view.container.querySelectorAll("button")].filter((b) => b.getAttribute("data-variant") === "primary").map((b) => b.textContent?.trim());
        assert.deepEqual(filled, ["Fortsätt spela in"], "the page's one filled action");
        if (twoColumns) assert.ok(audio.contains(recovery), "in the work, beside the flow");
        else {
          assert.ok(!audio.contains(recovery) && recovery.compareDocumentPosition(details) & Node.DOCUMENT_POSITION_FOLLOWING, "above the details, under the flow's name");
          assert.equal(recovery.previousElementSibling?.firstElementChild?.tagName, "H1", "right after the flow's name and its description");
        }
      } finally {
        await view.unmount();
      }
    }
  } finally {
    window.matchMedia = matchMedia;
    delete (window as { MediaRecorder?: unknown }).MediaRecorder;
    delete (globalThis as { MediaRecorder?: unknown }).MediaRecorder;
    if (microphones) Object.defineProperty(navigator, "mediaDevices", microphones);
    else delete (navigator as { mediaDevices?: unknown }).mediaDevices;
  }
});

test("a recording the flow takes no further part of offers no Fortsätt spela in when it is ready, since that could only be refused", async () => {
  // A browser that records, so the ready state has "Fortsätt spela in" to offer.
  const microphones = Object.getOwnPropertyDescriptor(navigator, "mediaDevices");
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { addEventListener() {}, removeEventListener() {}, enumerateDevices: async () => [] } });
  const recorder = { isTypeSupported: () => true };
  Object.assign(window, { MediaRecorder: recorder });
  Object.assign(globalThis, { MediaRecorder: recorder });
  const labels = { selectable: false, required: true, default: true };
  const part = { index: 0, startedAt: 0, durationMs: 60_000, bytes: 1_000, chunks: 30, fileId: null };
  try {
    for (const [maxFiles, expected] of [
      [1, ["Spara ljudfil", "Ta bort", "Skapa dokument"]],
      [2, ["Spara ljudfil", "Ta bort", "Fortsätt spela in", "Skapa dokument"]],
    ] as const) {
      const { view, offered, makeReady } = await mountAudioSetup(labels, { step: { max_files: maxFiles }, parts: [part] });
      try {
        await view.act(async () => makeReady());
        assert.deepEqual(offered(), expected, `a flow of ${maxFiles} file(s), and a recording of one`);
      } finally {
        await view.unmount();
      }
    }
  } finally {
    delete (window as { MediaRecorder?: unknown }).MediaRecorder;
    delete (globalThis as { MediaRecorder?: unknown }).MediaRecorder;
    if (microphones) Object.defineProperty(navigator, "mediaDevices", microphones);
    else delete (navigator as { mediaDevices?: unknown }).mediaDevices;
  }
});

test("a run's tab title names its state and its flow, so tabs and history entries of different flows differ", async () => {
  const { createElement } = await import("react");
  const { RunProgress } = await import("../components/flow/RunProgress");
  const { RunFailure } = await import("../components/flow/RunFailure");
  const running = await mount(createElement(RunProgress, { flowName: "Nämndmöte", steps: [], stage: "Startar körningen", onCancel: async () => undefined }));
  assert.equal(document.title, "Dokumentet skapas · Nämndmöte · Tal till text", "the heading's own words");
  await running.unmount();
  const failed = await mount(
    createElement(RunFailure, { flowId: "flow-1", flowName: "Nämndmöte", run: { id: "run-1", status: "failed" }, failure: null, steps: [], stepResults: [], files: [] }),
  );
  assert.equal(document.title, "Misslyckades · Nämndmöte · Tal till text");
  await failed.unmount();
});

test("the folded steps open on their trigger, say so in its label, and fold again", async () => {
  const { createElement } = await import("react");
  const { StepDetails } = await import("../components/flow/StepDetails");
  const steps = [
    { order: 1, label: "Transkribera mötet", state: "done" as const, transcribes: true, note: null },
    { order: 2, label: "Skapa rapport", state: "waiting" as const, transcribes: false, note: "Här granskar du resultatet." },
  ];
  const view = await mount(createElement(StepDetails, { steps, version: 3 }));
  const trigger = () => view.container.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
  assert.equal(trigger().getAttribute("aria-expanded"), "false", "closed to begin with");
  assert.equal(trigger().textContent, "Hur resultatet togs fram 2 steg");
  await view.act(async () => trigger().click());
  assert.equal(trigger().getAttribute("aria-expanded"), "true");
  assert.equal(trigger().textContent, "Dölj hur resultatet togs fram 2 steg");
  await view.act(async () => trigger().click());
  assert.equal(trigger().getAttribute("aria-expanded"), "false");
  assert.equal(trigger().textContent, "Hur resultatet togs fram 2 steg");
  await view.unmount();
});

/** A running view with its cancel question, and the question's dialog as the page has it. */
async function mountRunning(onCancel: () => Promise<void>, extra: Record<string, unknown> = {}) {
  const { createElement } = await import("react");
  const { RunProgress } = await import("../components/flow/RunProgress");
  const view = await mount(createElement(RunProgress, { flowName: "Nämndmöte", steps: [], stage: "Startar körningen", onCancel, ...extra }));
  const question = () => document.body.querySelector<HTMLDialogElement>('dialog[role="alertdialog"]')!;
  const ask = () => view.act(async () => button(view.container, "Avbryt körningen")!.click());
  return { view, question, ask };
}

test("the cancel question: Kör vidare leaves the run alone, Avbryt körningen cancels it once and closes the question", async () => {
  let cancelled = 0;
  const { view, question, ask } = await mountRunning(async () => void (cancelled += 1));
  assert.equal(question().hasAttribute("open"), false, "not asked until the button is pressed");
  await ask();
  assert.equal(question().hasAttribute("open"), true);
  assert.match(question().textContent ?? "", /Avbryta körningen\?.*Flödet slutar arbeta och inget dokument skapas\./);

  await view.act(async () => button(question(), "Kör vidare")!.click());
  assert.equal(question().hasAttribute("open"), false);
  assert.equal(cancelled, 0);

  await ask();
  await view.act(async () => button(question(), "Avbryt körningen")!.click());
  assert.equal(question().hasAttribute("open"), false, "answered, so closed");
  assert.equal(cancelled, 1);
  await view.unmount();
});

test("a cancel that is on its way takes no second press until Eneo has answered, and a refusal shows once as an alert", async () => {
  let answer: () => void = () => undefined;
  const pending = new Promise<void>((resolve) => (answer = resolve));
  let cancels = 0;
  const { view, question, ask } = await mountRunning(
    () => {
      cancels += 1;
      return pending;
    },
    { error: "Körningen kunde inte avbrytas just nu." },
  );
  const trigger = () => button(view.container, "Avbryt körningen")!;
  assert.equal(view.container.querySelectorAll('[role="alert"]').length, 1);
  assert.match(view.container.querySelector('[role="alert"]')?.textContent ?? "", /Körningen kunde inte avbrytas just nu\./);
  assert.equal(trigger().disabled, false);

  await ask();
  await view.act(async () => button(question(), "Avbryt körningen")!.click());
  // Busy, not disabled, so the focus a refusal gives back stays on it; a press meanwhile asks nothing.
  assert.equal(trigger().getAttribute("aria-busy"), "true");
  await ask();
  assert.equal(question().hasAttribute("open"), false, "pressed twice, asked once");
  assert.equal(cancels, 1, "cancelled once");
  await view.act(async () => answer());
  assert.notEqual(trigger().getAttribute("aria-busy"), "true", "free again once it is settled");
  await ask();
  assert.equal(question().hasAttribute("open"), true);
  await view.unmount();
});

test("a run that ends while its cancel question is open takes the question and the page's lock with it", async () => {
  const { view, question, ask } = await mountRunning(async () => undefined);
  await ask();
  assert.equal(question().hasAttribute("open"), true);
  assert.equal(document.body.style.position, "fixed", "the page is held still while it is asked");
  await view.unmount();
  assert.equal(document.body.querySelector("dialog[open]"), null, "no question left open");
  assert.equal(document.body.style.position, "", "the page scrolls again");
  assert.equal(document.body.style.overflow, "");
});

test("the cancel question is closed while the login has ended and asked again after the new one", async () => {
  const { loginState } = await import("./login-state");
  const anna = { id: "user-1", email: "anna@example.se", username: "Anna" };
  const end = loginState.begin(anna);
  const { view, question, ask } = await mountRunning(async () => undefined);
  try {
    await ask();
    assert.equal(question().hasAttribute("open"), true);
    await view.act(async () => loginState.ended());
    assert.equal(question().hasAttribute("open"), false, "a native dialog would stay above the covered page");
    await view.act(async () => loginState.observe({ authenticated: true, user: anna, session_ends_in: 8 * 3600 }));
    assert.equal(question().hasAttribute("open"), true, "back, as it was asked");
  } finally {
    end();
    await view.unmount();
  }
});

test("Försök igen on a failed run is busy and off while Eneo answers, so a second press cannot start it twice", async () => {
  const { createElement } = await import("react");
  const { RunFailure } = await import("../components/flow/RunFailure");
  let answer: () => void = () => undefined;
  const pending = new Promise<void>((resolve) => (answer = resolve));
  let retries = 0;
  const view = await mount(
    createElement(RunFailure, {
      flowId: "flow-1",
      flowName: "Nämndmöte",
      run: { id: "run-1", status: "failed", error: { code: "flow_provider_unavailable", message: "x", retryable: true } },
      failure: null,
      steps: [],
      stepResults: [],
      files: [],
      onRetry: () => {
        retries += 1;
        return pending;
      },
    }),
  );
  const retry = () => button(view.container, "Försök igen")!;
  assert.equal(retry().disabled, false);
  await view.act(async () => retry().click());
  await view.act(async () => retry().click());
  assert.equal(retries, 1);
  assert.equal(retry().disabled, true);
  assert.equal(retry().getAttribute("aria-busy"), "true");
  await view.act(async () => answer());
  assert.equal(retry().disabled, false, "free again once Eneo has answered");
  await view.unmount();
});

test("a run of an earlier version of the flow shows no details labelled by today's form", async () => {
  const { createElement } = await import("react");
  const { FlowRunPage } = await import("../components/flow/FlowRunPage");
  for (const version of [1, null]) {
    const view = await mount(
      (await signedIn(createElement(FlowRunPage, { published: IBIC, contract: IBIC_CONTRACT, input: { deltagare: ["Max"], talare: "4" }, version }))).tree,
    );
    assert.equal(view.container.querySelectorAll("dt").length, 0, `version ${version}: the form may have changed since`);
    assert.ok(!(view.container.textContent ?? "").includes("Max"), "nor the values, unlabelled");
    await view.unmount();
  }
});

test("upload under way: the header offers no way off the page, which would abort the upload unasked; Avbryt is the way out", async () => {
  const { createElement } = await import("react");
  const { SubmittingView } = await import("../components/flow/SubmittingView");
  const { FlowRunPage } = await import("../components/flow/FlowRunPage");
  let cancelled = 0;
  const submission = { kind: "uploading", filename: "underlag.pdf", loaded: 0, total: 2048, percent: 0, wait: null } as const;
  const { tree, visited } = await signedIn(
    createElement(
      FlowRunPage,
      { published: IBIC, contract: IBIC_CONTRACT, input: { deltagare: ["Anna Berg"] }, version: 2, locked: true },
      createElement(SubmittingView, { submission, onCancelSubmission: () => (cancelled += 1) }),
    ),
  );
  const view = await mount(tree);
  assert.deepEqual(exits(view.container), { links: 0, account: 0 }, "no back link, no brand link, no sign-out while it uploads");

  await view.act(async () => button(view.container, "Avbryt uppladdningen")!.click());
  assert.equal(cancelled, 1);
  assert.deepEqual(visited, []);
  await view.unmount();
});

test("every state of the flow's page keeps the same bar: the way back, the brand from a tablet's width and the account (signing out asks first while something would be lost)", async (t) => {
  const { createElement } = await import("react");
  const { FlowFrame } = await import("../components/flow/FlowFrame");
  const phone = await mount((await signedIn(createElement(FlowFrame, { fill: true, children: null }))).tree);
  assert.deepEqual(exits(phone.container), { links: 1, account: 1 }, "a phone's bar keeps its room for the way back and the account");
  await phone.unmount();
  const media = window.matchMedia;
  t.mock.method(window, "matchMedia", (query: string) => ({ ...media(query), matches: query === "(min-width: 768px)" }));
  const view = await mount((await signedIn(createElement(FlowFrame, { fill: true, children: null }))).tree);
  assert.deepEqual(exits(view.container), { links: 2, account: 1 });
  await view.unmount();
});

test("the way back: a link to the flow list named Alla flöden, a router link", async () => {
  const { createElement } = await import("react");
  const { BackToFlows } = await import("../components/flow/BackToFlows");
  const { router, tree } = await signedIn(createElement(BackToFlows));
  const view = await mount(tree);
  const links = [...view.container.querySelectorAll("a")];
  assert.equal(links.length, 1);
  assert.equal(links[0].getAttribute("href"), "/flows");
  assert.equal(links[0].textContent?.trim(), "Alla flöden");
  await view.act(async () => void links[0].dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 })));
  assert.equal(router.state.location.pathname, "/flows", "a navigation of the router, not a page load");
  await view.unmount();
});

test("the phone top bar's back chevron is named like every other way back", async () => {
  const { createElement } = await import("react");
  const { FlowFrame } = await import("../components/flow/FlowFrame");
  const view = await mount((await signedIn(createElement(FlowFrame, { children: null }))).tree);
  const chevron = view.container.querySelector('[role="banner"] a[aria-label="Alla flöden"]');
  assert.ok(chevron, "the arrow in the bar is named like every other way back");
  assert.equal(chevron.getAttribute("href"), "/flows");
  await view.unmount();
});

test("a sign-out that was answered but did not go through leaves no way off the page unasked: the next departure asks", async () => {
  const { createElement } = await import("react");
  const { useLeaveQuestion } = await import("../components/flow/useLeaveQuestion");
  function Page() {
    const leaving = useLeaveQuestion(true, "Det du har skrivit försvinner om du lämnar sidan.");
    // A sign-out whose request fails: it goes on, and no navigation follows.
    return createElement("div", null, createElement("button", { onClick: () => leaving.leaveFirst(async () => undefined) }, "Logga ut"), leaving.question);
  }
  const { tree, router } = await signedIn(createElement(Page), { path: "/flows/f1", entries: ["/flows/f1"] });
  const view = await mount(tree);
  const dialog = () => document.body.querySelector<HTMLElement>('[role="alertdialog"][open]');
  await view.act(async () => button(view.container, "Logga ut")!.click());
  assert.ok(dialog(), "Logga ut asks");
  await view.act(async () => {
    button(dialog()!, "Lämna sidan")!.click();
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  assert.ok(!dialog(), "answered");
  await view.act(async () => void router.navigate("/flows"));
  assert.ok(dialog(), "a way off the page right after is asked about too");
  assert.equal(router.state.location.pathname, "/flows/f1", "and the page is still here");
  await view.unmount();
});

test("Back during an upload asks first and says what leaving stops; Stanna kvar stays, Lämna sidan goes on", async () => {
  const { createElement } = await import("react");
  const { useLeaveQuestion } = await import("../components/flow/useLeaveQuestion");
  const { leaveWarning } = await import("./recording-view");
  function Page() {
    // A file on its way: the page holds no audio.
    return useLeaveQuestion(true, leaveWarning(true, "setup", "uploading")).question;
  }
  const { tree, router } = await signedIn(createElement(Page), { entries: ["/flows", "/"] });
  const view = await mount(tree);
  // A native dialog stays in the tree while it is closed: open is its open attribute.
  const dialog = () => document.body.querySelector<HTMLElement>('[role="alertdialog"][open]');
  await view.act(async () => void router.navigate(-1));
  assert.match(dialog()?.textContent ?? "", /Lämna sidan\?/);
  assert.match(dialog()?.textContent ?? "", /Uppladdningen avbryts/);
  // The design system's convention: a native alert dialog, and the answer that loses nothing has the focus.
  assert.equal(dialog()!.tagName, "DIALOG", "a native dialog: it needs no portal and stacks above the sign-in dialog");
  assert.ok(button(dialog()!, "Lämna sidan"), "leaving is the other answer");
  assert.ok(document.activeElement === button(dialog()!, "Stanna kvar"), "staying has the focus");
  assert.equal(router.state.location.pathname, "/", "the page is still here while it is asked");
  await view.act(async () => button(dialog()!, "Stanna kvar")!.click());
  assert.ok(!dialog(), "answered: closed");
  assert.equal(router.state.location.pathname, "/", "and stayed");

  await view.act(async () => void router.navigate(-1));
  assert.ok(dialog(), "asked again for the next Back");
  await view.act(async () => button(dialog()!, "Lämna sidan")!.click());
  assert.equal(router.state.location.pathname, "/flows", "Lämna sidan goes on back");
  await view.unmount();
});

test("repeated Back while the question is open leaves one question, and Stanna kvar stays", async () => {
  const { createElement } = await import("react");
  const { useLeaveQuestion } = await import("../components/flow/useLeaveQuestion");
  function Page() {
    return useLeaveQuestion(true, "Det som spelats in finns kvar på enheten. Du hittar det på flödets sida.").question;
  }
  const { tree, router } = await signedIn(createElement(Page), { entries: ["/start", "/flows", "/"] });
  const view = await mount(tree);
  const dialogs = () => document.body.querySelectorAll('[role="alertdialog"][open]').length;
  for (let press = 0; press < 3; press += 1) await view.act(async () => void router.navigate(-1));
  assert.equal(dialogs(), 1, "one question, nothing stacked");
  await view.act(async () => button(document.body.querySelector<HTMLElement>('[role="alertdialog"][open]')!, "Stanna kvar")!.click());
  assert.equal(dialogs(), 0);
  assert.equal(router.state.location.pathname, "/", "still on the page");
  await view.unmount();
});

test("an address the page writes that keeps the page is no departure, and a page that is not asking is left without a question", async () => {
  const { createElement, useState } = await import("react");
  const { useLeaveQuestion } = await import("../components/flow/useLeaveQuestion");
  let setActive: (active: boolean) => void = () => {};
  function Page() {
    const [active, set] = useState(true);
    setActive = set;
    return useLeaveQuestion(active, "Det som spelats in finns kvar på enheten. Du hittar det på flödets sida.").question;
  }
  const { tree, router } = await signedIn(createElement(Page), { path: "/flows/:id", entries: ["/flows", "/flows/f1"] });
  const view = await mount(tree);
  const dialogs = () => document.body.querySelectorAll('[role="alertdialog"][open]').length;
  await view.act(async () => void router.navigate({ search: "?run=r1" }, { replace: true }));
  assert.equal(dialogs(), 0, "the page writing its own address asks nothing");
  assert.equal(router.state.location.search, "?run=r1");
  await view.act(async () => void router.navigate("/flows"));
  assert.equal(dialogs(), 1, "another page asks");
  await view.act(async () => button(document.body.querySelector<HTMLElement>('[role="alertdialog"][open]')!, "Stanna kvar")!.click());
  await view.act(async () => setActive(false));
  await view.act(async () => void router.navigate("/flows"));
  assert.equal(dialogs(), 0, "nothing to lose, nothing asked");
  assert.equal(router.state.location.pathname, "/flows");
  await view.unmount();
});

test("signed out, Back still asks in a native dialog that is open, focused and answerable", async () => {
  const { createElement } = await import("react");
  const { useLeaveQuestion } = await import("../components/flow/useLeaveQuestion");
  const { SignedOutCover } = await import("../components/AuthGate");
  function Recording() {
    return useLeaveQuestion(true, "Det som spelats in finns kvar på enheten. Du hittar det på flödets sida.").question;
  }
  const { tree, router } = await signedIn(createElement(SignedOutCover, { signedOut: true, children: createElement(Recording) }), { entries: ["/flows", "/"] });
  const view = await mount(tree);
  await view.act(async () => void router.navigate(-1));
  const dialog = document.body.querySelector<HTMLElement>('[role="alertdialog"][open]');
  assert.ok(dialog, "asked");
  // Booleans only: a failed comparison of DOM nodes makes node print them, which takes minutes under jsdom.
  // The question sits in the covered page's tree, and the browser lifts a modal dialog out of an inert ancestor:
  // that, and its stacking above the sign-in dialog, are proved in tests/e2e/session-cover.spec.ts.
  assert.equal(dialog.tagName, "DIALOG", "a native dialog");
  assert.ok(dialog.hasAttribute("open"), "opened as a modal");
  assert.ok(dialog.contains(document.activeElement), "the focus is in the question");
  await view.act(async () => button(dialog, "Stanna kvar")!.click());
  assert.ok(!document.body.querySelector('[role="alertdialog"][open]'), "and it can be answered");
  await view.unmount();
});

test("while leaving would lose typed work, the top bar's links and Logga ut ask first", async (t) => {
  const { createElement } = await import("react");
  const { LeaveContext, useLeaveQuestion } = await import("../components/flow/useLeaveQuestion");
  const { FlowFrame } = await import("../components/flow/FlowFrame");
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
  let loggedOut = 0;
  const browserFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    loggedOut += 1;
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = browserFetch;
  });
  function Review() {
    const leaving = useLeaveQuestion(true, "Det du har skrivit kunde inte sparas i webbläsaren och försvinner om du lämnar sidan.");
    return createElement(
      LeaveContext.Provider,
      { value: leaving },
      createElement(FlowFrame, { children: null }),
      leaving.question,
    );
  }
  const { tree, visited, router } = await signedIn(createElement(Review), { path: "/flows/f1", entries: ["/flows/f1"] });
  const view = await mount(tree);
  const asked = () => document.body.querySelector<HTMLElement>('[role="alertdialog"][open]');

  await view.act(async () => view.container.querySelector<HTMLAnchorElement>('a[aria-label="Alla flöden"]')!.click());
  assert.ok(asked(), "Alla flöden asks");
  assert.deepEqual(visited, [], "and the page is still here");
  await view.act(async () => button(asked()!, "Stanna kvar")!.click());

  const account = [...view.container.querySelectorAll("button")].find((b) => b.getAttribute("aria-label")?.startsWith("Öppna konto"))!;
  await view.act(async () => {
    account.click();
    await settle();
  });
  const logOut = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => item.textContent?.includes("Logga ut"))!;
  await view.act(async () => {
    logOut.click();
    await settle();
  });
  assert.ok(asked(), "Logga ut asks");
  assert.equal(loggedOut, 0, "not signed out yet");
  await view.act(async () => {
    button(asked()!, "Lämna sidan")!.click();
    await settle();
  });
  assert.equal(loggedOut, 1, "signed out once the user chose to leave");
  assert.equal(router.state.location.pathname, "/", "and gone to the start");
  assert.ok(!asked(), "which the question did not ask about a second time");
  await view.unmount();
});

test("a review edit comes back on its revision; once the review changed it is neither applied nor lost, but waits as din version", async (t) => {
  t.after(() => window.sessionStorage.clear());
  const { createElement, useState } = await import("react");
  const { useReviewDraft } = await import("../components/useReviewDraft");
  type Edit = { text?: string };
  const isEdit = (value: unknown): value is Edit => typeof value === "object" && value !== null && !Array.isArray(value);
  let draft = null as unknown as ReturnType<typeof useReviewDraft<Edit>>;
  let setRevision: (revision: number) => void = () => {};
  function Review({ start }: { start: number }) {
    const [revision, set] = useState(start);
    setRevision = set;
    draft = useReviewDraft<Edit>("user-1", "review:run-1:cp-1", revision, isEdit);
    return null;
  }
  const first = await mount(createElement(Review, { start: 3 }));
  await first.act(async () => draft.keep({ text: "Min text" }));
  await first.unmount(); // a reload
  const again = await mount(createElement(Review, { start: 3 }));
  assert.deepEqual(draft.initial, { text: "Min text" }, "back on the revision it was made on");

  await again.act(async () => setRevision(4)); // the save was refused as out of date, and the latest came in
  assert.equal(draft.initial, null, "never applied to the latest by itself");
  assert.deepEqual(draft.yours, { text: "Min text" }, "but kept, as din version");
  await again.act(async () => draft.drop()); // nothing typed on the latest: nothing to throw away
  assert.deepEqual(draft.yours, { text: "Min text" }, "not lost by the editor becoming clean");
  await again.act(async () => draft.keep({ text: "Ny text på den senaste" }));
  await again.unmount();
  const later = await mount(createElement(Review, { start: 4 }));
  assert.deepEqual(draft.initial, { text: "Ny text på den senaste" });
  assert.deepEqual(draft.yours, { text: "Min text" }, "an edit of the latest does not replace din version");

  let taken: Edit | null = null;
  await later.act(async () => {
    taken = draft.takeYours();
    draft.keep(taken!); // the page puts it in the editor, as its current edit
  });
  assert.deepEqual(taken, { text: "Min text" });
  assert.equal(draft.yours, null, "taken");
  assert.deepEqual(draft.initial, { text: "Min text" });
  await later.act(async () => setRevision(5)); // refused again, before anything else was typed
  await later.act(async () => {
    draft.keep(draft.takeYours()!);
  });
  assert.equal(draft.yours, null, "taken straight from the refused save");
  assert.deepEqual(draft.initial, { text: "Min text" });
  await later.act(async () => setRevision(6));
  await later.act(async () => draft.dropYours());
  assert.equal(draft.yours, null, "Släng din version lets it go");
  await later.unmount();
  assert.equal(window.sessionStorage.length, 0, "nothing left behind");
});

test("a review edit the browser will not keep is still the page's, through a refused save; its only kept copy is never removed first", async (t) => {
  t.after(() => window.sessionStorage.clear());
  const { createElement, useState } = await import("react");
  const { useReviewDraft } = await import("../components/useReviewDraft");
  type Edit = { text?: string };
  const isEdit = (value: unknown): value is Edit => typeof value === "object" && value !== null && !Array.isArray(value);
  let draft = null as unknown as ReturnType<typeof useReviewDraft<Edit>>;
  let setRevision: (revision: number) => void = () => {};
  function Review({ start }: { start: number }) {
    const [revision, set] = useState(start);
    setRevision = set;
    draft = useReviewDraft<Edit>("user-1", "review:run-1:cp-9", revision, isEdit);
    return null;
  }
  const storage = Object.getPrototypeOf(window.sessionStorage) as Storage;
  const setItem = storage.setItem;
  let refuse: (key: string) => boolean = () => true;
  storage.setItem = function (this: Storage, key: string, value: string) {
    if (refuse(key)) throw new DOMException("full", "QuotaExceededError");
    return setItem.call(this, key, value);
  };
  t.after(() => {
    storage.setItem = setItem;
  });

  // Nothing kept by the browser: the page still has the edit, also as din version after the review changed.
  const refused = await mount(createElement(Review, { start: 3 }));
  await refused.act(async () => void draft.keep({ text: "Min text" }));
  assert.deepEqual(draft.initial, { text: "Min text" });
  await refused.act(async () => setRevision(4));
  assert.deepEqual(draft.yours, { text: "Min text" }, "din version, from the page itself");
  await refused.unmount();
  window.sessionStorage.clear();

  // Only din version refused: its one kept copy (the older revision's edit) is not written over.
  refuse = (key) => key.endsWith(":din");
  const kept = await mount(createElement(Review, { start: 3 }));
  await kept.act(async () => void draft.keep({ text: "Min text" }));
  await kept.act(async () => setRevision(4));
  await kept.act(async () => void draft.keep({ text: "Ny text" }));
  await kept.unmount();
  refuse = () => false;
  const reloaded = await mount(createElement(Review, { start: 4 }));
  assert.deepEqual(draft.yours, { text: "Min text" }, "din version survives the reload");
  await reloaded.unmount();
});

test("the recorder hears a muted microphone after 15 s of zeros, never a quiet room, and stops saying so when sound returns", async (t) => {
  const { createElement } = await import("react");
  const { useSilence } = await import("../components/flow/recording-hooks");
  // What the microphone gives: the loudest sample of each read.
  let peak = 0;
  class FakeAudioContext extends (window as unknown as { EventTarget: typeof EventTarget }).EventTarget {
    state = "running";
    resume = async () => undefined;
    suspend = async () => undefined;
    close = async () => undefined;
    createMediaStreamSource = () => ({ connect: () => undefined, disconnect: () => undefined });
    createAnalyser = () => ({ fftSize: 0, getFloatTimeDomainData: (samples: Float32Array) => samples.fill(0).fill(peak, 0, 1) });
  }
  const page = window as unknown as { AudioContext?: unknown };
  const browserAudio = page.AudioContext;
  page.AudioContext = FakeAudioContext;
  let visibility: DocumentVisibilityState = "visible";
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  let silent = false;
  const microphone = {} as MediaStream;
  function Recorder() {
    silent = useSilence(microphone, true);
    return null;
  }
  const view = await mount(createElement(Recorder));
  // A read at a time: a mocked tick moves the clock to its end before the timers it runs.
  const listen = (ms: number) =>
    view.act(async () => {
      for (let passed = 0; passed < ms; passed += 66) t.mock.timers.tick(66);
    });
  try {
    await listen(14_800);
    assert.equal(silent, false);
    await listen(400);
    assert.equal(silent, true, "15 s of zeros: a muted or wrong microphone");
    peak = 0.3;
    await listen(100);
    assert.equal(silent, false, "sound returns");
    peak = 10 ** (-70 / 20); // a quiet room's tone
    for (let minute = 0; minute < 10; minute += 1) {
      await listen(60_000);
      assert.equal(silent, false, `a quiet room, minute ${minute + 1}`);
    }
    // A phone gives a page in the background none of the microphone: its zeros there are no muted microphone.
    peak = 0;
    visibility = "hidden";
    await listen(20_000);
    assert.equal(silent, false, "not said for a page in the background");
    visibility = "visible";
    await listen(14_800);
    assert.equal(silent, false, "counted from when it is in view");
    await listen(400);
    assert.equal(silent, true);
    // A phone that froze the page in the background read nothing there, not even that it was hidden.
    visibility = "hidden";
    await view.act(async () => void document.dispatchEvent(new window.Event("visibilitychange")));
    t.mock.timers.setTime(Date.now() + 12_000);
    visibility = "visible";
    await view.act(async () => void document.dispatchEvent(new window.Event("visibilitychange")));
    await listen(14_800);
    assert.equal(silent, false, "back from a frozen background, counted from when it is in view");
    await listen(400);
    assert.equal(silent, true);
  } finally {
    await view.unmount();
    page.AudioContext = browserAudio;
    delete (document as { visibilityState?: unknown }).visibilityState;
  }
});

test("a second tap on Starta lands on Stoppa or Pausa, and neither ends or pauses the recording it just started", async (t) => {
  const { createElement } = await import("react");
  const { RecordingBar } = await import("../components/flow/Recorder");
  const { RecordingCapture } = await import("./recording-session");
  const { openRecordingStore } = await import("./recording-store");
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  const unused = async () => {
    throw new Error("not used");
  };
  const capture = new RecordingCapture(() => openRecordingStore({}), { getStream: unused, createRecorder: () => unused() as never });
  const calls: string[] = [];
  const view = await mount(
    createElement(RecordingBar, {
      capture,
      phase: "recording",
      stream: null,
      showStatus: false,
      warnings: [],
      notes: [],
      onPause: () => calls.push("pause"),
      onStop: () => calls.push("stop"),
    }),
  );
  try {
    t.mock.timers.tick(300); // a double tap's second tap
    await view.act(async () => {
      button(view.container, "Stoppa")!.click();
      button(view.container, "Pausa")!.click();
    });
    assert.deepEqual(calls, []);
    t.mock.timers.tick(500);
    await view.act(async () => button(view.container, "Pausa")!.click());
    assert.deepEqual(calls, ["pause"], "a moment later, the controls work");
  } finally {
    await view.unmount();
  }
});

test("with reduced motion, the level meter still shows the microphone's level, without moving between levels", async (t) => {
  const { createElement } = await import("react");
  const { LevelMeter } = await import("../components/flow/LevelMeter");
  let peak = 0.5;
  class FakeAudioContext extends (window as unknown as { EventTarget: typeof EventTarget }).EventTarget {
    state = "running";
    resume = async () => undefined;
    suspend = async () => undefined;
    close = async () => undefined;
    createMediaStreamSource = () => ({ connect: () => undefined, disconnect: () => undefined });
    createAnalyser = () => ({ fftSize: 0, getFloatTimeDomainData: (samples: Float32Array) => samples.fill(peak) });
  }
  const page = window as unknown as { AudioContext?: unknown; matchMedia: typeof window.matchMedia };
  const browserAudio = page.AudioContext;
  const browserMedia = page.matchMedia;
  page.AudioContext = FakeAudioContext;
  page.matchMedia = ((query: string) => ({ ...browserMedia(query), matches: query.includes("reduce") })) as typeof window.matchMedia;
  t.mock.timers.enable({ apis: ["setInterval"] });
  const view = await mount(createElement(LevelMeter, { stream: {} as MediaStream, bars: 8, variant: "steps" }));
  const lit = () => view.container.querySelectorAll('[data-lit="true"]').length;
  try {
    await view.act(async () => t.mock.timers.tick(66));
    assert.ok(lit() > 0, "speech lights the bars");
    peak = 0;
    for (let i = 0; i < 60; i += 1) await view.act(async () => t.mock.timers.tick(66));
    assert.equal(lit(), 0, "and silence lets them go");
  } finally {
    await view.unmount();
    page.AudioContext = browserAudio;
    page.matchMedia = browserMedia;
  }
});

/**
 * A stream the meter listens to, a microphone that hears `peak`, and the audio context of a browser that has one (the
 * ones made are in `contexts`); "refuses": a browser that throws instead, as one with too many open does.
 */
function listening(t: import("node:test").TestContext, peak: { value: number } | null | "refuses") {
  const contexts: Array<EventTarget & { state: string }> = [];
  class FakeAudioContext extends (window as unknown as { EventTarget: typeof EventTarget }).EventTarget {
    state = "running";
    constructor() {
      super();
      if (peak === "refuses") throw new DOMException("Too many audio contexts", "NotSupportedError");
      contexts.push(this);
    }
    resume = async () => void (this.state = "running");
    suspend = async () => void (this.state = "suspended");
    close = async () => void (this.state = "closed");
    createMediaStreamSource = () => ({ connect: () => undefined, disconnect: () => undefined });
    createAnalyser = () => ({ fftSize: 0, getFloatTimeDomainData: (samples: Float32Array) => samples.fill(typeof peak === "object" ? (peak?.value ?? 0) : 0) });
  }
  const page = window as unknown as { AudioContext?: unknown; webkitAudioContext?: unknown };
  const before = { audio: page.AudioContext, webkit: page.webkitAudioContext };
  page.AudioContext = peak ? FakeAudioContext : undefined;
  page.webkitAudioContext = undefined;
  t.mock.timers.enable({ apis: ["setInterval"] });
  const restore = () => {
    page.AudioContext = before.audio;
    page.webkitAudioContext = before.webkit;
  };
  return { restore, contexts };
}

test("the level meter goes quiet when the stream ends, whichever way it is drawn", async (t) => {
  const { createElement } = await import("react");
  const { LevelMeter } = await import("../components/flow/LevelMeter");
  const { restore } = listening(t, { value: 0.5 });
  const stream = {} as MediaStream;
  try {
    for (const variant of ["steps", "wave"] as const) {
      const view = await mount(createElement(LevelMeter, { stream, bars: 8, variant }));
      const bars = [...view.container.querySelectorAll<HTMLElement>("span")];
      await view.act(async () => t.mock.timers.tick(66));
      assert.ok(variant === "steps" ? bars.some((bar) => bar.dataset.lit === "true") : bars.some((bar) => bar.style.transform !== "" && bar.style.transform !== "scaleY(0.12)"), `${variant}: sound moves it`);
      // Stopped, paused or revoked: the stream goes away and the meter settles at once, not at the next reading.
      await view.act(async () => view.rerender(createElement(LevelMeter, { stream: null, bars: 8, variant })));
      assert.ok(bars.every((bar) => bar.dataset.lit !== "true"), `${variant}: nothing lit`);
      if (variant === "wave") assert.ok(bars.every((bar) => bar.style.transform === "scaleY(0.12)"), "wave: every bar at its rest height");
      await view.unmount();
    }
  } finally {
    restore();
  }
});

test("a stream is read once for the meter and the silence watch that listen to it: one audio context, at rest with the last", async (t) => {
  const { createElement, Fragment } = await import("react");
  const { LevelMeter } = await import("../components/flow/LevelMeter");
  const { useSilence } = await import("../components/flow/recording-hooks");
  const { restore, contexts } = listening(t, { value: 0.5 });
  const microphone = {} as MediaStream;
  function Watch() {
    useSilence(microphone, true);
    return null;
  }
  try {
    // Spela in's bar: the meter and the watch for a muted microphone, on the one stream being recorded.
    const view = await mount(createElement(Fragment, null, createElement(LevelMeter, { stream: microphone, bars: 8, variant: "steps" }), createElement(Watch)));
    await view.act(async () => t.mock.timers.tick(66));
    assert.equal(contexts.length, 1, "one audio context for the stream, not one for each that listens");
    assert.ok([...view.container.querySelectorAll<HTMLElement>("span")].some((bar) => bar.dataset.lit === "true"), "and the meter hears it");
    // Paused: the meter lets the stream go, the watch keeps it.
    await view.act(async () => view.rerender(createElement(Fragment, null, createElement(LevelMeter, { stream: null, bars: 8, variant: "steps" }), createElement(Watch))));
    assert.equal(contexts[0].state, "running", "still read for the watch");
    await view.unmount();
    assert.equal(contexts[0].state, "suspended", "at rest with the last that listened");
  } finally {
    restore();
  }
});

test("the level's audio is readied in the press that asks for the microphone, so a browser that starts audio only in a gesture shows the level of every part", async (t) => {
  const { createElement } = await import("react");
  const { LevelMeter, readyInputLevel } = await import("../components/flow/LevelMeter");
  const { restore, contexts } = listening(t, { value: 0.5 });
  // WebKit: an audio context starts only in the user's gesture, or while the page already captures, and a start it
  // refused is not tried again. One started in a gesture may start again later without one.
  const gesture = { now: false };
  const started = new WeakSet<object>();
  type Context = { state: string; resume(): Promise<void>; createAnalyser(): { getFloatTimeDomainData(samples: Float32Array): void } };
  const page = window as unknown as { AudioContext: new () => Context };
  const Browser = page.AudioContext;
  page.AudioContext = class extends (Browser as new () => Context) {
    constructor() {
      super();
      this.state = "suspended";
      const resume = this.resume.bind(this);
      this.resume = () => {
        if (!gesture.now && !started.has(this)) return new Promise<void>(() => undefined);
        started.add(this);
        return resume();
      };
      const analyser = this.createAnalyser.bind(this);
      // A context that does not run reads nothing.
      this.createAnalyser = () => {
        const node = analyser();
        const read = node.getFloatTimeDomainData.bind(node);
        node.getFloatTimeDomainData = (samples) => (this.state === "running" ? read(samples) : void samples.fill(0));
        return node;
      };
    }
  };
  const lit = (view: { container: Element }) => [...view.container.querySelectorAll<HTMLElement>("span")].some((bar) => bar.dataset.lit === "true");
  try {
    // Fortsätt spela in: the press asks for the microphone, whose stream comes after the browser's prompt, out of the gesture.
    gesture.now = true;
    readyInputLevel();
    gesture.now = false;
    const view = await mount(createElement(LevelMeter, { stream: {} as MediaStream, bars: 8, variant: "steps" }));
    await view.act(async () => t.mock.timers.tick(66));
    assert.ok(lit(view), "the new part's level shows");
    // Stoppa, and Fortsätt spela in again: a new stream, and still one audio context for the page.
    await view.act(async () => view.rerender(createElement(LevelMeter, { stream: null, bars: 8, variant: "steps" })));
    assert.equal(contexts[0].state, "suspended", "at rest while nothing is read");
    await view.act(async () => view.rerender(createElement(LevelMeter, { stream: {} as MediaStream, bars: 8, variant: "steps" })));
    await view.act(async () => t.mock.timers.tick(66));
    assert.ok(lit(view), "the next part's level shows too");
    assert.equal(contexts.length, 1);
    await view.unmount();
  } finally {
    page.AudioContext = Browser;
    restore();
  }
});

test("the level's audio is resumed when the system suspends or interrupts it, and when the page is shown again", async (t) => {
  const { createElement } = await import("react");
  const { LevelMeter } = await import("../components/flow/LevelMeter");
  const { restore, contexts } = listening(t, { value: 0.5 });
  try {
    const view = await mount(createElement(LevelMeter, { stream: {} as MediaStream, bars: 8, variant: "steps" }));
    const [context] = contexts;
    context.state = "interrupted"; // a call on the phone, or Siri
    context.dispatchEvent(new Event("statechange"));
    assert.equal(context.state, "running", "resumed as it changes");
    context.state = "suspended";
    document.dispatchEvent(new Event("visibilitychange"));
    assert.equal(context.state, "running", "and when the page is shown again");
    await view.unmount();
    context.state = "suspended";
    document.dispatchEvent(new Event("visibilitychange"));
    assert.equal(context.state, "suspended", "a meter that is gone leaves it alone");
  } finally {
    restore();
  }
});

for (const [browser, audio] of [["without an audio context", null], ["that refuses one (too many open)", "refuses"]] as const) {
  test(`a browser ${browser} still gets a level meter, at rest`, async (t) => {
    const { createElement } = await import("react");
    const { LevelMeter } = await import("../components/flow/LevelMeter");
    const { restore } = listening(t, audio);
    try {
      for (const variant of ["steps", "wave"] as const) {
        const view = await mount(createElement(LevelMeter, { stream: {} as MediaStream, bars: 8, variant }));
        await view.act(async () => t.mock.timers.tick(500));
        const bars = [...view.container.querySelectorAll<HTMLElement>("span")];
        assert.equal(bars.length, 8, `${variant}: the bars are there`);
        assert.ok(bars.every((bar) => bar.dataset.lit !== "true" && (variant === "steps" || bar.style.transform === "")), `${variant}: at rest`);
        await view.unmount();
      }
    } finally {
      restore();
    }
  });
}

test("a kept review edit comes back only in the shape the review reads: any other, and any din version of another shape, is dropped from the storage and counts as none", async (t) => {
  t.after(() => window.sessionStorage.clear());
  const { createElement } = await import("react");
  const { useReviewDraft } = await import("../components/useReviewDraft");
  type Edit = { text: string };
  const isEdit = (value: unknown): value is Edit =>
    typeof value === "object" && value !== null && !Array.isArray(value) && typeof (value as Edit).text === "string";
  let draft = null as unknown as ReturnType<typeof useReviewDraft<Edit>>;
  function Review() {
    draft = useReviewDraft<Edit>("user-1", "review:run-1:cp-2", 3, isEdit);
    return null;
  }
  const current = "tal-till-text:draft:user-1:review:run-1:cp-2";
  const yours = `${current}:din`;
  const opened = async (kept: Record<string, string>) => {
    window.sessionStorage.clear();
    for (const [key, raw] of Object.entries(kept)) window.sessionStorage.setItem(key, raw);
    const view = await mount(createElement(Review));
    const read = { initial: draft.initial, yours: draft.yours };
    await view.unmount();
    return read;
  };
  for (const [what, raw] of [
    ["null", "null"],
    ["an object without a revision", "{}"],
    ["a list", '[{"revision": 3}]'],
    ["a revision that is text", '{"revision": "3", "edit": {"text": "x"}}'],
    ["an edit that is a number", '{"revision": 3, "edit": 5}'],
    ["an edit of another shape", '{"revision": 3, "edit": {"text": 5}}'],
  ]) {
    assert.deepEqual(await opened({ [current]: raw }), { initial: null, yours: null }, `${what} is no edit`);
    assert.equal(window.sessionStorage.getItem(current), null, `${what} is removed`);
  }
  assert.deepEqual(await opened({ [current]: '{"revision": 3, "edit": {"text": "Min text"}}' }), { initial: { text: "Min text" }, yours: null });
  assert.notEqual(window.sessionStorage.getItem(current), null, "an edit of the right shape stays");

  for (const [what, raw] of [
    ["null", "null"],
    ["an object without a text", "{}"],
    ["a list", '[{"text": "x"}]'],
    ["a text that is a number", '{"text": 5}'],
  ]) {
    assert.deepEqual(await opened({ [yours]: raw }), { initial: null, yours: null }, `${what} is no din version`);
    assert.equal(window.sessionStorage.getItem(yours), null, `${what} is removed`);
  }
  assert.deepEqual(await opened({ [yours]: '{"text": "Min version"}' }), { initial: null, yours: { text: "Min version" } });
});
