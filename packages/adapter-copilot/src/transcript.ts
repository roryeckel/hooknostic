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

/**
 * The most lines one call of {@link readCopilotStopTranscript} hands to
 * `JSON.parse`, over everything it does: the search for the marker, the lines
 * after it, the two links and the lines between. An `agentStop` `hook.start`
 * line is several hundred bytes (603 with its newline at the least, among
 * the 3,853 in the kept reads), so the mebibyte a look reads holds 1,738 of
 * them at most, and a log that is what the captures show never spends this:
 * no kept read cost more than three parses. It is there for a file that is
 * not: a mebibyte of two-byte lines, each of which throws in `JSON.parse`,
 * took 5 s to parse line by line on the capture host, more than a hook's
 * default process allowance. With the budget spent, the answer is the safe
 * one for where the call stood: not settled before a marker was accepted,
 * and settled with no message after.
 */
export const STOP_TRANSCRIPT_PARSE_BUDGET = 2_048;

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

/** Whether the text from `start` up to `end` is no line at all: empty, or white space. */
function blank(text: string, start: number, end: number): boolean {
  for (let at = start; at < end; at += 1) {
    const code = text.charCodeAt(at);
    if (code !== 0x20 && code !== 0x09 && code !== 0x0d) return false;
  }
  return true;
}

/** Thrown by a call's parser once its budget is spent, and caught by that call. */
const BUDGET_SPENT = Symbol("the parse budget is spent");

/** The line from `start` up to `end` as an event, or undefined when it is not a JSON object. */
type Parse = (start: number, end: number) => EventRecord | undefined;

const OPEN_BRACE = 0x7b;
const CLOSE_BRACE = 0x7d;
const CARRIAGE_RETURN = 0x0d;

/**
 * One call's parser. A line that does not begin with `{` and end with `}`,
 * a carriage return before the newline aside, is no JSON object whatever it
 * holds (a line half written, say), and is turned away without a parse: it
 * costs nothing. Every other line costs one of the call's
 * {@link STOP_TRANSCRIPT_PARSE_BUDGET} parses.
 */
function parserOf(text: string, cost: CopilotTranscriptCost | undefined): Parse {
  let left = STOP_TRANSCRIPT_PARSE_BUDGET;
  return (start, to) => {
    const end = to > start && text.charCodeAt(to - 1) === CARRIAGE_RETURN ? to - 1 : to;
    if (end <= start || text.charCodeAt(start) !== OPEN_BRACE || text.charCodeAt(end - 1) !== CLOSE_BRACE) {
      return undefined;
    }
    if (left === 0) throw BUDGET_SPENT;
    left -= 1;
    if (cost !== undefined) cost.parses += 1;
    try {
      return recordOf(JSON.parse(text.slice(start, end)));
    } catch {
      return undefined;
    }
  };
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
 * Whether what follows the marker, from `from`, leaves the read unsettled.
 * Every line there is parsed; none is passed over for what its text does or
 * does not mention, so a `hook.end` written with an escape (`hook.end`,
 * or one inside the invocation id) is read as what it is. Three things
 * unsettle the read, and the next look reads the file again:
 *
 * - text after the last newline: a line half written, whatever it will be;
 * - a line that is not a JSON object: what it was is not known;
 * - the `hook.end` of `invocation`: the marker is an earlier stop's;
 * - a prompt, a step's start, a message or a turn's end of the stopping
 *   agent ({@link NEWER}): the agent has gone on, so the stop the marker
 *   records is over, though its `hook.end` is not there to say so.
 *
 * A blank line is no line.
 */
function unsettledAfter(
  text: string,
  from: number,
  invocation: string,
  agentId: string | undefined,
  parse: Parse,
): boolean {
  for (let start = from; start < text.length;) {
    const newline = text.indexOf("\n", start);
    const end = newline === -1 ? text.length : newline;
    if (!blank(text, start, end)) {
      if (newline === -1) return true;
      const event = parse(start, end);
      if (event === undefined) return true;
      const type = event["type"];
      if (type === "hook.end" && recordOf(event["data"])?.["hookInvocationId"] === invocation) return true;
      if (event["agentId"] === agentId && typeof type === "string" && NEWER.has(type)) return true;
    }
    start = end + 1;
  }
  return false;
}

/** An event with the line it was read from. */
interface Found extends Line {
  event: EventRecord;
}

/**
 * The event whose `id` is `id`, among the lines before `before`. Undefined
 * when `id` is no id, when no line there holds that event, or when a line
 * that mentions the id on the way to it does not parse: what such a line was
 * is not known, so the link is not followed past it.
 */
function linkedEvent(text: string, id: unknown, before: number, parse: Parse): Found | undefined {
  if (typeof id !== "string" || id === "") return undefined;
  for (let at = lineBefore(text, id, before); at !== undefined; at = lineBefore(text, id, at.start)) {
    const event = parse(at.start, at.end);
    if (event === undefined) return undefined;
    if (event["id"] === id) return { event, ...at };
  }
  return undefined;
}

/**
 * The events of an agent that begin or belong to something newer than a
 * message of its: a prompt, a step's start, another message, a turn's end.
 */
const NEWER = new Set(["user.message", "assistant.turn_start", "assistant.message", "assistant.turn_end"]);

/**
 * Whether anything of the stopping agent's that is newer than the linked
 * message lies between it and the marker: among the lines from `from` up to
 * `to`, the linked turn end's own (`linked`, its line's start) aside. A line
 * there that is not a JSON object counts as one, since what it was is not
 * known. Other agents' events, hook events and everything else of this
 * agent's do not. No capture has any line there but the linked turn end's.
 */
function newerBetween(
  text: string,
  from: number,
  to: number,
  linked: number,
  agentId: string | undefined,
  parse: Parse,
): boolean {
  for (let start = from; start < to;) {
    const newline = text.indexOf("\n", start);
    const end = newline === -1 || newline > to ? to : newline;
    if (start !== linked && !blank(text, start, end)) {
      const event = parse(start, end);
      if (event === undefined) return true;
      const type = event["type"];
      if (event["agentId"] === agentId && typeof type === "string" && NEWER.has(type)) return true;
    }
    start = end + 1;
  }
  return false;
}

/** What a read that holds the stop's marker says of its message. */
function messageOf(text: string, stop: CopilotStopIdentity, marker: Found, parse: Parse): CopilotStopTranscript {
  const invocation = recordOf(marker.event["data"])?.["hookInvocationId"];
  if (typeof invocation !== "string" || invocation === "") return { settled: true };
  if (unsettledAfter(text, marker.end + 1, invocation, stop.agentId, parse)) return { settled: false };

  const end = linkedEvent(text, marker.event["parentId"], marker.start, parse);
  if (end?.event["type"] !== "assistant.turn_end" || end.event["agentId"] !== stop.agentId) return { settled: true };
  const message = linkedEvent(text, end.event["parentId"], end.start, parse);
  if (message?.event["type"] !== "assistant.message" || message.event["agentId"] !== stop.agentId) {
    return { settled: true };
  }
  const said = recordOf(message.event["data"]);
  const turn = recordOf(end.event["data"])?.["turnId"];
  if (typeof turn !== "string" || said?.["turnId"] !== turn) return { settled: true };
  if (newerBetween(text, message.end + 1, marker.start, end.start, stop.agentId, parse)) return { settled: true };
  const content = said["content"];
  return typeof content === "string" && content !== "" ? { settled: true, lastMessage: content } : { settled: true };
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
 * 2. Nothing unread after it, and not an ended invocation. Every line after
 *    the marker is parsed. A `hook.end` there with the marker's
 *    `data.hookInvocationId` means that hook has finished: the marker is an
 *    earlier stop's, and the read is not settled, since this stop's own may
 *    not be written yet. A line there that is not a JSON object, and text
 *    after the last newline (a line half written), leave it not settled too:
 *    either may be that `hook.end`, and the next look reads it whole. So
 *    does a `user.message`, `assistant.turn_start`, `assistant.message` or
 *    `assistant.turn_end` of the stopping agent there: the agent has gone
 *    on, so that stop is over even where its `hook.end` is missing. In the
 *    captures every `hook.start` had one `hook.end`, tied so, written once
 *    every entry of the stop had run; no read a hook made held its own
 *    stop's (3,803 reads, a second entry's 64 among them), each earlier stop
 *    of the same agent in a read had ended there (854 times). Every one of
 *    those reads ended with a newline, every line of them was a JSON object,
 *    and in the 2,770 that held the stop's marker it was the last line. A
 *    marker that states no invocation id is a shape no capture shows:
 *    settled, and no message.
 * 3. The links. The event whose `id` is the marker's `parentId` must be an
 *    `assistant.turn_end` of the same agent (the same top-level `agentId`,
 *    which a subagent's events carry and the top-level agent's do not), and
 *    the event whose `id` is that one's `parentId` must be an
 *    `assistant.message` of the same agent. Both state `data.turnId`, a
 *    string, and the two are equal. So it was at all 1,450 captured
 *    `hook.start` events on Windows and Linux and at all 32 with a real
 *    model.
 * 4. Nothing newer between. From the linked message to the marker no line
 *    may be the stopping agent's `user.message`, `assistant.turn_start`,
 *    `assistant.message`, or an `assistant.turn_end` other than the linked
 *    one, nor a line that is not a JSON object. A marker or a turn end whose
 *    link leads back past a newer prompt or reply of its agent is not
 *    followed there: it would answer with an earlier prompt's text. In the
 *    captures the linked turn end's line was the only one there, in all
 *    2,770 reads that held a marker. Other agents' events, hook events and
 *    the agent's other events are passed over as a policy, not from a
 *    capture: one file holds a subagent's events and its parent's, and what
 *    else Copilot may write there is not known.
 * 5. The message is that event's `data.content` when it is a non-empty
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
 * What a call costs. Searching the text is in proportion to its bytes. A
 * line is handed to `JSON.parse` only when it begins with `{` and ends with
 * `}`, and only where the rule reads it: a line that mentions `hook.start`
 * and `agentStop`, on the way back to the marker; every line after the
 * marker; a line that mentions a linked id; every line between the linked
 * message and the marker but the linked turn end's. On a log as captured
 * that is the marker and its two links, three parses, and each earlier stop
 * of the agent in a read made before the stop's own events land. It is not
 * bounded by the log's shape, so it is bounded by count: one call parses at
 * most {@link STOP_TRANSCRIPT_PARSE_BUDGET} lines, and answers as that
 * constant says when they are spent. `cost` counts them. Throws nothing of
 * its own.
 */
export function readCopilotStopTranscript(
  text: string,
  payload: unknown,
  cost?: CopilotTranscriptCost,
): CopilotStopTranscript {
  const stop = copilotStopIdentity(payload);
  if (stop === undefined) return { settled: false };
  const parse = parserOf(text, cost);
  let marker: Found | undefined;
  try {
    for (
      let at = lineBefore(text, "hook.start", text.length + 1);
      at !== undefined;
      at = lineBefore(text, "hook.start", at.start)
    ) {
      if (!text.slice(at.start, at.end).includes("agentStop")) continue;
      const event = parse(at.start, at.end);
      if (!recordsStop(event, stop)) continue;
      marker = { event: event!, ...at };
      break;
    }
    if (marker === undefined) return { settled: false };
    return messageOf(text, stop, marker, parse);
  } catch (error) {
    if (error !== BUDGET_SPENT) throw error;
    return marker === undefined ? { settled: false } : { settled: true };
  }
}
