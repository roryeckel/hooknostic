// What the Codex model-request and Stop-notice runners share
// (.capture/codex-model-request/drive.mjs, .capture/codex-stop-notice/drive.mjs):
// the environment they start Codex in, and their --scratch option
// (.capture/README.md). Plain JavaScript with no side effects, so a test can
// load it without starting Codex.
import { resolve } from "node:path";

import { withoutNames } from "../../scripts/environment-names.mjs";

/**
 * Inherited settings a probe must not hand Codex or the hooks it starts: other
 * harnesses' configuration, an enclosing agent session's markers, every
 * CODEX_* name (the probe sets CODEX_HOME itself) and any credential. Each
 * pattern ignores case on every platform, as these probes always have.
 */
const STRIPPED = [
  /^COPILOT_/i,
  /^ANTHROPIC_/i,
  /^CLAUDE/i,
  /^OPENAI_/i,
  /^OPENCODE(?:_|$)/i,
  /^PI_/i,
  /^CODEX_/i,
  /^AI_AGENT$/i,
  /^HARNESS_LLM_/i,
  /API_KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|ACCESS_KEY/i,
];

/** The probe's own settings, kept even where a stripped pattern matches them. */
const KEPT = [/^(?:HKN|HOOKNOSTIC)_/i];

/**
 * `env` without what {@link STRIPPED} matches, then with `extra`. The runner
 * owns its tee's record folder, so an inherited HKN_CAPTURE_DIR never passes
 * through, and every name `extra` sets replaces each inherited spelling of it:
 * on Windows a child reading a name gets any spelling, so two would leave which
 * one it reads undefined.
 *
 * @param {Record<string, string | undefined>} env
 * @param {Record<string, string>} extra
 * @param {{ platform?: string }} [options] whose naming rules apply, this process's by default
 * @returns {Record<string, string | undefined>}
 */
export function probeEnvironment(env, extra, { platform = process.platform } = {}) {
  const kept = withoutNames(env, STRIPPED, { except: KEPT, platform });
  return { ...withoutNames(kept, ["HKN_CAPTURE_DIR", ...Object.keys(extra)], { platform }), ...extra };
}

/**
 * Splits `--scratch <dir>` off a runner's arguments. `scratch` is the folder,
 * resolved against `cwd`, that each run's scratch project is made in; it is
 * undefined without the option, and the runner uses the OS temp folder.
 *
 * @param {string[]} args
 * @param {string} [cwd]
 * @returns {{ scratch: string | undefined, rest: string[] }}
 */
export function scratchOption(args, cwd = process.cwd()) {
  const at = args.indexOf("--scratch");
  if (at === -1) return { scratch: undefined, rest: args };
  const value = args[at + 1];
  if (value === undefined || value.startsWith("--")) throw new Error("--scratch needs a folder");
  return { scratch: resolve(cwd, value), rest: args.filter((_, index) => index !== at && index !== at + 1) };
}
