import { readFileSync } from "node:fs";
import { createRequire, isBuiltin } from "node:module";
import nodePath, { dirname, isAbsolute, type PlatformPath } from "node:path";
import { fileURLToPath } from "node:url";

import { build, type Metafile, type Plugin } from "esbuild";
import semver from "semver";

import {
  type AgentPluginLauncherServer,
  PLUGIN_DATA_PLACEHOLDER,
  PLUGIN_ROOT_PLACEHOLDER,
} from "@hooknostic/agent-plugin";

import { createRequireBanner, licenseNoticesPlugin } from "./bundle-support.mjs";
import type { Diagnostic } from "./diagnostics.js";
import { ownPnpApi, PNP_PATH } from "./sdk-resolution.js";

export const MCP_LAUNCHER_FILE = "mcp-launcher.mjs";
export const MCP_SERVERS_FILE = "mcp-servers.json";

/** One projected stdio server, carrying its portable placeholder text verbatim. */
export interface McpLauncherServer {
  name: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
}

/**
 * `${NAME}` or `${NAME:-default}` in a direct source's text: the two forms
 * Claude resolves in its own declarations, and the grammar the launcher
 * implements for every harness (`.capture/claude-project-mcp-environment`).
 */
const ENVIRONMENT_REFERENCE = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-[^}]*)?\}/g;

/** The two the launcher binds itself; a consumer must never be asked for them. */
const LAUNCHER_SUPPLIED = new Set(
  [PLUGIN_ROOT_PLACEHOLDER, PLUGIN_DATA_PLACEHOLDER].map((token) => token.slice(2, -1)),
);

/**
 * The environment variables a launcher must be handed to expand one server.
 *
 * Codex starts a stdio child with a fixed platform allowlist and nothing else,
 * so a variable reaches the launcher only by being named in `env_vars`
 * (`.capture/codex-project-mcp`). Scanning the declaration is what produces
 * that list: every `${NAME}` the launcher will expand, minus the two it binds
 * from its own location. A `${NAME:-default}` name is listed too, or a value
 * set in Codex's environment would never displace the default. Listing a name
 * Codex does not have still starts the server (`.capture/project-integration`).
 *
 * `cwd` starting with `./` is skipped because it is anchored on the plugin
 * root rather than expanded, matching the launcher's own treatment.
 */
export function launcherEnvironmentReferences(server: McpLauncherServer): string[] {
  const expanded = [
    ...(server.args ?? []),
    ...Object.values(server.env ?? {}),
    ...(server.cwd === undefined || server.cwd.startsWith("./") ? [] : [server.cwd]),
  ];
  const names = new Set<string>();
  for (const text of expanded) {
    for (const match of text.matchAll(ENVIRONMENT_REFERENCE)) {
      if (!LAUNCHER_SUPPLIED.has(match[1]!)) names.add(match[1]!);
    }
  }
  return [...names].sort();
}

/**
 * Characters toUpperCase() maps onto an ASCII letter that Windows keeps apart
 * from that letter, as captured by effect
 * (`.capture/claude-mcp-env-spelling/windows-folding.json`): the dotless ı (I)
 * and the long ſ (S). The same capture shows Windows keeping the Kelvin sign
 * and the dotted İ apart from K and i, but toUpperCase() keeps those apart too,
 * so Node never merges them.
 */
const NODE_MERGES_WINDOWS_KEEPS_APART = new Set(["ı", "ſ"]);

/**
 * Whether two names Node's spawn merges (equal under toUpperCase()) are
 * different variables to Windows, as captured: they differ in a character
 * Windows was observed to keep apart. Every other difference is either one
 * Windows was observed to fold (ASCII case, é with É) or one the capture does
 * not cover (ß with SS), and neither is claimed.
 */
function windowsKeepsApart(a: string, b: string): boolean {
  const fold = (name: string) =>
    Array.from(name, (character) =>
      NODE_MERGES_WINDOWS_KEEPS_APART.has(character) ? character : character.toUpperCase(),
    ).join("");
  return fold(a) !== fold(b);
}

/**
 * Declared `env` keys no generated launcher can deliver on Windows, each with
 * the name that displaces it.
 *
 * Node's spawn passes a child one of the spellings toUpperCase() merges, so
 * PLUGıN_ROOT (dotless ı) and PLUGIN_ROOT, two variables to Windows, reach a
 * child as one. Of each set Node merges, the launcher keeps the name it binds
 * last, and it binds PLUGIN_ROOT and PLUGIN_DATA after every declared key, as
 * Agent Plugins 1.0 requires (9.1). An earlier key that Windows keeps apart
 * from the kept one (`windowsKeepsApart`) never reaches the server. One that
 * Windows treats as the same variable is replaced, as the specification
 * requires, and is not reported. Elsewhere the spellings are distinct names
 * and all arrive.
 */
export function launcherUndeliverableEnvKeys(
  env: Readonly<Record<string, string>> | undefined,
): { key: string; displacedBy: string }[] {
  const declared = Object.keys(env ?? {});
  const kept = new Map<string, string>();
  for (const key of [...declared, ...LAUNCHER_SUPPLIED]) kept.set(key.toUpperCase(), key);
  return declared.flatMap((key) => {
    const displacedBy = kept.get(key.toUpperCase())!;
    return windowsKeepsApart(displacedBy, key) ? [{ key, displacedBy }] : [];
  });
}

/**
 * Where a direct MCP source is, for a diagnostic's location: resolved by the
 * build host's path rules, as the source itself is loaded and as its load
 * errors name it. So a UNC root survives on Windows, and a backslash stays an
 * ordinary character in a POSIX filename. `paths` is for tests.
 */
export function directMcpSourceLocation(
  configDir: string,
  configured: string,
  paths: Pick<PlatformPath, "resolve"> = nodePath,
): string {
  return paths.resolve(configDir, configured);
}

/** One JSON Pointer reference token (RFC 6901): `~` first, then `/`. */
function pointerToken(name: string): string {
  return name.replaceAll("~", "~0").replaceAll("/", "~1");
}

/**
 * HN105 for each declared env key a target's self-resolving launcher carries
 * but cannot deliver on Windows (`launcherUndeliverableEnvKeys`).
 *
 * `servers` is the list the generator wrote into that launcher's document
 * (`AgentPluginProjectionPlan.launcherServers`,
 * `ProjectIntegration.launcherServers`), handed back where it was generated.
 * Nothing is read back from projected files, which may hold authored files of
 * the same names. A target that generates no self-resolving launcher --
 * Copilot's package, which hands `mcp.json` to Copilot, or Claude's package,
 * whose client-expanded launcher Claude passes the declared env -- has no list
 * and reports nothing.
 */
export function launcherEnvironmentDiagnostics(
  target: string,
  servers: readonly AgentPluginLauncherServer[],
  /** The MCP document the servers were declared in, as the location names it. */
  source = "mcp.json",
): Diagnostic[] {
  return servers.flatMap((server) =>
    launcherUndeliverableEnvKeys(server.env).map(({ key, displacedBy }): Diagnostic => ({
      code: "HN105",
      severity: "warn",
      target,
      component: "agent-plugin.mcp.stdio",
      location: { file: `${source}#/mcpServers/${pointerToken(server.name)}` },
      message: `MCP server ${JSON.stringify(server.name)} declares env key ${JSON.stringify(key)}, which will not reach the server on Windows: target ${JSON.stringify(target)} starts it through Hooknostic's generated launcher, where Node's spawn merges the key with ${JSON.stringify(displacedBy)}, a variable Windows keeps apart from it, and passes ${JSON.stringify(displacedBy)}.`,
      remediation: `rename ${JSON.stringify(key)} so that toUpperCase() does not turn it into ${JSON.stringify(displacedBy.toUpperCase())}.`,
    })),
  );
}

/**
 * The generated servers document, read by the self-resolving front end.
 *
 * `servers` is an array rather than a map because the launcher selects by
 * position: the projector writes the array and emits its index, so there is one
 * enumeration and no second view to drift from it. A map would reintroduce that
 * drift -- `load.ts` filters invalid servers out of `mcp.json` before a
 * projector sees it, so positions in the source document and in the projection
 * do not agree, and a mismatch launches one server under another's declaration.
 */
export interface McpLauncherDocument {
  plugin: string;
  servers: McpLauncherServer[];
}

export type McpLauncherFrontEnd = "client-expanded" | "self-resolving";

export interface McpLauncherOptions {
  frontEnd: McpLauncherFrontEnd;
  /** Path from the launcher's own directory to the plugin root. Self-resolving only. */
  rootOffset?: string;
  dataOffset?: string;
  /** Names the data directory, so it survives a version-scoped reinstall. Self-resolving only. */
  pluginName?: string;
  /** Resolve project-source `${NAME}` references from the launch environment. */
  environmentReferences?: boolean;
}

/**
 * The oldest cross-spawn the launcher accepts, the one it was reviewed against
 * (docs/dependencies.md, "Reviewing a cross-spawn release"). 8.0.0 quotes a
 * batch file's arguments so that a shim forwarding `%*` passes them on intact,
 * refuses what cmd.exe cannot carry, and looks a command up without `which`.
 * A 7.x launcher behaves otherwise (it runs a batch path holding `^` or `%`,
 * and a missing command through cmd.exe), and 7.0.x splits or merges
 * arguments around a quote (CVE-2026-137198). Below it,
 * {@link bundleMcpLauncher} refuses to build a launcher at all.
 */
export const LAUNCHER_CROSS_SPAWN_FLOOR = "8.0.0";

/**
 * The first cross-spawn the launcher has not been reviewed against, refused
 * like one below the floor. Raise it only with a review of the launcher
 * against that release.
 */
export const LAUNCHER_CROSS_SPAWN_CEILING = "9.0.0";

/**
 * The cross-spawn releases the launcher accepts: 8.0.0 and every later 8.x,
 * an 8.x prerelease after 8.0.0 included, but no 8.0.0 prerelease and nothing
 * from 9.0.0 on, a 9.0.0 prerelease included.
 */
const LAUNCHER_CROSS_SPAWN_RANGE = `>=${LAUNCHER_CROSS_SPAWN_FLOOR} <${LAUNCHER_CROSS_SPAWN_CEILING}-0`;

/**
 * Spawn, Windows shim quoting, signal forwarding and exit propagation.
 *
 * Starting the server is cross-spawn's public `spawn`, whole: its lookup, its
 * batch-file detection, its quoting and its cmd.exe switches (`/d /q /e:on
 * /v:off /s /c`), from the cross-spawn the CLI's install resolves, at
 * {@link LAUNCHER_CROSS_SPAWN_FLOOR} or later and below
 * {@link LAUNCHER_CROSS_SPAWN_CEILING}. On Windows, what cross-spawn refuses
 * and what its lookup cannot read are reported in the launcher's own words,
 * with what to do, and the launcher exits 1 having started nothing:
 *
 * - an argument holding a line break, which cmd.exe cannot pass to a batch
 *   file intact;
 * - a command that cross-spawn refuses: one holding a double quote, `^` or `%`
 *   (or resolving to a file that does), a line break, or ending in a dot or
 *   whitespace. Its TypeError carries the code `ERR_INVALID_ARG_VALUE`;
 * - a command its lookup throws for while it stats a candidate file (the
 *   error's `syscall` is `stat`): on Windows 11, 8.0.0 throws `EACCES` for an
 *   App Execution Alias such as `python3` or `winget`, a reparse point in
 *   `WindowsApps` (cross-spawn pull request #217), and may for a file or PATH
 *   entry this user cannot read. A real program's path, such as a virtual environment's
 *   `Scripts\python.exe`, starts.
 *
 * Each is recognised by cross-spawn's reviewed wording or the lookup's
 * syscall, not by its code alone: Node throws `ERR_INVALID_ARG_VALUE` itself
 * for a value it refuses, such as one holding a NUL, and `EACCES` can come from
 * starting the program. Any other throw is not one of these and stays as it is. A command
 * cross-spawn cannot find is started without cmd.exe, so Node reports it as
 * ENOENT, which the launcher reports with exit 1.
 */
const LAUNCHER_CORE = `import { spawn } from "cross-spawn";
function refuse(message) {
  console.error("hooknostic mcp-launcher: " + message);
  process.exitCode = 1;
}
// What went wrong in cross-spawn's own words, without the stack.
function said(error) {
  return String(error && error.message !== undefined ? error.message : error).split("\\n")[0];
}
function explain(error, command, args) {
  const code = error && error.code;
  const message = said(error);
  // cross-spawn's own refusals, by their reviewed wording: Node throws the
  // same code for a value it refuses itself, such as one holding a NUL.
  if (code === "ERR_INVALID_ARG_VALUE" && /^Arguments cannot contain line breaks/.test(message)) {
    return "cmd.exe, which runs " + command + ", cannot pass an argument holding a line break; " +
      "give the server multi-line text another way, such as a file it reads";
  }
  if (code === "ERR_INVALID_ARG_VALUE" && /^The command\\b/.test(message)) {
    return "cross-spawn will not run the server's command " + JSON.stringify(command) + " on Windows: " + message +
      ". cmd.exe could not run it as written: declare the command as the plain path of the program, " +
      "with no quotes, ^ or % in it and no dot or space at its end";
  }
  // cross-spawn's lookup reads each candidate file with stat.
  if ((code === "EACCES" || code === "EPERM" || code === "UNKNOWN") && error.syscall === "stat") {
    return "could not look up the server's command " + JSON.stringify(command) + ": " + message +
      ". cross-spawn cannot read a Windows App Execution Alias, such as python3 or winget in WindowsApps " +
      "(cross-spawn pull request #217), nor a file or PATH entry this user may not read. Declare the command " +
      "as the path of the real program instead, such as a virtual environment's Scripts\\\\python.exe, " +
      "or check that this user may read the file the error names";
  }
  return undefined;
}
function run({ cwd, command, args, env }) {
  const options = env === undefined ? { cwd, stdio: "inherit" } : { cwd, stdio: "inherit", env };
  let child;
  try {
    child = spawn(command, args, options);
  } catch (error) {
    const explained = process.platform === "win32" ? explain(error, command, args) : undefined;
    if (explained !== undefined) return refuse(explained);
    throw error;
  }
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => child.kill(signal));
  }
  child.on("error", (error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
  child.on("exit", (code, signal) => {
    if (signal) {
      process.removeAllListeners(signal);
      process.kill(process.pid, signal);
    } else process.exitCode = code ?? 1;
  });
}
`;

/**
 * Claude expands both variables and binds them itself, so the front end only
 * has to supply the working directory Claude documents and ignores.
 */
const CLIENT_EXPANDED_FRONT_END = `const [cwd, command, ...args] = process.argv.slice(2);
run({ cwd, command, args });
`;

/**
 * Codex and OpenCode implement none of the placeholder contract, so this front
 * end implements it for them: it resolves the plugin root from its own
 * location, supplies a data directory, and expands before spawning.
 */
function selfResolvingFrontEnd(
  rootOffset: string,
  pluginName: string,
  dataOffset?: string,
  environmentReferences = false,
): string {
  return `import { mkdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT_TOKEN = ${JSON.stringify(PLUGIN_ROOT_PLACEHOLDER)};
const DATA_TOKEN = ${JSON.stringify(PLUGIN_DATA_PLACEHOLDER)};
const ROOT_OFFSET = ${JSON.stringify(rootOffset)};
const PLUGIN_NAME = ${JSON.stringify(pluginName)};
const DOCUMENT = ${JSON.stringify(MCP_SERVERS_FILE)};
const ENVIRONMENT_REFERENCES = ${JSON.stringify(environmentReferences)};

const here = dirname(fileURLToPath(import.meta.url));
const pluginRoot = resolve(here, ROOT_OFFSET);

function fail(message) {
  console.error("hooknostic mcp-launcher: " + message);
  process.exit(1);
}

// realpath so a symlinked or differently-cased install path still compares
// equal; a path that does not resolve falls back to lexical normalization.
function canonical(value) {
  try {
    return realpathSync.native(value);
  } catch {
    return resolve(value);
  }
}

// Defer to a client that already implements the contract. Its directory is
// genuinely client-managed and survives updates, so re-deriving our own would
// point the server elsewhere and strand what it had written. The root must
// match: an unrelated PLUGIN_ROOT in the ambient environment is not this
// plugin's, and at most one installed plugin can resolve to this root.
function inheritedPluginData() {
  const root = process.env.PLUGIN_ROOT;
  const data = process.env.PLUGIN_DATA;
  if (!root || !data || !isAbsolute(data)) return undefined;
  return canonical(root) === canonical(pluginRoot) ? data : undefined;
}

const inherited = inheritedPluginData();
const pluginData = ${dataOffset === undefined ? 'inherited ?? join(homedir(), ".hooknostic", "plugin-data", PLUGIN_NAME)' : `resolve(here, ${JSON.stringify(dataOffset)})`};
if (${dataOffset === undefined ? "inherited === undefined" : "true"}) {
  try {
    mkdirSync(pluginData, { recursive: true });
  } catch (error) {
    fail("could not create the plugin data directory " + pluginData + ": " + error.message);
  }
}

const documentPath = join(here, DOCUMENT);
let document;
try {
  document = JSON.parse(readFileSync(documentPath, "utf8"));
} catch (error) {
  fail("could not read " + documentPath + ": " + error.message);
}
if (document === null || typeof document !== "object" || !Array.isArray(document.servers)) {
  fail(documentPath + " declares no servers array");
}
const index = Number(process.argv[2]);
const entry = Number.isInteger(index) ? document.servers[index] : undefined;
if (entry === null || typeof entry !== "object") {
  fail("no server at index " + JSON.stringify(process.argv[2]) + " in " + documentPath);
}
if (typeof entry.command !== "string") {
  fail("server at index " + index + " in " + documentPath + " declares no command");
}

// Claude's rules, as captured: a defined variable wins even when empty, and
// only an undefined one takes the default. With no default it is refused
// here, where Claude would pass the text on literally (ADR-0015).
function expand(value) {
  const paths = value.split(ROOT_TOKEN).join(pluginRoot).split(DATA_TOKEN).join(pluginData);
  if (!ENVIRONMENT_REFERENCES) return paths;
  return paths.replace(/\\$\\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\\}/g, (reference, name, fallback) => {
    const resolved = process.env[name];
    if (resolved !== undefined) return resolved;
    if (fallback !== undefined) return fallback;
    fail("environment variable " + name + " is required by " + reference);
  });
}

const cwd =
  entry.cwd === undefined || entry.cwd === "."
    ? pluginRoot
    : entry.cwd.startsWith("./")
      ? resolve(pluginRoot, entry.cwd)
      : resolve(expand(entry.cwd));
// The specification excludes \`command\` from expansion and resolves a
// plugin-relative one against the plugin ROOT -- not against cwd, which may be
// a subdirectory.
const command = entry.command.startsWith("./") ? resolve(pluginRoot, entry.command) : entry.command;
const args = (entry.args ?? []).map(expand);
// Values only: expansion "does not apply to env keys".
// Null-prototype: a declared key named __proto__ survives JSON.parse as an
// own property, but assigning it into an ordinary object reaches the
// inherited setter, and the variable would vanish from the spawned server.
const env = Object.assign(Object.create(null), process.env);
// Windows names are case-insensitive, and Node's spawn (24.x) keeps one of the
// spellings toUpperCase() merges, the first in sort order: a host's API_TOKEN
// beat a declared Api_Token. So on Windows every spelling Node would merge goes
// before a write, and the value written last is the one the server reads, and
// the one cross-spawn's command lookup reads for PATH and PATHEXT. The declared
// spelling is kept, except where Node itself would write the exact uppercase
// key beside it (nodeWrites). Elsewhere spellings are distinct names, all kept
// as declared.
function bind(key, value) {
  if (process.platform === "win32") {
    const merged = key.toUpperCase();
    for (const other of Object.keys(env)) if (other.toUpperCase() === merged) delete env[other];
    // ASCII letters only: still the same variable to Windows, which folds ASCII
    // case, where toUpperCase() would turn a dotless ı into I, another variable.
    const exact = key.replace(/[a-z]+/g, (letters) => letters.toUpperCase());
    if (nodeWrites(exact)) key = exact;
  }
  env[key] = value;
}
// The names Node's spawn (24.x) writes into a child's environment by exact key,
// and when: NODE_V8_COVERAGE, copied from this process unless the child's
// environment holds that exact key; NODE_OPTIONS, given the permission model's
// flags. Beside another spelling Node's own would sort first and win, so only
// then is a declared spelling written as the exact key.
function nodeWrites(name) {
  if (name === "NODE_V8_COVERAGE") return Boolean(process.env.NODE_V8_COVERAGE);
  return name === "NODE_OPTIONS" && process.permission !== undefined;
}
for (const [key, value] of Object.entries(entry.env ?? {})) bind(key, expand(value));
bind("PLUGIN_ROOT", pluginRoot);
bind("PLUGIN_DATA", pluginData);

// Created only inside PLUGIN_DATA, whose tree the client owns and which nothing
// has populated on a first run. A package-relative cwd is never created: that
// would mask a directory the package failed to ship.
const dataBase = resolve(pluginData);
if (cwd === dataBase || cwd.startsWith(dataBase + sep)) {
  try {
    mkdirSync(cwd, { recursive: true });
  } catch (error) {
    fail("could not create the working directory " + cwd + ": " + error.message);
  }
}

run({ cwd, command, args, env });
`;
}

/** This module: where the launcher's template resolves its imports from. */
const OWN_FILE = fileURLToPath(import.meta.url);

/**
 * Under Yarn's Plug'n'Play runtime, resolve every bare, non-builtin import of
 * the launcher as the CLI's own install does: the template's from the CLI
 * (`ownFile`), and each dependency's from the file importing it.
 *
 * esbuild looks for a Yarn Plug'n'Play manifest only from `absWorkingDir`,
 * which is cross-spawn's own directory. In Yarn's global cache that is inside
 * an archive no project manifest sits above, so esbuild fell back to a
 * `node_modules` walk that found cross-spawn in its own archive but none of
 * its dependencies, each in an archive of its own, and every MCP launcher
 * failed with HN301 (#224).
 *
 * Only a CLI inside a Yarn install ({@link PNP_PATH}) is resolved through
 * the PnP API serving it ({@link ownPnpApi}), the one that loaded it: the
 * project's under `yarn hooknostic`, dlx's own under `yarn dlx`. It resolves
 * each request by its own data. Node's resolver would not do under
 * `yarn dlx`: by the time the launcher is bundled the project's API is loaded
 * beside dlx's, both list cross-spawn's archive in the shared cache, and Yarn
 * refuses a request from inside it as "controlled by multiple pnpapi
 * instances".
 *
 * Any other CLI -- outside every Yarn install, as under `node -r .pnp.cjs`
 * with a CLI installed by npm, or an unplugged one -- is left to Node's
 * resolver, that is Yarn's runtime, exactly as the CLI's own imports are.
 * That runtime finds the issuer's nearest PnP manifest as `findPnpApi`
 * would, and for a path that manifest's API does not list, walks
 * `node_modules`. So does Node's resolver where Yarn has no `findPnpApi`
 * (Yarn 2), and where it cannot tell which loaded API serves the CLI: then a
 * request from an archive both list fails as it would for the CLI itself.
 *
 * Without Yarn's runtime, esbuild resolves as it always has, so Node's
 * settings (`NODE_PATH`, `NODE_PRESERVE_SYMLINKS`, `--conditions`) cannot
 * change the launcher's bytes.
 *
 * Yarn's API and Node both resolve with the `require` condition, where
 * esbuild's ESM import would use `import`. cross-spawn 8's `exports` map gives
 * its entry under `default` alone, and its dependencies are CommonJS or offer
 * one file to every condition, so all of them select the same files.
 */
function launcherDependencyPlugin(ownFile: string): Plugin {
  return {
    name: "hooknostic-launcher-dependencies",
    setup(build) {
      if (process.versions.pnp === undefined) return;
      const own = PNP_PATH.test(dirname(ownFile)) ? ownPnpApi(dirname(ownFile)) : undefined;
      const api = own?.kind === "found" ? own.api : null;
      build.onResolve({ filter: /^[^./]/ }, (args) => {
        if (isBuiltin(args.path)) return undefined;
        // The generated template's importer is `<stdin>`.
        const issuer = isAbsolute(args.importer) ? args.importer : ownFile;
        try {
          const path = api === null ? createRequire(issuer).resolve(args.path) : api.resolveRequest(args.path, issuer);
          if (path === null) throw new Error(`Yarn's Plug'n'Play API resolved ${args.path} to no file`);
          return { path };
        } catch (error) {
          // Node's message carries a multi-line require stack; its first line names the cause.
          const cause = (error instanceof Error ? error.message : String(error)).split("\n")[0];
          return { errors: [{ text: `could not resolve ${JSON.stringify(args.path)} from ${issuer}: ${cause}` }] };
        }
      });
    },
  };
}

/**
 * Bundle the generated launcher.
 *
 * `cross-spawn` and its dependencies are resolved from this package (or, once
 * published, from the installed CLI that inlines them) rather than from the
 * plugin author's dependencies; {@link launcherDependencyPlugin} says how.
 * OS selection stays in the generated runtime so a package built on Linux
 * still handles Windows PATH/PATHEXT and `.cmd` shims.
 *
 * `ownFile` stands for the CLI's own module, for tests only.
 */
export async function bundleMcpLauncher(options: McpLauncherOptions, ownFile: string = OWN_FILE): Promise<string> {
  const contents =
    LAUNCHER_CORE +
    (options.frontEnd === "client-expanded"
      ? CLIENT_EXPANDED_FRONT_END
      : selfResolvingFrontEnd(
          options.rootOffset ?? "..",
          options.pluginName ?? "",
          options.dataOffset,
          options.environmentReferences,
        ));
  const entry = createRequire(import.meta.url).resolve("cross-spawn");
  const result = await build({
    stdin: { contents, resolveDir: dirname(entry) },
    absWorkingDir: dirname(entry),
    outfile: "hooknostic-mcp-launcher.mjs",
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    // Strip host-specific module-path comments for reproducible output.
    minify: true,
    write: false,
    // Records which cross-spawn the template's import resolved to.
    metafile: true,
    legalComments: "eof",
    plugins: [launcherDependencyPlugin(ownFile), licenseNoticesPlugin({ additionalSources: [OWN_FILE] })],
    banner: { js: createRequireBanner },
  });
  const problem = crossSpawnFloorProblem(dirname(entry), result.metafile);
  if (problem !== undefined) throw new Error(problem);
  return result.outputFiles[0]!.text;
}

/**
 * Why the cross-spawn the launcher bundled is not one it may use, if it is
 * not: the package the template's own `cross-spawn` import resolved to, as
 * esbuild recorded it, must be at least {@link LAUNCHER_CROSS_SPAWN_FLOOR}
 * and below {@link LAUNCHER_CROSS_SPAWN_CEILING}. It fails closed: an import
 * it cannot trace to a cross-spawn manifest with a valid version is a problem
 * too.
 */
function crossSpawnFloorProblem(workingDir: string, metafile: Metafile | undefined): string | undefined {
  const accepted = `cross-spawn ${LAUNCHER_CROSS_SPAWN_FLOOR} or a later release below ${LAUNCHER_CROSS_SPAWN_CEILING}`;
  const remedy = `make your Hooknostic install resolve ${accepted}, which quotes a batch file's arguments so that they reach the server intact; check for a dependency override or resolution that forces another release`;
  const imported = metafile?.inputs["<stdin>"]?.imports.find((entry) => entry.original === "cross-spawn");
  if (imported === undefined)
    return `the MCP launcher bundled no cross-spawn, so its version cannot be checked; ${remedy}`;
  let directory = dirname(nodePath.resolve(workingDir, imported.path));
  for (; directory !== dirname(directory); directory = dirname(directory)) {
    let manifest: { name?: unknown; version?: unknown };
    try {
      manifest = JSON.parse(readFileSync(nodePath.join(directory, "package.json"), "utf8")) as typeof manifest;
    } catch {
      continue;
    }
    if (manifest.name !== "cross-spawn") continue;
    const version = typeof manifest.version === "string" ? semver.valid(manifest.version) : null;
    if (version !== null && semver.satisfies(version, LAUNCHER_CROSS_SPAWN_RANGE, { includePrerelease: true })) {
      return undefined;
    }
    const found = `${directory} is cross-spawn ${String(manifest.version)}`;
    if (version !== null && semver.gte(version, `${LAUNCHER_CROSS_SPAWN_CEILING}-0`)) {
      return `the MCP launcher has been reviewed against no cross-spawn from ${LAUNCHER_CROSS_SPAWN_CEILING} on, and ${found}: a new major release can change how a command is looked up, refused or quoted; ${remedy}`;
    }
    return `the MCP launcher needs ${accepted}, and ${found}; ${remedy}`;
  }
  return `the MCP launcher bundled ${imported.path} as cross-spawn, but no cross-spawn manifest is above it; ${remedy}`;
}
