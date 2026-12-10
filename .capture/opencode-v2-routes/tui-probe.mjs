// README, "What the TUI shows". The real TUI under a pseudo-terminal: type one
// prompt, then watch the screen for the scenario's markers while the probe
// plugin acts (a form, or a forced approval). The transcript is kept as
// terminal.txt and, without escape sequences, terminal-plain.txt.
//
// The terminal is opened by the capture runners' shared PTY host
// (.capture/pi/pty-host.mjs, started by startPty), never in this process:
// node-pty starts the Windows console host, and on kill its console-list
// helper, from the process that owns the terminal, with that process's
// environment and working folder. The host runs with the drive's checked
// environment in `hostCwd`, a scratch folder, so neither sees the drive's
// own. The host refuses on macOS when node-pty's spawn-helper cannot run, and
// says how to repair it (.capture/pi/pty-helper.mjs; docs/testing.md, "node-pty
// on macOS"). It ends by itself after the TUI exits, after a kill, and when the
// drive dies.
import { writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { startPty } from "../pi/probe-sessions-runner.mjs";

export async function driveTui({ executable, root, project, env, hostCwd, args, prompt, markers, keys = [] }) {
  if (typeof hostCwd !== "string" || hostCwd === "") throw new Error("the PTY host needs a scratch working folder");
  const load = createRequire(new URL("../../packages/cli/package.json", import.meta.url));
  // The screen as a terminal would show it: the TUI draws with cursor moves,
  // so its stream read as text is not what the user sees.
  const { Terminal } = load("@xterm/headless");
  const terminal = new Terminal({ cols: 140, rows: 40, allowProposedApi: true });
  let transcript = "",
    exited = false;
  const child = startPty(executable, args, {
    cwd: project,
    env,
    hostCwd,
    cols: 140,
    rows: 40,
    onData: (chunk) => {
      transcript += chunk;
      terminal.write(chunk);
    },
  });
  const hostGone = new Promise((resolve) => {
    if (child.host.exitCode !== null) resolve();
    else child.host.once("exit", resolve);
  });
  child.exited.then(() => (exited = true));
  const write = (data) => {
    if (child.host.connected) child.write(data);
  };
  const screen = async () => {
    await new Promise((resolve) => terminal.write("", resolve));
    const buffer = terminal.buffer.active;
    return Array.from({ length: terminal.rows }, (_, row) => buffer.getLine(buffer.viewportY + row)?.translateToString(true) ?? "")
      .join("\n");
  };
  const plain = () => transcript.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\x1b\][^\x07]*\x07/g, "");
  const outcome = { typed: false, shown: {}, startedAt: Date.now(), screens: [] };
  try {
    const ready = await child.ready;
    outcome.pid = ready.pid;
    outcome.hostCwd = ready.hostCwd;
    for (let i = 0; i < 200 && !exited && plain().length < 200; i++) await delay(100);
    await delay(3000);
    write(prompt);
    await delay(500);
    write("\r");
    outcome.typed = true;
    // The first marker is the one the scenario waits for; the others are
    // looked for in the same window.
    for (let i = 0; i < 300 && !exited; i++) {
      if ((await screen()).includes(markers[0])) break;
      await delay(100);
    }
    await delay(1500);
    const shown = await screen();
    for (const marker of markers) outcome.shown[marker] = shown.includes(marker);
    outcome.screens.push(shown);
    // Then each key in turn (to answer what is on screen), with a snapshot after.
    for (const key of keys) {
      write(key);
      await delay(2500);
      outcome.screens.push(await screen());
    }
    outcome.elapsedMs = Date.now() - outcome.startedAt;
    outcome.exitedEarly = exited;
    await writeFile(join(root, "terminal.txt"), transcript);
    await writeFile(join(root, "terminal-plain.txt"), plain());
    write("\x03");
    await Promise.race([child.exited, delay(3000)]);
  } finally {
    if (!exited) child.kill();
    await Promise.race([hostGone, delay(5000)]);
  }
  return outcome;
}
