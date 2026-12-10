// The pty host (pty-host.mjs, started by pty-process.mjs): the process that
// owns the terminal, the terminal's program, and on Windows the
// conpty_console_list_agent node-pty forks when a terminal is killed all run
// in the environment and working folder the caller chose. No harness: the
// terminal runs Node. A NODE_OPTIONS preload in that environment records every
// Node process that inherits it.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { spawnHelperCheck, spawnHelperProblem } from "./pty-helper.mjs";
import { startPtyHost } from "./pty-process.mjs";

const loads = (() => {
  try {
    createRequire(new URL("../packages/cli/package.json", import.meta.url))("node-pty");
    return true;
  } catch {
    return false;
  }
})();

/**
 * A stand-in node-pty package in `dir`: its native module "loads" from
 * prebuilds/darwin-arm64, where its spawn-helper is written with the default
 * mode (not executable) unless `helper` is false, and its spawn throws a
 * marker, so a test can tell whether node-pty was ever asked to spawn.
 */
function fakeNodePty(dir, { helper = true } = {}) {
  mkdirSync(join(dir, "lib"), { recursive: true });
  mkdirSync(join(dir, "prebuilds", "darwin-arm64"), { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "node-pty", main: "lib/index.js" }));
  writeFileSync(
    join(dir, "lib", "utils.js"),
    'exports.loadNativeModule = () => ({ dir: "../prebuilds/darwin-arm64/", module: {} });\n',
  );
  writeFileSync(
    join(dir, "lib", "index.js"),
    'exports.spawn = () => { throw new Error("hkn-fake-node-pty-spawned"); };\n',
  );
  if (helper) writeFileSync(join(dir, "prebuilds", "darwin-arm64", "spawn-helper"), "#!/bin/sh\n");
  return dir;
}

// Why the tests that open a real terminal cannot run here, or undefined: the
// spawn-helper check, which can fail only on macOS (docs/testing.md, "node-pty
// on macOS"). HKN_PTY_TEST_SIMULATE_MAC names a stand-in node-pty to check as a
// Mac would, to show the skip on another platform.
const terminalSkip = !loads
  ? "node-pty does not load"
  : process.env.HKN_PTY_TEST_SIMULATE_MAC
    ? spawnHelperCheck({ platform: "darwin", root: process.env.HKN_PTY_TEST_SIMULATE_MAC })
    : spawnHelperCheck();
if (terminalSkip !== undefined)
  console.warn(`pty-process.test.mjs: skipping the tests that open a real terminal: ${terminalSkip}`);

const made = [];
const started = [];
/** Whether process `pid` is still running. */
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
};
afterEach(async () => {
  // Whatever a failing test left running.
  for (const pid of started.splice(0)) if (pid !== undefined && alive(pid)) process.kill(pid);
  // Windows can hold a folder a pseudo-console worked in for a few seconds
  // after every process in it has gone (checked by hand: none was left, and the
  // folder went within 3 s). rmSync's own retries do not cover that here.
  for (const dir of made.splice(0)) {
    for (let attempt = 0; ; attempt += 1) {
      try {
        rmSync(dir, { recursive: true, force: true });
        break;
      } catch (error) {
        if (error.code !== "EPERM" && error.code !== "EBUSY") throw error;
        if (attempt >= 75) throw error;
        await delay(200);
      }
    }
  }
}, 30_000);

/** `promise`, or a rejection after `ms`. */
const settles = (promise, ms) =>
  Promise.race([promise, delay(ms).then(() => Promise.reject(new Error(`no exit within ${ms} ms`)))]);

const until = async (condition, ms, what) => {
  const end = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await delay(50);
  }
};

describe("node-pty's macOS spawn-helper", () => {
  // CI finding on a sibling PR: on macOS every real terminal failed with
  // "posix_spawnp failed.". node-pty 1.1.0's published tarball records
  // prebuilds/darwin-*/spawn-helper as 0644, its install script never sets a
  // mode, and on darwin pty.fork posix_spawns that helper (src/unix/pty.cc).
  it("names a missing or non-executable helper, the cause and the repair", () => {
    expect(spawnHelperProblem("/n/spawn-helper", undefined)).toBe(
      "node-pty's spawn-helper is missing: /n/spawn-helper",
    );
    const problem = spawnHelperProblem("/n/spawn-helper", 0o100644);
    expect(problem).toContain("not executable (mode 0644): /n/spawn-helper");
    expect(problem).toContain('"posix_spawnp failed."');
    expect(problem).toContain('chmod +x "/n/spawn-helper"');
    expect(spawnHelperProblem("/n/spawn-helper", 0o100755)).toBeUndefined();
  });

  it("checks the helper beside the pty.node node-pty loads, on macOS only", () => {
    const root = fakeNodePty(mkdtempSync(join(tmpdir(), "hkn-fake-pty-")));
    made.push(root);
    const helper = join(root, "prebuilds", "darwin-arm64", "spawn-helper");
    expect(spawnHelperCheck({ platform: "darwin", root })).toContain(`not executable`);
    expect(spawnHelperCheck({ platform: "darwin", root })).toContain(helper);
    expect(spawnHelperCheck({ platform: "linux", root })).toBeUndefined();
    expect(spawnHelperCheck({ platform: "win32", root })).toBeUndefined();
    const bare = fakeNodePty(mkdtempSync(join(tmpdir(), "hkn-fake-pty-")), { helper: false });
    made.push(bare);
    expect(spawnHelperCheck({ platform: "darwin", root: bare })).toContain("spawn-helper is missing");
  });

  it("refuses in the host before node-pty runs, with the reason and no environment value", async () => {
    // A simulated Mac: the stand-in node-pty's helper is not executable, and
    // its spawn would throw a marker if the host ever called it.
    const root = fakeNodePty(mkdtempSync(join(tmpdir(), "hkn-fake-pty-")));
    const scratch = mkdtempSync(join(tmpdir(), "hkn-pty-refuse-"));
    made.push(root, scratch);
    const errors = [];
    const term = startPtyHost(process.execPath, [], {
      env: { ...process.env, HKN_PTY_SECRET: "hkn-secret-value" },
      cwd: scratch,
      module: join(root, "lib", "index.js"),
      checkPlatform: "darwin",
      onError: (message) => errors.push(message),
    });
    started.push(term.hostPid);
    await settles(new Promise((resolve) => term.onExit(resolve)), 20_000);
    await until(() => !alive(term.hostPid), 10_000, "the host to end");
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("spawn-helper is not executable");
    expect(errors[0]).toContain("chmod +x");
    expect(errors[0]).not.toContain("hkn-fake-node-pty-spawned");
    expect(errors[0]).not.toContain("hkn-secret-value");
  }, 40_000);
});

describe.runIf(terminalSkip === undefined)("startPtyHost", () => {
  it("runs the host, the terminal's program and node-pty's own children in the caller's environment and folder", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "hkn-pty-host-"));
    made.push(scratch);
    const project = join(scratch, "project");
    mkdirSync(project);
    const log = join(scratch, "processes.jsonl");
    const probe = join(scratch, "probe.cjs");
    writeFileSync(
      probe,
      `require("node:fs").appendFileSync(${JSON.stringify(log)}, JSON.stringify({ pid: process.pid, thread: require("node:worker_threads").threadId, script: process.argv[1] ?? null, cwd: process.cwd(), marker: process.env.HKN_PTY_MARKER ?? null, channel: process.env.NODE_CHANNEL_FD ?? null }) + "\\n");\n`,
    );
    const env = { ...process.env, HKN_PTY_MARKER: "chosen", NODE_OPTIONS: `--require=${probe}` };
    const records = () =>
      existsSync(log)
        ? readFileSync(log, "utf8")
            .split("\n")
            .filter((line) => line !== "")
            .map((line) => JSON.parse(line))
        : [];

    const term = startPtyHost(
      process.execPath,
      ["-e", "process.stdout.write('hkn-pty-ready'); setInterval(() => {}, 1000)"],
      {
        env,
        cwd: project,
        cols: 200,
        rows: 30,
      },
    );
    let screen = "";
    term.onData((data) => (screen += data));
    let exit;
    term.onExit((value) => (exit = value));
    await until(() => screen.includes("hkn-pty-ready"), 20_000, "the terminal's program");
    term.kill();
    await until(() => exit !== undefined, 20_000, "the terminal to exit");
    // On Windows the kill forks the console-list agent from the host.
    if (process.platform === "win32") {
      await until(
        () => records().some((record) => /conpty_console_list_agent/.test(record.script ?? "")),
        20_000,
        "the agent",
      );
    }

    const real = (path) => realpathSync.native(path).toLowerCase();
    const seen = records();
    const host = seen.filter((record) => /pty-host\.mjs$/.test(record.script ?? ""));
    expect(host, "the host").toHaveLength(1);
    // The host's own worker threads (node-pty reads ConPTY output in one) run
    // the preload too; the program is the one other process with no script.
    const program = seen.filter((record) => record.pid !== host[0].pid && record.script === null);
    expect(program, "the terminal's program").toHaveLength(1);
    expect(term.hostPid).toBe(host[0].pid);
    for (const record of seen) {
      expect(real(record.cwd), record.script ?? "the program").toBe(real(project));
      expect(record.marker, record.script ?? "the program").toBe("chosen");
    }
    // The host's IPC channel variables are not handed to the terminal's program.
    expect(program[0].channel).toBeNull();
    if (process.platform === "win32") {
      expect(seen.filter((record) => /conpty_console_list_agent/.test(record.script ?? ""))).toHaveLength(1);
    }
    // The caller's own folder is not the one they ran in.
    expect(real(process.cwd())).not.toBe(real(project));
  }, 60_000);

  // Every way a session ends leaves neither the host nor the terminal's
  // program running, and the caller's wait for the exit settles.
  const session = (args) => {
    const scratch = mkdtempSync(join(tmpdir(), "hkn-pty-end-"));
    made.push(scratch);
    const term = startPtyHost(process.execPath, args, { env: process.env, cwd: scratch, cols: 120, rows: 30 });
    started.push(term.hostPid);
    let screen = "";
    term.onData((data) => (screen += data));
    const exited = new Promise((resolve) => term.onExit(resolve));
    return { scratch, term, exited, screen: () => screen };
  };
  const LONG = ["-e", "process.stdout.write('hkn-pty-up'); setInterval(() => {}, 1000)"];

  it("ends the host after the terminal's program exits by itself, with no kill", async () => {
    // Review finding: the host reported a natural exit but kept its IPC
    // channel open, so a runner that never killed (session-end's /exit) hung.
    const { term, exited } = session(["-e", "process.stdout.write('hkn-pty-done')"]);
    await until(() => term.pid !== undefined, 20_000, "the terminal's program");
    started.push(term.pid);
    const exit = await settles(exited, 20_000);
    expect(exit.exitCode).toBe(0);
    await until(() => !alive(term.hostPid), 5_000, "the host to end");
    expect(alive(term.pid)).toBe(false);
  }, 40_000);

  // A caller that starts a long-running terminal and exits, without killing or
  // disconnecting, at `when`: "ready" (the instant the host reports the
  // program's pid) or "start" (as soon as the host process exists). CI finding
  // (job 149233997275): on Windows Node put the host in a job that ended it
  // with the caller, before it could stop the terminal, and a program the host
  // had just started outlived both. The caller exits from the host's own
  // `ready` message, not by polling, to land in that window.
  //
  // The test seam is only the environment the caller hands the host: a
  // NODE_OPTIONS `--import` preload, which every Node process in it loads
  // (the host, the terminal's program, node-pty's agent). It records each
  // one's pid and script, so the test finds the program even when the caller
  // never learned its pid. With `hold`, the preload in the host waits for the
  // caller's disconnect before the host's own module evaluates: the race in
  // which Node has already read the channel's end and will not replay it.
  // Neither script reads anything of the test's. The caller's stderr, and so
  // the host's, goes to a file. Every pid found is registered for cleanup in a
  // `finally`, whatever `check` throws.
  const orphan = async (when, check, { hold = false } = {}) => {
    const scratch = mkdtempSync(join(tmpdir(), "hkn-pty-orphan-"));
    made.push(scratch);
    const log = join(scratch, "processes.jsonl");
    const probe = join(scratch, "probe.mjs");
    writeFileSync(
      probe,
      `import { appendFileSync } from "node:fs";
import { isMainThread } from "node:worker_threads";
const script = process.argv[1] ?? null;
const record = (event) => appendFileSync(${JSON.stringify(log)}, JSON.stringify({ pid: process.pid, script, event }) + "\\n");
if (isMainThread) record("start");
if (${JSON.stringify(hold)} && isMainThread && /pty-host\\.mjs$/.test(script ?? "")) {
  const keep = setInterval(() => {}, 1000);
  await new Promise((resolve) => (process.connected ? process.once("disconnect", resolve) : resolve()));
  clearInterval(keep);
  record("caller gone before the host's module");
}
`,
    );
    const caller = join(scratch, "caller.mjs");
    writeFileSync(
      caller,
      `import { spawn } from "node:child_process";
import { writeSync } from "node:fs";
const { startPtyHost } = await import(${JSON.stringify(new URL("./pty-process.mjs", import.meta.url).href)});
const say = (pids) => (writeSync(1, JSON.stringify(pids) + "\\n"), process.exit(0));
const startProcess = (...args) => {
  const host = spawn(...args);
  host.on("message", (message) => message?.type === "ready" && say({ host: host.pid, program: message.pid }));
  return host;
};
const env = { ...process.env, HKN_PTY_SECRET: "hkn-secret-value", NODE_OPTIONS: ${JSON.stringify(`--import=${pathToFileURL(probe).href}`)} };
const term = startPtyHost(process.execPath, ${JSON.stringify(LONG)}, { env, cwd: ${JSON.stringify(scratch)}, startProcess });
if (${JSON.stringify(when)} === "start") say({ host: term.hostPid });
`,
    );
    const records = () =>
      existsSync(log)
        ? readFileSync(log, "utf8")
            .split("\n")
            .filter((line) => line !== "")
            .map((line) => JSON.parse(line))
        : [];
    const hostPids = () => records().filter((record) => /pty-host\.mjs$/.test(record.script ?? ""));
    // The terminal's program: the one Node process with no script.
    const programs = () => [
      ...new Set(
        records()
          .filter((record) => record.script === null)
          .map((record) => record.pid),
      ),
    ];
    const { execFileSync } = await import("node:child_process");
    const { openSync, closeSync } = await import("node:fs");
    const stderr = join(scratch, "stderr.txt");
    let pids;
    try {
      const fd = openSync(stderr, "w");
      try {
        pids = JSON.parse(
          execFileSync(process.execPath, [caller], {
            encoding: "utf8",
            timeout: 30_000,
            stdio: ["ignore", "pipe", fd],
          })
            .trim()
            .split("\n")
            .at(-1),
        );
      } finally {
        closeSync(fd);
      }
      await check({ pids, programs, records });
      expect(readFileSync(stderr, "utf8")).not.toContain("hkn-secret-value");
    } finally {
      started.push(pids?.host, pids?.program, ...hostPids().map((record) => record.pid), ...programs());
    }
  };

  it("ends the terminal's program and the host when the caller dies at ready", async () => {
    // The host sees the caller go, stops the terminal, and ends by itself
    // (6 s after the kill, docs/testing.md "The shared PTY host").
    await orphan("ready", async ({ pids }) => {
      await until(() => !alive(pids.program), 10_000, "the terminal's program to be stopped");
      await until(() => !alive(pids.host), 15_000, "the host to end");
    });
  }, 60_000);

  it("ends the terminal's program and the host when the caller dies before ready", async () => {
    await orphan("start", async ({ pids, programs }) => {
      await until(() => !alive(pids.host), 15_000, "the host to end");
      // The host may or may not have started the program before it saw the
      // caller go; one stopped before its preload ran is not listed, and is gone.
      for (const pid of programs()) await until(() => !alive(pid), 10_000, "the terminal's program to be stopped");
    });
  }, 60_000);

  it("starts no terminal when the caller died while the host was still loading", async () => {
    // Review finding: Node reads the IPC channel before the host's module
    // evaluates and does not replay a `disconnect` that fired meanwhile, so the
    // host's listener never ran, and it started a terminal with no caller and
    // no exit timer.
    await orphan(
      "start",
      async ({ pids, programs, records }) => {
        await until(() => !alive(pids.host), 15_000, "the host to end");
        // The race was the one under test: the caller was gone before the host's module ran.
        expect(records().map((record) => record.event)).toContain("caller gone before the host's module");
        expect(programs()).toEqual([]);
      },
      { hold: true },
    );
  }, 60_000);

  it("ends the host when the terminal's program cannot start, and says why without environment values", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "hkn-pty-missing-"));
    made.push(scratch);
    const program = join(scratch, "no-such-program.exe");
    const errors = [];
    const term = startPtyHost(program, [], {
      env: { ...process.env, HKN_PTY_SECRET: "hkn-secret-value" },
      cwd: scratch,
      onError: (message) => errors.push(message),
    });
    started.push(term.hostPid);
    await settles(new Promise((resolve) => term.onExit(resolve)), 20_000);
    await until(() => !alive(term.hostPid), 10_000, "the host to end");
    // On Windows node-pty refuses a missing program in the host; on POSIX the
    // helper or fork does, after the spawn, so the program exits instead.
    if (process.platform === "win32") {
      expect(errors).toHaveLength(1);
      // The command and the working folder, each with whether it exists.
      expect(errors[0]).toContain(`file: ${program} (does not exist)`);
      expect(errors[0]).toContain(`working folder: ${scratch} (exists, a folder`);
      expect(errors[0]).not.toContain("hkn-secret-value");
    }
  }, 40_000);

  it("ends the terminal's program and the host once when killed twice", async () => {
    const { term, exited, screen } = session(LONG);
    await until(() => screen().includes("hkn-pty-up"), 20_000, "the terminal's program");
    started.push(term.pid);
    const exits = [];
    term.onExit((exit) => exits.push(exit));
    term.kill();
    term.kill();
    await settles(exited, 20_000);
    await until(() => !alive(term.pid), 15_000, "the terminal's program to be stopped");
    await until(() => !alive(term.hostPid), 15_000, "the host to end");
    expect(exits).toHaveLength(1);
  }, 60_000);

  it("refuses to start without an environment or a working folder", () => {
    expect(() => startPtyHost("x", [], { cwd: tmpdir() })).toThrow("the pty host needs an environment");
    expect(() => startPtyHost("x", [], { env: {} })).toThrow("the pty host needs a working folder");
  });
});
