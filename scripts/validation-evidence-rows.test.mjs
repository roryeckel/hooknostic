import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  CODEX_MODEL_REQUEST_NO_TOOL_CWD_RANGE,
  CODEX_TOOL_CWD_RANGE,
  codexCapabilityProfiles,
  placeRollingRecord,
} from "../packages/adapter-codex/src/profile.ts";
import { harnessLanes } from "./harness-lanes.mjs";
import { assertValidationOnly } from "./merge-harness-watch.mjs";
import { rewriteRollingRecord, ROLLING_WHAT } from "./record-playback-validation.mjs";
import { isRollingPlaybackRecord, validationEvidenceRows } from "./validation-evidence-rows.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PROFILE_PATH = harnessLanes.codex.module.slice(3);
const PROFILE_SOURCE = readFileSync(join(ROOT, PROFILE_PATH), "utf8");
const DOC = "docs/harness-support.md";

/** The shipped Codex profiles as they would be after the recorder wrote this rolling record. */
const profilesWith = ({ version, date }) =>
  placeRollingRecord(
    codexCapabilityProfiles.map((profile) => ({
      ...profile,
      source: {
        ...profile.source,
        validatedOn: profile.source.validatedOn.map((record) =>
          isRollingPlaybackRecord(record) ? { ...record, version, date } : record,
        ),
      },
    })),
  );
const docWith = (rolling) => ["prefix", ...validationEvidenceRows(profilesWith(rolling)), "suffix", ""].join("\n");

describe("the rolling playback row in docs/harness-support.md", () => {
  it("is printed last, once, whichever profile holds it", () => {
    const record = (version, extra = {}) => ({
      version,
      date: "2026-12-14",
      method: "captured",
      what: version,
      ...extra,
    });
    const rolling = {
      version: "1.1.0",
      date: "2026-12-14",
      method: "live-probe",
      artifact: ".capture/harness-playback",
      what: ROLLING_WHAT,
    };
    const shared = record("1.0.0");
    const rows = validationEvidenceRows([
      { source: { validatedOn: [shared, rolling] } },
      { source: { validatedOn: [shared, record("1.2.0")] } },
    ]);
    expect(rows).toHaveLength(3);
    expect(rows.map((row) => row.split(" | ")[0].slice(2))).toEqual(["1.0.0", "1.2.0", "1.1.0"]);
    // A cited playback record (it has an id) is an ordinary row.
    expect(isRollingPlaybackRecord({ ...rolling, id: "cited" })).toBe(false);
  });

  // The recorder's update for a build crossing into or out of Codex's rated
  // tool.cwd profile must pass the coordinator's own diff gate.
  it.each([
    ["into the rated profile", "0.174.0", "0.175.0"],
    ["out of the rated profile", "0.175.0", "0.176.0"],
    ["beside it", "0.174.0", "0.176.0"],
  ])("lets the coordinator accept a recorder update %s", (_label, from, to) => {
    const before = { version: from, date: "2026-12-07" };
    const after = { version: to, date: "2026-12-14" };
    expect(() =>
      assertValidationOnly({
        harness: "codex",
        version: after.version,
        date: after.date,
        files: [PROFILE_PATH, DOC],
        beforeProfile: rewriteRollingRecord(PROFILE_SOURCE, before),
        afterProfile: rewriteRollingRecord(PROFILE_SOURCE, after),
        beforeDoc: docWith(before),
        afterDoc: docWith(after),
      }),
    ).not.toThrow();
  });

  it("still puts the record in the profile covering its build, for inspect", () => {
    const holder = (version) =>
      profilesWith({ version, date: "2026-12-14" }).find((profile) =>
        profile.source.validatedOn.some(isRollingPlaybackRecord),
      )?.range;
    expect(holder("0.175.0")).toBe(CODEX_TOOL_CWD_RANGE);
    expect(holder("0.176.0")).toBe(CODEX_MODEL_REQUEST_NO_TOOL_CWD_RANGE);
  });
});
