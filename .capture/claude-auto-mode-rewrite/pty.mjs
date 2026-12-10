// The interactive-session plumbing probe.mjs uses: Claude's TUI under
// node-pty, a headless terminal to read the screen, and a reduced copy of the
// playback lane's first-run walk (the walk
// .capture/claude-hook-surface/permission-context-pty.mjs carries inline).
import { createRequire } from "node:module";
import { join } from "node:path";

import { REPO } from "../claude-hook-surface/common.mjs";

const requireCli = createRequire(join(REPO, "packages/cli/package.json"));
const pty = requireCli("node-pty");
const { Terminal } = requireCli("@xterm/headless");

export const SETTLE_MS = 600;
export const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
const flat = (text) => text.replace(/\s+/g, "");

export function createScreen() {
  const terminal = new Terminal({ cols: 110, rows: 34, allowProposedApi: true });
  return {
    write: (data) => new Promise((resolveWrite) => terminal.write(data, resolveWrite)),
    read: () => {
      const buffer = terminal.buffer.active;
      return Array.from({ length: terminal.rows }, (_, row) => buffer.getLine(buffer.baseY + row)?.translateToString(true) ?? "").join("\n");
    },
    dispose: () => terminal.dispose(),
  };
}

/** Start the TUI; `.cmd` shims go through the command interpreter. */
export function spawnTui(binary, argv, options) {
  const settings = { name: "xterm-256color", cols: 110, rows: 34, ...options };
  return process.platform === "win32" && /\.(?:cmd|bat)$/i.test(binary)
    ? pty.spawn(process.env["ComSpec"] ?? "cmd.exe", ["/d", "/c", binary, ...argv], settings)
    : pty.spawn(binary, argv, settings);
}

function mainPromptVisible(screen) {
  const current = flat(screen).slice(-2500);
  const marker = Math.max(current.lastIndexOf("❯"), current.lastIndexOf(">"));
  if (marker === -1) return false;
  return !/^(?:\d+\.?)?(?:Yes|No|Claudeaccount|AnthropicConsoleaccount|3rd-partyplatform)/.test(current.slice(marker + 1));
}

/** Move the dialog's cursor to the option starting `wanted` (whitespace removed) and confirm it. */
export async function select(term, screen, wanted) {
  const selectedNow = () => {
    const current = flat(screen()).slice(-2500);
    const marker = Math.max(current.lastIndexOf("❯"), current.lastIndexOf(">"));
    return marker !== -1 && current.slice(marker + 1).replace(/^[0-9]*\.?/, "").startsWith(wanted);
  };
  for (let attempt = 0; attempt < 6 && !selectedNow(); attempt += 1) {
    term.write("\u001b[A");
    await sleep(SETTLE_MS);
  }
  if (!selectedNow()) throw new Error(`could not select ${wanted}`);
  term.write("\r");
  await sleep(SETTLE_MS);
}

/** Walk the first-run dialogs until the main prompt shows. */
export async function walk(term, screen, timeoutMs = 60_000) {
  const handled = new Set();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const current = flat(screen());
    const once = (key) => !handled.has(key) && handled.add(key);
    if (!handled.has("theme") && current.includes("Choosethetextstyle") && once("theme")) term.write("\r");
    else if (!handled.has("api-key") && current.includes("DoyouwanttousethisAPIkey") && once("api-key")) await select(term, screen, "Yes");
    else if (current.includes("Selectloginmethod:")) throw new Error("reached login onboarding");
    else if (!handled.has("security") && current.includes("PressEnte") && once("security")) term.write("\r");
    else if (!handled.has("terminal-setup") && current.includes("terminalsetup?") && once("terminal-setup")) term.write("\r");
    else if (!handled.has("trust") && current.includes("Quicksafetycheck") && once("trust")) await select(term, screen, "Yes,Itrustthisfolder");
    else if (mainPromptVisible(screen())) return;
    await sleep(400);
  }
  throw new Error("first-run walk timed out");
}

export async function until(predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(250);
  }
  return false;
}
