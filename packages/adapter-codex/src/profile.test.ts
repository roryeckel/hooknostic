import { describe, expect, it } from "vitest";

import type { CapabilityProfile, ValidationRecord } from "@hooknostic/core";
import { rangeCoversVersion } from "@hooknostic/core";

import {
  CODEX_MODEL_REQUEST_NO_TOOL_CWD_RANGE,
  CODEX_TOOL_CWD_RANGE,
  codexCapabilityProfiles,
  placeRollingRecord,
} from "./profile.js";

const rolling = (version: string): ValidationRecord => ({
  version,
  date: "2026-12-13",
  method: "live-probe",
  artifact: ".capture/harness-playback",
  what: "scheduled model-free playback vs a newer build",
});
const captured: ValidationRecord = {
  version: "0.174.0",
  date: "2026-12-08",
  method: "captured",
  artifact: "fixtures/codex/0.148",
  what: "a capture",
};
const profile = (range: string, validatedOn: ValidationRecord[]): CapabilityProfile => ({
  range,
  source: { date: "2026-12-13", validatedOn },
  matrix: {},
});

describe("the rolling playback record (ADR-0009)", () => {
  // Its marker region sits in the profile for every model-request build but
  // 0.175.0, where scripts/record-playback-validation.mjs rewrites it; a watch
  // pinned to 0.175.0 records that build, and inspect for 0.175.0 must show it.
  it("lands in the profile covering the build it records", () => {
    const holder = (version: string) =>
      placeRollingRecord([
        profile(CODEX_MODEL_REQUEST_NO_TOOL_CWD_RANGE, [captured, rolling(version)]),
        profile(CODEX_TOOL_CWD_RANGE, []),
      ]).map((placed) => placed.source.validatedOn.map((record) => record.version));
    expect(holder("0.175.0")).toEqual([["0.174.0"], ["0.175.0"]]);
    expect(holder("0.177.4")).toEqual([["0.174.0", "0.177.4"], []]);
    expect(holder("0.174.0")).toEqual([["0.174.0", "0.174.0"], []]);
    // A record no profile covers stays where it is; the recorder refuses one.
    expect(holder("1.2.0")).toEqual([["0.174.0", "1.2.0"], []]);
  });

  it("moves only the rolling record, not a cited playback-artifact record", () => {
    const cited = { ...rolling("0.175.0"), id: "a-cited-record" };
    const placed = placeRollingRecord([
      profile(CODEX_MODEL_REQUEST_NO_TOOL_CWD_RANGE, [cited]),
      profile(CODEX_TOOL_CWD_RANGE, []),
    ]);
    expect(placed[0]!.source.validatedOn).toEqual([cited]);
    expect(placed[1]!.source.validatedOn).toEqual([]);
  });

  it("is in the profile covering its build in the shipped profiles", () => {
    const rollingRecords = codexCapabilityProfiles.flatMap((candidate) =>
      candidate.source.validatedOn
        .filter((record) => record.artifact === ".capture/harness-playback" && record.id === undefined)
        .map((record) => ({ record, range: candidate.range })),
    );
    expect(rollingRecords).toHaveLength(1);
    const [{ record, range }] = rollingRecords as [{ record: ValidationRecord; range: string }];
    expect(rangeCoversVersion(range, record.version), `${record.version} in ${range}`).toBe(true);
  });
});
