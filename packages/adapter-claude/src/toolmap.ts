import type { FileShapes, ShellShapes, ToolInvocation, ToolKind } from "@hooknostic/sdk";
import { fileCodec, shellCodec } from "@hooknostic/sdk";

/**
 * Best-effort classification of Claude Code tool names into normalized
 * categories. Unknown tools are "other"; the native name always survives.
 * MCP tools follow `mcp__<server>__<tool>` (plugin-bundled servers appear as
 * `mcp__plugin_<plugin>_<server>__<tool>` and keep the composite server id).
 */
export const CLAUDE_TOOL_KINDS: Record<string, ToolKind> = {
  Bash: "shell",
  PowerShell: "shell",
  // A shell command Claude watches in the background (.capture/claude-hook-surface).
  // Classified here, it also joins the native matcher generated for
  // `kind: "shell"` (see CLAUDE_SHELL_SHAPES for why that matters).
  Monitor: "shell",
  BashOutput: "other",
  Read: "file.read",
  Glob: "file.read",
  Grep: "file.read",
  Write: "file.write",
  Edit: "file.edit",
  MultiEdit: "file.edit",
  NotebookEdit: "file.edit",
  WebFetch: "web.fetch",
  WebSearch: "web.search",
  Task: "agent",
  Agent: "agent",
};

/**
 * Claude's shell tools name the command `command`. Both entries are
 * capture-backed: `fixtures/claude/2.1/pre-tool-bash.input.json` and
 * `pre-tool-powershell.input.json` (the latter captured 2.1.250 -- it had
 * rested on inference). Anything else shell-kind is absent from the table, so
 * both codec directions decline rather than guess. Neither tool has a working-directory
 * key.
 *
 * Each tool pins a grammar family (ADR-0029, `.capture/shell-dialects`): `Bash`
 * ran bash or zsh on Windows, macOS and Linux, including where the host pointed
 * it at fish, tcsh, PowerShell or cmd; `PowerShell` ran Windows PowerShell or
 * PowerShell 7 depending on what `PATH` resolved, under identical hook input.
 * So the dialect is a family, and the tool name is what establishes it. A
 * Windows host with no Git for Windows produced no `Bash` call: where Claude
 * Code started, `PowerShell` was the only shell tool it advertised, whatever
 * its Git Bash path variable named. `toolmap.test.ts` holds both pins to
 * every captured call.
 *
 * `Monitor` runs its `command` as a background watch (pre-tool-monitor,
 * captured 2.1.337). A hook matched as `Bash` gets a Bash-named copy of that
 * command, indistinguishable from a real Bash call, whose `updatedInput` Claude
 * ignores while a deny holds; a matcher naming `Monitor` gets Monitor's own
 * input, where both apply. Classifying Monitor as shell puts it in the
 * matcher generated for `kind: "shell"`, so a shell guard's rewrite applies to
 * Monitor commands too, and a plugin with a matcherless hook still shows its
 * shell guards the command. A hook that names `Bash` by `nativeName` gets
 * Claude's Bash-named copy, as Claude's own `Bash` matcher does: its deny holds
 * and its rewrite is still ignored (the `tool.before.input.replace` rationale
 * says so). That holds only while the event's one matcher leaves Monitor out;
 * the generator refuses a blocking Bash-only hook beside one that admits it
 * (`assertBashGuardsSeeMonitor`). A WebSocket watch is no shell command: see `claudeToolKind`. No
 * dialect: no capture has established which interpreter runs a Monitor
 * command, so it stays absent (ADR-0029).
 */
export const CLAUDE_SHELL_SHAPES: ShellShapes = {
  Bash: { commandKey: "command", dialect: "posix" },
  Monitor: { commandKey: "command" },
  PowerShell: { commandKey: "command", dialect: "powershell" },
};

export const claudeShellCodec = shellCodec(CLAUDE_SHELL_SHAPES);

/**
 * Claude's file tools name their one target `file_path`; NotebookEdit names it
 * `notebook_path`. Each entry is capture-backed: pre-tool-read (2.1.238) and
 * pre-tool-{write,edit,notebookedit} (2.1.283). MultiEdit was not advertised on
 * 2.1.283 and Glob/Grep target a pattern, not a file -- all absent (ADR-0026).
 */
export const CLAUDE_FILE_SHAPES: FileShapes = {
  Read: { pathKey: "file_path" },
  Write: { pathKey: "file_path" },
  Edit: { pathKey: "file_path" },
  NotebookEdit: { pathKey: "notebook_path" },
};

export const claudeFileCodec = fileCodec(CLAUDE_FILE_SHAPES);

export const CLAUDE_MCP_TOOL = /^mcp__(.+)__([^_].*)$/;

/**
 * The kind of one call. By name, except Monitor's WebSocket watch: Monitor
 * takes a shell `command` or a `ws` source, never both (its schema), and a
 * watch runs no shell command (pre-tool-monitor-ws, captured 2.1.337). Claude
 * does not run a `Bash` matcher's hooks for one; here it is `other`, so a
 * shell guard never meets a "shell" call it cannot read. Monitor stays in the
 * shell vocabulary, so the generated matcher still delivers its commands.
 * Because the kind follows the source, a replacement may not switch it:
 * `validateClaudeEffect` refuses one (HN401), since the hooks a dispatch runs
 * were chosen by the kind the call arrived with.
 */
function claudeToolKind(nativeName: string, input: unknown): ToolKind {
  const kind = (Object.hasOwn(CLAUDE_TOOL_KINDS, nativeName) ? CLAUDE_TOOL_KINDS[nativeName] : undefined) ?? "other";
  const watch =
    nativeName === "Monitor" &&
    input !== null &&
    typeof input === "object" &&
    Object.hasOwn(input, "ws") &&
    !Object.hasOwn(input, "command");
  return watch ? "other" : kind;
}

export function classifyClaudeTool(nativeName: string, input: unknown): ToolInvocation {
  const mcpMatch = CLAUDE_MCP_TOOL.exec(nativeName);
  if (mcpMatch) {
    return {
      kind: "mcp",
      nativeName,
      input,
      mcp: { server: mcpMatch[1]!, tool: mcpMatch[2]! },
    };
  }
  const shell = claudeShellCodec.classify(nativeName, input);
  const file = claudeFileCodec.classify(nativeName, input);
  return {
    kind: claudeToolKind(nativeName, input),
    nativeName,
    input,
    ...(shell !== undefined ? { shell } : {}),
    ...(file !== undefined ? { file } : {}),
  };
}
