/**
 * The one owner of how a chart in a document's text reads on the page. In the Markdown of a Word or PDF step Eneo takes a
 * fenced block marked `chart`, one JSON object, and draws it as a picture in the file with its figures in a table under
 * it (its document_rendering/chart_blocks.py; the table is the tool runtime's `chartTable`). The page draws no chart: it
 * names it, says the picture is in the file, and shows the same table. Read only with a finished run's views
 * (components/flow/RunResult), so a page that records or uploads does not load it.
 */

// The rest of the line takes a carriage return too, which `.` does not.
const FENCE = /^ {0,3}(`{3,}|~{3,})([^]*)$/;

const numbers = new Intl.NumberFormat("sv-SE", { maximumFractionDigits: 12 });

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** A chart's own text as literal words on one line: nothing in it is Markdown. */
const literal = (value: unknown): string =>
  typeof value === "string" ? value.replace(/\s+/g, " ").trim().replace(/[\\`*_{}[\]<>|~#&]/g, "\\$&") : "";

/** A value as the file's table writes it: "-" for a missing one. */
const figure = (value: unknown): string => (typeof value === "number" ? numbers.format(value) : "-");

/** The chart's figures as the rows of the file's table, its heading first; null for a chart not shaped as Eneo takes one. */
function figures(chart: Record<string, unknown>): string[][] | null {
  const series = Array.isArray(chart.series) ? chart.series : [];
  if (series.length === 0 || !series.every((one) => isRecord(one) && Array.isArray(one.values))) return null;
  const drawn = series as { name?: unknown; values: unknown[]; x?: unknown }[];
  const unit = literal(chart.unit);
  const named = (name: string) => (unit ? `${name} (${unit})` : name);
  if (chart.type === "scatter") {
    return [
      ["Serie", literal(chart.x_label) || "x", named(literal(chart.y_label) || "y")],
      ...drawn.flatMap(({ name, values, x }) => values.map((value, at) => [literal(name), figure(Array.isArray(x) ? x[at] : null), figure(value)])),
    ];
  }
  if (!Array.isArray(chart.labels)) return null;
  return [
    [literal(chart.x_label) || "Kategori", ...drawn.map(({ name }) => named(literal(name)))],
    ...chart.labels.map((label, at) => [literal(label) || "-", ...drawn.map(({ values }) => figure(values[at]))]),
  ];
}

/** A chart block's Markdown for the page; null when its body is no JSON object, which Eneo makes no file of. */
function chartText(body: string): string | null {
  let chart: unknown;
  try {
    chart = JSON.parse(body);
  } catch {
    return null;
  }
  if (!isRecord(chart)) return null;
  const title = literal(chart.title);
  const line = `*${title ? `Diagram: ${title}` : "Diagram"}${/[.!?]$/.test(title) ? "" : "."} Bilden finns i filen.*`;
  const rows = chart.table === false ? null : figures(chart);
  if (!rows) return line;
  const row = (cells: string[]) => `| ${cells.join(" | ")} |`;
  // The label leads each row; the figures stand under each other at their column's end.
  const rule = rows[0].map((_, column) => (column === 0 ? "---" : "---:"));
  return [line, "", row(rows[0]), row(rule), ...rows.slice(1).map(row)].join("\n");
}

/** A document's Markdown with each chart block as words and a table. A fence of any other kind, and all in it, stays as it is. */
export function withChartsAsText(markdown: string): string {
  const lines = markdown.split("\n");
  const out: string[] = [];
  for (let at = 0; at < lines.length; at += 1) {
    const open = FENCE.exec(lines[at]);
    if (!open || (open[1][0] === "`" && open[2].includes("`"))) {
      out.push(lines[at]);
      continue;
    }
    let end = at + 1;
    for (; end < lines.length; end += 1) {
      const close = FENCE.exec(lines[end]);
      if (close && close[1][0] === open[1][0] && close[1].length >= open[1].length && !close[2].trim()) break;
    }
    const text = open[2].trim() === "chart" ? chartText(lines.slice(at + 1, end).join("\n")) : null;
    // A table ends at a blank line, and starts after one: the text around the block may stand right against it.
    if (text === null) out.push(...lines.slice(at, end + 1));
    else out.push("", text, "");
    at = end;
  }
  return out.join("\n");
}
