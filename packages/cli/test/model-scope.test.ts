// ADR-0049's ratings are scoped inside the profiles they belong to: every
// target range that built before still builds, a model rating appears only
// where the target is shown to be within its scope, and nothing else a target
// resolves (capability levels, rationales, evidence, other fields, diagnostics)
// changes for any version.
import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { claudeCapabilityProfiles, claudeRangeRemediation } from "@hooknostic/adapter-claude";
import { codexCapabilityProfiles } from "@hooknostic/adapter-codex";
import { copilotCapabilityProfiles } from "@hooknostic/adapter-copilot";
import { opencodeCapabilityProfiles, opencodeV2CapabilityProfiles } from "@hooknostic/adapter-opencode";
import { piCapabilityProfiles } from "@hooknostic/adapter-pi";
import type { CapabilityProfile, HarnessAdapter } from "@hooknostic/core";
import { resolveCapabilityMatrix, resolveTargetAdapter } from "@hooknostic/core";
import { isModelField } from "@hooknostic/sdk";

import { defaultAdapterRegistry } from "../src/registry.js";
import { digestResolution, sweepRanges } from "./capability-digest.mjs";

function adapterFor(id: string, range: string): HarnessAdapter {
  const registered = defaultAdapterRegistry()[id]!;
  return resolveTargetAdapter(registered, { id, version: range, delivery: "package", output: "dist" }).adapter!;
}

const capabilities = (id: string, range: string) =>
  adapterFor(id, range).capabilities({ id, version: range, delivery: "package", output: "dist" });

/** The profiles as they were before ADR-0049: no model rating, and no record only a model rating cites. */
function withoutModel(profiles: readonly CapabilityProfile[]): CapabilityProfile[] {
  return profiles.map((profile) => ({
    ...profile,
    fields: Object.fromEntries(Object.entries(profile.fields ?? {}).filter(([id]) => !isModelField(id))),
  }));
}

const FAMILIES: {
  id: string;
  profiles: readonly CapabilityProfile[];
  remediation?: (range: string) => string | undefined;
}[] = [
  { id: "claude", profiles: claudeCapabilityProfiles, remediation: claudeRangeRemediation },
  { id: "codex", profiles: codexCapabilityProfiles },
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

  it("resolves every range exactly as before ADR-0049, model ratings aside", () => {
    // capability-baseline.json: digests of each family's resolutions at
    // c127b259, the commit this change starts from, over its own sweep of
    // ranges (capability-baseline.mjs). A profile split, which dropped the
    // later half's evidence and refused prerelease ranges across it, changed 50.
    const now: Record<
      string,
      [readonly CapabilityProfile[], { rangeRemediation?: (range: string) => string | undefined }]
    > = {
      claude: [claudeCapabilityProfiles, { rangeRemediation: claudeRangeRemediation }],
      codex: [codexCapabilityProfiles, {}],
      copilot: [copilotCapabilityProfiles, {}],
      opencode: [opencodeCapabilityProfiles, {}],
      "opencode-v2": [opencodeV2CapabilityProfiles, {}],
      pi: [piCapabilityProfiles, {}],
    };
    const baseline = JSON.parse(readFileSync(new URL("./capability-baseline.json", import.meta.url), "utf8")) as Record<
      string,
      Record<string, string>
    >;
    expect(Object.keys(baseline).sort()).toEqual(Object.keys(now).sort());
    for (const [family, ranges] of Object.entries(baseline)) {
      const [profiles, options] = now[family]!;
      for (const [range, digest] of Object.entries(ranges)) {
        expect(digestResolution(resolveCapabilityMatrix(family, profiles, range, options)), `${family} ${range}`).toBe(
          digest,
        );
      }
    }
  });

  it("changes no capability, other field or diagnostic for any version or range", () => {
    for (const { id, profiles, remediation } of FAMILIES) {
      const before = withoutModel(profiles);
      for (const range of sweepRanges(profiles)) {
        const after = resolveCapabilityMatrix(
          id,
          profiles,
          range,
          remediation ? { rangeRemediation: remediation } : {},
        );
        const was = resolveCapabilityMatrix(id, before, range, remediation ? { rangeRemediation: remediation } : {});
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
