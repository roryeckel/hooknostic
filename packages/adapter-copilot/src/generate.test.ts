import { describe, expect, it } from "vitest";

import type { CapabilityProfile } from "@hooknostic/core";
import { buildPluginIR } from "@hooknostic/core";
import { block, definePlugin, hook } from "@hooknostic/sdk";

import { COPILOT_NATIVE_EVENT, copilotGathersStopTranscript, generateCopilotArtifacts } from "./generate.js";
import { copilotHarness } from "./harness.js";
import { copilotAdapter } from "./index.js";
import { copilotCapabilityProfiles } from "./profile.js";
import { projectIntegration } from "./project.js";
import { STOP_TRANSCRIPT_NATIVE_EVENT, STOP_TRANSCRIPT_WAIT_MS } from "./transcript-read.js";

const PACKAGE_TARGET = {
  id: "copilot",
  version: copilotHarness.recommendedRange,
  delivery: "package" as const,
  output: "./dist/copilot",
};
const PROJECT_TARGET = { ...PACKAGE_TARGET, delivery: "project" as const };
const BUNDLE = { code: "// bundled runtime placeholder\n" };
const OPTIONS = {
  runtime: {
    onHookError: "continue" as const,
    timeoutMs: 5_000,
    processAllowanceMs: 5_000,
    contextCharLimit: 16_000,
    notifyCharLimit: 2_000,
  },
};

function exampleIR() {
  const { ir, diagnostics } = buildPluginIR(
    definePlugin({
      name: "portable-copilot-hooks",
      version: "1.2.3",
      description: "Example",
      hooks: [
        hook("tool.before", {
          id: "protect-shell",
          match: { kind: "shell" },
          capabilities: { "tool.before.block": "required" },
          async run() {
            return block("no");
          },
        }),
        hook("session.start", { id: "ctx", capabilities: { "session.start.context.add": "required" }, async run() {} }),
        hook("tool.before", { id: "second-tool-hook", async run() {} }),
        hook("turn.stop", {
          id: "claude-only",
          targets: { include: ["claude"] },
          async run() {},
        }),
      ],
    }),
  );
  expect(diagnostics).toEqual([]);
  return ir!;
}

describe("generateCopilotArtifacts", () => {
  it("emits an Agent Plugins package with hooks under com.github.copilot", () => {
    const artifacts = generateCopilotArtifacts(exampleIR(), PACKAGE_TARGET, BUNDLE, OPTIONS);
    expect(artifacts.map((artifact) => artifact.path)).toEqual([
      "plugin.json",
      "com.github.copilot/hooks/hooks.json",
      "runtime/hooknostic.mjs",
    ]);
    expect(JSON.parse(artifacts[0]!.contents as string)).toEqual({
      $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
      name: "portable-copilot-hooks",
      version: "1.2.3",
      description: "Example",
    });

    const hooks = JSON.parse(artifacts[1]!.contents as string);
    // Two tool.before hooks share ONE preToolUse dispatcher; the excluded
    // turn.stop hook contributes no agentStop entry for this target.
    expect(Object.keys(hooks.hooks).sort()).toEqual(["preToolUse", "sessionStart"]);
    expect(hooks.hooks.preToolUse).toHaveLength(1);
    expect(hooks.hooks.preToolUse[0]).not.toHaveProperty("matcher");
    expect(hooks.hooks.preToolUse[0]).toEqual({
      type: "command",
      exec: "node",
      args: ["${PLUGIN_ROOT}/runtime/hooknostic.mjs", "preToolUse"],
      // Two hooks reach preToolUse, each with its own 5s budget, plus the 5s
      // process allowance.
      timeoutSec: 15,
    });
    expect(hooks.hooks.sessionStart[0].timeoutSec).toBe(10);
    expect(artifacts[2]!.contents).toBe(BUNDLE.code);
  });

  it("emits a project hooks document whose runtime argument sync rewrites", () => {
    const artifacts = generateCopilotArtifacts(exampleIR(), PROJECT_TARGET, BUNDLE, OPTIONS);
    expect(artifacts.map((artifact) => artifact.path)).toEqual(["hooks/hooknostic.json", "runtime/hooknostic.mjs"]);
    const integration = projectIntegration(artifacts, "dist/copilot");
    expect(integration.files.map((file) => file.path)).toEqual([".github/hooks/hooknostic.json"]);
    const written = JSON.parse(integration.files[0]!.contents as string);
    expect(written.hooks.preToolUse[0].args).toEqual(["dist/copilot/runtime/hooknostic.mjs", "preToolUse"]);
    // The compiled artifact itself is untouched; the relocation is the sync's.
    expect(JSON.parse(artifacts[0]!.contents as string).hooks.preToolUse[0].args[0]).toBe("runtime/hooknostic.mjs");
    expect(integration.guidance.join(" ")).toMatch(/project root/);
    expect(integration.guidance.join(" ")).toMatch(/trust/i);
  });

  it("keeps a root output's runtime argument relative to the project root", () => {
    const artifacts = generateCopilotArtifacts(exampleIR(), { ...PROJECT_TARGET, output: "." }, BUNDLE, OPTIONS);
    const written = JSON.parse(projectIntegration(artifacts, ".").files[0]!.contents as string);
    expect(written.hooks.preToolUse[0].args[0]).toBe("runtime/hooknostic.mjs");
  });

  it("passes its own artifact validation on both deliveries", async () => {
    const adapter = copilotAdapter();
    for (const target of [PACKAGE_TARGET, PROJECT_TARGET]) {
      const diagnostics = await adapter.validateArtifacts!(
        generateCopilotArtifacts(exampleIR(), target, BUNDLE, OPTIONS),
        target,
      );
      expect(diagnostics, target.delivery).toEqual([]);
    }
  });

  it("rejects a malformed hooks document", async () => {
    const adapter = copilotAdapter();
    const artifacts = generateCopilotArtifacts(exampleIR(), PACKAGE_TARGET, BUNDLE, OPTIONS);
    const hooks = JSON.parse(artifacts[1]!.contents as string);
    hooks.version = 2;
    artifacts[1] = { ...artifacts[1]!, contents: `${JSON.stringify(hooks)}\n` };
    const diagnostics = await adapter.validateArtifacts!(artifacts, PACKAGE_TARGET);
    expect(diagnostics.map((diagnostic) => diagnostic.code)).toEqual(["HN301"]);
  });

  it("rejects a package manifest name Agent Plugins will not load", async () => {
    const adapter = copilotAdapter();
    const { ir, diagnostics } = buildPluginIR(
      definePlugin({ name: "Invalid Name", hooks: [hook("session.start", { id: "start", async run() {} })] }),
    );
    expect(diagnostics).toEqual([]);
    const artifacts = generateCopilotArtifacts(ir!, PACKAGE_TARGET, BUNDLE, OPTIONS);
    const reported = await adapter.validateArtifacts!(artifacts, PACKAGE_TARGET);
    expect(reported.map((diagnostic) => diagnostic.code)).toEqual(["HN301"]);
    expect(reported[0]?.message).toContain("not a valid Agent Plugins name");
  });

  it("is deterministic", () => {
    expect(generateCopilotArtifacts(exampleIR(), PACKAGE_TARGET, BUNDLE, OPTIONS)).toEqual(
      generateCopilotArtifacts(exampleIR(), PACKAGE_TARGET, BUNDLE, OPTIONS),
    );
  });

  it("declares a native event for every canonical event the harness has", () => {
    expect(Object.keys(COPILOT_NATIVE_EVENT).sort()).toEqual(
      [
        "agent.start",
        "agent.stop",
        "context.compact.after",
        "context.compact.before",
        "model.request.before",
        "permission.request",
        "prompt.before",
        "session.end",
        "session.start",
        "tool.after",
        "tool.before",
        "tool.error",
        "turn.stop",
      ].sort(),
    );
    expect(COPILOT_NATIVE_EVENT["model.request.before"]).toBeUndefined();
    expect(COPILOT_NATIVE_EVENT["context.compact.after"]).toBeUndefined();
  });

  it("resolves the 1.x profile and reports HN203 outside it", () => {
    const adapter = copilotAdapter();
    expect(adapter.capabilities(PACKAGE_TARGET).diagnostics).toEqual([]);
    expect(adapter.capabilities({ ...PACKAGE_TARGET, version: ">=2" }).diagnostics[0]?.code).toBe("HN203");
  });
});

// The shim may wait up to its bound for the stop transcript before any handler
// runs (ADR-0027). The deadline budgets that wait where the shim will make it,
// and nowhere else.
describe("the agentStop entry's deadline", () => {
  /** A 500 ms handler budget under a 500 ms allowance: a 1 s deadline, all of which the wait could spend. */
  const SMALL = { runtime: { ...OPTIONS.runtime, processAllowanceMs: 500 } };
  const stop = (id: string, extra: Record<string, unknown> = {}) =>
    hook("turn.stop", { id, timeoutMs: 500, ...extra, async run() {} });
  const DECLARES = { fields: ["lastMessage"] as const };
  function irOf(...hooks: Parameters<typeof definePlugin>[0]["hooks"]) {
    const { ir, diagnostics } = buildPluginIR(definePlugin({ name: "stop-deadline", hooks }));
    expect(diagnostics).toEqual([]);
    return ir!;
  }
  const deadlines = (
    ir: ReturnType<typeof irOf>,
    options = SMALL,
    target: typeof PACKAGE_TARGET | typeof PROJECT_TARGET = PACKAGE_TARGET,
    profiles?: CapabilityProfile[],
  ): Record<string, number> => {
    const artifacts = generateCopilotArtifacts(ir, target, BUNDLE, options, profiles);
    const document = artifacts.find((artifact) => artifact.path.endsWith(".json") && artifact.path !== "plugin.json")!;
    const { hooks } = JSON.parse(document.contents as string) as { hooks: Record<string, { timeoutSec: number }[]> };
    return Object.fromEntries(Object.entries(hooks).map(([event, entries]) => [event, entries[0]!.timeoutSec]));
  };

  it("adds the wait when a reaching turn.stop hook declares the field and the range rates it", () => {
    expect(STOP_TRANSCRIPT_WAIT_MS).toBe(1_000);
    for (const target of [PACKAGE_TARGET, PROJECT_TARGET]) {
      // 500 ms of handler, 500 ms of allowance, and the reader's bound.
      expect(deadlines(irOf(stop("reads", DECLARES)), SMALL, target), target.delivery).toEqual({ agentStop: 2 });
    }
    // On the default allowance too: 5 s, the hook's own 500 ms, and the bound, rounded up.
    expect(deadlines(irOf(stop("reads", DECLARES)), OPTIONS)).toEqual({ agentStop: 7 });
    expect(deadlines(irOf(stop("plain")), OPTIONS)).toEqual({ agentStop: 6 });
    // Once for the event, however many hooks declare it.
    expect(deadlines(irOf(stop("reads", DECLARES), stop("too", DECLARES), stop("plain")), SMALL)).toEqual({
      agentStop: Math.ceil((3 * 500 + 500 + STOP_TRANSCRIPT_WAIT_MS) / 1_000),
    });
  });

  it("leaves the deadline as it was for a hook that does not declare the field", () => {
    expect(deadlines(irOf(stop("plain")))).toEqual({ agentStop: 1 });
    expect(deadlines(irOf(stop("plain"), stop("other")))).toEqual({ agentStop: 2 });
    // A declaration that does not reach this target asks nothing of it.
    const elsewhere = stop("elsewhere", { ...DECLARES, targets: { exclude: ["copilot"] } });
    expect(deadlines(irOf(stop("plain"), elsewhere))).toEqual({ agentStop: 1 });
  });

  it("leaves the deadline as it was for a range that does not rate the field", () => {
    // CONSTRUCTED profiles, not Copilot's, as in stop-transcript-rating.test.ts:
    // every real profile rates the field. Fake ranges (ADR-0008).
    const profile = (range: string, rated: boolean): CapabilityProfile => ({
      range,
      source: { date: "2026-01-01", validatedOn: [] },
      matrix: { "turn.stop.observe": { level: "exact" } },
      fields: rated ? { "turn.stop.lastMessage": { level: "emulated", rationale: "read from a file" } } : {},
    });
    const profiles = [profile(">=7.0.0 <8", true), profile(">=8.0.0 <9", false)];
    const at = (version: string) =>
      deadlines(irOf(stop("reads", DECLARES)), SMALL, { ...PACKAGE_TARGET, version }, profiles);
    expect(at(">=7.0.0 <8")).toEqual({ agentStop: 2 });
    expect(at(">=8.0.0 <9")).toEqual({ agentStop: 1 });
    // A range that reaches a profile that does not rate it is one the shim does not read for.
    expect(at(">=7.5.0 <8.5.0")).toEqual({ agentStop: 1 });
    expect(at(">=11.0.0 <12")).toEqual({ agentStop: 1 });
  });

  it("adds it to agentStop alone", () => {
    const ir = irOf(
      stop("reads", DECLARES),
      hook("tool.before", { id: "tool", timeoutMs: 500, async run() {} }),
      hook("agent.stop", { id: "sub", timeoutMs: 500, fields: ["lastMessage"], async run() {} }),
      hook("session.end", { id: "end", timeoutMs: 500, async run() {} }),
    );
    expect(deadlines(ir)).toEqual({ agentStop: 2, preToolUse: 1, subagentStop: 1, sessionEnd: 1 });
  });

  it("decides the wait from the build's hooks, its target and its range", () => {
    const hooks = irOf(stop("reads", DECLARES)).hooks;
    const range = copilotHarness.recommendedRange;
    expect(STOP_TRANSCRIPT_NATIVE_EVENT).toBe("agentStop");
    expect(COPILOT_NATIVE_EVENT["turn.stop"]).toBe(STOP_TRANSCRIPT_NATIVE_EVENT);
    expect(copilotGathersStopTranscript(hooks, "copilot", range)).toBe(true);
    expect(copilotGathersStopTranscript(hooks, "copilot", range, copilotCapabilityProfiles)).toBe(true);
    // No hooks to ask (a shim bundled without an IR), none that declares, no range, no rating.
    expect(copilotGathersStopTranscript(undefined, "copilot", range)).toBe(false);
    expect(copilotGathersStopTranscript([], "copilot", range)).toBe(false);
    expect(copilotGathersStopTranscript(irOf(stop("plain")).hooks, "copilot", range)).toBe(false);
    expect(copilotGathersStopTranscript(hooks, "copilot", undefined)).toBe(false);
    expect(copilotGathersStopTranscript(hooks, "copilot", range, [])).toBe(false);
    // A declaration on another event, or one that does not reach this target, is not the stop's.
    const sub = hook("agent.stop", { id: "sub", fields: ["lastMessage"], async run() {} });
    expect(copilotGathersStopTranscript(irOf(stop("plain"), sub).hooks, "copilot", range)).toBe(false);
    const elsewhere = stop("elsewhere", { ...DECLARES, targets: { exclude: ["copilot"] } });
    expect(copilotGathersStopTranscript(irOf(stop("plain"), elsewhere).hooks, "copilot", range)).toBe(false);
    expect(copilotGathersStopTranscript(irOf(stop("plain"), elsewhere).hooks, "another-target", range)).toBe(true);
  });

  it("builds a shim that waits exactly where the deadline holds the wait", () => {
    // One decision for both: the entry's flag and the agentStop entry's
    // second, from the same IR. A shim that waited in a build that did not
    // budget the wait would spend the handlers' time and the allowance.
    const elsewhere = stop("elsewhere", { ...DECLARES, targets: { exclude: ["copilot"] } });
    const sub = hook("agent.stop", { id: "sub", timeoutMs: 500, fields: ["lastMessage"], async run() {} });
    const builds: [string, ReturnType<typeof irOf>, string | undefined, boolean][] = [
      ["a hook that declares the field", irOf(stop("reads", DECLARES)), PACKAGE_TARGET.version, true],
      ["one that declares beside one that does not", irOf(stop("plain"), stop("reads", DECLARES)), "1.0.129", true],
      ["no hook that declares it", irOf(stop("plain")), PACKAGE_TARGET.version, false],
      ["a declaration that does not reach the target", irOf(stop("plain"), elsewhere), PACKAGE_TARGET.version, false],
      ["a declaration on a subagent's stop", irOf(stop("plain"), sub), PACKAGE_TARGET.version, false],
      ["a range no profile covers", irOf(stop("reads", DECLARES)), ">=11.0.0 <12", false],
    ];
    for (const [name, ir, version, waits] of builds) {
      const entry = copilotAdapter().shimEntry!({
        targetId: "copilot",
        entryImportPath: "./hooks.ts",
        capabilities: {},
        minimumCapabilityLevel: "exact",
        policy: { onHookError: "continue", timeoutMs: 500, contextCharLimit: 10_000, notifyCharLimit: 1_000 },
        ...(version === undefined ? {} : { targetRange: version }),
        hooks: ir.hooks,
      });
      expect(/^ {2}stopTranscript: true,$/m.test(entry), name).toBe(waits);
      const target = { ...PACKAGE_TARGET, ...(version === undefined ? {} : { version }) };
      const budgets = ir.hooks.filter((each) => each.event === "turn.stop" && each.id !== "elsewhere").length * 500;
      // 500 ms of allowance beside the handlers' budgets, and the reader's bound where the shim waits.
      expect(deadlines(ir, SMALL, target)["agentStop"], name).toBe(
        Math.ceil((budgets + 500 + (waits ? STOP_TRANSCRIPT_WAIT_MS : 0)) / 1_000),
      );
    }
  });
});
