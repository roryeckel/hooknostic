import { describe, expect, it } from "vitest";

import type { CapabilityEntry, CapabilityProfile } from "@hooknostic/core";

import { copilotHarness } from "./harness.js";
import { copilotCapabilityProfiles } from "./profile.js";
import { ratesStopLastMessage } from "./stop-transcript-rating.js";

// CONSTRUCTED profiles, not Copilot's: every real profile rates the field, so
// the real ones cannot show the gate refusing a range. Fake ranges, as
// illustrative version data is everywhere (ADR-0008).
const FIELD = "turn.stop.lastMessage";
const profile = (range: string, entry?: CapabilityEntry): CapabilityProfile => ({
  range,
  source: { date: "2026-01-01", validatedOn: [] },
  matrix: { "turn.stop.observe": { level: "exact" } },
  fields: entry === undefined ? {} : { [FIELD]: entry },
});
const RATED = ">=7.0.0 <8";
const UNRATED = ">=8.0.0 <9";
const REFUSED = ">=9.0.0 <10";
const PROFILES = [
  profile(RATED, { level: "emulated", rationale: "read from a file" }),
  profile(UNRATED),
  profile(REFUSED, { level: "unsupported", rationale: "observed never produced" }),
];

describe("ratesStopLastMessage", () => {
  it("lets a shim read the file only for a range every profile of which rates the field", () => {
    // The whole rated profile, a narrower range in it, and one build of it.
    for (const range of [RATED, ">=7.2.0 <7.5.0", "7.3.1"]) {
      expect(ratesStopLastMessage(range, PROFILES), range).toBe(true);
    }
    // A profile that leaves it unrated, one that rates it unsupported, and a
    // range that reaches from the rated profile into either.
    for (const range of [UNRATED, "8.1.0", REFUSED, "9.4.0", ">=7.0.0 <9", ">=7.5.0 <8.2.0", ">=7.0.0 <10"]) {
      expect(ratesStopLastMessage(range, PROFILES), range).toBe(false);
    }
  });

  it("does not let one read without a range, or for a range no profile covers", () => {
    expect(ratesStopLastMessage(undefined, PROFILES)).toBe(false);
    expect(ratesStopLastMessage(">=11.0.0 <12", PROFILES)).toBe(false);
    expect(ratesStopLastMessage(RATED, [])).toBe(false);
  });

  it("holds for every range Copilot's own profiles cover", () => {
    for (const range of [
      ...copilotCapabilityProfiles.map((entry) => entry.range),
      copilotHarness.recommendedRange,
      copilotHarness.referenceVersion,
    ]) {
      expect(ratesStopLastMessage(range, copilotCapabilityProfiles), range).toBe(true);
    }
    expect(ratesStopLastMessage(undefined, copilotCapabilityProfiles)).toBe(false);
  });
});
