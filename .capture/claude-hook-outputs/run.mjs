// The children a runner starts before Claude Code itself: binary discovery,
// `--version`, and the scratch project's `git init`. Kept apart from
// common.mjs, which loads the playback harness on import, so a test can check
// the environment each child is given without starting one
// (scripts/claude-hook-outputs-environment.test.mjs).
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Throws unless `env` is an environment the runner chose for this child. */
function required(env, who) {
  if (env === null || typeof env !== "object") throw new Error(`${who} needs an env: the environment the runner built for its children`);
  return env;
}

/**
 * The binary under probe: HOOKNOSTIC_CLAUDE_BIN, else `claude` on the PATH,
 * both read from `env`, the environment the runner built for its children,
 * which the lookup also runs in.
 */
export function claudeBinary(env, { exec = execFileSync, platform = process.platform } = {}) {
  required(env, "claudeBinary");
  const override = env["HOOKNOSTIC_CLAUDE_BIN"];
  if (override) return override;
  const found = exec(platform === "win32" ? "where" : "which", ["claude"], { encoding: "utf8", env })
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => (platform === "win32" ? /\.(?:exe|cmd|bat)$/i.test(line) : line !== ""));
  if (!found) throw new Error("claude not found: set HOOKNOSTIC_CLAUDE_BIN");
  return found;
}

/** The binary's version; `env` is the environment `--version` runs in. */
export function claudeVersion(binary, env, { exec = execFileSync, platform = process.platform } = {}) {
  required(env, "claudeVersion");
  const viaShell = platform === "win32" && /\.(?:cmd|bat)$/i.test(binary);
  const out = viaShell
    ? exec(process.env["ComSpec"] ?? "cmd.exe", ["/d", "/c", binary, "--version"], { encoding: "utf8", env })
    : exec(binary, ["--version"], { encoding: "utf8", env });
  return out.trim().split(/\s/)[0];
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
 * `hooks` maps a native event to entries `{ label, matcher? }`. `git init`
 * runs in `env`, the environment the runner built for its children: under a
 * launcher's scratch home its global config is looked up there, where there is
 * none (README.md, "Git"). It names its initial branch, so the branch is
 * `master` whatever any config's init.defaultBranch says; that does not stop
 * Git reading config, system-level config included.
 */
export function prepareRun(root, name, hooks, answers = {}, settings = {}, { env, exec = execFileSync } = {}) {
  required(env, "prepareRun");
  const dir = mkdtempSync(join(root, `${name.replace(/[^\w-]+/g, "_")}-`));
  const project = join(dir, "project");
  const configDir = join(dir, "claude-config");
  const captured = join(dir, "captured");
  for (const path of [project, configDir, captured]) mkdirSync(path, { recursive: true });
  exec("git", ["init", "-q", "--initial-branch=master"], { cwd: project, env });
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
