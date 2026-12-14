// The logic of interactive-approval-probe.mjs that a test can drive with
// stand-ins: clearing the probe's folder, reading the approval dialog off the
// screen, answering it only once the screen shows the answer is ready,
// confirming a No by the session log, and ending the session. Every process,
// file and clock operation is passed in; the defaults are the real ones.
import { rmSync } from "node:fs";

/** The native approval dialog, as 1.0.101 to 1.0.123 title it. */
export const DIALOG = /Hook permission request|Do you want to allow this tool call/i;

const realSleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** Blocks this thread for `ms` (a synchronous wait, for a synchronous retry). */
const blockFor = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** The codes a folder still held by a process, or just released by one, fails with on Windows. */
const HELD = new Set(["EPERM", "EBUSY", "ENOTEMPTY", "EACCES"]);

/**
 * Empties the probe's own folder before a run, retrying, bounded, while
 * Windows still holds it. rmSync's own maxRetries does not cover this on
 * Node 24: a folder another process has as its working folder fails with
 * EPERM at once, with no retry. A folder also stays held for a moment after
 * the process that held it has ended. On 2026-12-12 a 1.0.110 run's startup
 * removal failed with EPERM right after a 1.0.106 run, most likely because
 * that run's Copilot process tree outlived its teardown.
 */
export function clearProbeRoot(path, { rm = rmSync, sleep = blockFor, tries = 50, delayMs = 200 } = {}) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      rm(path, { recursive: true, force: true });
      return attempt;
    } catch (error) {
      if (attempt < tries && HELD.has(error?.code)) {
        sleep(delayMs);
        continue;
      }
      throw new Error(
        `cannot clear ${path} (${error?.code ?? error?.message ?? error}) after ${attempt} attempt(s): a previous ` +
          "probe's Copilot process tree is probably still running with it as its working folder. Wait for it to " +
          "exit (or end it), then run the probe again.",
      );
    }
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

/** The arrow key that moves the dialog's cursor from Yes to No. */
const DOWN = "\u001b[B";

/**
 * The note `down-note-enter` types into the No row: letters only, and none of
 * the words reasonPrompt looks for, so the typed text is never taken for a
 * reason input.
 */
export const NO_NOTE = "HKNNOTE";

/**
 * The key sequences the `no` mode can try on the dialog, each step sent only
 * once the screen shows what its `when` names: the cursor on Yes ("yes") or
 * on No ("no"), or the selected No row showing NO_NOTE ("note"). `pauseMs` is
 * waited after the screen is ready; the screen is then checked again, and the
 * key goes only if it is still ready.
 *
 * On 1.0.106 and 1.0.110, Enter with the cursor on No left the dialog
 * unchanged (2026-12-13); the terminal's caret was shown at the start of
 * the No row's text while the cursor was there, and hidden on Yes. The
 * other plans test what else might take No there:
 * - `down-enter`: Down, then Enter (the 1.0.101 and 1.0.123 answer);
 * - `digit`: the choice's number, with the cursor still on Yes;
 * - `down-lf`: Down, then a line feed instead of a carriage return;
 * - `down-pause-enter`: Down, then Enter two seconds after the cursor shows
 *   on No;
 * - `down-note-enter`: Down, NO_NOTE typed on the No row, then Enter once
 *   the selected No row shows it.
 */
export const NO_PLANS = Object.freeze({
  "down-enter": [
    { key: DOWN, when: "yes" },
    { key: "\r", when: "no" },
  ],
  digit: [{ key: "2", when: "yes" }],
  "down-lf": [
    { key: DOWN, when: "yes" },
    { key: "\n", when: "no" },
  ],
  "down-pause-enter": [
    { key: DOWN, when: "yes" },
    { key: "\r", when: "no", pauseMs: 2_000 },
  ],
  "down-note-enter": [
    { key: DOWN, when: "yes" },
    { key: NO_NOTE, when: "no" },
    { key: "\r", when: "note" },
  ],
});

/**
 * The text of the selected No row (`❯ 2. <text>`), or undefined when the
 * cursor is not on choice 2. A sent prompt line also starts with ❯, so the
 * choice number is part of the match.
 */
export function selectedNoRow(screen) {
  for (const line of screen.split("\n")) {
    const match = /❯\s*2\.\s*(.*?)\s*[│|]?\s*$/.exec(line);
    if (match) return match[1];
  }
  return undefined;
}

/**
 * Whether the screen is ready for a plan step's key: the dialog shown, and
 * the cursor on the named choice, or (for "note") NO_NOTE on the selected No
 * row itself, never elsewhere on the screen.
 */
export function readyFor(when, screen) {
  if (!DIALOG.test(screen)) return false;
  if (when === "note") return selectedNoRow(screen)?.includes(NO_NOTE) === true;
  return dialogCursor(screen) === when;
}

/** The error a step throws when the screen stops being ready for its key; the key is not sent. */
export const SELECTION_MOVED = "the selection moved before the key";
/** The error a step throws when the terminal has exited; the key is not sent. */
export const TERMINAL_EXITED = "the terminal exited before the key";

/**
 * Sends one plan step's key once the screen is ready for it, after its
 * pause. Throws if the screen never is, so the key is never sent. The screen
 * is read again immediately before the key: if it is no longer ready (the
 * selection moved during the pause, or a redraw), the key is not sent and
 * the step throws SELECTION_MOVED, which the run records as inconclusive.
 */
async function sendStep({ write, read, alive }, step, timeoutMs, clock) {
  const ready = await waitScreen(read, (screen) => readyFor(step.when, screen), timeoutMs, clock);
  if (ready === undefined) {
    const what =
      step.when === "note"
        ? `the selected No row never showed ${NO_NOTE}`
        : `the approval dialog's cursor was never on ${step.when}`;
    throw new Error(`${what}\n${read()}`);
  }
  if (step.pauseMs) await (clock?.sleep ?? realSleep)(step.pauseMs);
  if (alive !== undefined && alive() !== true) throw new Error(`${TERMINAL_EXITED} (${step.when})`);
  const now = read();
  if (!readyFor(step.when, now)) throw new Error(`${SELECTION_MOVED} (${step.when})\n${now}`);
  write(step.key);
  return now;
}

/**
 * Selects No by `plan` (a NO_PLANS name; `down-enter` by default): each key
 * once the screen is ready for it. Then it settles what happened, in this
 * order of precedence:
 * - "reason-prompt": a reason or feedback input is visible, whether or not
 *   the dialog's title is still shown (an input can replace the list);
 * - "closed": the session log holds the denial of this very request
 *   (`denied()`, a correlated permission.completed) and the dialog is gone;
 * - otherwise, after `settleMs`, "unconfirmed" if the title is gone with no
 *   denial (a redraw, or something unrecognised), or "unchanged" (the
 *   dialog still shown; `cursorAfter` says where its cursor is);
 * - "exited", first of all, whenever `io.alive()` (the terminal's process
 *   still running) is false while settling or at its end: a dead terminal's
 *   last frame is never read as the dialog's state.
 * A title that disappears is never closure by itself. The answer, with the
 * plan's name, is passed to `record` as soon as it is known, before this
 * returns. No key outside the plan is sent, and no reason is typed (the note
 * of `down-note-enter` is the plan's own).
 */
export async function answerNo(
  io,
  { denied, plan = "down-enter", record = () => {}, readyMs = 30_000, settleMs = 15_000, clock } = {},
) {
  const steps = NO_PLANS[plan];
  if (steps === undefined) throw new Error(`unknown No plan ${plan}; one of ${Object.keys(NO_PLANS).join(", ")}`);
  let before;
  for (const step of steps) before = await sendStep(io, step, readyMs, clock);
  let last = before;
  // A terminal that has exited keeps its last frame: a dialog still painted
  // there says nothing, so an exit while settling is its own outcome.
  const alive = () => (io.alive === undefined ? true : io.alive() === true);
  const settled = await waitScreen(
    () => {
      if (!alive()) return { outcome: "exited", prompt: null };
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
  const state =
    settled ??
    (!alive()
      ? { outcome: "exited", prompt: null }
      : { outcome: DIALOG.test(last) ? "unchanged" : "unconfirmed", prompt: null });
  const answer = {
    ...state,
    plan,
    confirmed: state.outcome === "closed",
    // Where the cursor ended: a plan whose last key only moved it leaves it on No.
    cursorAfter: dialogCursor(last) ?? null,
    before,
    after: last,
  };
  record(answer);
  return answer;
}

/**
 * Ends the session inside the run. `/exit` is sent only when `confirmed` (the
 * dialog is known to be closed): typed into an open dialog or a reason field,
 * it answers it. Then the terminal is killed and its exit awaited, bounded;
 * `timedOut` when it does not exit. The rest of the tree is the job's: on
 * Windows the whole run is in a Job Object from its creation (job-launch.mjs),
 * which ends every process in it once the run exits and confirms it empty.
 */
export async function endSession(child, exited, { confirmed, exitMs = 2_500, waitMs = 15_000, clock } = {}) {
  if (confirmed === true) {
    try {
      child.write("/exit\r");
    } catch {
      // The TUI may already be gone.
    }
    await waitScreen(exited, Boolean, exitMs, clock);
  }
  try {
    child.kill();
  } catch {
    // The host may already be gone.
  }
  const ended = (await waitScreen(exited, Boolean, waitMs, clock)) !== undefined;
  return { exitSent: confirmed === true, exited: ended, timedOut: !ended };
}

/** The input line's typed prompt, as the screen shows it: its first characters. */
const head = (typed) => typed.slice(0, 40);
/** A line ending in a clock time, as Copilot shows a sent message (`... 01:23`). */
const SENT = /\b\d{1,2}:\d{2}\s*[│|]?\s*$/;

/**
 * Positive evidence that a typed prompt is still unsubmitted: the input line
 * (starting with ❯) still holds it, it is not shown as a sent message, the
 * input is not empty again, and no turn has begun (no tool line ●, no
 * dialog). Anything else, a redraw included, is not evidence.
 */
export function unsubmitted(screen, typed) {
  const lines = screen.split("\n").map((line) => line.trim());
  const withPrompt = lines.filter((line) => line.includes(head(typed)));
  if (withPrompt.length === 0) return false;
  if (withPrompt.some((line) => SENT.test(line))) return false;
  if (!withPrompt.some((line) => line.startsWith("❯"))) return false;
  if (lines.some((line) => line === "❯")) return false;
  if (lines.some((line) => line.startsWith("●"))) return false;
  return !DIALOG.test(screen);
}

/** Evidence that the prompt was submitted: shown as a sent message, an empty input again, a turn, or the dialog. */
export function submitted(screen, typed) {
  const lines = screen.split("\n").map((line) => line.trim());
  return (
    DIALOG.test(screen) ||
    lines.some((line) => line.includes(head(typed)) && SENT.test(line)) ||
    lines.some((line) => line === "❯" || line.startsWith("●"))
  );
}

/**
 * After the first Enter: waits, bounded, for evidence the prompt was
 * submitted. Without it, a second Enter goes only if the screen positively
 * shows the prompt still unsubmitted; otherwise none. Returns "submitted",
 * "retried" or "unknown".
 */
export async function retrySubmit({ read, write, typed, settleMs = 3_000, clock }) {
  if ((await waitScreen(read, (screen) => submitted(screen, typed), settleMs, clock)) !== undefined) return "submitted";
  if (unsubmitted(read(), typed)) {
    write("\r");
    return "retried";
  }
  return "unknown";
}

/**
 * The session as it was left, from its log's `events` (every events.jsonl
 * line, parsed) and whether the marker file exists: the build each
 * session.start reported, every permission request and completion with its
 * request and call ids, the kind and decisionSource, and every tool
 * completion's success. Nothing is inferred: a completion is tied to a request
 * only by the ids it carries.
 */
export function reconcileSession(events, { approvalFile }) {
  const of = (type) => events.filter((event) => event?.type === type);
  return {
    approvalFile,
    copilotVersions: [...new Set(of("session.start").map((event) => event.data?.copilotVersion ?? null))],
    requests: of("permission.requested").map((event) => ({
      requestId: event.data?.requestId ?? null,
      toolCallId: event.data?.toolCallId ?? event.data?.permissionRequest?.toolCallId ?? null,
      kind: event.data?.permissionRequest?.kind ?? null,
    })),
    completions: of("permission.completed").map((event) => ({
      requestId: event.data?.requestId ?? null,
      toolCallId: event.data?.toolCallId ?? null,
      kind: event.data?.result?.kind ?? null,
      decisionSource: event.data?.decisionSource ?? null,
      // Where a 2026-12-11 run's feedback sat is not recorded, so both places are read.
      feedback:
        typeof event.data?.feedback === "string"
          ? event.data.feedback
          : typeof event.data?.result?.feedback === "string"
            ? event.data.result.feedback
            : null,
    })),
    toolCompletions: of("tool.execution_complete").map((event) => ({
      toolCallId: event.data?.toolCallId ?? null,
      success: event.data?.success ?? null,
    })),
  };
}

/** The exit code for a run whose teardown timed out. */
export const TEARDOWN_TIMEOUT_EXIT = 3;
/**
 * The exit code for a No that showed a reason/feedback input, recorded and
 * left unanswered: an inspection result, not a failure. Given only when every
 * evidence write succeeded and teardown was clean, so nothing else (a failed
 * write among them, which is 1) can be taken for it.
 */
export const REASON_PROMPT_EXIT = 4;

/** The run's stop for a No that showed a reason input (finishRun gives it REASON_PROMPT_EXIT). */
export function reasonPromptResult(prompt) {
  return Object.assign(new Error(`after No and Enter: a reason input (${prompt}); recorded, no reason typed`), {
    inspection: "reason-prompt",
  });
}

/**
 * The end of a run, on every path: each `writes` step (evidence, screens)
 * runs even if an earlier one or the run itself failed, then `teardown`
 * always runs. Returns the exit code and labelled messages, in this order of
 * precedence: a teardown that timed out (or threw) is TEARDOWN_TIMEOUT_EXIT; a
 * failed write is 1; a reason-prompt inspection result (reasonPromptResult)
 * is REASON_PROMPT_EXIT; any other failure is 1; otherwise 0.
 */
export async function finishRun({ failure, writes = [], teardown }) {
  const messages = [];
  const inspection = failure?.inspection === "reason-prompt";
  if (failure !== undefined) messages.push(`${inspection ? "INSPECTION" : "PROBE FAILED"}: ${failure?.message ?? failure}`);
  let writesFailed = false;
  for (const [label, write] of writes) {
    try {
      await write();
    } catch (error) {
      writesFailed = true;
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
  const exitCode = ended.timedOut
    ? TEARDOWN_TIMEOUT_EXIT
    : writesFailed
      ? 1
      : inspection
        ? REASON_PROMPT_EXIT
        : failure !== undefined
          ? 1
          : 0;
  return { exitCode, messages, ended };
}
