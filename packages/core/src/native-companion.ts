import { hookAppliesToTarget } from "@hooknostic/sdk";

import type { DirectAgentPluginProfile, HarnessAdapter, NativeCompanionProfile, TargetSpec } from "./adapter.js";
import type { PluginIR } from "./ir.js";
import { packageEvidence } from "./standard.js";

export interface NativeCompanionReport {
  native: { hookId: string; event: PluginIR["hooks"][number]["event"] }[];
  nativeEvidence?: DirectAgentPluginProfile["validatedOn"];
}

/** The native chain stays intact. Qualifying the package alone cannot
 * qualify the combination, even for an otherwise supported native hook. */
export function nativeCompanion(
  entry: PluginIR | undefined,
  adapter: HarnessAdapter,
  target: TargetSpec,
  companion: NativeCompanionProfile | undefined,
) {
  const native = (entry?.hooks ?? [])
    .filter((hook) => hookAppliesToTarget(hook, target.id))
    .map(({ id, event }) => ({ hookId: id, event }));
  const report: NativeCompanionReport = { native };
  const problems: string[] = [];
  const files = new Set<string>();
  if (native.length) {
    const evidence = companion && packageEvidence(companion.validatedOn, target.version);
    const runtime = adapter.hookRuntimePath?.("package");
    if (!evidence || !runtime)
      problems.push(`No verified native dispatcher alongside portable hooks over ${target.version}.`);
    else {
      report.nativeEvidence = evidence;
      files.add(companion.registration);
      files.add(runtime);
    }
    for (const { hookId, event } of native) {
      if (!companion?.events.includes(event))
        problems.push(
          `No verified native ${event} dispatcher beside Agent Plugins 1.1.0 handlers for hook "${hookId}".`,
        );
    }
  }
  return { report, problems, files };
}
