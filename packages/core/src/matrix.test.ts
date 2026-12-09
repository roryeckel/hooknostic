import { describe, expect, it } from "vitest";

import type { CapabilityProfile } from "./adapter.js";
import { resolveCapabilityMatrix } from "./matrix.js";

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
