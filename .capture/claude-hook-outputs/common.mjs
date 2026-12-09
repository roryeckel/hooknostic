// Shared plumbing for the probes in this directory (and the Claude probes
// beside it that import it). See README.md.
//
// Every probe runs the real Claude Code binary against the repository's
// loopback playback model (packages/cli/test/harness-playback.ts): no
// credentials, no model spend. Hooks are user-settings command hooks in an
// isolated CLAUDE_CONFIG_DIR. One hook script (hook.mjs, written per run) tees
// the stdin payload of every dispatch and answers from answers.json, keyed by a
// per-entry label, so a probe states exactly what each hook emitted.
import { execFileSync, execSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { homedir, tmpdir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const REPO = resolve(fileURLToPath(new URL("../..", import.meta.url)));
register(new URL("../../scripts/ts-resolve-hook.mjs", import.meta.url).href);
export const { describeTools, runProcess, startModelPlayback } = await import(
  pathToFileURL(join(REPO, "packages/cli/test/harness-playback.ts")).href
);

/** The binary under probe: HOOKNOSTIC_CLAUDE_BIN, else `claude` on PATH. */
export function claudeBinary() {
  const override = process.env["HOOKNOSTIC_CLAUDE_BIN"];
  if (override) return override;
  const found = execSync(process.platform === "win32" ? "where claude" : "which claude", { encoding: "utf8" })
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => (process.platform === "win32" ? /\.(?:exe|cmd|bat)$/i.test(line) : line !== ""));
  if (!found) throw new Error("claude not found: set HOOKNOSTIC_CLAUDE_BIN");
  return found;
}

export function claudeVersion(binary) {
  const viaShell = process.platform === "win32" && /\.(?:cmd|bat)$/i.test(binary);
  const out = viaShell
    ? execFileSync(process.env["ComSpec"] ?? "cmd.exe", ["/d", "/c", binary, "--version"], { encoding: "utf8" })
    : execFileSync(binary, ["--version"], { encoding: "utf8" });
  return out.trim().split(/\s/)[0];
}

/** The inherited environment minus model credentials and an enclosing Claude session's variables. */
export function cleanEnv() {
  const env = {};
  for (const [name, value] of Object.entries(process.env)) {
    const session = name === "CLAUDECODE" || name === "AI_AGENT" || name === "TRACEPARENT" || name.startsWith("CLAUDE_");
    if (session && name !== "CLAUDE_CODE_GIT_BASH_PATH") continue;
    if (/^(?:ANTHROPIC|OPENAI|OPENROUTER|AZURE_OPENAI|AWS|GOOGLE_APPLICATION|HARNESS_LLM)_/.test(name)) continue;
    env[name] = value;
  }
  return env;
}

/**
 * The playback pty lane's environment rule (withoutClaudeSession in
 * harness-playback.test.ts): no model credentials, no enclosing Claude
 * session's variables except the Windows shell locator, then the loopback.
 */
export function probeEnv(baseUrl, configDir, extra = {}) {
  return {
    ...cleanEnv(),
    CLAUDE_CONFIG_DIR: configDir,
    ANTHROPIC_API_KEY: "hooknostic-playback",
    ANTHROPIC_BASE_URL: baseUrl,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT: "1",
    DISABLE_AUTOUPDATER: "1",
    DISABLE_TELEMETRY: "1",
    ...extra,
  };
}

/*
 * Answer forms, keyed by label in answers.json:
 * - a JSON object: printed as the hook's JSON output;
 * - "$onlyTool": answer one tool name and stay silent for every other;
 * - "$rewrite" {from, to}: hookSpecificOutput.updatedInput, the received
 *   tool_input with one substring of its command replaced;
 * - "$fromResponse" {path, value}: hookSpecificOutput.updatedToolOutput, the
 *   received tool_response with the value at `path` replaced (a shape-correct
 *   replacement for a built-in tool);
 * - "$stdout": plain text printed as the hook's stdout instead of JSON;
 * - "$stderr": plain text printed to stderr (beside "$stdout", or alone).
 */
export const HOOK = `import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
const [captured, label] = process.argv.slice(2);
let raw = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) raw += chunk;
const received = raw.trim() === "" ? null : JSON.parse(raw);
const answers = JSON.parse(readFileSync(join(captured, "answers.json"), "utf8"));
let answer = answers[label] ?? null;
if (answer !== null && answer["$onlyTool"] !== undefined) {
  const { ["$onlyTool"]: only, ...rest } = answer;
  answer = received?.tool_name === only ? rest : null;
}
if (answer !== null && answer["$rewrite"] !== undefined) {
  const { from, to } = answer["$rewrite"];
  const input = { ...(received?.tool_input ?? {}) };
  input.command = String(input.command ?? "").replace(from, to);
  const { ["$rewrite"]: _, ...rest } = answer;
  answer = { ...rest, hookSpecificOutput: { ...(rest.hookSpecificOutput ?? {}), updatedInput: input } };
}
if (answer !== null && answer["$fromResponse"] !== undefined) {
  const { path, value } = answer["$fromResponse"];
  const output = structuredClone(received?.tool_response ?? {});
  let at = output;
  for (const key of path.slice(0, -1)) at = at[key];
  at[path.at(-1)] = value;
  const { ["$fromResponse"]: _, ...rest } = answer;
  answer = { ...rest, hookSpecificOutput: { ...(rest.hookSpecificOutput ?? {}), updatedToolOutput: output } };
}
appendFileSync(join(captured, label + ".jsonl"), JSON.stringify({ received, emitted: answer }) + "\\n", "utf8");
if (answer !== null && typeof answer["$stderr"] === "string") process.stderr.write(answer["$stderr"]);
if (answer !== null && typeof answer["$stdout"] === "string") process.stdout.write(answer["$stdout"]);
else if (answer !== null && typeof answer["$stderr"] !== "string") process.stdout.write(JSON.stringify(answer));
`;

/**
 * A fresh project (git-initialized, as the playback lanes use) and an isolated
 * config dir seeded with the playback lane's constructed onboarding state.
 * `hooks` maps a native event to entries `{ label, matcher? }`.
 */
export function prepareRun(root, name, hooks, answers = {}, settings = {}) {
  const dir = mkdtempSync(join(root, `${name.replace(/[^\w-]+/g, "_")}-`));
  const project = join(dir, "project");
  const configDir = join(dir, "claude-config");
  const captured = join(dir, "captured");
  for (const path of [project, configDir, captured]) mkdirSync(path, { recursive: true });
  execSync("git init -q", { cwd: project });
  const hookPath = join(dir, "hook.mjs");
  writeFileSync(hookPath, HOOK, "utf8");
  writeFileSync(join(captured, "answers.json"), JSON.stringify(answers, null, 2), "utf8");
  writeFileSync(
    join(configDir, ".claude.json"),
    JSON.stringify({ hasCompletedOnboarding: true, customApiKeyResponses: { approved: ["hooknostic-playback"], rejected: [] } }),
  );
  writeFileSync(join(configDir, "settings.json"), JSON.stringify({ ...settings, hooks: hooksBlock(hookPath, captured, hooks) }, null, 2));
  return { dir, project, configDir, captured, hookPath };
}

/** The settings `hooks` object for tee entries `{ label, matcher? }` per native event. */
export function hooksBlock(hookPath, captured, hooks) {
  return Object.fromEntries(
    Object.entries(hooks).map(([event, entries]) => [
      event,
      entries.map(({ label, matcher }) => ({
        ...(matcher === undefined ? {} : { matcher }),
        hooks: [{ type: "command", command: "node", args: [hookPath, captured, label], timeout: 30 }],
      })),
    ]),
  );
}

export function readLabel(captured, label) {
  const path = join(captured, `${label}.jsonl`);
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line));
}

/** Which recorded model requests carry `needle` anywhere in their JSON, with a little surrounding text. */
export function requestsCarrying(requests, needle) {
  return requests.flatMap((request, index) => {
    const text = JSON.stringify(request);
    const at = text.indexOf(needle);
    return at === -1 ? [] : [{ index, excerpt: redact(text.slice(Math.max(0, at - 240), at + needle.length + 80)) }];
  });
}

/** Every tool_result block the recorded requests carry, in order, with the request it came in. */
export function toolResults(requests) {
  return requests.flatMap((request, index) =>
    (Array.isArray(request?.messages) ? request.messages : [])
      .flatMap((message) => (Array.isArray(message?.content) ? message.content : []))
      .filter((part) => part?.type === "tool_result")
      .map((part) => ({ index, tool_use_id: part.tool_use_id, content: part.content, is_error: part.is_error })),
  );
}

const { capturingHomes, redactHomes, unredactedHomes } = await import(
  pathToFileURL(join(REPO, "scripts/redact-capture.mjs")).href
);
const homes = capturingHomes({ home: homedir(), temp: tmpdir(), realpath: realpathSync.native });
const account = userInfo().username;

/**
 * The capture skill's one redaction, through the shared fail-closed module
 * (scripts/redact-capture.mjs, as .capture/file-tools/promote.mjs uses it):
 * the account segment of the home path becomes `user`, and Claude's mangled
 * project directory (`C--Users-<name>-…`) gets the same rewrite. Throws if
 * the account survives.
 */
export function redact(text) {
  const { text: redacted, nearMisses } = redactHomes(String(text), homes);
  if (nearMisses.length > 0) throw new Error(`ambiguous home paths, review by hand: ${nearMisses.join(", ")}`);
  const out = redacted.replaceAll(`-Users-${account}-`, "-Users-user-");
  if (unredactedHomes(out, homes).length > 0 || out.includes(account)) {
    throw new Error("the capturing account survived redaction");
  }
  return out;
}

export function outDir(...parts) {
  const root = process.env["HKN_PROBE_OUT"] ?? join(REPO, ".capture/claude-hook-outputs/captured");
  const path = join(root, ...parts);
  mkdirSync(path, { recursive: true });
  return path;
}

export function scratchRoot() {
  const root = process.env["HKN_PROBE_SCRATCH"] ?? tmpdir();
  mkdirSync(root, { recursive: true });
  return root;
}

export function writeJson(path, value) {
  writeFileSync(path, redact(JSON.stringify(value, null, 2)) + "\n", "utf8");
}

/** A marker file's content, or null when the scripted command never wrote it. */
export function readMarker(project, name) {
  const path = join(project, name);
  return existsSync(path) ? readFileSync(path, "utf8") : null;
}
