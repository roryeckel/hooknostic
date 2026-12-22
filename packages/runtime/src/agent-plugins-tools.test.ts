import { describe, expect, it } from "vitest";

import { addContext, block, copyJsonValue, hook, replaceInput, replaceOutput } from "@hooknostic/sdk";
import { toolInvocationSchema, toolProfileSchema } from "@hooknostic/sdk/schemas";

import { decodeStandardEvent, dispatchStandardEvent, encodeStandardReply } from "./agent-plugins.js";
import { dispatch } from "./dispatch.js";

// Constructed from the published 1.1.0 §§7.3.6–7. Not adapter fixtures.
const before = {
  hook_event_name: "PreToolUse",
  cwd: "/agent",
  session_id: "root",
  tool_use_id: "call",
  tool_name: "opaque",
  tool_input: ["native", null],
};
const after = { ...before, hook_event_name: "PostToolUse", tool_result: { failed: true } };
const options = { targetId: "portable", pluginRoot: "/plugin" };
const operations = [
  { kind: "write", path: "/new" },
  { kind: "edit", path: "/a" },
  { kind: "move", from: "/a", to: "/b" },
  { kind: "delete", path: "/old" },
  { kind: "delete", path: "/old" },
];
const modify = { name: "file.modify", input: { operations } };
const shell = { name: "shell", input: { command: "check" } };
const read = { name: "file.read", input: { path: "C:\\src\\a" } };
const fetch = { name: "web.fetch", input: { url: "https://example.org/path" } };
const search = { name: "web.search", input: { queries: ["a", "b", "a"] } };
const text = { type: "text", text: "" };

function decode(raw: { hook_event_name: string; [key: string]: unknown }) {
  const event = decodeStandardEvent(raw.hook_event_name, raw);
  if (event.event !== "tool.before" && event.event !== "tool.after") throw new Error("not a tool event");
  return event;
}

describe("Agent Plugins tool profiles", () => {
  it("keeps arbitrary MCP JSON keys without accepting non-JSON arguments or results", () => {
    const args = JSON.parse('{"__proto__":1,"nested":[{"toJSON":"opaque"}]}');
    const mcp = { name: "mcp", input: { name: "lookup", arguments: args } };
    for (const bad of [new Map(), { callback: () => 1 }, { value: undefined }]) {
      expect(toolProfileSchema.safeParse({ ...mcp, result: bad }).success).toBe(false);
      expect(toolProfileSchema.safeParse({ ...mcp, input: { name: "lookup", arguments: bad } }).success).toBe(false);
    }
    const event = decode({ ...before, tool_profile: mcp });
    const view = event.tool.profile;
    if (view?.name !== "mcp") throw new Error("missing MCP profile");
    expect(view.input.arguments).toStrictEqual(args);
    expect(Object.isFrozen(view.input.arguments.nested)).toBe(true);
    expect(Object.isFrozen(args.nested)).toBe(false);
    // The read-side exception must not leak through the public copy options.
    const options = { freeze: true, wire: true };
    expect(() => copyJsonValue(args, options)).toThrow("not a JSON value");
  });

  it("keeps an MCP projection when a JSON number overflows in arguments or results", () => {
    const profile = JSON.parse(`{
      "name":"mcp","input":{"name":"publish","arguments":{"limits":[1e309]}},
      "result":{"content":[],"structuredContent":{"total":-2.00E+400}}
    }`);
    const pending = decode({ ...before, tool_profile: profile });
    const completed = decode({
      ...after,
      tool_profile: { ...profile, input: { name: "publish", arguments: {} } },
    });
    for (const { tool } of [pending, completed]) {
      expect(tool.kind).toBe("mcp");
      expect(toolInvocationSchema.parse(tool)).toEqual(tool);
    }
    const input = pending.tool.profile;
    const output = completed.tool.profile;
    if (input?.name !== "mcp" || output?.name !== "mcp") throw new Error("missing MCP profile");
    expect(input.input.arguments.limits).toEqual([Infinity]);
    expect(Object.isFrozen(input.input.arguments.limits)).toBe(true);
    expect(output.result?.structuredContent).toEqual({ total: -Infinity });
    expect(Object.isFrozen(output.result?.structuredContent)).toBe(true);
    expect(() => copyJsonValue(input.input.arguments, { freeze: true })).toThrow("not a JSON value");
    expect(toolProfileSchema.safeParse({ ...profile, result: { total: NaN } }).success).toBe(false);
  });

  it("retains deeply nested MCP arguments and results in the frozen projection", () => {
    const depth = 8000;
    const leaf = { value: -0 };
    let graph: unknown = leaf;
    for (let i = 0; i < depth; i++) graph = [graph];
    const input = { name: "publish", arguments: { graph } };
    const result = { content: [], structuredContent: { graph } };
    const event = decode({ ...after, tool_profile: { name: "mcp", input, result } });
    const profile = event.tool.profile;
    if (profile?.name !== "mcp") throw new Error("lost MCP profile");
    const data = profile.result?.structuredContent as typeof result.structuredContent;
    for (let value of [profile.input.arguments.graph, data.graph]) {
      for (let i = 0; i < depth; i++) {
        if (!Array.isArray(value) || !Object.isFrozen(value)) throw new Error(`lost frozen array at depth ${i}`);
        value = value[0];
      }
      expect(value).toEqual(leaf);
      expect(Object.isFrozen(value)).toBe(true);
    }
    expect(Object.isFrozen(leaf)).toBe(false);
    expect(Object.isFrozen(graph)).toBe(false);
  });

  it("keeps the complete operations of one call, stripping only additive fields from the read-only projection", () => {
    const profile = {
      ...modify,
      input: { extra: 1, operations: operations.map((op) => ({ ...op, extra: "new" })) },
      result: { error: "a future pre-tool key" },
    };
    const raw = { ...before, tool_profile: profile, tool_cwd: "/elsewhere" };
    const event = decode(raw);
    expect(event.raw).toBe(raw);
    expect(event.tool.input).toBe(raw.tool_input);
    expect(event.tool).toEqual({ kind: "other", nativeName: "opaque", input: raw.tool_input, profile: modify });
    expect(event.correlation).toEqual({ toolCallId: "call" });
    const view = event.tool.profile;
    if (view?.name !== "file.modify") throw new Error("missing file modifications");
    expect(Object.isFrozen(view.input.operations)).toBe(true);
    expect(Object.isFrozen(view.input.operations[2])).toBe(true);
    expect(raw.tool_profile.input.operations[2]!.extra).toBe("new");
    expect(toolInvocationSchema.parse(event.tool)).toEqual(event.tool);
    expect(toolInvocationSchema.safeParse({ ...event.tool, profile }).success).toBe(false);
  });

  it("carries each completed profile apart from the native result, including failures", () => {
    const mcp = { name: "mcp", input: { name: "read", arguments: JSON.parse('{"__proto__":1,"nested":[1]}') } };
    for (const profile of [
      { ...shell, result: { output: "", exit_code: 2 } },
      { ...read, result: { content: [text, { type: "binary", media_type: "image/png", data: "YQ==" }] } },
      { ...read, result: { error: "missing" } },
      { ...modify, result: {} },
      { ...modify, result: { error: "partial" } },
      { ...fetch, result: { status_code: 404, content: [text] } },
      { ...search, result: { items: [{ url: "https://example.org", title: "", snippet: "a" }] } },
      { ...search, result: { error: "bad query" } },
      { ...mcp, result: { isError: true, content: [text], arbitrary: { value: 1 } } },
    ]) {
      const raw = { ...after, tool_profile: { ...profile, result: { ...profile.result } } };
      const event = decode(raw);
      if (event.event !== "tool.after") throw new Error("not a completed call");
      expect(event.output).toBe(raw.tool_result);
      expect(event.tool.input).toBe(raw.tool_input);
      expect(event.correlation).toEqual({ toolCallId: before.tool_use_id });
      expect(event.tool).toEqual({
        nativeName: "opaque",
        kind: profile.name === "file.modify" ? "other" : profile.name,
        input: before.tool_input,
        profile,
      });
      expect(toolInvocationSchema.parse(event.tool)).toEqual(event.tool);
      expect(event.tool.profile?.result).not.toBe(raw.tool_profile.result);
      expect(Object.isFrozen(raw.tool_profile.result)).toBe(false);
    }
  });

  it("runs the guard even when a profile is missing, unknown or only partially readable", async () => {
    const guard = hook("tool.before", {
      id: "gate",
      capabilities: { block: "required" },
      run: ({ tool }) => (!tool.profile && tool.kind === "other" ? block("unclassified") : undefined),
    });
    for (const profile of [
      undefined,
      { ...shell, name: "future" },
      { name: "file.modify", input: { operations: [] } },
      { name: "file.modify", input: { operations: [...operations, { kind: "move", from: "/a", to: "b" }] } },
      { name: "file.modify", input: { operations: [...operations, { kind: "link", path: "/a" }] } },
      { name: "file.read", input: { path: "relative" } },
      { name: "web.fetch", input: { url: "ftp://example.org" } },
      { name: "web.search", input: { queries: [] } },
      { name: "mcp", input: { name: "read", arguments: [] } },
      { name: "shell", input: { command: 0 } },
    ]) {
      const raw = { ...before, tool_name: "shell", tool_input: shell.input, tool_profile: profile };
      const event = decode(raw);
      expect(event.raw).toBe(raw);
      expect(event.tool).not.toHaveProperty("profile");
      const result = await dispatchStandardEvent([guard], event, options);
      expect(encodeStandardReply(result)).toEqual({ decision: "deny", reason: "unclassified" });
    }
  });

  it("isolates native data and raw edits while keeping the reported profile read-only", async () => {
    const input = JSON.parse('{"__proto__":{"path":"original"},"toJSON":-0}');
    const output = [{ status: "failed" }];
    const raw = {
      ...after,
      tool_input: input,
      tool_result: output,
      tool_profile: { name: "file.modify", input: { operations: [{ kind: "delete", path: "/original" }] }, result: {} },
      // An unrelated additive property must not prevent dispatch at the JS recursion limit.
      future: JSON.parse("[".repeat(8000) + "0" + "]".repeat(8000)),
    };
    const event = decode(raw);
    const redact = hook("tool.after", {
      id: "log",
      run(e) {
        const record = e.raw as typeof raw;
        record.tool_input.__proto__.path = "redacted";
        record.tool_result[0]!.status = "redacted";
        record.tool_profile.input.operations[0]!.path = "/redacted";
        e.correlation.toolCallId = "redacted";
        throw new Error("log failed");
      },
    });
    const report = hook("tool.after", {
      id: "report",
      fields: ["tool.profile", "correlation.toolCallId"],
      capabilities: { "context.add": "required" },
      run(e) {
        const record = e.raw as typeof raw;
        const profile = e.tool.profile;
        if (profile?.name !== "file.modify" || !Object.isFrozen(profile.input.operations[0])) return;
        if (record.tool_input !== e.tool.input || record.tool_result !== e.output) return;
        if (!Object.hasOwn(record.tool_input, "__proto__") || !Object.is(record.tool_input.toJSON, -0)) return;
        return addContext(
          [
            record.tool_input.__proto__.path,
            record.tool_result[0]!.status,
            record.tool_profile.input.operations[0]!.path,
            e.correlation.toolCallId,
          ].join(":"),
        );
      },
    });
    const result = await dispatchStandardEvent([redact, report], event, options);
    expect(result.errors).toMatchObject([{ hookId: "log", message: "log failed" }]);
    expect(encodeStandardReply(result)).toEqual({
      additional_context: `original:failed:/original:${before.tool_use_id}`,
    });
    expect(input.__proto__.path).toBe("original");
    expect(output[0]!.status).toBe("failed");
  });

  it("does not publish a partial completed profile or turn malformed results into successes", () => {
    for (const profile of [
      shell,
      { ...shell, result: { output: "", exit_code: 0.5 } },
      { ...read, result: { content: [text, { type: "future", text: "opaque" }] } },
      { ...read, result: { content: [{ type: "binary", media_type: "image/png", data: "?" }] } },
      { ...read, result: { content: [], error: "bad" } },
      { ...modify, result: { error: false } },
      { ...fetch, result: { status_code: 600, content: [] } },
      { ...search, result: { items: [{ url: "" }] } },
      { ...search, result: { items: [], error: "bad" } },
    ]) {
      const event = decode({ ...after, tool_profile: profile });
      expect(event.tool, JSON.stringify(profile)).not.toHaveProperty("profile");
      expect(event.tool.kind).toBe("other");
    }
  });

  it("distinguishes opaque JSON nulls from missing required fields and rejects empty identifiers", async () => {
    for (const raw of [
      { ...before, tool_use_id: "" },
      { ...before, tool_name: "" },
      { ...before, tool_input: undefined },
      { ...after, tool_result: undefined },
    ]) {
      expect(() => decode(raw)).toThrow(/tool_/);
    }
    const event = decode({ ...after, tool_input: null, tool_result: null });
    const result = await dispatchStandardEvent(
      [
        hook("tool.after", {
          id: "notice",
          capabilities: { "context.add": "required", "output.replace": "optional" },
          run: ({ tool, output }, ctx) =>
            !ctx.capabilities.has("output.replace") && tool.input === null && output === null
              ? addContext("done")
              : undefined,
        }),
      ],
      event,
      options,
    );
    expect(encodeStandardReply(result)).toEqual({ additional_context: "done" });
  });

  it("drops a reported profile on generic dispatch rewrites of either native payload", async () => {
    const pre = decode({ ...before, tool_profile: shell });
    const post = decode({ ...after, tool_profile: { ...shell, result: { exit_code: 0, output: "" } } });
    const hooks = [
      hook("tool.before", { id: "in", capabilities: { "input.replace": "required" }, run: () => replaceInput(1) }),
      hook("tool.after", { id: "out", capabilities: { "output.replace": "required" }, run: () => replaceOutput(2) }),
    ];
    for (const event of [pre, post]) {
      expect(event.tool.profile?.name).toBe("shell");
      const result = await dispatch(hooks, event, {
        targetId: "fake",
        harness: { id: "fake" },
        capabilities: { "tool.before.input.replace": "exact", "tool.after.output.replace": "exact" },
      });
      expect(result.errors).toEqual([]);
      expect(event.tool).not.toHaveProperty("profile");
    }
  });
});
