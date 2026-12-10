// A hosted terminal (scripts/pty-host.mjs), with a real pseudo-terminal and
// no harness: the host, the terminal's program and a helper forked the way
// node-pty forks its Windows teardown helper all run with the environment
// and folder the runner chose, not the runner's own; and the host ends by
// itself on a natural exit, after a kill, and when its runner dies. A
// terminal that cannot start is reported with what it had to work with, and on
// a Mac whose node-pty spawn-helper cannot run, the tests that open a real
// terminal skip with that reason (docs/testing.md, "node-pty on macOS").
import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout } from "node:timers";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  nodePtyRoot,
  spawnFailureDetails,
  spawnHelperCheck,
  spawnHelperPath,
  spawnHelperProblem,
} from "./pty-helper.mjs";
import { spawnHostedPty } from "./pty-host.mjs";

// Why node-pty cannot open a terminal here, which can only be so on macOS
// (scripts/pty-helper.mjs); a test that opens a real terminal skips with it.
const ptyUnavailable = spawnHelperCheck();
if (ptyUnavailable !== undefined) console.warn(`Skipping the hosted terminal tests: ${ptyUnavailable}`);

const root = realpathSync.native(mkdtempSync(join(tmpdir(), "hooknostic-pty-host-")));
const hostModule = pathToFileURL(fileURLToPath(new URL("./pty-host.mjs", import.meta.url))).href;

/** Records its folder, a marker from its environment and one only the runner has, then exits or stays. */
const PROGRAM = `const { writeFileSync } = require("node:fs");
writeFileSync(process.argv[2], JSON.stringify({ pid: process.pid, cwd: process.cwd(), chosen: process.env.HKN_PTY_CHOSEN ?? null, runnerOnly: process.env.HKN_PTY_RUNNER_ONLY ?? null }));
if (process.argv[3] === "stay") setInterval(() => {}, 1000);
`;

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
async function until(check, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((done) => setTimeout(done, 100));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** The environment the runner chooses: the minimum Node needs, and a marker. */
const chosenEnv = () => ({
  PATH: process.env.PATH,
  ...(process.platform === "win32" ? { SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec } : {}),
  HKN_PTY_CHOSEN: "chosen",
});

let program;
beforeAll(() => {
  program = join(root, "program.cjs");
  writeFileSync(program, PROGRAM);
  // Only the runner (this process) has it; nothing the host starts may.
  process.env.HKN_PTY_RUNNER_ONLY = "runner";
});
afterAll(() => {
  delete process.env.HKN_PTY_RUNNER_ONLY;
  // Best effort: on Windows the folder can stay held for a while after every
  // process the tests started has ended (each test checks that they have), and
  // it is in the temporary folder.
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch (error) {
    console.warn(`left ${root}: ${String(error)}`);
  }
}, 60_000);

const scratchFolder = () => realpathSync.native(mkdtempSync(join(root, "scratch-")));
const read = (path) => JSON.parse(readFileSync(path, "utf8"));
const sameFolder = (left, right) =>
  process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;

describe("a hosted terminal", () => {
  it("runs its program with the chosen environment in the chosen folder, and ends its host on a natural exit", async (ctx) => {
    if (ptyUnavailable !== undefined) ctx.skip(ptyUnavailable);
    const scratch = scratchFolder();
    const record = join(scratch, "program.json");
    const terminal = spawnHostedPty(process.execPath, [program, record, "exit"], {
      cwd: scratch,
      env: chosenEnv(),
      cols: 80,
      rows: 24,
    });
    const exits = [];
    terminal.onExit((event) => exits.push(event));
    const ready = await terminal.ready;
    expect(sameFolder(ready.cwd, scratch), ready.cwd).toBe(true);
    await Promise.race([
      terminal.hostExited,
      new Promise((_, fail) => setTimeout(() => fail(new Error("the host did not end after a natural exit")), 30_000)),
    ]);
    const seen = read(record);
    expect(sameFolder(seen.cwd, scratch), seen.cwd).toBe(true);
    expect(seen.chosen).toBe("chosen");
    expect(seen.runnerOnly).toBeNull();
    expect(exits).toHaveLength(1);
    expect(alive(terminal.hostPid)).toBe(false);
  }, 60_000);

  it("forks a teardown-style helper with the chosen environment in the chosen folder", async (ctx) => {
    if (ptyUnavailable !== undefined) ctx.skip(ptyUnavailable);
    const scratch = scratchFolder();
    const record = join(scratch, "helper.json");
    const terminal = spawnHostedPty(process.execPath, [program, join(scratch, "program.json"), "stay"], {
      cwd: scratch,
      env: chosenEnv(),
    });
    await terminal.ready;
    // As node-pty forks conpty_console_list_agent on Windows: no options.
    terminal.forkFromHost(program, [record, "exit"]);
    await until(() => existsSync(record), 20_000, "the helper's record");
    const seen = read(record);
    expect(sameFolder(seen.cwd, scratch), seen.cwd).toBe(true);
    expect(seen.chosen).toBe("chosen");
    expect(seen.runnerOnly).toBeNull();
    const { pid } = read(join(scratch, "program.json"));
    terminal.kill();
    await terminal.hostExited;
    await until(() => !alive(pid), 15_000, "the program to end");
  }, 60_000);

  it("ends the host and its program after a kill, and a second kill does nothing", async (ctx) => {
    if (ptyUnavailable !== undefined) ctx.skip(ptyUnavailable);
    const scratch = scratchFolder();
    const record = join(scratch, "program.json");
    const terminal = spawnHostedPty(process.execPath, [program, record, "stay"], { cwd: scratch, env: chosenEnv() });
    await terminal.ready;
    await until(() => existsSync(record), 20_000, "the program's record");
    const { pid } = read(record);
    terminal.kill();
    terminal.kill();
    await Promise.race([
      terminal.hostExited,
      new Promise((_, fail) => setTimeout(() => fail(new Error("the host did not end after a kill")), 30_000)),
    ]);
    terminal.kill();
    await until(() => !alive(pid), 15_000, "the program to end");
    expect(alive(terminal.hostPid)).toBe(false);
  }, 60_000);

  it("ends the host and its program when the runner dies", async (ctx) => {
    if (ptyUnavailable !== undefined) ctx.skip(ptyUnavailable);
    const scratch = scratchFolder();
    const record = join(scratch, "program.json");
    const pids = join(scratch, "pids.json");
    const runner = join(root, "dying-runner.mjs");
    writeFileSync(
      runner,
      `import { existsSync, readFileSync, writeFileSync } from "node:fs";
const { spawnHostedPty } = await import(${JSON.stringify(hostModule)});
const [record, pids, scratch, program] = process.argv.slice(2);
const terminal = spawnHostedPty(process.execPath, [program, record, "stay"], { cwd: scratch, env: JSON.parse(process.env.HKN_PTY_ENV) });
await terminal.ready;
while (!existsSync(record)) await new Promise((done) => setTimeout(done, 50));
writeFileSync(pids, JSON.stringify({ host: terminal.hostPid, program: JSON.parse(readFileSync(record, "utf8")).pid }));
// Dies without a word to the host.
process.exit(0);
`,
    );
    const child = spawn(process.execPath, [runner, record, pids, scratch, program], {
      cwd: scratch,
      env: { ...process.env, HKN_PTY_ENV: JSON.stringify(chosenEnv()) },
      stdio: "ignore",
    });
    await new Promise((done) => child.on("exit", done));
    const { host, program: programPid } = read(pids);
    await until(() => !alive(host) && !alive(programPid), 20_000, "the host and its program to end");
  }, 60_000);
});

describe("node-pty's spawn-helper", () => {
  // A node-pty folder whose native module loaded from prebuilds/darwin-arm64.
  const fakeNodePty = (helper) => {
    const fake = realpathSync.native(mkdtempSync(join(root, "node-pty-")));
    mkdirSync(join(fake, "lib"));
    mkdirSync(join(fake, "prebuilds", "darwin-arm64"), { recursive: true });
    writeFileSync(join(fake, "package.json"), '{"name":"node-pty","version":"1.1.0"}');
    writeFileSync(
      join(fake, "lib", "utils.js"),
      'exports.loadNativeModule = () => ({ dir: "../prebuilds/darwin-arm64/", module: {} });\n',
    );
    const path = join(fake, "prebuilds", "darwin-arm64", "spawn-helper");
    if (helper !== undefined) {
      writeFileSync(path, "");
      // Windows has no execute bit: there every file reads as not executable.
      if (process.platform !== "win32") chmodSync(path, helper);
    }
    return { root: fake, path };
  };

  it("is refused when not executable, as node-pty 1.1.0 publishes it (0644), saying how to fix it", () => {
    const problem = spawnHelperProblem("/pty/prebuilds/darwin-arm64/spawn-helper", 0o100644);
    expect(problem).toMatch(/not executable \(mode 0644\)/);
    expect(problem).toMatch(/posix_spawnp failed/);
    expect(problem).toContain('chmod +x "/pty/prebuilds/darwin-arm64/spawn-helper"');
    expect(spawnHelperProblem("/pty/spawn-helper", undefined)).toMatch(/missing/);
    expect(spawnHelperProblem("/pty/spawn-helper", 0o100755)).toBeUndefined();
  });

  it("is found where node-pty loaded its native module from, and checked there on macOS only", () => {
    const fake = fakeNodePty(0o644);
    expect(spawnHelperPath(fake.root)).toBe(fake.path);
    expect(spawnHelperCheck({ platform: "darwin", root: fake.root })).toMatch(/not executable/);
    expect(spawnHelperCheck({ platform: "darwin", root: fakeNodePty(undefined).root })).toMatch(/missing/);
    // Linux uses forkpty and Windows ConPTY: no helper to check.
    expect(spawnHelperCheck({ platform: "linux", root: fake.root })).toBeUndefined();
    expect(spawnHelperCheck({ platform: "win32", root: fake.root })).toBeUndefined();
    // This install: the helper sits beside the pty.node node-pty loads.
    expect(existsSync(join(dirname(spawnHelperPath()), "pty.node"))).toBe(true);
    expect(spawnHelperPath().startsWith(nodePtyRoot())).toBe(true);
  });

  it("is described, with the command and folder, without any environment value", () => {
    const fake = fakeNodePty(0o644);
    const missing = join(fake.root, "no-such-folder");
    const details = spawnFailureDetails({
      command: process.execPath,
      cwd: missing,
      platform: "darwin",
      root: fake.root,
    });
    expect(details).toContain(`file: ${process.execPath} (exists, a file`);
    expect(details).toContain(`working folder: ${missing} (does not exist)`);
    expect(details).toContain(`spawn-helper: ${fake.path} (exists, a file`);
    expect(details).toMatch(/errno: not reported/);
    expect(spawnFailureDetails({ command: "copilot", cwd: fake.root, platform: "linux" })).toBe(
      `file: copilot (not absolute: looked up on the PTY's PATH)\nworking folder: ${fake.root} (exists, a folder, mode ${`0${(statSync(fake.root).mode & 0o7777).toString(8)}`})`,
    );
  });
});

describe("a hosted terminal that cannot start", () => {
  it("is reported by the host with the file, the folder and whether each exists, and no environment value", async () => {
    const scratch = scratchFolder();
    // node-pty's own failure, as pty.cc throws it on macOS, preloaded into the host.
    const failing = join(root, "failing-spawn.mjs");
    writeFileSync(
      failing,
      `import { createRequire } from "node:module";
createRequire(${JSON.stringify(pathToFileURL(fileURLToPath(new URL("../packages/cli/package.json", import.meta.url))).href)})("node-pty").spawn = () => {
  throw new Error("posix_spawnp failed.");
};
`,
    );
    const missing = join(scratch, "no-such-program");
    const terminal = spawnHostedPty(missing, [], {
      cwd: scratch,
      env: { ...chosenEnv(), HKN_PTY_SECRET: "hkn-marker-value-7f3" },
      hostExecArgv: ["--import", pathToFileURL(failing).href],
    });
    const message = await terminal.ready.then(
      () => undefined,
      (error) => error.message,
    );
    await Promise.race([terminal.hostExited, new Promise((done) => setTimeout(done, 10_000))]);
    expect(message).toBeDefined();
    // On a Mac whose helper cannot run, the host refuses before node-pty fails.
    expect(message).toMatch(ptyUnavailable === undefined ? /posix_spawnp failed\./ : /spawn-helper/);
    expect(message).toContain(`file: ${missing} (does not exist)`);
    expect(message).toContain(`working folder: ${scratch} (exists, a folder`);
    expect(message).not.toContain("hkn-marker-value-7f3");
    expect(alive(terminal.hostPid)).toBe(false);
  }, 60_000);
});
