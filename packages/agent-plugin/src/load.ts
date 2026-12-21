import { createHash } from "node:crypto";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { validateHeaderName, validateHeaderValue } from "node:http";
import { isIP } from "node:net";
import { basename, dirname, isAbsolute, posix, relative, resolve, sep } from "node:path";

import { minimatch } from "minimatch";
import { parseDocument } from "yaml";

import {
  assertNativeSource,
  type InventoryResult,
  isExecutableToken,
  isExtensions,
  loadHooks,
  pointerToken,
  readComponent,
  reportDuplicateKeys,
} from "./component-documents.js";
import { type DuplicateKeys, parseDocumentJson } from "./document-json.js";
import { isJsonObject as object } from "./json.js";
import { classifyStdioCwd } from "./placeholders.js";
import {
  AGENT_PLUGIN_MANIFEST_SCHEMA,
  AGENT_PLUGIN_MANIFEST_SCHEMA_1_1,
  AGENT_PLUGIN_MCP_SCHEMA,
  AGENT_PLUGIN_MCP_SCHEMA_1_1,
  type AgentPluginFile,
  type AgentPluginHookDeclaration,
  type AgentPluginIssue,
  type AgentPluginManifest,
  type AgentPluginMcpConfig,
  type AgentPluginMcpServer,
  type AgentPluginPackage,
  type AgentPluginPackageV1_0,
  type AgentPluginSkill,
  type LoadAgentPluginOptions,
  type LoadAgentPluginResult,
  type SkillPolicy,
} from "./types.js";

const METADATA = ["version", "description", "homepage", "repository", "license"] as const;
const METADATA_1_1 = ["displayName", "privacyPolicyUrl", "termsOfServiceUrl"] as const;
const MANIFEST_KEYS = new Set(["$schema", "name", ...METADATA, "author", "keywords", "extensions"]);
const MANIFEST_KEYS_1_1 = new Set([...MANIFEST_KEYS, ...METADATA_1_1]);
const AUTHOR_KEYS = new Set(["name", "email", "url"]);
const SKILL_KEYS = new Set(["name", "description", "license", "compatibility", "metadata", "allowed-tools"]);
const PLUGIN_NAME = /^(?!.*(?:--|\.\.))[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;
const SKILL_NAME = /^(?!.*--)[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;

/** Whether `name` satisfies the Agent Skills name rules, including the 64-character limit. */
export function isAgentSkillName(name: string): boolean {
  return name.length <= 64 && SKILL_NAME.test(name);
}

function issue(
  issues: AgentPluginIssue[],
  severity: AgentPluginIssue["severity"],
  scope: AgentPluginIssue["scope"],
  message: string,
  path?: string,
): void {
  issues.push({ severity, scope, message, ...(path === undefined ? {} : { path }) });
}

function validOptionalString(manifest: Record<string, unknown>, key: string): boolean {
  return manifest[key] === undefined || typeof manifest[key] === "string";
}

function readManifest(file: AgentPluginFile, issues: AgentPluginIssue[]) {
  try {
    return parseDocumentJson(file.contents);
  } catch (error) {
    issue(
      issues,
      "error",
      "manifest",
      `could not read plugin.json: ${error instanceof Error ? error.message : String(error)}`,
      "plugin.json",
    );
    return undefined;
  }
}

function ambiguousManifest(value: Record<string, unknown>, duplicates: DuplicateKeys, issues: AgentPluginIssue[]) {
  // Unknown root fields must be reported and ignored, even when repeated.
  const path = "plugin.json#";
  return (
    reportDuplicateKeys(value, path, duplicates, issues, "manifest", MANIFEST_KEYS_1_1) ||
    reportDuplicateKeys(value["author"], `${path}/author`, duplicates, issues, "manifest") ||
    reportDuplicateKeys(value["extensions"], `${path}/extensions`, duplicates, issues, "manifest")
  );
}

function validateManifest(
  { value, duplicates, conflictingSchema }: ReturnType<typeof parseDocumentJson>,
  issues: AgentPluginIssue[],
  forExport = false,
): AgentPluginManifest | undefined {
  if (!object(value)) {
    issue(issues, "error", "manifest", "plugin.json must contain a JSON object.", "plugin.json");
    return undefined;
  }
  const schema = value["$schema"];
  if (conflictingSchema) {
    issue(
      issues,
      "error",
      "manifest",
      "Conflicting $schema declarations in plugin.json. Specify one version.",
      "plugin.json#/$schema",
    );
    return undefined;
  }
  if (schema !== AGENT_PLUGIN_MANIFEST_SCHEMA && schema !== AGENT_PLUGIN_MANIFEST_SCHEMA_1_1) {
    issue(
      issues,
      "error",
      "manifest",
      `plugin.json must target ${AGENT_PLUGIN_MANIFEST_SCHEMA} or ${AGENT_PLUGIN_MANIFEST_SCHEMA_1_1}.`,
      "plugin.json",
    );
    return undefined;
  }
  const v11 = schema === AGENT_PLUGIN_MANIFEST_SCHEMA_1_1;
  if ((v11 || forExport) && ambiguousManifest(value, duplicates, issues)) return undefined;
  const keys = v11 ? MANIFEST_KEYS_1_1 : MANIFEST_KEYS;
  for (const key of Object.keys(value)) {
    if (!keys.has(key)) {
      issue(
        issues,
        "info",
        "manifest",
        `unknown top-level field ${JSON.stringify(key)} is ignored by Agent Plugins ${v11 ? "1.1" : "1.0"}.`,
        "plugin.json",
      );
    }
  }
  if (typeof value["name"] !== "string" || value["name"].length > 64 || !PLUGIN_NAME.test(value["name"])) {
    issue(issues, "error", "manifest", "plugin.json has an invalid Agent Plugins name.", "plugin.json");
    return undefined;
  }
  for (const key of v11 ? [...METADATA, ...METADATA_1_1] : METADATA) {
    if (!validOptionalString(value, key)) {
      issue(issues, "error", "manifest", `plugin.json field ${key} must be a string.`, "plugin.json");
      return undefined;
    }
  }
  if (
    value["keywords"] !== undefined &&
    (!Array.isArray(value["keywords"]) || value["keywords"].some((item) => typeof item !== "string"))
  ) {
    issue(issues, "error", "manifest", "plugin.json keywords must be an array of strings.", "plugin.json");
    return undefined;
  }
  if (value["author"] !== undefined) {
    if (!object(value["author"])) {
      issue(issues, "error", "manifest", "plugin.json author must be an object.", "plugin.json");
      return undefined;
    }
    for (const [key, authorValue] of Object.entries(value["author"])) {
      if (!AUTHOR_KEYS.has(key) || typeof authorValue !== "string") {
        issue(issues, "error", "manifest", "plugin.json author contains an invalid field.", "plugin.json");
        return undefined;
      }
    }
  }
  let extensions: Record<string, Record<string, unknown>> | undefined;
  if (value["extensions"] !== undefined) {
    if (isExtensions(value["extensions"])) {
      extensions = value["extensions"];
    } else if (v11) {
      issue(
        issues,
        "error",
        "manifest",
        "plugin.json extensions must be an object of namespace objects.",
        "plugin.json",
      );
      return undefined;
    } else if (!object(value["extensions"])) {
      issue(issues, "warn", "manifest", "plugin.json extensions is not an object and was ignored.", "plugin.json");
    } else {
      const valid: [string, Record<string, unknown>][] = [];
      for (const [namespace, extension] of Object.entries(value["extensions"])) {
        if (!object(extension)) {
          issue(
            issues,
            "warn",
            "manifest",
            `extension ${JSON.stringify(namespace)} is not an object and was ignored.`,
            "plugin.json",
          );
        } else {
          valid.push([namespace, extension]);
        }
      }
      extensions = Object.fromEntries(valid);
    }
  }
  const manifest: AgentPluginManifest = {
    $schema: schema,
    name: value["name"],
  };
  for (const key of METADATA) {
    const field = value[key];
    if (typeof field === "string") manifest[key] = field;
  }
  if (manifest.$schema === AGENT_PLUGIN_MANIFEST_SCHEMA_1_1) {
    for (const key of METADATA_1_1) {
      const field = value[key];
      if (typeof field === "string") manifest[key] = field;
    }
  }
  if (object(value["author"])) manifest.author = value["author"];
  if (Array.isArray(value["keywords"])) manifest.keywords = value["keywords"] as string[];
  if (extensions !== undefined) manifest.extensions = extensions;
  return manifest;
}

function contained(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
}

async function canonicalCandidate(path: string): Promise<string> {
  let cursor = resolve(path);
  const missing: string[] = [];
  for (;;) {
    try {
      return resolve(await realpath(cursor), ...missing.reverse());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const parent = dirname(cursor);
      if (parent === cursor) throw error;
      missing.push(basename(cursor));
      cursor = parent;
    }
  }
}

async function validateDirectMcpPaths(
  config: AgentPluginMcpConfig,
  root: string,
  issues: AgentPluginIssue[],
  projectRoot?: string,
): Promise<void> {
  const canonicalSource = await canonicalCandidate(root);
  const canonicalAllowed = projectRoot === undefined ? canonicalSource : await canonicalCandidate(projectRoot);
  for (const [name, server] of Object.entries(config.mcpServers)) {
    if (server.type !== "stdio") continue;
    let valid = contained(canonicalAllowed, canonicalSource);
    if (valid && server.command.startsWith("./")) {
      valid = contained(canonicalSource, await canonicalCandidate(resolve(root, server.command.slice(2))));
    }
    if (
      valid &&
      server.cwd !== undefined &&
      server.cwd !== "${PLUGIN_DATA}" &&
      !server.cwd.startsWith("${PLUGIN_DATA}/")
    ) {
      const suffix = server.cwd.startsWith("./")
        ? server.cwd.slice(2)
        : server.cwd.slice("${PLUGIN_ROOT}".length).replace(/^\//, "");
      valid = contained(canonicalAllowed, await canonicalCandidate(resolve(root, suffix)));
    }
    if (valid) continue;
    issue(
      issues,
      "warn",
      "mcp",
      `MCP stdio server ${JSON.stringify(name)} is invalid and was skipped.`,
      `mcp.json#/mcpServers/${pointerToken(name)}`,
    );
    delete config.mcpServers[name];
  }
}

/**
 * Remove commands that would not be executable in the shipped tree, in place.
 * Only `./` commands name packaged files. Never inspect arguments, PATH or host
 * permissions: the declared mode is authoritative even on Windows (ADR-0013).
 * Re-run with the final files after materializing any deferred roots.
 */
export function validateContainedCommands(
  config: AgentPluginMcpConfig | AgentPluginHookDeclaration[],
  files: readonly AgentPluginFile[],
  options: {
    deferredRoots?: readonly string[];
    materializedPaths?: ReadonlySet<string>;
  } = {},
): AgentPluginIssue[] {
  const issues: AgentPluginIssue[] = [];
  const byPath = new Map(files.map((file) => [file.path, file]));
  const commandProblem = (command: string): string | undefined => {
    if (!command.startsWith("./")) return undefined;
    const path = posix.normalize(command.slice(2));
    const file = byPath.get(path);
    if (!file) {
      if (options.deferredRoots?.some((root) => path.startsWith(`${root}/`))) return undefined;
      return "which the package does not contain";
    }
    if ((file.mode & 0o111) !== 0) return undefined;
    return options.materializedPaths?.has(path)
      ? "which is not executable -- return it with mode 0755 from the materializer postprocess hook"
      : `which is not executable -- add ${JSON.stringify(path)} to components.executableFiles`;
  };
  if (Array.isArray(config)) {
    let kept = 0;
    for (const declaration of config) {
      const { event, index, handler } = declaration;
      const problem = commandProblem(handler.command);
      if (problem === undefined) config[kept++] = declaration;
      else
        issue(
          issues,
          "warn",
          "hooks",
          `${event} handler ${index} runs ${JSON.stringify(handler.command)}, ${problem}. It was skipped.`,
          `hooks.json#/hooks/${event}/${index}`,
        );
    }
    config.length = kept;
    return issues;
  }
  for (const [name, server] of Object.entries(config.mcpServers)) {
    if (server.type !== "stdio") continue;
    const problem = commandProblem(server.command);
    if (problem === undefined) continue;
    issue(
      issues,
      "warn",
      "mcp",
      `MCP stdio server ${JSON.stringify(name)} runs ${JSON.stringify(server.command)}, ${problem}. It was skipped.`,
      `mcp.json#/mcpServers/${pointerToken(name)}`,
    );
    delete config.mcpServers[name];
  }
  return issues;
}

function validHeaders(value: unknown): value is Record<string, string> {
  if (value === undefined) return true;
  if (!object(value)) return false;
  const seen = new Set<string>();
  try {
    for (const [name, headerValue] of Object.entries(value)) {
      if (typeof headerValue !== "string" || seen.has(name.toLowerCase())) return false;
      validateHeaderName(name);
      validateHeaderValue(name, headerValue);
      seen.add(name.toLowerCase());
    }
    return true;
  } catch {
    return false;
  }
}

function loopback(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "");
  if (host === "localhost") return true;
  const family = isIP(host);
  if (family === 4) return host.startsWith("127.");
  return family === 6 && host === "::1";
}

/** The two names a client binds in every stdio server's environment. */
const CLIENT_BOUND_ENV = new Set(["PLUGIN_ROOT", "PLUGIN_DATA"]);

/** `value` with its ASCII letters raised and every other character as it was. */
function asciiUpperCase(value: string): string {
  return value.replace(/[a-z]+/g, (letters) => letters.toUpperCase());
}

/**
 * Whether an `env` key names a variable the client binds, in any spelling the
 * platform treats as that name.
 *
 * The schema refuses only the uppercase spelling, but Windows environment
 * names are case-insensitive, so there `plugin_root` is PLUGIN_ROOT, and
 * Agent Plugins 1.0 has the client replace it (9.1): the declared value never
 * arrives. A package is validated where it is built and launched where it is
 * consumed, so a key that collides on any platform is refused on every one, as
 * `hasAmbiguousSeparator` refuses a path.
 *
 * ASCII folding, not toUpperCase(): Windows folds names with its own case
 * table, and for these all-ASCII names that comes to ASCII case. Observed by
 * effect (`.capture/claude-mcp-env-spelling/windows-folding.json`), it keeps
 * the dotless ı, the long ſ, the Kelvin sign and the dotted İ apart from I, S,
 * K and i, where toUpperCase() maps the first two into ASCII. So PLUGıN_ROOT is
 * another variable, and stays valid.
 */
function clientBoundEnvKey(key: string): boolean {
  return CLIENT_BOUND_ENV.has(asciiUpperCase(key));
}

function validRemoteUrl(value: unknown, v11: boolean): value is string {
  if (typeof value !== "string" || value.length === 0) return false;
  // URL repairs a missing authority separator and loses an empty fragment
  // or userinfo. Enforce §7.2.1 on the original spelling before parsing.
  if (v11 && !/^https?:\/\/[^\s/?#@\\]+(?:[/?][^\s#\\]*)?$/i.test(value)) return false;
  try {
    const parsed = new URL(value);
    if (parsed.username || parsed.password || parsed.hash) return false;
    if (parsed.protocol === "https:") return true;
    return parsed.protocol === "http:" && loopback(parsed.hostname);
  } catch {
    return false;
  }
}

/** The direct-source exception for a cwd outside its source directory is 1.0-only. */
function validLegacyCwd(root: string, cwd: string, projectRoot?: string): boolean {
  if (cwd === "${PLUGIN_DATA}" || cwd.startsWith("${PLUGIN_DATA}/")) return !cwd.split("/").includes("..");
  let path: string;
  if (cwd.startsWith("./")) path = resolve(root, cwd.slice(2));
  else if (cwd === "${PLUGIN_ROOT}" || cwd.startsWith("${PLUGIN_ROOT}/"))
    path = resolve(root, cwd.slice("${PLUGIN_ROOT}".length).replace(/^\//, ""));
  else return false;
  return contained(root, path) || (projectRoot !== undefined && contained(projectRoot, path));
}

function validateServer(
  root: string,
  name: string,
  value: unknown,
  issues: AgentPluginIssue[],
  origin: AgentPluginMcpConfig["$schema"] | "direct",
  projectRoot?: string,
): AgentPluginMcpServer | undefined {
  const path = `mcp.json#/mcpServers/${pointerToken(name)}`;
  if (!object(value) || typeof value["type"] !== "string") {
    issue(
      issues,
      "warn",
      "mcp",
      `MCP server ${JSON.stringify(name)} is not a valid server object and was skipped.`,
      path,
    );
    return undefined;
  }
  const v11 = origin === AGENT_PLUGIN_MCP_SCHEMA_1_1;
  const extensions = value["extensions"];
  if (extensions !== undefined && (!v11 || !isExtensions(extensions))) {
    issue(issues, "warn", "mcp", `MCP server ${JSON.stringify(name)} has invalid extensions and was skipped.`, path);
    return undefined;
  }
  if (value["type"] === "stdio") {
    const allowed = new Set(["type", "command", "args", "env", "cwd", "extensions"]);
    const command = value["command"];
    const args = value["args"];
    const env = value["env"];
    const cwd = value["cwd"];
    // Commands are literal in packages (ADR-0019). A direct source expands
    // references elsewhere, so refuse a likely unintended literal there.
    const commandValid =
      typeof command === "string" &&
      (v11
        ? isExecutableToken(command)
        : command.length > 0 &&
          (origin !== "direct" || !command.includes("${")) &&
          (command.startsWith("./")
            ? command.length > 2 && contained(root, resolve(root, command.slice(2)))
            : !command.includes("/") && !command.includes("\\")));
    const argsValid = args === undefined || (Array.isArray(args) && args.every((item) => typeof item === "string"));
    const clientBound = object(env) ? Object.keys(env).filter(clientBoundEnvKey) : [];
    const envValid =
      env === undefined ||
      (object(env) && clientBound.length === 0 && Object.values(env).every((item) => typeof item === "string"));
    const cwdValid =
      cwd === undefined ||
      (typeof cwd === "string" &&
        (v11
          ? cwd !== "." && !cwd.includes(":") && !cwd.includes("\0") && classifyStdioCwd(cwd) !== undefined
          : validLegacyCwd(root, cwd, projectRoot)));
    if (Object.keys(value).some((key) => !allowed.has(key)) || !commandValid || !argsValid || !envValid || !cwdValid) {
      // Named, because the schema accepts every spelling but the uppercase one.
      const described = clientBound.map((key) =>
        CLIENT_BOUND_ENV.has(key) ? JSON.stringify(key) : `${JSON.stringify(key)} (${asciiUpperCase(key)} on Windows)`,
      );
      const reason =
        described.length === 0
          ? "is invalid"
          : `declares env ${described.length === 1 ? "key" : "keys"} ${described.join(" and ")}, which the client binds itself,`;
      issue(issues, "warn", "mcp", `MCP stdio server ${JSON.stringify(name)} ${reason} and was skipped.`, path);
      return undefined;
    }
    return {
      type: "stdio",
      command,
      ...(Array.isArray(args) ? { args: args as string[] } : {}),
      ...(object(env) ? { env: env as Record<string, string> } : {}),
      ...(typeof cwd === "string" ? { cwd } : {}),
      ...(extensions === undefined ? {} : { extensions }),
    };
  }
  if (value["type"] === "streamable-http" || value["type"] === "sse") {
    const allowed = new Set(["type", "url", "headers", "extensions"]);
    if (
      Object.keys(value).some((key) => !allowed.has(key)) ||
      !validRemoteUrl(value["url"], v11) ||
      !validHeaders(value["headers"])
    ) {
      issue(issues, "warn", "mcp", `MCP remote server ${JSON.stringify(name)} is invalid and was skipped.`, path);
      return undefined;
    }
    return {
      type: value["type"],
      url: value["url"],
      ...(object(value["headers"]) ? { headers: value["headers"] as Record<string, string> } : {}),
      ...(extensions === undefined ? {} : { extensions }),
    };
  }
  issue(issues, "warn", "mcp", `MCP server ${JSON.stringify(name)} uses an unknown transport and was skipped.`, path);
  return undefined;
}

function ambiguousServer(
  entries: Record<string, unknown>,
  name: string,
  duplicates: DuplicateKeys,
  issues: AgentPluginIssue[],
) {
  const path = `mcp.json#/mcpServers/${pointerToken(name)}`;
  if (duplicates.get(entries)?.has(name)) {
    issue(
      issues,
      "warn",
      "mcp",
      `Duplicate MCP server name ${JSON.stringify(name)} was skipped. Specify each server only once.`,
      path,
    );
    return true;
  }
  const server = entries[name];
  if (!object(server)) return false;
  if (reportDuplicateKeys(server, path, duplicates, issues, "mcp")) return true;
  return ["env", "headers", "extensions"].some((key) =>
    reportDuplicateKeys(server[key], `${path}/${key}`, duplicates, issues, "mcp"),
  );
}

function loadMcp<Schema extends AgentPluginMcpConfig["$schema"]>(
  root: string,
  inventory: InventoryResult,
  issues: AgentPluginIssue[],
  schema: Schema,
  options: { direct?: { projectRoot: string | undefined }; forExport?: boolean } = {},
): AgentPluginMcpConfig<Schema> | undefined {
  const { direct } = options;
  const document = readComponent(inventory, issues, schema, options.forExport);
  if (!document) return undefined;
  const { entries, duplicates } = document;
  const serverEntries: [string, AgentPluginMcpServer][] = [];
  for (const [name, server] of Object.entries(entries)) {
    if (ambiguousServer(entries, name, duplicates, issues)) continue;
    const valid = validateServer(root, name, server, issues, direct ? "direct" : schema, direct?.projectRoot);
    if (valid !== undefined) serverEntries.push([name, valid]);
  }
  // Object.fromEntries defines own data properties, including `__proto__`.
  // Assignment to a normal object would invoke Object.prototype's inherited
  // setter and silently omit that schema-valid server name.
  const servers = Object.fromEntries(serverEntries) as Record<string, AgentPluginMcpServer>;
  return { $schema: schema, mcpServers: servers };
}

// A library caller may export a package loaded under legacy rules. Look at
// the original bytes, since the normalized model can no longer show repeats.
// Respect selections already made by the loader, including skipped servers.
export function checkUpgradeKeys(source: AgentPluginPackageV1_0, issues: AgentPluginIssue[]): void {
  const manifest = source.files.find((file) => file.path === "plugin.json");
  if (manifest) {
    const parsed = readManifest(manifest, issues);
    if (parsed && object(parsed.value)) ambiguousManifest(parsed.value, parsed.duplicates, issues);
  }
  if (!source.mcp) return;
  const inventory = { files: source.files, directories: new Set<string>() };
  const document = readComponent(inventory, issues, AGENT_PLUGIN_MCP_SCHEMA, true);
  if (!document) return;
  for (const name of Object.keys(source.mcp.mcpServers)) {
    ambiguousServer(document.entries, name, document.duplicates, issues);
  }
}

function extractFrontmatter(text: string): unknown {
  if (!text.startsWith("---\n") && !text.startsWith("---\r\n")) {
    throw new Error("SKILL.md must begin with YAML frontmatter");
  }
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!match) throw new Error("SKILL.md has no closing frontmatter delimiter");
  const document = parseDocument(match[1] ?? "");
  if (document.errors.length > 0) throw new Error(document.errors[0]!.message);
  return document.toJS({ maxAliasCount: 0 }) as unknown;
}

class InvalidSkillPolicyError extends Error {}

function validateSkillFrontmatter(
  value: unknown,
  directory: string,
  options: { allowAdditionalFields?: boolean } = {},
): { name: string; description: string; policy?: SkillPolicy } {
  if (!object(value)) throw new Error("frontmatter must be a mapping");
  // A malformed reserved policy is always fatal, even when another field
  // would otherwise cause the skill to be skipped under onInvalid: warn.
  const invocation = object(value["metadata"]) ? value["metadata"]["hooknostic/allow-implicit-invocation"] : undefined;
  if (invocation !== undefined && invocation !== "true" && invocation !== "false") {
    throw new InvalidSkillPolicyError(
      'metadata hooknostic/allow-implicit-invocation must be the string "true" or "false"',
    );
  }
  if (!options.allowAdditionalFields && Object.keys(value).some((key) => !SKILL_KEYS.has(key))) {
    throw new Error("frontmatter contains an unknown field");
  }
  const name = value["name"];
  const description = value["description"];
  if (typeof name !== "string" || !isAgentSkillName(name) || name !== directory) {
    throw new Error("name must match its directory and satisfy the Agent Skills name rules");
  }
  if (typeof description !== "string" || description.length === 0 || description.length > 1024) {
    throw new Error("description must contain 1-1024 characters");
  }
  for (const key of ["license", "allowed-tools"] as const) {
    if (value[key] !== undefined && typeof value[key] !== "string") {
      throw new Error(`${key} must be a string`);
    }
  }
  if (
    value["compatibility"] !== undefined &&
    (typeof value["compatibility"] !== "string" ||
      value["compatibility"].length === 0 ||
      value["compatibility"].length > 500)
  ) {
    throw new Error("compatibility must contain 1-500 characters");
  }
  if (
    value["metadata"] !== undefined &&
    (!object(value["metadata"]) || Object.values(value["metadata"]).some((item) => typeof item !== "string"))
  ) {
    throw new Error("metadata must be a map of string values");
  }
  return {
    name,
    description,
    ...(invocation === undefined ? {} : { policy: { allowImplicitInvocation: invocation === "true" } }),
  };
}

function loadSkills(
  inventory: InventoryResult,
  issues: AgentPluginIssue[],
  options: { allowAdditionalFields?: boolean } = {},
): AgentPluginSkill[] {
  if (!inventory.directories.has("skills")) {
    if (inventory.files.some((file) => file.path === "skills")) {
      issue(issues, "warn", "skill", "skills is not a directory and was ignored.", "skills");
    }
    return [];
  }
  const skills: AgentPluginSkill[] = [];
  for (const file of inventory.files) {
    const match = /^skills\/([^/]+)\/SKILL\.md$/.exec(file.path);
    if (match === null) continue;
    const directory = match[1]!;
    try {
      const parsed = validateSkillFrontmatter(
        extractFrontmatter(new TextDecoder().decode(file.contents)),
        directory,
        options,
      );
      skills.push({ ...parsed, directory: `skills/${directory}`, manifestPath: file.path });
    } catch (error) {
      issue(
        issues,
        error instanceof InvalidSkillPolicyError ? "error" : "warn",
        "skill",
        `skill ${JSON.stringify(directory)} is invalid and was skipped: ${error instanceof Error ? error.message : String(error)}`,
        file.path,
      );
    }
  }
  return skills;
}

// Exclusions match case-insensitively on every platform: the package is
// inventoried on one filesystem and installed on others, and a `.ENV` that
// Linux distinguishes from `.env` is the same file to a Windows or macOS
// consumer. A deny-list that over-matches fails safe.
const MATCH = { dot: true, nocase: true, nonegate: true, nocomment: true } as const;

export function excluded(path: string, patterns: readonly string[]): boolean {
  return patterns.some((pattern) => minimatch(path, pattern, MATCH) || minimatch(`${path}/`, pattern, MATCH));
}

/** Match a file or a pruned ancestor using the inventory's exclusion semantics. */
export function excludedByTarget(path: string, patterns: readonly string[] = [], directSkills = false): boolean {
  const parts = path.split("/");
  if (
    /[\\:]/.test(path) ||
    [...path].some((character) => character.charCodeAt(0) < 32) ||
    parts.some((part) => part === "" || part === "." || part === "..")
  )
    return false;
  for (let length = 1; length <= parts.length; length++) {
    const ancestor = parts.slice(0, length).join("/");
    if (excluded(ancestor, patterns)) return true;
    if (
      (directSkills ? length === 1 : length === 2 && parts[0] === "skills") &&
      excluded(`${ancestor}/SKILL.md`, patterns)
    )
      return true;
  }
  return false;
}

function excludedSkill(path: string, patterns: readonly string[]): boolean {
  return /^skills\/[^/]+$/.test(path) && excluded(`${path}/SKILL.md`, patterns);
}

async function inventory(
  root: string,
  patterns: readonly string[],
  issues: AgentPluginIssue[],
  onExclude?: (path: string) => void,
  directSkills = false,
  readContents: (path: string) => boolean = () => true,
  visitPath: (path: string) => boolean = () => true,
): Promise<InventoryResult | undefined> {
  const pending: { path: string; physical: string; mode: number }[] = [];
  const directories = new Set<string>();

  const walk = async (
    canonicalRoot: string,
    physical: string,
    logical: string,
    ancestors: ReadonlySet<string>,
  ): Promise<void> => {
    let resolved: string;
    try {
      resolved = await realpath(physical);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      throw new Error(
        `${logical || "."} is a broken symbolic link. Remove it, or add it to components.exclude ` +
          `if it is machine-local state rather than package content.`,
      );
    }
    if (!contained(canonicalRoot, resolved)) {
      // Nearly always a machine-local tree that pins an absolute path: a
      // virtualenv's interpreter link, a toolchain cache. The default
      // exclusions cover the names we know, but they cannot know every
      // ecosystem's, so the remedy is named rather than left to be guessed --
      // the other reading of this message ("my package is malformed") is wrong.
      throw new Error(
        `${logical || "."} resolves outside the Agent Plugin root. Add it to components.exclude ` +
          `if it is machine-local state rather than package content.`,
      );
    }
    // Exclusions were matched on the logical name before descending; a link
    // whose target is excluded (`notes.txt -> .env`, `lib -> node_modules/x`)
    // must not smuggle that content in under another name.
    if (logical !== "") {
      const canonicalLogical = relative(canonicalRoot, resolved).replaceAll("\\", "/");
      if (canonicalLogical !== logical && excludedByTarget(canonicalLogical, patterns, directSkills)) {
        throw new Error(`${logical} resolves to excluded path ${canonicalLogical}`);
      }
    }
    const metadata = await stat(physical);
    if (metadata.isDirectory()) {
      if (ancestors.has(resolved)) throw new Error(`symbolic-link cycle at ${logical || "."}`);
      directories.add(logical);
      const next = new Set(ancestors);
      next.add(resolved);
      const entries = await readdir(physical, { withFileTypes: true });
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        const childLogical = logical ? `${logical}/${entry.name}` : entry.name;
        if (!visitPath(childLogical)) continue;
        if (
          excluded(childLogical, patterns) ||
          (!directSkills && excludedSkill(childLogical, patterns)) ||
          (directSkills && !childLogical.includes("/") && excluded(`${childLogical}/SKILL.md`, patterns))
        ) {
          onExclude?.(childLogical);
          continue;
        }
        await walk(canonicalRoot, resolve(physical, entry.name), childLogical, next);
      }
      return;
    }
    if (!metadata.isFile()) throw new Error(`${logical} is not a regular file or directory`);
    pending.push({ path: logical, physical: resolved, mode: 0o644 });
  };

  try {
    const canonicalRoot = await realpath(root);
    await walk(canonicalRoot, root, "", new Set());
    const files: AgentPluginFile[] = [];
    for (const file of pending) {
      files.push({
        path: file.path,
        contents: readContents(file.path) ? await readFile(file.physical) : new Uint8Array(),
        mode: file.mode,
      });
    }
    return { files, directories };
  } catch (error) {
    issue(
      issues,
      "error",
      "file",
      `could not inventory the Agent Plugin package: ${error instanceof Error ? error.message : String(error)}`,
    );
    return undefined;
  }
}

export function agentPluginContentDigest(files: readonly AgentPluginFile[]): string {
  const hash = createHash("sha256");
  for (const file of files) {
    hash.update(file.path);
    hash.update("\0");
    hash.update(file.mode.toString(8));
    hash.update("\0");
    hash.update(file.contents);
    hash.update("\0");
  }
  return `sha256:${hash.digest("hex")}`;
}

/**
 * Names never inventoried, at any depth: version control, installed
 * dependencies, and environment/registry secrets. A materializer may supply
 * dependencies independently of the source inventory.
 */
export const AGENT_PLUGIN_DEFAULT_EXCLUDED_NAMES = [
  ".git",
  ".hooknostic",
  "node_modules",
  ".env",
  ".env.*",
  ".npmrc",
] as const;

const DEFAULT_EXCLUDES = AGENT_PLUGIN_DEFAULT_EXCLUDED_NAMES.flatMap((name) => [
  name,
  `${name}/**`,
  `**/${name}`,
  `**/${name}/**`,
]);

/**
 * Apply ADR-0013's declared modes to an inventoried file set.
 *
 * `lookup` is a parameter because the two component routes spell a path
 * against different roots -- a package's are relative to the package root, a
 * project's to the skill the file lands in. The *validation* must not vary
 * with the route: ADR-0013's guarantee is that one declaration yields one set
 * of modes on every host, and two spellings of "valid path" would be two
 * contracts wearing one name.
 */
function applyExecutableFiles(
  paths: readonly string[] | undefined,
  lookup: (path: string) => AgentPluginFile | undefined,
  issues: AgentPluginIssue[],
): boolean {
  for (const path of paths ?? []) {
    const file = lookup(path);
    if (
      typeof path !== "string" ||
      /[\\:]/.test(path) ||
      [...path].some((character) => character.charCodeAt(0) < 32) ||
      path.split("/").some((part) => part === "" || part === "." || part === "..") ||
      file === undefined
    ) {
      issue(
        issues,
        "error",
        "file",
        `executableFiles entry ${JSON.stringify(path)} must be an exact, case-sensitive POSIX path to an included file.`,
      );
      return false;
    }
    file.mode = 0o755;
  }
  return true;
}

async function validateExcludedExecutables(
  paths: readonly string[] | undefined,
  patterns: readonly string[] | undefined,
  roots: readonly string[],
  issues: AgentPluginIssue[],
  directSkills = false,
): Promise<void> {
  for (const path of paths ?? []) {
    if (!excludedByTarget(path, patterns, directSkills)) continue;
    let found = false;
    for (const root of roots) {
      try {
        const canonicalRoot = await realpath(root);
        let parent = canonicalRoot;
        for (const part of path.split("/")) {
          if (!(await readdir(parent)).includes(part)) throw new Error("not an exact path");
          parent = await realpath(resolve(parent, part));
          if (!contained(canonicalRoot, parent)) throw new Error("outside source");
        }
        if ((await stat(parent)).isFile()) found = true;
      } catch {
        /* Another configured skill collection may own the declaration. */
      }
    }
    if (!found)
      issue(
        issues,
        "error",
        "file",
        `executableFiles entry ${JSON.stringify(path)} must name an exact, contained regular file even when excluded for a target.`,
      );
  }
}

/** Select the package rules by exact manifest schema, without consulting the network. */
export async function loadAgentPlugin(options: LoadAgentPluginOptions): Promise<LoadAgentPluginResult> {
  const root = resolve(options.root);
  const issues: AgentPluginIssue[] = [];
  const patterns = [...DEFAULT_EXCLUDES, ...(options.exclude ?? []), ...(options.excludeFor ?? [])];
  if (excluded("plugin.json", patterns)) {
    issue(
      issues,
      "error",
      "manifest",
      "plugin.json is mandatory and cannot be excluded from an Agent Plugin package.",
      "plugin.json",
    );
    return { issues };
  }

  const inventoried = await inventory(root, patterns, issues, options.onExclude);
  if (inventoried === undefined) return { issues };
  await validateExcludedExecutables(options.executableFiles, options.excludeFor, [root], issues);
  if (
    !applyExecutableFiles(
      options.executableFiles?.filter((path) => !excludedByTarget(path, options.excludeFor)),
      (path) => inventoried.files.find((e) => e.path === path),
      issues,
    )
  )
    return { issues };
  return readPackageInventory(
    root,
    inventoried,
    issues,
    options.deferredCommandRoots === undefined ? {} : { deferredRoots: options.deferredCommandRoots },
    options,
  );
}

/** Apply the same document and command checks to discovered files and to final export bytes. */
export function readPackageInventory(
  root: string,
  inventoried: InventoryResult,
  issues: AgentPluginIssue[],
  commands: Parameters<typeof validateContainedCommands>[2],
  // Source discovery only. The writer must validate every emitted command,
  // including a generated group for an excluded authored event.
  selection: Pick<LoadAgentPluginOptions, "excludeHookEvents" | "onExcludeHook" | "forExport"> = {},
): LoadAgentPluginResult {
  const manifestFile = inventoried.files.find((file) => file.path === "plugin.json");
  if (manifestFile === undefined) {
    issue(
      issues,
      "error",
      "manifest",
      "could not read plugin.json: file is missing or is not a regular file.",
      "plugin.json",
    );
    return { issues };
  }
  const document = readManifest(manifestFile, issues);
  if (!document) return { issues };
  const manifest = validateManifest(document, issues, selection.forExport);
  if (manifest === undefined) return { issues };
  if (manifest.$schema === AGENT_PLUGIN_MANIFEST_SCHEMA && selection.excludeHookEvents?.length) {
    issue(
      issues,
      "error",
      "hooks",
      "components.excludeHookEventsFor requires an Agent Plugins 1.1 source.",
      "plugin.json",
    );
    return { issues };
  }

  const files = inventoried.files;
  // A 1.1 inventory can come from a depth-first walk or the package writer.
  // Use the same full-path order as sourceFiles, independent of the host locale.
  // Keep 1.0's published inventory order and digests.
  if (manifest.$schema === AGENT_PLUGIN_MANIFEST_SCHEMA_1_1)
    files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const common = {
    root,
    skills: loadSkills(inventoried, issues),
    files,
    directories: [...inventoried.directories].filter((path) => path !== "").sort(),
    contentDigest: agentPluginContentDigest(files),
  };
  const packageMcp = <Schema extends AgentPluginMcpConfig["$schema"]>(schema: Schema) => {
    const mcp = loadMcp(root, inventoried, issues, schema, selection);
    if (!mcp) return {};
    issues.push(...validateContainedCommands(mcp, files, commands));
    return { mcp };
  };
  if (manifest.$schema === AGENT_PLUGIN_MANIFEST_SCHEMA) {
    return { package: { ...common, specVersion: "1.0.0", manifest, ...packageMcp(AGENT_PLUGIN_MCP_SCHEMA) }, issues };
  }
  const mcp = packageMcp(AGENT_PLUGIN_MCP_SCHEMA_1_1);
  const hooks = loadHooks(inventoried, issues, selection);
  if (hooks) issues.push(...validateContainedCommands(hooks, files, commands));
  return {
    package: {
      ...common,
      specVersion: "1.1.0",
      manifest,
      ...mcp,
      ...(hooks === undefined ? {} : { hooks }),
      icons: files.map((file) => file.path).filter((path) => /^assets\/icon\.(png|svg|webp)$/.test(path)),
    },
    issues,
  };
}

export interface ProjectSkill {
  name: string;
  source: string;
  files: AgentPluginFile[];
  policy?: SkillPolicy;
}
export interface ProjectComponents {
  origin: "package" | "direct";
  skills: ProjectSkill[];
  mcp?: { root: string; config: AgentPluginMcpConfig };
}
export function packageComponents(source: AgentPluginPackage): ProjectComponents {
  assertNativeSource(source);
  return {
    origin: "package",
    skills: source.skills.map((skill) => ({
      name: skill.name,
      ...(skill.policy === undefined ? {} : { policy: skill.policy }),
      source: resolve(source.root, skill.directory),
      files: source.files
        .filter((f) => f.path.startsWith(skill.directory + "/"))
        .map((f) => ({ ...f, path: f.path.slice(skill.directory.length + 1) })),
    })),
    ...(source.mcp === undefined ? {} : { mcp: { root: source.root, config: source.mcp } }),
  };
}

/**
 * Observe one native skill independently. The skill root
 * may be a junction; links inside it still obey the usual containment checks.
 * Matching native paths count, including default-excluded delivery files, but only
 * SKILL.md contents are read. Auxiliary contents are empty observation markers
 * and must never be used for writing a skill. Delivery loaders remain strict.
 */
export async function observeProjectSkill(
  directory: string,
  options: { logicalRoot: string; patterns: readonly string[]; directSkills: boolean },
): Promise<{ skill?: ProjectSkill; issues: AgentPluginIssue[] }> {
  const issues: AgentPluginIssue[] = [];
  const source = resolve(directory);
  const data = await inventory(
    source,
    [],
    issues,
    undefined,
    false,
    (path) => path === "SKILL.md",
    (path) => {
      if (path === "SKILL.md") return true;
      const logical = `${options.logicalRoot}/${path}`;
      return (
        excludedByTarget(logical, options.patterns, options.directSkills) ||
        options.patterns.some((pattern) => minimatch(logical, pattern, { ...MATCH, partial: true }))
      );
    },
  );
  if (!data) return { issues };
  const prefix = `skills/${basename(source)}`;
  const [parsed] = loadSkills(
    {
      files: data.files.map((file) => ({ ...file, path: `${prefix}/${file.path}` })),
      directories: new Set(["skills", prefix]),
    },
    issues,
    { allowAdditionalFields: true },
  );
  if (!parsed) return { issues };
  return {
    skill: {
      name: parsed.name,
      source,
      files: data.files,
      ...(parsed.policy === undefined ? {} : { policy: parsed.policy }),
    },
    issues,
  };
}

export async function loadProjectComponents(options: {
  skills?: string[];
  mcp?: string;
  exclude?: string[];
  excludeFor?: string[];
  onExclude?: (path: string) => void;
  executableFiles?: string[];
  projectRoot?: string;
}): Promise<{ source: ProjectComponents; issues: AgentPluginIssue[] }> {
  const issues: AgentPluginIssue[] = [];
  const source: ProjectComponents = { origin: "direct", skills: [] };
  const names = new Set<string>();
  for (const directory of options.skills ?? []) {
    const data = await inventory(
      resolve(directory),
      [...DEFAULT_EXCLUDES, ...(options.exclude ?? []), ...(options.excludeFor ?? [])],
      issues,
      options.onExclude,
      true,
    );
    if (!data) continue;
    const nested: InventoryResult = {
      files: data.files.map((file) => ({ ...file, path: "skills/" + file.path })),
      directories: new Set(["skills", ...[...data.directories].filter(Boolean).map((path) => "skills/" + path)]),
    };
    // Direct project sources are delivered as their original files. Harnesses
    // may attach native frontmatter alongside the portable Agent Skills fields,
    // so validate the standard fields while preserving additional metadata.
    // Packaged components remain strict because their manifest promises the
    // portable package contract rather than a harness-owned local source tree.
    for (const skill of loadSkills(nested, issues, { allowAdditionalFields: true })) {
      if (names.has(skill.name)) {
        issue(issues, "error", "skill", `duplicate skill name ${skill.name}`);
        continue;
      }
      names.add(skill.name);
      source.skills.push({
        name: skill.name,
        ...(skill.policy === undefined ? {} : { policy: skill.policy }),
        source: resolve(directory, skill.directory.slice(7)),
        files: nested.files
          .filter((f) => f.path.startsWith(skill.directory + "/"))
          .map((f) => ({ ...f, path: f.path.slice(skill.directory.length + 1) })),
      });
    }
  }
  // Declared against `<skill>/<path>` -- where the file lands, not where it was
  // read from. The two cannot disagree: a skill's `name` must equal its own
  // directory (`validateSkillFrontmatter`), and the projector writes it to
  // `<destination>/<skill.name>`. Resolved after every listed directory is
  // loaded, so one declaration can name files across all of them, and so a
  // duplicate skill name is rejected first rather than silently deciding which
  // of two files an entry meant.
  await validateExcludedExecutables(options.executableFiles, options.excludeFor, options.skills ?? [], issues, true);
  applyExecutableFiles(
    options.executableFiles?.filter((path) => !excludedByTarget(path, options.excludeFor, true)),
    (path) => {
      const separator = path.indexOf("/");
      if (separator <= 0) return undefined;
      const skill = source.skills.find((candidate) => candidate.name === path.slice(0, separator));
      return skill?.files.find((file) => file.path === path.slice(separator + 1));
    },
    issues,
  );
  const mcpExcluded = excluded("mcp.json", [...(options.exclude ?? []), ...(options.excludeFor ?? [])]);
  if (options.mcp && mcpExcluded) options.onExclude?.("mcp.json");
  if (options.mcp && !mcpExcluded) {
    const requested = resolve(options.mcp);
    let direct: { path: string; contents: Buffer } | undefined;
    try {
      const path = await realpath(requested);
      if (DEFAULT_EXCLUDES.some((pattern) => minimatch(path.replaceAll("\\", "/"), pattern, MATCH))) {
        issue(issues, "error", "mcp", "MCP source is an excluded secret/configuration file", requested);
      } else direct = { path, contents: await readFile(path) };
    } catch (error) {
      issue(
        issues,
        "error",
        "mcp",
        `could not load direct MCP source ${JSON.stringify(requested)}: ${error instanceof Error ? error.message : String(error)}`,
        requested,
      );
    }
    if (direct) {
      const file = { path: "mcp.json", contents: direct.contents, mode: 0o644 };
      const root = resolve(direct.path, "..");
      const projectRoot = options.projectRoot === undefined ? undefined : await canonicalCandidate(options.projectRoot);
      const config = loadMcp(root, { files: [file], directories: new Set() }, issues, AGENT_PLUGIN_MCP_SCHEMA, {
        direct: { projectRoot },
      });
      if (config) {
        await validateDirectMcpPaths(config, root, issues, options.projectRoot);
        source.mcp = { root, config };
      }
    }
  }
  return { source, issues };
}
