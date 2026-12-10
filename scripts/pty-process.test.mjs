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
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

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

  it("refuses to start without an environment or a working folder", () => {
    expect(() => startPtyHost("x", [], { cwd: tmpdir() })).toThrow("the pty host needs an environment");
    expect(() => startPtyHost("x", [], { env: {} })).toThrow("the pty host needs a working folder");
  });
});
