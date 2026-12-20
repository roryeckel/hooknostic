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
  ...companions: (NativeCompanionProfile | undefined)[]
) {
  const native = (entry?.hooks ?? [])
    .filter((hook) => hookAppliesToTarget(hook, target.id))
    .map(({ id, event }) => ({ hookId: id, event }));
  const report: NativeCompanionReport = { native };
  const problems: string[] = [];
  const files = new Set<string>();
  if (native.length) {
    // A single native dispatcher must coexist with every selected route.
    // Combining version lists before checking each one would let an
    // unrelated event fill a gap in another event's coverage.
    const verified = companions.flatMap((profile) => {
      const evidence = profile && packageEvidence(profile.validatedOn, target.version);
      return evidence ? [{ registration: profile.registration, evidence }] : [];
    });
    const runtime = adapter.hookRuntimePath?.("package");
    if (!runtime || !verified.length || verified.length !== companions.length)
      problems.push(`No verified native dispatcher alongside portable hooks over ${target.version}.`);
    else {
      report.nativeEvidence = verified.flatMap((route) => route.evidence);
      for (const route of verified) files.add(route.registration);
      files.add(runtime);
    }
    for (const { hookId, event } of native) {
      if (companions.some((profile) => !profile?.events.includes(event)))
        problems.push(
          `No verified native ${event} dispatcher beside Agent Plugins 1.1.0 handlers for hook "${hookId}".`,
        );
    }
  }
  return { report, problems, files };
}
