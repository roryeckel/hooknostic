#!/usr/bin/env node
// Native onFailure probe, with no model spend: does a command hook that FAILS
// (times out, exits non-zero, prints invalid JSON, or cannot start) block the
// action when it sets `onFailure: "block"`, and what do builds without the
// feature do with the key? Observed by effect over the loopback playback model.
//
//   node --experimental-strip-types .capture/hook-on-failure/drive.mjs \
//     --harness claude|codex --bin <claude.exe|codex.exe> [--out <dir>] [--set feature|tolerance] [--only <case>]
//
// Each case gets a fresh scratch project and an isolated config home
// (CLAUDE_CONFIG_DIR or CODEX_HOME), so neither ~/.claude nor ~/.codex is read
// or written. A scripted shell call writes a marker file: the marker is the
// observation of whether the call ran. Every probe hook appends to a log as it
// starts, so "ran and failed" is told apart from "never loaded".
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { launchedEnvironment, reportProfileLimit } from "../../scripts/isolated-launch.mjs";
import { claudeQuery } from "../claude-launch.mjs";
import { codexQuery } from "../codex-query.mjs";
import { ON_FAILURE_KEY, onFailureLaunch, onFailureSettings } from "./environment.mjs";

const REPO = resolve(fileURLToPath(new URL("../..", import.meta.url)));
register(new URL("../../scripts/ts-resolve-hook.mjs", import.meta.url).href);
const { describeTools, runProcess, startModelPlayback } = await import(
  pathToFileURL(join(REPO, "packages/cli/test/harness-playback.ts")).href
);

const argv = process.argv.slice(2);
const option = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
const HARNESS = option("--harness");
const BIN = option("--bin") ? resolve(option("--bin")) : undefined;
if ((HARNESS !== "claude" && HARNESS !== "codex") || BIN === undefined) {
  console.error("usage: drive.mjs --harness claude|codex --bin <exe> [--out <dir>] [--set feature|tolerance] [--only <case>] [--scratch <dir>]");
  process.exit(2);
}
// Where each case's own folder is made (.capture/README.md): under --scratch,
// resolved against this process's working folder, or else the system temp
// folder. Every case gets a fresh subfolder there, and the harness runs in its
// project/ folder.
if (argv.includes("--scratch") && !option("--scratch")) {
  console.error("--scratch needs a folder");
  process.exit(2);
}
const SCRATCH = option("--scratch") ? resolve(option("--scratch")) : tmpdir();
mkdirSync(SCRATCH, { recursive: true });
// Claude Code before the native builds shipped cli.js, which runs under Node.
const invoke = (args) => (/\.m?js$/i.test(BIN) ? [process.execPath, [BIN, ...args]] : [BIN, args]);
// In a run folder and launch of its own, with its config home made: no host
// credential or enclosing session's variable (claudeQuery, codexQuery).
const VERSION = (
  HARNESS === "claude"
    ? claudeQuery(...invoke(["--version"]), { parent: SCRATCH, prefix: "hkn-onfail-version-" })
    : codexQuery(BIN, ["--version"], {
        parent: SCRATCH,
        prefix: "hkn-onfail-version-",
        launchOf: (root, home) => onFailureLaunch("codex", root, home),
      })
)
  .trim()
  .replace(/^codex-cli\s+/, "")
  .replace(/\s*\(Claude Code\)$/, "");
const OUT = join(resolve(option("--out") ?? join(REPO, ".capture/hook-on-failure/captured")), HARNESS, VERSION);
const SET = option("--set") ?? "feature";
// Claude entries are exec form (command + args), as Hooknostic generates them;
// `--claude-form shell` writes one command string instead.
const CLAUDE_FORM = option("--claude-form") ?? "exec";
const ONLY = option("--only");
const MARKER = "hkn-onfail-marker.txt";
const MISSING = "hkn-missing-executable-7f3";
const toml = (value) => `'${String(value).replaceAll("'", "''")}'`;

/** The probe hook: logs that it started, then fails (or not) the way `mode` says. */
const PROBE = `import { appendFileSync } from "node:fs";
const [mode, event] = process.argv.slice(2);
let raw = "";
process.stdin.setEncoding("utf8");
const done = (async () => { for await (const chunk of process.stdin) raw += chunk; })();
appendFileSync(process.env.HKN_ONFAIL_LOG, JSON.stringify({ mode, event, at: Date.now() }) + "\\n");
if (mode === "timeout") setTimeout(() => {}, 120000);
else {
  await done;
  if (mode === "exit1") { process.stderr.write("HKN-FAIL exit1 from " + event); process.exit(1); }
  if (mode === "exit2") { process.stderr.write("HKN-FAIL exit2 from " + event); process.exit(2); }
  if (mode === "badjson") { process.stdout.write('{"hkn": }'); process.exit(0); }
  if (mode === "deny") {
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "HKN-DENY" } }));
  }
  process.exit(0);
}
`;

/**
 * Cases. `hooks` maps a native event to the probe handlers registered there;
 * each handler is [mode, onFailure] (onFailure undefined = key absent).
 * `call` scripts the shell call; `permission` asks Codex/Claude to need an
 * approval; `compact` drives a manual compaction instead of a tool call.
 */
const FEATURE = [
  // PreToolUse: the four failure modes under block, and the controls.
  ...["timeout", "exit1", "exit2", "badjson", "missing"].map((mode) => ({
    id: `pre-${mode}-block`,
    hooks: { PreToolUse: [[mode, "block"]] },
    call: true,
  })),
  { id: "pre-exit1-unset", hooks: { PreToolUse: [["exit1", undefined]] }, call: true },
  { id: "pre-exit1-continue", hooks: { PreToolUse: [["exit1", "continue"]] }, call: true },
  { id: "pre-ok-block", hooks: { PreToolUse: [["ok", "block"]] }, call: true },
  // UserPromptSubmit.
  ...["exit1", "badjson", "timeout", "missing"].map((mode) => ({
    id: `prompt-${mode}-block`,
    hooks: { UserPromptSubmit: [[mode, "block"]] },
    call: true,
  })),
  { id: "prompt-exit1-unset", hooks: { UserPromptSubmit: [["exit1", undefined]] }, call: true },
  // PermissionRequest: the call needs an approval.
  { id: "perm-exit1-block", hooks: { PermissionRequest: [["exit1", "block"]] }, call: true, permission: true },
  { id: "perm-exit1-unset", hooks: { PermissionRequest: [["exit1", undefined]] }, call: true, permission: true },
  // Events hooknostic cannot block on, or that the harnesses treat specially.
  { id: "post-exit1-block", hooks: { PostToolUse: [["exit1", "block"]] }, call: true },
  { id: "stop-exit1-block", hooks: { Stop: [["exit1", "block"]] }, call: false },
  { id: "start-exit1-block", hooks: { SessionStart: [["exit1", "block"]] }, call: true },
  // Codex refuses block on SessionEnd: does that drop the handler, or the file?
  {
    id: "sessionend-block-load",
    hooks: { SessionEnd: [["tee", "block"], ["tee", undefined]], SessionStart: [["tee", undefined]], PreToolUse: [["deny", undefined]] },
    call: true,
  },
  // Claude only: PreCompact through a manual /compact on a resumed session.
  { id: "compact-exit1-block", hooks: { PreCompact: [["exit1", "block"]] }, compact: true, only: "claude" },
  { id: "compact-exit1-unset", hooks: { PreCompact: [["exit1", undefined]] }, compact: true, only: "claude" },
];

/** Builds without the feature: is the key ignored, or does it cost the entry or the file? */
const TOLERANCE = [
  { id: "tol-deny-block", hooks: { PreToolUse: [["deny", "block"]], SessionStart: [["tee", undefined]] }, call: true },
  { id: "tol-exit1-block", hooks: { PreToolUse: [["exit1", "block"]], SessionStart: [["tee", undefined]] }, call: true },
  { id: "tol-deny-unset", hooks: { PreToolUse: [["deny", undefined]], SessionStart: [["tee", undefined]] }, call: true },
];

const CASES = (SET === "tolerance" ? TOLERANCE : FEATURE).flatMap((c) =>
  c.only !== undefined && c.only !== HARNESS
    ? []
    : HARNESS === "claude"
      ? // Claude reads hooks from a plugin's hooks/hooks.json and from project
        // settings; Hooknostic generates both, so both are probed.
        [
          { ...c, id: `${c.id}@plugin`, route: "plugin" },
          ...(SET === "tolerance" || c.id === "pre-exit1-block" ? [{ ...c, id: `${c.id}@project`, route: "project" }] : []),
        ]
      : [c],
);

function prepare(c) {
  const root = mkdtempSync(join(SCRATCH, `hkn-onfail-${HARNESS}-`));
  const project = join(root, "project");
  const home = join(root, "home");
  mkdirSync(project, { recursive: true });
  mkdirSync(home, { recursive: true });
  writeFileSync(join(root, "probe.mjs"), PROBE, "utf8");
  writeFileSync(join(project, "README.md"), "# onFailure probe\n");
  const launch = onFailureLaunch(HARNESS, root, home);
  execFileSync("git", ["init", "-q"], { cwd: project, env: launchedEnvironment(launch, project) });
  if (HARNESS === "codex") reportProfileLimit("codex", project);
  const probe = join(root, "probe.mjs");
  const hooks = {};
  for (const [event, handlers] of Object.entries(c.hooks)) {
    hooks[event] = [
      {
        hooks: handlers.map(([mode, onFailure]) => ({
          type: "command",
          ...(HARNESS === "claude"
            ? mode === "missing"
              ? { command: MISSING, args: [] }
              : CLAUDE_FORM === "shell"
                ? { command: `node "${probe.replaceAll("\\", "/")}" ${mode} ${event}` }
                : { command: "node", args: [probe, mode, event] }
            : { command: mode === "missing" ? MISSING : `node "${probe.replaceAll("\\", "/")}" ${mode} ${event}` }),
          timeout: mode === "timeout" ? 3 : 30,
          ...(onFailure === undefined ? {} : { onFailure }),
        })),
      },
    ];
  }
  if (HARNESS === "claude") {
    writeFileSync(
      join(home, ".claude.json"),
      JSON.stringify({ hasCompletedOnboarding: true, customApiKeyResponses: { approved: [ON_FAILURE_KEY], rejected: [] } }),
    );
    if (c.route === "plugin") {
      mkdirSync(join(root, "plugin", ".claude-plugin"), { recursive: true });
      mkdirSync(join(root, "plugin", "hooks"), { recursive: true });
      writeFileSync(join(root, "plugin", ".claude-plugin", "plugin.json"), JSON.stringify({ name: "hkn-onfail" }));
      writeFileSync(join(root, "plugin", "hooks", "hooks.json"), JSON.stringify({ hooks }, null, 2));
    } else {
      mkdirSync(join(project, ".claude"), { recursive: true });
      writeFileSync(join(project, ".claude", "settings.json"), JSON.stringify({ hooks }, null, 2));
    }
  } else {
    mkdirSync(join(project, ".codex"), { recursive: true });
    writeFileSync(join(project, ".codex", "hooks.json"), JSON.stringify({ hooks }, null, 2));
  }
  return { root, project, home, launch, log: join(root, "probe.jsonl"), plugin: join(root, "plugin") };
}

/** The case's environment: its launch, checked for a start in the project, and its settings (environment.mjs). */
function environment(scratch, baseUrl) {
  return launchedEnvironment(scratch.launch, scratch.project, onFailureSettings({ harness: HARNESS, log: scratch.log, baseUrl }));
}

function writeCodexConfig(scratch, baseUrl, c) {
  writeFileSync(
    join(scratch.home, "config.toml"),
    [
      'model = "hooknostic-playback"',
      'model_provider = "hooknostic_playback"',
      `approval_policy = "${c.permission ? "on-request" : "never"}"`,
      `sandbox_mode = "${c.permission ? "workspace-write" : "danger-full-access"}"`,
      "check_for_update_on_startup = false",
      "",
      "[analytics]",
      "enabled = false",
      "",
      "[model_providers.hooknostic_playback]",
      'name = "Hooknostic Playback"',
      `base_url = ${toml(`${baseUrl}/v1`)}`,
      'wire_api = "responses"',
      "requires_openai_auth = false",
      "request_max_retries = 0",
      "stream_max_retries = 0",
      "",
      `[projects.${toml(scratch.project)}]`,
      'trust_level = "trusted"',
      "",
      "[windows]",
      'sandbox = "unelevated"',
      "",
    ].join("\n"),
  );
}

const command = `node -e "require('node:fs').writeFileSync('${MARKER}','ran')"`;

function script(c) {
  if (!c.call) return [{ kind: "text", text: "done" }];
  const args =
    HARNESS === "claude"
      ? { command, description: "onFailure probe" }
      : { cmd: command, ...(c.permission ? { sandbox_permissions: "require_escalated", justification: "onFailure probe" } : {}) };
  return [{ kind: "tool", toolName: HARNESS === "claude" ? "Bash" : "exec_command", arguments: args }, { kind: "text", text: "done" }];
}

async function run(scratch, playback, c, prompt, extra = []) {
  if (HARNESS === "claude") {
    return runProcess(
      ...invoke([
        "-p",
        prompt,
        "--model",
        "hooknostic-playback",
        ...(c.permission ? ["--permission-mode", "default"] : ["--dangerously-skip-permissions"]),
        "--max-turns",
        "4",
        "--output-format",
        "stream-json",
        "--verbose",
        ...(c.route === "plugin" ? ["--plugin-dir", scratch.plugin] : []),
        ...extra,
      ]),
      { cwd: scratch.project, env: environment(scratch, playback.baseUrl), timeoutMs: 120_000 },
    );
  }
  writeCodexConfig(scratch, playback.baseUrl, c);
  return runProcess(BIN, ["exec", "-", "--dangerously-bypass-hook-trust", "--skip-git-repo-check", "--color", "never"], {
    cwd: scratch.project,
    env: environment(scratch, playback.baseUrl),
    input: prompt,
    timeoutMs: 120_000,
  });
}

const readLog = (scratch) =>
  existsSync(scratch.log)
    ? readFileSync(scratch.log, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];

/** Strings that mention a hook in every request after the first agent request, i.e. what the model was told. */
function modelVisible(requests) {
  const found = new Set();
  const walk = (value) => {
    if (typeof value === "string") {
      if (/hook|HKN-|onFailure|block/i.test(value) && value.length < 4000) found.add(value.slice(0, 600));
    } else if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === "object") Object.values(value).forEach(walk);
  };
  const agent = requests.filter((r) => describeTools(r).length > 0);
  for (const r of agent.slice(1)) walk(r.input ?? r.messages ?? r);
  return [...found].filter((text) => !/You are a playback model/.test(text)).slice(0, 8);
}

async function probe(c) {
  const scratch = prepare(c);
  const playback = await startModelPlayback(HARNESS === "claude" ? "anthropic-messages" : "openai-responses", "rewrite", script(c));
  let result;
  let error;
  try {
    if (c.compact) {
      // A session to compact, then a manual /compact on it.
      const first = await run(scratch, playback, c, "Reply with the single word ready.");
      const session = /"session_id":"([^"]+)"/.exec(first.stdout)?.[1];
      result = await run(scratch, playback, c, "/compact", session ? ["--resume", session] : []);
      result.stdout = `${first.stdout}\n--- compact ---\n${result.stdout}`;
    } else {
      result = await run(scratch, playback, c, "Use the shell tool once to write the marker file, then stop.");
    }
  } catch (caught) {
    error = String(caught?.message ?? caught).slice(0, 4000);
  } finally {
    await playback.close();
  }
  const output = `${result?.stdout ?? ""}\n${result?.stderr ?? ""}`;
  const summary = {
    harness: HARNESS,
    version: VERSION,
    case: c.id,
    hooks: Object.fromEntries(Object.entries(c.hooks).map(([e, hs]) => [e, hs.map(([m, f]) => `${m}:${f ?? "unset"}`)])),
    exit: result?.code ?? null,
    error,
    markerRan: existsSync(join(scratch.project, MARKER)),
    agentRequests: playback.requests.filter((r) => describeTools(r).length > 0).length,
    allRequests: playback.requests.length,
    hookRuns: readLog(scratch).map((entry) => `${entry.event}:${entry.mode}`),
    modelVisible: modelVisible(playback.requests),
    hookLines: output
      .split(/\r?\n/)
      .filter((line) => /hook|onFailure|HKN-/i.test(line))
      .map((line) => line.slice(0, 400))
      .slice(0, 30),
  };
  const dest = join(OUT, c.id);
  mkdirSync(dest, { recursive: true });
  writeFileSync(join(dest, "stdout.txt"), result?.stdout ?? "", "utf8");
  writeFileSync(join(dest, "stderr.txt"), result?.stderr ?? "", "utf8");
  writeFileSync(join(dest, "requests.json"), JSON.stringify(playback.requests, null, 2) + "\n");
  writeFileSync(join(dest, "summary.json"), JSON.stringify({ ...summary, scratch: scratch.root }, null, 2) + "\n");
  console.log(
    `[${HARNESS} ${VERSION} ${c.id}] exit=${summary.exit} ran=${summary.markerRan} agentRequests=${summary.agentRequests} ` +
      `hookRuns=${summary.hookRuns.join(",") || "-"}${error ? " ERROR" : ""}`,
  );
  return summary;
}

mkdirSync(OUT, { recursive: true });
const results = [];
for (const c of CASES) {
  if (ONLY !== undefined && !c.id.startsWith(ONLY)) continue;
  results.push(await probe(c));
}
writeFileSync(join(OUT, `${SET}${ONLY ? `-${ONLY}` : ""}.json`), JSON.stringify(results, null, 2) + "\n");
