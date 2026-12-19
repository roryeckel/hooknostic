import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import {
  copilotStopIdentity,
  copilotStopStamp,
  type CopilotTranscriptCost,
  copilotTranscriptPath,
  readCopilotStopTranscript,
  STOP_TRANSCRIPT_PARSE_BUDGET,
} from "./transcript.js";

const FIXTURES = resolve(import.meta.dirname, "../../../fixtures/copilot/1.0");

// Every transcript below is CONSTRUCTED, not captured: the event types, keys,
// nesting and links are the ones the captures show (.capture/copilot/README.md,
// "Stop transcript"; the captured files are fixtures/copilot/1.0's
// turn-stop*-transcript enrichments), reduced to what the rule reads, to pin
// each branch of the rule on its own.

const STAMP = 1_797_640_079_391;
const SESSION = "a3aaf762-fa9e-4d90-8572-da5b3062e7b3";
const SUB = "0aa6f6d2-5e3c-4d0c-9a5b-2f5c7d1e9b10";

type Extra = Record<string, unknown>;
interface Event extends Extra {
  type: string;
  data: Extra;
  id: string;
  parentId?: string | undefined;
  agentId?: string;
}

/** The last event of a log that picks accepts: lines that are not events are passed over. */
function lastEvent(
  entries: readonly (Event | string)[],
  picks: (event: Event) => boolean = () => true,
): Event | undefined {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!;
    if (typeof entry !== "string" && picks(entry)) return entry;
  }
  return undefined;
}

/**
 * A log under construction. Each event gets an id and, as in the captures,
 * the id of the event written before it as its `parentId`, so a stop's
 * `hook.start` links to its turn end, and that to the message before it.
 */
class Log {
  readonly events: (Event | string)[] = [];
  #next = 0;

  add(type: string, data: Extra = {}, extra: Extra = {}): Event {
    const last = lastEvent(this.events);
    const id = `e${String((this.#next += 1)).padStart(4, "0")}-8f2a-4c1d-9b7e`;
    const event: Event = { type, data, id, ...(last === undefined ? {} : { parentId: last.id }), ...extra };
    this.events.push(event);
    return event;
  }
  /** A line that is not an event, as written. */
  raw(line: string): this {
    this.events.push(line);
    return this;
  }
  user(content: string, extra: Extra = {}): this {
    this.add("user.message", { content }, extra);
    return this;
  }
  /** One model step saying `content`: turn start, usage record, message, turn end. */
  step(turnId: string, content: unknown, extra: Extra = {}, data: Extra = {}): this {
    this.add("assistant.turn_start", { turnId }, extra);
    this.add("session.usage_record", { usage: {} }, extra);
    this.add("assistant.message", { content, toolRequests: [], turnId, ...data }, extra);
    this.add("assistant.turn_end", { turnId }, extra);
    return this;
  }
  /**
   * A stop's hook.start: `data.input` is the camelCase payload, so a
   * subagent's carries its `agentId` there as well as at the top level, and
   * its own id as the session, as every captured one did.
   */
  stop(timestamp: number, extra: Extra = {}, data: Extra = {}): Event {
    const agentId = extra["agentId"] as string | undefined;
    const input = { sessionId: agentId ?? SESSION, stopReason: "end_turn", timestamp, ...(agentId ? { agentId } : {}) };
    return this.add(
      "hook.start",
      { hookInvocationId: `invocation-${timestamp}-${agentId ?? "top"}`, hookType: "agentStop", input, ...data },
      extra,
    );
  }
  /** The hook.end of `start`: the same invocation, as every captured one was tied. */
  end(start: Event, extra: Extra = {}): this {
    this.add(
      "hook.end",
      { hookInvocationId: start.data["hookInvocationId"], hookType: "agentStop", success: true },
      extra,
    );
    return this;
  }
  /** The log with the events `drop` picks left out, their links as they were. */
  without(drop: (event: Event) => boolean): Log {
    const copy = new Log();
    copy.events.push(...this.events.filter((entry) => typeof entry === "string" || !drop(entry)));
    return copy;
  }
  /** The log with one event replaced. */
  replace(target: Event, by: Event | string): Log {
    const copy = new Log();
    copy.events.push(...this.events.map((entry) => (entry === target ? by : entry)));
    return copy;
  }
  last(type: string): Event {
    return lastEvent(this.events, (event) => event.type === type)!;
  }
  get text(): string {
    return `${this.events.map((entry) => (typeof entry === "string" ? entry : JSON.stringify(entry))).join("\n")}\n`;
  }
}

const payload = { sessionId: SESSION, timestamp: STAMP, transcriptPath: "C:\\session-state\\s\\events.jsonl" };
/** A subagent's stop payload: the same instant, with its agent, whose id is also its session's. */
const subPayload = { ...payload, sessionId: SUB, agentId: SUB, agentType: "explore", parentAgentId: SESSION };
const read = (log: Log | string, from: unknown = payload, cost?: CopilotTranscriptCost) =>
  readCopilotStopTranscript(typeof log === "string" ? log : log.text, from, cost);

/** A turn of two steps and its stop: a preamble beside a tool call, then the final reply. */
function turn(): Log {
  const log = new Log().user("go").step("0", "preamble").step("1", "final");
  log.stop(STAMP);
  return log;
}

describe("readCopilotStopTranscript", () => {
  it("takes the message the stop's hook.start links to, not the preamble before a tool call", () => {
    expect(read(turn())).toEqual({ settled: true, lastMessage: "final" });
  });

  it("is not settled until the read holds this stop's own hook.start", () => {
    const early = new Log().user("go").step("0", "preamble");
    early.add("assistant.turn_start", { turnId: "1" });
    // The file as a hook that reads at once finds it: it ends before the final step.
    expect(read(early)).toEqual({ settled: false });
    expect(read("")).toEqual({ settled: false });
    // An earlier stop's hook.start, and another hook's at the same instant, are not this stop's.
    const earlier = new Log().step("0", "final");
    earlier.stop(STAMP - 5_000);
    expect(read(earlier)).toEqual({ settled: false });
    const other = new Log().step("0", "final");
    other.stop(STAMP, {}, { hookType: "subagentStop" });
    expect(read(other)).toEqual({ settled: false });
    // A hook.end that states the same instant is not a hook.start.
    const ended = new Log().step("0", "final");
    ended.add("hook.end", { hookType: "agentStop", input: { sessionId: SESSION, timestamp: STAMP } });
    expect(read(ended)).toEqual({ settled: false });
    // Nor is any other event that is the stop's hook.start in all but its
    // type, and mentions hook.start: the type is read from the parsed event.
    const log = turn();
    const marker = log.last("hook.start");
    for (const type of ["hook.progress", "hook.end", "session.info", 7, undefined]) {
      const decoy = { ...marker, type, data: { ...marker.data, note: "written at hook.start" } } as unknown as Event;
      const text = log.replace(marker, decoy).text;
      expect(text, String(type)).toContain("hook.start");
      expect(read(text), String(type)).toEqual({ settled: false });
    }
    // The control: the same note on the hook.start itself.
    const noted = { ...marker, data: { ...marker.data, note: "written at hook.start" } };
    expect(read(log.replace(marker, noted))).toEqual({ settled: true, lastMessage: "final" });
  });

  it("finds the stop by the PascalCase payload's ISO timestamp and session_id, the same instant and session", () => {
    const pascal = {
      hook_event_name: "Stop",
      session_id: SESSION,
      timestamp: new Date(STAMP).toISOString(),
      transcript_path: "events.jsonl",
    };
    expect(read(turn(), pascal)).toEqual({ settled: true, lastMessage: "final" });
    expect(read(turn(), { ...pascal, timestamp: new Date(STAMP + 1).toISOString() })).toEqual({ settled: false });
  });

  it("never settles for a payload that states no instant", () => {
    const iso = new Date(STAMP).toISOString();
    for (const from of [
      { sessionId: SESSION },
      { ...payload, timestamp: "not a date" },
      { ...payload, timestamp: null },
      // A date without a zone, a bare year and a number as text each parse to
      // some instant, and none is one a hook.start states.
      { ...payload, timestamp: iso.slice(0, -1) },
      { ...payload, timestamp: iso.slice(0, 4) },
      { ...payload, timestamp: String(STAMP) },
      null,
      "payload",
      7,
      [STAMP],
    ]) {
      expect(read(turn(), from), JSON.stringify(from)).toEqual({ settled: false });
    }
  });

  it("never settles for a payload that states no session, or another session's", () => {
    // Every captured hook.start stated the payload's session in data.input.
    const { sessionId: _session, ...sessionless } = payload;
    for (const from of [
      sessionless,
      { ...payload, sessionId: "" },
      { ...payload, sessionId: 7 },
      { ...payload, sessionId: "another-session" },
      { ...sessionless, session_id: "another-session" },
    ]) {
      expect(read(turn(), from), JSON.stringify(from)).toEqual({ settled: false });
    }
    // And a hook.start that states none is no stop's marker.
    const log = turn();
    const marker = log.last("hook.start");
    const { sessionId: _input, ...input } = marker.data["input"] as Extra;
    expect(read(log.replace(marker, { ...marker, data: { ...marker.data, input } }))).toEqual({ settled: false });
    // The control: the session under either key is found.
    expect(read(turn(), { ...sessionless, session_id: SESSION })).toEqual({ settled: true, lastMessage: "final" });
  });

  it("gives each stop of a session its own prompt's reply", () => {
    const log = new Log().user("first prompt").step("0", "first reply");
    const first = log.stop(STAMP - 9_000);
    // As the first stop's own hook read it: its hook.end not yet written.
    expect(read(log, { ...payload, timestamp: STAMP - 9_000 })).toEqual({ settled: true, lastMessage: "first reply" });
    log.end(first).user("second prompt").step("0", "second reply");
    log.stop(STAMP);
    expect(read(log)).toEqual({ settled: true, lastMessage: "second reply" });
  });

  it("does not settle on a stop whose invocation has ended: an earlier stop's marker, its own not written yet", () => {
    // The reviewer's case: a stop that states an earlier stop's instant, read
    // before its own events are written. In the captures every earlier stop of
    // the agent in a read had its hook.end there, and no hook's read held its own.
    const log = new Log().user("first prompt").step("0", "first reply");
    const first = log.stop(STAMP);
    log.end(first).user("second prompt");
    log.add("assistant.turn_start", { turnId: "0" });
    expect(read(log)).toEqual({ settled: false });
    // Once the second stop's own events land, with the same instant, it is the one read.
    const whole = new Log().user("first prompt").step("0", "first reply");
    whole.end(whole.stop(STAMP)).user("second prompt").step("0", "second reply");
    whole.stop(STAMP, {}, { hookInvocationId: "invocation-second" });
    expect(read(whole)).toEqual({ settled: true, lastMessage: "second reply" });
    // The latest marker decides: with its invocation ended too, nothing is settled.
    whole.add("hook.end", { hookInvocationId: "invocation-second", hookType: "agentStop" });
    expect(read(whole)).toEqual({ settled: false });
    // Another invocation's hook.end, and a mention of this one that is not its hook.end, end nothing.
    const others = turn();
    const marker = others.last("hook.start");
    others.add("hook.end", { hookInvocationId: "another-invocation", hookType: "preToolUse" });
    others.add("session.info", { message: `hook.end of ${String(marker.data["hookInvocationId"])} is pending` });
    others.add("hook.start", { hookInvocationId: marker.data["hookInvocationId"], hookType: "notification" });
    expect(read(others)).toEqual({ settled: true, lastMessage: "final" });
    // A hook.end of this invocation half written is taken as written: the next look reads it whole.
    const partial = turn();
    const half = JSON.stringify({ type: "hook.end", data: { hookInvocationId: marker.data["hookInvocationId"] } });
    expect(read(partial.raw(half.slice(0, -1)))).toEqual({ settled: false });
  });

  it("reads the type and the invocation of what follows the marker from the parsed event, not from its text", () => {
    const invocation = `invocation-${STAMP}-top`;
    const after = (type: string, data: Extra) => {
      const log = turn();
      expect(log.last("hook.start").data["hookInvocationId"]).toBe(invocation);
      log.add(type, data);
      return log;
    };
    // A hook.start, not a hook.end, that carries the marker's invocation and
    // the words hook.end: only its type says it ends nothing.
    const started = after("hook.start", {
      hookInvocationId: invocation,
      hookType: "agentStop",
      note: "no hook.end yet",
    });
    expect(read(started)).toEqual({ settled: true, lastMessage: "final" });
    // A hook.end of another invocation that names this one in its content:
    // only the parsed id says whose it is.
    const another = after("hook.end", { hookInvocationId: "another-invocation", output: `after ${invocation}` });
    expect(read(another)).toEqual({ settled: true, lastMessage: "final" });
    // The control: the same event as this invocation's own hook.end.
    expect(read(after("hook.end", { hookInvocationId: invocation, note: "no hook.end yet" }))).toEqual({
      settled: false,
    });
  });

  it("does not settle while what follows the marker is half written, or written with escapes", () => {
    // The reviewer's inputs. No capture shows either: every kept read ended
    // with a newline, and its marker, where it held one, was its last line.
    const log = turn();
    const marker = log.last("hook.start");
    const invocation = marker.data["hookInvocationId"] as string;
    const ending = JSON.stringify({
      type: "hook.end",
      data: { hookInvocationId: invocation, hookType: "agentStop", success: true },
      id: "close",
      parentId: marker.id,
    });
    expect(read(log.text + `${ending}\n`)).toEqual({ settled: false });
    // The hook.end cut anywhere, the newline not yet written: a line not yet whole, whatever it will be.
    for (let cut = 1; cut <= ending.length; cut += 1) {
      expect(read(log.text + ending.slice(0, cut)), `cut at ${cut}`).toEqual({ settled: false });
    }
    // The same line written with an escape in its type, and in the invocation id.
    const escapedType = ending.replace('"hook.end"', '"hook\\u002eend"');
    const escapedId = ending.replace(invocation, invocation.replace("-", "\\u002d"));
    for (const escaped of [escapedType, escapedId]) {
      expect(escaped).not.toBe(ending);
      expect(JSON.parse(escaped)).toEqual(JSON.parse(ending));
      expect(read(log.text + `${escaped}\n`)).toEqual({ settled: false });
    }
    // Any other event, whole but for its newline, is a line half written too;
    // with the newline it is an event, and ends nothing.
    const info = JSON.stringify({ type: "session.info", data: { message: "written while the hook runs" } });
    expect(read(log.text + info)).toEqual({ settled: false });
    expect(read(log.text + `${info}\n`)).toEqual({ settled: true, lastMessage: "final" });
    // A whole line there that is no JSON object: what it was is not known.
    for (const line of ["not json", "7", "null", "[1,2]", '"hook.end"', `{"type":"session.info"`, ` ${info}`]) {
      expect(read(log.text + `${line}\n`), line).toEqual({ settled: false });
    }
    // Blank lines are not lines, and a carriage return before the newline is part of the newline.
    expect(read(`${log.text}\n\r\n  \n`)).toEqual({ settled: true, lastMessage: "final" });
    expect(read(`${log.text}  `)).toEqual({ settled: true, lastMessage: "final" });
    expect(read(log.text.replaceAll("\n", "\r\n"))).toEqual({ settled: true, lastMessage: "final" });
    expect(read(`${log.text}${ending}\r\n`)).toEqual({ settled: false });
  });

  it("does not settle on a marker the agent has gone on past, though its hook.end is missing", () => {
    // A later stop that shares an earlier one's instant, the earlier
    // hook.end lost: only what the agent wrote next says that stop is over.
    const sub = { agentId: SUB };
    const gone: [string, (log: Log) => unknown][] = [
      ["user.message", (log) => log.user("second prompt")],
      ["assistant.turn_start", (log) => log.add("assistant.turn_start", { turnId: "0" })],
      ["assistant.message", (log) => log.add("assistant.message", { content: "second reply", turnId: "0" })],
      ["assistant.turn_end", (log) => log.add("assistant.turn_end", { turnId: "0" })],
    ];
    for (const [name, write] of gone) {
      const log = turn();
      write(log);
      expect(read(log), name).toEqual({ settled: false });
    }
    // Another agent's events after the marker say nothing of this agent's stop.
    const beside = turn();
    beside.user("to the subagent", sub).step("0", "sub reply", sub);
    expect(read(beside)).toEqual({ settled: true, lastMessage: "final" });
    // And the top-level agent's say nothing of a subagent's.
    const under = new Log().step("0", "sub reply", sub);
    under.stop(STAMP, sub);
    under.user("to the parent").step("0", "parent reply");
    expect(read(under, subPayload)).toEqual({ settled: true, lastMessage: "sub reply" });
  });

  it("declines a marker that states no invocation, without waiting for one", () => {
    // No capture shows one. Whether its hook has ended cannot be told, and
    // waiting would not change what the marker lacks: settled, and no message.
    const log = turn();
    const marker = log.last("hook.start");
    for (const hookInvocationId of [undefined, "", 7, null]) {
      const data = { ...marker.data, hookInvocationId };
      expect(read(log.replace(marker, { ...marker, data })), String(hookInvocationId)).toEqual({ settled: true });
    }
  });

  it("is absent when the stop's own prompt has no finished model step", () => {
    // The marker's parent is the prompt, not a turn end: an earlier prompt's reply is not this stop's.
    const log = new Log().user("first prompt").step("0", "first reply").user("second prompt");
    log.stop(STAMP);
    expect(read(log)).toEqual({ settled: true });
  });

  it("takes the continuation's reply after a blocked stop, and nothing when the continuation says nothing", () => {
    const blocked = () => {
      const log = new Log().user("go").step("0", "blocked reply");
      return log.end(log.stop(STAMP - 3_000)).user("block reason");
    };
    const continued = blocked().step("0", "continued reply");
    continued.stop(STAMP);
    expect(read(continued)).toEqual({ settled: true, lastMessage: "continued reply" });
    // The last text anywhere in the file is the blocked reply; the stop's own step is empty.
    const silent = blocked().step("0", "");
    silent.stop(STAMP);
    expect(read(silent)).toEqual({ settled: true });
  });

  it("is absent when the final step said nothing, though an earlier step of the turn had text", () => {
    const log = new Log().user("go").step("0", "preamble").step("1", "");
    log.stop(STAMP);
    expect(read(log)).toEqual({ settled: true });
  });

  it("reads a subagent's stop from its own events in the parent's file", () => {
    const sub = { agentId: SUB };
    const parentStamp = STAMP + 4_000;
    const log = new Log().user("go");
    log.add("assistant.turn_start", { turnId: "0" });
    const preamble = log.add("assistant.message", { content: "parent preamble", turnId: "0" });
    log.user("subagent prompt", sub).step("0", "sub reply", sub);
    const subStop = log.stop(STAMP, sub);
    // The subagent's agentStop, as its hook read the file: its own reply, not the parent's preamble.
    expect(read(log, subPayload)).toEqual({ settled: true, lastMessage: "sub reply" });
    // In the PascalCase format the agent is under agent_id.
    const pascal = {
      hook_event_name: "Stop",
      session_id: SUB,
      timestamp: new Date(STAMP).toISOString(),
      agent_id: SUB,
    };
    expect(read(log, pascal)).toEqual({ settled: true, lastMessage: "sub reply" });
    // The parent's: its own final reply.
    log.end(subStop, sub);
    log.add("assistant.turn_end", { turnId: "0" }, { parentId: preamble.id });
    log.step("1", "parent final");
    log.stop(parentStamp);
    expect(read(log, { ...payload, timestamp: parentStamp })).toEqual({ settled: true, lastMessage: "parent final" });
  });

  it("follows the links only through the stopping agent's own events", () => {
    const sub = { agentId: SUB };
    // A subagent's marker that links to its parent's turn end, and a turn end that links to the parent's message.
    const crossedEnd = new Log().step("0", "parent text");
    crossedEnd.stop(STAMP, sub);
    expect(read(crossedEnd, subPayload)).toEqual({ settled: true });
    const crossedMessage = new Log();
    crossedMessage.add("assistant.turn_start", { turnId: "0" }, sub);
    crossedMessage.add("assistant.message", { content: "parent text", turnId: "0" });
    crossedMessage.add("assistant.turn_end", { turnId: "0" }, sub);
    crossedMessage.stop(STAMP, sub);
    expect(read(crossedMessage, subPayload)).toEqual({ settled: true });
    // And a parent's marker that links to a subagent's step.
    const parent = new Log().step("0", "parent final").step("0", "sub reply", sub);
    parent.stop(STAMP);
    expect(read(parent)).toEqual({ settled: true });
    // The control: the subagent's own step, linked to by its own marker.
    const own = new Log().step("0", "parent text").step("0", "sub reply", sub);
    own.stop(STAMP, sub);
    expect(read(own, subPayload)).toEqual({ settled: true, lastMessage: "sub reply" });
  });

  it("tells two stops that share a millisecond apart by their agent", () => {
    const sub = { agentId: SUB };
    const other = { agentId: "another-subagent" };
    const otherPayload = { ...subPayload, sessionId: "another-subagent", agentId: "another-subagent" };
    // A subagent's stop, another subagent's and their parent's, at one instant
    // in the one file, in every order: each payload finds its own hook.start.
    for (const order of [
      [sub, {}, other],
      [other, {}, sub],
      [{}, sub, other],
      [{}, other, sub],
    ]) {
      const log = new Log().step("0", "parent final");
      const top = log.last("assistant.turn_end");
      log.step("0", "sub reply", sub);
      const subEnd = log.last("assistant.turn_end");
      log.step("0", "other reply", other);
      const otherEnd = log.last("assistant.turn_end");
      for (const agent of order) {
        const parentId = agent === sub ? subEnd.id : agent === other ? otherEnd.id : top.id;
        log.stop(STAMP, { ...agent, parentId });
      }
      const name = order.map((agent) => (agent as Extra)["agentId"] ?? "top").join(", ");
      expect(read(log, subPayload), `sub, order ${name}`).toEqual({ settled: true, lastMessage: "sub reply" });
      expect(read(log, payload), `parent, order ${name}`).toEqual({ settled: true, lastMessage: "parent final" });
      expect(read(log, otherPayload), `other, order ${name}`).toEqual({ settled: true, lastMessage: "other reply" });
    }
    // Another agent's hook.start at this instant does not settle a read for a
    // stop whose own is not written yet.
    const steps = () => new Log().step("0", "parent final").step("0", "sub reply", sub);
    const onlySub = steps();
    onlySub.stop(STAMP, sub);
    expect(read(onlySub, payload)).toEqual({ settled: false });
    expect(read(onlySub, otherPayload)).toEqual({ settled: false });
    const onlyTop = steps();
    onlyTop.stop(STAMP);
    expect(read(onlyTop, subPayload)).toEqual({ settled: false });
    // Nor does a hook.start that names the agent in one place only.
    const input = { sessionId: SUB, timestamp: STAMP };
    const topOnly = steps();
    topOnly.add("hook.start", { hookInvocationId: "i", hookType: "agentStop", input }, sub);
    const inputOnly = steps();
    inputOnly.add("hook.start", { hookInvocationId: "i", hookType: "agentStop", input: { ...input, agentId: SUB } });
    for (const log of [topOnly, inputOnly]) {
      expect(read(log, subPayload)).toEqual({ settled: false });
      expect(read(log, { ...payload, sessionId: SUB })).toEqual({ settled: false });
    }
  });

  it("reads an empty agent id as none: the top-level agent's stop", () => {
    for (const from of [
      { ...payload, agentId: "" },
      { hook_event_name: "Stop", session_id: SESSION, timestamp: new Date(STAMP).toISOString(), agent_id: "" },
      { ...payload, agentId: "", agent_id: SUB },
    ]) {
      // The last names an agent under the other key: its stop is not this file's top-level one.
      const expected =
        "agent_id" in from && from.agent_id === SUB ? { settled: false } : { settled: true, lastMessage: "final" };
      expect(read(turn(), from), JSON.stringify(from)).toEqual(expected);
    }
  });

  // POLICY FOR A SHAPE NO CAPTURE SHOWS, not captured behaviour. On the
  // Responses wire from 1.0.123 a step that says a text and calls a tool is
  // written as one assistant.message per output item, and such a step is
  // followed by the tool's run, never by a stop: every captured stopping step
  // held one assistant.message, with no tool request. So what a stop after a
  // step of several message events would mean is not known. The rule answers
  // with the one message the turn end links to and reads no other: here the
  // last item, whatever the items before it said.
  it("reads only the linked message of a step written as one event per output item (an unobserved stopping shape)", () => {
    const items = (first: string, second: string) => {
      const log = new Log().user("go");
      log.add("assistant.turn_start", { turnId: "0" });
      log.add("assistant.message", { content: first, turnId: "0", chunkIndex: 0, chunkCount: 2 });
      log.add("assistant.message", { content: second, turnId: "0", chunkIndex: 1, chunkCount: 2 });
      log.add("assistant.turn_end", { turnId: "0" });
      log.stop(STAMP);
      return log;
    };
    // A text item, then a call item whose content is "": the linked message is the empty one.
    expect(read(items("item text", ""))).toEqual({ settled: true });
    expect(read(items("first item", "second item"))).toEqual({ settled: true, lastMessage: "second item" });
  });

  it("reads only a string content, and never reasoning", () => {
    for (const content of [["text"], { text: "text" }, 7, null, true]) {
      const log = new Log().step("0", content);
      log.stop(STAMP);
      expect(read(log), JSON.stringify(content)).toEqual({ settled: true });
    }
    const reasoning = new Log().step("0", "", {}, { reasoningText: "thinking aloud" });
    reasoning.stop(STAMP);
    expect(read(reasoning)).toEqual({ settled: true });
    const beside = new Log().step("0", "said", {}, { reasoningText: "thinking aloud" });
    beside.stop(STAMP);
    expect(read(beside)).toEqual({ settled: true, lastMessage: "said" });
  });

  it("declines a stop that fired with a model step still open, rather than answer with the step before", () => {
    // No capture shows a stop here: in every one the hook.start's parent was
    // the turn end of the agent's last message. The marker of a stop that
    // fired inside a step links to no turn end, so nothing is read.
    const open = new Log().user("go").step("0", "Let me look", {}, { toolRequests: [{ name: "view" }] });
    open.add("assistant.turn_start", { turnId: "1" });
    open.stop(STAMP);
    expect(read(open)).toEqual({ settled: true });
    const unfinished = new Log().step("0", "finished");
    unfinished.add("assistant.turn_start", { turnId: "1" });
    unfinished.add("assistant.message", { content: "unfinished", turnId: "1" });
    unfinished.stop(STAMP);
    expect(read(unfinished)).toEqual({ settled: true });
  });

  it("answers from the links alone, whatever else the step holds or lacks", () => {
    // The reviewer's experiment on the captures: the final step's turn start
    // deleted. A scan back from the stop walked into the step before; the
    // links still lead to the stop's own message, or to none.
    const log = turn();
    const finalStart = log.last("assistant.turn_start");
    expect(read(log.without((event) => event === finalStart))).toEqual({ settled: true, lastMessage: "final" });
    const silent = new Log().user("go").step("0", "preamble").step("1", "");
    silent.stop(STAMP);
    const silentStart = silent.last("assistant.turn_start");
    expect(read(silent.without((event) => event === silentStart))).toEqual({ settled: true });
    // A bounded read that begins inside the step: its message, turn end and marker are enough.
    const tail = log.without((event) => event.id < log.last("assistant.message").id);
    expect(tail.events).toHaveLength(3);
    expect(read(tail)).toEqual({ settled: true, lastMessage: "final" });
  });

  it("is absent wherever a link is missing or leads elsewhere, and never reads the step before", () => {
    const log = turn();
    const marker = log.last("hook.start");
    const end = log.last("assistant.turn_end");
    const message = log.last("assistant.message");
    const viaToolResult = new Log().user("go").step("0", "preamble");
    const toolResult = viaToolResult.add(
      "tool.execution_complete",
      { result: "read" },
      { parentId: viaToolResult.last("assistant.message").id },
    );
    viaToolResult.stop(STAMP, { parentId: toolResult.id });
    const cases: [string, Log][] = [
      // The reviewer's experiments: the final step gone with its marker kept, then with its turn end kept too.
      ["the final step removed, its marker kept", log.without((event) => event.id >= "e0006" && event !== marker)],
      [
        "the final step removed, its turn end and marker kept",
        log.without((event) => event.id >= "e0006" && event !== marker && event !== end),
      ],
      ["the turn end removed", log.without((event) => event === end)],
      ["the message removed", log.without((event) => event === message)],
      ["a marker with no parent", log.replace(marker, { ...marker, parentId: undefined })],
      ["a marker whose parent is not an id", log.replace(marker, { ...marker, parentId: 7 } as unknown as Event)],
      ["a turn end with no parent", log.replace(end, { ...end, parentId: undefined })],
      ["a marker that links to the message", log.replace(marker, { ...marker, parentId: message.id })],
      [
        "a marker that links to the step's turn start",
        log.replace(marker, { ...marker, parentId: "e0006-8f2a-4c1d-9b7e" }),
      ],
      ["a turn end that links to the usage record", log.replace(end, { ...end, parentId: "e0007-8f2a-4c1d-9b7e" })],
      [
        "a turn end that links to the preamble's turn end",
        log.replace(end, { ...end, parentId: "e0005-8f2a-4c1d-9b7e" }),
      ],
      ["a message of another turn", log.replace(message, { ...message, data: { ...message.data, turnId: "0" } })],
      // Each type is checked on its own. A turn end that links to the prompt,
      // which is no assistant.message and does have text:
      ["a turn end that links to the prompt", log.replace(end, { ...end, parentId: "e0001-8f2a-4c1d-9b7e" })],
      // and a marker that links to an event that is no turn end, whose own
      // parent is a message with text.
      ["a marker that links to a tool's result, whose parent is the preamble", viaToolResult],
    ];
    for (const [name, broken] of cases) {
      expect(broken.text, name).toContain("preamble");
      expect(read(broken), name).toEqual({ settled: true });
    }
    // The linked turn end written after the marker is the agent gone on past
    // it: no message either, and not settled, since that stop is over.
    const late = new Log();
    late.events.push(...log.events.filter((event) => event !== end), end);
    expect(read(late)).toEqual({ settled: false });
    // Both state a turn, a string, in every captured pair (2,770 reads): a
    // pair where either does not, or where the two agree on something that
    // is no string, is a shape no capture shows, and is declined.
    const { turnId: _turn, ...unturned } = message.data;
    expect(read(log.replace(message, { ...message, data: unturned }))).toEqual({ settled: true });
    expect(read(log.replace(end, { ...end, data: {} }))).toEqual({ settled: true });
    const both = (turnId: unknown) =>
      log
        .replace(message, { ...message, data: { ...message.data, turnId } })
        .replace(end, { ...end, data: { turnId } });
    for (const turnId of [1, null, undefined, true]) {
      expect(read(both(turnId)), String(turnId)).toEqual({ settled: true });
    }
    // The control: the same replacement with a string.
    expect(read(both("turn-7"))).toEqual({ settled: true, lastMessage: "final" });
  });

  it("does not follow a link back past anything newer of the stopping agent", () => {
    // The reviewer's inputs: a blocked stop, its continuation, and a second
    // stop whose links are redirected to the first one's events. Both turns'
    // steps are turn "0", as in the captures, so the turn ids agree.
    const continued = (redirect: "nothing" | "the marker" | "the turn end") => {
      const log = new Log().user("first prompt").step("0", "first reply");
      const firstMessage = log.last("assistant.message");
      const firstEnd = log.last("assistant.turn_end");
      log.end(log.stop(STAMP - 3_000)).user("block reason");
      log.add("assistant.turn_start", { turnId: "0" });
      const message = log.add("assistant.message", { content: "continued", toolRequests: [], turnId: "0" });
      const end = log.add(
        "assistant.turn_end",
        { turnId: "0" },
        { parentId: redirect === "the turn end" ? firstMessage.id : message.id },
      );
      log.stop(STAMP, { parentId: redirect === "the marker" ? firstEnd.id : end.id });
      expect(log.text).toContain("first reply");
      return read(log);
    };
    expect(continued("nothing")).toEqual({ settled: true, lastMessage: "continued" });
    // The marker linked to the first stop's turn end, and the second turn end to the first stop's message.
    expect(continued("the marker")).toEqual({ settled: true });
    expect(continued("the turn end")).toEqual({ settled: true });

    // Each kind of event on its own, between the linked message and its turn
    // end, and between the turn end and the marker.
    const between = (line: (log: Log) => void, where: "before the turn end" | "after it") => {
      const log = new Log().user("go");
      log.add("assistant.turn_start", { turnId: "0" });
      const message = log.add("assistant.message", { content: "final", turnId: "0" });
      if (where === "before the turn end") line(log);
      const end = log.add("assistant.turn_end", { turnId: "0" }, { parentId: message.id });
      if (where === "after it") line(log);
      log.stop(STAMP, { parentId: end.id });
      return read(log);
    };
    for (const where of ["before the turn end", "after it"] as const) {
      for (const type of ["user.message", "assistant.turn_start", "assistant.message", "assistant.turn_end"]) {
        const data = { content: "newer", turnId: "0" };
        expect(
          between((log) => log.add(type, data), where),
          `${type} ${where}`,
        ).toEqual({ settled: true });
        // Another agent's is not the stopping agent's: one file holds a subagent's events and its parent's.
        expect(
          between((log) => log.add(type, data, { agentId: SUB }), where),
          `a subagent's ${type} ${where}`,
        ).toEqual({ settled: true, lastMessage: "final" });
      }
      // Hook events and everything else of the agent's start nothing newer.
      for (const type of [
        "hook.start",
        "hook.end",
        "session.info",
        "tool.execution_complete",
        "session.usage_record",
      ]) {
        expect(
          between((log) => log.add(type, { hookInvocationId: "another", hookType: "notification" }), where),
          `${type} ${where}`,
        ).toEqual({ settled: true, lastMessage: "final" });
      }
      // A line there that is no JSON object: what it was is not known.
      for (const line of ["not json", '{"type":"user.message"', "[]"]) {
        expect(
          between((log) => log.raw(line), where),
          `${line} ${where}`,
        ).toEqual({ settled: true });
      }
      expect(
        between((log) => log.raw("").raw("  "), where),
        `blank lines ${where}`,
      ).toEqual({ settled: true, lastMessage: "final" });
    }
    // A subagent's stop reads its own events alike: its parent's lie between, and its own newer ones decline it.
    const sub = { agentId: SUB };
    const nested = (newer: Extra) => {
      const log = new Log().user("subagent prompt", sub);
      log.add("assistant.turn_start", { turnId: "0" }, sub);
      const message = log.add("assistant.message", { content: "sub reply", turnId: "0" }, sub);
      log.add("user.message", { content: "newer" }, newer);
      const end = log.add("assistant.turn_end", { turnId: "0" }, { ...sub, parentId: message.id });
      log.stop(STAMP, { ...sub, parentId: end.id });
      return read(log, subPayload);
    };
    expect(nested({})).toEqual({ settled: true, lastMessage: "sub reply" });
    expect(nested(sub)).toEqual({ settled: true });
  });

  it("ignores the whole events that follow the stop's hook.start, short of its own hook.end", () => {
    // No capture shows anything written between a stop's hook.start and its
    // hook.end. Were something to land there while the hook runs (a background
    // agent's event, say), the links still say which message is the stop's.
    // Each such line is parsed: one that is not whole unsettles the read.
    const log = turn();
    log.add("session.info", { message: "written while the hook runs" });
    log.step("0", "another agent's reply", { agentId: "background" });
    expect(read(log)).toEqual({ settled: true, lastMessage: "final" });
  });

  // POLICY, not captured behaviour: no capture holds a line that does not
  // parse. A line that mentions a linked id and does not parse sits where the
  // linked event should be, so the link is not followed past it: the earlier
  // event of that id is not taken either.
  it("skips lines that are not events, and does not follow a link past an unparseable line that names it", () => {
    const log = new Log()
      .raw("not json at all")
      .raw("7")
      .raw("null")
      .raw('"a string"')
      .raw("[1,2]")
      .user("go")
      .step("0", "preamble");
    log.add("some.future.event", { content: "not a message" });
    log.raw("").step("1", "final");
    log.add("another.future.event");
    const message = log.last("assistant.message");
    const end = log.last("assistant.turn_end");
    log.stop(STAMP, { parentId: end.id });
    expect(read(log)).toEqual({ settled: true, lastMessage: "final" });
    // Events whose data is not an object are passed over, not thrown on.
    // Later in the file than the marker, so each is met first on the way back to it.
    const odd = turn()
      .raw(JSON.stringify({ type: "hook.start", data: null }))
      .raw(JSON.stringify({ type: "hook.start", data: { hookType: "agentStop", input: "none" } }))
      .raw(JSON.stringify({ type: "hook.start", data: "agentStop" }));
    expect(read(odd)).toEqual({ settled: true, lastMessage: "final" });
    const said = odd.last("assistant.message");
    expect(read(odd.replace(said, JSON.stringify({ ...said, data: "final" })))).toEqual({ settled: true });
    expect(read(odd.replace(said, JSON.stringify({ type: said.type, id: said.id })))).toEqual({ settled: true });
    // The message's line cut off, and an earlier event of the same id just
    // before it: neither is read. The link stops at the cut line, and a line
    // that is no event between a message and the marker declines it as well.
    const earlier = { ...message, data: { ...message.data, content: "an earlier event of that id" } };
    const cut = JSON.stringify(message).slice(0, -9);
    const at = log.events.indexOf(message);
    const broken = log.replace(message, cut);
    broken.events.splice(at, 0, earlier);
    expect(read(broken)).toEqual({ settled: true });
    // The control: without the cut line, that earlier event is the one the id leads to.
    const control = log.without((event) => event === message);
    control.events.splice(at, 0, earlier);
    expect(read(control)).toEqual({ settled: true, lastMessage: "an earlier event of that id" });
    // The same for the turn end's line.
    expect(read(log.replace(end, JSON.stringify(end).slice(0, -9)))).toEqual({ settled: true });
  });

  it("parses only the lines that could be the stop's own, whatever else a mebibyte holds", () => {
    // The reviewer's input: a mebibyte of two-byte lines, each of which throws
    // in JSON.parse. Parsing every line of it took 5 s on the capture host,
    // more than a hook's default process allowance. Counted, not timed.
    const junk = "x\n".repeat(524_288);
    expect(junk.length).toBe(1_048_576);
    const none: CopilotTranscriptCost = { parses: 0 };
    expect(read(junk, payload, none)).toEqual({ settled: false });
    expect(none.parses).toBe(0);
    // The stop's own three events after it: the marker, its turn end, its message.
    const settled: CopilotTranscriptCost = { parses: 0 };
    expect(read(junk + turn().text, payload, settled)).toEqual({ settled: true, lastMessage: "final" });
    expect(settled.parses).toBe(3);
    // A long session read before this stop's events land: each earlier stop's
    // marker is parsed, and no other line of the valid events between them.
    const long = new Log();
    for (let stop = 0; stop < 40; stop += 1) {
      long.user(`prompt ${stop}`).step("0", `reply ${stop}`);
      long.end(long.stop(STAMP - 1_000 * (40 - stop)));
    }
    const lines = long.text.split("\n").length - 1;
    expect(lines).toBe(40 * 7);
    const unsettled: CopilotTranscriptCost = { parses: 0 };
    expect(read(long, payload, unsettled)).toEqual({ settled: false });
    expect(unsettled.parses).toBe(40);
    // Lines that mention hook.start in their text are not markers, and cost no parse without agentStop beside it.
    const mentions = `${JSON.stringify({ type: "tool.execution_complete", data: { result: "grep hook.start" } })}\n`;
    const mentioned: CopilotTranscriptCost = { parses: 0 };
    expect(read(mentions.repeat(1_000), payload, mentioned)).toEqual({ settled: false });
    expect(mentioned.parses).toBe(0);
  });

  it("parses no line that is not wrapped in braces, and no more than its budget of those that are", () => {
    expect(STOP_TRANSCRIPT_PARSE_BUDGET).toBe(2_048);
    const counted = (text: string, from: unknown = payload) => {
      const cost: CopilotTranscriptCost = { parses: 0 };
      return { result: read(text, from, cost), parses: cost.parses };
    };
    // The reviewer's input: a mebibyte of lines that each mention hook.start
    // and agentStop, and so each were parsed, and threw. None is an object.
    const bare = "hook.startagentStop\n".repeat(52_428);
    expect(bare.length).toBeGreaterThan(1_048_000);
    expect(counted(bare)).toEqual({ result: { settled: false }, parses: 0 });
    // The same with an opening brace and no closing one, and the reverse.
    expect(counted('{"hook.start":"agentStop"\n'.repeat(40_329))).toEqual({ result: { settled: false }, parses: 0 });
    expect(counted('"hook.start":"agentStop"}\n'.repeat(40_329))).toEqual({ result: { settled: false }, parses: 0 });
    // Wrapped in braces and still not JSON: each costs a parse, and the call
    // stops at its budget, with no marker accepted: not settled.
    const braced = '{"hook.start":"agentStop"]}\n';
    expect(() => JSON.parse(braced)).toThrow();
    expect(counted(braced.repeat(37_449))).toEqual({
      result: { settled: false },
      parses: STOP_TRANSCRIPT_PARSE_BUDGET,
    });
    // Valid events that are other stops' markers spend it alike.
    const stops = new Log();
    for (let stop = 0; stop < STOP_TRANSCRIPT_PARSE_BUDGET + 50; stop += 1) stops.stop(STAMP - 1 - stop);
    expect(counted(stops.text)).toEqual({ result: { settled: false }, parses: STOP_TRANSCRIPT_PARSE_BUDGET });
    // One budget for the whole call. With the marker accepted and the budget
    // spent on the lines after it, the answer is settled, and no message:
    // the marker, then 2,047 of the events behind it.
    const info = `${JSON.stringify({ type: "session.info", data: {} })}\n`;
    const trailing = (lines: number) => counted(turn().text + info.repeat(lines));
    expect(trailing(STOP_TRANSCRIPT_PARSE_BUDGET)).toEqual({
      result: { settled: true },
      parses: STOP_TRANSCRIPT_PARSE_BUDGET,
    });
    // The marker, the lines after it and the two links come to the budget exactly here, and are all read.
    expect(trailing(STOP_TRANSCRIPT_PARSE_BUDGET - 3)).toEqual({
      result: { settled: true, lastMessage: "final" },
      parses: STOP_TRANSCRIPT_PARSE_BUDGET,
    });
    // One more line, and the last link is not followed.
    expect(trailing(STOP_TRANSCRIPT_PARSE_BUDGET - 2)).toEqual({
      result: { settled: true },
      parses: STOP_TRANSCRIPT_PARSE_BUDGET,
    });
    // And on the lines between the linked message and the marker.
    const wide = new Log().user("go");
    wide.add("assistant.turn_start", { turnId: "0" });
    const message = wide.add("assistant.message", { content: "final", turnId: "0" });
    const end = wide.add("assistant.turn_end", { turnId: "0" }, { parentId: message.id });
    for (let line = 0; line < STOP_TRANSCRIPT_PARSE_BUDGET; line += 1) wide.raw(info.trimEnd());
    wide.stop(STAMP, { parentId: end.id });
    expect(counted(wide.text)).toEqual({ result: { settled: true }, parses: STOP_TRANSCRIPT_PARSE_BUDGET });
  });

  it("reads the captured transcripts as their canonicals record", () => {
    for (const stem of [
      "turn-stop-transcript",
      "turn-stop-transcript-early",
      "turn-stop-transcript-empty",
      "turn-stop-pascal-transcript",
      "turn-stop-subagent-transcript",
    ]) {
      const load = (kind: string) =>
        JSON.parse(readFileSync(resolve(FIXTURES, `${stem}.${kind}.json`), "utf8")) as Record<string, unknown>;
      const cost: CopilotTranscriptCost = { parses: 0 };
      const result = readCopilotStopTranscript(load("enrichment")["transcript"] as string, load("input"), cost);
      expect(result.settled, stem).toBe(stem !== "turn-stop-transcript-early");
      expect(result.settled ? result.lastMessage : undefined, stem).toBe(load("canonical")["lastMessage"]);
      // The marker and the two events it links to; the early read holds no marker to parse.
      expect(cost.parses, stem).toBe(result.settled ? 3 : 0);
    }
  });
});

describe("a stop payload's transcript path, instant and identity", () => {
  it("reads the path under either format's key", () => {
    expect(copilotTranscriptPath({ transcriptPath: "a.jsonl" })).toBe("a.jsonl");
    expect(copilotTranscriptPath({ transcript_path: "b.jsonl" })).toBe("b.jsonl");
    for (const none of [{}, { transcriptPath: "" }, { transcriptPath: 7 }, { transcript_path: null }, null, "x"]) {
      expect(copilotTranscriptPath(none), JSON.stringify(none)).toBeUndefined();
    }
  });

  it("reads the instant as milliseconds from a number or an ISO string", () => {
    expect(copilotStopStamp({ timestamp: STAMP })).toBe(STAMP);
    expect(copilotStopStamp({ timestamp: new Date(STAMP).toISOString() })).toBe(STAMP);
    expect(copilotStopStamp({ timestamp: "soon" })).toBeUndefined();
    expect(copilotStopStamp({})).toBeUndefined();
  });

  it("reads only a finite number, or a date and time that states its zone", () => {
    const iso = new Date(STAMP).toISOString();
    // The captured form ends in Z; an offset states the zone as well.
    expect(copilotStopStamp({ timestamp: iso.replace("Z", "+00:00") })).toBe(STAMP);
    expect(copilotStopStamp({ timestamp: iso.replace("Z", "-0600") })).toBe(STAMP + 6 * 3_600_000);
    // Date.parse reads each of these as some instant: the host's zone for a
    // string without one, midnight for a date or a bare year. No hook.start
    // states that instant, so a stop would wait out its bound for nothing.
    const zoneless = [iso.slice(0, -1), iso.slice(0, 10), iso.slice(0, 4)];
    for (const loose of zoneless) expect(Number.isNaN(Date.parse(loose)), `Date.parse reads ${loose}`).toBe(false);
    for (const loose of [...zoneless, String(STAMP), `${iso} `, "Dec 19, 2026"]) {
      expect(copilotStopStamp({ timestamp: loose }), loose).toBeUndefined();
    }
    for (const number of [Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NaN]) {
      expect(copilotStopStamp({ timestamp: number }), String(number)).toBeUndefined();
    }
  });

  it("identifies a stop by its instant, its session and its agent, and not without the first two", () => {
    expect(copilotStopIdentity(payload)).toEqual({ stamp: STAMP, sessionId: SESSION });
    expect(copilotStopIdentity(subPayload)).toEqual({ stamp: STAMP, sessionId: SUB, agentId: SUB });
    const pascal = { session_id: SESSION, agent_id: SUB, timestamp: new Date(STAMP).toISOString() };
    expect(copilotStopIdentity(pascal)).toEqual({ stamp: STAMP, sessionId: SESSION, agentId: SUB });
    // An empty agent id names none.
    expect(copilotStopIdentity({ ...payload, agentId: "" })).toEqual({ stamp: STAMP, sessionId: SESSION });
    for (const unusable of [
      { timestamp: STAMP },
      { sessionId: SESSION },
      { sessionId: "", timestamp: STAMP },
      { sessionId: 7, timestamp: STAMP },
      { sessionId: SESSION, timestamp: "2026" },
      null,
      "payload",
    ]) {
      expect(copilotStopIdentity(unusable), JSON.stringify(unusable)).toBeUndefined();
    }
  });
});
