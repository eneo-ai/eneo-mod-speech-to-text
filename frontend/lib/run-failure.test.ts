import assert from "node:assert/strict";
import test from "node:test";

import type { FlowRunError, RunContract } from "./api";
import { failureInputWords, runErrorView } from "./run-failure";

const runError = (overrides: Partial<FlowRunError>): FlowRunError => ({
  code: "flow_task_failure",
  message: "Flow execution failed.",
  retryable: false,
  ...overrides,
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

test("no readable text in an upload field names the field and never the audio, and says what is true of the files it was given", () => {
  const view = (files: number | null) => runErrorView(runError({ code: "typed_io_empty_extraction", step_id: "step-journal", step_order: 3 }), {}, null, { field: "Journalanteckningar", given: files });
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
  // Files Eneo has removed since the run cannot be counted, and the field was not left empty.
  assert.match(view(null).summary, /^Ingen text kunde läsas ur filerna i fältet Journalanteckningar\. Varje fil behöver innehålla läsbar text\./);
  assert.doesNotMatch(view(null).summary, /lämnades tomt/);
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
