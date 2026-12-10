// The environment the probes in this directory hand Claude Code, and where
// they run it. Kept apart from common.mjs, which loads the playback harness on
// import, so a test can check it alone
// (scripts/claude-hook-outputs-environment.test.mjs).
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";

import { withoutClaudeSession, withoutNames } from "../../scripts/environment-names.mjs";

/**
 * Model credentials by family, so a provider's other variables go too. On
 * Windows a pattern ignores case (scripts/environment-names.mjs).
 */
const CREDENTIALS = /^(?:ANTHROPIC|OPENAI|OPENROUTER|AZURE_OPENAI|AWS|GOOGLE_APPLICATION|HARNESS_LLM)_/;

/**
 * The inherited environment minus model credentials, an enclosing Claude
 * session's variables (withoutClaudeSession: CLAUDECODE, AI_AGENT, TRACEPARENT
 * and every CLAUDE_* name but the Git Bash locator) and HKN_CAPTURE_DIR, which
 * no tee here reads: these probes own their runs and pass each tee its folder
 * as an argument (.capture/README.md). On Windows every spelling of a name
 * goes, since a child reads `Anthropic_Api_Key` as ANTHROPIC_API_KEY.
 *
 * @param {Record<string, string | undefined>} [env]
 * @param {{ platform?: string }} [options]
 */
export function cleanEnv(env = process.env, { platform = process.platform } = {}) {
  return withoutClaudeSession(withoutNames(env, [CREDENTIALS, "HKN_CAPTURE_DIR"], { platform }), { platform });
}

/**
 * `base` with `values` set, every other spelling of a name in `values` gone
 * first, so on Windows a child cannot read an inherited `Disable_Telemetry`
 * in place of the DISABLE_TELEMETRY set here.
 *
 * @param {Record<string, string | undefined>} base
 * @param {Record<string, string>} values
 * @param {{ platform?: string }} [options]
 */
export function withValues(base, values, { platform = process.platform } = {}) {
  return { ...withoutNames(base, Object.keys(values), { platform }), ...values };
}

/**
 * The variables that name a home, its application data or a temporary folder,
 * every one of which Claude Code or Node may write under.
 */
export const HOME_NAMES = ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP"];

/**
 * A home for one runner invocation, inside `root`, laid out as Windows lays
 * one out: each of HOME_NAMES pointing inside it. The caller creates the
 * folders. Pass the result to probeEnv, the CLI and `--version`, so no child
 * writes the real home.
 *
 * @param {string} root an absolute folder inside the scratch folder
 * @returns {Record<string, string>}
 */
export function isolatedHome(root) {
  const home = join(root, "home");
  const local = join(home, "AppData", "Local");
  return {
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, "AppData", "Roaming"),
    LOCALAPPDATA: local,
    TEMP: join(local, "Temp"),
    TMP: join(local, "Temp"),
  };
}

/**
 * Throws unless every one of `names` is set in `env` to a folder inside
 * `scratch`, as a child reads it (on Windows any spelling, compared ignoring
 * case). Run before Claude Code starts.
 *
 * @param {Record<string, string | undefined>} env
 * @param {string} scratch
 * @param {readonly string[]} [names]
 * @param {{ platform?: string }} [options]
 */
export function assertInsideScratch(env, scratch, names = [...HOME_NAMES, "CLAUDE_CONFIG_DIR"], { platform = process.platform } = {}) {
  const folded = platform === "win32";
  const fold = (text) => (folded ? text.toLowerCase() : text);
  for (const name of names) {
    const spellings = Object.keys(env).filter((key) => fold(key) === fold(name));
    if (spellings.length !== 1) throw new Error(`${name} must be set once, found ${spellings.length} spellings`);
    const value = env[spellings[0]];
    if (value === undefined || !isAbsolute(value)) throw new Error(`${name} must be an absolute path, not ${value}`);
    const from = relative(fold(resolve(scratch)), fold(resolve(value)));
    if (from === "" || from.startsWith("..") || isAbsolute(from)) {
      throw new Error(`${name} points outside the scratch folder: ${value}`);
    }
  }
}

/**
 * A runner's command line: `[--scratch <dir>] [case...]`, in any order.
 *
 * `--scratch` (or `--scratch=<dir>`) is consumed with its operand before any
 * argument is read as a case, so a scratch folder named like a case does not
 * select it. `scratch` is the folder each run's project, config dir and tee
 * records go in (.capture/README.md): the option, else HKN_PROBE_SCRATCH, else
 * the OS temp folder, resolved against this process's working folder, since
 * the harness and the tee run elsewhere and read it there. `cases` are the
 * named ones, or every one in `names` when none is named. Any other option and
 * any name not in `names` is refused rather than dropped, so a run never does
 * something other than what was asked.
 *
 * @param {readonly string[]} names the runner's cases, in run order
 * @param {readonly string[]} [argv]
 * @param {Record<string, string | undefined>} [env]
 * @returns {{ cases: string[], scratch: string }}
 */
export function runnerArgs(names, argv = process.argv.slice(2), env = process.env) {
  const cases = [];
  let scratch;
  const setScratch = (value) => {
    if (value === undefined || value === "" || value.startsWith("--")) throw new Error("--scratch needs a folder");
    if (scratch !== undefined) throw new Error("--scratch given twice");
    scratch = value;
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--scratch") {
      setScratch(argv[index + 1]);
      index += 1;
    } else if (arg.startsWith("--scratch=")) {
      setScratch(arg.slice("--scratch=".length));
    } else if (arg.startsWith("-")) {
      throw new Error(`unknown option ${arg}; usage: [--scratch <dir>] [case...]`);
    } else if (!names.includes(arg)) {
      throw new Error(`unknown case ${arg}; the cases are ${names.join(", ")}`);
    } else {
      cases.push(arg);
    }
  }
  return {
    cases: cases.length > 0 ? cases : [...names],
    scratch: resolve(scratch ?? env["HKN_PROBE_SCRATCH"] ?? tmpdir()),
  };
}
