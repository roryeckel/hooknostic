import type { HookEvent } from "@hooknostic/sdk";

/**
 * The Claude payload fields a portable event stands for, for an event that
 * carries no native payload (`hooknostic dispatch`): the canonical tool name
 * and input as `tool_name` and `tool_input` (decode reads them back as
 * `tool.nativeName` and `tool.input`), and on tool.after the original output
 * as `tool_response` (decode's `output`). The caller builds it before
 * dispatch, so later replacements cannot change it. Only what the effect
 * validator and apply read is filled in.
 */
export function claudeNativeStandIn(event: HookEvent): Record<string, unknown> {
  const tool = "tool" in event ? event.tool : undefined;
  return {
    ...(tool === undefined ? {} : { tool_name: tool.nativeName, tool_input: tool.input }),
    ...(event.event === "tool.after" ? { tool_response: event.output } : {}),
  };
}
