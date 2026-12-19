/**
 * How a settled pi run ended, read from the run's own events, and whether pi
 * still holds that run when a stop prevention would post.
 *
 * pi's `agent_settled` (the portable turn.stop) ends a run however it ended,
 * and carries only `aborted` (1.x; nothing on 0.84.4). The session branch is
 * not a record of the run: pi appends a shell result queued during the run
 * (RPC `bash`, the TUI's `!`) as a `bashExecution` message after the run's
 * last assistant message and before `agent_settled`, on 0.84.4, 1.3.0 and
 * 1.8.0 (.capture/pi/README.md, queued-bash-*). Neither `message_end` nor
 * `agent_end` reported that entry; both reported the assistant message.
 *
 * So the tracker follows each run itself. A run opens at the `agent_start`
 * after a `before_agent_start` (a prompt, and on 1.x a custom-message run), or
 * at an `agent_start` when none is open; another `agent_start` while one is
 * open is a retry or continuation of it, which clears its outcome (0.84.4 has
 * no retry event for extensions). Each assistant `message_end` is the newest
 * open run's outcome so far. An `agent_settled` claims the oldest open run,
 * and only when that run was the only one open is its outcome the settle's:
 * on 0.84.4 an earlier extension can hold settles while later runs start, and
 * release them in any order (.capture/pi/README.md, held-both, late-settle).
 * Once more than one run is open at a settle, every settle until none is open
 * is unattributed. A run another extension starts without
 * `before_agent_start` (0.84.4's custom-message runs, held-triggered) is
 * indistinguishable from a retry, and the shim cannot see it, which is why
 * turn.stop.prevent is approximate on 0.84 as on 1.x. The state is the
 * adapter's reading of the harness, never shown to a hook (ADR-0002), and it
 * holds no ctx.
 */

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

/** The parts of pi's ExtensionContext the tracker reads (all builds' types: 0.84.4, 1.3.0, 1.8.0). */
interface PiSettleContext {
  isIdle?: () => unknown;
  sessionManager?: {
    getSessionId?: () => unknown;
    getLeafId?: () => unknown;
    getBranch?: () => unknown;
  };
}

/**
 * How a settled run ended, as far as its own events say. Only `completed` may
 * be continued.
 *
 * - `incomplete`: pi flagged it aborted, or its last assistant message stopped
 *   on `aborted` (a cancellation; 0.84.4 carries no flag) or `error` (a failed
 *   request, exhausted or cancelled retries, and a tool abort on 0.84.4 and
 *   1.3.0, all settled with aborted false or no flag).
 * - `unattributed`: the shim cannot tell which run the settle ends: no run was
 *   open, the run it claims has no assistant message, or more than one run
 *   was open at it or at an earlier settle that has not drained.
 * - `completed`: its last assistant message stopped otherwise.
 */
export type PiRunOutcome = "completed" | "incomplete" | "unattributed";

/** A settled run, as judged when `agent_settled` arrives and before any hook runs. */
export interface PiSettledRun {
  outcome: PiRunOutcome;
  /** Runs started before this settle. */
  generation: number;
  /** The session and leaf the run settled in; undefined when ctx could not give them. */
  place: { sessionId: unknown; leafId: unknown } | undefined;
}

interface PiOpenRun {
  stopReason: unknown;
}

export class PiRunTracker {
  /** Runs started and not yet settled, oldest first. */
  #runs: PiOpenRun[] = [];
  #runRequested = false;
  /** More than one run was open at a settle, and runs from then are still open. */
  #ambiguous = false;
  #generation = 0;

  /** `before_agent_start`: the next `agent_start` begins a new run, not a retry. */
  runRequested(): void {
    this.#runRequested = true;
  }

  /** `agent_start`: a new run, or a retry or continuation of the newest open one, whose earlier outcome no longer stands. */
  runStarted(): void {
    this.#generation += 1;
    const newest = this.#runs.at(-1);
    if (this.#runRequested || newest === undefined) this.#runs.push({ stopReason: undefined });
    else newest.stopReason = undefined;
    this.#runRequested = false;
  }

  /** `message_end`: an assistant message is the newest open run's outcome so far; other roles are not a run's. */
  messageEnded(event: unknown): void {
    const message = record(record(event)["message"]);
    const newest = this.#runs.at(-1);
    if (newest !== undefined && message["role"] === "assistant") newest.stopReason = message["stopReason"];
  }

  /** `agent_settled`, before any hook runs: it claims the oldest open run. */
  settled(event: unknown, ctx: unknown): PiSettledRun {
    const open = this.#runs.length;
    const run = this.#runs.shift();
    const ambiguous = open > 1 || this.#ambiguous;
    this.#ambiguous = ambiguous && this.#runs.length > 0;
    let place: PiSettledRun["place"];
    try {
      const manager = (ctx as PiSettleContext | undefined)?.sessionManager;
      place = { sessionId: manager?.getSessionId?.(), leafId: manager?.getLeafId?.() };
    } catch {
      place = undefined;
    }
    // pi's own flag is the settle's, whichever run it ends.
    const stopReason = run?.stopReason;
    const outcome: PiRunOutcome =
      record(event)["aborted"] === true
        ? "incomplete"
        : run === undefined || ambiguous || stopReason === undefined
          ? "unattributed"
          : stopReason === "aborted" || stopReason === "error"
            ? "incomplete"
            : "completed";
    return { outcome, generation: this.#generation, place };
  }

  /**
   * Whether pi still holds the settled run, now that its hooks have run: no
   * run started since (pi 0.84.4 started a prompt sent while a stop hook
   * awaited), pi is idle, the session is the one it settled in (`new_session`
   * ran during the hook on every build), and its leaf is still on the
   * session's branch. An append after it keeps the leaf there; tree
   * navigation moves off it (0.84.4 navigated during the hook). A read that
   * fails is a change. What pi 1.x queues behind the settle (a prompt, an
   * extension command) is not visible here: it runs after the hooks.
   */
  stillCurrent(run: PiSettledRun, ctx: unknown): boolean {
    if (run.place === undefined || this.#generation !== run.generation) return false;
    try {
      const context = ctx as PiSettleContext | undefined;
      if (context?.isIdle?.() === false) return false;
      const manager = context?.sessionManager;
      if (manager?.getSessionId?.() !== run.place.sessionId) return false;
      // No leaf to look for: ctx has no session manager (not pi's).
      if (run.place.leafId === undefined) return true;
      const branch = manager?.getBranch?.();
      return Array.isArray(branch) && branch.some((entry) => record(entry)["id"] === run.place?.leafId);
    } catch {
      return false;
    }
  }
}
