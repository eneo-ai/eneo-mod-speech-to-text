import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import test from "node:test";
import {
  deriveRunIdempotencyKey,
  isReviewCheckpointApproved,
  reviewResumeIdempotencyKey,
} from "./api";
import {
  baseMimetype,
  isMimeAllowed,
  isRuntimeFileInput,
  markUploadStep,
  pickSupportedAudioMimetype,
  resolveRuntimeUploadIdleTimeoutMs,
  resolveRuntimeUploadInitialTimeoutMs,
  resolveRuntimeUploadResponseTimeoutMs,
  selectRuntimeInputStep,
  uploadFieldSteps,
  uploadStepOf,
  uploadSteps,
} from "./upload";

if (!globalThis.crypto) {
  Object.defineProperty(globalThis, "crypto", { value: webcrypto });
}

test("runtime upload initial timeout is derived from policy and file size", () => {
  const timeoutMs = resolveRuntimeUploadInitialTimeoutMs(100 * 1024 * 1024, {
    min_timeout_seconds: 30,
    seconds_per_mebibyte: 3,
    max_timeout_seconds: 900,
    idle_timeout_seconds: 120,
  });

  assert.equal(timeoutMs, 300_000);
});

test("runtime upload initial timeout has a conservative size-based fallback", () => {
  assert.equal(resolveRuntimeUploadInitialTimeoutMs(1 * 1024 * 1024, null), 120_000);
  assert.equal(
    resolveRuntimeUploadInitialTimeoutMs(100 * 1024 * 1024, undefined),
    400_000,
  );
  assert.equal(
    resolveRuntimeUploadInitialTimeoutMs(900 * 1024 * 1024, undefined),
    1_800_000,
  );
});

test("runtime upload idle timeout falls back when policy is missing or invalid", () => {
  assert.equal(resolveRuntimeUploadIdleTimeoutMs(undefined), 120_000);
  assert.equal(
    resolveRuntimeUploadIdleTimeoutMs({
      min_timeout_seconds: 30,
      seconds_per_mebibyte: 3,
      max_timeout_seconds: 900,
      idle_timeout_seconds: 0,
    }),
    120_000,
  );
  assert.equal(
    resolveRuntimeUploadIdleTimeoutMs({
      min_timeout_seconds: 30,
      seconds_per_mebibyte: 3,
      max_timeout_seconds: 900,
      idle_timeout_seconds: 45,
    }),
    45_000,
  );
});

test("once every byte is sent, the upload waits the server's published response time", () => {
  const policy = { min_timeout_seconds: 30, seconds_per_mebibyte: 3, max_timeout_seconds: 900, idle_timeout_seconds: 120 };
  // Eneo measures audio before it answers, and says how long that may take.
  assert.equal(resolveRuntimeUploadResponseTimeoutMs(1024, { ...policy, response_timeout_seconds: 660 }), 660_000);
  // An Eneo that says nothing: the longer of the start and idle waits.
  assert.equal(resolveRuntimeUploadResponseTimeoutMs(100 * 1024 * 1024, policy), 300_000);
  assert.equal(resolveRuntimeUploadResponseTimeoutMs(1024, { ...policy, response_timeout_seconds: 0 }), 120_000);
});

test("MIME helpers accept exact, base, and wildcard matches", () => {
  assert.equal(baseMimetype("audio/webm;codecs=opus"), "audio/webm");
  assert.equal(isMimeAllowed("audio/webm;codecs=opus", ["audio/webm"]), true);
  assert.equal(isMimeAllowed("audio/webm", ["audio/wav"]), false);
  assert.equal(isMimeAllowed("audio/webm", ["audio/*"]), true);
  assert.equal(isMimeAllowed("audio/webm", undefined), true);
  assert.equal(isMimeAllowed("audio/webm", []), true);
});

test("audio MIME picker never falls through to a preferred type that the flow disallows", () => {
  assert.equal(
    pickSupportedAudioMimetype(["audio/wav"], () => true),
    "audio/wav",
  );
  assert.equal(
    pickSupportedAudioMimetype(["audio/wav"], (mime) => mime === "audio/wav"),
    "audio/wav",
  );
  assert.equal(
    pickSupportedAudioMimetype(["audio/wav"], (mime) => mime.startsWith("audio/webm")),
    null,
  );
});

test("the recorder prefers Opus and falls back to the browser's own format", () => {
  const chrome = (mime: string) => ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"].includes(mime);
  const firefox = (mime: string) => mime.startsWith("audio/webm") || mime.startsWith("audio/ogg");
  const safari = (mime: string) => mime === "audio/mp4";
  assert.equal(pickSupportedAudioMimetype(undefined, chrome), "audio/webm;codecs=opus");
  assert.equal(pickSupportedAudioMimetype(undefined, firefox), "audio/webm;codecs=opus");
  assert.equal(pickSupportedAudioMimetype(undefined, safari), "audio/mp4");
});

const flowWith = (...steps: { step_id: string; step_order?: number; input_format: string }[]) => ({
  flow_id: "flow",
  published_flow_version: 1,
  form_fields: [],
  steps_requiring_input: steps,
});
const stepIds = (steps: { step_id: string }[]) => steps.map((step) => step.step_id);

test("the primary input step is the flow's audio step wherever it stands, else its first file step by step order", () => {
  const audioFirst = flowWith(
    { step_id: "document-step", step_order: 2, input_format: "document" },
    { step_id: "audio-step", step_order: 1, input_format: "audio" },
  );
  assert.equal(selectRuntimeInputStep(audioFirst)?.step_id, "audio-step");

  // A document step before the audio step: the recording still belongs to the audio step.
  const documentFirst = flowWith(
    { step_id: "audio-step", step_order: 2, input_format: "Audio" },
    { step_id: "document-step", step_order: 1, input_format: "document" },
  );
  assert.equal(selectRuntimeInputStep(documentFirst)?.step_id, "audio-step");

  const documents = flowWith(
    { step_id: "asi", step_order: 2, input_format: "document" },
    { step_id: "underlag", step_order: 1, input_format: "document" },
  );
  assert.equal(selectRuntimeInputStep(documents)?.step_id, "underlag");
  assert.equal(selectRuntimeInputStep(null), null);
});

test("every step that takes files is an upload field, in the flow's order, but an audio primary step", () => {
  const documents = flowWith(
    { step_id: "asi", step_order: 2, input_format: "document" },
    { step_id: "underlag", step_order: 1, input_format: "document" },
    { step_id: "fraga", step_order: 3, input_format: "text" },
  );
  assert.deepEqual(stepIds(uploadSteps(documents)), ["underlag", "asi"], "a step that takes no file is none of them");
  assert.deepEqual(stepIds(uploadFieldSteps(documents)), ["underlag", "asi"], "a flow without audio is a list of fields, its primary step too");

  const withAudio = flowWith(
    { step_id: "bilagor", step_order: 1, input_format: "document" },
    { step_id: "ljud", step_order: 2, input_format: "audio" },
    { step_id: "mer-ljud", step_order: 3, input_format: "audio" },
  );
  assert.deepEqual(stepIds(uploadSteps(withAudio)), ["bilagor", "ljud", "mer-ljud"]);
  assert.deepEqual(stepIds(uploadFieldSteps(withAudio)), ["bilagor", "mer-ljud"], "the audio step is the recorder's; a second one is a field");

  const audioOnly = flowWith({ step_id: "ljud", step_order: 1, input_format: "audio" });
  assert.deepEqual(uploadFieldSteps(audioOnly), [], "a flow with one audio step has no upload field");
  assert.deepEqual(uploadFieldSteps(null), []);
});

test("a failed upload remembers the upload field's step it was for", () => {
  const error = new Error("refused");
  assert.equal(uploadStepOf(error), null, "the primary step's, or no upload's");
  markUploadStep(error, "asi");
  assert.equal(uploadStepOf(error), "asi");
  assert.equal(uploadStepOf("refused"), null);
  markUploadStep("refused", "asi");
  assert.equal(uploadStepOf("refused"), null, "only an error object can carry it");
});

test("runtime input selection falls back to file inputs before arbitrary steps", () => {
  const contract = {
    flow_id: "flow",
    published_flow_version: 1,
    form_fields: [],
    steps_requiring_input: [
      { step_id: "text-step", input_format: "text" },
      { step_id: "file-step", input_format: "file" },
    ],
  };

  assert.equal(selectRuntimeInputStep(contract)?.step_id, "file-step");
});

test("runtime input format classification follows the run-contract upload formats", () => {
  assert.equal(isRuntimeFileInput("audio"), true);
  assert.equal(isRuntimeFileInput("document"), true);
  assert.equal(isRuntimeFileInput("file"), true);
  assert.equal(isRuntimeFileInput("text"), false);
  assert.equal(isRuntimeFileInput(undefined), false);
});

test("run idempotency key is deterministic across object key order", async () => {
  const first = await deriveRunIdempotencyKey({
    flowId: "flow",
    expectedFlowVersion: 1,
    submissionId: "send-1",
    body: {
      expected_flow_version: 1,
      step_inputs: { step: { file_ids: ["file"] } },
      input_payload_json: { b: "2", a: "1" },
    },
  });
  const second = await deriveRunIdempotencyKey({
    flowId: "flow",
    expectedFlowVersion: 1,
    submissionId: "send-1",
    body: {
      input_payload_json: { a: "1", b: "2" },
      step_inputs: { step: { file_ids: ["file"] } },
      expected_flow_version: 1,
    },
  });
  const changed = await deriveRunIdempotencyKey({
    flowId: "flow",
    expectedFlowVersion: 1,
    submissionId: "send-1",
    body: {
      expected_flow_version: 1,
      step_inputs: { step: { file_ids: ["other"] } },
      input_payload_json: { a: "1", b: "2" },
    },
  });

  assert.equal(first, second);
  assert.notEqual(first, changed);
});

test("review checkpoint helpers follow the approve/resume contract", () => {
  assert.equal(isReviewCheckpointApproved(null), false);
  assert.equal(
    isReviewCheckpointApproved({
      id: "checkpoint",
      flow_id: "flow",
      flow_run_id: "run",
      step_id: "step",
      step_order: 1,
      attempt_no: 1,
      state: "awaiting_review",
      revision: 1,
      schema_version: 1,
      created_at: "2026-05-29T10:00:00Z",
      updated_at: "2026-05-29T10:00:00Z",
    }),
    false,
  );
  assert.equal(
    isReviewCheckpointApproved({
      id: "checkpoint",
      flow_id: "flow",
      flow_run_id: "run",
      step_id: "step",
      step_order: 1,
      attempt_no: 1,
      state: "approved",
      revision: 2,
      schema_version: 1,
      created_at: "2026-05-29T10:00:00Z",
      updated_at: "2026-05-29T10:00:00Z",
    }),
    true,
  );
  assert.equal(
    reviewResumeIdempotencyKey("run-id", "checkpoint-id"),
    "review-resume:run-id:checkpoint-id",
  );
});
