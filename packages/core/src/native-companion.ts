import { hookAppliesToTarget } from "@hooknostic/sdk";

import type { DirectAgentPluginProfile, HarnessAdapter, NativeCompanionProfile, TargetSpec } from "./adapter.js";
import type { PluginIR } from "./ir.js";
import { packageEvidence } from "./standard.js";

export interface NativeCompanionReport {
  native: { hookId: string; event: PluginIR["hooks"][number]["event"] }[];
  nativeEvidence?: DirectAgentPluginProfile["validatedOn"];
}

export function nativeChain(entry: PluginIR | undefined, target: TargetSpec) {
  return (entry?.hooks ?? [])
    .filter((hook) => hookAppliesToTarget(hook, target.id))
    .map(({ id, event }) => ({ hookId: id, event }));
}

/** The native chain stays intact. Qualifying the package alone cannot
 * qualify the combination, even for an otherwise supported native hook. */
export function nativeCompanion(
  native: NativeCompanionReport["native"],
  adapter: HarnessAdapter,
  target: TargetSpec,
  ...companions: (NativeCompanionProfile | undefined)[]
) {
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
    for (const { hookId, event } of native) {
      const unsupported = companions.find((profile) => profile && !profile.events.includes(event));
      if (!unsupported) continue;
      const conflict = unsupported.conflicts?.[event];
      const message = `No verified native ${event} dispatcher beside Agent Plugins 1.1.0 handlers for hook "${hookId}".`;
      problems.push(conflict ? `${message} ${conflict}` : message);
    }
    if (runtime && !problems.length) {
      report.nativeEvidence = verified.flatMap((route) => route.evidence);
      for (const route of verified) files.add(route.registration);
      files.add(runtime);
    }
  }
  return { report, problems, files };
}
