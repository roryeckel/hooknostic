import type { DirectAgentPluginProfile } from "@hooknostic/core";

import { portableHookEvidence } from "./profile.js";

// .capture/agent-plugins-copilot. This says nothing about native hook files
// alongside a portable one, or Copilot's interpretation of extension data.
export const directAgentPlugin: DirectAgentPluginProfile = {
  specVersion: "1.1.0",
  scope:
    "Windows/Linux x64, headless -p, --plugin-dir or local/git marketplace, Node on PATH; root sessions and text prompts only",
  validatedOn: portableHookEvidence,
  events: ["SessionStart", "UserPromptSubmit"],
  problems(source) {
    const problems: string[] = [];
    if (!source.hooks?.length) problems.push("This route requires at least one hook.");
    if (source.manifest.extensions) problems.push("plugin.json: unverified manifest extensions.");
    const paths = new Set(source.files.map((file) => file.path));
    for (const path of paths) {
      if (path === "plugin.json" || path === "hooks.json" || /^(?:runtime\/)?[\w.-]+\.mjs$/.test(path)) continue;
      problems.push(
        `${path}: direct delivery is verified only for hook packages with Node modules at the root or under runtime/.`,
      );
    }
    for (const { event, index, handler } of source.hooks ?? []) {
      const pointer = `hooks.json#/hooks/${event}/${index}`;
      if (handler.extensions) problems.push(`${pointer}: unverified handler extensions.`);
      const [script, ...args] = handler.args ?? [];
      const prefix = "${PLUGIN_ROOT}/";
      if (
        handler.command !== "node" ||
        !script?.startsWith(prefix) ||
        !paths.has(script.slice(prefix.length)) ||
        !script.endsWith(".mjs") ||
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
