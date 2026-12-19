/**
 * What one read of a session's event log says about one stop.
 *
 * Copilot's `agentStop` payload carries no message text. It names the
 * session's event log (`transcriptPath`, or `transcript_path` in the
 * PascalCase format), a JSONL file Copilot writes about 100 ms behind the
 * hook: a read made as the hook starts usually ends before the turn's final
 * events, or finds no file. So a read is judged first: it is `settled` only
 * when it holds the `hook.start` event that records this very stop. Anything
 * read before that is another turn's, an earlier step's or another agent's
 * text (.capture/copilot/README.md, "Stop transcript").
 */
export type CopilotStopTranscript =
  /** The read does not hold this stop's own `hook.start` yet. */
  | { settled: false }
  /** It does; `lastMessage` is absent where that event's links do not lead to a message with text. */
  | { settled: true; lastMessage?: string };

/** How much of a read was parsed: a test's counter, since parsing is the cost of a look. */
export interface CopilotTranscriptCost {
  /** Lines handed to `JSON.parse`. */
  parses: number;
}

type EventRecord = Record<string, unknown>;

function recordOf(value: unknown): EventRecord | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as EventRecord) : undefined;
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

/** The first of `keys` under which a payload holds a non-empty string. An empty string names nothing. */
function namedAt(payload: unknown, keys: readonly string[]): string | undefined {
  const record = recordOf(payload);
  for (const key of keys) {
    const value = record?.[key];
    if (typeof value === "string" && value !== "") return value;
  }
  return undefined;
}

/** The instant a stop payload states. Undefined when it states none. */
export function copilotStopStamp(payload: unknown): number | undefined {
  return epochMs(recordOf(payload)?.["timestamp"]);
}

/** What a stop payload states that its own `hook.start` is found by. */
export interface CopilotStopIdentity {
  /** The payload's `timestamp`, as epoch milliseconds. */
  stamp: number;
  /** Its `sessionId` (`session_id`): the session's, and at a subagent's stop the subagent's own id. */
  sessionId: string;
  /** Its `agentId` (`agent_id`): a subagent's id at its own stop, and none at the top-level agent's. */
  agentId?: string;
}

/**
 * How a stop payload identifies its stop, under the keys either format uses.
 * Undefined when it states no instant or no session: no read of the log can
 * then settle, so none is waited for.
 */
export function copilotStopIdentity(payload: unknown): CopilotStopIdentity | undefined {
  const stamp = copilotStopStamp(payload);
  const sessionId = namedAt(payload, ["sessionId", "session_id"]);
  if (stamp === undefined || sessionId === undefined) return undefined;
  const agentId = namedAt(payload, ["agentId", "agent_id"]);
  return { stamp, sessionId, ...(agentId !== undefined ? { agentId } : {}) };
}

/**
 * The file a stop payload names, under the key either format uses. Both name
 * the same file, and a subagent's stop names its parent session's.
 */
export function copilotTranscriptPath(payload: unknown): string | undefined {
  return namedAt(payload, ["transcriptPath", "transcript_path"]);
}

/** Where one line of the text lies: from `start` up to `end`, its newline excluded. */
interface Line {
  start: number;
  end: number;
}

/** The line that holds the character at `hit`. */
function lineAt(text: string, hit: number): Line {
  const start = hit === 0 ? 0 : text.lastIndexOf("\n", hit - 1) + 1;
  const end = text.indexOf("\n", hit);
  return { start, end: end === -1 ? text.length : end };
}

/** The last line that mentions `needle` and ends before `before`, a line's start or the text's end. */
function lineBefore(text: string, needle: string, before: number): Line | undefined {
  // The needle holds no newline, so one that ends before the newline at
  // `before - 1` starts no later than this.
  const from = before - 1 - needle.length;
  if (needle === "" || from < 0) return undefined;
  const hit = text.lastIndexOf(needle, from);
  return hit === -1 ? undefined : lineAt(text, hit);
}

/** The first line that mentions `needle` at or after `from`, a line's start. */
function lineAfter(text: string, needle: string, from: number): Line | undefined {
  if (needle === "" || from >= text.length) return undefined;
  const hit = text.indexOf(needle, from);
  return hit === -1 ? undefined : lineAt(text, hit);
}

/** One line as an event, or undefined when it is not a JSON object (a line half written, say). */
function eventOf(line: string, cost: CopilotTranscriptCost | undefined): EventRecord | undefined {
  if (cost !== undefined) cost.parses += 1;
  try {
    return recordOf(JSON.parse(line));
  } catch {
    return undefined;
  }
}

/** Whether `event` is the `hook.start` of the stop `stop` identifies. */
function recordsStop(event: EventRecord | undefined, stop: CopilotStopIdentity): boolean {
  if (event?.["type"] !== "hook.start" || event["agentId"] !== stop.agentId) return false;
  const data = recordOf(event["data"]);
  if (data?.["hookType"] !== "agentStop") return false;
  const input = recordOf(data["input"]);
  return (
    epochMs(input?.["timestamp"]) === stop.stamp &&
    input?.["agentId"] === stop.agentId &&
    input?.["sessionId"] === stop.sessionId
  );
}

/**
 * Whether the text holds, after `from`, the `hook.end` of `invocation`. A line
 * that names the invocation beside `hook.end` and does not parse is taken as
 * that event half written: the next look reads it whole.
 */
function invocationEnded(
  text: string,
  invocation: string,
  from: number,
  cost: CopilotTranscriptCost | undefined,
): boolean {
  for (let at = lineAfter(text, invocation, from); at !== undefined; at = lineAfter(text, invocation, at.end + 1)) {
    const line = text.slice(at.start, at.end);
    if (!line.includes("hook.end")) continue;
    const event = eventOf(line, cost);
    if (event === undefined) return true;
    if (event["type"] === "hook.end" && recordOf(event["data"])?.["hookInvocationId"] === invocation) return true;
  }
  return false;
}

/**
 * The event whose `id` is `id`, among the lines before `before`. Undefined
 * when `id` is no id, when no line there holds that event, or when a line
 * that mentions the id on the way to it does not parse: what such a line was
 * is not known, so the link is not followed past it.
 */
function linkedEvent(
  text: string,
  id: unknown,
  before: number,
  cost: CopilotTranscriptCost | undefined,
): { event: EventRecord; start: number } | undefined {
  if (typeof id !== "string" || id === "") return undefined;
  for (let at = lineBefore(text, id, before); at !== undefined; at = lineBefore(text, id, at.start)) {
    const event = eventOf(text.slice(at.start, at.end), cost);
    if (event === undefined) return undefined;
    if (event["id"] === id) return { event, start: at.start };
  }
  return undefined;
}

/**
 * The last assistant text of the turn a stop ended, from `text`, the session
 * event log as read (whole, or its tail from a line start), and the stop's
 * payload. The rule is the chain of links every capture shows, and nothing
 * the links do not reach is ever read as the message:
 *
 * 1. The marker. The last `hook.start` whose `data.hookType` is `agentStop`
 *    (a PascalCase `Stop` entry shares it) and whose `data.input`, Copilot's
 *    copy of the camelCase payload, states the payload's `timestamp`, as
 *    milliseconds, its `sessionId` (`session_id`) and its agent:
 *    `data.input.agentId` and the event's own top-level `agentId` are both
 *    the payload's `agentId` (`agent_id`), and both absent for the top-level
 *    agent's stop. The agent tells apart two stops that share a millisecond
 *    in one file, a subagent's and its parent's. Every captured `hook.start`
 *    stated all three so: 1,514 hook calls on Windows and Linux with the
 *    loopback model, 81 of them a subagent's, and 32 with a real model.
 *    Without that event the read is not settled.
 * 2. Not an ended invocation. A `hook.end` after the marker with the marker's
 *    `data.hookInvocationId` means that hook has finished: the marker is an
 *    earlier stop's, and the read is not settled, since this stop's own may
 *    not be written yet. In the captures every `hook.start` had one
 *    `hook.end`, tied so, written once every entry of the stop had run; no
 *    read a hook made held its own stop's (3,803 reads, a second entry's 64
 *    among them), and each earlier stop of the same agent in a read had
 *    ended there (854 times). A marker that states no invocation id is a
 *    shape no capture shows: settled, and no message.
 * 3. The links. The event whose `id` is the marker's `parentId` must be an
 *    `assistant.turn_end` of the same agent (the same top-level `agentId`,
 *    which a subagent's events carry and the top-level agent's do not), and
 *    the event whose `id` is that one's `parentId` must be an
 *    `assistant.message` of the same agent, of the same `data.turnId` where
 *    both state one. So it was at all 1,450 captured `hook.start` events on
 *    Windows and Linux and at all 32 with a real model.
 * 4. The message is that event's `data.content` when it is a non-empty
 *    string. An empty one is a final step that said nothing: no message.
 *
 * Any break in the links is settled, and no message: an id that is missing
 * or leads to no event the read holds (one before a bounded read's window
 * among them), an event of another type or another agent, a line that
 * mentions the id and does not parse. That covers what an earlier scan
 * decided case by case: a step still open at the stop has no turn end for
 * the marker to link to, and a stop whose own prompt has no finished step
 * links to no message of it. It also means a log whose shape changed is
 * declined, not answered from the nearest text: with the final step's
 * `assistant.turn_start` deleted from the captures the scan answered with
 * the preamble before it, and the links still lead to the final message.
 *
 * Only the lines that could be one of those events are parsed: a line that
 * mentions `hook.start` and `agentStop`, one that mentions the invocation
 * beside `hook.end`, one that mentions a linked id. Each is found by
 * searching the text, so a read costs time in proportion to its bytes and a
 * handful of parses, whatever its other lines hold; `cost` counts them.
 * Never throws.
 */
export function readCopilotStopTranscript(
  text: string,
  payload: unknown,
  cost?: CopilotTranscriptCost,
): CopilotStopTranscript {
  const stop = copilotStopIdentity(payload);
  if (stop === undefined) return { settled: false };

  let marker: { event: EventRecord; start: number; end: number } | undefined;
  for (
    let at = lineBefore(text, "hook.start", text.length + 1);
    at !== undefined;
    at = lineBefore(text, "hook.start", at.start)
  ) {
    const line = text.slice(at.start, at.end);
    if (!line.includes("agentStop")) continue;
    const event = eventOf(line, cost);
    if (!recordsStop(event, stop)) continue;
    marker = { event: event!, ...at };
    break;
  }
  if (marker === undefined) return { settled: false };

  const invocation = recordOf(marker.event["data"])?.["hookInvocationId"];
  if (typeof invocation !== "string" || invocation === "") return { settled: true };
  if (invocationEnded(text, invocation, marker.end + 1, cost)) return { settled: false };

  const end = linkedEvent(text, marker.event["parentId"], marker.start, cost);
  if (end?.event["type"] !== "assistant.turn_end" || end.event["agentId"] !== stop.agentId) return { settled: true };
  const message = linkedEvent(text, end.event["parentId"], end.start, cost);
  if (message?.event["type"] !== "assistant.message" || message.event["agentId"] !== stop.agentId) {
    return { settled: true };
  }
  const said = recordOf(message.event["data"]);
  const endTurn = recordOf(end.event["data"])?.["turnId"];
  if (endTurn !== undefined && said?.["turnId"] !== undefined && endTurn !== said["turnId"]) return { settled: true };
  const content = said?.["content"];
  return typeof content === "string" && content !== "" ? { settled: true, lastMessage: content } : { settled: true };
}
