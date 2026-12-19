import type { FileShapes, ShellShapes, ToolInvocation, ToolKind } from "@hooknostic/sdk";
import { fileCodec, shellCodec } from "@hooknostic/sdk";

/**
 * Codex tool-name classification: shell paths surface as `Bash` /
 * `exec_command`; `apply_patch` is the edit path; local function tools like
 * `update_plan` stay "other"; `spawn_agent` is the subagent tool; MCP tools
 * follow the `mcp__<server>__<tool>` convention.
 *
 * Captured at the hook boundary on 0.156.1 (`.capture/file-tools/README.md`):
 * `apply_patch` and `view_image` reach PreToolUse under their own names. Codex
 * has no dedicated read or write tool -- reads go through the shell. `Write`,
 * `Edit` and `Agent` are matcher aliases Codex accepts for Claude-style hook
 * configurations and never serializes as a payload's `tool_name`
 * (codex-rs `hook_names.rs`); they stay here as defensive entries, like `Read`,
 * which has no observation at all.
 */
export const CODEX_TOOL_KINDS: Record<string, ToolKind> = {
  Bash: "shell",
  exec_command: "shell",
  shell: "shell",
  apply_patch: "file.edit",
  Edit: "file.edit",
  Write: "file.write",
  Read: "file.read",
  view_image: "file.read",
  web_search: "web.search",
  WebSearch: "web.search",
  spawn_agent: "agent",
  Agent: "agent",
  update_plan: "other",
};

/**
 * Codex's shell tools disagree about the key: `Bash` uses `command`,
 * `exec_command` uses `cmd` and carries `workdir`. At the hook boundary,
 * 0.151.0 translates `exec_command` calls into `Bash`/`command` payloads (and
 * drops `workdir` from `tool_input`; from 0.166.0 it reaches the hook as the
 * envelope's `cwd` instead, `.capture/codex-tool-cwd`, which this table does not
 * read), so the `exec_command` entry is defensive coverage for a
 * version or surface that passes the router shape through -- its provenance is
 * the router debug log, not a captured hook payload. See
 * `.capture/codex-tools/README.md`. `shell` as a tool NAME was never observed
 * and its shape is unknown, so it is deliberately absent: a hook falls back to
 * `input` rather than being handed a guess.
 *
 * No entry declares a dialect (ADR-0029). The model selects the interpreter per
 * call and the hook input does not carry the selector: identical `Bash`
 * payloads ran PowerShell and cmd on Windows, and bash, zsh, dash and
 * PowerShell on Linux (`.capture/shell-dialects`). The view's `dialect` stays
 * absent, which is the signal that the grammar is unknown.
 */
export const CODEX_SHELL_SHAPES: ShellShapes = {
  Bash: { commandKey: "command" },
  exec_command: { commandKey: "cmd", cwdKey: "workdir" },
};

export const codexShellCodec = shellCodec(CODEX_SHELL_SHAPES);

/**
 * Captured on 0.156.1 (fixtures/codex/0.148/pre-tool-apply-patch-*,
 * pre-tool-view-image): `apply_patch` is freeform and reaches hooks as
 * `{ command: <patch> }`, its paths inside the patch; `view_image` names its file
 * `path`. The alias names (Write/Edit/Read) never appear in a payload and stay
 * absent (ADR-0026).
 */
export const CODEX_FILE_SHAPES: FileShapes = {
  apply_patch: { patchKey: "command" },
  view_image: { pathKey: "path" },
};

export const codexFileCodec = fileCodec(CODEX_FILE_SHAPES);

/**
 * The tools whose stated directory can be the call's (ADR-0045): `Bash`
 * (exec_command) and an intercepted `apply_patch`. The decoder decides from the
 * payload's markers whether one call's is; nothing here reads the envelope.
 */
const TOOL_CWD_TOOLS: ReadonlySet<string> = new Set(["Bash", "apply_patch"]);

/**
 * `reported.cwd` is the directory the harness stated for the call, which the
 * decoder passes only where the payload's markers establish it as the call's.
 * `toolCwd` says whether the target's range rates `tool.cwd` (settled by the
 * caller: this module is the shim's, which bundles no semver library). Both
 * are needed, and only `Bash` and `apply_patch` take it.
 */
export function classifyCodexTool(
  nativeName: string,
  input: unknown,
  reported?: { cwd?: string },
  toolCwd = false,
): ToolInvocation {
  // An empty directory names nothing; the decoder never states one.
  const cwd = toolCwd && TOOL_CWD_TOOLS.has(nativeName) && reported?.cwd !== "" ? reported?.cwd : undefined;
  const mcpMatch = /^mcp__(.+)__([^_].*)$/.exec(nativeName);
  if (mcpMatch) {
    return {
      kind: "mcp",
      nativeName,
      input,
      mcp: { server: mcpMatch[1]!, tool: mcpMatch[2]! },
    };
  }
  const shell = codexShellCodec.classify(nativeName, input);
  const file = codexFileCodec.classify(nativeName, input);
  return {
    kind: (Object.hasOwn(CODEX_TOOL_KINDS, nativeName) ? CODEX_TOOL_KINDS[nativeName] : undefined) ?? "other",
    nativeName,
    input,
    ...(shell !== undefined ? { shell } : {}),
    ...(file !== undefined ? { file } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
  };
}
