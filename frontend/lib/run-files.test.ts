import assert from "node:assert/strict";
import test from "node:test";

import type { FlowRunStep, ResultFile } from "./api";
import { fileText, resultFileViews, runFileName, runInputFiles, runRecordingFiles, transcriptFileName } from "./run-files";

const pdf: ResultFile = {
  file_id: "f1",
  name: "Nämndmöte till rapport 2026-09-23.pdf",
  mimetype: "application/pdf",
  size: 13_619,
  availability: "available",
};

test("a generated file shows Eneo's own name as is, with its type and size in Swedish", () => {
  const [file] = resultFileViews([pdf]);

  assert.equal(file.name, "Nämndmöte till rapport 2026-09-23.pdf");
  assert.equal(file.meta, "PDF, 13,3 kB");
  assert.equal(file.kind, "pdf");
  assert.equal(file.previewable, true);
  assert.equal(file.available, true);
});

test("the page makes no name of its own: whatever Eneo sends is what people see", () => {
  const files = resultFileViews([
    { ...pdf, name: "step_4_output.pdf" },
    { ...pdf, file_id: "f2", name: "step_4_output.pdf" },
    { file_id: "f3", name: "beslut.docx", mimetype: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", size: 87_859 },
    { file_id: "f4", name: "transkribering", mimetype: "text/plain; charset=utf-8" },
    { file_id: "f5", mimetype: "application/pdf" },
  ]);

  assert.deepEqual(files.map((f) => f.name), ["step_4_output.pdf", "step_4_output.pdf", "beslut.docx", "transkribering", "Fil"]);
  assert.deepEqual(files.map((f) => f.meta), ["PDF, 13,3 kB", "PDF, 13,3 kB", "Word, 85,8 kB", "Text", "PDF"]);
  // Only a PDF opens in the browser's own viewer; Word downloads.
  assert.deepEqual(files.map((f) => f.previewable), [true, true, false, false, true]);
});

test("a purged file stays listed but offers nothing to open", () => {
  const [file] = resultFileViews([{ ...pdf, availability: "content_purged" }]);
  assert.equal(file.available, false);
  assert.equal(file.previewable, false);
  assert.equal(file.meta, "Filen har tagits bort.");
});

test("a file the page itself makes is named by the flow and the run's local day and time, as the person saw it", () => {
  // A zone where the day and the hour differ from UTC's, whatever the machine running the test uses.
  process.env.TZ = "Europe/Stockholm";
  assert.equal(transcriptFileName('Möte: "budget" 2/3?', "2026-09-23T14:02:01Z"), "Möte budget 2 3 2026-09-23 16.02 transkribering.txt");
  // Half past eleven at night in UTC is already the next day here.
  assert.equal(runFileName("Nämndmöte", "2026-09-23T23:30:00+00:00"), "Nämndmöte 2026-09-24 01.30.txt");
  assert.equal(transcriptFileName("", undefined), "transkribering.txt");
});

test("a document's file says what its own step wrote: Eneo lays that text out in the file", () => {
  const [file] = resultFileViews([{ ...pdf, step_id: "s2" }]);
  assert.equal(file.stepId, "s2");
  const transcribe: FlowRunStep = { id: "r1", step_id: "s1", status: "completed", output_payload_json: { text: "Transkribering" } };
  // A model step read the transcript and wrote the report (its parameters name the model); the report is what the file says.
  const report: FlowRunStep = {
    id: "r2", step_id: "s2", status: "completed",
    input_payload_json: { runtime_input: { text: "Transkribering" } },
    model_parameters_json: { model_id: "model-1", model_name: "Modell", provider: "azure" },
    output_payload_json: { text: "## Protokoll\n\nBeslut." },
  };
  assert.equal(fileText(file, [transcribe, report]), "## Protokoll\n\nBeslut.");

  // No reliable text, no preview.
  const other = (output: object, extra: object = {}) => fileText(file, [transcribe, { ...report, output_payload_json: output, ...extra }]);
  assert.equal(other({ text: '{"beslut":"Ja"}', structured: { beslut: "Ja" } }), null, "laid out from fields, not from the text");
  assert.equal(other({ text: "## Protokoll", text_overflow: { generated_file_ids: ["f9"] } }), null, "only the start of a longer text");
  assert.equal(other({ text: "## beslut\n\nJa" }, { model_parameters_json: { mode: "template_fill" } }), null, "a filled template lists its fields");
  assert.equal(other({ text: " \n" }), null, "nothing written");
  assert.equal(fileText({ ...file, stepId: null }, [transcribe, report]), null, "no step named: no guess from another step");
  // Eneo keeps a PDF step's text that is already a PDF (%PDF- after leading space) as the file itself.
  assert.equal(other({ text: " \n%PDF-1.7\n1 0 obj" }), null, "the file's bytes, not its text");
  // Only what Eneo lays out as prose: a step it does not say how it made the file, or one that makes none, gives nothing.
  assert.equal(other({ text: "## Protokoll" }, { model_parameters_json: { mode: "a_later_mode" } }), null, "a mode not known to lay text out");
  assert.equal(other({ text: "## Protokoll" }, { model_parameters_json: { mode: "transcribe_only" } }), null, "a transcript step renders no document");
  assert.equal(other({ text: "## Protokoll" }, { model_parameters_json: null }), null, "no parameters: not known how the file was made");
});

test("a flow that writes a summary and renders it verbatim previews the summary, not the transcript", () => {
  // Shaped like the demo flow "Talaridentifiering med namn" (a completed run's step results on the review stack).
  const summary = "# Sammanfattning\n\nMötet handlade om Gunnars ansökan om hemtjänst.";
  const transcript = "[00:00:00 - 00:00:07] SPEAKER_00: Hej Gunnar, tack för att jag fick komma hem till dig idag.";
  const named = transcript.replace("SPEAKER_00", "Maria");
  const steps: FlowRunStep[] = [
    { id: "r1", step_id: "s1", step_order: 1, status: "completed", model_parameters_json: { mode: "transcribe_only" }, output_payload_json: { text: transcript } },
    { id: "r2", step_id: "s2", step_order: 2, status: "completed", model_parameters_json: { mode: "speaker_mapping" }, output_payload_json: { text: named, structured: { speakers: [] } } },
    { id: "r3", step_id: "s3", step_order: 3, status: "completed", output_payload_json: { text: summary } },
    // Rendera PDF: render_verbatim lays its input out as it is, so its own output text is that input.
    { id: "r4", step_id: "s4", step_order: 4, status: "completed", model_parameters_json: { mode: "render_verbatim" }, output_payload_json: { text: summary } },
  ];
  const [file] = resultFileViews([{ ...pdf, name: "Talaridentifiering med namn 2026-09-25.pdf", step_id: "s4", source: "declared_artifact" }]);
  assert.equal(fileText(file, steps), summary);
});

test("a run's given files are read per step, in the flow's order, whichever step took them", () => {
  const steps = [
    { id: "r3", step_id: "summary", step_order: 3, status: "completed" },
    { id: "r2", step_id: "audio", step_order: 2, status: "completed", runtime_input_file_ids: ["part-1", "part-2"] },
    { id: "r1", step_id: "bilagor", step_order: 1, status: "completed", runtime_input_file_ids: ["doc-1", 7, null] },
    { id: "r4", step_id: "tom", step_order: 4, status: "completed", runtime_input_file_ids: [] },
  ] as unknown as FlowRunStep[];
  assert.deepEqual(
    runInputFiles(steps).map(({ step, fileIds }) => [step.step_id, fileIds]),
    [
      ["bilagor", ["doc-1"]],
      ["audio", ["part-1", "part-2"]],
    ],
  );
  assert.deepEqual(runInputFiles([steps[0]]), [], "a run given no files");
});

test("a run's recording is the files of the step that transcribes, not of a document step before it", () => {
  const steps = [
    { id: "r1", step_id: "bilagor", step_order: 1, status: "completed", runtime_input_file_ids: ["doc-1"] },
    { id: "r2", step_id: "audio", step_order: 2, status: "completed", runtime_input_file_ids: ["part-1", "part-2"] },
  ] as unknown as FlowRunStep[];
  const graph = [
    { order: 1, transcribes: false },
    { order: 2, transcribes: true },
  ];
  assert.deepEqual(runRecordingFiles(steps, graph), ["part-1", "part-2"]);
  assert.deepEqual(runRecordingFiles([steps[0]], graph), [], "a run given documents alone has no recording to save");
  assert.deepEqual(runRecordingFiles(steps, [{ order: 1, transcribes: false }, { order: 2, transcribes: false }]), [], "no step transcribes: a document is not offered as one");
});
