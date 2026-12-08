import assert from "node:assert/strict";
import test from "node:test";

import type { FlowRunError, FlowRunStep, ResultFile, RunContract } from "./api";
import { deliveryUnderWay, deliveryView, failedStepFiles, failureInputWords, runErrorView, runOutput, runResultView } from "./run-result";

const transcriptFile = (availability: string): ResultFile => ({
  file_id: "file-1",
  name: "transkribering.txt",
  availability,
});

const runError = (overrides: Partial<FlowRunError>): FlowRunError => ({
  code: "flow_task_failure",
  message: "Flow execution failed.",
  retryable: false,
  ...overrides,
});

test("inline text is the complete result", () => {
  assert.deepEqual(
    runResultView({ kind: "inline_text", text: "## Protokoll\nMötet började." }),
    { text: "## Protokoll\nMötet började.", note: null },
  );
});

test("file-backed text shows its preview and says the whole text is in the file below it", () => {
  // The run's only file: it is the document's own file row, under the preview, and no Filer list is shown.
  const view = runResultView({
    kind: "file_backed_text",
    preview: "Mötet började klockan nio",
    file: transcriptFile("available"),
  });

  assert.equal(view.text, "Mötet började klockan nio");
  assert.match(view.note ?? "", /bara början/);
  assert.match(view.note ?? "", /Hela texten finns i filen nedanför\./);
  assert.doesNotMatch(view.note ?? "", /Filer/);
});

test("file-backed text whose file was purged does not point at the file", () => {
  const view = runResultView({
    kind: "file_backed_text",
    preview: "Mötet började klockan nio",
    file: transcriptFile("content_purged"),
  });

  assert.equal(view.text, "Mötet började klockan nio");
  assert.match(view.note ?? "", /bara början/);
  assert.doesNotMatch(view.note ?? "", /nedanför|Filer/);
});

test("a structured value renders as text when it is a string, otherwise as JSON", () => {
  assert.deepEqual(
    runResultView({ kind: "structured", value: "Kort svar", output_contract: null }),
    { text: "Kort svar", note: null },
  );
  assert.deepEqual(
    runResultView({
      kind: "structured",
      value: { beslut: "bifall" },
      output_contract: null,
    }),
    { text: '```json\n{\n  "beslut": "bifall"\n}\n```', note: null },
  );
});

test("artifacts and a result sent to a receiver have no text to show here", () => {
  assert.deepEqual(
    runResultView({ kind: "artifact", files: [transcriptFile("available")] }),
    { text: null, note: null },
  );
  // What became of the sending is deliveryView's to say.
  assert.deepEqual(runResultView({ kind: "outbound_http", delivery_status: "pending" }), { text: null, note: null });
  assert.deepEqual(runResultView(null), { text: null, note: null });
});

const sent = (delivery_status: "pending" | "delivered" | "dead_lettered") => ({ kind: "outbound_http" as const, delivery_status });
/** A moment today at 14:05 in the browser's own time zone, as Eneo writes it (UTC). */
const fivepast2 = new Date(2026, 10, 22, 14, 5).toISOString();

test("each state of the sending says Eneo's own words, read from the status", () => {
  const view = (state: string, next_delivery_at: string | null = null) =>
    deliveryView(sent("pending"), { state: state as never, next_delivery_at });
  assert.deepEqual(view("sending"), {
    state: "sending",
    heading: "Skickas",
    note: "Körningen är klar och resultatet är på väg till mottagaren.",
  });
  assert.deepEqual(view("retry_scheduled", fivepast2), {
    state: "retry_scheduled",
    heading: "Nytt försök kl. 14:05",
    note: "Mottagaren har inte bekräftat att resultatet kom fram. Nytt försök kl. 14:05.",
  });
  assert.deepEqual(view("delivered"), { state: "delivered", heading: "Resultatet är skickat", note: "Resultatet skickades till mottagaren." });
  assert.deepEqual(view("dead_lettered"), {
    state: "dead_lettered",
    heading: "Kunde inte skickas",
    note: "Eneo fick ingen bekräftelse från mottagaren. Inga fler försök är planerade.",
  });
});

test("a retry time that cannot be read is not shown", () => {
  for (const time of [null, "", "inte en tid"]) {
    const view = deliveryView(sent("pending"), { state: "retry_scheduled", next_delivery_at: time });
    assert.equal(view?.heading, "Nytt försök", String(time));
    assert.equal(view?.note, "Mottagaren har inte bekräftat att resultatet kom fram. Nytt försök.", String(time));
  }
});

test("the status's state decides; the detail's delivery_status only when the status has none", () => {
  assert.equal(deliveryView(sent("pending"), { state: "delivered" })?.state, "delivered", "the status is the newer read");
  assert.equal(deliveryView(sent("pending"), null)?.state, "sending");
  assert.equal(deliveryView(sent("dead_lettered"), undefined)?.state, "dead_lettered");
  assert.equal(deliveryView(sent("delivered"), {} as never)?.state, "delivered", "a status row without a state");
});

test("an older Eneo, with no status row and always delivered, says the result was sent", () => {
  assert.deepEqual(deliveryView(sent("delivered"), undefined), {
    state: "delivered",
    heading: "Resultatet är skickat",
    note: "Resultatet skickades till mottagaren.",
  });
});

test("a state or delivery_status the module does not know is neutral, never 'skickat'", () => {
  const neutral = { state: null, heading: "Körningen är klar", note: "Resultatet går till mottagaren som är inställd i flödet." };
  assert.deepEqual(deliveryView(sent("delivered"), { state: "queued_elsewhere" as never }), neutral, "also beside a detail that says delivered");
  assert.deepEqual(deliveryView({ kind: "outbound_http", delivery_status: "lost" as never }, null), neutral);
});

test("a result that is not sent to a receiver has no sending to show", () => {
  assert.equal(deliveryView({ kind: "inline_text", text: "Klart" }, null), null);
  assert.equal(deliveryView({ kind: "inline_text", text: "Klart" }, { state: "sending" }), null);
  assert.equal(deliveryView(null, undefined), null);
});

test("the sending is under way only while it is sending or waits for its next try", () => {
  assert.equal(deliveryUnderWay({ state: "sending" }), true);
  assert.equal(deliveryUnderWay({ state: "retry_scheduled", next_delivery_at: fivepast2 }), true);
  for (const delivery of [{ state: "delivered" }, { state: "dead_lettered" }, { state: "unknown" }, null, undefined]) {
    assert.equal(deliveryUnderWay(delivery as never), false, JSON.stringify(delivery));
  }
});

test("a run error is described by its code, never by its message", () => {
  const view = runErrorView(
    runError({
      code: "typed_io_transcription_empty",
      message: "Step 1: the model returned no text for 'möte.webm'.",
      step_order: 1,
    }),
  );

  assert.match(view.summary, /Transkriberingen gav ingen text/);
  assert.doesNotMatch(view.summary, /möte\.webm/);
  // The message stays available as Eneo's technical detail.
  assert.equal(view.detail, "Step 1: the model returned no text for 'möte.webm'.");
});

test("retry advice follows Eneo's retryable flag, never the code", () => {
  const checkFirst =
    "Titta efter vad som hann bli klart innan du försöker igen, eller kontakta den som ansvarar för Eneo i din verksamhet och uppge körnings-ID:t.";
  // Eneo allows a new run only for flow_dispatch_failed,
  // flow_step_attempt_start_failed and flow_provider_rate_limited.
  for (const code of [
    "flow_worker_stalled",
    "flow_task_timeout",
    "flow_provider_unavailable",
    "flow_run_user_cancelled",
    "typed_io_transcription_failed",
    "flow_code_from_a_newer_eneo",
  ]) {
    const { summary } = runErrorView(runError({ code, retryable: false }));
    assert.ok(summary.endsWith(checkFirst), `${code}: ${summary}`);
    assert.doesNotMatch(summary.slice(0, -checkFirst.length), /\bigen\b/, code);
  }

  const { summary } = runErrorView(
    runError({ code: "flow_provider_rate_limited", retryable: true }),
  );
  assert.ok(summary.endsWith("Det går bra att försöka igen om en stund."), summary);
});

test("an input the flow cannot use says how to change it, and retry advice still follows retryable", () => {
  const checkFirst =
    "Titta efter vad som hann bli klart innan du försöker igen, eller kontakta den som ansvarar för Eneo i din verksamhet och uppge körnings-ID:t.";
  // typed_io_transcript_too_large can come after provider work (speaker
  // mapping), so the hint must not tell the user to run the flow again.
  const hints: Record<string, string> = {
    typed_io_audio_exceeds_limit: "Dela upp inspelningen eller filen i kortare delar.",
    typed_io_transcript_too_large: "Dela upp inspelningen eller filen i kortare delar.",
    typed_io_transcription_empty: "Inspelningen kan sakna tal.",
    typed_io_empty_extraction: "Filen behöver innehålla läsbar text.",
  };
  for (const [code, hint] of Object.entries(hints)) {
    const { summary, inputMustChange } = runErrorView(runError({ code, retryable: false }));
    assert.ok(summary.endsWith(`${hint} ${checkFirst}`), `${code}: ${summary}`);
    assert.doesNotMatch(summary.slice(0, -checkFirst.length), /\bkör\b|\bigen\b/, code);
    // The same audio cannot work, so the page offers no retry with it.
    assert.equal(inputMustChange, true, code);
  }
  assert.equal(runErrorView(runError({ code: "flow_task_timeout" })).inputMustChange, false);
});

test("a run whose speakers could not be labelled says which of the two it was, and the same audio is offered again", () => {
  // The text is there and only the labelling failed: Eneo marks it retryable, and the advice follows that.
  const failed = runErrorView(runError({ code: "typed_io_speaker_identification_failed", retryable: true }));
  assert.equal(failed.summary, "Transkriberingen blev klar, men talarna kunde inte märkas upp. Det går bra att försöka igen om en stund.");
  // No service the flow can use: one sentence whatever the gap, and who can put it right.
  for (const speaker_service_gap of ["not_chosen", "picked_unavailable", undefined]) {
    const unavailable = runErrorView(runError({ code: "typed_io_speaker_service_unavailable", details: { speaker_service_gap } }));
    assert.match(
      unavailable.summary,
      /^Flödet behöver märka upp talare, men tjänsten som gör det gick inte att använda\. Bara den som ansvarar för flödet kan rätta det\. /,
    );
    assert.equal(unavailable.inputMustChange, false, "the audio is not what has to change");
  }
  assert.equal(failed.inputMustChange, false);
});

test("the failed step is named from Eneo's description, else the flow graph", () => {
  assert.equal(
    runErrorView(
      runError({
        step_id: "step-2",
        step_order: 2,
        details: { step_description: "Sammanfatta mötet" },
      }),
      { 2: "Sammanfattning" },
    ).step,
    "Steg 2, Sammanfatta mötet",
  );
  assert.equal(
    runErrorView(runError({ step_id: "step-1", step_order: 1 }), { 1: "Transkribering" }).step,
    "Steg 1, Transkribering",
  );
  // Eneo's transcription limit names the step by its order only, as a real run reported it.
  assert.equal(
    runErrorView(runError({ code: "typed_io_audio_exceeds_limit", step_id: null, step_order: 1 }), { 1: "Transkribera ljud" }).step,
    "Steg 1, Transkribera ljud",
  );
  assert.equal(runErrorView(runError({ step_order: 3 })).step, "Steg 3");
  assert.equal(runErrorView(runError({})).step, null);
});

test("audio over the flow's limit is too long, not too large: Eneo's ceilings measure the decoded length", () => {
  const { summary } = runErrorView(runError({ code: "typed_io_audio_exceeds_limit" }));
  assert.match(summary, /^Inspelningen eller filen är längre än flödet klarar\./);
  // The limit, where the contract of the run's own version gives it.
  const limited = runErrorView(runError({ code: "typed_io_audio_exceeds_limit" }), {}, { max_duration_seconds: 5 * 3_600 });
  assert.match(limited.summary, /^Inspelningen eller filen är längre än flödet klarar \(högst 5\u00a0h\)\./);
  assert.match(runErrorView(runError({ code: "typed_io_input_too_large" })).summary, /större än flödet klarar/);
});

test("a finished run says what it made in its own result; one without a result is read from its version's contract", () => {
  const contract = (delivery?: "payload" | "artifact" | "outbound_http") => ({
    published_flow_version: 3,
    final_output: { output_type: "text", delivery },
  });
  const done = (result: object, flow_version = 2) => ({ flow_version, result: result as never });
  // A finished run of an older version: its own result decides, whatever the flow is today.
  assert.equal(runOutput(done({ kind: "inline_text", text: "x" }), contract("artifact")), "text");
  assert.equal(runOutput(done({ kind: "file_backed_text", preview: "x", file: { file_id: "f" } }), null), "text");
  assert.equal(runOutput(done({ kind: "structured", value: {}, output_contract: null }), null), "text");
  assert.equal(runOutput(done({ kind: "artifact", files: [] }), contract("payload")), "document");
  assert.equal(runOutput(done({ kind: "outbound_http", delivery_status: "delivered" }), contract("payload")), null);
  // No result (failed, cancelled): the contract speaks only for its own version, and only as it states the delivery.
  const failed = (flow_version: number) => ({ flow_version, result: null });
  assert.equal(runOutput(failed(3), contract("payload")), "text");
  assert.equal(runOutput(failed(3), contract("artifact")), "document");
  assert.equal(runOutput(failed(3), contract("outbound_http")), null, "sent on: neither text nor a document");
  assert.equal(runOutput(failed(3), contract()), null, "no delivery stated");
  assert.equal(runOutput(failed(2), contract("payload")), null, "today's contract says nothing of an older version");
});

/** A flow with a document step before its audio step, and a second document step after it. */
const withFields: RunContract = {
  flow_id: "flow-1",
  published_flow_version: 3,
  steps_requiring_input: [
    { step_id: "step-underlag", step_order: 1, input_format: "document", label: "Underlag", max_files: 20 },
    { step_id: "step-audio", step_order: 2, input_format: "audio" },
    { step_id: "step-journal", step_order: 3, input_format: "document", label: "Journalanteckningar", required: false, max_files: 20 },
  ],
};
const documentsOnly: RunContract = { ...withFields, steps_requiring_input: withFields.steps_requiring_input!.filter((step) => step.input_format !== "audio") };
const audioOnly: RunContract = { ...withFields, steps_requiring_input: withFields.steps_requiring_input!.filter((step) => step.input_format === "audio") };
const given = (step_id: string, files: number): FlowRunStep =>
  ({ id: `result-${step_id}`, step_id, status: "failed", runtime_input_file_ids: Array.from({ length: files }, (_, n) => `file-${n}`) }) as FlowRunStep;

test("what a failed step was given is read from the run's own steps, and its upload field's name from the run's contract", () => {
  const steps = [given("step-underlag", 3), given("step-audio", 1), given("step-journal", 0)];
  assert.deepEqual(failedStepFiles(runError({ step_id: "step-underlag" }), withFields, steps), { given: 3, field: "Underlag" });
  assert.deepEqual(failedStepFiles(runError({ step_id: "step-journal" }), withFields, steps), { given: 0, field: "Journalanteckningar" }, "a field the run left empty");
  assert.deepEqual(failedStepFiles(runError({ step_id: "step-audio" }), withFields, steps), { given: 1, field: null }, "the audio step is no upload field");
  assert.deepEqual(failedStepFiles(runError({ step_id: "step-underlag" }), null, steps), { given: 3, field: null }, "a contract that is not the run's names no field");
  assert.equal(failedStepFiles(runError({ step_id: "step-summary" }), withFields, steps), null, "a step the run's steps do not list");
  assert.equal(failedStepFiles(runError({ step_id: "step-underlag" }), withFields, []), null, "steps that could not be read say nothing: not that the field was empty");
  assert.equal(failedStepFiles(runError({ step_id: null }), withFields, steps), null);
});

test("no readable text in an upload field names the field and never the audio, and says what is true of the files it was given", () => {
  const view = (files: number) => runErrorView(runError({ code: "typed_io_empty_extraction", step_id: "step-journal", step_order: 3 }), {}, null, { field: "Journalanteckningar", given: files });
  assert.match(view(1).summary, /^Ingen text kunde läsas ur filen i fältet Journalanteckningar\. Filen behöver innehålla läsbar text\./);
  assert.match(
    view(4).summary,
    /^Ingen text kunde läsas ur minst en av filerna i fältet Journalanteckningar\. Varje fil behöver innehålla läsbar text\. Eneo säger inte vilken fil det gäller\./,
    "Eneo names the step, not the file",
  );
  // The same code is what a step that reads each file on its own gives for a field left empty: no file was unreadable.
  assert.match(view(0).summary, /^Fältet Journalanteckningar lämnades tomt, och steget behöver minst en fil\. Lägg till en fil med läsbar text\./);
  for (const files of [0, 1, 4]) {
    assert.equal(view(files).inputMustChange, true, "the way on is back to the form");
    assert.doesNotMatch(view(files).summary, /ljud|inspelning/i);
  }
  assert.match(runErrorView(runError({ code: "typed_io_empty_extraction" })).summary, /^Ingen text kunde läsas ur filen\. Filen behöver innehålla läsbar text\./, "no field: as before");
  assert.match(
    runErrorView(runError({ code: "typed_io_empty_extraction", step_id: "step-audio" }), {}, null, { field: null, given: 1 }).summary,
    /^Ingen text kunde läsas ur filen\. Filen behöver innehålla läsbar text\./,
    "the audio step: as before",
  );
});

test("too much for an upload field's step asks for fewer or smaller files, and does not say splitting helps", () => {
  const field = { field: "Underlag", given: 25 };
  for (const code of ["typed_io_input_too_large", "typed_io_input_exceeds_model_window"]) {
    const { summary, inputMustChange } = runErrorView(runError({ code, step_id: "step-underlag" }), {}, null, field);
    assert.match(summary, /^Filerna i fältet Underlag är fler eller större än steget klarar\. Välj färre eller mindre filer\./, code);
    assert.doesNotMatch(summary, /Dela upp|kortare delar|inspelning/i, code);
    assert.equal(inputMustChange, true);
  }
  assert.match(runErrorView(runError({ code: "typed_io_input_too_large" })).summary, /Dela upp inspelningen eller filen i kortare delar\./, "the audio step's words stay");
  assert.match(
    runErrorView(runError({ code: "flow_provider_unavailable", step_id: "step-underlag" }), {}, null, field).summary,
    /^Tjänsten svarade inte eller var överbelastad\./,
    "a failure that is not about the files is said as for any step",
  );
});

test("a step that read its files one at a time says how far it got, when Eneo's count is of its files, and that it starts over", () => {
  const stopped = (details: Record<string, unknown>, code = "flow_step_timeout", given: number | null = 5) =>
    runErrorView(runError({ code, retryable: true, details }), {}, null, given === null ? null : { field: "Underlag", given }).summary;
  assert.equal(
    stopped({ completed_items: 3, total_items: 5 }),
    "Körningen tog för lång tid eller slutade svara och avbröts. Steget hann läsa 3 av 5 filer, och börjar om från den första när det körs igen. Det går bra att försöka igen om en stund.",
  );
  assert.match(stopped({ completed_items: 0, total_items: 5 }), /Steget hann inte läsa någon av de 5 filerna, och börjar om/);
  assert.match(stopped({ completed_items: 0, total_items: 1 }, "flow_step_timeout", 1), /Steget hann inte läsa filen, och börjar om/);
  assert.match(stopped({ completed_items: 2, total_items: 5 }, "flow_provider_unavailable"), /Steget hann läsa 2 av 5 filer/, "whatever stopped the step");
  for (const details of [{}, { completed_items: 3 }, { completed_items: "3", total_items: 5 }, { completed_items: 5, total_items: 5 }, { completed_items: -1, total_items: 5 }, { completed_items: 1.5, total_items: 5 }, { completed_items: 0, total_items: 0 }]) {
    assert.doesNotMatch(stopped(details), /Steget hann/, `no count from ${JSON.stringify(details)}`);
  }
  // Eneo counts the items of a list and the parts of a long text the same way: only a count of the step's files is one.
  assert.doesNotMatch(stopped({ completed_items: 3, total_items: 12 }), /Steget hann/, "a count that is not of the five files given");
  assert.doesNotMatch(stopped({ completed_items: 3, total_items: 5 }, "flow_step_timeout", null), /Steget hann/, "a step whose files are not known");
  assert.doesNotMatch(stopped({ completed_items: 0, total_items: 5 }, "typed_io_empty_extraction"), /Steget hann/, "nothing was read where the input itself has to change");
});

test("the ways on name what the run was given: audio, files, or both, and the button what has to change", () => {
  const field = { field: "Underlag", given: 2 };
  assert.deepEqual(failureInputWords(audioOnly, null), { choose: "Välj nytt ljud", same: "samma ljud" }, "a flow with one audio step reads as before");
  assert.deepEqual(failureInputWords(null, null), { choose: "Välj nytt ljud", same: "samma ljud" }, "no contract of the run's version: as before");
  assert.deepEqual(failureInputWords({ ...withFields, steps_requiring_input: [] }, null), { choose: "Välj nytt ljud", same: "samma ljud" }, "a flow that takes no file: as before");
  assert.deepEqual(failureInputWords(withFields, null), { choose: "Välj nytt ljud", same: "samma ljud och filer" });
  assert.deepEqual(failureInputWords(withFields, { field: null, given: 1 }), { choose: "Välj nytt ljud", same: "samma ljud och filer" }, "the audio step failed");
  assert.deepEqual(failureInputWords(withFields, field), { choose: "Välj nya filer", same: "samma ljud och filer" }, "the failed field's files are what has to change");
  assert.deepEqual(failureInputWords(documentsOnly, null), { choose: "Välj nya filer", same: "samma filer" }, "a flow without audio has no audio to choose");
});
