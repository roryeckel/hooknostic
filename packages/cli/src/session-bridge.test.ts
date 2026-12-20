import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { codexAdapter } from "@hooknostic/adapter-codex";
import { copilotAdapter } from "@hooknostic/adapter-copilot";
import { buildProject } from "@hooknostic/core";
import { hooknosticConfigSchema } from "@hooknostic/sdk/schemas";

const cli = fileURLToPath(new URL("../bin/hooknostic.mjs", import.meta.url));
const registry = { codex: codexAdapter(), copilot: copilotAdapter() };
const versions = registry.codex.sessionBridge!.validatedOn.map((record) => record.version);
const companion = registry.codex.sessionBridge!.nativeCompanion!;
const together = companion.validatedOn.map((record) => record.version).join(" || ");
const editor = { adapter: "codex", version: versions.join(" || "), delivery: "package", output: "native" };
const translated = { ...editor, hookBridge: {} };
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

describe("Agent Plugins SessionStart bridge", () => {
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
    await hooks({ Stop: [script], SessionStart: [script] });
    await reject("Stop/0");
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

  it("keeps native guards, deadlines and package roots independent of the translated chain", async () => {
    const { root, config, command } = await fixture();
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
      targets: { editor: { ...translated, version: together }, portable },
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
      nativeEvidence: companion.validatedOn,
      rationale: expect.stringContaining("session.start, prompt.before"),
    });
    const built = JSON.parse(command("build", "--target", "editor", "--json"));
    expect(built.targets.editor.projection.bridge).toMatchObject({
      route: "translated",
      nativeEvidence: companion.validatedOn,
      native: [
        { hookId: "root", event: "session.start" },
        { hookId: "next", event: "session.start" },
        { hookId: "guard", event: "prompt.before" },
      ],
    });
    const hooks = JSON.parse(await readFile(join(root, "native/hooks.json"), "utf8")).hooks;
    const native = { type: "command", command: 'node "${PLUGIN_ROOT}/hooknostic/hooknostic.mjs"', timeout: 6 };
    expect(hooks).toEqual({
      SessionStart: [
        { hooks: [native, { type: "command", command: 'node "${PLUGIN_ROOT}/hooknostic/bridge.mjs"', timeout: 13 }] },
      ],
      UserPromptSubmit: [{ hooks: [{ ...native, onFailure: "block" }] }],
    });
    const reply = (dir: string) => ({
      hookSpecificOutput: {
        hookEventName: "SessionStart",
        additionalContext: `resume:codex:${join(dir, "portable")}\nnext`,
      },
    });
    await writeFile(join(root, "events.jsonl"), JSON.stringify({ event: "session.start", how: "resume" }));
    const simulated = JSON.parse(command("dispatch", "--target", "editor", "--events", "events.jsonl"));
    expect(simulated.native.body).toEqual(reply(join(root, "native")));
    const moved = join(root, "moved");
    await rename(join(root, "native"), moved);
    const invoke = (event: object) => {
      const run = spawnSync(process.execPath, [join(moved, "hooknostic/hooknostic.mjs")], {
        cwd: root,
        encoding: "utf8",
        input: JSON.stringify({ session_id: "s", cwd: root, ...event }),
        timeout: 20_000,
      });
      expect(run.status, run.stderr).toBe(0);
      return JSON.parse(run.stdout);
    };
    expect(invoke({ hook_event_name: "SessionStart", source: "resume" })).toEqual(reply(await realpath(moved)));
    expect(invoke({ hook_event_name: "UserPromptSubmit", prompt: "why" })).toMatchObject({
      decision: "block",
      reason: "denied",
    });
  }, 60_000);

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
        sessionBridge: { ...codex.sessionBridge!, nativeCompanion: { ...companion, validatedOn } },
      };
      const result = await build({ registry: { codex: limited } });
      expect(result.report.diagnostics).toContainEqual(
        expect.objectContaining({ code: "HN205", message: expect.stringContaining("No verified native dispatcher") }),
      );
      expect(result.report.targets.editor?.projection?.bridge?.route).toBe("unavailable");
      await expect(readFile(marker)).rejects.toMatchObject({ code: "ENOENT" });
    }
  });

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
