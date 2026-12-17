import semver from "semver";
import { describe, expect, it } from "vitest";

import {
  CODEX_MODEL_0175_RANGE,
  CODEX_MODEL_REQUEST_NO_TOOL_CWD_RANGE,
  CODEX_TOOL_CWD_RANGE,
  codexCapabilityProfiles,
} from "@hooknostic/adapter-codex";
import { opencodeV2CapabilityProfiles, opencodeV2Harness } from "@hooknostic/adapter-opencode";
import { PI_MODEL_RANGE, piCapabilityProfiles, piHarness } from "@hooknostic/adapter-pi";
import type { CapabilityProfile } from "@hooknostic/core";

import { runInspect } from "./inspect.js";
import { defaultAdapterRegistry } from "./registry.js";

async function inspect(options: { target: string; field?: string; version?: string; json?: boolean }) {
  const out: string[] = [];
  const code = await runInspect({
    ...options,
    registry: defaultAdapterRegistry(),
    io: { stdout: (line) => out.push(line), stderr: (line) => out.push(line) },
  });
  expect(code, out.join("\n")).toBe(0);
  return out.join("\n");
}

const [early, , late] = opencodeV2CapabilityProfiles.map((profile) => profile.range) as [string, string, string];

// ADR-0049 decision 7: inspect prints each model rating with its rationale and
// the native events that fill it, which is what dispatch accepts a named one from.
describe("inspect for the reported model", () => {
  it("prints OpenCode 2.x's sources per range, with the request-kind note", async () => {
    const field = "model.request.before.model.id";
    const before = await inspect({ target: "opencode", version: early, field });
    expect(before).toMatch(/^exact\s+model\.request\.before\.model\.id$/m);
    expect(before).toContain("from native events: context, title, generate, compaction");
    expect(before).toMatch(/a title, generate or compaction request may report one other than the agent's/);
    const after = await inspect({ target: "opencode", version: late, field });
    expect(after).toMatch(/from native events: context$/m);
    expect(after).toMatch(/title, generate or compaction callback dispatches carries none on this range/);
    expect(await inspect({ target: "opencode", version: late, field: "context.compact.after.model.id" })).toMatch(
      /^unsupported\s+context\.compact\.after\.model\.id$/m,
    );
  });

  it("lists the sources in the JSON report, and only on rated fields", async () => {
    const report = JSON.parse(await inspect({ target: "opencode", version: late, json: true })) as {
      fields: { field: string; level: string; sources?: string[] }[];
    };
    const row = (field: string) => report.fields.find((entry) => entry.field === field)!;
    expect(row("model.request.before.model.id").sources).toEqual(["context"]);
    expect(row("model.request.before.model.provider").sources).toEqual(["context"]);
    expect(row("context.compact.before.model.id")).toEqual({
      field: "context.compact.before.model.id",
      level: "unsupported",
    });
    expect(row("tool.before.tool.cwd").sources).toBeUndefined();
  });
});

// A model rating scoped within its profile (ADR-0049, amendment (a)) holds only
// for that profile's builds within its scope. On a range that spans profiles,
// `by profile` used to print the profile's own rating, so a build outside the
// evidence read as exact. Every version is read from the profiles (ADR-0008).
describe("inspect by profile for a model rating scoped within its profile", () => {
  type Row = {
    field: string;
    level: string;
    byProfile?: { range: string; level: string; ratedOnlyFor?: { level: string; builds: string } }[];
  };
  const fieldRow = async (target: string, field: string, version: string) =>
    (JSON.parse(await inspect({ target, field, version, json: true })) as { fields: Row[] }).fields[0]!;
  const sorted = (profiles: readonly { range: string }[]) =>
    [...profiles].sort((a, b) => semver.compare(semver.minVersion(a.range)!, semver.minVersion(b.range)!));

  it("pi: a 0.x build and a 1.x build before the model's floor", async () => {
    const [legacy, current] = sorted(piCapabilityProfiles) as [CapabilityProfile, CapabilityProfile];
    const field = "prompt.before.model.id";
    expect(current.fields?.[field]?.range).toBe(PI_MODEL_RANGE);
    const old = legacy.source.validatedOn.find((record) => record.method === "captured")!.version;
    const early = piHarness.referenceVersion;
    expect(semver.satisfies(early, current.range) && !semver.satisfies(early, PI_MODEL_RANGE)).toBe(true);
    const version = `${old} || ${early}`;
    expect(await fieldRow("pi", field, version)).toEqual({
      field,
      level: "unsupported",
      byProfile: [
        { range: legacy.range, level: "unsupported" },
        { range: current.range, level: "unsupported", ratedOnlyFor: { level: "exact", builds: PI_MODEL_RANGE } },
      ],
    });
    const text = await inspect({ target: "pi", field, version });
    expect(text).toContain(
      `by profile: ${legacy.range} unsupported; ${current.range} unsupported (exact only for stable builds in ${PI_MODEL_RANGE})`,
    );
    expect(text).not.toContain(`${current.range} exact`);
  });

  it("Codex: a build without tool.cwd and the tool.cwd build that retained no session payload", async () => {
    const field = "session.start.model.id";
    const toolCwd = codexCapabilityProfiles.find((profile) => profile.range === CODEX_TOOL_CWD_RANGE)!;
    const without = codexCapabilityProfiles.find((profile) => profile.range === CODEX_MODEL_REQUEST_NO_TOOL_CWD_RANGE)!;
    expect(toolCwd.fields?.[field]?.range).toBe(CODEX_MODEL_0175_RANGE);
    const unscoped = new semver.Range(CODEX_TOOL_CWD_RANGE).set
      .map((set) => set[0]!.semver.version)
      .find((build) => !semver.satisfies(build, CODEX_MODEL_0175_RANGE))!;
    const other = without.source.validatedOn.find((record) => record.method === "captured")!.version;
    const row = await fieldRow("codex", field, `${other} || ${unscoped}`);
    expect(row.level).toBe("unsupported");
    expect(row.byProfile).toEqual([
      { range: without.range, level: "unsupported" },
      {
        range: toolCwd.range,
        level: "unsupported",
        ratedOnlyFor: { level: "exact", builds: CODEX_MODEL_0175_RANGE },
      },
    ]);
    // Within the scope, alone, the one profile rates it as it says.
    const scoped = semver.minVersion(CODEX_MODEL_0175_RANGE)!.version;
    expect(await fieldRow("codex", field, scoped)).toMatchObject({ level: "exact", ratedFor: CODEX_MODEL_0175_RANGE });
  });

  it("names no narrower builds where no profile's rating is scoped", async () => {
    // OpenCode 2.x's profiles disagree on the field, and none scopes it.
    const row = await fieldRow("opencode", "model.request.before.model.id", opencodeV2Harness.recommendedRange);
    expect(row.byProfile).toHaveLength(opencodeV2CapabilityProfiles.length);
    expect(row.byProfile!.some((entry) => entry.ratedOnlyFor !== undefined)).toBe(false);
  });
});
