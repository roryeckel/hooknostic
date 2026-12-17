// The pty host (pty-host.mjs, started by pty-process.mjs): the process that
// owns the terminal, the terminal's program, and on Windows the
// conpty_console_list_agent node-pty forks when a terminal is killed all run
// in the environment and working folder the caller chose. No harness: the
// terminal runs Node. A NODE_OPTIONS preload in that environment records every
// Node process that inherits it.
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import {
  confirmedGone,
  hideForkedConsoles,
  killListsConsoleByProgramPid,
  spawnHelperCheck,
  spawnHelperProblem,
} from "./pty-helper.mjs";
import { startPtyHost } from "./pty-process.mjs";
import { removeHeldFolder } from "./remove-held-folder.mjs";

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
/** Drop `pid` from cleanup once a test has seen it gone, so a reused number is never killed. */
const retire = (pid) => {
  for (let index = started.indexOf(pid); index !== -1; index = started.indexOf(pid)) started.splice(index, 1);
};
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
  for (const dir of made.splice(0)) await removeHeldFolder(dir);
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

describe("hideForkedConsoles", () => {
  // A stand-in module object: its fork records exactly what it is given.
  const forking = (platform = "win32") => {
    const calls = [];
    const module = hideForkedConsoles({ fork: (...args) => (calls.push(args), "child") }, { platform });
    return { module, calls };
  };

  it("on Windows, defaults windowsHide in the options however they come, and changes nothing else", () => {
    const { module, calls } = forking();
    expect(module.fork("agent.js", ["1"])).toBe("child");
    module.fork("agent.js");
    module.fork("agent.js", { cwd: "/c" });
    module.fork("agent.js", ["2"], { cwd: "/d" });
    module.fork("agent.js", undefined, { cwd: "/e" });
    module.fork("agent.js", ["3"], { windowsHide: false });
    // null options are no options to Node (child_process.fork: `args == null`,
    // `options != null`), in either position. Recorded here, never started.
    module.fork("agent.js", ["4"], null);
    module.fork("agent.js", null);
    module.fork("agent.js", null, null);
    expect(calls).toEqual([
      ["agent.js", ["1"], { windowsHide: true }],
      ["agent.js", undefined, { windowsHide: true }],
      ["agent.js", { cwd: "/c", windowsHide: true }],
      ["agent.js", ["2"], { cwd: "/d", windowsHide: true }],
      ["agent.js", undefined, { cwd: "/e", windowsHide: true }],
      ["agent.js", ["3"], { windowsHide: false }],
      ["agent.js", ["4"], { windowsHide: true }],
      ["agent.js", null, { windowsHide: true }],
      ["agent.js", null, { windowsHide: true }],
    ]);
  });

  it("leaves fork alone elsewhere", () => {
    const fork = () => "child";
    for (const platform of ["linux", "darwin"]) expect(hideForkedConsoles({ fork }, { platform }).fork).toBe(fork);
  });

  it("on Windows, leaves invalid arguments to Node, which refuses them as it always does", () => {
    const scratch = mkdtempSync(join(tmpdir(), "hkn-fork-args-"));
    made.push(scratch);
    const script = join(scratch, "nothing.cjs");
    writeFileSync(script, "");
    const refusal = (fork) => {
      let child;
      try {
        child = fork(script, "bad");
      } catch (error) {
        return { code: error.code, message: error.message };
      }
      // A start where Node refuses: stop it, and fail below.
      child.kill();
      return { started: true };
    };
    const native = refusal(childProcess.fork);
    expect(native.code).toBe("ERR_INVALID_ARG_TYPE");
    const wrapped = hideForkedConsoles({ fork: childProcess.fork }, { platform: "win32" });
    expect(refusal((...args) => wrapped.fork(...args))).toEqual(native);
  });
});

describe("the host's check that a program has exited before it kills", () => {
  it("applies to Windows ConPTY alone: from build 18309, never under winpty, Linux or macOS", () => {
    expect(killListsConsoleByProgramPid({ platform: "win32", release: "10.0.26300" })).toBe(true);
    expect(killListsConsoleByProgramPid({ platform: "win32", release: "10.0.18309" })).toBe(true);
    expect(killListsConsoleByProgramPid({ platform: "win32", release: "10.0.18308" })).toBe(false);
    expect(killListsConsoleByProgramPid({ platform: "win32", release: "6.1.7601" })).toBe(false);
    expect(killListsConsoleByProgramPid({ platform: "win32", release: "unknown" })).toBe(false);
    // A build number no other platform has, so only the platform decides.
    for (const platform of ["linux", "darwin"])
      expect(killListsConsoleByProgramPid({ platform, release: "10.0.26300" }), platform).toBe(false);
  });

  it("counts a program gone on ESRCH alone, never on success, EPERM or another error", () => {
    const failing = (code) => () => {
      throw Object.assign(new Error(code ?? "no code"), code === undefined ? {} : { code });
    };
    expect(confirmedGone(1, failing("ESRCH"))).toBe(true);
    expect(confirmedGone(1, failing("EPERM"))).toBe(false);
    expect(confirmedGone(1, failing("EINVAL"))).toBe(false);
    expect(confirmedGone(1, failing(undefined))).toBe(false);
    expect(confirmedGone(1, () => true)).toBe(false);
    // The default probe: this process is running.
    expect(confirmedGone(process.pid)).toBe(false);
  });
});

describe.runIf(terminalSkip === undefined)("startPtyHost", () => {
  it("runs the host, the terminal's program and node-pty's own children in the caller's environment and folder", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "hkn-pty-host-"));
    made.push(scratch);
    const project = join(scratch, "project");
    mkdirSync(project);
    const log = join(scratch, "processes.jsonl");
    const forksLog = join(scratch, "forks.jsonl");
    const probe = join(scratch, "probe.cjs");
    // Every process records itself; each also records the options of every
    // fork it makes, as they reach Node (after the host's own default, which
    // is installed after this preload and so wraps this recorder).
    writeFileSync(
      probe,
      `require("node:fs").appendFileSync(${JSON.stringify(log)}, JSON.stringify({ pid: process.pid, thread: require("node:worker_threads").threadId, script: process.argv[1] ?? null, cwd: process.cwd(), marker: process.env.HKN_PTY_MARKER ?? null, channel: process.env.NODE_CHANNEL_FD ?? null }) + "\\n");\n` +
        `const cp = require("node:child_process"); const fork = cp.fork;\n` +
        `cp.fork = function (modulePath, args, options) { const given = Array.isArray(args) ? options : args; require("node:fs").appendFileSync(${JSON.stringify(forksLog)}, JSON.stringify({ pid: process.pid, modulePath: String(modulePath), windowsHide: given?.windowsHide ?? null }) + "\\n"); return fork.apply(this, arguments); };\n`,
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
      // The host has no console (it runs detached), so the agent node-pty forks
      // from it gets one of its own, a visible window unless the fork is
      // hidden. node-pty asks for nothing; the host's default must reach Node.
      const forks = readFileSync(forksLog, "utf8")
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line))
        .filter((record) => record.pid === host[0].pid && /conpty_console_list_agent/.test(record.modulePath));
      expect(forks, "the host's fork of the console-list agent").toHaveLength(1);
      expect(forks[0].windowsHide, "the agent's fork is hidden").toBe(true);
    }
    // The caller's own folder is not the one they ran in.
    expect(real(process.cwd())).not.toBe(real(project));
  }, 60_000);

  it("runs the terminal's program in programCwd when the caller names one, and the host in cwd", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "hkn-pty-program-cwd-"));
    made.push(scratch);
    const host = join(scratch, "host");
    const project = join(scratch, "project");
    mkdirSync(host);
    mkdirSync(project);
    const log = join(scratch, "processes.jsonl");
    const probe = join(scratch, "probe.cjs");
    writeFileSync(
      probe,
      `require("node:fs").appendFileSync(${JSON.stringify(log)}, JSON.stringify({ pid: process.pid, script: process.argv[1] ?? null, cwd: process.cwd() }) + "\\n");\n`,
    );
    const term = startPtyHost(
      process.execPath,
      ["-e", "process.stdout.write('hkn-pty-ready'); setInterval(() => {}, 1000)"],
      {
        env: { ...process.env, NODE_OPTIONS: `--require=${probe}` },
        cwd: host,
        programCwd: project,
      },
    );
    started.push(term.hostPid);
    let screen = "";
    term.onData((data) => (screen += data));
    const exited = new Promise((resolve) => term.onExit(resolve));
    await until(() => screen.includes("hkn-pty-ready"), 20_000, "the terminal's program");
    term.kill();
    await settles(exited, 20_000);
    const seen = readFileSync(log, "utf8")
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line));
    const real = (path) => realpathSync.native(path).toLowerCase();
    const hosts = seen.filter((record) => /pty-host\.mjs$/.test(record.script ?? ""));
    expect(hosts.map((record) => real(record.cwd))).toEqual([real(host)]);
    const program = seen.filter((record) => record.pid !== hosts[0].pid && record.script === null);
    expect(program.map((record) => real(record.cwd))).toEqual([real(project)]);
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
    // The observed exit is the proof the program ended, whatever its code.
    // Probing its pid now could meet a reused one (Windows reuses pids under a
    // loaded parallel suite), and cleanup must never kill that.
    retire(term.pid);
    expect(exit.exitCode).toBe(0);
    await until(() => !alive(term.hostPid), 5_000, "the host to end");
    retire(term.hostPid);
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
  // `finally`, whatever `check` throws. With `privateEnv`, the host is started
  // with a private environment, so it asks the caller before it starts
  // anything; `when` "asked" has the caller exit from that request, before
  // startPtyHost can answer it; "silent" has the caller stay connected and
  // never answer, and report how the host ended. With `busy`, the preload keeps a timer pending
  // in the host: a host with no terminal and a closed channel otherwise exits
  // as soon as its event loop is empty, which would hide a wait that does not
  // end itself. With `holdExit`, the preload makes the host's process.exit
  // record "exit held" and return, so the host does not end itself.
  const orphan = async (when, check, { hold = false, privateEnv = false, busy = false, holdExit = false } = {}) => {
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
// A pending handle in the host for its whole life, so the host ends only by
// ending itself, never because its event loop ran out of work.
if (${JSON.stringify(busy)} && isMainThread && /pty-host\\.mjs$/.test(script ?? "")) setInterval(() => {}, 1000);
// The host never ends itself: its exit closes the pseudo-terminal, which stops
// the program too, so a test of the host's own kill must take that away.
if (${JSON.stringify(holdExit)} && isMainThread && /pty-host\\.mjs$/.test(script ?? "")) process.exit = () => record("exit held");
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
  // Added before startPtyHost's own listener, so an exit here comes first.
  host.on("message", (message) => {
    if (message?.type === "ready") say({ host: host.pid, program: message.pid });
    else if (message?.type === "private-env-request" && ${JSON.stringify(when)} === "asked") say({ host: host.pid, asked: true });
  });
  if (${JSON.stringify(when)} === "silent") {
    // Connected but silent: startPtyHost's own message listener is never
    // added, so the request goes unanswered; this caller stays until the host ends.
    let askedAt;
    const errors = [];
    host.on("message", (message) => {
      if (message?.type === "private-env-request") askedAt = Date.now();
      else if (message?.type === "error") errors.push(message.message);
    });
    host.on("exit", (code) => say({ host: host.pid, asked: askedAt !== undefined, waited: Date.now() - askedAt, code, errors }));
    const on = host.on.bind(host);
    host.on = (event, listener) => (event === "message" ? host : on(event, listener));
  }
  return host;
};
const env = { ...process.env, HKN_PTY_SECRET: "hkn-secret-value", NODE_OPTIONS: ${JSON.stringify(`--import=${pathToFileURL(probe).href}`)} };
delete env.HKN_PRIVATE;
const privateEnv = ${JSON.stringify(privateEnv)} ? { privateEnv: { HKN_PRIVATE: "hkn-private-value" } } : {};
const term = startPtyHost(process.execPath, ${JSON.stringify(LONG)}, { env, ...privateEnv, cwd: ${JSON.stringify(scratch)}, startProcess });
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
      expect(readFileSync(stderr, "utf8")).not.toContain("hkn-private-value");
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

  it("stops the terminal's program itself when the caller dies, while the host still runs", async () => {
    // Follow-up from PR #376: with the kill in the host's `disconnect`
    // handling removed, no test failed. The host's own exit, 250 ms later,
    // closes the pseudo-terminal, and that stops the program as well. With
    // that exit held back here, only the host's kill can stop the program:
    // a pending timer keeps the host running, and process.exit returns.
    // Without the kill, the program runs on beside the live host.
    await orphan(
      "ready",
      async ({ pids }) => {
        await until(() => !alive(pids.program), 30_000, "the terminal's program to be stopped by the host's kill");
        // The program was stopped while the host still ran, not by its end.
        expect(alive(pids.host), "the host, kept running by the preload").toBe(true);
      },
      { holdExit: true, busy: true },
    );
  }, 90_000);

  it.runIf(process.platform === "win32" && killListsConsoleByProgramPid())(
    "does not kill a terminal whose program has exited but is not yet reported, nor a reused pid after (ConPTY)",
    async () => {
      // On Windows (ConPTY) node-pty reports a program's exit only once the
      // console has been quiet for 1 s. A kill in that time forked node-pty's
      // console-list agent for a pid that had gone, which printed
      // "AttachConsole failed", and killed that pid by number 5 s later. Here
      // a child of the program keeps writing to the console, so the exit
      // stays unreported. The child must still end with the host.
      //
      // A preload, in every Node process the environment reaches, records
      // the agent's fork. In the host it also records when the kill message
      // arrives and when the exit is reported, which shows whether the kill
      // was handled before the host knew of the exit, and so whether the
      // host's check was reached at all. It also stands in for a reused pid:
      // once a probe of a pid has failed with ESRCH, later probes of that pid
      // say it is running. The caller's kill is a kill message and then a
      // disconnect, two chances to kill: only the first may probe.
      const attempt = async () => {
        const scratch = mkdtempSync(join(tmpdir(), "hkn-pty-exited-"));
        made.push(scratch);
        const log = join(scratch, "events.jsonl");
        const ready = join(scratch, "writer-ready");
        const probe = join(scratch, "probe.cjs");
        writeFileSync(
          probe,
          `const fs = require("node:fs");
const record = (event) => fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ pid: process.pid, event }) + "\\n");
const cp = require("node:child_process");
const fork = cp.fork;
cp.fork = function (modulePath) {
  record("fork " + String(modulePath));
  // A console-list agent here is a failure already recorded. It is not
  // started: node-pty gets an agent that lists nothing, so it kills no
  // process by number, as it would 5 s after a real agent failed or was
  // stopped (lib/windowsPtyAgent.js, _getConsoleProcessList).
  if (/conpty_console_list_agent/.test(String(modulePath))) {
    const agent = new (require("node:events").EventEmitter)();
    agent.kill = () => true;
    process.nextTick(() => agent.emit("message", { consoleProcessList: [] }));
    return agent;
  }
  return fork.apply(this, arguments);
};
if (require("node:worker_threads").isMainThread && /pty-host\\.mjs$/.test(process.argv[1] ?? "")) {
  process.on("message", (message) => {
    if (message?.type === "kill") record("kill received");
  });
  const send = process.send;
  if (typeof send === "function")
    process.send = function (message, ...rest) {
      if (message?.type === "exit") record("exit reported");
      return send.call(this, message, ...rest);
    };
  const kill = process.kill;
  let gone;
  process.kill = function (pid, signal) {
    if (signal === 0 && pid === gone) {
      record("probe after gone");
      return true;
    }
    try {
      return kill.call(process, pid, signal);
    } catch (error) {
      if (signal === 0 && error?.code === "ESRCH") {
        gone = pid;
        record("probe gone");
      }
      throw error;
    }
  };
}
`,
        );
        // The child is started through cmd's `start /b`, sharing the console. A
        // child Node starts directly is put in Node's kill-on-close job and ends
        // with the program; cmd's child leaves that job (silent breakaway). The
        // program exits only once the child says it is writing.
        const child = join(scratch, "child.cjs");
        writeFileSync(
          child,
          `process.stdout.write("hkn-child " + process.pid + " ");
let signalled = false;
setInterval(() => {
  process.stdout.write(".");
  if (!signalled) (signalled = true), require("node:fs").writeFileSync(${JSON.stringify(ready)}, "");
}, 50);
`,
        );
        const program = `require("node:child_process").spawn(process.env.ComSpec || "cmd.exe", ["/d", "/c", "start", "", "/b", process.execPath, ${JSON.stringify(child)}], { stdio: "inherit" }); setInterval(() => { if (require("node:fs").existsSync(${JSON.stringify(ready)})) process.exit(0); }, 20);`;
        const term = startPtyHost(process.execPath, ["-e", program], {
          env: { ...process.env, NODE_OPTIONS: `--require=${probe}` },
          cwd: scratch,
        });
        started.push(term.hostPid);
        let screen = "";
        term.onData((data) => (screen += data));
        // ConPTY can draw the space after the pid as a cursor move.
        await until(() => /hkn-child (\d+)\D/.test(screen), 30_000, "the program's child");
        const childPid = Number(/hkn-child (\d+)\D/.exec(screen)[1]);
        started.push(childPid);
        await until(() => term.pid !== undefined && !alive(term.pid), 30_000, "the program to exit");
        term.kill();
        // Each pid stays registered for cleanup only until it is seen gone: a
        // number Windows reuses afterwards, perhaps during a later attempt, is
        // not this test's to kill.
        await until(() => !alive(term.hostPid), 30_000, "the host to end");
        retire(term.hostPid);
        await until(() => !alive(childPid), 30_000, "the program's child to end with the host");
        retire(childPid);
        const events = readFileSync(log, "utf8")
          .split("\n")
          .filter((line) => line !== "")
          .map((line) => JSON.parse(line));
        const host = events.filter((record) => record.pid === term.hostPid).map((record) => record.event);
        const killAt = host.indexOf("kill received");
        const exitAt = host.indexOf("exit reported");
        // Retried only when the host is seen reporting the exit before any
        // kill arrived: it never had a kill to decide on, so the run shows
        // nothing. A kill message that never arrived, with no exit report, is
        // a failure, not a miss.
        if (exitAt !== -1 && (killAt === -1 || exitAt < killAt)) return { missed: host };
        return { events, host, killAt };
      };
      let result;
      for (let tries = 0; tries < 3 && (result === undefined || result.missed); tries += 1) result = await attempt();
      expect(result.missed, "a run in which the kill reached the host before the exit").toBeUndefined();
      expect(result.killAt, `the kill message reached the host (host events: ${JSON.stringify(result.host)})`).not.toBe(
        -1,
      );
      const agentForks = result.events.filter((record) => /conpty_console_list_agent/.test(record.event));
      expect(agentForks, "console-list agent forks").toEqual([]);
      // The check was reached, found the program gone, and was not repeated.
      expect(result.host.filter((event) => /^probe/.test(event))).toEqual(["probe gone"]);
    },
    180_000,
  );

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

  it("starts no terminal, and ends the host, when the caller dies during the private-environment handshake", async () => {
    // The host has asked for the private environment and waits for it; the
    // caller dies before answering. The wait must end with the caller (the
    // host's `disconnect` handling ends it, 250 ms with nothing to kill), and
    // nothing may start without the values.
    await orphan(
      "asked",
      async ({ pids, programs }) => {
        expect(pids.asked).toBe(true);
        await until(() => !alive(pids.host), 15_000, "the host to end");
        expect(programs()).toEqual([]);
      },
      { privateEnv: true, busy: true },
    );
  }, 60_000);

  it("starts no terminal, and ends the host, when a connected caller never answers the private-environment request", async () => {
    // The host's wait is bounded (PRIVATE_ENV_WAIT_MS, 10 s, in pty-host.mjs):
    // it refuses, closes the channel and ends, rather than waiting forever on
    // a caller that is still there. The margin covers the 250 ms end timer
    // and a loaded machine.
    await orphan(
      "silent",
      async ({ pids, programs }) => {
        expect(pids.asked).toBe(true);
        expect(pids.waited).toBeLessThan(10_000 + 5_000);
        expect(pids.code).toBe(1);
        expect(pids.errors).toEqual([expect.stringMatching(/^no private environment within 10000 ms of asking/)]);
        expect(alive(pids.host)).toBe(false);
        expect(programs()).toEqual([]);
      },
      { privateEnv: true },
    );
  }, 60_000);

  it("starts no terminal, and ends the host, when the caller died before a private-environment host loaded", async () => {
    // The handshake sits behind the host's `process.connected` guard: ahead of
    // it, the host would ask a caller already gone and wait for an answer, with
    // no `disconnect` left to end that wait.
    await orphan(
      "start",
      async ({ pids, programs, records }) => {
        await until(() => !alive(pids.host), 15_000, "the host to end");
        expect(records().map((record) => record.event)).toContain("caller gone before the host's module");
        expect(programs()).toEqual([]);
      },
      { hold: true, privateEnv: true, busy: true },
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
    for (const programCwd of ["", 1, null])
      expect(() => startPtyHost("x", [], { env: {}, cwd: tmpdir(), programCwd })).toThrow(
        "programCwd, when given, must name a folder",
      );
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

// The private environment's handshake, against a stand-in host process: no
// process starts. Its send behaves as a ChildProcess's does: a refused send
// goes to the callback when one is given, and otherwise becomes an `error`
// event, which with no listener is an uncaught exception.
describe("startPtyHost's private-environment handshake", () => {
  const SECRET = "hkn-private-value-handshake";
  const closed = () => Object.assign(new Error("Channel closed"), { code: "ERR_IPC_CHANNEL_CLOSED" });
  const standInHost = ({ refuse = "none" } = {}) => {
    const child = new EventEmitter();
    child.connected = true;
    child.pid = 4242;
    child.sent = [];
    child.unref = () => {};
    child.disconnect = () => (child.connected = false);
    child.send = (message, callback) => {
      if (refuse === "throw") throw closed();
      if (refuse === "callback" || !child.connected) {
        if (callback) process.nextTick(() => callback(closed()));
        else process.nextTick(() => child.emit("error", closed()));
        return false;
      }
      child.sent.push(message);
      if (callback) process.nextTick(() => callback(null));
      return true;
    };
    return child;
  };
  const start = (child, errors, privateEnv = { HKN_PRIVATE: SECRET }) =>
    startPtyHost("program", [], {
      env: { PATH: "x" },
      cwd: tmpdir(),
      module: "stand-in-node-pty",
      startProcess: () => child,
      onError: (message) => errors.push(message),
      // null: a host started without a private environment.
      ...(privateEnv === null ? {} : { privateEnv }),
    });
  const delivered = (child) => child.sent.filter((message) => message?.type === "private-env");
  const settle = () => new Promise((resolve) => setImmediate(resolve));

  it("sends the values once, however often the host asks, and reports the repeat without them", async () => {
    const child = standInHost();
    const errors = [];
    start(child, errors);
    child.emit("message", { type: "private-env-request" });
    child.emit("message", { type: "private-env-request" });
    await settle();
    expect(delivered(child)).toEqual([{ type: "private-env", env: { HKN_PRIVATE: SECRET } }]);
    expect(errors).toEqual(["pty host: asked for the private environment again; nothing sent"]);
  });

  it("sends nothing to a host that never asks, and keeps the values until it does", async () => {
    const child = standInHost();
    const errors = [];
    const term = start(child, errors);
    child.emit("message", { type: "ready", pid: 7 });
    await settle();
    expect(delivered(child)).toEqual([]);
    expect(term.privateEnvHeld).toBe(true);
    expect(errors).toEqual([]);
  });

  it("drops its copy of the values once they are delivered", async () => {
    const child = standInHost();
    const term = start(child, []);
    expect(term.privateEnvHeld).toBe(true);
    child.emit("message", { type: "private-env-request" });
    expect(term.privateEnvHeld).toBe(false);
    await settle();
    expect(delivered(child)).toHaveLength(1);
  });

  // Review finding: a host gone before it asked left the pending answer, and
  // so the returned handle, holding the values for as long as the handle lived.
  it.each(["disconnect", "exit", "error"])(
    "drops the values, sending nothing, when the host's %s comes before its request",
    async (event) => {
      const child = standInHost();
      const errors = [];
      const term = start(child, errors);
      expect(term.privateEnvHeld).toBe(true);
      if (event === "error") child.emit("error", closed());
      else if (event === "exit") child.emit("exit", 1, null);
      else {
        child.connected = false;
        child.emit("disconnect");
      }
      expect(term.privateEnvHeld).toBe(false);
      child.emit("message", { type: "private-env-request" });
      await settle();
      expect(delivered(child)).toEqual([]);
      expect(errors.join("\n").includes(SECRET)).toBe(false);
      expect(errors.at(-1)).toBe("pty host: asked for the private environment after it had gone; nothing sent");
      // The handshake's own listeners are off again: the host is back to what
      // a host started without a private environment carries.
      expect(listenerCounts(child)).toEqual(baseline());
    },
  );

  // Counted against a host started without privateEnv, not against zero, so
  // listeners startPtyHost keeps for every caller don't count.
  const LISTENED = ["error", "exit", "disconnect", "message"];
  const listenerCounts = (child) => Object.fromEntries(LISTENED.map((name) => [name, child.listenerCount(name)]));
  const baseline = () => {
    const plain = standInHost();
    start(plain, [], null);
    return listenerCounts(plain);
  };

  it("adds listeners of its own while the values wait, and leaves none once they are sent", async () => {
    const expected = baseline();
    const child = standInHost();
    start(child, []);
    // While pending, the handshake's own listeners are on (so this test sees them come off).
    expect(listenerCounts(child)).not.toEqual(expected);
    child.emit("message", { type: "private-env-request" });
    await settle();
    expect(delivered(child)).toHaveLength(1);
    expect(listenerCounts(child)).toEqual(expected);
  });

  it.each(["closed before the send", "callback", "throw"])(
    "reports a host gone between the request and the send (%s), without the values and without an uncaught error",
    async (how) => {
      const child = standInHost({ refuse: how === "closed before the send" ? "none" : how });
      const errors = [];
      const term = start(child, errors);
      if (how === "closed before the send") child.connected = false;
      expect(() => child.emit("message", { type: "private-env-request" })).not.toThrow();
      await settle();
      expect(delivered(child)).toEqual([]);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain("the private environment was not delivered");
      expect(errors.join("\n").includes(SECRET)).toBe(false);
      expect(term.privateEnvHeld).toBe(false);
    },
  );
});

// privateEnv: a value only the terminal's program may hold, such as a
// credential. It must never be in the host's environment, in anything else the
// host or node-pty starts (on Windows, the console-list agent forked on kill),
// or in any line the host or its caller writes, NODE_DEBUG included.
describe.runIf(terminalSkip === undefined)("startPtyHost with a private environment", () => {
  const SECRET = "hkn-private-value-7f3a91";

  /** A preload that records, per Node process, whether any environment value or argument holds SECRET. */
  const recorder = (scratch) => {
    const log = join(scratch, "processes.jsonl");
    const preload = join(scratch, "record.cjs");
    writeFileSync(
      preload,
      `const s = ${JSON.stringify(SECRET)}; require("node:fs").appendFileSync(${JSON.stringify(log)}, JSON.stringify({ pid: process.pid, script: process.argv[1] ?? null, held: Object.values(process.env).some((v) => String(v).includes(s)) || process.argv.some((a) => a.includes(s)) || process.execArgv.some((a) => a.includes(s)) }) + "\\n");\n`,
    );
    const read = () =>
      existsSync(log)
        ? readFileSync(log, "utf8")
            .split("\n")
            .filter((line) => line !== "")
            .map((line) => JSON.parse(line))
        : [];
    return { preload, read };
  };
  // The terminal's program: says whether it got a value, then waits. Its code
  // does not hold the value, which would put it on the host's command line;
  // the recorder checks the value itself.
  const PROGRAM = [
    "-e",
    "process.stdout.write(process.env.HKN_PRIVATE ? 'hkn-got-private' : 'hkn-no-private'); setInterval(() => {}, 1000)",
  ];

  it("gives the value to the terminal's program alone", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "hkn-pty-private-"));
    made.push(scratch);
    const { preload, read } = recorder(scratch);
    const env = { ...process.env, NODE_OPTIONS: `--require=${preload}` };
    delete env.HKN_PRIVATE;
    const term = startPtyHost(process.execPath, PROGRAM, { env, privateEnv: { HKN_PRIVATE: SECRET }, cwd: scratch });
    started.push(term.hostPid);
    let screen = "";
    term.onData((data) => (screen += data));
    let exit;
    term.onExit((value) => (exit = value));
    await until(() => /hkn-(got|no)-private/.test(screen), 20_000, "the terminal's program");
    expect(screen).toContain("hkn-got-private");
    started.push(term.pid);
    term.kill();
    await until(() => exit !== undefined, 20_000, "the terminal to exit");
    if (process.platform === "win32") {
      await until(
        () => read().some((record) => /conpty_console_list_agent/.test(record.script ?? "")),
        20_000,
        "the agent",
      );
    }
    const seen = read();
    const host = seen.filter((record) => /pty-host\.mjs$/.test(record.script ?? ""));
    expect(host, "the host").toHaveLength(1);
    const program = seen.filter((record) => record.pid !== host[0].pid && record.script === null);
    expect(program, "the terminal's program").toHaveLength(1);
    expect(program[0].held, "the terminal's program").toBe(true);
    // Everything else: the host, its threads, and on Windows the agent.
    for (const record of seen.filter((record) => record !== program[0])) {
      expect(record.held, record.script ?? `thread of ${record.pid}`).toBe(false);
    }
  }, 60_000);

  it("writes the value in no line from the caller or the host, under NODE_DEBUG=child_process", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "hkn-pty-private-debug-"));
    made.push(scratch);
    const caller = join(scratch, "caller.mjs");
    // A caller with child-process debug logging on, in itself and in the host,
    // that starts the program, waits for it, kills it and exits.
    writeFileSync(
      caller,
      `const { startPtyHost } = await import(${JSON.stringify(new URL("./pty-process.mjs", import.meta.url).href)});
const env = { ...process.env };
delete env.HKN_PRIVATE;
const term = startPtyHost(process.execPath, ${JSON.stringify(PROGRAM)}, { env, privateEnv: { HKN_PRIVATE: ${JSON.stringify(SECRET)} }, cwd: ${JSON.stringify(scratch)} });
// Keeps this caller alive until the program has exited.
setInterval(() => {}, 1000);
let screen = "";
term.onData((data) => { screen += data; if (/hkn-(got|no)-private/.test(screen)) term.kill(); });
term.onExit(() => { console.log(screen.includes("hkn-got-private") ? "program-had-it" : "program-lacked-it"); setTimeout(() => process.exit(0), 7000); });
`,
    );
    const { spawnSync } = await import("node:child_process");
    const env = { ...process.env, NODE_DEBUG: "child_process" };
    delete env.HKN_PRIVATE;
    const result = spawnSync(process.execPath, [caller], { encoding: "utf8", timeout: 45_000, env, cwd: scratch });
    // Booleans only: the debug log holds the whole environment, which a failed
    // string assertion would print.
    expect(result.stdout.includes("program-had-it"), "the program got the value").toBe(true);
    expect(result.stdout.includes(SECRET), "the value in the caller's stdout").toBe(false);
    expect(result.stderr.includes(SECRET), "the value in stderr (caller and host, NODE_DEBUG on)").toBe(false);
  }, 60_000);

  it("refuses a private name the host's environment also sets, and a non-string value", () => {
    expect(() =>
      startPtyHost("x", [], { env: { HKN_PRIVATE: "a" }, privateEnv: { HKN_PRIVATE: "b" }, cwd: tmpdir() }),
    ).toThrow("privateEnv names HKN_PRIVATE, which the host's environment also sets");
    expect(() => startPtyHost("x", [], { env: {}, privateEnv: { HKN_PRIVATE: 1 }, cwd: tmpdir() })).toThrow(
      "privateEnv must map names to string values",
    );
  });
});
