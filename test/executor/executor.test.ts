import { expect, test } from "bun:test";
import { build } from "../../src/build.ts";
import { cache } from "../../src/cache.ts";
import { ConfigError, loadConfig, userConfig } from "../../src/config.ts";
import type { Exec } from "../../src/env.ts";
import { containerArgv, prepareAppleCache } from "../../src/executor/container.ts";
import { checkExecutor, localExecutor, selectExecutor } from "../../src/executor/select.ts";
import { sshArgv } from "../../src/executor/ssh.ts";
import { DOC, env, project } from "../helpers.ts";

const response = (code: number, stdout = "", stderr = "") => ({ code, stdout, stderr });
const config = () => {
  const home = project({ "atex/config.toml": 'defaultExecutor = "compute"\n[executors.compute]\ntype = "ssh"\nhost = "tex-host"\n' });
  return { XDG_CONFIG_HOME: home };
};

test("executor selection uses flag, environment, user default, then usable local runtimes", async () => {
  const configured = userConfig(config());
  const auto = { executors: new Map() };
  const apple: Exec = async ([cli]) => response(cli === "container" ? 0 : 1, "server.version 1.7.0");
  const all: Exec = async () => response(0);
  expect((await selectExecutor("podman", configured, { ATEX_EXECUTOR: "container" }, all)).name).toBe("podman");
  expect((await selectExecutor(undefined, configured, { ATEX_EXECUTOR: "container" }, all)).name).toBe("container");
  expect((await selectExecutor(undefined, configured, {}, all)).kind).toBe("ssh");
  expect((await selectExecutor(undefined, auto, {}, all)).name).toBe("docker");
  expect((await selectExecutor(undefined, auto, {}, apple)).name).toBe("container");
  await expect(selectExecutor("unknown", configured, {}, all)).rejects.toBeInstanceOf(ConfigError);
});

test("project config cannot name an executor or host", () => {
  for (const text of ['host = "tex-host"', '[executors.remote]\nhost = "tex-host"']) {
    const root = project({ "atex.toml": text, "paper.tex": DOC });
    expect(() => loadConfig({ cwd: root, env: env(root) })).toThrow("unknown key");
  }
});

test("SSH keeps a remote shell word literal and Apple uses only a named mount", () => {
  const argv = sshArgv("tex-host", ["docker", "inspect", "one ' two"]);
  expect(argv).toEqual(["ssh", "-o", "BatchMode=yes", "-o", "ClearAllForwardings=yes", "-T", "--", "tex-host", "'docker' 'inspect' 'one '\\'' two'"]);
  const apple = containerArgv("atex-cache", { cpus: 2, memory: "4g", pids: 512 }, "img");
  for (const flag of ["--network none", "--read-only", "--tmpfs /tmp", "--cap-drop ALL", "--user 1000:1000", "--memory 4g", "--cpus 2"]) {
    expect(apple.join(" ")).toContain(flag);
  }
  expect(apple.slice(-4)).toEqual(["--mount", "type=volume,source=atex-cache,target=/work", "img", "atex-run"]);
});

test("remote check separates connection, runtime, image and ready states", async () => {
  const executor = await selectExecutor("compute", userConfig(config()), {}, async () => response(0));
  for (const [first, second, status] of [[255, 0, "unreachable"], [127, 0, "runtime-missing"], [0, 1, "image-missing"], [0, 0, "ready"]] as const) {
    const probe: Exec = async argv => argv.at(-1)?.includes("'info'")
      ? response(first, '{"ServerVersion":"29","Plugins":{"Volume":["local"]}}')
      : response(second, "{}", "No such image");
    const report = await checkExecutor(executor, "img", probe);
    expect(report.status).toBe(status);
    if (status === "ready") expect(report).toMatchObject({ runtimeVersion: "29", volumeDriver: "local", imagePresent: true, networkIsolated: true });
  }
});

test("a remote duplicate exits 75 before the runner starts", async () => {
  const root = project({ "paper.tex": DOC });
  const commands: string[][] = [];
  const code = await build({ cwd: root, env: { ...env(root), ...config() } }, {
    out: () => {}, err: () => {},
    exec: async argv => { commands.push(argv); return response(0); },
    run: async () => { throw new Error("runner must not start"); },
  });
  expect(code).toBe(75);
  expect(commands).toHaveLength(1);
  expect(commands[0]?.at(-1)).toMatch(/'docker' 'container' 'inspect' 'atex-build-[a-f0-9]{16}'/);
});

test("cache pruning removes only atex-labelled volumes", async () => {
  const calls: string[][] = [];
  const probe: Exec = async argv => {
    calls.push(argv);
    return argv[2] === "ls" ? response(0, JSON.stringify([
      { configuration: { name: "atex-owned", labels: { "dev.atex.cache": "1" } } },
      { configuration: { name: "atex-unlabelled" } },
      { configuration: { name: "atex-foreign", labels: { "other.cache": "1" } } },
    ])) : response(0);
  };
  expect((await cache(localExecutor("container"), "prune", probe)).removed).toEqual(["atex-owned"]);
  expect(calls[1]).toEqual(["container", "volume", "rm", "atex-owned"]);
  expect(calls).toHaveLength(2);
});

test("remote build uses a per-account volume, deterministic container name and input stream", async () => {
  const root = project({ "paper.tex": DOC });
  const code = await build({ cwd: root, env: { ...env(root), ...config() } }, {
    out: () => {}, err: () => {},
    exec: async argv => argv.at(-1) === "'id' '-un'" ? response(0, "builder\n") : response(1, "", "No such container"),
    run: async (argv, input) => {
      expect(argv.at(-1)).toMatch(/'docker' 'run' '--name' 'atex-build-[a-f0-9]{16}'/);
      expect(argv.at(-1)).toContain("'--network' 'none'");
      expect(argv.at(-1)).toMatch(/src=atex-[a-f0-9]{16}-[a-f0-9]{16},dst=\/work/);
      let bytes = 0;
      await input(async chunk => { bytes += chunk.length; });
      expect(bytes).toBeGreaterThan(0);
      return { code: 2, stdout: new Uint8Array() };
    },
  });
  expect(code).toBe(3);
});

test("an atomic remote name collision exits 75 even if the competing container has already exited", async () => {
  const root = project({ "paper.tex": DOC });
  const code = await build({ cwd: root, env: { ...env(root), ...config() } }, {
    out: () => {}, err: () => {},
    exec: async argv => argv.at(-1) === "'id' '-un'" ? response(0, "builder\n") : response(1, "", "No such container"),
    run: async argv => {
      const name = /atex-build-[a-f0-9]{16}/.exec(argv.at(-1) ?? "")?.[0];
      expect(name).toBeDefined();
      return { code: 125, stdout: new Uint8Array(), stderr: `The container name "/${name}" is already in use` };
    },
  });
  expect(code).toBe(75);
});

test("Apple initializes ownership only for a new volume and removes a failed initialization", async () => {
  const name = "atex-owned";
  const executor = localExecutor("container");
  for (const [exists, fails] of [[false, false], [true, false], [false, true]]) {
    const calls: string[][] = [];
    const run: Exec = async argv => {
      calls.push(argv.slice(1));
      if (argv[2] === "create" && exists) return response(1);
      if (argv[2] === "ls") return response(0, JSON.stringify([{ configuration: { name, labels: { "dev.atex.cache": "1" } } }]));
      if (argv[1] === "run" && fails) return response(1);
      return response(0);
    };
    const prepared = prepareAppleCache(executor, run, name, { cpus: 2, memory: "4g", pids: 512 }, "img");
    if (fails) {
      await expect(prepared).rejects.toThrow("could not initialize");
      expect(calls.at(-1)).toEqual(["volume", "rm", name]);
    } else {
      await prepared;
    }
    const runCalls = calls.filter(args => args[0] === "run");
    expect(runCalls).toHaveLength(exists ? 0 : 1);
    if (!exists) expect(runCalls[0]?.slice(-5)).toEqual(["--entrypoint", "/bin/chown", "img", "1000:1000", "/work"]);
  }
});

test("Apple check explains when network isolation is unsupported", async () => {
  const report = await checkExecutor(localExecutor("container"), "img", async () => response(0, "server.version 0.5.0"));
  expect(report).toMatchObject({ status: "runtime-missing", networkIsolated: false, detail: expect.stringContaining("unsupported") });
});
