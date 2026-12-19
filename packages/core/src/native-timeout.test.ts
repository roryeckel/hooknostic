import { describe, expect, it } from "vitest";

import type { RuntimePolicy } from "@hooknostic/sdk";

import type { HookIR } from "./ir.js";
import { assertNativeTimeoutFits, hooksByNativeEvent, nativeTimeoutSeconds, rangeWithin } from "./native-timeout.js";

const RUNTIME: Required<RuntimePolicy> = {
  onHookError: "continue",
  timeoutMs: 5_000,
  processAllowanceMs: 5_000,
  contextCharLimit: 16_000,
  notifyCharLimit: 2_000,
};

function ir(partial: Partial<HookIR> & Pick<HookIR, "event" | "id">): HookIR {
  return { index: 0, capabilities: {}, ...partial };
}

const NATIVE: Record<string, string | undefined> = {
  "tool.before": "PreToolUse",
  "turn.stop": "Stop",
  "tool.error": undefined, // no native name on this target
};

describe("hooksByNativeEvent", () => {
  it("groups by native event and drops what the target cannot name", () => {
    const grouped = hooksByNativeEvent(
      [
        ir({ event: "tool.before", id: "a" }),
        ir({ event: "tool.before", id: "b" }),
        ir({ event: "turn.stop", id: "c" }),
        ir({ event: "tool.error", id: "unmapped" }),
      ],
      "any",
      (event) => NATIVE[event],
    );
    expect([...grouped.keys()]).toEqual(["PreToolUse", "Stop"]);
    expect(grouped.get("PreToolUse")?.map((h) => h.id)).toEqual(["a", "b"]);
    // Every returned group is non-empty, which is what lets nativeTimeoutSeconds
    // drop its zero-guard instead of clamping.
    for (const reaching of grouped.values()) expect(reaching.length).toBeGreaterThan(0);
  });

  it("honours target scoping", () => {
    const grouped = hooksByNativeEvent(
      [
        ir({ event: "tool.before", id: "everywhere" }),
        ir({ event: "tool.before", id: "elsewhere", targets: { include: ["other"] } }),
        ir({ event: "turn.stop", id: "not-here", targets: { exclude: ["mine"] } }),
      ],
      "mine",
      (event) => NATIVE[event],
    );
    expect([...grouped.keys()]).toEqual(["PreToolUse"]);
    expect(grouped.get("PreToolUse")?.map((h) => h.id)).toEqual(["everywhere"]);
  });
});

describe("nativeTimeoutSeconds", () => {
  it("covers every hook on the event, not just one", () => {
    // The defect this exists for: sized for one handler, the harness kills the
    // process while the dispatcher is legitimately inside handler two, and the
    // response is absent rather than partial.
    expect(nativeTimeoutSeconds([ir({ event: "tool.before", id: "a" })], RUNTIME)).toBe(10);
    expect(
      nativeTimeoutSeconds([ir({ event: "tool.before", id: "a" }), ir({ event: "tool.before", id: "b" })], RUNTIME),
    ).toBe(15);
  });

  it("adds the process allowance once per event, not once per hook", () => {
    // One dispatcher process serves every hook on the event, so its start is
    // paid once. Adding it per hook would multiply the deadline by the number
    // of guards (17s here, not 7s).
    const two = [
      ir({ event: "tool.before", id: "a", timeoutMs: 1_000 }),
      ir({ event: "tool.before", id: "b", timeoutMs: 1_000 }),
    ];
    expect(nativeTimeoutSeconds(two, RUNTIME)).toBe(7);
  });

  it("takes only the process allowance a harness cap leaves", () => {
    // Codex clamps SessionEnd to 3s. A 2s budget still gets its 1s of start;
    // the handler budgets are not reduced to make room. 3s is the ceiling, and
    // a 5s budget leaves nothing to take -- assertNativeTimeoutFits refuses it.
    expect(
      nativeTimeoutSeconds([ir({ event: "session.end", id: "quick", timeoutMs: 2_000 })], RUNTIME, {
        ceilingSeconds: 3,
      }),
    ).toBe(3);
    expect(
      nativeTimeoutSeconds([ir({ event: "session.end", id: "tight", timeoutMs: 2_900 })], RUNTIME, {
        ceilingSeconds: 3,
      }),
    ).toBe(3);
    expect(
      nativeTimeoutSeconds([ir({ event: "session.end", id: "over", timeoutMs: 5_000 })], RUNTIME, {
        ceilingSeconds: 3,
      }),
    ).toBe(5);
  });

  it("does not spend a loose harness cap as extra allowance", () => {
    // Claude clamps SessionEnd at 60s. Taking the whole headroom under the cap
    // would emit 60s for a 5s hook and hold a wedged teardown for a minute. The
    // allowance is the policy's, or less when the cap leaves less room -- never
    // the cap itself.
    expect(
      nativeTimeoutSeconds([ir({ event: "session.end", id: "claude", timeoutMs: 5_000 })], RUNTIME, {
        ceilingSeconds: 60,
      }),
    ).toBe(10);
    const small: Required<RuntimePolicy> = { ...RUNTIME, processAllowanceMs: 500 };
    expect(
      nativeTimeoutSeconds([ir({ event: "session.end", id: "small", timeoutMs: 1_000 })], small, {
        ceilingSeconds: 60,
      }),
    ).toBe(2);
  });

  it("budgets an adapter's wait before the first handler beside the handlers, not from the allowance", () => {
    // Copilot's stop-transcript wait (ADR-0027): a 500 ms hook under a 500 ms
    // allowance has a 1 s deadline, and a 1 s wait would spend all of it before
    // the handler ran.
    const small: Required<RuntimePolicy> = { ...RUNTIME, processAllowanceMs: 500 };
    const stop = [ir({ event: "turn.stop", id: "stop", timeoutMs: 500 })];
    expect(nativeTimeoutSeconds(stop, small)).toBe(1);
    expect(nativeTimeoutSeconds(stop, small, { gatherMs: 1_000 })).toBe(2);
    expect(nativeTimeoutSeconds(stop, small, { gatherMs: 0 })).toBe(1);
    // Added once, whole, to the default too: 5 s of handler, 5 s of allowance, 1 s of wait.
    expect(nativeTimeoutSeconds([ir({ event: "turn.stop", id: "stop" })], RUNTIME, { gatherMs: 1_000 })).toBe(11);
    // Under a cap it is part of what must fit, as a handler's budget is: the
    // allowance takes what the cap leaves after both.
    expect(nativeTimeoutSeconds(stop, RUNTIME, { ceilingSeconds: 3, gatherMs: 1_000 })).toBe(3);
    expect(nativeTimeoutSeconds(stop, RUNTIME, { ceilingSeconds: 1, gatherMs: 1_000 })).toBe(2);
  });

  it("lets a hook lower its own budget below the global default", () => {
    // The direction the first version got wrong. A `Math.max(total, global)`
    // clamp reads like a zero-guard and is really a floor: under a 900s global
    // these two 50ms guards would have emitted 901s, making per-hook budgets
    // inert in exactly the direction they exist for. The start-up allowance is
    // not a floor on the handler budgets -- 100ms of handler stays 100ms.
    const generous: Required<RuntimePolicy> = { ...RUNTIME, timeoutMs: 900_000 };
    const guards = [
      ir({ event: "tool.before", id: "grep", timeoutMs: 50 }),
      ir({ event: "tool.before", id: "pyright", timeoutMs: 50 }),
    ];
    expect(nativeTimeoutSeconds(guards, generous)).toBe(6);
  });

  it("raises one hook without inflating its neighbour", () => {
    const mixed = [ir({ event: "turn.stop", id: "lint", timeoutMs: 330_000 }), ir({ event: "turn.stop", id: "quick" })];
    expect(nativeTimeoutSeconds(mixed, RUNTIME)).toBe(340);
  });

  it("falls back to the policy budget for hooks that declare none", () => {
    expect(
      nativeTimeoutSeconds(
        [ir({ event: "turn.stop", id: "declared", timeoutMs: 1_000 }), ir({ event: "turn.stop", id: "inherits" })],
        RUNTIME,
      ),
    ).toBe(11);
  });
});

describe("assertNativeTimeoutFits", () => {
  const CEILINGS = { SessionEnd: 3 };

  it("refuses a budget the harness will not grant", () => {
    // codex-cli clamps SessionEnd to 3s (SESSION_END_MAX_TIMEOUT_SEC). Asking
    // for 6 and being given 3 kills the dispatch before it answers -- the same
    // failure nativeTimeoutSeconds prevents, arriving from the other side.
    expect(() => assertNativeTimeoutFits("SessionEnd", 6, CEILINGS, "codex-cli")).toThrow(/grants at most 3s/);
  });

  it("names the fix, not just the problem", () => {
    expect(() => assertNativeTimeoutFits("SessionEnd", 6, CEILINGS, "codex-cli")).toThrow(/Lower the hooks' timeoutMs/);
  });

  it("allows a budget at the ceiling, and any event without one", () => {
    expect(() => assertNativeTimeoutFits("SessionEnd", 3, CEILINGS, "codex-cli")).not.toThrow();
    expect(() => assertNativeTimeoutFits("PreToolUse", 901, CEILINGS, "codex-cli")).not.toThrow();
  });
});

// Ranges read as capability resolution reads them (ADR-0043, amendment of
// 2026-12-15). Fake versions: no harness is meant.
describe("rangeWithin", () => {
  it("holds a prerelease target whose builds the range holds", () => {
    // node-semver's subset refuses these: the supported range names no
    // prerelease on the target's MAJOR.MINOR.PATCH.
    expect(rangeWithin("1.2.0-beta.1", ">=1.0.0")).toBe(true);
    expect(rangeWithin(">=1.2.0-beta.1 <1.3.0", ">=1.0.0 <2")).toBe(true);
    expect(rangeWithin("1.4.0-next.3", ">=1.2 <1.5")).toBe(true);
  });

  it("refuses a prerelease of the build the range starts at, or of one above it", () => {
    // A prerelease comes before its release, and the evidence starts on the release.
    expect(rangeWithin("1.0.0-beta", ">=1.0.0")).toBe(false);
    expect(rangeWithin("1.2.0-rc.1", ">=1.2")).toBe(false);
    expect(rangeWithin("2.0.0-beta.1", ">=1.0.0 <2")).toBe(false);
    expect(rangeWithin(">=1.2.0-beta.1", ">=1.0.0 <2")).toBe(false);
  });

  it("keeps the subset reading for stable targets", () => {
    expect(rangeWithin(">=1.2", ">=1.0.0")).toBe(true);
    expect(rangeWithin("<2", "<2.0.0-0")).toBe(true);
    expect(rangeWithin(">=0.9", ">=1.0.0")).toBe(false);
    expect(rangeWithin(">=1.2", ">=1.0.0 <2")).toBe(false);
  });

  it("reads a stable upper bound as its stable builds, as resolution does", () => {
    // node-semver's subset refuses this: `<2.0.0` admits 2.0.0's prereleases
    // under its reading of `<2` as `<2.0.0-0`. Neither range names one.
    expect(rangeWithin(">=1.2.0 <2.0.0", ">=1 <2")).toBe(true);
  });

  it("holds a prerelease across adjacent arms, and refuses one in a gap", () => {
    // Needs both arms, and the 1.2.0 prereleases where they meet.
    expect(rangeWithin(">=1.1.0-beta.1 <1.3", ">=1.0 <1.2 || >=1.2 <2")).toBe(true);
    expect(rangeWithin("1.2.5-beta.1", ">=1.0 <1.2 || >=1.3 <2")).toBe(false);
  });

  it("refuses a target that is not a range, or holds no build, and any target of a supported range that is not one", () => {
    expect(rangeWithin("not a range", ">=1.0.0")).toBe(false);
    expect(rangeWithin(">1.2.0 <1.2.1", ">=1.0.0")).toBe(false);
    expect(rangeWithin("1.2.3", "not a range")).toBe(false);
  });

  it("answers for a valid range whose prerelease-inclusive parse node-semver refuses", () => {
    // With prereleases included, node-semver writes this hyphen range's upper
    // bound as the next patch, past the largest one it accepts.
    expect(rangeWithin("1.2.3", "1.2.3 - 1.2.9007199254740991")).toBe(true);
  });
});
