import { contentsText } from "@hooknostic/agent-plugin";
import type { AgentPluginSessionBridge, GeneratedArtifact } from "@hooknostic/core";
import { nodeBridgeEntry, nodeBridgeProblems } from "@hooknostic/core";

import { CODEX_PLUGIN_HOOKS_PATH, CODEX_PLUGIN_MANIFEST_PATH, CODEX_PLUGIN_RUNTIME_PATH } from "./generate.js";
import {
  promptBridgeControls,
  sessionBridgeEvidence,
  sessionCompanionEvidence,
  stopBridgeEvidence,
  stopCompanionEvidence,
  toolBridgeControls,
} from "./profile.js";

const packageRoot = "portable";
const companionPath = "hooknostic/bridge.mjs";
const controlScope = "In codex exec with two local marketplace plugins (Windows/Linux x64),";
const toolIdLimit = "Codex also reused tool_use_id within a session.";

// Only the adapter's own generated document can reach this merge. Keep the
// native dispatcher's deadlines and failure policy, including prompt guards.
function companion(files: readonly GeneratedArtifact[]) {
  const runtime = files.find((file) => file.path === CODEX_PLUGIN_RUNTIME_PATH);
  const registration = files.find((file) => file.path === CODEX_PLUGIN_HOOKS_PATH);
  if (
    !runtime ||
    !registration ||
    files.length !== 3 ||
    !files.some((file) => file.path === CODEX_PLUGIN_MANIFEST_PATH)
  )
    throw new Error("Expected the compiled native Codex plugin beside hookBridge.");
  const document = JSON.parse(contentsText(registration.contents)) as {
    hooks: Record<string, { hooks: unknown[] }[]>;
  };
  return { runtime, document };
}

/** The nested package owns its files and cwd. Only the outer registration
 * is discoverable by Codex (.capture/agent-plugins-boundaries). */
export const sessionBridge: AgentPluginSessionBridge = {
  specVersion: "1.1.0",
  scope:
    "Windows/Linux x64, codex exec, local marketplace, Node on PATH; packaged .mjs scripts at the root or under runtime/. Codex may present large output as a preview with a full-output file.",
  counterexamples: {
    UserPromptSubmit: {
      rationale: `${controlScope} context from a denied prompt reached the model on resume (§7.3.5).`,
      validatedOn: promptBridgeControls,
    },
    PreToolUse: {
      rationale: `${controlScope} both saw only the original command, so neither could check a sibling's rewrite before execution (§7.3.6). ${toolIdLimit}`,
      validatedOn: toolBridgeControls,
    },
    PostToolUse: {
      rationale: `${controlScope} view_image returned a missing-file error to the model without running either post hook (§7.3.7). ${toolIdLimit}`,
      validatedOn: toolBridgeControls,
    },
  },
  events: {
    SessionStart: {
      scope: "SessionStart runs for new root sessions only.",
      validatedOn: sessionBridgeEvidence,
      nativeCompanion: {
        events: ["session.start", "prompt.before"],
        registration: CODEX_PLUGIN_HOOKS_PATH,
        validatedOn: sessionCompanionEvidence,
      },
    },
    Stop: {
      scope:
        "Stop runs on normal root responses, including continuations. Translated commands can request one follow-up per chain across plugins.",
      validatedOn: stopBridgeEvidence,
      nativeCompanion: {
        events: ["session.start", "prompt.before"],
        registration: CODEX_PLUGIN_HOOKS_PATH,
        validatedOn: stopCompanionEvidence,
      },
    },
  },
  packageRoot,
  problems(source, deferredRoots) {
    return nodeBridgeProblems("Codex", source, deferredRoots);
  },
  entry(plan) {
    return nodeBridgeEntry(import.meta.url, "codex", plan, packageRoot);
  },
  compile(manifest, deadlines, bundle, compiled) {
    // As in the native 1.0 projector. Keep the entire 1.1 manifest available
    // to the scripts, including URLs with no established native equivalent.
    const native = {
      name: manifest.name,
      version: manifest.version,
      description: manifest.description,
      author: manifest.author,
      homepage: manifest.homepage,
      repository: manifest.repository,
      license: manifest.license,
      keywords: manifest.keywords,
      hooks: `./${CODEX_PLUGIN_HOOKS_PATH}`,
      ...(manifest.displayName === undefined ? {} : { interface: { displayName: manifest.displayName } }),
    };
    const nativeHooks = compiled && companion(compiled);
    const path = nativeHooks ? companionPath : CODEX_PLUGIN_RUNTIME_PATH;
    const command = `node "\${PLUGIN_ROOT}/${path}"`;
    const document = nativeHooks?.document ?? { hooks: {} };
    for (const [event, timeout] of Object.entries(deadlines)) {
      const groups = (document.hooks[event] ??= [{ hooks: [] }]);
      groups[0]!.hooks.push({ type: "command", command, timeout });
    }
    return [
      { path: CODEX_PLUGIN_MANIFEST_PATH, contents: JSON.stringify(native, null, 2) + "\n" },
      { path: CODEX_PLUGIN_HOOKS_PATH, contents: JSON.stringify(document, null, 2) + "\n" },
      ...(nativeHooks ? [nativeHooks.runtime] : []),
      { path, contents: bundle.code },
    ];
  },
};
