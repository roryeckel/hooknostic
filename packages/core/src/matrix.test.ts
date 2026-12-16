import { describe, expect, it } from "vitest";

import type { CapabilityProfile } from "./adapter.js";
import {
  isRangeFullyCovered,
  modelSourcesOf,
  placeBuild,
  profileFieldsFor,
  profilesForRange,
  resolveCapabilityMatrix,
} from "./matrix.js";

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

describe("the builds a range holds (ADR-0043, amendment of 2026-12-15)", () => {
  const split = [older, newer];
  const resolve = (range: string, profiles: readonly CapabilityProfile[] = split) =>
    resolveCapabilityMatrix("fake", profiles, range);
  const used = (range: string, profiles: readonly CapabilityProfile[] = split) =>
    resolve(range, profiles).profilesUsed.map((profile) => profile.range);
  // A model rating scoped to the later builds of its profile, as Claude Code's and pi's are.
  const modelScoped: CapabilityProfile = {
    range: ">=1.0 <2",
    source: SRC,
    matrix: { "tool.before.observe": { level: "exact" } },
    fields: {
      "tool.before.correlation.turnId": { level: "exact" },
      "tool.before.model.id": { level: "exact", sources: ["Pre"], range: ">=1.5.0 <2" },
    },
  };

  it("resolves a range that differs only by a <X.Y.Z-0 bound as its plain form", () => {
    // `<2` is `<2.0.0-0` to node-semver, which admits no prerelease of its own:
    // the two spell one target. Across split profiles the -0 form was refused.
    for (const [written, plain] of [
      [">=1.0 <2.0.0-0", ">=1.0 <2"],
      [">=1.2.0 <1.7.0-0", ">=1.2.0 <1.7"],
      [">=1.0 <1.5.0-0", ">=1.0 <1.5"],
    ] as const) {
      expect(resolve(written).diagnostics, written).toEqual([]);
      expect(resolve(written), written).toEqual(resolve(plain));
      expect(isRangeFullyCovered(written, [older.range, newer.range]), written).toBe(true);
    }
    // The model rating, too: such a bound is no prerelease target.
    const model = (range: string) => resolve(range, [modelScoped]).fields?.["tool.before.model.id"];
    expect(model(">=1.5.0 <2.0.0-0")).toMatchObject({ level: "exact" });
    expect(model(">=1.5.0 <2.0.0-0")).toEqual(model(">=1.5.0 <2"));
  });

  it("covers a range admitting prereleases wherever the profiles' union does, and leaves the model unrated", () => {
    for (const range of [">=1.2.0-beta.1 <2", ">=1.0 <2 || 1.6.0-beta.1", ">=1.4.9-rc.1 <1.6"]) {
      const result = resolve(range);
      expect(result.diagnostics, range).toEqual([]);
      expect(result.matrix?.["tool.before.block"]?.level, range).toBe("emulated");
    }
    expect(used(">=1.6.0-beta.1 <2")).toEqual([newer.range]);
    const withModel = resolve(">=1.5.0-beta.1 <2", [modelScoped]);
    expect(withModel.diagnostics).toEqual([]);
    expect(withModel.fields?.["tool.before.model.id"]).toBeUndefined();
    expect(withModel.fields?.["tool.before.correlation.turnId"]).toEqual({ level: "exact" });
    // A real gap stays a gap, prereleases or not.
    const gapped = [older, { ...newer, range: ">=1.6 <2" }];
    expect(resolve(">=1.4.0-beta.1 <1.7", gapped).diagnostics[0]?.message).toContain("not fully covered");
    expect(resolve(">=1.4.0 <1.7", gapped).diagnostics[0]?.message).toContain("not fully covered");
  });

  it("reaches a profile only through a build both hold", () => {
    // As Codex's tool.cwd profile holds one build between two arms of another.
    const around: CapabilityProfile = {
      range: ">=1.0 <1.2.0 || >1.2.0 <2",
      source: SRC,
      matrix: { "tool.before.observe": { level: "exact" } },
    };
    const single: CapabilityProfile = {
      range: ">=1.2.0 <=1.2.0",
      source: SRC,
      matrix: { "tool.before.observe": { level: "exact" }, "tool.before.block": { level: "exact" } },
      fields: {
        "tool.before.tool.cwd": { level: "exact" },
        "tool.before.model.id": { level: "exact", sources: ["Pre"], range: ">=1.2.0 <=1.2.0" },
      },
    };
    const profiles = [around, single];
    // `>=1.2.0 <1.2.1` holds the one stable build 1.2.0; 1.2.1's prereleases
    // between are no build of a target that names no prerelease.
    for (const range of [">=1.2.0 <1.2.1", ">=1.2.0 <=1.2.0", "1.2.0"]) {
      expect(resolve(range, profiles), range).toEqual(resolve("1.2.0", profiles));
    }
    expect(used("1.2.0", profiles)).toEqual([single.range]);
    expect(resolve("1.2.0", profiles).fields?.["tool.before.tool.cwd"]).toEqual({ level: "exact" });
    expect(resolve("1.2.0", profiles).fields?.["tool.before.model.id"]).toMatchObject({ level: "exact" });
    // A range holding no stable build at all reaches nothing.
    expect(resolve(">1.2.0 <1.2.1", profiles).diagnostics[0]?.message).toContain("is outside");
    // A prerelease target is read over every build: 1.2.1's prereleases are after 1.2.0.
    expect(used("1.2.1-beta.1", profiles)).toEqual([around.range]);
    expect(used(">=1.2.0 <1.2.1 || 1.1.0-beta.1", profiles)).toEqual([around.range, single.range]);
  });

  it("resolves a prerelease of the build a profile starts at by the profile that ends there", () => {
    // The later profile's evidence starts on stable 1.5.0; 1.5.0-beta.1 comes
    // before it, and gets the earlier profile's ratings, not the later one's.
    for (const target of ["1.5.0-beta.1", "1.5.0-0", ">=1.5.0-alpha <1.5.0"]) {
      expect(used(target), target).toEqual([older.range]);
      expect(resolve(target).matrix, target).toEqual(older.matrix);
      expect(resolve(target).diagnostics, target).toEqual([]);
    }
    expect(used(">=1.5.0-beta.1 <1.6")).toEqual([older.range, newer.range]);
    expect(used("1.5.0")).toEqual([newer.range]);
    expect(used("1.6.0-beta.1")).toEqual([newer.range]);
    // However the bound is spelled.
    const spelled = [
      { ...older, range: ">=1.0.0 <1.5.0" },
      { ...newer, range: ">=1.5.0 <2.0.0" },
    ];
    expect(used("1.5.0-beta.1", spelled)).toEqual([">=1.0.0 <1.5.0"]);
    // Where no profile ends there, the prerelease is outside the data: before
    // the first profile, and past the last, whose `<2` leaves 2.0.0's out.
    for (const target of ["1.0.0-beta.1", "2.0.0-beta.1", ">=1.0.0-beta.1 <1.2"]) {
      expect(resolve(target).matrix, target).toBeUndefined();
      expect(resolve(target).diagnostics[0], target).toMatchObject({ code: "HN203" });
    }
    expect(resolve("1.0.0-beta.1", spelled).diagnostics[0]).toMatchObject({ code: "HN203" });
  });

  it("hands a prerelease on only through an upper bound that is the build itself", () => {
    const profile = (range: string): CapabilityProfile => ({ range, source: SRC, matrix: {} });
    // A profile that ends at 1.2.3 itself, exactly or through `<=`, holds no
    // 1.2.4 prerelease, though no build lies between 1.2.3 and 1.2.4-0 (review).
    for (const earlier of ["1.2.3", ">=1.0.0 <=1.2.3"]) {
      const profiles = [profile(earlier), profile(">=1.2.4 <2")];
      expect(resolve("1.2.4-beta.1", profiles).diagnostics[0], earlier).toMatchObject({ code: "HN203" });
      expect(placeBuild("1.2.4-beta.1", [earlier, ">=1.2.4 <2"]), earlier).toBe("outside");
    }
    // `<1.2.4`, in full or as node-semver writes `<1.2`'s like, is that build.
    for (const earlier of [">=1.0.0 <1.2.4", ">=1.0.0 <1.2.4-0"]) {
      expect(used("1.2.4-beta.1", [profile(earlier), profile(">=1.2.4 <2")]), earlier).toEqual([earlier]);
    }
  });

  it("starts a profile at a stable build even where node-semver drops its bound", () => {
    // node-semver parses `>=0.0.0` away; the profile still starts at 0.0.0 (review).
    const profile = (range: string): CapabilityProfile => ({ range, source: SRC, matrix: {} });
    for (const range of [">=0.0.0 <1", "0.0.0 - 0.9.0", "<1", ">=0.0.0 <0.0.0"]) {
      expect(resolve("0.0.0-beta.1", [profile(range)]).diagnostics[0], range).toMatchObject({ code: "HN203" });
    }
    expect(resolve("0.5.0-beta.1", [profile(">=0.0.0 <1")]).diagnostics).toEqual([]);
    // A prerelease floor written as one still admits its build's prereleases,
    // unless `>=0.0.0` is written beside it (review of 41bcba4b).
    expect(resolve("0.0.0-beta.1", [profile(">=0.0.0-0 <1")]).diagnostics).toEqual([]);
    expect(resolve("0.0.0-beta.1", [profile(">=0.0.0 >=0.0.0-0 <1")]).diagnostics[0]).toMatchObject({
      code: "HN203",
    });
  });

  it("reads each arm of a profile range alone", () => {
    // node-semver reduces a union with a `*` arm to `*`, which would drop the
    // prerelease the other arm names (review of 41bcba4b).
    const profile = (range: string): CapabilityProfile => ({ range, source: SRC, matrix: {} });
    expect(resolve("0.0.0-beta", [profile("* || 0.0.0-beta")]).diagnostics).toEqual([]);
    expect(resolve("0.0.0-beta.1", [profile(">=0.0.0-0 <1 || *")]).diagnostics).toEqual([]);
    expect(resolve("0.0.0-beta", [profile("*")]).diagnostics[0]).toMatchObject({ code: "HN203" });
  });

  it("resolves every valid range, at node-semver's limits too, without throwing", () => {
    // A successor past those limits (patch 2^53, 256 characters) is still compared (review).
    const huge = `1.2.${Number.MAX_SAFE_INTEGER}`;
    const long = `1.2.3-${"a".repeat(250)}`;
    for (const range of [huge, long, `>=1.2.0 <=${huge}`, `>${huge} <1.5`]) {
      expect(() => resolve(range), range).not.toThrow();
    }
    expect(used(huge)).toEqual([older.range]);
    expect(used(long)).toEqual([older.range]);
    expect(resolve(long, [modelScoped]).fields?.["tool.before.model.id"]).toBeUndefined();
    expect(placeBuild(huge, [older.range, newer.range])).toBe("within");
    expect(placeBuild(long, [older.range, newer.range])).toBe("within");
  });

  it("reads a prerelease beside a wildcard arm as a prerelease target", () => {
    // node-semver reduces `* || 1.0.0-beta` to `*`, dropping the prerelease (review).
    const anywhere: CapabilityProfile = {
      ...modelScoped,
      range: "*",
      fields: { "tool.before.model.id": { level: "exact", sources: ["Pre"] } },
    };
    expect(profileFieldsFor(anywhere, "*")["tool.before.model.id"]).toMatchObject({ level: "exact" });
    expect(profileFieldsFor(anywhere, "* || 1.0.0-beta")["tool.before.model.id"]).toBeUndefined();
    expect(profileFieldsFor(anywhere, "1.0.0-beta || *")["tool.before.model.id"]).toBeUndefined();
  });

  it("ignores an arm of a range that holds no build", () => {
    // `>3.0.0 <3.0.1` holds no stable build, so the range is `1.2.0` (review).
    expect(resolve("1.2.0 || >3.0.0 <3.0.1")).toEqual(resolve("1.2.0"));
    expect(resolve(">3.0.0 <3.0.1").diagnostics[0]?.message).toContain("is outside");
  });

  it("selects any profile-shaped list the same way", () => {
    const projections = [
      { range: older.range, name: "early" },
      { range: newer.range, name: "late" },
    ] as const;
    expect(profilesForRange(projections, "1.5.0-beta.1").map((profile) => profile.name)).toEqual(["early"]);
    expect(profilesForRange(projections, ">=1.0 <2.0.0-0").map((profile) => profile.name)).toEqual(["early", "late"]);
    expect(profilesForRange(projections, ">1.4.9 <1.4.10")).toEqual([]);
    expect(isRangeFullyCovered("1.5.0-beta.1", [older.range, newer.range])).toBe(true);
    expect(isRangeFullyCovered("1.5.0-beta.1", [newer.range])).toBe(false);
  });

  it("places one build as resolution would place a target of exactly it", () => {
    const ranges = [older.range, newer.range];
    expect(placeBuild("1.3.0", ranges)).toBe("within");
    expect(placeBuild("1.3.0+linux.1", ranges)).toBe("within");
    expect(placeBuild("1.5.0-beta.1", ranges)).toBe("within");
    expect(placeBuild("1.0.0-beta.1", ranges)).toBe("outside");
    expect(placeBuild("0.9.0", ranges)).toBe("outside");
    expect(placeBuild("2.0.0-beta.1", ranges)).toBe("above");
    expect(placeBuild("2.0.0", ranges)).toBe("above");
    expect(placeBuild("1.5.0-beta.1", [newer.range])).toBe("outside");
    // node-semver's gtr calls nothing newer than a range of single builds.
    expect(placeBuild("2.0.0", [">=1.2.0 <=1.2.0 || >=1.4.0 <=1.4.0"])).toBe("above");
    expect(placeBuild("1.3.0", [">=1.2.0 <=1.2.0 || >=1.4.0 <=1.4.0"])).toBe("outside");
    expect(placeBuild("not-a-version", ranges)).toBeUndefined();
  });

  it("gives a profile's fields as the range's builds in it get them", () => {
    const model = (range: string) => profileFieldsFor(modelScoped, range)["tool.before.model.id"];
    expect(model(">=1.5.0 <2")).toMatchObject({ level: "exact" });
    expect(model("1.4.0 || 1.6.0")).toBeUndefined();
    expect(model("1.6.0-beta.1")).toBeUndefined();
    expect(profileFieldsFor(modelScoped, "1.4.0")["tool.before.correlation.turnId"]).toEqual({ level: "exact" });
    // A profile with no scoped or model field is returned as it is.
    expect(profileFieldsFor(older, "1.2.0-beta.1")).toEqual({});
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
