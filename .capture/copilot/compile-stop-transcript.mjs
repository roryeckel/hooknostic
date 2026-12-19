#!/usr/bin/env node
// Compile the stop-transcript-probe.mjs runs under
// captured/stop-transcript/<build>/<run>/ into
// stop-transcript-observations.json: for each platform the runs were made on
// (each run's summary states its own: win32, linux) and each build, each case
// under each timing (the model's latency and the hook's delay), what every stop's first
// read held and what each rule yielded there and on the read that held the
// stop's own hook.start; per timing, when that read came; the event sequence
// of one session per case; and one example of each event shape the rules
// read. The capturing account's name
// becomes `user` in every path, and the file is refused if the name survives.
//
//   node .capture/copilot/compile-stop-transcript.mjs [--replace] [--from <dir>]
//
// The committed file is evidence its raw runs may no longer back (captured/ is
// git-ignored): without --replace, a compile that finds no run, or would drop
// a build or case the file holds, writes nothing. --from names another folder
// of runs laid out the same way.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { redactAccount } from "./stop-transcript.mjs";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const OUT = join(HERE, "stop-transcript-observations.json");
const REPLACE = process.argv.includes("--replace");
const fromAt = process.argv.indexOf("--from");
const ROOT = fromAt === -1 ? join(HERE, "captured", "stop-transcript") : resolve(process.argv[fromAt + 1] ?? "");
const ACCOUNT = process.env.HOOKNOSTIC_CAPTURE_ACCOUNT ?? userInfo().username;

const numeric = (a, b) => a.localeCompare(b, "en", { numeric: true });
/** How often each value occurred, as text: `final 5/5`, or `file-missing 4/5, not-yet-flushed 1/5`. Null is "absent". */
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
/** The smallest, median and largest of the numbers in `values`, as text: `64/70/79`. */
const spread = (values) => {
  const known = values.filter((value) => typeof value === "number").sort((a, b) => a - b);
  if (known.length === 0) return null;
  return `${known[0]}/${known[Math.floor(known.length / 2)]}/${known.at(-1)}`;
};

/**
 * A value written on one line in the file, however deep the rest is indented:
 * a stop's row, an event shape. `inlined` holds each one's text until the
 * file's text is put together.
 */
const inlined = [];
const inline = (value) => ({ __inline: inlined.push(JSON.stringify(value)) - 1 });

/** One event of a session's final transcript as a short line: who, type, step and what it said. */
function line(event, markers) {
  if (event.unparsed) return "<unparsed>";
  const data = event.data ?? {};
  const name = (text) => Object.entries(markers).find(([, marker]) => marker === text)?.[0];
  const parts = [event.agentId === undefined ? event.type : `sub:${event.type}`];
  if (data.turnId !== undefined) parts.push(`turnId=${data.turnId}`);
  if (event.type === "assistant.message") {
    parts.push(data.content === "" ? 'content=""' : `content=${name(data.content) ?? "<other text>"}`);
    if ((data.toolRequests ?? []).length > 0) parts.push(`tools=${data.toolRequests.map((request) => request.name).join("+")}`);
    if (data.chunkCount !== undefined) parts.push(`chunk=${data.chunkIndex + 1}/${data.chunkCount}`);
  }
  if (event.type === "user.message") {
    const content = String(data.content);
    parts.push(
      name(data.content) !== undefined
        ? `content=${name(data.content)}`
        : /block-reason/.test(content)
          ? "content=<the block's reason>"
          : /previous response was empty/i.test(content)
            ? "content=<Copilot's own: your previous response was empty>"
            : "content=<prompt>",
    );
    if (event.__copilotAgentStopContinuation !== undefined) parts.push("__copilotAgentStopContinuation");
    if (data.source !== undefined) parts.push("source=agent-<parent session>");
  }
  if (event.type === "hook.start" || event.type === "hook.end") parts.push(`hookType=${data.hookType}`);
  if (event.type === "session.error") parts.push(`errorType=${data.errorType}${data.errorCode === undefined ? "" : ` errorCode=${data.errorCode}`}${data.statusCode === undefined ? "" : ` statusCode=${data.statusCode}`}`);
  return parts.join(" ");
}

/** Event types that say nothing about a turn's text, left out of a sequence. */
const QUIET = new Set(["session.tool_baseline", "session.usage_record", "session.usage_checkpoint", "system.message", "instruction.update", "session.context_changed", "session.model_change", "subagent.configured", "subagent.selected"]);

/** The sorted keys of each event type's top level and `data`, for the events the rules read. */
function keysOf(events) {
  const kinds = {};
  for (const event of events) {
    if (event.unparsed || !/^(assistant\.(message|turn_start|turn_end)|user\.message|hook\.start)$/.test(event.type)) continue;
    const kind = `${event.agentId === undefined ? "" : "subagent "}${event.type}`;
    const entry = (kinds[kind] ??= { top: new Set(), data: new Set() });
    for (const key of Object.keys(event)) entry.top.add(key);
    for (const key of Object.keys(event.data ?? {})) entry.data.add(key);
  }
  return Object.fromEntries(Object.entries(kinds).map(([kind, entry]) => [kind, { top: [...entry.top].sort(), data: [...entry.data].sort() }]));
}

const builds = existsSync(ROOT) ? readdirSync(ROOT).sort(numeric) : [];
/** Each build's runs, with the platform each run's own summary states. */
const runsOf = Object.fromEntries(
  builds.map((version) => [
    version,
    readdirSync(join(ROOT, version))
      .filter((run) => existsSync(join(ROOT, version, run, "summary.json")))
      .sort()
      .map((run) => ({ run, platform: JSON.parse(readFileSync(join(ROOT, version, run, "summary.json"), "utf8")).platform })),
  ]),
);
// One entry per platform and build, Windows' first: a build's Windows and
// Linux runs are never counted together.
const platforms = [...new Set(Object.values(runsOf).flatMap((list) => list.map((entry) => entry.platform)))].sort((a, b) => (a === "win32" ? -1 : b === "win32" ? 1 : a.localeCompare(b)));
const compiled = [];
for (const platform of platforms) for (const version of builds) {
  const runs = runsOf[version].filter((entry) => entry.platform === platform).map((entry) => entry.run);
  if (runs.length === 0) continue;
  const groups = {};
  const shapes = {};
  const keys = {};
  const sequences = {};
  const payloads = {};
  let build;
  const discarded = [];
  for (const run of runs) {
    const summary = JSON.parse(readFileSync(join(ROOT, version, run, "summary.json"), "utf8"));
    build = summary.build;
    if (summary.discarded !== null) discarded.push({ run, ...summary.discarded });
    for (const session of summary.sessions) {
      const observation = JSON.parse(readFileSync(join(ROOT, version, run, `${session.label}.json`), "utf8"));
      if (observation.discarded) continue;
      const timing = `latency ${observation.latencyMs} ms, hook delay ${observation.hookDelayMs} ms`;
      const group = ((groups[timing] ??= {})[observation.case] ??= { wire: observation.wire, modelId: observation.modelId, surface: observation.surface ?? "headless", entries: Object.keys(observation.hooks), mode: observation.mode, sessions: [] });
      group.sessions.push(observation);
      // One sequence, one set of keys and the shapes, from the first session of each case at the real-turn timing.
      if (observation.latencyMs > 0 && observation.hookDelayMs === 0 && sequences[observation.case] === undefined) {
        const events = observation.transcripts.flatMap((transcript) => transcript.events);
        sequences[observation.case] = {
          transcripts: observation.transcripts.length,
          events: events.filter((event) => !QUIET.has(event.type)).map((event) => line(event, observation.markers)),
        };
        for (const [kind, entry] of Object.entries(keysOf(events))) {
          const held = (keys[kind] ??= { top: new Set(), data: new Set() });
          for (const key of entry.top) held.top.add(key);
          for (const key of entry.data) held.data.add(key);
        }
        const pick = (name, test) => {
          const found = events.find((event) => !event.unparsed && test(event));
          if (found !== undefined && shapes[name] === undefined) shapes[name] = found;
        };
        if (observation.case === "preamble-tool-text") {
          pick("user.message", (event) => event.type === "user.message");
          pick("assistant.turn_start", (event) => event.type === "assistant.turn_start");
          pick("assistant.message, text beside a tool call (completions)", (event) => event.type === "assistant.message" && (event.data.toolRequests ?? []).length > 0);
          pick("assistant.message, the final text (completions)", (event) => event.type === "assistant.message" && (event.data.toolRequests ?? []).length === 0);
          pick("assistant.turn_end", (event) => event.type === "assistant.turn_end");
          pick("hook.start of the top-level agentStop", (event) => event.type === "hook.start" && event.data.hookType === "agentStop");
          pick("hook.end", (event) => event.type === "hook.end");
        }
        if (observation.case === "subagent") {
          pick("subagent assistant.turn_start", (event) => event.type === "assistant.turn_start" && event.agentId !== undefined);
          pick("subagent assistant.message", (event) => event.type === "assistant.message" && event.agentId !== undefined);
          pick("subagent assistant.turn_end", (event) => event.type === "assistant.turn_end" && event.agentId !== undefined);
          pick("hook.start of the subagent's agentStop", (event) => event.type === "hook.start" && event.agentId !== undefined);
          pick("subagent user.message", (event) => event.type === "user.message" && event.agentId !== undefined);
        }
        if (observation.case === "block-once") pick("user.message of a block's continuation", (event) => event.type === "user.message" && /block-reason/.test(String(event.data.content)));
        if (observation.case === "empty-final") {
          pick("assistant.message with empty content", (event) => event.type === "assistant.message" && event.data.content === "");
          pick("user.message after an empty reply", (event) => event.type === "user.message" && /previous response was empty/i.test(String(event.data.content)));
        }
        if (observation.case === "fail-400") pick("session.error of a failed model request", (event) => event.type === "session.error");
        if (observation.case === "reasoning") pick("assistant.message with reasoning (completions)", (event) => event.type === "assistant.message");
        if (observation.case === "responses-reasoning") pick("assistant.message with reasoning (Responses)", (event) => event.type === "assistant.message");
        if (observation.case === "responses-preamble-tool-text") {
          pick("assistant.message, a step's text item (Responses)", (event) => event.type === "assistant.message" && event.data.chunkIndex === 0);
          pick("assistant.message, the same step's call item (Responses)", (event) => event.type === "assistant.message" && event.data.chunkIndex === 1);
        }
        if (observation.case === "pascal-subagent") {
          for (const stop of observation.stops) payloads[`${stop.label}${stop.subagent ? ", subagent" : ""}`] ??= stop.payload;
        }
      }
    }
  }
  const cases = {};
  const timings = {};
  for (const [timing, byCase] of Object.entries(groups)) {
    cases[timing] = {};
    // Every stop the first entry saw under this timing, over all its cases: a
    // second entry (Stop beside agentStop) runs after the first has finished.
    const first = Object.values(byCase).flatMap((group) => group.sessions.flatMap((session) => session.stops.filter((stop) => stop.label === session.stops[0].label)));
    // Every read any entry kept (the first, each change, the last): whether one ever caught a line half written.
    const reads = Object.values(byCase).flatMap((group) =>
      group.sessions.flatMap((session) => session.stops.flatMap((stop) => [stop.start, ...stop.changes, stop.later].filter((read) => read.exists && read.file !== undefined))),
    );
    timings[timing] = {
      readsKept: reads.length,
      readsEndingWithNewline: reads.filter((read) => read.endsWithNewline).length,
      readsWhereEveryLineParses: reads.filter((read) => read.everyLineParses).length,
      stops: first.length,
      outcome: tally(first.map((stop) => stop.outcome)),
      hookProcessStartAfterStampMs: spread(first.map((stop) => stop.processStartAfterStampMs)),
      firstReadAfterStampMs: spread(first.map((stop) => stop.readAfterStampMs)),
      hookStartReadableAfterStampMs: spread(first.map((stop) => stop.settledAfterStampMs)),
      lastStepMatchesExpected: tally(first.map((stop) => (stop.lastStepCorrect === null ? "<no expectation>" : stop.lastStepCorrect))),
      linksAgree: tally(first.map((stop) => (stop.settled === null ? "<never settled>" : stop.settled.chain))),
    };
    for (const [name, group] of Object.entries(byCase)) {
      const sessions = group.sessions;
      // Each stop by its position in the session: the same stop across the repeats.
      const positions = Math.max(0, ...sessions.map((session) => session.stops.length));
      const stops = [];
      for (let position = 0; position < positions; position += 1) {
        const at = sessions.map((session) => session.stops[position]).filter((stop) => stop !== undefined);
        const settled = (key) => tally(at.map((stop) => (stop.settled === null ? "<never settled>" : stop.settled[key])));
        const start = (key) => tally(at.map((stop) => (stop.atStart === null ? "<no file>" : stop.atStart[key])));
        stops.push({
          stop: position + 1,
          entry: [...new Set(at.map((stop) => stop.label))].join("/"),
          agent: at.every((stop) => stop.subagent) ? "subagent" : "top-level",
          pathKey: [...new Set(at.map((stop) => stop.pathKey))].join("/"),
          ...(at.some((stop) => stop.blocked) ? { blocked: true } : {}),
          expected: [...new Set(at.map((stop) => (stop.expected === undefined ? "<none stated>" : stop.expected === null ? "<no text>" : stop.expected)))].join("/"),
          outcome: tally(at.map((stop) => stop.outcome)),
          firstRead: { naive: start("naive"), sinceUserMessage: start("sinceUserMessage") },
          settledRead: {
            lastStep: settled("lastStep"),
            why: settled("lastStepWhy"),
            thisTurn: settled("thisTurn"),
            naive: settled("naive"),
            sinceUserMessage: settled("sinceUserMessage"),
            linksAgree: settled("chain"),
          },
          lastStepMatchesExpected: tally(at.map((stop) => (stop.lastStepCorrect === null ? "<no expectation>" : stop.lastStepCorrect))),
        });
      }
      const processes = sessions.flatMap((session) => session.processes);
      cases[timing][name] = {
        modelId: group.modelId,
        wire: group.wire,
        surface: group.surface,
        entries: group.entries.join("+"),
        hookMode: group.mode,
        sessions: sessions.length,
        exits: tally(sessions.map((session) => session.processes.map((entry) => entry.exit).join(","))),
        stopsPerSession: tally(sessions.map((session) => session.stops.length)),
        modelRequests: tally(sessions.map((session) => session.requests.map((request) => `${request.step}:${request.status}`).join(" "))),
        processLogs: sessions.reduce((sum, session) => sum + (session.processes.at(-1)?.offline.logs ?? 0), 0),
        everyLogOffline: processes.every((entry) => entry.offline.offlineMode && entry.offline.noAuthenticatedHost && entry.offline.policySourceNone),
        noAccountInAnyLog: processes.every((entry) => entry.account?.failed === undefined),
        stops,
      };
    }
  }
  compiled.push({
    build,
    version,
    platform,
    runs: runs.length,
    discarded,
    timings,
    cases,
    sequences,
    keys: Object.fromEntries(Object.entries(keys).sort(([a], [b]) => a.localeCompare(b)).map(([kind, entry]) => [kind, { top: [...entry.top].sort(), data: [...entry.data].sort() }])),
    shapes,
    payloads,
  });
}
if (compiled.length === 0) throw new Error(`no stop-transcript run under ${ROOT}; nothing written`);

if (!REPLACE && existsSync(OUT)) {
  const held = JSON.parse(readFileSync(OUT, "utf8"));
  const dropped = held.flatMap((entry) => {
    const now = compiled.find((candidate) => candidate.version === entry.version && candidate.platform === entry.platform);
    return Object.entries(entry.cases).flatMap(([timing, byCase]) =>
      Object.keys(byCase)
        .filter((name) => now === undefined || now.cases[timing] === undefined || !Object.hasOwn(now.cases[timing], name))
        .map((name) => `${entry.version} on ${entry.platform} ${name} (${timing})`),
    );
  });
  if (dropped.length > 0) throw new Error(`this compile would drop ${dropped.join(", ")}; pass --replace to mean it`);
}

// Redacted first, then laid out. A case's record, or its event sequence, that
// an earlier build recorded exactly on the same platform is named (`sameAs`),
// not repeated; the
// times, which differ run by run, are in each build's `timings`. Each stop's
// row, key list, shape and payload goes on a line of its own.
const redacted = redactAccount(compiled, ACCOUNT);
const laidOut = redacted.map((entry, index) => ({
  ...entry,
  timings: Object.fromEntries(Object.entries(entry.timings).map(([timing, value]) => [timing, inline(value)])),
  cases: Object.fromEntries(
    Object.entries(entry.cases).map(([timing, byCase]) => [
      timing,
      Object.fromEntries(
        Object.entries(byCase).map(([name, value]) => {
          const earlier = redacted.slice(0, index).find((other) => other.platform === entry.platform && JSON.stringify(other.cases[timing]?.[name]) === JSON.stringify(value));
          return [name, earlier === undefined ? { ...value, stops: value.stops.map(inline) } : inline({ sameAs: earlier.version })];
        }),
      ),
    ]),
  ),
  sequences: Object.fromEntries(
    Object.entries(entry.sequences).map(([name, sequence]) => {
      const earlier = redacted.slice(0, index).find((other) => other.platform === entry.platform && JSON.stringify(other.sequences[name]) === JSON.stringify(sequence));
      return [name, earlier === undefined ? sequence : inline({ sameAs: earlier.version })];
    }),
  ),
  keys: Object.fromEntries(Object.entries(entry.keys).map(([kind, value]) => [kind, inline(value)])),
  shapes: Object.fromEntries(Object.entries(entry.shapes).map(([name, value]) => [name, inline(value)])),
  payloads: Object.fromEntries(Object.entries(entry.payloads).map(([name, value]) => [name, inline(value)])),
}));
const text = `${JSON.stringify(laidOut, null, 2).replace(/\{\s*"__inline":\s*(\d+)\s*\}/g, (_, at) => inlined[Number(at)])}\n`;
if (text.toLowerCase().includes(ACCOUNT.toLowerCase())) throw new Error("the capturing account's name survived redaction; nothing written");
writeFileSync(OUT, text);
console.log(`stop-transcript observations: ${compiled.map((entry) => `${entry.version} (${entry.platform})`).join(", ")} (${(text.length / 1024).toFixed(0)} KiB)`);
