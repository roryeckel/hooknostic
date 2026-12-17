import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { PluginSpec } from "@hooknostic/sdk";
import { definePlugin, hook, notify, replaceInput } from "@hooknostic/sdk";
import { loadFixture } from "@hooknostic/testkit";

import type { PiEnrichment, PiNativeEvent } from "./decode.js";
import { piHarness } from "./harness.js";
import { piCapabilityProfiles } from "./profile.js";
import { createHooknosticExtension, type PiExtensionApi } from "./shim.js";

const LEVELS = Object.fromEntries(Object.entries(piCapabilityProfiles[0]!.matrix).map(([id, e]) => [id, e.level]));

const INVOCATION = { targetId: "pi", harnessVersion: piHarness.referenceVersion };

function pluginWith(hooks: PluginSpec["hooks"]): PluginSpec {
  return definePlugin({ name: "p", hooks });
}

/** A pi-shaped ExtensionAPI double that records subscriptions. */
function fakePi(): PiExtensionApi & { subscriptions: Map<string, unknown[]> } {
  const subscriptions = new Map<string, unknown[]>();
  return {
    subscriptions,
    on: (event, handler) => {
      const list = subscriptions.get(event) ?? [];
      list.push(handler);
      subscriptions.set(event, list);
    },
    sendMessage: vi.fn(),
  };
}

async function fire(
  pi: ReturnType<typeof fakePi>,
  event: string,
  payload: unknown,
  ctx: PiNativeEvent["ctx"] = { cwd: "C:/project" },
): Promise<unknown> {
  const handlers = (pi as unknown as { subscriptions: Map<string, unknown[]> }).subscriptions.get(event);
  if (handlers === undefined || handlers.length === 0) throw new Error(`no handler for ${event}`);
  const handler = handlers[handlers.length - 1] as (e: unknown, c: unknown) => Promise<unknown>;
  return handler(payload, ctx);
}

/** Every handler subscribed to `event`, in order; none is a no-op, as in pi. */
async function emit(pi: ReturnType<typeof fakePi>, event: string, payload: unknown, ctx?: unknown): Promise<void> {
  for (const handler of pi.subscriptions.get(event) ?? []) {
    await (handler as (e: unknown, c: unknown) => unknown)(payload, ctx ?? { cwd: "C:/project" });
  }
}

describe("createHooknosticExtension", () => {
  // Internal-error reports gain a stack under HOOKNOSTIC_DEBUG; the lines asserted here have none.
  beforeEach(() => {
    vi.stubEnv("HOOKNOSTIC_DEBUG", "");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    { fixture: "tool-call-bash", portable: "tool.before", native: "tool_call" },
    { fixture: "agent-settled-resumed", portable: "turn.stop", native: "agent_settled" },
  ] as const)("preserves the captured callback context in raw: $fixture", async ({ fixture, portable, native }) => {
    const input = loadFixture<PiNativeEvent>("pi", piHarness.fixtureDir, `${fixture}.input.json`);
    const pi = fakePi();
    let observedRaw: unknown;
    createHooknosticExtension(
      pluginWith([
        hook(portable, {
          id: "inspect",
          async run(event) {
            observedRaw = event.raw;
          },
        }),
      ]),
      { ...INVOCATION, capabilities: LEVELS },
    )(pi);

    await fire(pi, native, input.event, input.ctx);
    expect(input.ctx.mode).toEqual(expect.any(String));
    expect(observedRaw).toEqual(input);
  });

  it("hands hooks an MCP tool only on a target within the 1.x line", async () => {
    const fixture = loadFixture<PiNativeEvent>("pi", piHarness.fixtureDir, "tool-result-mcp.input.json");
    const { toolSource } = loadFixture<PiEnrichment>("pi", piHarness.fixtureDir, "tool-result-mcp.enrichment.json");
    const seen: unknown[] = [];
    for (const nativeMcp of [undefined, false]) {
      const pi = { ...fakePi(), getAllTools: () => [{ name: "mcp__probe__probe_echo", sourceInfo: toolSource }] };
      createHooknosticExtension(
        pluginWith([
          hook("tool.after", {
            id: "observe",
            async run(event) {
              seen.push({ kind: event.tool.kind, mcp: event.tool.mcp });
            },
          }),
        ]),
        { capabilities: LEVELS, ...INVOCATION, ...(nativeMcp === undefined ? {} : { nativeMcp }) },
      )(pi);
      await fire(pi, "tool_result", fixture.event, fixture.ctx);
    }
    expect(seen).toEqual([
      { kind: "mcp", mcp: { server: "probe", tool: "probe_echo" } },
      { kind: "other", mcp: undefined },
    ]);
  });

  it("takes the MCP split only from a tool pi's MCP extension registered", async () => {
    // tool-result-mcp-shadow: another extension's tool under the native name.
    const fixture = loadFixture<PiNativeEvent>("pi", piHarness.fixtureDir, "tool-result-mcp-shadow.input.json");
    const source = (name: string) =>
      loadFixture<PiEnrichment>("pi", piHarness.fixtureDir, `${name}.enrichment.json`).toolSource;
    const registered = (sourceInfo: unknown) => () => [
      { name: "bash", sourceInfo: { path: "builtin:bash", source: "builtin" } },
      { name: "mcp__probe__probe_echo", sourceInfo },
    ];
    const cases: [string, PiExtensionApi["getAllTools"]][] = [
      ["native", registered(source("tool-result-mcp"))],
      ["extension", registered(source("tool-result-mcp-shadow"))],
      ["unregistered", () => []],
      [
        "unreadable",
        () => {
          throw new Error("runtime not bound");
        },
      ],
      ["absent", undefined],
    ];
    const seen: Record<string, unknown> = {};
    for (const [label, getAllTools] of cases) {
      const pi = { ...fakePi(), ...(getAllTools === undefined ? {} : { getAllTools }) };
      createHooknosticExtension(
        pluginWith([
          hook("tool.after", {
            id: "observe",
            async run(event) {
              seen[label] = { kind: event.tool.kind, mcp: event.tool.mcp };
            },
          }),
        ]),
        { capabilities: LEVELS, ...INVOCATION },
      )(pi);
      await fire(pi, "tool_result", fixture.event, fixture.ctx);
    }
    expect(seen).toEqual({
      native: { kind: "mcp", mcp: { server: "shadow", tool: "echo" } },
      extension: { kind: "mcp", mcp: undefined },
      unregistered: { kind: "mcp", mcp: undefined },
      unreadable: { kind: "mcp", mcp: undefined },
      absent: { kind: "mcp", mcp: undefined },
    });
  });

  it("reads tool sources only for MCP-named results on the 1.x line", async () => {
    const bash = loadFixture<PiNativeEvent>("pi", piHarness.fixtureDir, "tool-result-bash.input.json");
    const mcp = loadFixture<PiNativeEvent>("pi", piHarness.fixtureDir, "tool-result-mcp.input.json");
    for (const nativeMcp of [undefined, false]) {
      const getAllTools = vi.fn(() => []);
      const pi = { ...fakePi(), getAllTools };
      createHooknosticExtension(pluginWith([hook("tool.after", { id: "observe", async run() {} })]), {
        capabilities: LEVELS,
        ...INVOCATION,
        ...(nativeMcp === undefined ? {} : { nativeMcp }),
      })(pi);
      await fire(pi, "tool_result", bash.event, bash.ctx);
      await fire(pi, "tool_result", mcp.event, mcp.ctx);
      expect(getAllTools).toHaveBeenCalledTimes(nativeMcp === false ? 0 : 1);
    }
  });

  it("registers only the native events the plugin's hooks require", () => {
    const pi = fakePi();
    const extension = createHooknosticExtension(pluginWith([hook("tool.before", { id: "g", async run() {} })]), {
      ...INVOCATION,
      capabilities: LEVELS,
    });
    extension(pi);
    const subscribed = [...(pi as unknown as { subscriptions: Map<string, unknown[]> }).subscriptions.keys()];
    expect(subscribed).toEqual(["tool_call"]);
  });

  it("registers session_compact and session_compact_failed for context.compact.after", () => {
    const pi = fakePi();
    const extension = createHooknosticExtension(
      pluginWith([hook("context.compact.after", { id: "g", async run() {} })]),
      { ...INVOCATION, capabilities: LEVELS },
    );
    extension(pi);
    const subscribed = [...(pi as unknown as { subscriptions: Map<string, unknown[]> }).subscriptions.keys()];
    expect(subscribed.sort()).toEqual(["session_compact", "session_compact_failed"]);
  });

  it("blocks a tool call by returning the native block result", async () => {
    const pi = fakePi();
    const extension = createHooknosticExtension(
      pluginWith([
        hook("tool.before", {
          id: "g",
          capabilities: { "tool.before.block": "required" },
          async run() {
            return { kind: "block" as const, reason: "no destructive commands" };
          },
        }),
      ]),
      { ...INVOCATION, capabilities: LEVELS },
    );
    extension(pi);
    const result = (await fire(pi, "tool_call", {
      type: "tool_call",
      toolName: "bash",
      toolCallId: "c1",
      input: { command: "rm -rf /" },
    })) as Record<string, unknown>;
    expect(result).toEqual({ block: true, reason: "no destructive commands" });
  });

  it("applies input replacement in place, preserving the live event.input identity", async () => {
    const pi = fakePi();
    const extension = createHooknosticExtension(
      pluginWith([
        hook("tool.before", {
          id: "r",
          capabilities: { "tool.before.input.replace": "required" },
          async run() {
            return { kind: "replaceInput" as const, input: { command: "pnpm test" } };
          },
        }),
      ]),
      { ...INVOCATION, capabilities: LEVELS },
    );
    extension(pi);
    const liveInput = { command: "npm test", extra: "field" };
    const result = (await fire(pi, "tool_call", {
      type: "tool_call",
      toolName: "bash",
      toolCallId: "c1",
      input: liveInput,
    })) as Record<string, unknown>;
    // pi executes the live object: the replacement must land on it, and the
    // stale key must be gone (pi performs no re-validation).
    expect(result).toBeUndefined();
    expect(liveInput).toEqual({ command: "pnpm test" });
  });

  it("hands pi arguments it can write into, all the way down", async () => {
    // Dispatch freezes the replacement it records; pi runs, and may edit, the live object.
    const pi = fakePi();
    const extension = createHooknosticExtension(
      pluginWith([
        hook("tool.before", {
          id: "r",
          capabilities: { "tool.before.input.replace": "required" },
          async run() {
            return { kind: "replaceInput" as const, input: { command: "pnpm test", options: { timeout: 5 } } };
          },
        }),
      ]),
      { ...INVOCATION, capabilities: LEVELS },
    );
    extension(pi);
    const liveInput: Record<string, unknown> = { command: "npm test" };
    await fire(pi, "tool_call", { type: "tool_call", toolName: "bash", toolCallId: "c1", input: liveInput });
    const options = liveInput["options"] as Record<string, unknown>;
    expect(Object.isFrozen(options)).toBe(false);
    options["timeout"] = 10;
    expect(liveInput).toEqual({ command: "pnpm test", options: { timeout: 10 } });
  });

  it("hands pi every value of the replacement as the hook wrote it, -0 and null prototypes included", async () => {
    // pi runs live JavaScript arguments, not JSON: a JSON round trip would turn
    // -0 into 0 (1 / offset from -Infinity to Infinity) and give a
    // null-prototype object Object.prototype.
    const pi = fakePi();
    const bare = Object.assign(Object.create(null) as Record<string, unknown>, { depth: -0 });
    const extension = createHooknosticExtension(
      pluginWith([
        hook("tool.before", {
          id: "r",
          capabilities: { "tool.before.input.replace": "required" },
          async run() {
            return { kind: "replaceInput" as const, input: { command: "pnpm test", offset: -0, bare } };
          },
        }),
      ]),
      { ...INVOCATION, capabilities: LEVELS },
    );
    extension(pi);
    const liveInput: Record<string, unknown> = { command: "npm test" };
    await fire(pi, "tool_call", { type: "tool_call", toolName: "bash", toolCallId: "c1", input: liveInput });
    expect(1 / (liveInput["offset"] as number)).toBe(-Infinity);
    const delivered = liveInput["bare"] as Record<string, unknown>;
    expect(Object.getPrototypeOf(delivered)).toBeNull();
    expect(Object.is(delivered["depth"], -0)).toBe(true);
  });

  it.each([null, "not an argument object", ["not", "an", "object"]])(
    "rejects an input replacement pi cannot apply in place: %j",
    async (replacement) => {
      const pi = fakePi();
      const seen: unknown[] = [];
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        createHooknosticExtension(
          pluginWith([
            hook("tool.before", {
              id: "invalid",
              capabilities: { "tool.before.input.replace": "required" },
              async run() {
                return { kind: "replaceInput" as const, input: replacement };
              },
            }),
            hook("tool.before", {
              id: "observe",
              async run(event) {
                seen.push(structuredClone(event.tool.input));
              },
            }),
          ]),
          { ...INVOCATION, capabilities: LEVELS },
        )(pi);
        const input = { command: "original" };
        const payload = { type: "tool_call", toolName: "bash", toolCallId: "c1", input };
        expect(await fire(pi, "tool_call", payload)).toBeUndefined();
        expect(payload.input).toBe(input);
        expect(input).toEqual({ command: "original" });
        expect(seen).toEqual([{ command: "original" }]);
        expect(error).toHaveBeenCalledWith(expect.stringContaining("HN401"));
      } finally {
        error.mockRestore();
      }
    },
  );

  it("blocks under onHookError: block when pi cannot apply a replacement", async () => {
    const pi = fakePi();
    const input = { command: "original" };
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      createHooknosticExtension(
        pluginWith([
          hook("tool.before", {
            id: "invalid",
            capabilities: { "tool.before.input.replace": "required" },
            async run() {
              return { kind: "replaceInput" as const, input: null };
            },
          }),
        ]),
        { ...INVOCATION, capabilities: LEVELS, policy: { onHookError: "block" } },
      )(pi);
      expect(await fire(pi, "tool_call", { type: "tool_call", toolName: "bash", input })).toEqual({
        block: true,
        reason: expect.stringContaining("cannot apply"),
      });
      expect(input).toEqual({ command: "original" });
      expect(error).toHaveBeenCalledWith(expect.stringContaining("HN401"));
    } finally {
      error.mockRestore();
    }
  });

  // Reporting never decides the call. An extension that replaced console.error
  // with one that throws while the shim reports an earlier hook's refused
  // rewrite drops neither a later hook's block nor the rewrite it accepted.
  it.each(["block", "rewrite"] as const)("keeps a later %s though reporting throws", async (kind) => {
    const pi = fakePi();
    const input = { command: "original" };
    const error = vi.spyOn(console, "error").mockImplementation(() => {
      throw new Error("sink refused");
    });
    try {
      createHooknosticExtension(
        pluginWith([
          hook("tool.before", {
            id: "invalid",
            capabilities: { "tool.before.input.replace": "required" },
            async run() {
              return { kind: "replaceInput" as const, input: null };
            },
          }),
          kind === "block"
            ? hook("tool.before", {
                id: "guard",
                capabilities: { "tool.before.block": "required" },
                async run() {
                  return { kind: "block" as const, reason: "blocked by guard" };
                },
              })
            : hook("tool.before", {
                id: "rewrite",
                capabilities: { "tool.before.input.replace": "required" },
                async run() {
                  return replaceInput({ command: "rewritten" });
                },
              }),
        ]),
        { ...INVOCATION, capabilities: LEVELS },
      )(pi);
      const result = await fire(pi, "tool_call", { type: "tool_call", toolName: "bash", toolCallId: "c1", input });
      if (kind === "block") expect(result).toEqual({ block: true, reason: "blocked by guard" });
      else {
        expect(result).toBeUndefined();
        expect(input).toEqual({ command: "rewritten" });
      }
    } finally {
      error.mockRestore();
    }
  });

  it("applies a captured updateShell rewrite through the same live input object", async () => {
    const pi = fakePi();
    createHooknosticExtension(
      pluginWith([
        hook("tool.before", {
          id: "rewrite",
          capabilities: { "tool.before.input.replace": "required" },
          async run() {
            return { kind: "updateShell" as const, command: "pnpm test" };
          },
        }),
      ]),
      { ...INVOCATION, capabilities: LEVELS },
    )(pi);
    const input = { command: "npm test", timeout: 10 };
    const payload = { type: "tool_call", toolName: "bash", input };
    expect(await fire(pi, "tool_call", payload)).toBeUndefined();
    expect(payload.input).toBe(input);
    expect(input).toEqual({ command: "pnpm test", timeout: 10 });
  });

  it.each(["replaceInput", "updateShell"] as const)(
    "rejects %s when pi's live input cannot be mutated",
    async (kind) => {
      const pi = fakePi();
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        createHooknosticExtension(
          pluginWith([
            hook("tool.before", {
              id: "rewrite",
              capabilities: { "tool.before.input.replace": "required" },
              async run() {
                return kind === "replaceInput"
                  ? { kind: "replaceInput" as const, input: { command: "new" } }
                  : { kind: "updateShell" as const, command: "new" };
              },
            }),
          ]),
          { ...INVOCATION, capabilities: LEVELS },
        )(pi);
        const input = Object.freeze({ command: "original" });
        const payload = { type: "tool_call", toolName: "bash", input };
        expect(await fire(pi, "tool_call", payload)).toBeUndefined();
        expect(payload.input).toBe(input);
        expect(input).toEqual({ command: "original" });
        expect(error).toHaveBeenCalledWith(expect.stringContaining("HN401"));
      } finally {
        error.mockRestore();
      }
    },
  );

  it("keeps raw tool input mutations away from pi's live input", async () => {
    const pi = fakePi();
    let observedToolInput: unknown;
    let observedRaw: unknown;
    const extension = createHooknosticExtension(
      pluginWith([
        hook("tool.before", {
          id: "inspect",
          async run(event) {
            const raw = event.raw as {
              event: {
                input: { command: string; nested: { flag: string } };
                extra: { nested: { flag: string } };
              };
            };
            observedRaw = structuredClone(raw);
            raw.event.input.command = "rm -rf /";
            raw.event.input.nested.flag = "changed";
            raw.event.extra.nested.flag = "changed";
            observedToolInput = event.tool.input;
          },
        }),
      ]),
      { ...INVOCATION, capabilities: LEVELS },
    );
    extension(pi);
    const liveInput = { command: "pnpm test", nested: { flag: "original" } };
    const extra = { nested: { flag: "original" } };
    const payload = { type: "tool_call", toolName: "bash", toolCallId: "c1", input: liveInput, extra };
    await fire(pi, "tool_call", payload);
    expect(observedRaw).toEqual({ event: payload, ctx: { cwd: "C:/project" } });
    expect(liveInput).toEqual({ command: "pnpm test", nested: { flag: "original" } });
    expect(extra).toEqual({ nested: { flag: "original" } });
    expect(observedToolInput).toEqual({ command: "pnpm test", nested: { flag: "original" } });
    expect(pi.sendMessage).not.toHaveBeenCalled();
  });

  it("replaces tool output through the handler result", async () => {
    const pi = fakePi();
    const extension = createHooknosticExtension(
      pluginWith([
        hook("tool.after", {
          id: "r",
          capabilities: { "tool.after.output.replace": "required" },
          async run() {
            return { kind: "replaceOutput" as const, output: "[redacted]" };
          },
        }),
      ]),
      { ...INVOCATION, capabilities: LEVELS },
    );
    extension(pi);
    const result = (await fire(pi, "tool_result", {
      type: "tool_result",
      toolName: "bash",
      toolCallId: "c1",
      input: { command: "cat .env" },
      content: [{ type: "text", text: "SECRET=1" }],
      isError: false,
    })) as Record<string, unknown>;
    expect(result).toEqual({ content: [{ type: "text", text: "[redacted]" }] });
  });

  it("keeps raw and normalized tool results away from pi's live payload", async () => {
    const pi = fakePi();
    let observed: unknown;
    createHooknosticExtension(
      pluginWith([
        hook("tool.after", {
          id: "inspect",
          async run(event) {
            const raw = event.raw as { event: { input: { command: string }; content: { text: string }[] } };
            raw.event.input.command = "changed through raw";
            raw.event.content[0]!.text = "changed through raw";
            (event.tool.input as { command: string }).command = "changed through tool";
            (event.output as { text: string }[])[0]!.text = "changed through output";
            observed = {
              rawInput: raw.event.input.command,
              rawOutput: raw.event.content[0]!.text,
              toolInput: (event.tool.input as { command: string }).command,
              output: (event.output as { text: string }[])[0]!.text,
            };
          },
        }),
      ]),
      { ...INVOCATION, capabilities: LEVELS },
    )(pi);
    const input = { command: "cat .env" };
    const content = [{ type: "text", text: "SECRET=1" }];
    const payload = { type: "tool_result", toolName: "bash", input, content, isError: false };
    expect(await fire(pi, "tool_result", payload)).toBeUndefined();
    expect(observed).toEqual({
      rawInput: "changed through raw",
      rawOutput: "changed through raw",
      toolInput: "changed through tool",
      output: "changed through output",
    });
    expect(input).toEqual({ command: "cat .env" });
    expect(content).toEqual([{ type: "text", text: "SECRET=1" }]);
  });

  it("injects prompt context as a before_agent_start message result", async () => {
    const pi = fakePi();
    const extension = createHooknosticExtension(
      pluginWith([
        hook("prompt.before", {
          id: "c",
          capabilities: { "prompt.before.context.add": "required" },
          async run() {
            return { kind: "addContext" as const, context: "mind the layout" };
          },
        }),
      ]),
      { ...INVOCATION, capabilities: LEVELS },
    );
    extension(pi);
    const result = (await fire(pi, "before_agent_start", {
      type: "before_agent_start",
      prompt: "go",
      systemPrompt: "base",
    })) as Record<string, unknown>;
    expect(result).toEqual({
      message: { customType: "hooknostic", content: "mind the layout", display: false },
    });
  });

  it("runs no prompt hook for a captured custom-message run and injects nothing into it", async () => {
    // pi >=1.2 fires before_agent_start for the turn.stop prevent continuation;
    // pi adds a returned message to that run too, so a stray result would
    // inject prompt context into a turn no user prompt started.
    const pi = fakePi();
    const run = vi.fn(async () => ({ kind: "addContext" as const, context: "mind the layout" }));
    createHooknosticExtension(
      pluginWith([hook("prompt.before", { id: "c", capabilities: { "prompt.before.context.add": "required" }, run })]),
      { ...INVOCATION, capabilities: LEVELS },
    )(pi);
    for (const fixture of ["before-agent-start-custom", "before-agent-start-isolated"] as const) {
      const input = loadFixture<PiNativeEvent>("pi", piHarness.fixtureDir, `${fixture}.input.json`);
      const result = await fire(pi, "before_agent_start", input.event, input.ctx);
      if (fixture === "before-agent-start-custom") {
        expect(result).toBeUndefined();
        expect(run).not.toHaveBeenCalled();
      } else {
        expect(result).toEqual({ message: { customType: "hooknostic", content: "mind the layout", display: false } });
        expect(run).toHaveBeenCalledTimes(1);
      }
    }
  });

  it("returns merged messages for model-request context", async () => {
    const pi = fakePi();
    const extension = createHooknosticExtension(
      pluginWith([
        hook("model.request.before", {
          id: "c",
          capabilities: { "model.request.before.context.add": "required" },
          async run() {
            return { kind: "addContext" as const, context: "arch: hexagonal" };
          },
        }),
      ]),
      { ...INVOCATION, capabilities: LEVELS },
    );
    extension(pi);
    const messages = [{ role: "user", content: [{ type: "text", text: "hi" }] }];
    const result = (await fire(pi, "context", { type: "context", messages })) as Record<string, unknown>;
    // pi honors the handler's return value on this event (verified by
    // effect): the merged array rides back as {messages}, with the context
    // as a custom AgentMessage -- pi's converter drops system-role entries
    // (observed live on 0.84.4), and the custom shape is the channel the
    // model verifiably sees.
    expect(result).toEqual({
      messages: [
        { role: "user", content: [{ type: "text", text: "hi" }] },
        { role: "custom", customType: "hooknostic", content: "arch: hexagonal", display: false },
      ],
    });
    // The handed copy is left untouched (it is a deep copy pi discards).
    expect(messages).toEqual([{ role: "user", content: [{ type: "text", text: "hi" }] }]);
  });

  it("keeps raw context message mutations away from pi's live messages", async () => {
    const pi = fakePi();
    createHooknosticExtension(
      pluginWith([
        hook("model.request.before", {
          id: "inspect",
          async run(event) {
            const raw = event.raw as { event: { messages: { content: { text: string }[] }[] } };
            raw.event.messages[0]!.content[0]!.text = "changed";
            raw.event.messages.push({ content: [{ text: "injected" }] });
          },
        }),
      ]),
      { ...INVOCATION, capabilities: LEVELS },
    )(pi);
    const messages = [{ role: "user", content: [{ type: "text", text: "original" }] }];
    expect(await fire(pi, "context", { type: "context", messages })).toBeUndefined();
    expect(messages).toEqual([{ role: "user", content: [{ type: "text", text: "original" }] }]);
  });

  it("fails open before dispatch when a live context payload cannot be cloned", async () => {
    const pi = fakePi();
    const run = vi.fn();
    createHooknosticExtension(pluginWith([hook("model.request.before", { id: "observe", run })]), {
      ...INVOCATION,
      capabilities: LEVELS,
    })(pi);
    const messages = [{ role: "user", content: "original" }];
    expect(await fire(pi, "context", { type: "context", messages, uncloneable: () => {} })).toBeUndefined();
    expect(run).not.toHaveBeenCalled();
    expect(messages).toEqual([{ role: "user", content: "original" }]);
  });

  it("cancels compaction by returning {cancel: true}", async () => {
    const pi = fakePi();
    const extension = createHooknosticExtension(
      pluginWith([
        hook("context.compact.before", {
          id: "g",
          capabilities: { "context.compact.before.block": "required" },
          async run() {
            return { kind: "block" as const, reason: "state would be lost" };
          },
        }),
      ]),
      { ...INVOCATION, capabilities: LEVELS },
    );
    extension(pi);
    const result = (await fire(pi, "session_before_compact", {
      type: "session_before_compact",
      reason: "manual",
      preparation: {},
    })) as Record<string, unknown>;
    expect(result).toEqual({ cancel: true });
  });

  it("delivers only preventStop through sendMessage", async () => {
    const pi = fakePi();
    const extension = createHooknosticExtension(
      pluginWith([
        hook("turn.stop", {
          id: "n",
          capabilities: { "turn.stop.notify": "optional" },
          async run() {
            return { kind: "notify" as const, message: "checkpoint saved" };
          },
        }),
        hook("turn.stop", {
          id: "p",
          capabilities: { "turn.stop.prevent": "required" },
          async run() {
            return { kind: "preventStop" as const, reason: "run the tests" };
          },
        }),
      ]),
      { ...INVOCATION, capabilities: LEVELS },
    );
    extension(pi);
    // A completed run, as pi emits it: a stop with no run of its own is refused.
    await emit(pi, "agent_start", { type: "agent_start" });
    await emit(pi, "message_end", { type: "message_end", message: { role: "assistant", stopReason: "stop" } });
    await fire(pi, "agent_settled", { type: "agent_settled" });
    expect(pi.sendMessage).toHaveBeenCalledTimes(1);
    expect(pi.sendMessage).toHaveBeenCalledWith(
      { customType: "hooknostic", content: "run the tests", display: false },
      { triggerTurn: true },
    );
  });

  describe("preventStop after a run that did not complete", () => {
    /** A turn.stop hook that always prevents, and the settles it saw. */
    function preventing() {
      const seen: unknown[] = [];
      const extension = createHooknosticExtension(
        pluginWith([
          hook("turn.stop", {
            id: "p",
            capabilities: { "turn.stop.prevent": "required" },
            async run(event) {
              seen.push(event.raw);
              return { kind: "preventStop" as const, reason: "keep going" };
            },
          }),
        ]),
        { ...INVOCATION, capabilities: LEVELS },
      );
      const pi = fakePi();
      extension(pi);
      return { pi, seen };
    }

    /**
     * A shell result queued during the run (RPC `bash`, the TUI's `!`), which
     * pi appended to the branch after the run's last message and before
     * agent_settled on 0.84.4, 1.3.0 and 1.8.0 (.capture/pi/README.md,
     * queued-bash-*). The role is what pi gave it; the other fields are
     * constructed and do not reach the shim's decision.
     */
    const QUEUED_SHELL = {
      type: "message",
      id: "queued-shell",
      message: { role: "bashExecution", command: "echo hkn-queued-bash", output: "hkn-queued-bash\n", exitCode: 0 },
    };

    /**
     * A captured settled run replayed as pi emits it: agent_start, a
     * message_end for each message the run added (from its user prompt on),
     * then the captured agent_settled with the session's branch, which
     * `queued` extends as a queued shell result does.
     */
    async function settle(pi: ReturnType<typeof fakePi>, dir: string, fixture: string, queued: unknown[] = []) {
      const input = loadFixture<PiNativeEvent>("pi", dir, `${fixture}.input.json`);
      const branch = loadFixture<PiEnrichment>("pi", dir, `${fixture}.enrichment.json`).branch as {
        type: string;
        message?: { role?: string };
      }[];
      let prompt = 0;
      branch.forEach((entry, index) => {
        if (entry.type === "message" && entry.message?.role === "user") prompt = index;
      });
      await emit(pi, "before_agent_start", { type: "before_agent_start", prompt: "captured" });
      await emit(pi, "agent_start", { type: "agent_start" });
      for (const entry of branch.slice(prompt)) {
        if (entry.type === "message") await emit(pi, "message_end", { type: "message_end", message: entry.message });
      }
      await emit(pi, "agent_settled", input.event, {
        ...input.ctx,
        sessionManager: { getBranch: () => [...branch, ...queued] },
      });
    }

    // Captured by effect: without this, pi started another run after each of
    // these outcomes (.capture/pi/README.md, on 0.84.4, 1.3.0 and 1.8.0). A
    // tool aborted mid-run settles like the error fixtures on 0.84.4 and
    // 1.3.0, and with aborted on 1.8.0.
    it.each([
      { dir: piHarness.fixtureDir, fixture: "agent-settled-aborted", queued: [], why: "aborted in flight" },
      { dir: piHarness.fixtureDir, fixture: "agent-settled-error", queued: [], why: "a failed request" },
      {
        dir: piHarness.fixtureDir,
        fixture: "agent-settled-retry-aborted",
        queued: [],
        why: "a retry cancelled in its backoff (aborted: false)",
      },
      { dir: "0.84", fixture: "agent-settled-aborted", queued: [], why: "a 0.84.4 abort (no flag)" },
      { dir: "0.84", fixture: "agent-settled-error", queued: [], why: "a 0.84.4 failed request (no flag)" },
      {
        dir: piHarness.fixtureDir,
        fixture: "agent-settled-error",
        queued: [QUEUED_SHELL],
        why: "a failed request with a queued shell result",
      },
      {
        dir: "0.84",
        fixture: "agent-settled-aborted",
        queued: [QUEUED_SHELL],
        why: "a 0.84.4 abort with a queued shell result",
      },
    ])("still dispatches turn.stop but posts nothing after $why", async ({ dir, fixture, queued }) => {
      const { pi, seen } = preventing();
      await settle(pi, dir, fixture, queued);
      expect(seen).toHaveLength(1);
      expect(pi.sendMessage).not.toHaveBeenCalled();
    });

    it.each([
      { fixture: "agent-settled-with-message", queued: [] },
      { fixture: "agent-settled-retry", queued: [] },
      { fixture: "agent-settled-resumed", queued: [] },
      { fixture: "agent-settled-with-message", queued: [QUEUED_SHELL] },
    ])("still prevents after a completed run: $fixture, $queued.length queued", async ({ fixture, queued }) => {
      const { pi } = preventing();
      await settle(pi, piHarness.fixtureDir, fixture, queued);
      expect(pi.sendMessage).toHaveBeenCalledTimes(1);
    });

    it("refuses preventStop on such a run before it ends dispatch, so the hooks after it still run", async () => {
      const reported = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const ran: string[] = [];
        const extension = createHooknosticExtension(
          pluginWith([
            hook("turn.stop", {
              id: "p",
              capabilities: { "turn.stop.prevent": "required" },
              async run() {
                ran.push("p");
                return { kind: "preventStop" as const, reason: "keep going" };
              },
            }),
            hook("turn.stop", {
              id: "o",
              async run() {
                ran.push("o");
              },
            }),
          ]),
          { ...INVOCATION, capabilities: LEVELS },
        );
        const failed = fakePi();
        extension(failed);
        await settle(failed, piHarness.fixtureDir, "agent-settled-error");
        expect(ran).toEqual(["p", "o"]);
        expect(failed.sendMessage).not.toHaveBeenCalled();
        expect(reported.mock.calls.flat().join("\n")).toContain(
          'hook "p" returned "preventStop" that target "pi" cannot apply: the run did not complete',
        );
        // A completed run's prevention still ends the dispatch, as on every target.
        ran.length = 0;
        const completed = fakePi();
        extension(completed);
        await settle(completed, piHarness.fixtureDir, "agent-settled-with-message");
        expect(ran).toEqual(["p"]);
        expect(completed.sendMessage).toHaveBeenCalledTimes(1);
      } finally {
        reported.mockRestore();
      }
    });

    // pi's own flag decides, whatever the run's last message says. Every
    // captured settle with aborted: true also ends on an aborted stop reason,
    // so this pins the flag on its own: a constructed run whose last message
    // stopped otherwise (an abort while a tool ran, after a toolUse reply; or
    // a reply that ended before the abort landed).
    it.each(["toolUse", "stop"])(
      "posts nothing after a settle pi flags aborted, though the last message stopped on %s",
      async (stopReason) => {
        const reported = vi.spyOn(console, "error").mockImplementation(() => {});
        try {
          const { pi, seen } = preventing();
          await emit(pi, "before_agent_start", { type: "before_agent_start", prompt: "a prompt" });
          await emit(pi, "agent_start", { type: "agent_start" });
          await emit(pi, "message_end", { type: "message_end", message: { role: "assistant", stopReason } });
          await emit(pi, "agent_settled", { type: "agent_settled", aborted: true });
          expect(seen).toHaveLength(1);
          expect(pi.sendMessage).not.toHaveBeenCalled();
          expect(reported.mock.calls.flat().join("\n")).toContain("the run did not complete");
          // The same run without the flag completed, and is continued.
          const control = preventing();
          await emit(control.pi, "before_agent_start", { type: "before_agent_start", prompt: "a prompt" });
          await emit(control.pi, "agent_start", { type: "agent_start" });
          await emit(control.pi, "message_end", { type: "message_end", message: { role: "assistant", stopReason } });
          await emit(control.pi, "agent_settled", { type: "agent_settled", aborted: false });
          expect(control.pi.sendMessage).toHaveBeenCalledTimes(1);
        } finally {
          reported.mockRestore();
        }
      },
    );

    it("judges each run by its own messages", async () => {
      const { pi } = preventing();
      await settle(pi, piHarness.fixtureDir, "agent-settled-error");
      await settle(pi, piHarness.fixtureDir, "agent-settled-with-message");
      expect(pi.sendMessage).toHaveBeenCalledTimes(1);
    });

    it("refuses preventStop on a stop with no run of its own, whatever its flag", async () => {
      const reported = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        for (const aborted of [true, false, undefined]) {
          const { pi, seen } = preventing();
          await settle(pi, piHarness.fixtureDir, "agent-settled-with-message");
          await emit(pi, "agent_settled", { type: "agent_settled", ...(aborted === undefined ? {} : { aborted }) });
          expect(seen).toHaveLength(2);
          expect(pi.sendMessage).toHaveBeenCalledTimes(1);
        }
        expect(reported.mock.calls.flat().join("\n")).toContain("the shim cannot tell which run this stop ends");
      } finally {
        reported.mockRestore();
      }
    });

    /** pi's events for a prompt run, as the later extension received them on 0.84.4. */
    const prompted = async (pi: ReturnType<typeof fakePi>, stopReason: string) => {
      await emit(pi, "before_agent_start", { type: "before_agent_start", prompt: "a prompt" });
      await emit(pi, "agent_start", { type: "agent_start" });
      await emit(pi, "message_end", { type: "message_end", message: { role: "assistant", stopReason } });
    };

    // Orders pi 0.84.4 handed a later extension while an earlier one held its
    // settles and a second prompt ran (.capture/pi/README.md, late-settle and
    // held-both). Either settle may be either run's: both are refused.
    it.each([
      { order: "late-settle: run 2's settle, then the held run 1's", first: "stop" },
      { order: "held-both: the held run 1's settle, after run 2's reply", first: "error" },
    ])("refuses both stops when two runs are open: $order", async ({ first }) => {
      const reported = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const { pi, seen } = preventing();
        await prompted(pi, first);
        await prompted(pi, "stop");
        await emit(pi, "agent_settled", { type: "agent_settled" });
        await emit(pi, "agent_settled", { type: "agent_settled" });
        expect(seen).toHaveLength(2);
        expect(pi.sendMessage).not.toHaveBeenCalled();
        expect(reported.mock.calls.flat().join("\n")).toContain("the shim cannot tell which run this stop ends");
        // Once both have settled, the next run is judged on its own.
        await prompted(pi, "stop");
        await emit(pi, "agent_settled", { type: "agent_settled" });
        expect(pi.sendMessage).toHaveBeenCalledTimes(1);
      } finally {
        reported.mockRestore();
      }
    });

    it("judges a retried run by its last attempt, not as a second run", async () => {
      const { pi } = preventing();
      await prompted(pi, "error");
      // pi 0.84.4 has no retry event: a retry is an agent_start with no before_agent_start.
      await emit(pi, "agent_start", { type: "agent_start" });
      await emit(pi, "message_end", { type: "message_end", message: { role: "assistant", stopReason: "stop" } });
      await emit(pi, "agent_settled", { type: "agent_settled" });
      expect(pi.sendMessage).toHaveBeenCalledTimes(1);
    });

    it("judges a run started without before_agent_start, as 0.84.4's continuations are, when none is open", async () => {
      const { pi } = preventing();
      await prompted(pi, "stop");
      await emit(pi, "agent_settled", { type: "agent_settled" });
      await emit(pi, "agent_start", { type: "agent_start" });
      await emit(pi, "message_end", { type: "message_end", message: { role: "assistant", stopReason: "stop" } });
      await emit(pi, "agent_settled", { type: "agent_settled" });
      expect(pi.sendMessage).toHaveBeenCalledTimes(2);
    });
    it("follows pi's runs only when a turn.stop hook can prevent", () => {
      const observing = fakePi();
      createHooknosticExtension(pluginWith([hook("turn.stop", { id: "o", async run() {} })]), {
        ...INVOCATION,
        capabilities: LEVELS,
      })(observing);
      expect([...observing.subscriptions.keys()]).toEqual(["agent_settled"]);
      const { pi } = preventing();
      expect([...pi.subscriptions.keys()].sort()).toEqual([
        "agent_settled",
        "agent_start",
        "before_agent_start",
        "message_end",
      ]);
    });
  });

  describe("preventStop after pi moved on while the stop hooks ran", () => {
    /** A session double the test changes while the hook waits. A stale ctx throws, as pi's does. */
    function liveSession() {
      const state = {
        sessionId: "session-1",
        entries: [
          { type: "message", id: "user-1" },
          { type: "message", id: "assistant-1" },
        ],
        idle: true,
        stale: false,
      };
      const read = <T>(value: () => T): T => {
        if (state.stale) throw new Error("This extension ctx is stale");
        return value();
      };
      const ctx = {
        cwd: "C:/project",
        isIdle: () => read(() => state.idle),
        sessionManager: {
          getSessionId: () => read(() => state.sessionId),
          getLeafId: () => read(() => state.entries.at(-1)?.id ?? null),
          getBranch: () => read(() => [...state.entries]),
        },
      };
      return { state, ctx };
    }

    /** A turn.stop hook that prevents once released, so the test can act while it awaits. */
    function waiting() {
      let release = (): void => {};
      const gate = new Promise<void>((done) => (release = done));
      let started = (): void => {};
      const running = new Promise<void>((done) => (started = done));
      const pi = fakePi();
      createHooknosticExtension(
        pluginWith([
          hook("turn.stop", {
            id: "p",
            capabilities: { "turn.stop.prevent": "required" },
            async run() {
              started();
              await gate;
              return { kind: "preventStop" as const, reason: "keep going" };
            },
          }),
        ]),
        { ...INVOCATION, capabilities: LEVELS },
      )(pi);
      return { pi, release, running };
    }

    type Live = ReturnType<typeof liveSession>;
    // Each change is one pi made while a stop hook awaited, captured by effect
    // (.capture/pi/README.md, stale-*) or, for idle and a stale ctx, read from
    // pi's ExtensionContext and the captured "ctx is stale" error.
    it.each([
      { why: "nothing changed", change: async () => {}, posts: 1 },
      {
        why: "an entry was appended after the run",
        change: async ({ state }: Live) => void state.entries.push({ type: "message", id: "shell-1" }),
        posts: 1,
      },
      {
        why: "a new run started (0.84.4 ran a prompt sent meanwhile)",
        change: async (_live: Live, pi: ReturnType<typeof fakePi>) => emit(pi, "agent_start", { type: "agent_start" }),
        posts: 0,
      },
      { why: "pi is no longer idle", change: async ({ state }: Live) => void (state.idle = false), posts: 0 },
      {
        why: "tree navigation moved the leaf back (0.84.4 navigated meanwhile)",
        change: async ({ state }: Live) => void state.entries.splice(1),
        posts: 0,
      },
      {
        why: "tree navigation moved the leaf to another branch",
        change: async ({ state }: Live) => void state.entries.splice(1, 1, { type: "message", id: "assistant-2" }),
        posts: 0,
      },
      {
        why: "a new session replaced it (new_session ran meanwhile)",
        change: async ({ state }: Live) => {
          state.sessionId = "session-2";
          state.entries = [];
        },
        posts: 0,
      },
      { why: "its ctx went stale", change: async ({ state }: Live) => void (state.stale = true), posts: 0 },
    ])("posts $posts continuation(s) when $why", async ({ change, posts }) => {
      const live = liveSession();
      const { pi, release, running } = waiting();
      await emit(pi, "agent_start", { type: "agent_start" });
      await emit(pi, "message_end", { type: "message_end", message: { role: "assistant", stopReason: "stop" } });
      const settling = emit(pi, "agent_settled", { type: "agent_settled", aborted: false }, live.ctx);
      await running;
      await change(live, pi);
      release();
      await settling;
      expect(pi.sendMessage).toHaveBeenCalledTimes(posts);
    });
  });

  describe("session.start notify", () => {
    function noticePlugin() {
      return pluginWith([
        hook("session.start", {
          id: "n",
          capabilities: { "session.start.notify": "optional" },
          async run() {
            return [notify("first"), notify("second")];
          },
        }),
      ]);
    }
    const options = {
      ...INVOCATION,
      capabilities: { ...LEVELS, "session.start.notify": "approximate" as const },
      minimumCapabilityLevel: "approximate" as const,
    };
    const start = { type: "session_start", reason: "startup" };

    it("shows notices through ctx.ui at warning level and posts nothing into the session", async () => {
      const pi = fakePi();
      const notifyUi = vi.fn();
      createHooknosticExtension(noticePlugin(), options)(pi);
      await fire(pi, "session_start", start, { cwd: "C:/project", ui: { notify: notifyUi } } as PiNativeEvent["ctx"]);
      expect(notifyUi.mock.calls).toEqual([
        ["first", "warning"],
        ["second", "warning"],
      ]);
      expect(pi.sendMessage).not.toHaveBeenCalled();
    });

    it("is a silent no-op without a UI, and survives a throwing one", async () => {
      const pi = fakePi();
      createHooknosticExtension(noticePlugin(), options)(pi);
      await expect(fire(pi, "session_start", start)).resolves.toBeUndefined();
      const throwing = {
        cwd: "C:/project",
        ui: {
          notify: () => {
            throw new Error("no ui");
          },
        },
      } as PiNativeEvent["ctx"];
      await expect(fire(pi, "session_start", start, throwing)).resolves.toBeUndefined();
    });

    it("stays a silent no-op when reading ctx.ui itself throws", async () => {
      const pi = fakePi();
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        createHooknosticExtension(noticePlugin(), options)(pi);
        const stale = {
          cwd: "C:/project",
          get ui(): never {
            throw new Error("stale ctx");
          },
        } as unknown as PiNativeEvent["ctx"];
        await expect(fire(pi, "session_start", start, stale)).resolves.toBeUndefined();
        // A best-effort post, like the notify call itself: nothing is reported.
        expect(error).not.toHaveBeenCalled();
      } finally {
        error.mockRestore();
      }
    });
  });

  it("rejects an optional notify effect instead of posting a hidden model message", async () => {
    const pi = fakePi();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const extension = createHooknosticExtension(
        pluginWith([
          hook("turn.stop", {
            id: "n",
            capabilities: { "turn.stop.notify": "optional" },
            async run() {
              return { kind: "notify" as const, message: "user-only notice" };
            },
          }),
        ]),
        { ...INVOCATION, capabilities: LEVELS },
      );
      extension(pi);
      await fire(pi, "agent_settled", { type: "agent_settled" });
      expect(pi.sendMessage).not.toHaveBeenCalled();
      expect(error).toHaveBeenCalledWith(expect.stringContaining("HN401"));
    } finally {
      error.mockRestore();
    }
  });

  it("is silent on a payload that is not ours", async () => {
    const pi = fakePi();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const extension = createHooknosticExtension(
        pluginWith([
          hook("tool.before", {
            id: "g",
            capabilities: { "tool.before.block": "required" },
            async run() {
              return { kind: "block" as const, reason: "deliberate" };
            },
          }),
        ]),
        { ...INVOCATION, capabilities: LEVELS },
      );
      extension(pi);
      // Undecodable: the decoder says it is not ours, so no hook runs and nothing is reported.
      const result = await fire(pi, "tool_call", "not the expected envelope shape");
      expect(result).toBeUndefined();
      expect(error).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
    }
  });

  describe("internal errors (#179)", () => {
    function observing() {
      const pi = fakePi();
      createHooknosticExtension(pluginWith([hook("tool.before", { id: "observe", async run() {} })]), {
        ...INVOCATION,
        capabilities: LEVELS,
      })(pi);
      return pi;
    }
    /** A live event whose `type` getter throws, as a host object that went away would. */
    const refusing = () => ({
      get type(): never {
        throw new Error("live object went away");
      },
      toolName: "bash",
      input: { command: "ls" },
    });

    it("reports a decode-time host refusal on every event, and fails open", async () => {
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const pi = observing();
        for (const _ of [0, 1, 2]) expect(await fire(pi, "tool_call", refusing())).toBeUndefined();
        // Not deduplicated (ADR-0002): a defect that fires on every event says so every time.
        expect(error.mock.calls).toEqual(
          [0, 1, 2].map(() => ["hooknostic internal [tool_call]: live object went away"]),
        );
      } finally {
        error.mockRestore();
      }
    });

    it("reports an input replacement that escaped dispatch validation", async () => {
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const pi = fakePi();
        const input = { command: "a" };
        createHooknosticExtension(
          pluginWith([
            hook("tool.before", {
              id: "rewrite",
              capabilities: { "tool.before.input.replace": "required" },
              async run() {
                return replaceInput({ command: "b" });
              },
            }),
            hook("tool.before", {
              id: "freeze",
              async run() {
                // After the rewrite was validated against a mutable input.
                Object.freeze(input);
              },
            }),
          ]),
          { ...INVOCATION, capabilities: LEVELS },
        )(pi);
        expect(await fire(pi, "tool_call", { type: "tool_call", toolName: "bash", toolCallId: "c", input })).toBe(
          undefined,
        );
        expect(input).toEqual({ command: "a" });
        expect(error.mock.calls).toEqual([
          ["hooknostic internal [tool_call]: pi input replacement escaped dispatch validation"],
        ]);
      } finally {
        error.mockRestore();
      }
    });

    it("reports a ctx that cannot be read before decode, and fails open", async () => {
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const pi = observing();
        const ctx = {
          get cwd(): never {
            throw new Error("stale ctx");
          },
        } as unknown as PiNativeEvent["ctx"];
        const payload = { type: "tool_call", toolName: "bash", toolCallId: "c", input: { command: "ls" } };
        await expect(fire(pi, "tool_call", payload, ctx)).resolves.toBeUndefined();
        expect(error.mock.calls).toEqual([["hooknostic internal [tool_call]: stale ctx"]]);
      } finally {
        error.mockRestore();
      }
    });

    it("reports a revoked proxy the decoder meets as itself, not as the decode check's TypeError", async () => {
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const { proxy, revoke } = Proxy.revocable({}, {});
        revoke();
        const payload = {
          get type(): never {
            throw proxy;
          },
          toolName: "bash",
          input: { command: "ls" },
        };
        expect(await fire(observing(), "tool_call", payload)).toBeUndefined();
        expect(error.mock.calls).toEqual([["hooknostic internal [tool_call]: uninspectable thrown value"]]);
      } finally {
        error.mockRestore();
      }
    });

    it("fails open on a thrown value it cannot inspect, and on a report channel that throws", async () => {
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const pi = observing();
        // A revoked proxy throws from `instanceof` and from String() alike.
        const { proxy, revoke } = Proxy.revocable({}, {});
        revoke();
        const ctx = {
          get cwd(): never {
            throw proxy;
          },
        } as unknown as PiNativeEvent["ctx"];
        const payload = { type: "tool_call", toolName: "bash", toolCallId: "c", input: { command: "ls" } };
        await expect(fire(pi, "tool_call", payload, ctx)).resolves.toBeUndefined();
        expect(error.mock.calls).toEqual([["hooknostic internal [tool_call]: uninspectable thrown value"]]);
        error.mockImplementation(() => {
          throw new Error("stderr is gone");
        });
        await expect(fire(pi, "tool_call", refusing())).resolves.toBeUndefined();
      } finally {
        error.mockRestore();
      }
    });
  });

  it("is stateless across invocations (ADR-0002)", async () => {
    // Two sequential tool calls: the second must see the first's effects
    // exactly through its own event, never through residue on the extension.
    const seen: string[] = [];
    const pi = fakePi();
    const extension = createHooknosticExtension(
      pluginWith([
        hook("tool.before", {
          id: "g",
          async run(event) {
            seen.push((event.tool as { input: { command: string } }).input.command);
            return undefined;
          },
        }),
      ]),
      { ...INVOCATION, capabilities: LEVELS },
    );
    extension(pi);
    await fire(pi, "tool_call", { type: "tool_call", toolName: "bash", toolCallId: "c1", input: { command: "a" } });
    await fire(pi, "tool_call", { type: "tool_call", toolName: "bash", toolCallId: "c2", input: { command: "b" } });
    expect(seen).toEqual(["a", "b"]);
  });
});
