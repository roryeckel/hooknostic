import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { CapabilityEntry, CapabilityProfile } from "@hooknostic/core";

import { assertCapabilityEvidence } from "./capability-evidence.js";
import { makeFakeAdapter } from "./fake-adapter.js";
import type { ScenarioDefinition } from "./scenarios.js";

const SCENARIOS: ScenarioDefinition[] = [
  { id: "probe-block", title: "blocks", covers: ["tool.before.block"], driver: "loopback" },
  {
    id: "probe-undecided",
    title: "blocks, undecided here",
    covers: ["tool.before.block"],
    driver: "loopback",
    inconclusiveByHarness: { fake: "no driver for this harness" },
  },
];

let root: string;
let fixturesDir: string;
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "hooknostic-capability-evidence-"));
  fixturesDir = join(root, "fixtures", "fake", "1.0");
  await mkdir(fixturesDir, { recursive: true });
  await mkdir(join(root, ".capture", "probe"), { recursive: true });
  await writeFile(join(root, ".capture", "probe", "README.md"), "a probe\n");
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

const record = (version: string, artifact = ".capture/probe") => ({
  version,
  date: "2026-12-08",
  method: "live-probe" as const,
  artifact,
  what: "a probe",
});

/** A fake whose `>=1 <2` profile rates `cell` with `entry`; a `>=2 <3` profile records 2.0.0. */
function adapterRating(
  entry: CapabilityEntry,
  cell: "tool.before.block" | "tool.before.correlation.toolCallId" = "tool.before.block",
) {
  const first: CapabilityProfile = {
    range: ">=1 <2",
    matrix:
      cell === "tool.before.block"
        ? { "tool.before.observe": { level: "exact" }, [cell]: entry }
        : { "tool.before.observe": { level: "exact" } },
    ...(cell === "tool.before.block" ? {} : { fields: { [cell]: entry } }),
    source: { date: "2026-12-08", validatedOn: [record("1.0.0"), record("1.1.0", ".capture/missing")] },
  };
  const second: CapabilityProfile = {
    range: ">=2 <3",
    matrix: { "tool.before.observe": { level: "exact" } },
    source: { date: "2026-12-08", validatedOn: [record("2.0.0")] },
  };
  return makeFakeAdapter({ id: "fake", profiles: [first, second] });
}

const check = (entry: CapabilityEntry, cell?: Parameters<typeof adapterRating>[1]) => () =>
  assertCapabilityEvidence(adapterRating(entry, cell), { fixturesDir, scenarios: SCENARIOS });

describe("assertCapabilityEvidence", () => {
  it("accepts a rating with no evidence, a record of its profile, and a scenario covering it", () => {
    expect(check({ level: "exact" })).not.toThrow();
    expect(
      check({
        level: "exact",
        evidence: [{ artifact: ".capture/probe", version: "1.0.0" }, { scenario: "probe-block" }],
      }),
    ).not.toThrow();
    expect(
      check(
        { level: "exact", evidence: [{ artifact: ".capture/probe", version: "1.0.0" }] },
        "tool.before.correlation.toolCallId",
      ),
    ).not.toThrow();
  });

  it("refuses a record the profile does not have", () => {
    // 2.0.0 is recorded, but by the other profile.
    expect(check({ level: "exact", evidence: [{ artifact: ".capture/probe", version: "2.0.0" }] })).toThrow(
      /no validatedOn record of this profile/,
    );
    expect(check({ level: "exact", evidence: [{ artifact: ".capture/elsewhere", version: "1.0.0" }] })).toThrow(
      /no validatedOn record of this profile/,
    );
  });

  it("refuses a record whose artifact does not exist", () => {
    expect(check({ level: "exact", evidence: [{ artifact: ".capture/missing", version: "1.1.0" }] })).toThrow(
      /the artifact does not exist/,
    );
  });

  it("refuses a record outside the profile's range", () => {
    const adapter = makeFakeAdapter({
      id: "fake",
      profiles: [
        {
          range: ">=1 <2",
          matrix: {
            "tool.before.block": { level: "exact", evidence: [{ artifact: ".capture/probe", version: "2.0.0" }] },
          },
          // Recorded on this profile, at a build another profile covers.
          source: { date: "2026-12-08", validatedOn: [record("1.0.0"), record("2.0.0")] },
        },
        { range: ">=2 <3", matrix: {}, source: { date: "2026-12-08", validatedOn: [record("2.0.0")] } },
      ],
    });
    expect(() => assertCapabilityEvidence(adapter, { fixturesDir, scenarios: SCENARIOS })).toThrow(/outside >=1 <2/);
  });

  it("refuses an unknown scenario, one not covering the cell, one inconclusive here, and one for a field", () => {
    expect(check({ level: "exact", evidence: [{ scenario: "probe-none" }] })).toThrow(/no such scenario/);
    expect(
      check({ level: "exact", evidence: [{ scenario: "probe-block" }] }, "tool.before.correlation.toolCallId"),
    ).toThrow(/not fields/);
    expect(check({ level: "exact", evidence: [{ scenario: "probe-undecided" }] })).toThrow(/inconclusive for fake/);
    const observe = makeFakeAdapter({
      id: "fake",
      profiles: [
        {
          range: ">=1 <2",
          matrix: { "tool.before.observe": { level: "exact", evidence: [{ scenario: "probe-block" }] } },
          source: { date: "2026-12-08", validatedOn: [record("1.0.0")] },
        },
      ],
    });
    expect(() => assertCapabilityEvidence(observe, { fixturesDir, scenarios: SCENARIOS })).toThrow(
      /does not cover the cell/,
    );
  });

  it("checks every profile the adapter declares, not only the one a range resolves", () => {
    const adapter = makeFakeAdapter({
      id: "fake",
      profiles: [
        { range: ">=1 <2", matrix: {}, source: { date: "2026-12-08", validatedOn: [record("1.0.0")] } },
        {
          range: ">=2 <3",
          matrix: { "tool.before.block": { level: "exact", evidence: [{ scenario: "probe-none" }] } },
          source: { date: "2026-12-08", validatedOn: [record("2.0.0")] },
        },
      ],
    });
    expect(() => assertCapabilityEvidence(adapter, { fixturesDir, scenarios: SCENARIOS })).toThrow(
      />=2 <3 tool.before.block/,
    );
  });

  it("resolves artifacts against repositoryRoot when given", () => {
    const options = { fixturesDir: tmpdir(), scenarios: SCENARIOS };
    const adapter = adapterRating({ level: "exact", evidence: [{ artifact: ".capture/probe", version: "1.0.0" }] });
    expect(() => assertCapabilityEvidence(adapter, options)).toThrow(/the artifact does not exist/);
    expect(() => assertCapabilityEvidence(adapter, { ...options, repositoryRoot: root })).not.toThrow();
  });
});
