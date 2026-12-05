import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Report, cellWidth, errorLine, errorSpans, lineSpans, markerCell, paint, resolveColor, terminalText, wrap, wrapSpans, type MarkerName } from "@staix/cli-output";

// Runs the CLI output standard v1 fixtures shipped inside the installed @staix/cli-output package
// against its own renderer, so a broken install or pin drift fails here. No network, no copied fixtures.
const pkgRoot = dirname(dirname(fileURLToPath(import.meta.resolve("@staix/cli-output"))));
const fixtures = join(pkgRoot, "fixtures", "v1");
const load = (name: string): any => JSON.parse(readFileSync(join(fixtures, name), "utf8"));

test("installed package is the pinned 0.1.6", () => {
  expect(JSON.parse(readFileSync(join(pkgRoot, "package.json"), "utf8")).version).toBe("0.1.6");
});
const colors = load("color.json"), markers = load("markers.json"), errors = load("error-line.json");
const widths = load("width.json");
const texts = load("text.json"), wraps = load("wrap.json"), spanWraps = load("span-wrap.json");
for (const c of colors) test(`color ${c.id}`, () => {
  const actual = resolveColor(c.flag, c.env, "tool");
  if ("expectedError" in c) expect(actual).toEqual(new Error(c.expectedError));
  else expect(actual).toBe(c.expected);
});
for (const c of markers) test(`marker ${c.id}`, () => { expect(markerCell(c.name as MarkerName, false)).toBe(c.utf8); expect(markerCell(c.name as MarkerName, true)).toBe(c.ascii); });
for (const c of errors) test(`error ${c.id}`, () => {
  expect(errorLine(c.tool, c.what, c.why, c.options, "columns" in c ? c.columns : undefined)).toEqual(c.expected);
  const spans = errorSpans(c.tool, c.what, c.why, c.options, "columns" in c ? c.columns : undefined);
  expect<unknown>(spans).toEqual(c.spans);
  expect(spans.map(line => paint(line, true))).toEqual(c.colored);
});
for (const c of widths) test(`width ${c.id}`, () => expect(cellWidth(c.text)).toBe(c.cells));
for (const c of texts) test(`text ${c.id}`, () => expect(terminalText(c.input, c.options)).toBe(c.expected));
for (const c of wraps) test(`wrap ${c.id}`, () => expect(wrap(c.input, c.columns, c.hang, undefined, false, c.split as Parameters<typeof wrap>[5])).toEqual(c.expected));
for (const c of spanWraps) test(`span wrap ${c.id}`, () => {
  const lines = wrapSpans(c.input as Parameters<typeof wrapSpans>[0], c.columns, c.hang);
  expect<unknown>(lines).toEqual(c.expected);
  expect(lines.map(line => paint(line, true, c.styles))).toEqual(c.colored);
});
const reports = readdirSync(join(fixtures, "report")).filter(f => f.endsWith(".json")).sort();
test("report fixtures are present", () => expect(reports.length).toBeGreaterThan(0));
test("0.1.5 and 0.1.6 conformance cases are included", () => {
  expect(widths.length).toBeGreaterThan(0);
  expect(texts.some((entry: { id: string }) => entry.id === "esc-before-astral")).toBe(true);
  expect(reports).toContain("empty-style.json");
  expect(widths.some((entry: { id: string }) => entry.id === "lam-alef")).toBe(true);
  expect(widths.some((entry: { id: string }) => entry.id === "indic-conjunct")).toBe(true);
  expect(wraps.some((entry: { id: string }) => entry.id === "indic-conjunct-over-width")).toBe(true);
});
for (const file of reports) {
  const fixture = load(join("report", file));
  test(`report ${fixture.id}`, () => {
    const sanitize = fixture.input.sanitizer === "quote-headers" ? (text: string) => text.replace(/^(?=\s*(\[agent-hub\b|--- from ))/gim, "> ")
      : fixture.input.sanitizer === "drop-cr" ? (text: string) => text.replace(/\r/g, "") : undefined;
    const report = new Report(fixture.input.columns ?? undefined, fixture.input.ascii, { sanitize, styles: fixture.input.styles, ...fixture.input.reportOptions });
    for (const operation of fixture.input.operations) {
      switch (operation.op) {
        case "note": report.note(operation.text, operation.role); break;
        case "line": report.line(operation.text); if (operation.lines) expect(lineSpans(operation.text, fixture.input.columns ?? undefined).map(line => paint(line, false))).toEqual(operation.lines); break;
        case "append": report.append(operation.lines); break;
        case "header": report.header(operation.tool, operation.name, operation.context); break;
        case "section": report.section(operation.name, operation.count); break;
        case "kv": report.kv(operation.rows, operation.indent, operation.options); break;
        case "bullet": report.bullet(operation.marker, operation.text, operation.nested); break;
        case "next": report.next(operation.command); break;
        case "table": report.table(operation.head, operation.rows, operation.flexible, operation.options); break;
        case "summary": report.summary(operation.counts); break;
        default: throw new Error(`fixture report/${file}: unknown operation ${operation.op}; the installed @staix/cli-output fixtures are newer than this runner: add the operation here or keep the pin at 0.1.6`);
      }
    }
    expect(report.render(false)).toEqual(fixture.plain); expect(report.render(true)).toEqual(fixture.colored);
  });
}
