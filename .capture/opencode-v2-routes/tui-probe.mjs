// README, "What the TUI shows". The real TUI under a pseudo-terminal: type one
// prompt, then watch the screen for the scenario's markers while the probe
// plugin acts (a form, or a forced approval). The transcript is kept as
// terminal.txt and, without escape sequences, terminal-plain.txt.
//
// The terminal is opened by the repository's shared PTY host
// (scripts/pty-process.mjs startPtyHost, scripts/pty-host.mjs), never in this
// process: node-pty starts the Windows console host, and on kill its
// console-list helper, from the process that owns the terminal, with that
// process's environment and working folder. The host runs with the drive's
// checked launch environment in the project, so neither sees the drive's own.
// It refuses on macOS when node-pty's spawn-helper cannot run, and says how to
// repair it (docs/testing.md, "node-pty on macOS"), and it ends by itself after
// the TUI exits, after a kill, and when the drive dies (docs/testing.md, "The
// shared PTY host").
import { writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { launchHarness } from "../../scripts/harness-launch.mjs";
import { startPtyHost } from "../../scripts/pty-process.mjs";

// `write(name, data)` writes a transcript into `root`; a drive that guards its
// run's files passes its own writer.
export async function driveTui({
  executable,
  root,
  project,
  env,
  args,
  prompt,
  markers,
  keys = [],
  write = (name, data) => writeFile(join(root, name), data),
}) {
  const load = createRequire(new URL("../../packages/cli/package.json", import.meta.url));
  // The screen as a terminal would show it: the TUI draws with cursor moves,
  // so its stream read as text is not what the user sees.
  const { Terminal } = load("@xterm/headless");
  const terminal = new Terminal({ cols: 140, rows: 40, allowProposedApi: true });
  let transcript = "";
  const errors = [];
  // Decided immediately before the start: a real harness as given; a
  // registered test stand-in, still the file registered, with its prefix
  // (scripts/harness-launch.mjs, launchHarness).
  const tui = launchHarness(executable, args);
  const child = startPtyHost(tui.command, tui.args, {
    env,
    cwd: project,
    cols: 140,
    rows: 40,
    onError: (message) => errors.push(message),
  });
  let exit;
  const exited = new Promise((resolve) =>
    child.onExit((value) => {
      exit = value;
      resolve(value);
    }),
  );
  child.onData((chunk) => {
    transcript += chunk;
    terminal.write(chunk);
  });
  const screen = async () => {
    await new Promise((resolve) => terminal.write("", resolve));
    const buffer = terminal.buffer.active;
    return Array.from({ length: terminal.rows }, (_, row) => buffer.getLine(buffer.viewportY + row)?.translateToString(true) ?? "")
      .join("\n");
  };
  const plain = () => transcript.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\x1b\][^\x07]*\x07/g, "");
  const outcome = { typed: false, shown: {}, startedAt: Date.now(), screens: [] };
  try {
    for (let i = 0; i < 200 && exit === undefined && plain().length < 200; i++) await delay(100);
    if (exit !== undefined && transcript === "") throw new Error(`the terminal did not start: ${errors.join("; ") || `exit ${exit.exitCode}`}`);
    outcome.pid = child.pid;
    outcome.hostPid = child.hostPid;
    await delay(3000);
    child.write(prompt);
    await delay(500);
    child.write("\r");
    outcome.typed = true;
    // The first marker is the one the scenario waits for; the others are
    // looked for in the same window.
    for (let i = 0; i < 300 && exit === undefined; i++) {
      if ((await screen()).includes(markers[0])) break;
      await delay(100);
    }
    await delay(1500);
    const shown = await screen();
    for (const marker of markers) outcome.shown[marker] = shown.includes(marker);
    outcome.screens.push(shown);
    // Then each key in turn (to answer what is on screen), with a snapshot after.
    for (const key of keys) {
      child.write(key);
      await delay(2500);
      outcome.screens.push(await screen());
    }
    outcome.elapsedMs = Date.now() - outcome.startedAt;
    outcome.exitedEarly = exit !== undefined;
    await write("terminal.txt", transcript);
    await write("terminal-plain.txt", plain());
    child.write("\x03");
    await Promise.race([exited, delay(3000)]);
  } finally {
    if (exit === undefined) child.kill();
    await Promise.race([exited, delay(5000)]);
  }
  return outcome;
}
