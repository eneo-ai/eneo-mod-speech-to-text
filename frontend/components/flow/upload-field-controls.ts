// How the page reaches an upload field's own controls from outside the field: its chooser carries its step's id. Apart
// from the fields themselves (UploadFields), whose code loads only for a flow that has a step for them.

/** An upload field's file chooser by its step, which carries the step's id. */
const chooserOf = (stepId: string) =>
  [...document.querySelectorAll<HTMLInputElement>("[data-upload-field]")].find((input) => input.dataset.uploadField === stepId) ?? null;

/** The control that opens an upload field's chooser, so a problem can move focus to it: the field's one button. */
export function uploadFieldControl(stepId: string): HTMLElement | null {
  return chooserOf(stepId)?.closest(".astryx-field")?.querySelector<HTMLElement>("button") ?? null;
}

/** Opens an upload field's file chooser, as a press on the field does: for the page's primary action. */
export function openUploadField(stepId: string): void {
  chooserOf(stepId)?.click();
}
