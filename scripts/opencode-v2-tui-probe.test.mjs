// .capture/opencode-v2-routes/tui-probe.mjs opens its terminal through the
// capture runners' shared PTY host (.capture/pi/pty-host.mjs), in a separate
// process with the drive's checked environment and a scratch working folder,
// and that host ends by itself. A real terminal, and Node standing in for the
// TUI: no harness runs.
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

import { driveTui } from "../.capture/opencode-v2-routes/tui-probe.mjs";
import { startPty } from "../.capture/pi/probe-sessions-runner.mjs";
import { spawnHelperCheck } from "../.capture/pi/pty-helper.mjs";

// Only on macOS can node-pty fail to open a terminal here: its 1.1.0
// spawn-helper ships without execute permission (docs/testing.md, "node-pty
// on macOS"). Then these tests skip with the reason.
const ptyUnavailable = spawnHelperCheck();
if (ptyUnavailable !== undefined) console.warn(`Skipping the TUI probe's PTY tests: ${ptyUnavailable}`);

const scratch = mkdtempSync(join(tmpdir(), "hkn-v2-tui-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** Whether a process is still running. */
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
async function gone(pid, ms = 15_000) {
  for (const start = Date.now(); Date.now() - start < ms; await delay(100)) if (!alive(pid)) return true;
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

describe.skipIf(ptyUnavailable !== undefined)("the TUI probe's PTY host", () => {
  it("opens the terminal from a separate host in the scratch folder, with the given environment", async () => {
    const root = join(scratch, "probe");
    const project = join(root, "project");
    const hostCwd = join(root, "pty-host");
    for (const folder of [project, hostCwd]) mkdirSync(folder, { recursive: true });
    const script = join(root, "stand-in.cjs");
    const record = join(root, "stand-in.json");
    writeFileSync(script, STAND_IN);
    // What the drive would hand it: here, the PATH and system names, a marker,
    // and nothing else of this process's environment.
    const keep = /^(PATH|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|TEMP|TMP)$/i;
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => keep.test(name)));
    env.HKN_TUI_CASE = "case";
    process.env.HKN_TUI_RUNNER_ONLY = "runner";
    try {
      const outcome = await driveTui({
        executable: process.execPath,
        root,
        project,
        env,
        hostCwd,
        args: [script, record],
        prompt: "hello",
        markers: ["READY-MARKER"],
        keys: ["\x1b"],
      });
      const seen = JSON.parse(readFileSync(record, "utf8"));
      expect(seen.ppid, "the terminal's process is the host's child, not the runner's").not.toBe(process.pid);
      expect(realpathSync.native(outcome.hostCwd)).toBe(realpathSync.native(hostCwd));
      expect(realpathSync.native(seen.cwd)).toBe(realpathSync.native(project));
      expect(seen.env.HKN_TUI_CASE).toBe("case");
      expect(Object.keys(seen.env).some((name) => name.toUpperCase() === "HKN_TUI_RUNNER_ONLY")).toBe(false);
      expect(outcome.shown["READY-MARKER"]).toBe(true);
      expect(outcome.screens.at(-1)).toContain("ESCAPE-SEEN");
      expect(await gone(seen.ppid), "the host ended").toBe(true);
    } finally {
      delete process.env.HKN_TUI_RUNNER_ONLY;
    }
  }, 60_000);

  const start = (code) =>
    startPty(process.execPath, ["-e", code], { cwd: scratch, env: { ...process.env }, hostCwd: scratch });

  it("ends by itself after the terminal's process exits", async () => {
    const child = start("setTimeout(() => process.exit(0), 300)");
    await child.ready;
    expect(await child.exited).toMatchObject({ exitCode: 0 });
    expect(await gone(child.host.pid)).toBe(true);
  }, 30_000);

  it("ends by itself after a kill, however often it is sent", async () => {
    const child = start("setInterval(() => {}, 1000)");
    const { pid } = await child.ready;
    child.kill();
    child.kill();
    expect(await gone(child.host.pid)).toBe(true);
    expect(await gone(pid)).toBe(true);
  }, 30_000);

  it("ends, with its terminal, when the runner that started it dies", async () => {
    const runner = join(scratch, "runner.mjs");
    const helper = pathToFileURL(fileURLToPath(new URL("../.capture/pi/probe-sessions-runner.mjs", import.meta.url)));
    writeFileSync(
      runner,
      `import { startPty } from ${JSON.stringify(helper.href)};
const child = startPty(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { cwd: ${JSON.stringify(scratch)}, env: { ...process.env }, hostCwd: ${JSON.stringify(scratch)} });
const { pid } = await child.ready;
console.log(JSON.stringify({ host: child.host.pid, pty: pid }));
setInterval(() => {}, 1000);
`,
    );
    const parent = spawn(process.execPath, [runner], { cwd: scratch, stdio: ["ignore", "pipe", "inherit"] });
    let out = "";
    parent.stdout.on("data", (chunk) => (out += chunk));
    for (let i = 0; i < 200 && !out.includes("\n"); i++) await delay(100);
    const { host, pty } = JSON.parse(out);
    parent.kill("SIGKILL");
    expect(await gone(host), "the host ended").toBe(true);
    expect(await gone(pty), "the terminal's process ended").toBe(true);
  }, 60_000);
});
