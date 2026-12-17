import { realpathSync, symlinkSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import semver from "semver";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";

import {
  AGENT_PLUGIN_MANIFEST_SCHEMA,
  AGENT_PLUGIN_MCP_SCHEMA,
  loadProjectComponents,
  SKILL_INVOCATION_POLICY,
} from "@hooknostic/agent-plugin";

import { claudeHarness } from "../../adapter-claude/src/harness.js";
import {
  claudePackageSkillPolicyValidation,
  claudeProjectSkillPolicyValidation,
} from "../../adapter-claude/src/skill-policy.js";
import {
  codexPackageSkillPolicyValidation,
  codexProjectSkillPolicyValidation,
} from "../../adapter-codex/src/skill-policy.js";
import { COPILOT_SKILL_POLICY_VALIDATION } from "../../adapter-copilot/src/skill-policy.js";
import { opencodeHarness } from "../../adapter-opencode/src/harness.js";
import {
  opencodePackageSkillPolicyValidation,
  opencodeProjectSkillPolicyValidation,
} from "../../adapter-opencode/src/skill-policy.js";
import {
  opencodeV2PackageSkillPolicyValidation,
  opencodeV2ProjectSkillPolicyValidation,
} from "../../adapter-opencode/src/v2/skill-policy.js";
import { piPackageSkillPolicyValidation, piProjectSkillPolicyValidation } from "../../adapter-pi/src/skill-policy.js";
import { defaultAdapterRegistry } from "../../cli/src/registry.js";
import { buildProject } from "./build.js";
import { runProject } from "./project.js";
import { planProjectSkillPolicies } from "./skill-policy.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
const registry = defaultAdapterRegistry();
const evaluate = { alias: { "@hooknostic/sdk": fileURLToPath(new URL("../../sdk/src/index.ts", import.meta.url)) } };
const body = "\r\nKeep this body. 👋\r\n  exact whitespace\r\n";
const manifest = (declaration = true, native = "") =>
  `---\r\nname: review\r\ndescription: Review code\r\n${declaration ? 'metadata:\r\n  hooknostic/allow-implicit-invocation: "false"\r\n' : ""}${native}---\r\n${body}`;
const versions = {
  project: {
    claude: claudeProjectSkillPolicyValidation.version,
    codex: codexProjectSkillPolicyValidation.version,
    copilot: COPILOT_SKILL_POLICY_VALIDATION.version,
    oc1: opencodeProjectSkillPolicyValidation.version,
    oc2: opencodeV2ProjectSkillPolicyValidation.version,
    pi: piProjectSkillPolicyValidation.version,
  },
  package: {
    claude: claudePackageSkillPolicyValidation.version,
    codex: codexPackageSkillPolicyValidation.version,
    copilot: COPILOT_SKILL_POLICY_VALIDATION.version,
    oc1: opencodePackageSkillPolicyValidation.version,
    oc2: opencodeV2PackageSkillPolicyValidation.version,
    pi: piPackageSkillPolicyValidation.version,
  },
};
/**
 * A supported Claude Code build from before its skill-invocation policy record:
 * the earliest one, where Hooknostic's exec-form entries start to run (the
 * profile's 2.1.139 record). A version below it fails the build with HN203.
 */
const claudeBeforePolicy = semver.minVersion(claudeHarness.recommendedRange)!.version;
async function fixture(
  delivery: "project" | "package",
  ids: (keyof typeof versions.project)[],
  options: {
    source?: string;
    version?: string;
    components?: Record<string, unknown>;
    compatibility?: Record<string, unknown>;
    hooks?: boolean;
  } = {},
) {
  const root = await mkdtemp(join(tmpdir(), "hkn-policy-build-"));
  roots.push(root);
  const source = options.source ?? "skills";
  await mkdir(join(root, source, "review/agents"), { recursive: true });
  await writeFile(join(root, source, "review/SKILL.md"), manifest());
  await writeFile(
    join(root, source, "review/agents/openai.yaml"),
    "interface:\n  display_name: Keep me\npolicy:\n  allow_implicit_invocation: true\n  vendor: keep\n",
  );
  if (delivery === "package")
    await writeFile(
      join(root, "plugin.json"),
      JSON.stringify({ $schema: AGENT_PLUGIN_MANIFEST_SCHEMA, name: "policy-probe" }),
    );
  const config = {
    ...(options.hooks ? { entry: "./hooks.ts" } : {}),
    ...(delivery === "project" ? { project: { root: "." } } : {}),
    components: { ...(delivery === "project" ? { skills: ["./" + source] } : { root: "." }), ...options.components },
    targets: Object.fromEntries(
      ids.map((id) => [
        id,
        {
          adapter: id.startsWith("oc") ? "opencode" : id,
          version: options.version ?? versions[delivery][id],
          delivery,
          output: delivery === "project" ? `.hooknostic/artifacts/${id}` : `dist/${id}`,
        },
      ]),
    ),
    ...(options.compatibility === undefined ? {} : { compatibility: options.compatibility }),
  };
  const configPath = join(root, "hooknostic.config.ts");
  if (options.hooks)
    await writeFile(
      join(root, "hooks.ts"),
      'import { definePlugin, hook } from "@hooknostic/sdk"; export default definePlugin({ name: "shared-reader-probe", hooks: [hook("tool.before", { id: "probe", async run() {} })] });',
    );
  const save = async () => writeFile(configPath, `export default ${JSON.stringify(config)};`);
  await save();
  return { root, config, save, options: { configPath, registry, evaluate } };
}
/** This checkout's root: an SDK path the fixtures name (`evaluate`) lies in it. */
const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
/**
 * `text` with each of `roots` (`[path, label]`) replaced by its label, in
 * either slash direction, and without regard to case on Windows, where paths
 * ignore it; the longest root first, so one inside another keeps its own label.
 */
function withRootsNamed(text: string, roots: readonly (readonly [string, string])[], platform = process.platform) {
  const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  let named = text;
  for (const [path, label] of [...roots].sort((a, b) => b[0].length - a[0].length)) {
    const bare = path.replace(/[\\/]+$/, "");
    if (bare === "") continue;
    // Any separator where the root has one.
    const pattern = bare
      .split(/[\\/]+/)
      .map(escape)
      .join("[\\\\/]+");
    named = named.replace(new RegExp(pattern, platform === "win32" ? "gi" : "g"), label);
  }
  return named;
}
/**
 * Why a project command was not ok: the command, its drift and the paths that
 * changed (relative to the project), its errors, and each diagnostic's code,
 * severity and message, with the fixture's root and this checkout's root, in
 * errors and messages, replaced by `<fixture>` and `<repo>`. Those texts are
 * otherwise as the command gave them, which may quote any other path an
 * underlying error names.
 */
function notOkReport(
  command: string,
  result: Pick<Awaited<ReturnType<typeof runProject>>, "drift" | "changes" | "errors" | "diagnostics">,
  fixtureRoot: string,
  platform = process.platform,
) {
  // Each as given and at its real location (macOS's temp folder is behind /var).
  const real = (path: string) => {
    try {
      return realpathSync.native(path);
    } catch {
      return path;
    }
  };
  const roots = [
    [fixtureRoot, "<fixture>"],
    [real(fixtureRoot), "<fixture>"],
    [REPO_ROOT, "<repo>"],
    [real(REPO_ROOT), "<repo>"],
  ] as const;
  const name = (text: string) => withRootsNamed(text, roots, platform);
  const why = {
    command,
    drift: result.drift,
    changes: result.changes,
    errors: result.errors.map(name),
    diagnostics: result.diagnostics.map(({ code, severity, message }) => ({ code, severity, message: name(message) })),
  };
  return `${command} was not ok: ${JSON.stringify(why, null, 2)}`;
}
/** Runs a project command and expects it ok; when it is not, the failure says why (notOkReport). */
async function expectProjectOk(options: Parameters<typeof runProject>[0]) {
  const result = await runProject(options);
  expect(result.ok, notOkReport(options.command, result, dirname(options.configPath))).toBe(true);
  return result;
}
const fm = (text: string) => parse(text.split("---")[1]!);
const counts = (discovered: number, emitted: number) => ({ discovered, emitted, skipped: discovered - emitted });

type PermissionAction = "allow" | "ask" | "deny";
type NativePermissions = Record<string, PermissionAction | Record<string, PermissionAction>>;
// Constructed model of the probed native fromConfig/evaluate/wildcard cases:
// .capture/skill-invocation documents its provenance and live controls.
function skillPermission(permission: NativePermissions, name: string): PermissionAction {
  const matches = (value: string, pattern: string) => {
    const expression = pattern
      .split("*")
      .map((part) =>
        part
          .split("?")
          .map((text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
          .join("."),
      )
      .join(".*")
      .replace(/ \.\*$/, "( .*)?");
    return new RegExp(`^${expression}$`, process.platform === "win32" ? "i" : "").test(value);
  };
  const rules = Object.entries(permission).flatMap(([tool, value]) =>
    typeof value === "string"
      ? [{ tool, pattern: "*", action: value }]
      : Object.entries(value).map(([pattern, action]) => ({ tool, pattern, action })),
  );
  return rules.reverse().find((rule) => matches("skill", rule.tool) && matches(name, rule.pattern))?.action ?? "ask";
}

describe("a project command's not-ok report", () => {
  // Synthetic roots: no real path of any account.
  const roots = [
    ["C:\\work\\checkout", "<repo>"],
    ["C:\\Temp\\hkn-policy-build-x", "<fixture>"],
  ] as const;

  it("names a root in either slash direction, and any case under Windows rules", () => {
    const text =
      'Could not resolve "c:/WORK/checkout/packages/sdk/src/index.ts" from C:\\Temp\\hkn-policy-build-x\\hooks.ts';
    expect(withRootsNamed(text, roots, "win32")).toBe(
      'Could not resolve "<repo>/packages/sdk/src/index.ts" from <fixture>\\hooks.ts',
    );
  });

  it("names a root only as spelled under POSIX rules", () => {
    const posixRoots = [
      ["/work/checkout", "<repo>"],
      ["/tmp/hkn-policy-build-x", "<fixture>"],
    ] as const;
    expect(withRootsNamed("/work/checkout/packages/sdk/src/index.ts and /Work/Checkout/x", posixRoots, "linux")).toBe(
      "<repo>/packages/sdk/src/index.ts and /Work/Checkout/x",
    );
  });

  it("names the checkout's SDK path an error quotes, in errors and diagnostic messages", () => {
    // The SDK path the fixtures hand the bundler (`evaluate`), in both slash directions.
    const sdk = evaluate.alias["@hooknostic/sdk"];
    const fixtureRoot = join(tmpdir(), "hkn-policy-build-synthetic");
    const report = notOkReport(
      "verify",
      {
        drift: false,
        changes: [],
        errors: [`Could not resolve "${sdk}" from ${join(fixtureRoot, "hooks.ts")}`],
        diagnostics: [
          { code: "HN110", severity: "error", message: `cannot load ${sdk.replaceAll("\\", "/")}` },
        ] as Awaited<ReturnType<typeof runProject>>["diagnostics"],
      },
      fixtureRoot,
    );
    expect(report).toContain("<repo>");
    expect(report).toContain("<fixture>");
    // Checked without printing them: neither root may appear, in any spelling.
    const fold = (text: string) => text.replaceAll("\\\\", "/").replaceAll("\\", "/").toLowerCase();
    expect(fold(report).includes(fold(REPO_ROOT.replace(/[\\/]+$/, ""))), "the checkout's root").toBe(false);
    expect(fold(report).includes(fold(fixtureRoot)), "the fixture's root").toBe(false);
  });
});

describe("skill invocation policy builds", () => {
  it("gates shared Codex copies for the excluded Pi discovery reader and removes the gate with the policy", async () => {
    const f = await fixture("project", ["codex", "pi"], { components: { targets: ["codex"] }, hooks: true });
    const synced = await runProject({ ...f.options, command: "sync" });
    expect(synced.ok, JSON.stringify(synced)).toBe(true);
    const path = join(f.root, ".agents/skills/review/SKILL.md");
    expect(fm(await readFile(path, "utf8"))["disable-model-invocation"]).toBe(true);
    expect(
      parse(await readFile(join(f.root, ".agents/skills/review/agents/openai.yaml"), "utf8")).policy
        .allow_implicit_invocation,
    ).toBe(false);
    await expect(readFile(join(f.root, ".pi/skills/review/SKILL.md"))).rejects.toMatchObject({ code: "ENOENT" });
    await writeFile(join(f.root, "skills/review/SKILL.md"), manifest(false));
    await expectProjectOk({ ...f.options, command: "sync" });
    expect(fm(await readFile(path, "utf8"))["disable-model-invocation"]).toBeUndefined();
    await expectProjectOk({ ...f.options, command: "verify" });
  });

  it("projects Pi's skill directory and invocation policy together", async () => {
    const f = await fixture("project", ["pi"]);
    await writeFile(join(f.root, "skills/review/SKILL.md"), manifest() + "Run ${SKILL_DIR}/script.mjs\n");
    const synced = await runProject({ ...f.options, command: "sync" });
    expect(synced.ok, JSON.stringify(synced.diagnostics)).toBe(true);
    const text = await readFile(join(f.root, ".pi/skills/review/SKILL.md"), "utf8");
    expect(fm(text)["disable-model-invocation"]).toBe(true);
    expect(text).toContain("Run ./script.mjs");
    await expectProjectOk({ ...f.options, command: "verify" });
  });
  it("applies Copilot's native gate to a project skill", async () => {
    const f = await fixture("project", ["copilot"]);
    const synced = await runProject({ ...f.options, command: "sync" });
    expect(synced.ok, JSON.stringify(synced.diagnostics)).toBe(true);
    const text = await readFile(join(f.root, ".agents/skills/review/SKILL.md"), "utf8");
    expect(fm(text)["disable-model-invocation"]).toBe(true);
    expect(text.endsWith(body)).toBe(true);
    const verified = await runProject({ ...f.options, command: "verify" });
    expect(verified.ok, JSON.stringify(verified.diagnostics)).toBe(true);
  });
  it("enforces numeric project skill policies after wildcard permissions", async () => {
    const f = await fixture("project", ["oc1"]);
    await rename(join(f.root, "skills/review"), join(f.root, "skills/123"));
    for (const allowed of [false, true]) {
      await writeFile(
        join(f.root, "skills/123/SKILL.md"),
        manifest()
          .replace("name: review", 'name: "123"')
          .replace('"false"', JSON.stringify(String(allowed))),
      );
      const built = await buildProject({ ...f.options, dryRun: true });
      expect(built.ok, JSON.stringify(built.report.diagnostics)).toBe(true);
      const artifact = built.plan![0]!.integration!.files.find(
        (file) => file.path === ".opencode/plugins/hooknostic-components.js",
      )!;
      const path = join(f.root, `numeric-${allowed}.mjs`);
      await writeFile(path, artifact.contents);
      const plugin = await (await import(pathToFileURL(path).href)).default();
      const config = { permission: { "*": allowed ? "deny" : "allow" } as NativePermissions };
      plugin.config(config);
      expect(skillPermission(config.permission, "123")).toBe(allowed ? "allow" : "deny");
      expect(skillPermission(config.permission, "1234")).toBe(allowed ? "deny" : "allow");
    }
  });

  it.each(["project", "package"] as const)("preserves unrelated numeric %s skill permissions", async (delivery) => {
    const f = await fixture(delivery, ["oc1"]);
    const built = await buildProject({ ...f.options, dryRun: true });
    expect(built.ok, JSON.stringify(built.report.diagnostics)).toBe(true);
    const path = delivery === "package" ? "hooknostic-agent-plugin.js" : ".opencode/plugins/hooknostic-components.js";
    const plan = built.plan![0]!;
    const artifact = [...plan.artifacts, ...(plan.integration?.files ?? [])].find((file) => file.path === path)!;
    const file = join(f.root, "numeric-control.mjs");
    await writeFile(file, artifact.contents);
    const plugin = await (await import(pathToFileURL(file).href)).default();
    const config = { permission: { "*": "deny", skill: { "123": "allow" } } as NativePermissions };
    plugin.config(config);
    expect(skillPermission(config.permission, "123")).toBe("allow");
    expect(skillPermission(config.permission, "1234")).toBe("deny");
  });

  it.each([".claude/skills", ".opencode/skills", ".opencode/skill"])(
    "refuses omission over an unowned alternate native copy in %s",
    async (destination) => {
      const f = await fixture("project", ["oc1"], {
        version: opencodeHarness.recommendedRange,
        components: { onUnsupported: "warn" },
      });
      const path = join(f.root, destination, "review/SKILL.md");
      await mkdir(join(f.root, destination, "review"), { recursive: true });
      await writeFile(path, manifest());
      const result = await runProject({ ...f.options, command: "sync" });
      expect(result.ok).toBe(false);
      expect(result.errors.join(" ")).toContain("cannot omit an unowned native skill");
      expect(await readFile(path, "utf8")).toBe(manifest());
    },
  );

  it.each(["project", "package"] as const)(
    "makes generated %s skill permissions win over existing wildcard rules",
    async (delivery) => {
      const f = await fixture(delivery, ["oc1"]);
      const skill = delivery === "package" ? "policy-probe-review" : "review";
      for (const allowed of [false, true]) {
        // Policy metadata is string-valued, including its allow control.
        await writeFile(
          join(f.root, "skills/review/SKILL.md"),
          manifest().replace('"false"', JSON.stringify(String(allowed))),
        );
        const built = await buildProject({ ...f.options, dryRun: true });
        expect(built.ok, JSON.stringify(built.report.diagnostics)).toBe(true);
        const path =
          delivery === "package" ? "hooknostic-agent-plugin.js" : ".opencode/plugins/hooknostic-components.js";
        const plan = built.plan!.find((target) => target.target === "oc1")!;
        const artifact = [...plan.artifacts, ...(plan.integration?.files ?? [])].find((file) => file.path === path)!;
        const file = join(f.root, `${allowed ? "allow" : "deny"}.mjs`);
        await writeFile(file, artifact.contents);
        const plugin = await (await import(pathToFileURL(file).href)).default();
        const wildcard = allowed ? "deny" : "allow";
        for (const permission of [
          { skill: { [skill]: "ask", "*": wildcard, untouched: "ask" }, edit: "deny" },
          { skill: { [skill]: "ask", untouched: "ask" }, "*": wildcard, edit: "deny" },
          { skill: "ask", "*": wildcard, edit: "deny" },
          { skill: "ask", "skill *": wildcard, edit: "deny" },
          { "*": wildcard, skill: { "*": "ask", untouched: "allow" }, edit: "deny" },
          { skill: { untouched: "allow", "*": "ask" }, "*": { untouched: "deny", "*": wildcard }, edit: "deny" },
          {
            skill: { "*": "ask", untouched: "allow" },
            "sk?l*": { untouched: "deny", "*": wildcard },
            "edit*": "allow",
            edit: "deny",
          },
        ] satisfies NativePermissions[]) {
          const original = structuredClone(permission);
          const config = { permission };
          plugin.config(config);
          expect(skillPermission(config.permission, skill)).toBe(allowed ? "allow" : "deny");
          expect(config.permission.edit).toBe("deny");
          for (const name of ["untouched", "unlisted"])
            expect(skillPermission(config.permission, name)).toBe(skillPermission(original, name));
          expect(permission).toEqual(original);
        }
      }
    },
    60_000,
  );

  it("limits an authored-only excluded reader to the skills it discovers", async () => {
    const f = await fixture("project", ["claude", "codex"], {
      components: {
        targets: ["claude"],
        skills: ["./skills", "./.codex/skills"],
        accept: ["codex:skill-policy-in-place"],
      },
      hooks: true,
    });
    await mkdir(join(f.root, ".codex/skills/native"), { recursive: true });
    await writeFile(join(f.root, ".codex/skills/native/SKILL.md"), manifest().replace("name: review", "name: native"));
    // Exercise an unavailable invocation gate without changing ordinary skill support.
    const codex = registry.codex!;
    const customRegistry = {
      ...registry,
      codex: {
        ...codex,
        projectComponentProfiles: codex.projectComponentProfiles!.map((profile) => ({
          ...profile,
          components: {
            ...profile.components,
            [SKILL_INVOCATION_POLICY]: {
              ...profile.components[SKILL_INVOCATION_POLICY]!,
              level: "unsupported" as const,
            },
          },
        })),
      },
    };
    const built = await buildProject({ ...f.options, registry: customRegistry, dryRun: true });
    expect(built.ok, JSON.stringify(built.report.diagnostics)).toBe(true);
    expect(built.report.targets.codex!.project!.components["agent-plugin.skills"]).toMatchObject(counts(1, 1));
    expect(built.report.targets.codex!.project!.components[SKILL_INVOCATION_POLICY]).toMatchObject({
      support: "unsupported",
      ...counts(1, 0),
    });
    expect(built.report.targets.codex!.project!.degradations?.map((degradation) => degradation.name)).toEqual([
      "native",
    ]);
  }, 60_000);

  it("retains ordinary skill support checks for adapters without discovery metadata", async () => {
    const f = await fixture("project", ["claude"], { components: { onUnsupported: "warn" } });
    await writeFile(join(f.root, "skills/review/SKILL.md"), manifest(false));
    const { skillInvocationPolicy: _policy, ...adapter } = registry.claude!;
    const customRegistry = { ...registry, claude: adapter };
    const built = await buildProject({ ...f.options, registry: customRegistry, dryRun: true });
    expect(built.ok, JSON.stringify(built.report.diagnostics)).toBe(true);
    expect(built.report.targets.claude!.project!.components["agent-plugin.skills"]).toMatchObject(counts(1, 1));
    customRegistry.claude = {
      ...adapter,
      projectComponentProfiles: adapter.projectComponentProfiles!.map((profile) => ({
        ...profile,
        components: {
          ...profile.components,
          "agent-plugin.skills": { level: "unsupported", rationale: "Synthetic unsupported component" },
        },
      })),
    };
    const unavailable = await buildProject({ ...f.options, registry: customRegistry, dryRun: true });
    expect(unavailable.ok, JSON.stringify(unavailable.report.diagnostics)).toBe(true);
    expect(unavailable.report.targets.claude!.project!.components["agent-plugin.skills"]).toMatchObject(counts(1, 0));
    expect(
      unavailable
        .plan!.flatMap((target) => target.integration?.files ?? [])
        .some((file) => file.path.endsWith("SKILL.md")),
    ).toBe(false);
  }, 60_000);

  it.each([".agents/skills", ".codex/skills"])(
    "validates accepted authored text for an excluded reader of %s",
    async (source) => {
      const f = await fixture("project", ["claude", "codex"], {
        source,
        components: { targets: ["claude"], accept: ["codex:skill-policy-in-place"] },
        hooks: true,
      });
      await writeFile(
        join(f.root, source, "review/SKILL.md"),
        manifest().replace(body, "${CLAUDE_SKILL_DIR}/reference.md\n"),
      );
      const built = await buildProject({ ...f.options, dryRun: true });
      expect(built.ok).toBe(false);
      expect(built.report.diagnostics).toContainEqual(
        expect.objectContaining({
          target: "codex",
          code: "HN101",
          severity: "error",
          degradation: "codex:skill-reference-unexpanded",
        }),
      );
    },
    60_000,
  );

  it.each(["error", "warn", "accepted"] as const)(
    "handles alternate-reader %s across every discoverable copy",
    async (behavior) => {
      const f = await fixture("project", ["claude", "codex", "oc1"], {
        components: {
          targets: ["claude", "codex"],
          onUnsupported: behavior === "warn" ? "warn" : "error",
          ...(behavior === "accepted" ? { accept: ["opencode:skill-implicit-invocation-unenforced"] } : {}),
        },
        hooks: true,
      });
      f.config.targets.oc1!.version = opencodeProjectSkillPolicyValidation.version.replace(/\.\d+$/, ".0");
      await f.save();
      const built = await buildProject({ ...f.options, dryRun: true });
      expect(built.ok, JSON.stringify(built.report.diagnostics)).toBe(behavior !== "error");
      for (const id of ["claude", "codex", "oc1"]) {
        expect(built.report.targets[id]!.project!.components["agent-plugin.skills"]).toMatchObject(
          counts(1, behavior === "accepted" ? 1 : 0),
        );
        if (behavior !== "accepted")
          expect(built.report.targets[id]!.project!.omissions).toContainEqual(
            expect.objectContaining({ name: "review" }),
          );
      }
      if (behavior === "error") return;
      await expectProjectOk({ ...f.options, command: "sync" });
      for (const destination of [".claude/skills", ".agents/skills"]) {
        const path = join(f.root, destination, "review/SKILL.md");
        if (behavior === "warn") await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
        else expect(fm(await readFile(path, "utf8")).metadata["opencode/autoinvoke"]).toBeUndefined();
      }
      if (behavior === "accepted") {
        expect(built.report.targets.oc1!.project!.components[SKILL_INVOCATION_POLICY]).toMatchObject({
          support: "unsupported",
          ...counts(1, 0),
        });
        expect(built.report.diagnostics).toContainEqual(
          expect.objectContaining({
            code: "HN101",
            severity: "info",
            degradation: "opencode:skill-implicit-invocation-unenforced",
          }),
        );
        await expect(readFile(join(f.root, ".opencode/plugins/hooknostic-components.js"))).rejects.toMatchObject({
          code: "ENOENT",
        });
      }
    },
    60_000,
  );

  it("keeps omissions confined to copies the unsupported reader discovers", async () => {
    const f = await fixture("project", ["claude"]);
    const loaded = await loadProjectComponents({ skills: [join(f.root, "skills")] });
    const plans = planProjectSkillPolicies(
      loaded.source,
      f.root,
      [
        { id: "writer-a", adapter: "a", destination: ".a/skills", support: { level: "exact" } },
        { id: "writer-b", adapter: "b", destination: ".b/skills", support: { level: "unsupported" } },
        {
          id: "reader",
          adapter: "r",
          destination: ".b/skills",
          discoveryDirectories: [".a/skills"],
          support: { level: "exact" },
          componentsSelected: false,
        },
      ],
      { onUnsupported: "warn" },
    );
    expect(plans.get("writer-a")!.source.skills.map((skill) => skill.name)).toEqual(["review"]);
    expect(plans.get("writer-b")!.source.skills).toEqual([]);
    expect(plans.get("reader")!.source.skills).toEqual([]);
    expect(plans.get("reader")!.observed.map((copy) => copy.destination)).toEqual([".a/skills"]);
    expect(plans.get("writer-a")!.selection.omissions).toEqual([]);
  });

  it("reports a preserved authored source for an excluded reader without emitting another copy", async () => {
    const f = await fixture("project", ["claude", "codex"], {
      source: ".codex/skills",
      components: { targets: ["claude"], onUnsupported: "warn" },
      hooks: true,
    });
    const path = join(f.root, ".codex/skills/review/SKILL.md");
    const original = await readFile(path);
    const failed = await buildProject({ ...f.options, dryRun: true });
    expect(failed.ok).toBe(false);
    expect(failed.report.diagnostics).toContainEqual(
      expect.objectContaining({ target: "codex", severity: "error", message: expect.stringContaining("move it") }),
    );
    Object.assign(f.config.components, { accept: ["codex:skill-policy-in-place"] });
    await f.save();
    const accepted = await buildProject({ ...f.options, dryRun: true });
    expect(accepted.ok, JSON.stringify(accepted.report.diagnostics)).toBe(true);
    expect(accepted.report.targets.codex!.project!.components["agent-plugin.skills"]).toMatchObject(counts(1, 1));
    expect(accepted.report.targets.codex!.project!.components[SKILL_INVOCATION_POLICY]).toMatchObject(counts(1, 0));
    await expectProjectOk({ ...f.options, command: "sync" });
    expect(await readFile(path)).toEqual(original);
    await expect(readFile(join(f.root, ".agents/skills/review/SKILL.md"))).rejects.toMatchObject({ code: "ENOENT" });
  }, 60_000);

  it("validates alternate copies after the writer rewrites skill text", async () => {
    const f = await fixture("project", ["claude", "oc2"], { components: { targets: ["claude"] }, hooks: true });
    await writeFile(
      join(f.root, "skills/review/SKILL.md"),
      manifest().replace(body, "Read ${SKILL_DIR}/reference.md\n"),
    );
    const failed = await buildProject({ ...f.options, dryRun: true });
    expect(failed.ok).toBe(false);
    expect(failed.report.diagnostics).toContainEqual(
      expect.objectContaining({
        target: "oc2",
        code: "HN101",
        severity: "error",
        degradation: "opencode:skill-reference-unexpanded",
      }),
    );
    Object.assign(f.config.components, { accept: ["opencode:skill-reference-unexpanded"] });
    await f.save();
    const accepted = await buildProject({ ...f.options, dryRun: true });
    expect(accepted.ok, JSON.stringify(accepted.report.diagnostics)).toBe(true);
    expect(accepted.report.targets.oc2!.project!.degradations).toContainEqual(
      expect.objectContaining({
        path: ".claude/skills/review/SKILL.md",
        reason: expect.stringContaining("CLAUDE_SKILL_DIR"),
      }),
    );
  }, 60_000);

  it.each(["oc1", "oc2"] as const)(
    "gates Claude copies for the excluded %s alternate discovery reader",
    async (id) => {
      const f = await fixture("project", ["claude", id], {
        components: { targets: ["claude"], mcp: "./mcp.json" },
        hooks: true,
      });
      await writeFile(
        join(f.root, "mcp.json"),
        JSON.stringify({
          $schema: AGENT_PLUGIN_MCP_SCHEMA,
          mcpServers: { selectedOnly: { type: "stdio", command: "node", args: ["-e", "process.exit(0)"] } },
        }),
      );
      const built = await buildProject({ ...f.options, dryRun: true });
      expect(built.ok, JSON.stringify(built.report.diagnostics)).toBe(true);
      expect(built.report.targets[id]!.project!.components[SKILL_INVOCATION_POLICY]).toMatchObject(counts(1, 1));
      expect(built.report.targets[id]!.project!.components["agent-plugin.mcp.stdio"]).toBeUndefined();
      await expectProjectOk({ ...f.options, command: "sync" });
      const native = fm(await readFile(join(f.root, ".claude/skills/review/SKILL.md"), "utf8"));
      expect(native["disable-model-invocation"]).toBe(true);
      if (id === "oc2") expect(native.metadata["opencode/autoinvoke"]).toBe("false");
      else {
        // The copied matcher travels with OpenCode's MIT notice (ADR-0050).
        const source = await readFile(join(f.root, ".opencode/plugins/hooknostic-components.js"), "utf8");
        expect(source).toContain("* Copyright (c) 2025 opencode");
        expect(source).toContain("* The above copyright notice and this permission notice shall be included in all");
        const module = await import(pathToFileURL(join(f.root, ".opencode/plugins/hooknostic-components.js")).href);
        const config = { permission: { skill: { review: "ask" } }, mcp: { untouched: true } };
        (await module.default()).config(config);
        expect(config.permission.skill.review).toBe("deny");
        expect(config.mcp).toEqual({ untouched: true });
      }
      await expect(readFile(join(f.root, ".agents/skills/review/SKILL.md"))).rejects.toMatchObject({ code: "ENOENT" });
    },
    60_000,
  );

  it("does not resurrect rejected packaged skills through Claude overlays", async () => {
    const f = await fixture("package", ["claude"], { components: { onInvalid: "warn" } });
    await writeFile(join(f.root, "skills/review/SKILL.md"), manifest(true, "disable-model-invocation: false\r\n"));
    await mkdir(join(f.root, "com.anthropic.claude-code/skills/review"), { recursive: true });
    await writeFile(join(f.root, "com.anthropic.claude-code/skills/review/SKILL.md"), manifest(false));
    const built = await buildProject(f.options);
    expect(built.ok, JSON.stringify(built.report.diagnostics)).toBe(true);
    await expect(readFile(join(f.root, "dist/claude/skills/review/SKILL.md"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(built.report.diagnostics).toContainEqual(expect.objectContaining({ code: "HN503", severity: "warn" }));
    expect(built.report.targets.claude!.projection!.components["agent-plugin.client-extension.files"]).toMatchObject(
      counts(1, 0),
    );
  }, 60_000);

  it.each([
    ["codex", ".codex/skills"],
    ["oc1", ".claude/skills"],
    ["oc1", ".opencode/skills"],
    ["oc1", ".opencode/skill"],
    ["oc2", ".claude/skills"],
    ["oc2", ".opencode/skills"],
    ["oc2", ".opencode/skill"],
    ["oc1", ".opencode/skills/team"],
    ["oc2", ".opencode/skills/team"],
  ] as const)(
    "refuses policy copies from %s alternate native source %s",
    async (id, source) => {
      const f = await fixture("project", [id], { source, components: { onUnsupported: "warn" } });
      const original = await readFile(join(f.root, source, "review/SKILL.md"));
      const built = await buildProject(f.options);
      expect(built.ok).toBe(false);
      expect(built.report.diagnostics).toContainEqual(
        expect.objectContaining({ severity: "error", message: expect.stringContaining("move it") }),
      );
      expect(built.report.targets[id]!.project!.omissions).toEqual([]);
      expect((await runProject({ ...f.options, command: "sync" })).ok).toBe(false);
      expect(await readFile(join(f.root, source, "review/SKILL.md"))).toEqual(original);
      Object.assign(f.config.components, {
        accept: [`${id === "codex" ? "codex" : "opencode"}:skill-policy-in-place`],
      });
      await f.save();
      const accepted = await buildProject(f.options);
      expect(accepted.ok, JSON.stringify(accepted.report.diagnostics)).toBe(true);
      expect(accepted.report.targets[id]!.project!.components[SKILL_INVOCATION_POLICY]).toMatchObject(counts(1, 0));
    },
    60_000,
  );

  it("refuses policy copies from an ancestor primary source", async () => {
    const f = await fixture("project", ["codex"], { source: ".agents/skills" });
    const loaded = await loadProjectComponents({ skills: [join(f.root, ".agents/skills")] });
    const plan = planProjectSkillPolicies(
      loaded.source,
      join(f.root, "project"),
      [{ id: "test", adapter: "test", destination: ".agents/skills", support: { level: "exact" } }],
      { onUnsupported: "warn" },
    ).get("test")!;
    expect(plan.selection.issues).toContainEqual(
      expect.objectContaining({ severity: "error", message: expect.stringContaining("move it") }),
    );
    expect(plan.selection.omissions).toEqual([]);
    expect(plan.selection.applied.size).toBe(0);
  });

  it.each(["skills/review", "Skills/review", "skills/Review", "Skills/Review"])(
    "reports a policy-omitted Claude overlay in %s as a discovered, skipped extension",
    async (directory) => {
      expect(semver.lt(claudeBeforePolicy, claudePackageSkillPolicyValidation.version)).toBe(true);
      const f = await fixture("package", ["claude"], {
        version: claudeBeforePolicy,
        components: { onUnsupported: "warn" },
      });
      const overlay = join(f.root, "com.anthropic.claude-code", directory);
      await mkdir(join(overlay, "references"), { recursive: true });
      await writeFile(join(overlay, "SKILL.md"), manifest(false));
      await writeFile(join(overlay, "references/review.md"), "Omitted skill reference\n");
      const sibling = `${directory}-notes/reference.md`;
      await mkdir(join(f.root, "com.anthropic.claude-code", `${directory}-notes`), { recursive: true });
      await writeFile(join(f.root, "com.anthropic.claude-code", sibling), "Keep this sibling\n");
      const built = await buildProject(f.options);
      expect(built.ok, JSON.stringify(built.report.diagnostics)).toBe(true);
      expect(built.report.targets.claude!.projection!.components["agent-plugin.client-extension.files"]).toMatchObject(
        counts(3, 1),
      );
      await expect(readFile(join(f.root, "dist/claude", directory, "SKILL.md"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      await expect(readFile(join(f.root, "dist/claude", directory, "references/review.md"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      expect(await readFile(join(f.root, "dist/claude", sibling), "utf8")).toBe("Keep this sibling\n");
    },
    60_000,
  );

  it.each(["disable-model-invocation: true\r\n", "name: wrong\r\n", "description: ''\r\n"])(
    "keeps malformed reserved policy fatal with another invalid field: %s",
    async (native) => {
      const f = await fixture("package", ["claude"], { components: { onInvalid: "warn" } });
      const text =
        native.startsWith("name:") || native.startsWith("description:")
          ? manifest().replace(native.startsWith("name:") ? "name: review\r\n" : "description: Review code\r\n", native)
          : manifest(true, native);
      await writeFile(join(f.root, "skills/review/SKILL.md"), text.replace('"false"', "false"));
      const built = await buildProject(f.options);
      expect(built.ok).toBe(false);
      expect(built.report.diagnostics).toContainEqual(expect.objectContaining({ code: "HN503", severity: "error" }));
    },
    60_000,
  );

  it.each(["oc1", "oc2"] as const)(
    "enforces policy for the excluded %s shared reader without delivering its MCP",
    async (id) => {
      const f = await fixture("project", ["codex", id], {
        components: { targets: ["codex"], mcp: "./mcp.json" },
        hooks: true,
      });
      await writeFile(
        join(f.root, "mcp.json"),
        JSON.stringify({
          $schema: AGENT_PLUGIN_MCP_SCHEMA,
          mcpServers: { selectedOnly: { type: "stdio", command: "node", args: ["-e", "process.exit(0)"] } },
        }),
      );
      const built = await buildProject({ ...f.options, dryRun: true });
      expect(built.ok, JSON.stringify(built.report.diagnostics)).toBe(true);
      expect(built.report.targets[id]!.project!.components[SKILL_INVOCATION_POLICY]).toMatchObject(counts(1, 1));
      expect(built.report.targets[id]!.project!.components["agent-plugin.mcp.stdio"]).toBeUndefined();
      const synced = await runProject({ ...f.options, command: "sync" });
      expect(synced.ok, JSON.stringify(synced)).toBe(true);
      if (id === "oc2")
        expect(
          fm(await readFile(join(f.root, ".agents/skills/review/SKILL.md"), "utf8")).metadata["opencode/autoinvoke"],
        ).toBe("false");
      else {
        const module = await import(pathToFileURL(join(f.root, ".opencode/plugins/hooknostic-components.js")).href);
        const config = { mcp: { unrelated: { keep: true } }, permission: { skill: { review: "ask" } } };
        (await module.default()).config(config);
        expect(config.permission.skill.review).toBe("deny");
        expect(config.mcp).toEqual({ unrelated: { keep: true } });
      }
      await writeFile(join(f.root, "skills/review/SKILL.md"), manifest(false));
      const restored = await runProject({ ...f.options, command: "sync" });
      expect(restored.ok, JSON.stringify(restored)).toBe(true);
      if (id === "oc1")
        await expect(readFile(join(f.root, ".opencode/plugins/hooknostic-components.js"))).rejects.toMatchObject({
          code: "ENOENT",
        });
      else expect(fm(await readFile(join(f.root, ".agents/skills/review/SKILL.md"), "utf8")).metadata).toBeUndefined();
    },
    60_000,
  );

  it("omits shared skills and reports excluded readers whose gate is unavailable", async () => {
    const f = await fixture("project", ["codex", "oc1"], {
      components: { targets: ["codex"], onUnsupported: "warn" },
      hooks: true,
    });
    f.config.targets.oc1!.version = opencodeProjectSkillPolicyValidation.version.replace(/\.\d+$/, ".0");
    await f.save();
    const built = await buildProject({ ...f.options, dryRun: true });
    expect(built.ok, JSON.stringify(built.report.diagnostics)).toBe(true);
    for (const id of ["codex", "oc1"]) {
      expect(built.report.targets[id]!.project!.components["agent-plugin.skills"]).toMatchObject(counts(1, 0));
      expect(built.report.targets[id]!.project!.omissions).toContainEqual(expect.objectContaining({ name: "review" }));
    }
    const synced = await runProject({ ...f.options, command: "sync" });
    expect(synced.ok, JSON.stringify(synced)).toBe(true);
    await expect(readFile(join(f.root, ".agents/skills/review/SKILL.md"))).rejects.toMatchObject({ code: "ENOENT" });
  }, 60_000);

  it("preserves ordinary skills across the existing broad version ranges", async () => {
    const f = await fixture("project", ["claude", "codex", "oc1"]);
    for (const id of ["claude", "codex"] as const)
      f.config.targets[id]!.version = registry[id]!.harness.recommendedRange;
    f.config.targets.oc1!.version = opencodeHarness.recommendedRange;
    await f.save();
    await writeFile(join(f.root, "skills/review/SKILL.md"), manifest(false));
    const built = await buildProject(f.options);
    expect(built.ok, JSON.stringify(built.report.diagnostics)).toBe(true);
    for (const target of Object.values(built.report.targets)) {
      expect(target.project!.components["agent-plugin.skills"]).toMatchObject(counts(1, 1));
      expect(target.project!.components[SKILL_INVOCATION_POLICY]).toBeUndefined();
    }
  }, 60_000);
  it("composes shared native files and restores authored settings when the declaration is removed", async () => {
    const f = await fixture("project", ["claude", "codex", "oc2"]);
    const source = join(f.root, "skills/review/SKILL.md");
    const authored = manifest(true, "disable-model-invocation: false\r\nuser-invocable: false\r\n");
    await writeFile(source, authored);
    const built = await buildProject(f.options);
    expect(built.ok, JSON.stringify(built.report.diagnostics)).toBe(true);
    for (const target of Object.values(built.report.targets))
      expect(target.project!.components[SKILL_INVOCATION_POLICY]).toMatchObject(counts(1, 1));
    const synced = await runProject({ ...f.options, command: "sync" });
    expect(synced.ok, JSON.stringify(synced)).toBe(true);
    const claude = await readFile(join(f.root, ".claude/skills/review/SKILL.md"), "utf8");
    const shared = await readFile(join(f.root, ".agents/skills/review/SKILL.md"), "utf8");
    expect(fm(claude)).toMatchObject({ "disable-model-invocation": true, "user-invocable": false });
    expect(fm(shared)).toMatchObject({
      metadata: { "opencode/autoinvoke": "false" },
      "disable-model-invocation": false,
    });
    expect(claude.endsWith(body)).toBe(true);
    expect(shared.endsWith(body)).toBe(true);
    const sidecar = join(f.root, ".agents/skills/review/agents/openai.yaml");
    expect(parse(await readFile(sidecar, "utf8"))).toEqual({
      interface: { display_name: "Keep me" },
      policy: { allow_implicit_invocation: false, vendor: "keep" },
    });
    expect(await readFile(source, "utf8")).toBe(authored);
    await writeFile(sidecar, "policy:\n  allow_implicit_invocation: true\n");
    expect((await runProject({ ...f.options, command: "verify" })).ok).toBe(false);
    expect((await runProject({ ...f.options, command: "sync" })).ok).toBe(false);
    // Restore the owned bytes before changing the declaration; drift is never overwritten.
    await writeFile(
      sidecar,
      "interface:\n  display_name: Keep me\npolicy:\n  allow_implicit_invocation: false\n  vendor: keep\n",
    );
    await writeFile(source, manifest(false, "disable-model-invocation: false\r\nuser-invocable: false\r\n"));
    const restored = await runProject({ ...f.options, command: "sync" });
    expect(restored.ok, JSON.stringify(restored)).toBe(true);
    expect(fm(await readFile(join(f.root, ".claude/skills/review/SKILL.md"), "utf8"))["disable-model-invocation"]).toBe(
      false,
    );
    expect(fm(await readFile(join(f.root, ".agents/skills/review/SKILL.md"), "utf8")).metadata).toBeUndefined();
    expect(parse(await readFile(sidecar, "utf8")).policy.allow_implicit_invocation).toBe(true);
  }, 60_000);

  it.each(["claude", "codex", "copilot", "oc1", "oc2", "pi"] as const)(
    "projects packaged %s policy after native overlays",
    async (id) => {
      const f = await fixture("package", [id]);
      if (id === "claude") {
        await mkdir(join(f.root, "com.anthropic.claude-code/skills/review"), { recursive: true });
        await writeFile(
          join(f.root, "com.anthropic.claude-code/skills/review/SKILL.md"),
          manifest(false, "disable-model-invocation: false\r\nuser-invocable: false\r\n"),
        );
      }
      const built = await buildProject(f.options);
      expect(built.ok, JSON.stringify(built.report.diagnostics)).toBe(true);
      expect(built.report.targets[id]!.projection!.components[SKILL_INVOCATION_POLICY]).toMatchObject(counts(1, 1));
      const prefix = id.startsWith("oc") || id === "pi" ? "package/" : "";
      const text = await readFile(join(f.root, `dist/${id}/${prefix}skills/review/SKILL.md`), "utf8");
      expect(text.endsWith(body)).toBe(true);
      if (id === "claude")
        expect(fm(text)).toMatchObject({ "disable-model-invocation": true, "user-invocable": false });
      if (id === "pi") expect(fm(text)["disable-model-invocation"]).toBe(true);
      if (id === "copilot") expect(fm(text)["disable-model-invocation"]).toBe(true);
      if (id === "codex")
        expect(
          parse(await readFile(join(f.root, `dist/${id}/skills/review/agents/openai.yaml`), "utf8")),
        ).toMatchObject({
          interface: { display_name: "Keep me" },
          policy: { allow_implicit_invocation: false, vendor: "keep" },
        });
      if (id === "oc1") {
        const file = join(f.root, "dist/oc1/hooknostic-agent-plugin.js");
        const plugin = (await import(pathToFileURL(file).href)).default;
        const config = { permission: { skill: "ask", edit: "deny" } };
        (await plugin()).config(config);
        expect(config.permission).toEqual({ skill: { "*": "ask", "policy-probe-review": "deny" }, edit: "deny" });
      }
      if (id === "oc2") {
        expect(fm(text).metadata["opencode/autoinvoke"]).toBe("false");
        const registered: unknown[] = [];
        const plugin = (await import(pathToFileURL(join(f.root, "dist/oc2/hooknostic-agent-plugin.js")).href)).default;
        await plugin.setup({
          skill: {
            transform: (callback: (editor: { add: (value: unknown) => void }) => void) =>
              callback({ add: (value) => registered.push(value) }),
          },
        });
        expect(registered).toContainEqual(expect.objectContaining({ id: "policy-probe/review", autoinvoke: false }));
      }
    },
    60_000,
  );

  it.each(["error", "warn", "accepted"])(
    "separates unsupported failure, omission and %s emission",
    async (behavior) => {
      const unsupportedVersion = opencodeProjectSkillPolicyValidation.version.replace(/\.\d+$/, ".0");
      const f = await fixture("project", ["oc1"], {
        version: unsupportedVersion,
        components: {
          onUnsupported: behavior === "warn" ? "warn" : "error",
          onDegraded: "warn",
          ...(behavior === "accepted" ? { accept: ["opencode:skill-implicit-invocation-unenforced"] } : {}),
        },
        compatibility: { minimum: "exact", onBelowMinimum: "error" },
      });
      const built = await buildProject(f.options);
      expect(built.ok, JSON.stringify(built.report.diagnostics)).toBe(behavior !== "error");
      const report = built.report.targets.oc1!.project!;
      expect(report.components[SKILL_INVOCATION_POLICY]).toMatchObject({ support: "unsupported", ...counts(1, 0) });
      expect(report.components["agent-plugin.skills"]).toMatchObject(counts(1, behavior === "accepted" ? 1 : 0));
      if (behavior === "accepted") {
        expect(built.report.diagnostics).toContainEqual(
          expect.objectContaining({
            code: "HN101",
            severity: "info",
            degradation: "opencode:skill-implicit-invocation-unenforced",
          }),
        );
        expect(report.degradations).toContainEqual(
          expect.objectContaining({ id: "opencode:skill-implicit-invocation-unenforced", name: "review" }),
        );
        expect(report.omissions).toEqual([]);
      } else
        expect(built.report.diagnostics).toContainEqual(
          expect.objectContaining({ code: "HN205", severity: behavior, component: SKILL_INVOCATION_POLICY }),
        );
    },
    60_000,
  );

  it.each(["warn", "accepted"])(
    "reports packaged %s policy separately from skill delivery",
    async (behavior) => {
      const f = await fixture("package", ["codex"], {
        version: codexPackageSkillPolicyValidation.version.replace(/\.\d+$/, ".0"),
        components: {
          onUnsupported: behavior === "warn" ? "warn" : "error",
          ...(behavior === "accepted" ? { accept: ["codex:skill-implicit-invocation-unenforced"] } : {}),
        },
        compatibility: { minimum: "exact", onBelowMinimum: "error" },
      });
      const built = await buildProject(f.options);
      expect(built.ok, JSON.stringify(built.report.diagnostics)).toBe(true);
      const report = built.report.targets.codex!.projection!;
      expect(report.components[SKILL_INVOCATION_POLICY]).toMatchObject({ support: "unsupported", ...counts(1, 0) });
      expect(report.components["agent-plugin.skills"]).toMatchObject(counts(1, behavior === "accepted" ? 1 : 0));
      const path = join(f.root, "dist/codex/skills/review/SKILL.md");
      if (behavior === "warn") {
        await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
        expect(built.report.diagnostics).toContainEqual(
          expect.objectContaining({ code: "HN205", severity: "warn", component: SKILL_INVOCATION_POLICY }),
        );
      } else {
        expect(await readFile(path, "utf8")).toBe(manifest());
        expect(built.report.diagnostics).toContainEqual(
          expect.objectContaining({
            code: "HN101",
            severity: "info",
            degradation: "codex:skill-implicit-invocation-unenforced",
          }),
        );
        expect(report.omissions).toEqual([]);
      }
    },
    60_000,
  );

  it("keeps invalid input and unrelated shortfalls fatal under policy acceptance", async () => {
    const f = await fixture("project", ["oc1"], {
      version: opencodeProjectSkillPolicyValidation.version.replace(/\.\d+$/, ".0"),
      components: {
        onInvalid: "warn",
        onUnsupported: "warn",
        accept: ["opencode:skill-implicit-invocation-unenforced"],
      },
    });
    await writeFile(join(f.root, "skills/review/SKILL.md"), manifest().replace('"false"', '"invalid"'));
    const invalid = await buildProject(f.options);
    expect(invalid.ok).toBe(false);
    expect(invalid.report.diagnostics).toContainEqual(expect.objectContaining({ code: "HN503", severity: "error" }));
    await writeFile(join(f.root, "skills/review/SKILL.md"), manifest().replace(body, "${PLUGIN_DATA}\n"));
    const unrelated = await buildProject(f.options);
    expect(unrelated.ok).toBe(false);
    expect(unrelated.report.diagnostics).toContainEqual(
      expect.objectContaining({ code: "HN101", severity: "error", degradation: "opencode:skill-reference-unexpanded" }),
    );
  }, 60_000);

  it("projects true over an authored native gate without changing its source", async () => {
    const f = await fixture("project", ["claude", "codex", "oc2"]);
    const source = join(f.root, "skills/review/SKILL.md");
    const authored = manifest(true, "disable-model-invocation: true\r\n").replace('"false"', '"true"');
    await writeFile(source, authored);
    const synced = await runProject({ ...f.options, command: "sync" });
    expect(synced.ok, JSON.stringify(synced)).toBe(true);
    expect(fm(await readFile(join(f.root, ".claude/skills/review/SKILL.md"), "utf8"))["disable-model-invocation"]).toBe(
      false,
    );
    expect(
      fm(await readFile(join(f.root, ".agents/skills/review/SKILL.md"), "utf8")).metadata["opencode/autoinvoke"],
    ).toBe("true");
    expect(
      parse(await readFile(join(f.root, ".agents/skills/review/agents/openai.yaml"), "utf8")).policy
        .allow_implicit_invocation,
    ).toBe(true);
    expect(await readFile(source, "utf8")).toBe(authored);
  }, 60_000);

  it("propagates an unaccepted omission to every configured reader of the shared directory", async () => {
    const f = await fixture("project", ["codex", "oc1"], { components: { onUnsupported: "warn" } });
    f.config.targets.oc1!.version = opencodeProjectSkillPolicyValidation.version.replace(/\.\d+$/, ".0");
    await f.save();
    const built = await buildProject(f.options);
    expect(built.ok, JSON.stringify(built.report.diagnostics)).toBe(true);
    for (const id of ["codex", "oc1"]) {
      expect(built.report.targets[id]!.project!.components["agent-plugin.skills"]).toMatchObject(counts(1, 0));
      expect(built.report.targets[id]!.project!.omissions).toContainEqual(
        expect.objectContaining({ name: "review", component: SKILL_INVOCATION_POLICY }),
      );
    }
    await expectProjectOk({ ...f.options, command: "sync" });
    await expect(readFile(join(f.root, ".agents/skills/review/SKILL.md"))).rejects.toMatchObject({ code: "ENOENT" });
  }, 60_000);

  it("leaves an in-place source untouched and requires its own named acceptance", async () => {
    const f = await fixture("project", ["codex"], { source: ".agents/skills", components: { onUnsupported: "warn" } });
    const path = join(f.root, ".agents/skills/review/SKILL.md");
    const original = await readFile(path);
    const failed = await runProject({ ...f.options, command: "sync" });
    expect(failed.ok).toBe(false);
    expect(failed.diagnostics).toContainEqual(
      expect.objectContaining({ code: "HN205", severity: "error", message: expect.stringContaining("move it") }),
    );
    expect(await readFile(path)).toEqual(original);
    Object.assign(f.config.components, { accept: ["codex:skill-policy-in-place"] });
    await f.save();
    const accepted = await runProject({ ...f.options, command: "sync" });
    expect(accepted.ok, JSON.stringify(accepted)).toBe(true);
    expect(accepted.diagnostics).toContainEqual(
      expect.objectContaining({ code: "HN101", severity: "info", degradation: "codex:skill-policy-in-place" }),
    );
    expect(await readFile(path)).toEqual(original);
  }, 60_000);

  it("refuses to claim omission or accepted replacement over an unowned native copy", async () => {
    const f = await fixture("project", ["oc1"], {
      version: opencodeProjectSkillPolicyValidation.version.replace(/\.\d+$/, ".0"),
      components: { onUnsupported: "warn" },
    });
    const path = join(f.root, ".agents/skills/review/SKILL.md");
    await mkdir(join(f.root, ".agents/skills/review"), { recursive: true });
    await writeFile(path, "Unowned native skill\n");
    const omitted = await runProject({ ...f.options, command: "sync" });
    expect(omitted.ok).toBe(false);
    expect(omitted.errors.join(" ")).toContain("cannot omit an unowned native skill");
    Object.assign(f.config.components, { accept: ["opencode:skill-implicit-invocation-unenforced"] });
    await f.save();
    const accepted = await runProject({ ...f.options, command: "sync" });
    expect(accepted.ok).toBe(false);
    expect(accepted.errors.join(" ")).toContain("unowned or modified generated file");
    expect(await readFile(path, "utf8")).toBe("Unowned native skill\n");
  }, 60_000);
});

describe("skill policy discovery aliases", () => {
  it("recognizes a skill reached through a junction under a discovery directory", async () => {
    const root = await mkdtemp(join(tmpdir(), "hooknostic-skill-link-"));
    roots.push(root);
    await mkdir(join(root, "shared", "review"), { recursive: true });
    await mkdir(join(root, ".github", "skills"), { recursive: true });
    symlinkSync(join(root, "shared", "review"), join(root, ".github", "skills", "review"), "junction");
    const contents = new TextEncoder().encode(
      '---\nname: review\ndescription: Linked skill\nmetadata:\n  hooknostic/allow-implicit-invocation: "false"\n---\n',
    );
    const source = {
      origin: "direct" as const,
      skills: [
        {
          name: "review",
          source: join(root, "shared", "review"),
          files: [{ path: "SKILL.md", contents, mode: 0o644 as const }],
          policy: { allowImplicitInvocation: false },
        },
      ],
    };
    const plan = planProjectSkillPolicies(
      source,
      root,
      [
        {
          id: "copilot",
          adapter: "copilot",
          destination: ".agents/skills",
          discoveryDirectories: [".github/skills"],
          support: { level: "exact" },
        },
      ],
      { onUnsupported: "warn" },
    ).get("copilot")!;
    expect(plan.selection.omissions).toEqual([]);
    expect(plan.selection.issues).toContainEqual(
      expect.objectContaining({
        component: "agent-plugin.skills.invocation-policy",
        message: expect.stringContaining("discovered in place"),
      }),
    );
  });
});
