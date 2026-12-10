// Shared plumbing for the probes in this directory. See README.md.
//
// Every probe runs the real Claude Code binary against the repository's
// loopback playback model (packages/cli/test/harness-playback.ts): no
// credentials, no model spend. Hooks are user-settings command hooks in an
// isolated CLAUDE_CONFIG_DIR. One hook script (hook.mjs, written per run) tees
// the stdin payload of every dispatch and answers from answers.json, keyed by a
// per-entry label, so a probe states exactly what each hook emitted.
import { execFileSync, execSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { homedir, tmpdir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { claimEmptyFolder } from "../../scripts/caller-outputs.mjs";

export const REPO = resolve(fileURLToPath(new URL("../..", import.meta.url)));
register(new URL("../../scripts/ts-resolve-hook.mjs", import.meta.url).href);
export const { describeTools, runProcess, startModelPlayback } = await import(
  pathToFileURL(join(REPO, "packages/cli/test/harness-playback.ts")).href
);
const { assertCaseLaunch, caseEnvironment, caseLaunch, toolEnvironment, toolFolder } = await import(
  pathToFileURL(join(REPO, "scripts/isolated-launch.mjs")).href
);

/**
 * A Claude launch in `dir` (scripts/isolated-launch.mjs): its home, application
 * data, temp, git config and XDG folders in `dir`'s launch folder, the given
 * CLAUDE_CONFIG_DIR, and none of the host's credentials, other harness or
 * Claude session settings (the Windows shell locator kept), GIT_*, NODE_* or
 * proxies.
 */
function claudeLaunch(dir, configDir) {
  return caseLaunch({
    scratch: dir,
    caseRoot: join(dir, "launch"),
    set: { CLAUDE_CONFIG_DIR: configDir },
    keep: ["CLAUDE_CODE_GIT_BASH_PATH"],
  });
}

/** `launch`'s environment with `extra`, checked for a child started in `cwd`. */
function checkedEnv(launch, cwd, extra = {}) {
  const { env, expected } = caseEnvironment(launch, extra);
  assertCaseLaunch(launch, cwd, env, expected);
  return env;
}

/** The binary under probe: HOOKNOSTIC_CLAUDE_BIN, else `claude` on PATH. */
export function claudeBinary() {
  const override = process.env["HOOKNOSTIC_CLAUDE_BIN"];
  if (override) return override;
  // A lookup on PATH alone: a scratch folder, and only what the tool needs.
  const found = execSync(process.platform === "win32" ? "where claude" : "which claude", { cwd: toolFolder(), env: toolEnvironment(), encoding: "utf8" })
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => (process.platform === "win32" ? /\.(?:exe|cmd|bat)$/i.test(line) : line !== ""));
  if (!found) throw new Error("claude not found: set HOOKNOSTIC_CLAUDE_BIN");
  return found;
}

/** `<binary> --version`, in a launch and working folder of its own, removed afterwards. */
export function claudeVersion(binary) {
  const dir = mkdtempSync(join(tmpdir(), "hkn-claude-version-"));
  try {
    const work = join(dir, "work");
    const configDir = join(dir, "claude-config");
    mkdirSync(work);
    mkdirSync(configDir);
    const options = { cwd: work, env: checkedEnv(claudeLaunch(dir, configDir), work), encoding: "utf8" };
    const viaShell = process.platform === "win32" && /\.(?:cmd|bat)$/i.test(binary);
    const out = viaShell
      ? execFileSync(process.env["ComSpec"] ?? "cmd.exe", ["/d", "/c", binary, "--version"], options)
      : execFileSync(binary, ["--version"], options);
    return out.trim().split(/\s/)[0];
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

/**
 * The inherited environment minus model credentials and an enclosing Claude
 * session's variables. Kept for ../claude-auto-mode-rewrite, whose paid mode
 * runs the account's Claude by design; this directory's probes use a launch.
 */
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
 * A run's environment (`run` from prepareRun): its launch, checked for a child
 * started in its project, then the loopback. The launch removes the model
 * credentials, an enclosing Claude session's variables except the Windows
 * shell locator, and GIT_*, NODE_*, XDG_* and proxies.
 *
 * A config folder in place of `run` is ../claude-auto-mode-rewrite's older
 * form, which starts Claude in a folder of its own: it gets cleanEnv() with
 * that folder, unchanged, until that probe moves to a run's launch.
 */
export function probeEnv(baseUrl, run, extra = {}) {
  const settings = {
    ANTHROPIC_API_KEY: "hooknostic-playback",
    ANTHROPIC_BASE_URL: baseUrl,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT: "1",
    DISABLE_AUTOUPDATER: "1",
    DISABLE_TELEMETRY: "1",
    ...extra,
  };
  if (typeof run === "string") return { ...cleanEnv(), CLAUDE_CONFIG_DIR: run, ...settings };
  return checkedEnv(run.launch, run.project, settings);
}

const HOOK = `import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
const [captured, label] = process.argv.slice(2);
let raw = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) raw += chunk;
const received = raw.trim() === "" ? null : JSON.parse(raw);
const answers = JSON.parse(readFileSync(join(captured, "answers.json"), "utf8"));
let answer = answers[label] ?? null;
// "$onlyTool" answers one tool name and stays silent for every other.
if (answer !== null && answer["$onlyTool"] !== undefined) {
  const { ["$onlyTool"]: only, ...rest } = answer;
  answer = received?.tool_name === only ? rest : null;
}
// "$rewrite" asks for hookSpecificOutput.updatedInput: the received tool_input
// with one substring of its command replaced, every other key kept.
if (answer !== null && answer["$rewrite"] !== undefined) {
  const { from, to } = answer["$rewrite"];
  const input = { ...(received?.tool_input ?? {}) };
  input.command = String(input.command ?? "").replace(from, to);
  const { ["$rewrite"]: _, ...rest } = answer;
  answer = { ...rest, hookSpecificOutput: { ...(rest.hookSpecificOutput ?? {}), updatedInput: input } };
}
appendFileSync(join(captured, label + ".jsonl"), JSON.stringify({ received, emitted: answer }) + "\\n", "utf8");
if (answer !== null) process.stdout.write(JSON.stringify(answer));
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
  const launch = claudeLaunch(dir, configDir);
  execFileSync("git", ["init", "-q"], { cwd: project, env: checkedEnv(launch, project) });
  const hookPath = join(dir, "hook.mjs");
  writeFileSync(hookPath, HOOK, "utf8");
  writeFileSync(join(captured, "answers.json"), JSON.stringify(answers, null, 2), "utf8");
  writeFileSync(
    join(configDir, ".claude.json"),
    JSON.stringify({ hasCompletedOnboarding: true, customApiKeyResponses: { approved: ["hooknostic-playback"], rejected: [] } }),
  );
  writeFileSync(
    join(configDir, "settings.json"),
    JSON.stringify(
      {
        ...settings,
        hooks: Object.fromEntries(
          Object.entries(hooks).map(([event, entries]) => [
            event,
            entries.map(({ label, matcher }) => ({
              ...(matcher === undefined ? {} : { matcher }),
              hooks: [{ type: "command", command: "node", args: [hookPath, captured, label], timeout: 30 }],
            })),
          ]),
        ),
      },
      null,
      2,
    ),
  );
  return { dir, project, configDir, captured, launch };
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

/** Where the probes' output goes: HKN_PROBE_OUT, else this folder's captured/. */
function probeOut() {
  return process.env["HKN_PROBE_OUT"] ?? join(REPO, ".capture/claude-hook-surface/captured");
}

/**
 * The probes' output, for a reader (promote.mjs): it must exist, and holds
 * whatever runs left there. Nothing is made or claimed.
 */
export function outRoot() {
  const root = probeOut();
  if (!existsSync(root)) throw new Error(`${root} does not exist: run the probes first, or set HKN_PROBE_OUT`);
  return root;
}

/**
 * A case folder for a writer (a probe), `<output>/<parts...>`: claimed new or
 * empty, never overwritten. HKN_PROBE_OUT is the caller's, so an earlier
 * run's records there are the caller's to move.
 */
export function outDir(...parts) {
  if (parts.length === 0) throw new Error("outDir claims a case folder: name one (a reader takes outRoot)");
  return claimEmptyFolder(join(probeOut(), ...parts), "move the earlier run's records first, or set HKN_PROBE_OUT to a new folder");
}

/** `scratch`, a runner's `--scratch` (args.mjs), before HKN_PROBE_SCRATCH. */
export function scratchRoot(scratch) {
  const root = scratch ?? process.env["HKN_PROBE_SCRATCH"] ?? tmpdir();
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
