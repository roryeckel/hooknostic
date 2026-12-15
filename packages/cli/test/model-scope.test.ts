// ADR-0049's ratings are scoped inside the profiles they belong to: every
// target range that built before still builds, a model rating appears only
// where the target is shown to be within its scope, and nothing else a target
// resolves (capability levels, rationales, evidence, other fields, diagnostics)
// depends on the model ratings, for any version.
import semver from "semver";
import { describe, expect, it } from "vitest";

import { CLAUDE_MODEL_FLOOR, claudeCapabilityProfiles, claudeRangeRemediation } from "@hooknostic/adapter-claude";
import { codexCapabilityProfiles } from "@hooknostic/adapter-codex";
import { copilotCapabilityProfiles } from "@hooknostic/adapter-copilot";
import { opencodeCapabilityProfiles, opencodeV2CapabilityProfiles } from "@hooknostic/adapter-opencode";
import { piCapabilityProfiles } from "@hooknostic/adapter-pi";
import type { CapabilityProfile, HarnessAdapter } from "@hooknostic/core";
import { resolveCapabilityMatrix, resolveTargetAdapter } from "@hooknostic/core";
import { isModelField } from "@hooknostic/sdk";

import { defaultAdapterRegistry } from "../src/registry.js";

function adapterFor(id: string, range: string): HarnessAdapter {
  const registered = defaultAdapterRegistry()[id]!;
  return resolveTargetAdapter(registered, { id, version: range, delivery: "package", output: "dist" }).adapter!;
}

const capabilities = (id: string, range: string) =>
  adapterFor(id, range).capabilities({ id, version: range, delivery: "package", output: "dist" });

/** The same profiles without their model ratings. */
function withoutModel(profiles: readonly CapabilityProfile[]): CapabilityProfile[] {
  return profiles.map((profile) => ({
    ...profile,
    fields: Object.fromEntries(Object.entries(profile.fields ?? {}).filter(([id]) => !isModelField(id))),
  }));
}

/**
 * Each profile's range, their union, and around every build a record names and
 * every profile's lower bound: the build itself, its prerelease spellings
 * (`-0`, `-alpha`, `--alpha`, an identifier starting with a hyphen), and ranges
 * opening at those spellings and crossing into the next builds, where a
 * profile meets its neighbour.
 */
function sweepRanges(profiles: readonly CapabilityProfile[]): string[] {
  const lowerBounds = profiles.flatMap((profile) =>
    new semver.Range(profile.range).set.flatMap((set) =>
      set.filter((c) => c.operator === ">=" || c.operator === ">").map((c) => c.semver.version),
    ),
  );
  const versions = [
    ...new Set([
      ...profiles.flatMap((profile) => profile.source.validatedOn.map((record) => record.version)),
      ...lowerBounds,
    ]),
  ];
  return [
    ...new Set([
      ...profiles.map((profile) => profile.range),
      profiles.map((profile) => profile.range).join(" || "),
      ...versions.flatMap((version) => {
        const { major, minor, patch } = new semver.SemVer(version);
        const below = `${major}.${minor}.${Math.max(patch - 1, 0)}`;
        const across = `${major}.${minor}.${patch + 3}`;
        const release = `${major}.${minor}.${patch}`;
        return [
          release,
          ...["-0", "-alpha", "--alpha"].flatMap((spelling) => [
            `${release}${spelling}`,
            `>=${below}${spelling} <${across}`,
            `>=${release}${spelling} <${major}.${minor + 1}.0`,
          ]),
          `>=${below}-beta.1 <${major}.${minor + 1}.0`,
        ];
      }),
    ]),
  ];
}

const FAMILIES: {
  id: string;
  profiles: readonly CapabilityProfile[];
  remediation?: (range: string) => string | undefined;
}[] = [
  { id: "claude", profiles: claudeCapabilityProfiles, remediation: claudeRangeRemediation },
  { id: "codex", profiles: codexCapabilityProfiles },
  { id: "copilot", profiles: copilotCapabilityProfiles },
  { id: "opencode", profiles: opencodeCapabilityProfiles },
  { id: "opencode", profiles: opencodeV2CapabilityProfiles },
  { id: "pi", profiles: piCapabilityProfiles },
];

describe("model ratings scoped within their profiles (ADR-0049)", () => {
  it("keeps building the prerelease targets the profile splits refused, with model unrated", () => {
    for (const [id, range, field] of [
      ["claude", ">=2.1.346-beta.1 <2.2.0", "tool.before.model.id"],
      ["pi", ">=1.9.9-beta.1 <1.11.0", "prompt.before.model.id"],
    ] as const) {
      const resolved = capabilities(id, range);
      expect(resolved.diagnostics, `${id} ${range}`).toEqual([]);
      expect(resolved.matrix, `${id} ${range}`).toBeDefined();
      expect(resolved.fields?.[field], `${id} ${range}`).toBeUndefined();
    }
  });

  const claudeModel = (range: string) =>
    Object.keys(capabilities("claude", range).fields ?? {})
      .filter(isModelField)
      .sort();

  it("leaves model unrated on a target admitting any prerelease, however spelled, and rates the stable floor", () => {
    expect(claudeModel(CLAUDE_MODEL_FLOOR)).toEqual([
      "tool.after.model.id",
      "tool.before.model.id",
      "turn.stop.model.id",
    ]);
    // `--alpha` is a valid SemVer prerelease whose identifier starts with a hyphen.
    for (const prerelease of ["-0", "-alpha", "--alpha"]) {
      expect(claudeModel(`${CLAUDE_MODEL_FLOOR}${prerelease} || ${CLAUDE_MODEL_FLOOR}`), prerelease).toEqual([]);
      expect(claudeModel(`>=${CLAUDE_MODEL_FLOOR}${prerelease} <3`), prerelease).toEqual([]);
    }
    // Conservative: a target naming a prerelease leaves model unrated even
    // where that arm admits no version at all.
    expect(claudeModel(`${CLAUDE_MODEL_FLOOR} || >2.1.345-alpha <2.1.345-alpha.0`)).toEqual([]);
  });

  it("resolves targets opening at a hyphen-led prerelease as before, across adjacent profiles", () => {
    // Regressed by detecting prerelease identifiers that start with a hyphen in
    // target coverage (review of 2887e95c); target coverage is the original path.
    for (const [id, range] of [
      ["copilot", ">=1.0.105--alpha <1.0.108"],
      ["opencode", ">=2.0.28--alpha <2.0.31"],
    ] as const) {
      const resolved = capabilities(id, range);
      expect(resolved.diagnostics, `${id} ${range}`).toEqual([]);
      expect(Object.keys(resolved.fields ?? {}).filter(isModelField), `${id} ${range}`).toEqual([]);
    }
  });

  it("changes no capability, other field or diagnostic for any version or range", () => {
    for (const { id, profiles, remediation } of FAMILIES) {
      const before = withoutModel(profiles);
      const options = remediation ? { rangeRemediation: remediation } : {};
      for (const range of sweepRanges(profiles)) {
        const after = resolveCapabilityMatrix(id, profiles, range, options);
        const was = resolveCapabilityMatrix(id, before, range, options);
        const label = `${id} ${range}`;
        expect(after.matrix, label).toEqual(was.matrix);
        expect(after.diagnostics, label).toEqual(was.diagnostics);
        expect(
          after.profilesUsed.map((profile) => profile.range),
          label,
        ).toEqual(was.profilesUsed.map((profile) => profile.range));
        const others = (fields: typeof after.fields) =>
          Object.fromEntries(Object.entries(fields ?? {}).filter(([field]) => !isModelField(field)));
        expect(others(after.fields), label).toEqual(others(was.fields));
      }
    }
  });
});
