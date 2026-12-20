import type { InvocationContext } from "@hooknostic/core";
import type { HookEvent, ModelSources } from "@hooknostic/sdk";
import { withReportedModel } from "@hooknostic/sdk";

import { classifyCodexTool } from "./toolmap.js";

export class CodexDecodeError extends Error {}

interface CodexPayload {
  session_id?: string;
  cwd?: string;
  turn_id?: string;
  agent_id?: string;
  agent_type?: string;
  hook_event_name?: string;
  tool_name?: string;
  tool_input?: unknown;
  tool_use_id?: string;
  tool_response?: unknown;
  prompt?: string;
  source?: string;
  reason?: string;
  trigger?: string;
  last_assistant_message?: string | null;
  stop_hook_active?: unknown;
  model?: unknown;
  [key: string]: unknown;
}

/**
 * The directory a tool event's stdin states for the call, where its markers
 * establish that it is the call's (ADR-0045), on PreToolUse and PostToolUse
 * only:
 *
 * - `Bash` (exec_command): `cwd`, unless `tool_target_is_remote` or
 *   `review_only` is true. That an unmarked event is local is source-read at
 *   each rated build's tag (rust-v0.175.0, rust-v0.177.4), by the ADR's
 *   exception to ADR-0043 and its 2026-12-14 standing rule.
 * - `apply_patch`: `cwd` only for an intercepted patch marked local, carrying
 *   both `parent_tool_use_id` and `tool_target_is_remote: false`, and not
 *   `review_only: true`. A direct `apply_patch` is marked false too, and
 *   reports the hook host's directory.
 *
 * Every other tool, and PermissionRequest, reports the host's directory or
 * leaves a remote action unmarked, so none is taken there.
 */
function statedToolCwd(payload: CodexPayload, nativeName: string): string | undefined {
  if (nativeName !== "PreToolUse" && nativeName !== "PostToolUse") return undefined;
  if (typeof payload.cwd !== "string" || payload.cwd === "") return undefined;
  if (payload["review_only"] === true || payload["tool_target_is_remote"] === true) return undefined;
  if (payload.tool_name === "Bash") return payload.cwd;
  const parent = payload["parent_tool_use_id"];
  if (
    payload.tool_name === "apply_patch" &&
    typeof parent === "string" &&
    parent !== "" &&
    payload["tool_target_is_remote"] === false
  ) {
    return payload.cwd;
  }
  return undefined;
}

/**
 * Tolerant decoder for Codex command-hook stdin payloads. The 0.148.0 wire
 * schemas are strict on the vendor side; this decoder still only validates
 * what the canonical event needs, so additive future fields pass through to
 * `raw` untouched.
 *
 * `toolCwd` sets `tool.cwd` where {@link statedToolCwd} establishes it. The
 * caller sets it where the target's range rates that field (0.175.0 and
 * 0.177.4), so a target reaching any other build never sees it: before
 * 0.175.0 nothing marks a remote call, and every other later build is
 * unchecked under ADR-0045's standing rule.
 */
export function decodeCodex(
  nativeEvent: unknown,
  invocation: InvocationContext,
  options: { toolCwd?: boolean; model?: ModelSources } = {},
): HookEvent {
  const event = decodeCodexEvent(nativeEvent, invocation, options);
  // ADR-0049: stdin's top-level `model`, verbatim, on the events the target's
  // range names as its sources. Codex states no provider.
  return withReportedModel(event, options.model, { id: () => (nativeEvent as CodexPayload).model });
}

function decodeCodexEvent(
  nativeEvent: unknown,
  invocation: InvocationContext,
  options: { toolCwd?: boolean },
): HookEvent {
  if (typeof nativeEvent !== "object" || nativeEvent === null) {
    throw new CodexDecodeError("native event is not an object");
  }
  const payload = nativeEvent as CodexPayload;
  const nativeName = payload.hook_event_name;
  if (typeof nativeName !== "string") {
    throw new CodexDecodeError("native event has no hook_event_name");
  }
  if (typeof payload.cwd !== "string") {
    throw new CodexDecodeError("native event has no cwd");
  }

  const base = {
    schemaVersion: 1 as const,
    harness: {
      id: "codex",
      ...(invocation.harnessVersion !== undefined ? { version: invocation.harnessVersion } : {}),
      nativeEvent: nativeName,
    },
    session: {
      ...(typeof payload.session_id === "string" ? { id: payload.session_id } : {}),
      // As reported (ADR-0045 step 1). From 0.166.0 a tool event's `cwd` is
      // the call's working directory for a local shell call and the hook
      // host's for most other tools (.capture/codex-tool-cwd). `tool.cwd`
      // carries it where it is established as the call's; `workspace_cwd`
      // stays in `raw`.
      cwd: payload.cwd,
    },
    correlation: {
      ...(typeof payload.turn_id === "string" ? { turnId: payload.turn_id } : {}),
      ...(typeof payload.tool_use_id === "string" ? { toolCallId: payload.tool_use_id } : {}),
      ...(typeof payload.agent_id === "string" ? { agentId: payload.agent_id } : {}),
    },
    raw: nativeEvent,
  };

  const tool = () => {
    if (typeof payload.tool_name !== "string") {
      throw new CodexDecodeError(`${nativeName} event has no tool_name`);
    }
    const cwd = options.toolCwd === true ? statedToolCwd(payload, nativeName) : undefined;
    return classifyCodexTool(
      payload.tool_name,
      payload.tool_input,
      cwd === undefined ? undefined : { cwd },
      options.toolCwd === true,
    );
  };

  const agent = () => ({
    ...(typeof payload.agent_id === "string" ? { id: payload.agent_id } : {}),
    ...(typeof payload.agent_type === "string" ? { type: payload.agent_type } : {}),
  });

  switch (nativeName) {
    case "SessionStart":
      return {
        ...base,
        event: "session.start",
        ...(typeof payload.source === "string" ? { how: payload.source } : {}),
      };
    case "SessionEnd":
      return {
        ...base,
        event: "session.end",
        ...(typeof payload.reason === "string" ? { reason: payload.reason } : {}),
      };
    case "UserPromptSubmit":
      return { ...base, event: "prompt.before", prompt: payload.prompt ?? "" };
    case "PreToolUse":
      return { ...base, event: "tool.before", tool: tool() };
    case "PostToolUse":
      return { ...base, event: "tool.after", tool: tool(), output: payload.tool_response };
    case "PermissionRequest":
      return { ...base, event: "permission.request", tool: tool() };
    case "PreCompact":
      return {
        ...base,
        event: "context.compact.before",
        ...(typeof payload.trigger === "string" ? { trigger: payload.trigger } : {}),
      };
    case "PostCompact":
      return { ...base, event: "context.compact.after" };
    case "SubagentStart":
      return { ...base, event: "agent.start", agent: agent() };
    case "SubagentStop":
      return {
        ...base,
        event: "agent.stop",
        agent: agent(),
        ...(typeof payload.last_assistant_message === "string" ? { lastMessage: payload.last_assistant_message } : {}),
      };
    case "Stop":
      return {
        ...base,
        event: "turn.stop",
        ...(typeof payload.stop_hook_active === "boolean" ? { continuationActive: payload.stop_hook_active } : {}),
        ...(typeof payload.last_assistant_message === "string" ? { lastMessage: payload.last_assistant_message } : {}),
      };
    // Before each observed sampling or auto-compaction request attempt
    // (`kind`; memory-consolidation requests run no project or plugin hooks);
    // the payload's request_id and attempt_number stay in raw, and its model
    // is `model` only where the target's range rates it (fixtures/codex/0.171).
    case "PreModelRequest":
      return { ...base, event: "model.request.before" };
    // The outcome of a request attempt (status, error, token_usage,
    // response_id). No portable event names a model response, so it is
    // declined rather than mapped onto one it would only approximate.
    case "PostModelRequest":
      throw new CodexDecodeError(
        "PostModelRequest is declined: it reports a model request's outcome, and no portable event names a model response",
      );
    default:
      throw new CodexDecodeError(`unmapped native event "${nativeName}"`);
  }
}
