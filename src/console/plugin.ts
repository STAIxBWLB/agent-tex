// The atex agent-console plugin (issue #13). The console imports this module in its own process: snapshots read the
// state directory and the declared output PDFs of the listed projects, a confirmed rebuild or render starts the CLI as
// a separate process (it takes the project lock like any build), and page notes are stored by atex in its state.
import type { ActionResult, ConsoleHost, ConsolePlugin, ReviewThread } from "@staix/agent-console/contract";
import { createHash } from "node:crypto";
import { spawn as spawnProcess } from "node:child_process";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import { parseLog } from "../log/parse.ts";
import { engines, version } from "../../package.json";
import {
  addNote, CHECK_FINDINGS_MAX, currentPdf, lastArtifact, listProjects, loadNotes, NotesError, pngSize, projectView, readFileBounded, readRendered, renderedPageSizes, resolveNote, type ProjectView,
} from "./state.ts";

type Env = Record<string, string | undefined>;
/** Runs the CLI with these arguments in a project folder, detached; tests replace it. */
export type Starter = (args: string[], cwd: string) => void | Promise<void>;

const CLI = fileURLToPath(new URL("../../bin/atex.js", import.meta.url));
const startCli: Starter = (args, cwd) => new Promise<void>((resolve, reject) => {
  // The CLI runs on the console's own Bun with its output ignored, so its version refusal (bin/atex.js) would go unseen. Like there, a prerelease counts as its release.
  const bun = process.versions.bun ?? "";
  if (!Bun.semver.satisfies(bun.replace(/-.*/, ""), engines.bun)) throw new Error(`the console runs on Bun ${bun}, atex needs ${engines.bun}; update Bun and restart the console`);
  const child = spawnProcess(process.execPath, [CLI, ...args, "--json"], { cwd, detached: true, stdio: "ignore" });
  child.once("error", reject);
  child.once("spawn", () => { child.unref(); resolve(); });
});

const panel = (host: ConsoleHost) => {
  const { ui } = host;
  const root = ui.h("div", { class: "atex" });
  host.mount.append(root);
  let id = "projects";
  let pick: string | undefined;
  const send = async (input: Record<string, unknown> & { action: string }) => {
    const result = await host.action(input);
    if (!result.ok) throw new Error("error" in result ? String(result.error) : "not saved");
    if ("message" in result && result.message) host.toast(String(result.message));
  };
  host.onSnapshot((snap) => {
    if (typeof snap.error === "string") { root.replaceChildren(ui.notice(snap.error, "warn")); return; }
    const projects = (snap.projects ?? []) as { id: string; root: string; status: string; receipt: string; error?: string; pages: number | null }[];
    if (!projects.length) { root.replaceChildren(ui.empty("No projects", "Run atex console add DIR in a project folder.")); return; }
    const chosen = projects.find((p) => p.id === pick) ?? projects[0]!;
    const nav = ui.h("p", {}, ...projects.flatMap((p, i) => [i ? " · " : "", ui.link({ panel: id, params: { project: p.id } }, p.root.split("/").pop() || p.root)]));
    const tools = ui.h("p", {},
      ui.button("Rebuild and check", () => void send({ action: "rebuild", project: chosen.id })),
      " ", ui.button("Render pages", () => void send({ action: "render", project: chosen.id })));
    if (id === "projects") {
      root.replaceChildren(ui.table({ caption: "Listed projects", columns: [{ key: "root", label: "Project" }, { key: "status", label: "Last build" }, { key: "pages", label: "Pages", align: "end", format: "number" }, { key: "receipt", label: "Receipt" }],
        rows: projects.map((p) => ({ root: p.root, status: p.error ? `error: ${p.error}` : p.status, pages: p.pages ?? "", receipt: p.receipt })) }), tools);
      return;
    }
    const data = ((snap.byProject ?? {}) as Record<string, Record<string, unknown>>)[chosen.id] ?? {};
    if (id === "build") {
      const findings = (data.findings ?? []) as Record<string, string | number>[];
      const diagnostics = (data.diagnostics ?? []) as Record<string, string | number>[];
      root.replaceChildren(nav, tools,
        data.checkNotice ? ui.notice(String(data.checkNotice), "warn") : ui.h("span", {}),
        findings.length ? ui.table({ caption: "atex check findings", columns: [{ key: "severity", label: "Severity" }, { key: "code", label: "Code" }, { key: "where", label: "Where" }, { key: "message", label: "Message" }], rows: findings }) : ui.empty("No check findings", "Run Rebuild and check."),
        diagnostics.length ? ui.table({ caption: "Build log", columns: [{ key: "kind", label: "Kind" }, { key: "code", label: "Code" }, { key: "where", label: "Where" }, { key: "message", label: "Message" }], rows: diagnostics }) : ui.h("span", {}));
      return;
    }
    if (id === "pdf") {
      root.replaceChildren(nav, tools, data.pdf ? ui.frame({ asset: String(data.pdf), title: "Output PDF" }) : ui.empty("No PDF yet", "Run Rebuild and check."));
      return;
    }
    const review = data.review as { doc: Parameters<typeof ui.review>[0]["doc"]; threads: ReviewThread[] } | undefined;
    root.replaceChildren(nav, tools,
      data.morePages ? ui.notice(String(data.morePages), "warn") : ui.h("span", {}),
      review ? ui.review({ doc: review.doc, threads: review.threads, onComment: (c) => send({ action: "comment", project: chosen.id, anchor: c.anchor, body: c.body }) })
        : ui.empty("No page images", "Run Render pages."));
  });
  return { show(panelId: string, params?: Record<string, string>) { id = panelId; pick = params?.project; }, hide() {}, destroy() { root.remove(); } };
};
const PANEL_JS = `export default ${panel.toString()};`;

const where = (f: { file: string | null; line: number | null; page?: number | null }) =>
  f.file ? `${f.file}${f.line ? `:${f.line}` : ""}` : f.page ? `page ${f.page}` : "";

const isDigest = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);

/** PDF digests by variant; null when an entry is malformed or names a variant twice. Both files come from disk. */
function digests(list: unknown): Map<string, string> | null {
  if (!Array.isArray(list)) return null;
  const found = new Map<string, string>();
  for (const pdf of list as ({ variant?: unknown; sha256?: unknown } | null)[]) {
    if (typeof pdf?.variant !== "string" || !isDigest(pdf.sha256) || found.has(pdf.variant)) return null;
    found.set(pdf.variant, pdf.sha256);
  }
  return found.size ? found : null;
}

/** PDF digests by the name that `name` gives; null for a malformed digest or a name used twice, which identify nothing. */
function named(list: unknown, name: (pdf: { path?: unknown; name?: unknown; variant?: unknown }) => unknown): Map<string, string | null> {
  const found = new Map<string, string | null>();
  for (const pdf of Array.isArray(list) ? list : []) {
    const key = pdf ? name(pdf) : null;
    if (typeof key === "string") found.set(key, !found.has(key) && isDigest(pdf.sha256) ? pdf.sha256 : null);
  }
  return found;
}

/** Whether two such lists give one name different digests. Entries that identify nothing are passed over. */
const differ = (a: Map<string, string | null>, b: Map<string, string | null>) => [...a].some(([name, sha256]) => sha256 && b.get(name) && b.get(name) !== sha256);

/**
 * Whether the receipt names the PDFs of the last build. A build writes result.json before it replaces the PDFs, so after
 * a failed replacement the project still holds the PDFs, and the receipt, of an earlier build.
 * One PDF that differs is enough for false; true needs every PDF on both sides. checkCurrent compares the source trees.
 * Several PDFs keep the names the container gave them, each its own; a single one may have any name (--out), but needs one.
 */
function published(view: ProjectView): boolean | null {
  const outputs: unknown = view.result?.outputs, list: unknown = view.receipt?.outputs;
  if (!Array.isArray(outputs) || !Array.isArray(list)) return null;
  const lone = outputs.length === 1 && list.length === 1;
  const file = (value: unknown) => typeof value !== "string" || !value ? null : lone ? "" : basename(value);
  const built = named(outputs, pdf => file(pdf.path)), have = named(list, pdf => file(pdf.name));
  if (differ(built, have)) return false;
  return built.size > 0 && built.size === outputs.length && have.size === list.length && built.size === have.size
    && [...built].every(([name, sha256]) => sha256 && have.get(name) === sha256) ? true : null;
}

/** Whether a report from before issue #61, which names no digest but the first, covered only this build's single PDF. */
function legacySingle(check: NonNullable<ProjectView["check"]>, output: { variant: string; path: unknown }, receipt: ProjectView["receipt"]): boolean {
  const incomplete: unknown = check.incomplete ?? [], list: unknown = receipt?.outputs;
  if (typeof output.path !== "string" || !output.path || !Array.isArray(incomplete)) return false;
  if (Array.isArray(list) && list.some(saved => typeof saved?.name !== "string" || !saved.name)) return false;
  const info = output.path.replace(/^out\/(.*)\.pdf$/, "check/$1.pdfinfo.txt");
  return Object.keys(check.pages ?? {}).every(variant => variant === output.variant)
    && incomplete.every(entry => typeof entry === "string" && (!entry.endsWith(".pdfinfo.txt") || entry === info));
}

/** Whether the report and the receipt each name one PDF, and not the same one. A report from before issue #61 lists its PDFs only by their page counts. */
function singlesDiffer(check: NonNullable<ProjectView["check"]>, receipt: ProjectView["receipt"]): boolean {
  const placed: unknown = receipt?.outputs, checked: unknown = check.checked;
  if (!Array.isArray(placed) || placed.length !== 1) return false;
  // Its missing page counts are only in `incomplete`, and each can be another PDF's.
  const gaps: unknown = check.incomplete ?? [];
  if (checked === undefined ? Object.keys(check.pages ?? {}).length !== 1 || !Array.isArray(gaps) || gaps.some(entry => String(entry).endsWith(".pdfinfo.txt")) : !Array.isArray(checked) || checked.length !== 1) return false;
  const then: unknown = checked === undefined ? check.pdfSha256 : (checked as { sha256?: unknown }[])[0]?.sha256, now: unknown = placed[0]?.sha256;
  return isDigest(then) && isDigest(now) && then !== now;
}

/**
 * Whether the check report belongs to the last build: it checked every PDF of that build (or is that failed build's report).
 * One known difference is enough for false, and true needs everything to match; otherwise it is null, such as for a report of several PDFs from before issue #61.
 */
function checkCurrent(view: ProjectView): boolean | null {
  const { check } = view;
  if (!check) return false;
  // A damaged result says nothing about the last build, like a missing one.
  const last = view.result, outputs: unknown = last?.outputs;
  const result = last?.status === "failed" || (last?.status === "ok" && Array.isArray(outputs) && outputs.some(pdf => isDigest(pdf?.sha256))) ? last : null;
  if (result && result.status !== "ok") return result.buildId != null && check.buildId === result.buildId;
  // The check, the last build and the PDFs in place belong together only when all three name one source tree.
  const trees = [check.sourceTreeSha256, result?.sourceTreeSha256, view.receipt?.sourceTreeSha256];
  const sameTree = new Set(trees.filter(isDigest)).size > 1 ? false : trees.every(isDigest) || null;
  // Without the last build's result, a failed check may still be that build's.
  if (!result) return check.status !== "build-failed" && (sameTree === false || singlesDiffer(check, view.receipt)) ? false : null;
  if (check.status === "build-failed" || sameTree === false) return false;
  const same = published(view);
  if (same === false || differ(named(result.outputs, pdf => pdf.variant), named(check.checked, pdf => pdf.variant))) return false;
  const now = digests(result.outputs);
  if (!now) return null;
  const then = Array.isArray(check.checked) && check.checked.every(pdf => typeof pdf?.complete === "boolean") ? digests(check.checked) : null;
  if (!then) {
    // Such a report names only its first PDF. When the last build did not make that one, the report is from another build.
    const first = isDigest(check.pdfSha256) ? check.pdfSha256 : null;
    if (first && ![...now.values()].includes(first)) return false;
    if (check.checked !== undefined || now.size !== 1 || !legacySingle(check, result.outputs[0]!, view.receipt)) return null;
    // A receipt of several PDFs is from an earlier build, whatever its first one is.
    if ((view.receipt?.outputs?.length ?? 0) > 1) return false;
    return first && same && sameTree ? true : null;
  }
  return same && sameTree && now.size === then.size && [...now.keys()].every(variant => then.has(variant)) ? true : null;
}

/** What the Build panel says above the findings when they do not cover every PDF of the last build, or not all of it. */
function checkNotice(view: ProjectView): string | undefined {
  const current = checkCurrent(view);
  const checked = view.check && digests(view.check.checked) ? view.check.checked! : [];
  const partial = checked.filter(pdf => pdf.complete === false).map(pdf => pdf.variant);
  const list: unknown = view.check?.incomplete;
  const unusable = Array.isArray(list) ? list.filter(entry => typeof entry === "string") : [];
  const total = (view.check?.counts?.blocking ?? 0) + (view.check?.counts?.warning ?? 0);
  return [
    current === false ? "The findings are from an earlier build; run Rebuild and check." : "",
    current === null ? "It is not known whether the findings match every PDF of the last build; run Rebuild and check." : "",
    // A failed build checked no PDF, and a report from before issue #61 does not say which PDFs the list concerns.
    partial.length || unusable.length ? `Some checks could not run${partial.length ? ` on: ${partial.join(", ")}` : ""}.${unusable.length ? ` Missing or unusable: ${unusable.join(", ")}.` : ""} The README lists what to do for each under "Checks that could not run".` : "",
    total > CHECK_FINDINGS_MAX ? `Only the first ${CHECK_FINDINGS_MAX} of ${total} findings are shown; atex check lists them all.` : "",
  ].filter(Boolean).join(" ") || undefined;
}

function summary(view: ProjectView) {
  return {
    id: view.id, root: view.root, ...(view.error ? { error: view.error } : {}),
    status: view.result?.status ?? "not built", receipt: view.receipt?.id ?? "", pages: view.receipt?.outputs?.[0]?.pages ?? null,
  };
}

/** The same available, ordered pages back the document, its thread positions and incoming selectors. */
function pageReview(view: ProjectView) {
  const rendered = renderedPageSizes(view);
  const pdf = rendered?.pdf ?? null;
  const pages = rendered?.pages.map(p => ({ ...p, asset: `${view.id}/render/${rendered.pdf}/${Buffer.from(p.file, "utf8").toString("base64url")}` })) ?? [];
  // A new subset of the same PDF has different review slots, even though saved notes still use the same PDF hash.
  const generation = createHash("sha256").update(JSON.stringify([pdf, pages.map(p => [p.page, p.file])])).digest("hex").slice(0, 16);
  return { pages, pdf, path: `${view.id}/pages/${generation}` };
}

function details(view: ProjectView, panel: string) {
  if (panel === "pdf") return { pdf: view.receipt && view.project?.outputs[0] ? `${view.id}/pdf` : null };
  if (panel === "build") {
    const log = lastArtifact(view, "log", 64 << 20);
    const diagnostics = log ? parseLog(new TextDecoder().decode(log)).diagnostics.filter(d => d.kind !== "info").slice(0, 500)
      .map(d => ({ kind: d.kind, code: d.code, where: where(d), message: d.message })) : [];
    const findings = (view.check?.findings ?? []).slice(0, CHECK_FINDINGS_MAX).map(f => ({ severity: f.severity, code: f.code, where: where(f), message: f.message }));
    return { findings, diagnostics, checkCurrent: view.check ? checkCurrent(view) : undefined, checkNotice: view.check ? checkNotice(view) : undefined };
  }
  if (panel !== "pages") return {};
  let notes: ReturnType<typeof loadNotes>;
  let notesError: string | undefined;
  try { notes = loadNotes(view); } catch (error) { notes = []; notesError = error instanceof NotesError ? `${error.message}; ${error.next}` : String(error); }
  const { pages, pdf, path } = pageReview(view);
  const docPages = pages.map(({ asset, width, height, page }) => ({ asset, width, height, label: `p. ${page}` }));
  // A PDF page that is not rendered now lies past the document, so the console lists the note as unplaced.
  const placed = (page: number) => { const at = pages.findIndex(p => p.page === page); return at >= 0 ? at + 1 : pages.length + 1; };
  // A note keeps its PDF page; the review page is its position among the rendered pages.
  const threads: ReviewThread[] = notes.slice(-200).map(n => ({
    id: n.id, body: n.text, author: n.author, at: n.createdAt, state: n.state,
    anchor: { path, ...(n.pdfSha256 ? { contentHash: n.pdfSha256 } : {}), selectors: [{ kind: "page", page: placed(n.page), ...(n.rect ? { rect: n.rect } : {}) }] },
  }));
  const total = view.receipt?.outputs?.[0]?.pages ?? null;
  return {
    review: docPages.length ? { doc: { kind: "pages", path, pages: docPages, ...(pdf ? { contentHash: pdf } : {}) }, threads } : undefined,
    morePages: notesError ?? (pdf && pdf !== currentPdf(view) ? "These pages show an earlier build; run Render pages." : total !== null && total > docPages.length ? `Showing ${docPages.length} of ${total} pages: Render pages renders up to 20.` : undefined),
  };
}

export function createPlugin(options: { env?: Env; start?: Starter } = {}): ConsolePlugin {
  const env = options.env ?? process.env;
  const start = options.start ?? startCli;
  const views = () => listProjects(env).map(projectView);
  const find = (id: unknown) => typeof id === "string" ? views().find(v => v.id === id && !v.error) : undefined;
  const fingerprint = (action: string, view: ProjectView) => createHash("sha256").update(`${action}\0${view.root}\0${view.receipt?.id ?? ""}`).digest("hex").slice(0, 16);
  return {
    manifest: {
      api: 1, tool: "atex", version, title: "atex", icon: "documents", pollMs: 5000,
      panels: [{ id: "projects", title: "Projects" }, { id: "build", title: "Build" }, { id: "pages", title: "Pages" }, { id: "pdf", title: "PDF" }],
      capabilities: { actions: ["rebuild", "render", "comment", "resolve"], confirm: true },
    },
    async open() {
      return {
        assets: { js: PANEL_JS },
        async snapshot({ panel }) {
          try {
            const all = views();
            return { projects: all.map(summary), byProject: Object.fromEntries(all.filter(v => !v.error).map(v => [v.id, details(v, panel)])) };
          } catch (error) { return { projects: [], error: error instanceof Error ? error.message : "could not read the console project list" }; }
        },
        async action(input, meta): Promise<ActionResult> {
          let view: ProjectView | undefined;
          try { view = find(input.project); }
          catch (error) { return { ok: false, error: error instanceof Error ? error.message : "could not read the console project list" }; }
          if (!view) return { ok: false, error: "unknown project; list it with atex console add DIR" };
          if (input.action === "rebuild" || input.action === "render") {
            const want = fingerprint(input.action, view);
            const args = input.action === "rebuild" ? ["check"] : ["render", "--pages", `1-${Math.min(20, Math.max(1, view.receipt?.outputs?.[0]?.pages ?? 3))}`];
            if (input.confirmed !== true || input.fingerprint !== want) {
              return { ok: false, needsConfirm: true, fingerprint: want, verb: input.action === "rebuild" ? "Rebuild" : "Render",
                preview: [`atex ${args.join(" ")} in ${view.root}`, "Runs in the pinned container; only the PDF is written to the project.", "A build already running there makes this one exit 75."] };
            }
            try { await start(args, view.root); }
            catch (error) {
              const { code, message } = error as NodeJS.ErrnoException;
              if (!code) return { ok: false, error: `could not start atex ${args[0]}: ${message}` };
              return { ok: false, error: `could not start atex ${args[0]} (${code}); check that the listed project folder and the atex installation still exist` };
            }
            return { ok: true, message: `atex ${args[0]} started in ${view.root}` };
          }
          if (input.action === "comment") {
            const anchor = (input.anchor && typeof input.anchor === "object" ? input.anchor : {}) as { path?: unknown; contentHash?: unknown; selectors?: unknown };
            const selector = (Array.isArray(anchor.selectors) ? anchor.selectors : []).find((s): s is { kind: string; page?: unknown; rect?: unknown } => !!s && typeof s === "object" && (s as { kind?: unknown }).kind === "page");
            const review = pageReview(view);
            if (!review.pdf || anchor.contentHash !== review.pdf || anchor.path !== review.path) {
              return { ok: false, error: "the page images changed since this view opened or the note has no render identity; reload the Pages panel and mark the region again" };
            }
            const page = typeof selector?.page === "number" && Number.isInteger(selector.page) ? review.pages[selector.page - 1]?.page : undefined;
            const rect = selector?.rect;
            const validRect = Array.isArray(rect) && rect.length === 4 && rect.every(v => typeof v === "number" && v >= 0 && v <= 1) && rect[0] < rect[2] && rect[1] < rect[3];
            if (page === undefined || (rect !== undefined && !validRect)) return { ok: false, error: "the note has no page of the rendered images; reload the Pages panel, then select a page or drag a region on it" };
            try {
              const note = addNote(view, { page, rect: validRect ? rect as [number, number, number, number] : null, text: String(input.body ?? ""), author: meta?.identity ?? "local", pdfSha256: review.pdf });
              return typeof note === "string" ? { ok: false, error: note } : { ok: true, message: `note ${note.id} saved`, id: note.id };
            } catch (error) {
              if (error instanceof NotesError) return { ok: false, error: `${error.message}; ${error.next}` };
              return { ok: false, error: `could not save the note (${(error as NodeJS.ErrnoException).code ?? String(error)}); check that the atex state directory is writable` };
            }
          }
          if (input.action === "resolve") {
            try {
              const note = typeof input.id === "string" ? resolveNote(view, input.id) : null;
              return note ? { ok: true, message: `note ${note.id} resolved` } : { ok: false, error: "unknown note; atex notes list shows the ids" };
            } catch (error) {
              return { ok: false, error: error instanceof NotesError ? `${error.message}; ${error.next}` : `could not resolve the note (${(error as NodeJS.ErrnoException).code ?? String(error)}); check that the atex state directory is writable` };
            }
          }
          return { ok: false, error: `unknown action ${String(input.action)}` };
        },
        async asset({ id }) {
          const m = /^([0-9a-f]{16})\/(pdf|render\/([0-9a-f]{64})\/([A-Za-z0-9_-]{1,340}))$/.exec(id);
          let view: ProjectView | undefined;
          try { view = m ? find(m[1]) : undefined; } catch { return null; }
          if (!m || !view) return null;
          if (m[2] === "pdf") {
            const path = view.project?.outputs[0];
            const bytes = path ? readFileBounded(path) : null;
            return bytes ? { bytes, mime: "application/pdf", name: path!.split("/").pop()! } : null;
          }
          // Only a name render.json lists, resolved inside the canonical render folder of the state directory.
          const encoded = m[4]!;
          const decoded = Buffer.from(encoded, "base64url");
          const file = decoded.toString("utf8");
          if (Buffer.from(file, "utf8").toString("base64url") !== encoded) return null;
          const bytes = readRendered(view, file, m[3]!);
          return bytes && pngSize(bytes) ? { bytes, mime: "image/png", name: file } : null;
        },
      };
    },
  };
}

export default createPlugin();
