import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { CapabilityEntry, CapabilityProfile, ValidationRecord } from "@hooknostic/core";

import { assertCapabilityEvidence } from "./capability-evidence.js";
import { makeFakeAdapter } from "./fake-adapter.js";
import type { ScenarioDefinition } from "./scenarios.js";

const SCENARIOS: ScenarioDefinition[] = [
  { id: "probe-block", title: "blocks", covers: ["tool.before.block"], driver: "loopback" },
  { id: "probe-observe", title: "observes", covers: ["tool.before.observe"], driver: "loopback" },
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
  await mkdir(join(root, ".capture", "harness-playback"), { recursive: true });
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

const record = (version: string, extra: Partial<ValidationRecord> = {}): ValidationRecord => ({
  version,
  date: "2026-12-08",
  method: "live-probe",
  artifact: ".capture/probe",
  what: "a probe",
  ...extra,
});

/** A fake whose `>=1 <2` profile rates `cell` with `entry`; a `>=2 <3` profile records 2.0.0. */
function adapterRating(
  entry: CapabilityEntry,
  cell: "tool.before.block" | "tool.before.correlation.toolCallId" = "tool.before.block",
  validatedOn: ValidationRecord[] = [
    record("1.0.0", { id: "probe-1.0" }),
    // A second record of the same session: artifact and version do not identify it.
    record("1.0.0", { method: "doc-derived", what: "the same session's notes" }),
    record("1.1.0", { id: "missing-1.1", artifact: ".capture/missing" }),
    record("1.2.0", { id: "playback-1.2", artifact: ".capture/harness-playback/" }),
    record("1.3.0", { id: "suite-1.3", artifact: "packages/cli/test/harness-playback.test.ts" }),
  ],
) {
  const first: CapabilityProfile = {
    range: ">=1 <2",
    matrix:
      cell === "tool.before.block"
        ? { "tool.before.observe": { level: "exact" }, [cell]: entry }
        : { "tool.before.observe": { level: "exact" } },
    ...(cell === "tool.before.block" ? {} : { fields: { [cell]: entry } }),
    source: { date: "2026-12-08", validatedOn },
  };
  const second: CapabilityProfile = {
    range: ">=2 <3",
    matrix: { "tool.before.observe": { level: "exact" } },
    source: { date: "2026-12-08", validatedOn: [record("2.0.0", { id: "probe-2.0" })] },
  };
  return makeFakeAdapter({ id: "fake", profiles: [first, second] });
}

const check =
  (entry: CapabilityEntry, cell?: Parameters<typeof adapterRating>[1], validatedOn?: ValidationRecord[]) => () =>
    assertCapabilityEvidence(adapterRating(entry, cell, validatedOn), { fixturesDir, scenarios: SCENARIOS });

describe("assertCapabilityEvidence", () => {
  it("accepts a rating with no evidence, a record of its profile by id, and a scenario covering it", () => {
    expect(check({ level: "exact" })).not.toThrow();
    expect(check({ level: "exact", evidence: [{ record: "probe-1.0" }, { scenario: "probe-block" }] })).not.toThrow();
    expect(
      check({ level: "exact", evidence: [{ record: "probe-1.0" }] }, "tool.before.correlation.toolCallId"),
    ).not.toThrow();
  });

  it("refuses a record id the profile does not have", () => {
    // probe-2.0 is recorded, but by the other profile.
    expect(check({ level: "exact", evidence: [{ record: "probe-2.0" }] })).toThrow(
      /no validatedOn record of this profile has that id/,
    );
    expect(check({ level: "exact", evidence: [{ record: "probe" }] })).toThrow(/no validatedOn record/);
  });

  it("refuses ids repeated within a profile, cited or not", () => {
    const twice = [record("1.0.0", { id: "probe-1.0" }), record("1.0.0", { id: "probe-1.0", what: "again" })];
    expect(check({ level: "exact" }, undefined, twice)).toThrow(/ids must be unique within the profile/);
  });

  it("refuses a playback record: the rolling one is rewritten, so playback is cited by scenario", () => {
    expect(check({ level: "exact", evidence: [{ record: "playback-1.2" }] })).toThrow(
      /a playback record is cited by its scenario/,
    );
    // A record naming a playback suite file is one too, as the audit holds.
    expect(check({ level: "exact", evidence: [{ record: "suite-1.3" }] })).toThrow(
      /a playback record is cited by its scenario.*harness-playback\.test\.ts/,
    );
  });

  it("refuses a record whose artifact does not exist, or that names none", () => {
    expect(check({ level: "exact", evidence: [{ record: "missing-1.1" }] })).toThrow(/the artifact does not exist/);
    const bare = [{ id: "bare", version: "1.0.0", date: "2026-12-08", method: "live-probe" as const, what: "x" }];
    expect(check({ level: "exact", evidence: [{ record: "bare" }] }, undefined, bare)).toThrow(/names no artifact/);
  });

  it("refuses a record outside the profile's range", () => {
    const adapter = makeFakeAdapter({
      id: "fake",
      profiles: [
        {
          range: ">=1 <2",
          matrix: { "tool.before.block": { level: "exact", evidence: [{ record: "probe-2.0" }] } },
          // Recorded on this profile, at a build another profile covers.
          source: { date: "2026-12-08", validatedOn: [record("1.0.0"), record("2.0.0", { id: "probe-2.0" })] },
        },
        { range: ">=2 <3", matrix: {}, source: { date: "2026-12-08", validatedOn: [record("2.0.0")] } },
      ],
    });
    expect(() => assertCapabilityEvidence(adapter, { fixturesDir, scenarios: SCENARIOS })).toThrow(/outside >=1 <2/);
  });

  it("refuses an unknown scenario, one not covering the cell, and one inconclusive here", () => {
    expect(check({ level: "exact", evidence: [{ scenario: "probe-none" }] })).toThrow(/no such scenario/);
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

  it("takes a scenario for a field when it covers the field's event", () => {
    const field = "tool.before.correlation.toolCallId" as const;
    expect(check({ level: "exact", evidence: [{ scenario: "probe-observe" }] }, field)).not.toThrow();
    // Covering another cell of the event is not driving it.
    expect(check({ level: "exact", evidence: [{ scenario: "probe-block" }] }, field)).toThrow(
      /does not cover tool\.before\.observe, the field's event/,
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
    const adapter = adapterRating({ level: "exact", evidence: [{ record: "probe-1.0" }] });
    expect(() => assertCapabilityEvidence(adapter, options)).toThrow(/the artifact does not exist/);
    expect(() => assertCapabilityEvidence(adapter, { ...options, repositoryRoot: root })).not.toThrow();
  });
});
