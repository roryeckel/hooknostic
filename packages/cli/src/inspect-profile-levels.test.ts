import { describe, expect, it } from "vitest";

import { opencodeV2CapabilityProfiles, opencodeV2Harness } from "@hooknostic/adapter-opencode";
import type { CapabilityId } from "@hooknostic/sdk";

import { runInspect } from "./inspect.js";
import { defaultAdapterRegistry } from "./registry.js";

// The two OpenCode v2 cells claimed only from a later build: on the
// recommended range, which spans every v2 profile, each resolves to the least
// capable, unsupported. Read from the profiles, not written here (ADR-0008).
const cells = ["tool.before.requestApproval", "prompt.before.context.add"] as const satisfies CapabilityId[];
const levels = (id: CapabilityId) =>
  opencodeV2CapabilityProfiles.map((profile) => ({
    range: profile.range,
    level: profile.matrix[id]?.level ?? "unsupported",
  }));
/** The range of the first profile that rates the cell: the narrowest place it is claimed from. */
const firstSupported = (id: CapabilityId) => opencodeV2CapabilityProfiles.find((profile) => profile.matrix[id])!.range;

async function inspect(options: { capability?: CapabilityId; version?: string; json?: boolean }) {
  const out: string[] = [];
  const code = await runInspect({
    target: "opencode",
    ...options,
    registry: defaultAdapterRegistry(),
    io: { stdout: (line) => out.push(line), stderr: (line) => out.push(line) },
  });
  expect(code, out.join("\n")).toBe(0);
  return out.join("\n");
}

describe("inspect across version profiles", () => {
  it.each(cells)("names what each profile rates %s on the recommended range", async (id) => {
    // The premise: the recommended range spans profiles that disagree.
    expect(new Set(levels(id).map((entry) => entry.level))).toEqual(new Set(["unsupported", "approximate"]));
    const text = await inspect({ capability: id });
    expect(text).toContain(`harness range ${opencodeV2Harness.recommendedRange}`);
    expect(text).toContain(`unsupported  ${id}`);
    expect(text).toContain(
      `by profile: ${levels(id)
        .map((entry) => `${entry.range} ${entry.level}`)
        .join("; ")}`,
    );
    const report = JSON.parse(await inspect({ capability: id, json: true }));
    expect(report.capabilities).toEqual([{ capability: id, level: "unsupported", byProfile: levels(id) }]);
  });

  it.each(cells)("rates %s plainly once the range is narrowed to where it is claimed", async (id) => {
    // What a user would write: from that profile's floor to the recommended ceiling.
    const version = `${firstSupported(id).split(" ")[0]} ${opencodeV2Harness.recommendedRange.split(" ")[1]}`;
    const text = await inspect({ capability: id, version });
    expect(text).toMatch(new RegExp(`^approximate  ${id.replaceAll(".", "\\.")}$`, "m"));
    expect(text).not.toContain("by profile:");
    const report = JSON.parse(await inspect({ capability: id, version, json: true }));
    expect(report.capabilities).toEqual([{ capability: id, level: "approximate", rationale: expect.any(String) }]);
  });

  it("adds nothing where every profile agrees, and nothing on a single profile", async () => {
    const report = JSON.parse(await inspect({ capability: "tool.before.block", json: true }));
    expect(report.capabilities).toEqual([
      { capability: "tool.before.block", level: "exact", rationale: expect.any(String) },
    ]);
    const single = JSON.parse(await inspect({ version: opencodeV2Harness.referenceVersion, json: true }));
    expect(single.profiles).toHaveLength(1);
    expect(single.capabilities.some((row: { byProfile?: unknown }) => row.byProfile !== undefined)).toBe(false);
  });
});
