import type { ReportedToolFacts } from "@hooknostic/core";
import type { FileShapes, ShellShapes, ToolInvocation, ToolKind } from "@hooknostic/sdk";
import { fileCodec, shellCodec } from "@hooknostic/sdk";

/**
 * Captured at the hook boundary: fixtures/opencode/2.0/tool-shell-workdir-before.input.json.
 * No dialect here: the host's configuration picks the interpreter (ADR-0029),
 * and the dialect comes from what the harness states -- see `../shell-statement.ts`.
 * That statement is the `shell` tool's own, and `shell` is the only tool with a
 * view to carry it: a second entry needs its own evidence before it shares it.
 */
export const OPENCODE_V2_SHELL_SHAPES: ShellShapes = { shell: { commandKey: "command", cwdKey: "workdir" } };
export const opencodeV2ShellCodec = shellCodec(OPENCODE_V2_SHELL_SHAPES);

/**
 * Captured at the hook boundary (fixtures/opencode/2.0/tool-{read,write,edit,patch}-before):
 * file tools name their target `path`; `patch` (offered to GPT-like model ids)
 * carries a Codex-grammar patch in `patchText`. glob/grep search a directory and
 * have no view (ADR-0026).
 */
export const OPENCODE_V2_FILE_SHAPES: FileShapes = {
  read: { pathKey: "path" },
  write: { pathKey: "path" },
  edit: { pathKey: "path" },
  patch: { patchKey: "patchText" },
};
export const opencodeV2FileCodec = fileCodec(OPENCODE_V2_FILE_SHAPES);

// Each name has its own tool-*-before fixture in fixtures/opencode/2.0.
// `bash` is absent on purpose: where no tool has that name, a model's call to
// it reached the generated hooks already repaired to the built-in `shell` from
// 2.2.5 in every plugin configuration probed, and was refused unrun before
// that (tool-bash-before, tool-bash-repaired-after). A plugin's own `bash`
// tool is not repaired; its shape is that plugin's, so it stays `other` and a
// `kind: "shell"` hook does not guard it. Search is admission-only. The subagent after fixtures capture a foreground child
// that has completed (tool-subagent-after, up to 2.2.7) and a background one just
// launched (tool-subagent-background-after, 2.3.0).
const kinds: Readonly<Record<string, ToolKind>> = {
  shell: "shell",
  read: "file.read",
  glob: "file.read",
  grep: "file.read",
  write: "file.write",
  edit: "file.edit",
  // Replaces edit/write when the model id looks like a GPT model (tool-patch-before).
  patch: "file.edit",
  webfetch: "web.fetch",
  websearch: "web.search",
  subagent: "agent",
};

/**
 * The path convention of the machine OpenCode runs on, read from the directory
 * the decoder reports for the event (`session.cwd`): the event's own location
 * where it has one, else the plugin's directory, which the shim takes from the
 * plugin context it was set up with (a tool callback such as execute.before
 * carries no location of its own). OpenCode gives both from its own process,
 * so their form is that machine's: a drive-letter path with a backslash on
 * Windows (fixtures/opencode/2.0, captured on Windows) and a root path on Linux
 * (tool-before-watch-linux). Anything else is unknown, a UNC directory such as
 * //server/share/project included: on Windows a root path there would need a
 * drive.
 */
function pathConvention(eventDirectory: string | undefined): "windows" | "posix" | undefined {
  if (eventDirectory === undefined) return undefined;
  if (/^[A-Za-z]:\\/.test(eventDirectory)) return "windows";
  if (/^\/(?![\\/])/.test(eventDirectory)) return "posix";
  return undefined;
}

/**
 * Whether a path names its directory without a base, by the executor's own
 * rules, in the forms a command has been observed to run in. Windows: a drive
 * letter and a separator, captured on 2.0.17 and 2.4.5 (the command printed or
 * wrote that directory). POSIX: a root path, which the Linux playback lane's
 * `tools` drive gives the shell tool as its workdir, checking that the command
 * printed it (packages/cli/test/opencode-v2-playback.test.ts). Not: a Windows
 * path from the root of the current drive (`\dir`, `/dir`) or relative to a
 * drive (`C:dir`), a device path, or on POSIX anything starting with a drive
 * letter. A UNC workdir is left out too: no command has been observed running
 * in the share it names.
 */
function isFullyQualified(path: string, convention: "windows" | "posix"): boolean {
  if (convention === "posix") return path.startsWith("/");
  return /^[A-Za-z]:[\\/]/.test(path);
}

/**
 * `tool.cwd` from the input (ADR-0045): the `shell` tool's `workdir`, when it
 * is fully qualified in the path convention of the machine OpenCode runs on,
 * which `eventDirectory` (the event's `session.cwd`) tells. Without a
 * convention, none. One with a space was captured and honoured on 2.0.17
 * (fixtures/opencode/2.0/tool-shell-workdir-before, the command printed it),
 * and a model's `cwd` reached the hook renamed to an absolute `workdir` and
 * ran there on 2.4.5 (tool-shell-cwd-renamed-before). A relative `workdir`,
 * and a call without one, are not established: the base OpenCode resolves them
 * against in nested checkouts needs a probe. The dispatcher calls this after
 * every rewrite, so the value always follows the input.
 */
export function opencodeV2ToolCwd(nativeName: string, input: unknown, eventDirectory?: string): string | undefined {
  const convention = pathConvention(eventDirectory);
  const cwd = opencodeV2ShellCodec.classify(nativeName, input)?.cwd;
  return cwd !== undefined && convention !== undefined && isFullyQualified(cwd, convention) ? cwd : undefined;
}

/**
 * `toolCwd` says whether the target's range rates `tool.cwd` (settled by the
 * caller: the shim bundles no semver library); `reported.eventDirectory` is
 * the event's `session.cwd`.
 */
export function classifyOpenCodeV2Tool(
  nativeName: string,
  input: unknown,
  reported?: ReportedToolFacts,
  toolCwd = false,
): ToolInvocation {
  const view = opencodeV2ShellCodec.classify(nativeName, input);
  const dialect = reported?.shellDialect;
  const shell = view !== undefined && dialect !== undefined ? { ...view, dialect } : view;
  const file = opencodeV2FileCodec.classify(nativeName, input);
  // Code Mode emits outer execute and inner tool hooks. The inner envelope
  // has no MCP discriminator. Even a connected server's namespace can contain
  // custom tools (fixtures/opencode/2.0/mcp-identity). Preserve both names;
  // exact nativeName matching is the verified guard route until ownership is known.
  const kind = Object.hasOwn(kinds, nativeName) ? kinds[nativeName]! : "other";
  const cwd = toolCwd ? opencodeV2ToolCwd(nativeName, input, reported?.eventDirectory) : undefined;
  return {
    nativeName,
    input,
    kind,
    ...(shell ? { shell } : {}),
    ...(file ? { file } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
  };
}
