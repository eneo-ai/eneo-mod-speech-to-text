/**
 * The one owner of what a finished run says when a step lost what it was to read. Eneo lets such a run complete and marks
 * the step (`diagnostics` of the run's step), so the result is there but may lack what the person sent; its own run page
 * says "Klar, men kontrollera resultatet" (web-next, INPUT_LOSS_CODES). The same codes and words here, with the step named
 * where the notice stands apart from the steps.
 */

import type { FlowRunStep } from "./api";
import type { StepView } from "./run-progress";

/** Each code's sentence, whose subject is the step: "Steget", or the step by name. */
const LOSSES = new Map<string, (subject: string) => string>([
  ["empty_flow_input", (step) => `${step} fick inget underlag. Körningen startade utan text eller filer till steget.`],
  ["empty_prior_step_input", (step) => `${step} fick inget underlag från det tidigare steget.`],
  [
    "runtime_input_source_text_unavailable",
    (step) => `En uppladdad fil till ${step[0].toLowerCase()}${step.slice(1)} hade ingen läsbar text, till exempel en skannad PDF. Resultatet bygger inte på den filen.`,
  ],
]);

/** What a step lost, each kind once. Every other diagnostic is for the flow's author or support, and is not said. */
function lossesOf(result: FlowRunStep, subject: string): string[] {
  const codes = new Set((result.diagnostics ?? []).map((diagnostic) => diagnostic.code));
  return [...LOSSES].filter(([code]) => codes.has(code)).map(([, sentence]) => sentence(subject));
}

/** The notice over a finished run's result, in the steps' order; null when no step lost anything. */
export function inputLossNotice(steps: readonly StepView[], results: readonly FlowRunStep[]): { title: string; description: string } | null {
  const names = new Map(steps.map((step) => [step.order, step.label]));
  const said = [...results]
    .sort((a, b) => (a.step_order ?? 0) - (b.step_order ?? 0))
    .flatMap((result) => {
      const name = names.get(result.step_order ?? 0);
      return lossesOf(result, name ? `Steget "${name}"` : "Steget");
    });
  return said.length ? { title: "Klar, men kontrollera resultatet", description: said.join(" ") } : null;
}

/** The run's steps, each that lost something with its sentence under its name. */
export function withInputLoss(steps: readonly StepView[], results: readonly FlowRunStep[]): StepView[] {
  const byOrder = new Map(results.map((result) => [result.step_order, lossesOf(result, "Steget").join(" ")]));
  return steps.map((step) => ({ ...step, note: byOrder.get(step.order) || step.note }));
}
