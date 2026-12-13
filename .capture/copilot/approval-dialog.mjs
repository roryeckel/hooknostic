// The logic of interactive-approval-probe.mjs that a test can drive with
// stand-ins: clearing the probe's folder, reading the approval dialog off the
// screen, answering it only once the screen shows the answer is ready, and
// ending Copilot's whole process tree. Every process, file and clock operation
// is passed in; the defaults are the real ones.
import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";

import { toolEnvironment, toolFolder } from "../../scripts/isolated-launch.mjs";

/** The native approval dialog, as 1.0.101 to 1.0.123 title it. */
export const DIALOG = /Hook permission request|Do you want to allow this tool call/i;

const realSleep = (ms) => new Promise((done) => setTimeout(done, ms));

/**
 * Empties the probe's own folder before a run, retrying while Windows still
 * holds it. On 2026-12-12 a 1.0.110 run's startup removal failed with EPERM
 * right after a 1.0.106 run, most likely because that run's Copilot process
 * tree outlived its teardown and still had the folder as its working folder.
 */
export function clearProbeRoot(path, { rm = rmSync } = {}) {
  try {
    rm(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch (error) {
    throw new Error(
      `cannot clear ${path} (${error?.code ?? error?.message ?? error}): a previous probe's Copilot process tree is ` +
        "probably still running with it as its working folder. End that tree (taskkill /PID <pid> /T /F) or wait " +
        "for it to exit, then run the probe again.",
    );
  }
}

/** Which choice the dialog's cursor (❯) is on: "yes", "no", or undefined when no dialog row has it. */
export function dialogCursor(screen) {
  for (const line of screen.split("\n")) {
    const match = /❯\s*(\d)\.\s*(Yes|No)\b/.exec(line);
    if (match) return match[2] === "Yes" ? "yes" : "no";
  }
  return undefined;
}

/** A line on `after` that `before` lacked and that asks for a reason or feedback. */
export function reasonPrompt(before, after) {
  const seen = new Set(before.split("\n").map((line) => line.trim()));
  return after
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line !== "" && !seen.has(line) && /reason|feedback|explain|why|tell (copilot|the agent)/i.test(line));
}

/** Polls `read` until `predicate` holds; returns the value it held for, or undefined after `timeoutMs`. */
export async function waitScreen(read, predicate, timeoutMs, { sleep = realSleep, now = Date.now, pollMs = 100 } = {}) {
  const deadline = now() + timeoutMs;
  for (;;) {
    const value = read();
    if (predicate(value)) return value;
    if (now() >= deadline) return undefined;
    await sleep(pollMs);
  }
}

/**
 * Sends `key` only once the dialog is up with its cursor on `cursor`. Throws
 * if the screen never shows that, so no key goes to a dialog not yet ready
 * for it.
 */
export async function keyWhenCursor({ write, read }, key, cursor, timeoutMs, clock) {
  const ready = await waitScreen(read, (screen) => DIALOG.test(screen) && dialogCursor(screen) === cursor, timeoutMs, clock);
  if (ready === undefined) throw new Error(`the approval dialog's cursor was never on ${cursor}\n${read()}`);
  write(key);
  return ready;
}

/**
 * Selects No: Down, then, once the screen shows the cursor on No, Enter. Then
 * waits for one of: the dialog closing, or a reason/feedback prompt
 * appearing. It types no reason and sends no other key. Returns the outcome
 * ("closed", "reason-prompt", or "unchanged" when neither happened in
 * `settleMs`), the prompt line if any, and the screens before and after.
 */
export async function answerNo(io, { readyMs = 30_000, settleMs = 15_000, clock } = {}) {
  await keyWhenCursor(io, "\u001b[B", "yes", readyMs, clock);
  const before = await keyWhenCursor(io, "\r", "no", readyMs, clock);
  const after = await waitScreen(
    io.read,
    (screen) => !DIALOG.test(screen) || reasonPrompt(before, screen) !== undefined,
    settleMs,
    clock,
  );
  const screen = after ?? io.read();
  const outcome = after === undefined ? "unchanged" : !DIALOG.test(after) ? "closed" : "reason-prompt";
  return { outcome, prompt: reasonPrompt(before, screen) ?? null, before, after: screen };
}

/** Ends a process and everything it started, on Windows (taskkill /T /F). Returns whether taskkill succeeded. */
export function killTree(pid, { spawn = spawnSync } = {}) {
  const result = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
    cwd: toolFolder(),
    env: toolEnvironment(),
    stdio: "ignore",
    windowsHide: true,
  });
  return result.status === 0;
}

/**
 * Ends the session on every path: `/exit`, then, if the TUI has not exited
 * within `exitMs`, Copilot's whole process tree on Windows (the program
 * node-pty started, its hooks and tools included), then the terminal itself,
 * and a bounded wait for its exit. `exited()` reports whether the terminal
 * program has exited. Returns how it ended and whether it had exited by the
 * end of the wait.
 */
export async function endSession(
  child,
  exited,
  { platform = process.platform, kill = killTree, exitMs = 2_500, waitMs = 10_000, clock } = {},
) {
  try {
    child.write("/exit\r");
  } catch {
    // The TUI may already be gone.
  }
  if ((await waitScreen(exited, Boolean, exitMs, clock)) !== undefined) return { how: "exit", exited: true };
  let how = "terminal-killed";
  if (platform === "win32" && child.pid !== undefined && kill(child.pid)) how = "tree-killed";
  try {
    child.kill();
  } catch {
    // The host may already be gone.
  }
  return { how, exited: (await waitScreen(exited, Boolean, waitMs, clock)) !== undefined };
}
