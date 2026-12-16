// How real adapters' profiles resolve a target range (ADR-0043, amendment of
// 2026-12-15). Every version here is read from the adapters' profiles and
// metadata (ADR-0008); `-beta.1` and `-0` are the only literals, and they are
// SemVer spellings, not harness facts.
import semver from "semver";
import { describe, expect, it } from "vitest";

import {
  CODEX_LEGACY_RANGE,
  CODEX_MODEL_0175_RANGE,
  CODEX_MODEL_REQUEST_NO_TOOL_CWD_RANGE,
  CODEX_MODEL_REQUEST_RANGE,
  CODEX_TOOL_CWD_RANGE,
  codexCapabilityProfiles,
  codexHarness,
} from "@hooknostic/adapter-codex";
import { piCapabilityProfiles } from "@hooknostic/adapter-pi";
import { type CapabilityResolutionResult, type HarnessAdapter, resolveTargetAdapter } from "@hooknostic/core";
import { isModelField } from "@hooknostic/sdk";

import { defaultAdapterRegistry } from "../src/registry.js";

const registry = defaultAdapterRegistry();

const resolve = (adapter: HarnessAdapter, version: string): CapabilityResolutionResult =>
  adapter.capabilities({ id: adapter.id, version, delivery: "project", output: "." });
const used = (adapter: HarnessAdapter, version: string) =>
  resolve(adapter, version).profilesUsed.map((profile) => profile.range);
const modelFields = (result: CapabilityResolutionResult) => Object.keys(result.fields ?? {}).filter(isModelField);

/** Each family an adapter resolves to, as its own adapter, with its recommended range. */
function families(adapter: HarnessAdapter): { label: string; adapter: HarnessAdapter; recommended: string }[] {
  const harnesses = adapter.harnessFamilies ?? [adapter.harness];
  return harnesses.map((harness) => ({
    label: `${adapter.id} ${harness.displayName}`,
    adapter:
      resolveTargetAdapter(adapter, {
        id: adapter.id,
        version: harness.recommendedRange,
        delivery: "project",
        output: ".",
      }).adapter ?? adapter,
    recommended: harness.recommendedRange,
  }));
}
const allFamilies = Object.values(registry).flatMap(families);

/** A range as node-semver spells its comparators: `>=1.4 <2` is `>=1.4.0 <2.0.0-0`. */
const comparatorSpelling = (range: string) =>
  new semver.Range(range).set.map((set) => set.map((comparator) => comparator.value).join(" ")).join(" || ");

const release = (version: semver.SemVer) => new semver.SemVer(`${version.major}.${version.minor}.${version.patch}`);
const nextPatch = (version: semver.SemVer) => `${version.major}.${version.minor}.${version.patch + 1}`;
/** The stable build each comparator of `ranges` names, ascending. */
function boundsOf(ranges: readonly string[]): semver.SemVer[] {
  const versions = new Set(
    ranges.flatMap((range) =>
      new semver.Range(range).set.flatMap((set) =>
        set.flatMap((comparator) => (comparator.value === "" ? [] : [release(comparator.semver).version])),
      ),
    ),
  );
  return [...versions].map((version) => new semver.SemVer(version)).sort(semver.compare);
}
/** The singleton builds of a range written as `>=v <=v || ...`. */
const singletons = (range: string) =>
  new semver.Range(range).set.map((set) => set.find((comparator) => comparator.operator === ">=")!.semver.version);
const ceilingOf = (range: string) =>
  release(new semver.Range(range).set.at(-1)!.find((comparator) => comparator.operator === "<")!.semver).version;

describe("every adapter's recommended range", () => {
  it.each(allFamilies.map((family) => [family.label, family] as const))(
    "%s resolves as before, and alike in node-semver's comparator spelling",
    (_label, { adapter, recommended }) => {
      // `<3` is `<3.0.0-0` to node-semver; across split profiles that spelling
      // used to fail with HN203, or select no OpenCode family.
      const registered = registry[adapter.id]!;
      const plain = resolve(registered, recommended);
      expect(plain.diagnostics).toEqual([]);
      const spelled = comparatorSpelling(recommended);
      expect(spelled).not.toBe(recommended);
      expect(resolve(registered, spelled)).toEqual(plain);
      expect(
        resolveTargetAdapter(registered, { id: adapter.id, version: spelled, delivery: "project", output: "." }).adapter
          ?.harness,
      ).toEqual(adapter.harness);
    },
  );
});

describe("an invalid range", () => {
  // The HN203 advice once named one fixed range, ">=2.1 <3": outside every
  // adapter's data but OpenCode 2.x's, and below Claude Code's floor. Every
  // range the advice quotes must resolve on the adapter that gave it.
  it.each(allFamilies.map((family) => [family.label, family] as const))(
    "%s: HN203 advises only ranges this adapter resolves",
    (_label, { adapter }) => {
      const [diagnostic, ...rest] = resolve(adapter, "not-a-range").diagnostics;
      expect(rest).toEqual([]);
      expect(diagnostic).toMatchObject({ code: "HN203", severity: "error" });
      const advised = [...(diagnostic!.remediation ?? "").matchAll(/"([^"]*)"/g)].map((match) => match[1]!);
      expect(advised.length).toBeGreaterThan(0);
      for (const range of advised) expect(resolve(adapter, range).diagnostics, range).toEqual([]);
    },
  );
});

describe("plain shorthand ranges", () => {
  // node-semver's own answers over stable builds, at every build where the
  // answer can change (each bound and the build after it): a range that names
  // no prerelease is about stable builds, and was resolved this way before.
  function oracle(range: string, profiles: readonly string[]) {
    const universe = ["0.0.0", ...boundsOf([range, ...profiles]).flatMap((v) => [v.version, nextPatch(v)])];
    const admitted = universe.filter((version) => semver.satisfies(version, range));
    return {
      used: profiles.filter((profile) => admitted.some((version) => semver.satisfies(version, profile))),
      covered: admitted.every((version) => profiles.some((profile) => semver.satisfies(version, profile))),
    };
  }

  it.each(allFamilies.map((family) => [family.label, family] as const))(
    "%s: reach and coverage follow the profiles' stable builds, as node-semver intersects them",
    (_label, { adapter }) => {
      const profiles = adapter.supportedHarnessVersions();
      const bounds = boundsOf(profiles);
      const ranges = new Set<string>();
      for (const a of bounds) {
        ranges.add(a.version);
        ranges.add(`^${a.version}`);
        ranges.add(`~${a.version}`);
        ranges.add(`${a.major}.${a.minor}.x`);
        for (const b of bounds.filter((candidate) => semver.gt(candidate, a))) {
          ranges.add(`>=${a.version} <${b.version}`);
          ranges.add(`>=${a.version} <${b.major}.${b.minor + 1}`);
          ranges.add(`>=${a.major}.${a.minor} <${b.major}.${b.minor}`);
          if (b.major > a.major) ranges.add(`>=${a.major} <${b.major}`);
        }
      }
      expect(ranges.size).toBeGreaterThan(bounds.length);
      for (const range of ranges) {
        const result = resolve(adapter, range);
        const expected = oracle(range, profiles);
        const reached = result.profilesUsed.map((profile) => profile.range);
        if (expected.used.length > 0) expect(reached, range).toEqual(expected.used);
        expect(result.diagnostics.length === 0, range).toBe(expected.used.length > 0 && expected.covered);
        // What the resolver did before: node-semver's intersects, which agrees
        // on every such range.
        if (result.diagnostics.length === 0)
          expect(reached, range).toEqual(profiles.filter((profile) => semver.intersects(profile, range)));
      }
    },
  );
});

describe("Codex, across its split profiles", () => {
  const codex = registry.codex!;
  const toolCwdBuilds = singletons(CODEX_TOOL_CWD_RANGE);
  const [firstToolCwd] = toolCwdBuilds as [string];
  // The newest captured build of the profile without tool.cwd below the first
  // build with it: what a user who validated on it would start a range at.
  const captured = codexCapabilityProfiles
    .find((profile) => profile.range === CODEX_MODEL_REQUEST_NO_TOOL_CWD_RANGE)!
    .source.validatedOn.filter((record) => record.method === "captured" && semver.lt(record.version, firstToolCwd))
    .map((record) => record.version)
    .sort(semver.compare)
    .at(-1)!;
  // The recommended range's upper bound as written (`<1`), and the build it stops before.
  const upper = codexHarness.recommendedRange.split(" ").find((part) => part.startsWith("<"))!;
  const ceiling = ceilingOf(codexHarness.recommendedRange);

  it("resolves a range ending in a `<X.Y.Z-0` bound as the plain form", () => {
    const after = new semver.SemVer(firstToolCwd);
    const next = `${after.major}.${after.minor + 1}`;
    expect(resolve(codex, `>=${captured} <${next}.0-0`).diagnostics).toEqual([]);
    expect(resolve(codex, `>=${captured} <${next}.0-0`)).toEqual(resolve(codex, `>=${captured} <${next}`));
    expect(resolve(codex, `>=${captured} <${ceiling}-0`).diagnostics).toEqual([]);
    expect(resolve(codex, `>=${captured} <${ceiling}-0`)).toEqual(resolve(codex, `>=${captured} ${upper}`));
  });

  it("covers a range admitting a prerelease where the profiles do, without rating the model", () => {
    for (const range of [`>=${captured}-beta.1 ${upper}`, `${codexHarness.recommendedRange} || ${captured}-beta.1`]) {
      const result = resolve(codex, range);
      expect(result.diagnostics, range).toEqual([]);
      expect(modelFields(result), range).toEqual([]);
    }
    // The model fields resolve on the same range without the prerelease.
    expect(modelFields(resolve(codex, `>=${firstToolCwd} <=${firstToolCwd}`))).not.toEqual([]);
  });

  it("resolves a range holding one tool.cwd build as that build", () => {
    for (const build of toolCwdBuilds) {
      const range = `>=${build} <${nextPatch(new semver.SemVer(build))}`;
      expect(resolve(codex, range), range).toEqual(resolve(codex, build));
      expect(used(codex, range), range).toEqual([CODEX_TOOL_CWD_RANGE]);
      expect(resolve(codex, range).fields?.["tool.before.tool.cwd"]?.level, range).toBe("exact");
    }
    const range = `>=${firstToolCwd} <${nextPatch(new semver.SemVer(firstToolCwd))}`;
    expect(semver.satisfies(firstToolCwd, CODEX_MODEL_0175_RANGE)).toBe(true);
    expect(resolve(codex, range).fields?.["session.start.model.id"]?.level).toBe("exact");
  });

  it("resolves a prerelease of the first model-request build by the legacy profile", () => {
    const first = semver.minVersion(CODEX_MODEL_REQUEST_RANGE)!.version;
    expect(semver.satisfies(first, CODEX_LEGACY_RANGE)).toBe(false);
    const target = `${first}-beta.1`;
    const result = resolve(codex, target);
    expect(result.diagnostics).toEqual([]);
    expect(used(codex, target)).toEqual([CODEX_LEGACY_RANGE]);
    expect(result.matrix).toEqual(codexCapabilityProfiles.find((p) => p.range === CODEX_LEGACY_RANGE)!.matrix);
    expect(modelFields(result)).toEqual([]);
    // Its release takes the later profile, as it always did.
    expect(used(codex, first)).toEqual([CODEX_MODEL_REQUEST_NO_TOOL_CWD_RANGE]);
  });
});

describe("a prerelease of the build a profile starts at", () => {
  it.each(allFamilies.map((family) => [family.label, family] as const))(
    "%s: never takes that profile's ratings",
    (_label, { adapter }) => {
      const profiles = adapter.supportedHarnessVersions();
      const floor = semver.minVersion(profiles.join(" || "))!.version;
      for (const profile of profiles) {
        const first = semver.minVersion(profile)!.version;
        const target = `${first}-beta.1`;
        const result = resolve(adapter, target);
        expect(
          result.profilesUsed.map((p) => p.range),
          target,
        ).not.toContain(profile);
        // Before the adapter's first build no profile ends, so it is outside
        // the data; elsewhere the profile that ends there takes it.
        if (first === floor) expect(result.diagnostics[0]?.code, target).toBe("HN203");
        else expect(result.diagnostics, target).toEqual([]);
      }
    },
  );

  it("takes pi's 0.x profile for a prerelease of its first 1.x build", () => {
    const [legacy, current] = [...piCapabilityProfiles].sort((a, b) =>
      semver.compare(semver.minVersion(a.range)!, semver.minVersion(b.range)!),
    ) as [(typeof piCapabilityProfiles)[number], (typeof piCapabilityProfiles)[number]];
    const target = `${semver.minVersion(current.range)!.version}-beta.1`;
    expect(used(registry.pi!, target)).toEqual([legacy.range]);
    expect(modelFields(resolve(registry.pi!, target))).toEqual([]);
  });
});
