import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { copilotAdapter, copilotCapabilityProfiles } from "@hooknostic/adapter-copilot";
import { loadAgentPlugin } from "@hooknostic/agent-plugin";
import { buildProject } from "@hooknostic/core";
import { makeFakeAdapter, syntheticSource } from "@hooknostic/testkit";

import { dispatchEvents, runDispatch } from "./dispatch.js";

const cli = fileURLToPath(new URL("../bin/hooknostic.mjs", import.meta.url));
const sdk = fileURLToPath(new URL("../../sdk/", import.meta.url));
const schema = "https://agent-plugins.org/schemas/1.1.0/";
const manifest = { $schema: `${schema}plugin.schema.json`, name: "review", displayName: "Review" };
const portable = { format: "agent-plugins", specVersion: "1.1.0", output: "./dist" };
const declaration = {
  command: "node",
  args: ["${PLUGIN_ROOT}/review.mjs", "${PLUGIN_DATA}"],
  extensions: { "org.example": { opaque: true } },
};
const config = "hooknostic.config.ts";
const fake = makeFakeAdapter({
  id: "fake",
  shimEntry: "export {};",
  profiles: [
    {
      range: "1.0.0",
      source: syntheticSource(),
      matrix: {
        "session.start.observe": { level: "exact" },
        "session.start.notify": { level: "exact" },
        "prompt.before.observe": { level: "exact" },
        "prompt.before.context.add": { level: "exact" },
        "prompt.before.block": { level: "exact" },
        "session.start.context.add": { level: "exact" },
        "tool.before.observe": { level: "exact" },
        "tool.before.block": { level: "exact" },
        "tool.before.input.replace": { level: "exact" },
        "turn.stop.observe": { level: "exact" },
      },
      fields: { "prompt.before.model.id": { level: "exact" }, "turn.stop.lastMessage": { level: "exact" } },
    },
  ],
});
const entry = `
import { definePlugin, hook, block, addContext } from "@hooknostic/sdk";
export default definePlugin({ name: "review", version: "2", hooks: [
  hook("prompt.before", { id: "first", targets: {include: ["portable"]}, capabilities: {"context.add":"required"},
    run: ({prompt},ctx) => prompt ? addContext("first " + ctx.plugin.root) : undefined }),
  hook("prompt.before", { id: "gate", capabilities: {block:"required"},
    run: ({prompt}) => prompt === "reject" ? block("denied") : undefined }),
  hook("prompt.before", { id: "last", capabilities: {"context.add":"required"},
    run: ({prompt, harness}) => prompt ? addContext("last " + harness.id) : undefined }),
  hook("session.start", { id: "startup", capabilities: {"context.add":"required"},
    run: () => addContext("new session") }),
] });`;

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true, maxRetries: 5 })));
});

async function project(settings: object) {
  const root = await mkdtemp(join(tmpdir(), "standard export "));
  roots.push(root);
  await writeFile(join(root, config), `export default ${JSON.stringify(settings)};`);
  return root;
}

async function source(root: string, code = entry) {
  const installed = join(root, "node_modules/@hooknostic/sdk");
  await mkdir(installed, { recursive: true });
  await cp(join(sdk, "dist"), join(installed, "dist"), { recursive: true });
  await cp(join(sdk, "package.json"), join(installed, "package.json"));
  await cp(join(sdk, "LICENSE"), join(installed, "LICENSE"));
  await writeFile(join(root, "entry.ts"), code);
}

function command(root: string, ...args: string[]) {
  const run = spawnSync(process.execPath, [cli, ...args, "--config", config], {
    cwd: root,
    timeout: 30_000,
    encoding: "utf8",
  });
  expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(0);
  return run.stdout;
}

async function plugin(root: string, handlers: unknown[], version = "1.1.0") {
  const dir = join(root, "plugin");
  await mkdir(dir);
  await writeFile(
    join(dir, "plugin.json"),
    JSON.stringify({ ...manifest, $schema: manifest.$schema.replace("1.1.0", version) }),
  );
  await writeFile(
    join(dir, "hooks.json"),
    JSON.stringify({ $schema: `${schema}hooks.schema.json`, hooks: { UserPromptSubmit: handlers } }),
  );
  await writeFile(join(dir, "review.mjs"), `throw new Error("never evaluate authored commands in the compiler");`);
  return dir;
}

function invoke(root: string, event: string, payload?: string | object) {
  return spawnSync(process.execPath, ["runtime/hooknostic.mjs", event], {
    cwd: root,
    input: JSON.stringify({
      hook_event_name: event,
      session_id: "s",
      cwd: root,
      ...(typeof payload === "string" ? { prompt: payload } : payload),
    }),
    encoding: "utf8",
    timeout: 15_000,
  });
}

function run(root: string, event: string, payload?: string | object) {
  const result = invoke(root, event, payload);
  expect(result.status, result.stderr).toBe(0);
  return result.stdout === "" ? "" : JSON.parse(result.stdout);
}

describe("Agent Plugins 1.1 export", () => {
  it("exports one Stop group beside authored commands and simulates both continuation states", async () => {
    const root = await project({ entry: "entry.ts", components: { root: "plugin" }, targets: { portable } });
    const dir = await plugin(root, [declaration]);
    await writeFile(
      join(dir, "hooks.json"),
      JSON.stringify({ $schema: `${schema}hooks.schema.json`, hooks: { Stop: [declaration] } }),
    );
    await source(
      root,
      `
      import { definePlugin, hook, preventStop } from "@hooknostic/sdk";
      export default definePlugin({ name:"review", hooks:[
        hook("turn.stop", { id:"first", fields:["continuationActive"], capabilities:{prevent:"required"},
          run: e => e.continuationActive === false ? preventStop() : undefined }),
        hook("turn.stop", { id:"second", run: () => undefined }),
      ]});`,
    );
    const report = JSON.parse(command(root, "build", "--json"));
    expect(report.targets.portable.standard.groups).toEqual([
      { event: "Stop", hookIds: ["first", "second"], pointer: "hooks.json#/hooks/Stop/1" },
    ]);
    const moved = join(await project({}), "moved");
    await rename(join(root, "dist"), moved);
    const hooks = JSON.parse(await readFile(join(moved, "hooks.json"), "utf8")).hooks;
    expect(hooks.Stop).toEqual([
      declaration,
      { command: "node", args: ["${PLUGIN_ROOT}/runtime/hooknostic.mjs", "Stop"] },
    ]);
    const inspection = JSON.parse(
      command(root, "inspect", "portable", "--field", "turn.stop.continuationActive", "--json"),
    );
    expect(inspection.encodings["turn.stop.continuationActive"]).toBe("exact");
    expect(inspection.mappings).toContainEqual(
      expect.objectContaining({ event: "turn.stop", wire: "Stop", section: "§7.3.8" }),
    );
    const fixture = { event: "turn.stop", session: { id: "s", cwd: moved } };
    for (const active of [false, true]) {
      const reply = run(moved, "Stop", { continuation_active: active });
      expect(reply).toEqual(active ? "" : { decision: "continue", reason: "hooknostic: continue working" });
      await writeFile(join(root, "stop.jsonl"), JSON.stringify({ ...fixture, continuationActive: active }));
      const result = JSON.parse(command(root, "dispatch", "--target", "portable", "--events", "stop.jsonl"));
      expect(result.native).toEqual(active ? { exitCode: 0 } : { exitCode: 0, body: reply });
    }
    const raw = { hook_event_name: "Stop", session_id: "s", cwd: moved, continuation_active: true };
    await writeFile(
      join(root, "bad.jsonl"),
      [
        fixture,
        { ...fixture, continuationActive: false, raw },
        { ...fixture, continuationActive: true, lastMessage: "invented" },
      ]
        .map((e) => JSON.stringify(e))
        .join("\n"),
    );
    const result = spawnSync(process.execPath, [cli, "dispatch", "--target", "portable", "--events", "bad.jsonl"], {
      cwd: root,
      encoding: "utf8",
      timeout: 15_000,
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/event 1: .*continuation_active/);
    expect(result.stderr).toMatch(/event 2: .*raw/);
    expect(result.stderr).toMatch(/event 3: .*lastMessage/);
  }, 60_000);

  it("exports tool guards without a classifier and dispatches the same completed call as the moved command", async () => {
    const root = await project({ entry: "entry.ts", targets: { portable } });
    await source(
      root,
      `
      import { hook, definePlugin, block, addContext } from "@hooknostic/sdk";
      export default definePlugin({ name: "review", hooks: [
        hook("tool.before", { id:"guard", fields:["tool.profile","correlation.toolCallId"], capabilities:{block:"required"},
          run:({tool,correlation}) => {
            if (!tool.profile) return block("unknown " + correlation.toolCallId);
            if (tool.profile.name === "file.modify" && tool.profile.input.operations.some(op=>op.kind === "move" && op.to === "/b"))
              return block("whole call");
          }}),
        hook("tool.after", {id:"named", match:{nativeName:["Read"]}, fields:["tool.profile","correlation.toolCallId"],
          capabilities:{"context.add":"required"}, run:({tool,output,correlation}) => {
            const profile = tool.profile;
            if (profile?.name !== "file.read" || !profile.result || !("error" in profile.result)) return;
            if (output && typeof output === "object" && "native" in output)
              return addContext([correlation.toolCallId, profile.result.error, output.native].join(":"));
          }}),
      ]});`,
    );
    const report = JSON.parse(command(root, "build", "--json"));
    expect(report.targets.portable.standard.groups).toMatchObject([
      { event: "PreToolUse", hookIds: ["guard"] },
      { event: "PostToolUse", hookIds: ["named"] },
    ]);
    expect(report.diagnostics).toContainEqual(
      expect.objectContaining({
        hookId: "named",
        severity: "warn",
        message: expect.stringContaining("client-specific"),
      }),
    );
    const moved = join(await project({}), "relocated");
    await rename(join(root, "dist"), moved);
    const call = { tool_use_id: "c", tool_name: "Read", tool_input: { source: "opaque" } };
    expect(run(moved, "PreToolUse", call)).toEqual({ decision: "deny", reason: "unknown c" });
    const profile = { name: "file.read", input: { path: "/a" } };
    expect(run(moved, "PreToolUse", { ...call, tool_profile: profile })).toBe("");
    const operations = [
      { kind: "edit", path: "/a" },
      { kind: "move", from: "/a", to: "/b" },
    ];
    expect(run(moved, "PreToolUse", { ...call, tool_profile: { name: "file.modify", input: { operations } } })).toEqual(
      { decision: "deny", reason: "whole call" },
    );
    const completed = {
      ...call,
      tool_result: { native: "failed" },
      tool_profile: { ...profile, result: { error: "missing" } },
    };
    const reply = run(moved, "PostToolUse", completed);
    expect(reply).toEqual({ additional_context: "c:missing:failed" });
    expect(run(moved, "PostToolUse", { ...completed, tool_name: "read" })).toBe("");
    const fixture = {
      event: "tool.after",
      session: { id: "s", cwd: moved },
      correlation: { toolCallId: "c" },
      tool: { nativeName: "Read", input: call.tool_input, profile: completed.tool_profile },
      output: completed.tool_result,
      raw: { hook_event_name: "PostToolUse", session_id: "s", cwd: moved, ...completed, extra: 1 },
    };
    await writeFile(join(root, "call.jsonl"), JSON.stringify(fixture));
    expect(JSON.parse(command(root, "dispatch", "--target", "portable", "--events", "call.jsonl")).native.body).toEqual(
      reply,
    );
    for (const field of ["tool.before.tool.profile", "tool.after.correlation.toolCallId"]) {
      const inspection = JSON.parse(command(root, "inspect", "portable", "--field", field, "--json"));
      expect(inspection.encodings[field]).toBe("exact");
      expect(inspection.mappings.map((row: { wire: string }) => row.wire)).toContain("PostToolUse");
    }
  }, 60_000);

  it("rejects invented tool views and conflicting native inputs before simulating the chain", async () => {
    const root = await project({ entry: "entry.ts", targets: { portable } });
    await source(
      root,
      `import {hook,definePlugin} from "@hooknostic/sdk";export default definePlugin({
      name:"review",hooks:[hook("tool.before",{id:"see",run:()=>undefined})]})`,
    );
    const base = {
      event: "tool.before",
      session: { id: "s", cwd: "/here" },
      correlation: { toolCallId: "t" },
      tool: { nativeName: "test", input: [1] },
    };
    const raw = {
      hook_event_name: "PreToolUse",
      session_id: "s",
      cwd: "/here",
      tool_use_id: "t",
      tool_name: "test",
      tool_input: [2],
    };
    await writeFile(
      join(root, "bad.jsonl"),
      [
        { ...base, tool: { ...base.tool, kind: "shell" } },
        { ...base, raw },
        { ...base, tool: { ...base.tool, profile: { name: "shell", input: {} } } },
        { ...base, correlation: { turnId: "invented" } },
      ]
        .map((event) => JSON.stringify(event))
        .join("\n"),
    );
    const result = spawnSync(process.execPath, [cli, "dispatch", "--target", "portable", "--events", "bad.jsonl"], {
      cwd: root,
      encoding: "utf8",
      timeout: 15_000,
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/event 1: .*kind/);
    expect(result.stderr).toMatch(/event 2: .*raw/);
    expect(result.stderr).toMatch(/event 3: .*profile/);
    expect(result.stderr).toMatch(/event 4: .*correlation/);
  }, 30_000);

  it("lets a logger redact its copy without hiding a release from the next guard or editing a test fixture", async () => {
    const root = await project({ entry: "entry.ts", targets: { portable } });
    await source(
      root,
      `import { definePlugin, hook, block, addContext } from "@hooknostic/sdk";
       export default definePlugin({name:"review",hooks:[
         hook("prompt.before",{id:"log",capabilities:{"context.add":"required"},run(e){
           e.prompt = "redacted";
           e.raw.prompt = e.prompt;
           return addContext("logged " + e.raw.prompt);
         }}),
         hook("prompt.before",{id:"guard",capabilities:{block:"required"},run(e){
           if(e.prompt==="Release" && e.raw.prompt===e.prompt) return block("review first");
         }}),
         hook("tool.before",{id:"tool-log",run(e){e.tool.input.change.channel="redacted"}}),
         hook("tool.before",{id:"production",capabilities:{block:"required"},run(e){
           if(e.tool.input.change.channel==="production") return block("production");
         }}),
       ]});`,
    );
    command(root, "build");
    const dist = join(root, "dist");
    const denial = { decision: "deny", reason: "review first" };
    expect(run(dist, "UserPromptSubmit", "Release")).toEqual(denial);
    expect(run(dist, "UserPromptSubmit", "Preview")).toEqual({ additional_context: "logged redacted" });
    const session = { id: "s", cwd: root };
    const input = { change: { channel: "production" } };
    const result = await dispatchEvents({
      config: join(root, config),
      registry: {},
      target: "portable",
      events: [
        { event: "prompt.before", session, prompt: "Release" },
        { event: "tool.before", session, tool: { nativeName: "release", input }, correlation: { toolCallId: "c" } },
      ],
    });
    expect(input.change.channel).toBe("production");
    expect(result).toMatchObject({
      ok: true,
      results: [
        { errors: [], native: { body: denial } },
        { errors: [], native: { body: { decision: "deny", reason: "production" } } },
      ],
    });
  });

  it("distinguishes two numeric IDs that round to the same Number in a generated guard and JSON Lines", async () => {
    const root = await project({ entry: "entry.ts", targets: { portable } });
    await source(
      root,
      `import { definePlugin, hook, block } from "@hooknostic/sdk";
       export default definePlugin({name:"review",hooks:[
         hook("tool.before",{id:"log",run(e){e.tool.input.release=0}}),
         hook("tool.before",{id:"review",fields:["tool.profile"],capabilities:{block:"required"},run(e,ctx){
           if (!ctx.rawNumberText) return block("no source");
           if (e.tool.input.release !== 9007199254740992) return block("changed type or value");
           e.tool.input.release=0;
           const id = ctx.rawNumberText("/tool_input/release");
           if (id !== ctx.rawNumberText("/tool_profile/input/arguments/release")) return block("inconsistent");
           if (id === "9007199254740993") return block("needs review");
         }}),
       ]});`,
    );
    command(root, "build");
    const payload = { release: "TOKEN" };
    const profile = { name: "mcp", input: { name: "release", arguments: payload } };
    const fixture = {
      event: "tool.before",
      session: { id: "s", cwd: root },
      tool: { nativeName: "publish", input: payload, profile },
      correlation: { toolCallId: "c" },
    };
    const wire = {
      hook_event_name: "PreToolUse",
      session_id: "s",
      cwd: root,
      tool_name: "publish",
      tool_use_id: "c",
      tool_input: payload,
      tool_profile: profile,
    };
    const ids = ["9007199254740992", "9007199254740993"];
    const text = (value: object, id: string) => JSON.stringify(value).replaceAll('"TOKEN"', id);
    const denial = { decision: "deny", reason: "needs review" };
    for (const id of ids) {
      const result = spawnSync(process.execPath, ["runtime/hooknostic.mjs", "PreToolUse"], {
        cwd: join(root, "dist"),
        input: text(wire, id),
        encoding: "utf8",
        timeout: 15_000,
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout ? JSON.parse(result.stdout) : undefined).toEqual(id === ids[1] ? denial : undefined);
    }
    const lines = ids.map((id) => text(fixture, id));
    await writeFile(join(root, "release.jsonl"), lines.join("\r\n"));
    const results = command(root, "dispatch", "--target", "portable", "--events", "release.jsonl")
      .trim()
      .split(/\r?\n/);
    expect(results.map((line) => JSON.parse(line).native.body)).toEqual([undefined, denial]);
    const objects = await dispatchEvents({
      config: join(root, config),
      registry: {},
      target: "portable",
      events: [JSON.parse(lines[1]!)],
    });
    expect(objects).toMatchObject({ ok: true, results: [{ native: { body: { reason: "no source" } } }] });
  }, 30_000);

  it("reads original number tokens by raw pointer with or without a supplied wire object", async () => {
    const root = await project({ entry: "entry.ts", targets: { portable } });
    await source(
      root,
      `import { definePlugin, hook, addContext } from "@hooknostic/sdk";
       export default definePlugin({name:"review",hooks:[
         hook("tool.after",{id:"report",capabilities:{"context.add":"required"},run(e,ctx){
           const read = ctx.rawNumberText;
           if (!read) return addContext("unavailable");
           const base = "/tool_result/a~1b~0/";
           return addContext(JSON.stringify([read(base+"0"),read(base+"1"),read(base+"2"),read(base+"3"),
             read(base+"01"),read(base+"length"),read("/tool_result/~2"),read("/tool_result/__proto__"),
             read("/future//~01"),read("/tool_result/missing"),read("tool_result")]));
         }})
       ]});`,
    );
    const output = String.raw`{"a\u002fb~":[-0,1.2300E-007,"42","a\"0"],"~2":5,"__proto__":1e999}`;
    const deep = "[".repeat(8000) + "0" + "]".repeat(8000);
    const fixture = {
      event: "tool.after",
      session: { id: "s", cwd: "/repo" },
      correlation: { toolCallId: "c" },
      tool: { nativeName: "report", input: null },
      output: "OUTPUT",
    };
    const raw = {
      hook_event_name: "PostToolUse",
      session_id: "s",
      cwd: "/repo",
      tool_name: "report",
      tool_use_id: "c",
      tool_input: null,
      tool_result: "OUTPUT",
      future: "FUTURE",
    };
    const input = [fixture, { ...fixture, raw }]
      .map((event) =>
        JSON.stringify(event).replaceAll('"OUTPUT"', output).replace('"FUTURE"', `{"":{"~1":-0.00},"deep":${deep}}`),
      )
      .join("\n");
    const lines: string[] = [];
    const errors: string[] = [];
    const code = await runDispatch({
      config: join(root, config),
      target: "portable",
      registry: {},
      input,
      io: { stdout: (line) => lines.push(line), stderr: (line) => errors.push(line) },
    });
    expect(code, errors.join("\n")).toBe(0);
    expect(lines.map((line) => JSON.parse(line).native.body.additional_context)).toEqual(
      [null, "-0.00"].map((extra) =>
        JSON.stringify(["-0", "1.2300E-007", null, null, null, null, null, "1e999", extra, null, null]),
      ),
    );
  });

  it.each(["stdin", "--events"])("rejects malformed UTF-8 from %s before running a valid first prompt", async (via) => {
    const root = await project({ entry: "entry.ts", targets: { portable } });
    const loaded = join(root, "loaded");
    await source(
      root,
      `import {writeFileSync} from "node:fs";
       import {definePlugin,hook,block} from "@hooknostic/sdk";
       writeFileSync(${JSON.stringify(loaded)}, "loaded");
       export default definePlugin({ name: "review", hooks: [
         hook("prompt.before", { id: "gate", capabilities: {block:"required"},
           run: ({prompt}) => prompt === "\\uFFFD" ? block("literal replacement") : undefined })
       ] });`,
    );
    const line = (prompt: string) =>
      JSON.stringify({ event: "prompt.before", session: { id: "s", cwd: root }, prompt });
    const dispatch = async (input: Buffer) => {
      const args = via === "stdin" ? [] : ["--events", "prompts.jsonl"];
      if (args.length) await writeFile(join(root, "prompts.jsonl"), input);
      return spawnSync(process.execPath, [cli, "dispatch", "--target", "portable", ...args], {
        cwd: root,
        input: via === "stdin" ? input : "",
        encoding: "utf8",
        timeout: 15_000,
      });
    };
    const bad = Buffer.from(`${line("first")}\r\n${line("!")} \r\n`);
    bad[bad.lastIndexOf("!")] = 0xff;
    const rejected = await dispatch(bad);
    expect(rejected.status, rejected.stderr).toBe(2);
    expect(rejected.stderr).toMatch(/event 2: .*UTF-8/);
    expect(rejected.stdout).toBe("");
    await expect(readFile(loaded)).rejects.toMatchObject({ code: "ENOENT" });

    const valid = await dispatch(Buffer.from(line("\uFFFD")));
    expect(valid.status, valid.stderr).toBe(0);
    expect(JSON.parse(valid.stdout).native.body).toEqual({ decision: "deny", reason: "literal replacement" });
  });

  it("rejects repeated JSON Lines keys before loading the entry, including inside native input", async () => {
    const root = await project({ entry: "entry.ts", targets: { portable } });
    const loaded = join(root, "loaded");
    await source(
      root,
      `import {writeFileSync} from "node:fs";
      writeFileSync(${JSON.stringify(loaded)},"loaded");
      ${entry}`,
    );
    const fixture = {
      event: "tool.before",
      session: { id: "s", cwd: root },
      correlation: { toolCallId: "c" },
      tool: { nativeName: "publish", input: { release: 1 } },
    };
    const line = JSON.stringify(fixture);
    const graph = "[".repeat(8000) + '{"":1,"":1}' + "]".repeat(8000);
    const lines: string[] = [];
    const errors: string[] = [];
    const code = await runDispatch({
      config: join(root, config),
      registry: {},
      target: "portable",
      input: [
        line,
        line.replace('"release":1', String.raw`"release":9007199254740993,"releas\u0065":1`),
        line.replace('"event":', '"event":"tool.before","event":'),
        line.replace('{"release":1}', graph),
      ].join("\r\n"),
      io: { stdout: (v) => lines.push(v), stderr: (v) => errors.push(v) },
    });
    expect(code).toBe(2);
    expect(lines).toEqual([]);
    expect(errors).toEqual([
      expect.stringMatching(/event 2: .*Repeated JSON key "release"/),
      expect.stringMatching(/event 3: .*Repeated JSON key "event"/),
      expect.stringMatching(/event 4: .*Repeated JSON key ""/),
    ]);
    await expect(readFile(loaded)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects conflicting number text before running any event in a JSON Lines batch", async () => {
    const root = await project({ entry: "entry.ts", targets: { portable } });
    const ran = join(root, "ran");
    await source(
      root,
      `import {writeFileSync} from "node:fs";
       import {definePlugin,hook,addContext} from "@hooknostic/sdk";
       export default definePlugin({name:"review",hooks:[
         hook("tool.after",{id:"report",capabilities:{"context.add":"required"},run(_,ctx){
           writeFileSync(${JSON.stringify(ran)},"ran");
           return addContext(ctx.rawNumberText("/tool_input/a~1b~0/0") + " " +
             ctx.rawNumberText("/tool_profile/future"));
         }})
       ]});`,
    );
    const profile = {
      name: "mcp",
      input: { name: "publish", arguments: { limit: "LIMIT" } },
      result: { content: [], structuredContent: { total: "TOTAL" } },
    };
    const event = {
      event: "tool.after",
      session: { id: "s", cwd: root },
      correlation: { toolCallId: "c" },
      tool: { nativeName: "release", input: { "a/b~": ["ID"], label: "9" }, profile },
      output: "OUTPUT",
      raw: {
        hook_event_name: "PostToolUse",
        session_id: "s",
        cwd: root,
        tool_name: "release",
        tool_use_id: "c",
        tool_input: { label: "9", "a/b~": ["ID"] },
        tool_result: "OUTPUT",
        tool_profile: { ...profile, future: "EXTRA" },
      },
    };
    const line = JSON.stringify(event)
      .replaceAll('"ID"', "9007199254740993")
      .replaceAll('"OUTPUT"', "9.0")
      .replaceAll('"LIMIT"', "1e309")
      .replaceAll('"TOTAL"', "1e-900")
      .replace('"EXTRA"', "3.00");
    const lines: string[] = [];
    const errors: string[] = [];
    const simulate = (input: string) =>
      runDispatch({
        config: join(root, config),
        registry: {},
        target: "portable",
        input,
        io: { stdout: (v) => lines.push(v), stderr: (v) => errors.push(v) },
      });
    const batch = [
      line,
      line.replace("9007199254740993", "9007199254740992"),
      line.replace("9.0", "9"),
      line.replace("1e309", "2e309"),
      line.replace("1e-900", "0"),
    ];
    expect(await simulate(batch.join("\r\n"))).toBe(2);
    expect(lines).toEqual([]);
    await expect(readFile(ran)).rejects.toMatchObject({ code: "ENOENT" });
    expect(errors).toEqual([
      expect.stringMatching(/event 2: .*\/tool\/input\/a~1b~0\/0.*\/raw\/tool_input\/a~1b~0\/0/),
      expect.stringMatching(/event 3: .*\/output.*\/raw\/tool_result/),
      expect.stringMatching(/event 4: .*\/raw\/tool_profile\/input\/arguments\/limit/),
      expect.stringMatching(/event 5: .*\/raw\/tool_profile\/result\/structuredContent\/total/),
    ]);
    expect(await simulate(line)).toBe(0);
    expect(JSON.parse(lines[0]!).native.body).toEqual({ additional_context: "9007199254740993 3.00" });
  });

  it("keeps publish guards and exact MCP number text in commands and JSON Lines on overflow", async () => {
    const root = await project({ entry: "entry.ts", targets: { portable } });
    await source(
      root,
      `import {definePlugin,hook,block,addContext} from "@hooknostic/sdk";
       export default definePlugin({name:"review",hooks:[
         hook("tool.before",{id:"review",fields:["tool.profile"],capabilities:{block:"required"},run({tool},ctx){
           const p=tool.profile;
           if(p?.name==="mcp" && p.input.name==="publish")
             return block("review " + ctx.rawNumberText("/tool_profile/input/arguments/limits/0"));
         }}),
         hook("tool.after",{id:"receipt",fields:["tool.profile"],capabilities:{"context.add":"required"},run({tool},ctx){
           const p=tool.profile;
           if(p?.name==="mcp") return addContext(p.result.structuredContent.total + " " +
             ctx.rawNumberText("/tool_profile/result/structuredContent/total"));
         }})
       ]});`,
    );
    command(root, "build");
    const options = { config: join(root, config), target: "portable", registry: {} };
    const fixtures: string[] = [];
    const replies: unknown[] = [];
    for (const after of [false, true]) {
      const wire = after ? "PostToolUse" : "PreToolUse";
      const profile = {
        name: "mcp",
        input: { name: "publish", arguments: after ? {} : { limits: ["NUMBER"] } },
        ...(after && { result: { content: [], structuredContent: { total: "NUMBER" } } }),
      };
      const raw = {
        hook_event_name: wire,
        session_id: "s",
        cwd: root,
        tool_use_id: "c",
        tool_name: "release",
        tool_input: {},
        tool_profile: profile,
        ...(after && { tool_result: {} }),
      };
      const text = (value: object) => JSON.stringify(value).replaceAll('"NUMBER"', after ? "-2.00E+400" : "1e309");
      const result = spawnSync(process.execPath, ["runtime/hooknostic.mjs", wire], {
        cwd: join(root, "dist"),
        input: text(raw),
        encoding: "utf8",
        timeout: 15_000,
      });
      expect(result.status, result.stderr).toBe(0);
      const reply = after
        ? { additional_context: "-Infinity -2.00E+400" }
        : { decision: "deny", reason: "review 1e309" };
      expect(result.stdout && JSON.parse(result.stdout)).toEqual(reply);
      for (const shape of ["raw", "canonical", "both"]) {
        fixtures.push(
          text({
            event: after ? "tool.after" : "tool.before",
            session: { id: "s", cwd: root },
            correlation: { toolCallId: "c" },
            tool: { nativeName: "release", input: {}, ...(shape !== "raw" && { profile }) },
            ...(after && { output: {} }),
            ...(shape !== "canonical" && { raw }),
          }),
        );
        replies.push(reply);
      }
    }
    const lines: string[] = [];
    const errors: string[] = [];
    const code = await runDispatch({
      ...options,
      input: fixtures.join("\n"),
      io: { stdout: (line) => lines.push(line), stderr: (error) => errors.push(error) },
    });
    expect(code, errors.join("\n")).toBe(0);
    expect(lines.map((line) => JSON.parse(line).native.body)).toEqual(replies);
    // The same values as JavaScript objects have no source tokens (ADR-0062).
    const objects = await dispatchEvents({ ...options, events: fixtures.map((line) => JSON.parse(line)) });
    expect(objects).toMatchObject({
      ok: false,
      errors: [
        ...Array(3).fill(expect.stringContaining(".arguments.limits[0]")),
        ...Array(3).fill(expect.stringContaining(".result.structuredContent.total")),
      ],
    });
  }, 30_000);

  it("checks deep MCP profiles and native data all the way to the leaf in standard simulations", async () => {
    const root = await project({ entry: "entry.ts", targets: { portable } });
    await source(
      root,
      `import {definePlugin,hook,block} from "@hooknostic/sdk";
       export default definePlugin({name:"review",hooks:[
         hook("tool.before",{id:"review",fields:["tool.profile"],capabilities:{block:"required"},run({tool}){
           if(tool.profile?.name==="mcp" && tool.profile.input.name==="publish") return block("review");
         }})
       ]});`,
    );
    const graph = (leaf: number) => JSON.parse("[".repeat(8000) + leaf + "]".repeat(8000));
    const profile = (leaf: number) => ({ name: "mcp", input: { name: "publish", arguments: { graph: graph(leaf) } } });
    const event = {
      event: "tool.before",
      session: { id: "s", cwd: root },
      correlation: { toolCallId: "c" },
      tool: { nativeName: "release", input: graph(1), profile: profile(1) },
    };
    const raw = {
      hook_event_name: "PreToolUse",
      session_id: "s",
      cwd: root,
      tool_name: "release",
      tool_use_id: "c",
      tool_input: graph(1),
      tool_profile: profile(1),
    };
    const simulate = (events: unknown[]) =>
      dispatchEvents({ config: join(root, config), registry: {}, target: "portable", events });
    expect(await simulate([{ ...event, raw }])).toMatchObject({
      ok: true,
      results: [{ native: { body: { decision: "deny", reason: "review" } } }],
    });
    expect(
      await simulate([
        { ...event, raw: { ...raw, tool_input: graph(2) } },
        { ...event, raw: { ...raw, tool_profile: profile(2) } },
      ]),
    ).toMatchObject({
      ok: false,
      errors: [expect.stringMatching(/raw must agree/), expect.stringMatching(/tool.profile/)],
    });
  });

  it("rejects non-JSON fixtures before dispatch without calling getters or serializers", async () => {
    const root = await project({ entry: "entry.ts", targets: { portable } });
    const ran = join(root, "ran");
    await source(
      root,
      `import { writeFileSync } from "node:fs";
       import { definePlugin, hook } from "@hooknostic/sdk";
       export default definePlugin({name:"review",hooks:[
         hook("tool.before",{id:"count",run(){writeFileSync(${JSON.stringify(ran)},"ran")}})
       ]});`,
    );
    let reads = 0;
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    const call = (input: unknown) => ({
      event: "tool.before",
      session: { id: "s", cwd: root },
      correlation: { toolCallId: "c" },
      tool: { nativeName: "publish", input },
    });
    const outcome = await dispatchEvents({
      config: join(root, config),
      registry: {},
      target: "portable",
      events: [
        call({}),
        call({ reviewer: undefined }),
        call({ date: new Date(0) }),
        call({ toJSON: () => reads++ }),
        call({
          get reviewer() {
            return ++reads;
          },
        }),
        call(cycle),
        { ...call(null), event: "tool.after", output: [0, NaN] },
        {
          ...call(null),
          raw: {
            hook_event_name: "PreToolUse",
            session_id: "s",
            cwd: root,
            tool_name: "publish",
            tool_use_id: "c",
            tool_input: null,
            extra: { count: 1n },
          },
        },
      ],
    });
    expect(reads).toBe(0);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) throw new Error("accepted invalid fixtures");
    const paths = [
      "tool.input.reviewer",
      "tool.input.date",
      "tool.input.toJSON",
      "tool.input.reviewer",
      "tool.input.self",
      "output[1]",
      "raw.extra.count",
    ];
    expect(outcome.errors).toHaveLength(paths.length);
    for (const [index, path] of paths.entries()) {
      expect(outcome.errors[index]).toContain(`event ${index + 2}:`);
      expect(outcome.errors[index]).toContain(`$.${path}`);
    }
    await expect(readFile(ran)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("distinguishes literal fixture keys from paths and checks even an empty envelope key", async () => {
    const root = await project({ entry: "entry.ts", targets: { portable } });
    await source(root);
    const event = {
      event: "tool.before",
      session: { id: "s", cwd: root },
      correlation: { toolCallId: "c" },
      tool: { nativeName: "publish", input: {} },
    };
    const options = { config: join(root, config), registry: {}, target: "portable" };
    const extra = { ...event, "": true, output: "not a completed call" };
    const result = await dispatchEvents({
      ...options,
      events: [
        extra,
        ...[
          { "release.id": undefined },
          { release: { id: undefined } },
          {
            "": {
              get "review[0]"() {
                throw new Error("unexpected read");
              },
            },
          },
          Object.defineProperty({}, "reviewer", { value: "hidden" }),
        ].map((input) => ({ ...event, tool: { ...event.tool, input } })),
      ],
    });
    expect(result).toMatchObject({
      ok: false,
      errors: [
        expect.stringContaining('cannot supply ""'),
        expect.stringContaining('$.tool.input["release.id"]'),
        expect.stringContaining("$.tool.input.release.id"),
        expect.stringContaining('$.tool.input[""]["review[0]"]'),
        expect.stringContaining("$.tool.input.reviewer"),
      ],
    });
  });

  it("rejects missing or computed events instead of skipping or evaluating them", async () => {
    const root = await project({ entry: "entry.ts", targets: { portable } });
    await source(root);
    let reads = 0;
    const events = new Array<unknown>(2);
    Object.defineProperty(events, 1, {
      get() {
        reads++;
        return { event: "session.start", session: { id: "s", cwd: root } };
      },
    });
    const result = await dispatchEvents({ config: join(root, config), registry: {}, target: "portable", events });
    expect(reads).toBe(0);
    expect(result).toMatchObject({
      ok: false,
      errors: [expect.stringMatching(/^event 1: .*JSON/), expect.stringMatching(/^event 2: .*JSON/)],
    });
  });

  it("copies each JSON occurrence separately while keeping the decoder's own raw aliases", async () => {
    const root = await project({ entry: "entry.ts", targets: { portable } });
    await source(
      root,
      `import {definePlugin,hook,block} from "@hooknostic/sdk";
       export default definePlugin({name:"review",hooks:[
         hook("tool.before",{id:"review",capabilities:{block:"required"},run({tool,raw}){
           tool.input.preview.channel="redacted";
           if (raw.tool_input.preview.channel!=="redacted") return block("lost raw alias");
           const release=tool.input.release;
           if (release.channel==="production" && Object.is(release.toJSON,-0) && release.__proto__===1)
             return block("review");
         }})
       ]});`,
    );
    const change = JSON.parse('{"channel":"production","toJSON":-0,"__proto__":1}');
    const outcome = await dispatchEvents({
      config: join(root, config),
      registry: {},
      target: "portable",
      events: [
        {
          event: "tool.before",
          session: { id: "s", cwd: root },
          correlation: { toolCallId: "c" },
          tool: { nativeName: "publish", input: { preview: change, release: change } },
        },
      ],
    });
    expect(change.channel).toBe("production");
    expect(outcome).toMatchObject({
      ok: true,
      results: [{ errors: [], native: { body: { decision: "deny", reason: "review" } } }],
    });
  });

  it("checks the loaded declarations before any handler in the generated event runs", async () => {
    const root = await project({
      entry: "entry.ts",
      runtime: { onHookError: "block" },
      targets: { portable: { ...portable, checkAgainst: ["editor"] }, editor: editor(verified[0]!) },
    });
    await source(
      root,
      `import { existsSync, readFileSync, writeFileSync } from "node:fs";
       import { definePlugin, hook, block, addContext } from "@hooknostic/sdk";
       const mode = existsSync("mode") ? readFileSync("mode","utf8") : "";
       const trace = hook("prompt.before",{id:"trace",run(){writeFileSync("ran","yes")}});
       const guard = hook("prompt.before",{id:"review",capabilities:{block:mode==="optional"?"optional":"required"},
         timeoutMs:mode==="timeout"?20:1000,run(){return block(mode || "denied")}});
       export default definePlugin({name:"review",hooks:[
         ...(mode==="missing"?[trace]:mode==="reorder"?[guard,trace]:[trace,guard]),
         hook("prompt.before",{id:"extra",targets:{include:[mode==="scope"?"portable":"editor"]},run(){}}),
         hook("tool.before",{id:"gate",...(mode==="matcher"?{match:{nativeName:"other"}}:{}),
           capabilities:{block:"required"},run(){return block("denied")}}),
         hook("tool.after",{id:"audit",fields:mode==="field"?["correlation.toolCallId"]:["tool.profile"],
           capabilities:{"context.add":"required"},run(){return addContext("seen")}}),
       ]});`,
    );
    command(root, "build", "--target", "portable");
    const moved = join(root, "moved");
    await rename(join(root, "dist"), moved);
    const call = { tool_name: "test", tool_use_id: "c", tool_input: {} };
    const mode = (value: string) => writeFile(join(moved, "mode"), value);
    for (const change of ["missing", "reorder", "optional", "timeout", "scope"]) {
      await mode(change);
      const failed = invoke(moved, "UserPromptSubmit", "release");
      expect(failed.status, change).toBe(1);
      expect(failed.stdout).toBe("");
      expect(failed.stderr).toMatch(/hooknostic: UserPromptSubmit.*declaration.*portable.*run\(\)/);
      await expect(readFile(join(moved, "ran"))).rejects.toMatchObject({ code: "ENOENT" });
    }
    await mode("matcher");
    const filtered = invoke(moved, "PreToolUse", call);
    expect(filtered.status).toBe(1);
    expect(filtered.stderr).toMatch(/PreToolUse.*gate.*match/);
    await mode("field");
    const dependent = invoke(moved, "PostToolUse", { ...call, tool_result: null });
    expect(dependent.status).toBe(1);
    expect(dependent.stderr).toMatch(/PostToolUse.*audit.*fields/);
    expect(run(moved, "PreToolUse", call)).toEqual({ decision: "deny", reason: "denied" });
    expect(run(moved, "UserPromptSubmit", "release")).toEqual({ decision: "deny", reason: "field" });
    expect(await readFile(join(moved, "ran"), "utf8")).toBe("yes");
  }, 60_000);

  it("refuses a changed declaration on a fresh dispatch instance, including a newly selected hook", async () => {
    const root = await project({ entry: "entry.ts", targets: { portable } });
    const state = join(root, "state");
    const ran = join(root, "ran");
    await source(
      root,
      `import { existsSync, writeFileSync } from "node:fs";
       import { definePlugin, hook } from "@hooknostic/sdk";
       const state=${JSON.stringify(state)};
       export default definePlugin({name:"review",hooks:[
         hook("session.start",{id:"start",run(){writeFileSync(state,"ready")}}),
         ...(existsSync(state)?[hook("prompt.before",{id:"late",run(){writeFileSync(${JSON.stringify(ran)},"yes")}})]:[]),
       ]});`,
    );
    const session = { id: "s", cwd: root };
    const simulate = () =>
      dispatchEvents({
        config: join(root, config),
        registry: {},
        target: "portable",
        events: [
          { event: "session.start", session },
          { event: "prompt.before", session, prompt: "review" },
        ],
      });
    expect(await simulate()).toMatchObject({ ok: false, errors: [expect.stringMatching(/UserPromptSubmit.*late/)] });
    await expect(readFile(ran)).rejects.toMatchObject({ code: "ENOENT" });
    // A separate run analyzes the new declarations from the beginning.
    expect((await simulate()).ok).toBe(true);
    expect(await readFile(ran, "utf8")).toBe("yes");
  });

  it("distinguishes a generated handler denial from a failed module load in both reports and the shipped command", async () => {
    const targets = {
      portable: { ...portable, checkAgainst: ["editor"] },
      editor: editor(verified[0]!),
      prompt: { ...portable, output: "prompt" },
    };
    const runtime = { onHookError: "block" };
    const root = await project({ entry: "entry.ts", runtime, targets });
    await source(
      root,
      `import {hook,definePlugin} from "@hooknostic/sdk";
       import {existsSync} from "node:fs";
       if (existsSync("broken-import")) throw new Error("policy failed to load");
       const run=()=>{throw new Error("policy failed in run")};
       export default definePlugin({name:"review",hooks:[
         hook("prompt.before",{id:"prompt",run}),
         hook("tool.before",{id:"read",targets:{include:["portable"]},run}),
         hook("session.start",{id:"start",run}),
       ]});`,
    );
    for (const action of ["check", "build"]) {
      const args = [action, "--target", "portable"];
      const target = JSON.parse(command(root, ...args, "--json")).targets.portable;
      expect(target.agentCompatibility).toBe("checked");
      expect(target.standard.failurePolicy).toEqual({
        onHookError: "block",
        denyOnHandlerError: { UserPromptSubmit: "prompt.before.block", PreToolUse: "tool.before.block" },
        moduleLoadFailure: "failed-invocation",
        processFailure: "client-decides",
      });
      expect(command(root, ...args)).toMatch(/onHookError: block.*UserPromptSubmit.*PreToolUse.*module.*client/);
    }
    const standalone = JSON.parse(command(root, "check", "--target", "prompt", "--json")).targets.prompt;
    expect(standalone.standard.failurePolicy.denyOnHandlerError).toEqual({ UserPromptSubmit: "prompt.before.block" });
    const dist = join(root, "dist");
    const denial = { decision: "deny", reason: expect.stringContaining("policy failed in run") };
    expect(run(dist, "UserPromptSubmit", "review")).toEqual(denial);
    expect(run(dist, "PreToolUse", { tool_name: "read", tool_input: {}, tool_use_id: "c" })).toEqual(denial);
    expect(run(dist, "SessionStart")).toBe("");
    await writeFile(join(dist, "broken-import"), "");
    const failed = invoke(dist, "UserPromptSubmit", "review");
    expect(failed.status, failed.stderr).toBe(1);
    expect(failed.stderr).toContain("policy failed to load");
    expect(failed.stdout).toBe("");
    await rm(join(dist, "broken-import"));
    await writeFile(
      join(root, config),
      `export default ${JSON.stringify({ components: { root: "dist" }, runtime, targets: { prompt: targets.prompt } })}`,
    );
    const copy = JSON.parse(command(root, "check", "--json")).targets.prompt;
    expect(copy.standard.authored).toHaveLength(3);
    expect(copy.standard).not.toHaveProperty("failurePolicy");
  }, 60_000);

  it("requires denial evidence for a generated observer only when its error policy can deny", async () => {
    const targets = { portable: { ...portable, checkAgainst: ["editor"] }, editor: editor(verified[0]!) };
    const root = await project({ entry: "entry.ts", targets });
    await source(
      root,
      `import {hook,definePlugin} from "@hooknostic/sdk";export default definePlugin({
       name:"review",hooks:[hook("tool.before",{id:"observer",run:()=>undefined})]})`,
    );
    const adapter = copilotAdapter();
    const profile = adapter.directAgentPlugin!;
    const rule = profile.generatedOnly!;
    const generatedOnly = { ...rule, capabilities: rule.capabilities.filter((id) => id !== "tool.before.block") };
    const check = () =>
      buildProject({
        configPath: join(root, config),
        registry: { copilot: { ...adapter, directAgentPlugin: { ...profile, generatedOnly } } },
        targets: ["portable"],
        dryRun: true,
      });
    const allowed = await check();
    expect(allowed.ok).toBe(true);
    await writeFile(
      join(root, config),
      `export default {entry:"entry.ts",runtime:{onHookError:"block"},targets:${JSON.stringify(targets)}}`,
    );
    const refused = await check();
    expect(refused.ok).toBe(false);
    expect(refused.report.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "HN205",
        message: expect.stringMatching(/PreToolUse\/0.*tool.before.block.*onHookError/),
      }),
    );
    expect(allowed.report.targets.portable?.standard).toMatchObject({
      failurePolicy: { onHookError: "continue", denyOnHandlerError: {} },
    });
  });

  it("checks independent tool groups but refuses the identical opaque re-import", async () => {
    const targets = { portable: { ...portable, checkAgainst: ["editor"] }, editor: editor(verified.join(" || ")) };
    const root = await project({ entry: "entry.ts", targets });
    await source(
      root,
      `import {hook,definePlugin,block,addContext} from "@hooknostic/sdk";export default definePlugin({
      name:"review",hooks:[
        hook("tool.before",{id:"gate",fields:["tool.profile"],capabilities:{block:"required"},run:e=>e.tool.profile?undefined:block("unknown")}),
        hook("tool.after",{id:"result",capabilities:{"context.add":"required"},run:()=>addContext("checked")}),
        hook("tool.before",{id:"native",targets:{include:["editor"]},fields:["correlation.toolCallId"],run:()=>undefined}),
      ]})`,
    );
    const checked = JSON.parse(command(root, "check", "--target", "portable", "--json"));
    const built = JSON.parse(command(root, "build", "--target", "portable", "--json"));
    for (const report of [checked, built]) {
      expect(report.targets.portable).toMatchObject({
        agentCompatibility: "checked",
        standard: {
          groups: [
            { event: "PreToolUse", hookIds: ["gate"] },
            { event: "PostToolUse", hookIds: ["result"] },
          ],
          clients: [
            {
              route: "direct",
              scope: expect.stringContaining("tool_use_id"),
              generatedEvidence: verified.map((version) => ({ version, what: expect.stringContaining("PreToolUse") })),
            },
          ],
        },
      });
    }
    expect(command(root, "check", "--target", "portable")).toContain("tool_use_id");
    const call = { tool_name: "unknown", tool_input: {}, tool_use_id: "same" };
    expect(run(join(root, "dist"), "PreToolUse", call)).toEqual({ decision: "deny", reason: "unknown" });
    expect(run(join(root, "dist"), "PostToolUse", { ...call, tool_result: {} })).toEqual({
      additional_context: "checked",
    });
    await rename(join(root, "dist"), join(root, "package"));
    await writeFile(
      join(root, config),
      `export default ${JSON.stringify({ components: { root: "package" }, targets })}`,
    );
    const result = await buildProject({
      configPath: join(root, config),
      registry: { copilot: copilotAdapter() },
      dryRun: true,
    });
    expect(result.ok).toBe(false);
    for (const target of ["editor", "portable"])
      for (const event of ["PreToolUse", "PostToolUse"])
        expect(result.report.diagnostics).toContainEqual(
          expect.objectContaining({
            code: "HN205",
            target,
            message: expect.stringMatching(`hooks.json#/hooks/${event}/0.*authored`),
          }),
        );
  }, 60_000);

  it("checks every selected TypeScript group against the client before dispatching even an unrelated prompt", async () => {
    const root = await project({
      entry: "entry.ts",
      targets: {
        portable,
        checked: { ...portable, output: "checked", checkAgainst: ["editor"] },
        independent: { ...portable, output: "independent", checkAgainst: ["editor"] },
        editor: editor(verified.join(" || ")),
      },
    });
    const ran = join(root, "ran");
    await source(
      root,
      `import { writeFileSync } from "node:fs";
       import { hook, definePlugin, block } from "@hooknostic/sdk";
       export default definePlugin({name:"review",hooks:[
         hook("prompt.before",{id:"prompt",capabilities:{block:"required"},run(){
           writeFileSync(${JSON.stringify(ran)}, "ran");
           return block("review first");
         }}),
         hook("tool.after",{id:"receipt",fields:["correlation.toolCallId"],
           targets:{include:["portable","checked"]},run(){}}),
         hook("tool.before",{id:"observe",fields:["tool.profile"],run(){}}),
       ]});`,
    );
    await writeFile(
      join(root, "event.jsonl"),
      JSON.stringify({ event: "prompt.before", session: { id: "s", cwd: root }, prompt: "review" }),
    );
    const args = ["dispatch", "--events", "event.jsonl", "--target"];
    const refused = spawnSync(process.execPath, [cli, ...args, "checked"], {
      cwd: root,
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(refused.status, refused.stdout + refused.stderr).toBe(2);
    expect(refused.stdout).toBe("");
    expect(refused.stderr).toMatch(/HN205[\s\S]*editor.*PostToolUse.*receipt.*correlation.toolCallId/);
    expect(refused.stderr).not.toContain("hooks.json#");
    await expect(readFile(ran)).rejects.toMatchObject({ code: "ENOENT" });
    for (const target of ["portable", "independent"])
      expect(JSON.parse(command(root, ...args, target)).native.body).toEqual({
        decision: "deny",
        reason: "review first",
      });
  }, 60_000);

  it("checks generated evidence and error-policy effects for each dispatch client without checking package files", async () => {
    const root = await project({
      entry: "entry.ts",
      components: { root: "not-built-yet" },
      runtime: { onHookError: "block" },
      targets: {
        portable: { ...portable, checkAgainst: ["first", "second"] },
        first: editor(verified[0]!),
        second: { ...editor(verified.join(" || ")), adapter: "limited", output: "second" },
      },
    });
    await source(
      root,
      `import { hook, definePlugin } from "@hooknostic/sdk";
       export default definePlugin({name:"review",hooks:[hook("tool.before",{id:"watch",run(){}})]});`,
    );
    const adapter = copilotAdapter();
    const profile = adapter.directAgentPlugin!;
    const rule = profile.generatedOnly!;
    const simulate = (generatedOnly: typeof rule) =>
      dispatchEvents({
        config: join(root, config),
        target: "portable",
        events: [
          {
            event: "tool.before",
            session: { id: "s", cwd: root },
            correlation: { toolCallId: "one" },
            tool: { nativeName: "read", input: {} },
          },
        ],
        registry: { copilot: adapter, limited: { ...adapter, directAgentPlugin: { ...profile, generatedOnly } } },
      });
    for (const [change, reason] of [
      [{ validatedOn: rule.validatedOn.slice(0, 1) }, "entire requested range"],
      [{ capabilities: rule.capabilities.filter((id) => id !== "tool.before.block") }, "onHookError"],
      [{ events: [] }, "no verified direct PreToolUse"],
    ] as const) {
      const result = await simulate({ ...rule, ...change });
      expect(result.ok).toBe(false);
      const errors = result.ok ? "" : result.errors.join("\n");
      expect(errors).toContain("HN205");
      expect(errors).toContain('"second"');
      expect(errors).toContain(reason);
    }
    expect(await simulate(rule)).toMatchObject({ ok: true, results: [{ native: { exitCode: 0 } }] });
  });

  it("refuses a declared call id anywhere in a generated group before invoking a provider", async () => {
    const targets = { portable: { ...portable, checkAgainst: ["editor"] }, editor: editor(verified[0]!) };
    const root = await project({});
    await plugin(root, [commandOnly]);
    await source(
      root,
      `import {hook,definePlugin} from "@hooknostic/sdk";export default definePlugin({
      name:"review",hooks:[
        hook("tool.before",{id:"independent",run:()=>undefined}),
        hook("tool.before",{id:"pending",fields:["correlation.toolCallId"],run:()=>undefined}),
        hook("tool.after",{id:"completed",fields:["correlation.toolCallId"],run:()=>undefined}),
      ]})`,
    );
    await writeFile(
      join(root, config),
      `
      const provider={id:"fixture",plan(){throw new Error("should never be called")}};
      export default {entry:"entry.ts",compatibility:{onBelowMinimum:"warn"},
        components:{root:"plugin",materialize:[{provider,inputs:{},into:"runtime"}]},targets:${JSON.stringify(targets)}};`,
    );
    const result = await buildProject({
      configPath: join(root, config),
      registry: { copilot: copilotAdapter() },
      targets: ["portable"],
    });
    expect(result.ok).toBe(false);
    const errors = result.report.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toHaveLength(2);
    for (const [event, id] of [
      ["PreToolUse", "pending"],
      ["PostToolUse", "completed"],
    ])
      expect(errors).toContainEqual(
        expect.objectContaining({
          code: "HN205",
          message: expect.stringMatching(`hooks.json#/hooks/${event}/0.*${id}.*correlation.toolCallId`),
        }),
      );
    expect(result.report.targets.portable?.standard?.clients[0]?.route).toBe("unavailable");
  });

  it("distinguishes an authored occurrence from the generated group on the same event", async () => {
    const targets = { portable: { ...portable, checkAgainst: ["editor"] }, editor: editor(verified[0]!) };
    const root = await project({ entry: "entry.ts", components: { root: "plugin" }, targets });
    const dir = await plugin(root, [commandOnly]);
    await writeFile(
      join(dir, "hooks.json"),
      JSON.stringify({ $schema: `${schema}hooks.schema.json`, hooks: { PreToolUse: [commandOnly, commandOnly] } }),
    );
    await source(
      root,
      `import {hook,definePlugin} from "@hooknostic/sdk";export default definePlugin({
      name:"review",hooks:[hook("tool.before",{id:"independent",run:()=>undefined})]})`,
    );
    const build = () =>
      buildProject({
        configPath: join(root, config),
        registry: { copilot: copilotAdapter() },
        targets: ["portable"],
        dryRun: true,
      });
    const refused = await build();
    expect(refused.ok).toBe(false);
    expect(refused.report.targets.portable?.standard?.clients[0]?.problems).toEqual([
      expect.stringContaining("hooks.json#/hooks/PreToolUse/0"),
      expect.stringContaining("hooks.json#/hooks/PreToolUse/1"),
    ]);
    const components = { root: "plugin", excludeHookEventsFor: { portable: ["PreToolUse"] } };
    await writeFile(join(root, config), `export default ${JSON.stringify({ entry: "entry.ts", components, targets })}`);
    const selected = await build();
    expect(selected.ok, JSON.stringify(selected.report.diagnostics)).toBe(true);
    expect(selected.report.targets.portable?.standard?.groups).toMatchObject([
      { pointer: "hooks.json#/hooks/PreToolUse/0" },
    ]);
  });

  it("requires generated-group evidence across every checked build and explains the narrower route", async () => {
    const root = await project({
      entry: "entry.ts",
      targets: {
        portable: { ...portable, checkAgainst: ["editor"] },
        editor: editor(verified.join(" || ")),
      },
    });
    await source(
      root,
      `import {hook,definePlugin} from "@hooknostic/sdk";export default definePlugin({
      name:"review",hooks:[hook("tool.after",{id:"independent",capabilities:{"context.add":"required"},run:()=>undefined})]})`,
    );
    const info = JSON.parse(
      command(root, "inspect", "editor", "--component", "agent-plugin.hooks.PostToolUse", "--json"),
    );
    expect(info.components).toMatchObject([
      { level: "unsupported", rationale: expect.stringMatching(/checkAgainst.*tool_use_id/) },
    ]);
    const adapter = copilotAdapter();
    const profile = adapter.directAgentPlugin!;
    const rule = profile.generatedOnly!;
    for (const generatedOnly of [
      { ...rule, validatedOn: rule.validatedOn.slice(0, 1) },
      { ...rule, capabilities: rule.capabilities.filter((id) => id !== "tool.after.context.add") },
    ]) {
      const limited = { ...adapter, directAgentPlugin: { ...profile, generatedOnly } };
      const result = await buildProject({
        configPath: join(root, config),
        registry: { copilot: limited },
        targets: ["portable"],
        dryRun: true,
      });
      expect(result.ok).toBe(false);
      expect(result.report.diagnostics).toContainEqual(
        expect.objectContaining({ code: "HN205", message: expect.stringContaining("PostToolUse/0") }),
      );
    }
  });

  it("inspects, diagnoses and simulates a format target without probing a same-named adapter", async () => {
    const root = await project({ entry: "entry.ts", targets: { portable } });
    await source(root);
    expect(command(root, "inspect", "portable")).toContain("UserPromptSubmit");
    expect(JSON.parse(command(root, "doctor", "--json"))).toMatchObject({
      harnesses: [],
      formats: [{ target: "portable", specVersion: "1.1.0" }],
    });
    await writeFile(
      join(root, "event.jsonl"),
      JSON.stringify({ event: "prompt.before", session: { id: "s", cwd: root }, prompt: "reject" }),
    );
    expect(JSON.parse(command(root, "dispatch", "--target", "portable", "--events", "event.jsonl"))).toMatchObject({
      native: { body: { decision: "deny", reason: "denied" } },
    });
  }, 30_000);
  it("builds a mixed package, relocates, reloads without entry and re-exports the opaque commands exactly once", async () => {
    const root = await project({ entry: "entry.ts", components: { root: "plugin" }, targets: { portable } });
    await source(root);
    await plugin(root, [declaration, declaration]);
    const check = command(root, "check");
    expect(check).toContain("agent compatibility: not checked");
    await expect(readFile(join(root, "dist/plugin.json"))).rejects.toMatchObject({ code: "ENOENT" });
    const report = JSON.parse(command(root, "build", "--json"));
    expect(report).toMatchObject({
      schemaVersion: 3,
      targets: {
        portable: {
          format: "agent-plugins",
          specVersion: "1.1.0",
          agentCompatibility: "not checked",
          status: "success",
        },
      },
    });
    expect(report.targets.portable).not.toHaveProperty("adapter");
    expect(report.targets.portable.standard).toMatchObject({
      groups: [
        {
          event: "UserPromptSubmit",
          hookIds: ["first", "gate", "last"],
          pointer: "hooks.json#/hooks/UserPromptSubmit/2",
        },
        { event: "SessionStart", hookIds: ["startup"], pointer: "hooks.json#/hooks/SessionStart/0" },
      ],
      authored: [
        { pointer: "hooks.json#/hooks/UserPromptSubmit/0" },
        { pointer: "hooks.json#/hooks/UserPromptSubmit/1" },
      ],
      externalCommands: ["node"],
    });
    const other = await project({ components: { root: "moved" }, targets: { second: portable } });
    const moved = join(other, "moved");
    await rename(join(root, "dist"), moved);
    const first = await loadAgentPlugin({ root: moved });
    expect(first.issues).toEqual([]);
    expect(first.package?.manifest).toEqual({ ...manifest, version: "2" });
    const generated = (event: string) => ({ command: "node", args: ["${PLUGIN_ROOT}/runtime/hooknostic.mjs", event] });
    const hooks = JSON.parse(await readFile(join(moved, "hooks.json"), "utf8"));
    expect(hooks).toEqual({
      $schema: `${schema}hooks.schema.json`,
      hooks: {
        UserPromptSubmit: [declaration, declaration, generated("UserPromptSubmit")],
        SessionStart: [generated("SessionStart")],
      },
    });
    expect(command(other, "build")).toContain("agent compatibility: not checked");
    const second = join(other, "dist");
    const reloaded = await loadAgentPlugin({ root: second });
    expect(reloaded.issues).toEqual([]);
    expect(reloaded.package?.contentDigest).toEqual(first.package!.contentDigest);
    for (const dir of [moved, second]) {
      expect(run(dir, "UserPromptSubmit", "hello")).toEqual({ additional_context: `first ${dir}\nlast agent-plugins` });
      expect(run(dir, "UserPromptSubmit", "")).toBe("");
      expect(run(dir, "UserPromptSubmit", "reject")).toEqual({ decision: "deny", reason: "denied" });
      expect(run(dir, "SessionStart")).toEqual({ additional_context: "new session" });
    }
    await source(other);
    await writeFile(
      join(other, config),
      `export default ${JSON.stringify({ entry: "entry.ts", components: { root: "moved" }, targets: { portable } })};`,
    );
    const collision = await buildProject({ configPath: join(other, config), registry: {} });
    expect(collision.ok).toBe(false);
    expect(collision.report.diagnostics).toContainEqual(
      expect.objectContaining({ severity: "error", message: expect.stringContaining("runtime/hooknostic.mjs") }),
    );
  }, 60_000);

  it("derives an entry-only package, obeys target scoping and exposes the same command under the source API", async () => {
    const root = await project({
      entry: "entry.ts",
      targets: { portable, native: { adapter: "fake", version: "1.0.0", delivery: "package", output: "editor" } },
    });
    await source(
      root,
      entry.replace(
        "hooks: [",
        `hooks: [hook("tool.before",{id:"rewrite",targets:{include:["native"]},capabilities:{"input.replace":"required"},run:()=>undefined}),`,
      ),
    );
    const result = await buildProject({ configPath: join(root, config), registry: { fake } });
    expect(result.ok, JSON.stringify(result.report.diagnostics)).toBe(true);
    expect(await readFile(join(root, "editor/fake-plugin.json"), "utf8")).toContain("review");
    expect(JSON.parse(await readFile(join(root, "dist/plugin.json"), "utf8"))).toEqual({
      $schema: manifest.$schema,
      name: "review",
      version: "2",
    });
    const registration = JSON.parse(await readFile(join(root, "dist/hooks.json"), "utf8"));
    expect(Object.keys(registration.hooks).sort()).toEqual(["SessionStart", "UserPromptSubmit"]);
    expect(run(join(root, "dist"), "UserPromptSubmit", "reject")).toEqual({ decision: "deny", reason: "denied" });
  });

  it("upgrades compatible 1.0 MCP only after exclusion of an ambiguous root hook file", async () => {
    const root = await project({ components: { root: "plugin", onInvalid: "warn" }, targets: { portable } });
    const dir = await plugin(root, [declaration], "1.0.0");
    await writeFile(
      join(dir, "mcp.json"),
      JSON.stringify({
        $schema: `${schema.replace("1.1.0", "1.0.0")}mcp.schema.json`,
        mcpServers: { x: { type: "stdio", command: "node" } },
      }),
    );
    const build = () => buildProject({ configPath: join(root, config), registry: {} });
    expect((await build()).report.diagnostics).toContainEqual(
      expect.objectContaining({ severity: "error", message: expect.stringContaining("hooks.json") }),
    );
    await writeFile(
      join(root, config),
      `export default ${JSON.stringify({ components: { root: "plugin", excludeFor: { portable: ["hooks.json"] } }, targets: { portable } })};`,
    );
    expect((await build()).ok).toBe(true);
    const result = await loadAgentPlugin({ root: join(root, "dist") });
    expect(result.issues).toEqual([]);
    expect(result.package?.mcp?.$schema).toBe(`${schema}mcp.schema.json`);
    expect(result.package).not.toHaveProperty("hooks");
  });

  it("checks repeated keys per export target and skips only ambiguous servers under warn", async () => {
    const root = await project({});
    const dir = await plugin(root, [], "1.0.0");
    await rm(join(dir, "hooks.json"));
    const old = schema.replace("1.1.0", "1.0.0");
    const writeManifest = (extra: string) =>
      writeFile(join(dir, "plugin.json"), `{"$schema":"${old}plugin.schema.json",${extra}"name":"review"}`);
    await writeManifest('"name":"other",');
    const targets = { portable, editor: editor(verified[0]!) };
    const configure = (onInvalid: string) =>
      writeFile(
        join(root, config),
        `export default ${JSON.stringify({ components: { root: "plugin", onInvalid }, targets })}`,
      );
    const build = (target: string, dryRun = false) =>
      buildProject({
        configPath: join(root, config),
        registry: { copilot: copilotAdapter() },
        targets: [target],
        dryRun,
      });
    await configure("warn");
    expect((await build("editor")).ok).toBe(true);
    expect((await build("portable", true)).report.diagnostics).toContainEqual(
      expect.objectContaining({ code: "HN503", severity: "error", location: { file: "plugin.json#/name" } }),
    );
    await writeManifest("");
    const server = '{"type":"stdio","command":"node"}';
    await writeFile(
      join(dir, "mcp.json"),
      `{"$schema":"${old}mcp.schema.json","mcpServers":{"review":${server},"review":${server},"keep":${server}}}`,
    );
    const diagnostic = { code: "HN503", location: { file: "mcp.json#/mcpServers/review" } };
    await configure("error");
    for (const dryRun of [true, false]) {
      const result = await build("portable", dryRun);
      expect(result.ok).toBe(false);
      expect(result.report.diagnostics).toContainEqual(expect.objectContaining({ ...diagnostic, severity: "error" }));
    }
    await configure("warn");
    const result = await build("portable");
    expect(result.ok).toBe(true);
    expect(result.report.diagnostics).toContainEqual(expect.objectContaining({ ...diagnostic, severity: "warn" }));
    expect((await build("editor")).ok).toBe(true);
    const names = async (output: string) =>
      Object.keys(JSON.parse(await readFile(join(root, output, "mcp.json"), "utf8")).mcpServers);
    expect(await names("dist")).toEqual(["keep"]);
    expect(await names("editor")).toEqual(["review", "keep"]);
  });

  it("keeps the source digest when target exclusions split the same inventory", async () => {
    const root = await project({
      components: { root: "plugin", excludeFor: { portable: ["data.mjs"], second: ["data"] } },
      targets: { portable, second: { ...portable, output: "second" } },
    });
    const dir = await plugin(root, [declaration]);
    await mkdir(join(dir, "data"));
    await writeFile(join(dir, "data/notes"), "nested");
    await writeFile(join(dir, "data.mjs"), "export {};");
    await writeFile(join(dir, "Z.txt"), "other");
    const all = await loadAgentPlugin({ root: dir });
    const result = await buildProject({ configPath: join(root, config), registry: {}, dryRun: true });
    expect(result.ok, JSON.stringify(result.report.diagnostics)).toBe(true);
    expect(result.report.components!.sourceFiles).toEqual(all.package!.files.map((file) => file.path).sort());
    expect(result.report.components!.contentDigest).toBe(all.package!.contentDigest);
  });

  it("reports 1.1 omissions in source inventory order for exports and named packages", async () => {
    const patterns = ["**/*.txt"];
    const root = await project({
      components: { root: "plugin", excludeFor: { portable: patterns, editor: patterns } },
      targets: { portable, editor: editor(verified[0]!) },
    });
    const dir = await plugin(root, [commandOnly]);
    await mkdir(join(dir, "notes"));
    for (const path of ["ä.txt", "Z.txt", "notes/a.txt", "notes.txt"]) await writeFile(join(dir, path), "notes");
    const result = await buildProject({
      configPath: join(root, config),
      registry: { copilot: copilotAdapter() },
      dryRun: true,
    });
    expect(result.ok, JSON.stringify(result.report.diagnostics)).toBe(true);
    const { portable: exported, editor: named } = result.report.targets;
    for (const report of [exported!.standard!, named!.projection!]) {
      expect(report.authorExclusions!.matches.map((match) => match.path)).toEqual([
        "Z.txt",
        "notes.txt",
        "notes/a.txt",
        "ä.txt",
      ]);
    }
  });

  // Node on Linux takes its default collation from the launch environment.
  it.runIf(process.platform === "linux")(
    "keeps the export digest across build locales",
    async () => {
      const root = await project({ components: { root: "plugin" }, targets: { portable } });
      const dir = await plugin(root, [declaration]);
      // In English ä sorts near a; in Swedish it follows z.
      await writeFile(join(dir, "ä.txt"), "notes");
      const build = (locale: string) => {
        const result = spawnSync(process.execPath, [cli, "build", "--json"], {
          cwd: root,
          env: { ...process.env, LANG: locale, LC_ALL: locale },
          encoding: "utf8",
          timeout: 15_000,
        });
        expect(result.status, result.stderr).toBe(0);
        return JSON.parse(result.stdout).targets.portable.standard.contentDigest;
      };
      const digest = build("en_US.UTF-8");
      expect(digest).toMatch(/^sha256:/);
      expect(build("sv_SE.UTF-8")).toBe(digest);
    },
    30_000,
  );

  it("fails both check and build on a skipped guard, even under warn policies", async () => {
    const root = await project({
      components: { root: "plugin", onInvalid: "warn", onUnsupported: "warn" },
      targets: { portable },
    });
    await plugin(root, [declaration, { command: "./missing" }]);
    for (const dryRun of [true, false]) {
      const result = await buildProject({ configPath: join(root, config), registry: {}, dryRun });
      expect(result.ok).toBe(false);
      expect(result.report.diagnostics).toContainEqual(
        expect.objectContaining({ severity: "error", location: { file: "hooks.json#/hooks/UserPromptSubmit/1" } }),
      );
    }
  });

  it("fails on an altered guard argument before entry evaluation, even under warn policies", async () => {
    const root = await project({
      entry: "entry.ts",
      components: { root: "plugin", onInvalid: "warn", onUnsupported: "warn" },
      targets: { portable },
    });
    await writeFile(join(root, "entry.ts"), `throw new Error("unexpected entry evaluation");`);
    await plugin(root, [declaration, { command: "node", args: ["${PLUGIN_ROOT}/review.mjs", "policy\ud800"] }]);
    for (const dryRun of [true, false]) {
      const result = await buildProject({ configPath: join(root, config), registry: {}, dryRun });
      expect(result.ok).toBe(false);
      expect(result.report.diagnostics.filter((d) => d.severity === "error")).toEqual([
        expect.objectContaining({
          code: "HN503",
          target: "portable",
          location: { file: "hooks.json#/hooks/UserPromptSubmit/1/args/1" },
          message: expect.stringContaining("unpaired surrogate"),
        }),
      ]);
    }
  });

  it("rejects selected invalid extension namespaces before providers run and honors explicit omissions", async () => {
    const root = await project({});
    const dir = await plugin(root, [declaration]);
    const marker = join(root, "ran");
    const configure = (exclude: boolean) =>
      writeFile(
        join(root, config),
        `const provider={id:"fixture",plan({outputDir}){
          return {command:process.execPath,args:["-e","require('fs').writeFileSync(process.argv[1],'ran')",${JSON.stringify(marker)}]};
        }};
        export default {components:{root:"plugin",onInvalid:"warn",materialize:[{provider,inputs:{},into:"tools"}],
          ...(${exclude} ? {excludeFor:{portable:["mcp.json"]},excludeHookEventsFor:{portable:["Stop"]}} : {})},
          targets:${JSON.stringify({ portable })}};`,
      );
    await configure(false);
    const extensions = { client: {} };
    await writeFile(
      join(dir, "mcp.json"),
      JSON.stringify({
        $schema: `${schema}mcp.schema.json`,
        mcpServers: { x: { type: "stdio", command: "x", extensions } },
      }),
    );
    await writeFile(
      join(dir, "hooks.json"),
      JSON.stringify({
        $schema: `${schema}hooks.schema.json`,
        hooks: { Stop: [{ ...declaration, extensions }], UserPromptSubmit: [declaration] },
      }),
    );
    await mkdir(join(root, "dist"));
    const previous = join(root, "dist/previous");
    await writeFile(previous, "keep");
    const build = (dryRun: boolean) => buildProject({ configPath: join(root, config), registry: {}, dryRun });
    for (const dryRun of [true, false]) {
      const result = await build(dryRun);
      expect(result.ok).toBe(false);
      const errors = result.report.diagnostics.filter((d) => d.code === "HN503" && d.severity === "error");
      expect(errors.map((d) => d.location?.file)).toEqual([
        "mcp.json#/mcpServers/x/extensions/client",
        "hooks.json#/hooks/Stop/0/extensions/client",
      ]);
      await expect(readFile(marker)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readFile(previous, "utf8")).toBe("keep");
    }
    await configure(true);
    const selected = await build(false);
    expect(selected.ok, JSON.stringify(selected.report.diagnostics)).toBe(true);
    expect(await readFile(marker, "utf8")).toBe("ran");
    const output = await loadAgentPlugin({ root: join(root, "dist") });
    expect(output.package).not.toHaveProperty("mcp");
    expect(output.package).toMatchObject({ hooks: [{ event: "UserPromptSubmit", handler: declaration }] });
  });

  it("stops check and build on duplicate event keys before replacing an existing guard", async () => {
    const root = await project({
      components: { root: "plugin", onInvalid: "warn", onUnsupported: "warn" },
      targets: { portable },
    });
    const dir = await plugin(root, [declaration]);
    const build = (dryRun: boolean) => buildProject({ configPath: join(root, config), registry: {}, dryRun });
    expect((await build(false)).ok).toBe(true);
    const output = join(root, "dist/hooks.json");
    const previous = await readFile(output, "utf8");
    await writeFile(
      join(dir, "hooks.json"),
      `{"$schema":"${schema}hooks.schema.json","hooks":{
        "UserPromptSubmit":[${JSON.stringify(declaration)}],
        "UserPromptSubmit":[{"command":"observe"}]
      }}`,
    );
    for (const dryRun of [true, false]) {
      const result = await build(dryRun);
      expect(result.ok).toBe(false);
      expect(result.report.diagnostics).toContainEqual(
        expect.objectContaining({
          code: "HN503",
          severity: "error",
          location: { file: "hooks.json#/hooks/UserPromptSubmit" },
          message: expect.stringMatching(/duplicate.*UserPromptSubmit/i),
        }),
      );
      expect(await readFile(output, "utf8")).toBe(previous);
    }
  });

  it("does not let an unselected client's output hide the guard from a checked export", async () => {
    const root = await project({});
    await source(root);
    await plugin(root, [commandOnly]);
    const configure = (output: string, excludeFor?: object) => {
      const targets = {
        portable: { ...portable, checkAgainst: ["editor"] },
        editor: { ...editor(verified[0]!), output },
      };
      const components = { root: "plugin", onInvalid: "warn", excludeFor };
      return writeFile(
        join(root, config),
        `export default ${JSON.stringify({ entry: "entry.ts", components, targets })}`,
      );
    };
    const build = (dryRun: boolean) =>
      buildProject({
        configPath: join(root, config),
        registry: { copilot: copilotAdapter() },
        targets: ["portable"],
        dryRun,
      });
    await configure("plugin/dist/editor");
    const first = await build(false);
    expect(first.report.targets.portable!.agentCompatibility).toBe("checked");
    const output = join(root, "dist/hooks.json");
    const before = await readFile(output, "utf8");
    expect(JSON.parse(before).hooks.UserPromptSubmit[0]).toEqual(commandOnly);
    await configure("plugin/HOOKS.JSON", { editor: ["hooks.json"] });
    for (const dryRun of [true, false]) {
      const result = await build(dryRun);
      expect(result.report.diagnostics).toContainEqual(
        expect.objectContaining({
          code: "HN503",
          target: "portable",
          severity: "error",
          location: { file: "hooks.json" },
        }),
      );
      expect(await readFile(output, "utf8")).toBe(before);
    }
    await configure("plugin/HOOKS.JSON", { portable: ["hooks.json"] });
    const selected = await build(false);
    expect(selected.ok).toBe(true);
    expect(selected.report.targets.portable!.standard!.authored).toEqual([]);
    expect(run(join(root, "dist"), "UserPromptSubmit", "reject")).toMatchObject({ decision: "deny" });
  });

  it.each(["1.0.0", "1.1.0"])("requires an explicit file exclusion when an output masks %s MCP", async (version) => {
    const targets = { portable, other: { ...portable, output: "plugin/mcp.json" } };
    const root = await project({ components: { root: "plugin", onInvalid: "warn" }, targets });
    const dir = await plugin(root, [], version);
    await rm(join(dir, "hooks.json"));
    await writeFile(
      join(dir, "mcp.json"),
      JSON.stringify({
        $schema: `${schema.replace("1.1.0", version)}mcp.schema.json`,
        mcpServers: { docs: { type: "stdio", command: "server" } },
      }),
    );
    const check = () =>
      buildProject({ configPath: join(root, config), registry: {}, targets: ["portable"], dryRun: true });
    expect((await check()).report.diagnostics).toContainEqual(
      expect.objectContaining({ code: "HN503", severity: "error", location: { file: "mcp.json" } }),
    );
    const components = { root: "plugin", exclude: ["mcp.json"] };
    await writeFile(join(root, config), `export default ${JSON.stringify({ components, targets })}`);
    expect((await check()).ok).toBe(true);
  });

  it("requires an explicit node_modules exclusion when re-importing a materialized guard", async () => {
    const root = await project({});
    const input = await plugin(root, [commandOnly]);
    await writeFile(
      join(input, "review.mjs"),
      `import decide from "review-policy/index.cjs";process.stdout.write(JSON.stringify(decide()));`,
    );
    const configure = (from: string, output: string, exclude?: string[]) =>
      writeFile(
        join(root, config),
        `const provider={id:"policy",plan({outputDir}){
           return {command:process.execPath,args:["-e",
             "require('fs').writeFileSync(require('path').join(process.argv[1],'index.cjs'),process.argv[2])",
             outputDir,'module.exports = () => ({decision:"deny",reason:"Review first."});']};
         }};
         export default {
           components:{root:${JSON.stringify(from)},exclude:${JSON.stringify(exclude)},onInvalid:"warn",
             materialize:[{provider,inputs:{},into:"node_modules/review-policy"}]},
           targets:{portable:${JSON.stringify({ ...portable, output })}}
         };`,
      );
    const build = (dryRun: boolean) => buildProject({ configPath: join(root, config), registry: {}, dryRun });
    const decision = (dir: string) => {
      const result = spawnSync(process.execPath, ["review.mjs"], { cwd: join(root, dir), encoding: "utf8" });
      expect(result.status, result.stderr).toBe(0);
      return JSON.parse(result.stdout);
    };
    await configure("plugin", "first");
    const first = await build(false);
    expect(first.ok, JSON.stringify(first.report.diagnostics)).toBe(true);
    expect(decision("first")).toEqual({ decision: "deny", reason: "Review first." });
    await writeFile(
      join(root, config),
      `export default ${JSON.stringify({ components: { root: "first", onInvalid: "warn" }, targets: { portable } })};`,
    );
    for (const dryRun of [true, false]) {
      const result = await build(dryRun);
      expect(result.ok).toBe(false);
      expect(result.report.diagnostics).toContainEqual(
        expect.objectContaining({
          code: "HN503",
          severity: "error",
          target: "portable",
          location: { file: "node_modules" },
          remediation: expect.stringContaining("components.exclude"),
        }),
      );
    }
    await expect(readFile(join(root, "dist/hooks.json"))).rejects.toMatchObject({ code: "ENOENT" });
    await configure("first", "dist", ["node_modules"]);
    const restored = await build(false);
    expect(restored.ok, JSON.stringify(restored.report.diagnostics)).toBe(true);
    expect(restored.report.targets.portable!.standard!.contentDigest).toBe(
      first.report.targets.portable!.standard!.contentDigest,
    );
    expect(decision("dist")).toEqual(decision("first"));
  }, 30_000);

  it("checks final executable modes after materialization and retains a previous export on failure", async () => {
    const root = await project({});
    await plugin(root, [{ command: "./tools/guard" }]);
    const generate = async (mode: number) => {
      await writeFile(
        join(root, config),
        `
        const provider = {
          id: "fixture",
          plan({outputDir}) {
            return { command: process.execPath, args: ["-e", "require('fs').writeFileSync(require('path').join(process.argv[1], 'guard'), 'guard')",outputDir] };
          },
          postprocess(files) { return { files: files.map(file=>({...file,mode:${mode}})), problems:[] }; }
        };
        export default {
          components: {root:"plugin",onInvalid:"warn",materialize:[{provider,inputs:{},into:"tools"}]},
          targets: {portable:${JSON.stringify(portable)}}
        }`,
      );
      return buildProject({ configPath: join(root, config), registry: {} });
    };
    const good = await generate(0o755);
    expect(good.ok, JSON.stringify(good.report.diagnostics)).toBe(true);
    const checked = await buildProject({ configPath: join(root, config), registry: {}, dryRun: true });
    expect(checked.plan?.[0]?.artifacts.find((file) => file.path === "tools/guard")?.mode).toBe(0o755);
    await writeFile(join(root, "dist/previous"), "keep");
    const bad = await generate(0o644);
    expect(bad.ok).toBe(false);
    expect(bad.report.diagnostics).toContainEqual(
      expect.objectContaining({
        severity: "error",
        location: { file: "hooks.json#/hooks/UserPromptSubmit/0" },
        message: expect.stringContaining("materializer postprocess"),
      }),
    );
    expect(await readFile(join(root, "dist/previous"), "utf8")).toBe("keep");
  });

  it("does not turn a skill's required invocation gate into inert metadata", async () => {
    const root = await project({ components: { root: "plugin", onUnsupported: "warn" }, targets: { portable } });
    const dir = await plugin(root, [declaration]);
    await mkdir(join(dir, "skills/review"), { recursive: true });
    await writeFile(
      join(dir, "skills/review/SKILL.md"),
      `---\nname: review\ndescription: Review\nmetadata:\n  hooknostic/allow-implicit-invocation: "false"\n---\n`,
    );
    const result = await buildProject({ configPath: join(root, config), registry: {} });
    expect(result.report.diagnostics).toContainEqual(
      expect.objectContaining({ severity: "error", message: expect.stringContaining("allow-implicit-invocation") }),
    );
  });

  it("rejects a case alias that would enable an unchecked skill on a different filesystem", async () => {
    const root = await project({ components: { root: "plugin" }, targets: { portable } });
    const dir = await plugin(root, [declaration]);
    await mkdir(join(dir, "skills/review"), { recursive: true });
    await writeFile(join(dir, "skills/review/skill.md"), "---\nname: review\ndescription: Review\n---\n");
    const result = await buildProject({ configPath: join(root, config), registry: {} });
    expect(result.report.diagnostics).toContainEqual(
      expect.objectContaining({ severity: "error", location: { file: "skills/review/skill.md" } }),
    );
  });

  it("declines a native-only client without building or re-scoping the checked artifact", async () => {
    const root = await project({
      entry: "entry.ts",
      targets: {
        portable: { ...portable, checkAgainst: ["editor"] },
        editor: { adapter: "fake", version: "1.0.0", delivery: "package", output: "editor" },
      },
    });
    await source(root);
    const result = await buildProject({ configPath: join(root, config), registry: { fake }, targets: ["portable"] });
    expect(result.ok).toBe(false);
    expect(Object.keys(result.report.targets)).toEqual(["portable"]);
    expect(result.report.targets.portable?.standard?.groups[0]?.hookIds).toEqual(["first", "gate", "last"]);
    expect(result.report.targets.portable).toMatchObject({
      agentCompatibility: "unverified",
      standard: { clients: [{ target: "editor", adapter: "fake", requestedVersion: "1.0.0", route: "unavailable" }] },
    });
    await expect(readFile(join(root, "editor/fake-plugin.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  const captures = copilotCapabilityProfiles
    .flatMap((profile) => profile.source.validatedOn)
    .filter((record) => record.artifact === ".capture/agent-plugins-copilot");
  const verified = copilotAdapter().directAgentPlugin!.validatedOn.map((record) => record.version);
  const older = captures.find((record) => record.id === "copilot-portable-hooks-absent")!.version;
  const editor = (version: string) => ({ adapter: "copilot", version, delivery: "package", output: "editor" });
  const commandOnly = { command: "node", args: declaration.args };
  const directoryScope = /--plugin-dir.*distinct.*plugin\.json.*name.*first/i;
  const delegationScope = /UserPromptSubmit.*internal.*task.*indistinguishable.*external/i;
  const pairScope = /prompt\.before.*block.*same plugin's.*preventStop/i;

  it("allows child and parent IDs on native Copilot prompt hooks only", async () => {
    const targets = { editor: editor(verified.join(" || ")), portable: { ...portable, checkAgainst: ["editor"] } };
    const root = await project({ entry: "entry.ts", components: { root: "plugin" }, targets });
    await plugin(root, [commandOnly]);
    await source(
      root,
      `import { definePlugin, hook } from "@hooknostic/sdk";
      export default definePlugin({ name: "review", hooks: [
        hook("prompt.before", { id: "watch", fields: ["correlation.agentId", "correlation.parentAgentId"],
          run: () => undefined })
      ]});`,
    );
    const check = (target: string) =>
      buildProject({
        configPath: join(root, config),
        registry: { copilot: copilotAdapter() },
        targets: [target],
        dryRun: true,
      });
    const format = await check("portable");
    expect(format.ok).toBe(false);
    expect(
      format.report.diagnostics
        .filter((d) => d.code === "HN108")
        .map((d) => d.field)
        .sort(),
    ).toEqual(["prompt.before.correlation.agentId", "prompt.before.correlation.parentAgentId"]);
    const native = await check("editor");
    expect(native.report.diagnostics.filter((d) => d.code === "HN108")).toEqual([]);
    expect(native.ok).toBe(true);
  });

  it("reports the skipped guard direct control only on the covered Copilot build", async () => {
    const root = await project({});
    await source(root);
    await plugin(root, [commandOnly]);
    const attempt = async (version: string, target: string) => {
      const targets = { editor: editor(version), portable: { ...portable, checkAgainst: ["editor"] } };
      const settings = target === "portable" ? { entry: "entry.ts" } : { components: { root: "plugin" } };
      await writeFile(join(root, config), `export default ${JSON.stringify({ ...settings, targets })}`);
      const result = await buildProject({
        configPath: join(root, config),
        registry: { copilot: copilotAdapter() },
        targets: [target],
      });
      expect(result.ok).toBe(false);
      return result.report.diagnostics.find((d) => d.code === "HN205")!;
    };
    for (const target of ["portable", "editor"]) {
      expect((await attempt(older, target)).rationale).toMatch(/--plugin-dir.*guard.*model/);
      expect(await attempt(`${older} || ${verified[0]}`, target)).not.toHaveProperty("rationale");
    }
  });

  it("omits only the named target's authored Stop handlers and checks the unfiltered portable package", async () => {
    const targets = { editor: editor(verified[0]!), portable: { ...portable, checkAgainst: ["editor"] } };
    const root = await project({
      entry: "entry.ts",
      components: { root: "plugin", excludeHookEventsFor: { editor: ["Stop"] } },
      targets,
    });
    await source(root);
    const dir = await plugin(root, [commandOnly]);
    const hooks = { UserPromptSubmit: [commandOnly], Stop: [commandOnly, commandOnly] };
    await writeFile(join(dir, "hooks.json"), JSON.stringify({ $schema: `${schema}hooks.schema.json`, hooks }));
    const omitted = [0, 1].map((index) => ({ event: "Stop", pointer: `hooks.json#/hooks/Stop/${index}` }));
    const check = JSON.parse(command(root, "check", "--json"));
    const build = JSON.parse(command(root, "build", "--json"));
    for (const report of [check, build]) {
      expect(report.targets.editor.projection).toMatchObject({
        authorExclusions: { patterns: [], matches: [], hookEvents: { requested: ["Stop"], omitted } },
        direct: {
          route: "direct",
          authored: [{ pointer: "hooks.json#/hooks/UserPromptSubmit/0" }],
          scope: expect.stringMatching(/native prompt hooks.*block.*another plugin's Stop/i),
        },
      });
      expect(report.targets.portable.agentCompatibility).toBe("checked");
      for (const route of [report.targets.editor.projection.direct, report.targets.portable.standard.clients[0]]) {
        expect(route.scope).toMatch(directoryScope);
        expect(route.scope).toMatch(delegationScope);
        expect(route.scope).not.toMatch(pairScope);
      }
      expect(report.targets.portable.standard).not.toHaveProperty("authorExclusions");
    }
    const read = async (name: string) => JSON.parse(await readFile(join(root, name, "hooks.json"), "utf8")).hooks;
    expect(await read("editor")).toEqual({ UserPromptSubmit: [commandOnly] });
    expect((await read("dist")).Stop).toEqual(hooks.Stop);
    expect(await read("plugin")).toEqual(hooks);
    expect(build.components.contentDigest).toBe((await loadAgentPlugin({ root: dir })).package!.contentDigest);
    expect(command(root, "check", "--target", "editor")).toContain("hooks.json#/hooks/Stop/1");
    const info = JSON.parse(
      command(root, "inspect", "editor", "--component", "agent-plugin.hooks.UserPromptSubmit", "--json"),
    );
    expect(info.components[0].rationale).toMatch(delegationScope);
  }, 60_000);

  it("keeps the generated guard at index zero when every authored prompt is excluded", async () => {
    const root = await project({
      entry: "entry.ts",
      components: {
        root: "plugin",
        excludeFor: { portable: ["review.mjs"] },
        excludeHookEventsFor: { portable: ["UserPromptSubmit", "Stop"] },
      },
      targets: { portable },
    });
    await source(root);
    await plugin(root, [null, { command: "./missing" }, { command: "external" }]);
    const built = JSON.parse(command(root, "build", "--json")).targets.portable.standard;
    expect(built.authorExclusions).toEqual({
      patterns: ["review.mjs"],
      matches: [{ path: "review.mjs", status: "omitted" }],
      hookEvents: {
        requested: ["UserPromptSubmit", "Stop"],
        omitted: [0, 1, 2].map((index) => ({
          event: "UserPromptSubmit",
          pointer: `hooks.json#/hooks/UserPromptSubmit/${index}`,
        })),
      },
    });
    expect(built.authored).toEqual([]);
    expect(built.externalCommands).toEqual(["node"]);
    expect(built.groups[0].pointer).toBe("hooks.json#/hooks/UserPromptSubmit/0");
    const output = join(root, "dist");
    const hooks = JSON.parse(await readFile(join(output, "hooks.json"), "utf8")).hooks;
    expect(hooks.UserPromptSubmit).toEqual([
      { command: "node", args: ["${PLUGIN_ROOT}/runtime/hooknostic.mjs", "UserPromptSubmit"] },
    ]);
    expect(run(output, "UserPromptSubmit", "reject")).toMatchObject({ decision: "deny", reason: "denied" });
    expect(command(root, "build")).toContain("hooks.json#/hooks/UserPromptSubmit/2");
  }, 60_000);

  it("checks every remaining event on the export even when the named target excludes it", async () => {
    const root = await project({
      components: {
        root: "plugin",
        excludeHookEventsFor: { editor: ["PreToolUse"], portable: ["Stop"] },
        onInvalid: "warn",
        onUnsupported: "warn",
      },
      targets: { editor: editor(verified[0]!), portable: { ...portable, checkAgainst: ["editor"] } },
    });
    const dir = await plugin(root, [commandOnly]);
    await writeFile(
      join(dir, "hooks.json"),
      JSON.stringify({
        $schema: `${schema}hooks.schema.json`,
        hooks: { Stop: [null], UserPromptSubmit: [commandOnly], PreToolUse: [commandOnly] },
      }),
    );
    const result = await buildProject({
      configPath: join(root, config),
      registry: { copilot: copilotAdapter() },
      targets: ["portable"],
    });
    expect(result.ok).toBe(false);
    expect(result.report.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "HN205",
        severity: "error",
        message: expect.stringContaining("hooks.json#/hooks/PreToolUse/0"),
      }),
    );
    expect(result.report.targets.portable?.standard?.clients[0]?.route).toBe("unavailable");
    await expect(readFile(join(root, "dist/hooks.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("checks a standard Stop group and delivers the re-imported commands without a native dispatcher", async () => {
    const targets = { portable: { ...portable, checkAgainst: ["editor"] }, editor: editor(verified.join(" || ")) };
    const root = await project({ components: { root: "plugin" }, entry: "entry.ts", targets });
    const dir = await plugin(root, [commandOnly]);
    await writeFile(
      join(dir, "hooks.json"),
      JSON.stringify({ $schema: `${schema}hooks.schema.json`, hooks: { Stop: [commandOnly] } }),
    );
    await source(
      root,
      `import { hook, definePlugin, preventStop } from "@hooknostic/sdk";
      export default definePlugin({ name: "review", hooks: [
        hook("turn.stop", { id: "review", fields: ["continuationActive"], capabilities: { prevent: "required" },
          run: e => e.continuationActive ? undefined : preventStop("review") })
      ]});`,
    );
    const built = JSON.parse(command(root, "build", "--target", "portable", "--json"));
    expect(built.targets.portable).toMatchObject({
      agentCompatibility: "checked",
      standard: {
        groups: [{ event: "Stop", pointer: "hooks.json#/hooks/Stop/1" }],
        clients: [
          {
            route: "direct",
            evidence: verified.map((version) => ({ version, what: expect.stringContaining("Stop") })),
          },
        ],
      },
    });
    const info = JSON.parse(command(root, "inspect", "editor", "--component", "agent-plugin.hooks.Stop", "--json"));
    expect(info.components).toMatchObject([
      {
        level: "exact",
        rationale: expect.stringMatching(/session\.start.*turn\.stop/),
        nativeCompanions: [
          { events: ["session.start", "turn.stop"], evidence: verified.map((version) => ({ version })) },
        ],
      },
    ]);
    expect(info.components[0].rationale).toMatch(/native prompt hooks.*block.*another plugin's Stop/i);
    expect(info.components[0].rationale).toMatch(directoryScope);
    await writeFile(
      join(root, config),
      `export default ${JSON.stringify({ components: { root: "dist" }, targets: { editor: targets.editor } })}`,
    );
    const named = JSON.parse(command(root, "build", "--json"));
    expect(named.targets.editor.projection).toMatchObject({
      components: { "agent-plugin.hooks.Stop": { support: "exact", discovered: 2, emitted: 2 } },
      direct: { route: "direct", native: [] },
    });
    expect(run(join(root, "editor"), "Stop", { continuation_active: false })).toEqual({
      decision: "continue",
      reason: "review",
    });
  }, 60_000);

  it.each([
    { events: ["session.start"], registrations: ["sessionStart"] },
    { events: ["turn.stop"], registrations: ["agentStop"] },
    { events: ["session.start", "turn.stop"], registrations: ["agentStop", "sessionStart"] },
  ])("delivers portable Stop with the selected native chain $events", async ({ events, registrations }) => {
    const root = await project({
      entry: "entry.ts",
      components: { root: "plugin" },
      targets: { editor: editor(verified.join(" || ")), portable },
    });
    const dir = await plugin(root, [commandOnly]);
    const hooks = { UserPromptSubmit: [commandOnly], Stop: [commandOnly, commandOnly] };
    await writeFile(join(dir, "hooks.json"), JSON.stringify({ $schema: `${schema}hooks.schema.json`, hooks }));
    await source(
      root,
      `import { hook, definePlugin } from "@hooknostic/sdk";
      export default definePlugin({name:"review",hooks:[
        hook("prompt.before",{id:"portable",targets:{exclude:["editor"]},run(){}}),
        ...${JSON.stringify(events)}.map(event=>hook(event,{id:event,run(){}}))
      ]});`,
    );
    const result = await buildProject({
      configPath: join(root, config),
      registry: { copilot: copilotAdapter() },
      targets: ["editor"],
    });
    expect(result.ok, JSON.stringify(result.report.diagnostics)).toBe(true);
    expect(result.report.targets.editor?.projection?.direct).toMatchObject({
      route: "direct",
      native: events.map((event) => ({ event, hookId: event })),
      nativeEvidence: verified.map((version) => ({ version, what: expect.stringContaining("turn.stop") })),
    });
    const read = async (path: string) => JSON.parse(await readFile(join(root, "editor", path), "utf8")).hooks;
    expect(await read("hooks.json")).toEqual(hooks);
    const native = await read("com.github.copilot/hooks/hooks.json");
    expect(Object.keys(native).sort()).toEqual(registrations);
    for (const event of registrations) expect(native[event]).toHaveLength(1);
  });

  it("keeps the native prevention floor beside portable Stop", async () => {
    const root = await project({
      entry: "entry.ts",
      components: { root: "plugin" },
      targets: { editor: editor(verified[0]!) },
    });
    const dir = await plugin(root, [commandOnly]);
    await writeFile(
      join(dir, "hooks.json"),
      JSON.stringify({ $schema: `${schema}hooks.schema.json`, hooks: { Stop: [commandOnly] } }),
    );
    await source(
      root,
      `import { hook, definePlugin } from "@hooknostic/sdk";
      export default definePlugin({name:"review",hooks:[
        hook("turn.stop",{id:"native",capabilities:{prevent:"required"},run(){}})
      ]});`,
    );
    const result = await buildProject({ configPath: join(root, config), registry: { copilot: copilotAdapter() } });
    expect(result.ok).toBe(false);
    expect(result.report.diagnostics.filter((d) => d.severity === "error")).toMatchObject([
      { code: "HN201", capability: "turn.stop.prevent", support: "approximate" },
    ]);
  });

  it.each([false, true])(
    "refuses portable Stop with native prompt hooks before providers (mixed: %s)",
    async (mixed) => {
      const root = await project({});
      const dir = await plugin(root, [commandOnly]);
      await writeFile(
        join(dir, "hooks.json"),
        JSON.stringify({
          $schema: `${schema}hooks.schema.json`,
          hooks: { UserPromptSubmit: [commandOnly], Stop: [commandOnly] },
        }),
      );
      await source(
        root,
        `import { hook, definePlugin } from "@hooknostic/sdk";
      export default definePlugin({name:"review",hooks:[
        hook("prompt.before",{id:"prompt",run(){}}),
        ...(${mixed} ? [hook("session.start",{id:"start",run(){}}),hook("turn.stop",{id:"stop",run(){}})] : [])
      ]});`,
      );
      for (const provider of [false, true]) {
        await writeFile(
          join(root, config),
          `
        import {writeFileSync} from "node:fs";
        const provider = {id:"must-not-run",plan(){
          writeFileSync(${JSON.stringify(join(root, "ran"))}, "ran");
          throw Error("unexpected materialization")
        }};
        export default { entry:"entry.ts", components: { root:"plugin", onUnsupported:"warn",
          ...(${provider} ? {materialize:[{provider,inputs:{},into:"runtime"}]} : {}) },
          targets:${JSON.stringify({ editor: editor(verified[0]!) })} };`,
        );
        const built = await buildProject({ configPath: join(root, config), registry: { copilot: copilotAdapter() } });
        expect(built.ok).toBe(false);
        expect(built.report.targets.editor?.projection?.direct?.route).toBe("unavailable");
        expect(built.report.targets.editor?.projection?.direct).not.toHaveProperty("nativeEvidence");
        await expect(readFile(join(root, "ran"))).rejects.toMatchObject({ code: "ENOENT" });
        expect(built.report.diagnostics).toContainEqual(
          expect.objectContaining({
            code: "HN205",
            severity: "error",
            message: expect.stringMatching(/hooks\.json#\/hooks\/Stop\/0.*native prompt\.before.*checkAgainst/),
          }),
        );
      }
    },
  );

  it("delivers opaque handlers to a named package without an entry or a second dispatcher", async () => {
    const targets = { editor: editor(verified.join(" || ")) };
    const root = await project({ components: { root: "plugin" }, targets });
    await plugin(root, [commandOnly, commandOnly]);
    const checked = JSON.parse(command(root, "check", "--json"));
    expect(checked.schemaVersion).toBe(1);
    expect(checked.targets.editor.projection).toMatchObject({
      components: {
        "agent-plugin.hooks.UserPromptSubmit": { support: "exact", discovered: 2, emitted: 2, skipped: 0 },
      },
      direct: {
        specVersion: "1.1.0",
        route: "direct",
        evidence: verified.map((version) => ({ version })),
        authored: [
          { pointer: "hooks.json#/hooks/UserPromptSubmit/0" },
          { pointer: "hooks.json#/hooks/UserPromptSubmit/1" },
        ],
        native: [],
      },
    });
    expect(command(root, "build")).toContain("--plugin-dir");
    const loaded = await loadAgentPlugin({ root: join(root, "editor") });
    expect(loaded.issues).toEqual([]);
    expect(loaded.package?.files.map((f) => f.path).sort()).toEqual(["hooks.json", "plugin.json", "review.mjs"]);
    expect(loaded.package).toMatchObject({
      specVersion: "1.1.0",
      hooks: [{ handler: commandOnly }, { handler: commandOnly }],
    });
    const info = JSON.parse(
      command(root, "inspect", "editor", "--component", "agent-plugin.hooks.UserPromptSubmit", "--json"),
    );
    expect(info.components).toMatchObject([{ level: "exact", rationale: expect.stringContaining("--plugin-dir") }]);
  }, 60_000);

  it("keeps native TypeScript ownership and target scope beside authored 1.1 commands", async () => {
    const root = await project({
      entry: "entry.ts",
      components: { root: "plugin" },
      targets: { editor: editor(verified.join(" || ")), portable },
    });
    await source(root);
    await plugin(root, [commandOnly]);
    const built = JSON.parse(command(root, "build", "--json"));
    expect(built.targets.editor.projection.direct).toMatchObject({
      route: "direct",
      native: [{ hookId: "gate", event: "prompt.before" }, { hookId: "last" }, { hookId: "startup" }],
    });
    expect(built.targets.portable.standard.groups[0].hookIds).toEqual(["first", "gate", "last"]);
    const dir = join(root, "editor");
    const read = async (path: string) => JSON.parse(await readFile(join(dir, path), "utf8"));
    expect(await read("plugin.json")).toMatchObject({ ...manifest, version: "2" });
    expect((await read("hooks.json")).hooks).toEqual({ UserPromptSubmit: [commandOnly] });
    const native = (await read("com.github.copilot/hooks/hooks.json")).hooks;
    expect(Object.keys(native).sort()).toEqual(["sessionStart", "userPromptSubmitted"]);
    expect(native.userPromptSubmitted).toHaveLength(1);
    const reply = spawnSync(process.execPath, ["runtime/hooknostic.mjs", "userPromptSubmitted"], {
      cwd: dir,
      encoding: "utf8",
      input: JSON.stringify({ sessionId: "s", cwd: dir, prompt: "hello", timestamp: 1 }),
    });
    expect(reply.status, reply.stderr).toBe(0);
    expect(JSON.parse(reply.stdout)).toEqual({ additionalContext: "last copilot" });
    const standard = await loadAgentPlugin({ root: join(root, "dist") });
    await writeFile(
      join(root, config),
      `export default ${JSON.stringify({ components: { root: "dist" }, targets: { editor: editor(verified[0]!) } })}`,
    );
    command(root, "build");
    expect((await loadAgentPlugin({ root: dir })).package?.contentDigest).toBe(standard.package!.contentDigest);
  }, 60_000);

  it.each([false, true])("requires separate evidence over the full range (portable Stop: %s)", async (stop) => {
    const adapter = copilotAdapter();
    const direct = adapter.directAgentPlugin!;
    const limited = {
      ...adapter,
      directAgentPlugin: {
        ...direct,
        nativeCompanions: direct.nativeCompanions!.map((group) =>
          !group.requiresNative && group.portableEvents.includes("Stop") === stop
            ? { ...group, validatedOn: group.validatedOn.slice(0, 1) }
            : group,
        ),
      },
    };
    const root = await project({
      entry: "entry.ts",
      components: { root: "plugin" },
      targets: { editor: editor(verified.join(" || ")), portable },
    });
    const dir = await plugin(root, [commandOnly]);
    if (stop)
      await writeFile(
        join(dir, "hooks.json"),
        JSON.stringify({ $schema: `${schema}hooks.schema.json`, hooks: { Stop: [commandOnly] } }),
      );
    // All cases include session.start. Only one applies to this chain.
    await source(
      root,
      `import {hook, definePlugin} from "@hooknostic/sdk";
      export default definePlugin({name:"review",hooks:[hook("session.start",{id:"start",run(){}})]});`,
    );
    const result = await buildProject({ configPath: join(root, config), registry: { copilot: limited }, dryRun: true });
    expect(result.ok).toBe(false);
    expect(result.report.targets.editor?.projection?.direct).not.toHaveProperty("nativeEvidence");
    expect(result.report.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "HN205",
        target: "editor",
        message: expect.stringContaining("native"),
      }),
    );
  });

  it.each([
    { events: ["turn.stop"], portableEvent: "SessionStart", exclude: true },
    { events: ["session.start", "turn.stop"], portableEvent: "UserPromptSubmit", exclude: false },
  ])("delivers $events beside $portableEvent without portable Stop", async ({ events, portableEvent, exclude }) => {
    const root = await project({
      entry: "entry.ts",
      components: { root: "plugin", ...(exclude && { excludeHookEventsFor: { editor: ["Stop"] } }) },
      targets: { editor: editor(verified.join(" || ")), portable },
    });
    const dir = await plugin(root, [commandOnly]);
    const kept = { [portableEvent]: [commandOnly] };
    await writeFile(
      join(dir, "hooks.json"),
      JSON.stringify({
        $schema: `${schema}hooks.schema.json`,
        hooks: { ...kept, ...(exclude && { Stop: [commandOnly] }) },
      }),
    );
    await source(
      root,
      `import {hook, definePlugin} from "@hooknostic/sdk";
      export default definePlugin({name:"review",hooks:[
        hook("prompt.before",{id:"prompt",targets:{include:["portable"]},run(){}}),
        ...${JSON.stringify(events)}.map(event=>hook(event,{id:event,run(){}}))
      ]});`,
    );
    const adapter = copilotAdapter();
    const profile = adapter.directAgentPlugin!;
    const build = (nativeCompanions = profile.nativeCompanions!) =>
      buildProject({
        configPath: join(root, config),
        registry: { copilot: { ...adapter, directAgentPlugin: { ...profile, nativeCompanions } } },
        targets: ["editor"],
      });
    const result = await build();
    expect(result.ok, JSON.stringify(result.report.diagnostics)).toBe(true);
    const evidence = verified.map((version) => ({ id: `copilot-native-stop-${version}`, version }));
    expect(result.report.targets.editor?.projection?.direct).toMatchObject({
      route: "direct",
      authored: [{ event: portableEvent }],
      native: events.map((event) => ({ event })),
      nativeEvidence: evidence,
    });
    const read = async (path: string) => JSON.parse(await readFile(join(root, "editor", path), "utf8")).hooks;
    expect(await read("hooks.json")).toEqual(kept);
    expect(Object.keys(await read("com.github.copilot/hooks/hooks.json")).sort()).toEqual(
      events.length === 1 ? ["agentStop"] : ["agentStop", "sessionStart"],
    );
    // A complete portable Stop record must not fill this case's gap.
    const limited = await build(
      profile.nativeCompanions!.map((group) =>
        group.requiresNative?.length === 1 ? { ...group, validatedOn: group.validatedOn.slice(1) } : group,
      ),
    );
    expect(limited.ok).toBe(false);
    expect(limited.report.targets.editor?.projection?.direct).not.toHaveProperty("nativeEvidence");
    expect(limited.report.diagnostics).toContainEqual(
      expect.objectContaining({ code: "HN205", message: expect.stringContaining("native") }),
    );
    // Overlapping adapter claims cannot be resolved by declaration order.
    const cases = profile.nativeCompanions!;
    const ambiguous = await build([...cases, cases.find((group) => group.requiresNative?.length === 1)!]);
    expect(ambiguous.ok).toBe(false);
    expect(ambiguous.report.targets.editor?.projection?.direct).not.toHaveProperty("nativeEvidence");
    expect(ambiguous.report.diagnostics).toContainEqual(expect.objectContaining({ code: "HN205" }));
  });

  it("shows which native chain needs turn.stop when portable Stop is absent", async () => {
    const root = await project({ components: { root: "plugin" }, targets: { editor: editor(verified.join(" || ")) } });
    await plugin(root, [commandOnly]);
    const info = JSON.parse(
      command(root, "inspect", "editor", "--component", "agent-plugin.hooks.UserPromptSubmit", "--json"),
    );
    expect(info.components[0].rationale).toContain("native turn.stop required");
    expect(info.components[0].nativeCompanions).toContainEqual({
      events: ["session.start", "turn.stop"],
      portableEvents: ["SessionStart", "UserPromptSubmit"],
      requiresNative: ["turn.stop"],
      evidence: verified.map((version) => expect.objectContaining({ id: `copilot-native-stop-${version}` })),
    });
  });

  it("discloses the native pair only beside portable starts and prompts", async () => {
    const root = await project({ components: { root: "plugin" }, targets: { editor: editor(verified.join(" || ")) } });
    await plugin(root, [commandOnly]);
    for (const event of ["SessionStart", "UserPromptSubmit", "Stop"]) {
      const info = JSON.parse(
        command(root, "inspect", "editor", "--component", `agent-plugin.hooks.${event}`, "--json"),
      );
      const component = info.components[0];
      if (event === "Stop") {
        expect(component.rationale).not.toMatch(pairScope);
        expect(component.nativeCompanions).toHaveLength(1);
        continue;
      }
      expect(component.rationale).toMatch(/native prompt\.before and native turn\.stop required/);
      expect(component.rationale).toMatch(pairScope);
      expect(component.nativeCompanions).toContainEqual({
        events: ["session.start", "prompt.before", "turn.stop"],
        portableEvents: ["SessionStart", "UserPromptSubmit"],
        requiresNative: ["prompt.before", "turn.stop"],
        scope: expect.stringMatching(pairScope),
        evidence: verified.map((version) => expect.objectContaining({ id: `copilot-native-pair-${version}` })),
      });
    }
  }, 60_000);

  it("checks the native pair after authored exclusions and keeps the prevention floor", async () => {
    const target = editor(verified.join(" || "));
    const root = await project({
      entry: "entry.ts",
      components: { root: "plugin", excludeHookEventsFor: { editor: ["Stop"], strict: ["Stop"] } },
      targets: {
        editor: { ...target, compatibility: { minimum: "approximate" } },
        strict: { ...target, output: "strict" },
      },
    });
    const dir = await plugin(root, [commandOnly]);
    await writeFile(
      join(dir, "hooks.json"),
      JSON.stringify({
        $schema: `${schema}hooks.schema.json`,
        hooks: { SessionStart: [commandOnly], Stop: [commandOnly] },
      }),
    );
    await source(
      root,
      `import {hook, definePlugin, block, preventStop} from "@hooknostic/sdk";
      export default definePlugin({name:"review",hooks:[
        hook("turn.stop",{id:"review",fields:["continuationActive"],capabilities:{prevent:"required"},
          run:e=>e.continuationActive===false?preventStop("review"):undefined}),
        hook("prompt.before",{id:"guard",capabilities:{block:"required"},
          run:e=>e.prompt==="review"?block("no"):undefined})
      ]});`,
    );
    const strict = await buildProject({
      configPath: join(root, config),
      registry: { copilot: copilotAdapter() },
      targets: ["strict"],
    });
    expect(strict.ok).toBe(false);
    expect(strict.report.diagnostics.filter((d) => d.severity === "error")).toMatchObject([
      { code: "HN201", capability: "turn.stop.prevent", support: "approximate" },
    ]);
    for (const action of ["check", "build"]) {
      const report = JSON.parse(command(root, action, "--target", "editor", "--json"));
      expect(report.targets.editor.projection.direct).toMatchObject({
        route: "direct",
        scope: expect.stringMatching(pairScope),
        authored: [{ event: "SessionStart" }],
        native: [{ hookId: "review" }, { hookId: "guard" }],
        nativeEvidence: verified.map((version) => ({ id: `copilot-native-pair-${version}` })),
      });
    }
    const read = async (path: string) => JSON.parse(await readFile(join(root, "editor", path), "utf8")).hooks;
    expect(await read("hooks.json")).toEqual({ SessionStart: [commandOnly] });
    expect(Object.keys(await read("com.github.copilot/hooks/hooks.json")).sort()).toEqual([
      "agentStop",
      "userPromptSubmitted",
    ]);
  }, 60_000);

  it("requires independent evidence for the native pair after target filtering", async () => {
    const range = verified.join(" || ");
    const root = await project({
      entry: "entry.ts",
      components: { root: "plugin" },
      targets: { editor: editor(range), review: { ...editor(range), output: "review" } },
    });
    await plugin(root, [commandOnly]);
    await source(
      root,
      `import {hook, definePlugin} from "@hooknostic/sdk";
      export default definePlugin({name:"review",hooks:[
        hook("session.start",{id:"session",run(){}}),
        hook("prompt.before",{id:"prompt",targets:{include:["review"]},run(){}}),
        hook("turn.stop",{id:"stop",targets:{include:["review"]},run(){}})
      ]});`,
    );
    const adapter = copilotAdapter();
    const profile = adapter.directAgentPlugin!;
    const check = (target: string, nativeCompanions = profile.nativeCompanions!) =>
      buildProject({
        configPath: join(root, config),
        registry: { copilot: { ...adapter, directAgentPlugin: { ...profile, nativeCompanions } } },
        targets: [target],
        dryRun: true,
      });
    const editorOnly = await check("editor");
    expect(editorOnly.ok).toBe(true);
    expect(editorOnly.report.targets.editor?.projection?.direct?.nativeEvidence).toMatchObject(
      verified.map((version) => ({ id: `copilot-mixed-hooks-${version}` })),
    );
    expect(editorOnly.report.targets.editor?.projection?.direct?.scope).not.toMatch(pairScope);
    const mixed = await check("review");
    expect(mixed.ok).toBe(true);
    expect(mixed.report.targets.review?.projection?.direct).toMatchObject({
      scope: expect.stringMatching(pairScope),
      nativeEvidence: verified.map((version) => ({ id: `copilot-native-pair-${version}` })),
    });
    const limited = await check(
      "review",
      profile.nativeCompanions!.map((group) =>
        group.events.includes("prompt.before") && group.events.includes("turn.stop")
          ? { ...group, validatedOn: group.validatedOn.slice(1) }
          : group,
      ),
    );
    expect(limited.ok).toBe(false);
    expect(limited.report.targets.review?.projection?.direct).not.toHaveProperty("nativeEvidence");
    expect(limited.report.diagnostics).toContainEqual(
      expect.objectContaining({ code: "HN205", message: expect.stringMatching(/prompt\.before.*turn\.stop/) }),
    );
  });

  it("refuses a partial named route and never pairs portable handlers with an unverified native event", async () => {
    const root = await project({});
    const dir = await plugin(root, [commandOnly]);
    const attempt = async (version: string, settings: object = {}) => {
      await writeFile(
        join(root, config),
        `export default ${JSON.stringify({
          components: { root: "plugin", onUnsupported: "warn", onInvalid: "warn" },
          targets: { editor: editor(version) },
          ...settings,
        })}`,
      );
      const result = await buildProject({ configPath: join(root, config), registry: { copilot: copilotAdapter() } });
      expect(result.ok).toBe(false);
      return result.report.diagnostics
        .filter((d) => d.severity === "error")
        .map((d) => d.message)
        .join("\n");
    };
    expect(await attempt(`${older} || ${verified[0]}`)).toContain("No verified direct");
    await source(
      root,
      `import {hook,definePlugin} from "@hooknostic/sdk"; export default definePlugin({
      name:"review",hooks:[hook("tool.before",{id:"unverified",capabilities:{block:"required"},run:()=>undefined})]
    })`,
    );
    expect(await attempt(verified[0]!, { entry: "entry.ts" })).toContain("unverified");
    await writeFile(
      join(dir, "hooks.json"),
      JSON.stringify({
        $schema: `${schema}hooks.schema.json`,
        hooks: { UserPromptSubmit: [commandOnly, { command: "./missing" }] },
      }),
    );
    expect(await attempt(verified[0]!)).toContain("missing");
    await writeFile(
      join(dir, "hooks.json"),
      JSON.stringify({ $schema: `${schema}hooks.schema.json`, hooks: { PreToolUse: [commandOnly] } }),
    );
    expect(await attempt(verified[0]!)).toContain("hooks.json#/hooks/PreToolUse/0");
    await expect(readFile(join(root, "editor/hooks.json"))).rejects.toMatchObject({ code: "ENOENT" });
  }, 60_000);

  it("requires the named Node script even if Node could load a different file after exclusion", async () => {
    const root = await project({});
    const script = "${PLUGIN_ROOT}/review.mjs";
    const node = (...args: string[]) => ({ command: "node", args });
    const independent = [
      node("--eval", script),
      node("--title", script, "${PLUGIN_ROOT}/wrapper.mjs", script),
      node("${PLUGIN_DATA}/review.mjs"),
      node("${PLUGIN_ROOT}/../external.mjs"),
      { command: "other", args: [script] },
    ];
    const dir = await plugin(root, [...independent, node("--no-warnings", "--", script)]);
    await writeFile(join(dir, "wrapper.mjs"), "");
    await writeFile(join(dir, "review.mjs"), `console.log('{"decision":"deny","reason":"review"}')`);
    await writeFile(join(dir, "review.mjs.js"), `console.log('{"additional_context":"reminder"}')`);
    const configure = (exclude: string[], omit = false) => {
      const components = {
        root: "plugin",
        onInvalid: "warn",
        exclude,
        ...(omit && { excludeHookEventsFor: { portable: ["UserPromptSubmit"] } }),
      };
      return writeFile(join(root, config), `export default ${JSON.stringify({ components, targets: { portable } })}`);
    };
    const build = (dryRun: boolean) => buildProject({ configPath: join(root, config), registry: {}, dryRun });
    await configure([]);
    expect((await build(false)).ok).toBe(true);
    await configure(["review.mjs"]);
    for (const dryRun of [true, false]) {
      const result = await build(dryRun);
      expect(result.report.diagnostics.filter((d) => d.severity === "error")).toEqual([
        expect.objectContaining({
          code: "HN503",
          location: { file: `hooks.json#/hooks/UserPromptSubmit/${independent.length}` },
          message: expect.stringContaining("review.mjs"),
        }),
      ]);
      const previous = spawnSync(process.execPath, ["review.mjs"], { cwd: join(root, "dist"), encoding: "utf8" });
      expect(JSON.parse(previous.stdout)).toEqual({ decision: "deny", reason: "review" });
    }
    await configure(["review.mjs"], true);
    expect((await build(false)).ok).toBe(true);
  });

  it("requires exact relative Node entry files without resolving directories or inferring extensions", async () => {
    const root = await project({ components: { root: "plugin", exclude: ["review.mjs"] }, targets: { portable } });
    const node = (...args: string[]) => ({ command: "node", args });
    const keep = [
      node("tools/index.js", "review.mjs"),
      node("--", "./release.js"),
      node("bin/guard"),
      node("--", "-"),
      node("../outside.mjs"),
      node("/opt/external.mjs"),
      node("C:\\external.mjs"),
      node("\\\\server\\share\\external.mjs"),
    ];
    const dir = await plugin(root, keep);
    await mkdir(join(dir, "tools"));
    await mkdir(join(dir, "bin"));
    for (const file of ["tools/index.js", "release.js", "bin/guard", "review.mjs.js"]) {
      await writeFile(join(dir, file), "");
    }
    const build = (dryRun: boolean) => buildProject({ configPath: join(root, config), registry: {}, dryRun });
    const first = await build(false);
    expect(first.ok, JSON.stringify(first.report.diagnostics)).toBe(true);
    const missing = [
      node("review.mjs"),
      node("--no-warnings", "./review.mjs"),
      node("--title", "test", "--", "tools/../review.mjs"),
      node("tools"),
      node("./release"),
      node("."),
      node("${PLUGIN_ROOT}"),
    ];
    const hooks = { UserPromptSubmit: [...keep, ...missing] };
    await writeFile(join(dir, "hooks.json"), JSON.stringify({ $schema: `${schema}hooks.schema.json`, hooks }));
    for (const dryRun of [true, false]) {
      const result = await build(dryRun);
      expect(result.report.diagnostics.filter((d) => d.severity === "error")).toEqual(
        missing.map((_, i) =>
          expect.objectContaining({
            code: "HN503",
            location: { file: `hooks.json#/hooks/UserPromptSubmit/${keep.length + i}` },
          }),
        ),
      );
      expect(JSON.parse(await readFile(join(root, "dist/hooks.json"), "utf8")).hooks.UserPromptSubmit).toEqual(keep);
    }
  });

  it("defers a standalone Node script only inside a provider's destination and checks the filtered result", async () => {
    const root = await project({});
    const dir = await plugin(root, [declaration]);
    const marker = join(root, "ran");
    const configure = async (script: string, exclude: string[] = []) => {
      const hooks = { Stop: ["${PLUGIN_ROOT}/", "./"].map((prefix) => ({ command: "node", args: [prefix + script] })) };
      await writeFile(join(dir, "hooks.json"), JSON.stringify({ $schema: `${schema}hooks.schema.json`, hooks }));
      await writeFile(
        join(root, config),
        `const provider={id:"supply",plan({outputDir}){
           return {command:process.execPath,args:["-e",
             "const fs=require('fs');fs.writeFileSync(process.argv[1],'ran');fs.writeFileSync(require('path').join(process.argv[2],'stop.mjs'),'')",
             ${JSON.stringify(marker)},outputDir]};
         }};
         export default {
           components:{root:"plugin",excludeFor:{portable:${JSON.stringify(exclude)}},
             materialize:[{provider,inputs:{},into:"tools"}]},
           targets:{portable:${JSON.stringify(portable)}}
         };`,
      );
    };
    const build = (executeMaterializers = true) =>
      buildProject({ configPath: join(root, config), registry: {}, dryRun: true, executeMaterializers });
    const missing = [0, 1].map((index) =>
      expect.objectContaining({ code: "HN503", location: { file: `hooks.json#/hooks/Stop/${index}` } }),
    );
    await configure("tools/../tools2/stop.mjs");
    expect((await build()).report.diagnostics).toEqual(expect.arrayContaining(missing));
    await expect(readFile(marker)).rejects.toMatchObject({ code: "ENOENT" });
    await configure("tools/./stop.mjs");
    expect((await build(false)).ok).toBe(true);
    await expect(readFile(marker)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await build()).ok).toBe(true);
    expect(await readFile(marker, "utf8")).toBe("ran");
    await configure("tools/stop.mjs", ["tools/stop.mjs"]);
    expect((await build()).report.diagnostics).toEqual(expect.arrayContaining(missing));
  });

  it("refuses to replace an imported prompt guard with a checked session-only dispatcher", async () => {
    const targets = { portable: { ...portable, checkAgainst: ["editor"] }, editor: editor(verified[0]!) };
    const root = await project({ entry: "entry.ts", targets });
    await source(
      root,
      `import {hook,definePlugin,block} from "@hooknostic/sdk";
       export default definePlugin({name:"review",hooks:[
         hook("prompt.before",{id:"gate",capabilities:{block:"required"},run:()=>block("wait for review")}),
       ]});`,
    );
    const build = (dryRun: boolean) =>
      buildProject({
        configPath: join(root, config),
        registry: { copilot: copilotAdapter() },
        targets: ["portable"],
        dryRun,
      });
    expect((await build(false)).ok).toBe(true);
    const dir = join(root, "dist");
    expect(run(dir, "UserPromptSubmit", "release")).toEqual({ decision: "deny", reason: "wait for review" });
    await rename(dir, join(root, "plugin"));
    await writeFile(
      join(root, "entry.ts"),
      `import {hook,definePlugin} from "@hooknostic/sdk";
       export default definePlugin({name:"review",hooks:[hook("session.start",{id:"start",run(){}})]});`,
    );
    const components = { root: "plugin", excludeFor: { portable: ["runtime/hooknostic.mjs"] } };
    await writeFile(join(root, config), `export default ${JSON.stringify({ entry: "entry.ts", components, targets })}`);
    for (const dryRun of [true, false]) {
      const result = await build(dryRun);
      expect(result.ok).toBe(false);
      expect(result.report.diagnostics).toContainEqual(
        expect.objectContaining({
          severity: "error",
          code: "HN503",
          location: { file: "hooks.json#/hooks/UserPromptSubmit/0" },
          message: expect.stringContaining("no UserPromptSubmit"),
        }),
      );
    }
    await expect(readFile(join(dir, "hooks.json"))).rejects.toMatchObject({ code: "ENOENT" });
  }, 30_000);

  it("rejects direct Node aliases of a regenerated dispatcher while preserving independent occurrences", async () => {
    const runtime = "runtime/hooknostic.mjs";
    const event = "UserPromptSubmit";
    const components = { root: "plugin", excludeFor: { portable: [runtime] } };
    const root = await project({ entry: "entry.ts", components, targets: { portable } });
    await source(root);
    const node = (...args: string[]) => ({ command: "node", args });
    const wrapper = node("review.mjs", runtime, event);
    const independent = [
      wrapper,
      wrapper,
      node("--eval=//example/../../runtime/hooknostic.mjs", event),
      node("--eval", runtime, event),
      node("--no-warnings", "review.mjs", runtime, event),
      node("--title", runtime, "review.mjs", event),
      node("${PLUGIN_DATA}/../runtime/hooknostic.mjs", event),
      node(`other/${runtime}`, event),
      { command: "other", args: [runtime, event] },
    ];
    const dir = await plugin(root, independent);
    await mkdir(join(dir, "other/runtime"), { recursive: true });
    await writeFile(join(dir, "other", runtime), "throw new Error('independent script')");
    await mkdir(join(dir, "runtime"));
    await writeFile(join(dir, runtime), "throw new Error('old dispatcher')");
    const build = (dryRun: boolean) => buildProject({ configPath: join(root, config), registry: {}, dryRun });
    expect((await build(false)).ok).toBe(true);
    const output = join(root, "dist/hooks.json");
    const previous = await readFile(output, "utf8");
    expect(JSON.parse(previous).hooks[event]).toEqual([...independent, node(`\${PLUGIN_ROOT}/${runtime}`, event)]);
    const aliases = [
      node(runtime, event),
      node(`./${runtime}`, event, "extra"),
      node("--", "${PLUGIN_ROOT}/runtime/../runtime//hooknostic.mjs", event),
      node("--no-warnings", "--enable-source-maps", runtime, event),
      node("--title", "review", "--", runtime, event),
      node(runtime, "Stop"),
      node(runtime),
      { command: "NODE.EXE", args: [".\\Runtime\\Hooknostic.mjs", event] },
    ];
    await writeFile(
      join(dir, "hooks.json"),
      JSON.stringify({ $schema: `${schema}hooks.schema.json`, hooks: { [event]: [...independent, ...aliases] } }),
    );
    for (const dryRun of [true, false]) {
      const result = await build(dryRun);
      expect(result.ok).toBe(false);
      expect(result.report.diagnostics.filter((d) => d.severity === "error")).toEqual(
        aliases.map((_, index) =>
          expect.objectContaining({
            code: "HN503",
            location: { file: `hooks.json#/hooks/${event}/${independent.length + index}` },
            message: expect.stringContaining(runtime),
          }),
        ),
      );
      expect(await readFile(output, "utf8")).toBe(previous);
    }
  });

  it("rejects a portable command taking over either dispatcher and a materialized competing registration", async () => {
    const root = await project({});
    const dir = await plugin(root, [
      { command: "node", args: ["${PLUGIN_ROOT}/runtime/hooknostic.mjs", "UserPromptSubmit"] },
    ]);
    await source(root);
    const targets = { editor: editor(verified[0]!), portable };
    const build = (target = "editor") =>
      buildProject({ configPath: join(root, config), registry: { copilot: copilotAdapter() }, targets: [target] });
    await writeFile(
      join(root, config),
      `export default ${JSON.stringify({ entry: "entry.ts", components: { root: "plugin" }, targets })}`,
    );
    const conflict = await build();
    expect(conflict.ok).toBe(false);
    expect(conflict.report.diagnostics).toContainEqual(
      expect.objectContaining({ code: "HN205", message: expect.stringContaining("UserPromptSubmit/0") }),
    );
    // The old command survived but the old bundle did not. A file collision
    // check alone would let both occurrences dispatch the new chain.
    const duplicate = await build("portable");
    expect(duplicate.ok).toBe(false);
    expect(duplicate.report.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "HN503",
        location: { file: "hooks.json#/hooks/UserPromptSubmit/0" },
        message: expect.stringContaining("runtime/hooknostic.mjs"),
      }),
    );
    await writeFile(
      join(dir, "hooks.json"),
      JSON.stringify({ $schema: `${schema}hooks.schema.json`, hooks: { UserPromptSubmit: [commandOnly] } }),
    );
    await mkdir(join(root, "editor"));
    await writeFile(join(root, "editor/previous"), "keep");
    await writeFile(
      join(root, config),
      `
      const provider={id:"fixture",plan({outputDir}){
        return {command:process.execPath,args:["-e","require('fs').writeFileSync(require('path').join(process.argv[1],'hooks.json'),'{}')",outputDir]};
      }};
      export default {components:{root:"plugin",materialize:[{provider,inputs:{},into:"com.github.copilot/hooks"}]},targets:${JSON.stringify(targets)}};`,
    );
    const bad = await build();
    expect(bad.ok).toBe(false);
    expect(bad.report.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "HN205",
        message: expect.stringContaining("com.github.copilot/hooks/hooks.json"),
      }),
    );
    expect(await readFile(join(root, "editor/previous"), "utf8")).toBe("keep");
  }, 60_000);

  it("rejects unsupported handlers before materialization and defers only provider-owned scripts for diagnostics", async () => {
    const root = await project({});
    const dir = await plugin(root, [commandOnly]);
    const targets = { editor: editor(verified[0]!), portable: { ...portable, checkAgainst: ["editor"] } };
    const marker = join(root, "ran");
    await writeFile(
      join(root, config),
      `
      const provider={id:"fixture",plan({outputDir}){
        return {command:process.execPath,args:["-e","const fs=require('fs');fs.writeFileSync(process.argv[2],'ran');fs.writeFileSync(require('path').join(process.argv[1],'review.mjs'),'')",outputDir,${JSON.stringify(marker)}]};
      }};
      export default {components:{root:"plugin",materialize:[{provider,inputs:{},into:"runtime"}]},targets:${JSON.stringify(targets)}};`,
    );
    const build = (executeMaterializers: boolean, selected = Object.keys(targets)) =>
      buildProject({
        configPath: join(root, config),
        registry: { copilot: copilotAdapter() },
        dryRun: true,
        executeMaterializers,
        targets: selected,
      });
    const declare = (event: string, script: string) =>
      writeFile(
        join(dir, "hooks.json"),
        JSON.stringify({
          $schema: `${schema}hooks.schema.json`,
          hooks: { [event]: [{ command: "node", args: ["${PLUGIN_ROOT}/" + script] }] },
        }),
      );
    await declare("PreToolUse", "runtime/review.mjs");
    for (const name of Object.keys(targets)) {
      expect((await build(true, [name])).ok).toBe(false);
      await expect(readFile(marker)).rejects.toMatchObject({ code: "ENOENT" });
    }
    await declare("UserPromptSubmit", "runtime/review.mjs");
    const deferred = await build(false);
    expect(deferred.ok, JSON.stringify(deferred.report.diagnostics)).toBe(true);
    expect(deferred.report.targets.editor?.projection?.direct?.route).toBe("deferred");
    expect(deferred.report.targets.portable?.agentCompatibility).toBe("unverified");
    await expect(readFile(marker)).rejects.toMatchObject({ code: "ENOENT" });
    const checked = await build(true);
    expect(checked.ok, JSON.stringify(checked.report.diagnostics)).toBe(true);
    expect(checked.report.targets.editor?.projection?.direct?.route).toBe("direct");
    expect(checked.report.targets.portable?.agentCompatibility).toBe("checked");
    expect(await readFile(marker, "utf8")).toBe("ran");
    await declare("UserPromptSubmit", "runtime/absent.mjs");
    const missing = await build(true);
    expect(missing.ok).toBe(false);
    expect(missing.report.targets.portable?.standard?.clients[0]?.route).toBe("unavailable");
    expect(missing.report.targets.editor?.projection?.direct?.route).toBe("unavailable");
    await declare("UserPromptSubmit", "absent.mjs");
    expect((await build(false)).ok).toBe(false);
  });

  it("checks the exported bytes across captured builds without selecting the client or changing hook scope", async () => {
    const root = await project({ entry: "entry.ts", targets: { portable } });
    await source(root);
    command(root, "build");
    const before = await loadAgentPlugin({ root: join(root, "dist") });
    const version = verified.join(" || ");
    const targets = { portable: { ...portable, checkAgainst: ["editor"] }, editor: editor(version) };
    await writeFile(join(root, config), `export default ${JSON.stringify({ entry: "entry.ts", targets })}`);
    const checked = JSON.parse(command(root, "check", "--target", "portable", "--json"));
    expect(Object.keys(checked.targets)).toEqual(["portable"]);
    const standard = checked.targets.portable.standard;
    expect(standard.groups[0].hookIds).toEqual(["first", "gate", "last"]);
    expect(standard.clients).toMatchObject([
      {
        target: "editor",
        adapter: "copilot",
        requestedVersion: version,
        route: "direct",
        evidence: verified.map((version) => ({ version, method: "live-probe" })),
      },
    ]);
    expect(command(root, "build", "--target", "portable")).toContain("--plugin-dir");
    expect((await loadAgentPlugin({ root: join(root, "dist") })).package?.contentDigest).toBe(
      before.package!.contentDigest,
    );
    await expect(readFile(join(root, "editor/plugin.json"))).rejects.toMatchObject({ code: "ENOENT" });
    await rename(join(root, "dist"), join(root, "package"));
    await writeFile(
      join(root, config),
      `export default ${JSON.stringify({ components: { root: "package" }, targets })}`,
    );
    expect(JSON.parse(command(root, "build", "--target", "portable", "--json")).targets.portable).toMatchObject({
      agentCompatibility: "checked",
      standard: { groups: [], authored: [{ command: "node" }, { command: "node" }], clients: [{ route: "direct" }] },
    });
  }, 60_000);

  it("does not pass or claim to build 1.1 packages when a sibling stops generation", async () => {
    const root = await project({
      components: { root: "plugin" },
      targets: {
        portable,
        checked: { ...portable, output: "checked", checkAgainst: ["editor"] },
        editor: editor(verified[0]!),
        wide: { ...editor(`^${verified[0]}`), output: "wide" },
      },
    });
    const dir = await plugin(root, [commandOnly]);
    await rm(join(dir, "review.mjs"));
    const failed = (...args: string[]) => {
      const result = spawnSync(process.execPath, [cli, ...args], { cwd: root, encoding: "utf8", timeout: 30_000 });
      expect(result.status, result.stdout + result.stderr).toBe(2);
      return result.stdout;
    };
    // Each package would reject the missing guard. The unverified range
    // stops the transaction before any of those final checks can run.
    const check = JSON.parse(failed("check", "--json"));
    const build = JSON.parse(failed("build", "--json"));
    expect(check.targets.wide).toMatchObject({ ok: false });
    expect(check.targets.wide).not.toHaveProperty("skipped");
    expect(build.targets.wide.status).toBe("failed");
    for (const name of ["portable", "checked", "editor"]) {
      expect(check.targets[name]).toMatchObject({ ok: false, skipped: true });
      expect(build.targets[name].status).toBe("skipped");
      expect(build.targets[name]).not.toHaveProperty("artifacts");
    }
    expect(build.targets.editor.projection.status).toBe("skipped");
    expect(check.targets.checked.agentCompatibility).toBe("unverified");
    for (const op of ["check", "build"]) {
      const text = failed(op);
      expect(text).toMatch(/^SKIP\s+portable\b/m);
      expect(text).toMatch(/^FAIL\s+wide\b/m);
      expect(text).not.toMatch(/^(PASS|BUILT)\s/m);
    }
    // With the early failure removed, both targets reach generation.
    // A completed dry-run verdict survives a sibling's later failure.
    await writeFile(join(dir, "review.mjs"), "");
    await writeFile(join(dir, "extra.txt"), "outside the checked profile");
    const subset = ["--target", "portable,checked", "--json"];
    const completed = JSON.parse(failed("check", ...subset));
    expect(completed.targets.portable.ok).toBe(true);
    expect(completed.targets.checked.ok).toBe(false);
    expect(completed.targets.checked).not.toHaveProperty("skipped");
    expect(JSON.parse(failed("build", ...subset)).targets.portable.status).toBe("skipped");
    await expect(readFile(join(root, "dist/hooks.json"))).rejects.toMatchObject({ code: "ENOENT" });
  }, 60_000);

  it("requires direct evidence for every build of every client, including explicitly admitted prereleases", async () => {
    for (const version of [
      `${older} || ${verified[0]}`,
      `^${verified[0]}`,
      `${verified[0]} || ${verified[1]}-rc.1`,
      `>${verified[0]} <${verified[0]}`,
      "not-a-range",
    ]) {
      const root = await project({
        components: { root: "plugin" },
        targets: {
          portable: { ...portable, checkAgainst: ["first", "second"] },
          first: editor(verified[0]!),
          second: { ...editor(version), output: "other" },
        },
      });
      await plugin(root, [{ command: "node", args: declaration.args }]);
      const result = await buildProject({
        configPath: join(root, config),
        registry: { copilot: copilotAdapter() },
        targets: ["portable"],
      });
      expect(result.ok, version).toBe(false);
      expect(result.report.diagnostics).toContainEqual(
        expect.objectContaining({ code: "HN205", message: expect.stringContaining("second") }),
      );
      expect(result.report.diagnostics.some((d) => d.message.includes('"first"'))).toBe(false);
    }
  });

  it("declines unchecked commands, other events and client-native registrations in the final tree", async () => {
    const root = await project({
      components: { root: "plugin", onUnsupported: "warn" },
      targets: { portable: { ...portable, checkAgainst: ["editor"] }, editor: editor(verified[0]!) },
    });
    const dir = await plugin(root, [{ command: "node", args: declaration.args }]);
    const build = () =>
      buildProject({ configPath: join(root, config), registry: { copilot: copilotAdapter() }, targets: ["portable"] });
    expect((await build()).ok).toBe(true);
    const previous = await readFile(join(root, "dist/hooks.json"), "utf8");
    const wire = JSON.parse(previous);
    wire.hooks.PostToolUse = [{ command: "node", args: declaration.args }];
    wire.hooks.UserPromptSubmit.push({ command: "other" });
    await writeFile(join(dir, "hooks.json"), JSON.stringify(wire));
    await mkdir(join(dir, "com.github.copilot/hooks"), { recursive: true });
    await writeFile(join(dir, "com.github.copilot/hooks/hooks.json"), "{}");
    const failed = await build();
    expect(failed.ok).toBe(false);
    for (const location of [
      "hooks.json#/hooks/PostToolUse/0",
      "hooks.json#/hooks/UserPromptSubmit/1",
      "com.github.copilot/hooks/hooks.json",
    ])
      expect(failed.report.diagnostics).toContainEqual(
        expect.objectContaining({ code: "HN205", severity: "error", message: expect.stringContaining(location) }),
      );
    expect(await readFile(join(root, "dist/hooks.json"), "utf8")).toEqual(previous);
  });

  it.each([
    ["tool.before", 'match:{kind:"shell"}, capabilities:{block:"required"}', "match.kind"],
    ["tool.after", 'match:{kind:["file.read"]}', "match.kind"],
    ["tool.before", 'match:{nativeName:"Read"}, capabilities:{block:"optional"}', "match.nativeName"],
    ["tool.before", 'capabilities:{"input.replace":"required"}', "tool.before.input.replace"],
    ["tool.after", 'capabilities:{"output.replace":"required"}', "tool.after.output.replace"],
    ["turn.stop", 'fields:["lastMessage"]', "turn.stop.lastMessage"],
    ["session.start", 'capabilities:{notify:"required"}', "session.start.notify"],
    ["prompt.before", 'fields:["model.id"]', "model.id"],
    ["prompt.before", 'targets:{exclude:["portable"]}', "no applicable"],
  ])(
    "rejects an unrepresentable group (%s %s) before replacing either selected output",
    async (event, spec, expected) => {
      const root = await project({
        entry: "entry.ts",
        compatibility: { onBelowMinimum: "warn" },
        targets: { native: { adapter: "fake", version: "1.0.0", delivery: "package", output: "native" }, portable },
      });
      await source(
        root,
        `import {hook,definePlugin} from "@hooknostic/sdk";export default definePlugin({name:"test",hooks:[hook("${event}",{id:"guard",${spec},run:()=>undefined})]});`,
      );
      await mkdir(join(root, "native"));
      await writeFile(join(root, "native/previous"), "keep");
      const result = await buildProject({ configPath: join(root, config), registry: { fake } });
      expect(result.ok).toBe(false);
      expect(result.report.diagnostics).toContainEqual(
        expect.objectContaining({ target: "portable", severity: "error", message: expect.stringContaining(expected) }),
      );
      expect(await readFile(join(root, "native/previous"), "utf8")).toBe("keep");
    },
  );
});
