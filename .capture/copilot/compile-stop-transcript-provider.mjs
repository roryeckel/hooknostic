#!/usr/bin/env node
// Compile the stop-transcript-provider-probe.mjs runs under
// captured/stop-transcript-provider/<build>/<run>/ into
// stop-transcript-provider-observations.json, a file of their own: the
// loopback runs' stop-transcript-observations.json holds none of them. One
// entry per platform and build: per case what every stop's first read held,
// when the read that held the stop's own hook.start came, whether the rule's
// answer was what `-p` printed and what the events' own links lead to; per
// model step how long the reply streamed and what the transcript gained
// meanwhile; the event sequence of one session per case, the keys of the
// events the rule reads, and one example of each shape.
//
//   node .capture/copilot/compile-stop-transcript-provider.mjs [--replace]
//
// The capturing account's name becomes `user` in every path. The file is
// refused if that name survives, or if anything in it looks like an address of
// the provider: a URL, or an IPv4 address. The provider's key is not this
// script's to know; the probe searches each session for it before it keeps a
// record. Without --replace, a compile that finds no run, or would drop a
// build or case the committed file holds, writes nothing.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { redactAccount } from "./stop-transcript.mjs";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const ROOT = join(HERE, "captured", "stop-transcript-provider");
const OUT = join(HERE, "stop-transcript-provider-observations.json");
const REPLACE = process.argv.includes("--replace");
const ACCOUNT = process.env.HOOKNOSTIC_CAPTURE_ACCOUNT ?? userInfo().username;

const numeric = (a, b) => a.localeCompare(b, "en", { numeric: true });
/** How often each value occurred, as text: `true 3/3`. Null is "absent". */
const tally = (values) => {
  const counts = new Map();
  for (const value of values) {
    const key = value === null || value === undefined ? "absent" : String(value);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts]
    .sort(([, a], [, b]) => b - a)
    .map(([key, count]) => `${key} ${count}/${values.length}`)
    .join(", ");
};
/** The smallest and largest of the numbers in `values`, as text: `65-73`. */
const range = (values) => {
  const known = values.filter((value) => typeof value === "number").map((value) => Math.round(value));
  return known.length === 0 ? null : `${Math.min(...known)}-${Math.max(...known)}`;
};
const inlined = [];
const inline = (value) => ({ __inline: inlined.push(JSON.stringify(value)) - 1 });

/** One event as a short line: its type, its step, and what it holds. */
function line(event, markers) {
  const data = event.data ?? {};
  const named = (text) => Object.entries(markers).find(([, marker]) => String(text).includes(marker))?.[0];
  const parts = [event.agentId === undefined ? event.type : `sub:${event.type}`];
  if (data.turnId !== undefined) parts.push(`turnId=${data.turnId}`);
  if (event.type === "assistant.message") {
    // A long text was cut when the session's record was written, its length noted at the cut.
    const cut = /\[(\d+) chars\]$/.exec(String(data.content));
    const chars = cut === null ? String(data.content).length : Number(cut[1]);
    parts.push(data.content === "" ? 'content=""' : `content=<${chars} chars${named(data.content) === undefined ? "" : `, holding ${named(data.content)}`}>`);
    if ((data.toolRequests ?? []).length > 0) parts.push(`tools=${data.toolRequests.map((request) => request.name).join("+")}`);
    if (typeof data.reasoningText === "string") parts.push("reasoningText");
  }
  if (event.type === "hook.start" || event.type === "hook.end") parts.push(`hookType=${data.hookType}`);
  if (event.type === "session.error") parts.push(`errorType=${data.errorType}`);
  return parts.join(" ");
}
const QUIET = new Set(["session.tool_baseline", "session.usage_checkpoint", "system.message", "instruction.update", "session.context_changed", "session.model_change"]);

const builds = existsSync(ROOT) ? readdirSync(ROOT).sort(numeric) : [];
const runsOf = Object.fromEntries(
  builds.map((version) => [
    version,
    readdirSync(join(ROOT, version))
      .filter((run) => existsSync(join(ROOT, version, run, "summary.json")))
      .sort()
      .map((run) => ({ run, summary: JSON.parse(readFileSync(join(ROOT, version, run, "summary.json"), "utf8")) })),
  ]),
);
const platforms = [...new Set(Object.values(runsOf).flatMap((list) => list.map((entry) => entry.summary.platform)))].sort((a, b) => (a === "win32" ? -1 : b === "win32" ? 1 : a.localeCompare(b)));
const compiled = [];
for (const platform of platforms) {
  for (const version of builds) {
    const runs = runsOf[version].filter((entry) => entry.summary.platform === platform);
    if (runs.length === 0) continue;
    const byCase = {};
    const sequences = {};
    const keys = {};
    const shapes = {};
    for (const { run, summary } of runs) {
      for (const session of summary.sessions) {
        const observation = JSON.parse(readFileSync(join(ROOT, version, run, `${session.label}.json`), "utf8"));
        (byCase[observation.case] ??= []).push(observation);
        const events = observation.transcript?.events ?? [];
        for (const event of events) {
          if (!/^(assistant\.(message|turn_start|turn_end)|user\.message|hook\.start|session\.usage_record)$/.test(event.type)) continue;
          const held = (keys[event.type] ??= { top: new Set(), data: new Set() });
          for (const key of Object.keys(event)) held.top.add(key);
          for (const key of Object.keys(event.data ?? {})) held.data.add(key);
        }
        if (sequences[observation.case] !== undefined) continue;
        sequences[observation.case] = events.filter((event) => !QUIET.has(event.type)).map((event) => line(event, observation.markers));
        const pick = (name, test) => {
          const found = events.find(test);
          if (found !== undefined && shapes[name] === undefined) shapes[name] = found;
        };
        if (observation.case === "preamble-tool") {
          pick("assistant.message, text beside a tool call, with reasoning", (event) => event.type === "assistant.message" && (event.data.toolRequests ?? []).length > 0);
          pick("assistant.message, the final reply, with reasoning", (event) => event.type === "assistant.message" && (event.data.toolRequests ?? []).length === 0);
          pick("session.usage_record of a streamed step", (event) => event.type === "session.usage_record");
          pick("hook.start of the stop", (event) => event.type === "hook.start");
        }
      }
    }
    const cases = {};
    const all = Object.values(byCase).flat();
    const stopsOf = (sessions) => sessions.flatMap((session) => session.stops);
    const stopRow = (stops) => ({
      stops: stops.length,
      outcome: tally(stops.map((stop) => stop.outcome)),
      hookProcessStartAfterStampMs: range(stops.map((stop) => stop.processStartAfterStampMs)),
      firstReadAfterStampMs: range(stops.map((stop) => stop.readAfterStampMs)),
      hookStartReadableAfterStampMs: range(stops.map((stop) => stop.settledAfterStampMs)),
      appendedAfterTheHookStart: tally(stops.map((stop) => stop.appendedAfterSettled)),
      firstReadNaive: tally(stops.map((stop) => (stop.atStart === null ? "<no file>" : stop.atStart.naive === null ? "absent" : stop.atStart.naive === stop.ruleAnswer ? "this stop's reply" : "an earlier message"))),
      ruleAnswerChars: range(stops.map((stop) => stop.ruleAnswer?.length)),
      replyHoldsTheAskedMarker: tally(stops.map((stop) => stop.replyHoldsAskedMarker)),
      printedEqualsRuleAnswer: tally(stops.map((stop) => stop.printed?.equals)),
      printedEndsWithRuleAnswer: tally(stops.map((stop) => stop.printed?.endsWith)),
      linkedMessageEqualsRuleAnswer: tally(stops.map((stop) => stop.ruleEqualsLinked)),
      linksAgreeOnTheSettledRead: tally(stops.map((stop) => stop.settled?.chain)),
    });
    for (const [name, sessions] of Object.entries(byCase)) {
      const steps = sessions.flatMap((session) => session.steps);
      const processes = sessions.flatMap((session) => session.processes);
      // The usage record each step's stream left, in order.
      const usage = sessions.flatMap((session) => (session.transcript?.events ?? []).filter((event) => event.type === "session.usage_record").map((event) => event.data?.usage ?? {}));
      cases[name] = {
        sessions: sessions.length,
        exits: tally(sessions.map((session) => session.processes.map((entry) => entry.exit).join(","))),
        stopsPerSession: tally(sessions.map((session) => session.stops.length)),
        ...stopRow(stopsOf(sessions)),
        modelSteps: steps.length,
        assistantMessagesPerStep: tally(steps.map((step) => step.messages.length)),
        stepShapes: tally(steps.map((step) => step.messages.map((message) => `${message.contentLength === 0 ? "no text" : "text"}${message.toolRequests.length > 0 ? `+${message.toolRequests.join("+")}` : ""}`).join(" | "))),
        stepMs: range(steps.map((step) => step.ms)),
        streamMs: range(usage.map((entry) => entry.duration)),
        timeToFirstTokenMs: range(usage.map((entry) => entry.timeToFirstTokenMs)),
        outputTokens: range(usage.map((entry) => entry.outputTokens)),
        reasoningTokens: range(usage.map((entry) => entry.reasoningTokens)),
        contentIsAString: tally(steps.flatMap((step) => step.messages.map((message) => message.contentIsString))),
        messagesWithReasoningText: tally(steps.flatMap((step) => step.messages.map((message) => message.reasoningTextLength !== null))),
        thinkTagInContent: tally(steps.flatMap((step) => step.messages.map((message) => message.thinkTagInContent))),
        // The transcript, watched while each process ran.
        writesPerProcess: tally(processes.map((entry) => entry.watched.writes)),
        writesThatWereNotAppends: processes.reduce((sum, entry) => sum + entry.watched.writesThatWereNotAppends, 0),
        writesEndingMidLine: processes.reduce((sum, entry) => sum + entry.watched.writesEndingMidLine, 0),
        assistantMessageSeenAfterItsTimestampMs: range(processes.flatMap((entry) => entry.watched.assistantMessages.map((message) => message.lagMs))),
        eventTypesSeen: [...new Set(processes.flatMap((entry) => entry.watched.types))].sort().join(", "),
      };
    }
    const processes = all.flatMap((session) => session.processes);
    const reads = stopsOf(all).flatMap((stop) => [stop.start, ...stop.changes, stop.later].filter((read) => read.exists && read.file !== undefined));
    compiled.push({
      build: runs[0].summary.build,
      version,
      platform,
      provider: runs[0].summary.provider,
      runs: runs.length,
      discarded: runs.filter((entry) => entry.summary.discarded !== null).length,
      credentialFound: runs.filter((entry) => entry.summary.credentialFound !== null).length,
      totals: {
        sessions: all.length,
        processes: processes.length,
        processLogs: all.reduce((sum, session) => sum + (session.processes.at(-1)?.offline.logs ?? 0), 0),
        everyLogOffline: processes.every((entry) => entry.offline.offlineMode && entry.offline.noAuthenticatedHost && entry.offline.policySourceNone),
        noAccountInAnyLog: processes.every((entry) => entry.account?.failed === undefined),
        modelSteps: all.reduce((sum, session) => sum + session.steps.length, 0),
        readsKept: reads.length,
        readsEndingWithNewline: reads.filter((read) => read.endsWithNewline).length,
        readsWhereEveryLineParses: reads.filter((read) => read.everyLineParses).length,
        ...stopRow(stopsOf(all)),
      },
      cases,
      sequences,
      keys: Object.fromEntries(Object.entries(keys).sort(([a], [b]) => a.localeCompare(b)).map(([type, held]) => [type, { top: [...held.top].sort(), data: [...held.data].sort() }])),
      shapes,
    });
  }
}
if (compiled.length === 0) throw new Error(`no run under ${ROOT}; nothing written`);

if (!REPLACE && existsSync(OUT)) {
  const held = JSON.parse(readFileSync(OUT, "utf8"));
  const dropped = held.flatMap((entry) => {
    const now = compiled.find((candidate) => candidate.version === entry.version && candidate.platform === entry.platform);
    return Object.keys(entry.cases)
      .filter((name) => now === undefined || !Object.hasOwn(now.cases, name))
      .map((name) => `${entry.version} on ${entry.platform} ${name}`);
  });
  if (dropped.length > 0) throw new Error(`this compile would drop ${dropped.join(", ")}; pass --replace to mean it`);
}

const redacted = redactAccount(compiled, ACCOUNT);
const laidOut = redacted.map((entry) => ({
  ...entry,
  totals: inline(entry.totals),
  keys: Object.fromEntries(Object.entries(entry.keys).map(([type, value]) => [type, inline(value)])),
  shapes: Object.fromEntries(Object.entries(entry.shapes).map(([name, value]) => [name, inline(value)])),
}));
const text = `${JSON.stringify(laidOut, null, 2).replace(/\{\s*"__inline":\s*(\d+)\s*\}/g, (_, at) => inlined[Number(at)])}\n`;
if (text.toLowerCase().includes(ACCOUNT.toLowerCase())) throw new Error("the capturing account's name survived redaction; nothing written");
// Nothing that locates the provider: no URL, and no IPv4 address.
const address = text.match(/https?:\/\/[^\s"\\]+|\b(?:\d{1,3}\.){3}\d{1,3}\b/);
if (address !== null) throw new Error(`the file would hold something address-like (${address[0].slice(0, 12)}...); nothing written`);
writeFileSync(OUT, text);
console.log(`stop-transcript provider observations: ${compiled.map((entry) => `${entry.version} (${entry.platform})`).join(", ")} (${(text.length / 1024).toFixed(0)} KiB)`);
