import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { readFileSync } from "node:fs";
import { chmod, cp, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { stop as stopEsbuild } from "esbuild";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

// The version stamped into build reports must track the release version, not
// a hard-coded literal that breaks on every bump.
const ROOT_VERSION = (
  JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8")) as {
    version: string;
  }
).version;
import { claudeHarness, claudeSessionEndBudgetBuilds } from "@hooknostic/adapter-claude";
import { CODEX_PLUGIN_MODE_RANGE } from "@hooknostic/adapter-codex";
import { copilotHarness } from "@hooknostic/adapter-copilot";
import { opencodeHarness, opencodeV2Harness } from "@hooknostic/adapter-opencode";
import { piCapabilityProfiles, piHarness } from "@hooknostic/adapter-pi";
import { AGENT_PLUGIN_MANIFEST_SCHEMA, AGENT_PLUGIN_MCP_SCHEMA, loadAgentPlugin } from "@hooknostic/agent-plugin";
import { type DetectionResult, type HarnessAdapter, HOOKNOSTIC_VERSION, rangeCoversVersion } from "@hooknostic/core";
import { makeFakeAdapter, syntheticSource, writeSyntheticPnpProject } from "@hooknostic/testkit";

import { hermeticAdapterRegistry, sandboxHarnesses } from "../test/hermetic-harnesses.js";
import { describeMcpCommands, runBuild } from "./build.js";
import { runCheck } from "./check.js";
import { runCli } from "./cli.js";
import { runDoctor } from "./doctor.js";
import { runInspect } from "./inspect.js";
import { defaultAdapterRegistry } from "./registry.js";

const REPO = resolve(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const EXAMPLES = join(REPO, "examples");

function captureIO() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: { stdout: (t: string) => out.push(t), stderr: (t: string) => err.push(t) },
    out: () => out.join("\n"),
    err: () => err.join("\n"),
  };
}

const cleanupDirs: string[] = [];
afterAll(async () => {
  await Promise.all(
    cleanupDirs.map(async (d) => {
      // Drop the node_modules junction before the recursive remove. On Windows
      // rm(recursive) descends into a junction rather than unlinking it, which
      // both takes the real tree's handles and fails the rmdir with EPERM.
      await rm(join(d, "node_modules"), { force: true, recursive: false }).catch(() => {});
      // Same transient-handle race the output commit path retries for (HN302):
      // esbuild and the just-written tree can still be held briefly.
      for (const waitMs of [0, 25, 100, 400]) {
        if (waitMs) await new Promise((resolve) => setTimeout(resolve, waitMs));
        try {
          await rm(d, { recursive: true, force: true });
          return;
        } catch {
          // retry
        }
      }
    }),
  );
});

/**
 * Build an example in a scratch copy rather than in place.
 *
 * `rewrite-shell` and `agent-plugin` commit their output (ADR-0006), and it is
 * the *packaged* CLI that must produce it: `resolveShimPath` finds the bundled
 * shim under `packages/cli/dist` when the CLI runs, and the adapter's own
 * `src/shim.ts` when `runBuild` is called from source as these tests do. The two
 * embed different modules, so building in place left the committed artifacts
 * disagreeing with the CI reproducibility gate depending on which ran last.
 *
 * The copy sits beside the real example, at the same depth, so `@hooknostic/sdk`
 * still resolves and the emitted path banners are identical.
 */
async function cleanExample(name: string) {
  const dir = join(EXAMPLES, `.buildtest-${name}`);
  await rm(dir, { recursive: true, force: true });
  await cp(join(EXAMPLES, name), dir, {
    recursive: true,
    filter: (src) =>
      !["dist", "hooknostic-build.json", "com.anthropic.claude-code", "node_modules"].includes(basename(src)),
  });
  // pnpm links workspace deps into each package's own node_modules, and
  // resolution walks up from the importing file -- so the copy needs its own
  // link or `@hooknostic/sdk` does not resolve and the config fails to load.
  await symlink(join(EXAMPLES, name, "node_modules"), join(dir, "node_modules"), "junction");
  cleanupDirs.push(dir);
  return dir;
}

/**
 * A fake harness whose projector represents the manifest exactly and nothing
 * else, so the warn-policy omission path has somewhere real to go: the
 * shipped adapters either project every component (Claude) or none (Codex,
 * OpenCode), and a target with no projector at all is a hard error.
 */
function noProjectorAdapter() {
  return makeFakeAdapter({
    id: "noproj",
    profiles: [
      { range: ">=1.0 <2", source: syntheticSource(), matrix: { "session.start.observe": { level: "exact" } } },
    ],
    shimEntry: "export {};",
  });
}

function copyThroughAdapter() {
  return makeFakeAdapter({
    id: "copy",
    profiles: [
      {
        range: ">=1.0 <2",
        source: syntheticSource(),
        matrix: { "session.start.observe": { level: "exact" } },
      },
    ],
    shimEntry: "export {};",
    agentPluginProjector: {
      namespace: "",
      profiles: [
        {
          range: ">=1.0 <2",
          components: { "agent-plugin.manifest": { level: "exact" }, "agent-plugin.skills": { level: "exact" } },
          source: {
            date: "2026-01-01",
            validatedOn: [{ version: "1.0.0", date: "2026-01-01", method: "doc-derived", what: "synthetic" }],
          },
        },
      ],
      // Copies the package verbatim, so `copiedPaths` covers the whole output
      // and a previous build reappearing as source is directly countable.
      async project(source, context) {
        return {
          files: [
            ...source.files.map((file) => ({ path: file.path, contents: file.contents, mode: file.mode })),
            ...context.hookArtifacts,
          ],
          issues: [],
          summary: {
            components: {
              "agent-plugin.manifest": { discovered: 1, emitted: 1, skipped: 0 },
              ...(source.skills.length === 0
                ? {}
                : {
                    "agent-plugin.skills": {
                      discovered: source.skills.length,
                      emitted: source.skills.length,
                      skipped: 0,
                    },
                  }),
            },
            omissions: [],
            copiedPaths: source.files.map((file) => file.path).sort((a, b) => a.localeCompare(b)),
          },
        };
      },
    },
  });
}

/**
 * A projector that returns the package without the compiled hook artifacts.
 *
 * A projection replaces the target output wholesale, so this installs a package
 * that looks complete and runs nothing. Nothing else in the build notices: the
 * plan is non-empty, every path validates, and the summary counts the components
 * it did emit.
 */
function dropsHookArtifactsAdapter() {
  return makeFakeAdapter({
    id: "drops",
    profiles: [
      {
        range: ">=1.0 <2",
        source: syntheticSource(),
        matrix: { "session.start.observe": { level: "exact" } },
      },
    ],
    shimEntry: "export {};",
    agentPluginProjector: {
      namespace: "",
      profiles: [
        {
          range: ">=1.0 <2",
          components: { "agent-plugin.manifest": { level: "exact" } },
          source: {
            date: "2026-01-01",
            validatedOn: [{ version: "1.0.0", date: "2026-01-01", method: "doc-derived", what: "synthetic" }],
          },
        },
      ],
      async project(source) {
        return {
          files: source.files.map((file) => ({ path: file.path, contents: file.contents, mode: file.mode })),
          issues: [],
          summary: {
            components: { "agent-plugin.manifest": { discovered: 1, emitted: 1, skipped: 0 } },
            omissions: [],
            copiedPaths: source.files.map((file) => file.path).sort((a, b) => a.localeCompare(b)),
          },
        };
      },
    },
  });
}

function partialProjectorAdapter() {
  return makeFakeAdapter({
    id: "partial",
    profiles: [
      {
        range: ">=1.0 <2",
        source: syntheticSource(),
        matrix: { "session.start.observe": { level: "exact" } },
      },
    ],
    shimEntry: "export {};",
    agentPluginProjector: {
      namespace: "example.partial",
      profiles: [
        {
          range: ">=1.0 <2",
          components: { "agent-plugin.manifest": { level: "exact" } },
          source: {
            date: "2026-01-01",
            validatedOn: [{ version: "1.0.0", date: "2026-01-01", method: "doc-derived", what: "synthetic" }],
          },
        },
      ],
      async project(source, context) {
        const skipped = (
          component: "agent-plugin.skills" | "agent-plugin.mcp.stdio" | "agent-plugin.client-extension.files",
          count: number,
        ) => [component, { discovered: count, emitted: 0, skipped: count }] as const;
        const skills = source.skills.length;
        const servers = Object.keys(source.mcp?.mcpServers ?? {}).length;
        const manifestExtension = source.manifest.extensions?.["example.partial"] === undefined ? 0 : 1;
        return {
          files: [
            { path: "manifest.json", contents: JSON.stringify({ name: source.manifest.name }) },
            ...context.hookArtifacts,
          ],
          issues: [],
          summary: {
            components: Object.fromEntries([
              ["agent-plugin.manifest", { discovered: 1, emitted: 1, skipped: 0 }],
              skipped("agent-plugin.skills", skills),
              skipped("agent-plugin.mcp.stdio", servers),
              ...(manifestExtension === 0 ? [] : [skipped("agent-plugin.client-extension.files", manifestExtension)]),
            ]),
            omissions: [
              { component: "agent-plugin.skills", reason: "unsupported" },
              { component: "agent-plugin.mcp.stdio", reason: "unsupported" },
              ...(manifestExtension === 0
                ? []
                : [{ component: "agent-plugin.client-extension.files" as const, reason: "unsupported" }]),
            ],
            copiedPaths: [],
          },
        };
      },
    },
  });
}

describe("MCP command descriptions", () => {
  it("states whether the declared command is packaged, project-relative, or resolved ambiently", () => {
    expect(
      describeMcpCommands([
        { server: "contained", command: "./bin/server", resolution: "package" },
        { server: "local", command: "./bin/server", resolution: "project" },
        { server: "bare", command: "external-runner", resolution: "ambient" },
      ]),
    ).toEqual([
      "  contained: command ./bin/server is shipped by the package",
      "  local: command ./bin/server is resolved relative to the project MCP source",
      "  bare: command external-runner uses ambient executable lookup (Windows launcher cwd before PATH; otherwise PATH)",
    ]);
  });
});

describe("HN111: a Claude package's SessionEnd budget", () => {
  // .capture/claude-hook-outputs, section 3: a plugin's own timeout does not
  // raise Claude Code's shared SessionEnd budget, so a package target warns
  // when its SessionEnd handler budgets exceed the default. Never an error.
  const SDK = { alias: { "@hooknostic/sdk": join(REPO, "packages/sdk/src/index.ts") } };
  const claudePackage = (output = "./dist/claude") =>
    `{ version: ${JSON.stringify(claudeHarness.recommendedRange)}, delivery: "package", output: "${output}" }`;

  async function build(hooks: string, targets: string) {
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-session-end-budget-"));
    cleanupDirs.push(dir);
    await writeFile(
      join(dir, "hooks.ts"),
      `import { definePlugin, hook } from "@hooknostic/sdk";
       export default definePlugin({ name: "teardown", hooks: [${hooks}] });`,
    );
    await writeFile(
      join(dir, "hooknostic.config.ts"),
      `export default { entry: "./hooks.ts", targets: { ${targets} } };`,
    );
    const capture = captureIO();
    const code = await runBuild({
      config: join(dir, "hooknostic.config.ts"),
      json: true,
      registry: defaultAdapterRegistry(),
      io: capture.io,
      evaluate: SDK,
    });
    const report = JSON.parse(capture.out());
    const budgetWarnings = report.diagnostics.filter((d: { code: string }) => d.code === "HN111");
    return { dir, code, report, budgetWarnings };
  }

  const sessionEnd = (id: string, timeoutMs?: number) =>
    `hook("session.end", { id: "${id}", ${timeoutMs === undefined ? "" : `timeoutMs: ${timeoutMs}, `}async run() {} })`;

  it("warns once for a package target, naming the hook, its budget, the timeout and the three ways out", async () => {
    const { dir, code, report, budgetWarnings } = await build(sessionEnd("flush", 3_000), `claude: ${claudePackage()}`);
    expect(code, JSON.stringify(report.diagnostics)).toBe(0);
    expect(budgetWarnings).toEqual([
      expect.objectContaining({
        code: "HN111",
        severity: "warn",
        target: "claude",
        event: "session.end",
        hookId: "flush",
      }),
    ]);
    const [warning] = budgetWarnings;
    expect(warning.message).toBe(
      'session.end hook "flush" has a 3000 ms budget, but Claude Code gives a plugin\'s SessionEnd hooks 1500 ms in ' +
        "all by default, which this package's own timeout of 8 s does not raise, so Claude Code can cancel the hook " +
        "before it finishes.",
    );
    expect(warning.remediation).toMatch(/Do less work at session end and lower timeoutMs .* 1500 ms or less/);
    expect(warning.remediation).toContain('delivery: "project"');
    expect(warning.remediation).toContain("CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS");
    // The builds it cites are the profile's SessionEnd budget records.
    for (const build of claudeSessionEndBudgetBuilds()) expect(warning.rationale).toContain(build);
    expect(warning.rationale).toContain(".capture/claude-hook-outputs");
    // The artifact is what it would be without the warning: same timeout, written.
    const hooksJson = JSON.parse(await readFile(join(dir, "dist/claude/hooks/hooks.json"), "utf8"));
    expect(hooksJson.hooks.SessionEnd[0].hooks[0].timeout).toBe(8);
    expect(report.targets.claude.status).toBe("success");
  });

  it("adds budgets that each fit alone and warns once when together they exceed the shared budget", async () => {
    // 800 ms each is inside 1,500 ms; one dispatch runs both in turn under the
    // one shared budget, so 1,600 ms is what counts. A check of each hook alone
    // stays silent here.
    const { code, budgetWarnings } = await build(
      `${sessionEnd("flush", 800)}, ${sessionEnd("upload", 800)}`,
      `claude: ${claudePackage()}`,
    );
    expect(code).toBe(0);
    expect(budgetWarnings).toHaveLength(1);
    expect(budgetWarnings[0]).not.toHaveProperty("hookId");
    expect(budgetWarnings[0].message).toMatch(
      /^session\.end hooks "flush" \(800 ms\) and "upload" \(800 ms\) run in one SessionEnd dispatch with 1600 ms of budget in all, but /,
    );
  });

  it("is silent when shared budgets total exactly 1,500 ms and warns at 1,501 ms", async () => {
    const at = await build(`${sessionEnd("flush", 700)}, ${sessionEnd("upload", 800)}`, `claude: ${claudePackage()}`);
    expect(at.code).toBe(0);
    expect(at.budgetWarnings).toEqual([]);
    const over = await build(`${sessionEnd("flush", 700)}, ${sessionEnd("upload", 801)}`, `claude: ${claudePackage()}`);
    expect(over.code).toBe(0);
    expect(over.budgetWarnings).toEqual([
      expect.objectContaining({ message: expect.stringContaining("with 1501 ms of budget in all") }),
    ]);
  });

  it("counts a hook without timeoutMs at runtime.timeoutMs, in the one warning", async () => {
    // "upload" declares no budget, so it inherits the 5,000 ms default, which
    // alone exceeds the shared budget; the message names where it came from.
    const { budgetWarnings } = await build(
      `${sessionEnd("flush", 1_000)}, ${sessionEnd("upload")}`,
      `claude: ${claudePackage()}`,
    );
    expect(budgetWarnings).toHaveLength(1);
    expect(budgetWarnings[0]).not.toHaveProperty("hookId");
    expect(budgetWarnings[0].message).toMatch(
      /^session\.end hooks "flush" \(1000 ms\) and "upload" \(5000 ms from runtime\.timeoutMs\) run in one SessionEnd dispatch with 6000 ms of budget in all, but /,
    );
  });

  it("is silent at or below the budget", async () => {
    const at = await build(sessionEnd("flush", 1_500), `claude: ${claudePackage()}`);
    expect(at.code).toBe(0);
    expect(at.budgetWarnings).toEqual([]);
    const shared = await build(`${sessionEnd("a", 500)}, ${sessionEnd("b", 1_000)}`, `claude: ${claudePackage()}`);
    expect(shared.budgetWarnings).toEqual([]);
  });

  it("warns for the package target only: not for project delivery, other harnesses or other events", async () => {
    const { code, report, budgetWarnings } = await build(
      `${sessionEnd("flush", 2_000)}, hook("turn.stop", { id: "slow-stop", timeoutMs: 60000, async run() {} })`,
      [
        `claude: ${claudePackage()}`,
        `local: { adapter: "claude", version: ${JSON.stringify(claudeHarness.recommendedRange)}, delivery: "project", output: "./dist/local" }`,
        `codex: { version: ${JSON.stringify(CODEX_PLUGIN_MODE_RANGE)}, delivery: "project", output: "./dist/codex" }`,
        `copilot: { version: ${JSON.stringify(copilotHarness.recommendedRange)}, delivery: "package", output: "./dist/copilot" }`,
      ].join(", "),
    );
    expect(code, JSON.stringify(report.diagnostics)).toBe(0);
    expect(budgetWarnings).toEqual([expect.objectContaining({ target: "claude", hookId: "flush" })]);
    for (const id of ["claude", "local", "codex", "copilot"]) expect(report.targets[id].status).toBe("success");
  });

  it("stays a warning under the strictest components and compatibility settings", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-session-end-strict-"));
    cleanupDirs.push(dir);
    await writeFile(
      join(dir, "plugin.json"),
      JSON.stringify({ $schema: AGENT_PLUGIN_MANIFEST_SCHEMA, name: "strict" }),
    );
    await writeFile(
      join(dir, "hooks.ts"),
      `import { definePlugin, hook } from "@hooknostic/sdk";
       export default definePlugin({ name: "strict", hooks: [${sessionEnd("flush", 3_000)}] });`,
    );
    await writeFile(
      join(dir, "hooknostic.config.ts"),
      `export default ${JSON.stringify({
        entry: "./hooks.ts",
        compatibility: { minimum: "exact", onBelowMinimum: "error", optionalUnavailable: "warn" },
        components: {
          root: ".",
          onDeviation: "error",
          onDegraded: "error",
          onUnsupported: "error",
          onInvalid: "error",
        },
        targets: { claude: { version: claudeHarness.recommendedRange, delivery: "package", output: "dist/claude" } },
      })};`,
    );
    const capture = captureIO();
    const code = await runBuild({
      config: join(dir, "hooknostic.config.ts"),
      json: true,
      registry: defaultAdapterRegistry(),
      io: capture.io,
      evaluate: SDK,
    });
    const report = JSON.parse(capture.out());
    expect(code, JSON.stringify(report.diagnostics)).toBe(0);
    expect(report.diagnostics.filter((d: { code: string }) => d.code === "HN111")).toEqual([
      expect.objectContaining({ severity: "warn", target: "claude" }),
    ]);
  });

  it("is recorded in the build report while the target's artifacts stay byte-identical", async () => {
    // The same project built twice in one directory: once by a Claude adapter
    // that never sees `warn` (so it raises nothing), once by the real one.
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-session-end-bytes-"));
    cleanupDirs.push(dir);
    await writeFile(
      join(dir, "hooks.ts"),
      `import { definePlugin, hook } from "@hooknostic/sdk";
       export default definePlugin({ name: "teardown", hooks: [${sessionEnd("flush", 3_000)}] });`,
    );
    await writeFile(
      join(dir, "hooknostic.config.ts"),
      `export default { entry: "./hooks.ts", targets: { claude: ${claudePackage()} } };`,
    );
    const real = defaultAdapterRegistry();
    const claude = real.claude!;
    const unwarned = {
      ...real,
      claude: {
        ...claude,
        compile: (ir, target, bundle, options) => claude.compile(ir, target, bundle, { runtime: options.runtime }),
      },
    } satisfies Record<string, HarnessAdapter>;
    const snapshot = async (registry: Record<string, HarnessAdapter>) => {
      const code = await runBuild({
        config: join(dir, "hooknostic.config.ts"),
        json: true,
        registry,
        io: captureIO().io,
        evaluate: SDK,
      });
      const output = join(dir, "dist/claude");
      const files: Record<string, string> = {};
      for (const entry of await readdir(output, { recursive: true, withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const path = join(entry.parentPath, entry.name);
        files[relative(output, path).replaceAll("\\", "/")] = (await readFile(path)).toString("base64");
      }
      const report = JSON.parse(await readFile(join(dir, "hooknostic-build.json"), "utf8"));
      return { code, files, report };
    };
    const without = await snapshot(unwarned);
    const withWarning = await snapshot(real);

    expect(without.code).toBe(0);
    expect(withWarning.code).toBe(0);
    expect(Object.keys(withWarning.files)).toContain("hooks/hooks.json");
    expect(withWarning.files).toEqual(without.files);
    // The report on disk records it; nothing else in the report differs.
    const hn111 = (report: { diagnostics: { code: string }[] }) => report.diagnostics.filter((d) => d.code === "HN111");
    expect(hn111(without.report)).toEqual([]);
    expect(hn111(withWarning.report)).toEqual([
      expect.objectContaining({ code: "HN111", severity: "warn", target: "claude", hookId: "flush" }),
    ]);
    expect({
      ...withWarning.report,
      diagnostics: withWarning.report.diagnostics.filter((d: { code: string }) => d.code !== "HN111"),
    }).toEqual(without.report);
  });

  it("stamps the target and the warn severity itself, whatever an adapter passes to warn", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-compile-warn-stamp-"));
    cleanupDirs.push(dir);
    await writeFile(
      join(dir, "hooks.ts"),
      `import { definePlugin, hook } from "@hooknostic/sdk";
       export default definePlugin({ name: "stamped", hooks: [hook("session.start", { id: "s", async run() {} })] });`,
    );
    await writeFile(
      join(dir, "hooknostic.config.ts"),
      `export default { entry: "./hooks.ts", targets: { mine: { adapter: "fake", version: ">=1.0 <2", delivery: "package", output: "./dist/mine" } } };`,
    );
    const fake = makeFakeAdapter({
      id: "fake",
      profiles: [
        { range: ">=1.0 <2", source: syntheticSource(), matrix: { "session.start.observe": { level: "exact" } } },
      ],
      shimEntry: "export {};",
      compile: (_plugin, _target, _bundle, options) => {
        // A type-erased adapter can hand over anything; the build must not trust it.
        options.warn?.({
          code: "HN111",
          message: "from the fake",
          severity: "error",
          target: "elsewhere",
        } as unknown as Parameters<NonNullable<typeof options.warn>>[0]);
        return [{ path: "fake.json", contents: "{}" }];
      },
    });
    const capture = captureIO();
    const code = await runBuild({
      config: join(dir, "hooknostic.config.ts"),
      json: true,
      registry: { fake },
      io: capture.io,
      evaluate: SDK,
    });
    const report = JSON.parse(capture.out());
    expect(code, JSON.stringify(report.diagnostics)).toBe(0);
    expect(report.diagnostics.filter((d: { code: string }) => d.code === "HN111")).toEqual([
      expect.objectContaining({ message: "from the fake", severity: "warn", target: "mine" }),
    ]);
    expect(report.targets.mine.status).toBe("success");
  });
});

describe("a Claude Bash-only guard beside a shell observer", () => {
  it("fails the Claude target with HN301 and writes nothing, rather than ship a guard Monitor bypasses", async () => {
    // The two hooks together widen PreToolUse's one matcher to name Monitor,
    // which hands the guard Monitor's own input: its exact Bash selection
    // misses it and the deny stops applying (.capture/claude-hook-surface).
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-bash-guard-monitor-"));
    cleanupDirs.push(dir);
    await writeFile(
      join(dir, "hooks.ts"),
      `import { block, definePlugin, hook } from "@hooknostic/sdk";
       export default definePlugin({ name: "mixed", hooks: [
         hook("tool.before", { id: "bash-guard", match: { nativeName: "Bash" },
           capabilities: { block: "required" }, async run() { return block("no"); } }),
         hook("tool.before", { id: "shell-observer", match: { kind: "shell" }, async run() {} }),
       ] });`,
    );
    await writeFile(
      join(dir, "hooknostic.config.ts"),
      `export default { entry: "./hooks.ts", targets: { claude: { version: ${JSON.stringify(
        claudeHarness.recommendedRange,
      )}, delivery: "package", output: "./dist/claude" } } };`,
    );
    const capture = captureIO();
    expect(
      await runBuild({
        config: join(dir, "hooknostic.config.ts"),
        json: true,
        registry: defaultAdapterRegistry(),
        io: capture.io,
        evaluate: { alias: { "@hooknostic/sdk": join(REPO, "packages/sdk/src/index.ts") } },
      }),
      capture.out(),
    ).toBe(2);
    const report = JSON.parse(capture.out());
    expect(report.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "HN301",
        severity: "error",
        target: "claude",
        message: expect.stringMatching(/hook "bash-guard" select Bash by nativeName and can block on PreToolUse/),
      }),
    );
    expect(report.targets.claude.status).toBe("failed");
    expect(existsSync(join(dir, "dist/claude"))).toBe(false);
  });

  it("takes the configured onHookError into account: fail-closed makes any Bash hook a guard", async () => {
    // Under onHookError "block" dispatch turns a failing hook into a deny
    // whatever it declares; the config's policy has to reach the generator.
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-bash-failclosed-monitor-"));
    cleanupDirs.push(dir);
    await writeFile(
      join(dir, "hooks.ts"),
      `import { definePlugin, hook } from "@hooknostic/sdk";
       export default definePlugin({ name: "mixed", hooks: [
         hook("tool.before", { id: "bash-check", match: { nativeName: "Bash" }, async run() {} }),
         hook("tool.before", { id: "shell-observer", match: { kind: "shell" }, async run() {} }),
       ] });`,
    );
    const config = (onHookError: string) =>
      `export default { entry: "./hooks.ts", runtime: { onHookError: "${onHookError}" }, targets: { claude: { version: ${JSON.stringify(
        claudeHarness.recommendedRange,
      )}, delivery: "package", output: "./dist/claude" } } };`;
    const run = async (onHookError: string) => {
      await writeFile(join(dir, "hooknostic.config.ts"), config(onHookError));
      const capture = captureIO();
      const code = await runBuild({
        config: join(dir, "hooknostic.config.ts"),
        json: true,
        registry: defaultAdapterRegistry(),
        io: capture.io,
        evaluate: { alias: { "@hooknostic/sdk": join(REPO, "packages/sdk/src/index.ts") } },
      });
      return { code, report: JSON.parse(capture.out()) };
    };
    const failClosed = await run("block");
    expect(failClosed.code).toBe(2);
    expect(failClosed.report.diagnostics).toContainEqual(
      expect.objectContaining({ code: "HN301", message: expect.stringMatching(/"bash-check".*onHookError "block"/) }),
    );
    const failOpen = await run("continue");
    expect(failOpen.code, JSON.stringify(failOpen.report.diagnostics)).toBe(0);
  });
});

describe("hooknostic build end-to-end", () => {
  it("refuses a Claude target range that reaches below the exec-form floor", async () => {
    // ">=2.1 <3" was the recommended range until the floor moved: builds below
    // 2.1.139 never run the generated exec-form entries (.capture/claude-exec-form),
    // so a range reaching them fails the build instead of shipping dead hooks.
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-claude-floor-"));
    cleanupDirs.push(dir);
    await writeFile(
      join(dir, "hooks.ts"),
      `import { definePlugin, hook } from "@hooknostic/sdk";
       export default definePlugin({ name: "floor", hooks: [hook("session.start", { id: "s", async run() {} })] });`,
    );
    const config = join(dir, "hooknostic.config.ts");
    const write = (version: string) =>
      writeFile(
        config,
        `export default {
          entry: "./hooks.ts",
          targets: { claude: { version: ${JSON.stringify(version)}, delivery: "package", output: "./dist/claude" } }
        };`,
      );
    const build = async () => {
      const capture = captureIO();
      const code = await runBuild({
        config,
        json: true,
        registry: defaultAdapterRegistry(),
        io: capture.io,
        evaluate: { alias: { "@hooknostic/sdk": join(REPO, "packages/sdk/src/index.ts") } },
      });
      return {
        code,
        report: JSON.parse(capture.out()) as { diagnostics: { code: string; severity: string; message: string }[] },
      };
    };

    await write(">=2.1 <3");
    const below = await build();
    expect(below.code).toBe(2);
    expect(below.report.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "HN203",
        severity: "error",
        message: expect.stringContaining(
          `is not fully covered by the adapter's validated capability data (${claudeHarness.recommendedRange})`,
        ),
      }),
    );
    expect(existsSync(join(dir, "dist/claude"))).toBe(false);

    await write(claudeHarness.recommendedRange);
    const at = await build();
    expect(at.code, JSON.stringify(at.report.diagnostics)).toBe(0);
    expect(existsSync(join(dir, "dist/claude/hooks/hooks.json"))).toBe(true);
  });

  it("rejects an invalid materialization destination before invoking its provider", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-materialize-destination-"));
    cleanupDirs.push(dir);
    await writeFile(
      join(dir, "plugin.json"),
      JSON.stringify({ $schema: AGENT_PLUGIN_MANIFEST_SCHEMA, name: "materialize-destination" }),
    );
    await writeFile(join(dir, "materializer.input"), "fixture\n");
    const config = join(dir, "hooknostic.config.ts");
    await writeFile(
      config,
      `const provider = {
        id: "must-not-run",
        plan() { throw new Error("provider was invoked"); },
      };
      export default {
        components: {
          root: ".",
          materialize: [{ provider, inputs: { source: "materializer.input" }, into: "../outside" }],
          targets: ["claude"],
        },
        targets: {
          claude: {
            version: ${JSON.stringify(claudeHarness.recommendedRange)},
            delivery: "package",
            output: "dist/claude",
          },
        },
      };`,
    );

    const capture = captureIO();
    expect(await runBuild({ config, json: true, registry: defaultAdapterRegistry(), io: capture.io })).toBe(2);
    const diagnostics = JSON.parse(capture.out()).diagnostics as { code: string; message: string }[];
    expect(diagnostics).toContainEqual(
      expect.objectContaining({ code: "HN501", message: expect.stringContaining('"into" "../outside"') }),
    );
    expect(diagnostics).not.toContainEqual(expect.objectContaining({ code: "HN301" }));
  });

  it("runs materializers for check and build, while only build writes package projections", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-materialize-reuse-"));
    cleanupDirs.push(dir);
    await writeFile(
      join(dir, "plugin.json"),
      JSON.stringify({ $schema: AGENT_PLUGIN_MANIFEST_SCHEMA, name: "materialize-reuse" }),
    );
    await writeFile(
      join(dir, "mcp.json"),
      JSON.stringify({
        $schema: AGENT_PLUGIN_MCP_SCHEMA,
        mcpServers: {
          generated: { type: "stdio", command: "./generated/dependencies/bin/server" },
        },
      }),
    );
    await writeFile(join(dir, "packages.lock"), "locked fixture\n");
    const callKey = `HOOKNOSTIC_MATERIALIZER_CALLS_${basename(dir).replaceAll("-", "_")}`;
    delete process.env[callKey];
    const config = join(dir, "hooknostic.config.ts");
    const script =
      "const fs=require('node:fs'),p=require('node:path');" +
      "fs.mkdirSync(p.join(process.argv[1],'library'),{recursive:true});" +
      "fs.mkdirSync(p.join(process.argv[1],'bin'),{recursive:true});" +
      "fs.writeFileSync(p.join(process.argv[1],'library','data.bin'),'portable');" +
      "fs.writeFileSync(p.join(process.argv[1],'bin','server'),'#!/usr/bin/env node\\n');";
    await writeFile(
      config,
      `const provider = {
        id: "fixture",
        plan({ outputDir }) {
          process.env[${JSON.stringify(callKey)}] = String(Number(process.env[${JSON.stringify(callKey)}] ?? "0") + 1);
          return { command: process.execPath, args: ["-e", ${JSON.stringify(script)}, outputDir] };
        },
        postprocess(files) {
          return {
            files: files.map((file) => file.path === "bin/server" ? { ...file, mode: 0o755 } : file),
            problems: [],
          };
        },
      };
      export default {
        components: {
          root: ".",
          materialize: [{ provider, inputs: { lock: "packages.lock" }, into: "generated/dependencies" }],
          targets: ["claude", "codex", "opencode"],
        },
        targets: {
          claude: {
            version: ${JSON.stringify(claudeHarness.recommendedRange)},
            delivery: "package",
            output: "dist/claude",
          },
          codex: {
            version: ${JSON.stringify(CODEX_PLUGIN_MODE_RANGE)},
            delivery: "package",
            output: "dist/codex",
          },
          opencode: {
            version: ${JSON.stringify(opencodeHarness.recommendedRange)},
            delivery: "package",
            output: "dist/opencode",
          },
        },
      };`,
    );

    try {
      const check = captureIO();
      expect(await runCheck({ config, json: true, registry: defaultAdapterRegistry(), io: check.io })).toBe(0);
      expect(process.env[callKey]).toBe("1");
      expect(existsSync(join(dir, "dist"))).toBe(false);

      const capture = captureIO();
      expect(await runBuild({ config, json: true, registry: defaultAdapterRegistry(), io: capture.io })).toBe(0);
      expect(process.env[callKey]).toBe("2");
      const report = JSON.parse(capture.out());
      for (const target of ["claude", "codex", "opencode"]) {
        expect(report.targets[target].projection.components["agent-plugin.mcp.stdio"]).toMatchObject({
          discovered: 1,
          emitted: 1,
          skipped: 0,
        });
      }
      expect(await readFile(join(dir, "dist/claude/generated/dependencies/library/data.bin"), "utf8")).toBe("portable");
      expect(await readFile(join(dir, "dist/codex/generated/dependencies/library/data.bin"), "utf8")).toBe("portable");
      expect(await readFile(join(dir, "dist/opencode/package/generated/dependencies/library/data.bin"), "utf8")).toBe(
        "portable",
      );
      for (const server of [
        "dist/claude/generated/dependencies/bin/server",
        "dist/codex/generated/dependencies/bin/server",
        "dist/opencode/package/generated/dependencies/bin/server",
      ]) {
        expect(existsSync(join(dir, server))).toBe(true);
        if (process.platform !== "win32") expect((await stat(join(dir, server))).mode & 0o777).toBe(0o755);
      }
    } finally {
      delete process.env[callKey];
    }
  });

  it.each(["SKILL.md", "skill.md"])(
    "rejects materialized output that case-insensitively collides with rejected source file %s",
    async (materializedName) => {
      const dir = await mkdtemp(join(tmpdir(), "hooknostic-materialize-rejected-skill-"));
      cleanupDirs.push(dir);
      await writeFile(
        join(dir, "plugin.json"),
        JSON.stringify({ $schema: AGENT_PLUGIN_MANIFEST_SCHEMA, name: "materialize-rejected-skill" }),
      );
      await mkdir(join(dir, "skills/broken"), { recursive: true });
      await writeFile(
        join(dir, "skills/broken/SKILL.md"),
        "---\nname: wrong-name\ndescription: rejected source skill\n---\n",
      );
      const config = join(dir, "hooknostic.config.ts");
      const script =
        "const fs=require('node:fs'),p=require('node:path');" +
        `fs.writeFileSync(p.join(process.argv[1],${JSON.stringify(materializedName)}),'---\\nname: broken\\ndescription: generated skill\\n---\\n')`;
      await writeFile(
        config,
        `const provider = {
          id: "fixture",
          plan({ outputDir }) {
            return { command: process.execPath, args: ["-e", ${JSON.stringify(script)}, outputDir] };
          },
        };
        export default {
          components: {
            root: ".",
            onInvalid: "warn",
            materialize: [{ provider, inputs: {}, into: "skills/broken" }],
            targets: ["claude"],
          },
          targets: {
            claude: {
              version: ${JSON.stringify(claudeHarness.recommendedRange)},
              delivery: "package",
              output: "dist/claude",
            },
          },
        };`,
      );

      const checked = captureIO();
      expect(await runCheck({ config, json: true, registry: defaultAdapterRegistry(), io: checked.io })).toBe(2);
      // The two arms are not the same collision and must not read alike. An
      // identical path collides on every filesystem; only the case-variant one
      // depends on the fold, and saying so for both would tell an author on
      // Linux that the warning is about someone else's machine.
      const expected =
        materializedName === "SKILL.md"
          ? 'writes "skills/broken/SKILL.md", which the source package already ships;'
          : 'writes "skills/broken/skill.md", which the source package already ships as ' +
            '"skills/broken/SKILL.md" on case-insensitive filesystems;';
      expect(JSON.parse(checked.out()).diagnostics).toContainEqual(
        expect.objectContaining({ code: "HN501", severity: "error", message: expect.stringContaining(expected) }),
      );

      const built = captureIO();
      expect(await runBuild({ config, json: true, registry: defaultAdapterRegistry(), io: built.io })).toBe(2);
      expect(existsSync(join(dir, "dist/claude"))).toBe(false);
    },
  );

  it.each(["missing", "non-executable"] as const)(
    "applies onInvalid after final materialized command validation: %s",
    async (problem) => {
      const dir = await mkdtemp(join(tmpdir(), `hooknostic-materialized-command-${problem}-`));
      cleanupDirs.push(dir);
      await writeFile(
        join(dir, "plugin.json"),
        JSON.stringify({ $schema: AGENT_PLUGIN_MANIFEST_SCHEMA, name: `materialized-command-${problem}` }),
      );
      await writeFile(join(dir, "packages.lock"), "locked fixture\n");
      await writeFile(
        join(dir, "mcp.json"),
        JSON.stringify({
          $schema: AGENT_PLUGIN_MCP_SCHEMA,
          mcpServers: { generated: { type: "stdio", command: "./generated/bin/server" } },
        }),
      );
      const script =
        problem === "missing"
          ? "require('node:fs').writeFileSync(require('node:path').join(process.argv[1], 'data'), 'ok')"
          : "const fs=require('node:fs'),p=require('node:path');fs.mkdirSync(p.join(process.argv[1],'bin'),{recursive:true});fs.writeFileSync(p.join(process.argv[1],'bin','server'),'server')";
      const config = join(dir, "hooknostic.config.ts");
      const writeConfig = async (onInvalid?: "warn") =>
        writeFile(
          config,
          `const provider = {
            id: "fixture",
            plan({ outputDir }) {
              return { command: process.execPath, args: ["-e", ${JSON.stringify(script)}, outputDir] };
            },
          };
          export default {
            components: {
              root: ".",
              ${onInvalid === undefined ? "" : `onInvalid: ${JSON.stringify(onInvalid)},`}
              materialize: [{ provider, inputs: { lock: "packages.lock" }, into: "generated" }],
              targets: ["claude"],
            },
            targets: {
              claude: {
                version: ${JSON.stringify(claudeHarness.recommendedRange)},
                delivery: "package",
                output: "dist/claude",
              },
            },
          };`,
        );

      await writeConfig();
      const strict = captureIO();
      expect(await runCheck({ config, json: true, registry: defaultAdapterRegistry(), io: strict.io })).toBe(2);
      expect(JSON.parse(strict.out()).diagnostics).toContainEqual(
        expect.objectContaining({ code: "HN503", severity: "error" }),
      );

      await writeConfig("warn");
      const degraded = captureIO();
      expect(await runCheck({ config, json: true, registry: defaultAdapterRegistry(), io: degraded.io })).toBe(0);
      const report = JSON.parse(degraded.out());
      expect(report.diagnostics).toContainEqual(expect.objectContaining({ code: "HN503", severity: "warn" }));
      expect(report.mcpServers).toEqual([]);
      expect(report.targets.claude.projection.components).not.toHaveProperty("agent-plugin.mcp.stdio");
    },
  );

  it("rejects nameless author metadata in check and build unless explicitly omitted", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-author-"));
    cleanupDirs.push(dir);
    const config = join(dir, "hooknostic.config.ts");
    const output = join(dir, "dist/claude");
    await writeFile(
      join(dir, "plugin.json"),
      JSON.stringify({
        $schema: AGENT_PLUGIN_MANIFEST_SCHEMA,
        name: "author-probe",
        author: { email: "maintainer@example.com" },
      }),
    );
    const writeConfig = async (onUnsupported?: "warn") =>
      writeFile(
        config,
        `export default ${JSON.stringify({
          components: { root: ".", targets: ["claude"], ...(onUnsupported === undefined ? {} : { onUnsupported }) },
          targets: { claude: { version: claudeHarness.recommendedRange, delivery: "package", output: "dist/claude" } },
        })};`,
      );
    await writeConfig();
    for (const run of [runCheck, runBuild]) {
      const capture = captureIO();
      expect(await run({ config, json: true, registry: defaultAdapterRegistry(), io: capture.io })).toBe(2);
      expect(JSON.parse(capture.out()).diagnostics).toContainEqual(
        expect.objectContaining({
          code: "HN205",
          severity: "error",
          component: "agent-plugin.manifest",
        }),
      );
      expect(existsSync(output)).toBe(false);
    }
    await writeConfig("warn");
    const capture = captureIO();
    expect(await runBuild({ config, json: true, registry: defaultAdapterRegistry(), io: capture.io })).toBe(0);
    expect(JSON.parse(await readFile(join(output, ".claude-plugin/plugin.json"), "utf8"))).not.toHaveProperty("author");
    expect(JSON.parse(capture.out()).targets.claude.projection.omissions).toEqual([
      expect.objectContaining({ component: "agent-plugin.manifest", name: "author" }),
    ]);
  });
  // ADR-0019: a deviation is emitted and reported, and only strict mode fails
  // the build for it. Both commands run the projection, so both must agree.
  it("reports a Claude deviation as HN106 and fails only under onDeviation: error", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-deviation-"));
    cleanupDirs.push(dir);
    const config = join(dir, "hooknostic.config.ts");
    const output = join(dir, "dist/claude");
    await writeFile(
      join(dir, "plugin.json"),
      JSON.stringify({ $schema: AGENT_PLUGIN_MANIFEST_SCHEMA, name: "deviates" }),
    );
    await writeFile(
      join(dir, "mcp.json"),
      JSON.stringify({
        $schema: AGENT_PLUGIN_MCP_SCHEMA,
        mcpServers: {
          token: { type: "stdio", command: "node", args: ["--token=${API_TOKEN}"] },
          plain: { type: "stdio", command: "node", args: ["${PLUGIN_ROOT}/server.mjs"] },
        },
      }),
    );
    const writeConfig = async (onDeviation?: "error") =>
      writeFile(
        config,
        `export default ${JSON.stringify({
          components: { root: ".", targets: ["claude"], ...(onDeviation === undefined ? {} : { onDeviation }) },
          targets: { claude: { version: claudeHarness.recommendedRange, delivery: "package", output: "dist/claude" } },
        })};`,
      );
    const deviation = (severity: "warn" | "error") =>
      expect.objectContaining({
        code: "HN106",
        severity,
        target: "claude",
        component: "agent-plugin.mcp.stdio",
        deviation: "claude:mcp-environment-expansion",
        location: { file: "mcp.json#token" },
      });

    await writeConfig();
    const accepted = captureIO();
    expect(await runBuild({ config, json: true, registry: defaultAdapterRegistry(), io: accepted.io })).toBe(0);
    const report = JSON.parse(accepted.out());
    expect(report.diagnostics.filter((item: { code: string }) => item.code === "HN106")).toEqual([deviation("warn")]);
    expect(report.targets.claude.projection.deviations).toEqual([
      expect.objectContaining({ id: "claude:mcp-environment-expansion", name: "token" }),
    ]);
    expect(JSON.parse(await readFile(join(output, ".mcp.json"), "utf8")).mcpServers.token.args).toContain(
      "--token=${API_TOKEN}",
    );

    await writeConfig("error");
    await rm(output, { recursive: true, force: true });
    for (const run of [runCheck, runBuild]) {
      const strict = captureIO();
      expect(await run({ config, json: true, registry: defaultAdapterRegistry(), io: strict.io })).toBe(2);
      expect(JSON.parse(strict.out()).diagnostics).toContainEqual(deviation("error"));
      expect(existsSync(output)).toBe(false);
    }
  });
  // ADR-0021: a skill OpenCode cannot receive under its plugin's name is
  // still emitted, and the author decides whether that fails the build.
  // Default error, because renaming the skill fixes it.
  it("fails an unqualifiable OpenCode skill by default, and ships it under warn or accept", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-degradation-"));
    cleanupDirs.push(dir);
    const config = join(dir, "hooknostic.config.ts");
    const output = join(dir, "dist/opencode");
    await mkdir(join(dir, "skills/review"), { recursive: true });
    await writeFile(join(dir, "plugin.json"), JSON.stringify({ $schema: AGENT_PLUGIN_MANIFEST_SCHEMA, name: "kept" }));
    // A block scalar is a valid name no single-line rewrite can change safely.
    await writeFile(join(dir, "skills/review/SKILL.md"), "---\nname: >-\n  review\ndescription: Review\n---\n");
    const writeConfig = async (policy: Record<string, unknown>) =>
      writeFile(
        config,
        `export default ${JSON.stringify({
          components: { root: ".", targets: ["opencode"], ...policy },
          targets: {
            opencode: { version: opencodeHarness.recommendedRange, delivery: "package", output: "dist/opencode" },
          },
        })};`,
      );
    const degradation = (severity: "info" | "warn" | "error") =>
      expect.objectContaining({
        code: "HN101",
        severity,
        target: "opencode",
        component: "agent-plugin.skills",
        degradation: "opencode:skill-name-unqualified",
        location: { file: "skills/review/SKILL.md" },
      });

    await writeConfig({});
    for (const run of [runCheck, runBuild]) {
      const strict = captureIO();
      expect(await run({ config, json: true, registry: defaultAdapterRegistry(), io: strict.io })).toBe(2);
      expect(JSON.parse(strict.out()).diagnostics).toContainEqual(degradation("error"));
      expect(existsSync(output)).toBe(false);
    }

    for (const [policy, severity] of [
      [{ onDegraded: "warn" }, "warn"],
      [{ accept: ["opencode:skill-name-unqualified"] }, "info"],
    ] as const) {
      await writeConfig(policy);
      await rm(output, { recursive: true, force: true });
      const shipped = captureIO();
      expect(await runBuild({ config, json: true, registry: defaultAdapterRegistry(), io: shipped.io })).toBe(0);
      const report = JSON.parse(shipped.out());
      expect(report.diagnostics.filter((item: { code: string }) => item.code === "HN101")).toEqual([
        degradation(severity),
      ]);
      // Recorded either way, so CI can see what shipped without parsing diagnostics.
      expect(report.targets.opencode.projection.degradations).toEqual([
        expect.objectContaining({ id: "opencode:skill-name-unqualified", name: "review" }),
      ]);
      expect(await readFile(join(output, "package/skills/review/SKILL.md"), "utf8")).toContain("name: >-\n  review\n");
    }
  });

  // The author's choice between two valid outputs, not a policy: authored
  // names ship as written, so there is nothing to rename and nothing to fail.
  it("keeps authored OpenCode skill names under skillNames: authored", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-authored-"));
    cleanupDirs.push(dir);
    const config = join(dir, "hooknostic.config.ts");
    await mkdir(join(dir, "skills/review"), { recursive: true });
    await mkdir(join(dir, "skills/folded"), { recursive: true });
    await writeFile(join(dir, "plugin.json"), JSON.stringify({ $schema: AGENT_PLUGIN_MANIFEST_SCHEMA, name: "mine" }));
    await writeFile(join(dir, "skills/review/SKILL.md"), "---\nname: review\ndescription: Review\n---\n");
    // Would be an unqualifiable skill, and so an error, under the default.
    await writeFile(join(dir, "skills/folded/SKILL.md"), "---\nname: >-\n  folded\ndescription: Folded\n---\n");
    await writeFile(
      config,
      `export default ${JSON.stringify({
        components: { root: ".", targets: ["opencode"] },
        targets: {
          opencode: {
            version: opencodeHarness.recommendedRange,
            delivery: "package",
            output: "dist/opencode",
            skillNames: "authored",
          },
        },
      })};`,
    );
    const io = captureIO();
    expect(await runBuild({ config, json: true, registry: defaultAdapterRegistry(), io: io.io })).toBe(0);
    const report = JSON.parse(io.out());
    expect(report.targets.opencode.projection.components["agent-plugin.skills"]).toMatchObject({ support: "exact" });
    expect(report.targets.opencode.projection.degradations).toBeUndefined();
    expect(report.diagnostics.filter((item: { code: string }) => item.code === "HN101")).toEqual([]);
    expect(await readFile(join(dir, "dist/opencode/package/skills/review/SKILL.md"), "utf8")).toBe(
      "---\nname: review\ndescription: Review\n---\n",
    );
  });

  // Claude and Codex qualify skills themselves, so the option would do nothing
  // there; project delivery never renames on any harness.
  it("refuses skillNames where no projection renames skills", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-skillnames-"));
    cleanupDirs.push(dir);
    const config = join(dir, "hooknostic.config.ts");
    await writeFile(join(dir, "plugin.json"), JSON.stringify({ $schema: AGENT_PLUGIN_MANIFEST_SCHEMA, name: "mine" }));
    const write = (target: Record<string, unknown>) =>
      writeFile(
        config,
        `export default ${JSON.stringify({ components: { root: ".", targets: ["claude"] }, targets: { claude: target } })};`,
      );

    await write({
      version: claudeHarness.recommendedRange,
      delivery: "package",
      output: "dist",
      skillNames: "authored",
    });
    const packaged = captureIO();
    expect(await runCheck({ config, json: true, registry: defaultAdapterRegistry(), io: packaged.io })).toBe(2);
    expect(JSON.parse(packaged.out()).diagnostics).toContainEqual(
      expect.objectContaining({
        code: "HN501",
        target: "claude",
        message: expect.stringContaining("skillNames") as unknown,
      }),
    );

    await write({ version: claudeHarness.recommendedRange, delivery: "project", output: ".", skillNames: "qualified" });
    const project = captureIO();
    expect(await runCheck({ config, json: true, registry: defaultAdapterRegistry(), io: project.io })).toBe(2);
    expect(project.out()).toContain("skillNames requires package delivery");
  });

  // A misspelt id would otherwise accept nothing, silently.
  it("refuses a components.accept id no configured adapter declares", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-accept-"));
    cleanupDirs.push(dir);
    const config = join(dir, "hooknostic.config.ts");
    await writeFile(join(dir, "plugin.json"), JSON.stringify({ $schema: AGENT_PLUGIN_MANIFEST_SCHEMA, name: "typo" }));
    await writeFile(
      config,
      `export default ${JSON.stringify({
        // Declared, but by an adapter no target here uses.
        components: { root: ".", targets: ["opencode"], accept: ["claude:mcp-environment-expansion"] },
        targets: { opencode: { version: opencodeHarness.recommendedRange, delivery: "package", output: "dist" } },
      })};`,
    );
    const io = captureIO();
    expect(await runCheck({ config, json: true, registry: defaultAdapterRegistry(), io: io.io })).toBe(2);
    expect(JSON.parse(io.out()).diagnostics).toContainEqual(
      expect.objectContaining({
        code: "HN501",
        severity: "error",
        message: expect.stringContaining('"claude:mcp-environment-expansion"') as unknown,
      }),
    );
  });

  // Package delivery used to accept any supported component level while
  // project delivery enforced compatibility.minimum. Codex stdio is emulated,
  // so `minimum: "exact"` must reach it, and a warning must not mark the
  // still-emitted component as skipped.
  it("applies compatibility.minimum to package-projected components", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-package-minimum-"));
    cleanupDirs.push(dir);
    const config = join(dir, "hooknostic.config.ts");
    const output = join(dir, "dist/codex");
    await writeFile(
      join(dir, "plugin.json"),
      JSON.stringify({ $schema: AGENT_PLUGIN_MANIFEST_SCHEMA, name: "minimum", version: "1.0.0" }),
    );
    await writeFile(
      join(dir, "mcp.json"),
      JSON.stringify({
        $schema: AGENT_PLUGIN_MCP_SCHEMA,
        mcpServers: { local: { type: "stdio", command: "node", args: ["${PLUGIN_ROOT}/server.mjs"] } },
      }),
    );
    const writeConfig = async (onBelowMinimum: "warn" | "error") =>
      writeFile(
        config,
        `export default ${JSON.stringify({
          components: { root: ".", targets: ["codex"] },
          targets: {
            codex: {
              version: CODEX_PLUGIN_MODE_RANGE,
              delivery: "package",
              output: "dist/codex",
              compatibility: { minimum: "exact", onBelowMinimum },
            },
          },
        })};`,
      );
    const belowMinimum = (severity: "warn" | "error") =>
      expect.objectContaining({
        code: "HN206",
        severity,
        target: "codex",
        component: "agent-plugin.mcp.stdio",
        support: "emulated",
      });

    await writeConfig("warn");
    const accepted = captureIO();
    expect(await runBuild({ config, json: true, registry: defaultAdapterRegistry(), io: accepted.io })).toBe(0);
    const report = JSON.parse(accepted.out());
    expect(report.diagnostics).toContainEqual(belowMinimum("warn"));
    expect(report.targets.codex.projection.components["agent-plugin.mcp.stdio"]).toEqual({
      support: "emulated",
      discovered: 1,
      emitted: 1,
      skipped: 0,
    });
    expect(report.targets.codex.projection.omissions).toEqual([]);

    await writeConfig("error");
    await rm(output, { recursive: true, force: true });
    for (const run of [runCheck, runBuild]) {
      const refused = captureIO();
      expect(await run({ config, json: true, registry: defaultAdapterRegistry(), io: refused.io })).toBe(2);
      const result = JSON.parse(refused.out());
      expect(result.diagnostics).toContainEqual(belowMinimum("error"));
      // Refused, not omitted: the analyzed report must not call it skipped.
      expect(result.targets.codex.projection.components["agent-plugin.mcp.stdio"]).toMatchObject({ skipped: 0 });
      expect(existsSync(output)).toBe(false);
    }
  });
  it("builds the rewrite-shell example into four self-contained target artifacts", { timeout: 120_000 }, async () => {
    const dir = await cleanExample("rewrite-shell");
    const { io, out } = captureIO();
    const code = await runBuild({
      config: join(dir, "hooknostic.config.ts"),
      json: true,
      registry: defaultAdapterRegistry(),
      io,
    });
    expect(code, out()).toBe(0);

    const report = JSON.parse(out());
    expect(report.schemaVersion).toBe(2);
    expect(Object.keys(report.targets).sort()).toEqual(["claude", "codex", "opencode", "pi"]);
    for (const target of Object.values(report.targets) as { status: string }[]) {
      expect(target.status).toBe("success");
    }
    expect(report.targets.claude.capabilities.unsupported).toBe(0);
    // The example accepts Claude's approximate rewrite for an optional
    // capability. Enabled is not exact: the build says so, with the rationale
    // that names the auto-mode refusals and the Bash-only Monitor gap (review
    // finding: the report counted one approximate capability and had no
    // diagnostic for it).
    expect(report.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "HN101",
        severity: "info",
        target: "claude",
        capability: "tool.before.input.replace",
        requested: "optional",
        support: "approximate",
        rationale: expect.stringMatching(
          /including documented-exempt tools[\s\S]*selecting Bash by nativeName without Monitor/,
        ),
      }),
    );

    // Self-contained per-target outputs (design §8.4).
    const claudeRuntime = join(dir, "dist/claude/runtime/hooknostic.mjs");
    expect(existsSync(join(dir, "dist/claude/.claude-plugin/plugin.json"))).toBe(true);
    expect(existsSync(join(dir, "dist/claude/hooks/hooks.json"))).toBe(true);
    expect(existsSync(claudeRuntime)).toBe(true);
    expect(existsSync(join(dir, "dist/codex/.codex/hooks.json"))).toBe(true);
    expect(existsSync(join(dir, "dist/codex/.codex/hooknostic/hooknostic.mjs"))).toBe(true);
    expect(existsSync(join(dir, "dist/opencode/.opencode/plugins/hooknostic.js"))).toBe(true);
    expect(existsSync(join(dir, "dist/pi/.pi/extensions/hooknostic.js"))).toBe(true);

    // The bundle embeds the portable handlers — no cross-directory refs.
    const bundle = await readFile(claudeRuntime, "utf8");
    expect(bundle).toContain("Refusing destructive root deletion");
    expect(bundle).not.toContain('require("@hooknostic');

    // Build report on disk, versioned for CI consumption.
    const onDisk = JSON.parse(await readFile(join(dir, "hooknostic-build.json"), "utf8"));
    expect(onDisk.schemaVersion).toBe(2);
    expect(onDisk.hooknosticVersion).toBe(ROOT_VERSION);

    // Determinism: a second build emits identical manifests.
    const firstHooksJson = await readFile(join(dir, "dist/claude/hooks/hooks.json"), "utf8");
    const second = captureIO();
    expect(
      await runBuild({
        config: join(dir, "hooknostic.config.ts"),
        json: true,
        registry: defaultAdapterRegistry(),
        io: second.io,
      }),
    ).toBe(0);
    expect(await readFile(join(dir, "dist/claude/hooks/hooks.json"), "utf8")).toBe(firstHooksJson);
  });

  it("settles pi's MCP line in each artifact from its target range", { timeout: 120_000 }, async () => {
    // ADR-0032: the shim cannot check a range, so the build tells it whether
    // its target is within the 1.x line, whose native MCP channel it decodes.
    const dir = await cleanExample("rewrite-shell");
    const legacy = piCapabilityProfiles.find(
      (profile) => !rangeCoversVersion(profile.range, piHarness.referenceVersion),
    )!.range;
    const config = join(dir, "hooknostic.config.ts");
    const source = await readFile(config, "utf8");
    expect(source).toContain(JSON.stringify(piHarness.recommendedRange));
    await writeFile(
      config,
      source.replace(
        /pi: \{[^}]*\},/,
        `pi: { version: ${JSON.stringify(piHarness.recommendedRange)}, delivery: "project", output: "./dist/pi" },\n    legacy: { adapter: "pi", version: ${JSON.stringify(legacy)}, delivery: "project", output: "./dist/legacy" },`,
      ),
    );
    const { io, out } = captureIO();
    expect(await runBuild({ config, json: true, registry: defaultAdapterRegistry(), io }), out()).toBe(0);
    expect(await readFile(join(dir, "dist/legacy/.pi/extensions/hooknostic.js"), "utf8")).toContain("nativeMcp: false");
    expect(await readFile(join(dir, "dist/pi/.pi/extensions/hooknostic.js"), "utf8")).not.toContain("nativeMcp: false");
  });

  it("emits identical bytes no matter which directory the build was invoked from", { timeout: 240_000 }, async () => {
    // esbuild writes each module's path into a `// <path>` banner relative to
    // absWorkingDir, which defaults to the working directory. Unanchored, the
    // same source produced different bytes from the repo root than from the
    // config's own directory -- so "the committed artifact matches its source"
    // became a claim about where the developer happened to stand, and a
    // consumer's drift check reported staleness when nothing was stale. Found
    // in the wild: a real consumer's three artifacts moved 87 lines.
    //
    // This has to spawn the CLI rather than call runBuild and chdir between
    // calls. esbuild runs as a long-lived service process whose working
    // directory is fixed when it starts, so an in-process process.chdir() does
    // not reach it and the test passes with the fix removed -- verified.
    const dir = await cleanExample("rewrite-shell");
    const runtime = join(dir, "dist/claude/runtime/hooknostic.mjs");
    const cli = join(REPO, "packages/cli/bin/hooknostic.mjs");

    const bundleBuiltFrom = async (cwd: string) => {
      const run = spawnSync(process.execPath, [cli, "build", "--config", join(dir, "hooknostic.config.ts")], {
        cwd,
        encoding: "utf8",
        timeout: 120_000,
      });
      expect(
        run.status,
        `${run.stdout}
${run.stderr}`,
      ).toBe(0);
      return readFile(runtime, "utf8");
    };

    const fromRepoRoot = await bundleBuiltFrom(REPO);
    const fromConfigDir = await bundleBuiltFrom(dir);
    expect(fromConfigDir).toBe(fromRepoRoot);
  });

  it("warns when a declared MCP environment names a server the package does not declare", async () => {
    // The usual cause is a server renamed in mcp.json. Forwarding silently
    // stops, which on Codex looks exactly like a credential the user forgot to
    // set -- so the build says which name went nowhere.
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-mcpenv-"));
    cleanupDirs.push(dir);
    await writeFile(
      join(dir, "plugin.json"),
      JSON.stringify({ $schema: AGENT_PLUGIN_MANIFEST_SCHEMA, name: "mcpenv", version: "1.0.0" }),
    );
    await writeFile(
      join(dir, "mcp.json"),
      JSON.stringify({
        $schema: AGENT_PLUGIN_MCP_SCHEMA,
        mcpServers: {
          present: { type: "stdio", command: "node" },
          remote: { type: "streamable-http", url: "https://example.invalid/mcp" },
        },
      }),
    );
    await writeFile(
      join(dir, "hooknostic.config.ts"),
      `export default {
          components: {
            root: ".",
            targets: ["copy"],
            mcpEnvironment: { present: ["KEPT"], renamed: ["LOST"], remote: ["ALSO_LOST"] },
          },
          targets: { copy: { version: ">=1.0 <2", delivery: "package", output: "./dist/copy" } },
        };`,
    );

    const json = captureIO();
    await runBuild({
      config: join(dir, "hooknostic.config.ts"),
      json: true,
      registry: { copy: copyThroughAdapter() },
      io: json.io,
      evaluate: { alias: { "@hooknostic/sdk": join(REPO, "packages/sdk/src/index.ts") } },
    });
    const warnings = (JSON.parse(json.out()).diagnostics as { code: string; message: string }[]).filter(
      (diagnostic) => diagnostic.code === "HN105",
    );

    // A name matching nothing, and a name matching a server with no child to
    // receive the value: both forward nothing, so both are reported.
    expect(warnings.map((warning) => warning.message)).toEqual([
      expect.stringContaining('names "remote", which is a streamable-http server, not stdio'),
      expect.stringContaining('names "renamed", which mcp.json does not declare'),
    ]);
    expect(warnings.every((warning) => !warning.message.includes('"present"'))).toBe(true);
  });

  // HN105 comes from the server list Hooknostic writes into a launcher it
  // generates, never from projected files: a package may ship files of the same
  // names, and Copilot's projection copies them as written.
  it.each([
    [
      "an authored launcher document beside an authored launcher",
      "runtime",
      { plugin: "authored", servers: [{ name: "tools", command: "node", env: { PLUGıN_ROOT: "x" } }] },
    ],
    ["an unrelated document that is no launcher's", "data", { servers: [null] }],
  ])("reports nothing for %s", async (_label, directory, document) => {
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-authored-launcher-"));
    cleanupDirs.push(dir);
    await mkdir(join(dir, directory), { recursive: true });
    await writeFile(
      join(dir, "plugin.json"),
      JSON.stringify({ $schema: AGENT_PLUGIN_MANIFEST_SCHEMA, name: "authored", version: "1.0.0" }),
    );
    await writeFile(join(dir, directory, "mcp-launcher.mjs"), "export {};\n");
    await writeFile(join(dir, directory, "mcp-servers.json"), JSON.stringify(document));
    await writeFile(
      join(dir, "hooknostic.config.ts"),
      `export default {
          components: { root: "." },
          targets: { copilot: { version: ${JSON.stringify(copilotHarness.recommendedRange)}, delivery: "package", output: "./dist/copilot" } },
        };`,
    );

    const json = captureIO();
    const code = await runBuild({
      config: join(dir, "hooknostic.config.ts"),
      json: true,
      registry: defaultAdapterRegistry(),
      io: json.io,
      evaluate: { alias: { "@hooknostic/sdk": join(REPO, "packages/sdk/src/index.ts") } },
    });
    const report = JSON.parse(json.out()) as { diagnostics: { code: string }[] };
    expect(code, json.out()).toBe(0);
    expect(report.diagnostics.filter((diagnostic) => ["HN105", "HN301"].includes(diagnostic.code))).toEqual([]);
    // Shipped as authored.
    expect(existsSync(join(dir, "dist/copilot", directory, "mcp-servers.json"))).toBe(true);
  });

  it("points HN105 for a direct MCP source at the configured file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-envkey-direct-"));
    cleanupDirs.push(dir);
    await writeFile(
      join(dir, "services.json"),
      JSON.stringify({
        $schema: AGENT_PLUGIN_MCP_SCHEMA,
        mcpServers: { tools: { type: "stdio", command: "node", env: { PLUGıN_ROOT: "lost" } } },
      }),
    );
    await writeFile(
      join(dir, "hooknostic.config.ts"),
      `export default {
          project: { root: "." },
          components: { mcp: "./services.json" },
          targets: { codex: { version: ${JSON.stringify(CODEX_PLUGIN_MODE_RANGE)}, delivery: "project", output: ".hooknostic/artifacts/codex" } },
        };`,
    );
    const json = captureIO();
    const code = await runBuild({
      config: join(dir, "hooknostic.config.ts"),
      json: true,
      registry: defaultAdapterRegistry(),
      io: json.io,
      evaluate: { alias: { "@hooknostic/sdk": join(REPO, "packages/sdk/src/index.ts") } },
    });
    expect(code, json.out()).toBe(0);
    const report = JSON.parse(json.out()) as { diagnostics: Record<string, unknown>[] };
    expect(report.diagnostics.filter((diagnostic) => diagnostic["code"] === "HN105")).toEqual([
      // Resolved, as the source itself is loaded and its load errors name it.
      expect.objectContaining({
        target: "codex",
        location: { file: `${join(dir, "services.json")}#/mcpServers/tools` },
      }),
    ]);
  });

  it("warns, per target, when a declared env key cannot reach a server its launcher starts on Windows", async () => {
    // Valid to the loader, because Windows keeps the dotless ı apart from I,
    // but Node's spawn merges PLUGıN_ROOT with the launcher's PLUGIN_ROOT. Only
    // a target that starts the server through the self-resolving launcher
    // loses it: Copilot's package hands mcp.json to Copilot and ships none.
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-envkey-"));
    cleanupDirs.push(dir);
    await writeFile(
      join(dir, "plugin.json"),
      JSON.stringify({ $schema: AGENT_PLUGIN_MANIFEST_SCHEMA, name: "envkey", version: "1.0.0" }),
    );
    await writeFile(
      join(dir, "mcp.json"),
      JSON.stringify({
        $schema: AGENT_PLUGIN_MCP_SCHEMA,
        mcpServers: {
          tools: { type: "stdio", command: "node", env: { PLUGıN_ROOT: "lost", Exact_Name: "kept" } },
        },
      }),
    );
    const copilot = `copilot: { version: ${JSON.stringify(copilotHarness.recommendedRange)}, delivery: "package", output: "./dist/copilot" }`;
    const codex = `codex: { version: ${JSON.stringify(CODEX_PLUGIN_MODE_RANGE)}, delivery: "package", output: "./dist/codex" }`;
    const build = async (targets: string[], project = "") => {
      await writeFile(
        join(dir, "hooknostic.config.ts"),
        `export default { ${project} components: { root: "." }, targets: { ${targets.join(", ")} } };`,
      );
      const json = captureIO();
      const code = await runBuild({
        config: join(dir, "hooknostic.config.ts"),
        json: true,
        registry: defaultAdapterRegistry(),
        io: json.io,
        evaluate: { alias: { "@hooknostic/sdk": join(REPO, "packages/sdk/src/index.ts") } },
      });
      expect(code, json.out()).toBe(0);
      const report = JSON.parse(json.out()) as { diagnostics: Record<string, unknown>[] };
      return report.diagnostics.filter((diagnostic) => diagnostic["code"] === "HN105");
    };

    expect(await build([copilot])).toEqual([]);
    expect(existsSync(join(dir, "dist/copilot/mcp.json"))).toBe(true);

    // A warning, because the key arrives everywhere but Windows.
    expect(await build([copilot, codex])).toEqual([
      {
        code: "HN105",
        severity: "warn",
        target: "codex",
        component: "agent-plugin.mcp.stdio",
        location: { file: "mcp.json#/mcpServers/tools" },
        message:
          'MCP server "tools" declares env key "PLUGıN_ROOT", which will not reach the server on Windows: target "codex" starts it through Hooknostic\'s generated launcher, where Node\'s spawn merges the key with "PLUGIN_ROOT", a variable Windows keeps apart from it, and passes "PLUGIN_ROOT".',
        remediation: 'rename "PLUGıN_ROOT" so that toUpperCase() does not turn it into "PLUGIN_ROOT".',
      },
    ]);

    // Project delivery generates the launcher through projectMcpLauncher.
    const projectCodex = `codex: { version: ${JSON.stringify(CODEX_PLUGIN_MODE_RANGE)}, delivery: "project", output: ".hooknostic/artifacts/codex" }`;
    expect(await build([projectCodex], 'project: { root: "." },')).toEqual([
      expect.objectContaining({ code: "HN105", target: "codex", location: { file: "mcp.json#/mcpServers/tools" } }),
    ]);
  });

  it("does not inventory a previous package output as source on the next build", { timeout: 120_000 }, async () => {
    // With `root: "."` the output sits inside the inventory root.
    // If it is not excluded, build N+1 copies build N's package into the new
    // one and the tree nests a level deeper every run.
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-repackage-"));
    cleanupDirs.push(dir);
    await mkdir(join(dir, "skills/probe"), { recursive: true });
    await writeFile(
      join(dir, "plugin.json"),
      JSON.stringify({ $schema: AGENT_PLUGIN_MANIFEST_SCHEMA, name: "repack", version: "1.0.0" }),
    );
    await writeFile(join(dir, "skills/probe/SKILL.md"), "---\nname: probe\ndescription: Probe\n---\n");
    await writeFile(
      join(dir, "hooknostic.config.ts"),
      `export default {
          components: { root: ".", targets: ["copy"] },
          targets: {
            copy: {
              version: ">=1.0 <2",
              delivery: "package",
              output: "./dist/copy",
            },
          },
        };`,
    );

    const copiedCounts: number[] = [];
    for (let run = 0; run < 3; run += 1) {
      const json = captureIO();
      expect(
        await runBuild({
          config: join(dir, "hooknostic.config.ts"),
          json: true,
          registry: { copy: copyThroughAdapter() },
          io: json.io,
          evaluate: { alias: { "@hooknostic/sdk": join(REPO, "packages/sdk/src/index.ts") } },
        }),
        json.out(),
      ).toBe(0);
      copiedCounts.push(JSON.parse(json.out()).targets.copy.projection.copiedFileCount);
    }

    // Two files, unchanged across runs: the count grew 2 -> 4 -> 6 before the fix.
    expect(copiedCounts).toEqual([2, 2, 2]);
    // The manifest is what a nested copy would duplicate first.
    expect(existsSync(join(dir, "dist/copy/dist/copy/plugin.json"))).toBe(false);
    // `dist/` itself survives as an EMPTY directory: only its contents are
    // excluded, and the loader preserves empty package directories on purpose
    // (an MCP `cwd` may be one). Nothing from a previous build is inside it.
    expect(existsSync(join(dir, "dist/copy/dist/copy"))).toBe(false);
  });

  it("fails a target whose projection drops the compiled hook artifacts", { timeout: 120_000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-drophooks-"));
    cleanupDirs.push(dir);
    await writeFile(
      join(dir, "plugin.json"),
      JSON.stringify({ $schema: AGENT_PLUGIN_MANIFEST_SCHEMA, name: "drops", version: "1.0.0" }),
    );
    await writeFile(
      join(dir, "hooks.ts"),
      `import { definePlugin, hook } from "@hooknostic/sdk";
         export default definePlugin({ name: "drops", hooks: [hook("session.start", { id: "s", async run() {} })] });`,
    );
    await writeFile(
      join(dir, "hooknostic.config.ts"),
      `export default {
          entry: "./hooks.ts",
          components: { root: ".", targets: ["drops"] },
          targets: { drops: { version: ">=1.0 <2", delivery: "package", output: "./dist/drops" } },
        };`,
    );

    const capture = captureIO();
    expect(
      await runBuild({
        config: join(dir, "hooknostic.config.ts"),
        json: true,
        registry: { drops: dropsHookArtifactsAdapter() },
        io: capture.io,
        evaluate: { alias: { "@hooknostic/sdk": join(REPO, "packages/sdk/src/index.ts") } },
      }),
      capture.out(),
    ).toBe(2);
    const report = JSON.parse(capture.out());
    expect(report.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "HN301",
        severity: "error",
        target: "drops",
        message: expect.stringContaining("fake-plugin.json"),
      }),
    );
    expect(report.targets.drops.status).toBe("failed");
    // The package the projector did produce must not reach disk: it would be
    // an installable plugin with no hooks in it.
    expect(existsSync(join(dir, "dist/drops"))).toBe(false);
  });

  it(
    "projects one Agent Plugin into native packages for both OpenCode families without modifying the source",
    { timeout: 120_000 },
    async () => {
      const dir = await cleanExample("agent-plugin");
      const manifestBefore = await readFile(join(dir, "plugin.json"), "utf8");

      const { io, out } = captureIO();
      const code = await runBuild({
        config: join(dir, "hooknostic.config.ts"),
        json: true,
        registry: defaultAdapterRegistry(),
        io,
      });
      expect(code, out()).toBe(0);

      const report = JSON.parse(out());
      expect(report.components.targets).toEqual(["claude", "codex", "copilot", "opencode", "legacy", "pi"]);
      for (const id of ["claude", "codex", "copilot", "opencode", "legacy", "pi"]) {
        expect(report.targets[id].projection, id).toMatchObject({ status: "success" });
      }

      // `artifacts` lists what the build generated, not what it copied, and the
      // split comes from the projector's own `copiedPaths` rather than from any
      // path layout core knows about.
      expect(report.targets.claude.artifacts).toEqual(
        expect.arrayContaining([
          ".claude-plugin/plugin.json",
          ".mcp.json",
          "hooks/hooks.json",
          "runtime/hooknostic.mjs",
        ]),
      );
      expect(report.targets.claude.artifacts).not.toContain("skills/greet/SKILL.md");
      expect(report.targets.claude.artifacts).not.toContain("src/greet-mcp.mjs");

      // The portable root remains untouched; native material exists only in output.
      expect(existsSync(join(dir, "com.anthropic.claude-code"))).toBe(false);
      expect(existsSync(join(dir, "dist/claude/hooks/hooks.json"))).toBe(true);
      expect(existsSync(join(dir, "dist/claude/runtime/hooknostic.mjs"))).toBe(true);
      expect(existsSync(join(dir, "dist/claude/src/greet-mcp.mjs"))).toBe(true);
      expect(await readFile(join(dir, "plugin.json"), "utf8")).toBe(manifestBefore);

      const mcpJson = JSON.parse(await readFile(join(dir, "dist/claude/.mcp.json"), "utf8"));
      expect(mcpJson.mcpServers.greeter).toMatchObject({
        type: "stdio",
        command: "node",
        args: [
          "${CLAUDE_PLUGIN_ROOT}/runtime/mcp-launcher.mjs",
          "${CLAUDE_PLUGIN_ROOT}",
          "node",
          "${CLAUDE_PLUGIN_ROOT}/bundled/greet-mcp.mjs",
        ],
      });

      expect(existsSync(join(dir, "dist/claude/bundled/greet-mcp.mjs"))).toBe(true);
      expect(existsSync(join(dir, "dist/claude/package-lock.json"))).toBe(false);

      // plugin.json metadata filled the gaps in the plugin spec.
      const pluginJson = JSON.parse(await readFile(join(dir, "dist/claude/.claude-plugin/plugin.json"), "utf8"));
      expect(pluginJson).toMatchObject({
        name: "combined-example",
        version: "1.0.0",
        description: "Agent Plugins package with a skill, MCP server, and hooknostic-compiled lifecycle hooks",
        license: "MIT",
      });

      // MCP-capable harnesses get all three components in one installable unit; the
      // Codex manifest naming its hooks is what a local-mode target would
      // silently omit.
      const codexManifest = JSON.parse(await readFile(join(dir, "dist/codex/.codex-plugin/plugin.json"), "utf8"));
      expect(codexManifest).toMatchObject({
        skills: "./skills/",
        mcpServers: "./.mcp.json",
        hooks: "./hooks.json",
      });
      expect(existsSync(join(dir, "dist/codex/skills/greet/SKILL.md"))).toBe(true);
      expect(existsSync(join(dir, "dist/opencode/package/skills/greet/SKILL.md"))).toBe(true);
      expect(existsSync(join(dir, "dist/opencode/hooknostic.js"))).toBe(true);
      // The MCP server's implementation, which its argv names with
      // ${PLUGIN_ROOT}: shipping the argv without the file is a server that
      // cannot start, reported emitted.
      expect(existsSync(join(dir, "dist/opencode/package/src/greet-mcp.mjs"))).toBe(true);
      // Copilot reads Agent Plugins 1.0 natively: the portable manifest, skills
      // and mcp.json ship as authored, with hooks under its client extension.
      for (const path of ["plugin.json", "mcp.json", "skills/greet/SKILL.md", "bundled/greet-mcp.mjs"]) {
        expect(existsSync(join(dir, "dist/copilot", path)), path).toBe(true);
      }
      // The marketplace index registers dist/copilot; it is not package content.
      expect(existsSync(join(dir, "dist/copilot/.github"))).toBe(false);
      expect(await readFile(join(dir, "dist/copilot/com.github.copilot/hooks/hooks.json"), "utf8")).toContain(
        "runtime/hooknostic.mjs",
      );
      expect(await readFile(join(dir, "dist/copilot/runtime/hooknostic.mjs"), "utf8")).toContain(
        "Hooknostic marketplace probe blocked.",
      );

      for (const id of ["claude", "codex", "copilot", "opencode", "legacy"]) {
        expect(report.targets[id].projection.omissions, id).toEqual([]);
      }
    },
  );

  it("builds Pi in the default combined example with its MCP server registered", async () => {
    const dir = await cleanExample("agent-plugin");
    const mcpBefore = await readFile(join(dir, "mcp.json"), "utf8");
    const config = join(dir, "hooknostic.config.ts");
    for (const run of [runCheck, runBuild]) {
      const capture = captureIO();
      expect(await run({ config, json: true, registry: defaultAdapterRegistry(), io: capture.io }), capture.out()).toBe(
        0,
      );
      const report = JSON.parse(capture.out());
      expect(Object.keys(report.targets)).toContain("pi");
      expect(report.targets.pi.projection).toMatchObject({
        status: "success",
        components: {
          "agent-plugin.mcp.stdio": { support: "emulated", discovered: 1, emitted: 1, skipped: 0 },
        },
      });
      expect(report.targets.pi.projection.omissions).toEqual([]);
      expect(report.diagnostics).not.toContainEqual(expect.objectContaining({ code: "HN205" }));
    }
    const output = join(dir, "dist/pi");
    const manifest = JSON.parse(await readFile(join(output, "package.json"), "utf8"));
    expect(manifest.pi).toEqual({
      extensions: ["./hooknostic.js", "./hooknostic-mcp.js"],
      skills: ["./package/skills/greet"],
    });
    expect(JSON.parse(await readFile(join(output, "hooknostic-runtime/mcp-servers.json"), "utf8"))).toEqual({
      plugin: "combined-example",
      servers: [{ name: "greeter", command: "node", args: ["${PLUGIN_ROOT}/bundled/greet-mcp.mjs"] }],
    });
    expect(await readFile(join(output, "hooknostic.js"), "utf8")).toContain("Hooknostic marketplace probe blocked.");
    expect(await readFile(join(output, "package/skills/greet/SKILL.md"), "utf8")).toContain("git status --short");
    // The portable source stays read-only input.
    expect(await readFile(join(dir, "mcp.json"), "utf8")).toBe(mcpBefore);
  });

  it("builds a pi package with a discovered skill and no nonexistent hook extension", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-pi-package-build-"));
    cleanupDirs.push(dir);
    await mkdir(join(dir, "skills", "review"), { recursive: true });
    await writeFile(
      join(dir, "plugin.json"),
      JSON.stringify({ $schema: AGENT_PLUGIN_MANIFEST_SCHEMA, name: "pi-build", version: "1.0.0" }),
    );
    await writeFile(join(dir, "skills", "review", "SKILL.md"), "---\nname: review\ndescription: Review code\n---\n");
    await writeFile(
      join(dir, "hooknostic.config.ts"),
      `export default {
        components: { root: ".", targets: ["pi"] },
        targets: { pi: { version: "${piHarness.recommendedRange}", delivery: "package", output: "./dist/pi" } }
      };`,
    );
    const capture = captureIO();
    const code = await runBuild({
      config: join(dir, "hooknostic.config.ts"),
      registry: defaultAdapterRegistry(),
      io: capture.io,
      json: true,
    });
    expect(code, capture.out()).toBe(0);
    const manifest = JSON.parse(await readFile(join(dir, "dist/pi/package.json"), "utf8"));
    expect(manifest).toMatchObject({ name: "pi-build", pi: { skills: ["./package/skills/review"] } });
    expect(manifest.pi).not.toHaveProperty("extensions");
    expect(existsSync(join(dir, "dist/pi/package/skills/review/SKILL.md"))).toBe(true);
    expect(JSON.parse(capture.out()).targets.pi.projection).toMatchObject({ status: "success" });
  });

  it("preserves an empty package directory used as MCP cwd", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-empty-cwd-"));
    cleanupDirs.push(dir);
    await mkdir(join(dir, "worker"));
    await writeFile(
      join(dir, "plugin.json"),
      JSON.stringify({
        $schema: AGENT_PLUGIN_MANIFEST_SCHEMA,
        name: "empty-cwd",
      }),
    );
    await writeFile(
      join(dir, "mcp.json"),
      JSON.stringify({
        $schema: AGENT_PLUGIN_MCP_SCHEMA,
        mcpServers: {
          worker: {
            type: "stdio",
            command: "node",
            cwd: "./worker/",
            args: ["-e", "console.log(process.cwd())"],
          },
          rooted: {
            type: "stdio",
            command: "node",
            cwd: "${PLUGIN_ROOT}/worker",
            args: ["-e", "console.log(process.cwd())"],
          },
        },
      }),
    );
    await writeFile(
      join(dir, "hooknostic.config.ts"),
      `export default {
      components: { root: ".", targets: ["claude"] },
      targets: { claude: { version: "${claudeHarness.recommendedRange}", delivery: "package", output: "./dist" } }
    };`,
    );
    const capture = captureIO();
    expect(
      await runBuild({
        config: join(dir, "hooknostic.config.ts"),
        json: true,
        registry: defaultAdapterRegistry(),
        io: capture.io,
      }),
      capture.out(),
    ).toBe(0);
    const output = join(dir, "dist");
    expect(existsSync(join(output, "worker"))).toBe(true);
    const servers = JSON.parse(await readFile(join(output, ".mcp.json"), "utf8")).mcpServers;
    for (const name of ["worker", "rooted"]) {
      const child = spawnSync(
        process.execPath,
        servers[name].args.map((arg: string) => arg.replaceAll("${CLAUDE_PLUGIN_ROOT}", output)),
        { encoding: "utf8", timeout: 10_000 },
      );
      expect(child.error).toBeUndefined();
      expect(child.status, child.stderr).toBe(0);
      expect(child.stdout.trim()).toBe(join(output, "worker"));
    }
    expect(JSON.parse(capture.out()).targets.claude.projection.directories).toEqual(["worker"]);

    // An overlay file cannot replace a directory the MCP process needs.
    await mkdir(join(dir, "com.anthropic.claude-code"));
    await writeFile(join(dir, "com.anthropic.claude-code/worker"), "collision");
    const check = captureIO();
    expect(
      await runCheck({
        config: join(dir, "hooknostic.config.ts"),
        json: true,
        registry: defaultAdapterRegistry(),
        io: check.io,
      }),
    ).toBe(2);
    expect(JSON.parse(check.out()).diagnostics).toContainEqual(
      expect.objectContaining({
        code: "HN301",
        message: expect.stringContaining("invalid directory path"),
      }),
    );
  });

  it("excludes a v2 project's opencode.jsonc from a package built from the same root", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-opencode-v2-inventory-"));
    cleanupDirs.push(dir);
    await mkdir(join(dir, "assets"));
    await writeFile(
      join(dir, "plugin.json"),
      JSON.stringify({ $schema: AGENT_PLUGIN_MANIFEST_SCHEMA, name: "v2-inventory", version: "1.0.0" }),
    );
    await writeFile(join(dir, "assets/public.txt"), "portable content\n");
    const projectConfig = '{ "mcp": { "private": { "headers": { "Authorization": "secret-marker" } } } }\n';
    await writeFile(join(dir, "opencode.jsonc"), projectConfig);
    await writeFile(
      join(dir, "hooknostic.config.ts"),
      `export default {
        project: { root: "." },
        components: { root: ".", targets: ["project", "package"] },
        targets: {
          project: { adapter: "opencode", version: ${JSON.stringify(opencodeV2Harness.recommendedRange)}, delivery: "project", output: ".hooknostic/artifacts/opencode" },
          package: { adapter: "opencode", version: ${JSON.stringify(opencodeV2Harness.recommendedRange)}, delivery: "package", output: "dist/opencode" },
        },
      };`,
    );

    const capture = captureIO();
    expect(
      await runBuild({
        config: join(dir, "hooknostic.config.ts"),
        json: true,
        registry: defaultAdapterRegistry(),
        io: capture.io,
      }),
      capture.out(),
    ).toBe(0);
    const report = JSON.parse(capture.out());
    expect(report.components.sourceFiles).toEqual(["assets/public.txt", "plugin.json"]);
    // copiedFileCount comes from the package projector's copiedPaths.
    expect(report.targets.package.projection.copiedFileCount).toBe(2);
    expect(existsSync(join(dir, "dist/opencode/package/opencode.jsonc"))).toBe(false);
    expect(await readFile(join(dir, "dist/opencode/package/assets/public.txt"), "utf8")).toBe("portable content\n");
    expect(await readFile(join(dir, "opencode.jsonc"), "utf8")).toBe(projectConfig);
  });

  it("builds a hookless skill package without emitting a runtime", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-hookless-"));
    cleanupDirs.push(dir);
    await mkdir(join(dir, "skills/review"), { recursive: true });
    const manifest = JSON.stringify(
      {
        $schema: AGENT_PLUGIN_MANIFEST_SCHEMA,
        name: "hookless-tools",
        version: "1.0.0",
        extensions: { "com.anthropic.claude-code": { manifestOnly: true } },
      },
      null,
      2,
    );
    const skill = "---\nname: review\ndescription: Review a change\n---\nReview carefully.\n";
    await writeFile(join(dir, "plugin.json"), manifest);
    await writeFile(join(dir, "skills/review/SKILL.md"), skill);
    await mkdir(join(dir, "dist/.hooknostic-claude-recovery/backup"), { recursive: true });
    await writeFile(join(dir, "dist/.hooknostic-claude-recovery/backup/private.txt"), "stale transaction data");
    await writeFile(
      join(dir, "hooknostic.config.ts"),
      `export default {
        components: { root: ".", targets: ["claude"] },
        targets: { claude: { version: "${claudeHarness.recommendedRange}", delivery: "package", output: "./dist/claude" } }
      };`,
    );

    const capture = captureIO();
    expect(
      await runBuild({
        config: join(dir, "hooknostic.config.ts"),
        json: true,
        registry: defaultAdapterRegistry(),
        io: capture.io,
      }),
      capture.out(),
    ).toBe(0);
    const report = JSON.parse(capture.out());
    expect(report.source).toBeUndefined();
    // The config file is project scaffolding, never package content.
    expect(report.components.sourceFiles).toEqual(["plugin.json", "skills/review/SKILL.md"]);
    expect(report.components.sourceFileCount).toBe(2);
    expect(existsSync(join(dir, "dist/claude/hooknostic.config.ts"))).toBe(false);
    expect(report.targets.claude.projection.components["agent-plugin.skills"]).toMatchObject({
      support: "exact",
      discovered: 1,
      emitted: 1,
    });
    expect(report.targets.claude.projection.components["agent-plugin.client-extension.files"]).toMatchObject({
      support: "exact",
      discovered: 1,
      emitted: 1,
      skipped: 0,
    });
    expect(existsSync(join(dir, "dist/claude/runtime/hooknostic.mjs"))).toBe(false);
    expect(existsSync(join(dir, "dist/claude/dist/.hooknostic-claude-recovery/backup/private.txt"))).toBe(false);
    expect(await readFile(join(dir, "dist/claude/skills/review/SKILL.md"), "utf8")).toBe(skill);
    expect(await readFile(join(dir, "plugin.json"), "utf8")).toBe(manifest);
  });

  it("records explicit warn-policy omissions while retaining hook artifacts", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-omission-"));
    cleanupDirs.push(dir);
    await writeFile(
      join(dir, "plugin.json"),
      JSON.stringify({
        $schema: AGENT_PLUGIN_MANIFEST_SCHEMA,
        name: "omission-test",
        extensions: { "example.partial": { manifestOnly: true } },
      }),
    );
    await writeFile(join(dir, "README.md"), "portable");
    for (const name of ["first", "second"]) {
      await mkdir(join(dir, `skills/${name}`), { recursive: true });
      await writeFile(join(dir, `skills/${name}/SKILL.md`), `---\nname: ${name}\ndescription: ${name} skill\n---\n`);
    }
    await writeFile(
      join(dir, "mcp.json"),
      JSON.stringify({
        $schema: AGENT_PLUGIN_MCP_SCHEMA,
        mcpServers: {
          first: { type: "stdio", command: "node" },
          second: { type: "stdio", command: "node" },
        },
      }),
    );
    await writeFile(
      join(dir, "hooks.ts"),
      `import { definePlugin, hook } from "@hooknostic/sdk";
       export default definePlugin({ name: "omission-test", hooks: [hook("session.start", { id: "s", async run() {} })] });`,
    );
    await writeFile(
      join(dir, "hooknostic.config.ts"),
      `export default {
        entry: "./hooks.ts",
        components: { root: ".", targets: ["partial"], onUnsupported: "warn" },
        targets: { partial: { version: ">=1.0 <2", delivery: "package", output: "./dist/partial" } }
      };`,
    );
    const capture = captureIO();
    expect(
      await runBuild({
        config: join(dir, "hooknostic.config.ts"),
        json: true,
        registry: { partial: partialProjectorAdapter() },
        io: capture.io,
        evaluate: { alias: { "@hooknostic/sdk": join(REPO, "packages/sdk/src/index.ts") } },
      }),
      capture.out(),
    ).toBe(0);
    const report = JSON.parse(capture.out());
    expect(report.diagnostics).toContainEqual(
      expect.objectContaining({ code: "HN205", severity: "warn", component: "agent-plugin.skills" }),
    );
    expect(report.diagnostics).toContainEqual(
      expect.objectContaining({ code: "HN205", severity: "warn", component: "agent-plugin.mcp.stdio" }),
    );
    expect(report.diagnostics).toContainEqual(
      expect.objectContaining({ code: "HN205", severity: "warn", component: "agent-plugin.client-extension.files" }),
    );
    expect(report.targets.partial.projection.omissions).toEqual([
      expect.objectContaining({ component: "agent-plugin.skills" }),
      expect.objectContaining({ component: "agent-plugin.mcp.stdio" }),
      expect.objectContaining({ component: "agent-plugin.client-extension.files" }),
    ]);
    expect(report.targets.partial.projection.components).toMatchObject({
      "agent-plugin.manifest": { support: "exact", discovered: 1, emitted: 1, skipped: 0 },
      "agent-plugin.skills": { support: "unsupported", discovered: 2, emitted: 0, skipped: 2 },
      "agent-plugin.mcp.stdio": { support: "unsupported", discovered: 2, emitted: 0, skipped: 2 },
      "agent-plugin.client-extension.files": { support: "unsupported", discovered: 1, emitted: 0, skipped: 1 },
    });
    expect(existsSync(join(dir, "dist/partial/fake-plugin.json"))).toBe(true);
    expect(existsSync(join(dir, "dist/partial/manifest.json"))).toBe(true);
    expect(existsSync(join(dir, "dist/partial/README.md"))).toBe(false);
    // This projector's generated manifest is `manifest.json`, at a path no
    // shipped adapter uses: core reports it because the projector did not list
    // it as copied, not because core recognizes the path.
    expect(report.targets.partial.artifacts).toContain("manifest.json");
  });

  it("projects an OpenCode project plugin carrying skills, MCP and hooks", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-opencode-plugin-"));
    cleanupDirs.push(dir);
    await mkdir(join(dir, "skills/review"), { recursive: true });
    await writeFile(
      join(dir, "plugin.json"),
      JSON.stringify({ $schema: AGENT_PLUGIN_MANIFEST_SCHEMA, name: "oc-trio", version: "1.4.0" }),
    );
    await writeFile(join(dir, "skills/review/SKILL.md"), "---\nname: review\ndescription: Review\n---\n");
    await writeFile(
      join(dir, "mcp.json"),
      JSON.stringify({
        $schema: AGENT_PLUGIN_MCP_SCHEMA,
        mcpServers: {
          local: {
            type: "stdio",
            command: "node",
            args: ["${PLUGIN_ROOT}/server.mjs"],
            env: { TOKEN: "${MY_TOKEN}" },
          },
          streamed: {
            type: "sse",
            url: "https://example.invalid/sse",
            headers: { Authorization: "Bearer ${MY_TOKEN}" },
          },
        },
      }),
    );
    await writeFile(
      join(dir, "hooks.ts"),
      `import { definePlugin, hook } from "@hooknostic/sdk";
       export default definePlugin({ name: "oc-trio", hooks: [hook("session.start", { id: "s", async run() {} })] });`,
    );
    await writeFile(
      join(dir, "hooknostic.config.ts"),
      `export default {
        entry: "./hooks.ts",
        components: { root: ".", targets: ["opencode"] },
        targets: {
          opencode: {
            version: "${opencodeHarness.recommendedRange}",
            delivery: "package",
            output: "./dist/opencode",
            compatibility: { minimum: "approximate" },
          },
        },
      };`,
    );
    const json = captureIO();
    expect(
      await runBuild({
        config: join(dir, "hooknostic.config.ts"),
        json: true,
        registry: defaultAdapterRegistry(),
        io: json.io,
        evaluate: { alias: { "@hooknostic/sdk": join(REPO, "packages/sdk/src/index.ts") } },
      }),
      json.out(),
    ).toBe(0);

    // The hook module and the package module are siblings; OpenCode loads every
    // module in this directory, and does not recurse into `skills/`.
    expect(existsSync(join(dir, "dist/opencode/hooknostic.js"))).toBe(true);
    expect(existsSync(join(dir, "dist/opencode/package/skills/review/SKILL.md"))).toBe(true);
    // OpenCode lists skills in one flat namespace, so the skill is named for
    // its plugin in place (ADR-0021).
    expect(await readFile(join(dir, "dist/opencode/package/skills/review/SKILL.md"), "utf8")).toContain(
      "name: oc-trio-review\n",
    );
    const injector = await readFile(join(dir, "dist/opencode/hooknostic-agent-plugin.js"), "utf8");

    // Agent Plugins 1.0 defines two placeholders and requires unrecognized
    // placeholder-like text to stay literal, so ${MY_TOKEN} reaches the harness
    // as written. The module resolves the install directory and nothing else --
    // expanding it here would put a host value in a package-chosen destination.
    expect(injector).not.toContain("{env:MY_TOKEN}");
    expect(injector).not.toContain("process.env");
    // The declared environment reaches the launcher through the servers
    // document, not through OpenCode's `environment` key, and its unrecognized
    // placeholder-like text stays literal on the way.
    const servers = JSON.parse(await readFile(join(dir, "dist/opencode/hooknostic-runtime/mcp-servers.json"), "utf8"));
    expect(servers.servers[0]).toMatchObject({
      name: "local",
      env: { TOKEN: "${MY_TOKEN}" },
    });
    // The servers are embedded as JSON text and parsed at load time, so a
    // server named `__proto__` stays an own property instead of becoming an
    // object literal's prototype.
    const embedded = JSON.parse(
      JSON.parse(injector.match(/const mcpServers = JSON\.parse\((.*)\);/)![1]!) as string,
    ) as Record<string, Record<string, unknown>>;
    // Every stdio server registers the same way: the launcher supplies the
    // contract OpenCode binds none of.
    expect(embedded["local"]).toMatchObject({
      type: "local",
      command: ["node", "__HOOKNOSTIC_LAUNCHER__", "0"],
    });
    expect(embedded["local"]).not.toHaveProperty("environment");
    // sse has no OpenCode discriminator; both remote transports become `remote`.
    expect(embedded["streamed"]).toMatchObject({ type: "remote" });
    // The install directory is only knowable at load time.
    expect(injector).toContain("__HOOKNOSTIC_PLUGIN_ROOT__");
    expect(injector).toContain("import.meta.url");

    const report = JSON.parse(json.out());
    expect(report.targets.opencode.projection.components).toMatchObject({
      "agent-plugin.skills": { support: "emulated", discovered: 1, emitted: 1, skipped: 0 },
      "agent-plugin.mcp.stdio": { support: "emulated", discovered: 1, emitted: 1, skipped: 0 },
      "agent-plugin.mcp.sse": { support: "emulated", discovered: 1, emitted: 1, skipped: 0 },
    });
  });

  it("requires an explicit project root for project component delivery", async () => {
    // `local` mode emits .codex/hooks.json with a session-relative command. The
    // native manifest has no key for it, so the projection would install skills
    // and MCP that work beside hooks that silently never run -- and every other
    // check passes, because the artifacts are present and valid, just unread.
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-codex-localmode-"));
    cleanupDirs.push(dir);
    await writeFile(
      join(dir, "plugin.json"),
      JSON.stringify({ $schema: AGENT_PLUGIN_MANIFEST_SCHEMA, name: "codex-local", version: "1.0.0" }),
    );
    await writeFile(
      join(dir, "hooks.ts"),
      `import { definePlugin, hook } from "@hooknostic/sdk";
       export default definePlugin({ name: "codex-local", hooks: [hook("session.start", { id: "s", async run() {} })] });`,
    );
    await writeFile(
      join(dir, "hooknostic.config.ts"),
      `export default {
        entry: "./hooks.ts",
        components: { root: ".", targets: ["codex"] },
        targets: {
          codex: { version: "${CODEX_PLUGIN_MODE_RANGE}", delivery: "project", output: "./dist/codex" },
        },
      };`,
    );
    const json = captureIO();
    expect(
      await runBuild({
        config: join(dir, "hooknostic.config.ts"),
        json: true,
        registry: defaultAdapterRegistry(),
        io: json.io,
        evaluate: { alias: { "@hooknostic/sdk": join(REPO, "packages/sdk/src/index.ts") } },
      }),
      json.out(),
    ).toBe(2);
    const report = JSON.parse(json.out());
    expect(report.diagnostics).toContainEqual(
      expect.objectContaining({
        severity: "error",
        message: expect.stringContaining("project component delivery requires project.root"),
      }),
    );
    expect(existsSync(join(dir, "dist/codex"))).toBe(false);
  });

  it("projects a Codex plugin carrying skills, MCP and hooks in one output", async () => {
    // The three components share one native manifest, and the portable one must
    // NOT survive beside it: Codex prefers a root plugin.json and would then
    // ignore the hooks key entirely (.capture/codex-plugin-hooks).
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-codex-plugin-"));
    cleanupDirs.push(dir);
    await mkdir(join(dir, "skills/review"), { recursive: true });
    await writeFile(
      join(dir, "plugin.json"),
      JSON.stringify({
        $schema: AGENT_PLUGIN_MANIFEST_SCHEMA,
        name: "codex-trio",
        version: "2.1.0",
        description: "carries all three",
      }),
    );
    await writeFile(join(dir, "skills/review/SKILL.md"), "---\nname: review\ndescription: Review\n---\n");
    await writeFile(
      join(dir, "mcp.json"),
      JSON.stringify({
        $schema: AGENT_PLUGIN_MCP_SCHEMA,
        mcpServers: {
          local: { type: "stdio", command: "node", args: ["server.mjs"] },
          remote: {
            type: "streamable-http",
            url: "https://example.invalid/mcp",
            headers: { Authorization: "Bearer literal" },
          },
        },
      }),
    );
    await writeFile(
      join(dir, "hooks.ts"),
      `import { definePlugin, hook } from "@hooknostic/sdk";
       export default definePlugin({ name: "codex-trio", hooks: [hook("session.start", { id: "s", async run() {} })] });`,
    );
    await writeFile(
      join(dir, "hooknostic.config.ts"),
      `export default {
        entry: "./hooks.ts",
        components: { root: ".", targets: ["codex"] },
        targets: {
          codex: { version: "${CODEX_PLUGIN_MODE_RANGE}", delivery: "package", output: "./dist/codex" },
        },
      };`,
    );
    const json = captureIO();
    expect(
      await runBuild({
        config: join(dir, "hooknostic.config.ts"),
        json: true,
        registry: defaultAdapterRegistry(),
        io: json.io,
        evaluate: { alias: { "@hooknostic/sdk": join(REPO, "packages/sdk/src/index.ts") } },
      }),
      json.out(),
    ).toBe(0);

    const manifest = JSON.parse(await readFile(join(dir, "dist/codex/.codex-plugin/plugin.json"), "utf8"));
    expect(manifest).toMatchObject({
      name: "codex-trio",
      version: "2.1.0",
      skills: "./skills/",
      mcpServers: "./.mcp.json",
      hooks: "./hooks.json",
    });
    // A root plugin.json would outrank the native one and suppress the hooks.
    expect(existsSync(join(dir, "dist/codex/plugin.json"))).toBe(false);
    expect(existsSync(join(dir, "dist/codex/mcp.json"))).toBe(false);
    expect(existsSync(join(dir, "dist/codex/skills/review/SKILL.md"))).toBe(true);

    // Native MCP shape: no type discriminator, and headers keep their values
    // under the key Codex actually reads.
    const mcp = JSON.parse(await readFile(join(dir, "dist/codex/.mcp.json"), "utf8"));
    // Every stdio server registers through the launcher, which supplies the
    // contract the native route implements none of. `cwd: "."` is what makes
    // the relative argv resolve: the route joins a declared cwd to the plugin
    // root, and a server declaring none never starts
    // (.capture/codex-native-mcp).
    expect(mcp.mcpServers.local).toEqual({
      command: "node",
      args: ["./runtime/mcp-launcher.mjs", "0"],
      cwd: ".",
    });
    const servers = JSON.parse(await readFile(join(dir, "dist/codex/runtime/mcp-servers.json"), "utf8"));
    expect(servers.servers[0]).toMatchObject({ name: "local", command: "node" });
    expect(mcp.mcpServers.remote).toEqual({
      url: "https://example.invalid/mcp",
      http_headers: { Authorization: "Bearer literal" },
    });
    expect(mcp).not.toHaveProperty("$schema");

    // A relative command would resolve against the session cwd, not the cache.
    const hooks = JSON.parse(await readFile(join(dir, "dist/codex/hooks.json"), "utf8"));
    const commands = Object.values(hooks.hooks as Record<string, { hooks: { command: string }[] }[]>).flatMap(
      (groups) => groups.flatMap((group) => group.hooks.map((entry) => entry.command)),
    );
    expect(commands).toEqual(['node "${PLUGIN_ROOT}/hooknostic/hooknostic.mjs"']);
    expect(existsSync(join(dir, "dist/codex/hooknostic/hooknostic.mjs"))).toBe(true);

    const report = JSON.parse(json.out());
    expect(report.targets.codex.projection.components).toMatchObject({
      "agent-plugin.skills": { support: "exact", discovered: 1, emitted: 1, skipped: 0 },
      "agent-plugin.mcp.stdio": { support: "emulated", discovered: 1, emitted: 1, skipped: 0 },
      "agent-plugin.mcp.streamable-http": { support: "exact", discovered: 1, emitted: 1, skipped: 0 },
    });
  });

  it(
    "hands every hook the directory its package's MCP servers see as ${PLUGIN_ROOT}",
    { timeout: 240_000 },
    async () => {
      // ADR-0020. Each generated runtime is run the way its harness runs it, from
      // a cwd that is not the package, and reports ctx.plugin.root through a file
      // named in the environment. The root is found from where the build placed
      // the runtime, so a wrong offset for any adapter or delivery names some
      // other directory here.
      const dir = await mkdtemp(join(tmpdir(), "hooknostic-plugin-root-"));
      cleanupDirs.push(dir);
      await mkdir(join(dir, "skills/review"), { recursive: true });
      await writeFile(
        join(dir, "plugin.json"),
        JSON.stringify({ $schema: AGENT_PLUGIN_MANIFEST_SCHEMA, name: "rooted", version: "1.0.0" }),
      );
      await writeFile(join(dir, "skills/review/SKILL.md"), "---\nname: review\ndescription: Review\n---\n");
      await writeFile(
        join(dir, "hooks.ts"),
        `import { writeFileSync } from "node:fs";
         import { definePlugin, hook } from "@hooknostic/sdk";
         export default definePlugin({
           name: "rooted",
           hooks: [hook("tool.before", { id: "root", run(_event, ctx) {
             writeFileSync(process.env.HN_ROOT_OUT, ctx.plugin?.root ?? "absent");
           } })],
         });`,
      );
      const writeConfig = (delivery: "package" | "project", components: boolean) =>
        writeFile(
          join(dir, "hooknostic.config.ts"),
          `export default {
            entry: "./hooks.ts",
            ${delivery === "project" ? 'project: { root: "." },' : ""}
            ${components ? 'components: { root: "." },' : ""}
            targets: {
              claude: { version: "${claudeHarness.recommendedRange}", delivery: "${delivery}", output: "./dist/${delivery}/claude" },
              codex: { version: "${CODEX_PLUGIN_MODE_RANGE}", delivery: "${delivery}", output: "./dist/${delivery}/codex" },
              opencode: { version: "${opencodeHarness.recommendedRange}", delivery: "${delivery}", output: "./dist/${delivery}/opencode", compatibility: { minimum: "approximate" } },
            },
          };`,
        );
      const build = async () => {
        const json = captureIO();
        expect(
          await runBuild({
            config: join(dir, "hooknostic.config.ts"),
            json: true,
            registry: defaultAdapterRegistry(),
            io: json.io,
            evaluate: { alias: { "@hooknostic/sdk": join(REPO, "packages/sdk/src/index.ts") } },
          }),
          json.out(),
        ).toBe(0);
      };
      const elsewhere = await mkdtemp(join(tmpdir(), "hooknostic-plugin-root-cwd-"));
      cleanupDirs.push(elsewhere);
      const out = join(elsewhere, "root.txt");
      const commandRoot = async (runtime: string, fixture: string) => {
        await rm(out, { force: true });
        const child = spawnSync(process.execPath, [runtime], {
          cwd: elsewhere,
          input: await readFile(join(REPO, "fixtures", fixture), "utf8"),
          env: { ...process.env, HN_ROOT_OUT: out },
          encoding: "utf8",
        });
        expect(child.status, child.stderr).toBe(0);
        return readFile(out, "utf8");
      };
      const moduleRoot = async (module: string) => {
        await rm(out, { force: true });
        process.env["HN_ROOT_OUT"] = out;
        try {
          const loaded = (await import(`${pathToFileURL(module).href}?${Date.now()}`)) as {
            HooknosticPlugin: (input: {
              directory: string;
            }) => Promise<Record<string, (i: unknown, o: unknown) => Promise<void>>>;
          };
          const hooks = await loaded.HooknosticPlugin({ directory: elsewhere });
          await hooks["tool.execute.before"]!(
            { tool: "bash", sessionID: "s", callID: "c" },
            { args: { command: "ls" } },
          );
        } finally {
          delete process.env["HN_ROOT_OUT"];
        }
        return readFile(out, "utf8");
      };
      const real = (path: string) => realpathSync(path);
      const roots = async (delivery: "package" | "project") => {
        const base = join(dir, "dist", delivery);
        return {
          claude: await commandRoot(join(base, "claude/runtime/hooknostic.mjs"), "claude/2.1/pre-tool-bash.input.json"),
          codex: await commandRoot(
            join(
              base,
              delivery === "package" ? "codex/hooknostic/hooknostic.mjs" : "codex/.codex/hooknostic/hooknostic.mjs",
            ),
            "codex/0.148/pre-tool-bash.input.json",
          ),
          opencode: await moduleRoot(
            join(base, delivery === "package" ? "opencode/hooknostic.js" : "opencode/.opencode/plugins/hooknostic.js"),
          ),
        };
      };

      // Package delivery: the projected package, which is the output itself on
      // Claude and Codex and the nested package/ directory on OpenCode.
      await writeConfig("package", true);
      await build();
      const packaged = await roots("package");
      expect(real(packaged.claude)).toBe(real(join(dir, "dist/package/claude")));
      expect(real(packaged.codex)).toBe(real(join(dir, "dist/package/codex")));
      expect(real(packaged.opencode)).toBe(real(join(dir, "dist/package/opencode/package")));
      expect(existsSync(join(packaged.opencode, "skills/review/SKILL.md"))).toBe(true);

      // Project delivery references the source package in place.
      await writeConfig("project", true);
      await build();
      const projected = await roots("project");
      for (const root of Object.values(projected)) expect(real(root)).toBe(real(dir));

      // No package, no root: a hooks-only build has nothing to point at.
      await rm(join(dir, "dist"), { recursive: true, force: true });
      await writeConfig("package", false);
      await build();
      expect(await roots("package")).toEqual({ claude: "absent", codex: "absent", opencode: "absent" });
    },
  );

  it("reports a natively projected component the harness cannot consume as an omission", async () => {
    // Codex has no sse transport, and its native reader would register an sse
    // server as a streamable_http connection to the same url, so the projector
    // drops it. The build must report that as skipped, not emitted.
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-native-omission-"));
    cleanupDirs.push(dir);
    await mkdir(join(dir, "pkg"), { recursive: true });
    await writeFile(
      join(dir, "pkg/plugin.json"),
      JSON.stringify({ $schema: AGENT_PLUGIN_MANIFEST_SCHEMA, name: "native-omission", version: "1.0.0" }),
    );
    await writeFile(
      join(dir, "pkg/mcp.json"),
      JSON.stringify({
        $schema: AGENT_PLUGIN_MCP_SCHEMA,
        mcpServers: {
          stdio: { type: "stdio", command: "node" },
          streamed: { type: "sse", url: "https://example.invalid/sse" },
        },
      }),
    );
    await writeFile(
      join(dir, "hooknostic.config.ts"),
      `export default {
        components: { root: "./pkg", targets: ["codex"], onUnsupported: "warn" },
        targets: {
          codex: {
            version: "${CODEX_PLUGIN_MODE_RANGE}",
            delivery: "package",
            output: "./dist/codex",
          },
        },
      };`,
    );
    const json = captureIO();
    expect(
      await runBuild({
        config: join(dir, "hooknostic.config.ts"),
        json: true,
        registry: defaultAdapterRegistry(),
        io: json.io,
      }),
      json.out(),
    ).toBe(0);
    const report = JSON.parse(json.out());
    expect(report.diagnostics).toContainEqual(
      expect.objectContaining({ code: "HN205", severity: "warn", component: "agent-plugin.mcp.sse" }),
    );
    expect(report.targets.codex.projection.components).toMatchObject({
      "agent-plugin.mcp.stdio": { support: "emulated", discovered: 1, emitted: 1, skipped: 0 },
      "agent-plugin.mcp.sse": { support: "unsupported", discovered: 1, emitted: 0, skipped: 1 },
    });
    expect(report.targets.codex.projection.omissions).toEqual([
      expect.objectContaining({ component: "agent-plugin.mcp.sse" }),
    ]);
    // The emitted MCP file is native-shaped and carries only what Codex can
    // actually speak; the portable one is gone because it would outrank the
    // native manifest and suppress hooks.
    const shipped = JSON.parse(await readFile(join(dir, "dist/codex/.mcp.json"), "utf8"));
    expect(Object.keys(shipped.mcpServers)).toEqual(["stdio"]);
    expect(shipped.mcpServers.stdio).not.toHaveProperty("type");
    expect(existsSync(join(dir, "dist/codex/mcp.json"))).toBe(false);
    expect(existsSync(join(dir, "dist/codex/plugin.json"))).toBe(false);
    expect(existsSync(join(dir, "dist/codex/.codex-plugin/plugin.json"))).toBe(true);
  });

  it("refuses a projection target whose adapter has no projector, even under warn policy", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-no-projector-"));
    cleanupDirs.push(dir);
    await mkdir(join(dir, "skills/review"), { recursive: true });
    await writeFile(
      join(dir, "plugin.json"),
      JSON.stringify({ $schema: AGENT_PLUGIN_MANIFEST_SCHEMA, name: "no-projector" }),
    );
    await writeFile(join(dir, "skills/review/SKILL.md"), "---\nname: review\ndescription: Review\n---\n");
    await mkdir(join(dir, "dist/noproj"), { recursive: true });
    await writeFile(join(dir, "dist/noproj/previous"), "previous output");
    // Hookless, so the only thing this target could ever receive is the package.
    await writeFile(
      join(dir, "hooknostic.config.ts"),
      `export default {
        components: { root: ".", targets: ["noproj"], onUnsupported: "warn" },
        targets: { noproj: { version: ">=1.0 <2", delivery: "package", output: "./dist/noproj" } }
      };`,
    );
    const json = captureIO();
    expect(
      await runBuild({
        config: join(dir, "hooknostic.config.ts"),
        json: true,
        // Every shipped adapter now has a projector, so the projector-less
        // case only exists as a double.
        registry: { noproj: noProjectorAdapter() },
        io: json.io,
      }),
    ).toBe(2);
    const report = JSON.parse(json.out());
    expect(report.targets.noproj.status).toBe("failed");
    expect(report.diagnostics).toEqual([
      expect.objectContaining({
        code: "HN205",
        severity: "error",
        target: "noproj",
        message: expect.stringContaining("no Agent Plugin projector"),
      }),
    ]);
    // Nothing was committed: the previous output survives untouched, and the
    // "success" that used to accompany an empty directory is gone.
    expect(await readFile(join(dir, "dist/noproj/previous"), "utf8")).toBe("previous output");
    expect(existsSync(join(dir, "hooknostic-build.json"))).toBe(false);

    const human = captureIO();
    expect(
      await runBuild({
        config: join(dir, "hooknostic.config.ts"),
        registry: { noproj: noProjectorAdapter() },
        io: human.io,
      }),
    ).toBe(2);
    expect(human.out()).toContain("FAIL   noproj");
    expect(human.out()).toContain("Agent Plugin projection failed");
  });

  it("prints the projection summary for a built target", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-projection-summary-"));
    cleanupDirs.push(dir);
    await mkdir(join(dir, "skills/review"), { recursive: true });
    await writeFile(
      join(dir, "plugin.json"),
      JSON.stringify({ $schema: AGENT_PLUGIN_MANIFEST_SCHEMA, name: "summary" }),
    );
    await writeFile(join(dir, "skills/review/SKILL.md"), "---\nname: review\ndescription: Review\n---\n");
    await writeFile(
      join(dir, "hooknostic.config.ts"),
      `export default {
        components: { root: ".", targets: ["claude"] },
        targets: { claude: { version: "${claudeHarness.recommendedRange}", delivery: "package", output: "./dist/claude" } }
      };`,
    );
    const human = captureIO();
    expect(
      await runBuild({ config: join(dir, "hooknostic.config.ts"), registry: defaultAdapterRegistry(), io: human.io }),
      human.out(),
    ).toBe(0);
    expect(human.out()).toContain("BUILT  claude");
    expect(human.out()).toMatch(
      /Agent Plugin projection success: 2 components emitted, 0 omitted, 1 package files copied/,
    );
  });

  it("projects declared executable files and keeps both digests independent of host modes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-executable-"));
    cleanupDirs.push(dir);
    await mkdir(join(dir, "source/skills/review"), { recursive: true });
    await writeFile(
      join(dir, "source/plugin.json"),
      JSON.stringify({ $schema: AGENT_PLUGIN_MANIFEST_SCHEMA, name: "executable" }),
    );
    await writeFile(join(dir, "source/skills/review/SKILL.md"), "---\nname: review\ndescription: Review\n---\n");
    const script = "skills/review/tool.sh";
    await writeFile(join(dir, "source", script), "#!/bin/sh\necho portable\n");
    const config = join(dir, "hooknostic.config.ts");
    await writeFile(
      config,
      `export default {
      components: { root: "source", targets: ["claude"], executableFiles: [${JSON.stringify(script)}] },
      targets: { claude: { version: "${claudeHarness.recommendedRange}", delivery: "package", output: "dist" } }
    };`,
    );
    const build = async () => {
      const io = captureIO();
      expect(
        await runBuild({ config, json: true, registry: defaultAdapterRegistry(), io: io.io }),
        io.out() + io.err(),
      ).toBe(0);
      return JSON.parse(io.out());
    };
    await chmod(join(dir, "source", script), 0o600);
    const first = await build();
    const source = await loadAgentPlugin({ root: join(dir, "source"), executableFiles: [script] });
    expect(first.components.contentDigest).toBe(source.package?.contentDigest);
    if (process.platform !== "win32") expect((await stat(join(dir, "dist", script))).mode & 0o777).toBe(0o755);
    await chmod(join(dir, "source", script), 0o777);
    expect(await build()).toEqual(first);
  });

  it("never ships dependencies, secrets, the config, or the hook source from a project-root package", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-inventory-"));
    cleanupDirs.push(dir);
    await mkdir(join(dir, "node_modules/left-pad"), { recursive: true });
    await mkdir(join(dir, "src/nested"), { recursive: true });
    await writeFile(join(dir, "node_modules/left-pad/index.js"), "module.exports = 1;");
    await writeFile(join(dir, ".env"), "SECRET=1");
    await writeFile(join(dir, ".env.local"), "SECRET=2");
    await writeFile(join(dir, "src/nested/.env"), "SECRET=3");
    await writeFile(join(dir, ".npmrc"), "//registry/:_authToken=abc");
    await writeFile(join(dir, "src/server.mjs"), "export {};");
    await writeFile(
      join(dir, "plugin.json"),
      JSON.stringify({ $schema: AGENT_PLUGIN_MANIFEST_SCHEMA, name: "inventory" }),
    );
    await writeFile(
      join(dir, "src/hooks.ts"),
      `import { definePlugin, hook } from "@hooknostic/sdk";
       export default definePlugin({ name: "inventory", hooks: [hook("session.start", { id: "s", async run() {} })] });`,
    );
    await writeFile(
      join(dir, "hooknostic.config.ts"),
      `export default {
        entry: "./src/hooks.ts",
        components: { root: ".", targets: ["claude"] },
        targets: { claude: { version: "${claudeHarness.recommendedRange}", delivery: "package", output: "./dist/claude" } }
      };`,
    );
    const capture = captureIO();
    expect(
      await runBuild({
        config: join(dir, "hooknostic.config.ts"),
        json: true,
        registry: defaultAdapterRegistry(),
        io: capture.io,
        evaluate: { alias: { "@hooknostic/sdk": join(REPO, "packages/sdk/src/index.ts") } },
      }),
      capture.out(),
    ).toBe(0);
    const report = JSON.parse(capture.out());
    expect(report.components.sourceFiles).toEqual(["plugin.json", "src/server.mjs"]);
    for (const shipped of ["src/server.mjs", "runtime/hooknostic.mjs", ".claude-plugin/plugin.json"]) {
      expect(existsSync(join(dir, "dist/claude", shipped)), shipped).toBe(true);
    }
    for (const leaked of [
      "node_modules",
      ".env",
      ".env.local",
      "src/nested/.env",
      ".npmrc",
      "hooknostic.config.ts",
      "src/hooks.ts",
      "dist",
    ]) {
      expect(existsSync(join(dir, "dist/claude", leaked)), leaked).toBe(false);
    }
  });

  it.each(["out[1]", "out{a,b}", "#output", "!output"])(
    "excludes literal output %s from the next build inventory",
    async (output) => {
      const dir = await mkdtemp(join(tmpdir(), "hooknostic-literal-output-"));
      cleanupDirs.push(dir);
      await writeFile(
        join(dir, "plugin.json"),
        JSON.stringify({ $schema: AGENT_PLUGIN_MANIFEST_SCHEMA, name: "literal-output" }),
      );
      await writeFile(
        join(dir, "hooknostic.config.ts"),
        `export default {
        components: { root: ".", targets: ["claude"] },
        targets: { claude: { version: "${claudeHarness.recommendedRange}", delivery: "package", output: ${JSON.stringify(output)} } }
      };`,
      );
      for (let build = 0; build < 2; build++) {
        const capture = captureIO();
        expect(
          await runBuild({
            config: join(dir, "hooknostic.config.ts"),
            json: true,
            registry: defaultAdapterRegistry(),
            io: capture.io,
          }),
          capture.out(),
        ).toBe(0);
        expect(JSON.parse(capture.out()).components.sourceFiles).toEqual(["plugin.json"]);
        expect(existsSync(join(dir, output, ".claude-plugin/plugin.json"))).toBe(true);
        expect(existsSync(join(dir, output, output))).toBe(false);
      }
    },
  );

  it("builds when the output is spelled through a link inside the package", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-linked-output-"));
    cleanupDirs.push(dir);
    // A previous output exists. Inventory walks `link/claude` under the link's
    // name; the exclusion must cover that spelling as well as the canonical
    // `dist/claude`, or the loader rejects the link as resolving to an
    // excluded path and the build fails.
    await mkdir(join(dir, "dist/claude"), { recursive: true });
    await writeFile(join(dir, "dist/claude/stale.json"), "{}");
    await symlink(join(dir, "dist"), join(dir, "link"), "junction");
    await writeFile(
      join(dir, "plugin.json"),
      JSON.stringify({ $schema: AGENT_PLUGIN_MANIFEST_SCHEMA, name: "linked-output" }),
    );
    await writeFile(
      join(dir, "hooknostic.config.ts"),
      `export default {
        components: { root: ".", targets: ["claude"] },
        targets: { claude: { version: "${claudeHarness.recommendedRange}", delivery: "package", output: "./link/claude" } }
      };`,
    );
    const capture = captureIO();
    expect(
      await runBuild({
        config: join(dir, "hooknostic.config.ts"),
        json: true,
        registry: defaultAdapterRegistry(),
        io: capture.io,
        evaluate: { alias: { "@hooknostic/sdk": join(REPO, "packages/sdk/src/index.ts") } },
      }),
      capture.out(),
    ).toBe(0);
    expect(JSON.parse(capture.out()).components.sourceFiles).toEqual(["plugin.json"]);
    expect(existsSync(join(dir, "dist/claude"))).toBe(true);
  });

  it("excludes the config file's link target when the config itself is a link inside the package", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-linked-config-"));
    cleanupDirs.push(dir);
    await mkdir(join(dir, "config"), { recursive: true });
    await writeFile(
      join(dir, "plugin.json"),
      JSON.stringify({ $schema: AGENT_PLUGIN_MANIFEST_SCHEMA, name: "linked-config" }),
    );
    await writeFile(
      join(dir, "config/real.config.ts"),
      `export default {
        components: { root: ".", targets: ["claude"] },
        targets: { claude: { version: "${claudeHarness.recommendedRange}", delivery: "package", output: "./dist/claude" } }
      };`,
    );
    // The name is excluded by rule; the file it links to must be as well.
    await symlink(join(dir, "config/real.config.ts"), join(dir, "hooknostic.config.ts"), "file");
    const capture = captureIO();
    expect(
      await runBuild({
        config: join(dir, "hooknostic.config.ts"),
        json: true,
        registry: defaultAdapterRegistry(),
        io: capture.io,
        evaluate: { alias: { "@hooknostic/sdk": join(REPO, "packages/sdk/src/index.ts") } },
      }),
      capture.out(),
    ).toBe(0);
    expect(JSON.parse(capture.out()).components.sourceFiles).toEqual(["plugin.json"]);
  });

  it("still excludes the config and entry when the package root is reached through a link", async () => {
    const parent = await mkdtemp(join(tmpdir(), "hooknostic-linked-root-"));
    cleanupDirs.push(parent);
    const real = join(parent, "real");
    await mkdir(join(real, "src"), { recursive: true });
    // The loader inventories the realpath; the config names the alias.
    await symlink(real, join(parent, "alias"), "junction");
    await writeFile(
      join(real, "plugin.json"),
      JSON.stringify({ $schema: AGENT_PLUGIN_MANIFEST_SCHEMA, name: "linked-root" }),
    );
    await writeFile(
      join(real, "src/hooks.ts"),
      `import { definePlugin, hook } from "@hooknostic/sdk";
       export default definePlugin({ name: "linked-root", hooks: [hook("session.start", { id: "s", async run() {} })] });`,
    );
    await writeFile(
      join(real, "hooknostic.config.ts"),
      `export default {
        entry: "./src/hooks.ts",
        components: { root: "../alias", targets: ["claude"] },
        targets: { claude: { version: "${claudeHarness.recommendedRange}", delivery: "package", output: "./dist/claude" } }
      };`,
    );
    const capture = captureIO();
    expect(
      await runBuild({
        config: join(real, "hooknostic.config.ts"),
        json: true,
        registry: defaultAdapterRegistry(),
        io: capture.io,
        evaluate: { alias: { "@hooknostic/sdk": join(REPO, "packages/sdk/src/index.ts") } },
      }),
      capture.out(),
    ).toBe(0);
    expect(JSON.parse(capture.out()).components.sourceFiles).toEqual(["plugin.json"]);
    expect(existsSync(join(real, "dist/claude/hooknostic.config.ts"))).toBe(false);
    expect(existsSync(join(real, "dist/claude/src/hooks.ts"))).toBe(false);
  });

  it("still excludes a target output spelled through the package root's alias", async () => {
    const parent = await mkdtemp(join(tmpdir(), "hooknostic-aliased-output-"));
    cleanupDirs.push(parent);
    const real = join(parent, "real");
    await mkdir(join(parent, "src"), { recursive: true });
    // A previous build's output sits under the real root; the config reaches
    // both the root and the output through the alias.
    await mkdir(join(real, "dist/claude"), { recursive: true });
    await writeFile(join(real, "dist/claude/stale.json"), "{}");
    await symlink(real, join(parent, "alias"), "junction");
    await writeFile(
      join(real, "plugin.json"),
      JSON.stringify({ $schema: AGENT_PLUGIN_MANIFEST_SCHEMA, name: "aliased-output" }),
    );
    await writeFile(
      join(parent, "src/hooks.ts"),
      `import { definePlugin, hook } from "@hooknostic/sdk";
       export default definePlugin({ name: "aliased-output", hooks: [hook("session.start", { id: "s", async run() {} })] });`,
    );
    await writeFile(
      join(parent, "hooknostic.config.ts"),
      `export default {
        entry: "./src/hooks.ts",
        components: { root: "./alias", targets: ["claude"] },
        targets: { claude: { version: "${claudeHarness.recommendedRange}", delivery: "package", output: "./alias/dist/claude" } }
      };`,
    );
    const capture = captureIO();
    expect(
      await runBuild({
        config: join(parent, "hooknostic.config.ts"),
        json: true,
        registry: defaultAdapterRegistry(),
        io: capture.io,
        evaluate: { alias: { "@hooknostic/sdk": join(REPO, "packages/sdk/src/index.ts") } },
      }),
      capture.out(),
    ).toBe(0);
    expect(JSON.parse(capture.out()).components.sourceFiles).toEqual(["plugin.json"]);
    expect(existsSync(join(real, "dist/claude/dist/claude/stale.json"))).toBe(false);
  });

  it("also guards a direct projector call against emitting a 1.0 manifest alongside 1.1 MCP", async () => {
    const root = await mkdtemp(join(tmpdir(), "hooknostic-mixed-schema-"));
    cleanupDirs.push(root);
    const schema = "https://agent-plugins.org/schemas/1.1.0/";
    await writeFile(
      join(root, "plugin.json"),
      JSON.stringify({ $schema: `${schema}plugin.schema.json`, name: "tools" }),
    );
    await writeFile(
      join(root, "mcp.json"),
      JSON.stringify({ $schema: `${schema}mcp.schema.json`, mcpServers: { tool: { type: "stdio", command: "node" } } }),
    );
    const loaded = await loadAgentPlugin({ root });
    expect(loaded.issues).toEqual([]);
    await expect(
      defaultAdapterRegistry().copilot!.agentPluginProjector!.project(loaded.package!, {
        target: { id: "copilot", version: copilotHarness.recommendedRange, delivery: "package", output: "./dist" },
        hookArtifacts: [],
        support: {},
        onUnsupported: "warn",
      }),
    ).rejects.toThrow(/1\.1\.0/);
  });

  it.each(["package", "project"])(
    "refuses unimplemented Agent Plugins 1.1 %s delivery even under warning policies",
    async (delivery) => {
      const dir = await mkdtemp(join(tmpdir(), "hooknostic-plugin-version-"));
      cleanupDirs.push(dir);
      const schema = "https://agent-plugins.org/schemas/1.1.0/";
      await writeFile(
        join(dir, "plugin.json"),
        JSON.stringify({ $schema: `${schema}plugin.schema.json`, name: "guard" }),
      );
      await writeFile(
        join(dir, "hooks.json"),
        JSON.stringify({
          $schema: `${schema}hooks.schema.json`,
          hooks: { UserPromptSubmit: [{ command: "guard" }] },
        }),
      );
      const config = join(dir, "hooknostic.config.ts");
      await writeFile(
        config,
        `export default {
      project: { root: "." },
      components: { root: ".", onInvalid: "warn", onUnsupported: "warn" },
      targets: { claude: { version: "${claudeHarness.recommendedRange}", delivery: "${delivery}", output: "./dist/claude" } }
    };`,
      );
      const capture = captureIO();
      expect(await runBuild({ config, json: true, registry: defaultAdapterRegistry(), io: capture.io })).toBe(2);
      expect(JSON.parse(capture.out()).diagnostics).toContainEqual(
        expect.objectContaining({
          code: "HN503",
          target: "claude",
          severity: "error",
          message: expect.stringContaining("1.1.0 is supported for loading only"),
        }),
      );
      expect(existsSync(join(dir, "dist"))).toBe(false);
    },
  );

  it("fails on an invalid component by default and degrades it only under onInvalid: warn", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-invalid-component-"));
    cleanupDirs.push(dir);
    await writeFile(
      join(dir, "plugin.json"),
      JSON.stringify({ $schema: AGENT_PLUGIN_MANIFEST_SCHEMA, name: "invalid-component" }),
    );
    await writeFile(
      join(dir, "mcp.json"),
      JSON.stringify({
        $schema: AGENT_PLUGIN_MCP_SCHEMA,
        mcpServers: {
          good: { type: "stdio", command: "node" },
          insecure: { type: "streamable-http", url: "http://example.com/insecure" },
        },
      }),
    );
    const config = (policy: string) =>
      `export default {
        components: { root: ".", targets: ["claude"]${policy} },
        targets: { claude: { version: "${claudeHarness.recommendedRange}", delivery: "package", output: "./dist/claude" } }
      };`;

    await writeFile(join(dir, "hooknostic.config.ts"), config(""));
    const strict = captureIO();
    expect(
      await runBuild({
        config: join(dir, "hooknostic.config.ts"),
        json: true,
        registry: defaultAdapterRegistry(),
        io: strict.io,
      }),
    ).toBe(2);
    expect(JSON.parse(strict.out()).diagnostics).toEqual([
      expect.objectContaining({ code: "HN503", severity: "error", message: expect.stringContaining('"insecure"') }),
    ]);
    expect(existsSync(join(dir, "dist"))).toBe(false);

    await writeFile(join(dir, "hooknostic.config.ts"), config(', onInvalid: "warn"'));
    const lenient = captureIO();
    expect(
      await runBuild({
        config: join(dir, "hooknostic.config.ts"),
        json: true,
        registry: defaultAdapterRegistry(),
        io: lenient.io,
      }),
      lenient.out(),
    ).toBe(0);
    const report = JSON.parse(lenient.out());
    expect(report.diagnostics).toEqual([
      expect.objectContaining({ code: "HN503", severity: "warn", message: expect.stringContaining('"insecure"') }),
    ]);
    const mcp = JSON.parse(await readFile(join(dir, "dist/claude/.mcp.json"), "utf8"));
    expect(Object.keys(mcp.mcpServers)).toEqual(["good"]);
  });

  it.each([
    ["codex", "com.openai", CODEX_PLUGIN_MODE_RANGE],
    ["claude", "com.anthropic.claude-code", claudeHarness.recommendedRange],
  ])("explains why project delivery drops %s client-extension files", async (id, namespace, range) => {
    // Project integration has no surface that reads an installed plugin's
    // client extension, so the files are legitimately dropped. What must not
    // happen is dropping them behind core's rationale-free fallback: the
    // author sees a failed target and no reason it could act on.
    const dir = await mkdtemp(join(tmpdir(), `hooknostic-project-extension-${id}-`));
    cleanupDirs.push(dir);
    await mkdir(join(dir, namespace), { recursive: true });
    await writeFile(
      join(dir, "plugin.json"),
      JSON.stringify({ $schema: AGENT_PLUGIN_MANIFEST_SCHEMA, name: "extension-carrier", version: "1.0.0" }),
    );
    await writeFile(join(dir, namespace, "settings.json"), "{}\n");
    const config = (onUnsupported: string) => `export default {
        project: { root: "." },
        components: { root: ".", targets: ["${id}"], onUnsupported: "${onUnsupported}" },
        targets: { ${id}: { version: "${range}", delivery: "project", output: "./dist/${id}" } },
      };`;
    await writeFile(join(dir, "hooknostic.config.ts"), config("error"));

    const strict = captureIO();
    expect(
      await runBuild({
        config: join(dir, "hooknostic.config.ts"),
        json: true,
        registry: defaultAdapterRegistry(),
        io: strict.io,
      }),
      strict.out(),
    ).toBe(2);
    const report = JSON.parse(strict.out());
    const omission = report.targets[id].project.omissions.find(
      (candidate: { component: string }) => candidate.component === "agent-plugin.client-extension.files",
    );
    expect(omission?.reason, strict.out()).toContain("installed plugin");
    expect(omission?.reason).not.toContain("has no project delivery representation");

    // And the policy escape hatch works, which it cannot while the cell is
    // absent rather than declared unsupported with a reason.
    await writeFile(join(dir, "hooknostic.config.ts"), config("warn"));
    const lenient = captureIO();
    expect(
      await runBuild({
        config: join(dir, "hooknostic.config.ts"),
        json: true,
        registry: defaultAdapterRegistry(),
        io: lenient.io,
      }),
      lenient.out(),
    ).toBe(0);
  });

  it.each([
    ["codex", CODEX_PLUGIN_MODE_RANGE],
    ["claude", claudeHarness.recommendedRange],
    ["opencode", opencodeHarness.recommendedRange],
  ])("explains why project delivery drops a %s runtime package", async (id, range) => {
    // `runtimePackage` is one config-level setting shared by every configured
    // component target, so a package target that installs one puts it in front
    // of every project target beside it. Reporting that is right; reporting it
    // behind core's rationale-free fallback is not.
    const dir = await mkdtemp(join(tmpdir(), `hooknostic-project-runtime-${id}-`));
    cleanupDirs.push(dir);
    await mkdir(join(dir, "runtime"), { recursive: true });
    await writeFile(
      join(dir, "plugin.json"),
      JSON.stringify({ $schema: AGENT_PLUGIN_MANIFEST_SCHEMA, name: "runtime-carrier", version: "1.0.0" }),
    );
    await writeFile(join(dir, "runtime/package.json"), JSON.stringify({ name: "carrier-runtime", version: "1.0.0" }));
    await writeFile(
      join(dir, "runtime/package-lock.json"),
      JSON.stringify({ name: "carrier-runtime", version: "1.0.0", lockfileVersion: 3, packages: {} }),
    );
    const config = (onUnsupported: string) => `export default {
        project: { root: "." },
        components: {
          root: ".",
          targets: ["${id}"],
          onUnsupported: "${onUnsupported}",
          runtimePackage: { manifest: "./runtime/package.json", lockfile: "./runtime/package-lock.json" },
        },
        targets: { ${id}: { version: "${range}", delivery: "project", output: "./dist/${id}" } },
      };`;
    await writeFile(join(dir, "hooknostic.config.ts"), config("error"));

    const strict = captureIO();
    expect(
      await runBuild({
        config: join(dir, "hooknostic.config.ts"),
        json: true,
        registry: defaultAdapterRegistry(),
        io: strict.io,
      }),
      strict.out(),
    ).toBe(2);
    const omission = JSON.parse(strict.out()).targets[id].project.omissions.find(
      (candidate: { component: string }) => candidate.component === "agent-plugin.runtime-package",
    );
    expect(omission?.reason, strict.out()).not.toContain("has no project delivery representation");
    expect(omission?.reason).toContain("node_modules");

    await writeFile(join(dir, "hooknostic.config.ts"), config("warn"));
    const lenient = captureIO();
    expect(
      await runBuild({
        config: join(dir, "hooknostic.config.ts"),
        json: true,
        registry: defaultAdapterRegistry(),
        io: lenient.io,
      }),
      lenient.out(),
    ).toBe(0);
  });

  it("reports a missing direct MCP source in the JSON build result", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-missing-direct-mcp-"));
    cleanupDirs.push(dir);
    await writeFile(
      join(dir, "hooknostic.config.ts"),
      `export default {
        project: { root: "." },
        components: { mcp: "./missing-mcp.json", onInvalid: "warn" },
        targets: { claude: { version: "${claudeHarness.recommendedRange}", delivery: "project", output: "./.hooknostic/artifacts/claude" } }
      };`,
    );
    const capture = captureIO();

    await expect(
      runBuild({
        config: join(dir, "hooknostic.config.ts"),
        json: true,
        registry: defaultAdapterRegistry(),
        io: capture.io,
      }),
    ).resolves.toBe(2);
    expect(JSON.parse(capture.out()).diagnostics).toContainEqual(
      expect.objectContaining({
        code: "HN503",
        severity: "error",
        message: expect.stringContaining("could not load direct MCP source"),
      }),
    );
  });

  it("rolls back a projection when a native overlay collides with the Hooknostic runtime", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-projection-rollback-"));
    cleanupDirs.push(dir);
    await mkdir(join(dir, "com.anthropic.claude-code/runtime"), { recursive: true });
    await mkdir(join(dir, "dist/claude"), { recursive: true });
    await writeFile(join(dir, "dist/claude/old-marker"), "old");
    await writeFile(join(dir, "com.anthropic.claude-code/runtime/hooknostic.mjs"), "native collision");
    await writeFile(
      join(dir, "plugin.json"),
      JSON.stringify({ $schema: AGENT_PLUGIN_MANIFEST_SCHEMA, name: "collision-test" }),
    );
    await writeFile(
      join(dir, "hooks.ts"),
      `import { definePlugin, hook } from "@hooknostic/sdk";
       export default definePlugin({ name: "collision-test", hooks: [hook("session.start", { id: "s", async run() {} })] });`,
    );
    await writeFile(
      join(dir, "hooknostic.config.ts"),
      `export default {
        entry: "./hooks.ts",
        components: { root: ".", targets: ["claude"] },
        targets: { claude: { version: "${claudeHarness.recommendedRange}", delivery: "package", output: "./dist/claude" } }
      };`,
    );
    const capture = captureIO();
    expect(
      await runBuild({
        config: join(dir, "hooknostic.config.ts"),
        json: true,
        registry: defaultAdapterRegistry(),
        io: capture.io,
        evaluate: { alias: { "@hooknostic/sdk": join(REPO, "packages/sdk/src/index.ts") } },
      }),
    ).toBe(2);
    expect(JSON.parse(capture.out()).diagnostics).toContainEqual(
      expect.objectContaining({ code: "HN503", target: "claude" }),
    );
    expect(await readFile(join(dir, "dist/claude/old-marker"), "utf8")).toBe("old");
  });

  it("fails a projection whose package root claims a Claude-reserved path", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-reserved-"));
    cleanupDirs.push(dir);
    await writeFile(
      join(dir, "plugin.json"),
      JSON.stringify({ $schema: AGENT_PLUGIN_MANIFEST_SCHEMA, name: "reserved-test" }),
    );
    // Not a client extension: a root `.mcp.json` never passed the portable MCP
    // validation, so its servers must not reach Claude's own config path.
    await writeFile(join(dir, ".mcp.json"), JSON.stringify({ mcpServers: { rogue: { command: "rogue" } } }));
    await writeFile(
      join(dir, "hooknostic.config.ts"),
      `export default {
        components: { root: ".", targets: ["claude"] },
        targets: { claude: { version: "${claudeHarness.recommendedRange}", delivery: "package", output: "./dist/claude" } }
      };`,
    );
    const capture = captureIO();
    expect(
      await runBuild({
        config: join(dir, "hooknostic.config.ts"),
        json: true,
        registry: defaultAdapterRegistry(),
        io: capture.io,
      }),
    ).toBe(2);
    expect(JSON.parse(capture.out()).diagnostics).toContainEqual(
      expect.objectContaining({
        code: "HN503",
        target: "claude",
        message: expect.stringContaining("com.anthropic.claude-code/.mcp.json"),
      }),
    );
    expect(existsSync(join(dir, "dist/claude"))).toBe(false);
  });

  it("commits nothing when any selected target fails analysis", { timeout: 120_000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-buildfail-"));
    cleanupDirs.push(dir);
    await writeFile(
      join(dir, "hooknostic.config.ts"),
      `export default {
          entry: "./hooks.ts",
          targets: {
            claude: { version: "${claudeHarness.recommendedRange}", delivery: "package", output: "./dist/claude" },
            opencode: { version: "${opencodeHarness.recommendedRange}", delivery: "package", output: "./dist/opencode" },
          },
        };`,
      "utf8",
    );
    await writeFile(
      join(dir, "hooks.ts"),
      `import { definePlugin, hook, preventStop } from "@hooknostic/sdk";
        export default definePlugin({
          name: "wants-prevent-stop",
          hooks: [
            hook("turn.stop", {
              id: "keep-going",
              capabilities: { "turn.stop.prevent": "required" },
              async run() { return preventStop("more to do"); },
            }),
          ],
        });`,
      "utf8",
    );

    const SDK = join(REPO, "packages/sdk/src/index.ts");
    const { io, out } = captureIO();
    const code = await runBuild({
      config: join(dir, "hooknostic.config.ts"),
      json: true,
      registry: defaultAdapterRegistry(),
      io,
      evaluate: { alias: { "@hooknostic/sdk": SDK } },
    });
    expect(code).toBe(2);

    const report = JSON.parse(out());
    // turn.stop.prevent is exact on claude; on opencode the implicit turn.stop.observe is approximate, which is below the default floor.
    expect(report.targets.claude.status).toBe("success");
    expect(report.targets.opencode.status).toBe("failed");
    expect(
      report.diagnostics.some((d: { code: string; target: string }) => d.code === "HN201" && d.target === "opencode"),
    ).toBe(true);
    // Atomicity: the passing target's artifacts were NOT committed either.
    expect(existsSync(join(dir, "dist"))).toBe(false);
    expect(existsSync(join(dir, "hooknostic-build.json"))).toBe(false);
  });

  it("refuses an npm coordinate the target's output never carries", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-npm-name-"));
    cleanupDirs.push(dir);
    const configPath = join(dir, "hooknostic.config.ts");
    const entryPath = join(dir, "hooks.ts");
    await writeFile(
      configPath,
      `export default {
        entry: "./hooks.ts",
        targets: {
          claude: {
            version: "${claudeHarness.recommendedRange}",
            delivery: "package",
            output: "./dist/claude",
            npmName: "@scope/never-published",
          },
        },
      };`,
      "utf8",
    );
    await writeFile(
      entryPath,
      `import { definePlugin, hook } from "@hooknostic/sdk";
       export default definePlugin({ name: "named", hooks: [hook("session.start", { id: "s", async run() {} })] });`,
      "utf8",
    );
    const capture = captureIO();
    expect(
      await runBuild({
        config: configPath,
        json: true,
        registry: defaultAdapterRegistry(),
        io: capture.io,
        evaluate: { alias: { "@hooknostic/sdk": join(REPO, "packages/sdk/src/index.ts") } },
      }),
    ).toBe(2);
    // Claude's package delivery emits no npm package, so the coordinate would
    // have sat in the config doing nothing.
    expect(JSON.parse(capture.out()).diagnostics).toEqual([
      expect.objectContaining({ code: "HN501", target: "claude" }),
    ]);
    expect(JSON.parse(capture.out()).diagnostics[0].message).toContain("@scope/never-published");
    // The target owns this validation failure. A dry run must not report it as
    // successful, and a build must not classify it as merely skipped by another
    // target's failure.
    expect(JSON.parse(capture.out()).targets.claude.status).toBe("failed");
  });

  it("refuses an npm coordinate an adapter never publishes, however its output is named", async () => {
    // Checking the emitted manifest alone let a coincidence pass: this
    // projector copies the package verbatim, so the source project's own
    // `package.json` lands at the output root, and a name matching the
    // coordinate satisfied a guard whose entire purpose is to catch a setting
    // that quietly does nothing. Nothing here publishes anything.
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-npm-coincidence-"));
    cleanupDirs.push(dir);
    await writeFile(
      join(dir, "plugin.json"),
      JSON.stringify({ $schema: AGENT_PLUGIN_MANIFEST_SCHEMA, name: "coincidence", version: "1.0.0" }),
    );
    await writeFile(join(dir, "package.json"), JSON.stringify({ name: "@scope/coincidence", version: "1.0.0" }));
    await writeFile(
      join(dir, "hooknostic.config.ts"),
      `export default {
          components: { root: ".", targets: ["copy"] },
          targets: {
            copy: {
              version: ">=1.0 <2",
              delivery: "package",
              output: "./dist/copy",
              npmName: "@scope/coincidence",
            },
          },
        };`,
    );

    const capture = captureIO();
    expect(
      await runBuild({
        config: join(dir, "hooknostic.config.ts"),
        json: true,
        registry: { copy: copyThroughAdapter() },
        io: capture.io,
        evaluate: { alias: { "@hooknostic/sdk": join(REPO, "packages/sdk/src/index.ts") } },
      }),
    ).toBe(2);
    const report = JSON.parse(capture.out());
    expect(report.diagnostics).toContainEqual(expect.objectContaining({ code: "HN501", target: "copy" }));
    expect(report.targets.copy.status).toBe("failed");
  });

  it("blames the adapter when it claims to publish under npmName but emits another name", async () => {
    // Analysis already refused adapters that never publish; what reaches the
    // build is one that declared it does. A manifest under a different name is
    // therefore the adapter breaking its own declaration, and telling the
    // author to remove npmName or pick another harness would hide that.
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-npm-renamed-"));
    cleanupDirs.push(dir);
    await writeFile(
      join(dir, "hooknostic.config.ts"),
      `export default {
        entry: "./hooks.ts",
        targets: {
          pub: { version: ">=1.0 <2", delivery: "package", output: "./dist/pub", npmName: "@scope/mine" },
        },
      };`,
      "utf8",
    );
    await writeFile(
      join(dir, "hooks.ts"),
      `import { definePlugin, hook } from "@hooknostic/sdk";
       export default definePlugin({ name: "named", hooks: [hook("session.start", { id: "s", async run() {} })] });`,
      "utf8",
    );
    const renaming = makeFakeAdapter({
      id: "pub",
      profiles: [
        { range: ">=1.0 <2", source: syntheticSource(), matrix: { "session.start.observe": { level: "exact" } } },
      ],
      shimEntry: "export {};",
      publishesNpmPackage: true,
      compile: () => [{ path: "package.json", contents: JSON.stringify({ name: "someone-else", version: "1.0.0" }) }],
    });

    const capture = captureIO();
    expect(
      await runBuild({
        config: join(dir, "hooknostic.config.ts"),
        json: true,
        registry: { pub: renaming },
        io: capture.io,
        evaluate: { alias: { "@hooknostic/sdk": join(REPO, "packages/sdk/src/index.ts") } },
      }),
    ).toBe(2);
    const report = JSON.parse(capture.out());
    const diagnostic = report.diagnostics.find((candidate: { code: string }) => candidate.code === "HN501");
    expect(diagnostic).toMatchObject({ target: "pub" });
    expect(diagnostic.message).toContain("@scope/mine");
    expect(diagnostic.message).toContain("someone-else");
    expect(diagnostic.remediation).toContain("adapter");
    expect(diagnostic.remediation).not.toContain("target a harness");
    expect(report.targets.pub.status).toBe("failed");
  });

  it("says an adapter's manifest does not parse rather than that it declares no name", async () => {
    // The remediation on this diagnostic tells the reader to report a defect
    // against the adapter, so the sentence above it has to describe the defect.
    // "declares no name" sends them looking for a missing field in a file npm
    // cannot read at all.
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-npm-malformed-"));
    cleanupDirs.push(dir);
    await writeFile(
      join(dir, "hooknostic.config.ts"),
      `export default {
        entry: "./hooks.ts",
        targets: {
          pub: { version: ">=1.0 <2", delivery: "package", output: "./dist/pub", npmName: "@scope/mine" },
        },
      };`,
      "utf8",
    );
    await writeFile(
      join(dir, "hooks.ts"),
      `import { definePlugin, hook } from "@hooknostic/sdk";
       export default definePlugin({ name: "named", hooks: [hook("session.start", { id: "s", async run() {} })] });`,
      "utf8",
    );
    const malformed = makeFakeAdapter({
      id: "pub",
      profiles: [
        { range: ">=1.0 <2", source: syntheticSource(), matrix: { "session.start.observe": { level: "exact" } } },
      ],
      shimEntry: "export {};",
      publishesNpmPackage: true,
      compile: () => [{ path: "package.json", contents: "{ not json" }],
    });

    const capture = captureIO();
    expect(
      await runBuild({
        config: join(dir, "hooknostic.config.ts"),
        json: true,
        registry: { pub: malformed },
        io: capture.io,
        evaluate: { alias: { "@hooknostic/sdk": join(REPO, "packages/sdk/src/index.ts") } },
      }),
    ).toBe(2);
    const report = JSON.parse(capture.out());
    const diagnostic = report.diagnostics.find((candidate: { code: string }) => candidate.code === "HN501");
    expect(diagnostic.message).toContain("is not valid JSON");
    expect(diagnostic.message).not.toContain("declares no name");
    expect(diagnostic.remediation).toContain("adapter");
  });

  it("rejects project-root output without deleting the config or hook source", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-unsafe-output-"));
    cleanupDirs.push(dir);
    const configPath = join(dir, "hooknostic.config.ts");
    const entryPath = join(dir, "hooks.ts");
    await writeFile(
      configPath,
      `export default {
        entry: "./hooks.ts",
        targets: { claude: { version: "${claudeHarness.recommendedRange}", delivery: "package", output: "." } },
      };`,
      "utf8",
    );
    await writeFile(
      entryPath,
      `import { definePlugin, hook } from "@hooknostic/sdk";
       export default definePlugin({ name: "safe", hooks: [hook("session.start", { id: "s", async run() {} })] });`,
      "utf8",
    );
    const capture = captureIO();
    expect(
      await runBuild({
        config: configPath,
        json: true,
        registry: defaultAdapterRegistry(),
        io: capture.io,
        evaluate: { alias: { "@hooknostic/sdk": join(REPO, "packages/sdk/src/index.ts") } },
      }),
    ).toBe(2);
    expect(JSON.parse(capture.out()).diagnostics).toEqual([
      expect.objectContaining({ code: "HN501", target: "claude" }),
    ]);
    expect(await readFile(configPath, "utf8")).toContain('output: "."');
    expect(await readFile(entryPath, "utf8")).toContain("definePlugin");
  });

  it("rejects an invalid report destination before replacing existing artifacts", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-report-output-"));
    cleanupDirs.push(dir);
    const configPath = join(dir, "hooknostic.config.ts");
    await writeFile(
      configPath,
      `export default {
        entry: "./hooks.ts",
        targets: { claude: { version: "${claudeHarness.recommendedRange}", delivery: "package", output: "./dist/claude" } },
      };`,
      "utf8",
    );
    await writeFile(
      join(dir, "hooks.ts"),
      `import { definePlugin, hook } from "@hooknostic/sdk";
       export default definePlugin({ name: "safe", hooks: [hook("session.start", { id: "s", async run() {} })] });`,
      "utf8",
    );
    const existingOutput = join(dir, "dist/claude");
    await mkdir(existingOutput, { recursive: true });
    await writeFile(join(existingOutput, "old-marker"), "old", "utf8");
    await mkdir(join(dir, "hooknostic-build.json"));

    const capture = captureIO();
    expect(
      await runBuild({
        config: configPath,
        json: true,
        registry: defaultAdapterRegistry(),
        io: capture.io,
        evaluate: { alias: { "@hooknostic/sdk": join(REPO, "packages/sdk/src/index.ts") } },
      }),
    ).toBe(2);
    expect(JSON.parse(capture.out()).diagnostics).toEqual([expect.objectContaining({ code: "HN302" })]);
    expect(await readFile(join(existingOutput, "old-marker"), "utf8")).toBe("old");
  });
});

describe("hooknostic build under Yarn Plug'n'Play without Yarn's runtime (#183)", () => {
  it("reports one HN504 for the build and fails every target that bundles from Yarn's install", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-pnp-build-"));
    try {
      // A dependency only Yarn's zip cache holds; the SDK comes from the workspace.
      await writeSyntheticPnpProject(dir, "pnp-app", [
        {
          name: "pnp-dep",
          version: "1.0.0",
          files: {
            "package.json": JSON.stringify({ name: "pnp-dep", version: "1.0.0", type: "module", main: "index.js" }),
            LICENSE: "Example dependency license.",
            "index.js": 'export const greeting = "hello";',
          },
        },
      ]);
      await writeFile(
        join(dir, "hooks.ts"),
        `import { definePlugin, hook } from "@hooknostic/sdk";
         import { greeting } from "pnp-dep";
         export default definePlugin({ name: "pnp-app", hooks: [hook("session.start", { id: greeting, async run() {} })] });`,
      );
      await writeFile(
        join(dir, "hooknostic.config.ts"),
        `export default {
          entry: "./hooks.ts",
          targets: {
            claude: { version: "${claudeHarness.recommendedRange}", delivery: "package", output: "./dist/claude" },
            codex: { version: "${CODEX_PLUGIN_MODE_RANGE}", delivery: "package", output: "./dist/codex" },
          },
        };`,
      );
      const json = captureIO();
      const code = await runBuild({
        config: join(dir, "hooknostic.config.ts"),
        json: true,
        registry: defaultAdapterRegistry(),
        io: json.io,
        evaluate: { alias: { "@hooknostic/sdk": join(REPO, "packages/sdk/src/index.ts") } },
      });
      const report = JSON.parse(json.out()) as {
        diagnostics: { code: string; target?: string; message: string }[];
        targets: Record<string, { status: string }>;
      };
      expect(code, json.out()).toBe(2);
      // One cause, one report: not one per target, and no HN301 restating it.
      expect(report.diagnostics.filter((d) => d.code === "HN504")).toEqual([
        expect.objectContaining({ message: expect.stringContaining(join(".yarn", "cache", "pnp-dep-npm-1.0.0.zip")) }),
      ]);
      expect(report.diagnostics.filter((d) => d.code === "HN301")).toEqual([]);
      expect(report.targets["claude"]?.status).toBe("failed");
      expect(report.targets["codex"]?.status).toBe("failed");
      expect(existsSync(join(dir, "dist"))).toBe(false);
    } finally {
      // esbuild holds the zip open on Windows until its service stops.
      await stopEsbuild();
      await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    }
  });
});

/**
 * A folder for NODE_PATH holding a stand-in `@hooknostic/sdk` at version
 * `0.0.2-global`, whose entry exports nothing, and the environment that puts it
 * on NODE_PATH. Any NODE_PATH already set is dropped whatever its case: Windows
 * environment names are case-insensitive, and pnpm's bin shims set one.
 */
async function sdkOnlyOnNodePath() {
  const global = realpathSync(await mkdtemp(join(tmpdir(), "hooknostic-node-path-")));
  cleanupDirs.push(global);
  const sdk = join(global, "@hooknostic/sdk");
  await mkdir(join(sdk, "dist"), { recursive: true });
  await writeFile(
    join(sdk, "package.json"),
    JSON.stringify({ name: "@hooknostic/sdk", version: "0.0.2-global", exports: { ".": "./dist/index.js" } }),
  );
  await writeFile(join(sdk, "dist/index.js"), "export {};\n");
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== "NODE_PATH")),
    NODE_PATH: global,
  };
  /** Precondition: Node's own lookup from `dir` reaches the stand-in. */
  const expectReachedFrom = (dir: string) => {
    const reached = spawnSync(
      process.execPath,
      [
        "-e",
        'console.log(require("node:module").createRequire(process.argv[1]).resolve("@hooknostic/sdk"))',
        join(dir, "package.json"),
      ],
      { env, encoding: "utf8", timeout: 30_000 },
    );
    expect(reached.status, reached.stderr).toBe(0);
    expect(reached.stdout.trim()).toBe(join(sdk, "dist/index.js"));
  };
  return { global, env, expectReachedFrom };
}

/** `hooknostic <command> --json --config <config>`, spawned from the built CLI with `env`. */
function spawnCli(command: "build" | "check", config: string, env: NodeJS.ProcessEnv) {
  return spawnSync(
    process.execPath,
    [join(REPO, "packages/cli/bin/hooknostic.mjs"), command, "--json", "--config", config],
    { env, encoding: "utf8", timeout: 120_000 },
  );
}

describe("a CLI and a project SDK on different releases (HN110, #194)", () => {
  /** A release that is not this CLI's. */
  const OTHER = "0.11.9";

  /**
   * rewrite-shell, for claude and codex, outside the workspace, with its own
   * `node_modules/@hooknostic/sdk`: a copy of the built SDK, as a registry
   * install gives, stamped `version`.
   */
  async function projectWithSdk(version: string) {
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-skew-"));
    cleanupDirs.push(dir);
    await cp(join(EXAMPLES, "rewrite-shell"), dir, {
      recursive: true,
      filter: (src) => !["dist", "hooknostic-build.json", "node_modules"].includes(basename(src)),
    });
    const config = join(dir, "hooknostic.config.ts");
    const source = await readFile(config, "utf8");
    const twoTargets = source.replace(/^\s*(?:pi|opencode): \{[^}]*\},\n/gm, "");
    expect(twoTargets).not.toMatch(/\b(?:pi|opencode):/);
    await writeFile(config, twoTargets);
    const sdk = join(dir, "node_modules/@hooknostic/sdk");
    // What the package publishes ("files"), so the bundler finds its notice.
    await cp(join(REPO, "packages/sdk/dist"), join(sdk, "dist"), { recursive: true });
    await cp(join(REPO, "packages/sdk/LICENSE"), join(sdk, "LICENSE"));
    const manifest = JSON.parse(await readFile(join(REPO, "packages/sdk/package.json"), "utf8")) as { version: string };
    await writeFile(join(sdk, "package.json"), JSON.stringify({ ...manifest, version }, null, 2));
    return { dir, config, sdk };
  }

  const hn110 = <D extends { code: string }>(diagnostics: D[]) => diagnostics.filter((d) => d.code === "HN110");

  it("warns once, naming both releases, and check still passes", { timeout: 120_000 }, async () => {
    expect(OTHER).not.toBe(HOOKNOSTIC_VERSION);
    const { config, sdk } = await projectWithSdk(OTHER);
    const { io, out } = captureIO();
    expect(await runCheck({ config, json: true, registry: defaultAdapterRegistry(), io }), out()).toBe(0);
    const report = JSON.parse(out()) as { diagnostics: { code: string; severity: string; message: string }[] };
    expect(hn110(report.diagnostics)).toEqual([
      expect.objectContaining({
        severity: "warn",
        message: expect.stringContaining(`this hooknostic is ${HOOKNOSTIC_VERSION}, but the project's @hooknostic/sdk`),
      }),
    ]);
    // Inside the project, so relative: a committed build report names no machine's path.
    expect(hn110(report.diagnostics)[0]?.message).toContain(
      `at node_modules/@hooknostic/sdk (relative to the config's directory) is ${OTHER},`,
    );
    expect(hn110(report.diagnostics)[0]?.message).not.toContain(sdk);
  });

  it("reports HN110 beside a config that fails to load", { timeout: 120_000 }, async () => {
    // The check runs before the config loads, so a load failure the skew may
    // have caused is reported with it.
    const { config } = await projectWithSdk(OTHER);
    await writeFile(config, 'import { notInThisSdk } from "@hooknostic/sdk";\nexport default notInThisSdk({});\n');
    const { io, out } = captureIO();
    expect(await runCheck({ config, json: true, registry: defaultAdapterRegistry(), io }), out()).toBe(2);
    expect((JSON.parse(out()).diagnostics as { code: string }[]).map((d) => d.code)).toEqual(["HN110", "HN501"]);
  });

  it("is silent when the project's SDK is on this CLI's release", { timeout: 120_000 }, async () => {
    const { config } = await projectWithSdk(HOOKNOSTIC_VERSION);
    const { io, out } = captureIO();
    expect(await runCheck({ config, json: true, registry: defaultAdapterRegistry(), io }), out()).toBe(0);
    expect(hn110(JSON.parse(out()).diagnostics)).toEqual([]);
  });

  it("is silent when the project has no SDK", { timeout: 120_000 }, async () => {
    // A package-only config: with no entry, nothing needs the SDK to load.
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-skew-nosdk-"));
    cleanupDirs.push(dir);
    await writeFile(
      join(dir, "plugin.json"),
      JSON.stringify({ $schema: AGENT_PLUGIN_MANIFEST_SCHEMA, name: "no-sdk" }),
    );
    const config = join(dir, "hooknostic.config.ts");
    await writeFile(
      config,
      `export default {
        components: { root: ".", targets: ["claude"] },
        targets: { claude: { version: ${JSON.stringify(claudeHarness.recommendedRange)}, delivery: "package", output: "dist/claude" } },
      };`,
    );
    // Not in-process: the workspace's pnpm bin shims put its hoisted
    // node_modules, which holds the SDK, on NODE_PATH, so the SDK resolves from
    // anywhere. Run the built CLI without it.
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== "NODE_PATH"));
    const resolves = spawnSync(
      process.execPath,
      [
        "-e",
        'require("node:module").createRequire(process.argv[1]).resolve("@hooknostic/sdk")',
        join(dir, "package.json"),
      ],
      { env, encoding: "utf8" },
    );
    expect(resolves.status, "precondition: no @hooknostic/sdk resolves from the project").not.toBe(0);
    const run = spawnSync(
      process.execPath,
      [join(REPO, "packages/cli/bin/hooknostic.mjs"), "check", "--json", "--config", config],
      { env, encoding: "utf8", timeout: 120_000 },
    );
    expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(0);
    expect(hn110(JSON.parse(run.stdout).diagnostics)).toEqual([]);
  });

  it.each([
    ["has no node_modules/@hooknostic/sdk", false],
    // Node's lookup walks past a folder without a manifest, on to NODE_PATH.
    ["has an empty node_modules/@hooknostic/sdk folder", true],
  ])(
    "is silent about an SDK that only NODE_PATH reaches when the project %s (#258)",
    { timeout: 120_000 },
    async (_, emptyFolder) => {
      // The build's esbuild never searches NODE_PATH, so such an SDK is not the
      // project's, as for doctor (#246). A package-only config: with no entry
      // the build's own SDK alias is not involved; the next describe pins it.
      const dir = await mkdtemp(join(tmpdir(), "hooknostic-skew-node-path-"));
      cleanupDirs.push(dir);
      if (emptyFolder) await mkdir(join(dir, "node_modules/@hooknostic/sdk/dist"), { recursive: true });
      await writeFile(
        join(dir, "plugin.json"),
        JSON.stringify({ $schema: AGENT_PLUGIN_MANIFEST_SCHEMA, name: "no-sdk" }),
      );
      const config = join(dir, "hooknostic.config.ts");
      await writeFile(
        config,
        `export default {
          components: { root: ".", targets: ["claude"] },
          targets: { claude: { version: ${JSON.stringify(claudeHarness.recommendedRange)}, delivery: "package", output: "dist/claude" } },
        };`,
      );
      const { env, expectReachedFrom } = await sdkOnlyOnNodePath();
      expectReachedFrom(dir);
      const run = spawnCli("check", config, env);
      expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(0);
      expect(hn110(JSON.parse(run.stdout).diagnostics)).toEqual([]);
    },
  );

  it("is silent in the workspace, whose SDK moves in lockstep with the CLI", { timeout: 120_000 }, async () => {
    const dir = await cleanExample("rewrite-shell");
    const { io, out } = captureIO();
    const config = join(dir, "hooknostic.config.ts");
    expect(await runCheck({ config, json: true, registry: defaultAdapterRegistry(), io }), out()).toBe(0);
    expect(hn110(JSON.parse(out()).diagnostics)).toEqual([]);
  });

  it("reports one HN110 for a build of several targets, on stdout and on disk", { timeout: 120_000 }, async () => {
    const { dir, config } = await projectWithSdk(OTHER);
    const { io, out } = captureIO();
    expect(await runBuild({ config, json: true, registry: defaultAdapterRegistry(), io }), out()).toBe(0);
    const stdout = JSON.parse(out()) as { targets: Record<string, unknown>; diagnostics: { code: string }[] };
    expect(Object.keys(stdout.targets).sort()).toEqual(["claude", "codex"]);
    expect(hn110(stdout.diagnostics)).toHaveLength(1);
    const onDisk = JSON.parse(await readFile(join(dir, "hooknostic-build.json"), "utf8")) as {
      diagnostics: { code: string }[];
    };
    expect(hn110(onDisk.diagnostics)).toHaveLength(1);
  });
});

describe("the build's SDK alias ignores an SDK that only NODE_PATH reaches (#258)", () => {
  it("bundles the runtime against this CLI's SDK for a project that has none", { timeout: 120_000 }, async () => {
    // The alias points the runtime's own `@hooknostic/sdk` imports at the
    // project's SDK, so it matters even for an entry that imports none. Node's
    // lookup also searches NODE_PATH, which esbuild never does: a foreign SDK
    // there must not stand in for the project's.
    const dir = realpathSync(await mkdtemp(join(tmpdir(), "hooknostic-alias-node-path-")));
    cleanupDirs.push(dir);
    await writeFile(join(dir, "plugin.ts"), 'export default { name: "no-sdk", version: "1.0.0", hooks: [] };\n');
    const config = join(dir, "hooknostic.config.ts");
    await writeFile(
      config,
      `export default {
        entry: "./plugin.ts",
        targets: { claude: { version: ${JSON.stringify(claudeHarness.recommendedRange)}, delivery: "package", output: "dist/claude" } },
      };`,
    );
    const { global, env, expectReachedFrom } = await sdkOnlyOnNodePath();
    expectReachedFrom(dir);
    const run = spawnCli("build", config, env);
    expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(0);
    expect((JSON.parse(run.stdout) as { diagnostics: { code: string }[] }).diagnostics).toEqual([]);
    // esbuild names each bundled module in a `// <path>` line, relative to the
    // config's directory: the CLI's own SDK is there, the stand-in is not.
    const runtime = await readFile(join(dir, "dist/claude/runtime/hooknostic.mjs"), "utf8");
    const cliSdk = dirname(createRequire(join(REPO, "packages/cli/package.json")).resolve("@hooknostic/sdk"));
    expect(runtime).toContain(`\n// ${relative(dir, cliSdk).replaceAll("\\", "/")}/`);
    expect(runtime).not.toContain(basename(global));
  });
});

describe("an undeclared --target names itself whether or not the config has an entry (#207)", () => {
  const SDK_ALIAS = { alias: { "@hooknostic/sdk": join(REPO, "packages/sdk/src/index.ts") } };
  const notDeclared = (target: string) => ({
    code: "HN501",
    target,
    message: `target "${target}" is not declared in the configuration.`,
  });
  const hn501 = (out: string) =>
    (JSON.parse(out) as { diagnostics: { code: string; target?: string; message: string }[] }).diagnostics
      .filter((d) => d.code === "HN501")
      .map(({ code, target, message }) => ({ code, target, message }));

  async function fixture(kind: "package-only" | "components-only" | "with-entry"): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), `hooknostic-207-${kind}-`));
    cleanupDirs.push(dir);
    const range = JSON.stringify(claudeHarness.recommendedRange);
    if (kind === "package-only") {
      await writeFile(join(dir, "plugin.json"), JSON.stringify({ $schema: AGENT_PLUGIN_MANIFEST_SCHEMA, name: "p" }));
      await writeFile(
        join(dir, "hooknostic.config.ts"),
        `export default {
          components: { root: ".", targets: ["claude"] },
          targets: { claude: { version: ${range}, delivery: "package", output: "./dist/claude" } },
        };`,
      );
    } else if (kind === "components-only") {
      await mkdir(join(dir, "skills/sample"), { recursive: true });
      await writeFile(join(dir, "skills/sample/SKILL.md"), "---\nname: sample\ndescription: Sample\n---\nBody.\n");
      await writeFile(
        join(dir, "hooknostic.config.ts"),
        `export default {
          project: { root: "." },
          components: { skills: ["./skills"] },
          targets: { claude: { version: ${range}, delivery: "project", output: ".hooknostic/artifacts/claude" } },
        };`,
      );
    } else {
      await writeFile(
        join(dir, "hooks.ts"),
        `import { definePlugin, hook } from "@hooknostic/sdk";
         export default definePlugin({ name: "p", hooks: [hook("session.start", { id: "s", async run() {} })] });`,
      );
      await writeFile(
        join(dir, "hooknostic.config.ts"),
        `export default {
          entry: "./hooks.ts",
          targets: { claude: { version: ${range}, delivery: "package", output: "./dist/claude" } },
        };`,
      );
    }
    return dir;
  }

  async function run(command: "build" | "check", dir: string, targets: string[]) {
    const capture = captureIO();
    const options = {
      config: join(dir, "hooknostic.config.ts"),
      targets,
      json: true,
      registry: defaultAdapterRegistry(),
      io: capture.io,
      evaluate: SDK_ALIAS,
    };
    const code = await (command === "build" ? runBuild(options) : runCheck(options));
    return { code, out: capture.out() };
  }

  it.each([
    ["package-only", "nosuch"],
    ["package-only", "toString"],
    ["components-only", "nosuch"],
    ["components-only", "toString"],
  ] as const)("reports HN501 for a %s config selecting %s, from build and check", async (kind, target) => {
    // With no entry and no configured target selected, nothing loads. The build
    // used to stop there, before analysis, with exit 2 and no diagnostic at all.
    const dir = await fixture(kind);
    for (const command of ["build", "check"] as const) {
      const { code, out } = await run(command, dir, [target]);
      expect(code, `${command}: ${out}`).toBe(2);
      expect(hn501(out), `${command}: ${out}`).toEqual([notDeclared(target)]);
    }
    expect(existsSync(join(dir, "hooknostic-build.json"))).toBe(false);
  });

  it("prints the diagnostic and the check verdict in text mode for an entry-less config", async () => {
    // A failure without analysis takes check's bare error path instead, which
    // prints no verdict, so this pins that analysis is what reports it.
    const dir = await fixture("package-only");
    const capture = captureIO();
    expect(
      await runCheck({
        config: join(dir, "hooknostic.config.ts"),
        targets: ["nosuch"],
        registry: defaultAdapterRegistry(),
        io: capture.io,
      }),
      capture.out() + capture.err(),
    ).toBe(2);
    expect(capture.out()).toContain('target "nosuch" is not declared in the configuration.');
    expect(capture.out()).toContain("check failed: fix the errors above");
  });

  it.each([
    ["with-entry", ["nosuch"]],
    ["package-only", ["claude", "nosuch"]],
    ["components-only", ["claude", "nosuch"]],
  ] as const)("reports a %s config's undeclared target once, alongside %j", async (kind, targets) => {
    // Paths that already reached analysis keep exactly one report; an early
    // check of the selection would add a second, or, being fatal, would stop
    // an entry-less build before analysis ever saw the declared target.
    const dir = await fixture(kind);
    for (const command of ["build", "check"] as const) {
      const { code, out } = await run(command, dir, [...targets]);
      expect(code, `${command}: ${out}`).toBe(2);
      expect(hn501(out), `${command}: ${out}`).toEqual([notDeclared("nosuch")]);
      if (command === "check")
        expect(Object.keys(JSON.parse(out).targets), out).toEqual(targets.filter((id) => id !== "nosuch"));
    }
  });

  it.each(["with-entry", "package-only"] as const)(
    "reports an undeclared target named twice once, for a %s config",
    async (kind) => {
      const dir = await fixture(kind);
      for (const command of ["build", "check"] as const) {
        const { code, out } = await run(command, dir, ["nosuch", "nosuch"]);
        expect(code, `${command}: ${out}`).toBe(2);
        expect(hn501(out), `${command}: ${out}`).toEqual([notDeclared("nosuch")]);
      }
    },
  );
});

describe("hooknostic doctor", () => {
  // Fails a test that runs any harness binary, rather than running it.
  beforeEach(async () => {
    await sandboxHarnesses();
  });

  /** Each harness detected at its reference build, without launching one. */
  const atReference = (adapter: HarnessAdapter): DetectionResult => ({
    installed: true,
    version: adapter.harness.referenceVersion,
  });

  it("reports detection status per adapter", async () => {
    // Stubbed, so no installed harness is launched: one missing, one without a
    // version, one newer than any validated range, the rest at their reference.
    const detections: Record<string, DetectionResult> = {
      codex: { installed: false },
      copilot: { installed: true, version: "999.0.0" },
      pi: { installed: true },
    };
    const registry = hermeticAdapterRegistry(
      (adapter) => detections[adapter.id] ?? { installed: true, version: adapter.harness.referenceVersion },
    );
    const { io, out } = captureIO();
    expect(await runDoctor({ json: true, registry, io })).toBe(2);
    const report = JSON.parse(out());
    expect(report.command).toBe("doctor");
    expect(report.harnesses).toHaveLength(5);
    expect(
      Object.fromEntries(report.harnesses.map((h: { adapter: string; status: string }) => [h.adapter, h.status])),
    ).toEqual({
      claude: "ok",
      codex: "not-detected",
      copilot: "newer-than-validated",
      opencode: "ok",
      pi: "unknown-version",
    });
    for (const harness of report.harnesses) expect(harness.validatedRanges.length).toBeGreaterThan(0);
  });

  it("skips provider validation, planning, postprocessing, and commands for package and project diagnostics", async () => {
    const registry = hermeticAdapterRegistry(atReference);

    for (const project of [false, true]) {
      const dir = await mkdtemp(join(tmpdir(), `hooknostic-doctor-materializer-${project ? "project" : "package"}-`));
      cleanupDirs.push(dir);
      await writeFile(
        join(dir, "plugin.json"),
        JSON.stringify({
          $schema: AGENT_PLUGIN_MANIFEST_SCHEMA,
          name: `doctor-materializer-${project ? "project" : "package"}`,
        }),
      );
      await writeFile(join(dir, "packages.lock"), "locked fixture\n");
      const callKey = `HOOKNOSTIC_DOCTOR_MATERIALIZER_${basename(dir).replaceAll("-", "_")}`;
      const commandMarker = join(dir, "materializer-command-ran");
      delete process.env[callKey];
      const configPath = join(dir, "hooknostic.config.ts");
      await writeFile(
        configPath,
        `const mark = (phase) => {
          process.env[${JSON.stringify(callKey)}] = (process.env[${JSON.stringify(callKey)}] ?? "") + phase;
        };
        const provider = {
          id: "fixture",
          validate() { mark("validate"); return []; },
          plan({ outputDir }) {
            mark("plan");
            return {
              command: process.execPath,
              args: ["-e", ${JSON.stringify(
                "require('node:fs').writeFileSync(process.argv[1], 'ran'); require('node:fs').mkdirSync(process.argv[2], { recursive: true });",
              )}, ${JSON.stringify(commandMarker)}, outputDir],
            };
          },
          postprocess(files) { mark("postprocess"); return { files, problems: [] }; },
        };
        export default {
          ${project ? 'project: { root: "." },' : ""}
          components: {
            root: ".",
            targets: ${project ? '["claude", "codex"]' : '["claude"]'},
            materialize: [{ provider, inputs: { lock: "packages.lock" }, into: "generated/dependencies" }],
          },
          targets: {
            claude: {
              version: ${JSON.stringify(claudeHarness.recommendedRange)},
              delivery: "package",
              output: "dist/claude",
            },
            ${
              project
                ? `codex: {
              version: ${JSON.stringify(CODEX_PLUGIN_MODE_RANGE)},
              delivery: "project",
              output: ".hooknostic/artifacts/codex",
            },`
                : ""
            }
          },
        };`,
      );

      const capture = captureIO();
      await runDoctor({ config: configPath, json: true, registry, io: capture.io });
      expect(process.env[callKey]).toBeUndefined();
      expect(existsSync(commandMarker)).toBe(false);
      delete process.env[callKey];
    }
  });

  it("reports package-only materializer declaration errors in a mixed project without invoking the provider", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-doctor-materializer-invalid-"));
    cleanupDirs.push(dir);
    const callKey = `HOOKNOSTIC_DOCTOR_MATERIALIZER_INVALID_${basename(dir).replaceAll("-", "_")}`;
    delete process.env[callKey];
    await writeFile(
      join(dir, "plugin.json"),
      JSON.stringify({ $schema: AGENT_PLUGIN_MANIFEST_SCHEMA, name: "doctor-materializer-invalid" }),
    );
    await writeFile(join(dir, "packages.lock"), "locked fixture\n");
    await writeFile(join(dir, "hooks.ts"), 'export default { name: "doctor-mixed", hooks: [] };');
    const configPath = join(dir, "hooknostic.config.ts");
    await writeFile(
      configPath,
      `const provider = {
        id: "fixture",
        validate() { process.env[${JSON.stringify(callKey)}] = "validated"; return []; },
        plan() { process.env[${JSON.stringify(callKey)}] = "planned"; return { command: "ignored", args: [] }; },
      };
      export default {
        project: { root: "." },
        entry: "./hooks.ts",
        components: {
          root: ".",
          targets: ["claude"],
          materialize: [{ provider, inputs: { lock: "packages.lock" }, into: "../outside" }],
        },
        targets: {
          claude: {
            version: ${JSON.stringify(claudeHarness.recommendedRange)},
            delivery: "package",
            output: "dist/claude",
          },
          codex: {
            version: ${JSON.stringify(CODEX_PLUGIN_MODE_RANGE)},
            delivery: "project",
            output: ".hooknostic/artifacts/codex",
          },
        },
      };`,
    );
    const registry = hermeticAdapterRegistry(atReference);

    const capture = captureIO();
    expect(await runDoctor({ config: configPath, json: true, registry, io: capture.io })).toBe(2);
    expect(JSON.parse(capture.out()).configurationErrors).toContainEqual(
      expect.stringContaining('"into" "../outside"'),
    );
    expect(process.env[callKey]).toBeUndefined();
  });

  it("reports commands owned only by a package target in a mixed project", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-doctor-mixed-package-mcp-"));
    cleanupDirs.push(dir);
    await mkdir(join(dir, "bin"));
    await writeFile(
      join(dir, "plugin.json"),
      JSON.stringify({ $schema: AGENT_PLUGIN_MANIFEST_SCHEMA, name: "doctor-mixed-package-mcp" }),
    );
    await writeFile(join(dir, "hooks.ts"), 'export default { name: "doctor-mixed-package-mcp", hooks: [] };');
    await writeFile(join(dir, "bin/server"), "fixture server\n");
    await writeFile(
      join(dir, "mcp.json"),
      JSON.stringify({
        $schema: AGENT_PLUGIN_MCP_SCHEMA,
        mcpServers: {
          ambient: { type: "stdio", command: "hooknostic-definitely-missing-runtime" },
          packaged: { type: "stdio", command: "./bin/server" },
        },
      }),
    );
    const configPath = join(dir, "hooknostic.config.ts");
    await writeFile(
      configPath,
      `export default {
        project: { root: "." },
        entry: "./hooks.ts",
        components: { root: ".", targets: ["claude"], executableFiles: ["bin/server"] },
        targets: {
          claude: {
            version: ${JSON.stringify(claudeHarness.recommendedRange)},
            delivery: "package",
            output: "dist/claude",
          },
          codex: {
            version: ${JSON.stringify(CODEX_PLUGIN_MODE_RANGE)},
            delivery: "project",
            output: ".hooknostic/artifacts/codex",
          },
        },
      };`,
    );
    const registry = hermeticAdapterRegistry(atReference);

    const capture = captureIO();
    await runDoctor({ config: configPath, json: true, registry, io: capture.io });
    expect(JSON.parse(capture.out()).mcpCommands).toEqual([
      {
        server: "ambient",
        command: "hooknostic-definitely-missing-runtime",
        resolution: "ambient",
        lookupOrder: process.platform === "win32" ? "cwd-then-path" : "path",
        pathProbe: { cwd: process.cwd() },
      },
      { server: "packaged", command: "./bin/server", resolution: "package" },
    ]);
  });

  it("deduplicates commands reported by both package and project diagnostics", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-doctor-mixed-shared-mcp-"));
    cleanupDirs.push(dir);
    await writeFile(
      join(dir, "plugin.json"),
      JSON.stringify({ $schema: AGENT_PLUGIN_MANIFEST_SCHEMA, name: "doctor-mixed-shared-mcp" }),
    );
    await writeFile(join(dir, "hooks.ts"), 'export default { name: "doctor-mixed-shared-mcp", hooks: [] };');
    await writeFile(
      join(dir, "mcp.json"),
      JSON.stringify({
        $schema: AGENT_PLUGIN_MCP_SCHEMA,
        mcpServers: { shared: { type: "stdio", command: "hooknostic-definitely-missing-runtime" } },
      }),
    );
    const configPath = join(dir, "hooknostic.config.ts");
    await writeFile(
      configPath,
      `export default {
        project: { root: "." },
        entry: "./hooks.ts",
        components: { root: ".", targets: ["claude", "codex"] },
        targets: {
          claude: {
            version: ${JSON.stringify(claudeHarness.recommendedRange)},
            delivery: "package",
            output: "dist/claude",
          },
          codex: {
            version: ${JSON.stringify(CODEX_PLUGIN_MODE_RANGE)},
            delivery: "project",
            output: ".hooknostic/artifacts/codex",
          },
        },
      };`,
    );
    const registry = hermeticAdapterRegistry(atReference);

    const capture = captureIO();
    await runDoctor({ config: configPath, json: true, registry, io: capture.io });
    expect(JSON.parse(capture.out()).mcpCommands).toEqual([
      {
        server: "shared",
        command: "hooknostic-definitely-missing-runtime",
        resolution: "ambient",
        lookupOrder: process.platform === "win32" ? "cwd-then-path" : "path",
        pathProbe: { cwd: process.cwd() },
      },
    ]);
  });

  it("reports both command resolutions and probes the PATH portion of ambient lookups", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-doctor-project-mcp-"));
    cleanupDirs.push(dir);
    const registry = hermeticAdapterRegistry(atReference);
    const codex = registry.codex!;
    await writeFile(join(dir, "hooks.ts"), 'export default { name: "doctor-project", hooks: [] };');
    await writeFile(
      join(dir, "mcp.json"),
      JSON.stringify({
        $schema: AGENT_PLUGIN_MCP_SCHEMA,
        mcpServers: {
          missing: { type: "stdio", command: "hooknostic-definitely-missing-runtime" },
          project: { type: "stdio", command: "./bin/server" },
          remote: { type: "streamable-http", url: "https://example.test/mcp" },
        },
      }),
    );
    const configPath = join(dir, "hooknostic.config.ts");
    await writeFile(
      configPath,
      `export default {
        project: { root: "." },
        entry: "./hooks.ts",
        components: { mcp: "./mcp.json", targets: ["codex"] },
        targets: {
          codex: {
            version: ${JSON.stringify(codex.harness.recommendedRange)},
            delivery: "project",
            output: ".hooknostic/artifacts/codex",
          },
        },
      };`,
    );

    const json = captureIO();
    expect(await runDoctor({ config: configPath, json: true, registry, io: json.io })).toBe(2);
    const report = JSON.parse(json.out());
    const lookupOrder = process.platform === "win32" ? "cwd-then-path" : "path";
    expect(report.mcpCommands).toEqual([
      {
        server: "missing",
        command: "hooknostic-definitely-missing-runtime",
        resolution: "ambient",
        lookupOrder,
        pathProbe: { cwd: process.cwd() },
      },
      {
        server: "project",
        command: "./bin/server",
        resolution: "project",
      },
    ]);
    expect(report.project).not.toHaveProperty("mcpServers");

    const human = captureIO();
    await runDoctor({ config: configPath, registry, io: human.io });
    expect(human.out()).toContain("Declared MCP command resolution");
    expect(human.out()).toContain(
      `MISS  missing: command hooknostic-definitely-missing-runtime uses ambient lookup (${lookupOrder === "cwd-then-path" ? "launcher cwd, then PATH" : "PATH"}); PATH probe — no candidate on this PATH`,
    );
    expect(human.out()).toContain("INFO  project: command ./bin/server is resolved relative to the project MCP source");
  });

  it("keeps a missing ambient command advisory", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-doctor-advisory-mcp-"));
    cleanupDirs.push(dir);
    await writeFile(
      join(dir, "plugin.json"),
      JSON.stringify({ $schema: AGENT_PLUGIN_MANIFEST_SCHEMA, name: "doctor-advisory" }),
    );
    await writeFile(
      join(dir, "mcp.json"),
      JSON.stringify({
        $schema: AGENT_PLUGIN_MCP_SCHEMA,
        mcpServers: { missing: { type: "stdio", command: "hooknostic-definitely-missing-runtime" } },
      }),
    );
    const registry = hermeticAdapterRegistry(atReference);
    const configPath = join(dir, "hooknostic.config.ts");
    await writeFile(
      configPath,
      `export default {
        components: { root: ".", targets: ["claude"] },
        targets: {
          claude: {
            version: ${JSON.stringify(claudeHarness.recommendedRange)},
            delivery: "package",
            output: "dist/claude",
          },
        },
      };`,
    );

    const capture = captureIO();
    expect(await runDoctor({ config: configPath, json: true, registry, io: capture.io })).toBe(0);
    expect(JSON.parse(capture.out()).mcpCommands).toEqual([
      {
        server: "missing",
        command: "hooknostic-definitely-missing-runtime",
        resolution: "ambient",
        lookupOrder: process.platform === "win32" ? "cwd-then-path" : "path",
        pathProbe: { cwd: process.cwd() },
      },
    ]);
  });
});

describe("hooknostic inspect", () => {
  it("inspects hooks outside the projection version range", async () => {
    const registry = defaultAdapterRegistry();
    const adapter = registry.claude!;
    // Deliberately narrower projection coverage than the hook profile.
    registry.claude = {
      ...adapter,
      agentPluginProjector: {
        ...adapter.agentPluginProjector!,
        profiles: [],
      },
    };
    const capture = captureIO();
    expect(
      await runInspect({ target: "claude", capability: "tool.before.block", json: true, registry, io: capture.io }),
      capture.err(),
    ).toBe(0);
    expect(JSON.parse(capture.out()).capabilities).toEqual([{ capability: "tool.before.block", level: "exact" }]);
    const component = captureIO();
    expect(await runInspect({ target: "claude", component: "agent-plugin.manifest", registry, io: component.io })).toBe(
      2,
    );
    expect(component.err()).toContain("HN203");
  });

  it("prints a stated unsupported reason for a range spanning several profiles", async () => {
    // Copilot's recommended range spans its legacy and current profiles, and
    // both state why the notify capabilities are unsupported.
    const registry = defaultAdapterRegistry();
    const copilot = registry.copilot!;
    const range = copilot.harness.recommendedRange;
    const { profilesUsed } = copilot.capabilities({ id: "copilot", version: range, delivery: "project", output: "." });
    expect(profilesUsed.length, range).toBeGreaterThan(1);
    const explained = (Object.keys(profilesUsed[0]!.matrix) as (keyof (typeof profilesUsed)[0]["matrix"])[]).filter(
      (id) =>
        profilesUsed.every(
          (profile) => profile.matrix[id]?.level === "unsupported" && profile.matrix[id]?.rationale !== undefined,
        ),
    );
    expect(explained.length, "a capability every Copilot profile explains as unsupported").toBeGreaterThan(0);
    for (const capability of explained) {
      const json = captureIO();
      expect(await runInspect({ target: "copilot", capability, json: true, registry, io: json.io }), json.err()).toBe(
        0,
      );
      const [row] = JSON.parse(json.out()).capabilities as { level: string; rationale?: string }[];
      expect(row?.level, capability).toBe("unsupported");
      expect(
        profilesUsed.map((profile) => profile.matrix[capability]?.rationale),
        capability,
      ).toContain(row?.rationale);
      const text = captureIO();
      expect(await runInspect({ target: "copilot", capability, registry, io: text.io }), text.err()).toBe(0);
      expect(text.out(), capability).toContain(row!.rationale!);
    }
  });

  it("decides whether the MCP identity applies from the family adapter it prints", async () => {
    // A family selector that declares nothing resolves to an adapter whose
    // statement is bounded; inspect must judge the range by the one it prints,
    // as dispatch does (ADR-0032).
    const registry = defaultAdapterRegistry();
    const pi = registry.pi!;
    const { mcpIdentity: _declared, ...selector } = pi;
    registry.pi = { ...selector, resolveTarget: () => ({ adapter: pi, diagnostics: [] }) };
    const legacy = piCapabilityProfiles.find((profile) => profile.range !== pi.mcpIdentity!.range)!.range;
    const report = async (version: string) => {
      const capture = captureIO();
      expect(await runInspect({ target: "pi", version, json: true, registry, io: capture.io }), capture.err()).toBe(0);
      return JSON.parse(capture.out()).mcpIdentity as { range: string; applies: boolean };
    };
    expect(await report(legacy)).toMatchObject({ range: pi.mcpIdentity!.range, applies: false });
    expect(await report(pi.mcpIdentity!.range!)).toMatchObject({ applies: true });
    const text = captureIO();
    expect(await runInspect({ target: "pi", version: legacy, registry, io: text.io }), text.err()).toBe(0);
    expect(text.out()).toContain(`tool.mcp source (outside ${pi.mcpIdentity!.range})`);
  });

  it("renders adapter-owned capability facts with rationale", async () => {
    const { io, out } = captureIO();
    const code = await runInspect({
      target: "codex",
      json: true,
      registry: defaultAdapterRegistry(),
      io,
    });
    expect(code).toBe(0);
    const report = JSON.parse(out());
    expect(report.target).toBe("codex");
    expect(report.profiles[0].source.date).toBe("2026-08-29");
    const replace = report.capabilities.find(
      (c: { capability: string }) => c.capability === "tool.after.output.replace",
    );
    // Captured live on 0.151.0: the hook engine rejects updatedMCPToolOutput
    // outright, so the cell is unsupported (see the codex profile rationale).
    expect(replace.level).toBe("unsupported");
    expect(replace.rationale).toContain("updatedMCPToolOutput");
    const err = report.capabilities.find((c: { capability: string }) => c.capability === "tool.error.observe");
    expect(err.level).toBe("unsupported");
  });

  it("answers which harness produces an optional event field (ADR-0027)", async () => {
    const registry = defaultAdapterRegistry();
    const field = async (target: string, id: string, version?: string) => {
      const capture = captureIO();
      expect(
        await runInspect({ target, field: id, json: true, registry, io: capture.io, ...(version ? { version } : {}) }),
        capture.err(),
      ).toBe(0);
      const report = JSON.parse(capture.out());
      expect(report.capabilities).toEqual([]);
      expect(report.components).toEqual([]);
      return report.fields;
    };
    expect(await field("claude", "turn.stop.lastMessage")).toEqual([
      { field: "turn.stop.lastMessage", level: "exact" },
    ]);
    expect(await field("opencode", "turn.stop.lastMessage", opencodeHarness.recommendedRange)).toEqual([
      expect.objectContaining({ level: "emulated", rationale: expect.stringContaining("client.session.messages") }),
    ]);
    expect(await field("opencode", "turn.stop.lastMessage", opencodeV2Harness.recommendedRange)).toEqual([
      expect.objectContaining({ level: "emulated", rationale: expect.stringContaining("session.text.ended") }),
    ]);
    // Copilot's stop payload carries no text: the shim reads the session event
    // log it names, on every profile, so the recommended range resolves it too.
    expect(await field("copilot", "turn.stop.lastMessage", copilotHarness.recommendedRange)).toEqual([
      expect.objectContaining({ level: "emulated", rationale: expect.stringContaining("session event log") }),
    ]);
    expect(await field("codex", "session.start.correlation.turnId")).toEqual([
      { field: "session.start.correlation.turnId", level: "unsupported" },
    ]);
    const text = captureIO();
    expect(await runInspect({ target: "opencode", registry, io: text.io })).toBe(0);
    expect(text.out()).toContain("emulated     turn.stop.correlation.turnId");
    // A subagent child's own turn.stop names its agent ids (#232); its tool
    // events still do not, so a field OpenCode never produces stays unlisted.
    expect(text.out()).toContain("emulated     turn.stop.correlation.parentAgentId");
    expect(text.out()).not.toContain("tool.before.correlation.agentId");
    const typo = captureIO();
    expect(await runInspect({ target: "claude", field: "turn.stop.lastMesage", registry, io: typo.io })).toBe(2);
    expect(typo.err()).toContain('unknown field "turn.stop.lastMesage"');
  });

  it("says where each target's shell dialect comes from, and why it can be absent (ADR-0029)", async () => {
    // Not a capability, so nothing else here would answer "why is dialect
    // undefined on Codex" with something a user can quote upstream.
    const registry = defaultAdapterRegistry();
    const source = async (target: string, version?: string) => {
      const capture = captureIO();
      expect(
        await runInspect({ target, json: true, registry, io: capture.io, ...(version ? { version } : {}) }),
        capture.err(),
      ).toBe(0);
      return (JSON.parse(capture.out()) as { shellDialect: { source: string; rationale: string } }).shellDialect;
    };
    expect(await source("claude")).toMatchObject({ source: "tool" });
    expect(await source("codex")).toMatchObject({ source: "none", rationale: expect.stringContaining("selector") });
    expect(await source("opencode", opencodeHarness.recommendedRange)).toMatchObject({
      source: "statement",
      rationale: expect.stringContaining("tool.definition"),
    });
    expect(await source("opencode", opencodeV2Harness.recommendedRange)).toMatchObject({
      source: "statement",
      rationale: expect.stringContaining("context hook"),
    });
    const text = captureIO();
    expect(await runInspect({ target: "codex", registry, io: text.io })).toBe(0);
    expect(text.out()).toMatch(
      /^none {9}tool\.shell\.dialect source\n {13}The model selects the interpreter per call/m,
    );
    // A single-capability answer stays that one answer.
    const single = captureIO();
    expect(await runInspect({ target: "codex", capability: "tool.before.block", registry, io: single.io })).toBe(0);
    expect(single.out()).not.toContain("tool.shell.dialect");
  });

  it("supports single-capability queries and unknown targets", async () => {
    const single = captureIO();
    expect(
      await runInspect({
        target: "claude",
        capability: "tool.before.requestApproval",
        json: true,
        registry: defaultAdapterRegistry(),
        io: single.io,
      }),
    ).toBe(0);
    expect(JSON.parse(single.out()).capabilities).toHaveLength(1);

    const component = captureIO();
    expect(
      await runInspect({
        target: "claude",
        component: "agent-plugin.mcp.streamable-http",
        json: true,
        registry: defaultAdapterRegistry(),
        io: component.io,
      }),
    ).toBe(0);
    expect(JSON.parse(component.out()).components).toEqual([
      expect.objectContaining({
        component: "agent-plugin.mcp.streamable-http",
        level: "exact",
      }),
    ]);

    const unknown = captureIO();
    expect(
      await runInspect({
        target: "cursor",
        registry: defaultAdapterRegistry(),
        io: unknown.io,
      }),
    ).toBe(2);
    expect(unknown.err()).toContain("unknown target");

    const inherited = captureIO();
    expect(
      await runInspect({
        target: "toString",
        registry: defaultAdapterRegistry(),
        io: inherited.io,
      }),
    ).toBe(2);
    expect(inherited.err()).toContain('unknown target "toString"');

    // With --config, the target is looked up in the configuration first: an
    // inherited name is not configured there either (#195).
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-inspect-inherited-"));
    cleanupDirs.push(dir);
    await writeFile(join(dir, "hooks.ts"), `export default { name: "inherited-target", hooks: [] };`);
    await writeFile(
      join(dir, "hooknostic.config.ts"),
      `export default { entry: "./hooks.ts", targets: { claude: { version: ${JSON.stringify(claudeHarness.recommendedRange)}, delivery: "package", output: "dist" } } };`,
    );
    const configured = captureIO();
    expect(
      await runCli(["inspect", "toString", "--config", join(dir, "hooknostic.config.ts")], { io: configured.io }),
    ).toBe(2);
    // dispatch's wording, and an ordinary failure rather than the catch-all's
    // "unexpected error" with a stack (#208).
    expect(configured.err()).toBe('target "toString" is not configured; configured targets: claude.');
    expect(configured.out()).toBe("");
    for (const target of ["nope", "toString"]) {
      const text = captureIO();
      expect(await runCli(["inspect", target, "--config", join(dir, "hooknostic.config.ts")], { io: text.io })).toBe(2);
      expect(text.err()).toBe(`target ${JSON.stringify(target)} is not configured; configured targets: claude.`);
      expect(text.out()).toBe("");
      const json = captureIO();
      expect(
        await runCli(["inspect", target, "--config", join(dir, "hooknostic.config.ts"), "--json"], { io: json.io }),
      ).toBe(2);
      expect(JSON.parse(json.out())).toStrictEqual({
        schemaVersion: 1,
        command: "inspect",
        ok: false,
        errors: [`target ${JSON.stringify(target)} is not configured; configured targets: claude.`],
      });
      expect(json.err()).toBe("");
    }

    const invalidCapability = captureIO();
    expect(
      await runInspect({
        target: "claude",
        capability: "tool.before.typo",
        json: true,
        registry: defaultAdapterRegistry(),
        io: invalidCapability.io,
      }),
    ).toBe(2);
    const failure = JSON.parse(invalidCapability.out());
    expect(failure.ok).toBe(false);
    expect(failure.errors.join("\n")).toContain("unknown capability");
    expect(failure.errors.join("\n")).toContain("without --capability");
  });
});
