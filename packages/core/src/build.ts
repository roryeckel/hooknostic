import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, posix, relative, resolve } from "node:path";

import { minimatch } from "minimatch";

import {
  type AgentPluginComponentId,
  agentPluginContentDigest,
  type AgentPluginDegradation,
  type AgentPluginDeviation,
  type AgentPluginFile,
  type AgentPluginHookEvent,
  type AgentPluginMcpServer,
  type AgentPluginPackage,
  type AgentPluginProjectionSummary,
  classifyStdioCwd,
  excludedByTarget,
  hasUnportableCommandPath,
  loadAgentPlugin,
  loadProjectComponents,
  type McpServerCommand,
  mcpServerCommands,
  npmManifestCoordinate,
  packageComponents,
  type ProjectComponents,
  SKILL_INVOCATION_POLICY,
  skillPolicyCount,
  validateContainedCommands,
} from "@hooknostic/agent-plugin";
import { errorMessage } from "@hooknostic/runtime";
import {
  type HooknosticConfig,
  meetsMinimum,
  type NativeTargetConfig,
  type PackageMaterializationConfig,
  type ProjectMcpTargetOverride,
  type SupportLevel,
} from "@hooknostic/sdk";

import type { AdapterRegistry, CapabilityMatrix, GeneratedArtifact, HarnessAdapter, TargetSpec } from "./adapter.js";
import { registeredAdapter, resolveTargetAdapter, targetSpecFromConfig } from "./adapter.js";
import {
  type AgentPluginProjectionResolution,
  analyzeAgentPluginProjection,
  diagnosticsFromAgentPluginDegradations,
  diagnosticsFromAgentPluginDeviations,
  diagnosticsFromAgentPluginIssues,
  resolveAgentPluginProjection,
  unsupportedComponentDiagnostic,
} from "./agent-plugin.js";
import type { AnalysisResult, TargetIdentity } from "./analysis.js";
import { analyzeCapabilities } from "./analysis.js";
import { validateGeneratedArtifacts } from "./artifacts.js";
import { bundleHasMainModuleGuard, bundleRuntime, PnpRuntimeRequiredError } from "./bundle.js";
import { commitStagedOutputs, existingKindProblem } from "./commit.js";
import type { Diagnostic } from "./diagnostics.js";
import { hasFatal } from "./diagnostics.js";
import { type DirectPackageReport, emitDirectPackage, planDirectPackage } from "./direct-agent-plugin.js";
import { authoredExclusionSources } from "./exclusion-observations.js";
import type { PluginIR } from "./ir.js";
import { buildPluginIR } from "./ir.js";
import type { EvaluateOptions } from "./load.js";
import { loadConfig, loadPluginSource } from "./load.js";
import {
  effectiveRuntimePackage,
  type MaterializedPackageTree,
  materializePackages,
  normalizeMaterializationDestination,
  validateMaterializationDeclarations,
} from "./materialize.js";
import { directMcpSourceLocation, launcherEnvironmentDiagnostics } from "./mcp-launcher.js";
import { isStrictDescendant, validateOutputLayout } from "./output-layout.js";
import { dispatcherRuntimePolicy, effectiveCompatibility, effectiveRuntime } from "./policy.js";
import type { ProjectIntegration } from "./project-files.js";
import { projectPath } from "./project-files.js";
import {
  anotherInstallsPnpRuntime,
  nodeModulesHas,
  pnpManifest,
  sdkManifestVersion,
  sdkReleaseSkew,
} from "./sdk-resolution.js";
import {
  planSessionBridge,
  prepareSessionBridge,
  sessionBridgeAdvice,
  type SessionBridgeReport,
} from "./session-bridge.js";
import { type AuthoredProjectSkill, planProjectSkillPolicies } from "./skill-policy.js";
import {
  checkStandardClients,
  directAgentPluginCounterexample,
  standardArtifacts,
  standardEntry,
  type StandardPlan,
  standardPlan,
} from "./standard.js";

export const HOOKNOSTIC_VERSION = "0.16.0";

export interface BuildOptions {
  configPath: string;
  registry: AdapterRegistry;
  targets?: string[];
  evaluate?: EvaluateOptions;
  dryRun?: boolean;
  /**
   * Run configured package materializers. Build-faithful callers leave this
   * enabled; diagnostics that must not invoke providers disable it.
   */
  executeMaterializers?: boolean;
  /** Reuse the already evaluated configuration inside a project command. */
  configResult?: Awaited<ReturnType<typeof loadConfig>>;
}

export { mcpAmbientCommands, type McpServerCommand } from "@hooknostic/agent-plugin";

export interface AuthorExclusions {
  patterns: string[];
  /** Source occurrences only. The same pointer in the output may name a generated command. */
  hookEvents?: {
    requested: AgentPluginHookEvent[];
    omitted: { event: AgentPluginHookEvent; pointer: string }[];
  };
  matches: {
    path: string;
    component?: AgentPluginComponentId;
    name?: string;
    status: "omitted" | "exposed";
    nativePath?: string;
    reader?: string;
    writer?: string;
  }[];
}

export interface AgentPluginTargetReport {
  /** A 1.1 package the client consumes itself, with any accompanying native hooks. */
  direct?: DirectPackageReport;
  /** A native package hosting the selected 1.1 commands itself (ADR-0055). */
  bridge?: SessionBridgeReport;
  authorExclusions?: AuthorExclusions;
  sourceFiles?: string[];
  status: "success" | "failed" | "skipped";
  contentDigest?: string;
  copiedFileCount?: number;
  /** Package directories explicitly retained by the projection. */
  directories?: readonly string[];
  components: Partial<
    Record<
      AgentPluginComponentId | `agent-plugin.hooks.${AgentPluginHookEvent}`,
      { support: SupportLevel; discovered: number; emitted: number; skipped: number }
    >
  >;
  omissions: AgentPluginProjectionSummary["omissions"];
  /**
   * Emitted items the harness treats differently from the specification, each
   * id qualified as `<adapter>:<id>` (ADR-0019). Present once projection ran.
   */
  deviations?: AgentPluginDeviation[];
  /**
   * Emitted items the projection could not deliver at their component's level,
   * each id qualified as `<adapter>:<id>` (ADR-0021). Present once projection
   * ran and found any.
   */
  degradations?: AgentPluginDegradation[];
}

export type BuildTargetReport = TargetIdentity & {
  mcpServers?: McpServerCommand[];
  status: "success" | "failed" | "skipped";
  standard?: StandardPlan & { authorExclusions?: AuthorExclusions; sourceFiles?: string[] };
  agentCompatibility?: "not checked" | "unverified" | "checked";
  output: string;
  capabilities: Record<SupportLevel, number>;
  /**
   * Declared event fields this target produces below exact, accepted or not,
   * each qualified as `<adapter>:<field id>` (ADR-0027). Present when any.
   */
  fields?: {
    id: string;
    hookId: string;
    support: SupportLevel;
    accepted: boolean;
  }[];
  artifacts?: string[];
  projection?: AgentPluginTargetReport;
  project?: {
    authorExclusions?: AuthorExclusions;
    sourceFiles?: string[];
    components: AgentPluginTargetReport["components"];
    omissions: AgentPluginTargetReport["omissions"];
    deviations?: AgentPluginTargetReport["deviations"];
    degradations?: AgentPluginTargetReport["degradations"];
    guidance: string[];
  };
};

export interface BuildReport {
  schemaVersion: 2 | 3;
  hooknosticVersion: string;
  source?: string;
  targets: Record<string, BuildTargetReport>;
  /** How each stdio server's declared command is resolved. */
  mcpServers?: McpServerCommand[];
  components?: {
    root: string;
    specVersion: AgentPluginPackage["specVersion"];
    targets: string[];
    sourceFileCount: number;
    /** Every inventoried package-relative path, sorted: exactly what projection may ship. */
    sourceFiles: string[];
    contentDigest: string;
  };
  diagnostics: Diagnostic[];
}

export interface BuildResult {
  ok: boolean;
  report: BuildReport;
  analysis?: AnalysisResult;
  reportPath?: string;
  componentSource?: ProjectComponents;
  plan?: {
    target: string;
    outputDir: string;
    artifacts: GeneratedArtifact[];
    directories: readonly string[];
    integration?: ProjectIntegration;
  }[];
}

function cloneMcpServer(server: AgentPluginMcpServer): AgentPluginMcpServer {
  if (server.type === "stdio") {
    return {
      ...server,
      ...(server.args === undefined ? {} : { args: [...server.args] }),
      ...(server.env === undefined ? {} : { env: { ...server.env } }),
    };
  }
  return {
    ...server,
    ...(server.headers === undefined ? {} : { headers: { ...server.headers } }),
  };
}

// Server names and target ids are user-chosen, so a name such as `toString`
// or `constructor` must not read an inherited `Object.prototype` member
// (#200).
function ownEntry<T>(record: Readonly<Record<string, T>> | undefined, key: string): T | undefined {
  return record !== undefined && Object.hasOwn(record, key) ? record[key] : undefined;
}

function applyProjectMcpOverrides(
  source: ProjectComponents,
  override: ProjectMcpTargetOverride | undefined,
): {
  source: ProjectComponents;
  startupTimeoutMs: Record<string, number>;
  projectCwdServers: string[];
  oauthDisabledServers: string[];
  errors: string[];
} {
  const cloned: ProjectComponents = {
    ...source,
    skills: [...source.skills],
    ...(source.mcp === undefined
      ? {}
      : {
          mcp: {
            ...source.mcp,
            config: {
              ...source.mcp.config,
              mcpServers: Object.fromEntries(
                Object.entries(source.mcp.config.mcpServers).map(([name, server]) => [name, cloneMcpServer(server)]),
              ),
            },
          },
        }),
  };
  if (override === undefined) {
    return { source: cloned, startupTimeoutMs: {}, projectCwdServers: [], oauthDisabledServers: [], errors: [] };
  }
  if (!cloned.mcp) {
    return {
      source: cloned,
      startupTimeoutMs: {},
      projectCwdServers: [],
      oauthDisabledServers: [],
      errors: ["MCP overrides require a valid direct MCP source"],
    };
  }
  const servers = cloned.mcp.config.mcpServers;
  // Null prototype: on a plain object, assigning to a server named
  // `__proto__` is silently ignored and its timeout lost (#200).
  const startupTimeoutMs: Record<string, number> = Object.create(null);
  const projectCwdServers: string[] = [];
  const oauthDisabledServers: string[] = [];
  if (override.startupTimeoutMs !== undefined) {
    for (const name of Object.keys(servers)) startupTimeoutMs[name] = override.startupTimeoutMs;
  }
  const errors: string[] = [];
  for (const [name, settings] of Object.entries(override.servers ?? {})) {
    const server = ownEntry(servers, name);
    if (server === undefined) {
      errors.push(`MCP override references unknown server ${JSON.stringify(name)}`);
      continue;
    }
    if ((settings.args !== undefined || settings.cwd !== undefined) && server.type !== "stdio") {
      errors.push(`MCP override for ${JSON.stringify(name)} can replace args or cwd only on a stdio server`);
      continue;
    }
    // A stdio server has no OAuth to turn off, so the setting there is a mistake, not a no-op.
    if (settings.oauth !== undefined && server.type === "stdio") {
      errors.push(`MCP override for ${JSON.stringify(name)} can disable OAuth only on a remote server`);
      continue;
    }
    if (server.type === "stdio") {
      servers[name] = {
        ...server,
        ...(settings.args === undefined ? {} : { args: [...settings.args] }),
        ...(settings.cwd === undefined ? {} : { cwd: settings.cwd }),
      };
      if (settings.cwd !== undefined) projectCwdServers.push(name);
    }
    if (settings.startupTimeoutMs !== undefined) startupTimeoutMs[name] = settings.startupTimeoutMs;
    if (settings.oauth === false) oauthDisabledServers.push(name);
  }
  return {
    source: {
      ...cloned,
      mcp: { ...cloned.mcp, config: { ...cloned.mcp.config, mcpServers: servers } },
    },
    startupTimeoutMs,
    projectCwdServers,
    oauthDisabledServers,
    errors,
  };
}

async function validDirectProjectCwd(
  cwd: string | undefined,
  sourceRoot: string,
  projectRoot: string,
): Promise<boolean> {
  const classified = classifyStdioCwd(cwd);
  if (classified?.base === "data") return true;
  if (cwd?.includes("\\")) return false;
  let destination: string;
  if (classified?.base === "root") {
    destination = resolve(sourceRoot, classified.relative);
  } else {
    if (cwd === undefined) return false;
    const prefix = cwd.startsWith("${PLUGIN_ROOT}/") ? "${PLUGIN_ROOT}/" : cwd.startsWith("./") ? "./" : undefined;
    if (prefix === undefined) return false;
    destination = resolve(sourceRoot, cwd.slice(prefix.length));
  }
  const [canonicalProjectRoot, canonicalDestination] = await Promise.all([
    canonical(projectRoot),
    canonical(destination),
  ]);
  const rel = relative(canonicalProjectRoot, canonicalDestination);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\"));
}

export function levelsFromMatrix(matrix: CapabilityMatrix): Partial<Record<string, SupportLevel>> {
  return Object.fromEntries(Object.entries(matrix).map(([id, entry]) => [id, entry.level]));
}

function materializedSourceCollisionProblems(
  trees: readonly MaterializedPackageTree[],
  sourceFiles: readonly AgentPluginFile[],
): string[] {
  // The loader deliberately leaves a rejected skill's files in the inventory
  // under `onInvalid: "warn"`; projectors omit those files so the invalid
  // component cannot reach a harness. Compare against that complete inventory,
  // not a projector's copied paths, or materialization could restore the
  // rejected component. Fold paths because one build may be installed on a
  // case-insensitive filesystem even when it was produced on a sensitive one.
  const sourceByFoldedPath = new Map(sourceFiles.map((file) => [file.path.toLowerCase(), file.path]));
  const problems: string[] = [];
  for (const tree of trees) {
    for (const file of tree.files) {
      const materializedPath = `${tree.into}/${file.path}`;
      const sourcePath = sourceByFoldedPath.get(materializedPath.toLowerCase());
      if (sourcePath === undefined) continue;
      // Only name the filesystem when the fold is doing the work. Told that
      // an identical path collides "on case-insensitive filesystems", an
      // author on Linux reasonably concludes the build is warning about
      // somewhere else and that their own tree is fine — when in fact the two
      // paths are the same everywhere. Phrased to match the same distinction
      // in `materializedPackageFiles`.
      const where =
        sourcePath === materializedPath ? "" : ` as ${JSON.stringify(sourcePath)} on case-insensitive filesystems`;
      problems.push(
        `materializer ${JSON.stringify(tree.provider)} writes ${JSON.stringify(materializedPath)}, which the ` +
          `source package already ships${where}; point its "into" at a directory the source package does not use`,
      );
    }
  }
  return problems;
}

/**
 * The path from a target's hook runtime to its Agent Plugin root (ADR-0020),
 * or nothing when the target has no package root to offer.
 *
 * The root is wherever that target's MCP servers see `${PLUGIN_ROOT}`: the
 * projected package under package delivery, and the source package itself
 * under project delivery, which references files in place rather than copying
 * them. Both ends are placed by this build, so the offset is known here and the
 * runtime needs nothing from the harness to find its way back.
 */
function hookPluginRootOffset(
  adapter: HarnessAdapter,
  target: NativeTargetConfig,
  outputDir: string,
  packageRoot: string,
): string | undefined {
  const runtime = adapter.hookRuntimePath?.(target.delivery);
  if (runtime === undefined) return undefined;
  if (target.delivery === "package") {
    const projected = target.hookBridge
      ? adapter.sessionBridge?.packageRoot
      : adapter.agentPluginProjector?.packageRoot;
    return posix.relative(posix.dirname(runtime), projected ?? ".") || ".";
  }
  return relative(dirname(resolve(outputDir, runtime)), packageRoot).replaceAll("\\", "/") || ".";
}

/**
 * The absolute `ctx.plugin.root` a target's built hook runtime resolves
 * (ADR-0020), or undefined when the build gives that target none.
 */
export function hookPluginRoot(
  config: HooknosticConfig,
  configDir: string,
  targetId: string,
  adapter: HarnessAdapter,
): string | undefined {
  const target = config.targets[targetId];
  const root = config.components?.root;
  if (target === undefined || target.format || root === undefined) return undefined;
  if (!(config.components!.targets ?? Object.keys(config.targets)).includes(targetId)) return undefined;
  const runtime = adapter.hookRuntimePath?.(target.delivery);
  const outputDir = resolve(configDir, target.output);
  const offset = hookPluginRootOffset(adapter, target, outputDir, resolve(configDir, root));
  if (runtime === undefined || offset === undefined) return undefined;
  // What pluginRootFrom computes from inside the runtime artifact.
  return resolve(dirname(resolve(outputDir, runtime)), offset);
}

function resolveProjectSdk(configDir: string): string | undefined {
  try {
    return createRequire(join(configDir, "package.json")).resolve("@hooknostic/sdk");
  } catch {
    return undefined;
  }
}

/**
 * Whether Node's resolution of `@hooknostic/sdk` from `configDir` finds the
 * project's SDK, the one esbuild reaches (#246, #258). Under Yarn's runtime in
 * a Plug'n'Play project it does. Otherwise only when a
 * `node_modules/@hooknostic/sdk` with a manifest is in `configDir` or an
 * ancestor, walked as esbuild walks: Node would also search `NODE_PATH`,
 * which pnpm's bin shims set, and the global folders, which esbuild never
 * does. Not #216's another-install gate: callers that need it apply it first.
 */
function nodeResolutionCounts(configDir: string, manifest = pnpManifest(configDir)): boolean {
  return (manifest !== undefined && process.versions.pnp !== undefined) || nodeModulesHas(configDir, "@hooknostic/sdk");
}

/** The project's `@hooknostic/sdk` entry when {@link nodeResolutionCounts} holds. */
function projectSdkEntry(configDir: string): string | undefined {
  return nodeResolutionCounts(configDir) ? resolveProjectSdk(configDir) : undefined;
}

/**
 * HN110 for a build or project command whose config is in `configDir`: this
 * CLI against the SDK it would bundle (#194). An `evaluate` alias names that
 * SDK when it is an absolute path; a bare package name has no manifest to walk
 * up from, so the project's own SDK stands in.
 *
 * Under another install's Plug'n'Play runtime, as under `yarn dlx`, the
 * project's own SDK is not looked up, and HN110 is silent, as it was before
 * the check existed: resolving from the project would load its PnP API beside
 * that runtime and break the build that follows (#216). Elsewhere, as for
 * doctor, an SDK that only `NODE_PATH` or a global folder reaches is not the
 * project's, and HN110 is silent (#258).
 */
export function projectSdkReleaseSkew(configDir: string, evaluate?: EvaluateOptions): Diagnostic | undefined {
  const alias = evaluate?.alias?.["@hooknostic/sdk"];
  // An absolute alias is only read from disk, never resolved: no runtime to load.
  if (alias !== undefined && isAbsolute(alias)) return sdkReleaseSkew(alias, HOOKNOSTIC_VERSION, configDir);
  if (anotherInstallsPnpRuntime(configDir)) return undefined;
  return sdkReleaseSkew(projectSdkEntry(configDir), HOOKNOSTIC_VERSION, configDir);
}

/** The release of a project's own `@hooknostic/sdk`, as `hooknostic doctor` reports it. */
export type ProjectSdkRelease =
  /** The SDK's own manifest gives its version. */
  | { status: "found"; version: string }
  /** `@hooknostic/sdk` does not resolve from the config's directory, as HN110 resolves it. */
  | { status: "not-found" }
  /** It resolves, but the resolved package's manifest isn't `@hooknostic/sdk`'s or has no version string. */
  | { status: "unidentified" }
  /** Not looked up under another install's Plug'n'Play runtime, as for HN110 (#216). */
  | { status: "not-looked-up"; reason: "another-pnp-runtime" }
  /**
   * Not looked up: `manifest`, a Yarn Plug'n'Play manifest, is in the config's
   * directory or an ancestor, this process runs without Yarn's runtime, and no
   * `node_modules/@hooknostic/sdk` is reachable. Node's resolution cannot see
   * a Plug'n'Play install, and a build in such a project fails with HN504.
   */
  | { status: "not-looked-up"; reason: "outside-pnp-runtime"; manifest: string };

/**
 * The release of the `@hooknostic/sdk` that resolves from the directory of
 * the config, `configDir`, as HN110 resolves it (#246). A fact, not a
 * judgement: HN110 alone compares it with this CLI's version. A build
 * resolves the SDK from each importing file instead, so an SDK that only a
 * nested entry's directory reaches is not reported here.
 *
 * Never under another install's Plug'n'Play runtime, where resolving from the
 * project would load its PnP API beside that runtime (#216). Otherwise
 * Node's resolution counts as HN110's does ({@link nodeResolutionCounts}):
 * `NODE_PATH`, which pnpm's bin shims set, and the global folders would
 * report the CLI's own SDK for a project that has none. Without a
 * `node_modules` SDK, a Plug'n'Play project outside Yarn's runtime is not
 * looked up, since its install is invisible here.
 */
export function projectSdkRelease(configDir: string): ProjectSdkRelease {
  if (anotherInstallsPnpRuntime(configDir)) return { status: "not-looked-up", reason: "another-pnp-runtime" };
  const manifest = pnpManifest(configDir);
  if (!nodeResolutionCounts(configDir, manifest))
    return manifest === undefined
      ? { status: "not-found" }
      : { status: "not-looked-up", reason: "outside-pnp-runtime", manifest };
  const entry = resolveProjectSdk(configDir);
  if (entry === undefined) return { status: "not-found" };
  const version = sdkManifestVersion(entry);
  return version === undefined ? { status: "unidentified" } : { status: "found", version };
}

/**
 * The realpath of `path`. A path that does not exist yet (a target output
 * before its first build) is resolved through its deepest existing ancestor,
 * so `alias/dist/claude` and `real/dist/claude` name the same place.
 */
async function canonical(path: string): Promise<string> {
  const missing: string[] = [];
  let current = resolve(path);
  for (;;) {
    try {
      const real = await realpath(current);
      return missing.length === 0 ? real : join(real, ...missing);
    } catch {
      const parent = dirname(current);
      if (parent === current) return resolve(path);
      missing.unshift(basename(current));
      current = parent;
    }
  }
}

/**
 * Hooknostic-project paths that must never ship inside a projected package:
 * transaction directories, native project wiring, the build report, every
 * target output, the config file itself, and the hook source entry (its
 * compiled runtime ships instead).
 * Package-level junk (`node_modules`, `.env`, …) is excluded by the loader.
 *
 * The loader inventories the root's realpath, so every pattern is derived from
 * canonical paths: a root reached through a symlink or junction alias must
 * still exclude the config and entry spelled via the real directory.
 */
async function projectionExcludes(
  lexicalRoot: string,
  lexicalConfigPath: string,
  entry: string | undefined,
  outputs: readonly string[],
  nativeProjectPaths: readonly string[],
  configured: readonly string[],
): Promise<string[]> {
  const root = await canonical(lexicalRoot);
  const configDir = await canonical(dirname(lexicalConfigPath));
  // A project file may itself be a link (`hooknostic.config.ts -> config/real.ts`
  // inside the package): exclude both its name and where it resolves, or the
  // target ships under its own name.
  const spellings = async (path: string): Promise<string[]> => [path, await canonical(path)];
  const configPaths = await spellings(join(configDir, basename(lexicalConfigPath)));
  const entryPaths = entry === undefined ? [] : await spellings(resolve(configDir, entry));
  const exclusions = new Set<string>([".hooknostic-*", ".hooknostic-*/**", "**/.hooknostic-*", "**/.hooknostic-*/**"]);
  const configRelative = relative(root, configDir).replaceAll("\\", "/");
  if (
    configRelative !== "" &&
    !isAbsolute(configRelative) &&
    configRelative !== ".." &&
    !configRelative.startsWith("../")
  ) {
    exclusions.add(`${minimatch.escape(configRelative, { magicalBraces: true })}/.hooknostic-*`);
    exclusions.add(`${minimatch.escape(configRelative, { magicalBraces: true })}/.hooknostic-*/**`);
  }
  const projectPaths = [
    ...configPaths,
    ...(await spellings(join(configDir, "hooknostic-build.json"))),
    ...entryPaths,
    // Outputs get both spellings too: canonical, or an output spelled through
    // the root's alias falls outside the canonical root and the next build
    // inventories its own previous output; lexical, or an output spelled
    // through a link inside the package (`link -> dist`) is walked under the
    // link's name and rejected as resolving to an excluded path.
    ...(await Promise.all(outputs.map((p) => spellings(resolve(configDir, p))))).flat(),
    // Repository-local registrations are build products too. When the package
    // root is also the project root, a sync must not make the next package
    // projection inventory its own generated/shared native configuration.
    ...(await Promise.all(nativeProjectPaths.map((p) => spellings(p)))).flat(),
  ];
  for (const path of projectPaths) {
    const rel = relative(root, path);
    if (rel === "") continue;
    if (!isAbsolute(rel) && rel !== ".." && !rel.startsWith("..\\") && !rel.startsWith("../")) {
      const portable = minimatch.escape(rel.replaceAll("\\", "/"), { magicalBraces: true });
      exclusions.add(portable);
      exclusions.add(`${portable}/**`);
    }
  }
  for (const pattern of configured) exclusions.add(pattern);
  return [...exclusions];
}

/** Hash files in the caller's package order. The 1.1 writer already orders them by full path. */
function artifactDigest(artifacts: readonly GeneratedArtifact[], directories: readonly string[]): string {
  const hash = createHash("sha256");
  for (const artifact of artifacts) {
    hash.update(artifact.path);
    hash.update("\0");
    hash.update(String(artifact.mode ?? (artifact.executable ? 0o755 : 0o644)));
    hash.update("\0");
    hash.update(artifact.contents);
    hash.update("\0");
  }
  for (const directory of [...directories].sort()) {
    hash.update("directory\0");
    hash.update(directory);
    hash.update("\0");
  }
  return `sha256:${hash.digest("hex")}`;
}

/** Report form of reported deviations: ids qualified by the adapter that raised them. */
function qualifiedDeviations(adapter: string, deviations: readonly AgentPluginDeviation[] | undefined) {
  return (deviations ?? []).map((deviation) => ({ ...deviation, id: `${adapter}:${deviation.id}` }));
}

/** The report's `degradations` member, present only when there are any. */
function degradationReport(adapter: string, degradations: readonly AgentPluginDegradation[] | undefined) {
  return (degradations ?? []).length === 0 ? {} : { degradations: qualifiedDeviations(adapter, degradations) };
}

/**
 * Every qualified deviation, degradation, and omission id the adapters behind these
 * targets declare, in any profile. `components.accept` is checked against it
 * so a misspelt id fails instead of silently accepting nothing; any profile
 * counts, because an accepted id may belong to a version range this build
 * does not cover yet.
 */
function declaredShortfallIds(adapters: readonly HarnessAdapter[]): Set<string> {
  const ids = new Set<string>();
  for (const adapter of adapters) {
    const profiles = [...(adapter.agentPluginProjector?.profiles ?? []), ...(adapter.projectComponentProfiles ?? [])];
    for (const profile of profiles) {
      for (const cell of Object.values(profile.components)) {
        for (const declaration of [
          ...(cell?.deviations ?? []),
          ...(cell?.degradations ?? []),
          ...(cell?.omission === undefined ? [] : [cell.omission]),
        ]) {
          ids.add(`${adapter.id}:${declaration.id}`);
        }
      }
    }
  }
  return ids;
}

function projectionReport(
  resolution: AgentPluginProjectionResolution,
  summary: AgentPluginProjectionSummary,
  artifacts: readonly GeneratedArtifact[],
  directories: readonly string[],
  adapter: string,
): AgentPluginTargetReport {
  const components: AgentPluginTargetReport["components"] = {};
  for (const [id, counts] of Object.entries(summary.components)) {
    const component = id as AgentPluginComponentId;
    if (counts !== undefined) {
      components[component] = {
        support: resolution.matrix?.[component]?.level ?? "unsupported",
        ...counts,
      };
    }
  }
  return {
    status: "success",
    // Preserve the existing collation of 1.0 native projections.
    contentDigest: artifactDigest(
      [...artifacts].sort((a, b) => a.path.localeCompare(b.path)),
      directories,
    ),
    copiedFileCount: summary.copiedPaths.length,
    ...(directories.length === 0 ? {} : { directories }),
    components,
    omissions: summary.omissions,
    deviations: qualifiedDeviations(adapter, summary.deviations),
    ...degradationReport(adapter, summary.degradations),
  };
}

function analyzedProjectionReport(
  source: AgentPluginPackage,
  resolution: AgentPluginProjectionResolution,
  namespace: string | undefined,
  hasRuntimePackage: boolean,
): AgentPluginTargetReport {
  const discovered = new Map<AgentPluginComponentId, number>([["agent-plugin.manifest", 1]]);
  if (source.skills.length > 0) discovered.set("agent-plugin.skills", source.skills.length);
  const declaredPolicies = skillPolicyCount(source.skills);
  if (declaredPolicies) discovered.set(SKILL_INVOCATION_POLICY, declaredPolicies);
  for (const type of ["stdio", "streamable-http", "sse"] as const) {
    const count = Object.values(source.mcp?.mcpServers ?? {}).filter((server) => server.type === type).length;
    if (count > 0) discovered.set(`agent-plugin.mcp.${type}`, count);
  }
  if (namespace !== undefined) {
    const extensionFiles = source.files.filter((file) => file.path.startsWith(`${namespace}/`)).length;
    const manifestExtension = source.manifest.extensions?.[namespace] === undefined ? 0 : 1;
    const extensions = extensionFiles + manifestExtension;
    if (extensions > 0) discovered.set("agent-plugin.client-extension.files", extensions);
  }
  if (hasRuntimePackage) discovered.set("agent-plugin.runtime-package", 1);
  const unsupported = new Set(
    resolution.diagnostics.flatMap((diagnostic) =>
      diagnostic.code === "HN205" && diagnostic.component !== undefined ? [diagnostic.component] : [],
    ),
  );
  return {
    status: hasFatal(resolution.diagnostics) ? "failed" : "success",
    components: Object.fromEntries(
      [...discovered].map(([component, count]) => [
        component,
        {
          support: resolution.matrix?.[component]?.level ?? "unsupported",
          discovered: count,
          emitted: 0,
          skipped: unsupported.has(component) ? count : 0,
        },
      ]),
    ),
    omissions: [...unsupported].map((component) => ({
      component,
      reason: `component is unsupported on the selected target`,
    })),
  };
}

async function writeArtifacts(
  stagingRoot: string,
  artifacts: GeneratedArtifact[],
  directories: readonly string[],
): Promise<string> {
  // Target aliases are identifiers, not paths. Independent directories also
  // keep nested and case-distinct aliases from sharing staged artifacts.
  const dir = await mkdtemp(join(stagingRoot, "target-"));
  for (const directory of directories) {
    const path = join(dir, directory);
    if (!isStrictDescendant(dir, path)) {
      throw new Error(`directory path ${JSON.stringify(directory)} resolves outside its output directory`);
    }
    await mkdir(path, { recursive: true });
  }
  for (const artifact of artifacts) {
    const file = join(dir, artifact.path);
    if (!isStrictDescendant(dir, file)) {
      throw new Error(`artifact path ${JSON.stringify(artifact.path)} resolves outside its output directory`);
    }
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, artifact.contents, {
      mode: artifact.mode ?? (artifact.executable ? 0o755 : 0o644),
    });
  }
  return dir;
}

export async function buildProject(options: BuildOptions): Promise<BuildResult> {
  const configPath = resolve(options.configPath);
  const configDir = dirname(configPath);
  const diagnostics: Diagnostic[] = [];
  const report: BuildReport = { schemaVersion: 2, hooknosticVersion: HOOKNOSTIC_VERSION, targets: {}, diagnostics };
  // Before the config loads: a config that fails to load under a skewed SDK
  // should be reported beside the skew that may have caused it. Once per run,
  // whatever the targets.
  const skew = projectSdkReleaseSkew(configDir, options.evaluate);
  if (skew !== undefined) diagnostics.push(skew);
  let components: AgentPluginPackage | undefined;
  const packages = new Map<string, AgentPluginPackage>();
  const sources = new Map<string, ProjectComponents>();
  const exclusions = new Map<string, AuthorExclusions>();
  const inventories = new Map<string, string[]>();
  const decorateReport = () => {
    for (const [id] of exclusions) {
      const configured = config.targets[id]!;
      if (configured.format) continue;
      const details = { components: {}, omissions: [] };
      // `??=` would find an inherited member for a target id such as
      // `toString` and decorate it instead (#200).
      const target = Object.hasOwn(report.targets, id)
        ? report.targets[id]!
        : (report.targets[id] = {
            status: "failed",
            adapter: configured.adapter ?? id,
            requestedVersion: configured.version,
            output: configured.output,
            capabilities: { exact: 0, emulated: 0, approximate: 0, unsupported: 0 },
          });
      if (configured.delivery === "package") target.projection ??= { ...details, status: target.status };
      else target.project ??= { ...details, guidance: [] };
    }
    if (sources.size || packages.size) {
      report.mcpServers = [
        ...new Map(
          (packages.size
            ? [...packages.values()].flatMap((source) => mcpServerCommands(source.mcp, "package"))
            : [...sources.values()].flatMap((source) => mcpServerCommands(source.mcp?.config, source.origin))
          ).map((command) => [JSON.stringify(command), command]),
        ).values(),
      ];
    }
    for (const [id, target] of Object.entries(report.targets)) {
      const details = target.standard ?? target.projection ?? target.project;
      if (details && exclusions.size) details.sourceFiles = inventories.get(id) ?? [];
      if (details && exclusions.has(id)) {
        const record = exclusions.get(id)!;
        const servers = new Map(
          [...sources.values()].flatMap((source) => Object.entries(source.mcp?.config.mcpServers ?? {})),
        );
        if (servers.size)
          record.matches = record.matches.flatMap((match) =>
            match.path === "mcp.json" && match.name === undefined
              ? [...servers].map(([name, server]) => ({
                  ...match,
                  name,
                  component: `agent-plugin.mcp.${server.type}` as AgentPluginComponentId,
                }))
              : [match],
          );
        for (const match of record.matches) {
          const skill = /^(?:skills\/)?([^/]+)(?:\/|$)/.exec(match.path);
          if (
            skill &&
            match.path !== "mcp.json" &&
            [...sources.values()].some((source) => source.skills.some((item) => item.name === skill[1]))
          ) {
            match.component = "agent-plugin.skills";
            match.name = skill[1]!;
          }
        }
        // Match the 1.1 inventory order even when a native target consumes
        // the package or a format target upgrades a 1.0 source.
        const compare =
          target.format || components?.specVersion === "1.1.0"
            ? (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
            : (a: string, b: string) => a.localeCompare(b);
        record.matches.sort((a, b) => compare(a.path, b.path) || compare(a.nativePath ?? "", b.nativePath ?? ""));
        details.authorExclusions = exclusions.get(id)!;
        details.sourceFiles = inventories.get(id) ?? [];
      }
      const source = sources.get(id);
      if (source && exclusions.size) target.mcpServers = mcpServerCommands(source.mcp?.config, source.origin);
    }
  };
  const finish = (result: BuildResult): BuildResult => {
    decorateReport();
    return result;
  };
  const fail = (): BuildResult => finish({ ok: false, report });

  const configResult = options.configResult ?? (await loadConfig(configPath, options.evaluate));
  diagnostics.push(...configResult.diagnostics);
  if (!configResult.config) return fail();
  const config = configResult.config;
  const adapterFor = (id: string): HarnessAdapter | undefined => {
    const target = config.targets[id];
    if (!target || target.format) return undefined;
    const registered = registeredAdapter(options.registry, target.adapter ?? id);
    return registered && (resolveTargetAdapter(registered, targetSpecFromConfig(id, target)).adapter ?? registered);
  };
  const componentTargetIds = new Set(config.components?.targets ?? Object.keys(config.targets));
  const selectedTargetIds = new Set(options.targets ?? Object.keys(config.targets));
  const exportsStandard = [...selectedTargetIds].some((id) => config.targets[id]?.format);
  if (exportsStandard) report.schemaVersion = 3;
  const selectedPackageProjection = Object.entries(config.targets).some(
    ([id, target]) =>
      selectedTargetIds.has(id) &&
      componentTargetIds.has(id) &&
      (target.delivery === "package" || target.format === "agent-plugins"),
  );
  const selectedProjectProjection = Object.entries(config.targets).some(
    ([id, target]) => selectedTargetIds.has(id) && componentTargetIds.has(id) && target.delivery === "project",
  );

  const recordExcluded = (id: string, path: string) => {
    const record = exclusions.get(id);
    if (!record || !excludedByTarget(path, record.patterns, config.components?.root === undefined)) return;
    if (!record.matches.some((entry) => entry.path === path)) record.matches.push({ path, status: "omitted" });
  };
  for (const id of selectedTargetIds) {
    if (!componentTargetIds.has(id) || !config.targets[id]) continue;
    const patterns = ownEntry(config.components?.excludeFor, id);
    const requested = ownEntry(config.components?.excludeHookEventsFor, id);
    if (patterns !== undefined || requested !== undefined) {
      exclusions.set(id, {
        patterns: patterns ?? [],
        matches: [],
        ...(requested === undefined ? {} : { hookEvents: { requested, omitted: [] } }),
      });
    }
  }
  let materializedTrees: MaterializedPackageTree[] = [];
  const targetTrees = (id: string) =>
    materializedTrees
      .map((tree) => ({
        ...tree,
        files: tree.files.filter((file) => {
          const path = `${tree.into}/${file.path}`;
          if (!excludedByTarget(path, ownEntry(config.components?.excludeFor, id))) return true;
          recordExcluded(id, path);
          return false;
        }),
      }))
      .filter((tree) => tree.files.length > 0);
  let materializationDeclarations: PackageMaterializationConfig[] = [];
  let materializationRoots: string[] = [];
  if (config.components?.root !== undefined && (selectedPackageProjection || selectedProjectProjection)) {
    const agentPluginRoot = resolve(configDir, config.components.root);
    if (selectedPackageProjection) {
      materializationDeclarations = config.components.materialize ?? [];
      for (const problem of await validateMaterializationDeclarations(agentPluginRoot, materializationDeclarations)) {
        diagnostics.push({ code: "HN501", severity: "error", message: problem });
      }
      materializationRoots = materializationDeclarations.flatMap((declaration) => {
        const destination = normalizeMaterializationDestination(declaration.into);
        return destination.ok ? [destination.path] : [];
      });
      if (hasFatal(diagnostics)) return fail();
    }
    const nativeProjectPaths =
      config.project === undefined
        ? []
        : Object.entries(config.targets).flatMap(([name, target]) =>
            target.delivery !== "project"
              ? []
              : (adapterFor(name)?.projectPaths ?? []).map((path) => resolve(configDir, config.project!.root, path)),
          );
    for (const id of selectedTargetIds) {
      if (!componentTargetIds.has(id) || !config.targets[id]) continue;
      const excludeFor = ownEntry(config.components.excludeFor, id);
      const hookEvents = exclusions.get(id)?.hookEvents;
      const skippedDocuments: string[] = [];
      const skippedDependencies: string[] = [];
      const standard = config.targets[id]!.format === "agent-plugins";
      const loaded = await loadAgentPlugin({
        forExport: standard,
        ...(excludeFor === undefined ? {} : { excludeFor }),
        onExclude: (path) => {
          recordExcluded(id, path);
          if (/^(?:hooks|mcp)\.json$/i.test(path)) skippedDocuments.push(path);
          if (posix.basename(path).toLowerCase() === "node_modules") skippedDependencies.push(path);
        },
        ...(hookEvents && {
          excludeHookEvents: hookEvents.requested,
          onExcludeHook: (event, index) => {
            hookEvents.omitted.push({ event, pointer: `hooks.json#/hooks/${event}/${index}` });
          },
        }),
        root: agentPluginRoot,
        ...(config.components.executableFiles === undefined
          ? {}
          : { executableFiles: config.components.executableFiles }),
        ...(materializationRoots.length === 0 || config.targets[id]!.delivery === "project"
          ? {}
          : { deferredCommandRoots: materializationRoots }),
        exclude: await projectionExcludes(
          agentPluginRoot,
          configPath,
          config.entry,
          // Or a build inventories the previous package as source: with
          // `root: "."` a projector then copies it into the next one, nesting a
          // level deeper every run until path validation fails.
          Object.values(config.targets).map((target) => target.output),
          nativeProjectPaths,
          config.components.exclude ?? [],
        ),
      });
      const direct =
        loaded.package?.specVersion === "1.1.0" &&
        config.targets[id]!.delivery === "package" &&
        adapterFor(id)?.directAgentPlugin !== undefined;
      diagnostics.push(
        ...diagnosticsFromAgentPluginIssues(
          loaded.issues.map((issue) => (issue.scope === "hooks" ? { ...issue, severity: "error" as const } : issue)),
          {
            target: id,
            onInvalid: config.components.onInvalid ?? "error",
          },
        ),
      );
      if (!loaded.package) return fail();
      components = loaded.package;
      const explicitlyExcluded = (path: string) =>
        excludedByTarget(path, config.components?.exclude) || excludedByTarget(path, excludeFor);
      // Even an unselected target's output is excluded from discovery.
      // It must not silently stand in for an author's file selection.
      if (standard || components.specVersion === "1.1.0") {
        for (const path of skippedDocuments.sort()) {
          if (explicitlyExcluded(path)) continue;
          diagnostics.push({
            code: "HN503",
            severity: "error",
            target: id,
            location: { file: path },
            message: `An automatically excluded project path hides ${path} in the source package.`,
            remediation:
              "Check the entry and all target output paths, including unselected targets. " +
              "To omit this file deliberately, match it in components.exclude or components.excludeFor.",
          });
        }
      }
      // An opaque command may import dependencies shipped by a previous build.
      // Require author intent after event selection, without traversing the skipped tree.
      if (loaded.package.specVersion === "1.1.0" && loaded.package.hooks?.length) {
        for (const path of skippedDependencies.sort()) {
          if (explicitlyExcluded(path)) continue;
          diagnostics.push({
            code: "HN503",
            severity: "error",
            target: id,
            location: { file: path },
            message: `The default exclusion of ${path} could remove a dependency of a selected hooks.json command.`,
            remediation:
              "Bundle required dependencies or supply them with components.materialize. " +
              "If the source directory can be omitted, explicitly match it in components.exclude or components.excludeFor. " +
              "Use components.exclude when supplying a replacement at the same path; excludeFor also filters provider output.",
          });
        }
      }
      const bridge = config.targets[id]!.hookBridge !== undefined;
      if (bridge && loaded.package.specVersion !== "1.1.0") {
        diagnostics.push({
          code: "HN501",
          severity: "error",
          target: id,
          message: "hookBridge requires an Agent Plugins 1.1.0 source package.",
        });
        return fail();
      }
      // Even without hooks, a 1.0 projector could pair its generated manifest
      // with a 1.1 mcp.json. Never silently downgrade the package.
      if (!standard && !direct && !bridge && loaded.package.specVersion !== "1.0.0") {
        const target = config.targets[id]!;
        const adapter = target.delivery === "package" ? adapterFor(id) : undefined;
        const control =
          adapter && target.delivery === "package"
            ? directAgentPluginCounterexample(
                adapter,
                target.version,
                (loaded.package.hooks ?? []).map((h) => h.event),
              )
            : undefined;
        const advice =
          adapter?.sessionBridge && !hasFatal(diagnostics)
            ? sessionBridgeAdvice(
                loaded.package,
                adapter,
                targetSpecFromConfig(id, target),
                config,
                materializationRoots,
              )
            : undefined;
        const rationale = [control?.rationale, advice?.rationale].filter(Boolean).join("\n  ");
        diagnostics.push({
          code: "HN503",
          severity: "error",
          target: id,
          location: { file: "plugin.json" },
          message: `Agent Plugins ${loaded.package.specVersion} requires a format target, verified direct consumption or an explicit verified package hookBridge.`,
          ...advice,
          ...(rationale && { rationale }),
        });
        return fail();
      }
      if (hasFatal(diagnostics)) return fail();
      packages.set(id, components);
      if (!standard && !direct && !bridge) sources.set(id, packageComponents(components));
      inventories.set(id, components.files.map((file) => file.path).sort());
      for (const path of [config.components.runtimePackage?.manifest, config.components.runtimePackage?.lockfile]) {
        if (path && excludedByTarget(path.replace(/^\.\//, ""), excludeFor))
          diagnostics.push({
            code: "HN501",
            severity: "error",
            target: id,
            message: `runtimePackage requires excluded input ${path}`,
          });
      }
    }
    if (!components) return fail();
    const union = new Map(
      [...packages.values()].flatMap((source) => source.files.map((file) => [file.path, file] as const)),
    );
    const sourceFiles = [...union.keys()].sort();
    let contentDigest = components.contentDigest;
    if (exclusions.size) {
      // 1.1 hashes in sourceFiles order even when no one target sees the
      // whole package. Only the legacy union used locale collation.
      const paths =
        components.specVersion === "1.0.0" ? [...union.keys()].sort((a, b) => a.localeCompare(b)) : sourceFiles;
      contentDigest = agentPluginContentDigest(paths.map((path) => union.get(path)!));
    }
    report.components = {
      root: relative(configDir, agentPluginRoot).replaceAll("\\", "/") || ".",
      specVersion: components.specVersion,
      targets: config.components.targets ?? Object.keys(config.targets),
      sourceFileCount: sourceFiles.length,
      sourceFiles,
      contentDigest,
    };

    // A name that matches no server forwards nothing. Warn rather than fail:
    // the usual cause is a server renamed in `mcp.json`, and a build that still
    // produces a working plugin for every other server should say so, not stop.
    const declared = Object.fromEntries(
      [...packages.values()].flatMap((source) => Object.entries(source.mcp?.mcpServers ?? {})),
    );
    const inert = Object.keys(config.components.mcpEnvironment ?? {})
      .map((name) => {
        const server = Object.hasOwn(declared, name) ? declared[name] : undefined;
        if (server === undefined) return { name, reason: "which mcp.json does not declare" };
        // Forwarding is a property of a spawned child. A remote server is
        // reached over a URL and has no environment to receive, so a
        // declaration on one is as inert as a name that matches nothing.
        return server.type === "stdio" ? undefined : { name, reason: `which is a ${server.type} server, not stdio` };
      })
      .filter((entry) => entry !== undefined)
      .sort((left, right) => left.name.localeCompare(right.name));
    for (const { name, reason } of inert) {
      diagnostics.push({
        code: "HN105",
        severity: "warn",
        component: "agent-plugin.mcp.stdio",
        message: `components.mcpEnvironment names ${JSON.stringify(name)}, ${reason}, so nothing is forwarded for it`,
      });
    }

    if (hasFatal(diagnostics)) return fail();
  }

  let componentSource: ProjectComponents | undefined;
  if (components) componentSource = sources.values().next().value;
  else if (config.components && (selectedPackageProjection || selectedProjectProjection)) {
    for (const id of selectedTargetIds) {
      if (!componentTargetIds.has(id) || !config.targets[id]) continue;
      const excludeFor = ownEntry(config.components.excludeFor, id);
      const loaded = await loadProjectComponents({
        ...(excludeFor === undefined ? {} : { excludeFor }),
        onExclude: (path) => recordExcluded(id, path),
        ...(config.components.skills === undefined
          ? {}
          : { skills: config.components.skills.map((p) => resolve(configDir, p)) }),
        ...(config.components.mcp === undefined ? {} : { mcp: resolve(configDir, config.components.mcp) }),
        ...(config.components.exclude === undefined ? {} : { exclude: config.components.exclude }),
        ...(config.components.executableFiles === undefined
          ? {}
          : { executableFiles: config.components.executableFiles }),
        ...(config.project === undefined ? {} : { projectRoot: resolve(configDir, config.project.root) }),
      });
      diagnostics.push(
        ...diagnosticsFromAgentPluginIssues(loaded.issues, {
          target: id,
          onInvalid: config.components.onInvalid ?? "error",
        }),
      );
      if (hasFatal(diagnostics)) return fail();
      componentSource = loaded.source;
      sources.set(id, loaded.source);
      inventories.set(
        id,
        [
          ...loaded.source.skills.flatMap((skill) => skill.files.map((file) => `${skill.name}/${file.path}`)),
          ...(loaded.source.mcp ? ["mcp.json"] : []),
        ].sort(),
      );
    }
  }
  let authoredSkills: AuthoredProjectSkill[] = [];
  if (sources.size) {
    const all = [...sources.values()];
    if (selectedProjectProjection && exclusions.size) {
      try {
        authoredSkills = await authoredExclusionSources(
          resolve(configDir, config.project?.root ?? "."),
          [...exclusions].flatMap(([id, exclusions]) => {
            const policy = adapterFor(id)?.skillInvocationPolicy;
            if (config.targets[id]?.delivery !== "project" || !policy) return [];
            return [
              {
                directories: [policy.destination, ...(policy.discoveryDirectories ?? [])],
                exclusions,
                sourceRoots:
                  config.components?.root === undefined
                    ? (config.components?.skills ?? []).map((path) => resolve(configDir, path))
                    : [resolve(configDir, config.components.root, "skills")],
              },
            ];
          }),
          all[0]!.origin,
          relative(resolve(configDir, config.project?.root ?? "."), configPath).replaceAll("\\", "/"),
        );
      } catch (error) {
        diagnostics.push({
          code: "HN501",
          severity: "error",
          message: `could not inspect authored exclusions: ${errorMessage(error)}`,
        });
        return fail();
      }
    }
    componentSource = {
      ...all[0]!,
      skills: [
        ...new Map(all.flatMap((source) => source.skills.map((skill) => [skill.name, skill] as const))).values(),
      ],
    };
  }
  if (componentSource !== undefined && (selectedPackageProjection || selectedProjectProjection))
    report.mcpServers = mcpServerCommands(componentSource.mcp?.config, componentSource.origin);
  if (config.components?.root === undefined && componentSource && selectedPackageProjection) {
    diagnostics.push({
      code: "HN501",
      severity: "error",
      message: "package delivery requires components.root with an Agent Plugins manifest",
    });
    return fail();
  }

  let entryPath: string | undefined;
  let authoredEntry: PluginIR | undefined;
  let ir: PluginIR;
  if (config.entry !== undefined) {
    report.source = config.entry;
    entryPath = resolve(configDir, config.entry);
    const sourceResult = await loadPluginSource(entryPath, options.evaluate);
    diagnostics.push(...sourceResult.diagnostics);
    if (!sourceResult.plugin) return fail();
    const irResult = buildPluginIR(sourceResult.plugin);
    diagnostics.push(...irResult.diagnostics.filter((item) => !diagnostics.includes(item)));
    if (!irResult.ir) return fail();
    authoredEntry = irResult.ir;
    ir = { ...authoredEntry };
    if (components !== undefined && sources.size > 0) {
      if (ir.version === undefined && components.manifest.version !== undefined) {
        ir.version = components.manifest.version;
      }
      if (ir.description === undefined && components.manifest.description !== undefined) {
        ir.description = components.manifest.description;
      }
    }
  } else {
    // No early return when nothing loaded (#207): a selection naming no
    // component target loads nothing, and only analysis says why.
    ir = {
      name: components?.manifest.name ?? "project-components",
      ...(components?.manifest.version === undefined ? {} : { version: components.manifest.version }),
      ...(components?.manifest.description === undefined ? {} : { description: components.manifest.description }),
      hooks: [],
    };
  }

  const analysis = analyzeCapabilities(ir, config, options.registry, options.targets, packages);
  diagnostics.push(...analysis.diagnostics);
  // Nothing to build. Analysis has reported why for any selection the schema
  // allows; a config that bypassed the schema must still not build an empty
  // success, so this stays even when analysis passes.
  if (entryPath === undefined && components === undefined && componentSource === undefined)
    return finish({ ok: false, report, analysis });
  if ((config.components?.accept ?? []).length > 0) {
    const declared = declaredShortfallIds(
      Object.entries(config.targets).flatMap(([id]) => {
        const adapter = adapterFor(id);
        return adapter === undefined ? [] : [adapter];
      }),
    );
    for (const accepted of config.components!.accept!) {
      if (declared.has(accepted)) continue;
      diagnostics.push({
        code: "HN501",
        severity: "error",
        message: `components.accept names ${JSON.stringify(accepted)}, which no configured target's adapter declares as a deviation, degradation, or omission.`,
        remediation: "use a qualified id as a build report or `hooknostic inspect` prints it, or remove the entry.",
      });
    }
  }
  const projectionResolutions = new Map<string, AgentPluginProjectionResolution>();
  const standardEntries = new Map<string, string>();
  for (const [id, target] of Object.entries(analysis.targets)) {
    const components = packages.get(id);
    if (target.format) {
      const standard = standardPlan(ir, config, target, components);
      // Capture the same declarations now: author-owned matchers and target
      // selectors can change while we await materialization and bundling.
      if (target.ok && entryPath && standard.groups.length)
        standardEntries.set(id, standardEntry(config, id, entryPath, ir.hooks));
      const row: BuildTargetReport = {
        format: target.format,
        specVersion: target.specVersion,
        standard,
        agentCompatibility: config.targets[id]!.checkAgainst ? "unverified" : "not checked",
        capabilities: target.counts,
        ...(target.fields.length ? { fields: target.fields } : {}),
        output: config.targets[id]!.output,
        status: target.ok ? "success" : "failed",
        ...(components?.mcp ? { mcpServers: mcpServerCommands(components.mcp, "package") } : {}),
      };
      report.targets[id] = row;
      if (target.ok && materializationDeclarations.length > 0) {
        // Catch identity conflicts, reserved paths and runtime collisions
        // before running a provider. Check actual bytes again below.
        const draft = standardArtifacts(
          standard,
          components,
          authoredEntry,
          standard.groups.length ? "" : undefined,
          [],
          materializationRoots,
        );
        diagnostics.push(...diagnosticsFromAgentPluginIssues(draft.issues, id));
        if (draft.package && standard.clients.length) {
          diagnostics.push(
            ...checkStandardClients(standard, ir, draft.package, config, id, options.registry, materializationRoots),
          );
        }
        if (draft.issues.length || standard.clients.some((client) => client.problems?.length)) row.status = "failed";
      }
      continue;
    }
    report.targets[id] = {
      status: target.ok ? "success" : "failed",
      adapter: target.adapter,
      requestedVersion: target.requestedVersion,
      output: config.targets[id]?.output ?? "",
      capabilities: target.counts,
      ...(target.fields.length === 0
        ? {}
        : {
            fields: target.fields.map(({ id, hookId, support, accepted }) => ({ id, hookId, support, accepted })),
          }),
    };
    if (
      components !== undefined &&
      config.targets[id]!.delivery === "package" &&
      (config.components!.targets ?? Object.keys(config.targets)).includes(id)
    ) {
      const spec = targetSpecFromConfig(id, config.targets[id]!);
      if (components.specVersion === "1.1.0") {
        const plan = config.targets[id]!.hookBridge
          ? planSessionBridge(components, authoredEntry, adapterFor(id)!, spec, config, materializationRoots)
          : planDirectPackage(
              components,
              authoredEntry,
              adapterFor(id)!,
              spec,
              config.components!,
              materializationRoots,
            );
        diagnostics.push(...plan.diagnostics);
        report.targets[id]!.projection = plan.report;
        if (!target.ok || hasFatal(plan.diagnostics)) plan.report.status = report.targets[id]!.status = "failed";
        continue;
      }
      const resolution = analyzeAgentPluginProjection(
        components,
        adapterFor(id)!,
        spec,
        config.components!.onUnsupported ?? "error",
        effectiveRuntimePackage(config.components!),
        effectiveCompatibility(config, id),
        config.components!.accept,
      );
      projectionResolutions.set(id, resolution);
      report.targets[id]!.projection = analyzedProjectionReport(
        components,
        resolution,
        adapterFor(id)!.agentPluginProjector?.namespace,
        effectiveRuntimePackage(config.components!) !== undefined,
      );
      if (hasFatal(resolution.diagnostics)) {
        diagnostics.push(...resolution.diagnostics);
        report.targets[id]!.status = "failed";
      }
    }
  }

  const layout = await validateOutputLayout({
    configPath,
    ...(entryPath === undefined ? {} : { entryPath }),
    config,
    selectedTargets: Object.keys(analysis.targets),
    protectedPaths: [
      ...(config.components?.skills ?? []).map((path) => resolve(configDir, path)),
      ...(config.components?.mcp ? [resolve(configDir, config.components.mcp)] : []),
      ...(config.project
        ? [
            ...["integration.json", "transaction.json", "sync.lock", "recovery.lock", "staging", "data"].map((path) =>
              resolve(configDir, config.project!.root, ".hooknostic", path),
            ),
            ...Object.entries(config.targets).flatMap(([name]) =>
              (adapterFor(name)?.projectPaths ?? []).map((path) => resolve(configDir, config.project!.root, path)),
            ),
          ]
        : []),
    ],
  });
  diagnostics.push(...layout.diagnostics);
  for (const diagnostic of layout.diagnostics) {
    if (diagnostic.target && report.targets[diagnostic.target]) report.targets[diagnostic.target]!.status = "failed";
  }
  const markUnbuilt = (status: "failed" | "skipped") => {
    for (const target of Object.values(report.targets)) {
      if (target.status === "success") target.status = status;
      if (target.projection?.status === "success") target.projection.status = status;
    }
  };
  const failBeforeGeneration = () => {
    // A 1.1 plan still needs its final inventory and any client checks.
    // Older selections report each target's capability verdict at this point.
    if (exportsStandard || components?.specVersion === "1.1.0") markUnbuilt("skipped");
    return finish({ ok: false, report, analysis });
  };
  if (!analysis.ok || hasFatal(diagnostics)) return failBeforeGeneration();

  // A configured materializer is the one build-faithful side effect of a
  // dry-run build. Diagnostic callers can disable provider execution; otherwise
  // run it only after analysis and layout validation have established that a
  // selected package projection can consume the result. The installed bytes stay
  // in memory and are placed by each projector; the package root remains
  // read-only input (ADR-0011).
  if ((options.executeMaterializers ?? true) && materializationDeclarations.length > 0) {
    const agentPluginRoot = resolve(configDir, config.components!.root!);
    let staging: string | undefined;
    let materializationPhase = "temporary staging setup";
    try {
      staging = await mkdtemp(join(tmpdir(), "hooknostic-materialize-"));
      materializationPhase = "execution";
      const result = await materializePackages({
        root: agentPluginRoot,
        staging,
        declarations: materializationDeclarations,
      });
      for (const problem of result.problems) diagnostics.push({ code: "HN501", severity: "error", message: problem });
      materializedTrees = result.trees;
      for (const [id, source] of packages) {
        if (config.targets[id]!.delivery === "project") continue;
        for (const problem of materializedSourceCollisionProblems(targetTrees(id), source.files))
          diagnostics.push({ code: "HN501", severity: "error", target: id, message: problem });
      }
    } catch (error) {
      diagnostics.push({
        code: "HN301",
        severity: "error",
        message: `package materialization ${materializationPhase} failed: ${errorMessage(error)}`,
        remediation:
          materializationPhase === "temporary staging setup"
            ? "check permissions and free space in the system temporary directory."
            : "check the materializer provider and the system temporary directory, then retry.",
      });
      markUnbuilt("failed");
      return finish({ ok: false, report, analysis });
    } finally {
      if (staging !== undefined) {
        try {
          await rm(staging, { recursive: true, force: true });
        } catch (error) {
          diagnostics.push({
            code: "HN301",
            severity: "warn",
            message: `could not remove temporary materialization directory ${JSON.stringify(staging)}: ${errorMessage(error)}`,
            remediation: "remove the temporary directory manually when it is no longer in use.",
          });
        }
      }
    }
    if (hasFatal(diagnostics)) {
      markUnbuilt("failed");
      return finish({ ok: false, report, analysis });
    }

    for (const [id, components] of packages) {
      if (config.targets[id]!.delivery === "project") continue;
      if (!components.mcp) continue;
      const materializedFiles: AgentPluginFile[] = targetTrees(id).flatMap((tree) =>
        tree.files.map((file) => ({
          path: `${tree.into}/${file.path}`,
          contents: file.contents,
          mode: file.mode,
        })),
      );
      const materializedPaths = new Set(materializedFiles.map((file) => file.path));
      const commandIssues = validateContainedCommands(components.mcp, [...components.files, ...materializedFiles], {
        materializedPaths,
      });
      diagnostics.push(
        ...diagnosticsFromAgentPluginIssues(commandIssues, {
          target: id,
          onInvalid: config.components?.onInvalid ?? "error",
        }),
      );
      report.mcpServers = mcpServerCommands(components.mcp, "package");
      if (config.targets[id]!.format) report.targets[id]!.mcpServers = report.mcpServers;
      if (hasFatal(diagnostics)) {
        markUnbuilt("failed");
        return finish({ ok: false, report, analysis });
      }
    }
  }

  // The first pass above is a side-effect gate: it prevents a provider from
  // running for an invalid target. Finalize projection diagnostics and counts
  // only after deferred commands have been checked against the materialized
  // tree, so warn-policy omissions cannot leave stale component reports.
  if (components !== undefined) {
    for (const [id] of Object.entries(analysis.targets)) {
      const components = packages.get(id);
      if (!components || components.specVersion === "1.1.0") continue;
      if (
        config.targets[id]!.delivery !== "package" ||
        !(config.components!.targets ?? Object.keys(config.targets)).includes(id) ||
        report.targets[id]!.status !== "success"
      ) {
        continue;
      }
      const spec = targetSpecFromConfig(id, config.targets[id]!);
      const resolution = analyzeAgentPluginProjection(
        components,
        adapterFor(id)!,
        spec,
        config.components!.onUnsupported ?? "error",
        effectiveRuntimePackage(config.components!),
        effectiveCompatibility(config, id),
        config.components!.accept,
      );
      projectionResolutions.set(id, resolution);
      diagnostics.push(...resolution.diagnostics);
      report.targets[id]!.projection = analyzedProjectionReport(
        components,
        resolution,
        adapterFor(id)!.agentPluginProjector?.namespace,
        effectiveRuntimePackage(config.components!) !== undefined,
      );
      if (hasFatal(resolution.diagnostics)) report.targets[id]!.status = "failed";
    }
  }
  if (hasFatal(diagnostics)) return failBeforeGeneration();

  // A dry run (`hooknostic check`) performs every generation step — bundling,
  // compilation, Agent Plugin projection, artifact validation — in memory so
  // that anything `build` would reject before touching its outputs is reported
  // now. Only output staging and the commit are skipped; package materialization
  // may still use a provider command's network and cache. A write the target
  // filesystem itself refuses (path length, reserved names) is the one failure
  // only `build` can report.
  const dryRun = options.dryRun === true;
  const runtimePolicy = effectiveRuntime(config);
  // The project's SDK, found as HN110 and doctor find it, so an SDK that only
  // NODE_PATH reaches never stands in for it (#258).
  //
  // A latent hazard under another install's Plug'n'Play runtime -- `yarn dlx`,
  // which ADR-0041 leaves unsupported. This Node resolution from the project is
  // not gated by anotherInstallsPnpRuntime, as HN110's lookup is (#216), so it
  // may load the project's PnP API beside that runtime; a later first-time Node
  // resolution from an archive both list in Yarn's global cache would then fail
  // with "controlled by multiple pnpapi instances". Whether this call is what
  // leaves the project's API loaded under dlx is unconfirmed (#268); the MCP
  // launcher avoids the failure by asking only the CLI's own API (#224). The
  // call can't simply be skipped there: the CLI's shims keep @hooknostic/sdk
  // external, and this alias points them at the project's SDK. A fix is a
  // lookup through esbuild's resolver, with any future `yarn dlx` support.
  const projectSdk = config.entry === undefined ? undefined : projectSdkEntry(configDir);
  const outputFor = (target: string) => layout.outputs.find((entry) => entry.target === target);
  const staged: { key: string; target?: string; kind?: "directory" | "file"; stagingDir: string; outputDir: string }[] =
    [];
  /** Outputs a successful target will replace, whether or not this run stages. */
  const planned: NonNullable<BuildResult["plan"]> = [];
  const failUncommitted = (): BuildResult => {
    // Under a dry run nothing would have been committed anyway; leave each
    // target's own verdict intact so `check` reports per-target results.
    if (dryRun) return finish({ ok: false, report, analysis });
    markUnbuilt("skipped");
    return finish({ ok: false, report, analysis });
  };

  let stagingRoot: string | undefined;
  if (!dryRun) {
    try {
      stagingRoot = await mkdtemp(join(configDir, ".hooknostic-staging-"));
    } catch (error) {
      diagnostics.push({
        code: "HN301",
        severity: "error",
        message: `could not create the staging directory: ${errorMessage(error)}`,
        remediation: "check permissions and free space in the directory containing hooknostic.config.ts.",
      });
      return failUncommitted();
    }
  }

  const mainGuardTargets: string[] = [];
  const bundleMessages = new Set<string>();
  const bundleFor = async (id: string, source: string, adapter?: HarnessAdapter) => {
    // The standard shim and native shims use the same project SDK. bundleRuntime
    // adds its /schemas sibling and lets those schemas fall back to our Zod.
    const alias = {
      ...adapter?.shimAliases?.(),
      ...(projectSdk === undefined ? {} : { "@hooknostic/sdk": projectSdk }),
      ...options.evaluate?.alias,
    };
    const bundle = await bundleRuntime({
      source,
      resolveDir: configDir,
      ...(Object.keys(alias).length === 0 ? {} : { alias }),
    });
    for (const diagnostic of bundle.diagnostics) {
      if (bundleMessages.has(diagnostic.message)) continue;
      bundleMessages.add(diagnostic.message);
      diagnostics.push(diagnostic);
    }
    if ((!adapter || adapter.shimExecution === "command") && bundleHasMainModuleGuard(bundle.code))
      mainGuardTargets.push(id);
    return bundle;
  };
  // HN504 has one cause for every target, though each may name another module.
  let pnpRuntimeReported = false;
  try {
    const skillPolicyPlans: ReturnType<typeof planProjectSkillPolicies> =
      componentSource === undefined
        ? new Map()
        : planProjectSkillPolicies(
            componentSource,
            resolve(configDir, config.project?.root ?? "."),
            Object.keys(analysis.targets).flatMap((id) => {
              if (config.targets[id]!.delivery !== "project") return [];
              const spec = targetSpecFromConfig(id, config.targets[id]!);
              const adapter = adapterFor(id)!;
              const matrix = resolveAgentPluginProjection(spec, {
                profiles: adapter.projectComponentProfiles ?? [],
              }).matrix;
              const exclude = ownEntry(config.components?.excludeFor, id);
              return [
                {
                  id,
                  adapter: adapter.id,
                  componentsSelected: (config.components?.targets ?? Object.keys(config.targets)).includes(id),
                  ...(sources.get(id) === undefined ? {} : { source: sources.get(id)! }),
                  ...(exclude === undefined ? {} : { exclude }),
                  ...adapter.skillInvocationPolicy,
                  ...(matrix?.[SKILL_INVOCATION_POLICY] === undefined
                    ? {}
                    : { support: matrix[SKILL_INVOCATION_POLICY] }),
                },
              ];
            }),
            {
              onUnsupported: config.components?.onUnsupported ?? "error",
              authoredSkills,
              ...(config.components?.accept === undefined ? {} : { accept: config.components.accept }),
            },
          );
    for (const id of Object.keys(analysis.targets)) {
      const components = packages.get(id);
      const targetConfig = config.targets[id]!;
      const target = report.targets[id]!;
      const hookArtifacts: GeneratedArtifact[] = [];
      let phase = "generation";
      const targetDiagnosticStart = diagnostics.length;
      const hasTargetFatal = () => hasFatal(diagnostics.slice(targetDiagnosticStart));
      const deferredRoots = components && options.executeMaterializers === false && dryRun ? materializationRoots : [];
      const materializedFiles = () =>
        components
          ? targetTrees(id).flatMap((tree) =>
              tree.files.map((file) => ({ ...file, path: `${tree.into}/${file.path}` })),
            )
          : [];
      const stage = async (
        artifacts: GeneratedArtifact[],
        directories: readonly string[],
        integration?: ProjectIntegration,
      ) => {
        const outputDir = outputFor(id)!.outputDir;
        planned.push({
          target: id,
          outputDir,
          artifacts,
          directories,
          ...(integration === undefined ? {} : { integration }),
        });
        if (stagingRoot === undefined) return;
        phase = "staging";
        const stagingDir = await writeArtifacts(stagingRoot, artifacts, directories);
        staged.push({ key: id, target: id, stagingDir, outputDir });
      };
      try {
        if (targetConfig.format) {
          const plan = target.standard!;
          let runtime: string | undefined;
          const entry = standardEntries.get(id);
          if (entry !== undefined) {
            phase = "bundling";
            runtime = (await bundleFor(id, entry)).code;
          }
          phase = "Agent Plugins export";
          const output = standardArtifacts(
            plan,
            components,
            authoredEntry,
            runtime,
            materializedFiles(),
            deferredRoots,
          );
          diagnostics.push(...diagnosticsFromAgentPluginIssues(output.issues, id));
          diagnostics.push(
            ...validateGeneratedArtifacts(
              output.files,
              { adapterId: targetConfig.format, target: id },
              output.directories,
            ),
          );
          if (!hasTargetFatal() && output.package) {
            plan.contentDigest = artifactDigest(output.files, output.directories);
            if (plan.clients.length) {
              diagnostics.push(
                ...checkStandardClients(plan, ir, output.package, config, id, options.registry, deferredRoots),
              );
              if (!hasTargetFatal() && !deferredRoots.length) target.agentCompatibility = "checked";
            }
          }
          if (hasTargetFatal()) {
            target.status = "failed";
            continue;
          }
          target.artifacts = output.files.map((file) => file.path);
          await stage(output.files, output.directories);
          continue;
        }
        const adapter = adapterFor(id)!;
        const spec: TargetSpec = targetSpecFromConfig(id, targetConfig);
        const packageHooks = target.projection?.bridge ?? target.projection?.direct;
        if (entryPath !== undefined && packageHooks?.native.length !== 0) {
          if (!adapter.shimEntry)
            throw new Error(`adapter ${JSON.stringify(adapter.id)} does not provide a shim entry`);
          phase = "bundling";
          const resolved = adapter.capabilities(spec);
          const compatibility = effectiveCompatibility(config, id);
          const pluginRootOffset =
            components !== undefined &&
            config.components?.root !== undefined &&
            (config.components.targets ?? Object.keys(config.targets)).includes(id)
              ? hookPluginRootOffset(
                  adapter,
                  targetConfig,
                  outputFor(id)!.outputDir,
                  resolve(configDir, config.components.root),
                )
              : undefined;
          const bundle = await bundleFor(
            id,
            adapter.shimEntry({
              targetId: id,
              entryImportPath: entryPath.replaceAll("\\", "/"),
              capabilities: levelsFromMatrix(resolved.matrix ?? {}),
              minimumCapabilityLevel: compatibility.minimum,
              policy: dispatcherRuntimePolicy(runtimePolicy),
              targetRange: spec.version,
              // The hooks `compile` is handed below: one IR for both.
              hooks: ir.hooks,
              ...(pluginRootOffset === undefined ? {} : { pluginRootOffset }),
            }),
            adapter,
          );
          phase = "generation";
          const compileWarnings: Diagnostic[] = [];
          hookArtifacts.push(
            ...(await adapter.compile(ir, spec, bundle, {
              runtime: runtimePolicy,
              // Always a warning, whatever the configuration (HN111).
              warn: (warning) => compileWarnings.push({ ...warning, severity: "warn", target: id }),
            })),
          );
          // Only for a compile that emitted something: one that threw is HN301.
          diagnostics.push(...compileWarnings);
        }

        let artifacts = hookArtifacts;
        let directories: readonly string[] = [];
        let projectionCopiedPaths: ReadonlySet<string> | undefined;
        if (components?.specVersion === "1.1.0") {
          const report = target.projection!;
          let output;
          if (report.bridge) {
            phase = "Agent Plugins translation";
            const prepared = prepareSessionBridge(
              components,
              authoredEntry,
              adapter.sessionBridge!,
              spec,
              report,
              hookArtifacts,
              materializedFiles(),
              deferredRoots,
            );
            diagnostics.push(...prepared.diagnostics);
            if (prepared.entry === undefined) {
              target.status = report.status = "failed";
              continue;
            }
            output = prepared.emit(await bundleFor(id, prepared.entry));
          } else {
            phase = "direct Agent Plugins delivery";
            output = emitDirectPackage(
              components,
              authoredEntry,
              adapter,
              spec,
              report,
              hookArtifacts,
              materializedFiles(),
              deferredRoots,
            );
            diagnostics.push(...output.diagnostics);
          }
          if (hasTargetFatal()) {
            target.status = report.status = "failed";
            continue;
          }
          artifacts = output.files;
          directories = output.directories;
          projectionCopiedPaths = new Set(output.copied);
          report.copiedFileCount = projectionCopiedPaths.size;
          report.contentDigest = artifactDigest(artifacts, directories);
          if (directories.length) report.directories = directories;
        } else if (
          components !== undefined &&
          config.targets[id]!.delivery === "package" &&
          (config.components!.targets ?? Object.keys(config.targets)).includes(id)
        ) {
          phase = "Agent Plugin projection";
          const projector = adapter.agentPluginProjector;
          // Analysis already fails a projection target whose adapter has no
          // projector, so this is unreachable; keep it a hard failure rather
          // than a silently empty output if that invariant ever slips.
          if (projector === undefined)
            throw new Error(`adapter ${JSON.stringify(adapter.id)} has no Agent Plugin projector`);
          const runtimePackage = effectiveRuntimePackage(config.components!);
          const plan = await projector.project(components, {
            target: spec,
            hookArtifacts,
            ...(runtimePackage === undefined ? {} : { runtimePackage }),
            ...(materializedTrees.length === 0 ? {} : { materializedTrees: targetTrees(id) }),
            support: projectionResolutions.get(id)?.matrix ?? {},
            onUnsupported: config.components!.onUnsupported ?? "error",
            ...(config.components!.accept === undefined ? {} : { accept: config.components!.accept }),
            ...(config.components!.mcpEnvironment === undefined
              ? {}
              : { mcpEnvironment: config.components!.mcpEnvironment }),
          });
          const projectedDiagnostics = [
            ...diagnosticsFromAgentPluginIssues(plan.issues, id),
            ...diagnosticsFromAgentPluginDeviations(plan.summary.deviations ?? [], {
              target: id,
              adapter: adapter.id,
              onDeviation: config.components!.onDeviation ?? "warn",
              support: projectionResolutions.get(id)?.matrix ?? {},
              ...(config.components!.accept === undefined ? {} : { accept: config.components!.accept }),
            }),
            ...diagnosticsFromAgentPluginDegradations(plan.summary.degradations ?? [], {
              target: id,
              adapter: adapter.id,
              onDegraded: config.components!.onDegraded ?? "error",
              support: projectionResolutions.get(id)?.matrix ?? {},
              ...(config.components!.accept === undefined ? {} : { accept: config.components!.accept }),
            }),
            // A warning: the key arrives everywhere but Windows, and the
            // consumer's platform is unknown here.
            ...launcherEnvironmentDiagnostics(id, plan.launcherServers ?? []),
          ];
          diagnostics.push(...projectedDiagnostics);
          if (hasFatal(projectedDiagnostics)) {
            target.status = "failed";
            target.projection = {
              status: "failed",
              components: {},
              omissions: plan.summary.omissions,
              deviations: qualifiedDeviations(adapter.id, plan.summary.deviations),
              ...degradationReport(adapter.id, plan.summary.degradations),
            };
            continue;
          }
          if (plan.files.length === 0) {
            // A projected package always carries at least its native manifest;
            // an empty plan means the projector produced nothing to install.
            diagnostics.push({
              code: "HN301",
              severity: "error",
              target: id,
              message: `Agent Plugin projection for ${JSON.stringify(id)} produced no artifacts.`,
              remediation: "remove the target from components.targets or report the projector defect.",
            });
            target.status = "failed";
            target.projection = { status: "failed", components: {}, omissions: plan.summary.omissions };
            continue;
          }
          // The projected package replaces the compiled artifacts wholesale, so
          // it is also the harness's hook channel and has to carry every hook
          // artifact through. Verified rather than trusted: a projector that
          // dropped one would install a package that looks complete and runs no
          // hooks, with nothing else in the build to notice.
          const projected = new Set(plan.files.map((file) => file.path));
          const dropped = hookArtifacts.map((artifact) => artifact.path).filter((path) => !projected.has(path));
          if (dropped.length > 0) {
            diagnostics.push({
              code: "HN301",
              severity: "error",
              target: id,
              message: `Agent Plugin projection for ${JSON.stringify(id)} dropped compiled hook artifacts: ${dropped.map((path) => JSON.stringify(path)).join(", ")}.`,
              remediation: "report the projector defect; a projected package must carry context.hookArtifacts.",
            });
            target.status = "failed";
            target.projection = { status: "failed", components: {}, omissions: plan.summary.omissions };
            continue;
          }
          artifacts = plan.files;
          directories = plan.directories ?? [];
          projectionCopiedPaths = new Set(plan.summary.copiedPaths);
          target.projection = projectionReport(
            projectionResolutions.get(id)!,
            plan.summary,
            artifacts,
            directories,
            adapter.id,
          );
        }

        let integration: ProjectIntegration | undefined;
        if (targetConfig.delivery === "project" && config.project) {
          if (!adapter.projectIntegration) throw new Error(`adapter ${adapter.id} has no project integrator`);
          const root = resolve(configDir, config.project.root);
          const output = relative(root, outputFor(id)!.outputDir).replaceAll("\\", "/");
          const configFromRoot = relative(root, configPath).replaceAll("\\", "/");
          await projectPath(root, configFromRoot);
          await projectPath(root, output);
          integration = adapter.projectIntegration(artifacts, output, configFromRoot);
          const componentsSelected = (config.components?.targets ?? Object.keys(config.targets)).includes(id);
          if (componentSource && (componentsSelected || skillPolicyPlans.has(id))) {
            const policyPlan = skillPolicyPlans.get(id);
            const projectSource: ProjectComponents = componentsSelected
              ? {
                  ...(sources.get(id) ?? componentSource),
                  skills: policyPlan?.discovered ?? sources.get(id)?.skills ?? componentSource.skills,
                }
              : {
                  origin: componentSource.origin,
                  skills:
                    policyPlan?.discovered ??
                    componentSource.skills.filter((skill) => skill.policy?.allowImplicitInvocation !== undefined),
                };
            if (!adapter.projectComponents)
              throw new Error(`adapter ${adapter.id} has no project component integrator`);
            const support = resolveAgentPluginProjection(spec, { profiles: adapter.projectComponentProfiles ?? [] });
            diagnostics.push(...support.diagnostics);
            if (!support.matrix)
              throw new Error("project component support is unavailable for the configured version range");
            const selected = applyProjectMcpOverrides(
              policyPlan?.source ?? projectSource,
              componentsSelected ? ownEntry(config.components?.mcpOverrides, id) : undefined,
            );
            for (const message of selected.errors) {
              diagnostics.push({ code: "HN501", severity: "error", target: id, message });
            }
            if (
              Object.keys(selected.startupTimeoutMs).length > 0 &&
              adapter.projectMcpOptions?.startupTimeoutMs !== true
            ) {
              diagnostics.push({
                code: "HN205",
                severity: "error",
                target: id,
                message: `adapter ${JSON.stringify(adapter.id)} cannot represent project MCP startup timeouts`,
              });
            }
            // No silent drop: a target without a per-server switch would leave OAuth
            // auto-detection on for a server its author declared header-only.
            if (selected.oauthDisabledServers.length > 0 && adapter.projectMcpOptions?.oauthOptOut !== true) {
              diagnostics.push({
                code: "HN205",
                severity: "error",
                target: id,
                message: `adapter ${JSON.stringify(adapter.id)} cannot turn OAuth auto-detection off for a project MCP server: it declares no per-server switch, so remove oauth from this target's override`,
              });
            }
            if (hasTargetFatal()) {
              target.status = "failed";
              continue;
            }
            const selectedSource = selected.source;
            const counts: AgentPluginTargetReport["components"] = {};
            const omissions: AgentPluginTargetReport["omissions"] = [...(policyPlan?.selection.omissions ?? [])];
            diagnostics.push(...diagnosticsFromAgentPluginIssues(policyPlan?.selection.issues ?? [], id));
            const count = (component: AgentPluginComponentId, discovered: number): boolean => {
              if (!discovered) return true;
              const cell = support.matrix![component];
              const supported = cell !== undefined && cell.level !== "unsupported";
              counts[component] = {
                support: cell?.level ?? "unsupported",
                discovered,
                emitted: supported ? discovered : 0,
                skipped: supported ? 0 : discovered,
              };
              if (!supported) {
                const reason = cell?.rationale ?? "component has no project delivery representation";
                omissions.push({ component, reason });
                diagnostics.push(
                  unsupportedComponentDiagnostic({
                    adapter: adapter.id,
                    target: id,
                    component,
                    ...(cell === undefined ? {} : { support: cell }),
                    onUnsupported: config.components?.onUnsupported ?? "error",
                    ...(config.components?.accept === undefined ? {} : { accept: config.components.accept }),
                    reason,
                  }),
                );
              }
              if (supported) {
                const policy = effectiveCompatibility(config, id);
                if (!meetsMinimum(cell.level, policy.minimum))
                  diagnostics.push({
                    code: "HN206",
                    severity: policy.onBelowMinimum,
                    target: id,
                    component,
                    support: cell.level,
                    message: `${component} project support ${cell.level} is below ${policy.minimum}`,
                  });
              }
              return supported;
            };
            const observedNames = new Set(
              adapter.skillInvocationPolicy?.destination === undefined
                ? selectedSource.skills.map((skill) => skill.name)
                : (policyPlan?.observed.map((copy) => copy.skill.name) ??
                    selectedSource.skills.map((skill) => skill.name)),
            );
            if (!count("agent-plugin.skills", observedNames.size)) {
              selectedSource.skills = [];
              observedNames.clear();
            }
            if (projectSource.skills.length) {
              const emitted = observedNames.size;
              counts["agent-plugin.skills"] = {
                support: support.matrix["agent-plugin.skills"]?.level ?? "unsupported",
                discovered: projectSource.skills.length,
                emitted,
                skipped: projectSource.skills.length - emitted,
              };
            }
            const declaredPolicies = skillPolicyCount(projectSource.skills);
            if (declaredPolicies) {
              const applied = [...observedNames].filter((name) => policyPlan?.selection.applied.has(name)).length;
              counts[SKILL_INVOCATION_POLICY] = {
                support: support.matrix[SKILL_INVOCATION_POLICY]?.level ?? "unsupported",
                discovered: declaredPolicies,
                emitted: applied,
                skipped: declaredPolicies - applied,
              };
              const cell = support.matrix[SKILL_INVOCATION_POLICY];
              const compatibility = effectiveCompatibility(config, id);
              if (applied && cell && !meetsMinimum(cell.level, compatibility.minimum))
                diagnostics.push({
                  code: "HN206",
                  severity: compatibility.onBelowMinimum,
                  target: id,
                  component: SKILL_INVOCATION_POLICY,
                  support: cell.level,
                  message: `${SKILL_INVOCATION_POLICY} project support ${cell.level} is below ${compatibility.minimum}`,
                });
            }
            for (const type of ["stdio", "streamable-http", "sse"] as const) {
              const servers = Object.entries(selectedSource.mcp?.config.mcpServers ?? {}).filter(
                ([, server]) => server.type === type,
              );
              if (!count(`agent-plugin.mcp.${type}`, servers.length))
                for (const [name] of servers) delete selectedSource.mcp!.config.mcpServers[name];
            }
            for (const [name, server] of Object.entries(selectedSource.mcp?.config.mcpServers ?? {})) {
              if (server.type !== "stdio") continue;
              const cwdIsPortable =
                selectedSource.origin === "direct"
                  ? await validDirectProjectCwd(server.cwd, selectedSource.mcp!.root, root)
                  : classifyStdioCwd(server.cwd) !== undefined;
              if (!hasUnportableCommandPath(server.command) && cwdIsPortable) continue;
              const reason = `MCP server ${name} has unsupported portable command or working-directory semantics`;
              diagnostics.push({
                code: "HN205",
                severity: config.components?.onUnsupported ?? "error",
                target: id,
                component: "agent-plugin.mcp.stdio",
                message: reason,
              });
              omissions.push({ component: "agent-plugin.mcp.stdio", reason });
              delete selectedSource.mcp!.config.mcpServers[name];
              const counted = counts["agent-plugin.mcp.stdio"]!;
              counted.emitted--;
              counted.skipped++;
            }
            count(
              "agent-plugin.runtime-package",
              !componentsSelected ||
                config.components === undefined ||
                effectiveRuntimePackage(config.components) === undefined
                ? 0
                : 1,
            );
            const namespace = adapter.agentPluginProjector?.namespace;
            count(
              "agent-plugin.client-extension.files",
              componentsSelected && components && namespace
                ? components.files.filter((file) => file.path.startsWith(namespace + "/")).length +
                    (components.manifest.extensions?.[namespace] ? 1 : 0)
                : 0,
            );
            target.project = { components: counts, omissions, guidance: [] };
            if (hasTargetFatal()) {
              target.status = "failed";
              continue;
            }
            const projectCwdServers = [
              ...new Set([
                ...selected.projectCwdServers,
                ...Object.entries(selectedSource.mcp?.config.mcpServers ?? {}).flatMap(([name, server]) =>
                  server.type === "stdio" && classifyStdioCwd(server.cwd) === undefined ? [name] : [],
                ),
              ]),
            ];
            const projected = await adapter.projectComponents(selectedSource, root, output, configFromRoot, {
              ...(Object.keys(selected.startupTimeoutMs).length === 0
                ? {}
                : { mcpStartupTimeoutMs: selected.startupTimeoutMs }),
              ...(projectCwdServers.length === 0 ? {} : { mcpProjectCwdServers: projectCwdServers }),
              ...(selected.oauthDisabledServers.length === 0
                ? {}
                : { mcpOAuthDisabledServers: selected.oauthDisabledServers }),
              ...(config.components?.mcpEnvironment === undefined
                ? {}
                : { mcpEnvironment: config.components.mcpEnvironment }),
              support: support.matrix,
              ...(policyPlan === undefined ? {} : { invocationPolicies: policyPlan.invocationPolicies }),
            });
            projected.degradations = [...(projected.degradations ?? []), ...(policyPlan?.selection.degradations ?? [])];
            for (const exposure of policyPlan?.exposures ?? []) {
              const record = exclusions.get(id)!;
              const existing = record.matches.find(
                (match) => exposure.path === match.path || exposure.path.startsWith(match.path + "/"),
              );
              if (existing) existing.status = "exposed";
              if (
                !record.matches.some(
                  (match) => match.path === exposure.path && match.nativePath === exposure.nativePath,
                )
              )
                record.matches.push({ ...exposure, component: "agent-plugin.skills", status: "exposed", reader: id });
              projected.degradations.push({
                id: "skill-exclusion-unenforced",
                component: "agent-plugin.skills",
                name: exposure.name,
                path: exposure.nativePath,
                reason: `Target ${JSON.stringify(id)} excludes ${JSON.stringify(exposure.path)}, but discovers it at ${JSON.stringify(exposure.nativePath)} from ${JSON.stringify(exposure.writer)}.`,
              });
            }
            projected.omittedFiles = policyPlan?.omittedFiles ?? [];
            // Not an omission: the skill is delivered, in place, and counting
            // it as skipped would misreport a component that is present. Warn,
            // never `onUnsupported`, because the same declaration is usually
            // live on the targets whose destination is not this source.
            if ((projected.unappliedModes ?? []).length > 0) {
              const entries = (projected.unappliedModes ?? [])
                .map((mode) => JSON.stringify(`${mode.skill}/${mode.path}`))
                .join(", ");
              diagnostics.push({
                code: "HN104",
                severity: "warn",
                target: id,
                component: "agent-plugin.skills",
                message:
                  `components.executableFiles ${entries} names a file this target discovers in place, so its ` +
                  `mode is left as checked in; set the executable bit on the source instead, or move the skill ` +
                  `outside the destination for Hooknostic to own it`,
              });
            }
            for (const omission of projected.omissions ?? []) {
              diagnostics.push({
                code: "HN205",
                severity: config.components?.onUnsupported ?? "error",
                target: id,
                component: omission.component,
                message: omission.reason,
              });
              omissions.push(omission);
              const counted = counts[omission.component];
              if (counted !== undefined && counted.emitted > 0) {
                counted.emitted--;
                counted.skipped++;
              }
            }
            diagnostics.push(
              ...diagnosticsFromAgentPluginDeviations(projected.deviations ?? [], {
                target: id,
                adapter: adapter.id,
                onDeviation: config.components?.onDeviation ?? "warn",
                support: support.matrix,
                ...(config.components?.accept === undefined ? {} : { accept: config.components.accept }),
              }),
              ...diagnosticsFromAgentPluginDegradations(projected.degradations ?? [], {
                target: id,
                adapter: adapter.id,
                onDegraded: config.components?.onDegraded ?? "error",
                support: support.matrix,
                ...(config.components?.accept === undefined ? {} : { accept: config.components.accept }),
              }),
              // A direct source is the file components.mcp names, as the
              // config writes it; a package's is its mcp.json.
              ...launcherEnvironmentDiagnostics(
                id,
                projected.launcherServers ?? [],
                selectedSource.origin === "direct" && config.components?.mcp !== undefined
                  ? directMcpSourceLocation(configDir, config.components.mcp)
                  : "mcp.json",
              ),
            );
            target.project = {
              components: counts,
              omissions,
              deviations: qualifiedDeviations(adapter.id, projected.deviations),
              ...degradationReport(adapter.id, projected.degradations),
              guidance: projected.guidance,
            };
            if (hasTargetFatal()) {
              target.status = "failed";
              continue;
            }
            integration.files.push(...projected.files);
            integration.entries.push(...projected.entries);
            integration.guidance.push(...projected.guidance);
            integration.absent = [...(integration.absent ?? []), ...(projected.absent ?? [])];
            integration.discoveryFallbacks = [
              ...(integration.discoveryFallbacks ?? []),
              ...(projected.discoveryFallbacks ?? []),
            ];
            integration.omittedFiles = [...(integration.omittedFiles ?? []), ...(projected.omittedFiles ?? [])];
            integration.relinquishFiles = [
              ...(integration.relinquishFiles ?? []),
              ...(projected.relinquishFiles ?? []),
            ];
            integration.relinquishPrefixes = [
              ...(integration.relinquishPrefixes ?? []),
              ...(projected.relinquishPrefixes ?? []),
            ];
          }
          for (const destination of [...integration.files, ...integration.entries])
            await projectPath(root, destination.path);
          for (const file of integration.files) {
            if (file.path.startsWith(output + "/"))
              artifacts.push({
                path: file.path.slice(output.length + 1),
                contents: file.contents,
                ...(file.mode === undefined ? {} : { mode: file.mode }),
              });
          }
          integration.files = integration.files.filter((file) => !file.path.startsWith(output + "/"));
        }

        phase = "validation";
        // Analysis already failed any target whose adapter does not declare
        // `publishesNpmPackage`, so an npmName reaching this point belongs to
        // an adapter that claims to publish under it. This confirms the claim
        // against what was actually emitted: a mismatch here is the adapter
        // breaking its own declaration, not a configuration problem, and the
        // remediation says so rather than sending the author to a different
        // harness that does exactly what this one claims to.
        if (spec.npmName !== undefined) {
          const manifest = artifacts.find((artifact) => artifact.path === "package.json");
          const coordinate = manifest === undefined ? undefined : npmManifestCoordinate(manifest.contents);
          const declared = coordinate?.ok === true && typeof coordinate.name === "string" ? coordinate.name : undefined;
          if (declared !== spec.npmName) {
            diagnostics.push({
              code: "HN501",
              severity: "error",
              target: id,
              message:
                `target ${JSON.stringify(id)} declares npmName ${JSON.stringify(spec.npmName)}, but ` +
                (manifest === undefined
                  ? `its ${adapter.id} output emits no package.json`
                  : // Said before the missing-name reading, because a manifest
                    // npm cannot parse has no fields to be missing and the
                    // remediation below asks for a defect report describing it.
                    coordinate?.ok === false
                    ? `the package.json its ${adapter.id} output emits ${coordinate.error}`
                    : declared === undefined
                      ? `the package.json its ${adapter.id} output emits declares no name`
                      : `the package.json its ${adapter.id} output emits is named ${JSON.stringify(declared)}`),
              remediation:
                `this is a defect in the ${adapter.id} adapter, which declares publishesNpmPackage yet emitted ` +
                `its manifest under another name; report it against the adapter -- removing npmName would only hide it.`,
            });
            target.status = "failed";
            if (target.projection) target.projection.status = "failed";
            continue;
          }
        }
        const structural = validateGeneratedArtifacts(artifacts, { adapterId: adapter.id, target: id }, directories);
        diagnostics.push(...structural);
        if (hasFatal(structural)) {
          target.status = "failed";
          if (target.projection) target.projection.status = "failed";
          continue;
        }
        const validation = (await adapter.validateArtifacts?.(artifacts, spec)) ?? [];
        diagnostics.push(...validation);
        if (hasFatal(validation)) {
          target.status = "failed";
          if (target.projection) target.projection.status = "failed";
          continue;
        }

        const generated = new Set(hookArtifacts.map((artifact) => artifact.path));
        if (projectionCopiedPaths !== undefined) {
          // The projector reports what it copied byte-for-byte; the rest of its
          // plan it generated. Deriving the list this way keeps every harness's
          // own path layout inside its adapter, where ADR-0011 puts it.
          for (const artifact of artifacts) {
            if (!projectionCopiedPaths.has(artifact.path)) generated.add(artifact.path);
          }
        }
        target.artifacts = artifacts.map((artifact) => artifact.path).filter((path) => generated.has(path));

        await stage(artifacts, directories, integration);
      } catch (error) {
        if (error instanceof PnpRuntimeRequiredError) {
          // Report it once per build, like a Zod substitution.
          if (!pnpRuntimeReported) {
            pnpRuntimeReported = true;
            diagnostics.push(error.diagnostic);
          }
        } else {
          diagnostics.push({
            code: "HN301",
            severity: "error",
            target: id,
            message: `artifact ${phase} failed: ${errorMessage(error)}`,
          });
        }
        target.status = "failed";
        if (target.projection) target.projection.status = "failed";
      }
    }

    // Validate each alternate reader against the writer's final native bytes.
    // The reader's projector runs in-place for validation only; its files are discarded.
    for (const [id, policyPlan] of skillPolicyPlans) {
      const adapter = adapterFor(id)!;
      const destination = adapter.skillInvocationPolicy?.destination;
      const target = report.targets[id]!;
      if (destination === undefined || target.status === "failed" || !target.project || !adapter.projectComponents)
        continue;
      const root = resolve(configDir, config.project?.root ?? ".");
      const support = resolveAgentPluginProjection(targetSpecFromConfig(id, config.targets[id]!), {
        profiles: adapter.projectComponentProfiles ?? [],
      }).matrix;
      if (support === undefined) continue;
      for (const copy of policyPlan.observed.filter(
        (copy) =>
          policyPlan.discovered.some(
            (skill) => skill.name === copy.skill.name && skill.policy?.allowImplicitInvocation !== undefined,
          ) &&
          (copy.destination !== destination ||
            (copy.authored && !(config.components?.targets ?? Object.keys(config.targets)).includes(id))),
      )) {
        const prefix = `${copy.destination}/${copy.skill.name}/`;
        const files = copy.authored
          ? copy.skill.files
          : planned
              .flatMap((plan) => plan.integration?.files ?? [])
              .filter((file) => file.path.startsWith(prefix))
              .map((file) => ({
                path: file.path.slice(prefix.length),
                contents: typeof file.contents === "string" ? new TextEncoder().encode(file.contents) : file.contents,
                mode: file.mode ?? 0o644,
              }));
        if (!files.some((file) => file.path === "SKILL.md")) continue;
        const checked = await adapter.projectComponents(
          {
            origin: componentSource!.origin,
            skills: [{ ...copy.skill, source: resolve(root, destination, copy.skill.name), files }],
          },
          root,
          config.targets[id]!.output,
          relative(root, options.configPath).replaceAll("\\", "/"),
          { ...(support === undefined ? {} : { support }), invocationPolicies: {} },
        );
        const degradations = (checked.degradations ?? []).map((degradation) => ({
          ...degradation,
          ...(degradation.path === undefined
            ? {}
            : { path: degradation.path.replace(`${destination}/`, `${copy.destination}/`) }),
        }));
        const additional = diagnosticsFromAgentPluginDegradations(degradations, {
          target: id,
          adapter: adapter.id,
          onDegraded: config.components?.onDegraded ?? "error",
          support,
          ...(config.components?.accept === undefined ? {} : { accept: config.components.accept }),
        });
        diagnostics.push(...additional);
        const recorded = degradationReport(adapter.id, degradations);
        target.project.degradations = [...(target.project.degradations ?? []), ...(recorded.degradations ?? [])];
        if (hasFatal(additional)) target.status = "failed";
      }
    }

    // The commit refuses to replace an output whose on-disk kind differs (a
    // regular file where a directory goes). Checked read-only here so a dry
    // run reports it too, instead of passing what `build` would refuse.
    decorateReport();
    const reportOutput = {
      target: undefined,
      outputDir: join(configDir, "hooknostic-build.json"),
      kind: "file" as const,
    };
    for (const output of [...planned.map((p) => ({ ...p, kind: "directory" as const })), reportOutput]) {
      const problem = await existingKindProblem(output.outputDir, output.kind);
      if (problem === undefined) continue;
      diagnostics.push({
        code: "HN302",
        severity: "error",
        ...(output.target === undefined ? {} : { target: output.target }),
        message: problem,
        remediation: "move or remove the existing entry; hooknostic replaces only an output of the kind it writes.",
      });
      const target = output.target === undefined ? undefined : report.targets[output.target];
      if (target) target.status = "failed";
    }

    if (mainGuardTargets.length > 0) {
      diagnostics.push({
        code: "HN502",
        severity: "warn",
        message: `the bundled hook source contains a CLI main-module guard (import.meta.url compared against process.argv[1]); ${mainGuardTargets.join(", ")} run the generated artifact as a command, so both sides of that comparison name the artifact and the guarded code executes on every hook dispatch.`,
        remediation:
          "move the command-line entry point into a module the hook source does not import, or gate it on an explicit environment variable instead.",
      });
    }
    if (hasFatal(diagnostics)) return failUncommitted();
    if (stagingRoot === undefined)
      return {
        ok: true,
        report,
        analysis,
        plan: planned,
        ...(componentSource === undefined ? {} : { componentSource }),
      };

    const reportPath = join(configDir, "hooknostic-build.json");
    const stagedReportPath = join(stagingRoot, "hooknostic-build.json");
    try {
      await writeFile(stagedReportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    } catch (error) {
      diagnostics.push({
        code: "HN301",
        severity: "error",
        message: `could not stage the build report: ${errorMessage(error)}`,
      });
      return failUncommitted();
    }
    staged.push({ key: "build-report", kind: "file", stagingDir: stagedReportPath, outputDir: reportPath });

    const commit = await commitStagedOutputs(staged);
    if (!commit.ok) {
      const failure = commit.failure!;
      diagnostics.push({
        code: "HN302",
        severity: "error",
        ...(failure.failedTarget === undefined ? {} : { target: failure.failedTarget }),
        message: failure.message,
        ...(failure.recoveryPaths.length === 0
          ? {}
          : { remediation: `recover prior outputs from: ${failure.recoveryPaths.join(", ")}.` }),
      });
      for (const [id, target] of Object.entries(report.targets)) {
        target.status = id === failure.failedTarget ? "failed" : "skipped";
        if (target.projection) target.projection.status = target.status;
      }
      return finish({ ok: false, report, analysis });
    }
  } catch (error) {
    diagnostics.push({
      code: "HN301",
      severity: "error",
      message: `build failed unexpectedly: ${errorMessage(error)}`,
    });
    return failUncommitted();
  } finally {
    if (stagingRoot !== undefined) {
      await rm(stagingRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  const reportPath = join(configDir, "hooknostic-build.json");
  return finish({ ok: true, report, analysis, reportPath });
}
