import assert from "node:assert/strict";
import test from "node:test";

import { withChartsAsText } from "./chart-blocks";

const fenced = (chart: unknown, fence = "```") => `${fence}chart\n${typeof chart === "string" ? chart : JSON.stringify(chart, null, 2)}\n${fence}`;
const bars = {
  type: "bar",
  title: "Befolkning per kommun",
  x_label: "Kommun",
  unit: "st",
  labels: ["Sundsvall", "Ånge"],
  series: [
    { name: "2024", values: [99_383, 9_012.5] },
    { name: "2025", values: [99_800, null] },
  ],
};
/** Numbers are grouped with a no-break space, as in the file. */
const plain = (markdown: string) => markdown.replace(/ /g, " ");

test("a chart is named, and its figures are the table the file has under it", () => {
  assert.equal(
    plain(withChartsAsText(`# Rapport\n\nFöre.\n\n${fenced(bars)}\n\nEfter.`)).replace(/\n{3,}/g, "\n\n"),
    [
      "# Rapport",
      "",
      "Före.",
      "",
      "*Diagram: Befolkning per kommun. Bilden finns i filen.*",
      "",
      "| Kommun | 2024 (st) | 2025 (st) |",
      "| --- | ---: | ---: |",
      "| Sundsvall | 99 383 | 99 800 |",
      "| Ånge | 9 012,5 | - |",
      "",
      "Efter.",
    ].join("\n"),
  );
});

test("a scatter chart has a row for each point, and a chart without names the file's own words", () => {
  const scatter = { type: "scatter", series: [{ name: "Skolor", x: [1, 2.5], values: [10, null] }] };
  assert.match(withChartsAsText(fenced(scatter)), /\*Diagram\. Bilden finns i filen\.\*\n\n\| Serie \| x \| y \|\n\| --- \| ---: \| ---: \|\n\| Skolor \| 1 \| 10 \|\n\| Skolor \| 2,5 \| - \|/);
  assert.match(withChartsAsText(fenced({ type: "pie", labels: [""], series: [{ name: "Andel", values: [1] }] })), /\| Kategori \| Andel \|\n.*\n\| - \| 1 \|/);
});

test("a chart whose table the document leaves out, or whose figures cannot be read, is named alone", () => {
  for (const chart of [{ ...bars, table: false }, { ...bars, series: "x" }, { ...bars, series: [] }, { ...bars, series: [{ name: "2024" }] }, { ...bars, labels: undefined }]) {
    assert.equal(withChartsAsText(fenced(chart)).trim(), "*Diagram: Befolkning per kommun. Bilden finns i filen.*", JSON.stringify(chart));
  }
});

test("a chart's own words are words: no Markdown of theirs, and no column of theirs", () => {
  const text = withChartsAsText(fenced({ ...bars, title: "A|B *fet*\n[länk](x)?", labels: ["a|b", "<b>"], unit: undefined }));
  assert.ok(text.includes("*Diagram: A\\|B \\*fet\\* \\[länk\\](x)? Bilden finns i filen.*"), text);
  assert.match(text, /\| a\\\|b \|/);
  assert.match(text, /\| \\<b\\> \|/);
});

test("only a chart block is read: a body that is no object, another fence, and a chart shown inside one stay as written", () => {
  for (const text of [
    fenced("{inte json"),
    fenced("[1, 2]"),
    "```json\n{\"type\":\"bar\"}\n```",
    `\`\`\`\`\n${fenced(bars)}\n\`\`\`\``,
    "Ett `chart` i löpande text.\n\n```chart `x` ```",
    "Ingen kod alls.\r\n\r\n| a | b |",
  ]) {
    assert.equal(withChartsAsText(text), text);
  }
});

test("every way Markdown writes the block is read, and the text right against it stays apart from the table", () => {
  for (const block of [fenced(bars, "~~~~"), fenced(bars).replace("```chart", "  ```  chart  "), fenced(bars).replaceAll("\n", "\r\n"), fenced(bars).slice(0, -4)]) {
    assert.match(withChartsAsText(block), /Diagram: Befolkning per kommun/, block);
  }
  const tight = withChartsAsText(`Före.\n${fenced(bars)}\nEfter.\n${fenced({ ...bars, title: "Två" })}`);
  assert.match(tight, /Före\.\n\n\*Diagram/);
  assert.match(tight, /- \|\n\nEfter\.\n\n\*Diagram: Två/);
});
