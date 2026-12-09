import { describe, expect, it } from "vitest";

import { isRangeFullyCovered, rangeCoversVersion } from "@hooknostic/core";

import { claudeAdapter, claudeCapabilityProfiles } from "./index.js";

/**
 * The first build that runs this adapter's exec-form entries, read from the
 * validation record that proved it rather than from referenceVersion
 * (.capture/claude-exec-form). Below it the `args` are dropped and the hooks
 * never run, so no Claude range may reach below it.
 */
function execFormFloor(): string {
  const records = claudeCapabilityProfiles
    .flatMap((profile) => profile.source.validatedOn)
    .filter((record) => record.artifact === ".capture/claude-exec-form" && record.method === "live-probe");
  expect(records, "the exec-form floor needs exactly one live-probe record").toHaveLength(1);
  return records[0]!.version;
}

describe("the Claude exec-form floor", () => {
  const adapter = claudeAdapter();
  const floor = execFormFloor();
  const [major, minor, patch] = floor.split(".").map(Number) as [number, number, number];
  const below = [`${major}.${minor}.${patch - 1}`, `${major}.${minor}.0`, `${major}.0.0`];
  const ranges: [string, string][] = [
    ["recommended", adapter.harness.recommendedRange],
    ...claudeCapabilityProfiles.map((profile): [string, string] => ["capability profile", profile.range]),
    ...adapter.agentPluginProjector!.profiles.map((profile): [string, string] => ["projector profile", profile.range]),
    ...adapter.projectComponentProfiles!.map((profile): [string, string] => ["component profile", profile.range]),
  ];

  it.each(ranges)("starts the %s %s at the floor or later", (_kind, range) => {
    // Narrowing one of these while another still claims the broken builds
    // would ship hooks that silently never run.
    expect(isRangeFullyCovered(range, [`>=${floor}`]), `${range} reaches below ${floor}`).toBe(true);
    for (const version of below) expect(rangeCoversVersion(range, version), `${range} covers ${version}`).toBe(false);
  });

  it("recommends exactly the floor, so no working build is left out", () => {
    expect(rangeCoversVersion(adapter.harness.recommendedRange, floor)).toBe(true);
  });

  it("refuses a target range that reaches below it, such as the earlier recommendation", () => {
    // HN203 is an error: the build stops instead of shipping hooks that a
    // build in that range would never run.
    const resolved = adapter.capabilities({ id: "claude", version: ">=2.1 <3", delivery: "package", output: "dist" });
    expect(resolved.matrix).toBeUndefined();
    expect(resolved.diagnostics).toEqual([
      expect.objectContaining({
        code: "HN203",
        severity: "error",
        message: expect.stringContaining(
          `not fully covered by the adapter's validated capability data (>=${floor} <3)`,
        ),
      }),
    ]);
  });
});
