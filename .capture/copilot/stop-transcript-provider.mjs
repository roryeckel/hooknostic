// The logic of stop-transcript-provider-probe.mjs, the real-model half of the
// stop-transcript probe: its cases, how a reply is compared with what `-p`
// printed, how a transcript watched while the model streamed is read, and how
// a stop is read. The hook program and the rules are stop-transcript.mjs's.
// Nothing here starts a process.
import { epochMs, messageText, ownHookStart, readSnapshot, stopRules } from "./stop-transcript.mjs";

/**
 * The cases. A real model cannot be scripted, so each prompt asks for a marker
 * line (`mark(name)`), and what the model said is established afterwards from
 * what `-p` printed and from the session's own transcript. `asks` names the
 * marker each top-level stop's reply was asked to be, or to end with. Each is
 * one session of one or two headless `-p` processes, the second resuming the
 * first's session.
 */
export const PROVIDER_CASES = Object.freeze({
  // One step, a short reply.
  short: {
    runs: [{ prompt: ({ mark }) => `Reply with exactly this one line and nothing else: ${mark("final")}` }],
    asks: ["final"],
  },
  // One step, a long reply, so its text streams over seconds.
  long: {
    runs: [
      {
        prompt: ({ mark }) =>
          `Do not use any tool. Write about 350 words of plain prose, with no headings, no lists and no markdown, about how a river shapes a valley over time. Then end your reply with this exact line on a line of its own: ${mark("final")}`,
      },
    ],
    asks: ["final"],
  },
  // A tool call, then a reply.
  tool: {
    runs: [
      {
        prompt: ({ mark, seed }) =>
          `Call the view tool once to read the file ${seed}, and write no text before or beside that call. After its result, reply with exactly this one line and nothing else: ${mark("final")}`,
      },
    ],
    asks: ["final"],
  },
  // Preamble text, a tool call, then a final reply.
  "preamble-tool": {
    runs: [
      {
        prompt: ({ mark, seed }) =>
          `First write this exact line as text: ${mark("preamble")} In that same response, call the view tool once to read the file ${seed}. After its result, reply with exactly this one line and nothing else: ${mark("final")}`,
      },
    ],
    asks: ["final"],
  },
  // A second prompt in the same session.
  resume: {
    runs: [
      { prompt: ({ mark }) => `Reply with exactly this one line and nothing else: ${mark("first")}` },
      { resume: true, prompt: ({ mark }) => `Reply with exactly this one line and nothing else: ${mark("second")}` },
    ],
    asks: ["first", "second"],
  },
});

/** The case names `names` selects; none, or `all`, selects every case. */
export function selectProviderCases(names) {
  if (names.length === 0 || names.includes("all")) return Object.keys(PROVIDER_CASES);
  for (const name of names) {
    if (!Object.hasOwn(PROVIDER_CASES, name)) throw new Error(`unknown case ${name}; cases: ${Object.keys(PROVIDER_CASES).join(", ")}`);
  }
  return [...new Set(names)];
}

/** Text as compared: line ends LF, no trailing blanks on a line, no blank lines at either end. */
export function normalizeText(text) {
  return String(text ?? "")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/, ""))
    .join("\n")
    .trim();
}

/**
 * How a reply compares with what a `-p` process printed on stdout: `equals`
 * (the output is the reply and nothing else), `endsWith` (the output ends with
 * it, as when a tool call's lines or a preamble came before), `includes`.
 * Compared after {@link normalizeText}; null when there is no reply to compare.
 */
export function printedMatches(stdout, reply) {
  if (reply === null || reply === undefined) return null;
  const printed = normalizeText(stdout);
  const wanted = normalizeText(reply);
  return { equals: printed === wanted, endsWith: printed.endsWith(wanted), includes: printed.includes(wanted) };
}

/**
 * The assistant.message a stop's own hook.start leads to by the events' own
 * links, without the rule's reading of order: the hook.start's `parentId`
 * names an event, which must be an assistant.turn_end, whose `parentId` names
 * an event, which must be an assistant.message. Its text (null when its
 * content is empty), or why the links do not lead to one.
 */
export function linkedMessage(events, payload) {
  const at = ownHookStart(events, payload);
  if (at === -1) return { found: false, why: "this stop's hook.start is not in the events" };
  const byId = new Map(events.filter((event) => event !== null && typeof event.id === "string").map((event) => [event.id, event]));
  const end = byId.get(events[at].parentId);
  if (end?.type !== "assistant.turn_end") return { found: false, why: `the hook.start's parent is ${end?.type ?? "not in the events"}` };
  const message = byId.get(end.parentId);
  if (message?.type !== "assistant.message") return { found: false, why: `the turn end's parent is ${message?.type ?? "not in the events"}` };
  return { found: true, text: messageText(message) ?? null, id: message.id };
}

/**
 * What a transcript watched while its process ran shows. `samples` are the
 * watcher's: each a moment the file had grown, with the lines added
 * (`added`, each a parsed event or null). Every event's `timestamp` is
 * compared with the moment the watcher first saw its line: how far behind the
 * file was written, event by event.
 *
 * @param {{ at: number, appended: boolean, endsWithNewline: boolean, added: (object | null)[] }[]} samples
 */
export function timelineFacts(samples) {
  const lags = [];
  const messages = [];
  let unparsed = 0;
  for (const sample of samples) {
    for (const event of sample.added) {
      if (event === null) {
        unparsed += 1;
        continue;
      }
      const written = epochMs(event.timestamp);
      const lag = written === undefined ? null : sample.at - written;
      lags.push({ type: event.type, lagMs: lag });
      if (event.type === "assistant.message") {
        messages.push({ lagMs: lag, contentLength: typeof event.data?.content === "string" ? event.data.content.length : null, toolRequests: (event.data?.toolRequests ?? []).length, turnId: event.data?.turnId ?? null });
      }
    }
  }
  const known = lags.map((entry) => entry.lagMs).filter((lag) => typeof lag === "number");
  return {
    writes: samples.length,
    // A write that did not only add to the file's earlier bytes, or left a line unfinished.
    writesThatWereNotAppends: samples.filter((sample) => !sample.appended).length,
    writesEndingMidLine: samples.filter((sample) => !sample.endsWithNewline).length,
    unparsedLines: unparsed,
    events: lags.length,
    eventLagMs: known.length === 0 ? null : { min: Math.min(...known), max: Math.max(...known) },
    eventsPerWrite: samples.map((sample) => sample.added.length),
    types: [...new Set(lags.map((entry) => entry.type))].sort(),
    assistantMessages: messages,
  };
}

/**
 * The model steps of a transcript, from its events: for each
 * assistant.turn_start to assistant.turn_end of an agent, how many
 * assistant.message events it holds, their content lengths, whether any
 * carries reasoning, and how long the step took by the events' timestamps.
 */
export function modelSteps(events) {
  const steps = [];
  const open = new Map();
  for (const event of events) {
    if (event === null) continue;
    const agent = event.agentId ?? "";
    if (event.type === "assistant.turn_start") open.set(agent, { startedAt: epochMs(event.timestamp), turnId: event.data?.turnId ?? null, messages: [] });
    else if (event.type === "assistant.message" && open.has(agent)) {
      const data = event.data ?? {};
      open.get(agent).messages.push({
        contentLength: typeof data.content === "string" ? data.content.length : null,
        contentIsString: typeof data.content === "string",
        toolRequests: (data.toolRequests ?? []).map((request) => request.name),
        reasoningTextLength: typeof data.reasoningText === "string" ? data.reasoningText.length : null,
        // Whether the reasoning text, where there is any, is also in the content.
        reasoningInContent: typeof data.reasoningText === "string" && data.reasoningText !== "" && typeof data.content === "string" ? data.content.includes(data.reasoningText) : null,
        thinkTagInContent: typeof data.content === "string" && /<\/?think>/i.test(data.content),
        at: epochMs(event.timestamp),
      });
    } else if (event.type === "assistant.turn_end" && open.has(agent)) {
      const step = open.get(agent);
      open.delete(agent);
      steps.push({ turnId: step.turnId, ms: epochMs(event.timestamp) - step.startedAt, messages: step.messages });
    }
  }
  return steps;
}

/**
 * One stop, read as stop-transcript-probe.mjs reads it, but with the texts
 * themselves: no script says what the model would say. `read(file)` returns a
 * kept read's bytes. `outcome` is as there: `found-at-start`,
 * `not-yet-flushed`, `file-missing` or `never-flushed`.
 */
export function readProviderStop(record, read) {
  let payload;
  try {
    payload = JSON.parse(record.stdin);
  } catch {
    payload = undefined;
  }
  const snapshot = (reading) => {
    if (!reading.exists) return { exists: false, error: reading.error };
    if (reading.file === undefined) return { exists: true, bytes: reading.bytes, sameAsStart: true };
    const parsed = readSnapshot(read(reading.file));
    const rules = stopRules(parsed.events, payload);
    const linked = linkedMessage(parsed.events, payload);
    return {
      exists: true,
      file: reading.file,
      bytes: parsed.bytes,
      endsWithNewline: parsed.endsWithNewline,
      lines: parsed.lines,
      everyLineParses: parsed.everyLineParses,
      types: parsed.events.map((event) => event?.type ?? "<unparsed>"),
      rules: { settled: rules.settled, naive: rules.naive, sinceUserMessage: rules.sinceUserMessage, lastStep: rules.lastStep, lastStepWhy: rules.lastStepWhy, thisTurn: rules.thisTurn, chain: rules.chain },
      linked,
    };
  };
  const start = snapshot(record.start);
  const changes = (record.changes ?? []).map((change) => ({ ms: change.ms, ...snapshot(change) }));
  const later = snapshot(record.later);
  const reads = [{ ms: 0, ...start }, ...changes, { ms: record.later.at - record.start.at, ...(later.sameAsStart === true ? start : later) }];
  const settledRead = reads.find((entry) => entry.exists && entry.rules?.settled === true);
  const stamp = epochMs(payload?.timestamp);
  const readAfterStampMs = stamp === undefined ? null : record.start.at - stamp;
  const lastRead = later.sameAsStart === true ? start : later;
  let outcome;
  if (!start.exists) outcome = "file-missing";
  else if (start.rules.settled) outcome = "found-at-start";
  else if (settledRead !== undefined) outcome = "not-yet-flushed";
  else outcome = "never-flushed";
  return {
    id: record.id,
    label: record.label,
    pathKey: record.pathKey,
    payload,
    processStartAfterStampMs: stamp === undefined ? null : record.processStartedAt - stamp,
    readAfterStampMs,
    settledAfterStampMs: settledRead === undefined || readAfterStampMs === null ? null : readAfterStampMs + settledRead.ms,
    outcome,
    // What a read with no wait yields, and what the read that held the stop's hook.start yields.
    atStart: start.exists ? { naive: start.rules.naive, sinceUserMessage: start.rules.sinceUserMessage, lastStep: start.rules.lastStep } : null,
    settled: settledRead === undefined ? null : { ...settledRead.rules, linked: settledRead.linked },
    // Whether anything was appended between the read that held the hook.start and the last read, 1.5 s after the first.
    appendedAfterSettled: settledRead === undefined || !lastRead.exists ? null : lastRead.bytes !== settledRead.bytes,
    start,
    sizes: record.sizes,
    changes,
    later,
  };
}
