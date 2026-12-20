import type { CapabilityProfile } from "@hooknostic/core";

/**
 * The first Claude Code build that runs this adapter's exec-form entries
 * (`command` plus `args`): the version of the `.capture/claude-exec-form`
 * record below. Earlier builds drop the `args`, so no generated hook runs.
 */
export const CLAUDE_EXEC_FORM_FLOOR = "2.1.139";

/**
 * The first Claude Code build whose hook payloads are captured carrying the
 * model (ADR-0049, decision 11): 2.1.347, the `claude-model-2.1.347` record
 * below; 2.1.337 is captured without it. The bound moves down to 2.1.345, the
 * build the CHANGELOG names, only after a loopback capture there.
 */
export const CLAUDE_MODEL_FLOOR = "2.1.347";
/** The builds the model ratings hold for, inside the one profile. */
export const CLAUDE_MODEL_RANGE = `>=${CLAUDE_MODEL_FLOOR} <3`;

/** Only named installation drives qualify for translation, never rolling playback. */
export const sessionBridgeEvidence = [
  {
    id: "claude-session-bridge-2.1.353",
    version: "2.1.353",
    date: "2026-12-19",
    method: "live-probe" as const,
    artifact: ".capture/agent-plugins-boundaries",
    what: "Windows and Linux x64, claude -p: two uniquely named local marketplace plugins hosted relocated Agent Plugins 1.1 SessionStart commands on startup and fork, not on resume or delegation. Successful contexts reached the first request independently of failed commands. Separate data persisted across an update.",
  },
];

/** Separate from bridge-only coverage, even where the builds coincide. */
const sessionPromptControls = [
  {
    id: "claude-session-companion-2.1.353",
    version: "2.1.353",
    date: "2026-12-20",
    method: "live-probe" as const,
    artifact: ".capture/agent-plugins-boundaries",
    what: "Windows and Linux x64, claude -p, two uniquely named local marketplace plugins: native session.start and prompt.before ran beside translated SessionStart. Startup and fork delivered both starts, resume only the native one. Native denial and guard process failure under onHookError: block prevented model requests.",
  },
];

export const promptBridgeControls = [
  {
    id: "claude-prompt-denial-2.1.353",
    version: "2.1.353",
    date: "2026-12-20",
    method: "live-probe" as const,
    artifact: ".capture/agent-plugins-boundaries",
    what: "Windows and Linux x64, claude -p, two uniquely named local marketplace plugins: both UserPromptSubmit hooks started. When the faster one denied (JSON block or exit 2), the other never reached its two-second marker under a ten-second deadline. Both finished on allow and on a slow denial. No denied submission or prompt context reached the model on resume.",
  },
];

export const stopBridgeEvidence = [
  {
    id: "claude-stop-bridge-2.1.353",
    version: "2.1.353",
    date: "2026-12-20",
    method: "live-probe" as const,
    artifact: ".capture/agent-plugins-boundaries",
    what: "Windows and Linux x64, claude -p: two uniquely named local marketplace plugins hosted relocated Agent Plugins 1.1 Stop commands. All successful reasons reached one follow-up. Both saw the continuation flag change from false to true, including after delegation. A new submission on resume reset it. No continuation on failures alone; no native Stop on HTTP 400 or a Linux SIGINT during the request.",
  },
];

const stopPromptControls = [
  {
    id: "claude-stop-companion-2.1.353",
    version: "2.1.353",
    date: "2026-12-20",
    method: "live-probe" as const,
    artifact: ".capture/agent-plugins-boundaries",
    what: "Windows and Linux x64, claude -p, two uniquely named local marketplace plugins: native session.start and prompt.before ran beside translated Stop. Neither a continuation nor delegation repeated the native prompt hooks. A native denial prevented the model request and Stop.",
  },
];

// The earlier mixed drives did not exercise a native Stop registration.
// Only the complete dispatcher qualifies the expanded companion profile.
export const sessionCompanionEvidence = [
  {
    id: "claude-session-with-native-stop-2.1.353",
    version: "2.1.353",
    date: "2026-12-20",
    method: "live-probe" as const,
    artifact: ".capture/agent-plugins-boundaries",
    what: "Windows and Linux x64, claude -p, uniquely named local marketplace plugins: native session.start, prompt.before and turn.stop ran alongside translated SessionStart, with and without translated Stop. Resume repeated only native starts. A native continuation did not replay the prompt or starts.",
  },
];

export const stopCompanionEvidence = [
  {
    id: "claude-stop-with-native-stop-2.1.353",
    version: "2.1.353",
    date: "2026-12-20",
    method: "live-probe" as const,
    artifact: ".capture/agent-plugins-boundaries",
    what: "Windows and Linux x64, claude -p, uniquely named local marketplace plugins: native session.start, prompt.before and turn.stop ran alongside translated Stop, with and without translated SessionStart. All five reasons reached one follow-up. Only native hooks could request another. A new submission reset the flag. Failures alone requested nothing.",
  },
];

export const toolBridgeControls = ["2.1.238", "2.1.353"].map((version) => ({
  id: `claude-tool-controls-${version}`,
  version,
  date: "2026-12-20",
  method: "live-probe" as const,
  artifact: ".capture/agent-plugins-boundaries",
  what: "Windows and Linux x64, claude -p, two uniquely named local marketplace plugins: both PreToolUse hooks saw the original Read path when a sibling changed it. Both PostToolUse hooks saw the original text when a sibling replaced it for the model. A parent Agent and its child's Read kept the same model-supplied tool_use_id in one session. Only the child's tool hooks carried its agent_id, including PostToolUseFailure.",
}));

const toolCallId = {
  level: "exact" as const,
  rationale: "The native tool_use_id. A parent and child can have the same id in one session.",
  evidence: toolBridgeControls.map(({ id }) => ({ record: id })),
};
const toolAgentId = {
  level: "exact" as const,
  rationale: "Native agent_id on the delegated call. Absent on the root agent's calls.",
  evidence: [{ record: "claude-child-tools-2.1.238" }],
};

/**
 * `model.id` on an event captured carrying it (ADR-0049, decision 6), from the
 * hook named `source`: stdin's top-level `model`, verbatim. Scoped to
 * {@link CLAUDE_MODEL_RANGE}; the profile's other ratings keep its full range.
 */
const claudeModelField = (source: string) => ({
  level: "exact" as const,
  rationale:
    "Stdin's top-level model, copied verbatim: in the capture, the --model name the drive passed. Whether an alias such " +
    "as sonnet is reported as given or resolved is not established. Claude states no provider, and context_window and " +
    "effort stay in raw. Only from 2.1.347 (2.1.337 sent none), and only on the events a payload with the value was " +
    "retained for: the same session's SessionStart, UserPromptSubmit and SessionEnd carried none, and PermissionRequest, " +
    "SubagentStop and a SessionStart that carries one are not captured (ADR-0049).",
  evidence: [{ record: "claude-model-2.1.347" }],
  sources: [source],
  range: CLAUDE_MODEL_RANGE,
});

/**
 * Claude Code capability data. Non-exact levels carry rationale; per-fixture
 * provenance (captured vs doc-derived cells) lives in
 * fixtures/claude/2.1/README.md. Version facts live in `source.validatedOn`,
 * not prose.
 */
export const claudeCapabilityProfiles: CapabilityProfile[] = [
  {
    // From the first build that runs this adapter's exec-form entries: the
    // 2.1.139 record below. Below it no hook runs, so no capability holds.
    range: ">=2.1.139 <3",
    source: {
      date: "2026-08-29",
      validatedOn: [
        {
          version: CLAUDE_EXEC_FORM_FLOOR,
          date: "2026-12-09",
          method: "live-probe",
          artifact: ".capture/claude-exec-form",
          what: 'Exec-form entries ({command: "node", args: [...]}, the form this adapter generates) ran on SessionStart, UserPromptSubmit and PreToolUse from project .claude/settings.json and from plugin hooks/hooks.json, with their args. On 2.1.138 and 2.1.100 the same entries never ran on either route: the args were dropped and node read the hook payload as a script ([stdin]:1 syntax error, a non-blocking hook failure), while a shell-form entry beside them ran. On 2.0.0 no exec-form entry ran while the shell form did, but its stream reported no hook error, and it has no --plugin-dir, so only the project route was tried. 2.1.200 and 2.1.238 ran them. The adapter\'s generated entries, args through ${CLAUDE_PROJECT_DIR} with the non-numeric timeoutSec in project settings and through ${CLAUDE_PLUGIN_ROOT} in a plugin, ran on SessionStart and PreToolUse on 2.1.139 and failed the same way on 2.1.138 (drive.mjs --generated, the runtime replaced by a probe). The CHANGELOG adds the args field in 2.1.139.',
        },
        {
          version: "2.1.306",
          date: "2026-10-21",
          method: "live-probe",
          artifact: ".capture/harness-playback/claude-tool-search-306.json",
          what: "Windows loopback playback initially advertises ToolSearch without the fixture MCP schema. Searching by the scripted tool's suffix exposes its full name and schema in the next model request; the projected-plugin and fixture MCP calls then execute. Processed model-request evidence only, not a hook-payload shape change.",
        },
        {
          version: "2.1.238",
          date: "2026-10-21",
          method: "live-probe",
          artifact: ".capture/copilot/README.md",
          what: "A root .mcp.json shared with GitHub Copilot CLI: an entry with cwd ran in the project with the key ignored, disabledMcpjsonServers in .claude/settings.json kept the named server from starting, and .github/copilot/settings.json was ignored (claude-mcp-fence-probe.mjs).",
        },
        {
          version: "2.1.306",
          date: "2026-10-21",
          method: "live-probe",
          artifact: ".capture/copilot/README.md",
          what: "The same shared root .mcp.json behavior on the current build: cwd accepted and ignored, disabledMcpjsonServers honoured, Copilot's settings file ignored (claude-mcp-fence-probe.mjs).",
        },
        {
          version: "2.1.238",
          date: "2026-10-21",
          method: "live-probe",
          artifact: ".capture/copilot/README.md",
          what: "Project hook entries with a non-numeric timeoutSec (the key that makes GitHub Copilot CLI drop the file's hooks): Claude ignored the key, ran the SessionStart entry, and applied the same settings file's env (claude-tolerance-probe.mjs).",
        },
        {
          version: "2.1.306",
          date: "2026-10-21",
          method: "live-probe",
          artifact: ".capture/copilot/README.md",
          what: "The same non-numeric timeoutSec tolerance on the current build: the entry ran and the settings file's env reached it (claude-tolerance-probe.mjs).",
        },
        {
          version: "2.1.295",
          date: "2026-10-17",
          method: "live-probe",
          artifact: ".capture/harness-playback",
          what: "Windows ConPTY trust selection repaints only the cursor, with labels retained in earlier writes (claude-windows-trust-295.json). With a reconstructed terminal screen, both interactive permission denial and hook-requested approval passed against the loopback model on Node 22.22.2.",
        },
        {
          version: "2.1.238",
          date: "2026-08-20",
          method: "captured",
          artifact: "fixtures/claude/2.1",
          what: "hook payload fixtures for every observable event, captured on Windows",
        },
        {
          id: "claude-output-stop-2.1.250",
          version: "2.1.250",
          date: "2026-08-29",
          method: "live-probe",
          artifact: ".capture/claude-output",
          what: "Stop/SubagentStop output semantics (systemMessage rendering) verified live",
        },
        {
          version: "2.1.250",
          date: "2026-08-30",
          method: "captured",
          artifact: "fixtures/claude/2.1",
          what: "PowerShell PreToolUse payload; pins that PowerShell shares Bash's command key",
        },
        {
          version: "2.1.250",
          date: "2026-09-01",
          method: "live-probe",
          artifact: "packages/cli/test/harness-playback.test.ts",
          what: "PermissionRequest deny honored end to end in an interactive pty session only when encoded as hookSpecificOutput.decision.behavior; the permissionDecision spelling is silently ignored there (matches upstream anthropics/claude-code#19298)",
        },
        {
          version: "2.1.263",
          date: "2026-09-07",
          method: "live-probe",
          artifact: ".capture/harness-playback",
          what: "Windows PTY approval probe: PreToolUse permissionDecision ask overrides preallowed Bash and requires confirmation; escalate is rejected as invalid",
        },
        {
          version: "2.1.238",
          date: "2026-09-27",
          method: "live-probe",
          artifact: ".capture/claude-permission-mode",
          what: "Interactive sessions start in the prompting mode (hook permission_mode default, PermissionRequest fires), and --permission-mode manual keeps it; an inherited CLAUDE_CODE_CHILD_SESSION turns transcript saving off",
        },
        {
          version: "2.1.283",
          date: "2026-09-27",
          method: "live-probe",
          artifact: ".capture/claude-permission-mode",
          what: "Interactive sessions start in auto mode: the scripted Bash call reaches PreToolUse with permission_mode auto and PermissionRequest never fires; --permission-mode manual restores the prompting mode and PermissionRequest, and the pty playback scenarios pass with it",
        },
        {
          version: "2.1.283",
          date: "2026-09-27",
          method: "captured",
          artifact: "fixtures/claude/2.1",
          what: "Write, Edit and NotebookEdit PreToolUse payloads over the loopback model (.capture/file-tools): Write/Edit name the path file_path, NotebookEdit notebook_path; MultiEdit is no longer advertised",
        },
        // scheduled-playback: at most one rolling live-probe record, rewritten
        // in place by scripts/record-playback-validation.mjs (harness-watch
        // workflow). Git history is the audit trail; see ADR-0009 and
        // .capture/harness-playback/README.md. Keep field order stable.
        // scheduled-playback:begin
        {
          version: "2.1.347",
          date: "2026-12-14",
          method: "live-probe",
          artifact: ".capture/harness-playback",
          what: "scheduled model-free playback vs a newer build: artifact discovery, rewrite/block markers, and lifecycle events verified",
        },
        // scheduled-playback:end
        {
          version: "2.1.286",
          date: "2026-10-04",
          method: "live-probe",
          artifact: ".capture/shell-dialects",
          what: "Windows loopback shell interpreter probe: native Bash payload and executed Node process ancestry establish Git for Windows bash.exe for this configuration; PowerShell was not advertised by the discovery turn.",
        },
        {
          version: "2.1.286",
          date: "2026-10-04",
          method: "live-probe",
          artifact: ".capture/shell-dialects",
          what: "macOS loopback shell interpreter probe: captured native Bash payload and executed Node process ancestry establish /bin/bash for this GitHub runner configuration; PowerShell was not advertised by discovery.",
        },
        {
          version: "2.1.238",
          date: "2026-10-10",
          method: "live-probe",
          artifact: ".capture/shell-dialects",
          what: "Windows loopback shell interpreter probe on the reference build: the Bash tool ran Git for Windows bash.exe.",
        },
        {
          version: "2.1.295",
          date: "2026-10-10",
          method: "live-probe",
          artifact: ".capture/shell-dialects",
          what: "Linux container shell interpreter probe: Bash ran bash or zsh in nine host configurations: SHELL unset or naming bash, zsh, fish or tcsh, and CLAUDE_CODE_SHELL naming zsh, fish, tcsh or pwsh. Where the shell named was neither bash nor zsh it ran one of those two.",
        },
        {
          version: "2.1.295",
          date: "2026-10-10",
          method: "live-probe",
          artifact: ".capture/shell-dialects",
          what: "Windows loopback shell interpreter probe: with CLAUDE_CODE_USE_POWERSHELL_TOOL=1 the PowerShell tool was advertised and ran Windows powershell.exe, or pwsh.exe when that was first on PATH, under identical hook input. Bash ran Git for Windows bash.exe beside it, and also with Git removed from PATH, with ProgramFiles, ProgramFiles(x86), ProgramW6432 and LOCALAPPDATA redirected to an empty directory as well, and with CLAUDE_CODE_GIT_BASH_PATH naming a missing file, cmd.exe or powershell.exe. Establishes the dialect each tool name pins (ADR-0029); no environment on this host stood in for one without Git for Windows, which the next record covers.",
        },
        {
          version: "2.1.295",
          date: "2026-10-10",
          method: "live-probe",
          artifact: ".capture/shell-dialects",
          what: "Windows Sandbox shell interpreter probe on a host with no Git for Windows: of eight host configurations, six started, and in each PowerShell was the only shell tool advertised, without the opt-in, and ran Windows powershell.exe. That includes CLAUDE_CODE_GIT_BASH_PATH naming a missing file, cmd.exe or powershell.exe, and CLAUDE_CODE_SHELL or SHELL naming powershell.exe. The two that set CLAUDE_CODE_USE_POWERSHELL_TOOL=0 exited before any model request, reporting that Git Bash was not found. So no Bash call reaches a hook there for the posix pin to be wrong about (ADR-0029).",
        },
        {
          version: "2.1.295",
          date: "2026-10-11",
          method: "live-probe",
          artifact: ".capture/shell-dialects",
          what: "macOS runner shell interpreter recapture: with SHELL naming bash, Bash was the only shell tool advertised and ran bash, as it did on 2.1.286.",
        },
        {
          version: "2.1.296",
          date: "2026-10-11",
          method: "live-probe",
          artifact: ".capture/harness-playback",
          what: "A -p run's first model request preceded a plugin stdio MCP server's connection: it listed WaitForMcpServers and the plugin's HTTP and SSE tools, and not the stdio tool. After a WaitForMcpServers call with no arguments the next request listed it, and the server had started with the projected root, working directory and data directory. The Claude playback lane passes on this build once its model makes that call.",
        },
        {
          id: "claude-output-session-start-2.1.312",
          version: "2.1.312",
          date: "2026-10-29",
          method: "live-probe",
          artifact: ".capture/claude-output",
          what: "SessionStart output over the loopback model: hookSpecificOutput.additionalContext reached the model's request for source startup, resume and compact; systemMessage reached no request, rendered under the input line of the interactive TUI at startup, and in headless -p streamed as a system informational notice only for source compact. The same held on 2.1.296 (2026-10-12).",
        },
        {
          id: "claude-output-session-start-tui-2.1.238",
          version: "2.1.238",
          date: "2026-10-30",
          method: "live-probe",
          artifact: ".capture/claude-output",
          what: "Interactive TUI SessionStart over the loopback model, driven under node-pty: systemMessage rendered on screen for source startup, clear (/clear), compact (/compact) and resume (/resume and --resume), and no model request carried it. hookSpecificOutput.additionalContext reached the next model request after every source. The notice is stored in the transcript as a hook_system_message attachment and is redrawn when the session is resumed. The same held on 2.1.312 (2026-10-30).",
        },
        {
          version: "2.1.238",
          date: "2026-12-08",
          method: "live-probe",
          artifact: ".capture/claude-hook-surface",
          what: "Interactive pty over the loopback model (--permission-mode manual): hookSpecificOutput.additionalContext from a PermissionRequest hook reached no model request, beside an allow, beside a deny, or alone (the native prompt then rendered). The deny message and the UserPromptSubmit and PreToolUse context controls did, and the extra key left the decision in force.",
        },
        {
          version: "2.1.337",
          date: "2026-12-08",
          method: "live-probe",
          artifact: ".capture/claude-hook-surface",
          what: "The same PermissionRequest additionalContext probe as on 2.1.238, with the same result: no model request carried it in any variant, and allow and deny beside it took effect.",
        },
        {
          version: "2.1.238",
          date: "2026-12-08",
          method: "captured",
          artifact: "fixtures/claude/2.1",
          what: "Interactive PermissionRequest payload over the loopback model (permission-request, replacing the doc-derived one): no tool_use_id; prompt_id, effort and permission_suggestions present.",
        },
        {
          version: "2.1.238",
          date: "2026-12-08",
          method: "live-probe",
          artifact: ".capture/claude-hook-surface",
          what: "Headless -p with no mode flag and with --permission-mode manual: PermissionRequest never fired, and the unanswered Bash call was denied as needing approval.",
        },
        {
          version: "2.1.337",
          date: "2026-12-08",
          method: "live-probe",
          artifact: ".capture/claude-hook-surface",
          what: "Headless -p over the loopback model: PermissionRequest fired with no mode flag and under manual, default and acceptEdits, not under dontAsk or bypassPermissions. Under auto the Bash call never reached a permission decision: auto mode's server-side check cannot pass through the loopback, so Claude refused the call first. That run does not establish what auto mode does with a call that would prompt when the check is available. Where it fired, an allow ran the command and a deny stopped it with the hook's message as the model-visible tool result. The payload has no tool_use_id.",
        },
        {
          version: "2.1.337",
          date: "2026-12-08",
          method: "captured",
          artifact: "fixtures/claude/2.1/pre-tool-monitor.input.json",
          what: "Monitor PreToolUse payload under a matcher naming Bash, Monitor and PowerShell: Monitor's own input, with its shell command under command beside the required description and timeout_ms.",
        },
        {
          version: "2.1.337",
          date: "2026-12-08",
          method: "live-probe",
          artifact: ".capture/claude-hook-surface",
          what: "Monitor commands over the loopback model: a PreToolUse hook whose matcher named Bash and PowerShell received a Bash-named copy (command, description, the Monitor call's tool_use_id); its deny held and its updatedInput was ignored, bare or with allow, and PostToolUse never ran for Monitor. With Monitor named in the matcher the hook received Monitor's own input, a rewrite ran and a deny held, and PostToolUse and PermissionRequest received Monitor too. A Bash call under that matcher was rewritten as before.",
        },
        // Superseded in part on 2026-12-09 by the live-probe records for
        // .capture/claude-auto-mode-rewrite below: a project-settings command
        // hook's Bash rewrite, which this record calls exempt, was refused with
        // CLAUDE_CODE_DISABLE_FEATURE_FLAGS set and ran with it unset, so the
        // exemption did not hold in every session this record names. Kept as
        // recorded: validation records are append-only.
        {
          version: "2.1.337",
          date: "2026-12-08",
          method: "doc-derived",
          artifact: ".capture/claude-hook-surface",
          what: "Hooks, permission-modes and errors reference: in auto mode a PreToolUse updatedInput without a permissionDecision can be denied as changed after the server's review; command hooks from settings or a plugin's hooks file are exempt for Bash, PowerShell, Monitor, Edit, Write and NotebookEdit in interactive terminal and VS Code sessions on a direct API connection, unless a hook changed an earlier call in the same response or a Bash command asks to leave the sandbox. Not observable over the loopback.",
        },
        {
          version: "2.1.337",
          date: "2026-12-08",
          method: "captured",
          artifact: "fixtures/claude/2.1",
          what: "MCP tool payloads from the playback fixture server in -p (pre-tool-mcp, permission-request-mcp): PreToolUse, PostToolUse and PermissionRequest carry mcp_server {name, source}, source dynamic for an --mcp-config server. Kept in raw; tool.mcp is still read from the name.",
        },
        {
          version: "2.1.238",
          date: "2026-12-08",
          method: "live-probe",
          artifact: ".capture/claude-hook-surface",
          what: "The same MCP fixture call: PreToolUse and PostToolUse carry no mcp_server on the reference build.",
        },
        {
          version: "2.1.337",
          date: "2026-12-08",
          method: "captured",
          artifact: "fixtures/claude/2.1/pre-tool-monitor-ws.input.json",
          what: "Monitor WebSocket watch PreToolUse payload against a loopback server, which it reached: a ws source with url beside description and timeout_ms, and no command. A hook matched Bash and PowerShell did not run for it; hooks naming Monitor or no tool did.",
        },
        {
          version: "2.1.337",
          date: "2026-12-08",
          method: "live-probe",
          artifact: ".capture/claude-hook-surface",
          what: "A hook matched Bash alone behaves as one matched Bash and PowerShell: it received a Monitor command as a Bash-named copy, its deny held and its rewrite was ignored. Matched Bash and Monitor, it received Monitor's own input.",
        },
        {
          version: "2.1.337",
          date: "2026-12-09",
          method: "live-probe",
          artifact: ".capture/claude-auto-mode-rewrite",
          what: "Supersedes the exemption claim of the 2026-12-08 doc-derived auto-mode record (that command hooks from settings or a plugin's hooks file are exempt for Bash, PowerShell, Monitor, Edit, Write and NotebookEdit): in one interactive auto-mode session on the real API (Haiku 5.5, direct connection, feature-flag fetching off, project settings only) a project-settings command hook's bare updatedInput on Bash was denied with 'a hook changed this call's input after auto mode reviewed it' (PermissionDenied reason Classifier unavailable), so the rewrite never ran. Whether either setting removed the exemption is not established. The MCP rewrite the run also aimed at was not reached.",
        },
        {
          version: "2.1.337",
          date: "2026-12-08",
          method: "live-probe",
          artifact: ".capture/claude-hook-outputs",
          what: "PostToolUse updatedToolOutput over the loopback model, by what the next model request carried: Bash took a replacement as {stdout, stderr, interrupted, isImage} or as its own tool_response with stdout changed, and kept the original for a bare string, {stdout} alone, a foreign object and updatedMCPToolOutput; Read took its own tool_response with file.content changed and kept the original for a string; the MCP fixture tool took a string, content blocks, updatedMCPToolOutput and an object, which reached the model JSON-encoded. No rejection was reported anywhere.",
        },
        {
          version: "2.1.238",
          date: "2026-12-08",
          method: "live-probe",
          artifact: ".capture/claude-hook-outputs",
          what: "The same updatedToolOutput probe on the reference build, with the same results except one: an object replacement for the MCP fixture tool failed the call, and the model read 'e.reduce is not a function' as an error result.",
        },
        {
          version: "2.1.337",
          date: "2026-12-08",
          method: "captured",
          artifact: "fixtures/claude/2.1",
          what: "PostToolUse payloads for the MCP fixture tool (post-tool-mcp: tool_response a content-block array) and Read (post-tool-read: tool_response {type text, file {filePath, content, numLines, startLine, totalLines}}), the shapes a replacement has to keep.",
        },
        {
          version: "2.1.337",
          date: "2026-12-08",
          method: "live-probe",
          artifact: ".capture/claude-hook-outputs",
          what: "A manual /compact over the loopback model, headless (-p /compact on a resumed session) and in an interactive pty, by what the compaction request carried: a PreCompact hook's plain stdout on exit 0 appeared under Additional Instructions after the user's /compact text, JSON-shaped text included; a JSON hookSpecificOutput.additionalContext appeared nowhere. Stdout of 12,058 characters was cut at 10,000 and followed by a marker naming the hook's command. PostCompact fired.",
        },
        {
          version: "2.1.238",
          date: "2026-12-08",
          method: "live-probe",
          artifact: ".capture/claude-hook-outputs",
          what: "The same /compact probe on the reference build in an interactive pty, with the same placement of plain stdout and no trace of additionalContext. Headless -p /compact answered 'Not enough messages to compact.' after four exchanges, so the cap was not observed here.",
        },
        {
          id: "claude-session-end-budget-2.1.337",
          version: "2.1.337",
          date: "2026-12-09",
          method: "live-probe",
          artifact: ".capture/claude-hook-outputs",
          what: "A session.end hook built by the CLI, package-delivered with --plugin-dir (generated timeout 20 s), ended headless and by /exit in a pty: doing no work it finished 31 to 40 ms after its process started; 1 s of work finished; 3 s of work was cancelled, its last heartbeat 2.34 s after start, with SessionEnd hook ... failed: Hook cancelled. With CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS=8000, and as a project-delivered settings-file hook, 3 s of work finished.",
        },
        {
          id: "claude-session-end-budget-2.1.238",
          version: "2.1.238",
          date: "2026-12-09",
          method: "live-probe",
          artifact: ".capture/claude-hook-outputs",
          what: "The same SessionEnd budget probe on the reference build: no work finished 35 to 213 ms after start, 1 s of work finished, 3 s was cancelled (last heartbeat 2.45 to 2.57 s), and the variable and project delivery each let it finish.",
        },
        {
          version: "2.1.337",
          date: "2026-12-09",
          method: "live-probe",
          artifact: ".capture/claude-hook-outputs",
          what: 'Headless manual /compact: PreCompact stdout that parses as a hook object, {"decision":"block","reason":...} with or without leading whitespace, blocked the compaction (Compaction blocked by PreCompact hook; no compaction request, no PostCompact). The adapter\'s encoding of the same text as context, with its plain-text prefix, compacted and reached Additional Instructions.',
        },
        {
          version: "2.1.238",
          date: "2026-12-09",
          method: "live-probe",
          artifact: ".capture/claude-hook-outputs",
          what: "The same PreCompact decision probe in an interactive pty: the hook-object stdout, spaced or not, blocked the compaction; the adapter's prefixed encoding compacted, PostCompact fired and the text reached the compaction request.",
        },
        {
          version: "2.1.337",
          date: "2026-12-09",
          method: "live-probe",
          artifact: ".capture/claude-hook-outputs",
          what: "PostToolUse over the loopback model: a Bash replacement without isImage reached the model; one JSON answer carrying updatedToolOutput and a top-level decision block with a reason put the replacement in the tool result and the reason in the same request, for Bash and the MCP fixture tool; a text block without its text reached the model as given.",
        },
        {
          version: "2.1.238",
          date: "2026-12-09",
          method: "live-probe",
          artifact: ".capture/claude-hook-outputs",
          what: "The same PostToolUse probe on the reference build: the same results, except that a text block without its text failed the call and the model read 'undefined is not an object (evaluating r.text.length)' as an error result.",
        },
        {
          version: "2.1.337",
          date: "2026-12-09",
          method: "live-probe",
          artifact: ".capture/claude-hook-outputs",
          what: "Headless manual /compact: a PreCompact hook that printed text on stdout and other text on stderr and exited 0 put the stdout in the compaction request and none of the stderr.",
        },
        {
          version: "2.1.238",
          date: "2026-12-09",
          method: "live-probe",
          artifact: ".capture/claude-hook-outputs",
          what: "The same PreCompact stdout-and-stderr probe in an interactive pty: the stdout reached the compaction request, the stderr did not.",
        },
        {
          version: "2.1.337",
          date: "2026-12-09",
          method: "live-probe",
          artifact: ".capture/claude-hook-outputs",
          what: "A Bash replacement {stdout, stderr} without interrupted left the original output in front of the model, as {stdout} alone did again.",
        },
        {
          version: "2.1.238",
          date: "2026-12-09",
          method: "live-probe",
          artifact: ".capture/claude-hook-outputs",
          what: "The same: a Bash replacement {stdout, stderr} without interrupted, and {stdout} alone, left the original output in front of the model.",
        },
        {
          version: "2.1.337",
          date: "2026-12-09",
          method: "schema-derived",
          artifact: ".capture/claude-hook-outputs",
          what: "The binary's Bash output schema: stdout and stderr required strings, interrupted a required boolean, isImage an optional boolean, every other field optional.",
        },
        {
          version: "2.1.238",
          date: "2026-12-09",
          method: "schema-derived",
          artifact: ".capture/claude-hook-outputs",
          what: "The same Bash output schema in the reference build's binary: stdout, stderr and interrupted required, isImage and the rest optional.",
        },
        {
          version: "2.1.337",
          date: "2026-12-09",
          method: "live-probe",
          artifact: ".capture/claude-hook-outputs",
          what: "A Bash replacement {stdout, stderr, interrupted} with noOutputExpected 'no' left the original in front of the model, as a wrong-typed optional field fails the whole object; with an extra field the schema does not name it reached the model, that field stripped.",
        },
        {
          version: "2.1.238",
          date: "2026-12-09",
          method: "live-probe",
          artifact: ".capture/claude-hook-outputs",
          what: "The same: a wrong-typed noOutputExpected left the original in front of the model, and a field the schema does not name was stripped and the replacement taken.",
        },
        {
          version: "2.1.295",
          date: "2026-12-08",
          method: "live-probe",
          artifact: ".capture/hook-on-failure",
          what: 'Native onFailure "block" over the loopback model, headless -p: a hook exiting 1 blocked the PreToolUse call (plugin hooks.json and project settings alike), the UserPromptSubmit prompt (no model request) and the PreCompact compaction, and denied the PermissionRequest; unset and "continue" let the call run.',
        },
        {
          version: "2.1.337",
          date: "2026-12-08",
          method: "live-probe",
          artifact: ".capture/hook-on-failure",
          what: "The same onFailure probe with every failure mode on PreToolUse: a timeout, exit 1, invalid JSON and a missing executable each blocked the call, and the model got the hook's command followed by 'failed; blocking because onFailure is \"block\"' (or 'timed out'); a hook that succeeded let it run. Stop and SessionStart were unaffected; PostToolUse reported a blocking error after the tool had run.",
        },
        {
          version: "2.1.238",
          date: "2026-12-08",
          method: "live-probe",
          artifact: ".capture/hook-on-failure/tolerance.json",
          what: 'A handler carrying onFailure "block" on a build without the feature: it still loaded and its deny applied, the file\'s other entries ran, and a failing hook failed open; the same in plugin hooks.json and project settings.',
        },
        {
          version: "2.1.294",
          date: "2026-12-08",
          method: "live-probe",
          artifact: ".capture/hook-on-failure/tolerance.json",
          what: "The onFailure tolerance probe on the last build before the feature: as 2.1.238, the key was ignored and the entry ran, in plugin hooks.json and project settings.",
        },
        {
          version: "2.1.200",
          date: "2026-12-09",
          method: "live-probe",
          artifact: ".capture/hook-on-failure/exec-form.json",
          what: "The onFailure probe's entries in exec form (command plus args, as this adapter generates) ran on 2.1.200 and 2.1.238, as they do from 2.1.139 (the .capture/claude-exec-form record). The builds below the range it also tried ran none of them.",
        },
        {
          version: "2.1.337",
          date: "2026-12-10",
          method: "live-probe",
          artifact: ".capture/claude-hook-outputs",
          what: 'Headless manual /compact with the generated PreCompact entry, built by the CLI under runtime.onHookError "block" so it carries onFailure "block": a hook adding context through context.compact.before compacted with compact_result success, Claude Code reported the hook completed successfully, the context reached the compaction request under Additional Instructions, and PostCompact fired. The same build with its runtime replaced by one exiting 1 blocked the compaction (failed; blocking because onFailure is "block"), and PostCompact did not fire.',
        },
        {
          version: "2.1.337",
          date: "2026-12-09",
          method: "live-probe",
          artifact: ".capture/claude-auto-mode-rewrite",
          what: "A second paid session, run as the earlier one of this date but with CLAUDE_CODE_DISABLE_FEATURE_FLAGS unset, with /status reading Auto mode server Enabled before the prompt. The project-settings command hook's bare updatedInput on Bash ran (PostToolUse saw the rewritten command, stdout HKN-BASH-REWRITTEN, 'Allowed by auto mode'). Its rewrite of an MCP tool call was refused with 'a hook changed this call's input after auto mode reviewed it' (PermissionDenied reason Classifier unavailable), and the MCP server never ran.",
        },
        {
          version: "2.1.347",
          date: "2026-12-14",
          method: "captured",
          artifact: "fixtures/claude/2.1",
          what: "The drift lane's headless loopback session on Linux (harness-watch run 49413878041): PreToolUse, PostToolUse and Stop add model (the --model name) and context_window.context_window_size beside the 2.1.238 keys, which the decoder leaves in raw; SessionStart, UserPromptSubmit and SessionEnd carry neither and keep the 2.1.238 shapes.",
        },
        {
          id: "claude-model-2.1.347",
          version: CLAUDE_MODEL_FLOOR,
          date: "2026-12-14",
          method: "captured",
          artifact: "fixtures/claude/2.1/model",
          what: 'The same session\'s PreToolUse, PostToolUse and Stop payloads (pre-tool-bash-model, post-tool-bash-model, stop-model), decoded for 2.1.347 on: model is the --model name ("hooknostic-drift"), as model.id, and no provider (ADR-0049).',
        },
        {
          id: "claude-plugin-installations-2.1.238",
          version: "2.1.238",
          date: "2026-12-19",
          method: "live-probe",
          artifact: ".capture/agent-plugins-boundaries",
          what: "Windows and Linux x64, -p: no Agent Plugins 1.1 SessionStart, UserPromptSubmit or Stop command ran via --plugin-dir or a local marketplace. Only one of two enabled same-name native installs ran hooks. Disabling it let the other run and retain state across update. Two distinct names, harbor@lab-tests and harbor-lab@tests, shared saved data. Separate same-name --plugin-dir runs also shared state.",
        },
        {
          id: "claude-plugin-installations-2.1.353",
          version: "2.1.353",
          date: "2026-12-19",
          method: "live-probe",
          artifact: ".capture/agent-plugins-boundaries",
          what: "Windows and Linux x64, -p: no Agent Plugins 1.1 SessionStart, UserPromptSubmit or Stop command ran via --plugin-dir or a local marketplace. Only one of two enabled same-name native installs ran hooks. Disabling it let the other run and retain state across update. The installer refused harbor-lab@tests because it would share saved data with harbor@lab-tests. Separate same-name --plugin-dir runs shared state.",
        },
        ...sessionBridgeEvidence,
        ...sessionPromptControls,
        ...promptBridgeControls,
        {
          id: "claude-stop-continuation-2.1.353",
          version: "2.1.353",
          date: "2026-12-20",
          method: "captured",
          artifact: "fixtures/claude/2.1",
          what: "Native marketplace Stop on Windows: stop-empty has no last_assistant_message. In stop-continued both ids remain the same, stop_hook_active changes from false to true and the new response text is present.",
        },
        ...stopBridgeEvidence,
        ...stopPromptControls,
        ...sessionCompanionEvidence,
        ...stopCompanionEvidence,
        ...["2.1.238", "2.1.353"].map((version) => ({
          version,
          date: "2026-12-20",
          method: "live-probe" as const,
          artifact: "packages/cli/test/harness-playback.test.ts",
          what: "Offline Linux x64, -p, stop-prevent: only the third model request carried the hook's reason. Stop reported stop_hook_active false then true, decoded as continuationActive.",
        })),
        {
          id: "claude-child-tools-2.1.238",
          version: "2.1.238",
          date: "2026-12-20",
          method: "captured",
          artifact: "fixtures/claude/2.1",
          what: "Windows, local marketplace: the parent Agent and child Read pre hooks shared session, prompt and call ids. Only Read carried agent_id. The same id was on its PostToolUse. A second child's missing file produced PostToolUseFailure with that child's id.",
        },
        ...toolBridgeControls,
      ],
      notes: [
        "https://code.claude.com/docs/en/hooks (fetched 2026-08-20)",
        // What Anthropic documents for a Windows host without Git for Windows; the sandbox capture agrees.
        "https://code.claude.com/docs/en/setup and https://code.claude.com/docs/en/tools-reference (fetched 2026-10-10): the Bash tool needs Git Bash, and a Windows host without Git for Windows runs shell commands through the PowerShell tool",
        "https://code.claude.com/docs/en/hooks#pretooluse-updatedinput-in-auto-mode, https://code.claude.com/docs/en/permission-modes#server-side-classifier-review and https://code.claude.com/docs/en/errors#hook-changed-input-after-review (fetched 2026-12-08): auto mode can deny a call a hook changed after the server's review; the tool.before.input.replace rationale carries the exemptions",
        "Superseded in part 2026-12-09: the 2026-12-08 doc-derived auto-mode record's exemption for Bash, PowerShell, Monitor, Edit, Write and NotebookEdit did not hold in the first paid live probe (.capture/claude-auto-mode-rewrite; 2.1.337, interactive, direct connection, project settings only, CLAUDE_CODE_DISABLE_FEATURE_FLAGS set), which refused a project-settings command hook's Bash rewrite. In the second, with CLAUDE_CODE_DISABLE_FEATURE_FLAGS unset, the same Bash rewrite ran",
      ],
    },
    // Optional event fields (ADR-0027): exactly what the captured fixtures in
    // fixtures/claude/2.1 carry. prompt_id is on every payload except
    // SessionStart; agent_id is on subagent events and delegated tool calls.
    // PermissionRequest carries no tool_use_id
    // (captured on 2.1.238 and 2.1.337, .capture/claude-hook-surface), so its
    // toolCallId is not claimed.
    fields: {
      "session.start.how": { level: "exact" },
      "session.end.reason": { level: "exact" },
      "session.end.correlation.turnId": { level: "exact" },
      "prompt.before.correlation.turnId": { level: "exact" },
      "tool.before.correlation.turnId": { level: "exact" },
      "tool.before.correlation.toolCallId": toolCallId,
      "tool.before.correlation.agentId": toolAgentId,
      "tool.after.correlation.turnId": { level: "exact" },
      "tool.after.correlation.toolCallId": toolCallId,
      "tool.after.correlation.agentId": toolAgentId,
      "tool.error.error.message": { level: "exact" },
      "tool.error.correlation.turnId": { level: "exact" },
      "tool.error.correlation.toolCallId": toolCallId,
      "tool.error.correlation.agentId": toolAgentId,
      "permission.request.correlation.turnId": { level: "exact" },
      "context.compact.before.trigger": { level: "exact" },
      "context.compact.before.correlation.turnId": { level: "exact" },
      "context.compact.after.correlation.turnId": { level: "exact" },
      "agent.start.agent.id": { level: "exact" },
      "agent.start.agent.type": { level: "exact" },
      "agent.start.correlation.turnId": { level: "exact" },
      "agent.start.correlation.agentId": { level: "exact" },
      "agent.stop.agent.id": { level: "exact" },
      "agent.stop.agent.type": { level: "exact" },
      "agent.stop.lastMessage": { level: "exact" },
      "agent.stop.correlation.turnId": { level: "exact" },
      "agent.stop.correlation.agentId": { level: "exact" },
      "turn.stop.lastMessage": { level: "exact" },
      "turn.stop.continuationActive": {
        level: "exact",
        rationale: "Native Stop's boolean stop_hook_active, including continuations requested by other hooks.",
        evidence: [{ record: "claude-stop-continuation-2.1.353" }, { scenario: "stop-prevent" }],
      },
      "turn.stop.correlation.turnId": { level: "exact" },
      "tool.before.model.id": claudeModelField("PreToolUse"),
      "tool.after.model.id": claudeModelField("PostToolUse"),
      "turn.stop.model.id": claudeModelField("Stop"),
    },
    matrix: {
      "session.start.observe": { level: "exact" },
      // ADR-0043 worked examples: what establishes a rating, here
      // and on prompt.before.block and turn.stop.prevent below.
      "session.start.context.add": {
        level: "exact",
        evidence: [{ record: "claude-output-session-start-2.1.312" }, { scenario: "session-start-context-add" }],
      },
      "session.start.notify": {
        level: "approximate",
        rationale:
          "systemMessage on SessionStart is user-only: it reached no model request on any source, and the interactive TUI shows it for startup, clear, compact and resume. Headless -p streams it only for source compact, so a startup or resume notice is lost to a -p or SDK consumer. The TUI redraws earlier notices when a session is resumed (.capture/claude-output).",
        evidence: [
          { record: "claude-output-session-start-2.1.312" },
          { record: "claude-output-session-start-tui-2.1.238" },
        ],
      },

      "session.end.observe": {
        level: "exact",
        rationale:
          "The event is observed exactly, within Claude Code's SessionEnd time budget: by default 1.5 s shared by every SessionEnd hook, which a settings-file hook's timeout raises for the session up to 60 s (project delivery) and a plugin's does not (package delivery), unless the user sets CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS. A package-delivered generated hook doing no work finished 31 to 213 ms after its process started; one doing 3 s of work was cancelled, its last heartbeat 2.3 to 2.6 s after it started (no 1.5 s cutoff was measured), its timeout of 20 s notwithstanding, and Claude Code reported Hook cancelled (2.1.238 and 2.1.337, headless and on /exit).",
        evidence: [{ record: "claude-session-end-budget-2.1.337" }, { record: "claude-session-end-budget-2.1.238" }],
      },

      "prompt.before.observe": { level: "exact" },
      "prompt.before.block": { level: "exact", evidence: [{ scenario: "prompt-before-block" }] },
      "prompt.before.context.add": { level: "exact" },

      // Claude Code exposes no per-model-request lifecycle point: no hook sits
      // between system-prompt assembly and the model request. model.request.before
      // is therefore absent entirely rather than rated unsupported -- a defined
      // .observe cell would advertise the event and require a native fixture.
      // Capability analysis rejects a hook on it first (HN202).

      "tool.before.observe": { level: "exact" },
      "tool.before.block": { level: "exact" },
      "tool.before.requestApproval": { level: "exact" },
      // Owner decision, 2026-12-08: approximate, keeping a bare updatedInput on
      // the wire, on the doc-derived auto-mode record above. The 2026-12-09
      // live probes (.capture/claude-auto-mode-rewrite) saw an MCP rewrite
      // refused, and a Bash rewrite refused in one run and run in the other,
      // so the rationale does not treat the exemption as given. Still
      // approximate: a rewritten call was observed refused, and did not run.
      "tool.before.input.replace": {
        level: "approximate",
        rationale:
          "hookSpecificOutput.updatedInput, emitted without a permissionDecision. In auto mode (the interactive default from 2.1.284) the server reviews the input the model wrote, so Claude Code can refuse rewritten calls instead of running them (fail-closed), including documented-exempt tools. Observed on 2.1.337 in two paid interactive sessions on a direct Anthropic API connection with project settings only (.capture/claude-auto-mode-rewrite): in the first, with CLAUDE_CODE_DISABLE_FEATURE_FLAGS set, a command hook's rewrite of a Bash call was refused with 'a hook changed this call's input after auto mode reviewed it' and did not run; in the second, with it unset, the same Bash rewrite ran, and the hook's rewrite of an MCP tool call was refused with that text and did not run. The hooks reference exempts rewrites of Bash, PowerShell, Monitor, Edit, Write and NotebookEdit by command hooks in settings or a plugin's hooks file in interactive terminal and VS Code sessions on a direct connection, and states no exemption for other tools or for -p, SDK, desktop, gateway or cloud-provider sessions under review. A refused call does not run; per the reference, when Claude reissues it the hook's new updatedInput is dropped, so the reviewed input runs without a fresh rewrite. Separately, from 2.1.314 a hook selecting Bash by nativeName without Monitor also receives Monitor commands as Claude's Bash-named copies, whose rewrite Claude ignores while a deny holds (captured 2.1.337); select kind shell, or name Monitor too, to rewrite them.",
      },
      "tool.before.context.add": { level: "exact" },

      "tool.after.observe": { level: "exact" },
      "tool.after.output.replace": {
        level: "approximate",
        rationale:
          "hookSpecificOutput.updatedToolOutput, for every tool across the supported range (the CHANGELOG extends it past MCP tools in 2.1.121, before the range starts), which Claude gives the model only in the tool's own output shape: anything else it silently ignores, and the model reads the original (2.1.238 and 2.1.337). MCP tools take a string or text blocks carrying their text; the adapter JSON-encodes any other value (2.1.238 failed the call on a text block without its text). For a built-in tool an object passes through as the author's native shape, except for Bash, where the adapter passes only fields it checks against both captured builds' schemas (stdout and stderr strings, an interrupted boolean, optional isImage and noOutputExpected booleans) and refuses any other object: Claude ignores one missing a required field or carrying a wrong-typed optional one; a string lands only where the tool's shape is captured: for Bash an allowlisted result (the string as stdout, stderr empty, the original's interrupted flag, isImage false), so no other field of the original, such as structuredContent or a persisted output path, rides along; for a text Read the file content. A value the adapter cannot shape, such as a string for any other built-in tool, is refused before it applies (HN401 under onHookError), so later handlers and the answer keep the last replacement that can be sent. With none, the original output reaches the model, and onHookError block cannot make a redaction fail closed: tool.after has no portable block.",
      },
      "tool.after.blockContinuation": {
        level: "approximate",
        rationale:
          "PostToolUse cannot block (the tool already ran, exit 2 is not honored); the reason is surfaced to the model via stderr, which usually but not deterministically stops continuation. When an output replacement is also recorded, the reason goes instead as a top-level decision block beside updatedToolOutput, one JSON answer that carried both to the model on 2.1.238 and 2.1.337, so the replacement is not discarded.",
      },
      "tool.after.context.add": { level: "exact" },

      "tool.error.observe": { level: "exact" },
      "tool.error.context.add": { level: "exact" },

      "permission.request.observe": {
        level: "exact",
        rationale:
          "Fires where Claude Code would ask for permission: interactive sessions in a prompting mode, and from 2.1.268 headless -p too (CHANGELOG). On 2.1.337 -p fired it with no mode flag and under manual, default and acceptEdits, not under dontAsk or bypassPermissions; 2.1.238 never fired it in -p. It did not fire in the auto-mode runs captured: on 2.1.283 interactive the call was settled without a prompt, and on 2.1.337 -p the loopback, which cannot carry auto mode's server-side check, had the call refused before any permission decision; neither establishes every auto-mode prompt. A call nobody answers in -p is denied.",
      },
      "permission.request.block": { level: "exact" },
      // No context channel on PermissionRequest → context.add unsupported.
      // hookSpecificOutput.additionalContext beside an allow, beside a deny, or
      // alone reached no model request on 2.1.238 or 2.1.337, while the deny
      // message and other events' contexts did (.capture/claude-hook-surface).
      // The 2026-08-20 baseline listed this event; the current reference does not.

      "context.compact.before.observe": { level: "exact" },
      "context.compact.before.block": { level: "exact" },
      "context.compact.before.context.add": {
        level: "exact",
        rationale:
          'Plain stdout on exit 0, which Claude Code puts in the compaction request under Additional Instructions, after the user\'s own /compact text (2.1.238 and 2.1.337; a JSON additionalContext never reached it). Stdout opening with { (after whitespace) is read as a hook object instead, and a decision block in it stopped the compaction on both builds, so context starting with { or [ gets a plain-text prefix and stays instructions. Every portable hook\'s context joins into the one generated command\'s stdout, which from 2.1.314 Claude cuts at 10,000 characters with a marker (CHANGELOG; seen on 2.1.337), and whose excess could fail the compaction before it. The adapter cuts it there first, below the portable context budget, counting the line breaks between hooks and any prefix, and reports each hook that lost text as HN103 on stderr, which never reached the compaction request on either build. Under onHookError "block" the entry carries onFailure "block", and Claude Code still took this plain stdout as a successful reply: the context arrived and the compaction ran, while a failing process under the same entry blocked it (2.1.337).',
      },

      "context.compact.after.observe": { level: "exact" },

      "agent.start.observe": { level: "exact" },

      "agent.stop.observe": { level: "exact" },
      // SubagentStop was driven on its own, with a forced subagent: a block
      // gave two dispatches, and systemMessage the same user-only notice.
      "agent.stop.prevent": { level: "exact", evidence: [{ record: "claude-output-stop-2.1.250" }] },
      "agent.stop.notify": { level: "exact", evidence: [{ record: "claude-output-stop-2.1.250" }] },

      "turn.stop.observe": { level: "exact" },
      "turn.stop.prevent": {
        level: "exact",
        evidence: [{ record: "claude-output-stop-2.1.250" }, { scenario: "stop-prevent" }],
      },
      "turn.stop.notify": { level: "exact" },
    },
  },
];
