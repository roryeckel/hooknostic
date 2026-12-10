// The pty host (pty-host.mjs, started by pty-process.mjs): the process that
// owns the terminal, the terminal's program, and on Windows the
// conpty_console_list_agent node-pty forks when a terminal is killed all run
// in the environment and working folder the caller chose. No harness: the
// terminal runs Node. A NODE_OPTIONS preload in that environment records every
// Node process that inherits it.
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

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

  it("ends the terminal's program and the host when the caller dies first", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "hkn-pty-orphan-"));
    made.push(scratch);
    const caller = join(scratch, "caller.mjs");
    // A caller that starts a long-running terminal, says which processes it
    // started, then exits without killing or disconnecting.
    writeFileSync(
      caller,
      `const { startPtyHost } = await import(${JSON.stringify(new URL("./pty-process.mjs", import.meta.url).href)});
const term = startPtyHost(process.execPath, ${JSON.stringify(LONG)}, { env: process.env, cwd: ${JSON.stringify(scratch)} });
const wait = () => (term.pid === undefined ? setTimeout(wait, 50) : (console.log(JSON.stringify({ host: term.hostPid, program: term.pid })), process.exit(0)));
wait();
`,
    );
    const { execFileSync } = await import("node:child_process");
    const pids = JSON.parse(
      execFileSync(process.execPath, [caller], { encoding: "utf8", timeout: 30_000 }).trim().split("\n").at(-1),
    );
    started.push(pids.host, pids.program);
    await until(() => !alive(pids.program), 15_000, "the terminal's program to be stopped");
    await until(() => !alive(pids.host), 15_000, "the host to end");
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

describe("a send to the pty host that fails", () => {
  // A host process whose channel fails every send, as Node's does when the
  // host disconnects between the caller's check and the write: with a
  // callback the error goes to it, without one Node emits "error" on the
  // child process, and with no listener that error is unhandled.
  class FailingHost extends EventEmitter {
    connected = true;
    pid = 4242;
    unhandled = [];
    send(message, callback) {
      const error = Object.assign(new Error(`write EPIPE (${message.type})`), { code: "EPIPE" });
      process.nextTick(() => {
        if (typeof callback === "function") callback(error);
        else if (this.listenerCount("error") > 0) this.emit("error", error);
        else this.unhandled.push(error);
      });
      return true;
    }
    disconnect() {
      this.connected = false;
    }
    unref() {}
  }

  it("reaches onError for a write, a resize and a kill racing the disconnect, never unhandled", async () => {
    const host = new FailingHost();
    const errors = [];
    const term = startPtyHost("x", [], {
      env: {},
      cwd: tmpdir(),
      startProcess: () => host,
      onError: (message) => errors.push(message),
    });
    term.write("late");
    term.resize(80, 24);
    term.kill();
    await delay(50);
    expect(host.unhandled.map((error) => error.message)).toEqual([]);
    expect(errors.filter((message) => /EPIPE/.test(message))).toHaveLength(3);
    // An error the host process itself reports goes the same way.
    expect(() => host.emit("error", new Error("channel closed"))).not.toThrow();
    expect(errors.at(-1)).toMatch(/channel closed/);
  });
});

describe.runIf(terminalSkip === undefined)("a late send to a real pty host", () => {
  const session = (args) => {
    const scratch = mkdtempSync(join(tmpdir(), "hkn-pty-late-"));
    made.push(scratch);
    const errors = [];
    const term = startPtyHost(process.execPath, args, {
      env: process.env,
      cwd: scratch,
      onError: (message) => errors.push(message),
    });
    started.push(term.hostPid);
    let screen = "";
    term.onData((data) => (screen += data));
    const exited = new Promise((resolve) => term.onExit(resolve));
    return { term, exited, errors, screen: () => screen };
  };

  it("does nothing for a write, a resize and a kill after the host has gone", async () => {
    const { term, exited } = session(["-e", "process.stdout.write('hkn-pty-done')"]);
    await settles(exited, 20_000);
    await until(() => !alive(term.hostPid), 15_000, "the host to end");
    expect(() => {
      term.write("late");
      term.resize(40, 10);
      term.kill();
    }).not.toThrow();
    await delay(200);
  }, 40_000);

  it("leaves nothing unhandled for writes and resizes during the disconnect after a kill", async () => {
    const { term, exited, screen } = session(["-e", "process.stdout.write('hkn-pty-up'); setInterval(() => {}, 1000)"]);
    await until(() => screen().includes("hkn-pty-up"), 20_000, "the terminal's program");
    started.push(term.pid);
    term.kill();
    // Keep writing while the kill and the disconnect after it go through.
    for (let index = 0; index < 40 && alive(term.hostPid); index += 1) {
      term.write("late");
      term.resize(40 + (index % 2), 10);
      await delay(25);
    }
    await settles(exited, 20_000);
    await until(() => !alive(term.hostPid), 15_000, "the host to end");
  }, 60_000);
});
