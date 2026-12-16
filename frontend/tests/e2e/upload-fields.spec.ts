/**
 * A flow with more than one step that takes files: each step has an upload field of its own, which takes several files,
 * and the run is started with every step's files under that step. A flow whose audio step stands after a document step
 * still records, and a required field left empty is said in the form before anything is sent.
 */
import type { Page, Request } from "@playwright/test";
import ids from "../fixtures/ids.json";
import { expect, test } from "./gate";
import { chooseDocuments, chooseFile, needsRecording, setup, uploadFields } from "./screens";

test.beforeEach(({}, info) =>
  test.skip(!["laptop-1440-light", "phone-390-light"].includes(info.project.name), "one laptop and one phone"),
);

type StepInputs = Record<string, { file_ids: string[] } & Record<string, unknown>>;

/** The uploads the page makes, by the step each went to, and the run it then asks for. */
function eneoSees(page: Page) {
  const uploads: string[] = [];
  page.on("request", (request) => {
    const step = /\/steps\/([^/]+)\/runtime-files\//.exec(new URL(request.url()).pathname)?.[1];
    if (step && request.method() === "POST") uploads.push(step);
  });
  const isRunStart = (request: Request) => request.method() === "POST" && /\/flows\/[^/]+\/runs\/$/.test(new URL(request.url()).pathname);
  const runStart = async () => (await page.waitForRequest(isRunStart)).postDataJSON() as { step_inputs?: StepInputs };
  return { uploads, runStart };
}

test("a flow with two upload steps has a field for each, with the author's name and words, and the run gets both steps' files", async ({ page }) => {
  const eneo = eneoSees(page);
  await uploadFields(page);
  const files = page.getByRole("region", { name: "Filerna" });
  // Each field's control carries the author's name for the step.
  await expect(files.getByRole("button", { name: "Underlag", exact: true })).toBeAttached();
  await expect(files.getByRole("button", { name: "ASI", exact: true })).toBeAttached();
  await expect(files.getByText("Ladda upp ASIn (en eller flera filer). Tar emot Word, PDF och text", { exact: false })).toBeVisible();
  await expect(page.getByRole("radio"), "a flow without audio has no ways in to choose between").toHaveCount(0);

  await chooseDocuments(page, "underlag", ["utredning.pdf", "samtal-med-skolan.pdf"]);
  await chooseDocuments(page, "asi", ["asi-intervju.pdf"]);
  // More files later join the ones the field holds.
  await chooseDocuments(page, "underlag", ["journal.pdf"]);
  await expect(page.getByRole("list", { name: "Valda filer: Underlag" }).getByRole("listitem")).toHaveCount(3);
  await expect(page.getByRole("list", { name: "Valda filer: ASI" }).getByRole("listitem")).toHaveCount(1);

  const started = eneo.runStart();
  await page.getByRole("button", { name: "Skapa dokument" }).click();
  const { step_inputs } = await started;
  expect(Object.keys(step_inputs ?? {}).sort()).toEqual([ids.steps.underlag, ids.steps.asi].sort());
  expect(step_inputs![ids.steps.underlag].file_ids).toHaveLength(3);
  expect(step_inputs![ids.steps.asi]).toEqual({ file_ids: [expect.any(String)] });
  expect(eneo.uploads, "each file went to its own step").toEqual([ids.steps.underlag, ids.steps.underlag, ids.steps.underlag, ids.steps.asi]);
  await page.waitForURL(/[?&]run=/);
});

test("one file is removed on its own, and the focus stays in the field", async ({ page }) => {
  await uploadFields(page);
  await chooseDocuments(page, "underlag", ["utredning.pdf", "samtal-med-skolan.pdf"]);
  await chooseDocuments(page, "asi", ["asi-intervju.pdf"]);
  await page.getByRole("button", { name: "Ta bort utredning.pdf" }).click();
  await expect(page.getByRole("button", { name: "Ta bort utredning.pdf" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Ta bort samtal-med-skolan.pdf" })).toBeFocused();
  await expect(page.getByRole("button", { name: "Ta bort asi-intervju.pdf" }), "the other field keeps its file").toBeVisible();
  await expect(page.getByText("utredning.pdf togs bort.")).toBeAttached();
});

test("a file the field's step does not take is said under the field, by name, and the ones that fit are taken", async ({ page }) => {
  await uploadFields(page);
  // The chooser offers the step's types; a file dropped on the field, or picked past the filter, is checked all the same.
  await page.locator(`input[data-upload-field="${ids.steps.underlag}"]`).setInputFiles([
    { name: "utredning.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4\n%%EOF\n") },
    { name: "tom.pdf", mimeType: "application/pdf", buffer: Buffer.alloc(0) },
  ]);
  await expect(page.getByRole("button", { name: "Ta bort utredning.pdf" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Ta bort tom.pdf" })).toHaveCount(0);
  await expect(page.getByRole("main").getByText("”tom.pdf” lades inte till: filen är tom.")).toBeVisible();
});

test("a required upload field left empty is said in the form before anything is sent, and then both steps' files go", async ({ page }) => {
  const eneo = eneoSees(page);
  await setup(page, ids.flows.flow7);
  await chooseFile(page);
  await page.getByRole("button", { name: "Skapa dokument" }).click();
  await expect(page.getByRole("main").getByText("Lägg till minst en fil för att skapa dokumentet.")).toBeVisible();
  expect(eneo.uploads, "nothing was uploaded for a run Eneo would refuse").toEqual([]);
  await expect(page.getByRole("button", { name: "Byt fil" }), "the chosen audio file stays").toBeVisible();

  await chooseDocuments(page, "bilagor", ["kallelse.pdf", "budget.pdf"]);
  await expect(page.getByText("Lägg till minst en fil för att skapa dokumentet.")).toHaveCount(0);
  const started = eneo.runStart();
  await page.getByRole("button", { name: "Skapa dokument" }).click();
  const { step_inputs } = await started;
  expect(step_inputs![ids.steps.audio].file_ids, "the audio is the audio step's, though a document step stands before it").toHaveLength(1);
  expect(step_inputs![ids.steps.bilagor].file_ids).toHaveLength(2);
  expect(eneo.uploads).toEqual([ids.steps.audio, ids.steps.bilagor, ids.steps.bilagor]);
  await page.waitForURL(/[?&]run=/);
});

test("a flow with a document step before its audio step offers recording, with the documents' field in its details", async ({ page }) => {
  needsRecording();
  await setup(page, ids.flows.flow7);
  await expect(page.getByRole("radio", { name: /^Spela in/ })).toBeVisible();
  await expect(page.getByRole("radio", { name: /^Ladda upp/ })).toBeVisible();
  await page.getByRole("radio", { name: /^Spela in/ }).click();
  await expect(page.locator(`input[data-upload-field="${ids.steps.bilagor}"]`)).toBeAttached();
  await expect(page.getByRole("main").getByRole("button", { name: "Bilagor", exact: true })).toBeAttached();
});
