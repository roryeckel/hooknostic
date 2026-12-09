import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

import { claudeHarness } from "@hooknostic/adapter-claude";
import { buildProject, runProject } from "@hooknostic/core";

import { harnessStandIns, hermeticAdapterRegistry, sandboxHarnesses } from "../test/hermetic-harnesses.js";
import { runBuild } from "./build.js";
import { runCheck } from "./check.js";
import { runCli } from "./cli.js";
import { dispatchEvents } from "./dispatch.js";
import { runDoctor } from "./doctor.js";

// #193: every command but dispatch evaluates the config and the hook source
// under the command-shim guard. These spawn the built CLI, as a user runs it.

const HERE = fileURLToPath(new URL(".", import.meta.url));
const CLI_BIN = resolve(HERE, "../bin/hooknostic.mjs");
const CLI_INDEX = pathToFileURL(resolve(HERE, "../dist/index.js")).href;
// A failure that is not caught leaves the child to this timeout, which kills it.
const SPAWN_TIMEOUT_MS = 20_000;
// A test of several spawns outlasts its children's timeouts, run a few at a
// time, so a child left hanging fails on its signal rather than on this.
const SPAWNS_TIMEOUT_MS = 120_000;

const TARGETS = `{ claude: { version: ${JSON.stringify(claudeHarness.recommendedRange)}, delivery: "project", output: ".hooknostic/artifacts/claude" } }`;
const CONFIG_EXPORT = `export default { project: { root: "." }, entry: "./hooks.ts", targets: ${TARGETS} };`;
const ENTRY_EXPORT = `export default { name: "probe", hooks: [{ event: "prompt.before", id: "p", capabilities: {}, run() {} }] };`;

type Subject = "config" | "entry";

interface Fixture {
  /** Replaces the config module; by default a valid one. */
  config?: string;
  /** Replaces the entry module; by default a valid one. */
  entry?: string;
}

/** A fixture whose `subject` runs `prelude` before its valid default export. */
const atLoad = (subject: Subject, prelude: string): Fixture =>
  subject === "config" ? { config: `${prelude}\n${CONFIG_EXPORT}` } : { entry: `${prelude}\n${ENTRY_EXPORT}` };

interface Run {
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  /** Every output line, trimmed. */
  lines: string[];
  configPath: string;
  entryPath: string;
  /** Staged-module directories the run left in its temp directory. */
  evalDirs: string[];
  /** The harness binaries the run probed: stand-ins, whatever is installed. */
  probes: string[];
}

interface RunOptions {
  debug?: boolean;
  closeStdoutEarly?: boolean;
  /** Written to the child's stdin; by default it is closed empty. */
  input?: string;
  /** More files for the project directory, by name. */
  files?: Record<string, string>;
  /** What node runs instead of the CLI: its arguments, given the project's paths. */
  node?: (paths: { dir: string; configPath: string }) => string[];
  /**
   * The run hangs once stderr matches this: kill it, as a user would, once
   * its temp directory holds no staged module or after KILL_GRACE_MS. The
   * kill runs no `exit` listener, so only what the run removed itself is gone.
   */
  killAfter?: RegExp;
}

// How long a hung run may take to remove its staged modules before the kill.
const KILL_GRACE_MS = 5_000;

const tempDirs: string[] = [];
afterAll(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

// Each run's temp directory: the CLI stages each module it evaluates in a
// hooknostic-eval-* directory there, which must never outlive it.
let evalDirsLeft: string[] = [];
afterEach(() => {
  const left = evalDirsLeft;
  evalDirsLeft = [];
  expect(left).toEqual([]);
});

async function run(args: string[], fixture: Fixture, options: RunOptions = {}): Promise<Run> {
  const dir = await mkdtemp(join(tmpdir(), "hooknostic-evalguard-"));
  tempDirs.push(dir);
  const temp = join(dir, ".tmp");
  await mkdir(temp);
  const configPath = join(dir, "hooknostic.config.ts");
  const entryPath = join(dir, "hooks.ts");
  await writeFile(configPath, fixture.config ?? CONFIG_EXPORT);
  await writeFile(entryPath, fixture.entry ?? ENTRY_EXPORT);
  for (const [name, contents] of Object.entries(options.files ?? {})) await writeFile(join(dir, name), contents);
  // The CLI's doctor probes the real registry's harnesses: only these
  // stand-ins, outside its working directory, can answer.
  const harnessDir = await mkdtemp(join(tmpdir(), "hooknostic-evalguard-harnesses-"));
  tempDirs.push(harnessDir);
  const harnesses = await harnessStandIns(harnessDir);
  const argv = options.node?.({ dir, configPath }) ?? [CLI_BIN, ...args, "--config", configPath];
  const child = spawn(process.execPath, argv, {
    cwd: dir,
    timeout: SPAWN_TIMEOUT_MS,
    env: harnesses.env({
      ...process.env,
      HOOKNOSTIC_DEBUG: options.debug ? "1" : "",
      TEMP: temp,
      TMP: temp,
      TMPDIR: temp,
    }),
  });
  child.stdin.end(options.input ?? "");
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
  // As `| head` does: the consumer goes once it has read what it wanted.
  if (options.closeStdoutEarly) child.stdout.once("data", () => child.stdout.destroy());
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
  const closed = new Promise<[number | null, NodeJS.Signals | null]>((done) =>
    child.on("close", (code, killedBy) => done([code, killedBy])),
  );
  const killAfter = options.killAfter;
  if (killAfter !== undefined) {
    const staged = async () => (await readdir(temp)).some((name) => name.startsWith("hooknostic-eval-"));
    void (async () => {
      // Should the child exit first, or be killed by SPAWN_TIMEOUT_MS, there is nothing to kill.
      const ended = closed.then(() => true);
      while (!killAfter.test(stderr)) if (await Promise.race([ended, delay(20, false)])) return;
      const deadline = Date.now() + KILL_GRACE_MS;
      while (Date.now() < deadline && (await staged())) await delay(20);
      child.kill("SIGKILL");
    })();
  }
  const [status, signal] = await closed;
  stdout = stdout.replace(/\r\n/g, "\n");
  stderr = stderr.replace(/\r\n/g, "\n");
  const evalDirs = (await readdir(temp)).filter((name) => name.startsWith("hooknostic-eval-"));
  for (const name of evalDirs) evalDirsLeft.push(`${args[0]}: ${name}`);
  const lines = `${stdout}\n${stderr}`.split("\n").map((line) => line.trim());
  const probes = await harnesses.probes();
  return { status, signal, stdout, stderr, lines, configPath, entryPath, evalDirs, probes };
}

/** Runs `cases` a few at a time: each is a CLI process bundling with esbuild. */
async function runAll<T>(cases: T[], each: (item: T) => Promise<Run>): Promise<Run[]> {
  const results: Run[] = new Array(cases.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(4, cases.length) }, async () => {
      while (next < cases.length) {
        const index = next++;
        results[index] = await each(cases[index]!);
      }
    }),
  );
  return results;
}

const loadFailure = (result: Run, subject: Subject, message: string) =>
  `failed to load ${subject} ${subject === "config" ? result.configPath : result.entryPath}: ${message}`;

/** Node's own report of an uncaught error: a stack frame, or the version banner. */
const NODE_TRACE = /^\s+at |^Node\.js v|node:internal/m;

const SHAPES = {
  exit: {
    prelude: `process.exit(3);`,
    message: (subject: Subject) =>
      subject === "config" ? "the config called process.exit(3)" : "the hook source called process.exit(3)",
  },
  reject: { prelude: `Promise.reject(new Error("load rejection"));`, message: () => "load rejection" },
  timer: {
    prelude: `setTimeout(() => { throw new Error("load timer threw"); }, 0);`,
    message: () => "load timer threw",
  },
};

/**
 * A config prelude that runs `late` once the config's load window has
 * closed, while the command still runs. The window ends on a zero-delay
 * timer it starts as the import resolves, and Node runs zero-delay timers in
 * the order they started: the first one here, started while the config
 * loads, runs inside the window, and the second, started from the first,
 * after it. A delay counted from the load is no such point: on a stalled
 * runner it ends inside the window, failing the load instead. `late` runs
 * in an async function, so a throw from it is an unhandled rejection.
 */
const afterLoad = (late: string): string =>
  `(async () => { for (let i = 0; i < 2; i++) await new Promise((r) => setTimeout(r, 0)); ${late} })();`;

const LATE_REJECTION = afterLoad(`Promise.reject(new Error("late"));`);

describe("a failure while the config or hook source loads", () => {
  it(
    "fails that load as HN501 and exits 2, for check and build, on every path out of the load",
    async () => {
      const cases = (["check", "build"] as const).flatMap((command) =>
        (["config", "entry"] as const).flatMap((subject) =>
          Object.entries(SHAPES).map(([shape, { prelude, message }]) => ({
            command,
            subject,
            shape,
            prelude,
            message,
          })),
        ),
      );
      const results = await runAll(cases, ({ command, subject, prelude }) => run([command], atLoad(subject, prelude)));

      const seen = results.map((result, index) => {
        const { command, subject, shape, message } = cases[index]!;
        return {
          id: `${command} ${subject} ${shape}`,
          status: result.status,
          reported: result.lines.includes(loadFailure(result, subject, message(subject))),
          trace: NODE_TRACE.test(result.stderr),
        };
      });
      expect(seen).toEqual(
        cases.map(({ command, subject, shape }) => ({
          id: `${command} ${subject} ${shape}`,
          status: 2,
          reported: true,
          trace: false,
        })),
      );
    },
    SPAWNS_TIMEOUT_MS,
  );

  it(
    "names the config, not the hook source, when the config calls process.exit",
    async () => {
      const cases = [
        ["check", `process.exit(3);`, 3],
        ["build", `process.exit(3);`, 3],
        ["sync", `process.exit(3);`, 3],
        // An exit the guard intercepts outside the import's own stack.
        ["check", `setTimeout(() => process.exit(5), 0);`, 5],
      ] as const;
      const results = await runAll([...cases], ([command, prelude]) => run([command], atLoad("config", prelude)));

      expect(
        results.map((result, index) => ({
          status: result.status,
          reported: result.lines.includes(
            loadFailure(result, "config", `the config called process.exit(${cases[index]![2]})`),
          ),
          hookSource: /hook source/.test(result.stdout + result.stderr),
        })),
      ).toEqual(Array(4).fill({ status: 2, reported: true, hookSource: false }));
    },
    SPAWNS_TIMEOUT_MS,
  );

  it(
    "fails a load that can never settle, naming what it waits on",
    async () => {
      const cases = [
        ["config", atLoad("config", `await new Promise(() => {});`), "its top-level await never settles"],
        ["entry", atLoad("entry", `await new Promise(() => {});`), "its top-level await never settles"],
        ["config", { config: `export default { then() {} };` }, "its default export is a thenable that never settles"],
        ["entry", { entry: `export default { then() {} };` }, "its default export is a thenable that never settles"],
      ] as const;
      const results = await runAll([...cases], ([, fixture]) => run(["check"], fixture));

      expect(
        results.map((result, index) => ({
          status: result.status,
          reported: result.lines.includes(loadFailure(result, cases[index]![0], cases[index]![2])),
          nodeWarning: /unsettled top-level await/.test(result.stderr),
        })),
      ).toEqual(Array(4).fill({ status: 2, reported: true, nodeWarning: false }));
    },
    SPAWNS_TIMEOUT_MS,
  );

  it("renders a rejection whose value cannot be inspected", async () => {
    const result = await run(["check"], atLoad("config", `Promise.reject(Object.create(null));`));

    expect(result.status).toBe(2);
    expect(result.lines).toContain(loadFailure(result, "config", "uninspectable thrown value"));
  });

  it("reports the entry's own exit after a config's exit escaped while it loaded", async () => {
    // The config's exit(3) comes after its load, as a stray; the entry's
    // exit(3) at load must still fail the entry's load, not leave silently.
    const result = await run(["check"], {
      config: `let n = 0; const t = setInterval(() => { if (++n === 3) { clearInterval(t); process.exit(3); } }, 0);\n${CONFIG_EXPORT}`,
      entry: `process.exit(3);\n${ENTRY_EXPORT}`,
    });

    expect(result.status).toBe(2);
    expect(result.lines).toContain(loadFailure(result, "entry", "the hook source called process.exit(3)"));
  });

  it(
    "prints inspect --config's load failure as HN501, with or without HOOKNOSTIC_DEBUG (#208)",
    async () => {
      const results = await runAll([false, true], (debug) =>
        run(["inspect", "claude"], atLoad("config", `process.exit(3);`), { debug }),
      );

      expect(
        results.map((result) => ({
          status: result.status,
          reported: result.lines.includes(loadFailure(result, "config", "the config called process.exit(3)")),
          hn501: result.stderr.startsWith("HN501 invalid configuration [error]\n"),
          unexpected: /unexpected error/.test(result.stdout + result.stderr),
          trace: NODE_TRACE.test(result.stderr),
          stdout: result.stdout,
        })),
      ).toEqual(Array(2).fill({ status: 2, reported: true, hn501: true, unexpected: false, trace: false, stdout: "" }));
    },
    SPAWNS_TIMEOUT_MS,
  );
});

describe("a handle user code leaks", () => {
  const LEAK = `setInterval(() => {}, 60_000);`;

  it(
    "cannot hold open a command whose load failed",
    async () => {
      const cases = [
        ...[["check"], ["build"], ["sync"], ["verify"], ["recover"], ["doctor"], ["inspect", "claude"]].map(
          (args) => [args, "config"] as const,
        ),
        ...[["check"], ["build"], ["sync"], ["verify"], ["doctor"]].map((args) => [args, "entry"] as const),
      ];
      const results = await runAll(cases, ([args, subject]) =>
        run(args, atLoad(subject, `${LEAK} throw new Error("top-level throw");`)),
      );

      expect(
        results.map((result, index) => ({
          id: `${cases[index]![0][0]} ${cases[index]![1]}`,
          signal: result.signal,
          status: result.status,
          reported: /top-level throw/.test(result.stdout + result.stderr),
          // Doctor detects harnesses even then; its stand-ins answered.
          probed: result.probes.length > 0,
        })),
      ).toEqual(
        cases.map(([args, subject]) => ({
          id: `${args[0]} ${subject}`,
          signal: null,
          status: 2,
          reported: true,
          probed: args[0] === "doctor",
        })),
      );
    },
    SPAWNS_TIMEOUT_MS,
  );

  it("cannot hold open a command whose output never reports flushed", async () => {
    // A write that drops its callback: the command's last flush never hears back.
    const result = await run(
      ["check"],
      atLoad(
        "config",
        `const write = process.stdout.write.bind(process.stdout);
process.stdout.write = (chunk, encoding) => write(chunk, typeof encoding === "string" ? encoding : undefined);
${LEAK}`,
      ),
    );

    expect({ signal: result.signal, status: result.status }).toEqual({ signal: null, status: 0 });
    expect(result.stdout).toContain("check passed");
  });

  it(
    "leaves no staged config behind a load that hangs on its default export, when the run is killed",
    async () => {
      // The leaked handle keeps the loop alive, so the stall is never seen and
      // the run hangs, as design A10.3 lists. Its import has resolved, so the
      // staged module is no longer needed, and must be gone before a kill,
      // which no exit listener survives. Only the adoption calls `then`.
      const config = `${LEAK}\nexport default { then() { process.stderr.write("adopting\\n"); } };`;
      const cases = [["check"], ["dispatch", "--target", "claude"]];
      const results = await runAll(cases, (args) =>
        run(
          args,
          { config },
          { killAfter: /adopting/, input: `${JSON.stringify({ event: "prompt.before", prompt: "hi" })}\n` },
        ),
      );

      expect(
        results.map((result, index) => ({
          id: cases[index]![0],
          adopting: result.stderr.includes("adopting"),
          killed: result.signal !== null,
          left: result.evalDirs,
        })),
      ).toEqual(cases.map(([id]) => ({ id, adopting: true, killed: true, left: [] })));
    },
    SPAWNS_TIMEOUT_MS,
  );

  it("cannot hold open a command that succeeded", async () => {
    const result = await run(["build"], atLoad("entry", LEAK));

    expect({ signal: result.signal, status: result.status }).toEqual({ signal: null, status: 0 });
  });
});

describe("a failure after the config or hook source loaded", () => {
  it("is reported as internal and exits 2, after the command's own output", async () => {
    const result = await run(["recover"], atLoad("config", LATE_REJECTION));

    expect(result.status).toBe(2);
    expect(result.lines).toContain("recover succeeded.");
    expect(result.lines).toContain("hooknostic internal: late");
  });

  it("cannot end the command early with an exit of its own", async () => {
    const result = await run(["recover"], atLoad("config", afterLoad("process.exit(4);")));

    expect(result.status).toBe(2);
    expect(result.lines).toContain("recover succeeded.");
    expect(result.lines).toContain("hooknostic internal: the hook source called process.exit(4)");
  });

  it("cannot leave with its own code from an uncaughtException listener of its own", async () => {
    // The guard cannot unwind an exit from inside that emit, so it leaves.
    const result = await run(
      ["check"],
      atLoad(
        "config",
        `process.on("uncaughtException", () => process.exit(0)); setTimeout(() => { throw new Error("t"); }, 0);`,
      ),
    );

    expect(result.status).toBe(2);
    expect(result.lines).toContain("hooknostic internal: the hook source called process.exit(0)");
  });
});

describe("a consumer that closes stdout early", () => {
  it(
    "does not fail a command that evaluated user code",
    async () => {
      const results = await runAll([["build", "--json"], ["check", "--json"], ["build"]], (args) =>
        run(args, {}, { closeStdoutEarly: true }),
      );

      expect(results.map((result) => ({ status: result.status, stderr: result.stderr }))).toEqual(
        Array(3).fill({ status: 0, stderr: "" }),
      );
    },
    SPAWNS_TIMEOUT_MS,
  );
});

describe("the hook source's default export", () => {
  it(
    "is reported as HN501 when reading it throws",
    async () => {
      const getters = {
        error: [`throw new Error("getter threw");`, "getter threw"],
        "null prototype": [`throw Object.create(null);`, "uninspectable thrown value"],
        // Validation reads `hooks` once, and building the IR again.
        "second read": [`if (++reads > 1) throw new Error("second read threw"); return [];`, "second read threw"],
      } as const;
      const cases = (["check", "build", "doctor"] as const).flatMap((command) =>
        Object.entries(getters).map(([shape, [body, message]]) => ({ command, shape, body, message })),
      );
      const results = await runAll(cases, ({ command, body }) =>
        run([command], { entry: `let reads = 0;\nexport default { name: "probe", get hooks() { ${body} } };` }),
      );

      expect(
        results.map((result, index) => ({
          id: `${cases[index]!.command} ${cases[index]!.shape}`,
          status: result.status,
          reported: result.lines.includes(
            `invalid plugin source: reading the default export threw: ${cases[index]!.message}`,
          ),
          // Doctor detects the config's harness before the build; its stand-in answered.
          probed: result.probes.length > 0,
        })),
      ).toEqual(
        cases.map(({ command, shape }) => ({
          id: `${command} ${shape}`,
          status: 2,
          reported: true,
          probed: command === "doctor",
        })),
      );
    },
    SPAWNS_TIMEOUT_MS,
  );
});

describe("with HOOKNOSTIC_DEBUG", () => {
  it(
    "exits as without it, and follows an internal report with its stack",
    async () => {
      const results = await runAll(
        [
          ...Object.values(SHAPES).map(({ prelude }) => [["check"], atLoad("config", prelude)] as const),
          [["recover"], atLoad("config", LATE_REJECTION)] as const,
        ],
        ([args, fixture]) => run([...args], fixture, { debug: true }),
      );
      const [exit, reject, timer, late] = results as [Run, Run, Run, Run];

      expect(results.map((result) => result.status)).toEqual([2, 2, 2, 2]);
      expect(exit.lines).toContain(loadFailure(exit, "config", "the config called process.exit(3)"));
      expect(reject.lines).toContain(loadFailure(reject, "config", "load rejection"));
      expect(timer.lines).toContain(loadFailure(timer, "config", "load timer threw"));
      const at = late.lines.indexOf("hooknostic internal: late");
      expect(at).not.toBe(-1);
      expect(late.lines.slice(at + 1, at + 3)).toEqual(["Error: late", expect.stringMatching(/^at /)]);
    },
    SPAWNS_TIMEOUT_MS,
  );
});

describe("without the guard", () => {
  it(
    "leaves no staged module behind a thenable default export that never settles",
    async () => {
      // buildProject in a process of its own, as a programmatic caller runs
      // it: the build never settles, and the process ends once its loop empties.
      const BUILD = `import { buildProject, defaultAdapterRegistry } from ${JSON.stringify(CLI_INDEX)};
void buildProject({ configPath: process.argv[2], registry: defaultAdapterRegistry() });`;
      const NEVER = `export default { then() {} };`;
      const cases = [
        ["buildProject, config", { config: NEVER }, "build"],
        ["buildProject, entry", { entry: NEVER }, "build"],
        // Dispatch's own guard watches its config's load since #201
        // (dispatch.test.ts); --unguarded loads it as a programmatic caller does.
        ["dispatch --unguarded, config", { config: NEVER }, "dispatch"],
      ] as const;
      const results = await runAll([...cases], ([, fixture, how]) =>
        how === "build"
          ? run(["buildProject"], fixture, {
              files: { "build-project.mjs": BUILD },
              node: ({ dir, configPath }) => [join(dir, "build-project.mjs"), configPath],
            })
          : run(["dispatch", "--target", "claude", "--unguarded"], fixture, {
              input: `${JSON.stringify({ event: "prompt.before", prompt: "hi" })}\n`,
            }),
      );

      expect(
        results.map((result, index) => ({ id: cases[index]![0], signal: result.signal, left: result.evalDirs.length })),
      ).toEqual(cases.map(([id]) => ({ id, signal: null, left: 0 })));
    },
    SPAWNS_TIMEOUT_MS,
  );
});

describe("programmatic callers", () => {
  it(
    "own the process: every programmatic entry, runCli with or without an io, installs nothing",
    async () => {
      // Its doctor runs on the hermetic registry: any harness probe fails the test.
      await sandboxHarnesses();
      const dir = await mkdtemp(join(tmpdir(), "hooknostic-evalguard-"));
      tempDirs.push(dir);
      const configPath = join(dir, "hooknostic.config.ts");
      await writeFile(configPath, CONFIG_EXPORT);
      await writeFile(join(dir, "hooks.ts"), ENTRY_EXPORT);
      const eventsPath = join(dir, "events.jsonl");
      const event = { event: "prompt.before", prompt: "hi" };
      await writeFile(eventsPath, `${JSON.stringify(event)}\n`);
      const EVENTS = ["uncaughtExceptionMonitor", "uncaughtException", "unhandledRejection", "beforeExit", "exit"];
      const listeners = () => EVENTS.map((name) => [name, process.rawListeners(name)] as const);
      const streamListeners = () => [process.stdout.listenerCount("error"), process.stderr.listenerCount("error")];
      const before = listeners();
      const streamsBefore = streamListeners();
      const realExit = process.exit;
      const exitCode = process.exitCode;
      const stdout = process.stdout;
      const stdoutDescriptor = Object.getOwnPropertyDescriptor(process, "stdout");
      const realConsole = globalThis.console;
      // What a guard would capture, so one installed by mistake cannot end the worker.
      const exit = vi.fn() as unknown as typeof process.exit;
      process.exit = exit;
      try {
        const registry = hermeticAdapterRegistry();
        const io = { stdout: () => {}, stderr: () => {} };
        // Before build writes the artifacts sync would then find unowned.
        const synced = await runProject({ command: "sync", configPath, registry });
        await runProject({ command: "verify", configPath, registry });
        const codes = {
          runCliWithIo: await runCli(["check", "--config", configPath], { io }),
          runCliWithoutIo: await runCli(["check", "--config", configPath]),
          runCliDispatchWithoutIo: await runCli([
            "dispatch",
            "--target",
            "claude",
            "--config",
            configPath,
            "--events",
            eventsPath,
          ]),
          runCheck: await runCheck({ config: configPath, registry, io }),
          runBuild: await runBuild({ config: configPath, registry, io }),
        };
        await runDoctor({ config: configPath, registry, io });
        const dispatched = await dispatchEvents({ config: configPath, target: "claude", events: [event], registry });
        const built = await buildProject({ configPath, registry, dryRun: true });

        // The process stays the caller's: its exit, its listeners, its stdout.
        expect({
          ownExit: process.exit === exit,
          listeners: listeners().map(([name, now]) => [name, now.length]),
          streamListeners: streamListeners(),
          ownStdout: process.stdout === stdout,
          ownConsole: globalThis.console === realConsole,
        }).toEqual({
          ownExit: true,
          listeners: before.map(([name, then]) => [name, then.length]),
          streamListeners: streamsBefore,
          ownStdout: true,
          ownConsole: true,
        });
        expect({
          codes,
          synced: synced.ok,
          dispatched: dispatched.ok ? dispatched.results.length : dispatched.errors,
          built: built.ok,
        }).toEqual({
          codes: { runCliWithIo: 0, runCliWithoutIo: 0, runCliDispatchWithoutIo: 0, runCheck: 0, runBuild: 0 },
          synced: true,
          dispatched: 1,
          built: true,
        });
      } finally {
        // Should one install anyway, leave the worker as it was.
        for (const [name, then] of before)
          for (const listener of process.rawListeners(name))
            if (!then.includes(listener)) process.off(name, listener as (...args: unknown[]) => void);
        if (stdoutDescriptor) Object.defineProperty(process, "stdout", stdoutDescriptor);
        globalThis.console = realConsole;
        process.exit = realExit;
        syncBuiltinESMExports();
        process.exitCode = exitCode;
      }
    },
    SPAWNS_TIMEOUT_MS,
  );

  it("leave a host process alone: runCli without an io never ends it or keeps its listeners", async () => {
    // A host that stays alive on its own timer and calls the exported runCli,
    // as a program embedding Hooknostic would, on a config that leaks a handle
    // and on one that throws. It reports once it has outlived the guard's
    // forced-exit grace and flush bound, then leaves with the exit it started with.
    const HOST = `import { runCli } from ${JSON.stringify(CLI_INDEX)};
const exit = process.exit;
const EVENTS = ["uncaughtExceptionMonitor", "uncaughtException", "unhandledRejection", "beforeExit", "exit"];
const count = () => EVENTS.map((name) => process.listenerCount(name));
const before = count();
const alive = setInterval(() => {}, 1_000);
const codes = [];
codes.push(await runCli(["check", "--config", process.argv[2]]));
codes.push(await runCli(["check", "--config", process.argv[3]]));
await new Promise((resolve) => setTimeout(resolve, 1_500));
console.log("HOST " + JSON.stringify({ codes, ownExit: process.exit === exit, before, after: count() }));
clearInterval(alive);
exit.call(process, 0);`;
    const result = await run(
      ["host"],
      {},
      {
        files: {
          "host.mjs": HOST,
          "leak.config.ts": `setInterval(() => {}, 60_000);\n${CONFIG_EXPORT}`,
          "throw.config.ts": `throw new Error("config threw");\n${CONFIG_EXPORT}`,
        },
        node: ({ dir }) => [join(dir, "host.mjs"), join(dir, "leak.config.ts"), join(dir, "throw.config.ts")],
      },
    );
    const report = result.lines.find((line) => line.startsWith("HOST "));

    expect({ signal: result.signal, status: result.status }).toEqual({ signal: null, status: 0 });
    expect(report, result.stdout + result.stderr).toBeDefined();
    const { codes, ownExit, before, after } = JSON.parse(report!.slice("HOST ".length)) as {
      codes: number[];
      ownExit: boolean;
      before: number[];
      after: number[];
    };
    expect({ codes, ownExit, after }).toEqual({ codes: [0, 2], ownExit: true, after: before });
  });
});
