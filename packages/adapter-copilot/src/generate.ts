import { AGENT_PLUGIN_MANIFEST_SCHEMA } from "@hooknostic/agent-plugin";
import type {
  AdapterCompileOptions,
  CapabilityProfile,
  GeneratedArtifact,
  HookIR,
  PluginIR,
  RuntimeBundle,
  TargetSpec,
} from "@hooknostic/core";
import { hooksByNativeEvent, nativeTimeoutSeconds } from "@hooknostic/core";
import type { HookEventName } from "@hooknostic/sdk";

import { copilotCapabilityProfiles } from "./profile.js";
import { ratesStopLastMessage } from "./stop-transcript-rating.js";
import { declaresStopLastMessage, STOP_TRANSCRIPT_NATIVE_EVENT, STOP_TRANSCRIPT_WAIT_MS } from "./transcript-read.js";

/**
 * Canonical event → the camelCase native event a hook entry is registered for.
 *
 * Total on purpose: a new SDK event cannot be forgotten here without a type
 * error. `model.request.before` has no Copilot hook between prompt assembly and
 * the model request, and capability analysis rejects a hook on it first
 * (HN202); `context.compact.after` has no native event at all.
 */
export const COPILOT_NATIVE_EVENT: Record<HookEventName, string | undefined> = {
  "session.start": "sessionStart",
  "session.end": "sessionEnd",
  "prompt.before": "userPromptSubmitted",
  "tool.before": "preToolUse",
  "tool.after": "postToolUse",
  "tool.error": "postToolUseFailure",
  "permission.request": "permissionRequest",
  "context.compact.before": "preCompact",
  "context.compact.after": undefined,
  "agent.start": "subagentStart",
  "agent.stop": "subagentStop",
  "turn.stop": STOP_TRANSCRIPT_NATIVE_EVENT,
  "model.request.before": undefined,
};

const RUNTIME_PATH = "runtime/hooknostic.mjs";
const PROJECT_HOOKS_PATH = "hooks/hooknostic.json";
const PACKAGE_HOOKS_PATH = "com.github.copilot/hooks/hooks.json";

/** Where `compile()` writes the hook runtime, on both deliveries. */
export function copilotHookRuntimePath(): string {
  return RUNTIME_PATH;
}

/** The generated hook document's path in this delivery's output. */
export function copilotHooksPath(delivery: TargetSpec["delivery"]): string {
  return delivery === "package" ? PACKAGE_HOOKS_PATH : PROJECT_HOOKS_PATH;
}

/**
 * Whether a build of `hooks` for a target gathers the stop transcript: the
 * one decision behind both halves of it. The generated `agentStop` entry's
 * deadline adds the reader's bound where this holds
 * ({@link generateCopilotArtifacts}), and the generated shim entry passes
 * `stopTranscript: true` where this holds (`shimEntry`, index.ts), so a shim
 * waits only in a build that budgeted the wait.
 *
 * It holds when the target's range rates `turn.stop.lastMessage` and a hook
 * of the build-time IR that reaches the target's `agentStop` entry declares
 * the field. Without the hooks (a shim bundled with no IR), no: nothing was
 * budgeted. The shim asks the declaration again of the plugin it loads, as a
 * second condition, never as the only one: a plugin whose hooks declare the
 * field at run time and did not at build time has no second in its deadline.
 */
export function copilotGathersStopTranscript(
  hooks: readonly HookIR[] | undefined,
  targetId: string,
  range: string | undefined,
  profiles: CapabilityProfile[] = copilotCapabilityProfiles,
): boolean {
  if (hooks === undefined || !ratesStopLastMessage(range, profiles)) return false;
  const reaching = hooksByNativeEvent([...hooks], targetId, (event) => COPILOT_NATIVE_EVENT[event]);
  return declaresStopLastMessage(reaching.get(STOP_TRANSCRIPT_NATIVE_EVENT) ?? []);
}

/**
 * Generate the Copilot CLI hook artifact. One native command-hook entry per
 * lifecycle event, started with `exec`/`args` rather than a shell string so no
 * path is ever interpolated into a shell. The event's camelCase name is passed
 * as the first argument because those payloads do not name their own event;
 * the shim uses it to decode and never copies it into `raw`.
 *
 * No native `matcher` is emitted: its regex applies to the runtime tool name,
 * and a hook that matches an MCP tool by its runtime name has no fixed name to
 * enumerate. The dispatcher is started for every tool call and filters there,
 * which is correct for a tool vocabulary the adapter cannot fully name.
 *
 * Each entry's `timeoutSec` is its hooks' budgets and the process allowance
 * (ADR-0039), and on `agentStop` also the wait for the stop transcript where
 * the shim will make it ({@link copilotGathersStopTranscript}): the reader's
 * own bound, so the deadline cannot fall behind it, and a second the
 * handlers and the allowance would otherwise pay for. What Copilot does to an
 * `agentStop` hook that outlives its `timeoutSec` is not captured. `profiles`
 * is a parameter so a test can build for a range that does not rate the field.
 */
export function generateCopilotArtifacts(
  plugin: PluginIR,
  target: TargetSpec,
  bundle: RuntimeBundle,
  options: AdapterCompileOptions,
  profiles: CapabilityProfile[] = copilotCapabilityProfiles,
): GeneratedArtifact[] {
  const byNativeEvent = hooksByNativeEvent(plugin.hooks, target.id, (event) => COPILOT_NATIVE_EVENT[event]);
  const runtimeArg = target.delivery === "package" ? `\${PLUGIN_ROOT}/${RUNTIME_PATH}` : RUNTIME_PATH;
  const gathers = copilotGathersStopTranscript(plugin.hooks, target.id, target.version, profiles);

  const hooks = Object.fromEntries(
    [...byNativeEvent].map(([nativeEvent, reaching]) => [
      nativeEvent,
      [
        {
          type: "command",
          exec: "node",
          args: [runtimeArg, nativeEvent],
          timeoutSec: nativeTimeoutSeconds(reaching, options.runtime, {
            gatherMs: gathers && nativeEvent === STOP_TRANSCRIPT_NATIVE_EVENT ? STOP_TRANSCRIPT_WAIT_MS : 0,
          }),
        },
      ],
    ]),
  );
  const hooksJson = { version: 1, hooks };

  const artifacts: GeneratedArtifact[] = [
    { path: copilotHooksPath(target.delivery), contents: `${JSON.stringify(hooksJson, null, 2)}\n` },
    { path: RUNTIME_PATH, contents: bundle.code },
  ];
  if (target.delivery === "package") {
    artifacts.unshift({
      path: "plugin.json",
      contents: `${JSON.stringify(
        {
          $schema: AGENT_PLUGIN_MANIFEST_SCHEMA,
          name: plugin.name,
          ...(plugin.version !== undefined ? { version: plugin.version } : {}),
          ...(plugin.description !== undefined ? { description: plugin.description } : {}),
        },
        null,
        2,
      )}\n`,
    });
  }
  return artifacts;
}
