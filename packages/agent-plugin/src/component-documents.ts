import { type DuplicateKeys, parseDocumentJson } from "./document-json.js";
import { isJsonObject } from "./json.js";
import { classifyStdioCwd } from "./placeholders.js";
import {
  AGENT_PLUGIN_HOOK_EVENTS,
  AGENT_PLUGIN_HOOKS_SCHEMA_1_1,
  AGENT_PLUGIN_MCP_SCHEMA,
  type AgentPluginExtensions,
  type AgentPluginFile,
  type AgentPluginHookDeclaration,
  type AgentPluginHookEvent,
  type AgentPluginHookHandler,
  type AgentPluginIssue,
  type AgentPluginMcpConfig,
  type AgentPluginPackage,
  type LoadAgentPluginOptions,
} from "./types.js";

/** Guard direct projector calls as well as core's build path. */
export function assertNativeSource(source: AgentPluginPackage): void {
  if (source.specVersion !== "1.0.0") {
    throw new Error(`Cannot project Agent Plugins ${source.specVersion} through a 1.0.0 projector.`);
  }
}

export interface InventoryResult {
  files: AgentPluginFile[];
  directories: Set<string>;
}

export function pointerToken(key: string): string {
  return key.replaceAll("~", "~0").replaceAll("/", "~1");
}

export function isExtensions(value: unknown): value is AgentPluginExtensions {
  return isJsonObject(value) && Object.values(value).every(isJsonObject);
}

/** The 1.1 command grammar is shared by MCP and hooks. No shell parsing or placeholder expansion. */
export function isExecutableToken(command: unknown): command is string {
  if (typeof command !== "string" || !command || /[:\\]/.test(command) || command.includes("\0")) return false;
  if (command.startsWith("./")) {
    // Use the same cross-platform segment walk as a rooted cwd, then check
    // the actual file and mode against the inventory, not the build host.
    const path = classifyStdioCwd(command);
    return path !== undefined && path.relative !== "." && !command.endsWith("/");
  }
  return command !== "." && command !== ".." && !/[\s/]/.test(command);
}

export function reportDuplicateKeys(
  value: unknown,
  path: string,
  duplicates: DuplicateKeys,
  issues: AgentPluginIssue[],
  scope: "manifest" | "hooks" | "mcp",
  recognized?: ReadonlySet<string>,
): boolean {
  const keys = isJsonObject(value) && duplicates.get(value);
  if (!keys) return false;
  const before = issues.length;
  for (const key of keys) {
    if (recognized && !recognized.has(key)) continue;
    issues.push({
      severity: scope === "manifest" ? "error" : "warn",
      scope,
      path: `${path}/${pointerToken(key)}`,
      message: `Duplicate key ${JSON.stringify(key)} in ${scope === "manifest" ? "plugin" : scope}.json. Specify each key only once.`,
    });
  }
  return issues.length !== before;
}

/** Only the outer document fails as a unit (§§7.2.2, 7.3.2). */
export function readComponent(
  inventory: InventoryResult,
  issues: AgentPluginIssue[],
  schema: AgentPluginMcpConfig["$schema"] | typeof AGENT_PLUGIN_HOOKS_SCHEMA_1_1,
  forExport = false,
) {
  const scope = schema === AGENT_PLUGIN_HOOKS_SCHEMA_1_1 ? "hooks" : "mcp";
  const key = scope === "hooks" ? "hooks" : "mcpServers";
  const path = `${scope}.json`;
  const disable = (why: string) => {
    issues.push({
      severity: "warn",
      scope,
      path,
      message: `${path} ${why}; ${scope === "mcp" ? "MCP was" : "hooks were"} disabled.`,
    });
  };
  const file = inventory.files.find((candidate) => candidate.path === path);
  if (!file) {
    if (inventory.directories.has(path)) disable("is not a regular file");
    return undefined;
  }
  let document;
  try {
    document = parseDocumentJson(file.contents);
  } catch (error) {
    disable(`could not be loaded: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
  const { value, conflictingSchema } = document;
  // Only a 1.0-only MCP reader can accept repeats, and only once all
  // declarations agree on the document's version.
  const legacy = schema === AGENT_PLUGIN_MCP_SCHEMA && !forExport && !conflictingSchema;
  const duplicates: DuplicateKeys = legacy ? new WeakMap() : document.duplicates;
  if (reportDuplicateKeys(value, `${path}#`, duplicates, issues, scope)) return undefined;
  if (!isJsonObject(value) || value["$schema"] !== schema) {
    disable(`must target ${schema}`);
    return undefined;
  }
  const entries = value[key];
  if (Object.keys(value).length !== 2 || !isJsonObject(entries)) {
    disable(`must contain only $schema and a ${key} object`);
    return undefined;
  }
  return { entries, duplicates };
}

function isHookEvent(name: string): name is AgentPluginHookEvent {
  return AGENT_PLUGIN_HOOK_EVENTS.some((event) => event === name);
}

function isHandler(value: unknown): value is AgentPluginHookHandler {
  if (!isJsonObject(value) || !isExecutableToken(value["command"])) return false;
  const args = value["args"];
  return (
    Object.keys(value).every((key) => key === "command" || key === "args" || key === "extensions") &&
    (args === undefined || (Array.isArray(args) && args.every((item) => typeof item === "string"))) &&
    (value["extensions"] === undefined || isExtensions(value["extensions"]))
  );
}

// JSON escapes can carry text that a process cannot receive intact. Check
// each token separately: surrogates in adjacent arguments cannot form a pair.
function reportInvalidLaunchText(handler: Record<string, unknown>, pointer: string, issues: AgentPluginIssue[]) {
  const before = issues.length;
  const check = (value: unknown, field: string) => {
    if (typeof value !== "string") return;
    let problem: string;
    if (value.includes("\0")) problem = "a NUL character";
    else if (/[\ud800-\udfff]/u.test(value)) problem = "an unpaired surrogate";
    else return;
    issues.push({
      severity: "warn",
      scope: "hooks",
      path: `${pointer}/${field}`,
      message: `Hook handler skipped: ${field} contains ${problem}. Use Unicode text without NUL.`,
    });
  };
  check(handler["command"], "command");
  const args = handler["args"];
  if (Array.isArray(args)) args.forEach((arg, index) => check(arg, `args/${index}`));
  return issues.length > before;
}

export function loadHooks(
  inventory: InventoryResult,
  issues: AgentPluginIssue[],
  selection: Pick<LoadAgentPluginOptions, "excludeHookEvents" | "onExcludeHook">,
): AgentPluginHookDeclaration[] | undefined {
  const document = readComponent(inventory, issues, AGENT_PLUGIN_HOOKS_SCHEMA_1_1);
  if (!document) return undefined;
  const { entries: events, duplicates } = document;
  const hooks: AgentPluginHookDeclaration[] = [];
  for (const [event, handlers] of Object.entries(events)) {
    const path = `hooks.json#/hooks/${pointerToken(event)}`;
    if (duplicates.get(events)?.has(event)) {
      issues.push({
        severity: "warn",
        scope: "hooks",
        path,
        message: `Duplicate event key ${JSON.stringify(event)} in hooks.json. Put all commands for the event in one array.`,
      });
      continue;
    }
    if (!isHookEvent(event) || !Array.isArray(handlers) || handlers.length === 0) {
      issues.push({
        severity: "warn",
        scope: "hooks",
        path,
        message: isHookEvent(event)
          ? `${event} must be a nonempty array and was skipped.`
          : `Unknown hook event ${JSON.stringify(event)} was skipped.`,
      });
      continue;
    }
    if (selection.excludeHookEvents?.includes(event)) {
      for (const index of handlers.keys()) selection.onExcludeHook?.(event, index);
      continue;
    }
    for (const [index, handler] of handlers.entries()) {
      const pointer = `${path}/${index}`;
      if (isJsonObject(handler)) {
        if (reportDuplicateKeys(handler, pointer, duplicates, issues, "hooks")) continue;
        if (reportDuplicateKeys(handler["extensions"], `${pointer}/extensions`, duplicates, issues, "hooks")) continue;
        if (reportInvalidLaunchText(handler, pointer, issues)) continue;
      }
      if (isHandler(handler)) hooks.push({ event, index, handler });
      else
        issues.push({
          severity: "warn",
          scope: "hooks",
          path: pointer,
          message: `${event} handler ${index} was skipped: expected an executable command, optional string args and optional extension objects only.`,
        });
    }
  }
  return hooks;
}
