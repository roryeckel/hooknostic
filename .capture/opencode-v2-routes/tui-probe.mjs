// README, "What the TUI shows". The real TUI under a pseudo-terminal: type one
// prompt, then watch the screen for the scenario's markers while the probe
// plugin acts (a form, or a forced approval). The transcript is kept as
// terminal.txt and, without escape sequences, terminal-plain.txt.
import { writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export async function driveTui({ executable, root, project, env, args, prompt, markers, keys = [] }) {
  const load = createRequire(new URL("../../packages/cli/package.json", import.meta.url));
  const { spawn } = load("node-pty");
  // The screen as a terminal would show it: the TUI draws with cursor moves,
  // so its stream read as text is not what the user sees.
  const { Terminal } = load("@xterm/headless");
  const terminal = new Terminal({ cols: 140, rows: 40, allowProposedApi: true });
  const child = spawn(executable, args, { cwd: project, env, cols: 140, rows: 40, name: "xterm-256color" });
  let transcript = "",
    exited = false;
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
  const done = new Promise((resolve) =>
    child.onExit((event) => {
      exited = true;
      resolve(event);
    }),
  );
  const plain = () => transcript.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\x1b\][^\x07]*\x07/g, "");
  const outcome = { typed: false, shown: {}, startedAt: Date.now(), screens: [] };
  try {
    for (let i = 0; i < 200 && !exited && plain().length < 200; i++) await delay(100);
    await delay(3000);
    child.write(prompt);
    await delay(500);
    child.write("\r");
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
      child.write(key);
      await delay(2500);
      outcome.screens.push(await screen());
    }
    outcome.elapsedMs = Date.now() - outcome.startedAt;
    outcome.exitedEarly = exited;
    await writeFile(join(root, "terminal.txt"), transcript);
    await writeFile(join(root, "terminal-plain.txt"), plain());
    child.write("\x03");
    await Promise.race([done, delay(3000)]);
  } finally {
    if (!exited) child.kill();
    await Promise.race([done, delay(5000)]);
  }
  return outcome;
}
