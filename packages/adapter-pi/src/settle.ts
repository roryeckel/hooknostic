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
 * So the tracker follows the run itself: each `agent_start` (a run, or a retry
 * of one) clears the outcome, each assistant `message_end` replaces it, and
 * `agent_settled` takes it, with the session and leaf it settled in. The state
 * is the adapter's reading of the harness, never shown to a hook (ADR-0002),
 * and it holds no ctx.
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
 * - `unattributed`: no assistant message reached the shim since the previous
 *   settle, so this settle has no run of its own to judge. pi 0.84.4 handed a
 *   later extension one run's settle after a newer run's, once an earlier
 *   extension held the first (.capture/pi/README.md, late-settle); the newer
 *   run's outcome was taken by its own settle.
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

export class PiRunTracker {
  #stopReason: unknown;
  #generation = 0;

  /** `agent_start`: a run, or a retry of one, begins; an earlier attempt's outcome no longer stands. */
  runStarted(): void {
    this.#generation += 1;
    this.#stopReason = undefined;
  }

  /** `message_end`: an assistant message is the run's outcome so far; other roles are not the run's. */
  messageEnded(event: unknown): void {
    const message = record(record(event)["message"]);
    if (message["role"] === "assistant") this.#stopReason = message["stopReason"];
  }

  /**
   * `agent_settled`, before any hook runs. The outcome is consumed, so a later
   * settle with no run of its own is `unattributed`.
   */
  settled(event: unknown, ctx: unknown): PiSettledRun {
    const stopReason = this.#stopReason;
    this.#stopReason = undefined;
    let place: PiSettledRun["place"];
    try {
      const manager = (ctx as PiSettleContext | undefined)?.sessionManager;
      place = { sessionId: manager?.getSessionId?.(), leafId: manager?.getLeafId?.() };
    } catch {
      place = undefined;
    }
    const outcome: PiRunOutcome =
      record(event)["aborted"] === true || stopReason === "aborted" || stopReason === "error"
        ? "incomplete"
        : stopReason === undefined
          ? "unattributed"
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
