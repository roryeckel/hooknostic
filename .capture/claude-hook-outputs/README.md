# Claude Code hook outputs: tool output replacement

Evidence class: **live-probe** for behaviour (which value reached the next
model request, or what the harness did, observed by effect) and **captured**
for the hook payloads promoted to `fixtures/claude/2.1`. Run on
**2026-12-08** on Windows against Claude Code **2.1.337** and the **2.1.238**
reference build, each installed from npm into an isolated directory with
`--ignore-scripts` and its own `install.cjs` run explicitly. No model credits:
every probe runs against the repository's loopback playback model
(`packages/cli/test/harness-playback.ts`), so model responses and tool-call
argument values are scripted; hook payloads and the harness's behaviour are
not.

## Method

`common.mjs` is the plumbing the `.capture/claude-hook-surface` probes use,
extended. Each run gets a fresh git-initialized project and an isolated
`CLAUDE_CONFIG_DIR` seeded with the playback lane's constructed onboarding
state. Hooks are user-settings command hooks: `hook.mjs`, written per run,
tees each dispatch's stdin and answers from `answers.json` by a per-entry
label. An answer can name the one tool it applies to (`$onlyTool`), derive
`updatedToolOutput` from the received `tool_response` with one field replaced
(`$fromResponse`, a shape-correct replacement), or print plain stdout
(`$stdout`). The environment drops model credentials and an enclosing Claude
session's variables (except `CLAUDE_CODE_GIT_BASH_PATH`) and keeps the
playback lane's traffic settings.

```powershell
pnpm run bundle
$env:HOOKNOSTIC_CLAUDE_BIN = "<scratch>\claude-2.1.337\node_modules\@anthropic-ai\claude-code\bin\claude.exe"
$env:HKN_PROBE_OUT = "<scratch>\out"        # default: .capture/claude-hook-outputs/captured (git-ignored)
$env:HKN_PROBE_SCRATCH = "<scratch>\runs"   # default: the OS temp directory
node --experimental-strip-types .capture/claude-hook-outputs/tool-output.mjs
node --experimental-strip-types .capture/claude-hook-outputs/promote.mjs [--fixtures]
```

## 1. `updatedToolOutput`

**Question.** The hooks reference (PostToolUse decision control) documents
`hookSpecificOutput.updatedToolOutput` (CHANGELOG 2.1.121: all tools, before
that MCP only): it replaces the tool's output before Claude sees it, the value
"must match the tool's output shape", and otherwise "Claude can get what the
tool returned instead of your replacement". `updatedMCPToolOutput` is the
MCP-only predecessor. Which values reach the model, per tool?

**Method.** `tool-output.mjs` runs one headless `-p` session per case
(`--dangerously-skip-permissions`) whose scripted model calls one tool: Bash
printing `hkn-original-output`, the playback lane's stdio MCP fixture tool
(`hooknostic-mcp-tool-output`), or Read on a seeded file holding
`hkn-original-file`. A PostToolUse hook answers that tool only, with a
replacement carrying a per-run nonce. The next model request's tool_result
shows what the model was given. `*-original` cases answer nothing and record
the tool's own `tool_response`.

**Observations.** Identical on both builds except the one marked.

| Tool | Replacement | Model saw |
| --- | --- | --- |
| Bash | `{stdout, stderr: "", interrupted: false, isImage: false}` | replacement |
| Bash | its own `tool_response` with `stdout` changed | replacement |
| Bash | a bare string | **original** |
| Bash | `{stdout}` alone | **original** |
| Bash | `{text}` | **original** |
| Bash | `updatedMCPToolOutput` string | **original** |
| MCP tool | a string | replacement |
| MCP tool | `[{type: "text", text}]` | replacement, as a block |
| MCP tool | `updatedMCPToolOutput` string | replacement |
| MCP tool | an object `{text}` | 2.1.337: replacement, JSON-encoded; **2.1.238: the call failed**, and the model read `e.reduce is not a function …` as an error result |
| Read | its own `tool_response` with `file.content` changed | replacement (the line counts stay the original's) |
| Read | a bare string | **original** |

No rejection was reported anywhere: not on stderr, not in the stream-json
transcript. Bash's `tool_response` is `{stdout, stderr, interrupted, isImage,
noOutputExpected}`; the four-field form was enough. Read's is `{type: "text",
file: {filePath, content, numLines, startLine, totalLines}}`. The MCP tool's
is the server's content-block array.

**Consequences.**

- `tool.after.output.replace` is rated **`approximate`**: Claude replaces
  output only in each tool's own shape, a portable value is not that, and
  anything else falls back to the original without a word. The adapter
  (`packages/adapter-claude/src/output.ts`) lowers a portable `replaceOutput`:
  - an MCP tool gets a string or content blocks as they are, and any other
    value JSON-encoded, the text the other adapters send and the one form that
    reaches the model on both builds;
  - for a built-in tool an object passes through as the author's native shape,
    which Claude checks;
  - a string lands where a captured shape says: Bash's `stdout` (with `stderr`
    emptied, so the model reads only the replacement) and a text Read's
    `file.content`;
  - a string for any other built-in tool, or a non-string non-object, is not
    sent; the shim writes one line to stderr saying the original reaches the
    model, instead of the replacement vanishing silently.
- No profile split: JSON-encoding objects for MCP tools sidesteps the one
  version difference.
- Fixtures `post-tool-mcp` and `post-tool-read` (captured 2.1.337), and
  constructed expected outputs `post-tool-replace-{bash,read,mcp}`.

## Not established

- Output shapes of other built-in tools (Write, Edit, Grep, Glob, WebFetch,
  PowerShell, Monitor): a string replacement is declined for them until one is
  captured.
- Cowork cloud sessions, where the reference says the field is ignored for
  some tools.
