import { pointerToken } from "./component-documents.js";
import { stringifyDocumentJson } from "./document-json.js";
import { checkUpgradeKeys, readPackageInventory } from "./load.js";
import { projectSkillText } from "./skill-text.js";
import { isRejectedSkillPath } from "./skills.js";
import {
  AGENT_PLUGIN_HOOKS_SCHEMA_1_1,
  AGENT_PLUGIN_MANIFEST_SCHEMA_1_1,
  AGENT_PLUGIN_MCP_SCHEMA_1_1,
  type AgentPluginExtensions,
  type AgentPluginFile,
  type AgentPluginHookDeclaration,
  type AgentPluginHookEvent,
  type AgentPluginHookHandler,
  type AgentPluginIssue,
  type AgentPluginManifestV1_1,
  type AgentPluginPackage,
  type AgentPluginPackageV1_1,
} from "./types.js";

const DOCUMENTS = new Set(["plugin.json", "hooks.json", "mcp.json"]);

// §8 requires reverse-domain names but gives no DNS grammar. Check the
// structure on the emitted documents only; namespace contents are opaque.
function checkExtensionNames(output: AgentPluginPackageV1_1, issues: AgentPluginIssue[]) {
  const check = (scope: "manifest" | "mcp" | "hooks", path: string, extensions?: AgentPluginExtensions) => {
    for (const name of Object.keys(extensions ?? {})) {
      if (name.includes(".") && name.split(".").every(Boolean) && !/[\s\p{Cc}/\\]/u.test(name)) continue;
      issues.push({
        scope,
        severity: "error",
        path: `${path}/extensions/${pointerToken(name)}`,
        message: `Invalid extension namespace ${JSON.stringify(name)}. Use a reverse-domain name like "org.example" with at least two nonempty parts and no whitespace, control characters or path separators.`,
      });
    }
  };
  check("manifest", "plugin.json#", output.manifest.extensions);
  for (const [name, server] of Object.entries(output.mcp?.mcpServers ?? {}))
    check("mcp", `mcp.json#/mcpServers/${pointerToken(name)}`, server.extensions);
  for (const { event, index, handler } of output.hooks ?? [])
    check("hooks", `hooks.json#/hooks/${event}/${index}`, handler.extensions);
}

export interface SerializeAgentPluginOptions {
  /** Already selected and validated component inventory, after author exclusions. */
  source?: AgentPluginPackage;
  /** The entry supplies package identity when no component manifest exists. */
  entry?: Pick<AgentPluginManifestV1_1, "name" | "version" | "description">;
  /** Commands to append, never a replacement for existing occurrences. */
  append: readonly Pick<AgentPluginHookDeclaration, "event" | "handler">[];
  /** Other files, including any generated dispatcher and materialized trees. */
  additionalFiles: readonly AgentPluginFile[];
  /** Identify provider-owned executables in diagnostics. */
  materializedPaths?: ReadonlySet<string>;
  /** Only when a diagnostic caller deliberately skips materialization. */
  deferredCommandRoots?: readonly string[];
}

/**
 * Assemble an offline 1.1.0 package. The compiler decides whether recoverable
 * input issues permit export; every issue with the emitted tree is fatal.
 * Successful inventories are in full path order, as on a 1.1 reload.
 */
export function serializeAgentPlugin(options: SerializeAgentPluginOptions) {
  const { source, entry } = options;
  const issues: AgentPluginIssue[] = [];
  if (source?.specVersion === "1.0.0") {
    checkUpgradeKeys(source, issues);
    for (const issue of issues) issue.severity = "error";
  }
  const reject = (path: string, message: string) => {
    issues.push({ scope: "file", severity: "error", path, message });
  };
  const checkPath = (path: string) => {
    if (
      /[\\:]/.test(path) ||
      path.includes("\0") ||
      path.split("/").some((part) => !part || part === "." || part === "..")
    )
      reject(path, `Expected a package-relative POSIX path, got ${JSON.stringify(path)}.`);
  };
  if (entry && source) {
    if (entry.name !== source.manifest.name)
      reject("plugin.json", `Entry name "${entry.name}" does not match plugin.json name "${source.manifest.name}".`);
    if (
      entry.version !== undefined &&
      source.manifest.version !== undefined &&
      entry.version !== source.manifest.version
    )
      reject("plugin.json", "Entry and plugin.json declare different versions.");
  }
  const manifest: AgentPluginManifestV1_1 = {
    name: source?.manifest.name ?? entry?.name ?? "",
    ...source?.manifest,
    $schema: AGENT_PLUGIN_MANIFEST_SCHEMA_1_1,
  };
  if (entry?.version !== undefined) manifest.version ??= entry.version;
  if (entry?.description !== undefined) manifest.description ??= entry.description;

  const files: AgentPluginFile[] = [];
  const directories = new Set<string>();
  const rejected = source && isRejectedSkillPath(source);
  const document = (path: string, value: unknown) => {
    files.push({ path, contents: Buffer.from(`${stringifyDocumentJson(value)}\n`), mode: 0o644 });
  };
  // Canonicalize the field order on the first write, including fields filled
  // from the entry, so a second pass with no entry is byte-stable.
  document(
    "plugin.json",
    Object.fromEntries(Object.entries(manifest).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
  );
  if (source?.mcp) document("mcp.json", { $schema: AGENT_PLUGIN_MCP_SCHEMA_1_1, mcpServers: source.mcp.mcpServers });
  const authored = source?.specVersion === "1.1.0" ? source.hooks : undefined;
  const hooks: Partial<Record<AgentPluginHookEvent, AgentPluginHookHandler[]>> = {};
  for (const { event, handler } of [...(authored ?? []), ...options.append]) (hooks[event] ??= []).push(handler);
  if (authored || options.append.length) document("hooks.json", { $schema: AGENT_PLUGIN_HOOKS_SCHEMA_1_1, hooks });

  for (const file of source?.files ?? []) {
    if (file.path === "hooks.json" && source?.specVersion === "1.0.0")
      reject(
        file.path,
        "A 1.0 hooks.json is opaque. Migrate the package explicitly or exclude hooks.json before export.",
      );
    if (DOCUMENTS.has(file.path) || rejected?.(file.path)) continue;
    files.push(file);
  }
  for (const path of source?.directories ?? []) if (!rejected?.(`${path}/`)) directories.add(path);
  for (const file of options.additionalFiles) {
    if (DOCUMENTS.has(file.path)) reject(file.path, `${file.path} is reserved for the package writer.`);
    files.push(file);
  }

  // Check aliases even when there isn't a generated file for that component:
  // Hooks.json must not turn into an active registration on another machine.
  const taken = new Set<string>();
  for (const { path, mode } of files) {
    checkPath(path);
    if (mode !== 0o644 && mode !== 0o755) reject(path, `Invalid mode for ${path}: expected 0644 or 0755.`);
    const folded = path.toLowerCase();
    if (taken.has(folded) || (DOCUMENTS.has(folded) && !DOCUMENTS.has(path)))
      reject(path, `Package file collision at ${path}.`);
    taken.add(folded);
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) directories.add(parts.slice(0, i).join("/"));
    if (/^assets(?:\/|$)/i.test(path) && !/^assets\/icon\.(png|svg|webp)$/.test(path))
      reject(path, `${path} is reserved for standard assets in Agent Plugins 1.1.0.`);
    if (/^skills\/[^/]+\/SKILL\.md$/i.test(path) && !/^skills\/[^/]+\/SKILL\.md$/.test(path))
      reject(path, `${path} aliases a skill manifest on case-insensitive filesystems. Use skills/<name>/SKILL.md.`);
  }
  for (const path of directories) {
    checkPath(path);
    if (
      DOCUMENTS.has(path.toLowerCase()) ||
      taken.has(path.toLowerCase()) ||
      (/^assets(?:\/|$)/i.test(path) && path !== "assets")
    )
      reject(path, `Package directory ${path} occupies a reserved path or file.`);
  }
  const checked = readPackageInventory(source?.root ?? ".", { files, directories }, [], {
    ...(options.deferredCommandRoots ? { deferredRoots: options.deferredCommandRoots } : {}),
    ...(options.materializedPaths ? { materializedPaths: options.materializedPaths } : {}),
  });
  for (const issue of checked.issues) issues.push({ ...issue, severity: "error" });
  if (checked.package?.specVersion === "1.1.0") checkExtensionNames(checked.package, issues);
  const byPath = new Map(files.map((file) => [file.path, file]));
  for (const skill of checked.package?.skills ?? []) {
    const file = byPath.get(skill.manifestPath)!;
    if (skill.policy?.allowImplicitInvocation !== undefined)
      reject(
        file.path,
        `${file.path} declares hooknostic/allow-implicit-invocation, which the standard has no way to enforce.`,
      );
    const text = projectSkillText(
      file.contents,
      { skillDirectory: ".", leavesLiteral: () => false },
      { rewrite: false },
    );
    if (text.unexpanded.length)
      reject(file.path, `${file.path} requires native skill expansion: ${text.unexpanded.join(", ")}.`);
  }
  // A direct client evaluates the same validated inventory we'll write,
  // including generated commands and files a provider supplied.
  return {
    files,
    directories: [...directories].sort(),
    issues,
    ...(issues.length === 0 && checked.package?.specVersion === "1.1.0" ? { package: checked.package } : {}),
  };
}
