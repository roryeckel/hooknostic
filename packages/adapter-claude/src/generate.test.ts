import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { analyzeCapabilities, buildPluginIR } from "@hooknostic/core";
import { block, definePlugin, hook, HOOK_EVENT_NAMES, replaceInput } from "@hooknostic/sdk";

import {
  CLAUDE_NATIVE_EVENT,
  CLAUDE_ON_FAILURE_BLOCK_EVENTS,
  CLAUDE_PLUGIN_SESSION_END_BUDGET_MS,
  claudeSessionEndBudgetBuilds,
  generateClaudeArtifacts,
} from "./generate.js";
import { claudeHarness } from "./harness.js";
import { claudeAdapter } from "./index.js";
import { claudeCapabilityProfiles } from "./profile.js";
import { projectIntegration } from "./project.js";

const TARGET = {
  id: "claude",
  version: claudeHarness.recommendedRange,
  delivery: "package" as const,
  output: "./dist/claude",
};
const BUNDLE = { code: "// bundled runtime placeholder\n" };

/**
 * The build the paid auto-mode probes ran, from their committed observations
 * (.capture/claude-auto-mode-rewrite/observations-<build>.json, whose
 * `version` the promotion wrote), so the build is not repeated here.
 */
function autoModeProbeBuild(): string {
  const dir = fileURLToPath(new URL("../../../.capture/claude-auto-mode-rewrite/", import.meta.url));
  const files = readdirSync(dir).filter((name) => /^observations-.+\.json$/.test(name));
  expect(files, "one observations file").toHaveLength(1);
  const { version } = JSON.parse(readFileSync(join(dir, files[0]!), "utf8")) as { version: string };
  return version;
}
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
    // Monitor is named so Claude sends a Monitor command as Monitor's own
    // input, where a rewrite applies; under `Bash|PowerShell` the hook got a
    // Bash-named copy whose updatedInput was ignored, and PostToolUse did not
    // run for it at all (.capture/claude-hook-surface).
    expect(hooks.PreToolUse[0].matcher).toBe("Bash|Monitor|PowerShell");
    expect(hooks.PostToolUse[0].matcher).toBe("Bash|Monitor|PowerShell");
    expect(hooks.SessionStart[0]).not.toHaveProperty("matcher");
  });

  it("keeps an author's exact Bash selection, so a Monitor command's Bash-named copy still meets its deny", () => {
    // .capture/claude-hook-surface (2.1.337): under `Bash` (or the two-name list)
    // Claude hands the hook a Bash-named copy of a Monitor command, whose deny
    // holds and whose rewrite Claude ignores. Widening to `Bash|Monitor` would
    // hand it Monitor's own input instead, which an exact `nativeName: "Bash"`
    // no longer matches: the deny would stop applying. The rewrite gap is in the
    // input.replace rationale; naming Monitor too closes it.
    const matcher = (nativeName: string | string[]) =>
      hooksFor({ id: "a", match: { nativeName }, async run() {} }).PreToolUse[0].matcher;
    expect(matcher("Bash")).toBe("Bash");
    expect(matcher(["Bash", "PowerShell"])).toBe("Bash|PowerShell");
    expect(matcher(["Bash", "Monitor"])).toBe("Bash|Monitor");
  });

  describe("a Bash-only guard beside a hook that admits Monitor", () => {
    // Review finding: one matcher serves every hook on the event. A shell
    // observer widens it to `Bash|Monitor|PowerShell`, Claude then sends a
    // Monitor command as Monitor's own input, and the exact Bash guard no longer
    // matches it: its deny would silently stop applying to Monitor commands
    // (.capture/claude-hook-surface, 2.1.337). The build must refuse it.
    const guard = (nativeName: string | string[] = "Bash") =>
      hook("tool.before", {
        id: "bash-guard",
        match: { nativeName },
        capabilities: { "tool.before.block": "required" },
        async run() {
          return block("no");
        },
      });
    const buildUnder = (onHookError: "continue" | "block", ...hooks: ReturnType<typeof hook>[]) => {
      const { ir, diagnostics } = buildPluginIR(definePlugin({ name: "mixed", hooks }));
      expect(diagnostics).toEqual([]);
      return () => generateClaudeArtifacts(ir!, TARGET, BUNDLE, { runtime: { ...OPTIONS.runtime, onHookError } });
    };
    const build = (...hooks: ReturnType<typeof hook>[]) => buildUnder("continue", ...hooks);
    const shellObserver = hook("tool.before", { id: "shell-observer", match: { kind: "shell" }, async run() {} });

    it("fails the build for a Bash guard and a shell observer together, naming the fix", () => {
      const generate = build(guard(), shellObserver);
      expect(generate).toThrow(/hook "bash-guard" select Bash by nativeName and can block on PreToolUse/);
      expect(generate).toThrow(/match: \{ kind: "shell" \}.*or add "Monitor"/);
    });

    it("fails it too when the other hook matches every tool (no native matcher at all)", () => {
      const asker = hook("tool.before", {
        id: "bash-asker",
        match: { nativeName: ["Bash", "PowerShell"] },
        capabilities: { "tool.before.requestApproval": "optional" },
        async run() {},
      });
      const generate = build(asker, hook("tool.before", { id: "every-tool", async run() {} }));
      expect(generate).toThrow(/hook "bash-asker".*matches every tool, so the event gets no native matcher/);
    });

    it("fails it under onHookError block too, where a Bash hook declaring nothing still denies when it fails", () => {
      // Review finding: dispatch synthesizes a deny for a failing hook under
      // the fail-closed policy whatever the hook declares (runtime dispatch,
      // failDispatch), so a Bash-only observer is a guard there.
      const bashObserver = hook("tool.before", { id: "bash-observer", match: { nativeName: "Bash" }, async run() {} });
      expect(buildUnder("block", bashObserver, shellObserver)).toThrow(
        /hook "bash-observer" select Bash by nativeName and can block on PreToolUse \(onHookError "block" denies when a hook fails\)/,
      );
      expect(buildUnder("continue", bashObserver, shellObserver)).not.toThrow();
    });

    it("still builds a guard whose compound match never meets Bash, as dispatch matches it", () => {
      // Review finding: kind and nativeName must both match, so this guard
      // matches Read only; Monitor's Bash-named copy is a shell call it never
      // sees, and widening the matcher strands nothing.
      const fileGuard = hook("tool.before", {
        id: "file-guard",
        match: { kind: "file.read", nativeName: ["Bash", "Read"] },
        capabilities: { "tool.before.block": "required" },
        async run() {
          return block("no");
        },
      });
      expect(build(fileGuard, shellObserver)).not.toThrow();
      expect(buildUnder("block", fileGuard, shellObserver)).not.toThrow();
    });

    it("guards PermissionRequest the same way", () => {
      const generate = build(
        hook("permission.request", {
          id: "bash-guard",
          match: { nativeName: "Bash" },
          capabilities: { "permission.request.block": "required" },
          async run() {
            return block("no");
          },
        }),
        hook("permission.request", { id: "shell-observer", match: { kind: "shell" }, async run() {} }),
      );
      expect(generate).toThrow(/can block on PermissionRequest/);
    });

    it("builds what keeps the deny: the guard alone, the guard naming Monitor, or a guard that cannot block", () => {
      const matcher = (generate: () => ReturnType<typeof generateClaudeArtifacts>) =>
        JSON.parse(generate()[1]!.contents as string).hooks.PreToolUse[0].matcher;
      expect(matcher(build(guard()))).toBe("Bash");
      expect(matcher(build(guard(["Bash", "Monitor"]), shellObserver))).toBe("Bash|Monitor|PowerShell");
      expect(
        matcher(
          build(
            hook("tool.before", { id: "bash-observer", match: { nativeName: "Bash" }, async run() {} }),
            shellObserver,
          ),
        ),
      ).toBe("Bash|Monitor|PowerShell");
    });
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

  it("offers no context channel on PermissionRequest", () => {
    // .capture/claude-hook-surface: on 2.1.238 and 2.1.337 a PermissionRequest
    // hook's additionalContext reached no model request, whatever decision it
    // rode beside. Rated, it would let a hook believe its context was delivered.
    const resolved = claudeAdapter().capabilities(TARGET);
    expect(resolved.matrix?.["permission.request.context.add"]).toBeUndefined();
    expect(resolved.matrix?.["permission.request.block"]?.level).toBe("exact");
  });

  describe("a required input rewrite", () => {
    // Owner decision 2026-12-08: approximate, on the documented auto-mode review
    // of rewritten calls (.capture/claude-hook-surface), which the 2026-12-09
    // paid live probes on 2.1.337 saw refuse a Bash rewrite in the first run and
    // an MCP rewrite in the second (.capture/claude-auto-mode-rewrite). Under
    // the default floor a hook that requires it no longer builds for Claude
    // until the target accepts the level.
    const rewrite = () => {
      const { ir, diagnostics } = buildPluginIR(
        definePlugin({
          name: "rewrite",
          hooks: [
            hook("tool.before", {
              id: "npm-to-pnpm",
              match: { kind: "shell" },
              capabilities: { "tool.before.input.replace": "required" },
              async run() {
                return replaceInput({ command: "pnpm install" });
              },
            }),
          ],
        }),
      );
      expect(diagnostics).toEqual([]);
      return ir!;
    };
    const claude = (compatibility?: { minimum: "approximate" }) => ({
      entry: "./src/hooks.ts",
      targets: {
        claude: {
          version: claudeHarness.recommendedRange,
          delivery: "package" as const,
          output: "./dist/claude",
          ...(compatibility === undefined ? {} : { compatibility }),
        },
      },
    });

    it("fails with HN201 under the default emulated floor", () => {
      const analysis = analyzeCapabilities(rewrite(), claude(), { claude: claudeAdapter() });
      expect(analysis.ok).toBe(false);
      expect(analysis.targets.claude?.diagnostics).toContainEqual(
        expect.objectContaining({
          code: "HN201",
          severity: "error",
          capability: "tool.before.input.replace",
          support: "approximate",
        }),
      );
    });

    it("says in the build's own diagnostic that a Bash-only selection cannot rewrite Monitor commands", () => {
      // Review finding: an exact Bash selection's Monitor rewrites are dropped by
      // Claude without a word. The build is where an author can learn it.
      const analysis = analyzeCapabilities(rewrite(), claude(), { claude: claudeAdapter() });
      const reported = analysis.targets.claude?.diagnostics.find((d) => d.code === "HN201");
      expect(reported?.rationale).toContain("selecting Bash by nativeName without Monitor");
      expect(reported?.rationale).toContain("name Monitor too");
    });

    it("tells the author what each live probe observed, and nothing about why they differed", () => {
      // The doc-derived rationale called Bash rewrites exempt from the denial.
      // The first paid run refused one with CLAUDE_CODE_DISABLE_FEATURE_FLAGS
      // set; the second, with it unset, ran it and refused an MCP rewrite.
      // ADR-0043: a rating states observed behaviour, so the diagnostic names
      // what each run observed, on which build, and neither promises the
      // exemption nor offers a cause for the difference.
      const analysis = analyzeCapabilities(rewrite(), claude(), { claude: claudeAdapter() });
      const reported = analysis.targets.claude?.diagnostics.find((d) => d.code === "HN201");
      expect(reported?.rationale).toContain("including documented-exempt tools");
      expect(reported?.rationale).toContain(`Observed on ${autoModeProbeBuild()} in two paid interactive sessions`);
      expect(reported?.rationale).toContain(
        "in the first, with CLAUDE_CODE_DISABLE_FEATURE_FLAGS set, a command hook's rewrite of a Bash call was refused",
      );
      expect(reported?.rationale).toContain(
        "in the second, with it unset, the same Bash rewrite ran, and the hook's rewrite of an MCP tool call was refused",
      );
      for (const speculation of [
        "are exempt from that denial",
        "consistent with",
        /\bcause\b/,
        "made the runs differ",
        "turn fetching off",
        "the exempt Bash rewrite",
      ]) {
        expect(reported?.rationale, String(speculation)).not.toMatch(speculation);
      }
    });

    it("builds once the target accepts approximate, and still says so", () => {
      const analysis = analyzeCapabilities(rewrite(), claude({ minimum: "approximate" }), { claude: claudeAdapter() });
      expect(analysis.ok).toBe(true);
      expect(analysis.targets.claude?.diagnostics).toContainEqual(
        expect.objectContaining({ code: "HN101", capability: "tool.before.input.replace", support: "approximate" }),
      );
    });
  });

  it("names, in the live auto-mode record, the claim of the doc-derived record it supersedes", () => {
    // Review finding: the generated support page listed the doc-derived
    // exemption claim with nothing marking it superseded. Records are
    // append-only, so the old one stays as written and the appended live-probe
    // record says which claim it overturns; the page renders both.
    const records = claudeAdapter()
      .capabilities(TARGET)
      .profilesUsed.flatMap((profile) => profile.source.validatedOn);
    const docDerived = records.find(
      (record) => record.method === "doc-derived" && record.artifact === ".capture/claude-hook-surface",
    );
    expect(docDerived?.date).toBe("2026-12-08");
    expect(docDerived?.what).toContain(
      "command hooks from settings or a plugin's hooks file are exempt for Bash, PowerShell, Monitor, Edit, Write and NotebookEdit",
    );
    const live = records.find((record) => record.artifact === ".capture/claude-auto-mode-rewrite");
    expect(live?.what).toMatch(/^Supersedes the exemption claim of the 2026-12-08 doc-derived auto-mode record/);
    expect(live?.what).toContain("exempt for Bash, PowerShell, Monitor, Edit, Write and NotebookEdit");
  });

  it("records what the second live auto-mode run observed, and nothing about why it differed", () => {
    // The first paid run left open whether flags off or project-only settings
    // removed the exemption. The second, with CLAUDE_CODE_DISABLE_FEATURE_FLAGS
    // unset, observed the Bash rewrite run and the MCP rewrite refused. Its
    // record says that, and no cause for the difference (ADR-0043).
    const live = claudeAdapter()
      .capabilities(TARGET)
      .profilesUsed.flatMap((profile) => profile.source.validatedOn)
      .filter((record) => record.artifact === ".capture/claude-auto-mode-rewrite");
    expect(live.map((record) => record.method)).toEqual(["live-probe", "live-probe"]);
    expect(live[1]?.version).toBe(autoModeProbeBuild());
    expect(live[1]?.what).toContain("with CLAUDE_CODE_DISABLE_FEATURE_FLAGS unset");
    expect(live[1]?.what).toContain("The project-settings command hook's bare updatedInput on Bash ran");
    expect(live[1]?.what).toContain("Its rewrite of an MCP tool call was refused");
    for (const speculation of [
      "removed the documented exemption",
      "consistent with",
      /\bcause\b/,
      "the exempt Bash rewrite",
    ]) {
      expect(live[1]?.what, String(speculation)).not.toMatch(speculation);
    }
  });

  it("rates the output channels captured in .capture/claude-hook-outputs", () => {
    const at = (version: string) => claudeAdapter().capabilities({ ...TARGET, version }).matrix;
    // Plain stdout reached the compaction request on 2.1.238 and 2.1.337.
    expect(at(TARGET.version)?.["context.compact.before.context.add"]?.level).toBe("exact");
    // Replacements reach the model only in the tool's own output shape, for
    // every tool across the supported range: the CHANGELOG extends
    // updatedToolOutput past MCP tools in 2.1.121, before the exec-form floor.
    expect(at(TARGET.version)?.["tool.after.output.replace"]?.level).toBe("approximate");
  });

  it("states the plugin SessionEnd budget a package-delivered hook runs under", () => {
    // .capture/claude-hook-outputs (session-end): a plugin's timeout does not
    // raise Claude's SessionEnd budget, so the 60 s cap the generator applies
    // holds for project delivery only.
    const cell = claudeAdapter().capabilities(TARGET).matrix?.["session.end.observe"];
    expect(cell?.level).toBe("exact");
    expect(cell?.rationale).toContain("a plugin's does not (package delivery)");
    expect(cell?.rationale).toContain("CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS");
  });

  it("hands HN111 back from the SessionEnd entry it emits, for package delivery only", () => {
    const withSessionEnd = (timeoutMs: number) => {
      const ir = exampleIR();
      ir.hooks.push({ index: ir.hooks.length, event: "session.end", id: "teardown", timeoutMs, capabilities: {} });
      return ir;
    };
    const warnings = (timeoutMs: number, delivery: "package" | "project") => {
      const seen: unknown[] = [];
      const artifacts = generateClaudeArtifacts(withSessionEnd(timeoutMs), { ...TARGET, delivery }, BUNDLE, {
        ...OPTIONS,
        warn: (warning) => seen.push(warning),
      });
      const timeout = JSON.parse(artifacts.find((a) => a.path === "hooks/hooks.json")!.contents as string).hooks
        .SessionEnd[0].hooks[0].timeout;
      return { seen, timeout };
    };
    const over = warnings(CLAUDE_PLUGIN_SESSION_END_BUDGET_MS + 1, "package");
    expect(over.seen).toEqual([
      expect.objectContaining({
        code: "HN111",
        event: "session.end",
        hookId: "teardown",
        message: expect.stringContaining(`own timeout of ${over.timeout} s does not raise`),
      }),
    ]);
    expect(warnings(CLAUDE_PLUGIN_SESSION_END_BUDGET_MS, "package").seen).toEqual([]);
    expect(warnings(CLAUDE_PLUGIN_SESSION_END_BUDGET_MS + 1, "project").seen).toEqual([]);
    // Warning changes nothing it emits.
    expect(over.timeout).toBe(warnings(CLAUDE_PLUGIN_SESSION_END_BUDGET_MS + 1, "project").timeout);
  });

  it("cites the builds of the profile's SessionEnd budget records", () => {
    const records = claudeCapabilityProfiles
      .flatMap((profile) => profile.source.validatedOn)
      .filter((record) => record.id?.startsWith("claude-session-end-budget-"));
    expect(records.length).toBeGreaterThan(0);
    for (const record of records) expect(record.artifact).toBe(".capture/claude-hook-outputs");
    expect(claudeSessionEndBudgetBuilds()).toEqual(
      [...new Set(records.map((record) => record.version))].sort((a, b) => a.localeCompare(b, "en", { numeric: true })),
    );
  });

  it("reports HN203 outside validated ranges", () => {
    const resolved = claudeAdapter().capabilities({ ...TARGET, version: ">=99" });
    expect(resolved.diagnostics[0]?.code).toBe("HN203");
  });
});
