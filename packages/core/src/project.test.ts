import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { AGENT_PLUGIN_MANIFEST_SCHEMA, AGENT_PLUGIN_MCP_SCHEMA, RELATIVE_SKILL_TEXT } from "@hooknostic/agent-plugin";

import { opencodeV1Adapter } from "../../adapter-opencode/src/index.js";
import { opencodeV2Harness } from "../../adapter-opencode/src/v2/harness.js";
import { defaultAdapterRegistry } from "../../cli/src/registry.js";
import { buildProject } from "./build.js";
import { runProject } from "./project.js";
import { projectSkillFiles } from "./project-components.js";
import { readProjectToml } from "./project-toml.js";
const dirs: string[] = [];
const registry = defaultAdapterRegistry();
registry.opencode = opencodeV1Adapter();
const evaluate = { alias: { "@hooknostic/sdk": fileURLToPath(new URL("../../sdk/src/index.ts", import.meta.url)) } };
// Tests in the project-command blocks below run sync, verify and build. Each
// command evaluates the configuration and builds every configured target (up
// to five here), and several tests run four or five commands in a row (#262).
// On CI windows-latest (run 44493595340, 2026-11-19) the slowest of them took
// 3.3 s and this file 34.5 s, but on a Windows machine shared with other test
// runs they have run past the 30 s default. The limit is raised for these
// blocks rather than in vitest.config.ts, so the default still flags slow
// tests elsewhere, and rather than by running files serially, which would not
// remove load from outside the run and would lengthen every `pnpm test`.
const PROJECT_CYCLES_TIMEOUT_MS = 120_000;
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});
async function fixture(extra: Record<string, unknown> = {}) {
  const root = await mkdtemp(join(tmpdir(), "hooknostic-local-"));
  dirs.push(root);
  await writeFile(
    join(root, "hooks.ts"),
    `import { definePlugin, hook, block } from "@hooknostic/sdk";
export default definePlugin({ name: "sample-project", hooks: [hook("tool.before", { id: "guard", timeoutMs: 4000, match: { kind: "shell" }, capabilities: { "tool.before.block": "required" }, async run() { return block("project marker"); } })] });`,
  );
  const targets = Object.fromEntries(
    Object.entries(registry).map(([name, adapter]) => [
      name,
      {
        adapter: name,
        version: adapter.harness.recommendedRange,
        delivery: "project",
        output: `.hooknostic/artifacts/${name}`,
      },
    ]),
  );
  const config = { project: { root: "." }, entry: "./hooks.ts", targets, ...extra };
  const configPath = join(root, "hooknostic.config.ts");
  await writeFile(configPath, `export default ${JSON.stringify(config)};`);
  return { root, config, options: { configPath, registry, evaluate } };
}
describe("Claude skill overlays (ADR-0028)", () => {
  // Claude receives the com.anthropic.claude-code overlay in place of the
  // portable SKILL.md, so the overlay's text is the one checked and projected.
  async function overlaid(portable: string, overlay: string) {
    const root = await mkdtemp(join(tmpdir(), "hooknostic-overlay-"));
    dirs.push(root);
    await writeFile(
      join(root, "plugin.json"),
      JSON.stringify({ $schema: AGENT_PLUGIN_MANIFEST_SCHEMA, name: "overlaid" }),
    );
    for (const [dir, body] of [
      ["skills/review", portable],
      ["com.anthropic.claude-code/skills/review", overlay],
    ] as const) {
      await mkdir(join(root, dir), { recursive: true });
      await writeFile(join(root, dir, "SKILL.md"), `---\nname: review\ndescription: Review code\n---\n${body}`);
    }
    const claude = registry.claude!;
    const configPath = join(root, "hooknostic.config.ts");
    await writeFile(
      configPath,
      `export default ${JSON.stringify({
        components: { root: "." },
        targets: { claude: { version: claude.harness.recommendedRange, delivery: "package", output: "dist/claude" } },
      })};`,
    );
    const built = await buildProject({ configPath, registry, evaluate });
    return { built, root };
  }

  it("checks and projects the overlay Claude receives, not the portable skill it replaces", async () => {
    const { built, root } = await overlaid("Run ${PLUGIN_ROOT}/x.\n", "Run ${SKILL_DIR}/x.\n");
    expect(built.report.diagnostics.filter((diagnostic) => diagnostic.code === "HN101")).toEqual([]);
    expect(built.ok, JSON.stringify(built.report.diagnostics)).toBe(true);
    expect(await readFile(join(root, "dist/claude/skills/review/SKILL.md"), "utf8")).toBe(
      "---\nname: review\ndescription: Review code\n---\nRun ${CLAUDE_SKILL_DIR}/x.\n",
    );
  }, 60_000);

  it("reports a reference in the overlay itself", async () => {
    const { built } = await overlaid("Run ${SKILL_DIR}/x.\n", "Run ${PLUGIN_ROOT}/x.\n");
    expect(built.report.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "HN101",
        target: "claude",
        message: expect.stringContaining('"${PLUGIN_ROOT}"'),
      }),
    );
  }, 60_000);
});

describe("complete project integration", { timeout: PROJECT_CYCLES_TIMEOUT_MS }, () => {
  it("anchors a dot MCP override to its nested source directory for every target", async () => {
    // pi has no MCP channel: with an MCP component configured its target
    // fails loudly with HN205 (the documented unsupported-component behavior)
    // and core skips staging for the whole build, so the launcher anchoring
    // this test verifies is judged on the adapters that declare the channel.
    const { root, options } = await fixture({
      components: {
        mcp: "./services/mcp.json",
        mcpOverrides: Object.fromEntries(
          Object.keys(registry)
            .filter((id) => id !== "pi")
            .map((id) => [id, { servers: { probe: { cwd: "." } } }]),
        ),
      },
      targets: Object.fromEntries(
        Object.entries(registry)
          .filter(([id]) => id !== "pi")
          .map(([name, adapter]) => [
            name,
            {
              adapter: name,
              version: adapter.harness.recommendedRange,
              delivery: "project",
              output: `.hooknostic/artifacts/${name}`,
            },
          ]),
      ),
    });
    await mkdir(join(root, "services"));
    await writeFile(
      join(root, "services/mcp.json"),
      JSON.stringify({
        $schema: AGENT_PLUGIN_MCP_SCHEMA,
        mcpServers: { probe: { type: "stdio", command: "node", args: ["-e", "console.log(process.cwd())"] } },
      }),
    );
    // Give the same project a spelling with a different directory depth.
    // A launcher offset computed between lexical and real paths is invalid.
    const alias = join(root, "alias");
    await symlink(root, alias, process.platform === "win32" ? "junction" : "dir");
    options.configPath = join(alias, "hooknostic.config.ts");
    const result = await buildProject(options);
    expect(result.ok, JSON.stringify(result.report.diagnostics)).toBe(true);
    for (const id of Object.keys(registry).filter((id) => id !== "pi")) {
      const run = spawnSync(process.execPath, [join(root, `.hooknostic/artifacts/${id}/mcp-launcher.mjs`), "0"], {
        cwd: root,
        encoding: "utf8",
        timeout: 10_000,
      });
      expect(run.status, run.stderr).toBe(0);
      expect(run.stdout.trim(), id).toBe(join(root, "services"));
    }
  });

  it("wires all three harnesses, verifies cleanly, and detects stale source", async () => {
    const { root, options } = await fixture();
    const dry = await runProject({ ...options, command: "sync", dryRun: true });
    expect(dry.errors).toEqual([]);
    expect(dry.changes).toContain(".codex/hooks.json");
    await expect(readFile(join(root, ".codex/hooks.json"))).rejects.toMatchObject({ code: "ENOENT" });
    const synced = await runProject({ ...options, command: "sync" });
    expect(synced.errors).toEqual([]);
    expect((await runProject({ ...options, command: "verify" })).ok).toBe(true);
    expect(await readFile(join(root, ".hooknostic/.gitattributes"), "utf8")).toBe("** -text\n");
    const codex = JSON.parse(await readFile(join(root, ".codex/hooks.json"), "utf8"));
    expect(codex.hooks.PreToolUse[0].hooks[0].timeout).toBe(9);
    await mkdir(join(root, "backend/nested"), { recursive: true });
    const hookRun = spawnSync(codex.hooks.PreToolUse[0].hooks[0].command, {
      cwd: join(root, "backend/nested"),
      encoding: "utf8",
      input: JSON.stringify({
        hook_event_name: "PreToolUse",
        cwd: root,
        session_id: "sample",
        tool_name: "Bash",
        tool_input: { command: "echo test" },
      }),
      shell: true,
      timeout: 10_000,
    });
    expect(hookRun.status, hookRun.stderr).toBe(0);
    expect(hookRun.stdout).toContain("project marker");
    expect(await readFile(join(root, ".opencode/plugins/hooknostic.js"), "utf8")).toContain(
      ".hooknostic/artifacts/opencode",
    );
    const source = await readFile(join(root, "hooks.ts"), "utf8");
    await writeFile(join(root, "hooks.ts"), source.replace("4000", "9000"));
    expect((await runProject({ ...options, command: "verify" })).drift).toBe(true);
    expect((await runProject({ ...options, command: "sync" })).ok).toBe(true);
    expect(
      JSON.parse(await readFile(join(root, ".codex/hooks.json"), "utf8")).hooks.PreToolUse[0].hooks[0].timeout,
    ).toBe(14);
  });
  it("honors a named target at runtime", async () => {
    const adapter = registry.claude!;
    const { root, options } = await fixture({
      targets: {
        primary: {
          adapter: "claude",
          version: adapter.harness.recommendedRange,
          delivery: "project",
          output: "generated hooks/primary",
        },
      },
    });
    const path = join(root, "hooks.ts");
    await writeFile(
      path,
      (await readFile(path, "utf8")).replace('id: "guard",', 'id: "guard", targets: { include: ["primary"] },'),
    );
    const synced = await runProject({ ...options, command: "sync" });
    expect(synced.errors).toEqual([]);
    const run = spawnSync(process.execPath, [join(root, "generated hooks/primary/runtime/hooknostic.mjs")], {
      encoding: "utf8",
      input: JSON.stringify({
        hook_event_name: "PreToolUse",
        cwd: root,
        session_id: "sample",
        tool_name: "Bash",
        tool_input: { command: "echo test" },
      }),
    });
    expect(run.stdout).toContain("project marker");
  });
  it("copies direct skills and resources without requiring package metadata", async () => {
    const { root, options } = await fixture({
      components: {
        skills: ["./skills"],
        exclude: ["**/__pycache__/**", "**/*.pyc", "sample/assets/**", "sample/references/test-credentials.md"],
      },
    });
    await mkdir(join(root, "skills/sample/references"), { recursive: true });
    await mkdir(join(root, "skills/sample/assets"), { recursive: true });
    await mkdir(join(root, "skills/sample/__pycache__"), { recursive: true });
    await writeFile(
      join(root, "skills/sample/SKILL.md"),
      "---\nname: sample\ndescription: Synthetic skill\n---\nRead references/note.md.\n",
    );
    await writeFile(join(root, "skills/sample/references/note.md"), "resource\n");
    await writeFile(join(root, "skills/sample/references/test-credentials.md"), "ignored\n");
    await writeFile(join(root, "skills/sample/assets/session.json"), "ignored\n");
    await writeFile(join(root, "skills/sample/__pycache__/probe.pyc"), "ignored\n");
    const synced = await runProject({ ...options, command: "sync" });
    expect(synced.errors).toEqual([]);
    expect(await readFile(join(root, ".claude/skills/sample/references/note.md"), "utf8")).toBe("resource\n");
    await expect(readFile(join(root, ".claude/skills/sample/references/test-credentials.md"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(readFile(join(root, ".claude/skills/sample/assets/session.json"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(readFile(join(root, ".claude/skills/sample/__pycache__/probe.pyc"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(await readFile(join(root, ".claude/skills/.gitattributes"), "utf8")).toBe("** -text\n");
    expect(await readFile(join(root, ".agents/skills/sample/SKILL.md"), "utf8")).toContain("Synthetic skill");
  });

  it("warns per target when a declared mode lands in a skill discovered in place", async () => {
    // `.claude/skills` is Claude's own destination, so Claude discovers this
    // skill where it already is and owns nothing to chmod. Codex and OpenCode
    // copy it to `.agents/skills`, where the declaration is live -- which is
    // why this warns rather than failing, and why it is not an omission: the
    // skill is delivered on every target.
    const { root, options } = await fixture({
      components: { skills: ["./.claude/skills"], executableFiles: ["review/bin/tool"] },
    });
    await mkdir(join(root, ".claude/skills/review/bin"), { recursive: true });
    await writeFile(
      join(root, ".claude/skills/review/SKILL.md"),
      "---\nname: review\ndescription: Review a change\n---\n",
    );
    await writeFile(join(root, ".claude/skills/review/bin/tool"), "#!/bin/sh\n");

    const built = await buildProject(options);
    const warnings = built.report.diagnostics.filter((diagnostic) => diagnostic.code === "HN104");

    expect(warnings).toEqual([
      expect.objectContaining({
        severity: "warn",
        target: "claude",
        component: "agent-plugin.skills",
        message: expect.stringContaining('components.executableFiles "review/bin/tool" names a file this target'),
      }),
      expect.objectContaining({
        severity: "warn",
        target: "copilot",
        component: "agent-plugin.skills",
        message: expect.stringContaining('components.executableFiles "review/bin/tool" names a file this target'),
      }),
    ]);
    // The skill is present, not skipped: an omission would have decremented it.
    expect(built.report.targets["claude"]?.project?.omissions).toEqual([]);
    expect(built.report.targets["claude"]?.project?.components["agent-plugin.skills"]).toMatchObject({ emitted: 1 });
    // And the declaration is honoured where the target does own the tree.
    // One warning per target that discovers `.claude/skills` in place; the
    // others copy the skill to `.agents/skills`, where they own the tree and
    // the declaration is live.
    for (const target of ["codex", "opencode"]) {
      expect(built.report.targets[target]?.project?.components["agent-plugin.skills"], target).toMatchObject({
        emitted: 1,
      });
    }
  });

  it.each([
    { target: "claude", destination: ".claude/skills", replacement: "${CLAUDE_SKILL_DIR}" },
    {
      target: "codex",
      destination: ".agents/skills",
      replacement: "<absolute path of the directory containing this SKILL.md>",
    },
    { target: "opencode", destination: ".agents/skills", replacement: "." },
    { target: "pi", destination: ".pi/skills", replacement: "." },
  ])("writes $target's skill directory into a skill's body", async ({ target, destination, replacement }) => {
    const { root, options } = await fixture({
      components: {
        skills: ["./skills"],
        accept: target === "codex" ? ["codex:skill-directory-model-substitution"] : [],
      },
      targets: {
        [target]: {
          version: registry[target]!.harness.recommendedRange,
          delivery: "project",
          output: `.hooknostic/artifacts/${target}`,
        },
      },
    });
    await mkdir(join(root, "skills/sample/scripts"), { recursive: true });
    const frontmatter = "---\nname: sample\ndescription: Runs its launcher\n---\n";
    const body = (dir: string) => `Run \`node "${dir}/scripts/status.mjs"\`, then ${dir}/scripts/again.\r\n`;
    await writeFile(join(root, "skills/sample/SKILL.md"), frontmatter + body("${SKILL_DIR}"));
    await writeFile(join(root, "skills/sample/scripts/status.mjs"), "");

    const synced = await runProject({ ...options, command: "sync" });
    expect(synced.errors).toEqual([]);
    expect(await readFile(join(root, `${destination}/sample/SKILL.md`), "utf8")).toBe(frontmatter + body(replacement));
  });

  it("rejects conflicting Codex and OpenCode skill text at their shared project destination", async () => {
    const { root, options } = await fixture({
      components: {
        skills: ["./skills"],
        accept: ["codex:skill-directory-model-substitution", "copilot:skill-directory-model-substitution"],
      },
    });
    await mkdir(join(root, "skills/sample"), { recursive: true });
    await writeFile(
      join(root, "skills/sample/SKILL.md"),
      '---\nname: sample\ndescription: Runs its launcher\n---\nRun node "${SKILL_DIR}/status.mjs".\n',
    );

    const synced = await runProject({ ...options, command: "sync" });
    expect(synced.ok).toBe(false);
    expect(synced.errors).toEqual(["duplicate integration destination: .agents/skills/sample/SKILL.md"]);
    await expect(readFile(join(root, ".agents/skills/sample/SKILL.md"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("fails a target whose skill text keeps a reference that target shows as written", async () => {
    const { root, options } = await fixture({
      components: { skills: ["./skills"], accept: ["codex:skill-reference-unexpanded"] },
    });
    await mkdir(join(root, "skills/sample"), { recursive: true });
    await writeFile(
      join(root, "skills/sample/SKILL.md"),
      '---\nname: sample\ndescription: Claude-only text\n---\nRun node "${CLAUDE_PLUGIN_ROOT}/x.mjs" in ${HOME}.\n',
    );

    const built = await buildProject(options);
    const reported = built.report.diagnostics.filter((diagnostic) => diagnostic.code === "HN101");
    // Claude leaves ${CLAUDE_PLUGIN_ROOT} as written outside a plugin, and so
    // does every other target; ${HOME} is the shell's to expand, not reported.
    expect(reported.map((diagnostic) => [diagnostic.target, diagnostic.severity]).sort()).toEqual([
      ["claude", "error"],
      ["codex", "info"],
      ["copilot", "error"],
      ["opencode", "error"],
      ["pi", "error"],
    ]);
    expect(reported[0]).toMatchObject({
      component: "agent-plugin.skills",
      degradation: expect.stringMatching(/:skill-reference-unexpanded$/),
      message: expect.stringContaining('"${CLAUDE_PLUGIN_ROOT}"'),
    });
    expect(reported.map((diagnostic) => diagnostic.message).join("\n")).not.toContain("HOME");
    expect(built.report.targets["codex"]?.project?.degradations).toEqual([
      expect.objectContaining({ id: "codex:skill-reference-unexpanded", name: "sample" }),
    ]);
    expect(built.report.targets["claude"]?.status).toBe("failed");
    expect(built.ok).toBe(false);
  });

  it("fails every target on a frontmatter reference, which no harness expands", async () => {
    const { root, options } = await fixture({ components: { skills: ["./skills"] } });
    await mkdir(join(root, "skills/sample"), { recursive: true });
    await writeFile(
      join(root, "skills/sample/SKILL.md"),
      "---\nname: sample\ndescription: Run ${PLUGIN_ROOT}/x\n---\nNothing to expand here.\n",
    );

    const built = await buildProject(options);
    const reported = built.report.diagnostics.filter((diagnostic) => diagnostic.code === "HN101");
    expect(reported.map((diagnostic) => diagnostic.target).sort()).toEqual([
      "claude",
      "codex",
      "copilot",
      "opencode",
      "pi",
    ]);
    expect(reported[0]?.message).toContain("No harness expands a reference in the frontmatter");
  });

  it("reports a skill directory it cannot rewrite in a skill discovered in place", async () => {
    const { root, options } = await fixture({ components: { skills: ["./.claude/skills"] } });
    await mkdir(join(root, ".claude/skills/review"), { recursive: true });
    const text = '---\nname: review\ndescription: Review a change\n---\nRun node "${SKILL_DIR}/review.mjs".\n';
    await writeFile(join(root, ".claude/skills/review/SKILL.md"), text);

    const built = await buildProject(options);
    const reported = built.report.diagnostics.filter((diagnostic) => diagnostic.code === "HN101");
    expect(reported).toEqual([
      expect.objectContaining({
        severity: "error",
        target: "claude",
        message: expect.stringContaining("discovers this skill where it is"),
      }),
      expect.objectContaining({
        severity: "error",
        target: "codex",
        degradation: "codex:skill-directory-model-substitution",
      }),
      expect.objectContaining({
        severity: "error",
        target: "copilot",
        degradation: "copilot:skill-reference-unexpanded",
        message: expect.stringContaining("discovers this skill where it is"),
      }),
    ]);
    // The author's own file is left alone.
    expect(await readFile(join(root, ".claude/skills/review/SKILL.md"), "utf8")).toBe(text);
  });

  it("carries a skill file's declared mode into the projection", () => {
    // The middle link of the chain the loader and the writer already pin: the
    // loader assigns 0755 from `components.executableFiles`, `applyProject`
    // chmods it (project-recovery.test.ts), and this is the step between,
    // which is a `map` that could drop the field without failing either end.
    // Asserted on the returned files rather than on disk because Windows
    // reports no POSIX bit -- the projection is the portable artifact, and
    // ADR-0013 is a claim about it, not about the host.
    const projected = projectSkillFiles(
      {
        origin: "direct",
        skills: [
          {
            name: "sample",
            source: join(tmpdir(), "hooknostic-absent-source", "sample"),
            files: [
              { path: "SKILL.md", contents: new Uint8Array(), mode: 0o644 },
              { path: "scripts/helper.sh", contents: new Uint8Array(), mode: 0o755 },
            ],
          },
        ],
      },
      join(tmpdir(), "hooknostic-absent-root"),
      ".claude/skills",
      { target: RELATIVE_SKILL_TEXT, harness: "the target" },
    );

    expect(projected.files.map((file) => [file.path, file.mode])).toEqual([
      [".claude/skills/sample/SKILL.md", 0o644],
      [".claude/skills/sample/scripts/helper.sh", 0o755],
      [".claude/skills/.gitattributes", 0o644],
    ]);
  });

  it("preserves skill bytes when the adapter has no captured text policy", () => {
    const contents = new TextEncoder().encode(
      '---\nname: sample\ndescription: "${SKILL_DIR}"\n---\nRun ${SKILL_DIR}/script.js with ${PLUGIN_ROOT}.\n',
    );
    const projected = projectSkillFiles(
      {
        origin: "direct",
        skills: [
          {
            name: "sample",
            source: join(tmpdir(), "hooknostic-absent-source", "sample"),
            files: [{ path: "SKILL.md", contents, mode: 0o644 }],
          },
        ],
      },
      join(tmpdir(), "hooknostic-absent-root"),
      ".fake/skills",
      undefined,
    );
    expect(projected.files.find((file) => file.path === ".fake/skills/sample/SKILL.md")?.contents).toEqual(contents);
    expect(projected.degradations).toBeUndefined();
  });

  it("carries declared MCP command resolution through build and project reports", async () => {
    const codex = registry.codex!;
    const { root, options } = await fixture({
      components: { mcp: "./mcp.json", targets: ["codex"] },
      targets: {
        codex: {
          adapter: "codex",
          version: codex.harness.recommendedRange,
          delivery: "project",
          output: ".hooknostic/artifacts/codex",
        },
      },
    });
    await writeFile(
      join(root, "mcp.json"),
      JSON.stringify({
        $schema: AGENT_PLUGIN_MCP_SCHEMA,
        mcpServers: {
          local: { type: "stdio", command: "hooknostic-missing-runtime" },
          shipped: { type: "stdio", command: "./bin/server" },
          remote: { type: "streamable-http", url: "https://example.test/mcp" },
        },
      }),
    );

    const built = await buildProject({ ...options, dryRun: true });
    const expected = [
      {
        server: "local",
        command: "hooknostic-missing-runtime",
        resolution: "ambient",
      },
      { server: "shipped", command: "./bin/server", resolution: "project" },
    ];
    expect((built.report as typeof built.report & { mcpServers?: unknown }).mcpServers).toEqual(expected);

    const projected = await runProject({ ...options, command: "sync", dryRun: true });
    expect((projected as typeof projected & { mcpServers?: unknown }).mcpServers).toEqual(expected);
  });
  it("relinquishes copied skills when their native destination becomes the source", async () => {
    const codex = registry.codex!;
    const { root, config, options } = await fixture({
      components: { skills: ["./skills"] },
      targets: {
        codex: {
          adapter: "codex",
          version: codex.harness.recommendedRange,
          delivery: "project",
          output: ".hooknostic/artifacts/codex",
        },
      },
    });
    await mkdir(join(root, "skills/sample"), { recursive: true });
    await writeFile(
      join(root, "skills/sample/SKILL.md"),
      "---\nname: sample\ndescription: Synthetic skill\n---\nOriginal\n",
    );
    await writeFile(join(root, "skills/sample/local.txt"), "native resource\n");
    expect((await runProject({ ...options, command: "sync" })).ok).toBe(true);
    const native = join(root, ".agents/skills/sample/SKILL.md");
    const resource = join(root, ".agents/skills/sample/local.txt");
    const attributes = join(root, ".agents/skills/.gitattributes");
    await writeFile(native, "---\nname: sample\ndescription: Native source\n---\nAuthored\n");
    await writeFile(attributes, "# Native policy\n** -text\n");
    await writeFile(
      options.configPath,
      `export default ${JSON.stringify({
        ...config,
        components: { skills: ["./.agents/skills"], exclude: ["sample/local.txt"] },
      })};`,
    );

    expect((await runProject({ ...options, command: "sync" })).ok).toBe(true);
    expect(await readFile(native, "utf8")).toContain("Authored");
    expect(await readFile(resource, "utf8")).toBe("native resource\n");
    expect(await readFile(attributes, "utf8")).toBe("# Native policy\n** -text\n");
    const manifest = await readFile(join(root, ".hooknostic/integration.json"), "utf8");
    expect(manifest).not.toContain(".agents/skills/sample/SKILL.md");
    expect(manifest).not.toContain(".agents/skills/sample/local.txt");
    expect(manifest).not.toContain(".agents/skills/.gitattributes");
    await writeFile(native, "---\nname: sample\ndescription: Native source\n---\nEdited\n");
    await writeFile(attributes, "# Edited native policy\n** -text\n");
    expect((await runProject({ ...options, command: "verify" })).ok).toBe(true);
  });
  it("ignores unselected package targets when loading direct components", async () => {
    const claude = registry.claude!;
    const codex = registry.codex!;
    const { root, options } = await fixture({
      components: { skills: ["./skills"], targets: ["local"] },
      targets: {
        local: {
          adapter: "claude",
          version: claude.harness.recommendedRange,
          delivery: "project",
          output: ".hooknostic/artifacts/local",
        },
        unrelated: {
          adapter: "codex",
          version: codex.agentPluginProjector!.profiles.at(-1)!.range,
          delivery: "package",
          output: "dist/unrelated",
        },
      },
    });
    await mkdir(join(root, "skills/sample"), { recursive: true });
    await writeFile(join(root, "skills/sample/SKILL.md"), "---\nname: sample\ndescription: Synthetic skill\n---\n");

    const result = await runProject({ ...options, command: "sync" });
    expect(result.errors).toEqual([]);
    expect(await readFile(join(root, ".claude/skills/sample/SKILL.md"), "utf8")).toContain("Synthetic skill");
  });
  it("does not validate, report, or materialize components owned only by a package target", async () => {
    const claude = registry.claude!;
    const opencode = registry.opencode!;
    const { root, options } = await fixture();
    const callKey = `HOOKNOSTIC_PROJECT_MATERIALIZER_${root.replace(/[^A-Za-z0-9]/g, "_")}`;
    delete process.env[callKey];
    await writeFile(join(root, "plugin.json"), "{ deliberately invalid package-only JSON");
    await writeFile(join(root, "packages.lock"), "locked\n");
    await writeFile(
      join(root, "mcp.json"),
      JSON.stringify({
        $schema: AGENT_PLUGIN_MCP_SCHEMA,
        mcpServers: { packageOnly: { type: "stdio", command: "package-runner" } },
      }),
    );
    await writeFile(
      options.configPath,
      `export default {
        project: { root: "." },
        entry: "./hooks.ts",
        components: {
          root: ".",
          targets: ["bundle"],
          materialize: [{
            provider: {
              id: "must-not-run",
              validate() {
                process.env[${JSON.stringify(callKey)}] = "validate";
                return [];
              },
              plan() {
                process.env[${JSON.stringify(callKey)}] = "plan";
                throw new Error("package materializer ran during a project command");
              },
            },
            inputs: { lock: "packages.lock" },
            into: "generated",
          }],
        },
        targets: {
          local: {
            adapter: "claude",
            version: ${JSON.stringify(claude.harness.recommendedRange)},
            delivery: "project",
            output: ".hooknostic/artifacts/local",
          },
          bundle: {
            adapter: "opencode",
            version: ${JSON.stringify(opencode.harness.recommendedRange)},
            delivery: "package",
            output: "dist/bundle",
          },
        },
      };`,
    );

    try {
      const dry = await runProject({ ...options, command: "sync", dryRun: true });
      expect(dry.errors).toEqual([]);
      expect(dry.mcpServers).toEqual([]);
      expect(process.env[callKey]).toBeUndefined();

      const synced = await runProject({ ...options, command: "sync" });
      expect(synced.errors).toEqual([]);
      expect(process.env[callKey]).toBeUndefined();

      const verified = await runProject({ ...options, command: "verify" });
      expect(verified.ok).toBe(true);
      expect(verified.mcpServers).toEqual([]);
      expect(process.env[callKey]).toBeUndefined();
    } finally {
      delete process.env[callKey];
    }
  });
  it("keeps synchronized project wiring out of package component sources", async () => {
    const claude = registry.claude!;
    const codex = registry.codex!;
    const { root, options } = await fixture({
      components: { root: ".", targets: ["bundle"] },
      targets: {
        bundle: {
          adapter: "claude",
          version: claude.harness.recommendedRange,
          delivery: "package",
          output: "dist/bundle",
        },
        local: {
          adapter: "codex",
          version: codex.harness.recommendedRange,
          delivery: "project",
          output: ".hooknostic/artifacts/local",
        },
      },
    });
    await writeFile(
      join(root, "plugin.json"),
      JSON.stringify({ $schema: AGENT_PLUGIN_MANIFEST_SCHEMA, name: "mixed-delivery" }),
    );
    await writeFile(join(root, "portable.txt"), "portable package content\n");

    expect((await runProject({ ...options, command: "sync" })).ok).toBe(true);
    expect(await readFile(join(root, ".codex/hooks.json"), "utf8")).toContain("PreToolUse");

    const built = await buildProject(options);
    expect(built.ok).toBe(true);
    expect(built.report.components?.sourceFiles).toContain("portable.txt");
    expect(built.report.components?.sourceFiles).not.toContain(".codex/hooks.json");
    expect(await readFile(join(root, "dist/bundle/portable.txt"), "utf8")).toBe("portable package content\n");
    await expect(readFile(join(root, "dist/bundle/.codex/hooks.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });
  it("rejects duplicate project adapters and partial synchronization", async () => {
    const adapter = registry.claude!;
    const target = {
      adapter: "claude",
      version: adapter.harness.recommendedRange,
      delivery: "project",
      output: "dist/a",
    };
    const { options } = await fixture({ targets: { a: target, b: { ...target, output: "dist/b" } } });
    expect((await runProject({ ...options, command: "sync" })).errors.join()).toContain("duplicate project");
    expect((await runProject({ ...options, command: "sync", targets: ["a"] })).errors.join()).toContain("partial");
  });
  it("projects MCP declarations without expanding environment values", async () => {
    // pi has no MCP channel (HN205 for its targets is the documented
    // unsupported-component behavior), so this projection is judged on the
    // adapters that declare one.
    const { root, options } = await fixture({
      components: { mcp: "./mcp.json" },
      targets: Object.fromEntries(
        Object.entries(registry)
          .filter(([id]) => id !== "pi")
          .map(([name, adapter]) => [
            name,
            {
              adapter: name,
              version: adapter.harness.recommendedRange,
              delivery: "project",
              output: `.hooknostic/artifacts/${name}`,
            },
          ]),
      ),
    });
    await writeFile(
      join(root, "mcp.json"),
      JSON.stringify({
        $schema: AGENT_PLUGIN_MCP_SCHEMA,
        mcpServers: {
          sample: {
            type: "stdio",
            command: "node",
            args: ["${PLUGIN_ROOT}/server.mjs"],
            env: { TOKEN: "${UNRESOLVED_TOKEN}" },
          },
        },
      }),
    );
    const synced = await runProject({ ...options, command: "sync" });
    expect(synced.errors).toEqual([]);
    expect(await readFile(join(root, ".hooknostic/artifacts/claude/mcp-servers.json"), "utf8")).toContain(
      "${UNRESOLVED_TOKEN}",
    );
    expect(await readFile(join(root, ".hooknostic/integration.json"), "utf8")).not.toContain("TOKEN");
    expect((await runProject({ ...options, command: "verify" })).ok).toBe(true);
  });
  // Claude's project stdio cell is `emulated`, so an `exact` floor puts it below.
  it.each(["warn", "error"] as const)(
    "reports a project component below compatibility as HN206 and still emits it (onBelowMinimum %s)",
    async (onBelowMinimum) => {
      const claude = registry.claude!;
      const { root, options } = await fixture({
        components: { mcp: "./mcp.json" },
        targets: {
          claude: {
            adapter: "claude",
            version: claude.harness.recommendedRange,
            delivery: "project",
            output: ".hooknostic/artifacts/claude",
            compatibility: { minimum: "exact", onBelowMinimum },
          },
        },
      });
      await writeFile(
        join(root, "mcp.json"),
        JSON.stringify({
          $schema: AGENT_PLUGIN_MCP_SCHEMA,
          mcpServers: { sample: { type: "stdio", command: "node", args: ["${PLUGIN_ROOT}/server.mjs"] } },
        }),
      );

      const built = await buildProject({ ...options, dryRun: true });
      const stdio = built.report.diagnostics.filter((item) => item.component === "agent-plugin.mcp.stdio");
      expect(stdio).toEqual([
        expect.objectContaining({ code: "HN206", severity: onBelowMinimum, target: "claude", support: "emulated" }),
      ]);
      expect(built.ok).toBe(onBelowMinimum === "warn");
      if (onBelowMinimum === "error") return;
      const project = built.report.targets.claude?.project;
      expect(project?.components["agent-plugin.mcp.stdio"]).toEqual({
        support: "emulated",
        discovered: 1,
        emitted: 1,
        skipped: 0,
      });
      expect(project?.omissions).toEqual([]);
    },
  );
  it("synchronizes prototype-key MCP server names for Claude and Codex", async () => {
    const claude = registry.claude!;
    const codex = registry.codex!;
    const { root, options } = await fixture({
      components: { mcp: "./mcp.json" },
      targets: {
        claude: {
          adapter: "claude",
          version: claude.harness.recommendedRange,
          delivery: "project",
          output: ".hooknostic/artifacts/claude",
        },
        codex: {
          adapter: "codex",
          version: codex.harness.recommendedRange,
          delivery: "project",
          output: ".hooknostic/artifacts/codex",
        },
      },
    });
    await writeFile(
      join(root, "mcp.json"),
      `{"$schema":"${AGENT_PLUGIN_MCP_SCHEMA}","mcpServers":{"__proto__":{"type":"streamable-http","url":"https://proto.invalid/mcp"},"constructor":{"type":"streamable-http","url":"https://constructor.invalid/mcp"},"prototype":{"type":"streamable-http","url":"https://prototype.invalid/mcp"}}}`,
    );

    const synced = await runProject({ ...options, command: "sync" });
    expect(synced.errors).toEqual([]);
    const claudeServers = JSON.parse(await readFile(join(root, ".mcp.json"), "utf8")).mcpServers as Record<
      string,
      unknown
    >;
    const codexServers = readProjectToml(await readFile(join(root, ".codex/config.toml"), "utf8"))
      .mcp_servers as Record<string, unknown>;
    for (const name of ["__proto__", "constructor", "prototype"]) {
      expect(Object.hasOwn(claudeServers, name)).toBe(true);
      expect(Object.hasOwn(codexServers, name)).toBe(true);
    }
    expect((await runProject({ ...options, command: "verify" })).ok).toBe(true);
  });
  it.each([undefined, "error"] as const)(
    "emits Claude package remotes Claude would expand and reports the deviation (onDeviation %s)",
    async (onDeviation) => {
      const claude = registry.claude!;
      const { root, options } = await fixture({
        components: {
          root: "./portable",
          targets: ["claude"],
          ...(onDeviation === undefined ? {} : { onDeviation }),
        },
        targets: {
          claude: {
            adapter: "claude",
            version: claude.harness.recommendedRange,
            delivery: "project",
            output: ".hooknostic/artifacts/claude",
          },
        },
      });
      await mkdir(join(root, "portable"));
      await writeFile(
        join(root, "portable/plugin.json"),
        JSON.stringify({ $schema: AGENT_PLUGIN_MANIFEST_SCHEMA, name: "portable" }),
      );
      await writeFile(
        join(root, "portable/mcp.json"),
        JSON.stringify({
          $schema: AGENT_PLUGIN_MCP_SCHEMA,
          mcpServers: {
            referenced: {
              type: "streamable-http",
              url: "https://example.invalid/${RUNTIME_TOKEN}/mcp",
              headers: { Authorization: "Bearer ${RUNTIME_TOKEN}" },
            },
            literal: { type: "streamable-http", url: "https://example.invalid/mcp" },
          },
        }),
      );

      const built = await buildProject({ ...options, dryRun: true });
      const project = built.report.targets.claude?.project;
      expect(project?.components["agent-plugin.mcp.streamable-http"]).toEqual({
        support: "exact",
        discovered: 2,
        emitted: 2,
        skipped: 0,
      });
      expect(project?.omissions).toEqual([]);
      expect(project?.deviations).toEqual([
        expect.objectContaining({ id: "claude:mcp-environment-expansion", name: "referenced" }),
      ]);
      const synced = await runProject({ ...options, command: "sync" });
      const hn106 = expect.objectContaining({
        code: "HN106",
        severity: onDeviation ?? "warn",
        component: "agent-plugin.mcp.streamable-http",
        deviation: "claude:mcp-environment-expansion",
      });
      if (onDeviation === "error") {
        expect(synced.ok).toBe(false);
        expect(synced.diagnostics).toContainEqual(hn106);
        return;
      }
      expect(synced.errors).toEqual([]);
      expect(synced.diagnostics).toContainEqual(hn106);
      const mcp = JSON.parse(await readFile(join(root, ".mcp.json"), "utf8"));
      expect(Object.keys(mcp.mcpServers).sort()).toEqual(["literal", "referenced"]);
    },
  );
  it("forwards packaged MCP environment declarations through Codex project delivery", async () => {
    const codex = registry.codex!;
    const { root, config, options } = await fixture({
      components: {
        root: "./portable",
        targets: ["codex"],
        mcpEnvironment: Object.fromEntries([
          ["credentialed", ["SERVICE_USER", "SERVICE_API_KEY", "SERVICE_USER"]],
          ["__proto__", ["PROTOTYPE_TOKEN"]],
        ]),
      },
      targets: {
        codex: {
          adapter: "codex",
          version: codex.harness.recommendedRange,
          delivery: "project",
          output: ".hooknostic/artifacts/codex",
        },
      },
    });
    // The ordinary object-literal spelling of `__proto__` changes the object's
    // prototype. Parse the serialized config so it remains an own data property,
    // matching a computed property in an authored TypeScript config.
    await writeFile(options.configPath, `export default JSON.parse(${JSON.stringify(JSON.stringify(config))});`);
    await mkdir(join(root, "portable"));
    await writeFile(
      join(root, "portable/plugin.json"),
      JSON.stringify({ $schema: AGENT_PLUGIN_MANIFEST_SCHEMA, name: "portable" }),
    );
    await writeFile(
      join(root, "portable/mcp.json"),
      JSON.stringify({
        $schema: AGENT_PLUGIN_MCP_SCHEMA,
        mcpServers: Object.fromEntries([
          ["credentialed", { type: "stdio", command: "node" }],
          ["plain", { type: "stdio", command: "node" }],
          ["__proto__", { type: "stdio", command: "node" }],
        ]),
      }),
    );

    const synced = await runProject({ ...options, command: "sync" });
    expect(synced.errors).toEqual([]);
    const servers = readProjectToml(await readFile(join(root, ".codex/config.toml"), "utf8")).mcp_servers as Record<
      string,
      { env_vars?: string[] }
    >;
    expect(servers.credentialed?.env_vars).toEqual(["SERVICE_API_KEY", "SERVICE_USER"]);
    expect(servers.plain).not.toHaveProperty("env_vars");
    expect(Object.hasOwn(servers, "__proto__")).toBe(true);
    expect(servers["__proto__"]?.env_vars).toEqual(["PROTOTYPE_TOKEN"]);
    expect((await runProject({ ...options, command: "verify" })).ok).toBe(true);
  });
  it("applies independent target MCP arguments, cwd, and timeout translations", async () => {
    const { root, options } = await fixture({
      components: {
        mcp: "./config/mcp.json",
        targets: ["codex", "opencode"],
        mcpOverrides: {
          codex: {
            startupTimeoutMs: 60_000,
            servers: { serena: { args: ["start-mcp-server", "--context", "codex", "--project", "${SERENA_PROJECT}"] } },
          },
          opencode: {
            servers: {
              serena: {
                args: ["start-mcp-server", "--context", "ide"],
                cwd: "${PLUGIN_ROOT}/..",
                startupTimeoutMs: 60_000,
              },
            },
          },
        },
      },
    });
    await mkdir(join(root, "config"));
    await writeFile(
      join(root, "config/mcp.json"),
      JSON.stringify({
        $schema: AGENT_PLUGIN_MCP_SCHEMA,
        mcpServers: {
          serena: {
            type: "stdio",
            command: "uvx",
            args: ["start-mcp-server", "--context", "claude-code"],
            cwd: "${PLUGIN_ROOT}",
          },
        },
      }),
    );
    const synced = await runProject({ ...options, command: "sync" });
    expect(synced.errors).toEqual([]);
    expect(
      JSON.parse(await readFile(join(root, ".hooknostic/artifacts/codex/mcp-servers.json"), "utf8")).servers[0],
    ).toMatchObject({ args: ["start-mcp-server", "--context", "codex", "--project", "${SERENA_PROJECT}"] });
    expect(
      JSON.parse(await readFile(join(root, ".hooknostic/artifacts/opencode/mcp-servers.json"), "utf8")).servers[0],
    ).toMatchObject({ args: ["start-mcp-server", "--context", "ide"], cwd: "${PLUGIN_ROOT}/.." });
    const codexServers = readProjectToml(await readFile(join(root, ".codex/config.toml"), "utf8"))
      .mcp_servers as Record<string, { startup_timeout_sec: number; env_vars?: string[] }>;
    expect(codexServers.serena!.startup_timeout_sec).toBe(60);
    expect(codexServers.serena!.env_vars).toEqual(["SERENA_PROJECT"]);
    const componentPath = join(root, ".opencode/plugins/hooknostic-components.js");
    const plugin = await (await import(pathToFileURL(componentPath).href)).default();
    const opencodeConfig: { mcp?: Record<string, { timeout?: number }> } = {};
    plugin.config(opencodeConfig);
    expect(opencodeConfig.mcp?.serena?.timeout).toBe(60_000);
    expect(await readFile(join(root, "config/mcp.json"), "utf8")).toContain("claude-code");
  });
  it.each([
    ["unknown server", { codex: { servers: { missing: { args: [] } } } }, "unknown server"],
    // An inherited member is not a declared server (#200).
    [
      "inherited toString",
      { codex: { servers: { toString: { startupTimeoutMs: 1000 } } } },
      'unknown server "toString"',
    ],
    ["inherited constructor", { codex: { servers: { constructor: { args: [] } } } }, 'unknown server "constructor"'],
    // Kept as an own entry by the schema (#206), then looked up by own key only.
    [
      "undeclared __proto__",
      { codex: { servers: Object.fromEntries([["__proto__", { args: [] }]]) } },
      'unknown server "__proto__"',
    ],
    ["remote argv", { codex: { servers: { remote: { args: [] } } } }, "only on a stdio server"],
    [
      "cwd outside project",
      { codex: { servers: { local: { cwd: "${PLUGIN_ROOT}/.." } } } },
      "unsupported portable command or working-directory semantics",
    ],
    ["unsupported timeout", { claude: { startupTimeoutMs: 1000 } }, "cannot represent project MCP startup timeouts"],
    // A stdio server has no OAuth to turn off.
    [
      "stdio oauth",
      { opencode: { servers: { local: { oauth: false } } } },
      "can disable OAuth only on a remote server",
    ],
    // Only OpenCode has a per-server switch (.capture/mcp-header-auth): no other target drops the setting silently.
    ...["claude", "codex", "copilot", "pi"].map(
      (id) =>
        [
          `oauth switch on ${id}`,
          { [id]: { servers: { remote: { oauth: false } } } },
          `adapter ${JSON.stringify(id)} cannot turn OAuth auto-detection off for a project MCP server`,
        ] as [string, Record<string, unknown>, string],
    ),
  ])("rejects invalid target MCP overrides: %s", async (_name, mcpOverrides, message) => {
    const { root, config, options } = await fixture({ components: { mcp: "./mcp.json", mcpOverrides } });
    // Through JSON.parse, so a `__proto__` name stays an own key.
    await writeFile(options.configPath, `export default JSON.parse(${JSON.stringify(JSON.stringify(config))});`);
    await writeFile(
      join(root, "mcp.json"),
      JSON.stringify({
        $schema: AGENT_PLUGIN_MCP_SCHEMA,
        mcpServers: {
          local: { type: "stdio", command: "node" },
          remote: { type: "streamable-http", url: "https://example.invalid/mcp" },
        },
      }),
    );
    expect((await runProject({ ...options, command: "sync" })).errors.join()).toContain(message);
  });
  // A project says a remote server authenticates with its headers only (#374).
  // The setting reaches OpenCode's module and nothing else: the sibling server
  // and the canonical source keep no trace of it.
  it.each([
    ["OpenCode v1", undefined],
    ["OpenCode v2", opencodeV2Harness.recommendedRange],
  ] as const)("writes oauth: false for the remote server an override names (%s)", async (_family, opencodeRange) => {
    const { root, options } = await fixture({
      entry: undefined,
      components: {
        mcp: "./mcp.json",
        mcpOverrides: { opencode: { servers: { headerOnly: { oauth: false } } } },
      },
      targets: {
        opencode: {
          adapter: "opencode",
          version: opencodeRange ?? registry.opencode!.harness.recommendedRange,
          delivery: "project",
          output: ".hooknostic/artifacts/opencode",
        },
      },
    });
    const source = JSON.stringify({
      $schema: AGENT_PLUGIN_MCP_SCHEMA,
      mcpServers: {
        headerOnly: {
          type: "streamable-http",
          url: "https://example.invalid/mcp",
          headers: { Authorization: "Bearer literal" },
        },
        // The same header and no override: the setting is never read off a declared Authorization.
        unnamed: {
          type: "streamable-http",
          url: "https://example.invalid/oauth",
          headers: { Authorization: "Bearer literal" },
        },
      },
    });
    await writeFile(join(root, "mcp.json"), source);
    // The fixture's registry holds the v1 family alone.
    if (opencodeRange !== undefined) options.registry = defaultAdapterRegistry();
    const synced = await runProject({ ...options, command: "sync" });
    expect(synced.errors).toEqual([]);
    const plugin = (await import(pathToFileURL(join(root, ".opencode/plugins/hooknostic-components.js")).href)).default;
    let servers: Record<string, Record<string, unknown>> = {};
    if (opencodeRange === undefined) {
      const opencodeConfig: { mcp?: Record<string, Record<string, unknown>> } = {};
      (await plugin()).config(opencodeConfig);
      servers = opencodeConfig.mcp!;
    } else {
      await plugin.setup({
        location: { directory: root },
        mcp: {
          transform: async (
            edit: (editor: { get(): undefined; set(name: string, server: Record<string, unknown>): void }) => void,
          ) => edit({ get: () => undefined, set: (name, server) => (servers[name] = server) }),
        },
      });
    }
    expect(servers["headerOnly"]).toMatchObject({ type: "remote", url: "https://example.invalid/mcp", oauth: false });
    expect(servers["unnamed"]).toMatchObject({
      type: "remote",
      url: "https://example.invalid/oauth",
      headers: { Authorization: "Bearer literal" },
    });
    expect(servers["unnamed"]).not.toHaveProperty("oauth");
    expect(await readFile(join(root, "mcp.json"), "utf8")).toBe(source);
    expect((await runProject({ ...options, command: "verify" })).ok).toBe(true);
  });
  // The refusal is HN205 on the target, and not an omission `onUnsupported`
  // can accept: a declared Authorization header does not make the setting a
  // no-op Hooknostic may assume (.capture/mcp-header-auth).
  it("refuses the oauth switch as a fatal HN205 on a target without one, whatever onUnsupported says", async () => {
    const { root, options } = await fixture({
      components: {
        mcp: "./mcp.json",
        onUnsupported: "warn",
        mcpOverrides: { claude: { servers: { remote: { oauth: false } } } },
      },
    });
    await writeFile(
      join(root, "mcp.json"),
      JSON.stringify({
        $schema: AGENT_PLUGIN_MCP_SCHEMA,
        mcpServers: {
          remote: {
            type: "streamable-http",
            url: "https://example.invalid/mcp",
            headers: { Authorization: "Bearer literal" },
          },
        },
      }),
    );
    const synced = await runProject({ ...options, command: "sync" });
    expect(synced.ok).toBe(false);
    expect(synced.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "HN205",
        severity: "error",
        target: "claude",
        message: expect.stringContaining("cannot turn OAuth auto-detection off"),
      }),
    );
  });
  // Assigning to `__proto__` on a plain object is silently ignored, so a
  // target-wide timeout used to be lost for a server of that name (#200).
  it("applies a target-wide startup timeout to a server named __proto__", async () => {
    const { root, options } = await fixture({
      components: {
        mcp: "./mcp.json",
        targets: ["codex", "opencode"],
        mcpOverrides: { codex: { startupTimeoutMs: 60_000 }, opencode: { startupTimeoutMs: 60_000 } },
      },
    });
    await writeFile(
      join(root, "mcp.json"),
      `{"$schema":${JSON.stringify(AGENT_PLUGIN_MCP_SCHEMA)},"mcpServers":{` +
        `"__proto__":{"type":"stdio","command":"node"},"other":{"type":"stdio","command":"node"}}}`,
    );
    const synced = await runProject({ ...options, command: "sync" });
    expect(synced.errors).toEqual([]);
    const codexServers = readProjectToml(await readFile(join(root, ".codex/config.toml"), "utf8"))
      .mcp_servers as Record<string, { startup_timeout_sec?: number }>;
    expect(Object.hasOwn(codexServers, "__proto__")).toBe(true);
    expect(codexServers["__proto__"]?.startup_timeout_sec).toBe(60);
    expect(codexServers["other"]?.startup_timeout_sec).toBe(60);
    const plugin = await (
      await import(pathToFileURL(join(root, ".opencode/plugins/hooknostic-components.js")).href)
    ).default();
    const opencodeConfig: { mcp?: Record<string, { timeout?: number }> } = {};
    plugin.config(opencodeConfig);
    expect(Object.hasOwn(opencodeConfig.mcp!, "__proto__")).toBe(true);
    expect(Object.getOwnPropertyDescriptor(opencodeConfig.mcp, "__proto__")?.value.timeout).toBe(60_000);
    expect(opencodeConfig.mcp?.["other"]?.timeout).toBe(60_000);
  });
  // A server named `__proto__` takes per-server overrides like any other
  // (#206). The config is written through JSON.parse, which keeps the name as
  // an own key, as a computed ["__proto__"] key in an authored config does.
  it.each([
    ["OpenCode v1", undefined],
    ["OpenCode v2", opencodeV2Harness.recommendedRange],
  ] as const)(
    "applies args, cwd and timeout overrides to a server named __proto__ on every adapter (%s)",
    async (_family, opencodeRange) => {
      // Claude and Copilot share .mcp.json, so they take the same override.
      const shared = { args: ["override.mjs", "--shared"], cwd: "./srv" };
      const timed = { args: ["override.mjs", "--timed"], cwd: "./srv", startupTimeoutMs: 45_000 };
      const settings: Record<string, typeof shared> = {
        claude: shared,
        codex: timed,
        copilot: shared,
        opencode: timed,
        pi: shared,
      };
      const targetRegistry = opencodeRange === undefined ? registry : defaultAdapterRegistry();
      const { root, config, options } = await fixture({
        // Components only: bundling the fixture's hook for every target adds
        // nothing here.
        entry: undefined,
        components: {
          mcp: "./mcp.json",
          mcpOverrides: Object.fromEntries(
            Object.entries(settings).map(([id, server]) => [
              id,
              { servers: Object.fromEntries([["__proto__", server]]) },
            ]),
          ),
        },
        targets: Object.fromEntries(
          Object.entries(targetRegistry).map(([name, adapter]) => [
            name,
            {
              adapter: name,
              version:
                name === "opencode"
                  ? (opencodeRange ?? adapter.harness.recommendedRange)
                  : adapter.harness.recommendedRange,
              delivery: "project",
              output: `.hooknostic/artifacts/${name}`,
            },
          ]),
        ),
      });
      options.registry = targetRegistry;
      await writeFile(options.configPath, `export default JSON.parse(${JSON.stringify(JSON.stringify(config))});`);
      await mkdir(join(root, "srv"));
      await writeFile(
        join(root, "mcp.json"),
        `{"$schema":${JSON.stringify(AGENT_PLUGIN_MCP_SCHEMA)},"mcpServers":{` +
          `"__proto__":{"type":"stdio","command":"node","args":["original.mjs"]},` +
          `"other":{"type":"stdio","command":"node","args":["other.mjs"]}}}`,
      );

      const synced = await runProject({ ...options, command: "sync" });
      expect(synced.errors).toEqual([]);
      for (const [id, server] of Object.entries(settings)) {
        const document = JSON.parse(await readFile(join(root, `.hooknostic/artifacts/${id}/mcp-servers.json`), "utf8"));
        const servers = document.servers as { name: string; args?: string[]; cwd?: string }[];
        expect(
          servers.find((entry) => entry.name === "__proto__"),
          id,
        ).toMatchObject({
          args: server.args,
          cwd: server.cwd,
        });
        expect(
          servers.find((entry) => entry.name === "other"),
          id,
        ).toMatchObject({ args: ["other.mjs"] });
      }
      const codexServers = readProjectToml(await readFile(join(root, ".codex/config.toml"), "utf8"))
        .mcp_servers as Record<string, { startup_timeout_sec?: number }>;
      expect(Object.hasOwn(codexServers, "__proto__")).toBe(true);
      expect(codexServers["__proto__"]?.startup_timeout_sec).toBe(45);
      expect(codexServers["other"]).not.toHaveProperty("startup_timeout_sec");

      const plugin = (await import(pathToFileURL(join(root, ".opencode/plugins/hooknostic-components.js")).href))
        .default;
      if (opencodeRange === undefined) {
        const opencodeConfig: { mcp?: Record<string, { timeout?: number }> } = {};
        (await plugin()).config(opencodeConfig);
        expect(Object.hasOwn(opencodeConfig.mcp!, "__proto__")).toBe(true);
        expect(Object.getOwnPropertyDescriptor(opencodeConfig.mcp, "__proto__")?.value.timeout).toBe(45_000);
        expect(opencodeConfig.mcp?.["other"]).not.toHaveProperty("timeout");
      } else {
        const sets: [string, unknown][] = [];
        await plugin.setup({
          location: { directory: root },
          mcp: {
            transform: async (edit: (editor: { get(): undefined; set(name: string, server: unknown): void }) => void) =>
              edit({ get: () => undefined, set: (name, server) => sets.push([name, server]) }),
          },
        });
        expect(sets.map(([name]) => name)).toEqual(["__proto__", "other"]);
        expect(sets[0]![1]).toMatchObject({ timeout: { startup: 45_000 } });
        expect(sets[1]![1]).not.toHaveProperty("timeout");
      }

      const integration = JSON.parse(await readFile(join(root, ".hooknostic/integration.json"), "utf8")) as {
        owned: { path: string; key?: string[] }[];
      };
      expect(integration.owned.filter((entry) => entry.key?.includes("__proto__"))).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ path: ".mcp.json", key: ["mcpServers", "__proto__"] }),
          expect.objectContaining({ path: ".codex/config.toml", key: ["mcp_servers", "__proto__"] }),
        ]),
      );
      expect((await runProject({ ...options, command: "verify" })).ok).toBe(true);
    },
  );
  it("rejects a target-wide startup timeout when the only server is named __proto__", async () => {
    const { root, options } = await fixture({
      components: { mcp: "./mcp.json", mcpOverrides: { claude: { startupTimeoutMs: 1000 } } },
      targets: {
        claude: {
          adapter: "claude",
          version: registry.claude!.harness.recommendedRange,
          delivery: "project",
          output: ".hooknostic/artifacts/claude",
        },
      },
    });
    await writeFile(
      join(root, "mcp.json"),
      `{"$schema":${JSON.stringify(AGENT_PLUGIN_MCP_SCHEMA)},"mcpServers":{"__proto__":{"type":"stdio","command":"node"}}}`,
    );
    expect((await runProject({ ...options, command: "sync" })).errors.join()).toContain(
      'adapter "claude" cannot represent project MCP startup timeouts',
    );
  });
  it("does not read an inherited MCP override for a target named toString", async () => {
    const { root, options } = await fixture({
      components: { mcp: "./mcp.json", onInvalid: "warn", mcpOverrides: { codex: { startupTimeoutMs: 1000 } } },
      targets: {
        codex: {
          adapter: "codex",
          version: registry.codex!.harness.recommendedRange,
          delivery: "project",
          output: ".hooknostic/artifacts/codex",
        },
        toString: {
          adapter: "claude",
          version: registry.claude!.harness.recommendedRange,
          delivery: "project",
          output: ".hooknostic/artifacts/claude",
        },
      },
    });
    await writeFile(join(root, "mcp.json"), "not JSON");
    const built = await buildProject({ ...options, dryRun: true });
    expect(built.ok).toBe(false);
    expect(
      built.report.diagnostics
        .filter((diagnostic) => diagnostic.message.includes("MCP overrides require"))
        .map((diagnostic) => diagnostic.target),
    ).toEqual(["codex"]);
  });
  // Claude Code and GitHub Copilot CLI both read the root .mcp.json, and Copilot
  // reads nothing else beside it, so one entry per server serves both (ADR-0033).
  async function sharedMcpFixture(
    mcpOverrides?: Record<string, unknown>,
    componentTargets?: string[],
    adapters = ["claude", "copilot"],
  ) {
    const targets = Object.fromEntries(
      adapters.map((name) => [
        name,
        {
          adapter: name,
          version: registry[name]!.harness.recommendedRange,
          delivery: "project",
          output: `.hooknostic/artifacts/${name}`,
        },
      ]),
    );
    const { root, options } = await fixture({
      targets,
      components: {
        mcp: "./mcp.json",
        ...(mcpOverrides === undefined ? {} : { mcpOverrides }),
        ...(componentTargets === undefined ? {} : { targets: componentTargets }),
      },
    });
    await writeFile(
      join(root, "mcp.json"),
      JSON.stringify({
        $schema: AGENT_PLUGIN_MCP_SCHEMA,
        mcpServers: {
          local: { type: "stdio", command: "node", args: ["server.mjs"] },
          remote: { type: "streamable-http", url: "https://example.invalid/mcp" },
        },
      }),
    );
    return { root, options };
  }
  it("composes one root .mcp.json entry per server for Claude and Copilot", async () => {
    const { root, options } = await sharedMcpFixture();
    const synced = await runProject({ ...options, command: "sync" });
    expect(synced.errors).toEqual([]);
    const document = JSON.parse(await readFile(join(root, ".mcp.json"), "utf8"));
    expect(Object.keys(document.mcpServers).sort()).toEqual(["local", "remote"]);
    expect(document.mcpServers.local).toEqual({
      command: "node",
      args: ["./.hooknostic/artifacts/claude/mcp-launcher.mjs", "0"],
      cwd: ".",
    });
    await expect(readFile(join(root, ".github/mcp.json"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    // Both targets wrote every server, so neither harness is fenced.
    await expect(readFile(join(root, ".github/copilot/settings.json"), "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(
      JSON.parse(await readFile(join(root, ".claude/settings.json"), "utf8")).disabledMcpjsonServers,
    ).toBeUndefined();
    expect((await runProject({ ...options, command: "verify" })).ok).toBe(true);
  });
  it.each([
    { componentTargets: undefined, adapters: ["claude", "copilot"] },
    { componentTargets: ["claude"], adapters: ["claude", "copilot"] },
    { componentTargets: ["copilot"], adapters: ["claude", "copilot"] },
    { componentTargets: undefined, adapters: ["claude"] },
  ])(
    "refuses to hide existing fallback MCP servers with adapters $adapters and component targets $componentTargets",
    async ({ componentTargets, adapters }) => {
      const { root, options } = await sharedMcpFixture(undefined, componentTargets, adapters);
      await mkdir(join(root, ".github"), { recursive: true });
      const fallback = join(root, ".github/mcp.json");
      const authored = JSON.stringify({
        mcpServers: { authored: { type: "http", url: "https://example.invalid/authored" } },
      });
      await writeFile(fallback, authored);
      for (const command of ["sync", "verify"] as const) {
        const result = await runProject({ ...options, command });
        expect(result.ok).toBe(false);
        expect(result.errors.join()).toMatch(/conflict.*creating \.mcp\.json.*\.github\/mcp\.json/);
        expect(result.errors.join()).toMatch(/migrate/i);
        await expect(readFile(join(root, ".mcp.json"))).rejects.toMatchObject({ code: "ENOENT" });
        await expect(readFile(join(root, ".hooknostic/integration.json"))).rejects.toMatchObject({ code: "ENOENT" });
        expect(await readFile(fallback, "utf8")).toBe(authored);
      }
      // An empty fallback has no servers to hide, so it does not prevent creation.
      await writeFile(fallback, '{"mcpServers":{}}');
      expect((await runProject({ ...options, command: "sync" })).ok).toBe(true);
      // Once the root file exists, sync is not changing discovery precedence.
      await writeFile(fallback, authored);
      expect((await runProject({ ...options, command: "verify" })).ok).toBe(true);
    },
  );
  it.each([
    ["claude", ".github/copilot/settings.json", "disabledMcpServers"],
    ["copilot", ".claude/settings.json", "disabledMcpjsonServers"],
  ])(
    "fences the shared servers from the reader components.targets leaves out: only %s selected",
    async (selected, fenceFile, fenceKey) => {
      const { root, options } = await sharedMcpFixture(undefined, [selected]);
      const synced = await runProject({ ...options, command: "sync" });
      expect(synced.errors).toEqual([]);
      const document = JSON.parse(await readFile(join(root, ".mcp.json"), "utf8"));
      expect(Object.keys(document.mcpServers).sort()).toEqual(["local", "remote"]);
      expect(JSON.parse(await readFile(join(root, fenceFile), "utf8"))[fenceKey]).toEqual(["local", "remote"]);
      expect((await runProject({ ...options, command: "verify" })).ok).toBe(true);
    },
  );
  it("keeps an author's disabled servers beside the fence", async () => {
    const { root, options } = await sharedMcpFixture(undefined, ["claude"]);
    await mkdir(join(root, ".github/copilot"), { recursive: true });
    await writeFile(join(root, ".github/copilot/settings.json"), '{"disabledMcpServers":["authored"]}');
    expect((await runProject({ ...options, command: "sync" })).errors).toEqual([]);
    expect(JSON.parse(await readFile(join(root, ".github/copilot/settings.json"), "utf8")).disabledMcpServers).toEqual([
      "authored",
      "local",
      "remote",
    ]);
    expect((await runProject({ ...options, command: "verify" })).ok).toBe(true);
  });
  it("refuses a server that Claude and Copilot would define differently", async () => {
    const { options } = await sharedMcpFixture({ copilot: { servers: { local: { args: ["copilot.mjs"] } } } });
    expect((await runProject({ ...options, command: "sync" })).errors.join()).toContain(
      "conflicting shared entry: .mcp.json:mcpServers.local",
    );
  });
  it("rejects a direct MCP cwd override whose symlink escapes the project", async () => {
    const codex = registry.codex!;
    const { root, options } = await fixture({
      components: { mcp: "./config/mcp.json", mcpOverrides: { codex: { servers: { sample: { cwd: "./linked" } } } } },
      targets: {
        codex: {
          adapter: "codex",
          version: codex.harness.recommendedRange,
          delivery: "project",
          output: ".hooknostic/artifacts/codex",
        },
      },
    });
    const outside = await mkdtemp(join(tmpdir(), "hooknostic-cwd-outside-"));
    dirs.push(outside);
    await mkdir(join(root, "config"));
    await symlink(outside, join(root, "config/linked"), process.platform === "win32" ? "junction" : "dir");
    await writeFile(
      join(root, "config/mcp.json"),
      JSON.stringify({
        $schema: AGENT_PLUGIN_MCP_SCHEMA,
        mcpServers: { sample: { type: "stdio", command: "node" } },
      }),
    );

    const result = await runProject({ ...options, command: "sync" });
    expect(result.errors.join()).toContain("unsupported portable command or working-directory semantics");
    await expect(readFile(join(root, ".codex/config.toml"))).rejects.toMatchObject({ code: "ENOENT" });
  });
  it("accepts a direct MCP cwd override whose symlink stays inside the project", async () => {
    const codex = registry.codex!;
    const { root, options } = await fixture({
      components: { mcp: "./config/mcp.json", mcpOverrides: { codex: { servers: { sample: { cwd: "./linked" } } } } },
      targets: {
        codex: {
          adapter: "codex",
          version: codex.harness.recommendedRange,
          delivery: "project",
          output: ".hooknostic/artifacts/codex",
        },
      },
    });
    await mkdir(join(root, "config"));
    await mkdir(join(root, "worker"));
    await symlink(join(root, "worker"), join(root, "config/linked"), process.platform === "win32" ? "junction" : "dir");
    await writeFile(
      join(root, "config/mcp.json"),
      JSON.stringify({
        $schema: AGENT_PLUGIN_MCP_SCHEMA,
        mcpServers: { sample: { type: "stdio", command: "node" } },
      }),
    );

    const result = await runProject({ ...options, command: "sync" });
    expect(result.errors).toEqual([]);
    expect(await readFile(join(root, ".codex/config.toml"), "utf8")).toContain("sample");
  });
  it("launches Codex project MCP from nested directories and detects registration drift", async () => {
    const { root, config, options } = await fixture({ components: { mcp: "./sources/mcp.json", targets: ["codex"] } });
    await mkdir(join(root, "sources/worker"), { recursive: true });
    await mkdir(join(root, "nested/deeper"), { recursive: true });
    const program =
      "console.log(JSON.stringify({cwd:process.cwd(),root:process.env.PLUGIN_ROOT,data:process.env.PLUGIN_DATA,ref:process.env.REF,args:process.argv.slice(1)}))";
    await writeFile(
      join(root, "sources/mcp.json"),
      JSON.stringify({
        $schema: AGENT_PLUGIN_MCP_SCHEMA,
        mcpServers: {
          remote: {
            type: "streamable-http",
            url: "http://127.0.0.1:1/mcp",
            headers: { Authorization: "${UNCHANGED}" },
          },
          probe: {
            type: "stdio",
            command: "node",
            args: ["-e", program, "${PLUGIN_ROOT}/support.txt"],
            env: { REF: "${UNCHANGED}" },
            cwd: "./worker",
          },
        },
      }),
    );
    const synced = await runProject({ ...options, command: "sync" });
    expect(synced.errors).toEqual([]);
    const path = join(root, ".codex/config.toml");
    const before = await readFile(path, "utf8");
    const servers = readProjectToml(before).mcp_servers as Record<
      string,
      { args: string[]; env_http_headers: Record<string, string> }
    >;
    expect(servers.remote!.env_http_headers.Authorization).toBe("UNCHANGED");
    const execution = spawnSync(process.execPath, servers.probe!.args, {
      cwd: join(root, "nested/deeper"),
      env: { ...process.env, UNCHANGED: "runtime-reference" },
      encoding: "utf8",
      timeout: 10000,
    });
    expect(execution.status, execution.stderr).toBe(0);
    expect(JSON.parse(execution.stdout)).toEqual({
      cwd: join(root, "sources/worker"),
      root: join(root, "sources"),
      data: join(root, ".hooknostic/data"),
      ref: "runtime-reference",
      args: [join(root, "sources") + "/support.txt"],
    });
    const git = (args: string[]) => {
      const result = spawnSync("git", args, { cwd: root, encoding: "utf8", timeout: 10000 });
      expect(result.status, result.stderr).toBe(0);
    };
    git(["init"]);
    git(["config", "core.autocrlf", "true"]);
    git(["add", "."]);
    git([
      "-c",
      "user.name=Synthetic",
      "-c",
      "user.email=synthetic@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-m",
      "Synthetic project MCP fixture",
    ]);
    const linked = join(root, "linked-worktree");
    git(["worktree", "add", "--detach", linked, "HEAD"]);
    await mkdir(join(linked, "nested/deeper"), { recursive: true });
    await mkdir(join(linked, "sources/worker"), { recursive: true });
    const linkedRun = spawnSync(process.execPath, servers.probe!.args, {
      cwd: join(linked, "nested/deeper"),
      env: { ...process.env, UNCHANGED: "runtime-reference" },
      encoding: "utf8",
      timeout: 10000,
    });
    expect(linkedRun.status, linkedRun.stderr).toBe(0);
    expect(JSON.parse(linkedRun.stdout).root).toBe(join(linked, "sources"));
    git(["worktree", "remove", "--force", linked]);
    expect((await runProject({ ...options, command: "verify" })).ok).toBe(true);
    await writeFile(path, before.replace("127.0.0.1:1", "127.0.0.1:2"));
    expect((await runProject({ ...options, command: "verify" })).errors.join()).toContain("modified");
    await writeFile(path, before);
    delete config.targets.codex;
    await writeFile(options.configPath, `export default ${JSON.stringify({ ...config, components: undefined })};`);
    expect((await runProject({ ...options, command: "sync" })).errors).toEqual([]);
    expect(readProjectToml(await readFile(path, "utf8")).mcp_servers).toBeUndefined();
  });
  it("warns HN107 only for Codex hooks synchronized into a linked worktree, naming the root checkout", async () => {
    const { root, options } = await fixture();
    const git = (cwd: string, args: string[]) => {
      const result = spawnSync("git", args, { cwd, encoding: "utf8", timeout: 10000 });
      expect(result.status, result.stderr).toBe(0);
    };
    git(root, ["init", "--quiet"]);
    git(root, ["add", "hooks.ts", "hooknostic.config.ts"]);
    git(root, [
      "-c",
      "user.name=Synthetic",
      "-c",
      "user.email=synthetic@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--quiet",
      "-m",
      "Synthetic linked worktree fixture",
    ]);
    const rootHooks = await runProject({ ...options, command: "sync" });
    expect(rootHooks.errors).toEqual([]);
    expect(rootHooks.diagnostics.filter((d) => d.code === "HN107")).toEqual([]);

    // The live layout: a worktree nested inside the root checkout.
    const linked = join(root, ".claude", "worktrees", "linked");
    git(root, ["worktree", "add", "--detach", "--quiet", linked, "HEAD"]);
    const linkedOptions = { ...options, configPath: join(linked, "hooknostic.config.ts") };
    const rootCheckout = await realpath(root);
    for (const command of ["sync", "verify"] as const) {
      const result = await runProject({ ...linkedOptions, command });
      expect(result.errors, command).toEqual([]);
      expect(result.ok, command).toBe(true);
      const warnings = result.diagnostics.filter((d) => d.code === "HN107");
      expect(warnings, command).toHaveLength(1);
      expect(warnings[0]).toMatchObject({ severity: "warn", target: "codex" });
      expect(warnings[0]!.message).toContain(`root checkout ${rootCheckout}`);
      expect(warnings[0]!.message).toContain(`runs the root checkout's ${join(rootCheckout, ".codex", "hooks.json")}`);
    }
    // Still written: the artifact is useful once it reaches the root checkout.
    expect(await readFile(join(linked, ".codex/hooks.json"), "utf8")).toContain("PreToolUse");
    git(root, ["worktree", "remove", "--force", linked]);
  });
  it("removes a configured project target without disturbing the others", async () => {
    const { root, config, options } = await fixture();
    expect((await runProject({ ...options, command: "sync" })).ok).toBe(true);
    delete config.targets.opencode;
    await writeFile(options.configPath, `export default ${JSON.stringify(config)};`);
    expect((await runProject({ ...options, command: "sync" })).ok).toBe(true);
    await expect(readFile(join(root, ".opencode/plugins/hooknostic.js"))).rejects.toMatchObject({ code: "ENOENT" });
    expect((await runProject({ ...options, command: "verify" })).ok).toBe(true);
    expect(await readFile(join(root, ".codex/hooks.json"), "utf8")).toContain("PreToolUse");
  });
  it("removes the final project target from an empty desired target set", async () => {
    const codex = registry.codex!;
    const { root, config, options } = await fixture({
      targets: {
        codex: {
          adapter: "codex",
          version: codex.harness.recommendedRange,
          delivery: "project",
          output: ".hooknostic/artifacts/codex",
        },
      },
    });
    expect((await runProject({ ...options, command: "sync" })).ok).toBe(true);
    expect(await readFile(join(root, ".codex/hooks.json"), "utf8")).toContain("PreToolUse");

    await writeFile(options.configPath, `export default ${JSON.stringify({ ...config, targets: {} })};`);
    const removed = await runProject({ ...options, command: "sync" });

    expect(removed.errors).toEqual([]);
    expect(removed.ok).toBe(true);
    expect(JSON.parse(await readFile(join(root, ".codex/hooks.json"), "utf8")).hooks.PreToolUse).toEqual([]);
    await expect(
      readFile(join(root, ".hooknostic/artifacts/codex/.codex/hooknostic/hooknostic.mjs")),
    ).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(root, ".hooknostic/.gitignore"), "utf8")).toContain("/data/");
    expect(await readFile(join(root, ".hooknostic/integration.json"), "utf8")).not.toContain(".codex/hooks.json");
    expect((await runProject({ ...options, command: "verify" })).ok).toBe(true);
  });
  it("rejects mutated native timeout values and runtimes during verification", async () => {
    const { root, options } = await fixture();
    expect((await runProject({ ...options, command: "sync" })).ok).toBe(true);
    const path = join(root, ".codex/hooks.json");
    const before = await readFile(path, "utf8");
    await writeFile(path, before.replace('"timeout": 9', '"timeout": 1'));
    expect((await runProject({ ...options, command: "verify" })).errors.join()).toContain("modified");
    await writeFile(path, before);
    await writeFile(join(root, ".hooknostic/artifacts/codex/.codex/hooknostic/hooknostic.mjs"), "tampered");
    expect((await runProject({ ...options, command: "verify" })).errors.join()).toContain("modified");
  });
  it("reports every explicitly degraded project MCP omission", async () => {
    const { root, config, options } = await fixture({ components: { mcp: "./mcp.json" } });
    await writeFile(
      join(root, "mcp.json"),
      JSON.stringify({
        $schema: AGENT_PLUGIN_MCP_SCHEMA,
        mcpServers: { sample: { type: "sse", url: "http://127.0.0.1:1/sse" } },
      }),
    );
    expect((await runProject({ ...options, command: "sync" })).errors.join()).toContain("SSE");
    await writeFile(
      options.configPath,
      `export default ${JSON.stringify({ ...config, components: { mcp: "./mcp.json", onUnsupported: "warn" } })};`,
    );
    const result = await runProject({ ...options, command: "sync" });
    expect(result.errors).toEqual([]);
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({ target: "codex", component: "agent-plugin.mcp.sse", severity: "warn" }),
    );
    expect(await readFile(join(root, ".opencode/plugins/hooknostic-components.js"), "utf8")).toContain(
      "127.0.0.1:1/sse",
    );
  });
  it("keeps later project target verdicts independent after an earlier target fails", async () => {
    const codex = registry.codex!;
    const opencode = registry.opencode!;
    const { root, options } = await fixture({
      components: { mcp: "./mcp.json" },
      targets: {
        codex: {
          adapter: "codex",
          version: codex.harness.recommendedRange,
          delivery: "project",
          output: ".hooknostic/artifacts/codex",
        },
        opencode: {
          adapter: "opencode",
          version: opencode.harness.recommendedRange,
          delivery: "project",
          output: ".hooknostic/artifacts/opencode",
        },
      },
    });
    await writeFile(
      join(root, "mcp.json"),
      JSON.stringify({
        $schema: AGENT_PLUGIN_MCP_SCHEMA,
        mcpServers: { sample: { type: "sse", url: "http://127.0.0.1:1/sse" } },
      }),
    );

    const result = await buildProject({ ...options, dryRun: true });

    expect(result.ok).toBe(false);
    expect(result.report.targets.codex?.status).toBe("failed");
    expect(result.report.targets.opencode?.status).toBe("success");
    expect(result.report.targets.opencode?.project?.components["agent-plugin.mcp.sse"]).toEqual({
      support: "exact",
      discovered: 1,
      emitted: 1,
      skipped: 0,
    });
    await expect(
      readFile(join(root, ".hooknostic/artifacts/opencode/.opencode/plugins/hooknostic-components.js")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });
  it("resolves a nested configuration relative to its declared project root", async () => {
    const { root, config, options } = await fixture();
    await mkdir(join(root, "configuration"));
    const configPath = join(root, "configuration/config.ts");
    await writeFile(
      configPath,
      `export default ${JSON.stringify({ ...config, project: { root: ".." }, entry: "../hooks.ts", targets: Object.fromEntries(Object.entries(config.targets).map(([id, target]) => [id, { ...target, output: "../" + target.output }])) })};`,
    );
    const result = await runProject({ ...options, configPath, command: "sync" });
    expect(result.errors).toEqual([]);
    expect(await readFile(join(root, ".hooknostic/integration.json"), "utf8")).toContain("configuration/config.ts");
  });
  it("build generates artifacts without changing project discovery files", async () => {
    const { root, options } = await fixture();
    expect((await buildProject(options)).ok).toBe(true);
    await expect(readFile(join(root, ".codex/hooks.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });
});

describe("project command failures (#199)", { timeout: PROJECT_CYCLES_TIMEOUT_MS }, () => {
  const revoked = () => {
    const revocable = Proxy.revocable({}, {});
    revocable.revoke();
    return revocable.proxy;
  };
  it.each([
    ["a null-prototype object", () => Object.create(null)],
    ["a revoked Proxy", revoked],
  ])("reports %s thrown inside the command as an error instead of rejecting", async (_, make) => {
    const { options } = await fixture();
    // An in-process caller's registry, whose claude adapter throws when read.
    const throwing = Object.defineProperty({ ...registry }, "claude", {
      get() {
        throw make();
      },
    });
    for (const command of ["sync", "verify"] as const) {
      const result = await runProject({ ...options, registry: throwing, command });
      expect(result.errors).toEqual(["uninspectable thrown value"]);
      expect(result.ok).toBe(false);
    }
  });

  it("lists the moved-schema hint of a config that fails to load, and keeps its error a message (#247, #260)", async () => {
    const { options } = await fixture();
    await writeFile(
      options.configPath,
      `import { targetConfigSchema } from "@hooknostic/sdk";\nconsole.log(targetConfigSchema);\nexport default {};\n`,
    );
    for (const command of ["sync", "verify", "recover"] as const) {
      const result = await runProject({ ...options, command });
      expect(result.ok).toBe(false);
      expect(result.diagnostics).toContainEqual(
        expect.objectContaining({
          code: "HN501",
          severity: "error",
          remediation: expect.stringContaining('import { targetConfigSchema } from "@hooknostic/sdk/schemas" instead.'),
        }),
      );
      expect(result.errors).toEqual([expect.stringMatching(/^failed to load config /)]);
      expect(result.errors[0]).not.toContain("@hooknostic/sdk/schemas");
    }
  });
});
