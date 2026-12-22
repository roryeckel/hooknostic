import { describe, expect, it } from "vitest";

import { addContext, block, hook, notify, preventStop } from "@hooknostic/sdk";

import { decodeStandardEvent, dispatchStandardEvent, encodeStandardReply } from "./agent-plugins.js";
import { standardDeclarations } from "./agent-plugins-declarations.js";
import { aggregateStandardReplies } from "./agent-plugins-results.js";

// Constructed from Agent Plugins 1.1.0 §§7.3.3–8, not a client recording.
const input = { hook_event_name: "UserPromptSubmit", session_id: "s", cwd: "/work", prompt: "" };
const options = { targetId: "portable", pluginRoot: "/plugin" };
const stop = { hook_event_name: "Stop", session_id: "s", cwd: "/work", continuation_active: false };

describe("Agent Plugins 1.1 handler", () => {
  it("keeps a textless submission and additive input verbatim without inventing client fields", () => {
    const raw = { ...input, cwd: String.raw`C:\work`, model: "future", extension: [{ nested: 1 }] };
    const event = decodeStandardEvent("UserPromptSubmit", raw);
    expect(event.raw).toBe(raw);
    expect(event).toEqual({
      schemaVersion: 1,
      event: "prompt.before",
      harness: { id: "agent-plugins", nativeEvent: "UserPromptSubmit" },
      session: { id: "s", cwd: raw.cwd },
      correlation: {},
      raw,
      prompt: "",
    });
  });

  it.for([
    null,
    [],
    {},
    { ...input, session_id: "" },
    { ...input, cwd: "repo" },
    { ...input, prompt: null },
    { ...input, hook_event_name: "SessionStart" },
  ])("refuses invalid or misrouted input %j", (raw) => {
    expect(() => decodeStandardEvent("UserPromptSubmit", raw)).toThrow();
  });

  it("dispatches one ordered group under the configured name; denial suppresses context and ends only this group", async () => {
    const seen: string[] = [];
    const hooks = [
      hook("prompt.before", {
        id: "first",
        targets: { include: ["portable"] },
        capabilities: { "context.add": "required" },
        run: (_, ctx) => {
          seen.push(ctx.harness.id, ctx.plugin!.root, ctx.capabilities.level("context.add"));
          return [addContext("a"), addContext("")];
        },
      }),
      hook("prompt.before", {
        id: "other",
        targets: { include: ["agent-plugins"] },
        capabilities: { block: "required" },
        run: () => block("wrong target"),
      }),
      hook("prompt.before", {
        id: "gate",
        capabilities: { block: "required" },
        run: ({ prompt }) => (prompt ? block("no") : undefined),
      }),
      hook("prompt.before", {
        id: "last",
        capabilities: { "context.add": "required" },
        run: () => {
          seen.push("last");
          return addContext("b");
        },
      }),
    ];
    const run = async (prompt: string) =>
      encodeStandardReply(
        await dispatchStandardEvent(hooks, decodeStandardEvent("UserPromptSubmit", { ...input, prompt }), options),
      );
    expect(await run("")).toEqual({ additional_context: "a\nb" });
    expect(await run("blocked")).toEqual({ decision: "deny", reason: "no" });
    expect(seen).toEqual(["agent-plugins", "/plugin", "exact", "last", "agent-plugins", "/plugin", "exact"]);
  });

  it("keeps the checked guard in the chain if a preceding hook edits the exported definitions", async () => {
    const guard = hook("prompt.before", { id: "gate", capabilities: { block: "required" }, run: () => block("no") });
    const first = hook("prompt.before", {
      id: "first",
      run() {
        guard.run = () => undefined;
        delete guard.capabilities["prompt.before.block"];
      },
    });
    const hooks = [first, guard];
    const event = decodeStandardEvent("UserPromptSubmit", input);
    const result = await dispatchStandardEvent(hooks, event, {
      ...options,
      declarations: standardDeclarations(hooks, options.targetId),
    });
    expect(encodeStandardReply(result)).toEqual({ decision: "deny", reason: "no" });
  });

  it("rejects an empty denial before it can terminate dispatch, respecting the handler error policy", async () => {
    const gate = hook("prompt.before", { id: "gate", capabilities: { block: "required" }, run: () => block("") });
    const event = decodeStandardEvent("UserPromptSubmit", input);
    const open = await dispatchStandardEvent([gate], event, options);
    expect(open.errors).toMatchObject([{ code: "HN401" }]);
    expect(encodeStandardReply(open)).toBeUndefined();
    const closed = await dispatchStandardEvent([gate], event, { ...options, policy: { onHookError: "block" } });
    expect(encodeStandardReply(closed)).toMatchObject({ decision: "deny", reason: expect.stringContaining("gate") });
  });

  it("does not promote a missing session channel or let a refused effect consume the context budget", async () => {
    const event = decodeStandardEvent("SessionStart", { ...input, hook_event_name: "SessionStart" });
    expect(event).not.toHaveProperty("prompt");
    const result = await dispatchStandardEvent(
      [
        hook("session.start", {
          id: "start",
          capabilities: { "context.add": "required", notify: "optional" },
          run: (_, ctx) => [notify("unsupported"), addContext(ctx.capabilities.has("notify") ? "bad" : "hello")],
        }),
      ],
      event,
      { ...options, policy: { contextCharLimit: 2 } },
    );
    expect(result.errors.map(({ code }) => code)).toEqual(["HN401", "HN103"]);
    expect(encodeStandardReply(result)).toEqual({ additional_context: "he" });
  });

  it("requires a real Stop boolean and leaves future fields in raw", () => {
    for (const value of [undefined, null, 0, 1, "false", "true"]) {
      expect(() => decodeStandardEvent("Stop", { ...stop, continuation_active: value })).toThrow(/continuation_active/);
    }
    for (const active of [false, true]) {
      const raw = { ...stop, continuation_active: active, lastMessage: "extra", prompt: "extra" };
      const event = decodeStandardEvent("Stop", raw);
      expect(event.raw).toBe(raw);
      expect(event).toEqual({
        schemaVersion: 1,
        event: "turn.stop",
        harness: { id: "agent-plugins", nativeEvent: "Stop" },
        session: { id: "s", cwd: "/work" },
        correlation: {},
        continuationActive: active,
        raw,
      });
    }
  });

  it("lets the hook decide whether to continue again and preserves its nonempty instruction", async () => {
    const again = hook("turn.stop", {
      id: "again",
      fields: ["continuationActive"],
      capabilities: { prevent: "required" },
      run: (event, ctx) =>
        event.continuationActive && ctx.capabilities.has("prevent") ? preventStop("  Check the result.\n") : undefined,
    });
    const fallback = hook("turn.stop", {
      id: "fallback",
      capabilities: { prevent: "required" },
      run: () => preventStop(),
    });
    const first = decodeStandardEvent("Stop", stop);
    const next = decodeStandardEvent("Stop", { ...stop, continuation_active: true });
    expect(encodeStandardReply(await dispatchStandardEvent([again], first, options))).toBeUndefined();
    const hooks = [again, fallback];
    const initial = await dispatchStandardEvent(hooks, first, options);
    expect(initial.terminatedBy).toBe("fallback");
    expect(encodeStandardReply(initial)).toEqual({ decision: "continue", reason: "hooknostic: continue working" });
    const repeated = await dispatchStandardEvent(hooks, next, options);
    expect(repeated.terminatedBy).toBe("again");
    expect(encodeStandardReply(repeated)).toEqual({ decision: "continue", reason: "  Check the result.\n" });
  });

  it("rejects an empty Stop reason before terminating the group, even under the block policy", async () => {
    const empty = hook("turn.stop", {
      id: "empty",
      capabilities: { prevent: "required" },
      run: () => preventStop(""),
    });
    const valid = hook("turn.stop", {
      id: "valid",
      capabilities: { prevent: "required" },
      run: () => preventStop("Run the tests."),
    });
    const event = decodeStandardEvent("Stop", stop);
    const policy = { ...options, policy: { onHookError: "block" as const } };
    const error = await dispatchStandardEvent([empty], event, policy);
    expect(error.errors).toMatchObject([{ hookId: "empty", code: "HN401" }]);
    expect(encodeStandardReply(error)).toBeUndefined();
    const result = await dispatchStandardEvent([empty, valid], event, policy);
    expect(result.terminatedBy).toBe("valid");
    expect(encodeStandardReply(result)).toEqual({ decision: "continue", reason: "Run the tests." });
  });
});

const success = (value: unknown) => ({ status: 0, stdout: Buffer.from(JSON.stringify(value)) });
const denial = success({ decision: "deny", reason: "no" });
const context = success({ additional_context: "one" });
const allow = success({ decision: "allow" });
const more = success({ decision: "continue", reason: "next" });

describe("Agent Plugins 1.1 command results", () => {
  it("discards only replies with repeated fields, including escaped spellings and identical values", () => {
    const raw = (text: string) => ({ status: 0, stdout: Buffer.from(text) });
    const ambiguous = raw(String.raw`{"reason":null,"decision":"deny","reas\u006fn":"new"}`);
    const literal = 'See {"decision":"deny"}: "a:b"\\';
    const valid = raw(`{ "additional_\\u0063ontext" \n: ${JSON.stringify(literal)} }`);
    expect(aggregateStandardReplies("UserPromptSubmit", [valid, ambiguous, valid])).toEqual({
      contexts: [literal, literal],
      failures: [1],
    });
    expect(aggregateStandardReplies("PreToolUse", [raw('{"decision":"deny","decision":"allow"}')])).toEqual({
      failures: [0],
    });
    const repeated = raw('{"additional_context":"same","additional_context":"same"}');
    for (const event of ["SessionStart", "PostToolUse"] as const)
      expect(aggregateStandardReplies(event, [repeated, context])).toEqual({ contexts: ["one"], failures: [0] });
    const conflicting = raw('{"decision":"deny","decision":"continue","reason":"again"}');
    expect(aggregateStandardReplies("Stop", [more, conflicting, more])).toEqual({
      decision: "continue",
      reasons: ["next", "next"],
      failures: [1],
    });
  });

  it("rejects extra keys, junk, invalid UTF-8, wrong decisions, nonzero status and non-JSON whitespace by occurrence", () => {
    const invalid = [
      success({}),
      success([]),
      success({ additional_context: "" }),
      success({ decision: "deny", reason: "" }),
      success({ decision: "deny", reason: "no", extra: 1 }),
      allow,
      more,
      { ...denial, status: 1 },
      { ...denial, status: null },
      ...["\u00a0", "\ufeff", "{}", "{}{}", `${denial.stdout}junk`].map((text) => ({
        status: 0,
        stdout: Buffer.from(text),
      })),
      {
        status: 0,
        stdout: Buffer.concat([Buffer.from('{"additional_context":"'), Buffer.of(0xff), Buffer.from('"}')]),
      },
    ];
    expect(
      aggregateStandardReplies("UserPromptSubmit", [
        { status: 0, stdout: Buffer.from(" \r\n\t") },
        ...invalid,
        context,
        context,
        { status: 0, stdout: Buffer.alloc(0) },
      ]),
    ).toEqual({ contexts: ["one", "one"], failures: invalid.map((_, index) => index + 1) });
  });

  it("considers every command, discarding all prompt context on denial, even alongside failures", () => {
    expect(aggregateStandardReplies("UserPromptSubmit", [context, denial, success({}), context, denial])).toEqual({
      decision: "deny",
      reasons: ["no", "no"],
      failures: [2],
    });
  });

  it("never confuses a discretionary allow with no opinion, a denial, or a continuation", () => {
    expect(aggregateStandardReplies("PreToolUse", [])).toEqual({ failures: [] });
    expect(aggregateStandardReplies("PreToolUse", [allow, more, context])).toEqual({
      decision: "allow",
      failures: [1, 2],
    });
    expect(aggregateStandardReplies("PreToolUse", [denial, allow])).toEqual({
      decision: "deny",
      reasons: ["no"],
      failures: [],
    });
    expect(aggregateStandardReplies("Stop", [more, denial, more])).toEqual({
      decision: "continue",
      reasons: ["next", "next"],
      failures: [1],
    });
    expect(aggregateStandardReplies("Stop", [denial])).toEqual({ failures: [0] });
  });

  it.each(["PostToolUse", "SessionStart"] as const)(
    "preserves every successful %s context without the SDK group's cap",
    (event) => {
      const long = "a".repeat(20_000);
      expect(aggregateStandardReplies(event, [context, denial, success({ additional_context: long })])).toEqual({
        contexts: ["one", long],
        failures: [1],
      });
    },
  );
});
