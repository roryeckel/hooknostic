// The environment the probes in this directory hand Claude Code, and where
// they run it. Kept apart from common.mjs, which loads the playback harness on
// import, so a test can check it alone
// (scripts/claude-hook-outputs-environment.test.mjs).
import { tmpdir } from "node:os";
import { resolve } from "node:path";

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
 * The folder each run's project, config dir and tee records go in: `--scratch
 * <dir>` (.capture/README.md), else HKN_PROBE_SCRATCH, else the OS temp
 * folder. Absolute, resolved against this process's working folder, since the
 * harness and the tee run elsewhere and read it there.
 *
 * @param {readonly string[]} [argv]
 * @param {Record<string, string | undefined>} [env]
 */
export function scratchFolder(argv = process.argv.slice(2), env = process.env) {
  const at = argv.indexOf("--scratch");
  if (at !== -1 && (argv[at + 1] === undefined || argv[at + 1].startsWith("--"))) {
    throw new Error("--scratch needs a folder");
  }
  return resolve(at === -1 ? (env["HKN_PROBE_SCRATCH"] ?? tmpdir()) : argv[at + 1]);
}
