// Tests for the harness-watch surface lane: the extractors over the small
// checked-in samples in .capture/harness-surface/samples, the byte scanners
// over constructed tarballs and binaries, the diff, the CLI's exit contract,
// and the committed snapshots' shape. Nothing here touches the network.
import { Buffer } from "node:buffer";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import semver from "semver";
import { afterAll, describe, expect, it } from "vitest";

import { harnessLanes } from "./harness-lanes.mjs";
import {
  compareSnapshots,
  EXIT,
  extractClaude,
  extractCodex,
  extractCopilot,
  extractOpencodeV1,
  extractOpencodeV2,
  extractPi,
  npm,
  parseArgs,
  snapshotPath,
  surfaceLanes,
} from "./harness-surface.mjs";
import {
  code,
  createTypeReader,
  describeJsonSchema,
  diffSurface,
  findSeaAsset,
  formatDiff,
  formatPath,
  scanEmbeddedSchemas,
  stableStringify,
  tarEntries,
} from "./harness-surface-lib.mjs";

const SAMPLES = fileURLToPath(new URL("../.capture/harness-surface/samples/", import.meta.url));
const SCRIPT = fileURLToPath(new URL("./harness-surface.mjs", import.meta.url));
const sample = (...parts) => join(SAMPLES, ...parts);
const claudeInputs = { sdkTypes: sample("claude", "sdk.d.ts"), toolTypes: sample("claude", "sdk-tools.d.ts") };
const schema = (title) => JSON.parse(readFileSync(sample("codex", `${title}.schema.json`), "utf8"));

const scratch = mkdtempSync(join(tmpdir(), "hkn-surface-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** A copy of the Claude samples with `edit` applied to sdk.d.ts. */
function editedClaude(name, edit) {
  const dir = join(scratch, name);
  mkdirSync(dir, { recursive: true });
  copyFileSync(claudeInputs.toolTypes, join(dir, "sdk-tools.d.ts"));
  writeFileSync(join(dir, "sdk.d.ts"), edit(readFileSync(claudeInputs.sdkTypes, "utf8")));
  return { sdkTypes: join(dir, "sdk.d.ts"), toolTypes: join(dir, "sdk-tools.d.ts") };
}

// ---------------------------------------------------------------------------
// Tar and SEA fixtures built in memory
// ---------------------------------------------------------------------------

function tarHeader(name, size, type, prefix = "") {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, "utf8");
  header.write("0000644\0", 100);
  header.write(`${size.toString(8).padStart(11, "0")}\0`, 124);
  header.write(type, 156);
  header.write("ustar\0", 257);
  header.write("00", 263);
  if (prefix !== "") header.write(prefix, 345, 155);
  return header;
}

function tar(entries) {
  const parts = [];
  for (const { name, data, type = "0", prefix } of entries) {
    const bytes = Buffer.from(data);
    parts.push(tarHeader(name, bytes.length, type, prefix), bytes, Buffer.alloc((512 - (bytes.length % 512)) % 512));
  }
  parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}

const u64 = (value) => {
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64LE(BigInt(value));
  return buffer;
};

/** A SEA-like blob: a loader that names the asset, then the asset map entry. */
function seaBlob(key, value) {
  const keyBytes = Buffer.from(key);
  return Buffer.concat([
    Buffer.from([0x20, 0xda, 0x43, 0x01]),
    Buffer.from(`...sea.getRawAsset("${key}")...`),
    u64(keyBytes.length),
    keyBytes,
    u64(value.length),
    value,
    Buffer.from("trailing"),
  ]);
}

// ---------------------------------------------------------------------------
// Extractors over samples
// ---------------------------------------------------------------------------

describe("extractors over the checked-in samples", () => {
  it("claude: hook events, per-event input and output, common envelopes, tools", () => {
    const surface = extractClaude(claudeInputs);
    expect(surface.hookEvents).toEqual(["PreToolUse", "Stop"]);
    // BaseHookInput's fields are listed once, not repeated per event.
    expect(Object.keys(surface.events.PreToolUse.input.fields).sort()).toEqual([
      "hook_event_name",
      "mcp_server",
      "tool_input",
      "tool_name",
      "tool_use_id",
    ]);
    expect(surface.events.PreToolUse.specificOutput.fields.permissionDecision).toEqual({
      type: '"allow" | "ask" | "deny"',
      optional: true,
    });
    expect(surface.events.Stop).toEqual({
      input: { fields: { hook_event_name: { type: '"Stop"' }, stop_hook_active: { type: "boolean" } } },
      specificOutput: null,
    });
    expect(surface.common.HookCallbackMatcher.fields.onFailure).toEqual({
      type: '"block" | "continue"',
      optional: true,
    });
    // A named type a hook payload refers to is opened one level.
    expect(surface.referencedTypes).toEqual({
      McpServerProvenance: {
        fields: { built_in: { type: "true", optional: true }, name: { type: "string" } },
      },
    });
    expect(surface.unmappedHookTypes).toEqual(["TeammateIdleHookInput"]);
    expect(surface.builtinTools).toEqual(["Bash", "Edit", "Read"]);
    // Interfaces named *Input only: BashOutput is not a tool input.
    expect(Object.keys(surface.toolInputs).sort()).toEqual(["BashInput", "FileEditInput"]);
  });

  it("codex: the binary's schemas by event, and what only the release tag generates", () => {
    const binary = new Map(
      ["pre-tool-use.command.input", "pre-tool-use.command.output"].map((title) => [title, schema(title)]),
    );
    const source = new Map([...binary, ["model-request.command.input", schema("model-request.command.input")]]);
    const surface = extractCodex({ schemas: binary, sourceSchemas: source });
    expect(Object.keys(surface.events)).toEqual(["pre-tool-use"]);
    const input = surface.events["pre-tool-use"].input;
    expect(input.closed).toBe(true);
    expect(input.fields.transcript_path).toEqual({ type: "null | string" });
    expect(input.fields.permission_mode).toEqual({ type: '"bypassPermissions" | "default" | "plan"', optional: true });
    // schemars' allOf:[$ref] wrapper resolves to the referenced enum.
    const specific = surface.events["pre-tool-use"].output.fields.hookSpecificOutput.type.anyOf[1];
    expect(specific.fields.permissionDecision).toEqual({ type: '"allow" | "ask" | "deny"', optional: true });
    expect(Object.keys(surface.sourceOnly)).toEqual(["model-request"]);
    expect(surface.sourceDiffers).toEqual([]);
    const changed = new Map(source);
    changed.set("pre-tool-use.command.input", { ...schema("pre-tool-use.command.input"), required: [] });
    expect(extractCodex({ schemas: binary, sourceSchemas: changed }).sourceDiffers).toEqual([
      "pre-tool-use.command.input",
    ]);
  });

  it("copilot: the HookType enum and the SDK handlers' input and output", () => {
    const surface = extractCopilot({
      apiSchema: sample("copilot", "api.schema.json"),
      sdkTypes: sample("copilot", "types.d.ts"),
    });
    expect(surface.hookTypes).toEqual(["postToolUse", "preToolUse", "sessionStart"]);
    expect(surface.sdkHooks.onPreToolUse.output.fields.permissionDecision.type).toBe('"allow" | "ask" | "deny"');
    expect(Object.keys(surface.sdkHooks.onPreToolUse.input.fields).sort()).toEqual([
      "toolArgs",
      "toolCallId",
      "toolName",
    ]);
    expect(surface.sdkHooks.onPostToolUse.output).toBeNull();
    expect(Object.keys(surface.referencedTypes)).toEqual(["ToolResultObject"]);
  });

  it("opencode-v1: hooks with input and output, bus events, plugin input", () => {
    const surface = extractOpencodeV1({ pluginTypes: sample("opencode-v1", "index.d.ts") });
    expect(Object.keys(surface.hooks).sort()).toEqual([
      "config",
      "event",
      "permission.ask",
      "tool",
      "tool.execute.before",
    ]);
    expect(surface.hooks["permission.ask"].output.fields.status.type).toBe('"allow" | "ask" | "deny"');
    // The config hook's payload is configuration, recorded by name only.
    expect(surface.hooks.config).toEqual({ input: "Config", output: null });
    expect(surface.events).toEqual({
      "file.edited": { fields: { file: { type: "string" } } },
      "session.idle": { fields: { sessionID: { type: "string" } } },
    });
    expect(Object.keys(surface.pluginInput.fields).sort()).toEqual(["directory", "serverUrl", "worktree"]);
  });

  it("opencode-v2: context members, hook payloads with mutability, subscribable events", () => {
    const surface = extractOpencodeV2({ promiseDir: sample("opencode-v2", "promise") });
    expect(surface.context).toEqual({
      event: ["subscribe"],
      options: "Readonly<Record<string, unknown>>",
      tool: ["hook", "reload"],
    });
    // Mutable members are what a hook may change; a branded id is its primitive.
    expect(surface.hooks["tool.execute.before"].fields).toEqual({
      input: { type: "unknown" },
      sessionID: { type: "string", readonly: true },
      tool: { type: "string" },
    });
    expect(surface.hooks["tool.execute.after"].anyOf).toHaveLength(2);
    expect(surface.events).toEqual(["`rpc.${string}`", "session.created", "session.idle"]);
  });

  it("pi: ExtensionAPI.on overloads with event and result, API members, tools", () => {
    const surface = extractPi({ extensionTypes: sample("pi", "types.d.ts"), toolTypes: sample("pi", "tools.d.ts") });
    expect(Object.keys(surface.events)).toEqual(["input", "session_start", "tool_call"]);
    expect(surface.events.session_start.result).toBeNull();
    expect(surface.events.tool_call.result.fields.block).toEqual({ type: "boolean", optional: true });
    expect(surface.events.tool_call.event.anyOf).toHaveLength(2);
    expect(surface.events.input.result.anyOf.map((r) => r.fields.action.type)).toEqual(['"continue"', '"transform"']);
    expect(surface.api).toEqual(["on", "registerTool", "sendMessage"]);
    expect(surface.tools).toEqual(["bash", "read"]);
    expect(Object.keys(surface.toolInputs)).toEqual(["BashToolInput", "ReadToolInput"]);
  });

  it("fails loudly when an expected declaration is missing", () => {
    const inputs = editedClaude("no-events", (text) => text.replace(/export declare const HOOK_EVENTS[^;]*;/, ""));
    expect(() => extractClaude(inputs)).toThrow(/HOOK_EVENTS/);
    expect(() => extractCodex({ schemas: new Map() })).toThrow(/command\.input/);
  });

  it("ends a recursive type at its own name instead of recursing forever", () => {
    const file = join(scratch, "recursive.d.ts");
    writeFileSync(
      file,
      "export type Json = string | Json[] | { [key: string]: Json };\nexport type Holder = { value: Json };\n",
    );
    const reader = createTypeReader([file]);
    const holder = reader.exportsOf(file).get("Holder").type;
    expect(reader.describe(holder).fields.value.type).toMatch(/Json/);
    expect(
      describeJsonSchema({
        $ref: "#/definitions/Node",
        definitions: { Node: { type: "array", items: { $ref: "#/definitions/Node" } } },
      }),
    ).toBe("Node[]");
  });
});

// ---------------------------------------------------------------------------
// Change detection
// ---------------------------------------------------------------------------

describe("surface comparison", () => {
  const baseline = { lane: "claude", version: "1.0.0", surface: extractClaude(claudeInputs) };

  it("reports a changed surface: an added event, a widened decision, a new output field", () => {
    const inputs = editedClaude("changed", (text) =>
      text
        .replace("readonly ['PreToolUse', 'Stop']", "readonly ['PreToolUse', 'Stop', 'TeammateIdle']")
        .replace("'allow' | 'deny' | 'ask'", "'allow' | 'deny' | 'ask' | 'defer'")
        .replace(
          "updatedInput?: Record<string, unknown>;",
          "updatedInput?: Record<string, unknown>;\n    additionalContext?: string;",
        ),
    );
    const {
      code: exit,
      entries,
      diff,
    } = compareSnapshots(baseline, {
      lane: "claude",
      version: "1.0.1",
      surface: extractClaude(inputs),
    });
    expect(exit).toBe(EXIT.changed);
    expect(entries).toContainEqual({ kind: "added", path: ["hookEvents"], item: "TeammateIdle" });
    expect(entries).toContainEqual(
      expect.objectContaining({
        kind: "changed",
        path: ["events", "PreToolUse", "specificOutput", "fields", "permissionDecision", "type"],
        after: '"allow" | "ask" | "defer" | "deny"',
      }),
    );
    expect(entries).toContainEqual(
      expect.objectContaining({
        kind: "added",
        path: ["events", "PreToolUse", "specificOutput", "fields", "additionalContext"],
      }),
    );
    // TeammateIdle's input type is now mapped to an event, so it leaves the unmapped list.
    expect(entries).toContainEqual({ kind: "removed", path: ["unmappedHookTypes"], item: "TeammateIdleHookInput" });
    expect(diff).toContain("`hookEvents` gains `TeammateIdle`");
    expect(diff).toContain("committed snapshot `1.0.0` → `1.0.1`");
  });

  it("ignores formatting, member order and doc comments", () => {
    const inputs = editedClaude("reformatted", (text) => {
      const lines = text.split("\n");
      // Move the Stop input type above everything else and add noise.
      const start = lines.findIndex((line) => line.startsWith("export declare type StopHookInput"));
      const block = lines.splice(start, 4);
      return ["/** reformatted */", ...block.map((line) => `${line}   `), "", ...lines].join("\r\n");
    });
    const result = compareSnapshots(baseline, { lane: "claude", version: "1.0.1", surface: extractClaude(inputs) });
    expect(result.entries).toEqual([]);
    expect(result.code).toBe(EXIT.unchanged);
  });

  it("serializes canonically whatever order the extractor produced", () => {
    expect(stableStringify({ b: 1, a: { d: [2, 1], c: null } })).toBe(
      '{\n  "a": {\n    "c": null,\n    "d": [\n      2,\n      1\n    ]\n  },\n  "b": 1\n}\n',
    );
  });

  it("diffs name lists by membership and subtrees as one entry", () => {
    expect(diffSurface({ a: ["x", "y"], b: { c: 1 } }, { a: ["y", "z"], d: { e: 1 } })).toEqual([
      { kind: "removed", path: ["a"], item: "x" },
      { kind: "added", path: ["a"], item: "z" },
      { kind: "removed", path: ["b"], before: { c: 1 } },
      { kind: "added", path: ["d"], after: { e: 1 } },
    ]);
  });

  it("diffs a union member by its discriminant, not the whole union", () => {
    const member = (role, extra = {}) => ({
      fields: { role: { type: `"${role}"` }, text: { type: "string" }, ...extra },
    });
    const before = { messages: { anyOf: [member("assistant"), member("user")] } };
    const after = { messages: { anyOf: [member("assistant", { native: { type: "object" } }), member("user")] } };
    expect(diffSurface(before, after)).toEqual([
      { kind: "added", path: ["messages", "anyOf", "role=assistant", "fields", "native"], after: { type: "object" } },
    ]);
    // Without a shared discriminant the union compares as one value.
    const plain = { anyOf: ["string", { fields: {} }] };
    expect(diffSurface(plain, { anyOf: ["number", { fields: {} }] })).toHaveLength(1);
  });

  it("formats paths and code spans that survive dots and backticks", () => {
    expect(formatPath(["hooks", "tool.execute.before", "input"])).toBe('hooks["tool.execute.before"].input');
    expect(code("`rpc.${string}`")).toBe("`` `rpc.${string}` ``");
    expect(formatDiff([], { lane: "pi", version: "2.0.0", baseline: "1.0.0" })).toContain("No change.");
  });
});

// ---------------------------------------------------------------------------
// Byte scanners
// ---------------------------------------------------------------------------

describe("published-artifact scanners", () => {
  it("finds embedded hook schemas by title among other bytes and other schemas", () => {
    const input = JSON.stringify(schema("pre-tool-use.command.input"), null, 2);
    const other = JSON.stringify({ $schema: "http://json-schema.org/draft-07/schema#", title: "Config" });
    const nested = '{"type":"object","$schema":"x","title":"stop.command.input"}';
    const buffer = Buffer.concat([
      Buffer.from([0, 1, 2, 0x7b, 0x22]),
      Buffer.from(other),
      Buffer.from("\0\0junk{"),
      Buffer.from(input),
      Buffer.from(nested),
      Buffer.from(input),
    ]);
    const found = scanEmbeddedSchemas(buffer);
    expect([...found.keys()]).toEqual(["pre-tool-use.command.input"]);
    expect(found.get("pre-tool-use.command.input")).toEqual(schema("pre-tool-use.command.input"));
    const conflicting = JSON.stringify({ ...schema("pre-tool-use.command.input"), required: [] });
    expect(() => scanEmbeddedSchemas(Buffer.concat([Buffer.from(input), Buffer.from(conflicting)]))).toThrow(
      /two different/,
    );
  });

  it("reads a SEA asset by its length-prefixed key, not the loader's string literal", () => {
    const asset = Buffer.from([0x1f, 0x8b, 8, 0, 1, 2, 3]);
    expect(findSeaAsset(seaBlob("copilot.tgz", asset), "copilot.tgz")).toEqual(asset);
    // The name followed by a plausible length, but not preceded by its own.
    const literal = Buffer.concat([
      Buffer.from('getRawAsset("'),
      Buffer.from("copilot.tgz"),
      u64(3),
      Buffer.from("abc"),
    ]);
    expect(findSeaAsset(literal, "copilot.tgz")).toBeUndefined();
  });

  it("reads ustar prefixes, GNU long names and pax paths", () => {
    const long = `package/${"x".repeat(120)}.d.ts`;
    const pax = Buffer.from("30 path=package/pax/name.d.ts\n");
    const archive = tar([
      { name: "file.d.ts", prefix: "package/nested", data: "a" },
      { name: "././@LongLink", type: "L", data: `${long}\0` },
      { name: "truncated", data: "b" },
      { name: "PaxHeader", type: "x", data: pax },
      { name: "short", data: "c" },
      { name: "package/dir/", type: "5", data: "" },
    ]);
    expect([...tarEntries(archive)].map((entry) => [entry.name, entry.type, entry.data.toString()])).toEqual([
      ["package/nested/file.d.ts", "0", "a"],
      [long, "0", "b"],
      ["package/pax/name.d.ts", "0", "c"],
      ["package/dir/", "5", ""],
    ]);
  });
});

// ---------------------------------------------------------------------------
// CLI contract
// ---------------------------------------------------------------------------

describe("CLI", () => {
  const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", timeout: 60_000 });

  it("exits 2 on usage errors", () => {
    expect(run().status).toBe(EXIT.usage);
    expect(run("not-a-lane", "--version", "1.0.0").status).toBe(EXIT.usage);
    expect(run("codex", "--version", "1.0.0 && calc").status).toBe(EXIT.usage);
  });

  it("exits 6 and writes the reason when extraction fails", () => {
    const blocker = join(scratch, "not-a-directory");
    writeFileSync(blocker, "");
    const diffOut = join(scratch, "failure.md");
    const result = run("pi", "--version", "1.0.0", "--work", blocker, "--diff-out", diffOut);
    expect(result.status).toBe(EXIT.failure);
    expect(readFileSync(diffOut, "utf8")).toContain("Surface extraction failed for `pi 1.0.0`");
  });

  it("parses flags in any order and rejects a second lane", () => {
    expect(parseArgs(["--version", "1.2.3", "codex", "--out", "o.json"])).toMatchObject({
      lane: "codex",
      version: "1.2.3",
      out: "o.json",
    });
    expect(parseArgs(["codex", "pi"])).toBeUndefined();
  });

  it("refuses npm arguments a Windows shell would interpret", () => {
    expect(() => npm(["view", "pkg@>=1"])).toThrow(/refusing/);
    expect(() => npm(["view", "pkg&calc"])).toThrow(/refusing/);
  });
});

// ---------------------------------------------------------------------------
// Committed snapshots
// ---------------------------------------------------------------------------

describe("committed snapshots", () => {
  it("cover exactly the harness-watch lanes", () => {
    expect(Object.keys(surfaceLanes).sort()).toEqual(Object.keys(harnessLanes).sort());
  });

  it.each(Object.keys(harnessLanes))("%s is canonical and names its sources' provenance", (lane) => {
    const text = readFileSync(snapshotPath(lane), "utf8");
    const snapshot = JSON.parse(text);
    // Hand edits must keep the generated form, so a refresh diff shows only content.
    expect(stableStringify(snapshot)).toBe(text);
    expect(snapshot.lane).toBe(lane);
    expect(semver.valid(snapshot.version)).toBe(snapshot.version);
    expect(Object.keys(snapshot.surface).length).toBeGreaterThan(0);
    expect(snapshot.sources.length).toBeGreaterThan(0);
    for (const source of snapshot.sources) {
      expect(["type-derived", "schema-derived", "doc-derived"]).toContain(source.provenance);
    }
  });
});
