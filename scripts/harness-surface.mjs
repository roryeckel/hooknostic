// Hook-surface snapshots for the harness-watch surface lane.
//
//   node scripts/harness-surface.mjs <lane> --version <v> [--out <file>]
//     [--compare <committed.json>] [--diff-out <file>] [--work <dir>]
//
// Harness watch's playback is a regression net: it cannot see what a newer
// build *adds* (a hook event, an output field, a tool, a plugin context
// member). This script extracts a deterministic, sorted snapshot of a
// harness's hook/plugin surface from the build's PUBLISHED npm artifacts and
// diffs it against the committed snapshot in .capture/harness-surface/.
//
// Nothing here runs harness code. Packages are fetched with `npm pack` or
// `npm install --ignore-scripts`; declaration files are read by the
// TypeScript checker; JSON is found by scanning tarball and binary bytes.
// Sources and their provenance classes, per lane, are in
// .capture/harness-surface/README.md.
//
// Exit codes:
//   0  extracted; with --compare, the surface equals the committed snapshot
//   4  extracted; the surface differs from the committed snapshot
//   6  extraction failed (fetch, unpack, or an expected declaration missing)
//   2  usage error
//
// ADVISORY ONLY: a surface change is a lead for a capture, never evidence of
// behaviour. The script never writes a committed snapshot; refreshing one is a
// human PR after triage (harness-capture skill).
import { execFileSync, execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, normalize, sep } from "node:path";
import { gunzipSync } from "node:zlib";

import { harnessLaneId, harnessLanes } from "./harness-lanes.mjs";
import {
  CODEX_SCHEMA_TITLE,
  createTypeReader,
  describeJsonSchema,
  diffSurface,
  findSeaAsset,
  formatDiff,
  scanEmbeddedSchemas,
  stableStringify,
  tarEntries,
  withoutFields,
} from "./harness-surface-lib.mjs";
import { isMainModule } from "./is-main-module.mjs";

export const EXIT = { unchanged: 0, usage: 2, changed: 4, failure: 6 };

const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

const CODEX_REPO = "https://github.com/openai/codex.git";
const CODEX_SCHEMA_DIR = "codex-rs/hooks/schema/generated";

/** Committed snapshot of a lane. */
export const snapshotPath = (lane) => new URL(`../.capture/harness-surface/${lane}.json`, import.meta.url);

// ---------------------------------------------------------------------------
// Extractors: declaration/schema inputs -> surface. Pure over their inputs, so
// the tests drive them with the small samples in .capture/harness-surface/samples.
// ---------------------------------------------------------------------------

const fail = (message) => {
  throw new Error(message);
};

const sortedKeys = (map) => Object.fromEntries([...map.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

/**
 * Object types a surface names but does not open (Claude's
 * McpServerProvenance, say), opened one level: a field added to one of them
 * would otherwise not show. Names come from the surface's own type text.
 */
function referencedTypes(reader, exported, surface, covered) {
  const out = {};
  for (const name of new Set(JSON.stringify(surface).match(/\b[A-Z][A-Za-z0-9_]*\b/g) ?? [])) {
    const entry = exported.get(name);
    if (!entry?.isType || covered.has(name)) continue;
    const desc = reader.describe(entry.type);
    if (typeof desc === "object") out[name] = desc;
  }
  return sortedKeys(new Map(Object.entries(out)));
}

/**
 * Claude Code: the Agent SDK declarations for the same build (its package.json
 * names the `claudeCodeVersion`), and the CLI package's own tool input types.
 */
export function extractClaude({ sdkTypes, toolTypes }) {
  const reader = createTypeReader([sdkTypes, toolTypes]);
  const sdk = reader.exportsOf(sdkTypes);
  const type = (name) => (sdk.get(name)?.isType ? sdk.get(name).type : undefined);
  const hookEvents = sdk.get("HOOK_EVENTS") && reader.literalsOf(sdk.get("HOOK_EVENTS").type);
  if (!hookEvents?.length) fail("sdk.d.ts: HOOK_EVENTS is missing or not a tuple of string literals");
  const baseType = type("BaseHookInput") ?? fail("sdk.d.ts: BaseHookInput is missing");
  const base = reader.describe(baseType);
  const events = {};
  const mapped = new Set();
  for (const event of hookEvents) {
    const input = type(`${event}HookInput`);
    const output = type(`${event}HookSpecificOutput`);
    if (input) mapped.add(`${event}HookInput`);
    if (output) mapped.add(`${event}HookSpecificOutput`);
    events[event] = {
      // Fields every event shares are listed once, under common.BaseHookInput.
      input: input ? withoutFields(reader.describe(input), base) : null,
      specificOutput: output ? reader.describe(output) : null,
    };
  }
  const common = {};
  for (const name of ["BaseHookInput", "SyncHookJSONOutput", "AsyncHookJSONOutput", "HookCallbackMatcher"]) {
    if (type(name)) common[name] = reader.describe(type(name));
  }
  const unmappedHookTypes = [...sdk.keys()]
    .filter((name) => sdk.get(name).isType && /Hook(?:Input|SpecificOutput)$/.test(name) && !mapped.has(name))
    .filter((name) => name !== "BaseHookInput" && name !== "HookInput")
    .sort();
  const builtinTools = sdk.get("BUILTIN_TOOL_NAMES") && reader.literalsOf(sdk.get("BUILTIN_TOOL_NAMES").type);
  const tools = reader.exportsOf(toolTypes);
  const toolInputs = {};
  for (const [name, entry] of tools) {
    if (entry.kind === "interface" && /Input$/.test(name)) {
      toolInputs[name] = reader.describe(entry.type);
    }
  }
  if (Object.keys(toolInputs).length === 0) fail("sdk-tools.d.ts: no tool input interfaces");
  const covered = new Set([...mapped, ...Object.keys(common)]);
  return {
    hookEvents,
    events,
    common,
    referencedTypes: referencedTypes(reader, sdk, { events, common }, covered),
    unmappedHookTypes,
    builtinTools: builtinTools ?? null,
    toolInputs,
  };
}

const byEvent = (schemas) => {
  const events = new Map();
  for (const [title, schema] of schemas) {
    const [, event, direction] = /^(.+)\.command\.(input|output)$/.exec(title);
    const entry = events.get(event) ?? { input: null, output: null };
    entry[direction] = describeJsonSchema(schema);
    events.set(event, entry);
  }
  return sortedKeys(events);
};

/**
 * Codex: the draft-07 hook wire schemas embedded in the native binary. The
 * binary embeds only the schemas it validates against; the release tag's
 * generated schema directory can hold more (0.174.0 generates a
 * model-request input it does not embed). Those, and any schema the two
 * disagree on, are recorded beside the binary's events.
 */
export function extractCodex({ schemas, sourceSchemas }) {
  const events = byEvent(schemas);
  if (!Object.values(events).some((entry) => entry.input !== null)) fail("no *.command.input schema found");
  const surface = { events };
  if (sourceSchemas !== undefined) {
    const titles = [...sourceSchemas.keys()];
    if (titles.length === 0) fail("the release tag's generated schema directory is empty");
    surface.sourceOnly = byEvent(new Map(titles.filter((t) => !schemas.has(t)).map((t) => [t, sourceSchemas.get(t)])));
    surface.sourceDiffers = titles
      .filter((t) => schemas.has(t) && stableStringify(schemas.get(t)) !== stableStringify(sourceSchemas.get(t)))
      .sort();
  }
  return surface;
}

/**
 * Copilot CLI: the JSON Schema and SDK declarations inside the binary's
 * bundled package. `HookType` is the event-name enum (its description says
 * discovery emits the file-configurable subset); `SessionHooks` are the SDK
 * callback handlers, whose payload types are not the command-hook wire shape.
 */
export function extractCopilot({ apiSchema, sdkTypes }) {
  const schema = JSON.parse(readFileSync(apiSchema, "utf8"));
  const hookTypes = schema?.definitions?.HookType?.enum;
  if (!Array.isArray(hookTypes) || hookTypes.length === 0) fail("api.schema.json: definitions.HookType.enum missing");
  const reader = createTypeReader([sdkTypes]);
  const sdk = reader.exportsOf(sdkTypes);
  const sessionHooks = sdk.get("SessionHooks")?.type ?? fail("types.d.ts: SessionHooks is missing");
  const baseType = sdk.get("BaseHookInput")?.type;
  const base = baseType ? reader.describe(baseType) : undefined;
  const handlers = {};
  for (const property of reader.checker.getPropertiesOfType(sessionHooks)) {
    const signature = reader.signatureOf(reader.checker.getTypeOfSymbol(property));
    if (signature === undefined) {
      handlers[property.getName()] = { input: null, output: null };
      continue;
    }
    const [input] = signature.params;
    handlers[property.getName()] = {
      input: input ? withoutFields(reader.describe(input), base) : null,
      output: reader.resultOf(signature.returns) ?? null,
    };
  }
  const common = { BaseHookInput: base ?? null };
  return {
    hookTypes: [...hookTypes].sort(),
    sdkHooks: handlers,
    common,
    referencedTypes: referencedTypes(reader, sdk, { handlers, common }, new Set(["BaseHookInput", "SessionHooks"])),
  };
}

/** OpenCode 1.x: `Hooks` and `PluginInput` from @opencode-ai/plugin; bus events through the `event` hook's type. */
export function extractOpencodeV1({ pluginTypes }) {
  const reader = createTypeReader([pluginTypes]);
  const plugin = reader.exportsOf(pluginTypes);
  const hooksType = plugin.get("Hooks")?.type ?? fail("index.d.ts: Hooks is missing");
  const hooks = {};
  let eventType;
  for (const property of reader.checker.getPropertiesOfType(hooksType)) {
    const declared = reader.checker.getTypeOfSymbol(property);
    const signature = reader.signatureOf(declared);
    if (signature === undefined) {
      hooks[property.getName()] = { type: reader.describe(reader.checker.getNonNullableType(declared), 0, false) };
      continue;
    }
    const [input, output] = signature.params;
    // The config hook's payload is OpenCode's whole configuration schema, not
    // hook surface: its name is recorded, its fields are not.
    const expand = property.getName() !== "config";
    hooks[property.getName()] = {
      input: input ? reader.describe(input, 0, expand) : null,
      output: output ? reader.describe(output, 0, expand) : null,
    };
    if (property.getName() === "event" && input) {
      eventType = reader.checker.getTypeOfSymbol(reader.checker.getPropertyOfType(input, "event"));
    }
  }
  if (Object.keys(hooks).length === 0) fail("index.d.ts: Hooks declares no hooks");
  const events = {};
  for (const member of eventType?.isUnion() ? eventType.types : eventType ? [eventType] : []) {
    const name = reader.literalsOf(reader.checker.getTypeOfSymbol(reader.checker.getPropertyOfType(member, "type")));
    const properties = reader.checker.getPropertyOfType(member, "properties");
    if (name?.length !== 1) continue;
    events[name[0]] = properties ? reader.describe(reader.checker.getTypeOfSymbol(properties)) : null;
  }
  if (Object.keys(events).length === 0) fail("index.d.ts: the event hook's Event union resolved to no events");
  const pluginInput = plugin.get("PluginInput")?.type;
  return {
    hooks,
    events: sortedKeys(new Map(Object.entries(events))),
    pluginInput: pluginInput ? reader.describe(pluginInput) : null,
  };
}

/**
 * OpenCode 2.x: the promise-style plugin `Context`, every domain's `*Hooks`
 * map (mutable payload members are what a hook may change), and the event
 * types `ctx.event.subscribe` accepts.
 */
export function extractOpencodeV2({ promiseDir }) {
  const files = readdirSync(promiseDir)
    .filter((name) => name.endsWith(".d.ts"))
    .sort()
    .map((name) => join(promiseDir, name));
  const reader = createTypeReader(files);
  const pluginFile = join(promiseDir, "plugin.d.ts");
  const contextType = reader.exportsOf(pluginFile).get("Context")?.type ?? fail("plugin.d.ts: Context is missing");
  const context = {};
  for (const property of reader.checker.getPropertiesOfType(contextType)) {
    const memberType = reader.checker.getTypeOfSymbol(property);
    const members = reader.checker.getPropertiesOfType(memberType).map((member) => member.getName());
    context[property.getName()] =
      members.length > 0 && memberType.getCallSignatures().length === 0
        ? members.sort()
        : reader.describe(memberType, 0, false);
  }
  const hooks = {};
  for (const file of files) {
    const domain = basename(file, ".d.ts");
    for (const [name, entry] of reader.exportsOf(file)) {
      if (!entry.isType || !/^[A-Z]\w*Hooks$/.test(name) || entry.symbol.declarations?.[0]?.typeParameters) continue;
      for (const hook of reader.checker.getPropertiesOfType(entry.type)) {
        hooks[`${domain}.${hook.getName()}`] = reader.describe(reader.checker.getTypeOfSymbol(hook));
      }
    }
  }
  if (Object.keys(hooks).length === 0) fail("no *Hooks interface found in dist/promise");
  const eventType = reader.localType(join(promiseDir, "event.d.ts"), "EventType");
  const events = eventType ? reader.literalsOf(eventType) : undefined;
  if (!events?.length) fail("event.d.ts: EventType did not resolve to string literals");
  return { context, hooks, events };
}

/** Pi: `ExtensionAPI.on` overloads (event -> payload and result) and the built-in tools. */
export function extractPi({ extensionTypes, toolTypes }) {
  const reader = createTypeReader([extensionTypes, toolTypes]);
  const api = reader.exportsOf(extensionTypes).get("ExtensionAPI")?.type ?? fail("types.d.ts: ExtensionAPI missing");
  const on = reader.checker.getPropertyOfType(api, "on") ?? fail("types.d.ts: ExtensionAPI.on missing");
  const events = {};
  for (const signature of reader.checker.getTypeOfSymbol(on).getCallSignatures()) {
    const [eventParam, handlerParam] = signature.getParameters();
    const name = eventParam && reader.literalsOf(reader.checker.getTypeOfSymbol(eventParam));
    if (name?.length !== 1 || handlerParam === undefined) continue;
    const handler = reader.signatureOf(reader.checker.getTypeOfSymbol(handlerParam));
    events[name[0]] = {
      event: handler?.params[0] ? reader.describe(handler.params[0]) : null,
      result: handler ? (reader.resultOf(handler.returns) ?? null) : null,
    };
  }
  if (Object.keys(events).length === 0) fail("types.d.ts: ExtensionAPI.on has no event overloads");
  const tools = reader.exportsOf(toolTypes);
  const toolNames = tools.get("ToolName") && reader.literalsOf(tools.get("ToolName").type);
  if (!toolNames?.length) fail("tools/index.d.ts: ToolName is missing");
  const toolInputs = {};
  for (const [name, entry] of tools) {
    if (entry.isType && /ToolInput$/.test(name)) toolInputs[name] = reader.describe(entry.type);
  }
  return {
    events: sortedKeys(new Map(Object.entries(events))),
    api: reader.checker
      .getPropertiesOfType(api)
      .map((p) => p.getName())
      .sort(),
    tools: toolNames,
    toolInputs,
  };
}

// ---------------------------------------------------------------------------
// Acquisition: published artifacts -> extractor inputs (network, CLI only).
// ---------------------------------------------------------------------------

/**
 * npm with no shell interpretation of its arguments. Windows needs a shell
 * to start npm.cmd, so every argument is restricted to characters cmd.exe
 * passes through literally; paths go through `cwd`, never argv.
 */
export function npm(args, cwd) {
  for (const arg of args) {
    if (!/^[\w@./:=+-]+$/.test(arg)) throw new Error(`refusing npm argument ${JSON.stringify(arg)}`);
  }
  const options = { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] };
  // The checked arguments are safe to join; a joined command also avoids
  // Node's warning about unescaped argument arrays under a shell.
  return process.platform === "win32"
    ? execSync(["npm", ...args].join(" "), options)
    : execFileSync("npm", args, options);
}

const npmView = (spec, field, cwd) => {
  const out = npm(["view", spec, field, "--json"], cwd).trim();
  return out === "" ? undefined : JSON.parse(out);
};

/** `npm pack` a registry spec into `dir` (verifies the registry integrity); returns the tarball path. */
function pack(spec, dir) {
  mkdirSync(dir, { recursive: true });
  const [result] = JSON.parse(npm(["pack", spec, "--json", "--ignore-scripts"], dir));
  return join(dir, result.filename);
}

/** Install a package and its dependencies (types) without lifecycle scripts or optional binaries. */
function install(spec, dir) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), '{ "private": true }\n');
  npm(["install", spec, "--ignore-scripts", "--no-audit", "--no-fund", "--omit=optional", "--no-package-lock"], dir);
  return join(dir, "node_modules");
}

/** Write a tarball's matching entries under `dir`, stripping `strip` from their names. */
function unpack(entries, dir, { strip = "package/", keep = () => true } = {}) {
  for (const entry of entries) {
    if (entry.type !== "0" || !entry.name.startsWith(strip)) continue;
    const relative = normalize(entry.name.slice(strip.length));
    if (isAbsolute(relative) || relative.split(sep).includes("..") || !keep(relative)) continue;
    const target = join(dir, relative);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, entry.data);
  }
}

const installedVersion = (modules, name) =>
  JSON.parse(readFileSync(join(modules, ...name.split("/"), "package.json"), "utf8")).version;

const requireVersion = (modules, name, version) => {
  const found = installedVersion(modules, name);
  if (found !== version) fail(`${name}: installed ${found}, expected ${version}`);
};

/**
 * One directory of a repository at a tag, by a shallow, blob-less, sparse
 * fetch: no API rate limit, no token, and only that directory's blobs.
 */
function gitSparse(url, tag, path, dir) {
  mkdirSync(dir, { recursive: true });
  const git = (args) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git(["init", "--quiet"]);
  git(["remote", "add", "origin", url]);
  git(["sparse-checkout", "set", "--no-cone", `/${path}/`]);
  git(["fetch", "--quiet", "--depth", "1", "--filter=blob:none", "origin", `refs/tags/${tag}`]);
  git(["-c", "advice.detachedHead=false", "checkout", "--quiet", "FETCH_HEAD"]);
  return join(dir, ...path.split("/"));
}

/** The linux-x64 platform package a launcher package names in optionalDependencies. */
function platformSpec(pkg, version, platformName, work) {
  const optional = npmView(`${pkg}@${version}`, "optionalDependencies", work) ?? {};
  const spec = optional[platformName] ?? fail(`${pkg}@${version} names no ${platformName}`);
  return spec.startsWith("npm:") ? spec.slice(4) : `${platformName}@${spec}`;
}

export const surfaceLanes = {
  claude: {
    async acquire(version, work) {
      // The Agent SDK's package.json pins the CLI build it wraps. Its patch
      // number has tracked the CLI's (0.3.337 <-> 2.1.337); a build whose
      // patch-aligned SDK names another CLI fails here rather than guessing.
      const patch = version.split(/[.-]/)[2];
      const candidates = (npmView("@anthropic-ai/claude-agent-sdk", "versions", work) ?? [])
        .filter((candidate) => VERSION.test(candidate) && !candidate.includes("-") && candidate.split(".")[2] === patch)
        .reverse();
      const sdkVersion = candidates.find(
        (candidate) => npmView(`@anthropic-ai/claude-agent-sdk@${candidate}`, "claudeCodeVersion", work) === version,
      );
      if (sdkVersion === undefined)
        fail(`no @anthropic-ai/claude-agent-sdk release names claudeCodeVersion ${version}`);
      const sdkDir = join(work, "claude-agent-sdk");
      const cliDir = join(work, "claude-code");
      const sdkTarball = pack(`@anthropic-ai/claude-agent-sdk@${sdkVersion}`, join(work, "tarballs"));
      unpack(tarEntries(gunzipSync(readFileSync(sdkTarball))), sdkDir, { keep: (f) => f.endsWith(".d.ts") });
      const cliTarball = pack(`@anthropic-ai/claude-code@${version}`, join(work, "tarballs"));
      unpack(tarEntries(gunzipSync(readFileSync(cliTarball))), cliDir, { keep: (f) => f === "sdk-tools.d.ts" });
      return {
        inputs: { sdkTypes: join(sdkDir, "sdk.d.ts"), toolTypes: join(cliDir, "sdk-tools.d.ts") },
        sources: [
          {
            package: `@anthropic-ai/claude-agent-sdk@${sdkVersion}`,
            files: ["sdk.d.ts"],
            provenance: "type-derived",
            note: `claudeCodeVersion ${version}`,
          },
          { package: `@anthropic-ai/claude-code@${version}`, files: ["sdk-tools.d.ts"], provenance: "type-derived" },
        ],
      };
    },
    extract: extractClaude,
  },
  codex: {
    async acquire(version, work) {
      const spec = platformSpec("@openai/codex", version, "@openai/codex-linux-x64", work);
      const tarball = pack(spec, join(work, "tarballs"));
      const binaries = [...tarEntries(gunzipSync(readFileSync(tarball)))].filter(
        (entry) => entry.type === "0" && /\/bin\/codex$/.test(entry.name),
      );
      if (binaries.length !== 1) fail(`${spec}: expected one bin/codex, found ${binaries.length}`);
      const tag = `rust-v${version}`;
      const generated = gitSparse(CODEX_REPO, tag, CODEX_SCHEMA_DIR, join(work, "codex-source"));
      const sourceSchemas = new Map();
      for (const name of readdirSync(generated).filter((file) => file.endsWith(".schema.json"))) {
        const schema = JSON.parse(readFileSync(join(generated, name), "utf8"));
        if (CODEX_SCHEMA_TITLE.test(schema.title ?? "")) sourceSchemas.set(schema.title, schema);
      }
      return {
        inputs: { schemas: scanEmbeddedSchemas(binaries[0].data), sourceSchemas },
        sources: [
          {
            package: spec,
            files: [binaries[0].name.replace(/^package\//, "")],
            provenance: "schema-derived",
            note: "draft-07 *.command.input/output schemas embedded in the binary",
          },
          {
            package: `${CODEX_REPO}#${tag}`,
            files: [`${CODEX_SCHEMA_DIR}/*.schema.json`],
            provenance: "schema-derived",
            note: "the release tag's generated schemas; only differences from the binary are recorded",
          },
        ],
      };
    },
    extract: extractCodex,
  },
  copilot: {
    async acquire(version, work) {
      const spec = platformSpec("@github/copilot", version, "@github/copilot-linux-x64", work);
      const tarball = pack(spec, join(work, "tarballs"));
      let found;
      for (const entry of tarEntries(gunzipSync(readFileSync(tarball)))) {
        const asset = entry.type === "0" ? findSeaAsset(entry.data, "copilot.tgz") : undefined;
        if (asset !== undefined && asset[0] === 0x1f && asset[1] === 0x8b) found = { entry, asset };
      }
      if (found === undefined) fail(`${spec}: no gzip SEA asset named copilot.tgz`);
      const bundled = join(work, "copilot-package");
      unpack(tarEntries(gunzipSync(found.asset)), bundled, {
        keep: (f) =>
          f === join("schemas", "api.schema.json") || (f.startsWith(`copilot-sdk${sep}`) && f.endsWith(".d.ts")),
      });
      return {
        inputs: {
          apiSchema: join(bundled, "schemas", "api.schema.json"),
          sdkTypes: join(bundled, "copilot-sdk", "types.d.ts"),
        },
        sources: [
          {
            package: spec,
            files: [`${found.entry.name.replace(/^package\//, "")} -> copilot.tgz -> schemas/api.schema.json`],
            provenance: "schema-derived",
            note: "the binary's bundled package (Node SEA asset)",
          },
          {
            package: spec,
            files: [`${found.entry.name.replace(/^package\//, "")} -> copilot.tgz -> copilot-sdk/types.d.ts`],
            provenance: "type-derived",
            note: "SDK callback hook types, not the command-hook wire shape",
          },
        ],
      };
    },
    extract: extractCopilot,
  },
  "opencode-v1": {
    async acquire(version, work) {
      const modules = install(`@opencode-ai/plugin@${version}`, join(work, "install"));
      requireVersion(modules, "@opencode-ai/plugin", version);
      return {
        inputs: { pluginTypes: join(modules, "@opencode-ai", "plugin", "dist", "index.d.ts") },
        sources: [
          {
            package: `@opencode-ai/plugin@${version}`,
            files: ["dist/index.d.ts"],
            provenance: "type-derived",
            note: `with @opencode-ai/sdk@${installedVersion(modules, "@opencode-ai/sdk")} for the Event union`,
          },
        ],
      };
    },
    extract: extractOpencodeV1,
  },
  "opencode-v2": {
    async acquire(version, work) {
      const modules = install(`@opencode/plugin@${version}`, join(work, "install"));
      requireVersion(modules, "@opencode/plugin", version);
      return {
        inputs: { promiseDir: join(modules, "@opencode", "plugin", "dist", "promise") },
        sources: [
          {
            package: `@opencode/plugin@${version}`,
            files: ["dist/promise/*.d.ts"],
            provenance: "type-derived",
            note: `with @opencode/client@${installedVersion(modules, "@opencode/client")} for event types`,
          },
        ],
      };
    },
    extract: extractOpencodeV2,
  },
  pi: {
    async acquire(version, work) {
      const modules = install(`@earendil-works/pi-coding-agent@${version}`, join(work, "install"));
      requireVersion(modules, "@earendil-works/pi-coding-agent", version);
      const dist = join(modules, "@earendil-works", "pi-coding-agent", "dist", "core");
      return {
        inputs: {
          extensionTypes: join(dist, "extensions", "types.d.ts"),
          toolTypes: join(dist, "tools", "index.d.ts"),
        },
        sources: [
          {
            package: `@earendil-works/pi-coding-agent@${version}`,
            files: ["dist/core/extensions/types.d.ts", "dist/core/tools/index.d.ts"],
            provenance: "type-derived",
          },
        ],
      };
    },
    extract: extractPi,
  },
};

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export function parseArgs(argv) {
  const opts = { lane: undefined, version: undefined, out: undefined, compare: undefined, diffOut: undefined };
  const flags = {
    "--version": "version",
    "--out": "out",
    "--compare": "compare",
    "--diff-out": "diffOut",
    "--work": "work",
  };
  for (let i = 0; i < argv.length; i += 1) {
    if (Object.hasOwn(flags, argv[i])) {
      opts[flags[argv[i]]] = argv[i + 1];
      i += 1;
    } else if (opts.lane === undefined) opts.lane = argv[i];
    else return undefined;
  }
  return opts;
}

/** Compare a fresh snapshot with a committed one: { code, diff }. */
export function compareSnapshots(committed, snapshot) {
  const entries = diffSurface(committed.surface, snapshot.surface);
  const diff = formatDiff(entries, { lane: snapshot.lane, version: snapshot.version, baseline: committed.version });
  return { code: entries.length === 0 ? EXIT.unchanged : EXIT.changed, diff, entries };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const lane = opts?.lane === undefined ? undefined : harnessLaneId(opts.lane);
  if (opts === undefined || !Object.hasOwn(surfaceLanes, lane ?? "") || !VERSION.test(opts.version ?? "")) {
    process.stderr.write(
      `usage: node ${process.argv[1]} <${Object.keys(harnessLanes).join("|")}> --version <semver> [--out <file>] [--compare <committed.json>] [--diff-out <file>] [--work <dir>]\n`,
    );
    process.exit(EXIT.usage);
  }
  const work = opts.work ?? mkdtempSync(join(tmpdir(), "hkn-surface-"));
  let snapshot;
  let committed;
  let failure;
  try {
    mkdirSync(work, { recursive: true });
    const { inputs, sources } = await surfaceLanes[lane].acquire(opts.version, work);
    snapshot = { lane, version: opts.version, sources, surface: surfaceLanes[lane].extract(inputs) };
    if (opts.compare) committed = JSON.parse(readFileSync(opts.compare, "utf8"));
  } catch (error) {
    failure = error;
  } finally {
    if (opts.work === undefined) rmSync(work, { recursive: true, force: true });
  }
  if (failure !== undefined) {
    process.stderr.write(`surface extraction failed for ${lane} ${opts.version}: ${failure?.stack ?? failure}\n`);
    if (opts.diffOut) {
      const reason = String(failure?.message ?? failure).split("\n")[0];
      writeFileSync(opts.diffOut, `Surface extraction failed for \`${lane} ${opts.version}\`:\n\n    ${reason}\n`);
    }
    process.exit(EXIT.failure);
  }
  const text = stableStringify(snapshot);
  if (opts.out) writeFileSync(opts.out, text);
  else if (!opts.compare) process.stdout.write(text);
  if (!opts.compare) process.exit(EXIT.unchanged);
  const { code, diff } = compareSnapshots(committed, snapshot);
  if (opts.diffOut) writeFileSync(opts.diffOut, diff);
  process.stdout.write(diff);
  process.exit(code);
}

if (isMainModule(import.meta.url, process.argv[1])) {
  await main();
}
