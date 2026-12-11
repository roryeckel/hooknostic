// The logic of stop-prevent-probe.mjs, kept apart from the runner so it can be
// tested with stand-ins: the native agentStop hook's decision and I/O, the
// sessions, what each session's run is reduced to, and the verdict. Nothing
// here starts a process.
import { assertNoCopilotAccount } from "../../scripts/copilot-account-check.mjs";

/**
 * The hook's answer to one agentStop `payload`, given the records of the calls
 * before it in the same session. A payload naming an `agentId` is a
 * subagent's agentStop; the top-level turn's names none (fixture
 * turn-stop-subagent). Modes: `none` never blocks; `top-once` blocks the first
 * top-level call; `top-all` blocks every top-level call up to the cap;
 * `subagent` blocks every subagent call up to the cap. The cap, 40 blocks, lets
 * a run without a guard still end.
 *
 * Self-contained: the hook embeds its source.
 */
export function decideStop(mode, payload, prior, reason) {
  const subagent = typeof payload?.agentId === "string" && payload.agentId !== "";
  const blocked = prior.filter((record) => record.blocked && record.subagent === subagent).length;
  const block =
    (mode === "top-once" && !subagent && blocked === 0) ||
    (mode === "top-all" && !subagent && blocked < 40) ||
    (mode === "subagent" && subagent && blocked < 40);
  return { subagent, block, answer: block ? { decision: "block", reason } : {} };
}

/**
 * One hook call: parse `stdin`, decide from the session's log so far, append
 * this call's record (the payload as received, and the answer emitted), and
 * return the answer line. I/O is passed in, so a test needs no process.
 *
 * Self-contained apart from `decide`: the hook embeds its source.
 */
export function runStopHook({ mode, reason, stdin, priorLines, decide, now }) {
  const prior = priorLines.filter((line) => line.trim() !== "").map((line) => JSON.parse(line));
  let payload;
  try {
    payload = JSON.parse(stdin);
  } catch {
    payload = { unparsed: stdin };
  }
  const { subagent, block, answer } = decide(mode, payload, prior, reason);
  const record = {
    at: now,
    call: prior.length + 1,
    subagent,
    blocked: block,
    stopHookActive: payload?.stop_hook_active ?? payload?.stopHookActive ?? null,
    agentId: payload?.agentId ?? null,
    agentType: payload?.agentType ?? null,
    parentAgentId: payload?.parentAgentId ?? null,
    answer,
    received: payload,
  };
  return { record: JSON.stringify(record), output: JSON.stringify(answer) };
}

/** The hook program: `node stop-hook.mjs <log> <mode> <reason>`. */
export const STOP_HOOK_SOURCE = `import { appendFileSync, existsSync, readFileSync } from "node:fs";
const decideStop = ${decideStop.toString()};
const runStopHook = ${runStopHook.toString()};
const [log, mode, reason] = process.argv.slice(2);
let stdin = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) stdin += chunk;
const priorLines = existsSync(log) ? readFileSync(log, "utf8").split("\\n") : [];
const { record, output } = runStopHook({ mode, reason, stdin, priorLines, decide: decideStop, now: new Date().toISOString() });
appendFileSync(log, record + "\\n");
process.stdout.write(output + "\\n");
`;

/**
 * The sessions, in order. Each is one headless `-p` run over the loopback
 * model with one native agentStop hook. `subagent` sessions run an explore
 * subagent through `task` (surface-probe.mjs SUBAGENT_SCRIPT); the others
 * answer with text only.
 */
export const STOP_SESSIONS = Object.freeze([
  { name: "top-baseline", mode: "none", subagent: false },
  { name: "top-block-once", mode: "top-once", subagent: false },
  { name: "top-guard", mode: "top-all", subagent: false },
  { name: "sub-baseline", mode: "none", subagent: true },
  { name: "sub-block", mode: "subagent", subagent: true },
]);

/** A request the agent made (it offers tools), as opposed to a titling or other auxiliary request. */
export function isAgentRequest(body) {
  return Array.isArray(body?.tools) && body.tools.length > 0;
}

/**
 * One session's run, reduced to what the verdict reads: the harness exit, the
 * agent requests, which of them (by position among agent requests) carry
 * `reason`, whether any request at all does, and the hook's records.
 */
export function observeSession({ exit, requests, hookLines, reason }) {
  const agent = requests.filter(isAgentRequest);
  return {
    exit,
    agentRequests: agent.length,
    reasonInAgentRequests: agent.flatMap((body, index) => (JSON.stringify(body).includes(reason) ? [index] : [])),
    reasonInAnyRequest: requests.some((body) => JSON.stringify(body).includes(reason)),
    records: hookLines.filter((line) => line.trim() !== "").map((line) => JSON.parse(line)),
  };
}

/**
 * Halts the probe after a session, before the next one starts: the harness
 * must have exited 0, and the session's COPILOT_HOME must hold its process log
 * with no sign-in or account fetch in it.
 */
export function checkSessionRun({ name, exit, home }) {
  if (exit !== 0) throw new Error(`${name}: Copilot exited ${exit}; stopping before the next session`);
  return assertNoCopilotAccount(home, name);
}

/**
 * The verdict over every session's observation. `problems` lists each check
 * that failed; with none, the records support rating turn.stop.prevent
 * `approximate` (a top-level block holds and a subagent's is ignored). The
 * eight-block guard is reported separately: `verified` only when exactly eight
 * blocks each forced a turn, no more did, and every call after the first was
 * marked stop_hook_active. Unverified, the profile's rationale leaves it out.
 */
export function evaluateStopPrevent(sessions) {
  const problems = [];
  const need = (condition, message) => {
    if (!condition) problems.push(message);
  };
  for (const { name } of STOP_SESSIONS) {
    const session = sessions[name];
    if (session === undefined) {
      problems.push(`${name}: no observation`);
      continue;
    }
    need(session.exit === 0, `${name}: Copilot exited ${session.exit}`);
  }
  if (problems.length > 0) return { ok: false, problems };

  const topBase = sessions["top-baseline"];
  const once = sessions["top-block-once"];
  const guard = sessions["top-guard"];
  const subBase = sessions["sub-baseline"];
  const sub = sessions["sub-block"];
  const top = (session) => session.records.filter((record) => !record.subagent);
  const subagentCalls = (session) => session.records.filter((record) => record.subagent);

  need(top(topBase).length >= 1, "top-baseline: the hook was not called for the top-level agentStop");
  need(
    topBase.records.every((record) => !record.blocked),
    "top-baseline: the hook emitted a block",
  );

  // A top-level block: the hook emitted it once, and the next model request,
  // the only one the baseline lacks, carries its reason.
  const onceBlocks = top(once).filter((record) => record.blocked);
  need(onceBlocks.length === 1, `top-block-once: the hook emitted ${onceBlocks.length} blocks, not 1`);
  need(
    once.agentRequests === topBase.agentRequests + 1,
    `top-block-once: ${once.agentRequests} agent requests against the baseline's ${topBase.agentRequests}; a held block adds exactly one`,
  );
  need(
    once.reasonInAgentRequests.length === 1 && once.reasonInAgentRequests[0] === once.agentRequests - 1,
    `top-block-once: the reason was in agent requests [${once.reasonInAgentRequests.join(", ")}], not only in the request after the block (${once.agentRequests - 1})`,
  );
  const topBlockHolds = problems.length === 0;

  // A subagent's block: the hook emitted it on a payload naming the
  // subagent, and the session made exactly the baseline's requests, none of
  // them carrying the reason.
  const before = problems.length;
  for (const [name, session] of [
    ["sub-baseline", subBase],
    ["sub-block", sub],
  ]) {
    const calls = subagentCalls(session);
    need(calls.length >= 1, `${name}: no agentStop with an agentId, so no subagent stop was seen`);
    need(
      calls.every((record) => record.agentType !== null && record.parentAgentId !== null),
      `${name}: a subagent agentStop lacked agentType or parentAgentId`,
    );
    need(top(session).length >= 1, `${name}: no top-level agentStop`);
  }
  need(subBase.records.every((record) => !record.blocked), "sub-baseline: the hook emitted a block");
  const subBlocks = subagentCalls(sub).filter((record) => record.blocked);
  need(subBlocks.length >= 1, "sub-block: the hook emitted no block on a subagent agentStop");
  need(
    top(sub).every((record) => !record.blocked),
    "sub-block: the hook blocked a top-level agentStop",
  );
  need(
    sub.agentRequests === subBase.agentRequests,
    `sub-block: ${sub.agentRequests} agent requests against the baseline's ${subBase.agentRequests}; they must be equal`,
  );
  need(!sub.reasonInAnyRequest, "sub-block: the block's reason reached a model request");
  const subagentBlockIgnored = problems.length === before;

  // The guard: forced turns are the requests beyond the baseline.
  const guardBlocks = top(guard).filter((record) => record.blocked).length;
  const forced = guard.agentRequests - topBase.agentRequests;
  const activeAfterFirst = top(guard)
    .slice(1)
    .every((record) => record.stopHookActive === true);
  const guardResult = {
    calls: top(guard).length,
    blocksEmitted: guardBlocks,
    forcedTurns: forced,
    stopHookActive: top(guard).map((record) => record.stopHookActive),
    verified: forced === 8 && guardBlocks >= 8 && top(guard).length >= 2 && activeAfterFirst,
  };

  return {
    ok: problems.length === 0,
    problems,
    topBlockHolds,
    subagentBlockIgnored,
    guard: guardResult,
    turnStopPrevent: topBlockHolds && subagentBlockIgnored ? "approximate" : "not settled: read the problems",
  };
}
