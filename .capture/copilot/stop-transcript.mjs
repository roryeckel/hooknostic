// The logic of stop-transcript-probe.mjs, kept apart from the runner as
// stop-prevent.mjs is: the native stop hook's program, the cases, how a
// transcript snapshot is read, the rules for "this turn's last assistant
// text", and the redaction of what is kept. Nothing here starts a process.

/**
 * The hook program: `node stop-transcript-hook.mjs <records> <label> <mode> <reason> [<delay ms>]`.
 *
 * It reads its stdin payload, then at once reads the file the payload names
 * (`transcriptPath`, or `transcript_path`), and writes those exact bytes to
 * `<records>/<id>.start.jsonl`. For the next 1.5 s it samples the file's size
 * every few milliseconds, records each change, and reads and keeps the file at
 * the first four (`<id>.change<n>.jsonl`). Then it reads the file again, and
 * keeps that read in `<records>/<id>.later.jsonl` when it differs from the
 * first. One line per call goes to `<records>/records.jsonl`: the payload as
 * received, every read, the sizes, and the answer it printed.
 *
 * `delay ms` holds the first read back that long after stdin closed, to stand
 * for a hook program that takes longer to start than this one (none by
 * default).
 *
 * `mode`: `none` answers `{}`; `top-once` blocks the first call whose payload
 * names no agent (the top-level stop) with `reason`, as stop-prevent.mjs does.
 */
export const STOP_TRANSCRIPT_HOOK_SOURCE = `import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const [records, label, mode, reason, delay = "0"] = process.argv.slice(2);
let stdin = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) stdin += chunk;
const stdinAt = Date.now();
if (Number(delay) > 0) await new Promise((done) => setTimeout(done, Number(delay)));
let payload;
try { payload = JSON.parse(stdin); } catch { payload = undefined; }
const pathKey = typeof payload?.transcriptPath === "string" ? "transcriptPath" : typeof payload?.transcript_path === "string" ? "transcript_path" : null;
const path = pathKey === null ? undefined : payload[pathKey];
function read() {
  const at = Date.now();
  if (path === undefined) return { at, exists: false, error: "no transcript path in the payload" };
  try { return { at, exists: true, buffer: readFileSync(path) }; }
  catch (error) { return { at, exists: false, error: String(error?.code ?? error?.message ?? error) }; }
}
const start = read();
mkdirSync(records, { recursive: true });
const id = start.at + "-" + process.pid + "-" + label;
const kept = (reading, suffix) => {
  if (!reading.exists) return { at: reading.at, exists: false, error: reading.error };
  const file = id + "." + suffix + ".jsonl";
  writeFileSync(join(records, file), reading.buffer);
  return { at: reading.at, exists: true, bytes: reading.buffer.length, file };
};
const startRecord = kept(start, "start");
// The file's size, sampled every few milliseconds for 1.5 s: each change is
// recorded with its time since the first read, and the first four are read
// and kept, so the first flush after the hook started is seen as it landed.
const sizes = [[0, start.exists ? start.buffer.length : null]];
const changes = [];
while (Date.now() - start.at < 1500) {
  await new Promise((done) => setTimeout(done, 4));
  let size = null;
  try { size = path === undefined ? null : statSync(path).size; } catch { size = null; }
  if (size === sizes.at(-1)[1]) continue;
  sizes.push([Date.now() - start.at, size]);
  if (changes.length < 4) {
    const reading = read();
    changes.push({ ms: reading.at - start.at, ...kept(reading, "change" + (changes.length + 1)) });
  }
}
const later = read();
const same = start.exists && later.exists && start.buffer.equals(later.buffer);
const laterRecord = same ? { at: later.at, exists: true, bytes: later.buffer.length, sameAsStart: true } : { ...kept(later, "later"), sameAsStart: false };
const log = join(records, "records.jsonl");
const prior = existsSync(log) ? readFileSync(log, "utf8").split("\\n").filter((line) => line.trim() !== "").map((line) => JSON.parse(line)) : [];
const subagent = typeof (payload?.agentId ?? payload?.agent_id) === "string" && (payload?.agentId ?? payload?.agent_id) !== "";
const blockedBefore = prior.filter((record) => record.blocked).length;
const block = mode === "top-once" && !subagent && blockedBefore === 0;
const answer = block ? { decision: "block", reason } : {};
appendFileSync(log, JSON.stringify({
  id, label, mode, pid: process.pid, processStartedAt: Math.round(performance.timeOrigin), stdinAt,
  pathKey, subagent, blocked: block, answer, stdin, start: startRecord, sizes, changes, later: laterRecord,
}) + "\\n");
process.stdout.write(JSON.stringify(answer) + "\\n");
`;

/** The tools a case scripts: a read of the project's seed file, and an explore subagent through `task`. */
const view = ({ project }) => ({ name: "view", arguments: { path: `${project}${project.includes("\\") ? "\\" : "/"}seed.txt` } });
const task = () => ({
  name: "task",
  arguments: { name: "probe", agent_type: "explore", description: "Probe subagent run", prompt: "Reply with the word ready.", mode: "sync" },
});

const CLAUDE = { modelId: "claude-sonnet-4.5", wire: "completions" };
const GPT = { modelId: "gpt-5.4", wire: "responses" };

/**
 * The cases. Each is one session: one or two `-p` processes (`runs`; the
 * second resumes the first's session), each with its own script of model
 * steps. A `tui` case is one interactive process instead, its `prompts`
 * typed in turn into the terminal, each once the stop hook of the one before
 * has finished. `mark(name)` is the session's marker for a step's text, so every text
 * names the step that said it. `hooks` picks the entries: `camel` (agentStop),
 * `both` (agentStop and Stop), `pascal` (Stop alone). `mode` is the agentStop
 * hook's (`top-once` blocks the first top-level stop).
 *
 * `expect` lists, in order, the marker each stop's turn ended on, for the
 * top-level stops and for the subagent's: null where the turn's last model
 * step said nothing. A case that states no expectation (a failed request) is
 * read for whether a stop fired at all and what the transcript then held.
 */
export const CASES = Object.freeze({
  // A. Baseline.
  text: { ...CLAUDE, group: "baseline", runs: [{ steps: ({ mark }) => [{ text: mark("final") }] }], expect: { top: ["final"] } },
  "tool-text": {
    ...CLAUDE,
    group: "baseline",
    runs: [{ steps: (ctx) => [{ tools: [view(ctx)] }, { text: ctx.mark("final") }] }],
    expect: { top: ["final"] },
  },
  "preamble-tool-text": {
    ...CLAUDE,
    group: "baseline",
    runs: [{ steps: (ctx) => [{ text: ctx.mark("preamble"), tools: [view(ctx)] }, { text: ctx.mark("final") }] }],
    expect: { top: ["final"] },
  },
  // A4 and B. A second prompt in the same session.
  resume: {
    ...CLAUDE,
    group: "baseline",
    runs: [{ steps: ({ mark }) => [{ text: mark("first") }] }, { resume: true, steps: ({ mark }) => [{ text: mark("second") }] }],
    expect: { top: ["first", "second"] },
  },
  "resume-tools": {
    ...CLAUDE,
    group: "boundary",
    runs: [
      { steps: (ctx) => [{ text: ctx.mark("preamble1"), tools: [view(ctx)] }, { text: ctx.mark("first") }] },
      { resume: true, steps: (ctx) => [{ text: ctx.mark("preamble2"), tools: [view(ctx)] }, { text: ctx.mark("second") }] },
    ],
    expect: { top: ["first", "second"] },
  },
  // C. A turn whose last model step says nothing.
  "empty-final": {
    ...CLAUDE,
    group: "empty",
    runs: [{ steps: (ctx) => [{ text: ctx.mark("earlier"), tools: [view(ctx)] }, { text: "" }] }],
    overrun: { text: "" },
    expect: { top: [null] },
  },
  "empty-only": { ...CLAUDE, group: "empty", runs: [{ steps: () => [{ text: "" }] }], overrun: { text: "" }, expect: { top: [null] } },
  "resume-empty-final": {
    ...CLAUDE,
    group: "empty",
    runs: [
      { steps: ({ mark }) => [{ text: mark("first") }] },
      { resume: true, steps: (ctx) => [{ tools: [view(ctx)] }, { text: "" }], overrun: { text: "" } },
    ],
    expect: { top: ["first", null] },
  },
  // D. The first top-level stop is blocked once.
  "block-once": {
    ...CLAUDE,
    group: "block",
    mode: "top-once",
    runs: [{ steps: ({ mark }) => [{ text: mark("first") }, { text: mark("second") }] }],
    expect: { top: ["first", "second"] },
  },
  "block-once-tools": {
    ...CLAUDE,
    group: "block",
    mode: "top-once",
    runs: [
      {
        steps: (ctx) => [
          { text: ctx.mark("preamble1"), tools: [view(ctx)] },
          { text: ctx.mark("first") },
          { text: ctx.mark("preamble2"), tools: [view(ctx)] },
          { text: ctx.mark("second") },
        ],
      },
    ],
    expect: { top: ["first", "second"] },
  },
  "block-once-empty": {
    ...CLAUDE,
    group: "block",
    mode: "top-once",
    runs: [{ steps: ({ mark }) => [{ text: mark("first") }, { text: "" }] }],
    overrun: { text: "" },
    expect: { top: ["first", null] },
  },
  // E. An explore subagent.
  subagent: {
    ...CLAUDE,
    group: "subagents",
    runs: [{ steps: ({ mark }) => [{ text: mark("parent-preamble"), tools: [task()] }, { text: mark("sub-reply") }, { text: mark("parent-final") }] }],
    expect: { subagent: ["sub-reply"], top: ["parent-final"] },
  },
  "subagent-tools": {
    ...CLAUDE,
    group: "subagents",
    runs: [
      {
        steps: (ctx) => [
          { text: ctx.mark("parent-preamble"), tools: [task()] },
          { text: ctx.mark("sub-preamble"), tools: [view(ctx)] },
          { text: ctx.mark("sub-reply") },
          { text: ctx.mark("parent-final") },
        ],
      },
    ],
    expect: { subagent: ["sub-reply"], top: ["parent-final"] },
  },
  "subagent-empty-parent": {
    ...CLAUDE,
    group: "subagents",
    runs: [{ steps: ({ mark }) => [{ tools: [task()] }, { text: mark("sub-reply") }, { text: "" }] }],
    overrun: { text: "" },
    expect: { subagent: ["sub-reply"], top: [null] },
  },
  // F. The model request fails.
  "fail-400": { ...CLAUDE, group: "fail", runs: [{ steps: () => [{ status: 400 }] }], overrun: { status: 400 } },
  "fail-500": { ...CLAUDE, group: "fail", runs: [{ steps: () => [{ status: 500 }] }], overrun: { status: 500 } },
  "tool-then-fail": {
    ...CLAUDE,
    group: "fail",
    runs: [{ steps: (ctx) => [{ text: ctx.mark("earlier"), tools: [view(ctx)] }, { status: 400 }] }],
    overrun: { status: 400 },
  },
  "resume-fail": {
    ...CLAUDE,
    group: "fail",
    runs: [{ steps: ({ mark }) => [{ text: mark("first") }] }, { resume: true, steps: () => [{ status: 400 }], overrun: { status: 400 } }],
    expect: { top: ["first"] },
  },
  // G. The Responses wire under a GPT id, and reasoning on both wires.
  "responses-text": { ...GPT, group: "wire", runs: [{ steps: ({ mark }) => [{ text: mark("final") }] }], expect: { top: ["final"] } },
  "responses-preamble-tool-text": {
    ...GPT,
    group: "wire",
    runs: [{ steps: (ctx) => [{ text: ctx.mark("preamble"), tools: [view(ctx)] }, { text: ctx.mark("final") }] }],
    expect: { top: ["final"] },
  },
  "responses-reasoning": {
    ...GPT,
    group: "wire",
    runs: [{ steps: ({ mark }) => [{ reasoning: mark("reasoning"), text: mark("final") }] }],
    expect: { top: ["final"] },
  },
  reasoning: {
    ...CLAUDE,
    group: "wire",
    runs: [{ steps: ({ mark }) => [{ reasoning: mark("reasoning"), text: mark("final") }] }],
    expect: { top: ["final"] },
  },
  // H. A PascalCase Stop entry beside, and instead of, agentStop.
  "pascal-text": { ...CLAUDE, group: "pascal", hooks: "both", runs: [{ steps: ({ mark }) => [{ text: mark("final") }] }], expect: { top: ["final"] } },
  "pascal-preamble-tool-text": {
    ...CLAUDE,
    group: "pascal",
    hooks: "both",
    runs: [{ steps: (ctx) => [{ text: ctx.mark("preamble"), tools: [view(ctx)] }, { text: ctx.mark("final") }] }],
    expect: { top: ["final"] },
  },
  "pascal-only-text": { ...CLAUDE, group: "pascal", hooks: "pascal", runs: [{ steps: ({ mark }) => [{ text: mark("final") }] }], expect: { top: ["final"] } },
  // I. The interactive TUI: one process, the prompts typed in turn.
  "tui-text": { ...CLAUDE, group: "tui", tui: true, runs: [{ prompts: 1, steps: ({ mark }) => [{ text: mark("final") }] }], expect: { top: ["final"] } },
  "tui-two-prompts": {
    ...CLAUDE,
    group: "tui",
    tui: true,
    runs: [{ prompts: 2, steps: ({ mark }) => [{ text: mark("first") }, { text: mark("second") }] }],
    expect: { top: ["first", "second"] },
  },
  "pascal-subagent": {
    ...CLAUDE,
    group: "pascal",
    hooks: "both",
    runs: [{ steps: ({ mark }) => [{ text: mark("parent-preamble"), tools: [task()] }, { text: mark("sub-reply") }, { text: mark("parent-final") }] }],
    expect: { subagent: ["sub-reply"], top: ["parent-final"] },
  },
});

/**
 * The case names `names` selects: a case, a group (`baseline`, `boundary`,
 * ...), or `all`. None, or `all`, selects every headless case: the `tui`
 * cases need a terminal and run only when named.
 */
export function selectCases(names) {
  if (names.length === 0 || names.includes("all")) return Object.keys(CASES).filter((name) => CASES[name].tui !== true);
  const selected = [];
  for (const name of names) {
    const group = Object.entries(CASES).filter(([, spec]) => spec.group === name).map(([key]) => key);
    if (Object.hasOwn(CASES, name)) selected.push(name);
    else if (group.length > 0) selected.push(...group);
    else throw new Error(`unknown case or group ${name}; cases: ${Object.keys(CASES).join(", ")}; groups: ${[...new Set(Object.values(CASES).map((spec) => spec.group))].join(", ")}`);
  }
  return [...new Set(selected)];
}

/**
 * A transcript snapshot as the hook read it: its length, whether it ends with
 * a newline, each line parsed (null where a line is not JSON), and whether the
 * last line is a partial one (no newline after it, and not JSON). An empty
 * file has no line, and so no partial one.
 *
 * @param {Buffer} buffer
 */
export function readSnapshot(buffer) {
  const text = buffer.toString("utf8");
  const endsWithNewline = text.endsWith("\n");
  const lines = text === "" ? [] : text.split("\n");
  if (endsWithNewline) lines.pop();
  const events = lines.map((line) => {
    try {
      return JSON.parse(line);
    } catch {
      return null;
    }
  });
  const unparsed = events.flatMap((event, index) => (event === null ? [index] : []));
  return {
    bytes: buffer.length,
    endsWithNewline,
    lines: lines.length,
    everyLineParses: unparsed.length === 0,
    unparsedLines: unparsed,
    partialLastLine: !endsWithNewline && lines.length > 0 && events.at(-1) === null,
    events,
  };
}

/** An assistant.message event's text: its `data.content` when that is a non-empty string, else undefined. */
export function messageText(event) {
  const content = event?.data?.content;
  return event?.type === "assistant.message" && typeof content === "string" && content !== "" ? content : undefined;
}

/** A payload's or an event's timestamp as epoch milliseconds: a number (camelCase) or an ISO string (PascalCase, events). */
export function epochMs(value) {
  if (typeof value === "number") return value;
  const parsed = typeof value === "string" ? Date.parse(value) : Number.NaN;
  return Number.isNaN(parsed) ? undefined : parsed;
}

/**
 * The index of the `hook.start` event that records this very stop: its
 * `data.hookType` is `agentStop` (also for a PascalCase `Stop` entry, which
 * shares the event) and its `data.input.timestamp` is the payload's, the
 * camelCase payload being recorded there whole. -1 when the snapshot does not
 * hold it yet.
 */
export function ownHookStart(events, payload = {}) {
  const stamp = epochMs(payload.timestamp);
  if (stamp === undefined) return -1;
  return events.findLastIndex(
    (event) => event?.type === "hook.start" && event.data?.hookType === "agentStop" && epochMs(event.data?.input?.timestamp) === stamp,
  );
}

/**
 * What each rule yields for "the assistant text this stop's turn ended on",
 * from a snapshot's events and the stop's payload. Each value is the text, or
 * null for "absent".
 *
 * Rules that read the whole file, as issue #422 did:
 * - `naive`: the last assistant.message with text, anywhere;
 * - `sinceUserMessage`: the same, after the last user.message.
 *
 * Rules anchored on this stop's own hook.start ({@link ownHookStart}); absent
 * (`settled: false`) while the snapshot does not hold it:
 * - `lastStep`: the README's rule. Take the events before that hook.start
 *   that belong to the same agent: the same top-level `agentId`, which a
 *   subagent's events carry and the top-level agent's do not. Among them,
 *   find the last assistant.turn_end, the assistant.turn_start before it, and
 *   the last user.message. A user.message after that turn_start means the
 *   stop's own prompt has no finished model step: absent. Otherwise the
 *   assistant.message events between the turn_start and the turn_end are the
 *   turn's last model step (one event, except on the Responses wire from
 *   1.0.123, where a step with a text item and a call item was written as
 *   one event for each): the last of them with text, or absent when none
 *   has any;
 * - `thisTurn`: the last assistant.message with text among the same agent's
 *   events after its last user.message: the turn's last text, which is an
 *   earlier step's when the last step said nothing;
 * - `chain`: whether the events' own links agree with that choice of step:
 *   the hook.start's `parentId` is that turn_end's `id`, and the turn_end's
 *   `parentId` is the `id` of the step's last assistant.message.
 */
export function stopRules(events, payload = {}) {
  const known = events.map((event, index) => ({ event, index })).filter(({ event }) => event !== null);
  const texts = known.filter(({ event }) => messageText(event) !== undefined);
  const lastUser = known.findLast(({ event }) => event.type === "user.message");
  const since = texts.filter(({ index }) => lastUser === undefined || index > lastUser.index).at(-1);
  const whole = {
    naive: texts.length === 0 ? null : messageText(texts.at(-1).event),
    sinceUserMessage: since === undefined ? null : messageText(since.event),
  };
  const anchor = ownHookStart(events, payload);
  if (anchor === -1) return { ...whole, settled: false, hookStartLine: null, lastStep: null, lastStepWhy: "this stop's hook.start is not in the snapshot", thisTurn: null, chain: null };
  const agent = events[anchor].agentId;
  const stream = known.filter(({ event, index }) => index < anchor && event.agentId === agent);
  const end = stream.findLast(({ event }) => event.type === "assistant.turn_end");
  const begin = end === undefined ? undefined : stream.findLast(({ event, index }) => event.type === "assistant.turn_start" && index < end.index);
  const user = stream.findLast(({ event }) => event.type === "user.message");
  const turnText = stream.filter(({ event, index }) => messageText(event) !== undefined && (user === undefined || index > user.index)).at(-1);
  const result = {
    ...whole,
    settled: true,
    hookStartLine: anchor,
    agentId: agent ?? null,
    lastStep: null,
    lastStepWhy: "",
    thisTurn: turnText === undefined ? null : messageText(turnText.event),
    chain: null,
  };
  if (end === undefined || begin === undefined) return { ...result, lastStepWhy: "no finished model step of this agent before the hook.start" };
  if (user !== undefined && user.index > begin.index) return { ...result, lastStepWhy: "a user.message follows the last finished model step: the stop's own prompt has none" };
  const step = stream.filter(({ event, index }) => event.type === "assistant.message" && index > begin.index && index < end.index);
  if (step.length === 0) return { ...result, lastStepWhy: "the last model step holds no assistant.message" };
  const chain = events[anchor].parentId === end.event.id && end.event.parentId === step.at(-1).event.id;
  const last = step.findLast(({ event }) => messageText(event) !== undefined);
  if (last === undefined) return { ...result, chain, lastStepWhy: "the last model step's content is empty" };
  return { ...result, chain, lastStep: messageText(last.event), lastStepWhy: "the last model step's content", lastStepLine: last.index };
}

/**
 * One event reduced to what the observations keep: its type, ids and
 * timestamp, and its data with every long string cut to `limit` characters.
 */
export function eventOutline(event, limit = 240) {
  if (event === null) return { unparsed: true };
  const cut = (value) => {
    if (typeof value === "string") return value.length > limit ? `${value.slice(0, limit)}…[${value.length} chars]` : value;
    if (Array.isArray(value)) return value.map(cut);
    if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, cut(entry)]));
    return value;
  };
  return cut(event);
}

/**
 * The capturing account's name replaced by `user` wherever it is a path
 * segment, in every string of `value` (keys included): after a slash or
 * backslash, single or JSON-escaped, and before one or the end of a word. The
 * drive letter, the escaping and the rest of the path stay as they were.
 */
export function redactAccount(value, account) {
  if (typeof account !== "string" || account === "") return value;
  const escaped = account.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const segment = new RegExp(`(?<=[\\\\/])${escaped}(?=[\\\\/"'\\s]|$)`, "gi");
  const walk = (entry) => {
    if (typeof entry === "string") return entry.replace(segment, "user");
    if (Array.isArray(entry)) return entry.map(walk);
    if (entry !== null && typeof entry === "object") return Object.fromEntries(Object.entries(entry).map(([key, inner]) => [walk(key), walk(inner)]));
    return entry;
  };
  return walk(value);
}

/**
 * What a session's Copilot process logs say, each as a boolean over every
 * log: it reported offline mode, it skipped the server policy for want of an
 * authenticated GitHub host, and every effective policy it resolved had no
 * source. `logs` is each log's text.
 */
export function offlineIndicators(logs) {
  const every = (test) => logs.length > 0 && logs.every(test);
  return {
    logs: logs.length,
    offlineMode: every((text) => text.includes("Running in offline mode")),
    noAuthenticatedHost: every((text) => text.includes("no authenticated GitHub host available")),
    policySourceNone: every((text) => {
      const sources = [...text.matchAll(/effective policy resolved: source=(\w+)/g)].map((match) => match[1]);
      return sources.length > 0 && sources.every((source) => source === "none");
    }),
  };
}

/** The probe's exit when a session's account or offline check failed, as stop-prevent-probe.mjs's. */
export const ACCOUNT_CHECK_EXIT = 5;
