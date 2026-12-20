import type { ToolInvocation } from "./tools.js";

/**
 * The normalized event vocabulary. Names describe lifecycle *meaning*, not
 * vendor nomenclature. Events are not added merely because one vendor exposes
 * them; vendor-specific surfaces stay adapter extension events.
 */
export const HOOK_EVENT_NAMES = [
  "session.start",
  "session.end",
  "prompt.before",
  "model.request.before",
  "tool.before",
  "tool.after",
  "tool.error",
  "permission.request",
  "context.compact.before",
  "context.compact.after",
  "agent.start",
  "agent.stop",
  "turn.stop",
] as const;

export type HookEventName = (typeof HOOK_EVENT_NAMES)[number];

export function isHookEventName(value: string): value is HookEventName {
  return (HOOK_EVENT_NAMES as readonly string[]).includes(value);
}

/**
 * Canonical event envelope. Optional identifiers are intentional: adapters
 * must not invent IDs when the native harness does not provide them.
 */
export interface BaseHookEvent {
  schemaVersion: 1;
  event: HookEventName;

  harness: {
    /** Adapter/harness identifier, e.g. "claude", "codex", "opencode". */
    id: string;
    version?: string;
    /** The vendor's own event name (escape hatch). */
    nativeEvent: string;
  };

  session: {
    id?: string;
    /**
     * The directory the harness reports for this event (ADR-0045). Not
     * promised to be where the session started, nor where a tool call runs:
     *
     * - Claude Code: the payload's `cwd`, which follows Claude after a `cd` or
     *   into a worktree (vendor documentation).
     * - Codex: the payload's `cwd`. From 0.166 a local shell call's tool events
     *   (and its approval) report the call's directory, and on 0.175.0 (later builds are unread) so do a
     *   local intercepted `apply_patch`'s (the patch's directory). Other tool
     *   events, a remote call's and a direct `apply_patch`'s included, report
     *   the hook host's. Events that are not tool events report the turn's
     *   directory, which a client can change between turns.
     * - GitHub Copilot CLI: the payload's `cwd`.
     * - OpenCode 1.x: the plugin's directory, given when it loads.
     * - OpenCode 2.x: the event's location directory, else the plugin's.
     * - Pi: the extension context's `cwd`.
     *
     * For a tool call's own directory read `tool.cwd`, where the target
     * produces it; a hook's policy root is its own choice.
     */
    cwd: string;
  };

  correlation: {
    turnId?: string;
    toolCallId?: string;
    agentId?: string;
    parentAgentId?: string;
  };

  /**
   * The model the harness reports on this event, where its own payload states
   * one (ADR-0049). Only that: not promised to be the session's model, the
   * next request's, or the one that produced a tool call's arguments, and it
   * may change from one event to the next. Both strings are the harness's,
   * copied verbatim: never trimmed, resolved from an alias, mapped to a
   * canonical id or joined. `provider` is present only where the event states
   * one apart from the model's id (OpenCode, pi).
   *
   * Absent means only "not reported": the harness sent none on this event, or
   * the target's range has no captured evidence for it. A hook that reads it
   * lists `fields: ["model.id"]`, and `HN108` names the targets that never
   * produce it. Display names, variants and context windows stay in `raw`.
   */
  model?: {
    id: string;
    provider?: string;
  };

  /** The unmodified native payload (escape hatch). */
  raw: unknown;
}

export interface SessionStartEvent extends BaseHookEvent {
  event: "session.start";
  /** Vendor-reported start reason where available (e.g. "startup", "resume"). */
  how?: string;
}

export interface SessionEndEvent extends BaseHookEvent {
  event: "session.end";
  reason?: string;
}

export interface PromptBeforeEvent extends BaseHookEvent {
  event: "prompt.before";
  prompt: string;
}

/**
 * Before each request to the model, when the system prompt is being assembled.
 *
 * NOT once per session: a single user turn produces several of these (the
 * assistant step, plus title generation and summarization requests), so a
 * handler here runs on the latency path of every request. Use `session.start`
 * for once-per-session work.
 */
export interface ModelRequestBeforeEvent extends BaseHookEvent {
  event: "model.request.before";
}

export interface ToolBeforeEvent extends BaseHookEvent {
  event: "tool.before";
  tool: ToolInvocation;
}

export interface ToolAfterEvent extends BaseHookEvent {
  event: "tool.after";
  tool: ToolInvocation;
  /** Tool output/response as reported by the harness. */
  output: unknown;
}

export interface ToolErrorEvent extends BaseHookEvent {
  event: "tool.error";
  tool: ToolInvocation;
  error: {
    message?: string;
  };
}

export interface PermissionRequestEvent extends BaseHookEvent {
  event: "permission.request";
  tool: ToolInvocation;
}

export interface ContextCompactBeforeEvent extends BaseHookEvent {
  event: "context.compact.before";
  /** Vendor-reported trigger where available (e.g. "manual", "auto"). */
  trigger?: string;
}

export interface ContextCompactAfterEvent extends BaseHookEvent {
  event: "context.compact.after";
}

export interface AgentStartEvent extends BaseHookEvent {
  event: "agent.start";
  agent: {
    id?: string;
    type?: string;
  };
}

export interface AgentStopEvent extends BaseHookEvent {
  event: "agent.stop";
  agent: {
    id?: string;
    type?: string;
  };
  lastMessage?: string;
}

export interface TurnStopEvent extends BaseHookEvent {
  event: "turn.stop";
  lastMessage?: string;
  /**
   * Whether this response is already fulfilling a hook-requested continuation.
   * Reported by Agent Plugins 1.1. Absence means unknown, not false. This
   * identifies neither the requesting hook nor a count of previous turns.
   */
  continuationActive?: boolean;
}

export interface HookEventMap {
  "session.start": SessionStartEvent;
  "session.end": SessionEndEvent;
  "prompt.before": PromptBeforeEvent;
  "model.request.before": ModelRequestBeforeEvent;
  "tool.before": ToolBeforeEvent;
  "tool.after": ToolAfterEvent;
  "tool.error": ToolErrorEvent;
  "permission.request": PermissionRequestEvent;
  "context.compact.before": ContextCompactBeforeEvent;
  "context.compact.after": ContextCompactAfterEvent;
  "agent.start": AgentStartEvent;
  "agent.stop": AgentStopEvent;
  "turn.stop": TurnStopEvent;
}

export type HookEvent = HookEventMap[HookEventName];

/** Events whose payload carries a normalized ToolInvocation. */
export const TOOL_SCOPED_EVENTS = [
  "tool.before",
  "tool.after",
  "tool.error",
  "permission.request",
] as const satisfies readonly HookEventName[];

export type ToolScopedEventName = (typeof TOOL_SCOPED_EVENTS)[number];

export function isToolScopedEvent(event: HookEventName): event is ToolScopedEventName {
  return (TOOL_SCOPED_EVENTS as readonly HookEventName[]).includes(event);
}
