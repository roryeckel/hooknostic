import type { DirectAgentPluginProfile } from "@hooknostic/core";

import { copilotHooksPath } from "./generate.js";
import {
  generatedToolEvidence,
  mixedHookEvidence,
  mixedStopEvidence,
  nativePairEvidence,
  nativeStopEvidence,
  portableHookEvidence,
} from "./profile.js";

const scriptPath = /^(?:runtime\/)?[\w.-]+\.mjs$/;

// .capture/agent-plugins-copilot. Only compiler-owned native entries can
// accompany the portable commands. An authored overlay has no such proof.
export const directAgentPlugin: DirectAgentPluginProfile = {
  specVersion: "1.1.0",
  scope:
    "Windows/Linux x64, headless -p, --plugin-dir or local/git marketplace, Node on PATH. " +
    "Use distinct plugin.json names across --plugin-dir arguments: only the first directory for each name loads. " +
    "Hook-only packages with packaged Node scripts; root sessions and text prompts, Stop after normal root responses only. " +
    "In a mixed package, use native prompt.before only without portable Stop. " +
    "UserPromptSubmit also runs on internal task delegation. Its input is indistinguishable from an external submission of the same text. A guard can block either. " +
    "Native prompt hooks can also receive and block another plugin's Stop reason",
  validatedOn: portableHookEvidence,
  events: ["SessionStart", "UserPromptSubmit", "Stop"],
  generatedOnly: {
    events: ["PreToolUse", "PostToolUse"],
    capabilities: ["tool.before.observe", "tool.before.block", "tool.after.observe", "tool.after.context.add"],
    fields: ["tool.before.tool.profile", "tool.after.tool.profile"],
    scope:
      "PreToolUse and PostToolUse: checkAgainst covers only generated groups independent of correlation.toolCallId. Copilot can reuse tool_use_id across pending root and child calls in one session.",
    validatedOn: generatedToolEvidence,
  },
  nativeCompanions: [
    {
      portableEvents: ["SessionStart", "UserPromptSubmit"],
      events: ["session.start", "prompt.before"],
      registration: copilotHooksPath("package"),
      validatedOn: mixedHookEvidence,
    },
    {
      portableEvents: ["SessionStart", "UserPromptSubmit"],
      events: ["session.start", "turn.stop"],
      requiresNative: ["turn.stop"],
      registration: copilotHooksPath("package"),
      validatedOn: nativeStopEvidence,
    },
    {
      portableEvents: ["SessionStart", "UserPromptSubmit"],
      events: ["session.start", "prompt.before", "turn.stop"],
      requiresNative: ["prompt.before", "turn.stop"],
      registration: copilotHooksPath("package"),
      validatedOn: nativePairEvidence,
      scope:
        "Native prompt.before can block the same plugin's preventStop() follow-up. Its instruction looks like a user submission",
    },
    {
      portableEvents: ["SessionStart", "UserPromptSubmit", "Stop"],
      requires: "Stop",
      events: ["session.start", "turn.stop"],
      registration: copilotHooksPath("package"),
      validatedOn: mixedStopEvidence,
      conflicts: {
        "prompt.before":
          "Copilot sends continuation reasons through native prompt hooks again. To keep a prompt hook with Stop, use a standard export with checkAgainst.",
      },
    },
  ],
  problems(source, { nativeFiles, deferredRoots }) {
    const problems: string[] = [];
    if (!source.hooks?.length) problems.push("This route requires at least one hook.");
    if (source.manifest.extensions) problems.push("plugin.json: unverified manifest extensions.");
    const paths = new Set(source.files.map((file) => file.path).filter((path) => !nativeFiles?.has(path)));
    for (const path of paths) {
      if (path === "plugin.json" || path === "hooks.json" || scriptPath.test(path)) continue;
      problems.push(
        `${path}: direct delivery is verified only for hook packages with Node modules at the root or under runtime/.`,
      );
    }
    for (const { event, index, handler } of source.hooks ?? []) {
      const pointer = `hooks.json#/hooks/${event}/${index}`;
      if (handler.extensions) problems.push(`${pointer}: unverified handler extensions.`);
      const [script, ...args] = handler.args ?? [];
      const prefix = "${PLUGIN_ROOT}/";
      const path = script?.startsWith(prefix) ? script.slice(prefix.length) : "";
      if (
        handler.command !== "node" ||
        !scriptPath.test(path) ||
        nativeFiles?.has(path) ||
        (!paths.has(path) && !deferredRoots?.some((root) => path.startsWith(`${root}/`))) ||
        args.length > 1 ||
        (args.length === 1 && args[0] !== event && args[0] !== "${PLUGIN_DATA}")
      ) {
        problems.push(
          `${pointer}: verified commands use node with a packaged \${PLUGIN_ROOT}/…mjs script and at most one event or \${PLUGIN_DATA} argument.`,
        );
      }
    }
    return problems;
  },
};
