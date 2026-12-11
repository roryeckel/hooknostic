// .capture/opencode-v2-routes/tui-probe.mjs opens its terminal through the
// repository's shared PTY host (scripts/pty-process.mjs startPtyHost), never
// in the drive's own process, with the environment and folder it is handed.
// A real terminal, and Node standing in for the TUI: no harness runs. The
// host's own lifetime (natural exit, a kill, the caller dying) is
// scripts/pty-process.test.mjs's.
import { chmodSync, copyFileSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { afterAll, describe, expect, it } from "vitest";

import { driveTui } from "../.capture/opencode-v2-routes/tui-probe.mjs";
import { checkHarnessLaunch } from "./harness-launch.mjs";
import { spawnHelperCheck } from "./pty-helper.mjs";
import { registerStandIn, standInTemp } from "./stand-in-run.mjs";

// Only on macOS can node-pty fail to open a terminal here: its 1.1.0
// spawn-helper ships without execute permission (docs/testing.md, "node-pty
// on macOS"). Then these tests skip with the reason.
const ptyUnavailable = spawnHelperCheck();
if (ptyUnavailable !== undefined) console.warn(`Skipping the TUI probe's PTY test: ${ptyUnavailable}`);

// In the live stand-in run, where a registered stand-in may start under the
// test runner (scripts/harness-launch.mjs).
const scratch = standInTemp("hkn-v2-tui-");
afterAll(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 5 }));

/** Whether `pid` has ended within `ms`. */
async function gone(pid, ms = 15_000) {
  for (const start = Date.now(); Date.now() - start < ms; await delay(100)) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
  }
  return false;
}

/** A Node stand-in for the TUI: records what it was started with, shows a screen, answers keys. */
const STAND_IN = `
const fs = require("node:fs");
fs.writeFileSync(process.argv[2], JSON.stringify({ ppid: process.ppid, cwd: process.cwd(), env: process.env }));
process.stdout.write("stand-in TUI ".repeat(30) + "\\r\\nREADY-MARKER\\r\\n");
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.on("data", (data) => {
  const text = String(data);
  if (text.includes("\\x1b")) process.stdout.write("ESCAPE-SEEN\\r\\n");
  if (text.includes("\\x03")) process.exit(0);
});
`;

describe.skipIf(ptyUnavailable !== undefined)("the TUI probe's terminal", () => {
  it("is opened by the shared host in the project, with the environment it is handed", async () => {
    const root = join(scratch, "probe");
    const project = join(root, "project");
    mkdirSync(project, { recursive: true });
    const script = join(root, "stand-in.cjs");
    const record = join(root, "stand-in.json");
    writeFileSync(script, STAND_IN);
    // What the drive would hand it: here, the PATH and system names, a marker,
    // and nothing else of this process's environment.
    const keep = /^(PATH|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|TEMP|TMP)$/i;
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => keep.test(name)));
    env.HKN_TUI_CASE = "case";
    process.env.HKN_TUI_RUNNER_ONLY = "runner";
    // The TUI's executable, as a drive hands it: a file the launch check
    // approved (here a registered copy of Node), which the probe starts as
    // launchHarness returns it.
    const tui = join(root, process.platform === "win32" ? "opencode.exe" : "opencode");
    copyFileSync(process.execPath, tui);
    chmodSync(tui, 0o755);
    registerStandIn(tui);
    const executable = checkHarnessLaunch("opencode", tui);
    try {
      const outcome = await driveTui({
        executable,
        root,
        project,
        env,
        args: [script, record],
        prompt: "hello",
        markers: ["READY-MARKER"],
        keys: ["\x1b"],
      });
      const seen = JSON.parse(readFileSync(record, "utf8"));
      expect(seen.ppid, "the terminal's process is the host's child, not the runner's").not.toBe(process.pid);
      expect(seen.ppid).toBe(outcome.hostPid);
      expect(realpathSync.native(seen.cwd)).toBe(realpathSync.native(project));
      expect(seen.env.HKN_TUI_CASE).toBe("case");
      expect(Object.keys(seen.env).some((name) => name.toUpperCase() === "HKN_TUI_RUNNER_ONLY")).toBe(false);
      expect(outcome.shown["READY-MARKER"]).toBe(true);
      expect(outcome.screens.at(-1)).toContain("ESCAPE-SEEN");
      // The host ends by itself, after node-pty's cleanup (scripts/pty-host.mjs),
      // before the folder it runs in is removed.
      expect(await gone(outcome.hostPid), "the host ended").toBe(true);
    } finally {
      delete process.env.HKN_TUI_RUNNER_ONLY;
    }
  }, 60_000);
});
