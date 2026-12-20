import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { type AgentPluginPackageV1_1, contentsText } from "@hooknostic/agent-plugin";

import type { GeneratedArtifact, SessionBridgePlans } from "./adapter.js";

const scriptPath = /^(?:runtime\/)?[\w.-]+\.mjs$/;
const prefix = "${PLUGIN_ROOT}/";

/** The package shape exercised by both marketplace command hosts. This
 * check runs again after materialization, with no deferred roots. */
export function nodeBridgeProblems(client: string, source: AgentPluginPackageV1_1, deferredRoots: readonly string[]) {
  const problems: string[] = [];
  const paths = new Set(source.files.map((file) => file.path));
  if (source.manifest.extensions) problems.push("plugin.json: unverified manifest extensions with hookBridge.");
  for (const path of paths) {
    if (path === "plugin.json" || path === "hooks.json" || scriptPath.test(path)) continue;
    problems.push(
      `${path}: ${client} hookBridge requires a hook-only package of .mjs scripts at the root or under runtime/.`,
    );
  }
  for (const { event, index, handler } of source.hooks ?? []) {
    const pointer = `hooks.json#/hooks/${event}/${index}`;
    if (handler.extensions) problems.push(`${pointer}: unverified handler extensions with hookBridge.`);
    const args = handler.args ?? [];
    const script = args[0];
    const path = script?.startsWith(prefix) ? script.slice(prefix.length) : "";
    if (!scriptPath.test(path) || (!paths.has(path) && !deferredRoots.some((root) => path.startsWith(`${root}/`))))
      problems.push(`${pointer}: expected a packaged \${PLUGIN_ROOT}/…mjs script as the first argument.`);
    // In Unicode mode a valid pair is one code point outside the surrogate range.
    if (args.some((arg) => arg.includes("\0") || /[\ud800-\udfff]/u.test(arg)))
      problems.push(`${pointer}: Node arguments must be Unicode strings without NUL.`);
  }
  return problems;
}

/** Use the adapter's prebundled shim from the CLI or its source in a workspace build. */
export function nodeBridgeEntry(moduleUrl: string, id: string, plans: SessionBridgePlans, packageRoot: string) {
  const shipped = fileURLToPath(new URL(`./shims/${id}-bridge.mjs`, moduleUrl));
  const shim = existsSync(shipped) ? shipped : fileURLToPath(new URL("./bridge-shim.ts", moduleUrl));
  return `import { runSessionBridge } from ${JSON.stringify(shim.replaceAll("\\", "/"))};
await runSessionBridge(${JSON.stringify(plans)}, ${JSON.stringify(packageRoot)});`;
}

/** Both command adapters emit one unfiltered group per session event.
 * Only merge the native compiler's own registration, keeping its dispatcher,
 * timeouts and failure policy. The wrapper supplies the manifest. */
export function nodeBridgeCompanion(
  files: readonly GeneratedArtifact[],
  paths: { manifest: string; registration: string; runtime: string },
) {
  const runtime = files.find((file) => file.path === paths.runtime);
  const registration = files.find((file) => file.path === paths.registration);
  if (!runtime || !registration || files.length !== 3 || !files.some((file) => file.path === paths.manifest))
    throw new Error(`Expected the compiled native plugin (${paths.manifest}) beside hookBridge.`);
  const document = JSON.parse(contentsText(registration.contents)) as {
    hooks: Record<string, { hooks: unknown[] }[]>;
  };
  return { runtime, document };
}
