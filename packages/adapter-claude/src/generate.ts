import type {
  AdapterCompileOptions,
  GeneratedArtifact,
  NativeToolVocabulary,
  PluginIR,
  RuntimeBundle,
  TargetSpec,
} from "@hooknostic/core";
import {
  assertNativeTimeoutFits,
  hooksByNativeEvent,
  namesByKind,
  nativeTimeoutSeconds,
  nativeToolSelection,
  wordListOrAnchoredMatcher,
} from "@hooknostic/core";
import type { HookEventName } from "@hooknostic/sdk";
import { isToolScopedEvent } from "@hooknostic/sdk";

import { CLAUDE_MCP_TOOL, CLAUDE_TOOL_KINDS } from "./toolmap.js";

/**
 * Native events whose timeout the harness caps regardless of what we ask for.
 *
 * Claude: "SessionEnd hooks of any type share a 1.5-second budget. If your
 * settings set a longer per-hook timeout, Claude Code raises the budget to
 * match, up to 60 seconds." (hooks guide, Limitations.)
 */
export const CLAUDE_NATIVE_TIMEOUT_CEILING_SECONDS: Record<string, number | undefined> = {
  SessionEnd: 60,
};

export const CLAUDE_NATIVE_EVENT: Record<HookEventName, string | undefined> = {
  "session.start": "SessionStart",
  "session.end": "SessionEnd",
  "prompt.before": "UserPromptSubmit",
  "tool.before": "PreToolUse",
  "tool.after": "PostToolUse",
  "tool.error": "PostToolUseFailure",
  "permission.request": "PermissionRequest",
  "context.compact.before": "PreCompact",
  "context.compact.after": "PostCompact",
  "agent.start": "SubagentStart",
  "agent.stop": "SubagentStop",
  "turn.stop": "Stop",
  // No Claude hook sits between the system prompt being assembled and the model
  // request. Mapped explicitly to undefined rather than omitted: the Record stays
  // total, so a future SDK event cannot be forgotten here without a type error.
  // Capability analysis rejects a hook on it first (HN202).
  "model.request.before": undefined,
};

/**
 * Native events that get `onFailure: "block"` when `runtime.onHookError` is
 * `"block"`: Claude Code then treats a hook process that cannot start, exits
 * with a code other than 0 or 2, times out, or prints invalid JSON as the
 * event's block, which is what the dispatcher does for a failing handler. They
 * are exactly the events whose `<event>.block` capability this target rates
 * (a test holds the two together). Live-probed on 2.1.295 and 2.1.337
 * (.capture/hook-on-failure): PreToolUse blocks the call, UserPromptSubmit the
 * prompt, PreCompact the compaction, and PermissionRequest denies.
 *
 * Not elsewhere: Stop and SubagentStop ignore the field, SessionStart cannot
 * block, and on PostToolUse a failure only reports a result the tool already
 * produced. Builds before 2.1.295 ignore the key and still run the entry, with
 * the rest of the file applied (2.1.238 and 2.1.294, plugin hooks.json and
 * project settings), so it is emitted whatever the target range.
 */
export const CLAUDE_ON_FAILURE_BLOCK_EVENTS: ReadonlySet<string> = new Set([
  "PreToolUse",
  "UserPromptSubmit",
  "PermissionRequest",
  "PreCompact",
]);

const RUNTIME_PATH = "runtime/hooknostic.mjs";

/** Where the hook runtime lands; the same on both deliveries. */
export function claudeHookRuntimePath(): string {
  return RUNTIME_PATH;
}

const CLAUDE_TOOL_VOCABULARY: NativeToolVocabulary = {
  names: namesByKind(CLAUDE_TOOL_KINDS),
  patterns: { mcp: CLAUDE_MCP_TOOL.source.slice(1, -1) },
};

/**
 * Generate the self-contained Claude Code plugin artifact:
 * one native command-hook entry (exec form, no shell) per lifecycle event the
 * plugin uses; all matcher/handler composition happens inside the bundled
 * dispatcher (ADR-0003). A tool event's native matcher only skips tools no
 * hook can match, so the dispatcher is not started for them.
 */
function claudeNativeTimeout(
  nativeEvent: string,
  reaching: Parameters<typeof nativeTimeoutSeconds>[0],
  runtime: Parameters<typeof nativeTimeoutSeconds>[1],
): number {
  const seconds = nativeTimeoutSeconds(reaching, runtime, {
    ...(CLAUDE_NATIVE_TIMEOUT_CEILING_SECONDS[nativeEvent] === undefined
      ? {}
      : { ceilingSeconds: CLAUDE_NATIVE_TIMEOUT_CEILING_SECONDS[nativeEvent] }),
  });
  assertNativeTimeoutFits(nativeEvent, seconds, CLAUDE_NATIVE_TIMEOUT_CEILING_SECONDS, "Claude Code");
  return seconds;
}

export function generateClaudeArtifacts(
  plugin: PluginIR,
  target: TargetSpec,
  bundle: RuntimeBundle,
  options: AdapterCompileOptions,
): GeneratedArtifact[] {
  const byNativeEvent = hooksByNativeEvent(plugin.hooks, target.id, (event) => CLAUDE_NATIVE_EVENT[event]);

  const hooksJson = {
    description: plugin.description ?? `Hooknostic-generated hooks for ${plugin.name}`,
    hooks: Object.fromEntries(
      [...byNativeEvent].map(([nativeEvent, reaching]) => {
        const selection = isToolScopedEvent(reaching[0]!.event)
          ? nativeToolSelection(reaching, CLAUDE_TOOL_VOCABULARY)
          : undefined;
        return [
          nativeEvent,
          [
            {
              ...(selection === undefined ? {} : { matcher: wordListOrAnchoredMatcher(selection) }),
              hooks: [
                {
                  type: "command",
                  command: "node",
                  args: [
                    target.delivery === "package"
                      ? `\${CLAUDE_PLUGIN_ROOT}/${RUNTIME_PATH}`
                      : `\${CLAUDE_PROJECT_DIR}/${RUNTIME_PATH}`,
                  ],
                  timeout: claudeNativeTimeout(nativeEvent, reaching, options.runtime),
                  ...(options.runtime.onHookError === "block" && CLAUDE_ON_FAILURE_BLOCK_EVENTS.has(nativeEvent)
                    ? { onFailure: "block" }
                    : {}),
                },
              ],
            },
          ],
        ];
      }),
    ),
  };

  const pluginJson = {
    name: plugin.name,
    ...(plugin.version !== undefined ? { version: plugin.version } : {}),
    ...(plugin.description !== undefined ? { description: plugin.description } : {}),
  };

  return [
    ...(target.delivery === "package"
      ? [{ path: ".claude-plugin/plugin.json", contents: JSON.stringify(pluginJson, null, 2) + "\n" }]
      : []),
    { path: "hooks/hooks.json", contents: JSON.stringify(hooksJson, null, 2) + "\n" },
    { path: RUNTIME_PATH, contents: bundle.code },
  ];
}
