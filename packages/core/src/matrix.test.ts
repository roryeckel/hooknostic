import { describe, expect, it } from "vitest";

import type { CapabilityProfile } from "./adapter.js";
import { modelSourcesOf, resolveCapabilityMatrix } from "./matrix.js";

// Synthetic profiles need a syntactically valid source; provenance is
// meaningless for a fake harness, so one shared stub keeps the noise down.
const SRC: CapabilityProfile["source"] = {
  date: "2026-01-01",
  validatedOn: [{ version: "1.0.0", date: "2026-01-01", method: "doc-derived", what: "synthetic" }],
};

const older: CapabilityProfile = {
  range: ">=1.0 <1.5",
  source: SRC,
  matrix: {
    "tool.before.observe": { level: "exact" },
    "tool.before.block": { level: "emulated", rationale: "older mechanism" },
    // no input.replace in older versions
  },
};

const newer: CapabilityProfile = {
  range: ">=1.5 <2",
  source: SRC,
  matrix: {
    "tool.before.observe": { level: "exact" },
    "tool.before.block": { level: "exact" },
    "tool.before.input.replace": { level: "exact" },
  },
};

describe("resolveCapabilityMatrix", () => {
  it("selects the single intersecting profile", () => {
    const result = resolveCapabilityMatrix("fake", [older, newer], ">=1.6 <1.9");
    expect(result.diagnostics).toEqual([]);
    expect(result.profilesUsed).toEqual([newer]);
    expect(result.matrix?.["tool.before.block"]?.level).toBe("exact");
  });

  it("resolves adjacent fully covered ranges to the least-capable guarantee", () => {
    const result = resolveCapabilityMatrix("fake", [older, newer], ">=1.0 <2");
    expect(result.diagnostics).toEqual([]);
    expect(result.profilesUsed).toHaveLength(2);
    // block: emulated in older, exact in newer → emulated is the guarantee
    expect(result.matrix?.["tool.before.block"]?.level).toBe("emulated");
    // input.replace: missing (unsupported) in older → not guaranteed at all
    expect(result.matrix?.["tool.before.input.replace"]).toBeUndefined();
    expect(result.matrix?.["tool.before.observe"]?.level).toBe("exact");
  });

  it("keeps a profile's stated unsupported entry and its reason across profiles", () => {
    const why = { level: "unsupported", rationale: "shown to nobody" } as const;
    const stating = (profile: CapabilityProfile): CapabilityProfile => ({
      ...profile,
      matrix: { ...profile.matrix, "turn.stop.notify": why },
      fields: { "turn.stop.lastMessage": why },
    });
    // Stated by one profile, absent from the other, in either order; and
    // stated by the older profile against a level the newer supports.
    for (const profiles of [
      [stating(older), newer],
      [older, stating(newer)],
      [stating(older), { ...newer, matrix: { ...newer.matrix, "turn.stop.notify": { level: "exact" } } }],
    ] as const) {
      const result = resolveCapabilityMatrix("fake", profiles, ">=1.0 <2");
      expect(result.diagnostics).toEqual([]);
      expect(result.matrix?.["turn.stop.notify"]).toEqual(why);
      expect(result.fields?.["turn.stop.lastMessage"]).toEqual(why);
      // An id no profile states stays absent.
      expect(result.matrix?.["tool.before.input.replace"]).toBeUndefined();
    }
    // A reason survives a later profile that states the id without one.
    const bare = { ...newer, matrix: { ...newer.matrix, "turn.stop.notify": { level: "unsupported" as const } } };
    expect(resolveCapabilityMatrix("fake", [stating(older), bare], ">=1.0 <2").matrix?.["turn.stop.notify"]).toEqual(
      why,
    );
  });

  it.each([
    [">=0.9 <1.2", "leading partial overlap"],
    [">=1.8 <2.1", "trailing partial overlap"],
    [">=1.0", "unbounded future tail"],
  ])("rejects %s as a %s", (range) => {
    const result = resolveCapabilityMatrix("fake", [older, newer], range);
    expect(result.matrix).toBeUndefined();
    expect(result.diagnostics[0]).toMatchObject({ code: "HN203", severity: "error" });
    expect(result.diagnostics[0]?.message).toContain("not fully covered");
  });

  it("appends an adapter's range remediation to both coverage HN203s, and only when given", () => {
    const outside =
      "narrow the target's version range to a validated range, or update the adapter's capability profiles.";
    const partial =
      "add explicit lower and upper bounds that stay within validated profiles, or update the adapter's capability data.";
    const remediation = (range: string, options?: Parameters<typeof resolveCapabilityMatrix>[3]) =>
      resolveCapabilityMatrix("fake", [older, newer], range, options).diagnostics[0]?.remediation;
    // An adapter that supplies nothing keeps the generic text exactly.
    expect(remediation(">=3 <4")).toBe(outside);
    expect(remediation(">=0.9 <1.2")).toBe(partial);
    const seen: string[] = [];
    const extra = "Fake builds before 1.0 never ran hooks; see docs/fake.md.";
    const options = {
      rangeRemediation: (range: string) => {
        seen.push(range);
        return range.startsWith(">=0") ? extra : undefined;
      },
    };
    expect(remediation(">=0.1 <0.5", options)).toBe(`${outside} ${extra}`);
    expect(remediation(">=0.9 <1.2", options)).toBe(`${partial} ${extra}`);
    // A range the adapter has nothing to say about keeps the generic text.
    expect(remediation(">=3 <4", options)).toBe(outside);
    expect(seen).toEqual([">=0.1 <0.5", ">=0.9 <1.2", ">=3 <4"]);
    // A covered range has no HN203 to append to.
    expect(resolveCapabilityMatrix("fake", [older, newer], ">=1.0 <2", options).diagnostics).toEqual([]);
  });

  it("rejects an internal gap between validated profiles", () => {
    const separated = [{ ...newer, range: ">=1.6 <2" }];
    const result = resolveCapabilityMatrix("fake", [older, ...separated], ">=1 <2");
    expect(result.matrix).toBeUndefined();
    expect(result.diagnostics[0]).toMatchObject({ code: "HN203", severity: "error" });
  });

  it("accepts a bounded range wholly contained in one profile", () => {
    const result = resolveCapabilityMatrix("fake", [older, newer], ">=1.1 <=1.4.9");
    expect(result.diagnostics).toEqual([]);
    expect(result.profilesUsed).toEqual([older]);
  });

  it("accepts an explicit prerelease only when its profile explicitly covers it", () => {
    const prerelease: CapabilityProfile = {
      range: ">=2.0.0-beta.1 <2.0.0",
      source: SRC,
      matrix: { "tool.before.observe": { level: "exact" } },
    };
    const result = resolveCapabilityMatrix("fake", [prerelease], "2.0.0-beta.2");
    expect(result.diagnostics).toEqual([]);
    expect(result.matrix?.["tool.before.observe"]?.level).toBe("exact");
  });

  it("reports HN203 when the range is outside all validated data", () => {
    const result = resolveCapabilityMatrix("fake", [older, newer], ">=3.0");
    expect(result.matrix).toBeUndefined();
    expect(result.diagnostics[0]).toMatchObject({
      code: "HN203",
      severity: "error",
      target: "fake",
    });
  });

  it("reports HN203 for an invalid semver range", () => {
    const result = resolveCapabilityMatrix("fake", [older], "not-a-range");
    expect(result.diagnostics[0]).toMatchObject({ code: "HN203", severity: "error" });
  });
});

describe("model field sources (ADR-0049)", () => {
  const profile = (range: string, sources?: readonly string[]): CapabilityProfile => ({
    range,
    matrix: {},
    ...(sources === undefined
      ? {}
      : { fields: { "model.request.before.model.id": { level: "exact", sources: [...sources] } } }),
    source: { date: "2026-12-15", validatedOn: [] },
  });

  it("keeps only the sources every profile a range spans declares", () => {
    const profiles = [profile(">=1.0 <1.5", ["context", "title"]), profile(">=1.5 <2", ["context"])];
    expect(resolveCapabilityMatrix("fake", profiles, ">=1.0 <1.5").fields?.["model.request.before.model.id"]).toEqual({
      level: "exact",
      sources: ["context", "title"],
    });
    expect(resolveCapabilityMatrix("fake", profiles, ">=1.0 <2").fields?.["model.request.before.model.id"]).toEqual({
      level: "exact",
      sources: ["context"],
    });
    expect(modelSourcesOf(resolveCapabilityMatrix("fake", profiles, ">=1.0 <2").fields)).toEqual({
      "model.request.before.model.id": ["context"],
    });
  });

  it("resolves a field whose profiles share no source as unsupported, not exact with none", () => {
    const profiles = [profile(">=1.0 <1.5", ["context"]), profile(">=1.5 <2", ["title"])];
    const fields = resolveCapabilityMatrix("fake", profiles, ">=1.0 <2").fields;
    expect(fields?.["model.request.before.model.id"]).toBeUndefined();
    expect(modelSourcesOf(fields)).toEqual({});
    // Each profile alone still rates it, from its own source.
    expect(modelSourcesOf(resolveCapabilityMatrix("fake", profiles, ">=1.5 <2").fields)).toEqual({
      "model.request.before.model.id": ["title"],
    });
  });

  it("names no source where a profile the range spans does not rate the field", () => {
    const profiles = [profile(">=1.0 <1.5", ["context"]), profile(">=1.5 <2")];
    const fields = resolveCapabilityMatrix("fake", profiles, ">=1.0 <2").fields;
    expect(fields?.["model.request.before.model.id"]).toBeUndefined();
    expect(modelSourcesOf(fields)).toEqual({});
  });
});

describe("a field rating scoped within its profile (ADR-0049)", () => {
  const scoped: CapabilityProfile = {
    range: ">=1.0 <2",
    matrix: { "tool.before.observe": { level: "exact", evidence: [{ record: "r" }] } },
    fields: {
      "tool.before.correlation.turnId": { level: "exact" },
      "tool.before.model.id": { level: "exact", sources: ["Pre"], range: ">=1.5.0 <2" },
    },
    source: { date: "2026-12-15", validatedOn: [] },
  };
  const next: CapabilityProfile = { range: ">=2.0 <3", matrix: {}, source: { date: "2026-12-15", validatedOn: [] } };
  const resolve = (range: string) => resolveCapabilityMatrix("fake", [scoped, next], range);

  it("rates the field only where the target's builds in the profile are within its range", () => {
    for (const range of [">=1.5.0 <2", "1.5.3", ">=1.6 <1.8"]) {
      expect(resolve(range).fields?.["tool.before.model.id"], range).toMatchObject({ level: "exact" });
    }
    for (const range of [
      ">=1.0 <2",
      ">=1.4 <1.6",
      "1.4.9",
      ">=1.5.0 <3",
      ">=1.4.9-beta.1 <1.6.0",
      ">=1.5.0-beta.1 <1.6.0",
    ]) {
      expect(resolve(range).fields?.["tool.before.model.id"], range).toBeUndefined();
    }
  });

  it("proves the scope within each intersecting profile, even where another overlapping one rates the rest", () => {
    // A covers >=1 <3 but rates the field only on >=2 <3; B overlaps it and
    // rates the field throughout >=1 <2.5. B covering 1.5.0 says nothing of A's
    // 1.5.0, which A does not rate (review of 0f3f6d79).
    const field = { level: "exact" as const, sources: ["Pre"] };
    const broad: CapabilityProfile = {
      range: ">=1 <3",
      matrix: {},
      fields: { "tool.before.model.id": { ...field, range: ">=2 <3" } },
      source: { date: "2026-12-15", validatedOn: [] },
    };
    const exact: CapabilityProfile = {
      range: ">=1 <2.5",
      matrix: {},
      fields: { "tool.before.model.id": field },
      source: { date: "2026-12-15", validatedOn: [] },
    };
    const rated = (range: string) =>
      resolveCapabilityMatrix("fake", [broad, exact], range).fields?.["tool.before.model.id"];
    expect(rated("1.5.0")).toBeUndefined();
    expect(rated(">=1.5 <2.2")).toBeUndefined();
    expect(rated(">=1 <2.5")).toBeUndefined();
    expect(rated(">=2 <2.5")).toMatchObject({ level: "exact", sources: ["Pre"] });
    expect(rated("2.1.0")).toMatchObject({ level: "exact" });
  });

  it("proves coverage against the whole scope, whose arms may meet without one covering the request", () => {
    const adjacent: CapabilityProfile = {
      range: ">=1 <4",
      matrix: {},
      fields: { "tool.before.model.id": { level: "exact", sources: ["Pre"], range: ">=2 <2.5 || >=2.5 <3" } },
      source: { date: "2026-12-15", validatedOn: [] },
    };
    const rated = (range: string) =>
      resolveCapabilityMatrix("fake", [adjacent], range).fields?.["tool.before.model.id"];
    for (const range of [">=2 <3", ">=2 <2.5", ">=2.5 <3", "2.4.9", "2.5.0"]) {
      expect(rated(range), range).toMatchObject({ level: "exact" });
    }
    for (const range of [">=1.9 <3", ">=2 <3.1", ">=1 <4"]) expect(rated(range), range).toBeUndefined();
    // Arms with a version between them do not merge: 2.5.0 to 2.5.x is missing.
    const gap: CapabilityProfile = {
      ...adjacent,
      fields: { "tool.before.model.id": { level: "exact", sources: ["Pre"], range: ">=2 <2.5 || >=2.6 <3" } },
    };
    expect(resolveCapabilityMatrix("fake", [gap], ">=2 <3").fields?.["tool.before.model.id"]).toBeUndefined();
  });

  it("leaves the model unrated for a target admitting a prerelease the scope may not admit", () => {
    // Under node-semver's default rules 2.1.0-alpha satisfies this profile (an
    // arm names it) and the request, but not the scope, whose comparators name
    // no 2.1.0 prerelease (review of 2887e95c). Any prerelease target is unrated.
    const profile: CapabilityProfile = {
      range: ">=1.0.0 <3.0.0 || 2.1.0-alpha",
      matrix: { "tool.before.observe": { level: "exact" } },
      fields: { "tool.before.model.id": { level: "exact", sources: ["Pre"], range: ">=2.0.0 <2.2.0" } },
      source: { date: "2026-12-15", validatedOn: [] },
    };
    const resolved = (range: string) => resolveCapabilityMatrix("fake", [profile], range);
    expect(resolved("2.1.0-alpha").fields?.["tool.before.model.id"]).toBeUndefined();
    expect(resolved("2.1.0-alpha").diagnostics).toEqual([]);
    expect(resolved("2.1.0-alpha").matrix).toEqual(profile.matrix);
    // The stable build is rated.
    expect(resolved("2.1.0").fields?.["tool.before.model.id"]).toMatchObject({ level: "exact" });
  });

  it("rates a target within one half of a union-range profile, scoped to that half", () => {
    // As Codex's tool.cwd profile, 0.175.0 || 0.177.4, scopes some ratings to
    // 0.175.0: the request's pair with the other half shares no build, and must
    // not count as a build outside the scope.
    const union: CapabilityProfile = {
      range: ">=1.0.0 <=1.0.0 || >=1.2.0 <=1.2.0",
      matrix: {},
      fields: { "tool.before.model.id": { level: "exact", sources: ["Pre"], range: ">=1.0.0 <=1.0.0" } },
      source: { date: "2026-12-15", validatedOn: [] },
    };
    const rated = (range: string) => resolveCapabilityMatrix("fake", [union], range).fields?.["tool.before.model.id"];
    expect(rated(">=1.0.0 <=1.0.0")).toMatchObject({ level: "exact" });
    expect(rated("1.0.0")).toMatchObject({ level: "exact" });
    expect(rated("1.2.0")).toBeUndefined();
    expect(rated(union.range)).toBeUndefined();
  });

  it("leaves the profile's capabilities, other fields and diagnostics as they are", () => {
    const unscoped: CapabilityProfile = {
      ...scoped,
      fields: { "tool.before.correlation.turnId": { level: "exact" } },
    };
    for (const range of [">=1.0 <2", "1.5.3", ">=1.4.9-beta.1 <1.6.0", ">=1.0 <3"]) {
      const withModel = resolve(range);
      const without = resolveCapabilityMatrix("fake", [unscoped, next], range);
      expect(withModel.matrix, range).toEqual(without.matrix);
      expect(withModel.diagnostics, range).toEqual(without.diagnostics);
      expect(withModel.fields?.["tool.before.correlation.turnId"], range).toEqual(
        without.fields?.["tool.before.correlation.turnId"],
      );
    }
  });
});
