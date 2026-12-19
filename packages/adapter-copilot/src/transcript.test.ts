import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { copilotStopStamp, copilotTranscriptPath, readCopilotStopTranscript } from "./transcript.js";

const FIXTURES = resolve(import.meta.dirname, "../../../fixtures/copilot/1.0");

// Every transcript below is CONSTRUCTED, not captured: the event types, keys
// and nesting are the ones the captures show (.capture/copilot/README.md,
// "Stop transcript"; the captured files are fixtures/copilot/1.0's
// turn-stop*-transcript enrichments), reduced to what the rule reads, to pin
// each branch of the rule on its own.

const STAMP = 1_797_640_079_391;
const SUB = "0aa6f6d2-5e3c-4d0c-9a5b-2f5c7d1e9b10";

type Extra = Record<string, unknown>;
const line = (type: string, data: Extra = {}, extra: Extra = {}): string => JSON.stringify({ type, data, ...extra });
const user = (content: string, extra: Extra = {}) => line("user.message", { content }, extra);
const turnStart = (turnId: string, extra: Extra = {}) => line("assistant.turn_start", { turnId }, extra);
const turnEnd = (turnId: string, extra: Extra = {}) => line("assistant.turn_end", { turnId }, extra);
const message = (content: unknown, extra: Extra = {}, data: Extra = {}) =>
  line("assistant.message", { content, toolRequests: [], ...data }, extra);
/**
 * A stop's hook.start: `data.input` is the camelCase payload, so a subagent's
 * carries its `agentId` there as well as at the top level, as every captured
 * one did.
 */
const hookStart = (timestamp: number, extra: Extra = {}, hookType = "agentStop") =>
  line(
    "hook.start",
    {
      hookType,
      input: { timestamp, stopReason: "end_turn", ...("agentId" in extra ? { agentId: extra["agentId"] } : {}) },
    },
    extra,
  );
/** One model step saying `content`. */
const step = (turnId: string, content: unknown, extra: Extra = {}) => [
  turnStart(turnId, extra),
  line("session.usage_record", { usage: {} }, extra),
  message(content, extra),
  turnEnd(turnId, extra),
];
const log = (...lines: (string | string[])[]) => `${lines.flat().join("\n")}\n`;
const payload = { timestamp: STAMP, transcriptPath: "C:\\session-state\\s\\events.jsonl" };
/** A subagent's stop payload: the same instant, with its agent. */
const subPayload = { ...payload, agentId: SUB, agentType: "explore", parentAgentId: "parent-session" };
const read = (text: string, from: unknown = payload) => readCopilotStopTranscript(text, from);

describe("readCopilotStopTranscript", () => {
  it("takes the final reply of the last model step, not the preamble before a tool call", () => {
    const text = log(user("go"), step("0", "preamble"), step("1", "final"), hookStart(STAMP));
    expect(read(text)).toEqual({ settled: true, lastMessage: "final" });
  });

  it("is not settled until the read holds this stop's own hook.start", () => {
    const turn = [user("go"), ...step("0", "preamble"), turnStart("1")];
    // The file as a hook that reads at once finds it: it ends before the final step.
    expect(read(log(turn))).toEqual({ settled: false });
    expect(read("")).toEqual({ settled: false });
    // An earlier stop's hook.start, and another hook's at the same instant, are not this stop's.
    expect(read(log(turn, hookStart(STAMP - 5_000)))).toEqual({ settled: false });
    expect(read(log(step("0", "final"), hookStart(STAMP, {}, "subagentStop")))).toEqual({ settled: false });
    expect(
      read(log(step("0", "final"), line("hook.end", { hookType: "agentStop", input: { timestamp: STAMP } }))),
    ).toEqual({ settled: false });
  });

  it("finds the stop by the PascalCase payload's ISO timestamp, the same instant", () => {
    const text = log(step("0", "final"), hookStart(STAMP));
    const pascal = {
      hook_event_name: "Stop",
      timestamp: new Date(STAMP).toISOString(),
      transcript_path: "events.jsonl",
    };
    expect(read(text, pascal)).toEqual({ settled: true, lastMessage: "final" });
    expect(read(text, { ...pascal, timestamp: new Date(STAMP + 1).toISOString() })).toEqual({ settled: false });
  });

  it("never settles for a payload that states no instant", () => {
    const text = log(step("0", "final"), hookStart(STAMP));
    const iso = new Date(STAMP).toISOString();
    for (const from of [
      {},
      { timestamp: "not a date" },
      { timestamp: null },
      // A date without a zone, a bare year and a number as text each parse to
      // some instant, and none is one a hook.start states.
      { timestamp: iso.slice(0, -1) },
      { timestamp: iso.slice(0, 4) },
      { timestamp: String(STAMP) },
      null,
      "payload",
      7,
      [STAMP],
    ]) {
      expect(read(text, from), JSON.stringify(from)).toEqual({ settled: false });
    }
  });

  it("gives each stop of a session its own prompt's reply", () => {
    const text = log(
      user("first prompt"),
      step("0", "first reply"),
      hookStart(STAMP - 9_000),
      line("hook.end", { hookType: "agentStop" }),
      user("second prompt"),
      step("0", "second reply"),
      hookStart(STAMP),
    );
    expect(read(text)).toEqual({ settled: true, lastMessage: "second reply" });
    // The first stop's payload, read later: still the first prompt's reply.
    expect(read(text, { timestamp: STAMP - 9_000 })).toEqual({ settled: true, lastMessage: "first reply" });
  });

  it("is absent when the stop's own prompt has no finished model step", () => {
    // A user.message after the last finished step: that step is an earlier prompt's.
    const text = log(user("first prompt"), step("0", "first reply"), user("second prompt"), hookStart(STAMP));
    expect(read(text)).toEqual({ settled: true });
    // And one inside the step, after its turn start.
    const inside = log(turnStart("0"), user("queued"), message("reply"), turnEnd("0"), hookStart(STAMP));
    expect(read(inside)).toEqual({ settled: true });
  });

  it("takes the continuation's reply after a blocked stop, and nothing when the continuation says nothing", () => {
    const blocked = [user("go"), ...step("0", "blocked reply"), hookStart(STAMP - 3_000), user("block reason", {})];
    expect(read(log(blocked, step("0", "continued reply"), hookStart(STAMP)))).toEqual({
      settled: true,
      lastMessage: "continued reply",
    });
    // The last text anywhere in the file is the blocked reply; the stop's own step is empty.
    expect(read(log(blocked, step("0", ""), hookStart(STAMP)))).toEqual({ settled: true });
  });

  it("is absent when the last step said nothing, though an earlier step of the turn had text", () => {
    const text = log(user("go"), step("0", "preamble"), step("1", ""), hookStart(STAMP));
    expect(read(text)).toEqual({ settled: true });
  });

  it("reads a subagent's stop from its own events in the parent's file", () => {
    const sub = { agentId: SUB };
    const parentStamp = STAMP + 4_000;
    const text = log(
      user("go"),
      turnStart("0"),
      message("parent preamble"),
      user("subagent prompt", sub),
      step("0", "sub reply", sub),
      hookStart(STAMP, sub),
      line("hook.end", { hookType: "agentStop" }, sub),
      turnEnd("0"),
      step("1", "parent final"),
      hookStart(parentStamp),
    );
    // The subagent's agentStop: its own reply, not the parent's preamble.
    expect(read(text, subPayload)).toEqual({ settled: true, lastMessage: "sub reply" });
    // In the PascalCase format the agent is under agent_id.
    const pascal = { hook_event_name: "Stop", timestamp: new Date(STAMP).toISOString(), agent_id: SUB };
    expect(read(text, pascal)).toEqual({ settled: true, lastMessage: "sub reply" });
    // The parent's: its own final reply.
    expect(read(text, { timestamp: parentStamp })).toEqual({ settled: true, lastMessage: "parent final" });
  });

  it("does not hand a parent whose final reply is empty its subagent's reply", () => {
    const sub = { agentId: SUB };
    const text = log(
      user("go"),
      turnStart("0"),
      message(""),
      user("subagent prompt", sub),
      step("0", "sub reply", sub),
      hookStart(STAMP - 2_000, sub),
      turnEnd("0"),
      step("1", ""),
      hookStart(STAMP),
    );
    expect(read(text)).toEqual({ settled: true });
  });

  it("does not hand a subagent its parent's text", () => {
    const sub = { agentId: SUB };
    // The subagent's last step is empty; the parent's events before and inside it have text.
    const text = log(
      step("0", "parent text"),
      user("subagent prompt", sub),
      turnStart("0", sub),
      message("parent text inside the subagent's step"),
      message("", sub),
      turnEnd("0", sub),
      hookStart(STAMP, sub),
    );
    expect(read(text, subPayload)).toEqual({ settled: true });
    // And a parent's stop does not read a subagent's step as its own.
    const parent = log(step("0", "parent final"), step("0", "sub reply", sub), hookStart(STAMP));
    expect(read(parent)).toEqual({ settled: true, lastMessage: "parent final" });
  });

  it("tells two stops that share a millisecond apart by their agent", () => {
    const sub = { agentId: SUB };
    const other = { agentId: "another-subagent" };
    const steps = [...step("0", "parent final"), ...step("0", "sub reply", sub), ...step("0", "other reply", other)];
    // A subagent's stop, another subagent's and their parent's, at one instant
    // in the one file, in every order: each payload finds its own hook.start.
    const stops = [hookStart(STAMP, sub), hookStart(STAMP), hookStart(STAMP, other)];
    for (const order of [
      [0, 1, 2],
      [2, 1, 0],
      [1, 0, 2],
      [1, 2, 0],
    ]) {
      const text = log(
        steps,
        order.map((at) => stops[at]!),
      );
      expect(read(text, subPayload), `sub, order ${order}`).toEqual({ settled: true, lastMessage: "sub reply" });
      expect(read(text, payload), `parent, order ${order}`).toEqual({ settled: true, lastMessage: "parent final" });
      expect(read(text, { ...subPayload, agentId: "another-subagent" }), `other, order ${order}`).toEqual({
        settled: true,
        lastMessage: "other reply",
      });
    }
    // Another agent's hook.start at this instant does not settle a read for a
    // stop whose own is not written yet.
    expect(read(log(steps, hookStart(STAMP, sub)), payload)).toEqual({ settled: false });
    expect(read(log(steps, hookStart(STAMP)), subPayload)).toEqual({ settled: false });
    expect(read(log(steps, hookStart(STAMP, other)), subPayload)).toEqual({ settled: false });
    // Nor does a hook.start that names the agent in one place only.
    const topOnly = line("hook.start", { hookType: "agentStop", input: { timestamp: STAMP } }, sub);
    const inputOnly = line("hook.start", { hookType: "agentStop", input: { timestamp: STAMP, agentId: SUB } });
    expect(read(log(steps, topOnly), subPayload)).toEqual({ settled: false });
    expect(read(log(steps, inputOnly), subPayload)).toEqual({ settled: false });
    expect(read(log(steps, topOnly), payload)).toEqual({ settled: false });
    expect(read(log(steps, inputOnly), payload)).toEqual({ settled: false });
  });

  it("reads an empty agent id as none: the top-level agent's stop", () => {
    const text = log(step("0", "final"), hookStart(STAMP));
    for (const from of [
      { ...payload, agentId: "" },
      { hook_event_name: "Stop", timestamp: new Date(STAMP).toISOString(), agent_id: "" },
      { ...payload, agentId: "", agent_id: SUB },
    ]) {
      // The last names an agent under the other key: its stop is not this file's top-level one.
      const expected =
        "agent_id" in from && from.agent_id === SUB ? { settled: false } : { settled: true, lastMessage: "final" };
      expect(read(text, from), JSON.stringify(from)).toEqual(expected);
    }
  });

  it("takes the last message with text of a step written as one event per output item", () => {
    // The Responses wire from 1.0.123: a text item, then a call item whose content is "".
    const text = log(
      user("go"),
      turnStart("0"),
      message("item text", {}, { chunkIndex: 0, chunkCount: 2 }),
      message("", {}, { chunkIndex: 1, chunkCount: 2 }),
      turnEnd("0"),
      hookStart(STAMP),
    );
    expect(read(text)).toEqual({ settled: true, lastMessage: "item text" });
    const two = log(turnStart("0"), message("first item"), message("second item"), turnEnd("0"), hookStart(STAMP));
    expect(read(two)).toEqual({ settled: true, lastMessage: "second item" });
  });

  it("reads only a string content, and never reasoning", () => {
    for (const content of [["text"], { text: "text" }, 7, null, true]) {
      expect(read(log(step("0", content), hookStart(STAMP))), JSON.stringify(content)).toEqual({ settled: true });
    }
    const reasoning = log(
      turnStart("0"),
      message("", {}, { reasoningText: "thinking aloud" }),
      turnEnd("0"),
      hookStart(STAMP),
    );
    expect(read(reasoning)).toEqual({ settled: true });
  });

  it("declines a stop that fired with a model step still open, rather than answer with the step before", () => {
    // No capture shows a stop here: in every one the hook.start followed the
    // turn end of the agent's last message. The step before the open one may
    // have said a preamble and called a tool, so its text is not the turn's.
    const preamble = [turnStart("0"), message("Let me look", {}, { toolRequests: [{ name: "view" }] }), turnEnd("0")];
    expect(read(log(user("go"), preamble, turnStart("1"), hookStart(STAMP)))).toEqual({ settled: true });
    expect(read(log(step("0", "finished"), turnStart("1"), message("unfinished"), hookStart(STAMP)))).toEqual({
      settled: true,
    });
    // The same turn once that step has ended is answered as ever.
    expect(read(log(user("go"), preamble, step("1", "final"), hookStart(STAMP)))).toEqual({
      settled: true,
      lastMessage: "final",
    });
    // Another agent's open step is not the stopping agent's: a subagent stops
    // while its parent's step, the one that called it, is still open.
    const sub = { agentId: SUB };
    const text = log(turnStart("0"), message("parent preamble"), step("0", "sub reply", sub), hookStart(STAMP, sub));
    expect(read(text, subPayload)).toEqual({ settled: true, lastMessage: "sub reply" });
  });

  it("ignores what follows the stop's hook.start", () => {
    const text = log(
      step("0", "final"),
      hookStart(STAMP),
      line("hook.end", { hookType: "agentStop" }),
      user("next prompt"),
      step("0", "next reply"),
    );
    expect(read(text)).toEqual({ settled: true, lastMessage: "final" });
  });

  it("is absent when the read does not hold the step's turn start", () => {
    // A bounded read that begins inside the step: its message and turn end, but not its turn start.
    const text = log(message("final"), turnEnd("1"), hookStart(STAMP));
    expect(read(text)).toEqual({ settled: true });
    // And with no finished step at all.
    expect(read(log(user("go"), hookStart(STAMP)))).toEqual({ settled: true });
    expect(read(log(hookStart(STAMP)))).toEqual({ settled: true });
  });

  it("skips lines that are not JSON objects, a trailing partial line among them, and unknown events", () => {
    const final = message("final");
    const text = [
      "not json at all",
      "7",
      "null",
      '"a string"',
      "[1,2]",
      turnStart("0"),
      line("some.future.event", { content: "not a message" }),
      "",
      final,
      '{"type":"assistant.message","data":{"content":"cut off',
      turnEnd("0"),
      line("another.future.event"),
      hookStart(STAMP),
      // The next event, half written when the hook read.
      '{"type":"hook.end","data":{"hookTy',
    ].join("\n");
    expect(read(text)).toEqual({ settled: true, lastMessage: "final" });
    // An event whose data is not an object is passed over, not thrown on.
    const odd = log(
      turnStart("0"),
      JSON.stringify({ type: "assistant.message", data: "text" }),
      JSON.stringify({ type: "assistant.message" }),
      JSON.stringify({ type: "hook.start", data: null }),
      JSON.stringify({ type: "hook.start", data: { hookType: "agentStop", input: "none" } }),
      turnEnd("0"),
      hookStart(STAMP),
    );
    expect(read(odd)).toEqual({ settled: true });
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
      const result = readCopilotStopTranscript(load("enrichment")["transcript"] as string, load("input"));
      expect(result.settled, stem).toBe(stem !== "turn-stop-transcript-early");
      expect(result.settled ? result.lastMessage : undefined, stem).toBe(load("canonical")["lastMessage"]);
    }
  });
});

describe("a stop payload's transcript path and instant", () => {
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
});
