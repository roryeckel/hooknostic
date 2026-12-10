import type {
  AdapterCompileOptions,
  GeneratedArtifact,
  HookIR,
  NativeToolSelection,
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
import type { CapabilityId, HookEventName } from "@hooknostic/sdk";
import { isToolScopedEvent, matchesTool } from "@hooknostic/sdk";

import { classifyClaudeTool, CLAUDE_MCP_TOOL, CLAUDE_TOOL_KINDS } from "./toolmap.js";

/**
 * Native events whose timeout the harness caps regardless of what we ask for.
 *
 * Claude's SessionEnd hooks share a default budget of 1.5 seconds. The
 * highest per-hook `timeout` in a settings file raises it for the session, up
 * to 60 seconds: that is the cap below, and it holds for project delivery,
 * whose hooks are settings-file hooks. "Timeouts set on plugin-provided hooks
 * don't raise the budget" (hooks reference, SessionEnd), so a package-delivered
 * SessionEnd hook runs under the default whatever `timeout` this emits, unless
 * the user sets CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS. Captured on 2.1.238
 * and 2.1.337 (.capture/claude-hook-outputs, session-end.mjs): with `timeout:
 * 20` a plugin hook doing 3 s of work was cancelled, its last heartbeat 2.3 to
 * 2.6 s after its process started (no 1.5 s cutoff was measured), and the same
 * hook from a project's settings finished. The cap is not
 * lowered for package delivery: it is soft (the variable lifts it), and the
 * refusal `assertNativeTimeoutFits` would give fails every default-budget
 * session.end hook; the session.end.observe rationale states the limit.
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
 * with a code other than 0 or 2, times out, or prints a malformed structured
 * reply (output that "looks like a JSON object but is not valid JSON") as the
 * event's block, which is what the dispatcher does for a failing handler.
 * PreCompact context is plain stdout by design, not a structured reply, and
 * succeeds on exit 0; apply.ts prefixes any that would open with `{` or `[`
 * (.capture/claude-hook-outputs). With onFailure "block" on the entry, 2.1.337
 * still reported it completed successfully and compacted with the context,
 * while a process exiting 1 under the same entry blocked the compaction
 * (.capture/claude-hook-outputs, section 2a). They
 * are exactly the events whose `<event>.block` capability this target rates
 * (a test holds the two together). Live-probed on 2.1.295 and 2.1.337
 * (.capture/hook-on-failure): PreToolUse blocks the call, UserPromptSubmit the
 * prompt, PreCompact the compaction, and PermissionRequest denies.
 *
 * Not elsewhere: Stop and SubagentStop ignore the field, SessionStart cannot
 * block, and on PostToolUse a failure only reports a result the tool already
 * produced. It is emitted whatever the target range: 2.1.238 and 2.1.294
 * ignore the key and still run the entry, with the rest of the file applied
 * (plugin hooks.json and project settings). 2.1.139 through 2.1.237 was not
 * tried (ADR-0039).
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
 * Native events where Claude hands a `Bash` matcher's hooks a Bash-named copy
 * of a Monitor command, and the capabilities by which a hook there decides
 * whether a call runs (.capture/claude-hook-surface, 2.1.337: PreToolUse and
 * PermissionRequest; PostToolUse sends `Bash` matchers nothing for Monitor).
 */
const MONITOR_COPY_GATES: Record<string, readonly CapabilityId[] | undefined> = {
  PreToolUse: ["tool.before.block", "tool.before.requestApproval"],
  PermissionRequest: ["permission.request.block"],
};

/**
 * The two payloads one Monitor command reaches a hook as, classified by this
 * adapter as dispatch would: Claude's Bash-named copy, `{command, description}`
 * under a `Bash` matcher, and Monitor's own input under a matcher naming
 * Monitor or none (.capture/claude-hook-surface, pre-tool-monitor).
 */
const MONITOR_AS_BASH = classifyClaudeTool("Bash", { command: "monitored", description: "watch" });
const MONITOR_ITSELF = classifyClaudeTool("Monitor", {
  command: "monitored",
  description: "watch",
  timeout_ms: 60_000,
});

/** Whether a native matcher lets Monitor's own input through: no matcher, or one naming Monitor. */
function admitsMonitor(selection: NativeToolSelection | undefined): boolean {
  if (selection === undefined) return true;
  return (
    selection.names.includes("Monitor") ||
    selection.patterns.some((pattern) => new RegExp(`^(?:${pattern})$`).test("Monitor"))
  );
}

/**
 * Refuse an event whose one native matcher would strand a Bash-only guard.
 *
 * A hook that selects `Bash` by `nativeName` without `Monitor` meets a Monitor
 * command only as the Bash-named copy Claude sends a `Bash` matcher, and its
 * deny holds there. The event has one matcher, the union of every hook's
 * selection (ADR-0003: one dispatcher per event). When another hook needs
 * Monitor's own input (`kind: "shell"`, `Monitor` by name, or no tool match at
 * all), Claude sends that instead, and the exact `Bash` name no longer matches
 * it: the guard's deny silently stops applying to Monitor commands. Covering
 * Monitor from a `Bash` selection would change what a name match means
 * (proposed, pending an ADR); until then the build fails rather than ship it.
 *
 * Stranded means what dispatch itself would do: its own `matchesTool` accepts
 * the hook for the Bash-named copy and not for Monitor's own input, so every
 * part of a compound match counts (`kind: "file.read"` with `nativeName:
 * ["Bash", "Read"]` never matches Bash at all). And a hook can deny if it
 * declares a blocking capability, or whatever it declares under
 * `onHookError: "block"`: dispatch then turns its failure into a deny.
 */
function assertBashGuardsSeeMonitor(
  nativeEvent: string,
  reaching: readonly HookIR[],
  selection: NativeToolSelection | undefined,
  runtime: AdapterCompileOptions["runtime"],
): void {
  const gates = MONITOR_COPY_GATES[nativeEvent];
  if (gates === undefined || !admitsMonitor(selection)) return;
  const failClosed = runtime.onHookError === "block";
  const stranded = reaching.filter(
    (hook) =>
      (failClosed || gates.some((gate) => hook.capabilities[gate] !== undefined)) &&
      matchesTool(hook.match, MONITOR_AS_BASH) &&
      !matchesTool(hook.match, MONITOR_ITSELF),
  );
  if (stranded.length === 0) return;
  const ids = stranded.map((hook) => `"${hook.id}"`).join(", ");
  const why =
    selection === undefined
      ? "another hook on that event matches every tool, so the event gets no native matcher"
      : "another hook on that event selects Monitor, so the event's native matcher names it";
  throw new Error(
    `${stranded.length === 1 ? "hook" : "hooks"} ${ids} select Bash by nativeName and can block on ${nativeEvent}` +
      `${failClosed ? ' (onHookError "block" denies when a hook fails)' : ""}, ` +
      `but ${why}; Claude Code then sends a Monitor command as Monitor's own input instead of the Bash-named copy ` +
      `an exact "Bash" matches, and the deny would not apply to Monitor commands. ` +
      `Select match: { kind: "shell" } in ${stranded.length === 1 ? "that hook" : "those hooks"}, or add "Monitor" ` +
      `to the nativeName list (.capture/claude-hook-surface).`,
  );
}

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

/**
 * Generate the self-contained Claude Code plugin artifact:
 * one native command-hook entry (exec form, no shell) per lifecycle event the
 * plugin uses; all matcher/handler composition happens inside the bundled
 * dispatcher (ADR-0003). A tool event's native matcher only skips tools no
 * hook can match, so the dispatcher is not started for them.
 */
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
        const toolScoped = isToolScopedEvent(reaching[0]!.event);
        const selection = toolScoped ? nativeToolSelection(reaching, CLAUDE_TOOL_VOCABULARY) : undefined;
        if (toolScoped) assertBashGuardsSeeMonitor(nativeEvent, reaching, selection, options.runtime);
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
