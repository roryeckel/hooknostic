#!/usr/bin/env node
// Cross-platform port of claude-settings-probe.sh: does Copilot run Claude
// Code's project hooks, in which entry forms, and which keys make it drop
// them? Runs the real binary against the loopback model with the isolation of
// surface-probe.mjs (private COPILOT_HOME, scratch LOCALAPPDATA, no inherited
// COPILOT_* variables), so it needs no container and no credential.
//
//   node --experimental-strip-types .capture/copilot/claude-settings-probe.mjs [case...] [--scratch <dir>]
//
// --scratch <dir> names where the cases run, each in its own new folder
// (surface-probe.mjs).
//
// Each case is a scratch git project holding only a Claude settings file. A
// hook that runs appends its label to a log. The SessionStart cases need no
// model turn; the PreToolUse cases script one shell call, whose marker file
// shows by effect whether Copilot let it run.
// Writes .capture/copilot/captured/surface/<build>/claude-settings/ (git-ignored).
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { BUILD, headless, prepareProject, PROBE_ARGS, save } from "./surface-probe.mjs";

const REPO = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const { COPILOT_EXCLUSION, claudeAdapter } = await import(
  pathToFileURL(join(REPO, "packages/adapter-claude/src/index.ts")).href
);

const MARK = `import { appendFileSync, readFileSync } from "node:fs";
const input = readFileSync(0, "utf8");
appendFileSync(process.argv[2], JSON.stringify({ label: process.argv[3], input: input.slice(0, 300) }) + "\\n");
`;

/** A shell-string entry (Copilot runs `command` through the shell). */
const shellHook = (mark, log, label) => ({ type: "command", command: `node "${mark}" "${log}" "${label}"` });
/** Hooknostic's generated Claude form: command "node" with the script in args. */
const argsHook = (mark, log, label, extra = {}) => ({ type: "command", command: "node", args: [mark, log, label], ...extra });

/** The entry Hooknostic's Claude project integration writes for one event, through its real code path. */
function generatedClaudeGroup() {
  const manifest = {
    path: "hooks/hooks.json",
    contents: JSON.stringify({
      hooks: { PreToolUse: [{ matcher: "Bash|PowerShell", hooks: [{ type: "command", command: "node", timeout: 10 }] }] },
    }),
  };
  const integration = claudeAdapter().projectIntegration([manifest], ".hooknostic/artifacts/claude");
  return integration.entries.find((entry) => entry.key.join(".") === "hooks.PreToolUse").value;
}

const CASES = {
  "settings-shell": ({ mark, log }) => ({
    ".claude/settings.json": { hooks: { SessionStart: [{ hooks: [shellHook(mark, log, "settings-shell")] }] } },
  }),
  "settings-local-shell": ({ mark, log }) => ({
    ".claude/settings.local.json": { hooks: { SessionStart: [{ hooks: [shellHook(mark, log, "settings-local-shell")] }] } },
  }),
  "settings-args": ({ mark, log }) => ({
    ".claude/settings.json": { hooks: { SessionStart: [{ hooks: [argsHook(mark, log, "settings-args")] }] } },
  }),
  "settings-args-exec": ({ mark, log }) => ({
    ".claude/settings.json": { hooks: { SessionStart: [{ hooks: [argsHook(mark, log, "settings-args-exec", { exec: "node" })] }] } },
  }),
  "settings-args-timeoutsec": ({ mark, log }) => ({
    ".claude/settings.json": {
      hooks: { SessionStart: [{ hooks: [argsHook(mark, log, "settings-args-timeoutsec", { timeoutSec: "claude" })] }] },
    },
  }),
  "settings-reject-siblings": ({ mark, log }) => ({
    ".claude/settings.json": {
      hooks: {
        SessionStart: [{ hooks: [argsHook(mark, log, "reject-a", { exec: "node" }), shellHook(mark, log, "settings-reject-siblings")] }],
        UserPromptSubmit: [{ hooks: [shellHook(mark, log, "settings-reject-siblings")] }],
      },
    },
  }),
  // Hooknostic's generated entry, beside a hand-written sibling on another
  // event: the sibling must not run either.
  "settings-generated-siblings": ({ mark, log }) => ({
    ".claude/settings.json": {
      hooks: {
        PreToolUse: [generatedClaudeGroup()],
        SessionStart: [{ hooks: [shellHook(mark, log, "settings-generated-siblings")] }],
      },
    },
  }),
  // By effect on a tool call: the generated entry on PreToolUse with and
  // without the guard key. Unguarded, 1.0.101 ran it as a bare `node` and
  // failed the call closed.
  "pretooluse-guarded": () => ({ ".claude/settings.json": { hooks: { PreToolUse: [generatedClaudeGroup()] } } }),
  "pretooluse-unguarded": () => {
    const group = structuredClone(generatedClaudeGroup());
    for (const hook of group.hooks) delete hook.timeoutSec;
    return { ".claude/settings.json": { hooks: { PreToolUse: [group] } } };
  },
};

const TOOL_CASES = new Set(["pretooluse-guarded", "pretooluse-unguarded"]);

const only = PROBE_ARGS;
const results = {};
console.log(`${BUILD}; guard value: ${JSON.stringify(COPILOT_EXCLUSION)}`);
for (const [name, build] of Object.entries(CASES)) {
  if (only.length > 0 && !only.includes(name)) continue;
  let shared;
  const paths = prepareProject(`claude-settings-${name}`, {
    files: ({ root }) => {
      shared = { mark: join(root, "mark.mjs"), log: join(root, "ran.log") };
      const files = { "mark.mjs": MARK };
      for (const [path, body] of Object.entries(build(shared))) files[`project/${path}`] = `${JSON.stringify(body, null, 2)}\n`;
      return files;
    },
  });
  const marker = join(paths.project, "tool-ran.txt");
  const script = TOOL_CASES.has(name)
    ? [
        {
          kind: "tool",
          toolName: process.platform === "win32" ? "powershell" : "bash",
          arguments: { command: `node -e "require('fs').writeFileSync('tool-ran.txt','ran')"`, description: "probe" },
        },
        { kind: "text", text: "done" },
      ]
    : [{ kind: "text", text: "OK" }];
  const run = await headless(paths, { script, prompt: "Reply OK.", modelId: "claude-sonnet-4.5" });
  const ran = existsSync(shared.log)
    ? readFileSync(shared.log, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line).label)
    : [];
  const toolResults = run.requests
    .flatMap((request) => request.messages ?? [])
    .filter((message) => message.role === "tool")
    .map((message) => String(message.content).slice(0, 300));
  const logDir = join(paths.home, "logs");
  const logs = existsSync(logDir)
    ? readdirSync(logDir)
        .filter((file) => file.endsWith(".log"))
        .map((file) => readFileSync(join(logDir, file), "utf8"))
        .join("\n")
    : "";
  const hookLines = logs
    .split("\n")
    .filter((line) => /hook|settings/i.test(line) && /warn|error|invalid|reject/i.test(line))
    .map((line) => line.slice(0, 300))
    .slice(0, 6);
  results[name] = {
    exit: run.result.code,
    ran,
    ...(TOOL_CASES.has(name) ? { toolRan: existsSync(marker), toolResults } : {}),
    hookLogLines: hookLines,
  };
  console.log(
    `${name}: ran=${ran.length}${ran.length ? ` (${ran.join(",")})` : ""}${TOOL_CASES.has(name) ? ` toolRan=${existsSync(marker)} result=${JSON.stringify(toolResults[0] ?? null)}` : ""}${hookLines.length ? ` log: ${hookLines[0]}` : ""}`,
  );
}
save("claude-settings", "summary.json", { build: BUILD, guard: COPILOT_EXCLUSION, results });
process.exit(0);
