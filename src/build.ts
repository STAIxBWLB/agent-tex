import { readFrameMap, type FrameRange } from "./beamer/framemap.ts";
// atex build (issue #3): config → snapshot → container → validated output → PDFs, state and receipt.
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dlopen, FFIType, read } from "bun:ffi";
import { basename, dirname, join } from "node:path";
import { createCache, runtimeCommand } from "./cache.ts";
import { sshAccount } from "./executor/ssh.ts";
import { ConfigError, loadConfig, type Config } from "./config.ts";
import { dockerArgv, runContainer, volumeName, type Runner } from "./executor/docker.ts";
import { exec, type Exec } from "./env.ts";
import { containerArgv, prepareAppleCache } from "./executor/container.ts";
import { ExecutorError, localExecutor, selectExecutor, type Executor } from "./executor/select.ts";
import { imageRef, IMAGE, type ImagePin } from "./image.ts";
import { renderBuild, renderError, type OutputStream } from "./output.ts";
import { ProtocolError, readOutput, type Job, type Result } from "./protocol.ts";
import { type Entry, scan, SnapshotError, stream } from "./snapshot.ts";

export interface BuildOptions {
  cwd: string; main?: string; out?: string; fresh?: boolean; executor?: string; json?: boolean; env?: Record<string, string | undefined>; now?: number;
  /** Extra job fields (issue #5): atex check and atex render ride on a build. */
  job?: Pick<Job, "check" | "render" | "bbl">;
  /** Replaces build's own report: called once the state is written, on a failed build and after the PDFs are placed. */
  after?: (ctx: AfterBuild) => number | Promise<number>;
}

/** `tree` is the hash of the snapshot this build sent (Receipt.sourceTreeSha256), `sent` its files. */
export interface AfterBuild { cfg: Config; last: string; ok: boolean; result: Result; files: Map<string, Uint8Array>; log: string; tree: string; buildId: string; sent: Entry[] }
export interface BuildIo { out: (text: string) => void; err: (text: string) => void; image?: ImagePin; run?: Runner; exec?: Exec; cli?: string; stdout?: OutputStream; stderr?: OutputStream; json?: boolean; tool?: string; /** Issue #9 AC2: receives each PNG atex render wrote, path and bytes, while the project lock is held. */ images?: (path: string, data: Uint8Array) => void; }

export interface Receipt {
  v: 1; tool: "atex"; id: string; sourceTreeSha256: string; image: string; engine: string; dateEpoch: number; networkIsolated?: boolean;
  outputs: { name: string; sha256: string; pages: number | null }[];
}

export function receipt(fields: Omit<Receipt, "id">): Receipt {
  const { v, tool, sourceTreeSha256, image, engine, dateEpoch, outputs, networkIsolated } = fields;
  const body = { v, tool, sourceTreeSha256, image, engine, dateEpoch, outputs, networkIsolated };
  const id = createHash("sha256").update(JSON.stringify(body)).digest("hex").slice(0, 16);
  return { v, tool, id, sourceTreeSha256, image, engine, dateEpoch, outputs, networkIsolated };
}

export const projectId = (root: string) => createHash("sha256").update(root).digest("hex").slice(0, 16);

class OutputError extends Error {
  constructor(message: string, readonly next: string) { super(message); }
}

const errno = (error: unknown) => (error as NodeJS.ErrnoException)?.code ?? "unknown error";

interface Commit { rollback: () => string[]; finish: () => void }

/**
 * Stage every PDF beside its destination, then swap them in, keeping each original aside. The caller finishes the
 * commit once the receipt is written, or rolls it back; rollback returns the paths it could not restore.
 */
function place(pdfs: { dest: string; bytes: Uint8Array }[], io: BuildIo): Commit {
  for (const p of pdfs) {
    if (existsSync(p.dest) && !lstatSync(p.dest).isFile()) throw new OutputError(`${p.dest} exists and is not a regular file`, "remove it or choose another --out");
  }
  const tag = randomUUID();
  const temp = (dest: string, kind: string) => join(dirname(dest), `.${basename(dest)}.atex-${kind}-${tag}`);
  const staged: string[] = [];
  const done: { dest: string; backup: string | null }[] = [];
  const rollback = () => {
    const lost: string[] = [];
    for (const d of done.reverse()) {
      try { if (d.backup) renameSync(d.backup, d.dest); else rmSync(d.dest, { force: true }); }
      catch { lost.push(d.backup ? `${d.dest} (its previous version is ${d.backup})` : d.dest); }
    }
    done.length = 0;
    return lost;
  };
  const cleanup = () => { for (const t of staged) removeTemporary(t, io); };
  try {
    for (const p of pdfs) {
      try {
        mkdirSync(dirname(p.dest), { recursive: true });
        staged.push(temp(p.dest, "new"));
        writeFileSync(staged.at(-1)!, p.bytes, { flag: "wx" });
      } catch (error) {
        throw new OutputError(`could not write beside ${p.dest} (${errno(error)})`, `check that ${dirname(p.dest)} is writable and has space`);
      }
    }
    pdfs.forEach((p, i) => {
      try {
        const backup = existsSync(p.dest) ? temp(p.dest, "old") : null;
        if (backup) renameSync(p.dest, backup);
        done.push({ dest: p.dest, backup });
        renameSync(staged[i]!, p.dest);
      } catch (error) {
        throw new OutputError(restored(`could not replace ${p.dest} (${errno(error)})`, rollback()), `check that ${dirname(p.dest)} is writable`);
      }
    });
  } catch (error) {
    cleanup();
    throw error;
  }
  cleanup();
  return { rollback, finish: () => { for (const d of done) if (d.backup) removeTemporary(d.backup, io); } };
}

/** Describe a rollback truthfully: everything restored, or which paths were not. */
function restored(cause: string, lost: string[]): string {
  return lost.length ? `${cause}; could not restore ${lost.join(", ")}` : `${cause}; the previous PDFs were restored`;
}

/** Lock the existing project directory inode. The kernel releases it on close or process exit. */
export function lock(root: string): (() => void) | null {
  const darwin = process.platform === "darwin";
  if (!darwin && process.platform !== "linux") throw new Error("directory locking requires macOS or Linux");
  const lib = dlopen(darwin ? "/usr/lib/libSystem.B.dylib" : "libc.so.6", {
    flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    ...(darwin
      ? { __error: { args: [], returns: FFIType.ptr } as const }
      : { __errno_location: { args: [], returns: FFIType.ptr } as const }),
  });
  try {
    const fd = openSync(root, constants.O_RDONLY | constants.O_DIRECTORY);
    try {
      if (lib.symbols.flock(fd, 2 | 4) === 0) return () => closeSync(fd); // LOCK_EX | LOCK_NB
      const errnoAddress = "__error" in lib.symbols ? lib.symbols.__error() : lib.symbols.__errno_location();
      const code = errnoAddress ? read.i32(errnoAddress) : undefined;
      if (code !== (darwin ? 35 : 11)) throw new Error(`flock failed (errno ${code ?? "unknown"})`);
    } catch (error) {
      closeSync(fd);
      throw error;
    }
    closeSync(fd);
    return null;
  } finally {
    lib.close();
  }
}

function removeTemporary(file: string, io: BuildIo): void {
  try { rmSync(file, { force: true }); }
  catch (error) { reportError(io, `could not remove temporary file ${file} (${errno(error)})`, "remove it after checking permissions"); }
}

function reportError(io: BuildIo, message: string, next: string): void {
  const tool = io.tool ?? "atex build";
  io.err(io.json ? `${tool}: ${message}\n  next: ${next}\n` : renderError(message, next, io.stderr, tool));
}

export function fail(io: BuildIo, code: number, message: string, next: string): number {
  reportError(io, message, next);
  return code;
}

export async function build(opts: BuildOptions, io: BuildIo): Promise<number> {
  io = { ...io, json: opts.json };
  let cfg: Config;
  let snap;
  try {
    cfg = loadConfig(opts);
    if (opts.job?.render?.frames) {
      if (!cfg.slides) return fail(io, 2, "--frames requires a Beamer project", "use --pages for other document classes");
      if (cfg.variants[0]?.beamerNotes === "only") return fail(io, 2, "notes-only has no Beamer frame map", "use --pages or list a non-notes-only variant first in atex.toml");
    }
    snap = scan(cfg);
  } catch (error) {
    if (error instanceof ConfigError || error instanceof SnapshotError) return fail(io, 2, error.message, error.next);
    throw error;
  }
  const dir = join(cfg.stateDir, "projects", projectId(cfg.root));
  let release;
  try { release = lock(cfg.root); }
  catch (error) { return fail(io, 3, `could not acquire the build lock (${error instanceof Error ? error.message : errno(error)})`, "check project directory permissions and filesystem support for flock"); }
  if (!release) return fail(io, 75, "another atex build of this project is running", "wait for it to finish, then rerun atex build");
  try {
    const executor = io.cli ? localExecutor(io.cli) : await selectExecutor(opts.executor, cfg, opts.env ?? process.env, io.exec ?? exec);
    return await run(cfg, snap, executor, dir, opts, io);
  } catch (error) {
    if (error instanceof ConfigError) return fail(io, 2, error.message, error.next);
    if (error instanceof ExecutorError) return fail(io, 3, error.message, "atex executor check");
    throw error;
  } finally {
    try { release(); }
    catch (error) { reportError(io, `could not release the project lock (${errno(error)})`, "retry after checking the project directory"); }
  }
}

async function run(cfg: Config, snap: ReturnType<typeof scan>, executor: Executor, dir: string, opts: BuildOptions, io: BuildIo): Promise<number> {
  const image = imageRef(io.image ?? IMAGE);
  const command = io.exec ?? exec;
  const name = `atex-build-${projectId(cfg.root)}`;
  const remote = executor.kind === "ssh";
  const apple = executor.kind === "container";
  const existing = () => runtimeCommand(executor, command, ["container", "inspect", name]);
  const busy = () => fail(io, 75, "another atex build of this project is running on the executor", "wait for it to finish, then rerun atex build");
  let volume = volumeName(executor.cli, cfg.root);
  if (executor.kind === "ssh") {
    const current = await existing();
    if (current.code === 0) return busy();
    if (current.code === 255) throw new ExecutorError(`could not reach ${executor.name}`);
    if (!/no such (object|container)|no container with (name or )?id|container.*not found/i.test(current.stderr)) {
      throw new ExecutorError(`could not check for an active build on ${executor.name}`);
    }
    const account = await sshAccount(executor.host, command);
    if (!account) throw new ExecutorError(`could not identify the SSH account for ${executor.name}`);
    volume = `atex-${projectId(account)}-${volume.slice("atex-".length)}`;
  }
  if (!io.run) {
    if (apple) await prepareAppleCache(executor, command, volume, cfg.limits, image);
    else await createCache(executor, command, volume);
  }
  const docker = dockerArgv(executor.cli, volume, cfg.limits, image);
  if (remote) docker.splice(2, 0, "--name", name);
  const argv = apple ? containerArgv(volume, cfg.limits, image) : executor.command(docker.slice(1));
  const beamer = cfg.slides && (cfg.variants.length > 0 || opts.job?.check || opts.job?.render);
  const job: Job = {
    v: 1, main: cfg.main, engine: cfg.engine, variants: cfg.variants, dateEpoch: cfg.dateEpoch,
    shellEscape: cfg.shellEscape, latexmkrc: cfg.latexmkrc, fresh: opts.fresh === true, ...opts.job, ...(beamer ? { beamer: true } : {}),
  };
  const rejected = (error: ProtocolError) => fail(io, 3, `rejected the container output: ${error.message}`, "atex env check; report it if the pinned image is in place");
  let tree = "";
  let res;
  try {
    res = await (io.run ?? runContainer)(argv, async write => { tree = await stream(snap, job, write); }, remote);
  } catch (error) {
    if (error instanceof ProtocolError) return rejected(error);
    throw error;
  }
  if (remote && res.code !== 0 && res.stdout.length === 0) {
    const stderr = res.stderr ?? "";
    // Daemon name reservation is atomic. A racing build may already be gone by the follow-up inspect.
    if (stderr.includes(name) && /already in use|already exists|already used/i.test(stderr)) return busy();
    if ((await existing()).code === 0) return busy();
  }
  if (res.inputError instanceof SnapshotError) return fail(io, 2, res.inputError.message, res.inputError.next);
  if (res.code === 2) return fail(io, 3, "the image refused the build input", "atex env check; the pinned image and this atex release must match");
  if (res.code === 137) return fail(io, 3, "the container was killed (exit 137), usually by the memory limit", "raise [limits] memory in the user config");
  // A stopped engine or a missing image exits without writing a result tar (docker exits 1 or 125).
  if (res.code !== 0 && (res.code !== 1 || res.stdout.length === 0)) {
    return fail(io, 3, `${executor.name} could not run the build container (exit ${res.code})`, "atex env check, then atex env pull if the image is missing");
  }
  let output: Awaited<ReturnType<typeof readOutput>>;
  try {
    output = await readOutput(res.stdout, job);
  } catch (error) {
    if (error instanceof ProtocolError) return rejected(error);
    throw error;
  }
  const { result, pdfs, log, files } = output;
  if ((res.code === 0) !== (result.status === "ok")) return rejected(new ProtocolError(`exit status ${res.code} disagrees with result.json status ${result.status}`));

  const last = join(dir, "last");
  const buildId = randomUUID();
  const frameMaps: Record<string, FrameRange[]> = Object.fromEntries(result.outputs.flatMap(output => {
    const ranges = readFrameMap(files, output.path.slice(4, -4), output.pages ?? undefined);
    return ranges.length ? [[output.variant === "default" ? "slides" : output.variant, ranges]] : [];
  }));
  const stateFailed = (error: unknown) => fail(io, 3, `could not write the build state (${errno(error)})`, `check that ${cfg.stateDir} is writable, or set XDG_STATE_HOME`);
  try {
    mkdirSync(last, { recursive: true });
    writeFileSync(join(last, "log"), log);
    // The recorder file lists what the build read; atex adopt (issue #8) uses it for the unused-file report.
    for (const [name, bytes] of files) if (/^deps\/[^/]+\.fls$/.test(name)) writeFileSync(join(last, name.slice(5)), bytes);
    const frameFile = join(last, "frames.json");
    if (beamer) writeFileSync(frameFile, JSON.stringify(frameMaps) + "\n");
    else rmSync(frameFile, { force: true });
    writeFileSync(join(last, "result.json"), JSON.stringify({ ...result, buildId, sourceTreeSha256: tree }, null, 2) + "\n");
  } catch (error) { return stateFailed(error); }

  if (result.status !== "ok") {
    if (opts.after) return opts.after({ cfg, last, ok: false, result, files, log, tree, buildId, sent: snap.entries });
    const step = result.steps.find(s => s.exitCode !== 0);
    if (opts.json) io.out(`${JSON.stringify({ v: 1, status: "failed", steps: result.steps, omitted: result.omitted })}\n`);
    return fail(io, 1, `${step?.name ?? "the build"} failed${step ? ` (exit ${step.exitCode})` : " (an output was over its cap)"}; no PDF was changed`,
      `fix the first error in the output above; the full log is ${join(last, "log")}`);
  }
  const names = cfg.variants.length ? cfg.variants.map(v => `${basename(cfg.main, ".tex")}-${v.name}`) : [basename(cfg.main, ".tex")];
  // readOutput guarantees one listed, hash-checked PDF per jobname when the status is ok.
  const listed = names.map(n => result.outputs.find(o => o.path === `out/${n}.pdf`)!);
  let commit: Commit;
  try {
    commit = place(names.map((n, i) => ({ dest: cfg.outputs[i]!, bytes: pdfs.get(n)! })), io);
  } catch (error) {
    if (error instanceof OutputError) return fail(io, 3, error.message, error.next);
    return fail(io, 3, `could not prepare the PDF destinations (${errno(error)})`, "check the output paths and their permissions, or choose another --out");
  }
  const r = receipt({
    v: 1, tool: "atex", sourceTreeSha256: tree, image, engine: cfg.engine, dateEpoch: cfg.dateEpoch, networkIsolated: true,
    outputs: listed.map((o, i) => ({ name: basename(cfg.outputs[i]!), sha256: o.sha256, pages: o.pages })),
  });
  // The PDFs and the receipt are published together: a receipt that cannot be written undoes the PDFs.
  const stagedReceipt = join(last, `.receipt-${randomUUID()}.tmp`);
  try {
    writeFileSync(stagedReceipt, JSON.stringify(r, null, 2) + "\n", { flag: "wx" });
    renameSync(stagedReceipt, join(last, "receipt.json"));
  } catch (error) {
    removeTemporary(stagedReceipt, io);
    return fail(io, 3, restored(`could not write the receipt (${errno(error)})`, commit.rollback()), `check that ${cfg.stateDir} is writable, or set XDG_STATE_HOME`);
  }
  commit.finish();
  if (opts.after) return opts.after({ cfg, last, ok: true, result, files, log, tree, buildId, sent: snap.entries });
  if (opts.json) io.out(`${JSON.stringify({ v: 1, status: "ok", receipt: r, outputs: cfg.outputs, steps: result.steps, ...(beamer ? { frameMaps } : {}) })}\n`);
  else io.out(renderBuild(cfg.outputs, r.outputs.map(output => output.pages), r.id, io.stdout));
  return 0;
}
