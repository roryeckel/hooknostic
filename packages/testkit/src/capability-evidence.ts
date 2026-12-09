import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";

import { expect } from "vitest";

import type { CapabilityEntry, CapabilityProfile, HarnessAdapter } from "@hooknostic/core";
import { rangeCoversVersion } from "@hooknostic/core";

import { type ScenarioDefinition, SCENARIOS } from "./scenarios.js";

export interface CapabilityEvidenceOptions {
  /** The adapter's fixture directory, as the contract suite takes it. */
  fixturesDir: string;
  /**
   * What evidence artifact paths are relative to. By default, the nearest
   * ancestor of `fixturesDir` in which the artifact exists: the repository
   * root for this repository's adapters.
   */
  repositoryRoot?: string;
  /** The scenario registry to resolve against. Defaults to the shipped one. */
  scenarios?: readonly ScenarioDefinition[];
}

/** Every profile the adapter declares, once each: not only the one a range resolves. */
function declaredProfiles(adapter: Pick<HarnessAdapter, "id" | "supportedHarnessVersions" | "capabilities">) {
  const profiles = new Map<string, CapabilityProfile>();
  for (const range of adapter.supportedHarnessVersions()) {
    const resolved = adapter.capabilities({ id: adapter.id, version: range, delivery: "project", output: "." });
    for (const profile of resolved.profilesUsed) profiles.set(profile.range, profile);
  }
  return [...profiles.values()];
}

function artifactExists(artifact: string, options: CapabilityEvidenceOptions): boolean {
  if (options.repositoryRoot !== undefined) return existsSync(resolve(options.repositoryRoot, artifact));
  for (let directory = resolve(options.fixturesDir); ; directory = dirname(directory)) {
    if (existsSync(resolve(directory, artifact))) return true;
    if (dirname(directory) === directory) return false;
  }
}

/**
 * ADR-0043 (proposed): a rating's `evidence` references must resolve. A record
 * reference names one of the same profile's `validatedOn` records, by artifact
 * and version; the version must be inside the profile's range, and the
 * artifact must exist. A scenario reference names a registry scenario that
 * covers the cell and is not declared inconclusive for this harness; fields
 * are covered by no scenario, so they take records only.
 *
 * Whether the drive behind a scenario actually asserts the cell is beyond what
 * the registry says; `scripts/audit-capability-evidence.mjs` reports that.
 */
export function assertCapabilityEvidence(
  adapter: Pick<HarnessAdapter, "id" | "supportedHarnessVersions" | "capabilities">,
  options: CapabilityEvidenceOptions,
): void {
  const scenarios = options.scenarios ?? SCENARIOS;
  for (const profile of declaredProfiles(adapter)) {
    const rated: [string, CapabilityEntry, "capability" | "field"][] = [
      ...Object.entries(profile.matrix).map(([id, entry]) => [id, entry, "capability"] as const),
      ...Object.entries(profile.fields ?? {}).map(([id, entry]) => [id, entry, "field"] as const),
    ].filter((row): row is [string, CapabilityEntry, "capability" | "field"] => row[1] !== undefined);
    for (const [id, entry, kind] of rated) {
      for (const reference of entry.evidence ?? []) {
        const label = `${profile.range} ${id} evidence ${JSON.stringify(reference)}`;
        if ("scenario" in reference) {
          expect(kind, `${label}: scenarios cover capability cells, not fields`).toBe("capability");
          const scenario = scenarios.find((candidate) => candidate.id === reference.scenario);
          expect(scenario, `${label}: no such scenario`).toBeDefined();
          expect(scenario!.covers, `${label}: the scenario does not cover the cell`).toContain(id);
          expect(
            scenario!.inconclusiveByHarness?.[adapter.id],
            `${label}: the scenario is declared inconclusive for ${adapter.id}`,
          ).toBeUndefined();
          continue;
        }
        const record = profile.source.validatedOn.find(
          (candidate) => candidate.artifact === reference.artifact && candidate.version === reference.version,
        );
        expect(record, `${label}: no validatedOn record of this profile has that artifact and version`).toBeDefined();
        expect(rangeCoversVersion(profile.range, reference.version), `${label}: outside ${profile.range}`).toBe(true);
        expect(artifactExists(reference.artifact, options), `${label}: the artifact does not exist`).toBe(true);
      }
    }
  }
}
