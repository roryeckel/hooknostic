// The OpenCode v2 route playbacks' decision and lane line (opencode-v2-routes.ts),
// without a harness: a build pinned at or above a route's first build drives
// it, and a passing run prints what it ran, or fails.
import { describe, expect, it } from "vitest";

import { parsePhases, type PhaseRecord, routeLine, routePlan } from "./opencode-v2-routes.js";

const done = (...phases: string[]): PhaseRecord[] =>
  phases.flatMap((phase) => [
    { phase, status: "started" as const },
    { phase, status: "completed" as const },
  ]);

describe("routePlan", () => {
  it("drives a build at or above the route's first build", () => {
    expect(routePlan("approval", "2.0.29", "2.0.29")).toEqual({ drive: true });
    expect(routePlan("approval", "2.4.6", "2.0.29")).toEqual({ drive: true });
    expect(routePlan("prompt-context", "2.4.6", "2.2.0")).toEqual({ drive: true });
  });

  it("names the build it does not drive below that, so the lane log shows the early return", () => {
    expect(routePlan("approval", "2.0.17", "2.0.29")).toEqual({
      drive: false,
      line: "[opencode-v2 route] approval: not driven: build 2.0.17 is below 2.0.29, where the route is first claimed",
    });
  });

  it("refuses what is not a version instead of choosing", () => {
    expect(() => routePlan("approval", "latest", "2.0.29")).toThrow(/not a version/);
  });
});

describe("routeLine", () => {
  const passing = {
    pinned: "2.4.6",
    version: "2.4.6",
    reported: "opencode v2.4.6\n",
    phases: done("prepare-project", "native-version", "native-lifecycle"),
  };

  it("names the pinned build, what the drive ran and the completed phases", () => {
    expect(routeLine("approval", passing)).toBe(
      '[opencode-v2 route] approval: passed; HOOKNOSTIC_PLAYBACK_VERSION=2.4.6; the drive ran "opencode v2.4.6"; ' +
        "completed: prepare-project, native-version, native-lifecycle",
    );
  });

  it("fails unless native-version and native-lifecycle completed", () => {
    const started = [...done("native-version"), { phase: "native-lifecycle", status: "started" as const }];
    expect(() => routeLine("approval", { ...passing, phases: started })).toThrow(
      /native-lifecycle phase did not complete/,
    );
    expect(() => routeLine("approval", { ...passing, phases: done("native-lifecycle") })).toThrow(
      /native-version phase did not complete/,
    );
  });

  it("fails when the drive ran another build than the test asked for", () => {
    expect(() => routeLine("prompt-context", { ...passing, reported: "opencode v2.0.17" })).toThrow(
      /not opencode v2.4.6/,
    );
  });

  it("reads phases.jsonl as the drive appends it", () => {
    expect(
      parsePhases(
        '{"phase":"native-lifecycle","status":"started"}\n{"phase":"native-lifecycle","status":"completed"}\n',
      ),
    ).toMatchObject([{ status: "started" }, { status: "completed" }]);
  });
});
