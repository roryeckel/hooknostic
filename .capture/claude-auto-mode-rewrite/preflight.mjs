// Everything probe.mjs decides before it loads anything else, creates a
// folder, or starts a process: the command line, the refusals, and the paid
// session's environment and its check. No process is started here, so a test
// can drive every refusal in its own process
// (scripts/claude-auto-mode-probe.test.mjs).
import { existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { assertIsolatedEnvironment, realLocation, withValues } from "../claude-hook-outputs/environment.mjs";
import { withoutNames } from "../../scripts/environment-names.mjs";
import { flagFetchOffVariables } from "./flag-fetch.mjs";

const REPO = resolve(fileURLToPath(new URL("../..", import.meta.url)));

/** The flag a paid run needs, naming what it does. */
export const SPEND_FLAG = "--spend-model-credits";

/**
 * Where the paid run's login comes from: an OAuth token from `claude
 * setup-token`, handed to the session as CLAUDE_CODE_OAUTH_TOKEN (Claude
 * Code's env-vars reference, fetched 2026-12-09: "OAuth access token for
 * claude.ai authentication. Alternative to /login ... Takes precedence over
 * keychain-stored credentials"). It is the one thing the run takes from the
 * real account. The session's home and config dir are scratch folders.
 */
export const TOKEN_VARIABLE = "HKN_CLAUDE_OAUTH_TOKEN";
export const SESSION_TOKEN_NAME = "CLAUDE_CODE_OAUTH_TOKEN";

/**
 * Variables that mean an automated run: a CI service, or a test runner. Under
 * any of them, set to anything, the probe starts nothing: it is never started
 * by a pipeline or a test, by accident or otherwise.
 */
export const AUTOMATION_NAMES = [
  "CI",
  "GITHUB_ACTIONS",
  "GITLAB_CI",
  "BUILDKITE",
  "TF_BUILD",
  "VITEST",
  "VITEST_WORKER_ID",
  "VITEST_POOL_ID",
  "JEST_WORKER_ID",
  "NODE_TEST_CONTEXT",
];

const USAGE =
  "usage: probe.mjs [--scratch <dir>] --dry-run --claude <absolute path> --claude-version <x.y.z>\n" +
  `       probe.mjs [--scratch <dir>] --paid ${SPEND_FLAG} [--flags-on] --claude <absolute path> --claude-version <x.y.z>`;

/** `name`'s value as a child on `platform` reads it: any spelling on Windows. Throws on several. */
function read(env, name, platform) {
  const keys = Object.keys(env).filter((key) => (platform === "win32" ? key.toUpperCase() === name : key === name));
  if (keys.length > 1) throw new Error(`${name} is set under ${keys.length} spellings`);
  return keys.length === 1 ? env[keys[0]] : undefined;
}

/**
 * The command line. `--scratch <dir>` (or `--scratch=<dir>`) is taken out with
 * its operand first, so its operand is never read as an option. Every other
 * argument must be one of the options above; anything else is refused rather
 * than dropped.
 */
export function parseArgs(argv) {
  let scratch;
  const rest = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = arg === "--scratch" ? argv[(index += 1)] : arg.startsWith("--scratch=") ? arg.slice("--scratch=".length) : null;
    if (value === null) {
      rest.push(arg);
      continue;
    }
    if (value === undefined || value === "" || value.startsWith("--")) throw new Error("--scratch needs a folder");
    if (scratch !== undefined) throw new Error("--scratch given twice");
    scratch = value;
  }
  const flags = new Set();
  const values = {};
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    const [name, inline] = arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, undefined];
    if (["--dry-run", "--paid", "--flags-on", SPEND_FLAG].includes(name) && inline === undefined) {
      if (flags.has(name)) throw new Error(`${name} given twice`);
      flags.add(name);
    } else if (name === "--claude" || name === "--claude-version") {
      const value = inline ?? rest[(index += 1)];
      if (value === undefined || value === "" || value.startsWith("--")) throw new Error(`${name} needs a value`);
      if (values[name] !== undefined) throw new Error(`${name} given twice`);
      values[name] = value;
    } else {
      throw new Error(`unknown argument ${arg}\n${USAGE}`);
    }
  }
  const paid = flags.has("--paid");
  if (paid === flags.has("--dry-run")) throw new Error(`pass exactly one of --dry-run and --paid\n${USAGE}`);
  if (paid && !flags.has(SPEND_FLAG)) throw new Error(`--paid spends model credits: pass ${SPEND_FLAG} as well`);
  if (!paid && flags.has(SPEND_FLAG)) throw new Error(`${SPEND_FLAG} goes with --paid`);
  if (flags.has("--flags-on") && !paid) throw new Error("--flags-on goes with --paid");
  const claude = values["--claude"];
  const claudeVersion = values["--claude-version"];
  if (claude === undefined || !isAbsolute(claude)) throw new Error(`--claude must name the binary by absolute path\n${USAGE}`);
  if (claudeVersion === undefined || !/^\d+\.\d+\.\d+$/.test(claudeVersion)) {
    throw new Error(`--claude-version must name the binary's version, as x.y.z\n${USAGE}`);
  }
  return { mode: paid ? (flags.has("--flags-on") ? "paid-flags-on" : "paid") : "dry-run", paid, flagsOn: flags.has("--flags-on"), scratch, claude, claudeVersion };
}

/** True when `path` is `root` or inside it, on disk (links and short names resolved), case ignored on Windows. */
function within(path, root, platform) {
  const fold = platform === "win32" ? (text) => text.toLowerCase() : (text) => text;
  const from = relative(fold(realLocation(root)), fold(realLocation(path)));
  return from === "" || (!from.startsWith("..") && !isAbsolute(from));
}

/**
 * The run's plan, or a refusal. Nothing is created or started. The order:
 * the command line, then an automated run (CI or a test runner), then, for a
 * paid run, the token, then for --flags-on whatever would turn fetching off
 * (read before any variable is removed, so CLAUDE_CODE_DISABLE_FEATURE_FLAGS
 * and CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC are refused, not dropped), then
 * the folders: the scratch folder, where it is on disk, may not be in the
 * checkout (Claude Code would read its CLAUDE.md and settings from there), in
 * the real ~/.claude, or the real home itself; and the pinned binary must
 * exist.
 *
 * @param {{ argv: readonly string[], env: Record<string, string | undefined>, platform?: string, realHome?: string, repo?: string }} input
 */
export function preflight({ argv, env, platform = process.platform, realHome = homedir(), repo = REPO }) {
  const args = parseArgs(argv);
  const automated = AUTOMATION_NAMES.filter((name) => (read(env, name, platform) ?? "") !== "");
  if (automated.length > 0) {
    throw new Error(`refused: ${automated.join(", ")} ${automated.length === 1 ? "is" : "are"} set, so this is CI or a test runner; this probe starts a live harness and is run only by hand`);
  }
  if (args.paid && (read(env, TOKEN_VARIABLE, platform) ?? "") === "") {
    throw new Error(`--paid needs ${TOKEN_VARIABLE}: an OAuth token from \`claude setup-token\`, the run's only login`);
  }
  if (args.flagsOn) {
    const conflicting = flagFetchOffVariables(env);
    if (conflicting.length > 0) {
      throw new Error(
        `--flags-on needs feature-flag fetching, but the environment sets ${conflicting.join(", ")}, which turns it off: unset ${conflicting.length === 1 ? "it" : "them"} and run again`,
      );
    }
  }
  const scratch = resolve(args.scratch ?? env["HKN_PROBE_SCRATCH"] ?? tmpdir());
  if (within(scratch, repo, platform)) throw new Error(`the scratch folder is inside the checkout: ${scratch}`);
  if (within(scratch, join(realHome, ".claude"), platform)) throw new Error(`the scratch folder is inside the real ~/.claude: ${scratch}`);
  if (within(realHome, scratch, platform)) throw new Error(`the scratch folder holds the real home: ${scratch}`);
  if (!existsSync(args.claude)) throw new Error(`--claude names no file: ${args.claude}`);
  return { ...args, scratch };
}

/** The pinned version, or a refusal: `reported` is the first word of `--version`. */
export function checkVersion(reported, pinned) {
  if (reported !== pinned) throw new Error(`the binary is ${reported}, not the pinned ${pinned}: stopped before the project or the session`);
  return reported;
}

/**
 * The paid session's environment: the launcher's (credentials, an enclosing
 * session's variables, Git, XDG, Node and proxy variables gone; a scratch
 * home, temp and config dir; DISABLE_AUTOUPDATER=1, GIT_CONFIG_NOSYSTEM=1,
 * NODE_V8_COVERAGE=""), the run's own config dir, the token as
 * CLAUDE_CODE_OAUTH_TOKEN, and for a flags-off run
 * CLAUDE_CODE_DISABLE_FEATURE_FLAGS=1. Checked before it is returned.
 */
export function paidEnvironment(launcherEnv, { token, configDir, flagsOn, scratch, platform = process.platform }) {
  const env = withValues(
    launcherEnv,
    { CLAUDE_CONFIG_DIR: configDir, [SESSION_TOKEN_NAME]: token, ...(flagsOn ? {} : { CLAUDE_CODE_DISABLE_FEATURE_FLAGS: "1" }) },
    { platform },
  );
  assertPaidEnvironment(env, { scratch, flagsOn, platform });
  return env;
}

/**
 * Throws unless `env` is one the paid session may start with: the token once,
 * under its exact name; everything else as the launcher's check requires of any
 * child (assertIsolatedEnvironment), so no other credential, selector, Git,
 * XDG outside the scratch folder, Node preload or proxy; and the feature-flag
 * setting the mode names.
 */
export function assertPaidEnvironment(env, { scratch, flagsOn, platform = process.platform }) {
  const spellings = Object.keys(env).filter((key) => (platform === "win32" ? key.toUpperCase() === SESSION_TOKEN_NAME : key === SESSION_TOKEN_NAME));
  if (spellings.length !== 1 || spellings[0] !== SESSION_TOKEN_NAME || (env[SESSION_TOKEN_NAME] ?? "") === "") {
    throw new Error(`the paid session needs ${SESSION_TOKEN_NAME} set once, under that exact name`);
  }
  assertIsolatedEnvironment(withoutNames(env, [SESSION_TOKEN_NAME], { platform }), scratch, { platform });
  const off = flagFetchOffVariables(env);
  const expected = flagsOn ? [] : ["CLAUDE_CODE_DISABLE_FEATURE_FLAGS"];
  if (JSON.stringify(off) !== JSON.stringify(expected)) {
    throw new Error(`the paid session's feature-flag setting is ${JSON.stringify(off)}, not ${JSON.stringify(expected)}`);
  }
}

/** The token, for the paid session alone; never written anywhere. */
export function readToken(env, platform = process.platform) {
  return read(env, TOKEN_VARIABLE, platform);
}
