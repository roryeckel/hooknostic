import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { isRangeFullyCovered, rangeCoversVersion } from "@hooknostic/core";

import { CLAUDE_EXEC_FORM_FLOOR, claudeAdapter, claudeCapabilityProfiles } from "./index.js";

/** GitHub's heading slug: lower-cased, punctuation dropped, spaces to hyphens. */
const slug = (heading: string) =>
  heading
    .toLowerCase()
    .replace(/[^\w\s-]/g, "")
    .replace(/\s/g, "-");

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
          `not fully covered by the adapter's validated capability data (${claudeCapabilityProfiles.map((profile) => profile.range).join(", ")})`,
        ),
      }),
    ]);
  });

  it("tells HN203's reader why, what to change, and where the migration is documented", () => {
    expect(CLAUDE_EXEC_FORM_FLOOR, "the floor constant is the record's version").toBe(floor);
    const remediation = (version: string) =>
      adapter.capabilities({ id: "claude", version, delivery: "package", output: "dist" }).diagnostics[0]?.remediation;
    for (const range of [">=2.1 <3", `>=2.0 <${floor}`]) {
      const text = remediation(range);
      expect(text, range).toContain(`before ${floor} drops an exec-form hook entry's args`);
      expect(text, range).toContain(`"${adapter.harness.recommendedRange}" or a narrower range`);
      expect(text, range).toContain("hooknostic doctor");
    }
    // The pointer is an absolute link (an installed CLI has no docs/ folder)
    // and names a heading the getting-started guide has.
    expect(remediation(">=2.1 <3")).toMatch(
      /https:\/\/github\.com\/roryeckel\/hooknostic\/blob\/master\/docs\/getting-started\.md#/,
    );
    const anchor = /docs\/getting-started\.md#([\w-]+)/.exec(remediation(">=2.1 <3") ?? "")?.[1];
    const guide = readFileSync(fileURLToPath(new URL("../../../docs/getting-started.md", import.meta.url)), "utf8");
    const headings = [...guide.matchAll(/^#{1,6} (.+)$/gm)].map((match) => slug(match[1]!.trim()));
    expect(headings, `docs/getting-started.md has no heading for #${anchor}`).toContain(anchor);
    // A range that is uncovered for another reason gets no floor advice.
    expect(remediation(">=2.1.139 <4")).toBe(
      "add explicit lower and upper bounds that stay within validated profiles, or update the adapter's capability data.",
    );
  });
});
