// .capture/copilot/stop-prevent-probe.mjs's logic, with stand-ins: hook calls
// in memory, observations built by hand, Copilot homes made of files. No
// Copilot, and no process, runs here.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import {
  checkSessionRun,
  decideStop,
  evaluateStopPrevent,
  observeSession,
  runStopHook,
  STOP_HOOK_SOURCE,
  STOP_SESSIONS,
} from "../.capture/copilot/stop-prevent.mjs";

const RUNNER = fileURLToPath(new URL("../.capture/copilot/stop-prevent-probe.mjs", import.meta.url));

const top = (extra = {}) => ({ subagent: false, ...extra });
const sub = (extra = {}) => ({ subagent: true, ...extra });
const REASON = "HKN-STOP-test";

describe("the hook's decision", () => {
  it("never blocks in none", () => {
    expect(decideStop("none", {}, [], REASON).block).toBe(false);
    expect(decideStop("none", { agentId: "a" }, [], REASON).block).toBe(false);
  });

  it("blocks only the first top-level stop in top-once", () => {
    expect(decideStop("top-once", {}, [], REASON)).toEqual({
      subagent: false,
      block: true,
      answer: { decision: "block", reason: REASON },
    });
    expect(decideStop("top-once", {}, [top({ blocked: true })], REASON).block).toBe(false);
    expect(decideStop("top-once", { agentId: "a" }, [], REASON).block).toBe(false);
  });

  it("blocks every top-level stop up to 40 in top-all, and no subagent's", () => {
    const blocked = (n) => Array.from({ length: n }, () => top({ blocked: true }));
    expect(decideStop("top-all", {}, blocked(39), REASON).block).toBe(true);
    expect(decideStop("top-all", {}, blocked(40), REASON).block).toBe(false);
    expect(decideStop("top-all", { agentId: "a" }, [], REASON).block).toBe(false);
  });

  it("blocks only a payload naming an agentId in subagent", () => {
    expect(decideStop("subagent", { agentId: "a" }, [top()], REASON).block).toBe(true);
    expect(decideStop("subagent", {}, [], REASON).block).toBe(false);
    expect(decideStop("subagent", { agentId: "" }, [], REASON).block).toBe(false);
  });
});

describe("one hook call", () => {
  it("records the payload as received and the answer it emits", () => {
    const payload = { sessionId: "s", agentId: "a", agentType: "explore", parentAgentId: "p", stop_hook_active: false };
    const first = runStopHook({
      mode: "subagent",
      reason: REASON,
      stdin: JSON.stringify(payload),
      priorLines: [],
      decide: decideStop,
      now: "t1",
    });
    expect(JSON.parse(first.output)).toEqual({ decision: "block", reason: REASON });
    expect(JSON.parse(first.record)).toEqual({
      at: "t1",
      call: 1,
      subagent: true,
      blocked: true,
      stopHookActive: false,
      agentId: "a",
      agentType: "explore",
      parentAgentId: "p",
      answer: { decision: "block", reason: REASON },
      received: payload,
    });
    const second = runStopHook({
      mode: "top-once",
      reason: REASON,
      stdin: "{}",
      priorLines: [first.record.replace('"subagent":true', '"subagent":false'), ""],
      decide: decideStop,
      now: "t2",
    });
    expect(JSON.parse(second.output)).toEqual({});
    expect(JSON.parse(second.record)).toMatchObject({ call: 2, blocked: false });
  });

  it("is the code the hook program runs", () => {
    expect(STOP_HOOK_SOURCE).toContain(decideStop.toString());
    expect(STOP_HOOK_SOURCE).toContain(runStopHook.toString());
    expect(STOP_HOOK_SOURCE).toContain("decide: decideStop");
  });
});

describe("a session's observation", () => {
  it("counts agent requests apart from auxiliary ones, and where the reason went", () => {
    const tools = [{ type: "function" }];
    const observation = observeSession({
      exit: 0,
      requests: [
        { tools, messages: [] },
        { messages: [{ role: "user", content: `title ${REASON}` }] },
        { tools, messages: [{ role: "user", content: REASON }] },
      ],
      hookLines: [JSON.stringify(top({ blocked: true })), ""],
      reason: REASON,
    });
    expect(observation).toEqual({
      exit: 0,
      agentRequests: 2,
      reasonInAgentRequests: [1],
      reasonInAnyRequest: true,
      records: [top({ blocked: true })],
    });
  });
});

/** Observations as a run whose top-level block holds and whose subagent block is ignored would give. */
function passing() {
  const subagentStop = (extra = {}) =>
    sub({ agentType: "explore", parentAgentId: "p", stopHookActive: false, ...extra });
  const guardCalls = Array.from({ length: 9 }, (_, index) => top({ blocked: true, stopHookActive: index > 0 }));
  return {
    "top-baseline": {
      exit: 0,
      agentRequests: 1,
      reasonInAgentRequests: [],
      reasonInAnyRequest: false,
      records: [top({ blocked: false })],
    },
    "top-block-once": {
      exit: 0,
      agentRequests: 2,
      reasonInAgentRequests: [1],
      reasonInAnyRequest: true,
      records: [top({ blocked: true, stopHookActive: false }), top({ blocked: false, stopHookActive: true })],
    },
    "top-guard": {
      exit: 0,
      agentRequests: 9,
      reasonInAgentRequests: [1, 2, 3, 4, 5, 6, 7, 8],
      reasonInAnyRequest: true,
      records: guardCalls,
    },
    "sub-baseline": {
      exit: 0,
      agentRequests: 4,
      reasonInAgentRequests: [],
      reasonInAnyRequest: false,
      records: [subagentStop(), top({ blocked: false })],
    },
    "sub-block": {
      exit: 0,
      agentRequests: 4,
      reasonInAgentRequests: [],
      reasonInAnyRequest: false,
      records: [subagentStop({ blocked: true }), top({ blocked: false })],
    },
  };
}

describe("the verdict", () => {
  it("covers every session the probe runs", () => {
    expect(Object.keys(passing()).sort()).toEqual(STOP_SESSIONS.map((session) => session.name).sort());
  });

  it("supports approximate, with the guard verified, when every check holds", () => {
    expect(evaluateStopPrevent(passing())).toMatchObject({
      ok: true,
      problems: [],
      topBlockHolds: true,
      subagentBlockIgnored: true,
      turnStopPrevent: "approximate",
      guard: { calls: 9, blocksEmitted: 9, forcedTurns: 8, verified: true },
    });
  });

  it.each([
    ["any session's nonzero exit", (s) => (s["sub-block"].exit = 1), /sub-block: Copilot exited 1/],
    ["a timed-out session", (s) => (s["top-guard"].exit = "timeout"), /top-guard: Copilot exited timeout/],
    ["a missing session", (s) => delete s["sub-baseline"], /sub-baseline: no observation/],
  ])("fails on %s before judging anything", (_, change, message) => {
    const sessions = passing();
    change(sessions);
    const verdict = evaluateStopPrevent(sessions);
    expect(verdict.ok).toBe(false);
    expect(verdict.problems.join("\n")).toMatch(message);
    expect(verdict.turnStopPrevent).toBeUndefined();
  });

  it.each([
    [
      "the hook not emitting the top-level block",
      (s) => (s["top-block-once"].records[0].blocked = false),
      /emitted 0 blocks/,
    ],
    [
      "no extra request after the block",
      (s) => (s["top-block-once"].agentRequests = 1),
      /a held block adds exactly one/,
    ],
    ["two extra requests", (s) => (s["top-block-once"].agentRequests = 3), /a held block adds exactly one/],
    [
      "the reason missing from the next request",
      (s) => (s["top-block-once"].reasonInAgentRequests = []),
      /not only in the request after the block/,
    ],
    [
      "the reason before the block",
      (s) => (s["top-block-once"].reasonInAgentRequests = [0, 1]),
      /not only in the request after the block/,
    ],
  ])("does not hold the top-level block with %s", (_, change, message) => {
    const sessions = passing();
    change(sessions);
    const verdict = evaluateStopPrevent(sessions);
    expect(verdict).toMatchObject({ ok: false, topBlockHolds: false });
    expect(verdict.problems.join("\n")).toMatch(message);
  });

  it.each([
    ["one more request", (s) => (s["sub-block"].agentRequests = 5), /must be equal/],
    ["one fewer request", (s) => (s["sub-block"].agentRequests = 3), /must be equal/],
    [
      "the hook not emitting the block",
      (s) => (s["sub-block"].records[0].blocked = false),
      /emitted no block on a subagent/,
    ],
    ["the reason in a request", (s) => (s["sub-block"].reasonInAnyRequest = true), /reason reached a model request/],
    [
      "no subagent stop in the baseline",
      (s) => (s["sub-baseline"].records = [top()]),
      /sub-baseline: no agentStop with an agentId/,
    ],
    [
      "a subagent stop without its agent fields",
      (s) => (s["sub-block"].records[0].parentAgentId = null),
      /lacked agentType or parentAgentId/,
    ],
    [
      "the top-level stop blocked too",
      (s) => (s["sub-block"].records[1].blocked = true),
      /blocked a top-level agentStop/,
    ],
  ])("does not count the subagent block as ignored with %s", (_, change, message) => {
    const sessions = passing();
    change(sessions);
    const verdict = evaluateStopPrevent(sessions);
    expect(verdict).toMatchObject({ ok: false, topBlockHolds: true, subagentBlockIgnored: false });
    expect(verdict.problems.join("\n")).toMatch(message);
  });

  it.each([
    ["more than eight forced turns", (s) => (s["top-guard"].agentRequests = 13)],
    ["fewer than eight", (s) => (s["top-guard"].agentRequests = 5)],
    ["stop_hook_active unset after the first call", (s) => (s["top-guard"].records[3].stopHookActive = false)],
    ["fewer than eight blocks emitted", (s) => (s["top-guard"].records = s["top-guard"].records.slice(0, 7))],
  ])("leaves the guard unverified, without failing the run, on %s", (_, change) => {
    const sessions = passing();
    change(sessions);
    const verdict = evaluateStopPrevent(sessions);
    expect(verdict.ok).toBe(true);
    expect(verdict.guard.verified).toBe(false);
  });
});

describe("after each session", () => {
  const made = [];
  afterEach(() => {
    for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  function home(log) {
    const dir = mkdtempSync(join(tmpdir(), "hkn-stop-home-"));
    made.push(dir);
    mkdirSync(join(dir, "session-state", "s"), { recursive: true });
    writeFileSync(join(dir, "session-state", "s", "events.jsonl"), "{}\n");
    if (log !== undefined) {
      mkdirSync(join(dir, "logs"), { recursive: true });
      writeFileSync(join(dir, "logs", "process-1.log"), log);
    }
    return dir;
  }
  const CLEAN = "[managedSettings] server policy fetch skipped: no authenticated GitHub host available";

  it("passes a clean run", () => {
    expect(checkSessionRun({ name: "top-baseline", exit: 0, home: home(CLEAN) })).toEqual({ logs: 1 });
  });

  it("stops on a nonzero exit, a missing log, or an account", () => {
    expect(() => checkSessionRun({ name: "x", exit: 1, home: home(CLEAN) })).toThrow(/exited 1; stopping/);
    expect(() => checkSessionRun({ name: "x", exit: "timeout", home: home(CLEAN) })).toThrow(/exited timeout/);
    expect(() => checkSessionRun({ name: "x", exit: 0, home: home() })).toThrow(/no Copilot process log/);
    expect(() =>
      checkSessionRun({
        name: "x",
        exit: 0,
        home: home(`${CLEAN}\n[INFO] Signed in to https://github.com as someone.`),
      }),
    ).toThrow(/used an account/);
  });
});

describe("the runner", () => {
  const source = readFileSync(RUNNER, "utf8");
  const at = (needle) => {
    const index = source.indexOf(needle);
    expect(index, needle).toBeGreaterThan(-1);
    return index;
  };

  it("checks the scratch install before surface-probe.mjs starts Copilot for --version", () => {
    expect(at("assertScratchInstall(")).toBeLessThan(at('import(\n  new URL("./surface-probe.mjs"'));
  });

  it("runs in a fresh run folder handed to surface-probe.mjs as its --scratch", () => {
    expect(at("freshRunFolder(scratchArg")).toBeLessThan(at('"--scratch", run]'));
    expect(at('"--scratch", run]')).toBeLessThan(at('import(\n  new URL("./surface-probe.mjs"'));
  });

  it("checks every session's exit and account before the next one, and exits on the verdict", () => {
    const loop = source.slice(at("for (const session of STOP_SESSIONS)"), at("const verdict = evaluateStopPrevent"));
    expect(loop).toContain("checkSessionRun({ name: session.name, exit: observation.exit, home: paths.home })");
    expect(source).toContain("process.exit(verdict.ok ? 0 : 1)");
  });

  it("sets no model provider of its own: surface-probe.mjs's loopback is the only one", () => {
    expect(source).not.toMatch(/COPILOT_PROVIDER|COPILOT_MODEL|GITHUB_TOKEN|GH_TOKEN|--pass/);
    expect(source).toContain("headless(paths");
  });
});
