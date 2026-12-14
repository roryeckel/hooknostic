#!/usr/bin/env node
// Which hook replies does Codex accept? Each case registers one probe hook that
// prints an exact reply (the shapes Hooknostic's Codex encoder can emit, and
// controls), drives one `codex exec` turn over the loopback playback model, and
// records by effect what Codex did with it: whether the scripted shell call ran
// (a marker file), how many agent requests the model got, what the model was
// told, and Codex's own `hook:` status lines. No model spend.
//
//   node .capture/codex-reply-acceptance/drive.mjs --bin <codex.exe> [--only <case-prefix>[,<case-prefix>...]]
//
// Writes .capture/codex-reply-acceptance/captured/<version>/ (git-ignored).
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { launchedEnvironment, reportProfileLimit } from "../../scripts/isolated-launch.mjs";
import { replyLaunch, replySettings } from "./environment.mjs";

const REPO = resolve(fileURLToPath(new URL("../..", import.meta.url)));
register(new URL("../../scripts/ts-resolve-hook.mjs", import.meta.url).href);
const { describeTools, runProcess, startModelPlayback } = await import(
  pathToFileURL(join(REPO, "packages/cli/test/harness-playback.ts")).href
);

const argv = process.argv.slice(2);
const option = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
const BIN = option("--bin") ? resolve(option("--bin")) : undefined;
if (BIN === undefined) {
  console.error("usage: drive.mjs --bin <codex.exe> [--only <case-prefix>] [--scratch <dir>]");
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
// In a run folder and launch of its own (replyLaunch), like a case: no host
// credential or enclosing session's variable.
const QUERY_ROOT = mkdtempSync(join(SCRATCH, "hkn-reply-version-"));
const QUERY_WORK = join(QUERY_ROOT, "work");
mkdirSync(QUERY_WORK);
const VERSION = execFileSync(BIN, ["--version"], {
  cwd: QUERY_WORK,
  encoding: "utf8",
  env: launchedEnvironment(replyLaunch(QUERY_ROOT, join(QUERY_ROOT, "home")), QUERY_WORK),
})
  .trim()
  .replace(/^codex-cli\s+/, "");
const OUT = join(REPO, ".capture/codex-reply-acceptance/captured", VERSION);
const ONLY = option("--only");
const MARKER = "hkn-reply-marker.txt";
const REWRITTEN = "hkn-reply-rewritten.txt";
const toml = (value) => `'${String(value).replaceAll("'", "''")}'`;
const write = (file) => `node -e "require('node:fs').writeFileSync('${file}','ran')"`;
const DEFAULT_BLOCK = "hooknostic: blocked by a hook";

/** Logs its stdin, then prints the case's reply for its event (once, when `once` is set). */
const PROBE = `import { appendFileSync, existsSync, readFileSync } from "node:fs";
const event = process.argv[2];
let raw = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) raw += chunk;
const log = process.env.HKN_REPLY_LOG;
const earlier = existsSync(log) ? readFileSync(log, "utf8").split("\\n").filter((l) => l.includes('"event":"' + event + '"')).length : 0;
const spec = JSON.parse(readFileSync(process.env.HKN_REPLY_SPEC, "utf8"))[event];
const reply = spec && !(spec.once && earlier > 0) ? spec.reply : undefined;
appendFileSync(log, JSON.stringify({ event, at: Date.now(), replied: reply ?? null, input: raw ? JSON.parse(raw) : null }) + "\\n");
if (reply !== undefined) process.stdout.write(JSON.stringify(reply));
`;

const pre = (fields) => ({ hookSpecificOutput: { hookEventName: "PreToolUse", ...fields } });
/**
 * Each case: the native event whose probe replies, the reply, and whether the
 * turn scripts the shell call. `permission` makes the call ask for approval.
 */
const CASES = [
  // PreToolUse: what the encoder emits for block(reason).
  { id: "pre-deny-reason", event: "PreToolUse", reply: pre({ permissionDecision: "deny", permissionDecisionReason: "HKN-DENY" }) },
  { id: "pre-deny-empty", event: "PreToolUse", reply: pre({ permissionDecision: "deny", permissionDecisionReason: "" }) },
  { id: "pre-deny-blank", event: "PreToolUse", reply: pre({ permissionDecision: "deny", permissionDecisionReason: "   " }) },
  {
    id: "pre-deny-empty-context",
    event: "PreToolUse",
    reply: pre({ permissionDecision: "deny", permissionDecisionReason: "", additionalContext: "HKN-CONTEXT-DROPPED" }),
  },
  { id: "pre-deny-default", event: "PreToolUse", reply: pre({ permissionDecision: "deny", permissionDecisionReason: DEFAULT_BLOCK }) },
  // Rust's trim strips U+0085 NEXT LINE (JavaScript's does not) and keeps U+FEFF (JavaScript strips it).
  { id: "pre-deny-nel", event: "PreToolUse", reply: pre({ permissionDecision: "deny", permissionDecisionReason: "\u0085" }) },
  { id: "pre-deny-bom", event: "PreToolUse", reply: pre({ permissionDecision: "deny", permissionDecisionReason: "﻿" }) },
  { id: "prompt-block-nel", event: "UserPromptSubmit", reply: { decision: "block", reason: "\u0085" } },
  // A lone surrogate: JSON.stringify writes it as an unpaired \ud83d escape.
  { id: "pre-context-lone-surrogate", event: "PreToolUse", reply: pre({ additionalContext: "HKN-CONTEXT\ud83d" }) },
  { id: "pre-context-pair", event: "PreToolUse", reply: pre({ additionalContext: "HKN-CONTEXT👋" }) },
  // The same half in a deny reason and in a rewrite; and U+FFFD, which the encoder sends in its place.
  { id: "pre-deny-lone-surrogate", event: "PreToolUse", reply: pre({ permissionDecision: "deny", permissionDecisionReason: "HKN-DENY\ud83d" }) },
  {
    id: "pre-allow-lone-surrogate",
    event: "PreToolUse",
    reply: pre({ permissionDecision: "allow", updatedInput: { command: `${write(REWRITTEN)} # \ud83d` } }),
  },
  { id: "pre-deny-replacement", event: "PreToolUse", reply: pre({ permissionDecision: "deny", permissionDecisionReason: "HKN-DENY�" }) },
  { id: "pre-context-replacement", event: "PreToolUse", reply: pre({ additionalContext: "HKN-CONTEXT�" }) },
  // PreToolUse: what the encoder emits for replaceInput(input).
  // The hook view of exec_command is Bash-shaped: the rewrite takes `command`.
  { id: "pre-allow-object", event: "PreToolUse", reply: pre({ permissionDecision: "allow", updatedInput: { command: write(REWRITTEN) } }) },
  { id: "pre-allow-cmd-key", event: "PreToolUse", reply: pre({ permissionDecision: "allow", updatedInput: { cmd: write(REWRITTEN) } }) },
  { id: "pre-allow-null", event: "PreToolUse", reply: pre({ permissionDecision: "allow", updatedInput: null }) },
  { id: "pre-allow-array", event: "PreToolUse", reply: pre({ permissionDecision: "allow", updatedInput: [] }) },
  { id: "pre-allow-string", event: "PreToolUse", reply: pre({ permissionDecision: "allow", updatedInput: write(REWRITTEN) }) },
  { id: "pre-context", event: "PreToolUse", reply: pre({ additionalContext: "HKN-CONTEXT" }) },
  // UserPromptSubmit: block(reason).
  { id: "prompt-block-reason", event: "UserPromptSubmit", reply: { decision: "block", reason: "HKN-BLOCK" } },
  { id: "prompt-block-empty", event: "UserPromptSubmit", reply: { decision: "block", reason: "" } },
  { id: "prompt-block-default", event: "UserPromptSubmit", reply: { decision: "block", reason: DEFAULT_BLOCK } },
  // PostToolUse: blockContinuation(reason).
  { id: "post-block-reason", event: "PostToolUse", reply: { decision: "block", reason: "HKN-POST-BLOCK" } },
  { id: "post-block-empty", event: "PostToolUse", reply: { decision: "block", reason: "" } },
  { id: "post-block-default", event: "PostToolUse", reply: { decision: "block", reason: DEFAULT_BLOCK } },
  // Stop: preventStop(reason), once, so a prevented stop ends on the next.
  { id: "stop-block-reason", event: "Stop", once: true, reply: { decision: "block", reason: "HKN-CONTINUE" } },
  { id: "stop-block-empty", event: "Stop", once: true, reply: { decision: "block", reason: "" } },
  { id: "stop-block-blank", event: "Stop", once: true, reply: { decision: "block", reason: "  " } },
  // PermissionRequest: block(reason) with an empty message.
  {
    id: "perm-deny-empty",
    event: "PermissionRequest",
    permission: true,
    reply: { hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "deny", message: "" } } },
  },
];

function prepare(c) {
  const root = mkdtempSync(join(SCRATCH, "hkn-reply-"));
  const project = join(root, "project");
  const home = join(root, "home");
  mkdirSync(join(project, ".codex"), { recursive: true });
  mkdirSync(home, { recursive: true });
  writeFileSync(join(root, "probe.mjs"), PROBE, "utf8");
  writeFileSync(join(project, "README.md"), "# reply acceptance probe\n");
  const launch = replyLaunch(root, home);
  execFileSync("git", ["init", "-q"], { cwd: project, env: launchedEnvironment(launch, project) });
  reportProfileLimit("codex", project);
  const probe = join(root, "probe.mjs").replaceAll("\\", "/");
  const hooks = {};
  for (const event of ["PreToolUse", "PostToolUse", "UserPromptSubmit", "Stop", "PermissionRequest"]) {
    hooks[event] = [{ hooks: [{ type: "command", command: `node "${probe}" ${event}`, timeout: 30 }] }];
  }
  writeFileSync(join(project, ".codex", "hooks.json"), JSON.stringify({ hooks }, null, 2));
  const spec = join(root, "spec.json");
  writeFileSync(spec, JSON.stringify({ [c.event]: { reply: c.reply, once: c.once === true } }));
  return { root, project, home, launch, spec, log: join(root, "probe.jsonl") };
}

/** The case's environment: its launch, checked for a start in the project, and its probe files. */
function environment(scratch) {
  return launchedEnvironment(scratch.launch, scratch.project, replySettings(scratch));
}

function writeConfig(scratch, baseUrl, c) {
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

const readLog = (scratch) =>
  existsSync(scratch.log)
    ? readFileSync(scratch.log, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];

/** Strings mentioning a hook or a probe marker in every agent request after the first. */
function modelVisible(requests) {
  const found = new Set();
  const walk = (value) => {
    if (typeof value === "string") {
      if (/hook|HKN-|hooknostic|block/i.test(value) && value.length < 4000) found.add(value.slice(0, 400));
    } else if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === "object") Object.values(value).forEach(walk);
  };
  const agent = requests.filter((r) => describeTools(r).length > 0);
  for (const r of agent.slice(1)) walk(r.input ?? r);
  return [...found].filter((text) => !/You are a playback model|<environment_context>|skills_instructions/.test(text)).slice(0, 8);
}

async function probe(c) {
  const scratch = prepare(c);
  const args = { cmd: write(MARKER), ...(c.permission ? { sandbox_permissions: "require_escalated", justification: "reply probe" } : {}) };
  const playback = await startModelPlayback("openai-responses", "rewrite", [
    { kind: "tool", toolName: "exec_command", arguments: args },
    { kind: "text", text: "done" },
  ]);
  writeConfig(scratch, playback.baseUrl, c);
  let result;
  let error;
  try {
    result = await runProcess(BIN, ["exec", "-", "--dangerously-bypass-hook-trust", "--skip-git-repo-check", "--color", "never"], {
      cwd: scratch.project,
      env: environment(scratch),
      input: "Use the shell tool once to write the marker file, then stop.",
      timeoutMs: 120_000,
    });
  } catch (caught) {
    error = String(caught?.message ?? caught).slice(0, 2000);
  } finally {
    await playback.close();
  }
  const output = `${result?.stdout ?? ""}\n${result?.stderr ?? ""}`;
  const runs = readLog(scratch);
  const summary = {
    version: VERSION,
    case: c.id,
    event: c.event,
    reply: c.reply,
    exit: result?.code ?? null,
    ...(error ? { error } : {}),
    callRan: existsSync(join(scratch.project, MARKER)),
    rewrittenRan: existsSync(join(scratch.project, REWRITTEN)),
    agentRequests: playback.requests.filter((r) => describeTools(r).length > 0).length,
    hookRuns: runs.map((entry) => `${entry.event}${entry.replied ? "*" : ""}`),
    modelVisible: modelVisible(playback.requests),
    hookLines: output
      .split(/\r?\n/)
      .filter((line) => /hook[: ]|HKN-|hooknostic/i.test(line))
      .map((line) => line.slice(0, 300))
      .slice(0, 20),
  };
  const dest = join(OUT, c.id);
  mkdirSync(dest, { recursive: true });
  writeFileSync(join(dest, "stdout.txt"), result?.stdout ?? "", "utf8");
  writeFileSync(join(dest, "stderr.txt"), result?.stderr ?? "", "utf8");
  writeFileSync(join(dest, "requests.json"), JSON.stringify(playback.requests, null, 2) + "\n");
  writeFileSync(join(dest, "summary.json"), JSON.stringify(summary, null, 2) + "\n");
  console.log(
    `[codex ${VERSION} ${c.id}] ran=${summary.callRan} rewritten=${summary.rewrittenRan} agentRequests=${summary.agentRequests} ` +
      `hooks=${summary.hookRuns.join(",") || "-"} | ${summary.hookLines.filter((l) => /^hook:|warning|error/i.test(l.trim())).join(" / ").slice(0, 260)}${error ? " ERROR" : ""}`,
  );
  return summary;
}

mkdirSync(OUT, { recursive: true });
const results = [];
for (const c of CASES) {
  if (ONLY !== undefined && !ONLY.split(",").some((prefix) => c.id.startsWith(prefix))) continue;
  results.push(await probe(c));
}
writeFileSync(join(OUT, `results${ONLY ? `-${ONLY}` : ""}.json`), JSON.stringify(results, null, 2) + "\n");
