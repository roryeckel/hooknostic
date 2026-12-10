// Tests for the harness-watch surface lane: the extractors over the small
// checked-in samples in .capture/harness-surface/samples, the diff and its
// rendering, which lanes are checked, the CLI's exit contract, and the
// committed snapshots' shape. Archive handling is in
// harness-surface-archive.test.mjs. Nothing here touches the network.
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
  committedVersion,
  compareSnapshots,
  EXIT,
  extractClaude,
  extractCodex,
  extractCopilot,
  extractOpencodeV1,
  extractOpencodeV2,
  extractPi,
  findClaudeSdk,
  npm,
  parseArgs,
  planSurfaceCheck,
  snapshotPath,
  surfaceLanes,
} from "./harness-surface.mjs";
import {
  code,
  createTypeReader,
  describeJsonSchema,
  diffSurface,
  fingerprintOf,
  formatDiff,
  formatPath,
  MAX_DIFF_CHARS,
  previewOf,
  stableStringify,
} from "./harness-surface-lib.mjs";
import {
  checkPreviewEntry,
  MAX_SEGMENT_CHARS,
  MAX_SEGMENTS,
  MAX_TEXT_CHARS,
  PREVIEW_BYTES,
  PREVIEW_ENTRIES,
} from "./harness-surface-render.mjs";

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
    expect(surface.sourceDiffers).toEqual({});
  });

  it("codex: compares the tag's schemas by descriptor and keeps a differing one's descriptor", () => {
    const input = schema("pre-tool-use.command.input");
    const binary = new Map([["pre-tool-use.command.input", input]]);
    const tag = (edited) => new Map([["pre-tool-use.command.input", edited]]);
    const surfaceWith = (edited) => ({
      lane: "codex",
      version: "2.0.0",
      surface: extractCodex({ schemas: binary, sourceSchemas: tag(edited) }),
    });
    const same = surfaceWith(input);
    // Prose is not surface: a description-only edit at the tag changes nothing.
    const prose = surfaceWith({
      ...input,
      description: "edited",
      properties: { ...input.properties, cwd: { type: "string", description: "x" } },
    });
    expect(compareSnapshots(same, prose).code).toBe(EXIT.unchanged);
    // A differing schema is kept as the tag's descriptor, under its title.
    const optionalCwd = surfaceWith({ ...input, required: input.required.filter((name) => name !== "cwd") });
    expect(Object.keys(optionalCwd.surface.sourceDiffers)).toEqual(["pre-tool-use.command.input"]);
    expect(optionalCwd.surface.sourceDiffers["pre-tool-use.command.input"].fields.cwd).toEqual({
      type: "string",
      optional: true,
    });
    // So a field added to an already-differing schema is a change.
    const added = surfaceWith({
      ...input,
      required: input.required.filter((name) => name !== "cwd"),
      properties: { ...input.properties, review_only: { type: "boolean" } },
    });
    const result = compareSnapshots(optionalCwd, added);
    expect(result.code).toBe(EXIT.changed);
    expect(result.entries).toContainEqual(
      expect.objectContaining({
        kind: "added",
        path: ["sourceDiffers", "pre-tool-use.command.input", "fields", "review_only"],
      }),
    );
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

  it("names the installed packages whose declarations a reader loaded", () => {
    const root = join(scratch, "declarations");
    mkdirSync(join(root, "node_modules", "@scope", "dep"), { recursive: true });
    writeFileSync(
      join(root, "node_modules", "@scope", "dep", "package.json"),
      '{"name":"@scope/dep","version":"1.2.3","types":"index.d.ts"}',
    );
    writeFileSync(join(root, "node_modules", "@scope", "dep", "index.d.ts"), "export type Dep = { a: string };\n");
    writeFileSync(
      join(root, "main.d.ts"),
      'import type { Dep } from "@scope/dep";\nexport type Main = { dep: Dep };\n',
    );
    const readers = [];
    extractClaude(claudeInputs, { onReader: (reader) => readers.push(reader) });
    expect(readers).toHaveLength(1);
    expect(readers[0].declarationPackages()).toEqual({});
    expect(createTypeReader([join(root, "main.d.ts")]).declarationPackages()).toEqual({ "@scope/dep": "1.2.3" });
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

  it("formats paths and code spans that package text cannot break out of", () => {
    expect(formatPath(["hooks", "tool.execute.before", "input"])).toBe('hooks["tool.execute.before"].input');
    expect(code("`rpc.${string}`")).toBe("`` `rpc.${string}` ``");
    // A double-backtick run gets a triple fence; a newline would end the list item.
    expect(code("a``b")).toBe("```a``b```");
    expect(code("x\n- @someone <b>")).toBe("`x\\u000a- @someone <b>`");
    expect(formatDiff([], { lane: "pi", version: "2.0.0", baseline: "1.0.0" })).toContain("No change.");
  });

  it("never renders an empty span, which CommonMark reads as an opening delimiter", () => {
    // No CommonMark parser is in the workspace, so the exact text is pinned.
    // Two adjacent backticks are one backtick string of length 2, not an
    // empty span: an opener, closed by the next double-backtick fence on the
    // same line, which leaves that fence's content outside code. The empty
    // string is therefore shown as `""`, the way formatPath shows an empty key.
    expect(code("")).toBe('`""`');
    const lineOf = (entry) =>
      formatDiff([entry], { lane: "codex", version: "2.0.0", baseline: "1.0.0" })
        .split("\n")
        .find((line) => line.startsWith("- "));
    // An empty before, then an after whose single backtick needs a double fence:
    // the first span closes on its own, so the second opens its own.
    expect(lineOf({ kind: "changed", path: ["x"], before: "", after: "a`b @someone" })).toBe(
      '- `x`: `""` → ``a`b @someone``',
    );
    expect(lineOf({ kind: "added", path: ["hookEvents"], item: "" })).toBe('- `hookEvents` gains `""`');
    // CommonMark strips one space from each side only when the content is not
    // all spaces, so all-space content is not padded (it would show wider).
    expect(code(" ")).toBe("` `");
    expect(code("  ")).toBe("`  `");
    expect(code(" a")).toBe("`  a `");
  });

  it("bounds the rendered diff and points at the complete entries", () => {
    const entries = Array.from({ length: 400 }, (_, i) => ({
      kind: "changed",
      path: ["events", `e${i}`, "fields", "x", "type"],
      before: "x".repeat(400),
      after: "y".repeat(400),
    }));
    const text = formatDiff(entries, { lane: "codex", version: "2.0.0", baseline: "1.0.0" });
    expect(text.length).toBeLessThanOrEqual(MAX_DIFF_CHARS);
    expect(text).toMatch(
      /…and \d+ more; the complete list is `surface-entries-codex\.json` in the run's `surface-codex` artifact\./,
    );
    expect(text).not.toContain("full diff");
  });

  it("previews findings as bounded plain data the issue writer accepts", () => {
    const many = Array.from({ length: 60 }, (_, i) => ({ kind: "added", path: ["events", `e${i}`], after: { x: i } }));
    const preview = previewOf(many);
    expect(preview).toHaveLength(PREVIEW_ENTRIES);
    expect(preview[0]).toEqual({ kind: "added", path: ["events", "e0"], after: '{"x":0}' });
    // Long values and segments are cut; huge entries stop at the byte budget.
    const huge = Array.from({ length: 50 }, (_, i) => ({
      kind: "changed",
      path: Array.from({ length: 40 }, () => "s".repeat(500)),
      before: "b".repeat(1000),
      after: { big: "a".repeat(1000), i },
    }));
    const bounded = previewOf(huge);
    expect(bounded.length).toBeGreaterThan(0);
    expect(Buffer.byteLength(JSON.stringify(bounded))).toBeLessThanOrEqual(PREVIEW_BYTES);
    expect(bounded[0].path).toHaveLength(MAX_SEGMENTS);
    expect([...bounded[0].path[0]]).toHaveLength(MAX_SEGMENT_CHARS);
    expect(bounded[0].before.endsWith("…")).toBe(true);
    for (const entry of [...preview, ...bounded]) expect(checkPreviewEntry(entry), JSON.stringify(entry)).toBe(true);
    const item = previewOf([{ kind: "removed", path: ["hookEvents"], item: "x".repeat(400) }])[0];
    expect([...item.item]).toHaveLength(MAX_TEXT_CHARS);
    expect(checkPreviewEntry(item)).toBe(true);
  });

  it("fingerprints findings, not the versions they were found at", () => {
    const entries = [{ kind: "added", path: ["hookEvents"], item: "Interrupt" }];
    expect(fingerprintOf(entries)).toMatch(/^[0-9a-f]{64}$/);
    expect(fingerprintOf(entries)).toBe(fingerprintOf(JSON.parse(JSON.stringify(entries))));
    expect(fingerprintOf([...entries, { kind: "added", path: ["hookEvents"], item: "Setup" }])).not.toBe(
      fingerprintOf(entries),
    );
    const a = compareSnapshots(
      { version: "1.0.0", surface: { e: ["A"] } },
      { lane: "x", version: "1.0.1", surface: { e: ["A", "B"] } },
    );
    const b = compareSnapshots(
      { version: "1.0.0", surface: { e: ["A"] } },
      { lane: "x", version: "1.0.2", surface: { e: ["A", "B"] } },
    );
    expect(a.fingerprint).toBe(b.fingerprint);
  });
});

// ---------------------------------------------------------------------------
// Which lanes to check, and the Agent SDK for a Claude build
// ---------------------------------------------------------------------------

describe("surface check planning", () => {
  it("checks a lane while npm's latest is newer than its committed snapshot, whatever playback recorded", () => {
    expect(planSurfaceCheck({ lane: "codex", latest: "0.175.0", snapshotVersion: "0.174.0" })).toEqual({
      harness: "codex",
      latest: "0.175.0",
      snapshotVersion: "0.174.0",
    });
    expect(planSurfaceCheck({ lane: "codex", latest: "0.174.0", snapshotVersion: "0.174.0" })).toBeUndefined();
    expect(planSurfaceCheck({ lane: "codex", latest: "0.173.0", snapshotVersion: "0.174.0" })).toBeUndefined();
    expect(
      planSurfaceCheck({ lane: "codex", latest: "0.174.0", snapshotVersion: "0.174.0", pinned: true }),
    ).toBeDefined();
    expect(planSurfaceCheck({ lane: "codex", latest: "0.174.0", snapshotVersion: undefined })).toBeDefined();
    expect(() => planSurfaceCheck({ lane: "codex", latest: "1.0.0\nx", snapshotVersion: "0.174.0" })).toThrow(
      /not a version/,
    );
  });

  it("reads each lane's committed snapshot version", () => {
    for (const lane of Object.keys(harnessLanes)) expect(semver.valid(committedVersion(lane)), lane).toBeTruthy();
    expect(committedVersion("no-such-lane")).toBeUndefined();
  });

  it("finds the Agent SDK by claudeCodeVersion, patch-aligned first, then a bounded nearby fallback", () => {
    const names = { "0.3.337": "2.1.337", "0.3.338": "2.1.338", "0.4.0": "2.1.339", "0.3.200": "2.1.200" };
    const versions = ["0.3.200", "0.3.337", "0.3.338", "0.4.0", "0.4.1-beta.1"];
    const times = () => ({
      cli: "2026-12-05T00:00:00Z",
      sdk: {
        "0.3.200": "2026-01-01T00:00:00Z",
        "0.3.337": "2026-12-04T00:00:00Z",
        "0.3.338": "2026-12-05T00:00:00Z",
        "0.4.0": "2026-12-07T00:00:00Z",
      },
    });
    const looked = [];
    const lookup = (candidate) => {
      looked.push(candidate);
      return names[candidate];
    };
    expect(
      findClaudeSdk({
        version: "2.1.337",
        versions,
        lookup,
        times: () => {
          throw new Error("not needed");
        },
      }),
    ).toBe("0.3.337");
    expect(looked).toEqual(["0.3.337"]);
    // Not patch-aligned and published two days after the CLI: found by the fallback.
    looked.length = 0;
    expect(findClaudeSdk({ version: "2.1.339", versions, lookup, times })).toBe("0.4.0");
    expect(looked).not.toContain("0.3.200");
    // Bounded: at most three aligned candidates and `fallback` nearby ones.
    looked.length = 0;
    expect(findClaudeSdk({ version: "2.1.999", versions, lookup, times, fallback: 1 })).toBeUndefined();
    expect(looked).toHaveLength(1);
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
    expect(run("--matrix", "not-a-lane").status).toBe(EXIT.usage);
    expect(run("--matrix", "codex", "--version", "x").status).toBe(EXIT.usage);
  });

  it("exits 6 and writes the reason when extraction fails", () => {
    const blocker = join(scratch, "not-a-directory");
    writeFileSync(blocker, "");
    const diffOut = join(scratch, "failure.md");
    const verdictOut = join(scratch, "failure-verdict.json");
    const result = run(
      "pi",
      "--version",
      "1.0.0",
      "--work",
      blocker,
      "--diff-out",
      diffOut,
      "--verdict-out",
      verdictOut,
    );
    expect(result.status).toBe(EXIT.failure);
    expect(readFileSync(diffOut, "utf8")).toContain("Surface extraction failed for `pi 1.0.0`");
    const verdict = JSON.parse(readFileSync(verdictOut, "utf8"));
    expect(verdict).toMatchObject({ harness: "pi", latest: "1.0.0", exitCode: "6", verdict: "extraction-failure" });
    expect(verdict.reason).toMatch(/EEXIST/);
    expect(verdict.reason).not.toMatch(/\n/);
  });

  it("parses flags in any order and rejects a second lane", () => {
    expect(parseArgs(["--version", "1.2.3", "codex", "--out", "o.json"])).toMatchObject({
      lane: "codex",
      version: "1.2.3",
      out: "o.json",
    });
    expect(parseArgs(["codex", "pi"])).toBeUndefined();
    expect(parseArgs(["--matrix", "codex"])).toMatchObject({ matrix: true, lane: "codex" });
    expect(parseArgs(["codex", "--version", "1.0.0", "--entries-out", "e.json"])).toMatchObject({
      entriesOut: "e.json",
    });
    expect(parseArgs(["codex", "--version", "1.0.0", "--verdict-out", "v.json"])).toMatchObject({
      verdictOut: "v.json",
    });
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
    expect(snapshot.toolchain.typescript === null || semver.valid(snapshot.toolchain.typescript)).toBeTruthy();
    expect(typeof snapshot.toolchain.declarationPackages).toBe("object");
    for (const source of snapshot.sources) {
      expect(["type-derived", "schema-derived", "doc-derived"]).toContain(source.provenance);
    }
  });
});
