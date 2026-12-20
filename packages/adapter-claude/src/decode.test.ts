import { describe, expect, it } from "vitest";

import { baseHookEventSchema } from "@hooknostic/sdk/schemas";
import { loadFixture } from "@hooknostic/testkit";

import { ClaudeDecodeError, decodeClaude } from "./decode.js";
import { claudeHarness } from "./harness.js";
import { classifyClaudeTool } from "./toolmap.js";

const INVOCATION = { targetId: "claude", harnessVersion: claudeHarness.referenceVersion };

const CASES = [
  "session-start",
  "session-start-resume",
  "session-start-fork",
  "session-end",
  "prompt-submit",
  "pre-tool-bash",
  "pre-tool-bash-model",
  "pre-tool-powershell",
  "pre-tool-read",
  "pre-tool-parent",
  "pre-tool-child",
  "pre-tool-write",
  "pre-tool-edit",
  "pre-tool-notebookedit",
  "pre-tool-monitor",
  "pre-tool-monitor-ws",
  "pre-tool-mcp",
  "post-tool-bash",
  "post-tool-bash-model",
  "post-tool-mcp",
  "post-tool-read",
  "post-tool-child",
  "post-tool-child-failure",
  "post-tool-failure",
  "permission-request",
  "permission-request-mcp",
  "pre-compact",
  "post-compact",
  "subagent-start",
  "subagent-stop",
  "stop",
  "stop-empty",
  "stop-continued",
  "stop-model",
] as const;

describe("decodeClaude fixtures", () => {
  for (const name of CASES) {
    it(`decodes ${name} to its canonical event`, () => {
      const input = loadFixture("claude", "2.1", `${name}.input.json`);
      const canonical = loadFixture<Record<string, unknown>>("claude", "2.1", `${name}.canonical.json`);
      const decoded = decodeClaude(input, INVOCATION);
      // Canonical fixtures omit raw and harness.version; splice them in.
      expect(decoded).toEqual({
        ...canonical,
        harness: { ...(canonical["harness"] as object), version: claudeHarness.referenceVersion },
        raw: input,
      });
      expect(baseHookEventSchema.parse(decoded)).toBeTruthy();
    });
  }

  it("leaves a missing or malformed continuation flag unknown", () => {
    const stop = loadFixture<Record<string, unknown>>("claude", "2.1", "stop.input.json");
    delete stop.stop_hook_active;
    for (const input of [stop, { ...stop, stop_hook_active: "false" }, { ...stop, stop_hook_active: 0 }]) {
      const decoded = decodeClaude(input, INVOCATION);
      expect(decoded).not.toHaveProperty("continuationActive");
      expect(decoded.raw).toBe(input);
    }
  });

  it("tolerates unknown additive vendor fields and preserves them in raw", () => {
    const input = loadFixture<Record<string, unknown>>("claude", "2.1", "pre-tool-bash.input.json");
    const extended = {
      ...input,
      brand_new_field: { future: true },
      another: [1, 2, 3],
    };
    const decoded = decodeClaude(extended, INVOCATION);
    expect(decoded.event).toBe("tool.before");
    expect((decoded.raw as Record<string, unknown>)["brand_new_field"]).toEqual({
      future: true,
    });
  });

  it("keeps the mcp_server object in raw and reads tool.mcp from the tool name", () => {
    // Captured on 2.1.337 (.capture/claude-hook-surface). Normalizing it would
    // be a semantic-model decision (ADR-0032), so it stays raw for now.
    for (const name of ["pre-tool-mcp", "permission-request-mcp"]) {
      const input = loadFixture<Record<string, unknown>>("claude", "2.1", `${name}.input.json`);
      const decoded = decodeClaude(input, INVOCATION);
      expect((decoded.raw as Record<string, unknown>)["mcp_server"], name).toEqual({
        name: "hooknostic_fixture",
        source: "dynamic",
      });
      expect((decoded as { tool?: { mcp?: unknown } }).tool?.mcp, name).toEqual({
        server: "hooknostic_fixture",
        tool: "hooknostic_echo",
      });
    }
  });

  it("keeps model and context_window in raw and decodes the event as before", () => {
    // Captured on 2.1.347 (harness-watch run 49413878041; Claude added both in
    // 2.1.345). The vocabulary has no slot for either, so adopting one would be
    // a semantic-model decision; until then they stay raw, and the decoded
    // event is the same as for a payload without them.
    for (const name of ["pre-tool-bash-model", "post-tool-bash-model", "stop-model"]) {
      const input = loadFixture<Record<string, unknown>>("claude", "2.1", `${name}.input.json`);
      const decoded = decodeClaude(input, INVOCATION);
      expect((decoded.raw as Record<string, unknown>)["model"], name).toBe("hooknostic-drift");
      expect((decoded.raw as Record<string, unknown>)["context_window"], name).toEqual({
        context_window_size: 1000000,
      });
      const { model: _model, context_window: _window, ...without } = input;
      expect({ ...decoded, raw: undefined }, name).toEqual({ ...decodeClaude(without, INVOCATION), raw: undefined });
    }
  });

  it("does not invent missing correlation identifiers", () => {
    const decoded = decodeClaude({ hook_event_name: "SessionStart", cwd: "C:/x" }, { targetId: "claude" });
    expect(decoded.session.id).toBeUndefined();
    expect(decoded.correlation).toEqual({});
    expect(decoded.harness.version).toBeUndefined();
  });

  it("throws ClaudeDecodeError for unmapped vendor events and malformed payloads", () => {
    expect(() => decodeClaude({ hook_event_name: "Notification", cwd: "C:/x" }, INVOCATION)).toThrow(ClaudeDecodeError);
    expect(() => decodeClaude("not-an-object", INVOCATION)).toThrow(ClaudeDecodeError);
    expect(() => decodeClaude({ cwd: "C:/x" }, INVOCATION)).toThrow(ClaudeDecodeError);
  });
});

describe("classifyClaudeTool", () => {
  it("classifies built-in and MCP tools", () => {
    expect(classifyClaudeTool("Bash", {}).kind).toBe("shell");
    expect(classifyClaudeTool("Read", {}).kind).toBe("file.read");
    expect(classifyClaudeTool("Edit", {}).kind).toBe("file.edit");
    expect(classifyClaudeTool("Write", {}).kind).toBe("file.write");
    expect(classifyClaudeTool("WebFetch", {}).kind).toBe("web.fetch");
    expect(classifyClaudeTool("Task", {}).kind).toBe("agent");
    expect(classifyClaudeTool("SomethingNew", {}).kind).toBe("other");

    const mcp = classifyClaudeTool("mcp__memory__create_entities", { a: 1 });
    expect(mcp).toEqual({
      kind: "mcp",
      nativeName: "mcp__memory__create_entities",
      input: { a: 1 },
      mcp: { server: "memory", tool: "create_entities" },
    });

    const pluginMcp = classifyClaudeTool("mcp__plugin_my-plugin_db__query", {});
    expect(pluginMcp.mcp).toEqual({ server: "plugin_my-plugin_db", tool: "query" });
  });
});
