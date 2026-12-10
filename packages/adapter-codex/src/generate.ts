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
  rangeWithin,
  wordListOrAnchoredMatcher,
} from "@hooknostic/core";
import type { HookEventName } from "@hooknostic/sdk";

import { CODEX_TOOL_KINDS } from "./toolmap.js";

/**
 * Native events whose timeout codex-cli caps regardless of the configured
 * value. `SessionEnd` is clamped to SESSION_END_MAX_TIMEOUT_SEC = 3 in
 * codex-rs/hooks/src/events/session_end.rs (rust-v0.148.0); every other event
 * treats the configured value as a floor with no cap.
 */
export const CODEX_NATIVE_TIMEOUT_CEILING_SECONDS: Record<string, number | undefined> = {
  SessionEnd: 3,
};

export const CODEX_NATIVE_EVENT: Record<HookEventName, string | undefined> = {
  "session.start": "SessionStart",
  "session.end": "SessionEnd",
  "prompt.before": "UserPromptSubmit",
  "tool.before": "PreToolUse",
  "tool.after": "PostToolUse",
  "permission.request": "PermissionRequest",
  "context.compact.before": "PreCompact",
  "context.compact.after": "PostCompact",
  "agent.start": "SubagentStart",
  "agent.stop": "SubagentStop",
  "turn.stop": "Stop",
  // Before the sampling and auto-compaction requests observed from 0.171.0
  // (CODEX_MODEL_REQUEST_RANGE; memory consolidation runs no project hooks); a
  // target reaching back before that is rejected by capability analysis first
  // (HN202). The entry carries only type, command and timeout: 0.173.0 refuses
  // an onFailure: block handler on this event at load (.capture/codex-model-request).
  "model.request.before": "PreModelRequest",
  // No such event on Codex; capability analysis rejects a hook on it first
  // (HN202). Mapped explicitly rather than omitted so the Record stays total
  // and a future SDK event cannot be forgotten here silently.
  "tool.error": undefined,
};

/**
 * Native events that get `onFailure: "block"` when `runtime.onHookError` is
 * `"block"`: codex-cli then treats a hook process that cannot start, exits
 * non-zero, times out, or prints invalid JSON as the event's block, which is
 * what the dispatcher does for a failing handler. They are the events whose
 * `<event>.block` capability this target rates, but PreCompact (a test holds
 * the two together). context.compact.before.block is rated from
 * .capture/codex-model-request, which drove `continue: false`, not a failing
 * process; how PreCompact treats `onFailure: "block"` is uncaptured, so it is
 * not emitted there. A PreCompact handler that throws still blocks through the
 * dispatcher; one whose process fails runs as Codex decides without the key.
 * Live-probed on 0.173.0 and 0.175.0 (.capture/hook-on-failure):
 * PreToolUse blocks the call, UserPromptSubmit the prompt, and
 * PermissionRequest rejects (observed on 0.175.0; 0.173.0's own tests list it).
 *
 * Never elsewhere, and three of these are hazards rather than gaps:
 * - SessionEnd: codex-cli refuses `block` there and drops the handler with a
 *   warning, so emitting it would lose the session.end hook entirely.
 * - Stop: a failing Stop hook under `block` keeps the turn going, and one that
 *   always fails looped without end (373 model requests in 120 s on 0.175.0).
 * - SessionStart: a failure under `block` ends the turn before any request.
 * PostToolUse would withhold a result the tool already produced, which
 * onHookError never claimed. Builds before 0.173.0 ignore the key and still
 * run the entry, with the rest of the file applied (0.148.0 and 0.172.0), so it
 * is emitted whatever the target range.
 */
export const CODEX_ON_FAILURE_BLOCK_EVENTS: ReadonlySet<string> = new Set([
  "PreToolUse",
  "UserPromptSubmit",
  "PermissionRequest",
]);

const RUNTIME_PATH = ".codex/hooknostic/hooknostic.mjs";

/** Plugin-root-relative paths the native `.codex-plugin/plugin.json` points at. */
export const CODEX_PLUGIN_HOOKS_PATH = "hooks.json";
export const CODEX_PLUGIN_RUNTIME_PATH = "hooknostic/hooknostic.mjs";
export const CODEX_PLUGIN_MANIFEST_PATH = ".codex-plugin/plugin.json";

/** Where the hook runtime lands for a delivery; `generateCodexArtifacts` picks the same way. */
export function codexHookRuntimePath(delivery: TargetSpec["delivery"]): string {
  return delivery === "package" ? CODEX_PLUGIN_RUNTIME_PATH : RUNTIME_PATH;
}

/**
 * Versions whose PreToolUse matcher semantics are captured
 * (.capture/codex-hook-matcher): matched against the hook-boundary tool name.
 * Only a shell call through a project `.codex/hooks.json` was captured, so the
 * vocabulary describes only `shell`, and plugin delivery, other kinds, other tool
 * events, and MCP names stay unfiltered.
 *
 * macOS is uncaptured and deliberately not excluded: hooks.json is shared by
 * every platform, so there is no per-OS gate, and Windows and Linux agree
 * exactly on a platform-independent part of the hook engine. Inferred, not
 * captured; see the capture's Limits.
 */
export const CODEX_NATIVE_MATCHER_RANGE = ">=0.153 <1";
const CODEX_TOOL_VOCABULARY: NativeToolVocabulary = {
  names: { shell: namesByKind(CODEX_TOOL_KINDS).shell ?? [] },
};

/** Versions where an installed plugin is known to run its hooks. */
export const CODEX_PLUGIN_MODE_RANGE = ">=0.153 <1";

/**
 * Generate Codex hook artifacts, in one of two shapes.
 *
 * - `local`: a `.codex/` directory copied to a repository root, whose command
 *   is relative to the session cwd — that root.
 * - `plugin`: `hooks.json` and the runtime at the plugin root, reached through
 *   the native `.codex-plugin/plugin.json` `hooks` key the projector writes.
 *
 * The commands differ because a relative one does NOT work inside a plugin: it
 * resolves against the session cwd rather than the install cache and silently
 * finds nothing. `${PLUGIN_ROOT}` is the only anchor observed to resolve there
 * (`.capture/codex-plugin-hooks`).
 *
 * Note: repo-level hooks only run for trusted projects, and Codex prompts
 * once per hook for hook trust — generation never touches trust state.
 */
function codexNativeTimeout(
  nativeEvent: string,
  reaching: Parameters<typeof nativeTimeoutSeconds>[0],
  runtime: Parameters<typeof nativeTimeoutSeconds>[1],
): number {
  const seconds = nativeTimeoutSeconds(reaching, runtime, {
    ...(CODEX_NATIVE_TIMEOUT_CEILING_SECONDS[nativeEvent] === undefined
      ? {}
      : { ceilingSeconds: CODEX_NATIVE_TIMEOUT_CEILING_SECONDS[nativeEvent] }),
  });
  assertNativeTimeoutFits(nativeEvent, seconds, CODEX_NATIVE_TIMEOUT_CEILING_SECONDS, "codex-cli");
  return seconds;
}

export function generateCodexArtifacts(
  plugin: PluginIR,
  target: TargetSpec,
  bundle: RuntimeBundle,
  options: AdapterCompileOptions,
): GeneratedArtifact[] {
  const bundled = target.delivery === "package";
  // Plugin hook delivery is established on 0.153.2 only. It was read as REMOVED
  // from the 0.148.0 binary, and that reading is not re-testable
  // (.capture/codex-plugin-hooks), so the versions between are a channel nobody
  // has watched work -- declined rather than guessed.
  if (bundled && !rangeWithin(target.version, CODEX_PLUGIN_MODE_RANGE)) {
    throw new Error(
      `codex target mode "plugin" requires harness ${CODEX_PLUGIN_MODE_RANGE}; hook delivery from an installed plugin is only established on 0.153.2, and the 0.148.0 binary was read as having removed it.`,
    );
  }
  const hooksPath = bundled ? CODEX_PLUGIN_HOOKS_PATH : ".codex/hooks.json";
  const runtimePath = codexHookRuntimePath(target.delivery);
  // Quoted because ${PLUGIN_ROOT} expands to an absolute install path, and a
  // Windows home directory routinely contains a space -- unquoted, the command
  // splits and every hook fails to start. Codex parses this string with quoting
  // honoured, and does NOT accept Claude's exec form: of three spellings on one
  // event, `command` + `args` was the one that failed, while the quoted and bare
  // strings both ran (.capture/codex-hook-command).
  const command = bundled ? `node "\${PLUGIN_ROOT}/${runtimePath}"` : `node ${runtimePath}`;

  const byNativeEvent = hooksByNativeEvent(plugin.hooks, target.id, (event) => CODEX_NATIVE_EVENT[event]);

  const hooksJson = {
    description: plugin.description ?? `Hooknostic-generated hooks for ${plugin.name}`,
    hooks: Object.fromEntries(
      [...byNativeEvent].map(([nativeEvent, reaching]) => {
        const selection =
          !bundled && nativeEvent === "PreToolUse" && rangeWithin(target.version, CODEX_NATIVE_MATCHER_RANGE)
            ? nativeToolSelection(reaching, CODEX_TOOL_VOCABULARY)
            : undefined;
        return [
          nativeEvent,
          [
            {
              ...(selection === undefined ? {} : { matcher: wordListOrAnchoredMatcher(selection) }),
              hooks: [
                {
                  type: "command",
                  command,
                  timeout: codexNativeTimeout(nativeEvent, reaching, options.runtime),
                  ...(options.runtime.onHookError === "block" && CODEX_ON_FAILURE_BLOCK_EVENTS.has(nativeEvent)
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

  const manifest = {
    name: plugin.name,
    ...(plugin.version === undefined ? {} : { version: plugin.version }),
    ...(plugin.description === undefined ? {} : { description: plugin.description }),
    hooks: `./${CODEX_PLUGIN_HOOKS_PATH}`,
  };

  return [
    // Without a manifest the tree is not a plugin: `codex plugin add` cannot
    // discover it, and the ${PLUGIN_ROOT} the hook command needs only resolves
    // inside an installed one. A projected target replaces this with a fuller
    // manifest that also carries the package's skills and MCP servers.
    ...(bundled
      ? [
          {
            path: CODEX_PLUGIN_MANIFEST_PATH,
            contents: JSON.stringify(manifest, null, 2) + "\n",
          },
        ]
      : []),
    { path: hooksPath, contents: JSON.stringify(hooksJson, null, 2) + "\n" },
    { path: runtimePath, contents: bundle.code },
  ];
}
