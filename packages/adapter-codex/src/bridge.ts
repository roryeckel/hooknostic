import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

import type { AgentPluginSessionBridge } from "@hooknostic/core";

import { CODEX_PLUGIN_HOOKS_PATH, CODEX_PLUGIN_MANIFEST_PATH, CODEX_PLUGIN_RUNTIME_PATH } from "./generate.js";
import { sessionBridgeEvidence } from "./profile.js";
import { wellFormed } from "./well-formed.js";

const scriptPath = /^(?:runtime\/)?[\w.-]+\.mjs$/;
const prefix = "${PLUGIN_ROOT}/";
const packageRoot = "portable";

/** The nested package owns its files and cwd. Only the outer registration
 * is discoverable by Codex (.capture/agent-plugins-boundaries). */
export const sessionBridge: AgentPluginSessionBridge = {
  specVersion: "1.1.0",
  scope:
    "Windows/Linux x64, codex exec, local marketplace, Node on PATH; new root sessions only, packaged SessionStart .mjs scripts at the root or under runtime/. Codex may present large context as a preview with a full-output file.",
  validatedOn: sessionBridgeEvidence,
  packageRoot,
  problems(source, plan, deferredRoots) {
    const problems: string[] = [];
    const paths = new Set(source.files.map((file) => file.path));
    if (source.manifest.extensions) problems.push("plugin.json: unverified manifest extensions with hookBridge.");
    for (const path of paths) {
      if (path === "plugin.json" || path === "hooks.json" || scriptPath.test(path)) continue;
      problems.push(
        `${path}: Codex hookBridge requires a hook-only package of .mjs scripts at the root or under runtime/.`,
      );
    }
    for (const { index, handler } of source.hooks ?? []) {
      const pointer = `hooks.json#/hooks/SessionStart/${index}`;
      if (handler.extensions) problems.push(`${pointer}: unverified handler extensions with hookBridge.`);
      const args = plan.commands[index]!;
      const script = args[0];
      const path = script?.startsWith(prefix) ? script.slice(prefix.length) : "";
      if (!scriptPath.test(path) || (!paths.has(path) && !deferredRoots.some((root) => path.startsWith(`${root}/`))))
        problems.push(`${pointer}: expected a packaged \${PLUGIN_ROOT}/…mjs script as the first argument.`);
      if (args.some((arg) => arg.includes("\0") || wellFormed(arg) !== arg))
        problems.push(`${pointer}: Node arguments must be Unicode strings without NUL.`);
    }
    return problems;
  },
  entry(plan) {
    const shipped = fileURLToPath(new URL("./shims/codex-bridge.mjs", import.meta.url));
    const shim = existsSync(shipped) ? shipped : fileURLToPath(new URL("./bridge-shim.ts", import.meta.url));
    return `import { runSessionBridge } from ${JSON.stringify(shim.replaceAll("\\", "/"))};
await runSessionBridge(${JSON.stringify(plan)}, ${JSON.stringify(packageRoot)});`;
  },
  compile(manifest, timeout, bundle) {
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
    const command = `node "\${PLUGIN_ROOT}/${CODEX_PLUGIN_RUNTIME_PATH}"`;
    const hooks = { SessionStart: [{ hooks: [{ type: "command", command, timeout }] }] };
    return [
      { path: CODEX_PLUGIN_MANIFEST_PATH, contents: JSON.stringify(native, null, 2) + "\n" },
      { path: CODEX_PLUGIN_HOOKS_PATH, contents: JSON.stringify({ hooks }, null, 2) + "\n" },
      { path: CODEX_PLUGIN_RUNTIME_PATH, contents: bundle.code },
    ];
  },
};
