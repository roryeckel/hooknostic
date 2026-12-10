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

import { afterEach, describe, expect, it } from "vitest";

import { startPtyHost } from "./pty-process.mjs";

const loads = (() => {
  try {
    createRequire(new URL("../packages/cli/package.json", import.meta.url))("node-pty");
    return true;
  } catch {
    return false;
  }
})();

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

const until = async (condition, ms, what) => {
  const end = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await delay(50);
  }
};

describe.runIf(loads)("startPtyHost", () => {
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
  const settles = (promise, ms) =>
    Promise.race([promise, delay(ms).then(() => Promise.reject(new Error(`no exit within ${ms} ms`)))]);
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

  it("ends the host when the terminal's program cannot start", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "hkn-pty-missing-"));
    made.push(scratch);
    const term = startPtyHost(join(scratch, "no-such-program.exe"), [], { env: process.env, cwd: scratch });
    started.push(term.hostPid);
    await settles(new Promise((resolve) => term.onExit(resolve)), 20_000);
    await until(() => !alive(term.hostPid), 10_000, "the host to end");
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
