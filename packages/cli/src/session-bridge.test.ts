import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { claudeAdapter } from "@hooknostic/adapter-claude";
import { codexAdapter } from "@hooknostic/adapter-codex";
import { copilotAdapter } from "@hooknostic/adapter-copilot";
import { buildProject } from "@hooknostic/core";
import { hooknosticConfigSchema } from "@hooknostic/sdk/schemas";

const cli = fileURLToPath(new URL("../bin/hooknostic.mjs", import.meta.url));
const registry = { claude: claudeAdapter(), codex: codexAdapter(), copilot: copilotAdapter() };
const start = registry.codex.sessionBridge!.events.SessionStart!;
const stop = registry.codex.sessionBridge!.events.Stop!;
const versions = start.validatedOn.map((record) => record.version);
const companion = start.nativeCompanion!;
const together = companion.validatedOn.map((record) => record.version).join(" || ");
const editor = { adapter: "codex", version: versions.join(" || "), delivery: "package", output: "native" };
const translated = { ...editor, hookBridge: {} };
const claude = {
  ...editor,
  adapter: "claude",
  version: registry.claude.sessionBridge!.events.SessionStart!.validatedOn[0]!.version,
};
const unique = { ...claude, hookBridge: { assumeUniquePluginName: true } };
const portable = { format: "agent-plugins", specVersion: "1.1.0", output: "portable" };
const schema = "https://agent-plugins.org/schemas/1.1.0/";
const manifest = { $schema: `${schema}plugin.schema.json`, name: "session", displayName: "Session" };
const script = { command: "node", args: ["${PLUGIN_ROOT}/start.mjs"] };
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true, maxRetries: 5 })));
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "session package "));
  roots.push(root);
  const input = join(root, "input");
  await mkdir(input);
  const configPath = join(root, "hooknostic.config.ts");
  const config = (settings: object) => writeFile(configPath, `export default ${JSON.stringify(settings)};`);
  const hooks = (handlers: object) =>
    writeFile(join(input, "hooks.json"), JSON.stringify({ $schema: `${schema}hooks.schema.json`, hooks: handlers }));
  await writeFile(join(input, "plugin.json"), JSON.stringify(manifest));
  await writeFile(join(input, "start.mjs"), "throw Error('never run this in the compiler');");
  await hooks({ SessionStart: [script] });
  await config({ components: { root: "input" }, targets: { editor: translated } });
  const build = (options = {}) => buildProject({ configPath, registry, ...options });
  const command = (...args: string[]) => {
    const run = spawnSync(process.execPath, [cli, ...args], { cwd: root, encoding: "utf8", timeout: 30_000 });
    expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(0);
    return run.stdout;
  };
  return { root, input, configPath, config, hooks, build, command };
}

describe("Agent Plugins session bridge", () => {
  it("checks implicit node_modules omissions after selecting authored events, independently for each package", async () => {
    const { input, build, config } = await fixture();
    const direct = {
      adapter: "copilot",
      version: registry.copilot.directAgentPlugin!.validatedOn[0]!.version,
      delivery: "package",
      output: "direct",
    };
    const targets = { editor: translated, direct, portable: { ...portable, checkAgainst: ["direct"] } };
    const dependency = "runtime/Node_Modules";
    await mkdir(join(input, dependency), { recursive: true });
    await writeFile(join(input, dependency, "policy.mjs"), "export default 'review'");
    const components = { root: "input", excludeFor: { direct: ["**/node_modules"] } };
    await config({ components, targets });
    const check = (target: string) => build({ dryRun: true, targets: [target] });
    expect((await check("direct")).ok).toBe(true);
    for (const target of ["portable", "editor"]) {
      const result = await check(target);
      expect(result.ok).toBe(false);
      expect(result.report.diagnostics).toContainEqual(
        expect.objectContaining({ code: "HN503", severity: "error", target, location: { file: dependency } }),
      );
    }
    await config({ components: { root: "input" }, targets });
    expect((await check("direct")).ok).toBe(false);
    await config({ components: { root: "input", exclude: ["runtime/node_modules"] }, targets });
    expect((await build({ dryRun: true })).ok).toBe(true);
    await config({
      components: { root: "input", excludeHookEventsFor: { portable: ["SessionStart"] } },
      targets: { portable },
    });
    expect((await check("portable")).ok).toBe(true);
  });

  it.each([
    ["codex", translated, /local marketplace.*missing or invalid plugin\.json.*1\.0/i],
    ["claude", unique, /local marketplace.*none.*SessionStart.*UserPromptSubmit.*Stop/i],
  ] as const)(
    "distinguishes direct discovery failures from a verified %s bridge",
    async (client, editor, observed) => {
      const { build, command, config } = await fixture();
      const args = ["inspect", editor.adapter, "--component", "agent-plugin.hooks.SessionStart", "--json"];
      const inspect = (...options: string[]) => JSON.parse(command(...args, ...options)).components[0];
      const versions = editor.version.split(" || ");
      const row = inspect("--version", editor.version);
      expect(row).toMatchObject({
        level: "emulated",
        rationale: expect.stringMatching(observed),
        directCounterEvidence: versions.map((version) => ({ version, method: "live-probe" })),
      });
      expect(row.evidence).toEqual(registry[client].sessionBridge!.events.SessionStart!.validatedOn);
      for (const other of [
        inspect("--version", registry[client].harness.recommendedRange),
        inspect("--version", editor.version, "--delivery", "project"),
      ])
        expect(other).not.toHaveProperty("directCounterEvidence");
      await config({
        components: { root: "input" },
        targets: { editor, portable: { ...portable, checkAgainst: ["editor"] } },
      });
      const result = await build({ targets: ["portable"] });
      expect(result.ok).toBe(false);
      expect(result.report.targets.portable?.standard?.clients[0]?.route).toBe("unavailable");
      expect(result.report.diagnostics).toContainEqual(
        expect.objectContaining({ code: "HN205", rationale: expect.stringMatching(observed) }),
      );
      await config({ components: { root: "input" }, targets: { editor: { ...editor, hookBridge: undefined } } });
      expect((await build()).report.diagnostics).toContainEqual(
        expect.objectContaining({
          code: "HN503",
          rationale: expect.stringMatching(observed),
          remediation: expect.stringContaining("hookBridge"),
        }),
      );
    },
    30_000,
  );

  it("limits direct controls to the tested events and keeps translation evidence independent", async () => {
    const { command, hooks, config, build } = await fixture();
    const inspect = (event: string) =>
      JSON.parse(
        command(
          "inspect",
          "claude",
          "--version",
          claude.version,
          "--component",
          `agent-plugin.hooks.${event}`,
          "--json",
        ),
      ).components[0];
    expect(inspect("UserPromptSubmit")).toMatchObject({
      level: "unsupported",
      directCounterEvidence: [{ id: expect.stringContaining("installations") }],
      counterEvidence: [{ what: expect.stringContaining("denial") }],
    });
    expect(inspect("PreToolUse")).not.toHaveProperty("directCounterEvidence");
    await hooks({ SessionStart: [script], PreToolUse: [script] });
    await config({
      components: { root: "input", excludeHookEventsFor: { portable: ["SessionStart"] } },
      targets: { editor: unique, portable: { ...portable, checkAgainst: ["editor"] } },
    });
    const unchecked = await build({ targets: ["portable"] });
    expect(unchecked.ok).toBe(false);
    const rejection = unchecked.report.diagnostics.find((d) => d.code === "HN205");
    expect(rejection?.message).toContain("No verified direct");
    expect(rejection).not.toHaveProperty("rationale");
  });

  it("requires the Claude installation assumption on this target and recommends it only for eligible input", async () => {
    const { config, build, input } = await fixture();
    const attempt = async (target: object) => {
      await config({
        components: { root: "input" },
        targets: { editor: target, other: { ...unique, output: "other" } },
      });
      const result = await build({ targets: ["editor"] });
      expect(result.ok).toBe(false);
      return result.report.diagnostics;
    };
    expect(await attempt(claude)).toContainEqual(
      expect.objectContaining({
        code: "HN503",
        remediation: expect.stringContaining("hookBridge: { assumeUniquePluginName: true }"),
      }),
    );
    const missing = await attempt({ ...claude, hookBridge: {} });
    expect(missing).toContainEqual(
      expect.objectContaining({
        code: "HN205",
        message: expect.stringMatching(/assumeUniquePluginName.*enabled/),
      }),
    );
    for (const assumption of [false, "true", 1])
      expect(
        JSON.stringify(await attempt({ ...claude, hookBridge: { assumeUniquePluginName: assumption } })),
      ).toContain("assumeUniquePluginName");
    expect(await attempt({ ...editor, hookBridge: unique.hookBridge })).toContainEqual(
      expect.objectContaining({ code: "HN205", message: expect.stringContaining("assumeUniquePluginName") }),
    );
    const wider = `${claude.version} || ${registry.claude.harness.referenceVersion}`;
    expect(await attempt({ ...unique, version: wider })).toContainEqual(
      expect.objectContaining({ code: "HN205", message: expect.stringContaining("No verified") }),
    );
    await mkdir(join(input, "hooks"));
    await writeFile(join(input, "hooks/hooks.json"), "{}");
    const invalid = await attempt(claude);
    expect(invalid).toContainEqual(
      expect.objectContaining({ code: "HN503", rationale: expect.stringContaining("hooks/hooks.json") }),
    );
    expect(JSON.stringify(invalid)).not.toContain("assumeUniquePluginName");
  });

  it("reports the Claude condition without granting direct checks, other events or native tool hooks", async () => {
    const { root, config, build, hooks, command } = await fixture();
    const inspection = JSON.parse(
      command(
        "inspect",
        "claude",
        "--version",
        claude.version,
        "--delivery",
        "package",
        "--component",
        "agent-plugin.hooks.SessionStart",
        "--json",
      ),
    ).components[0];
    expect(inspection).toMatchObject({
      level: "emulated",
      requiresUniquePluginName: true,
      rationale: expect.stringContaining("assumeUniquePluginName: true"),
      evidence: [{ version: claude.version, method: "live-probe" }],
    });
    const components = { root: "input" };
    const targets = { editor: unique, portable: { ...portable, checkAgainst: ["editor"] } };
    await config({ components, targets });
    expect((await build({ targets: ["portable"] })).ok).toBe(false);
    await hooks({ SessionStart: [script], PreToolUse: [script] });
    expect((await build({ targets: ["editor"] })).report.diagnostics).toContainEqual(
      expect.objectContaining({ code: "HN205", message: expect.stringContaining("PreToolUse/0") }),
    );
    await hooks({ SessionStart: [script] });
    await config({ components, entry: "entry.ts", targets });
    await writeFile(
      join(root, "entry.ts"),
      `export default {name:"session", hooks:[{event:"tool.before",id:"native",capabilities:{},run:()=>undefined}]};`,
    );
    expect((await build({ targets: ["editor"] })).report.diagnostics).toContainEqual(
      expect.objectContaining({ code: "HN205", message: expect.stringContaining('"native"') }),
    );
  }, 30_000);

  it.each([
    ["UserPromptSubmit", /denial.*sibling.*later commands/i],
    ["PreToolUse", /original.*rewrit.*tool_use_id/i],
    ["PostToolUse", /original.*replacement.*tool_use_id/i],
  ] as const)(
    "explains why unique Claude plugin names alone cannot guarantee %s",
    async (event, reason) => {
      const { config, hooks, build, command } = await fixture();
      const args = ["inspect", "claude", "--component", `agent-plugin.hooks.${event}`, "--json", "--version"];
      const row = JSON.parse(command(...args, claude.version)).components[0];
      expect(row).toMatchObject({
        level: "unsupported",
        rationale: expect.stringMatching(reason),
        counterEvidence: [{ version: claude.version, method: "live-probe", what: expect.stringContaining(event) }],
      });
      expect(row).not.toHaveProperty("evidence");
      expect(JSON.parse(command(...args, registry.claude.harness.recommendedRange)).components[0]).not.toHaveProperty(
        "counterEvidence",
      );
      await hooks({ SessionStart: [script], [event]: [script] });
      for (const target of [claude, unique]) {
        await config({ components: { root: "input" }, targets: { editor: target } });
        const result = await build();
        expect(result.ok).toBe(false);
        const diagnostic = result.report.diagnostics.find(
          (d) => d.code === ("hookBridge" in target ? "HN205" : "HN503"),
        );
        expect(diagnostic?.rationale).toMatch(reason);
        expect(`${diagnostic?.message} ${diagnostic?.rationale}`).toContain(`${event}/0`);
        expect(diagnostic?.remediation ?? "").not.toContain("assumeUniquePluginName");
      }
    },
    30_000,
  );

  it("ships a Claude registration that starts new roots and forks only, with native data and the relocated package", async () => {
    const { root, input, config, command, hooks } = await fixture();
    await hooks({ SessionStart: [script, { command: "node", args: [...script.args, "fail"] }] });
    await writeFile(
      join(input, "start.mjs"),
      `import {readFileSync, appendFileSync} from "node:fs";
      import {join} from "node:path";
      const {PLUGIN_DATA:data,PLUGIN_ROOT:root}=process.env;
      const event=JSON.parse(readFileSync(0,"utf8"));
      appendFileSync(join(data,"events"),event.session_id+"\\n");
      const fail=process.argv[2];
      process.stdout.write(JSON.stringify({additional_context:fail??JSON.stringify({event,root,data,cwd:process.cwd()})}));
      if(fail)process.exitCode=1;`,
    );
    await config({ components: { root: "input" }, targets: { editor: unique } });
    const check = JSON.parse(command("check", "--json")).targets.editor.projection;
    expect(check.bridge).toMatchObject({
      route: "translated",
      assumeUniquePluginName: true,
      scope: expect.stringMatching(/unique.*enabled/i),
    });
    expect(command("check")).toMatch(/unique.*enabled/i);
    expect(JSON.parse(command("build", "--json")).targets.editor.projection).toEqual(check);
    const installed = join(root, "relocated package");
    await rename(join(root, "native"), installed);
    const portableRoot = await realpath(join(installed, "portable"));
    const document = JSON.parse(await readFile(join(installed, "hooks/hooks.json"), "utf8"));
    const [hook] = document.hooks.SessionStart[0].hooks;
    expect(hook).toEqual({
      type: "command",
      command: "node",
      args: ["${CLAUDE_PLUGIN_ROOT}/runtime/hooknostic.mjs"],
      timeout: 15,
    });
    const data = join(root, "saved");
    const invoke = (source: string, extras = {}, binding = installed) =>
      spawnSync(process.execPath, [hook.args[0].replace("${CLAUDE_PLUGIN_ROOT}", installed)], {
        cwd: root,
        encoding: "utf8",
        timeout: 15_000,
        env: {
          ...process.env,
          CLAUDE_PLUGIN_ROOT: binding,
          CLAUDE_PLUGIN_DATA: data,
          PLUGIN_ROOT: root,
          PLUGIN_DATA: root,
        },
        input: JSON.stringify({ hook_event_name: "SessionStart", session_id: source, source, cwd: root, ...extras }),
      });
    for (const result of [
      invoke("resume"),
      invoke("compact"),
      invoke("unknown"),
      invoke("startup", { agent_id: "child" }),
      invoke("startup", { hook_event_name: "UserPromptSubmit" }),
      invoke("startup", {}, root),
      invoke("startup", { session_id: "" }),
    ])
      expect(result.stdout).toBe("");
    for (const source of ["startup", "fork"]) {
      const result = invoke(source);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toContain("SessionStart/1: exit 1");
      const reply = JSON.parse(result.stdout).hookSpecificOutput;
      expect(reply.hookEventName).toBe("SessionStart");
      expect(JSON.parse(reply.additionalContext)).toEqual({
        event: { hook_event_name: "SessionStart", session_id: source, cwd: root },
        root: portableRoot,
        cwd: portableRoot,
        data,
      });
    }
    expect(await readFile(join(data, "events"), "utf8")).toBe("startup\nstartup\nfork\nfork\n");
  }, 60_000);

  it("accepts only bounded limits on a selected native package", () => {
    const parse = (target: object, components: object = { root: "input" }) =>
      hooknosticConfigSchema.safeParse({
        entry: "entry.ts",
        project: { root: "." },
        components,
        targets: { editor: target, portable },
      });
    expect(parse(translated).success).toBe(true);
    for (const hookBridge of [true, { timeout: 1 }, { timeoutMs: 0 }, { timeoutMs: 2 ** 31 }, { maxOutputBytes: 0.5 }])
      expect(parse({ ...editor, hookBridge }).success, JSON.stringify(hookBridge)).toBe(false);
    expect(parse({ ...portable, hookBridge: {} }).success).toBe(false);
    for (const result of [
      parse({ ...translated, delivery: "project" }),
      parse(translated, { root: "input", targets: ["portable"] }),
    ])
      expect(result.error?.issues).toContainEqual(
        expect.objectContaining({ path: ["targets", "editor", "hookBridge"] }),
      );
  });

  it("ships a relocatable registration without a project SDK and isolates every failed result", async () => {
    const { root, input, config, command, hooks } = await fixture();
    const kinds = ["good", "good", "overflow", "invalid", "nonzero"];
    const commands = kinds.map((kind) => ({ command: "node", args: [...script.args, kind, "${PLUGIN_DATA}"] }));
    await hooks({ SessionStart: commands, Stop: [null] });
    await config({
      components: { root: "input", excludeHookEventsFor: { editor: ["Stop"] } },
      runtime: { timeoutMs: 1, contextCharLimit: 1, processAllowanceMs: 3001 },
      targets: { editor: { ...editor, hookBridge: { timeoutMs: 6000, maxOutputBytes: 128 } } },
    });
    await writeFile(
      join(input, "start.mjs"),
      `import {readFileSync, writeFileSync} from "node:fs";
       import {join} from "node:path";
       const input=JSON.parse(readFileSync(0,"utf8"));
       const [kind,data]=process.argv.slice(2);
       writeFileSync(join(data,process.pid+".json"),JSON.stringify({
         input,cwd:process.cwd(),root:process.env.PLUGIN_ROOT,data:process.env.PLUGIN_DATA
       }));
       if(kind==="overflow")process.stderr.write("x".repeat(128));
       if(kind==="nonzero")process.exitCode=1;
       process.stdout.write(kind==="invalid"?"{}":JSON.stringify({additional_context:kind}));`,
    );
    const checked = JSON.parse(command("check", "--json"));
    const report = JSON.parse(command("build", "--json"));
    const projection = report.targets.editor.projection;
    expect(checked.targets.editor.projection).toEqual(projection);
    expect(projection).toMatchObject({
      components: { "agent-plugin.hooks.SessionStart": { support: "emulated", discovered: 5, emitted: 5 } },
      authorExclusions: { hookEvents: { omitted: [{ pointer: "hooks.json#/hooks/Stop/0" }] } },
      bridge: {
        route: "translated",
        evidence: versions.map((version) => ({ version })),
        timeoutMs: 6000,
        maxOutputBytes: 128,
        concurrency: 4,
        nativeTimeoutSeconds: 26,
        authored: kinds.map((_, i) => ({ pointer: `hooks.json#/hooks/SessionStart/${i}` })),
      },
    });
    const moved = join(root, "installed elsewhere");
    await rename(join(root, "native"), moved);
    const read = async (path: string) => JSON.parse(await readFile(join(moved, path), "utf8"));
    expect(await read(".codex-plugin/plugin.json")).toEqual({
      name: manifest.name,
      interface: { displayName: manifest.displayName },
      hooks: "./hooks.json",
    });
    expect(await read("hooks.json")).toEqual({
      hooks: {
        SessionStart: [
          { hooks: [{ type: "command", command: 'node "${PLUGIN_ROOT}/hooknostic/hooknostic.mjs"', timeout: 26 }] },
        ],
      },
    });
    expect(await read("portable/plugin.json")).toEqual(manifest);
    expect((await read("portable/hooks.json")).hooks).toEqual({ SessionStart: commands });
    const data = join(root, "new state");
    const invoke = (event: object | Buffer, binding = data) =>
      spawnSync(process.execPath, [join(moved, "hooknostic/hooknostic.mjs")], {
        cwd: root,
        encoding: "utf8",
        env: { ...process.env, PLUGIN_ROOT: moved, PLUGIN_DATA: binding },
        input: Buffer.isBuffer(event) ? event : JSON.stringify(event),
        timeout: 20_000,
      });
    const event = { hook_event_name: "SessionStart", session_id: "opaque", cwd: root, source: "startup" };
    for (const bad of [
      { ...event, source: "resume" },
      { ...event, source: undefined },
      { ...event, hook_event_name: "SubagentStart" },
      { ...event, cwd: "relative" },
      { ...event, session_id: 1 },
      Buffer.from([0xff]),
    ])
      expect(invoke(bad).stdout).toBe("");
    expect(invoke(event, "").stdout).toBe("");
    await expect(readFile(data)).rejects.toMatchObject({ code: "ENOENT" });
    const result = invoke(event);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "good\ngood" },
    });
    expect(result.stderr).toContain("SessionStart/2: output limit exceeded");
    expect(result.stderr).toContain("SessionStart/3: invalid reply");
    expect(result.stderr).toContain("SessionStart/4: exit 1");
    const records = await readdir(data);
    expect(records).toHaveLength(5);
    const portableRoot = await realpath(join(moved, "portable"));
    for (const file of records)
      expect(JSON.parse(await readFile(join(data, file), "utf8"))).toEqual({
        input: { hook_event_name: "SessionStart", session_id: "opaque", cwd: root },
        cwd: portableRoot,
        root: portableRoot,
        data,
      });
  }, 60_000);

  it("explains the route, enforces the fidelity floor and never certifies the standalone bytes", async () => {
    const { command, config, build } = await fixture();
    const inspect = (version: string, delivery: string) =>
      JSON.parse(
        command(
          "inspect",
          "codex",
          "--version",
          version,
          "--delivery",
          delivery,
          "--component",
          "agent-plugin.hooks.SessionStart",
          "--json",
        ),
      ).components[0];
    expect(inspect(editor.version, "package")).toMatchObject({
      level: "emulated",
      evidence: versions.map((version) => ({ version })),
      rationale: expect.stringContaining("hookBridge"),
    });
    expect(inspect(editor.version, "project").level).toBe("unsupported");
    const uncovered = `${versions[0]} || ${registry.codex.harness.referenceVersion}`;
    expect(inspect(uncovered, "package").level).toBe("unsupported");
    expect(command("check")).toMatch(/translated[\s\S]*5000 ms, 1048576 combined stdout\/stderr bytes/);
    const attempt = async (target: object) => {
      await config({ components: { root: "input" }, targets: { editor: target } });
      const result = await build();
      expect(result.ok).toBe(false);
      return result.report.diagnostics.map((d) => `${d.code} ${d.message}`).join("\n");
    };
    expect(await attempt(editor)).toMatch(/HN503 .*hookBridge/);
    expect(await attempt({ ...translated, version: uncovered })).toMatch(/HN205 No verified/);
    expect(await attempt({ ...translated, compatibility: { minimum: "exact" } })).toMatch(/HN206 .*emulated/);
    expect(
      await attempt({
        ...translated,
        adapter: "copilot",
        version: registry.copilot.directAgentPlugin!.validatedOn[0]!.version,
      }),
    ).toMatch(/HN205 No verified/);
    await config({
      components: { root: "input" },
      targets: { editor: translated, portable: { ...portable, checkAgainst: ["editor"] } },
    });
    const result = await build({ targets: ["portable"] });
    expect(result.ok).toBe(false);
    expect(result.report.targets.portable?.standard?.clients[0]?.route).toBe("unavailable");
  }, 45_000);

  it("explains the observed bridge failures only for the tested package versions", async () => {
    const { command } = await fixture();
    const controls = registry.codex.sessionBridge!.counterexamples!;
    for (const [event, reason] of [
      ["UserPromptSubmit", /denied.*resume/],
      ["PreToolUse", /original.*rewrit/],
      ["PostToolUse", /view_image.*error/],
    ] as const) {
      const builds = controls[event]!.validatedOn.map((r) => r.version);
      const row = JSON.parse(
        command(
          "inspect",
          "codex",
          "--version",
          builds.join(" || "),
          "--component",
          `agent-plugin.hooks.${event}`,
          "--json",
        ),
      ).components[0];
      expect(row).toMatchObject({
        level: "unsupported",
        rationale: expect.stringMatching(reason),
        counterEvidence: builds.map((version) => ({
          version,
          method: "live-probe",
          what: expect.stringContaining(event),
        })),
      });
      expect(row).not.toHaveProperty("evidence");
    }
    const args = ["inspect", "codex", "--component", "agent-plugin.hooks.PreToolUse", "--version"];
    const tested = controls.PreToolUse!.validatedOn[0]!.version;
    expect(command(...args, tested)).toMatch(/original.*rewrit/);
    const wider = `${tested} || ${registry.codex.harness.referenceVersion}`;
    for (const row of [
      JSON.parse(command(...args, wider, "--json")).components[0],
      JSON.parse(command(...args, tested, "--delivery", "project", "--json")).components[0],
    ]) {
      expect(row.level).toBe("unsupported");
      expect(row.rationale).not.toContain("original");
      expect(row).not.toHaveProperty("counterEvidence");
    }
  }, 30_000);

  it("explains every unsupported event before and after opting in, keeping source pointers and exclusions", async () => {
    const { hooks, config, build } = await fixture();
    const controls = registry.codex.sessionBridge!.counterexamples!;
    const version = controls.PreToolUse!.validatedOn.find(
      (r) =>
        versions.includes(r.version) && controls.PostToolUse!.validatedOn.some((post) => post.version === r.version),
    )!.version;
    await hooks({
      SessionStart: [script],
      PreToolUse: [script, script],
      PostToolUse: [script],
      UserPromptSubmit: [script],
    });
    for (const target of [editor, translated]) {
      await config({
        components: { root: "input", excludeHookEventsFor: { editor: ["UserPromptSubmit"] } },
        targets: { editor: { ...target, version } },
      });
      const result = await build();
      expect(result.ok).toBe(false);
      const failures = result.report.diagnostics.filter((d) => d.code === ("hookBridge" in target ? "HN205" : "HN503"));
      const detail = failures.map((d) => `${d.message} ${d.rationale}`).join("\n");
      expect(detail).toMatch(/PreToolUse\/0.*PreToolUse\/1.*original.*rewrit/);
      expect(detail).toMatch(/PostToolUse\/0.*view_image.*error/);
      expect(detail).not.toMatch(/SessionStart|UserPromptSubmit/);
      expect(JSON.stringify(failures)).not.toContain("hookBridge: {}");
    }
  });

  it("suggests opting in only when the selected package clears bridge preflight", async () => {
    const { config, hooks, build } = await fixture();
    const advice = async (handlers: object, version = stop.validatedOn[0]!.version) => {
      await hooks(handlers);
      await config({ components: { root: "input" }, targets: { editor: { ...editor, version } } });
      const result = await build();
      expect(result.ok).toBe(false);
      return result.report.diagnostics.find((d) => d.code === "HN503")!;
    };
    expect((await advice({ Stop: [script] })).remediation).toContain("hookBridge: {}");
    const wider = `${versions[0]} || ${registry.codex.harness.referenceVersion}`;
    for (const rejected of [
      await advice({}),
      await advice({ SessionStart: [script] }, wider),
      await advice({ Stop: [{ command: "python" }] }),
      await advice({ Stop: [{ command: "node", args: ["-e", ""] }] }),
    ]) {
      expect(rejected.rationale).toBeTruthy();
      expect(rejected.remediation ?? "").not.toContain("hookBridge: {}");
    }
  });

  it("fails closed on unverified commands, metadata, package components and competing registrations", async () => {
    const { input, hooks, build, config } = await fixture();
    await config({
      components: { root: "input", onInvalid: "warn", onUnsupported: "warn" },
      targets: { editor: translated },
    });
    const reject = async (reason: string) => {
      const result = await build();
      expect(result.ok).toBe(false);
      expect(result.report.targets.editor?.projection?.bridge?.route).toBe("unavailable");
      expect(result.report.diagnostics).toContainEqual(
        expect.objectContaining({ code: "HN205", message: expect.stringContaining(reason) }),
      );
    };
    await hooks({ UserPromptSubmit: [script], SessionStart: [script] });
    await reject("UserPromptSubmit/0");
    await hooks({ Stop: [script, { command: "node", args: ["-e", ""] }], SessionStart: [script] });
    await reject("Stop/1");
    for (const unsupported of [
      { command: "python" },
      { command: "node", args: ["-e", ""] },
      { ...script, extensions: { "org.example": {} } },
    ]) {
      await hooks({ SessionStart: [script, unsupported] });
      await reject("SessionStart/1");
    }
    await hooks({ SessionStart: [script] });
    await writeFile(
      join(input, "mcp.json"),
      JSON.stringify({
        $schema: `${schema}mcp.schema.json`,
        mcpServers: { service: { type: "stdio", command: "node" } },
      }),
    );
    await reject("mcp.json");
    await rm(join(input, "mcp.json"));
    await mkdir(join(input, ".codex-plugin"));
    await writeFile(join(input, ".codex-plugin/plugin.json"), "{}");
    await reject(".codex-plugin/plugin.json");
    await writeFile(
      join(input, "plugin.json"),
      JSON.stringify({ ...manifest, $schema: manifest.$schema.replace("1.1.0", "1.0.0"), displayName: undefined }),
    );
    expect((await build()).report.diagnostics).toContainEqual(
      expect.objectContaining({ code: "HN501", message: expect.stringContaining("hookBridge") }),
    );
  });

  it("refuses to lose native hooks but honors their independent target selectors", async () => {
    const { root, config, build } = await fixture();
    await config({ entry: "entry.ts", components: { root: "input" }, targets: { editor: translated, portable } });
    const entry = async (include: string[]) => {
      await writeFile(
        join(root, "entry.ts"),
        `export default {name:"session",hooks:[{
        event:"tool.before",id:"native",capabilities:{},targets:{include:${JSON.stringify(include)}},run:()=>undefined
      }]};`,
      );
      return build({ targets: ["editor"] });
    };
    expect((await entry(["editor"])).report.diagnostics).toContainEqual(
      expect.objectContaining({ code: "HN205", message: expect.stringContaining('"native"') }),
    );
    const result = await entry(["portable"]);
    expect(result.ok, JSON.stringify(result.report.diagnostics)).toBe(true);
    expect(result.report.targets.editor?.projection?.bridge).toMatchObject({ route: "translated", native: [] });
    expect(result.report.targets.editor?.artifacts).not.toContain("hooknostic/bridge.mjs");
  });

  it.each(["codex", "claude"] as const)(
    "%s keeps native guards, deadlines and package roots independent of the translated chain",
    async (id) => {
      const { root, config, command } = await fixture();
      const isClaude = id === "claude";
      const target = isClaude ? unique : { ...translated, version: together };
      const sdk = fileURLToPath(new URL("../../sdk/", import.meta.url));
      const installed = join(root, "node_modules/@hooknostic/sdk");
      await mkdir(installed, { recursive: true });
      for (const path of ["dist", "package.json", "LICENSE"])
        await cp(join(sdk, path), join(installed, path), { recursive: true });
      await writeFile(
        join(root, "entry.ts"),
        `
      import {definePlugin,hook,addContext,block} from "@hooknostic/sdk";
      export default definePlugin({name:"session",hooks:[
        hook("session.start",{id:"root",timeoutMs:1000,fields:["how"],capabilities:{"context.add":"required"},
          run:(event,ctx)=>addContext([event.how,ctx.harness.id,ctx.plugin.root].join(":"))}),
        hook("session.start",{id:"next",timeoutMs:1001,capabilities:{"context.add":"required"},
          run:()=>addContext("next")}),
        hook("prompt.before",{id:"guard",timeoutMs:2222,capabilities:{block:"required"},
          run:()=>block("denied")}),
        hook("tool.before",{id:"elsewhere",targets:{include:["portable"]},capabilities:{},run:()=>undefined})
      ]});`,
      );
      await config({
        entry: "entry.ts",
        components: { root: "input" },
        runtime: { onHookError: "block", processAllowanceMs: 3000 },
        targets: { editor: target, portable },
      });
      const inspect = JSON.parse(
        command(
          "inspect",
          "editor",
          "--config",
          "hooknostic.config.ts",
          "--component",
          "agent-plugin.hooks.SessionStart",
          "--json",
        ),
      );
      expect(inspect.components[0]).toMatchObject({
        nativeEvidence: registry[id].sessionBridge!.events.SessionStart!.nativeCompanion!.validatedOn,
        rationale: expect.stringContaining("session.start, prompt.before"),
      });
      const built = JSON.parse(command("build", "--target", "editor", "--json"));
      expect(built.targets.editor.projection.bridge).toMatchObject({
        route: "translated",
        nativeEvidence: inspect.components[0].nativeEvidence,
        native: [
          { hookId: "root", event: "session.start" },
          { hookId: "next", event: "session.start" },
          { hookId: "guard", event: "prompt.before" },
        ],
      });
      const hooks = JSON.parse(
        await readFile(join(root, isClaude ? "native/hooks/hooks.json" : "native/hooks.json"), "utf8"),
      ).hooks;
      const registration = (name: string, timeout: number) =>
        isClaude
          ? { type: "command", command: "node", args: [`\${CLAUDE_PLUGIN_ROOT}/runtime/${name}.mjs`], timeout }
          : { type: "command", command: `node "\${PLUGIN_ROOT}/hooknostic/${name}.mjs"`, timeout };
      const native = registration("hooknostic", 6);
      expect(hooks).toEqual({
        SessionStart: [{ hooks: [native, registration("bridge", 13)] }],
        UserPromptSubmit: [{ hooks: [{ ...native, onFailure: "block" }] }],
      });
      const reply = (dir: string) => ({
        hookSpecificOutput: {
          hookEventName: "SessionStart",
          additionalContext: `resume:${id}:${join(dir, "portable")}\nnext`,
        },
      });
      await writeFile(join(root, "events.jsonl"), JSON.stringify({ event: "session.start", how: "resume" }));
      const simulated = JSON.parse(command("dispatch", "--target", "editor", "--events", "events.jsonl"));
      expect(simulated.native.body).toEqual(reply(join(root, "native")));
      const moved = join(root, "moved");
      await rename(join(root, "native"), moved);
      const invoke = (event: object) =>
        spawnSync(process.execPath, [join(moved, isClaude ? "runtime/hooknostic.mjs" : "hooknostic/hooknostic.mjs")], {
          cwd: root,
          encoding: "utf8",
          input: JSON.stringify({ session_id: "s", cwd: root, ...event }),
          timeout: 20_000,
        });
      const resume = invoke({ hook_event_name: "SessionStart", source: "resume" });
      expect(resume.status, resume.stderr).toBe(0);
      expect(JSON.parse(resume.stdout)).toEqual(reply(await realpath(moved)));
      const guard = invoke({ hook_event_name: "UserPromptSubmit", prompt: "why" });
      if (isClaude) {
        expect(guard.status).toBe(2);
        expect(guard.stderr.trim()).toBe("denied");
      } else {
        expect(guard.status, guard.stderr).toBe(0);
        expect(JSON.parse(guard.stdout)).toMatchObject({ decision: "block", reason: "denied" });
      }
    },
    60_000,
  );

  it("requires independent coexistence evidence for the whole range before running a provider", async () => {
    const { root, configPath, build } = await fixture();
    const codex = registry.codex;
    await writeFile(
      join(root, "entry.ts"),
      `export default {name:"session",hooks:[
      {id:"start",event:"session.start",capabilities:{},run:()=>undefined}
    ]};`,
    );
    const marker = join(root, "ran");
    await writeFile(
      configPath,
      `
      const provider={id:"fixture",plan({outputDir}){
        return {command:process.execPath,args:["-e","require('fs').writeFileSync(process.argv[1],'ran')",${JSON.stringify(marker)}]};
      }};
      export default {entry:"entry.ts",components:{root:"input",materialize:[{provider,inputs:{},into:"runtime"}]},targets:${JSON.stringify({ editor: { ...translated, version: together } })}};`,
    );
    const partial = companion.validatedOn.slice(1);
    const rolling = { ...companion.validatedOn[0], id: undefined, artifact: ".capture/harness-playback" };
    for (const validatedOn of [partial, [rolling, ...partial]]) {
      const limited = {
        ...codex,
        sessionBridge: {
          ...codex.sessionBridge!,
          events: { SessionStart: { ...start, nativeCompanion: { ...companion, validatedOn } } },
        },
      };
      const result = await build({ registry: { codex: limited } });
      expect(result.report.diagnostics).toContainEqual(
        expect.objectContaining({ code: "HN205", message: expect.stringContaining("No verified native dispatcher") }),
      );
      expect(result.report.targets.editor?.projection?.bridge?.route).toBe("unavailable");
      await expect(readFile(marker)).rejects.toMatchObject({ code: "ENOENT" });
    }
  });

  it.each(["codex", "claude"] as const)(
    "%s budgets Stop and limits follow-ups",
    async (id) => {
      const { root, input, command, hooks, config } = await fixture();
      const events = registry[id].sessionBridge!.events;
      const isClaude = id === "claude";
      const version = events.Stop!.validatedOn.map((r) => r.version).join(" || ");
      const args = (reason: string) => ({ command: "node", args: ["${PLUGIN_ROOT}/again.mjs", reason] });
      const commands = [args("one"), args(" \n\u0085 "), args("exit"), args("wrong"), args("one")];
      await hooks({ Stop: commands, SessionStart: [script] });
      await config({
        components: { root: "input" },
        targets: { editor: { ...(isClaude ? unique : translated), version } },
        runtime: { onHookError: "block", processAllowanceMs: 3001 },
      });
      await writeFile(join(input, "start.mjs"), `process.stdout.write('{"additional_context":"start"}')`);
      await writeFile(
        join(input, "again.mjs"),
        `import {readFileSync,writeFileSync} from "node:fs";
       import {randomUUID} from "node:crypto";
       import {join} from "node:path";
       const input=JSON.parse(readFileSync(0,"utf8"));
       writeFileSync(join(process.env.PLUGIN_DATA,randomUUID()+".json"),JSON.stringify(input));
       const reason=process.argv[2];
       if(reason==="exit")process.exitCode=1;
       process.stdout.write(JSON.stringify(reason==="wrong"?{additional_context:"wrong"}:{decision:"continue",reason}));`,
      );
      const inspect = (range: string) =>
        JSON.parse(
          command(
            "inspect",
            id,
            "--version",
            range,
            "--component",
            "agent-plugin.hooks.Stop",
            "--delivery",
            "package",
            "--json",
          ),
        ).components[0];
      expect(inspect(version)).toMatchObject({
        level: "emulated",
        maxConsecutiveContinuations: 1,
        rationale: expect.stringContaining("one follow-up"),
        evidence: events.Stop!.validatedOn,
        ...(isClaude && { requiresUniquePluginName: true }),
      });
      expect(inspect(`${version} || ${registry[id].harness.referenceVersion}`).level).toBe("unsupported");
      expect(command("check")).toContain("one follow-up");
      const report = JSON.parse(command("build", "--json")).targets.editor.projection;
      expect(report.bridge).toMatchObject({
        route: "translated",
        maxConsecutiveContinuations: 1,
        nativeTimeoutSecondsByEvent: { SessionStart: 14, Stop: 24 },
        evidence: expect.arrayContaining([...events.SessionStart!.validatedOn, ...events.Stop!.validatedOn]),
        ...(isClaude && { assumeUniquePluginName: true }),
      });
      expect(report.components).toMatchObject({
        "agent-plugin.hooks.Stop": { support: "emulated", discovered: 5, emitted: 5 },
        "agent-plugin.hooks.SessionStart": { discovered: 1, emitted: 1 },
      });
      const dir = join(root, "relocated");
      await rename(join(root, "native"), dir);
      const registration = JSON.parse(
        await readFile(join(dir, isClaude ? "hooks/hooks.json" : "hooks.json"), "utf8"),
      ).hooks;
      const entry = isClaude
        ? { type: "command", command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/runtime/hooknostic.mjs"] }
        : { type: "command", command: 'node "${PLUGIN_ROOT}/hooknostic/hooknostic.mjs"' };
      expect(registration).toEqual({
        SessionStart: [{ hooks: [{ ...entry, timeout: 14 }] }],
        Stop: [{ hooks: [{ ...entry, timeout: 24 }] }],
      });
      const data = join(root, "persistent");
      const invoke = (event: object) =>
        spawnSync(process.execPath, [join(dir, isClaude ? "runtime/hooknostic.mjs" : "hooknostic/hooknostic.mjs")], {
          cwd: root,
          input: JSON.stringify({
            session_id: "opaque",
            cwd: root,
            hook_event_name: "Stop",
            last_assistant_message: null,
            turn_id: "internal",
            ...event,
          }),
          encoding: "utf8",
          env: {
            ...process.env,
            ...(isClaude
              ? { CLAUDE_PLUGIN_ROOT: dir, CLAUDE_PLUGIN_DATA: data }
              : { PLUGIN_ROOT: dir, PLUGIN_DATA: data }),
          },
          timeout: 20_000,
        });
      for (const bad of [
        {},
        { stop_hook_active: "false" },
        { stop_hook_active: false, hook_event_name: "SubagentStop" },
        { stop_hook_active: false, agent_id: "child" },
      ])
        expect(invoke(bad).stdout).toBe("");
      await expect(readdir(data)).rejects.toMatchObject({ code: "ENOENT" });
      expect(
        JSON.parse(invoke({ hook_event_name: "SessionStart", source: "startup" }).stdout).hookSpecificOutput
          .additionalContext,
      ).toBe("start");
      for (const active of [false, true]) {
        const result = invoke({ stop_hook_active: active });
        expect(result.status, result.stderr).toBe(0);
        expect(result.stderr).toContain("Stop/2: exit 1");
        expect(result.stderr).toContain("Stop/3: invalid reply");
        if (active) {
          expect(result.stdout).toBe("");
          expect(result.stderr).toContain("one follow-up");
        } else {
          expect(JSON.parse(result.stdout)).toEqual({
            decision: "block",
            reason: "[\none\n]\n[\n \n\u0085 \n]\n[\none\n]",
          });
          expect(result.stderr).not.toContain("one follow-up");
        }
        const files = await readdir(data);
        expect(files).toHaveLength(5);
        for (const file of files) {
          const path = join(data, file);
          expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
            hook_event_name: "Stop",
            session_id: "opaque",
            cwd: root,
            continuation_active: active,
          });
          await rm(path);
        }
      }
    },
    60_000,
  );

  it.each(["codex", "claude"] as const)(
    "%s requires separate Stop and companion evidence before admitting a Stop package",
    async (id) => {
      const { root, config, build, hooks } = await fixture();
      const adapter = registry[id];
      const bridge = adapter.sessionBridge!;
      const stop = bridge.events.Stop!;
      const start = bridge.events.SessionStart!;
      const version = stop.validatedOn.map((r) => r.version).join(" || ");
      const configure = (entry?: string) =>
        config({
          entry,
          components: { root: "input" },
          targets: { editor: { ...(id === "claude" ? unique : translated), version } },
        });
      await configure();
      await hooks({ Stop: [script] });
      const attempt = (events: typeof bridge.events) =>
        build({ registry: { [id]: { ...adapter, sessionBridge: { ...bridge, events } } } });
      const incomplete = { ...stop, validatedOn: stop.validatedOn.slice(1) };
      for (const events of [{ SessionStart: start }, { ...bridge.events, Stop: incomplete }]) {
        const result = await attempt(events);
        expect(result.ok).toBe(false);
        expect(result.report.diagnostics).toContainEqual(
          expect.objectContaining({ code: "HN205", message: expect.stringContaining("Stop/0") }),
        );
      }
      const result = await attempt({ Stop: stop });
      expect(result.ok, JSON.stringify(result.report.diagnostics)).toBe(true);
      const registration = join(root, id === "claude" ? "native/hooks/hooks.json" : "native/hooks.json");
      expect(Object.keys(JSON.parse(await readFile(registration, "utf8")).hooks)).toEqual(["Stop"]);
      expect(result.report.targets.editor?.projection?.components["agent-plugin.hooks.SessionStart"]).toBeUndefined();
      await configure("entry.ts");
      const source = (event: string) =>
        writeFile(
          join(root, "entry.ts"),
          `export default {name:"session",hooks:[{id:"native",event:"${event}",capabilities:{},run:()=>undefined}]};`,
        );
      await source("session.start");
      await hooks({ SessionStart: [script], Stop: [script] });
      const mixed = await build();
      expect(mixed.ok, JSON.stringify(mixed.report.diagnostics)).toBe(true);
      expect(mixed.report.targets.editor?.projection?.bridge).toMatchObject({
        route: "translated",
        nativeEvidence: expect.arrayContaining([
          ...start.nativeCompanion!.validatedOn,
          ...stop.nativeCompanion!.validatedOn,
        ]),
      });
      for (const event of ["SessionStart", "Stop"] as const) {
        const profile = bridge.events[event]!;
        const native = profile.nativeCompanion!;
        const lacking = await attempt({
          ...bridge.events,
          [event]: {
            ...profile,
            nativeCompanion: { ...native, validatedOn: native.validatedOn.slice(1) },
          },
        });
        expect(lacking.report.diagnostics).toContainEqual(
          expect.objectContaining({ code: "HN205", message: expect.stringContaining("native dispatcher") }),
        );
      }
      await source("turn.stop");
      const nativeStop = await build();
      expect(nativeStop.ok, JSON.stringify(nativeStop.report.diagnostics)).toBe(true);
      expect(nativeStop.report.targets.editor?.projection?.bridge).toMatchObject({
        maxConsecutiveContinuations: 1,
        native: [{ hookId: "native", event: "turn.stop" }],
      });
      const entries = JSON.parse(await readFile(registration, "utf8")).hooks;
      expect(entries.Stop).toEqual([{ hooks: [expect.anything(), entries.SessionStart[0].hooks[0]] }]);
      const [dispatcher, host] = entries.Stop[0].hooks;
      expect(JSON.stringify(dispatcher)).toContain("/hooknostic.mjs");
      expect(JSON.stringify(host)).toContain("/bridge.mjs");
      for (const event of ["SessionStart", "Stop"] as const) {
        const profile = bridge.events[event]!;
        const native = profile.nativeCompanion!;
        const lacking = await attempt({
          ...bridge.events,
          [event]: {
            ...profile,
            nativeCompanion: { ...native, events: native.events.filter((e) => e !== "turn.stop") },
          },
        });
        expect(lacking.report.diagnostics).toContainEqual(
          expect.objectContaining({ code: "HN205", message: expect.stringContaining("turn.stop") }),
        );
      }
    },
  );

  it("preflights before providers and rechecks actual files before replacing any output", async () => {
    const { root, configPath, hooks, build } = await fixture();
    const marker = join(root, "ran");
    await writeFile(
      configPath,
      `
      const provider={id:"fixture",plan({outputDir}){
        return {command:process.execPath,args:["-e","const fs=require('fs');fs.writeFileSync(process.argv[2],'ran');fs.writeFileSync(require('path').join(process.argv[1],'actual.mjs'),'')",outputDir,${JSON.stringify(marker)}]};
      }};
      export default {components:{root:"input",materialize:[{provider,inputs:{},into:"runtime"}]},targets:${JSON.stringify({ editor: translated })}};`,
    );
    const node = (file: string) => ({ command: "node", args: ["${PLUGIN_ROOT}/" + file] });
    await hooks({ SessionStart: [node("outside.mjs")] });
    expect((await build()).ok).toBe(false);
    await expect(readFile(marker)).rejects.toMatchObject({ code: "ENOENT" });
    await hooks({ SessionStart: [node("runtime/actual.mjs")] });
    const dry = await build({ dryRun: true, executeMaterializers: false });
    expect(dry.report.targets.editor?.projection?.bridge?.route).toBe("deferred");
    await expect(readFile(marker)).rejects.toMatchObject({ code: "ENOENT" });
    const ok = await build();
    expect(ok.ok, JSON.stringify(ok.report.diagnostics)).toBe(true);
    expect(ok.report.targets.editor?.projection?.bridge?.route).toBe("translated");
    const previous = join(root, "native/portable/hooks.json");
    const contents = await readFile(previous, "utf8");
    await rm(marker);
    await hooks({ SessionStart: [node("runtime/absent.mjs")] });
    const absent = await build();
    expect(absent.ok).toBe(false);
    expect(absent.report.targets.editor?.projection?.bridge?.route).toBe("unavailable");
    expect(await readFile(marker, "utf8")).toBe("ran");
    expect(await readFile(previous, "utf8")).toBe(contents);
  });
});
