import type { AgentPluginSessionBridge } from "@hooknostic/core";
import { nodeBridgeEntry, nodeBridgeProblems } from "@hooknostic/core";

import { claudeHookRuntimePath } from "./generate.js";
import { promptBridgeControls, sessionBridgeEvidence, stopBridgeEvidence } from "./profile.js";

const packageRoot = "portable";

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
  },
  events: {
    SessionStart: {
      scope:
        "SessionStart runs on startup and --fork-session, not on same-session resume or delegation. Claude may show a preview with a path to the full context.",
      validatedOn: sessionBridgeEvidence,
    },
    Stop: {
      scope:
        "Stop runs on normal root responses, including continuations. Translated commands can request one follow-up per chain across plugins. Claude may present large reasons as a preview with a path to the full text.",
      validatedOn: stopBridgeEvidence,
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
    if (compiled) throw new Error("Unverified native Claude dispatcher alongside hookBridge.");
    const { name, version, description, author, homepage, repository, license, keywords } = manifest;
    const native = { name, version, description, author, homepage, repository, license, keywords };
    const path = claudeHookRuntimePath();
    const hooks = Object.fromEntries(
      Object.entries(deadlines).map(([event, timeout]) => [
        event,
        [{ hooks: [{ type: "command", command: "node", args: [`\${CLAUDE_PLUGIN_ROOT}/${path}`], timeout }] }],
      ]),
    );
    return [
      { path: ".claude-plugin/plugin.json", contents: JSON.stringify(native, null, 2) + "\n" },
      { path: "hooks/hooks.json", contents: JSON.stringify({ hooks }, null, 2) + "\n" },
      { path, contents: bundle.code },
    ];
  },
};
