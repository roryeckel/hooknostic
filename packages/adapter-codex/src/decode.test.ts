import { describe, expect, it } from "vitest";

import { baseHookEventSchema } from "@hooknostic/sdk/schemas";
import { loadFixture } from "@hooknostic/testkit";

import { CodexDecodeError, decodeCodex } from "./decode.js";
import { codexHarness } from "./harness.js";
import { classifyCodexTool } from "./toolmap.js";

const INVOCATION = { targetId: "codex", harnessVersion: codexHarness.referenceVersion };

const CASES = [
  "session-start",
  "session-end",
  "prompt-submit",
  "pre-tool-bash",
  "post-tool-bash",
  "pre-tool-apply-patch-add",
  "pre-tool-apply-patch-update-move",
  "pre-tool-apply-patch-delete",
  "pre-tool-apply-patch-multi",
  "post-tool-apply-patch-add",
  "pre-tool-view-image",
  "pre-tool-code-mode",
  "post-tool-code-mode",
  "pre-tool-workdir",
  "post-tool-workdir",
  "pre-tool-apply-patch-intercepted",
  "post-tool-apply-patch-intercepted",
  "permission-request",
  "permission-request-workdir",
  "subagent-start",
  "subagent-stop",
  "pre-compact",
  "pre-compact-auto",
  "post-compact-auto",
  "stop",
] as const;

/**
 * Fixtures from the builds of CODEX_MODEL_REQUEST_RANGE (fixtures/codex/0.171):
 * events the 0.148 reference build does not fire, so they stay out of the
 * reference fixture directory the contract and the replay drive read.
 */
const MODEL_REQUEST_CASES = [
  "pre-model-request-sampling",
  "pre-model-request-compaction",
  "pre-model-request-retry",
] as const;

describe("decodeCodex fixtures", () => {
  for (const name of CASES) {
    it(`decodes ${name} to its canonical event`, () => {
      const input = loadFixture("codex", "0.148", `${name}.input.json`);
      const canonical = loadFixture<Record<string, unknown>>("codex", "0.148", `${name}.canonical.json`);
      const decoded = decodeCodex(input, INVOCATION);
      expect(decoded).toEqual({
        ...canonical,
        harness: { ...(canonical["harness"] as object), version: codexHarness.referenceVersion },
        raw: input,
      });
      expect(baseHookEventSchema.parse(decoded)).toBeTruthy();
    });
  }

  for (const name of MODEL_REQUEST_CASES) {
    it(`decodes ${name} (0.175.0) to its canonical event`, () => {
      const input = loadFixture("codex", "0.171", `${name}.input.json`);
      const canonical = loadFixture<Record<string, unknown>>("codex", "0.171", `${name}.canonical.json`);
      const decoded = decodeCodex(input, INVOCATION);
      expect(decoded).toEqual({
        ...canonical,
        harness: { ...(canonical["harness"] as object), version: codexHarness.referenceVersion },
        raw: input,
      });
      expect(baseHookEventSchema.parse(decoded)).toBeTruthy();
    });
  }

  it("declines PostModelRequest with its reason, rather than mapping a response onto another event", () => {
    const input = loadFixture("codex", "0.171", "post-model-request.input.json");
    expect(() => decodeCodex(input, INVOCATION)).toThrow(CodexDecodeError);
    expect(() => decodeCodex(input, INVOCATION)).toThrow(/PostModelRequest is declined/);
  });

  it("tolerates additive vendor fields and preserves raw", () => {
    const input = loadFixture<Record<string, unknown>>("codex", "0.148", "pre-tool-bash.input.json");
    const decoded = decodeCodex({ ...input, future_field: 42 }, INVOCATION);
    expect(decoded.event).toBe("tool.before");
    expect((decoded.raw as Record<string, unknown>)["future_field"]).toBe(42);
  });

  it("keeps a captured PermissionRequest's extra tool_input key verbatim beside the shell view", () => {
    // Captured live on 0.148.0 (.capture/codex-hook-ask, native control): the
    // payload's tool_input carries the call's justification as `description`,
    // which the schema-derived fixture it replaced never had, and there is no
    // tool_use_id. Normalization is additive: the key stays in `input`.
    const input = loadFixture<{ tool_input: Record<string, unknown> }>(
      "codex",
      "0.148",
      "permission-request.input.json",
    );
    const decoded = decodeCodex(input, INVOCATION) as {
      tool: { input: unknown; shell?: { command: string } };
      correlation: { toolCallId?: string };
    };
    expect(Object.keys(input.tool_input).sort()).toEqual(["command", "description"]);
    expect(decoded.tool.input).toBe(input.tool_input);
    expect(decoded.tool.shell?.command).toBe(input.tool_input["command"]);
    expect(decoded.correlation.toolCallId).toBeUndefined();
  });

  it("handles null last_assistant_message without inventing values", () => {
    const input = loadFixture<Record<string, unknown>>("codex", "0.148", "stop.input.json");
    const decoded = decodeCodex({ ...input, last_assistant_message: null }, INVOCATION);
    expect(decoded.event).toBe("turn.stop");
    expect((decoded as { lastMessage?: string }).lastMessage).toBeUndefined();
  });

  it("throws CodexDecodeError for unmapped events", () => {
    expect(() => decodeCodex({ hook_event_name: "SomethingNew", cwd: "C:/x" }, INVOCATION)).toThrow(CodexDecodeError);
  });
});

describe("shell argument normalization", () => {
  it("reads the command from whichever key the native tool uses", () => {
    // The finding this exists for: `Bash` names it `command`, `exec_command`
    // names it `cmd`. A portable guard matching `kind: "shell"` and reading
    // `input.command` matched every target and silently permitted every Codex
    // exec_command call. Captured on codex-cli 0.151.0 --
    // see .capture/codex-tools/README.md.
    expect(classifyCodexTool("Bash", { command: "echo one" }).shell).toEqual({
      command: "echo one",
      commandKey: "command",
    });
    expect(classifyCodexTool("exec_command", { cmd: "echo two", workdir: "C:/proj" }).shell).toEqual({
      command: "echo two",
      cwd: "C:/proj",
      commandKey: "cmd",
      cwdKey: "workdir",
    });
  });

  it("leaves shell undefined for a shell tool whose shape was never captured", () => {
    // `shell` is classified as a shell tool but was never observed as a tool
    // NAME, so its argument shape is unknown. Undefined tells a hook to fall
    // back to `input`; a guess would tell it nothing and be wrong silently.
    expect(classifyCodexTool("shell", { cmd: "echo three" }).kind).toBe("shell");
    expect(classifyCodexTool("shell", { cmd: "echo three" }).shell).toBeUndefined();
  });

  it("never replaces the verbatim input", () => {
    const input = { cmd: "echo four", workdir: "C:/proj", login: false };
    expect(classifyCodexTool("exec_command", input).input).toBe(input);
  });

  it("passes a tool event's cwd through as reported, without deriving a shell cwd from it", () => {
    // From 0.166.0 a tool event's `cwd` names the call's working directory,
    // not the session's (.capture/codex-tool-cwd). Whether that belongs in
    // `session.cwd` or a tool-scoped field is an open normalization decision;
    // until it is made, the decoder must neither guess the session directory
    // nor promote the envelope into `tool.shell`, whose cwd comes from a key.
    const input = loadFixture<{ cwd: string }>("codex", "0.148", "pre-tool-workdir.input.json");
    const decoded = decodeCodex(input, INVOCATION);
    expect(input.cwd).toMatch(/\\project\\sub$/);
    expect(decoded.session.cwd).toBe(input.cwd);
    expect((decoded as { tool: { shell?: object } }).tool.shell).toEqual({
      command: "node -e \"require('node:fs').writeFileSync('hkn-ask-marker.txt', process.cwd())\"",
      commandKey: "command",
    });
  });

  it("keeps 0.175.0's intercepted-patch fields in raw only, pending the same decision", () => {
    // 0.175.0 adds workspace_cwd (the session's directory) and
    // parent_tool_use_id, but only on an apply_patch Codex intercepts from a
    // shell command, whose relative paths resolve against `cwd`, not against
    // workspace_cwd (.capture/codex-tool-cwd). Promoting either changes what a
    // normalized field means, so both stay in `raw` until that is decided.
    const input = loadFixture<{ cwd: string; workspace_cwd: string; parent_tool_use_id: string }>(
      "codex",
      "0.148",
      "pre-tool-apply-patch-intercepted.input.json",
    );
    const decoded = decodeCodex(input, INVOCATION);
    expect(input.workspace_cwd).not.toBe(input.cwd);
    expect(decoded.session.cwd).toBe(input.cwd);
    expect(decoded.correlation).toEqual({
      turnId: expect.any(String),
      toolCallId: "01a258ab-3175-7bc3-8048-00cfa72ab57a",
    });
    expect(decoded.raw).toBe(input);
  });
});

describe("classifyCodexTool", () => {
  it("classifies codex tool paths", () => {
    expect(classifyCodexTool("Bash", {}).kind).toBe("shell");
    expect(classifyCodexTool("exec_command", {}).kind).toBe("shell");
    expect(classifyCodexTool("apply_patch", {}).kind).toBe("file.edit");
    expect(classifyCodexTool("spawn_agent", {}).kind).toBe("agent");
    expect(classifyCodexTool("update_plan", {}).kind).toBe("other");
    expect(classifyCodexTool("web_search", {}).kind).toBe("web.search");
    expect(classifyCodexTool("mcp__filesystem__read_file", {}).mcp).toEqual({
      server: "filesystem",
      tool: "read_file",
    });
  });
});
