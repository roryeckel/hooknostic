/**
 * What one read of a session's event log says about one stop.
 *
 * Copilot's `agentStop` payload carries no message text. It names the
 * session's event log (`transcriptPath`, or `transcript_path` in the
 * PascalCase format), a JSONL file Copilot writes about 100 ms behind the
 * hook: a read made as the hook starts ends before the turn's final events,
 * or finds no file. So a read is judged first: it is `settled` only when it
 * holds the `hook.start` event that records this very stop. Anything read
 * before that is another turn's, an earlier step's or another agent's text
 * (.capture/copilot/README.md, "Stop transcript").
 */
export type CopilotStopTranscript =
  /** The read does not hold this stop's own `hook.start` yet. */
  | { settled: false }
  /** It does; `lastMessage` is absent where the stop's last model step said nothing. */
  | { settled: true; lastMessage?: string };

type EventRecord = Record<string, unknown>;

function recordOf(value: unknown): EventRecord | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as EventRecord) : undefined;
}

/** One line of the log as an event, or undefined when it is not a JSON object (a line half written, say). */
function eventOf(line: string): EventRecord | undefined {
  if (line === "") return undefined;
  try {
    return recordOf(JSON.parse(line));
  } catch {
    return undefined;
  }
}

/** A date and time that states its zone, `Z` or an offset: the only strings read as an instant. */
const ZONED_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/;

/**
 * A payload's or an event's timestamp as epoch milliseconds: a number in the
 * camelCase payload and in `hook.start`'s copy of it, an ISO string ending in
 * `Z` in the PascalCase payload: the only forms any capture shows, on Windows
 * or on Linux.
 *
 * Nothing looser is read. A string without a zone, or a bare year, parses to
 * an instant in the host's zone or at midnight, which no `hook.start` states:
 * the read could never settle, and the shim would wait out its bound for a
 * payload that states no usable instant.
 */
function epochMs(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value !== "string" || !ZONED_ISO.test(value)) return undefined;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? undefined : parsed;
}

/**
 * The instant a stop payload states, by which its `hook.start` is found.
 * Undefined when the payload states none: no read of the log can then settle.
 */
export function copilotStopStamp(payload: unknown): number | undefined {
  return epochMs(recordOf(payload)?.["timestamp"]);
}

/**
 * The agent a stop payload names, under the key either format uses: a
 * subagent's id at its own stop, and none at the top-level agent's. An empty
 * string names none, as for the path below.
 */
function stopAgent(payload: unknown): string | undefined {
  const record = recordOf(payload);
  for (const key of ["agentId", "agent_id"]) {
    const value = record?.[key];
    if (typeof value === "string" && value !== "") return value;
  }
  return undefined;
}

/**
 * The file a stop payload names, under the key either format uses. Both name
 * the same file, and a subagent's stop names its parent session's.
 */
export function copilotTranscriptPath(payload: unknown): string | undefined {
  const record = recordOf(payload);
  for (const key of ["transcriptPath", "transcript_path"]) {
    const value = record?.[key];
    if (typeof value === "string" && value !== "") return value;
  }
  return undefined;
}

/**
 * The last assistant text of the turn a stop ended, from `text`, the session
 * event log as read (whole, or its tail from a line start), and the stop's
 * payload. The rule, as the capture states it:
 *
 * 1. Find the `hook.start` whose `data.hookType` is `agentStop` (a PascalCase
 *    `Stop` entry shares it) and whose `data.input`, Copilot's copy of the
 *    camelCase payload, states the payload's `timestamp`, as milliseconds,
 *    and its agent: `data.input.agentId` and the event's own top-level
 *    `agentId` are both the payload's `agentId` (`agent_id`), and both absent
 *    for the top-level agent's stop. The agent tells apart two stops that
 *    share a millisecond in one file, a subagent's and its parent's; every
 *    captured `hook.start` carried it so, on every build: 41 subagent stops
 *    and 720 top-level ones on Windows, 40 and 713 on Linux. Without that
 *    event the read is not settled.
 * 2. Take the events before it that carry that same top-level `agentId`: a
 *    subagent's events carry its id, in its parent's file, and the top-level
 *    agent's carry none.
 * 3. Among them take the last `assistant.turn_end` and the
 *    `assistant.turn_start` before it: the stop's last finished model step. A
 *    `user.message` after that turn start means the stop's own prompt has no
 *    finished step: absent.
 * 4. The message is the last `assistant.message` between the two whose
 *    `data.content` is a non-empty string. None: absent. So is a step whose
 *    turn start `text` does not hold, as when a bounded read cut it off.
 *
 * One shape is declined, stricter than the capture's rule: an
 * `assistant.turn_start` of the agent after its last turn end, a step still
 * open when the stop fired. The capture's rule would answer with the step
 * before it, whose text may be a preamble to a tool call. No capture shows a
 * stop there (in all 761 hook calls on Windows and all 753 on Linux the
 * `hook.start` followed the turn end of the agent's last message), so nothing
 * says which text such a stop ended on, and the message is absent.
 *
 * Read from the end, so only the lines from the step onward are parsed once
 * the `hook.start` is found. Tolerant, and never throws: a line that is not a
 * JSON object is skipped, a trailing partial line among them, and event types
 * the rule does not name are passed over.
 */
export function readCopilotStopTranscript(text: string, payload: unknown): CopilotStopTranscript {
  const stamp = copilotStopStamp(payload);
  if (stamp === undefined) return { settled: false };
  const agent = stopAgent(payload);
  const lines = text.split("\n");

  let index = lines.length - 1;
  let found = false;
  for (; index >= 0; index -= 1) {
    const event = eventOf(lines[index]!);
    if (event?.["type"] !== "hook.start" || event["agentId"] !== agent) continue;
    const data = recordOf(event["data"]);
    if (data?.["hookType"] !== "agentStop") continue;
    const input = recordOf(data["input"]);
    if (epochMs(input?.["timestamp"]) !== stamp || input?.["agentId"] !== agent) continue;
    found = true;
    break;
  }
  if (!found) return { settled: false };

  // Backwards from the stop: the first turn end met is the agent's last, and
  // the first message with text after it is the step's last. A turn start met
  // before any turn end is a step open at the stop: declined.
  let ended = false;
  let lastMessage: string | undefined;
  for (index -= 1; index >= 0; index -= 1) {
    const event = eventOf(lines[index]!);
    if (event === undefined || event["agentId"] !== agent) continue;
    const type = event["type"];
    if (type === "user.message") return { settled: true };
    if (!ended) {
      if (type === "assistant.turn_start") return { settled: true };
      if (type === "assistant.turn_end") ended = true;
      continue;
    }
    if (type === "assistant.turn_start")
      return lastMessage === undefined ? { settled: true } : { settled: true, lastMessage };
    if (type === "assistant.message" && lastMessage === undefined) {
      const content = recordOf(event["data"])?.["content"];
      if (typeof content === "string" && content !== "") lastMessage = content;
    }
  }
  return { settled: true };
}
