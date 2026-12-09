/**
 * How a settled pi run ended, read from the run's own events.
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
 * `agent_settled` takes it. The state is the adapter's reading of the harness,
 * never shown to a hook (ADR-0002), and it holds no ctx.
 */

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

/** A settled run, as judged when `agent_settled` arrives and before any hook runs. */
export interface PiSettledRun {
  /**
   * The run did not complete: pi flagged it aborted, or its last assistant
   * message stopped on `aborted` (a cancellation; 0.84.4 carries no flag) or
   * `error` (a failed request, exhausted or cancelled retries, and a tool
   * abort on 0.84.4 and 1.3.0, all settled with aborted false or no flag).
   */
  incomplete: boolean;
}

export class PiRunTracker {
  #stopReason: unknown;

  /** `agent_start`: a run, or a retry of one, begins; an earlier attempt's outcome no longer stands. */
  runStarted(): void {
    this.#stopReason = undefined;
  }

  /** `message_end`: an assistant message is the run's outcome so far; other roles are not the run's. */
  messageEnded(event: unknown): void {
    const message = record(record(event)["message"]);
    if (message["role"] === "assistant") this.#stopReason = message["stopReason"];
  }

  /**
   * `agent_settled`, before any hook runs. The outcome is consumed, so a later
   * settle with no run of its own is judged by its flag alone.
   */
  settled(event: unknown): PiSettledRun {
    const stopReason = this.#stopReason;
    this.#stopReason = undefined;
    return {
      incomplete: record(event)["aborted"] === true || stopReason === "aborted" || stopReason === "error",
    };
  }
}
