import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  AGENT_PLUGIN_MANIFEST_SCHEMA,
  AGENT_PLUGIN_MCP_SCHEMA,
  loadAgentPlugin,
  loadProjectComponents,
  packageComponents,
  serializeAgentPlugin,
  validateContainedCommands,
} from "./index.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("loadProjectComponents", () => {
  it("reports a missing direct MCP source instead of rejecting", async () => {
    const root = await mkdtemp(join(tmpdir(), "hooknostic-project-mcp-missing-"));
    roots.push(root);
    const path = join(root, "missing-mcp.json");

    const loaded = await loadProjectComponents({ mcp: path, projectRoot: root });

    expect(loaded.source.mcp).toBeUndefined();
    expect(loaded.issues).toEqual([
      expect.objectContaining({
        severity: "error",
        scope: "mcp",
        path,
        message: expect.stringContaining("could not load direct MCP source"),
      }),
    ]);
  });

  it("reports an excluded direct MCP source instead of rejecting", async () => {
    const root = await mkdtemp(join(tmpdir(), "hooknostic-project-mcp-excluded-"));
    roots.push(root);
    const path = join(root, ".env");
    await writeFile(
      path,
      JSON.stringify({
        $schema: AGENT_PLUGIN_MCP_SCHEMA,
        mcpServers: {},
      }),
    );

    const loaded = await loadProjectComponents({ mcp: path, projectRoot: root });

    expect(loaded.source.mcp).toBeUndefined();
    expect(loaded.issues).toEqual([
      expect.objectContaining({
        severity: "error",
        scope: "mcp",
        path,
        message: expect.stringContaining("excluded secret/configuration file"),
      }),
    ]);
  });

  // A direct source expands ${NAME} in args, env and cwd but never in command,
  // so a placeholder-like command would launch as a literal nobody meant.
  it("refuses a placeholder-like command in a direct MCP source", async () => {
    const root = await mkdtemp(join(tmpdir(), "hooknostic-project-mcp-command-"));
    roots.push(root);
    const path = join(root, "mcp.json");
    await writeFile(
      path,
      JSON.stringify({
        $schema: AGENT_PLUGIN_MCP_SCHEMA,
        mcpServers: { tool: { type: "stdio", command: "${TOOL}" }, node: { type: "stdio", command: "node" } },
      }),
    );

    const loaded = await loadProjectComponents({ mcp: path, projectRoot: root });

    expect(Object.keys(loaded.source.mcp?.config.mcpServers ?? {})).toEqual(["node"]);
    expect(loaded.issues).toContainEqual(
      expect.objectContaining({ severity: "warn", scope: "mcp", path: "mcp.json#/mcpServers/tool" }),
    );
  });

  it("preserves target-native frontmatter while validating portable skill fields", async () => {
    const root = await mkdtemp(join(tmpdir(), "hooknostic-project-skills-"));
    roots.push(root);
    await mkdir(join(root, "review"), { recursive: true });
    const manifest = [
      "---",
      "name: review",
      "description: Review a change",
      "disable-model-invocation: true",
      "---",
      "Body",
      "",
    ].join("\n");
    await writeFile(join(root, "review/SKILL.md"), manifest);

    const loaded = await loadProjectComponents({ skills: [root] });

    expect(loaded.issues).toEqual([]);
    expect(loaded.source.origin).toBe("direct");
    expect(loaded.source.skills.map((skill) => skill.name)).toEqual(["review"]);
    expect(new TextDecoder().decode(loaded.source.skills[0]!.files[0]!.contents)).toBe(manifest);
  });

  it("applies configured exclusions relative to every direct skill root", async () => {
    const root = await mkdtemp(join(tmpdir(), "hooknostic-project-skill-excludes-"));
    roots.push(root);
    await mkdir(join(root, "review/assets"), { recursive: true });
    await mkdir(join(root, "review/scripts/__pycache__"), { recursive: true });
    await writeFile(join(root, "review/SKILL.md"), "---\nname: review\ndescription: Review a change\n---\n");
    await writeFile(join(root, "review/assets/local.txt"), "local-only");
    await writeFile(join(root, "review/credentials.md"), "secret");
    await writeFile(join(root, "review/scripts/__pycache__/helper.pyc"), "bytecode");
    await writeFile(join(root, "review/reference.md"), "included");

    const loaded = await loadProjectComponents({
      skills: [root],
      exclude: ["**/assets/**", "**/__pycache__/**", "review/credentials.md"],
    });

    expect(loaded.issues).toEqual([]);
    expect(loaded.source.skills[0]!.files.map((file) => file.path)).toEqual(["reference.md", "SKILL.md"]);
  });

  it("marks declared skill files executable across every listed directory", async () => {
    const root = await mkdtemp(join(tmpdir(), "hooknostic-project-skill-exec-"));
    roots.push(root);
    const other = await mkdtemp(join(tmpdir(), "hooknostic-project-skill-exec-other-"));
    roots.push(other);
    await mkdir(join(root, "review/scripts"), { recursive: true });
    await writeFile(join(root, "review/SKILL.md"), "---\nname: review\ndescription: Review a change\n---\n");
    await writeFile(join(root, "review/scripts/helper.sh"), "#!/bin/sh\n");
    await writeFile(join(root, "review/reference.md"), "included");
    await mkdir(join(other, "deploy"), { recursive: true });
    await writeFile(join(other, "deploy/SKILL.md"), "---\nname: deploy\ndescription: Ship a change\n---\n");
    await writeFile(join(other, "deploy/run"), "#!/bin/sh\n");

    // One declaration reaches both listed directories, which is why modes are
    // resolved once every skill has loaded rather than per directory.
    const loaded = await loadProjectComponents({
      skills: [root, other],
      executableFiles: ["review/scripts/helper.sh", "deploy/run"],
    });

    expect(loaded.issues).toEqual([]);
    // Every base mode is 0644 whatever the host reported (ADR-0013), so the
    // 0755 entries here are the declaration's doing and nothing else's.
    expect(
      Object.fromEntries(
        loaded.source.skills.flatMap((skill) => skill.files.map((file) => [`${skill.name}/${file.path}`, file.mode])),
      ),
    ).toEqual({
      "review/SKILL.md": 0o644,
      "review/reference.md": 0o644,
      "review/scripts/helper.sh": 0o755,
      "deploy/SKILL.md": 0o644,
      "deploy/run": 0o755,
    });
  });

  it("rejects a skill executable entry that names no projected file", async () => {
    const root = await mkdtemp(join(tmpdir(), "hooknostic-project-skill-exec-invalid-"));
    roots.push(root);
    await mkdir(join(root, "review/scripts"), { recursive: true });
    await writeFile(join(root, "review/SKILL.md"), "---\nname: review\ndescription: Review a change\n---\n");
    await writeFile(join(root, "review/scripts/helper.sh"), "#!/bin/sh\n");

    for (const path of [
      "scripts/helper.sh", // the on-disk spelling, missing the skill it lands in
      "review/scripts/HELPER.sh",
      "review/scripts/../scripts/helper.sh",
      "review\\scripts\\helper.sh",
      "review//scripts/helper.sh",
      "missing/run",
      "review",
      "/review/scripts/helper.sh",
    ]) {
      const loaded = await loadProjectComponents({ skills: [root], executableFiles: [path] });
      expect(loaded.issues, path).toContainEqual(expect.objectContaining({ severity: "error", scope: "file" }));
      expect(
        loaded.source.skills.flatMap((skill) => skill.files).every((file) => file.mode === 0o644),
        path,
      ).toBe(true);
    }
  });

  it("allows a direct MCP cwd to leave its source directory only within the project", async () => {
    const root = await mkdtemp(join(tmpdir(), "hooknostic-project-mcp-cwd-"));
    roots.push(root);
    await mkdir(join(root, ".agents"));
    const alias = join(root, "alias");
    await symlink(root, alias, process.platform === "win32" ? "junction" : "dir");
    const path = join(root, ".agents/mcp.json");
    const document = (cwd: string) =>
      JSON.stringify({
        $schema: AGENT_PLUGIN_MCP_SCHEMA,
        mcpServers: { probe: { type: "stdio", command: "node", cwd } },
      });
    await writeFile(path, document("${PLUGIN_ROOT}/.."));

    const packagedSemantics = await loadProjectComponents({ mcp: path });
    expect(packagedSemantics.source.mcp?.config.mcpServers).toEqual({});
    const direct = await loadProjectComponents({ mcp: path, projectRoot: alias });
    expect(direct.issues).toEqual([]);
    expect(direct.source.mcp?.config.mcpServers.probe).toMatchObject({ cwd: "${PLUGIN_ROOT}/.." });

    await writeFile(path, document("${PLUGIN_ROOT}/../.."));
    const escaping = await loadProjectComponents({ mcp: path, projectRoot: root });
    expect(escaping.source.mcp?.config.mcpServers).toEqual({});
  });

  it("rejects direct MCP paths that escape through a symlink or junction", async () => {
    const root = await mkdtemp(join(tmpdir(), "hooknostic-project-mcp-canonical-"));
    const outside = await mkdtemp(join(tmpdir(), "hooknostic-project-mcp-outside-"));
    roots.push(root, outside);
    const source = join(root, ".agents");
    await mkdir(source);
    await writeFile(join(outside, "tool.mjs"), "export {};\n");
    await symlink(outside, join(source, "linked"), process.platform === "win32" ? "junction" : "dir");
    const path = join(source, "mcp.json");
    await writeFile(
      path,
      JSON.stringify({
        $schema: AGENT_PLUGIN_MCP_SCHEMA,
        mcpServers: {
          cwdEscape: { type: "stdio", command: "node", cwd: "./linked" },
          commandEscape: { type: "stdio", command: "./linked/tool.mjs" },
          containedMissing: { type: "stdio", command: "node", cwd: "./missing/child" },
        },
      }),
    );

    const loaded = await loadProjectComponents({ mcp: path, projectRoot: root });
    expect(Object.keys(loaded.source.mcp!.config.mcpServers)).toEqual(["containedMissing"]);
    expect(loaded.issues.filter((issue) => issue.message.includes("invalid and was skipped"))).toHaveLength(2);
  });
});

async function packageRoot(manifest: Record<string, unknown> = {}): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "hooknostic-agent-plugin-"));
  roots.push(root);
  await writeFile(
    join(root, "plugin.json"),
    JSON.stringify({ $schema: AGENT_PLUGIN_MANIFEST_SCHEMA, name: "portable-tools", ...manifest }),
  );
  return root;
}

describe("Agent Plugins 1.1", () => {
  const schema = "https://agent-plugins.org/schemas/1.1.0/";
  const manifest = { $schema: `${schema}plugin.schema.json` };
  const mcp = `${schema}mcp.schema.json`;
  const hooks = `${schema}hooks.schema.json`;
  const writeHooks = (root: string, events: unknown) =>
    writeFile(join(root, "hooks.json"), JSON.stringify({ $schema: hooks, hooks: events }));

  it("rejects conflicting schema declarations before discovery regardless of their order", async () => {
    const root = await packageRoot();
    await writeFile(join(root, "hooks.json"), "{");
    const old = AGENT_PLUGIN_MANIFEST_SCHEMA;
    const current = manifest.$schema;
    for (const pair of [
      [old, current],
      [current, old],
      [old, current, old],
      [current, current],
    ]) {
      const fields = pair.map((id, i) => `"${i ? "$sch\\u0065ma" : "$schema"}":"${id}"`);
      await writeFile(join(root, "plugin.json"), `{"name":"review",${fields.join(",")}}`);
      const loaded = await loadAgentPlugin({ root });
      expect(loaded.package).toBeUndefined();
      expect(loaded.issues).toEqual([
        expect.objectContaining({ severity: "error", scope: "manifest", path: "plugin.json#/$schema" }),
      ]);
    }
    await writeFile(
      join(root, "plugin.json"),
      `{"$schema":"${old}","$schema":"${old.replace("https", "\\u0068ttps")}","name":"review"}`,
    );
    const legacy = await loadAgentPlugin({ root });
    expect(legacy.issues).toEqual([]);
    expect(legacy.package?.specVersion).toBe("1.0.0");
  });

  it("rejects repeated standard manifest fields but ignores unknown fields and opaque namespace contents", async () => {
    const root = await packageRoot();
    const load = async (fields: string) => {
      await writeFile(join(root, "plugin.json"), `{"$schema":"${manifest.$schema}","name":"demo",${fields}}`);
      return loadAgentPlugin({ root });
    };
    for (const [fields, path] of [
      ['"name":"other"', "name"],
      ['"author":{"name":"one","name":"two"}', "author/name"],
      ['"extensions":{"a~/b":{},"a~/b":{}}', "extensions/a~0~1b"],
    ] as const) {
      const result = await load(fields);
      expect(result.package).toBeUndefined();
      expect(result.issues).toEqual([
        expect.objectContaining({
          severity: "error",
          path: `plugin.json#/${path}`,
          message: expect.stringMatching(/duplicate/i),
        }),
      ]);
    }
    const ok = await load('"custom":1,"custom":2,"extensions":{"org.example":{"name":"one","name":"two"}}');
    expect(ok.package).toBeDefined();
    expect(ok.issues).toEqual([expect.objectContaining({ severity: "info" })]);
  });

  it("isolates repeated MCP keys by document, server and nested setting", async () => {
    const root = await packageRoot(manifest);
    const server = '{"type":"stdio","command":"node"}';
    const load = async (members: string) => {
      await writeFile(join(root, "mcp.json"), `{"$schema":"${mcp}",${members}}`);
      return loadAgentPlugin({ root });
    };
    const outer = await load('"mcpServers":{},"mcpServers":{}');
    expect(outer.package?.mcp).toBeUndefined();
    expect(outer.issues[0]?.path).toBe("mcp.json#/mcpServers");
    const result = await load(String.raw`"mcpServers":{
      "a/b~":${server},"a\u002fb~":${server},
      "local":{"type":"stdio","command":"node","args":[],"args":["other"]},
      "env":{"type":"stdio","command":"node","env":{"MODE":"test","MODE":"live"}},
      "remote":{"type":"sse","url":"https://example.org","headers":{"X-ID":"a","X-ID":"b"}},
      "extension":{"type":"stdio","command":"node","extensions":{"ns":{},"ns":{}}},
      "keep":{"type":"stdio","command":"node","extensions":{"ns":{"args":[],"args":[]}}}
    }`);
    expect(Object.keys(result.package!.mcp!.mcpServers)).toEqual(["keep"]);
    expect(result.issues.map((i) => i.path)).toEqual(
      ["a~1b~0", "local/args", "env/env/MODE", "remote/headers/X-ID", "extension/extensions/ns"].map(
        (path) => `mcp.json#/mcpServers/${path}`,
      ),
    );
    expect(result.issues.every((i) => i.scope === "mcp" && i.severity === "warn")).toBe(true);
  });

  it("checks repeated legacy fields on library export without changing a 1.0-only load", async () => {
    const root = await packageRoot();
    await writeFile(join(root, "plugin.json"), `{"$schema":"${AGENT_PLUGIN_MANIFEST_SCHEMA}","name":"a","name":"b"}`);
    await writeFile(
      join(root, "mcp.json"),
      `{"$schema":"${AGENT_PLUGIN_MCP_SCHEMA}","mcpServers":{"x":{"type":"stdio","command":"a","command":"b"}}}`,
    );
    const legacy = await loadAgentPlugin({ root });
    expect(legacy.issues).toEqual([]);
    expect(legacy.package).toMatchObject({ manifest: { name: "b" }, mcp: { mcpServers: { x: { command: "b" } } } });
    const output = serializeAgentPlugin({ source: legacy.package!, append: [], additionalFiles: [] });
    expect(output.issues.map((i) => i.path)).toEqual(["plugin.json#/name", "mcp.json#/mcpServers/x/command"]);
    expect(output.package).toBeUndefined();
  });

  it("disables even a legacy MCP document when its schema declarations conflict", async () => {
    const root = await packageRoot();
    await writeFile(
      join(root, "mcp.json"),
      `{"$schema":"${mcp}","$schema":"${AGENT_PLUGIN_MCP_SCHEMA}","mcpServers":{}}`,
    );
    const result = await loadAgentPlugin({ root });
    expect(result.package?.mcp).toBeUndefined();
    expect(result.issues).toEqual([expect.objectContaining({ path: "mcp.json#/$schema", severity: "warn" })]);
  });

  it("disables only hooks on duplicate outer keys, including escaped spellings", async () => {
    const root = await packageRoot(manifest);
    await writeFile(join(root, "mcp.json"), JSON.stringify({ $schema: mcp, mcpServers: {} }));
    const file = join(root, "hooks.json");
    for (const [key, member] of [
      ["$schema", `"$schema":"${hooks}"`],
      ["hooks", String.raw`"h\u006foks":{"Stop":[{"command":"guard"}]}`],
    ] as const) {
      await writeFile(file, `{${member},"$schema":"${hooks}","hooks":{}}`);
      const loaded = await loadAgentPlugin({ root });
      expect(loaded.issues).toEqual([
        expect.objectContaining({
          scope: "hooks",
          path: `hooks.json#/${key}`,
          message: expect.stringMatching(/duplicate/i),
        }),
      ]);
      expect(loaded.package?.mcp).toBeDefined();
      expect(loaded.package).not.toHaveProperty("hooks");
    }
    expect((await loadAgentPlugin({ root, excludeFor: ["hooks.json"] })).issues).toEqual([]);
  });

  it("rejects duplicate event keys before selection and duplicate settings only on retained handlers", async () => {
    const root = await packageRoot(manifest);
    const keep = { command: "node", args: ['"}, "args": [', "guard.mjs"] };
    const valid = JSON.stringify(keep);
    await writeFile(
      join(root, "hooks.json"),
      String.raw`{"$schema":"${hooks}","hooks":{
        "UserPromptSubmit":[${valid}],"UserPromptSubmi\u0074" : [{"command":"observe"}],
        "SessionStart":[null,${valid},{"command":"node","args":["guard"],"a\u0072gs":["observe"]},${valid}],
        "Stop":[{"command":"guard","command":"observe"}]
      }}`,
    );
    const loaded = await loadAgentPlugin({ root, excludeHookEvents: ["UserPromptSubmit", "Stop"] });
    expect(loaded.issues.map((issue) => issue.path)).toEqual([
      "hooks.json#/hooks/UserPromptSubmit",
      "hooks.json#/hooks/SessionStart/0",
      "hooks.json#/hooks/SessionStart/2/args",
    ]);
    expect(loaded.issues[0]?.message).toMatch(/duplicate.*UserPromptSubmit/i);
    expect(loaded.issues[2]?.message).toMatch(/duplicate.*args/i);
    const retained = [1, 3].map((index) => ({ event: "SessionStart", index, handler: keep }));
    expect(loaded.package).toMatchObject({ hooks: retained });
    const full = await loadAgentPlugin({ root });
    expect(full.issues.at(-1)?.path).toBe("hooks.json#/hooks/Stop/0/command");
    expect(full.package).toMatchObject({ hooks: retained });
  });

  it("checks duplicate namespace names without validating keys inside an opaque namespace", async () => {
    const root = await packageRoot(manifest);
    await writeFile(
      join(root, "hooks.json"),
      `{"$schema":"${hooks}","hooks":{"Stop":[
        {"command":"skip","extensions":{"a~/b":{},"a~/b":{}}},
        {"command":"keep","extensions":{"org.example":{"args":0,"args":1}}}
      ]}}`,
    );
    const loaded = await loadAgentPlugin({ root });
    expect(loaded.issues.map((issue) => issue.path)).toEqual(["hooks.json#/hooks/Stop/0/extensions/a~0~1b"]);
    expect(loaded.package).toMatchObject({ hooks: [{ index: 1, handler: { command: "keep" } }] });
  });

  it("selects authored events before handler checks without changing the source or forgiving other errors", async () => {
    const root = await packageRoot(manifest);
    const keep = { command: "node" };
    await writeHooks(root, {
      Stop: [null, { command: "./missing" }],
      UserPromptSubmit: [keep, null, keep],
      Unknown: [keep],
    });
    const full = await loadAgentPlugin({ root });
    const omitted: string[] = [];
    const selected = await loadAgentPlugin({
      root,
      excludeHookEvents: ["Stop"],
      onExcludeHook: (event, index) => omitted.push(`${event}/${index}`),
    });
    expect(omitted).toEqual(["Stop/0", "Stop/1"]);
    expect(selected.issues.map((issue) => issue.path)).toEqual([
      "hooks.json#/hooks/UserPromptSubmit/1",
      "hooks.json#/hooks/Unknown",
    ]);
    expect(selected.package).toMatchObject({
      contentDigest: full.package!.contentDigest,
      hooks: [0, 2].map((index) => ({ event: "UserPromptSubmit", index, handler: keep })),
    });
    expect(full.issues).toHaveLength(4);
    await writeHooks(root, { Stop: [] });
    expect((await loadAgentPlugin({ root, excludeHookEvents: ["Stop"] })).issues[0]?.path).toBe(
      "hooks.json#/hooks/Stop",
    );
  });

  it("refuses authored event selection under a 1.0 manifest without interpreting the opaque file", async () => {
    const root = await packageRoot();
    await writeFile(join(root, "hooks.json"), "not JSON");
    const result = await loadAgentPlugin({ root, excludeHookEvents: ["Stop"] });
    expect(result.issues).toEqual([
      expect.objectContaining({ severity: "error", message: expect.stringMatching(/excludeHookEventsFor.*1\.1/) }),
    ]);
    expect(result.package).toBeUndefined();
  });

  it("keeps the exported inventory digest when reloaded from disk with the same modes", async () => {
    const exported = serializeAgentPlugin({
      entry: { name: "portable-tools" },
      append: [{ event: "Stop", handler: { command: "./bin/check" } }],
      additionalFiles: [
        { path: "bin/check", mode: 0o755, contents: Buffer.from("check") },
        { path: "bin.txt", mode: 0o644, contents: Buffer.from("notes") },
      ],
    });
    expect(exported.issues).toEqual([]);
    const root = await packageRoot();
    await mkdir(join(root, "bin"));
    for (const file of exported.files) await writeFile(join(root, file.path), file.contents);
    const loaded = await loadAgentPlugin({ root, executableFiles: ["bin/check"] });
    expect(loaded.issues).toEqual([]);
    expect(loaded.package!.contentDigest).toBe(exported.package!.contentDigest);
    await writeFile(join(root, "bin.txt"), "edited");
    const changed = await loadAgentPlugin({ root, executableFiles: ["bin/check"] });
    expect(changed.package!.contentDigest).not.toBe(exported.package!.contentDigest);
  });

  it("reads arbitrary extension names but rejects invalid namespaces on every emitted document", async () => {
    const root = await packageRoot({ ...manifest, extensions: { client: {} } });
    await writeFile(
      join(root, "mcp.json"),
      JSON.stringify({
        $schema: mcp,
        mcpServers: { "a/b~": { type: "stdio", command: "node", extensions: { "org.a~/b": {} } } },
      }),
    );
    await writeHooks(root, { Stop: [{ command: "guard", extensions: { "org..example": {} } }] });
    const loaded = await loadAgentPlugin({ root });
    expect(loaded.issues).toEqual([]);
    const output = serializeAgentPlugin({
      source: loaded.package!,
      append: [{ event: "Stop", handler: { command: "observe", extensions: { "": {} } } }],
      additionalFiles: [],
    });
    expect(output.issues.map(({ scope, path }) => [scope, path])).toEqual([
      ["manifest", "plugin.json#/extensions/client"],
      ["mcp", "mcp.json#/mcpServers/a~1b~0/extensions/org.a~0~1b"],
      ["hooks", "hooks.json#/hooks/Stop/0/extensions/org..example"],
      ["hooks", "hooks.json#/hooks/Stop/1/extensions/"],
    ]);
    expect(output.issues.every((issue) => issue.severity === "error" && /reverse-domain/.test(issue.message))).toBe(
      true,
    );
    expect(output.package).toBeUndefined();
  });

  it("checks only the outer extension names when upgrading a 1.0 manifest", async () => {
    const invalid = [".x", "org.", "org.a b", "org.a\u00a0b", "org.a\0b", "org.a\u0080b", "org.a\\b"];
    const valid = { "org.example": { "": {} }, "org.example.β-test": { extensions: { "odd/key": 1 } } };
    const root = await packageRoot({
      extensions: { ...valid, ...Object.fromEntries(invalid.map((key) => [key, {}])) },
    });
    const loaded = await loadAgentPlugin({ root });
    expect(loaded.issues).toEqual([]);
    const source = loaded.package!;
    const emit = () => serializeAgentPlugin({ source, append: [], additionalFiles: [] });
    expect(emit().issues.map((issue) => issue.path)).toEqual(invalid.map((key) => `plugin.json#/extensions/${key}`));
    source.manifest.extensions = valid;
    expect(emit().package?.manifest.extensions).toEqual(valid);
  });

  it("preserves opaque extension numbers on the first export, including across handler selection", async () => {
    const root = await packageRoot(manifest);
    const data = String.raw`{"id":9007199254740993,"label":"\"1e400\"","limits":[1e400,1e-400,-0,0.123456789012345678]}`;
    const extension = `"extensions":{"org.example":${data}}`;
    await writeFile(join(root, "plugin.json"), `{"$schema":"${manifest.$schema}","name":"review",${extension}}`);
    await writeFile(
      join(root, "mcp.json"),
      `{"$schema":"${mcp}","mcpServers":{"demo":{"type":"stdio","command":"node",${extension}}}}`,
    );
    await writeFile(
      join(root, "hooks.json"),
      `{"$schema":"${hooks}","hooks":{"Stop":[{"command":"skip"}],"SessionStart":[{"command":"node",${extension}}]}}`,
    );
    const loaded = await loadAgentPlugin({ root, excludeHookEvents: ["Stop"] });
    expect(loaded.issues).toEqual([]);
    const source = loaded.package!;
    const policy = source.manifest.extensions!["org.example"]!;
    expect(typeof policy["id"]).toBe("number");
    const emit = () => {
      const output = serializeAgentPlugin({ source, append: [], additionalFiles: [] });
      expect(output.issues).toEqual([]);
      return Object.fromEntries(output.files.map((file) => [file.path, new TextDecoder().decode(file.contents)]));
    };
    const documents = emit();
    for (const path of ["plugin.json", "mcp.json", "hooks.json"]) {
      expect(documents[path]!.replace(/\s/g, "")).toContain(data);
    }
    expect(documents["hooks.json"]).not.toContain("Stop");
    policy["id"] = 42;
    expect(JSON.parse(emit()["plugin.json"]!).extensions["org.example"].id).toBe(42);
    // A caller can also supply its own exact replacement on Node 22+.
    const json = JSON as JSON & { rawJSON(source: string): unknown };
    policy["id"] = json.rawJSON("9007199254740995");
    expect(emit()["plugin.json"]!).toContain('"id": 9007199254740995');
  });

  it("round-trips deep extensions from either manifest version without losing the numeric leaf", async () => {
    const root = await packageRoot();
    const leaf = String.raw`{"id":9007199254740993,"__proto__":-0,"toJSON":"1e309","limits":[1e309,"\""]}`;
    const value = '{"x":['.repeat(4_000) + leaf + "]}".repeat(4_000);
    for (const id of [AGENT_PLUGIN_MANIFEST_SCHEMA, manifest.$schema]) {
      await writeFile(
        join(root, "plugin.json"),
        `{"$schema":"${id}","name":"review","extensions":{"org.example":{"data":${value}}}}`,
      );
      const loaded = await loadAgentPlugin({ root });
      expect(loaded.issues).toEqual([]);
      expect(loaded.package!.manifest.$schema).toBe(id);
      const first = serializeAgentPlugin({ source: loaded.package!, append: [], additionalFiles: [] });
      expect(first.issues).toEqual([]);
      const text = new TextDecoder().decode(first.files[0]!.contents);
      expect(text.replace(/\s/g, "")).toContain(value);
      const again = serializeAgentPlugin({ source: first.package!, append: [], additionalFiles: [] });
      expect(again.issues).toEqual([]);
      expect(again.package!.contentDigest).toBe(first.package!.contentDigest);
    }
  });

  it("selects a release by canonical manifest id and keeps 1.0 root hooks opaque", async () => {
    const root = await packageRoot({ version: "1.1.0", displayName: "New", extensions: { bad: false } });
    await writeHooks(root, { Stop: [{ command: "node" }] });
    await writeFile(join(root, "mcp.json"), JSON.stringify({ $schema: mcp, mcpServers: {} }));
    const loaded = await loadAgentPlugin({ root });
    expect(loaded.package?.specVersion).toBe("1.0.0");
    expect(loaded.package?.manifest).not.toHaveProperty("displayName");
    expect(loaded.package?.files.map((file) => file.path)).toContain("hooks.json");
    expect(loaded.package).not.toHaveProperty("hooks");
    expect(loaded.package?.mcp).toBeUndefined();
    expect(loaded.issues).toContainEqual(
      expect.objectContaining({ scope: "mcp", message: expect.stringContaining(AGENT_PLUGIN_MCP_SCHEMA) }),
    );
    const future = await loadAgentPlugin({ root: await packageRoot({ $schema: `${schema}plugin.schema.json#` }) });
    expect(future.package).toBeUndefined();
    expect(future.issues[0]?.message).toContain(manifest.$schema);
  });

  it("keeps typed metadata, opaque namespaces and only recognized root icon candidates", async () => {
    const metadata = {
      ...manifest,
      version: "winter",
      displayName: "Portable",
      termsOfServiceUrl: "not a URL",
      privacyPolicyUrl: "policy",
      extensions: { "org.example.editor": { future: [true, null] } },
    };
    const root = await packageRoot({ ...metadata, typo: 1 });
    await mkdir(join(root, "assets/nested"), { recursive: true });
    for (const name of ["icon.png", "icon.svg", "icon.webp", "icon.JPG", "nested/icon.png", "icon.txt"])
      await writeFile(join(root, "assets", name), new Uint8Array([0, 0xff]));
    const result = await loadAgentPlugin({ root });
    expect(result.package).toMatchObject({
      specVersion: "1.1.0",
      icons: ["assets/icon.png", "assets/icon.svg", "assets/icon.webp"],
    });
    expect(result.package?.manifest).toEqual({ ...metadata, name: "portable-tools" });
    expect(result.package?.files).toHaveLength(7);
    expect(result.issues).toEqual([
      expect.objectContaining({ scope: "manifest", severity: "info", message: expect.stringContaining("typo") }),
    ]);
  });

  it.each(["displayName", "termsOfServiceUrl", "privacyPolicyUrl", "extensions"])(
    "rejects a malformed %s before discovering hooks",
    async (key) => {
      const root = await packageRoot({ ...manifest, [key]: { "org.example": [] } });
      await writeFile(join(root, "hooks.json"), "{");
      const loaded = await loadAgentPlugin({ root });
      expect(loaded.package).toBeUndefined();
      expect(loaded.issues).toEqual([
        expect.objectContaining({ severity: "error", scope: "manifest", message: expect.stringContaining(key) }),
      ]);
    },
  );

  it("validates each server independently and admits per-server extensions only in 1.1", async () => {
    const extensions = { "org.example": { future: [1] } };
    const valid = {
      local: { type: "stdio", command: "node", cwd: "${PLUGIN_DATA}/cache/../work", extensions },
      remote: { type: "streamable-http", url: "https://example.org", extensions },
      legacy: { type: "sse", url: "http://localhost", extensions },
    };
    const root = await packageRoot(manifest);
    const mcpServers = {
      ...valid,
      "bad/~": { ...valid.local, extensions: { "org.example": 3 } },
      wrong: { ...valid.remote, command: "node" },
      escape: { ...valid.local, cwd: "./..\\outside" },
      fragment: { ...valid.remote, url: "https://example.org/#" },
      relative: { ...valid.remote, url: "https:example.org" },
    };
    await writeFile(join(root, "mcp.json"), JSON.stringify({ $schema: mcp, mcpServers }));
    const loaded = await loadAgentPlugin({ root });
    expect(loaded.package?.mcp).toEqual({ $schema: mcp, mcpServers: valid });
    expect(loaded.issues.map((issue) => issue.path)).toEqual([
      "mcp.json#/mcpServers/bad~1~0",
      "mcp.json#/mcpServers/wrong",
      "mcp.json#/mcpServers/escape",
      "mcp.json#/mcpServers/fragment",
      "mcp.json#/mcpServers/relative",
    ]);
    const old = await packageRoot();
    await writeFile(join(old, "mcp.json"), JSON.stringify({ $schema: AGENT_PLUGIN_MCP_SCHEMA, mcpServers: valid }));
    expect((await loadAgentPlugin({ root: old })).package?.mcp?.mcpServers).toEqual({});
  });

  it("isolates disabled components from valid siblings, including an empty hooks object", async () => {
    const root = await packageRoot(manifest);
    await writeFile(join(root, "mcp.json"), JSON.stringify({ $schema: AGENT_PLUGIN_MCP_SCHEMA, mcpServers: {} }));
    await writeHooks(root, {});
    const empty = await loadAgentPlugin({ root });
    expect(empty.package).toMatchObject({ hooks: [] });
    expect(empty.package?.mcp).toBeUndefined();
    expect(empty.issues).toEqual([expect.objectContaining({ scope: "mcp", message: expect.stringContaining(mcp) })]);
    await writeFile(join(root, "mcp.json"), JSON.stringify({ $schema: mcp, mcpServers: {} }));
    for (const invalid of [
      "{",
      JSON.stringify({ $schema: mcp, hooks: {} }),
      JSON.stringify({ $schema: hooks, hooks: [] }),
      JSON.stringify({ $schema: hooks, hooks: {}, extra: true }),
      undefined,
    ]) {
      const path = join(root, "hooks.json");
      if (invalid === undefined) {
        await rm(path);
        await mkdir(path);
      } else await writeFile(path, invalid);
      const result = await loadAgentPlugin({ root });
      expect(result.package?.mcp).toEqual({ $schema: mcp, mcpServers: {} });
      expect(result.package).not.toHaveProperty("hooks");
      expect(result.issues).toEqual([
        expect.objectContaining({ severity: "warn", scope: "hooks", path: "hooks.json" }),
      ]);
    }
  });

  it("preserves occurrences and source indices across independent event and handler failures", async () => {
    const root = await packageRoot(manifest);
    const handler = {
      command: "node",
      args: ["${PLUGIN_ROOT}/run.mjs", "../opaque"],
      extensions: { "org.example": { a: null } },
    };
    await writeHooks(root, {
      "other~/": [handler],
      SessionStart: [],
      Stop: {},
      PreToolUse: [handler, { ...handler, extensions: { "org.example": null } }, handler],
      PostToolUse: [{ ...handler, args: [1] }, { ...handler, env: {} }, null, handler],
      UserPromptSubmit: [handler],
    });
    const result = await loadAgentPlugin({ root });
    expect(result.package).toMatchObject({
      hooks: [
        { event: "PreToolUse", index: 0, handler },
        { event: "PreToolUse", index: 2, handler },
        { event: "PostToolUse", index: 3, handler },
        { event: "UserPromptSubmit", index: 0, handler },
      ],
    });
    expect(result.issues.map((issue) => issue.path)).toEqual(
      ["other~0~1", "SessionStart", "Stop", "PreToolUse/1", "PostToolUse/0", "PostToolUse/1", "PostToolUse/2"].map(
        (path) => `hooks.json#/hooks/${path}`,
      ),
    );
    expect(() => packageComponents(result.package!)).toThrow(/1\.1\.0/);
  });

  it("skips only hooks with unrepresentable process text and reports each affected field", async () => {
    const root = await packageRoot(manifest);
    const keep = {
      command: "tool-𐐀",
      args: ["", "two words", "\\u0000", "\ud800\udc00", "${PLUGIN_DATA}"],
      extensions: { "org.example": { args: ["\0", "\ud800"] } },
    };
    const bad = [
      { command: "tool\0name", args: ["ok", "a\udfff"] },
      { command: "tool\ud800" },
      { command: "node", args: ["bad\0value", "\ud800\ud800\udc00"] },
    ];
    await writeHooks(root, { Stop: [keep, ...bad, keep] });
    const loaded = await loadAgentPlugin({ root });
    expect(loaded.issues.map((issue) => issue.path)).toEqual(
      ["1/command", "1/args/1", "2/command", "3/args/0", "3/args/1"].map((key) => `hooks.json#/hooks/Stop/${key}`),
    );
    expect(loaded.package).toMatchObject({ hooks: [0, 4].map((index) => ({ event: "Stop", index, handler: keep })) });
    expect((await loadAgentPlugin({ root, excludeHookEvents: ["Stop"] })).issues).toEqual([]);
    const output = serializeAgentPlugin({
      entry: { name: "test" },
      append: [{ event: "SessionStart", handler: bad[2]! }],
      additionalFiles: [],
    });
    expect(output.package).toBeUndefined();
    expect(output.issues.map((issue) => issue.path)).toEqual(
      [0, 1].map((i) => `hooks.json#/hooks/SessionStart/0/args/${i}`),
    );
  });

  it("checks packaged commands against included paths and declared modes, never arguments or PATH", async () => {
    const root = await packageRoot(manifest);
    await mkdir(join(root, "bin"));
    await writeFile(join(root, "bin/my tool"), "opaque");
    const commands = [
      "",
      "node script",
      "../tool",
      "/tool",
      "C:tool",
      "./../tool",
      "./bin\\my tool",
      "./missing",
      "./bin/my tool",
      "external",
    ];
    await writeHooks(root, { SessionStart: commands.map((command) => ({ command })), Stop: [{ command: "node" }] });
    const load = (excludeFor: string[]) => loadAgentPlugin({ root, executableFiles: ["bin/my tool"], excludeFor });
    const included = await load([]);
    expect(included.package).toMatchObject({
      hooks: [
        { event: "SessionStart", index: 8 },
        { event: "SessionStart", index: 9 },
        { event: "Stop", index: 0 },
      ],
    });
    expect(included.issues.map((issue) => issue.path)).toEqual(
      commands.slice(0, 8).map((_, i) => `hooks.json#/hooks/SessionStart/${i}`),
    );
    const undeclared = await loadAgentPlugin({ root });
    expect(undeclared.issues.at(-1)?.message).toContain("executableFiles");
    const excluded = await load(["bin/**"]);
    expect(excluded.issues.at(-1)?.path).toBe("hooks.json#/hooks/SessionStart/8");
    expect(excluded.package).toMatchObject({ hooks: [{ index: 9 }, { event: "Stop" }] });
    const omitted = await load(["hooks.json"]);
    expect(omitted.issues).toEqual([]);
    expect(omitted.package).not.toHaveProperty("hooks");
  });

  it("defers only missing files beneath a materializer root and rechecks final executable modes", async () => {
    const root = await packageRoot(manifest);
    await writeHooks(root, { Stop: ["./tools2/a", "./tools/a", "./tools/b"].map((command) => ({ command })) });
    const loaded = await loadAgentPlugin({ root, deferredCommandRoots: ["tools"] });
    expect(loaded.issues.map((issue) => issue.path)).toEqual(["hooks.json#/hooks/Stop/0"]);
    if (loaded.package?.specVersion !== "1.1.0" || !loaded.package.hooks) throw new Error("missing hooks");
    const files = [
      { path: "tools/a", mode: 0o644, contents: new Uint8Array() },
      { path: "tools/b", mode: 0o755, contents: new Uint8Array() },
    ];
    const issues = validateContainedCommands(loaded.package.hooks, files, {
      materializedPaths: new Set(files.map((file) => file.path)),
    });
    expect(issues).toEqual([
      expect.objectContaining({ path: "hooks.json#/hooks/Stop/1", message: expect.stringContaining("materializer") }),
    ]);
    expect(loaded.package.hooks).toEqual([{ event: "Stop", index: 2, handler: { command: "./tools/b" } }]);
  });
});

describe("loadAgentPlugin", () => {
  it("makes a malformed root manifest fatal but reports unknown fields non-fatally", async () => {
    const invalid = await packageRoot({ $schema: "wrong" });
    const failed = await loadAgentPlugin({ root: invalid });
    expect(failed.package).toBeUndefined();
    expect(failed.issues).toContainEqual(expect.objectContaining({ severity: "error", scope: "manifest" }));

    const valid = await packageRoot({ futureField: true });
    const loaded = await loadAgentPlugin({ root: valid });
    expect(loaded.package?.manifest.name).toBe("portable-tools");
    expect(loaded.issues).toContainEqual(expect.objectContaining({ severity: "info", scope: "manifest" }));
  });

  it("keeps packaged skill frontmatter strict", async () => {
    const root = await packageRoot();
    await mkdir(join(root, "skills/review"), { recursive: true });
    await writeFile(
      join(root, "skills/review/SKILL.md"),
      "---\nname: review\ndescription: Review a change\ndisable-model-invocation: true\n---\n",
    );

    const loaded = await loadAgentPlugin({ root });

    expect(loaded.package?.skills).toEqual([]);
    expect(loaded.issues).toContainEqual(
      expect.objectContaining({
        severity: "warn",
        scope: "skill",
        message: expect.stringContaining("unknown field"),
      }),
    );
  });

  it("skips only invalid skills and MCP servers at their component boundaries", async () => {
    const root = await packageRoot();
    await mkdir(join(root, "skills/good"), { recursive: true });
    await mkdir(join(root, "skills/bad"), { recursive: true });
    await writeFile(join(root, "skills/good/SKILL.md"), "---\nname: good\ndescription: A valid skill\n---\nBody\n");
    await writeFile(join(root, "skills/bad/SKILL.md"), "---\nname: mismatch\ndescription: Bad\n---\n");
    await writeFile(
      join(root, "mcp.json"),
      JSON.stringify({
        $schema: AGENT_PLUGIN_MCP_SCHEMA,
        mcpServers: {
          good: { type: "stdio", command: "node", args: ["${PLUGIN_ROOT}/server.mjs"] },
          bad: { type: "streamable-http", url: "http://example.com/insecure" },
        },
      }),
    );

    const loaded = await loadAgentPlugin({ root });
    expect(loaded.package?.skills.map((skill) => skill.name)).toEqual(["good"]);
    expect(Object.keys(loaded.package?.mcp?.mcpServers ?? {})).toEqual(["good"]);
    expect(loaded.issues.filter((issue) => issue.severity === "warn")).toHaveLength(2);
  });

  // The schema refuses only the uppercase spellings. Windows names are
  // case-insensitive, so any other spelling is the same variable there, and a
  // package built on Linux still runs on Windows: every spelling is refused,
  // on every platform.
  it("refuses an env key that spells a client-bound variable any way at all", async () => {
    const servers = {
      exact: { type: "stdio", command: "node", env: { PLUGIN_ROOT: "declared" } },
      lower: { type: "stdio", command: "node", env: { plugin_root: "declared" } },
      mixed: { type: "stdio", command: "node", env: { Plugin_Data: "declared", plugin_root: "declared" } },
      unrelated: { type: "stdio", command: "node", env: { Plugin_Rooted: "kept", plugin: "kept" } },
    };
    const document = JSON.stringify({ $schema: AGENT_PLUGIN_MCP_SCHEMA, mcpServers: servers });
    const root = await packageRoot();
    await writeFile(join(root, "mcp.json"), document);
    const packaged = await loadAgentPlugin({ root });
    const directRoot = await packageRoot();
    await writeFile(join(directRoot, "direct-mcp.json"), document);
    const direct = await loadProjectComponents({ mcp: join(directRoot, "direct-mcp.json"), projectRoot: directRoot });

    for (const [loaded, issues] of [
      [packaged.package?.mcp?.mcpServers, packaged.issues],
      [direct.source.mcp?.config.mcpServers, direct.issues],
    ] as const) {
      expect(Object.keys(loaded ?? {})).toEqual(["unrelated"]);
      expect(issues.map((item) => [item.path?.split("#")[1], item.message])).toEqual([
        [
          "/mcpServers/exact",
          'MCP stdio server "exact" declares env key "PLUGIN_ROOT", which the client binds itself, and was skipped.',
        ],
        [
          "/mcpServers/lower",
          'MCP stdio server "lower" declares env key "plugin_root" (PLUGIN_ROOT on Windows), which the client binds itself, and was skipped.',
        ],
        [
          "/mcpServers/mixed",
          'MCP stdio server "mixed" declares env keys "Plugin_Data" (PLUGIN_DATA on Windows) and "plugin_root" (PLUGIN_ROOT on Windows), which the client binds itself, and was skipped.',
        ],
      ]);
    }
  });

  // Windows folds only ASCII case into these two names: observed by effect,
  // it keeps the dotless ı apart from I, which String.prototype.toUpperCase
  // folds into it. So PLUGıN_ROOT is a different variable everywhere, and a
  // manifest declaring it stays valid.
  it("accepts an env key that only Unicode case mapping would fold into a client-bound name", async () => {
    const root = await packageRoot();
    const env = { PLUGıN_ROOT: "declared", plugın_data: "declared" };
    await writeFile(
      join(root, "mcp.json"),
      JSON.stringify({
        $schema: AGENT_PLUGIN_MCP_SCHEMA,
        mcpServers: { dotless: { type: "stdio", command: "node", env } },
      }),
    );
    const loaded = await loadAgentPlugin({ root });
    expect(loaded.issues).toEqual([]);
    expect(loaded.package?.mcp?.mcpServers["dotless"]).toEqual({ type: "stdio", command: "node", env });
  });

  it("preserves schema-valid MCP server names that shadow Object.prototype", async () => {
    const root = await packageRoot();
    // JSON.parse creates an own `__proto__` key; an assignment into `{}` would
    // instead invoke Object.prototype's inherited setter and lose this server.
    await writeFile(
      join(root, "mcp.json"),
      `{"$schema":"${AGENT_PLUGIN_MCP_SCHEMA}","mcpServers":{"__proto__":{"type":"stdio","command":"node"}}}`,
    );

    const loaded = await loadAgentPlugin({ root });
    expect(loaded.issues).toEqual([]);
    expect(Object.keys(loaded.package?.mcp?.mcpServers ?? {})).toEqual(["__proto__"]);
    expect(loaded.package?.mcp?.mcpServers["__proto__"]).toEqual({
      type: "stdio",
      command: "node",
    });
  });

  // The schema admits any command and the specification never expands one, so a
  // placeholder-like command is literal text. Only the separator rule refuses
  // `${PLUGIN_ROOT}/bin/server`: a bare command may not contain `/`.
  it("keeps a placeholder-like package command literal while refusing a separator", async () => {
    const root = await packageRoot();
    // A `./` command has to name a file the package ships, declared executable
    // -- otherwise `checkContainedCommands` skips it and this test would be
    // asserting the survival of a server that cannot start.
    await mkdir(join(root, "bin"), { recursive: true });
    await writeFile(join(root, "bin", "server"), "exec cat");
    await writeFile(
      join(root, "mcp.json"),
      JSON.stringify({
        $schema: AGENT_PLUGIN_MCP_SCHEMA,
        mcpServers: {
          executable: { type: "stdio", command: "node" },
          relative: { type: "stdio", command: "./bin/server" },
          placeholder: { type: "stdio", command: "${PLUGIN_ROOT}/bin/server" },
          placeholderOnly: { type: "stdio", command: "${PLUGIN_ROOT}" },
        },
      }),
    );

    const loaded = await loadAgentPlugin({ root, executableFiles: ["bin/server"] });
    expect(Object.keys(loaded.package?.mcp?.mcpServers ?? {})).toEqual(["executable", "relative", "placeholderOnly"]);
    expect(loaded.package?.mcp?.mcpServers["placeholderOnly"]).toEqual({ type: "stdio", command: "${PLUGIN_ROOT}" });
    expect(loaded.issues).toEqual([
      expect.objectContaining({
        severity: "warn",
        scope: "mcp",
        path: "mcp.json#/mcpServers/placeholder",
      }),
    ]);
  });

  it("skips a contained command the package does not ship", async () => {
    const root = await packageRoot();
    await writeFile(
      join(root, "mcp.json"),
      JSON.stringify({
        $schema: AGENT_PLUGIN_MCP_SCHEMA,
        mcpServers: { ghost: { type: "stdio", command: "./bin/server" } },
      }),
    );

    const loaded = await loadAgentPlugin({ root });

    expect(Object.keys(loaded.package?.mcp?.mcpServers ?? {})).toEqual([]);
    expect(loaded.issues).toContainEqual(
      expect.objectContaining({
        severity: "warn",
        scope: "mcp",
        path: "mcp.json#/mcpServers/ghost",
        message: expect.stringContaining("does not contain"),
      }),
    );
  });

  it("normalizes a contained POSIX command before matching the package inventory", async () => {
    const root = await packageRoot();
    await writeFile(join(root, "server"), "exec external-runner");
    await writeFile(
      join(root, "mcp.json"),
      JSON.stringify({
        $schema: AGENT_PLUGIN_MCP_SCHEMA,
        mcpServers: { normalized: { type: "stdio", command: "./bin/../server" } },
      }),
    );

    const loaded = await loadAgentPlugin({ root, executableFiles: ["server"] });

    expect(loaded.issues).toEqual([]);
    expect(Object.keys(loaded.package?.mcp?.mcpServers ?? {})).toEqual(["normalized"]);
  });

  it("skips a contained command that was never declared executable, and names the remedy", async () => {
    const root = await packageRoot();
    await mkdir(join(root, "bin"), { recursive: true });
    await writeFile(join(root, "bin", "server"), "exec external-runner");
    await writeFile(
      join(root, "mcp.json"),
      JSON.stringify({
        $schema: AGENT_PLUGIN_MCP_SCHEMA,
        mcpServers: { scripted: { type: "stdio", command: "./bin/server" } },
      }),
    );

    // Host permissions are deliberately not consulted (ADR-0013), so making the
    // file executable on disk must not rescue it -- only the declaration does.
    await chmod(join(root, "bin", "server"), 0o755);
    const loaded = await loadAgentPlugin({ root });

    expect(Object.keys(loaded.package?.mcp?.mcpServers ?? {})).toEqual([]);
    expect(loaded.issues).toContainEqual(
      expect.objectContaining({
        severity: "warn",
        scope: "mcp",
        path: "mcp.json#/mcpServers/scripted",
        message: expect.stringContaining("components.executableFiles"),
      }),
    );

    const declared = await loadAgentPlugin({ root, executableFiles: ["bin/server"] });
    expect(Object.keys(declared.package?.mcp?.mcpServers ?? {})).toEqual(["scripted"]);
    expect(declared.issues).toEqual([]);
  });

  it("names components.exclude when a link escapes the package root", async () => {
    const root = await packageRoot();
    const outside = await mkdtemp(join(tmpdir(), "hooknostic-agent-plugin-escape-"));
    roots.push(outside);
    await writeFile(join(outside, "payload"), "outside");
    await mkdir(join(root, "toolchain"), { recursive: true });
    await symlink(outside, join(root, "toolchain", "linked"), process.platform === "win32" ? "junction" : "dir");

    const loaded = await loadAgentPlugin({ root });

    expect(loaded.package).toBeUndefined();
    expect(loaded.issues).toContainEqual(
      expect.objectContaining({
        severity: "error",
        scope: "file",
        message: expect.stringContaining("components.exclude"),
      }),
    );
    // The remedy is only useful if the message says what to exclude.
    expect(loaded.issues[0]?.message).toContain("toolchain/linked");

    const excluded = await loadAgentPlugin({ root, exclude: ["toolchain/**"] });
    expect(excluded.issues).toEqual([]);
  });

  it("never inventories version control, installed dependencies, or environment secrets", async () => {
    const root = await packageRoot();
    for (const dir of [".git/objects", "node_modules/dep", "skills/tool/node_modules/x", "lib/NODE_MODULES/y"]) {
      await mkdir(join(root, dir), { recursive: true });
    }
    await writeFile(join(root, ".git/objects/abc"), "blob");
    await writeFile(join(root, "node_modules/dep/index.js"), "module.exports = 1;");
    // Exclusions are case-insensitive: a `.ENV` inventoried on Linux is `.env`
    // to every Windows and macOS consumer the package is installed for.
    await writeFile(join(root, "lib/NODE_MODULES/y/index.js"), "shouting dependency");
    await writeFile(join(root, ".ENV.staging"), "SECRET=3");
    await writeFile(join(root, "skills/tool/node_modules/x/index.js"), "nested dependency");
    // A submodule-style `.git` *file* must be excluded as well as the directory form.
    await writeFile(join(root, "skills/tool/.git"), "gitdir: ../../.git/modules/tool");
    await writeFile(join(root, "skills/tool/SKILL.md"), "---\nname: tool\ndescription: Tool\n---\n");
    await writeFile(join(root, "skills/tool/.env"), "NESTED=1");
    await writeFile(join(root, ".env"), "SECRET=1");
    await writeFile(join(root, ".env.production"), "SECRET=2");
    await writeFile(join(root, ".npmrc"), "//registry.npmjs.org/:_authToken=token");
    await writeFile(join(root, ".environment.md"), "documentation, not a secret");
    await writeFile(join(root, "environment.json"), "{}");

    const loaded = await loadAgentPlugin({ root });
    expect(loaded.issues).toEqual([]);
    expect(loaded.package?.files.map((file) => file.path)).toEqual([
      ".environment.md",
      "environment.json",
      "plugin.json",
      "skills/tool/SKILL.md",
    ]);
    expect(loaded.package?.skills.map((skill) => skill.name)).toEqual(["tool"]);
  });

  it("applies exclusions before component discovery and rejects excluding plugin.json", async () => {
    const root = await packageRoot();
    await mkdir(join(root, "skills/kept/assets"), { recursive: true });
    await mkdir(join(root, "skills/removed/assets"), { recursive: true });
    await writeFile(join(root, "skills/kept/SKILL.md"), "---\nname: kept\ndescription: Kept skill\n---\n");
    await writeFile(join(root, "skills/kept/assets/secret.txt"), "omit only this file");
    await writeFile(join(root, "skills/removed/SKILL.md"), "---\nname: removed\ndescription: Removed skill\n---\n");
    await writeFile(join(root, "skills/removed/assets/resource.txt"), "omit whole skill");
    await writeFile(
      join(root, "mcp.json"),
      JSON.stringify({
        $schema: AGENT_PLUGIN_MCP_SCHEMA,
        mcpServers: { server: { type: "stdio", command: "node" } },
      }),
    );

    const loaded = await loadAgentPlugin({
      root,
      exclude: ["mcp.json", "skills/removed/SKILL.md", "skills/kept/assets/**"],
    });
    expect(loaded.package?.skills.map((skill) => skill.name)).toEqual(["kept"]);
    expect(loaded.package?.mcp).toBeUndefined();
    expect(loaded.package?.files.some((file) => file.path === "mcp.json")).toBe(false);
    expect(loaded.package?.files.some((file) => file.path.startsWith("skills/removed/"))).toBe(false);
    expect(loaded.package?.files.some((file) => file.path === "skills/kept/assets/secret.txt")).toBe(false);
    expect(loaded.issues).toEqual([]);

    const missingManifest = await loadAgentPlugin({ root, exclude: ["*.json"] });
    expect(missingManifest.package).toBeUndefined();
    expect(missingManifest.issues).toEqual([
      expect.objectContaining({
        severity: "error",
        scope: "manifest",
        path: "plugin.json",
        message: expect.stringContaining("cannot be excluded"),
      }),
    ]);
  });

  it("inventories binary bytes and explicit modes, applies POSIX exclusions, and hashes deterministically", async () => {
    const root = await packageRoot();
    await mkdir(join(root, "bin"));
    await writeFile(join(root, "bin/tool"), Uint8Array.from([0, 255, 1, 2]));
    await chmod(join(root, "bin/tool"), 0o755);
    await writeFile(join(root, "secret.txt"), "omit");

    const options = { root, exclude: ["secret.txt"], executableFiles: ["bin/tool"] };
    const first = await loadAgentPlugin(options);
    await chmod(join(root, "bin/tool"), 0o644);
    const second = await loadAgentPlugin(options);
    const binary = first.package?.files.find((file) => file.path === "bin/tool");
    expect([...binary!.contents]).toEqual([0, 255, 1, 2]);
    expect(binary!.mode).toBe(0o755);
    expect(second.package?.files.find((file) => file.path === "bin/tool")?.mode).toBe(0o755);
    expect(first.package?.files.some((file) => file.path === "secret.txt")).toBe(false);
    expect(second.package?.contentDigest).toBe(first.package?.contentDigest);
  });

  it("ignores host permissions unless an included file is explicitly executable", async () => {
    const root = await packageRoot();
    const file = join(root, "data.txt");
    await writeFile(file, "data");
    await chmod(file, 0o777);
    const first = await loadAgentPlugin({ root });
    expect(first.package?.files.find((entry) => entry.path === "data.txt")?.mode).toBe(0o644);
    await chmod(file, 0o600);
    expect((await loadAgentPlugin({ root })).package?.contentDigest).toBe(first.package?.contentDigest);
  });

  it("rejects invalid, missing, excluded, directory, and incorrectly cased executable paths", async () => {
    const root = await packageRoot();
    await writeFile(join(root, "data.txt"), "data");
    for (const path of [
      "",
      "/data.txt",
      "../data.txt",
      "./data.txt",
      "a/../data.txt",
      "a//b",
      "a\\b",
      "C:/data.txt",
      "missing",
      "DATA.txt",
      "skills",
      "data.txt",
    ]) {
      const options = { root, executableFiles: [path], ...(path === "data.txt" ? { exclude: [path] } : {}) };
      const result = await loadAgentPlugin(options);
      expect(result.package, path).toBeUndefined();
      expect(result.issues, path).toContainEqual(expect.objectContaining({ severity: "error", scope: "file" }));
    }
  });

  it("dereferences safe links and rejects links that escape the package", async () => {
    const root = await packageRoot();
    await writeFile(join(root, "inside.txt"), "safe");
    await symlink(join(root, "inside.txt"), join(root, "alias.txt"), "file");
    const safe = await loadAgentPlugin({ root });
    expect(new TextDecoder().decode(safe.package?.files.find((file) => file.path === "alias.txt")?.contents)).toBe(
      "safe",
    );

    const outside = await mkdtemp(join(tmpdir(), "hooknostic-agent-plugin-outside-"));
    roots.push(outside);
    await writeFile(join(outside, "escape.txt"), "unsafe");
    await symlink(join(outside, "escape.txt"), join(root, "escape.txt"), "file");
    const escaped = await loadAgentPlugin({ root });
    expect(escaped.package).toBeUndefined();
    // Pinned to the whole sentence, not the word "outside". An escaping link is
    // nearly always machine-local state -- a virtualenv interpreter, a
    // toolchain cache -- and core deliberately carries no list of those names
    // (ADR-0017), so naming the path and the one line that fixes it IS the
    // feature. Asserting a substring the generic inventory wrapper also
    // contains would pass just as happily against the message that does not.
    expect(escaped.issues).toContainEqual(
      expect.objectContaining({
        severity: "error",
        scope: "file",
        message: expect.stringContaining(
          "escape.txt resolves outside the Agent Plugin root. Add it to components.exclude",
        ),
      }),
    );
  });

  it("names a broken link and the line that fixes it", async () => {
    const root = await packageRoot();
    // The `realpath` ENOENT branch, which nothing reached: no test in the
    // repository builds a dangling link. It is what a machine-local tree
    // leaves behind once its absolute target moves, so it lands on authors
    // who never chose to ship a link at all.
    await symlink(join(root, "gone.txt"), join(root, "dangling.txt"), "file");

    const loaded = await loadAgentPlugin({ root });
    expect(loaded.package).toBeUndefined();
    expect(loaded.issues).toContainEqual(
      expect.objectContaining({
        severity: "error",
        scope: "file",
        message: expect.stringContaining("dangling.txt is a broken symbolic link. Remove it, or add it to"),
      }),
    );
  });

  it("rejects links whose targets are excluded, whatever the link is named", async () => {
    for (const [link, target, kind] of [
      ["notes.txt", ".env", "file"],
      ["renamed.mjs", "src/server.mjs", "file"],
      ["lib", "node_modules/dep", "junction"],
    ] as const) {
      const root = await packageRoot();
      await mkdir(join(root, "node_modules/dep"), { recursive: true });
      await mkdir(join(root, "src"));
      await writeFile(join(root, ".env"), "SECRET=1");
      await writeFile(join(root, "src/server.mjs"), "export {};");
      await writeFile(join(root, "node_modules/dep/index.js"), "module.exports = 1;");
      await symlink(join(root, target), join(root, link), kind);

      const loaded = await loadAgentPlugin({ root, exclude: ["src/server.mjs"] });
      expect(loaded.package, link).toBeUndefined();
      expect(loaded.issues).toContainEqual(
        expect.objectContaining({
          severity: "error",
          scope: "file",
          message: expect.stringContaining(`${link} resolves to excluded path ${target}`),
        }),
      );
    }
  });

  it("rejects an escaping skill link before parsing its contents", async () => {
    const root = await packageRoot();
    const outside = await mkdtemp(join(tmpdir(), "hooknostic-agent-plugin-outside-skill-"));
    roots.push(outside);
    await mkdir(join(root, "skills/escape"), { recursive: true });
    await writeFile(join(outside, "SKILL.md"), "---\n[EXTERNAL_PARSE_MARKER\n---\n");
    await symlink(join(outside, "SKILL.md"), join(root, "skills/escape/SKILL.md"), "file");

    const loaded = await loadAgentPlugin({ root });
    expect(loaded.package).toBeUndefined();
    expect(loaded.issues).toEqual([
      expect.objectContaining({
        severity: "error",
        scope: "file",
        message: expect.stringContaining("skills/escape/SKILL.md resolves outside the Agent Plugin root."),
      }),
    ]);
    expect(loaded.issues.some((problem) => problem.scope === "skill")).toBe(false);
    expect(loaded.issues.some((problem) => problem.message.includes("EXTERNAL_PARSE_MARKER"))).toBe(false);
  });

  it("rejects symbolic-link directory cycles", async () => {
    const root = await packageRoot();
    await mkdir(join(root, "loop"));
    await symlink(root, join(root, "loop/back"), process.platform === "win32" ? "junction" : "dir");
    const loaded = await loadAgentPlugin({ root });
    expect(loaded.package).toBeUndefined();
    expect(loaded.issues).toContainEqual(
      expect.objectContaining({ severity: "error", message: expect.stringContaining("cycle") }),
    );
  });
});
