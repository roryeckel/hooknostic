import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";

import { expect } from "vitest";

import type { CapabilityEntry, CapabilityProfile, HarnessAdapter } from "@hooknostic/core";
import { rangeCoversVersion } from "@hooknostic/core";
import { type EventFieldId, fieldEvent } from "@hooknostic/sdk";

import { isPlaybackArtifact } from "./playback-records.js";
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
 * ADR-0043: a rating's `evidence` references must resolve.
 *
 * - Record ids are unique within each profile.
 * - A record reference names exactly one record of the same profile by `id`.
 *   That record is not a playback record (`isPlaybackArtifact`, the audit's
 *   rule too: cite the scenario), its artifact exists, and its version is
 *   inside the profile's range.
 * - A scenario reference names a registry scenario that is not declared
 *   inconclusive for this harness. It covers the cell; for an event field,
 *   which no scenario lists, it covers the field's event's observe cell.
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
    const ids = profile.source.validatedOn.flatMap((record) => (record.id === undefined ? [] : [record.id]));
    const repeated = ids.filter((id, index) => ids.indexOf(id) !== index);
    expect(repeated, `${profile.range}: validatedOn record ids must be unique within the profile`).toEqual([]);
    const rated: [string, CapabilityEntry, "capability" | "field"][] = [
      ...Object.entries(profile.matrix).map(([id, entry]) => [id, entry, "capability"] as const),
      ...Object.entries(profile.fields ?? {}).map(([id, entry]) => [id, entry, "field"] as const),
    ].filter((row): row is [string, CapabilityEntry, "capability" | "field"] => row[1] !== undefined);
    for (const [id, entry, kind] of rated) {
      for (const reference of entry.evidence ?? []) {
        const label = `${profile.range} ${id} evidence ${JSON.stringify(reference)}`;
        if ("scenario" in reference) {
          const scenario = scenarios.find((candidate) => candidate.id === reference.scenario);
          expect(scenario, `${label}: no such scenario`).toBeDefined();
          expect(
            scenario!.inconclusiveByHarness?.[adapter.id],
            `${label}: the scenario is declared inconclusive for ${adapter.id}`,
          ).toBeUndefined();
          const cell = kind === "field" ? `${fieldEvent(id as EventFieldId)}.observe` : id;
          expect(
            scenario!.covers,
            kind === "field"
              ? `${label}: the scenario does not cover ${cell}, the field's event`
              : `${label}: the scenario does not cover the cell`,
          ).toContain(cell);
          continue;
        }
        const records = profile.source.validatedOn.filter((candidate) => candidate.id === reference.record);
        expect(records, `${label}: no validatedOn record of this profile has that id`).toHaveLength(1);
        const record = records[0]!;
        expect(record.artifact, `${label}: the record names no artifact`).toBeDefined();
        expect(
          isPlaybackArtifact(record.artifact!),
          `${label}: a playback record is cited by its scenario, not directly (${record.artifact})`,
        ).toBe(false);
        expect(rangeCoversVersion(profile.range, record.version), `${label}: outside ${profile.range}`).toBe(true);
        // A field rated for part of its profile cites a build of that part (ADR-0049).
        const scope = kind === "field" ? (entry as { range?: string }).range : undefined;
        if (scope !== undefined) {
          expect(rangeCoversVersion(scope, record.version), `${label}: outside the rating's range ${scope}`).toBe(true);
        }
        expect(artifactExists(record.artifact!, options), `${label}: the artifact does not exist`).toBe(true);
      }
    }
  }
}
