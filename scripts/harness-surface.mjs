// Hook-surface snapshots for the harness-watch surface lane.
//
//   node scripts/harness-surface.mjs <lane> --version <v> [--out <file>]
//     [--compare <committed.json>] [--diff-out <file>] [--entries-out <file>]
//     [--verdict-out <file>] [--work <dir>]
//   node scripts/harness-surface.mjs --matrix [<lane>] [--version <v>]
//
// --matrix prints the lanes to check as a GitHub Actions matrix: those whose
// npm `latest` is newer than their committed snapshot (planSurfaceCheck).
// --verdict-out writes the small verdict report-surface reads, fingerprint
// and a bounded plain-data preview included (verdictOf); --entries-out
// writes the complete diff as JSON, for
// inspection only; --diff-out writes the size-bounded Markdown rendering.
// --work names a parent directory: every run unpacks into a fresh private
// child of it.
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
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import semver from "semver";

import { harnessLaneId, harnessLanes } from "./harness-lanes.mjs";
import {
  CODEX_SCHEMA_TITLE,
  collect,
  createTypeReader,
  describeJsonSchema,
  diffSurface,
  findSeaAsset,
  fingerprintOf,
  formatDiff,
  isGzip,
  LIMITS,
  previewOf,
  readTarGzip,
  SchemaScanner,
  stableStringify,
  TYPESCRIPT_VERSION,
  withoutFields,
} from "./harness-surface-lib.mjs";
import { renderFailure } from "./harness-surface-render.mjs";
import { isMainModule } from "./is-main-module.mjs";

export const EXIT = { unchanged: 0, usage: 2, changed: 4, failure: 6 };

/** A failure reason in a verdict is one line of at most this many characters. */
export const MAX_REASON_CHARS = 500;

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
export function extractClaude({ sdkTypes, toolTypes }, { onReader } = {}) {
  const reader = createTypeReader([sdkTypes, toolTypes]);
  onReader?.(reader);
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
 * model-request input it does not embed). Those are recorded under
 * `sourceOnly`. A schema both have is compared as a descriptor, so prose
 * (descriptions, defaults) never counts; where the descriptors disagree, the
 * tag's descriptor is recorded under `sourceDiffers` by title, so a further
 * change to it is a change to the surface.
 */
export function extractCodex({ schemas, sourceSchemas }) {
  const events = byEvent(schemas);
  if (!Object.values(events).some((entry) => entry.input !== null)) fail("no *.command.input schema found");
  const surface = { events };
  if (sourceSchemas !== undefined) {
    const titles = [...sourceSchemas.keys()].sort();
    if (titles.length === 0) fail("the release tag's generated schema directory is empty");
    surface.sourceOnly = byEvent(new Map(titles.filter((t) => !schemas.has(t)).map((t) => [t, sourceSchemas.get(t)])));
    const differs = new Map();
    for (const title of titles.filter((t) => schemas.has(t))) {
      const source = describeJsonSchema(sourceSchemas.get(title));
      if (stableStringify(source) !== stableStringify(describeJsonSchema(schemas.get(title))))
        differs.set(title, source);
    }
    surface.sourceDiffers = sortedKeys(differs);
  }
  return surface;
}

/**
 * Copilot CLI: the JSON Schema and SDK declarations inside the binary's
 * bundled package. `HookType` is the event-name enum (its description says
 * discovery emits the file-configurable subset); `SessionHooks` are the SDK
 * callback handlers, whose payload types are not the command-hook wire shape.
 */
export function extractCopilot({ apiSchema, sdkTypes }, { onReader } = {}) {
  const schema = JSON.parse(readFileSync(apiSchema, "utf8"));
  const hookTypes = schema?.definitions?.HookType?.enum;
  if (!Array.isArray(hookTypes) || hookTypes.length === 0) fail("api.schema.json: definitions.HookType.enum missing");
  const reader = createTypeReader([sdkTypes]);
  onReader?.(reader);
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
export function extractOpencodeV1({ pluginTypes }, { onReader } = {}) {
  const reader = createTypeReader([pluginTypes]);
  onReader?.(reader);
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
export function extractOpencodeV2({ promiseDir }, { onReader } = {}) {
  const files = readdirSync(promiseDir)
    .filter((name) => name.endsWith(".d.ts"))
    .sort()
    .map((name) => join(promiseDir, name));
  const reader = createTypeReader(files);
  onReader?.(reader);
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
export function extractPi({ extensionTypes, toolTypes }, { onReader } = {}) {
  const reader = createTypeReader([extensionTypes, toolTypes]);
  onReader?.(reader);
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

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * Run a network action, retrying a transient failure: three attempts, 5 s
 * and then 20 s apart. Only fetches go through here; a malformed archive or
 * a missing declaration fails at once.
 */
export function withRetries(
  action,
  {
    what = "fetch",
    attempts = 3,
    delaysMs = [5_000, 20_000],
    sleep = sleepSync,
    log = (m) => process.stderr.write(m),
  } = {},
) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return action();
    } catch (error) {
      if (attempt >= attempts) throw error;
      log(
        `${what} failed (attempt ${attempt} of ${attempts}); retrying: ${String(error?.message ?? error).split("\n")[0]}\n`,
      );
      sleep(delaysMs[Math.min(attempt - 1, delaysMs.length - 1)]);
    }
  }
}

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

const fetchNpm = (args, cwd) => withRetries(() => npm(args, cwd), { what: `npm ${args.slice(0, 2).join(" ")}` });

const npmView = (spec, field, cwd) => {
  const out = fetchNpm(["view", spec, field, "--json"], cwd).trim();
  return out === "" ? undefined : JSON.parse(out);
};

/** `npm pack`'s report must name exactly the package and version asked for. */
export function checkPacked(result, name, version) {
  const filename = result?.filename;
  if (
    result?.name !== name ||
    result?.version !== version ||
    typeof filename !== "string" ||
    basename(filename) !== filename
  ) {
    fail(
      `npm pack ${name}@${version} returned ${JSON.stringify({ name: result?.name, version: result?.version, filename })}`,
    );
  }
}

/** Fetch exactly `name@version` from the registry with `npm pack`, which checks its integrity. */
function pack(name, version, dir, metrics) {
  mkdirSync(dir, { recursive: true });
  const [result] = JSON.parse(fetchNpm(["pack", `${name}@${version}`, "--json", "--ignore-scripts"], dir));
  checkPacked(result, name, version);
  const file = join(dir, result.filename);
  metrics.fetchedBytes += statSync(file).size;
  return file;
}

/**
 * The linux-x64 platform package a launcher names in optionalDependencies,
 * accepted only as the exact registry coordinate each launcher has used:
 * Codex aliases its own name, Copilot names the build's own version. A
 * range, a tag, a URL, a git or a file source fails.
 */
export const PLATFORM_PACKAGES = {
  codex: {
    launcher: "@openai/codex",
    key: "@openai/codex-linux-x64",
    coordinate: (v) => ({ spec: `npm:@openai/codex@${v}-linux-x64`, name: "@openai/codex", version: `${v}-linux-x64` }),
  },
  copilot: {
    launcher: "@github/copilot",
    key: "@github/copilot-linux-x64",
    coordinate: (v) => ({ spec: v, name: "@github/copilot-linux-x64", version: v }),
  },
};

export function platformPackage(lane, version, optionalDependencies) {
  const platform = PLATFORM_PACKAGES[lane];
  const expected = platform.coordinate(version);
  const actual = optionalDependencies?.[platform.key];
  if (actual !== expected.spec) {
    fail(
      `${platform.launcher}@${version} names ${platform.key} ${JSON.stringify(actual)}, expected ${JSON.stringify(expected.spec)}`,
    );
  }
  return { name: expected.name, version: expected.version };
}

/**
 * Every package a lockfile resolves must be an integrity-checked tarball
 * from the configured registry, and the requested package must resolve to
 * exactly the requested version. A link, a git, file or URL source, or a
 * tarball from another host fails before anything is installed. Returns
 * the resolved versions by lockfile path.
 */
export function checkRegistryLock(lock, { registry, name, version }) {
  let base;
  try {
    base = new URL(registry.endsWith("/") ? registry : `${registry}/`);
  } catch {
    fail(`registry ${JSON.stringify(registry)} is not a URL`);
  }
  if (base.protocol !== "https:") fail(`registry ${base.href} is not https`);
  const packages = lock?.packages;
  if (packages === null || typeof packages !== "object") fail("the lockfile has no packages map");
  const resolved = {};
  for (const [path, entry] of Object.entries(packages)) {
    if (path === "") continue;
    if (entry?.link) fail(`${path} is a link, not a registry package`);
    // A bundled dependency ships inside its parent's registry tarball.
    if (entry?.inBundle) continue;
    let url;
    try {
      url = new URL(entry?.resolved);
    } catch {
      fail(`${path} resolves to ${JSON.stringify(entry?.resolved)}, not a registry tarball`);
    }
    if (
      url.origin !== base.origin ||
      !url.pathname.startsWith(base.pathname) ||
      !url.pathname.endsWith(".tgz") ||
      url.search
    ) {
      fail(`${path} resolves to ${url.href}, not a ${base.href} tarball`);
    }
    if (typeof entry.integrity !== "string" || !entry.integrity.startsWith("sha512-"))
      fail(`${path} has no sha512 integrity`);
    if (typeof entry.version !== "string" || !VERSION.test(entry.version)) fail(`${path} has no exact version`);
    resolved[path] = entry.version;
  }
  if (packages[`node_modules/${name}`]?.version !== version) {
    fail(`${name} resolves to ${JSON.stringify(packages[`node_modules/${name}`]?.version)}, expected ${version}`);
  }
  return resolved;
}

function dirSize(path) {
  let size = 0;
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    const child = join(path, entry.name);
    if (entry.isDirectory()) size += dirSize(child);
    else if (entry.isFile()) size += lstatSync(child).size;
  }
  return size;
}

/**
 * Install exactly `name@version` and its dependencies (for their types):
 * resolve a lockfile first, check it with checkRegistryLock, then `npm ci`
 * from it. No lifecycle script runs and no optional binary is fetched.
 */
function install(name, version, dir, metrics) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), `${JSON.stringify({ private: true, dependencies: { [name]: version } })}\n`);
  const common = ["--ignore-scripts", "--omit=optional", "--no-audit", "--no-fund"];
  fetchNpm(["install", "--package-lock-only", ...common], dir);
  const registry = npm(["config", "get", "registry"], dir).trim();
  checkRegistryLock(JSON.parse(readFileSync(join(dir, "package-lock.json"), "utf8")), { registry, name, version });
  fetchNpm(["ci", ...common], dir);
  const modules = join(dir, "node_modules");
  metrics.fetchedBytes += dirSize(modules);
  return modules;
}

/** A tar path as POSIX segments that stay under the root, or undefined. */
export function safeRelative(path) {
  if (path.includes("\\") || path.startsWith("/") || /^[A-Za-z]:/.test(path)) return undefined;
  const parts = path.split("/").filter((part) => part !== "" && part !== ".");
  if (parts.length === 0 || parts.includes("..")) return undefined;
  return parts.join("/");
}

/**
 * readTarGzip's onEntry for files to keep: regular `package/` entries that
 * `keep` accepts are written under `root`, a directory this run created
 * empty, so no existing link can be followed. Each file is limited to
 * LIMITS.keptFileBytes, and a second entry with the same name fails (`wx`)
 * rather than overwriting the first.
 */
export function keepFiles(root, keep) {
  const kept = [];
  const onEntry = ({ name, type }) => {
    if (type !== "0" || !name.startsWith("package/")) return undefined;
    const relative = safeRelative(name.slice("package/".length));
    if (relative === undefined || !keep(relative)) return undefined;
    const sink = collect(LIMITS.keptFileBytes);
    return {
      write: (chunk) => sink.write(chunk),
      end: () => {
        const target = join(root, ...relative.split("/"));
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, sink.data, { flag: "wx" });
        kept.push(relative);
      },
    };
  };
  return { kept, onEntry };
}

/**
 * A fresh, private child of `work` (mode 0700 on POSIX) for one run's
 * downloads and unpacked files: a reused --work cannot hold a link this run
 * would follow, because nothing is ever written to a path it did not create.
 */
export function freshRunDir(work) {
  mkdirSync(work, { recursive: true });
  return mkdtempSync(join(work, "run-"));
}

const installedVersion = (modules, name) =>
  JSON.parse(readFileSync(join(modules, ...name.split("/"), "package.json"), "utf8")).version;

/**
 * One directory of a repository at a tag, by a shallow, blob-less, sparse
 * fetch: no API rate limit, no token, and only that directory's blobs.
 */
function gitSparse(url, tag, path, dir, metrics) {
  mkdirSync(dir, { recursive: true });
  const git = (args) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git(["init", "--quiet"]);
  git(["remote", "add", "origin", url]);
  git(["sparse-checkout", "set", "--no-cone", `/${path}/`]);
  withRetries(() => git(["fetch", "--quiet", "--depth", "1", "--filter=blob:none", "origin", `refs/tags/${tag}`]), {
    what: `git fetch ${tag}`,
  });
  withRetries(() => git(["-c", "advice.detachedHead=false", "checkout", "--quiet", "FETCH_HEAD"]), {
    what: `git checkout ${tag}`,
  });
  metrics.fetchedBytes += dirSize(join(dir, ".git"));
  return join(dir, ...path.split("/"));
}

const DAY = 24 * 60 * 60 * 1000;

/**
 * The Agent SDK release whose package.json names `version` as its
 * `claudeCodeVersion`. Patch-aligned releases are tried first (0.3.337 for
 * 2.1.337: the scheme so far), newest first, at most three. Then, because
 * an SDK can be published later or break the scheme, at most `fallback`
 * other releases published from two days before to thirty days after the
 * CLI build, nearest first. Undefined when none matches; nothing is guessed.
 */
export function findClaudeSdk({ version, versions, lookup, times, fallback = 12 }) {
  const patch = version.split(/[.+-]/)[2];
  const stable = versions.filter((candidate) => VERSION.test(candidate) && !/[-+]/.test(candidate));
  const tried = new Set();
  for (const candidate of stable
    .filter((c) => c.split(".")[2] === patch)
    .reverse()
    .slice(0, 3)) {
    tried.add(candidate);
    if (lookup(candidate) === version) return candidate;
  }
  const { cli, sdk } = times();
  const at = Date.parse(cli);
  if (!Number.isFinite(at)) return undefined;
  const nearby = stable
    .filter((candidate) => !tried.has(candidate) && Number.isFinite(Date.parse(sdk?.[candidate])))
    .map((candidate) => ({ candidate, distance: Date.parse(sdk[candidate]) - at }))
    .filter(({ distance }) => distance >= -2 * DAY && distance <= 30 * DAY)
    .sort((a, b) => Math.abs(a.distance) - Math.abs(b.distance) || (a.candidate < b.candidate ? -1 : 1))
    .slice(0, fallback);
  return nearby.find(({ candidate }) => lookup(candidate) === version)?.candidate;
}

export const surfaceLanes = {
  claude: {
    async acquire(version, run, metrics) {
      const sdkPackage = "@anthropic-ai/claude-agent-sdk";
      const sdkVersion = findClaudeSdk({
        version,
        versions: [npmView(sdkPackage, "versions", run) ?? []].flat(),
        lookup: (candidate) => npmView(`${sdkPackage}@${candidate}`, "claudeCodeVersion", run),
        times: () => ({
          cli: npmView("@anthropic-ai/claude-code", "time", run)?.[version],
          sdk: npmView(sdkPackage, "time", run),
        }),
      });
      if (sdkVersion === undefined) fail(`no ${sdkPackage} release names claudeCodeVersion ${version}`);
      const sdkDir = join(run, "claude-agent-sdk");
      const cliDir = join(run, "claude-code");
      const sdk = keepFiles(sdkDir, (file) => file.endsWith(".d.ts"));
      await readTarGzip(pack(sdkPackage, sdkVersion, join(run, "tarballs"), metrics), sdk.onEntry);
      const cli = keepFiles(cliDir, (file) => file === "sdk-tools.d.ts");
      await readTarGzip(pack("@anthropic-ai/claude-code", version, join(run, "tarballs"), metrics), cli.onEntry);
      if (!sdk.kept.includes("sdk.d.ts") || !cli.kept.includes("sdk-tools.d.ts"))
        fail("sdk.d.ts or sdk-tools.d.ts is missing");
      return {
        inputs: { sdkTypes: join(sdkDir, "sdk.d.ts"), toolTypes: join(cliDir, "sdk-tools.d.ts") },
        sources: [
          {
            package: `${sdkPackage}@${sdkVersion}`,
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
    async acquire(version, run, metrics) {
      const platform = platformPackage(
        "codex",
        version,
        npmView(`@openai/codex@${version}`, "optionalDependencies", run),
      );
      const binaries = [];
      await readTarGzip(pack(platform.name, platform.version, join(run, "tarballs"), metrics), ({ name, type }) => {
        if (type !== "0" || !/^package\/vendor\/[^/]+\/bin\/codex$/.test(name)) return undefined;
        const scanner = new SchemaScanner();
        binaries.push({ name, scanner });
        return scanner;
      });
      if (binaries.length !== 1)
        fail(`${platform.name}@${platform.version}: expected one bin/codex, found ${binaries.length}`);
      const tag = `rust-v${version}`;
      const generated = gitSparse(CODEX_REPO, tag, CODEX_SCHEMA_DIR, join(run, "codex-source"), metrics);
      const sourceSchemas = new Map();
      for (const name of readdirSync(generated).filter((file) => file.endsWith(".schema.json"))) {
        const schema = JSON.parse(readFileSync(join(generated, name), "utf8"));
        if (CODEX_SCHEMA_TITLE.test(schema.title ?? "")) sourceSchemas.set(schema.title, schema);
      }
      return {
        inputs: { schemas: binaries[0].scanner.found, sourceSchemas },
        sources: [
          {
            package: `${platform.name}@${platform.version}`,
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
    async acquire(version, run, metrics) {
      const platform = platformPackage(
        "copilot",
        version,
        npmView(`@github/copilot@${version}`, "optionalDependencies", run),
      );
      const binaries = [];
      await readTarGzip(pack(platform.name, platform.version, join(run, "tarballs"), metrics), ({ name, type }) => {
        if (type !== "0" || name !== "package/copilot") return undefined;
        const sink = collect(LIMITS.entryBytes);
        binaries.push(sink);
        return sink;
      });
      if (binaries.length !== 1)
        fail(`${platform.name}@${platform.version}: expected one package/copilot, found ${binaries.length}`);
      const asset = findSeaAsset(binaries[0].data, "copilot.tgz", { accept: isGzip });
      if (asset === undefined) fail(`${platform.name}@${platform.version}: no gzip SEA asset named copilot.tgz`);
      const bundled = join(run, "copilot-package");
      const files = keepFiles(
        bundled,
        (file) => file === "schemas/api.schema.json" || (file.startsWith("copilot-sdk/") && file.endsWith(".d.ts")),
      );
      await readTarGzip(asset, files.onEntry);
      for (const required of ["schemas/api.schema.json", "copilot-sdk/types.d.ts"]) {
        if (!files.kept.includes(required)) fail(`copilot.tgz has no ${required}`);
      }
      const binary = "copilot";
      return {
        inputs: {
          apiSchema: join(bundled, "schemas", "api.schema.json"),
          sdkTypes: join(bundled, "copilot-sdk", "types.d.ts"),
        },
        sources: [
          {
            package: `${platform.name}@${platform.version}`,
            files: [`${binary} -> copilot.tgz -> schemas/api.schema.json`],
            provenance: "schema-derived",
            note: "the binary's bundled package (Node SEA asset)",
          },
          {
            package: `${platform.name}@${platform.version}`,
            files: [`${binary} -> copilot.tgz -> copilot-sdk/types.d.ts`],
            provenance: "type-derived",
            note: "SDK callback hook types, not the command-hook wire shape",
          },
        ],
      };
    },
    extract: extractCopilot,
  },
  "opencode-v1": {
    async acquire(version, run, metrics) {
      const modules = install("@opencode-ai/plugin", version, join(run, "install"), metrics);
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
    async acquire(version, run, metrics) {
      const modules = install("@opencode/plugin", version, join(run, "install"), metrics);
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
    async acquire(version, run, metrics) {
      const modules = install("@earendil-works/pi-coding-agent", version, join(run, "install"), metrics);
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
// Which lanes to check
// ---------------------------------------------------------------------------

/** The committed snapshot's version, or undefined when a lane has none yet. */
export function committedVersion(lane) {
  try {
    return JSON.parse(readFileSync(snapshotPath(lane), "utf8")).version;
  } catch {
    return undefined;
  }
}

/**
 * Whether the surface lane checks a lane, decided against the COMMITTED
 * SNAPSHOT, not the playback baseline: a version playback has already
 * recorded stays eligible until a human refreshes the snapshot, so a failed
 * or skipped surface check is retried on the next run. A pinned dispatch,
 * and a lane without a snapshot, are always checked.
 */
export function planSurfaceCheck({ lane, latest, snapshotVersion, pinned = false }) {
  if (typeof latest !== "string" || !VERSION.test(latest)) fail(`${lane}: ${JSON.stringify(latest)} is not a version`);
  const include = pinned || snapshotVersion === undefined || semver.gt(latest, snapshotVersion);
  return include ? { harness: lane, latest, snapshotVersion: snapshotVersion ?? "" } : undefined;
}

function planMatrix(opts) {
  const lanes = opts.lane === undefined ? Object.keys(harnessLanes) : [harnessLaneId(opts.lane)];
  const include = [];
  for (const lane of lanes) {
    const latest = opts.version ?? npmView(harnessLanes[lane].pkg, "dist-tags.latest");
    const entry = planSurfaceCheck({
      lane,
      latest,
      snapshotVersion: committedVersion(lane),
      pinned: opts.version !== undefined,
    });
    if (entry) include.push(entry);
  }
  return { include };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export function parseArgs(argv) {
  const opts = { lane: undefined, version: undefined, matrix: false };
  const flags = {
    "--version": "version",
    "--out": "out",
    "--compare": "compare",
    "--diff-out": "diffOut",
    "--entries-out": "entriesOut",
    "--verdict-out": "verdictOut",
    "--work": "work",
  };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--matrix") opts.matrix = true;
    else if (Object.hasOwn(flags, argv[i])) {
      opts[flags[argv[i]]] = argv[i + 1];
      i += 1;
    } else if (opts.lane === undefined) opts.lane = argv[i];
    else return undefined;
  }
  return opts;
}

/** Compare a fresh snapshot with a committed one: { code, diff, entries, fingerprint }. */
export function compareSnapshots(committed, snapshot) {
  const entries = diffSurface(committed.surface, snapshot.surface);
  const diff = formatDiff(entries, { lane: snapshot.lane, version: snapshot.version, baseline: committed.version });
  return {
    code: entries.length === 0 ? EXIT.unchanged : EXIT.changed,
    diff,
    entries,
    fingerprint: fingerprintOf(entries),
  };
}

/** A failure's message, as one bounded line. */
export const failureReason = (failure) =>
  [...String(failure?.message ?? failure).split("\n")[0]].slice(0, MAX_REASON_CHARS).join("");

/**
 * The small verdict file report-surface reads (--verdict-out): the lane and
 * version it is for, the exit code, the verdict, and for a comparison the
 * baseline, the number of entries and their fingerprint. The complete
 * entries (--entries-out) are for inspection only, whatever their size.
 */
export function verdictOf({ lane, version, compared, baseline, failure }) {
  if (failure !== undefined) {
    return {
      harness: lane,
      latest: version,
      exitCode: String(EXIT.failure),
      verdict: "extraction-failure",
      reason: failureReason(failure),
    };
  }
  return {
    harness: lane,
    latest: version,
    exitCode: String(compared.code),
    verdict: compared.code === EXIT.changed ? "changed" : "unchanged",
    baseline,
    entryCount: compared.entries.length,
    fingerprint: compared.fingerprint,
    // The first findings as plain data, bounded: the issue writer renders
    // these itself and posts no Markdown from the artifact.
    preview: previewOf(compared.entries),
  };
}

const USAGE =
  `usage: node scripts/harness-surface.mjs <${Object.keys(harnessLanes).join("|")}> --version <semver> [--out <file>]` +
  " [--compare <committed.json>] [--diff-out <file>] [--entries-out <file>] [--verdict-out <file>] [--work <dir>]\n" +
  "       node scripts/harness-surface.mjs --matrix [<lane>] [--version <semver>]\n";

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const lane = opts?.lane === undefined ? undefined : harnessLaneId(opts.lane);
  const knownLane = lane !== undefined && Object.hasOwn(surfaceLanes, lane);
  const validVersion = VERSION.test(opts?.version ?? "");
  if (opts?.matrix) {
    if ((lane !== undefined && !knownLane) || (opts.version !== undefined && !validVersion)) {
      process.stderr.write(USAGE);
      process.exit(EXIT.usage);
    }
    process.stdout.write(`${JSON.stringify(planMatrix({ ...opts, lane }))}\n`);
    process.exit(EXIT.unchanged);
  }
  if (opts === undefined || !knownLane || !validVersion) {
    process.stderr.write(USAGE);
    process.exit(EXIT.usage);
  }
  const started = Date.now();
  const metrics = { fetchedBytes: 0 };
  const work = opts.work ?? mkdtempSync(join(tmpdir(), "hkn-surface-"));
  let snapshot;
  let committed;
  let failure;
  try {
    const run = freshRunDir(work);
    const { inputs, sources } = await surfaceLanes[lane].acquire(opts.version, run, metrics);
    const readers = [];
    const surface = surfaceLanes[lane].extract(inputs, { onReader: (reader) => readers.push(reader) });
    const declarationPackages = Object.assign({}, ...readers.map((reader) => reader.declarationPackages()));
    snapshot = {
      lane,
      version: opts.version,
      sources,
      toolchain: { typescript: readers.length > 0 ? TYPESCRIPT_VERSION : null, declarationPackages },
      surface,
    };
    if (opts.compare) committed = JSON.parse(readFileSync(opts.compare, "utf8"));
  } catch (error) {
    failure = error;
  } finally {
    if (opts.work === undefined) rmSync(work, { recursive: true, force: true });
  }
  process.stderr.write(`surface metrics: fetched ${metrics.fetchedBytes} bytes in ${Date.now() - started} ms\n`);
  if (failure !== undefined) {
    process.stderr.write(`surface extraction failed for ${lane} ${opts.version}: ${failure?.stack ?? failure}\n`);
    const reason = failureReason(failure);
    if (opts.diffOut) writeFileSync(opts.diffOut, renderFailure({ lane, version: opts.version, reason }));
    if (opts.verdictOut)
      writeFileSync(opts.verdictOut, stableStringify(verdictOf({ lane, version: opts.version, failure })));
    process.exit(EXIT.failure);
  }
  const text = stableStringify(snapshot);
  if (opts.out) writeFileSync(opts.out, text);
  else if (!opts.compare) process.stdout.write(text);
  if (!opts.compare) process.exit(EXIT.unchanged);
  const compared = compareSnapshots(committed, snapshot);
  if (opts.diffOut) writeFileSync(opts.diffOut, compared.diff);
  if (opts.entriesOut) {
    writeFileSync(
      opts.entriesOut,
      stableStringify({
        lane,
        version: opts.version,
        baseline: committed.version,
        fingerprint: compared.fingerprint,
        entries: compared.entries,
      }),
    );
  }
  if (opts.verdictOut) {
    writeFileSync(
      opts.verdictOut,
      stableStringify(verdictOf({ lane, version: opts.version, compared, baseline: committed.version })),
    );
  }
  process.stdout.write(compared.diff);
  process.exit(compared.code);
}

if (isMainModule(import.meta.url, process.argv[1])) {
  await main();
}
