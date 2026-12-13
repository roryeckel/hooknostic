// The logic of interactive-approval-probe.mjs that a test can drive with
// stand-ins: clearing the probe's folder, reading the approval dialog off the
// screen, answering it only once the screen shows the answer is ready,
// confirming a No by the session log, and ending the session. Every process,
// file and clock operation is passed in; the defaults are the real ones.
import { rmSync } from "node:fs";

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
        "probably still running with it as its working folder. Wait for it to exit (or end it), then run the probe again.",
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
    .find(
      (line) =>
        line !== "" &&
        !seen.has(line) &&
        /reason|feedback|explain|why|instead|differently|tell (copilot|the agent)/i.test(line),
    );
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
 * it settles what happened, in this order of precedence:
 * - "reason-prompt": a reason or feedback input is visible, whether or not
 *   the dialog's title is still shown (an input can replace the list);
 * - "closed": the session log holds the denial of this very request
 *   (`denied()`, a correlated permission.completed) and the dialog is gone;
 * - otherwise, after `settleMs`, "unconfirmed" if the title is gone with no
 *   denial (a redraw, or something unrecognised), or "unchanged".
 * A title that disappears is never closure by itself. The answer is passed to
 * `record` as soon as it is known, before this returns. No reason is typed and
 * no other key is sent.
 */
export async function answerNo(io, { denied, record = () => {}, readyMs = 30_000, settleMs = 15_000, clock } = {}) {
  await keyWhenCursor(io, "\u001b[B", "yes", readyMs, clock);
  const before = await keyWhenCursor(io, "\r", "no", readyMs, clock);
  let last = before;
  const settled = await waitScreen(
    () => {
      last = io.read();
      const prompt = reasonPrompt(before, last);
      if (prompt !== undefined) return { outcome: "reason-prompt", prompt };
      if (!DIALOG.test(last) && denied()) return { outcome: "closed", prompt: null };
      return undefined;
    },
    (state) => state !== undefined,
    settleMs,
    clock,
  );
  const state = settled ?? { outcome: DIALOG.test(last) ? "unchanged" : "unconfirmed", prompt: null };
  const answer = { ...state, confirmed: state.outcome === "closed", before, after: last };
  record(answer);
  return answer;
}

/**
 * Ends the session. `/exit` is sent only when `confirmed` (the dialog is known
 * to be closed): typed into an open dialog or a reason field, it answers it.
 * Then, on Windows, the job holding Copilot's tree is ended and must report
 * no process left within `waitMs`; then the terminal is killed and its exit
 * awaited, bounded. `timedOut` is true when either wait ran out.
 */
export async function endSession(
  child,
  exited,
  { confirmed, job, exitMs = 2_500, waitMs = 15_000, clock } = {},
) {
  if (confirmed === true) {
    try {
      child.write("/exit\r");
    } catch {
      // The TUI may already be gone.
    }
    await waitScreen(exited, Boolean, exitMs, clock);
  }
  let contained;
  if (job !== undefined) {
    try {
      contained = await job.terminate(waitMs);
    } catch (error) {
      contained = { ok: false, active: null, error: String(error?.message ?? error) };
    }
  }
  try {
    child.kill();
  } catch {
    // The host may already be gone.
  }
  const ended = (await waitScreen(exited, Boolean, waitMs, clock)) !== undefined;
  return {
    exitSent: confirmed === true,
    jobEmpty: contained === undefined ? null : contained.ok === true,
    jobActive: contained?.active ?? null,
    exited: ended,
    timedOut: !ended || (contained !== undefined && contained.ok !== true),
  };
}

/** The exit code for a run whose teardown timed out. */
export const TEARDOWN_TIMEOUT_EXIT = 3;

/**
 * The end of a run, on every path: each `writes` step (evidence, screens)
 * runs even if an earlier one or the run itself failed, then `teardown`
 * always runs. Returns the exit code and labelled messages: a teardown that
 * timed out (or threw) is TEARDOWN_TIMEOUT_EXIT; any other failure, the run's
 * own included, is 1.
 */
export async function finishRun({ failure, writes = [], teardown }) {
  const messages = [];
  if (failure !== undefined) messages.push(`PROBE FAILED: ${failure?.message ?? failure}`);
  for (const [label, write] of writes) {
    try {
      await write();
    } catch (error) {
      messages.push(`WRITE FAILED (${label}): ${error?.message ?? error}`);
    }
  }
  let ended;
  try {
    ended = await teardown();
  } catch (error) {
    ended = { timedOut: true, error: String(error?.message ?? error) };
  }
  if (ended.timedOut) messages.push(`TEARDOWN TIMED OUT: ${JSON.stringify(ended)}`);
  const exitCode = ended.timedOut ? TEARDOWN_TIMEOUT_EXIT : messages.length > 0 ? 1 : 0;
  return { exitCode, messages, ended };
}
