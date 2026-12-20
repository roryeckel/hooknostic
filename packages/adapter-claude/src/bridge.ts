import type { AgentPluginSessionBridge } from "@hooknostic/core";
import { nodeBridgeCompanion, nodeBridgeEntry, nodeBridgeProblems } from "@hooknostic/core";

import { claudeHookRuntimePath } from "./generate.js";
import {
  promptBridgeControls,
  sessionBridgeEvidence,
  sessionCompanionEvidence,
  stopBridgeEvidence,
  stopCompanionEvidence,
  toolBridgeControls,
} from "./profile.js";

const packageRoot = "portable";
const paths = {
  manifest: ".claude-plugin/plugin.json",
  registration: "hooks/hooks.json",
  runtime: claudeHookRuntimePath(),
};
const toolScope = "In claude -p with two uniquely named local marketplace plugins (Windows/Linux x64),";
const toolIdLimit = "A parent and child also shared a tool_use_id in one session.";

/** The outer plugin owns the native registration. Nothing in the inner
 * package is registered a second time (.capture/agent-plugins-boundaries). */
export const sessionBridge: AgentPluginSessionBridge = {
  specVersion: "1.1.0",
  requiresUniquePluginName: true,
  scope:
    "Windows/Linux x64, claude -p, user-scope local marketplace, Node on PATH; packaged .mjs scripts at the root or under runtime/. The installer must keep the plugin name unique across all enabled plugins, including other marketplaces. A same-name plugin can suppress these hooks.",
  counterexamples: {
    UserPromptSubmit: {
      rationale:
        "With two uniquely named local marketplace plugins (Windows/Linux x64, claude -p), a fast denial interrupted the sibling prompt hook. Independent bridges cannot guarantee invocation of later commands (§7.3.3).",
      validatedOn: promptBridgeControls,
    },
    PreToolUse: {
      rationale: `${toolScope} both saw only the original Read path, so neither could check a sibling's rewrite before execution (§7.3.6). ${toolIdLimit}`,
      validatedOn: toolBridgeControls,
    },
    PostToolUse: {
      rationale: `${toolScope} both saw only the original Read text, while the model received a sibling's replacement (§7.3.7). ${toolIdLimit}`,
      validatedOn: toolBridgeControls,
    },
  },
  events: {
    SessionStart: {
      scope:
        "SessionStart runs on startup and --fork-session, not on same-session resume or delegation. Claude may show a preview with a path to the full context.",
      validatedOn: sessionBridgeEvidence,
      nativeCompanion: {
        events: ["session.start", "prompt.before", "turn.stop"],
        registration: paths.registration,
        validatedOn: sessionCompanionEvidence,
      },
    },
    Stop: {
      scope:
        "Stop runs on normal root responses, including continuations. Translated commands can request one follow-up per chain across plugins. This limit does not apply to native turn.stop hooks. Claude may present large reasons as a preview with a path to the full text.",
      validatedOn: stopBridgeEvidence,
      nativeCompanion: {
        events: ["session.start", "prompt.before", "turn.stop"],
        registration: paths.registration,
        validatedOn: stopCompanionEvidence,
      },
    },
  },
  packageRoot,
  problems(source, deferredRoots) {
    const problems = nodeBridgeProblems("Claude Code", source, deferredRoots);
    // Same native requirement as the 1.0 projector (.capture/claude-plugin-author).
    if (source.manifest.author && !source.manifest.author.name)
      problems.push("plugin.json#/author: Claude requires author.name to be a non-empty string.");
    return problems;
  },
  entry(plans) {
    return nodeBridgeEntry(import.meta.url, "claude", plans, packageRoot);
  },
  compile(manifest, deadlines, bundle, compiled) {
    const { name, version, description, author, homepage, repository, license, keywords } = manifest;
    const native = { name, version, description, author, homepage, repository, license, keywords };
    const nativeHooks = compiled && nodeBridgeCompanion(compiled, paths);
    const path = nativeHooks ? "runtime/bridge.mjs" : paths.runtime;
    const document = nativeHooks?.document ?? { hooks: {} };
    for (const [event, timeout] of Object.entries(deadlines)) {
      const groups = (document.hooks[event] ??= [{ hooks: [] }]);
      groups[0]!.hooks.push({ type: "command", command: "node", args: [`\${CLAUDE_PLUGIN_ROOT}/${path}`], timeout });
    }
    return [
      { path: paths.manifest, contents: JSON.stringify(native, null, 2) + "\n" },
      { path: paths.registration, contents: JSON.stringify(document, null, 2) + "\n" },
      ...(nativeHooks ? [nativeHooks.runtime] : []),
      { path, contents: bundle.code },
    ];
  },
};
