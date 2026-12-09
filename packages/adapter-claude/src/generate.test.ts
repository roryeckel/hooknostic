import { describe, expect, it } from "vitest";

import { buildPluginIR } from "@hooknostic/core";
import { block, definePlugin, hook, HOOK_EVENT_NAMES, replaceInput } from "@hooknostic/sdk";

import { CLAUDE_NATIVE_EVENT, CLAUDE_ON_FAILURE_BLOCK_EVENTS, generateClaudeArtifacts } from "./generate.js";
import { claudeHarness } from "./harness.js";
import { claudeAdapter } from "./index.js";
import { projectIntegration } from "./project.js";

const TARGET = {
  id: "claude",
  version: claudeHarness.recommendedRange,
  delivery: "package" as const,
  output: "./dist/claude",
};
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
      name: "portable-repo-hooks",
      version: "1.2.3",
      description: "Example",
      hooks: [
        hook("tool.before", {
          id: "protect-shell",
          match: { kind: "shell" },
          capabilities: {
            "tool.before.block": "required",
            "tool.before.input.replace": "optional",
          },
          async run(_e, ctx) {
            if (ctx.capabilities.has("tool.before.input.replace")) return replaceInput({});
            return block("no");
          },
        }),
        hook("session.start", { id: "ctx", async run() {} }),
        hook("tool.before", {
          id: "second-tool-hook",
          async run() {},
        }),
        hook("turn.stop", {
          id: "opencode-only",
          targets: { include: ["opencode"] },
          async run() {},
        }),
      ],
    }),
  );
  expect(diagnostics).toEqual([]);
  return ir!;
}

describe("generateClaudeArtifacts", () => {
  it("emits a self-contained plugin artifact with one dispatcher per used native event", () => {
    const artifacts = generateClaudeArtifacts(exampleIR(), TARGET, BUNDLE, OPTIONS);
    expect(artifacts.map((a) => a.path)).toEqual([
      ".claude-plugin/plugin.json",
      "hooks/hooks.json",
      "runtime/hooknostic.mjs",
    ]);

    const pluginJson = JSON.parse(artifacts[0]!.contents as string);
    expect(pluginJson).toEqual({
      name: "portable-repo-hooks",
      version: "1.2.3",
      description: "Example",
    });

    const hooksJson = JSON.parse(artifacts[1]!.contents as string);
    // two tool.before hooks → ONE PreToolUse dispatcher; excluded turn.stop
    // hook contributes no Stop entry for this target.
    expect(Object.keys(hooksJson.hooks)).toEqual(["PreToolUse", "SessionStart"]);
    expect(hooksJson.hooks.PreToolUse).toHaveLength(1);
    // second-tool-hook has no match, so every tool must still reach the dispatcher.
    expect(hooksJson.hooks.PreToolUse[0]).not.toHaveProperty("matcher");
    const command = hooksJson.hooks.PreToolUse[0].hooks[0];
    // exec form: command + args array, no shell string interpolation.
    expect(command).toEqual({
      type: "command",
      command: "node",
      args: ["${CLAUDE_PLUGIN_ROOT}/runtime/hooknostic.mjs"],
      // Two hooks reach PreToolUse and the dispatcher runs both, each under its
      // own budget -- so the native ceiling covers the pair (2 x 5s) plus the
      // process allowance (5s), not one of them. Sized for a single hook, the
      // harness killed the process mid-dispatch and the response was not
      // partial but absent.
      timeout: 15,
    });
    // SessionStart has one hook, so it keeps the single-hook ceiling.
    expect(hooksJson.hooks.SessionStart[0].hooks[0].timeout).toBe(10);

    expect(artifacts[2]!.contents).toBe(BUNDLE.code);
  });

  it("passes its own artifact validation", async () => {
    const adapter = claudeAdapter();
    const artifacts = generateClaudeArtifacts(exampleIR(), TARGET, BUNDLE, OPTIONS);
    const diagnostics = await adapter.validateArtifacts!(artifacts, TARGET);
    expect(diagnostics).toEqual([]);
  });

  it("is deterministic", () => {
    const a = generateClaudeArtifacts(exampleIR(), TARGET, BUNDLE, OPTIONS);
    const b = generateClaudeArtifacts(exampleIR(), TARGET, BUNDLE, OPTIONS);
    expect(a).toEqual(b);
  });

  // PreToolUse carries two hooks in this fixture, so the ceiling is the pair.
  it.each([
    [1, 6],
    [1_000, 7],
    [61_000, 127],
  ])("covers every hook on the event: runtime %ims -> native %is", (timeoutMs, expected) => {
    const artifacts = generateClaudeArtifacts(exampleIR(), TARGET, BUNDLE, {
      runtime: { ...OPTIONS.runtime, timeoutMs },
    });
    const hooksJson = JSON.parse(artifacts[1]!.contents as string);
    expect(hooksJson.hooks.PreToolUse[0].hooks[0].timeout).toBe(expected);
  });

  it("does not spend Claude's SessionEnd cap as extra allowance", () => {
    // Claude lets SessionEnd ask up to 60s. A 5s handler takes the policy's 5s
    // allowance, not the 55s the cap would leave, or a wedged teardown would
    // hold the exit for a minute.
    const ir = exampleIR();
    ir.hooks.push({ index: ir.hooks.length, event: "session.end", id: "teardown", capabilities: {} });
    const artifacts = generateClaudeArtifacts(ir, TARGET, BUNDLE, OPTIONS);
    const hooksJson = JSON.parse(artifacts[1]!.contents as string);
    expect(hooksJson.hooks.SessionEnd[0].hooks[0].timeout).toBe(10);
  });

  it("lets one slow hook raise its own ceiling without inflating its neighbours", () => {
    // The reason a per-hook budget exists: a hook that shells out to a linter
    // needs minutes, and before this it had to buy those minutes for every hook
    // in the plugin -- including a string matcher whose bug would then hang the
    // harness for the same minutes.
    const ir = exampleIR();
    ir.hooks[0]!.timeoutMs = 120_000;
    const artifacts = generateClaudeArtifacts(ir, TARGET, BUNDLE, OPTIONS);
    const hooksJson = JSON.parse(artifacts[1]!.contents as string);
    // 120s for the slow hook + 5s for its neighbour, plus the 5s process allowance.
    expect(hooksJson.hooks.PreToolUse[0].hooks[0].timeout).toBe(130);
    // The event it does not touch is unchanged.
    expect(hooksJson.hooks.SessionStart[0].hooks[0].timeout).toBe(10);
  });
});

describe("Claude native tool matchers", () => {
  function hooksFor(...specs: Parameters<typeof hook<"tool.before">>[1][]) {
    const { ir, diagnostics } = buildPluginIR(
      definePlugin({
        name: "matchers",
        hooks: [
          ...specs.map((spec) => hook("tool.before", spec)),
          hook("tool.after", { id: "after-shell", match: { kind: "shell" }, async run() {} }),
          hook("session.start", { id: "start", async run() {} }),
        ],
      }),
    );
    expect(diagnostics).toEqual([]);
    return JSON.parse(generateClaudeArtifacts(ir!, TARGET, BUNDLE, OPTIONS)[1]!.contents as string).hooks;
  }

  it("selects exactly the native shell tools for shell-kind hooks", () => {
    const hooks = hooksFor(
      { id: "a", match: { kind: "shell" }, async run() {} },
      { id: "b", match: { kind: "shell" }, async run() {} },
    );
    expect(hooks.PreToolUse[0].matcher).toBe("Bash|PowerShell");
    expect(hooks.PostToolUse[0].matcher).toBe("Bash|PowerShell");
    expect(hooks.SessionStart[0]).not.toHaveProperty("matcher");
  });

  it("anchors a selection that needs a pattern or a non-word name", () => {
    const hooks = hooksFor(
      { id: "a", match: { kind: "mcp" }, async run() {} },
      { id: "b", match: { nativeName: "my.tool" }, async run() {} },
    );
    const matcher = new RegExp(hooks.PreToolUse[0].matcher);
    expect(hooks.PreToolUse[0].matcher).toMatch(/^\^\(\?:.*\)\$$/);
    expect(matcher.test("my.tool")).toBe(true);
    expect(matcher.test("myXtool")).toBe(false);
    expect(matcher.test("mcp__gitea__list_issues")).toBe(true);
    expect(matcher.test("Read")).toBe(false);
  });

  it("selects every tool when any hook cannot be narrowed", () => {
    const hooks = hooksFor(
      { id: "a", match: { kind: "shell" }, async run() {} },
      { id: "b", match: { kind: "other" }, async run() {} },
    );
    expect(hooks.PreToolUse[0]).not.toHaveProperty("matcher");
  });
});

describe("Claude native onFailure", () => {
  /** One hook on every event Claude maps, so each native event is generated. */
  function everyEventIR() {
    const ir = exampleIR();
    ir.hooks = HOOK_EVENT_NAMES.filter((event) => CLAUDE_NATIVE_EVENT[event] !== undefined).map((event, index) => ({
      index,
      event,
      id: `on-${event}`,
      capabilities: {},
    }));
    return ir;
  }
  const handlers = (onHookError: "continue" | "block", version: string = claudeHarness.recommendedRange) => {
    const artifacts = generateClaudeArtifacts(everyEventIR(), { ...TARGET, version }, BUNDLE, {
      runtime: { ...OPTIONS.runtime, onHookError },
    });
    const hooks = JSON.parse(artifacts[1]!.contents as string).hooks as Record<string, { hooks: object[] }[]>;
    return Object.fromEntries(Object.entries(hooks).map(([event, groups]) => [event, groups[0]!.hooks[0]!]));
  };

  it("emits nothing under the default fail-open policy", () => {
    // The default artifact must stay byte-identical to the one before onFailure existed.
    for (const [event, handler] of Object.entries(handlers("continue"))) {
      expect(handler, event).not.toHaveProperty("onFailure");
    }
  });

  it.each([claudeHarness.recommendedRange, claudeHarness.referenceVersion])(
    "blocks on exactly the blockable events under onHookError block (%s)",
    (version) => {
      // Emitted whatever the range: builds before the feature ignore the key
      // and still run the entry (.capture/hook-on-failure, 2.1.238 and 2.1.294).
      const generated = handlers("block", version);
      const blocking = Object.entries(generated)
        .filter(([, handler]) => (handler as { onFailure?: string }).onFailure === "block")
        .map(([event]) => event)
        .sort();
      expect(blocking).toEqual(["PermissionRequest", "PreCompact", "PreToolUse", "UserPromptSubmit"]);
      for (const event of ["Stop", "SubagentStop", "SessionStart", "SessionEnd", "PostToolUse"]) {
        expect(generated[event], event).not.toHaveProperty("onFailure");
      }
    },
  );

  it("keeps the switch on the project route's settings entries", () => {
    // `.claude/settings.json` is the other route Claude reads hooks from; the
    // capture probed it alongside plugin hooks.json.
    const artifacts = generateClaudeArtifacts(everyEventIR(), { ...TARGET, delivery: "project" }, BUNDLE, {
      runtime: { ...OPTIONS.runtime, onHookError: "block" },
    });
    const entries = projectIntegration(artifacts, ".hooknostic/artifacts/claude").entries;
    const onFailure = (event: string) =>
      (entries.find((entry) => entry.key.at(-1) === event)?.value as { hooks: { onFailure?: string }[] }).hooks[0]!
        .onFailure;
    expect(onFailure("PreToolUse")).toBe("block");
    expect(onFailure("Stop")).toBeUndefined();
  });

  it("names exactly the native events whose block capability the profile rates", () => {
    // The dispatcher blocks a failing handler only where `<event>.block` is
    // available; the native switch must cover the same events, no more.
    const matrix = claudeAdapter().capabilities(TARGET).matrix!;
    const blockable = HOOK_EVENT_NAMES.filter((event) => {
      const level = matrix[`${event}.block` as keyof typeof matrix]?.level;
      return level !== undefined && level !== "unsupported";
    })
      .map((event) => CLAUDE_NATIVE_EVENT[event])
      .sort();
    expect([...CLAUDE_ON_FAILURE_BLOCK_EVENTS].sort()).toEqual(blockable);
  });
});

describe("claudeAdapter capability data", () => {
  it("resolves the 2.x profile with rationale on every non-exact cell", () => {
    const resolved = claudeAdapter().capabilities(TARGET);
    expect(resolved.diagnostics).toEqual([]);
    expect(resolved.matrix?.["tool.before.block"]?.level).toBe("exact");
    // The rationale sweep lives in the shared adapter contract
    // (@hooknostic/testkit), so it covers a third-party adapter too. These
    // assertions stay because they pin THIS adapter's specific ratings.
  });

  it("reports HN203 outside validated ranges", () => {
    const resolved = claudeAdapter().capabilities({ ...TARGET, version: ">=99" });
    expect(resolved.diagnostics[0]?.code).toBe("HN203");
  });
});
