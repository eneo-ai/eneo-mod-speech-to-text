import assert from "node:assert/strict";
import test from "node:test";

import type { FlowRunStep } from "./api";
import { inputLossNotice, withInputLoss } from "./input-loss";
import type { StepView } from "./run-progress";

const step = (order: number, label: string): StepView => ({ order, label, state: "done", transcribes: false, note: null });
const result = (order: number, ...codes: string[]): FlowRunStep => ({
  id: `result-${order}`,
  step_id: `step-${order}`,
  step_order: order,
  status: "completed",
  diagnostics: codes.map((code) => ({ code, message: "Step: technical words.", severity: "warning" as const })),
});
const steps = [step(1, "Intervju"), step(2, "Läs dokumenten"), step(3, "Rapport")];

test("a step that got nothing is named, with the words Eneo's own run page has", () => {
  assert.deepEqual(inputLossNotice(steps, [result(1, "empty_flow_input"), result(2), result(3)]), {
    title: "Klar, men kontrollera resultatet",
    description: 'Steget "Intervju" fick inget underlag. Körningen startade utan text eller filer till steget.',
  });
});

test("every step that lost something is said once for each kind, in the flow's order", () => {
  const unreadable = "runtime_input_source_text_unavailable";
  const notice = inputLossNotice(steps, [result(3, "empty_prior_step_input"), result(2, unreadable, unreadable)]);
  assert.equal(
    notice?.description,
    'En uppladdad fil till steget "Läs dokumenten" hade ingen läsbar text, till exempel en skannad PDF. Resultatet bygger inte på den filen. ' +
      'Steget "Rapport" fick inget underlag från det tidigare steget.',
  );
});

test("other diagnostics, none at all, and an Eneo that has none say nothing", () => {
  const older: FlowRunStep = { id: "r", step_id: "s", step_order: 1, status: "completed" };
  for (const results of [[], [result(1)], [older], [result(1, "flow_underlag_summary", "runtime_input_consumed", "toString")]]) {
    assert.equal(inputLossNotice(steps, results), null);
    assert.deepEqual(withInputLoss(steps, results), steps);
  }
});

test("a step the run's graph does not name is still said", () => {
  assert.match(inputLossNotice([], [result(1, "empty_flow_input")])?.description ?? "", /^Steget fick inget underlag\./);
});

test("in the list of steps the sentence stands under its own step", () => {
  assert.deepEqual(
    withInputLoss(steps, [result(2, "runtime_input_source_text_unavailable")]).map((shown) => shown.note),
    [null, "En uppladdad fil till steget hade ingen läsbar text, till exempel en skannad PDF. Resultatet bygger inte på den filen.", null],
  );
});
