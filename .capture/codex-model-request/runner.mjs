// What the Codex model-request and Stop-notice runners share
// (.capture/codex-model-request/drive.mjs, .capture/codex-stop-notice/drive.mjs):
// the environment they start Codex in, and their --scratch option
// (.capture/README.md). Plain JavaScript with no side effects, so a test can
// load it without starting Codex.
import { resolve } from "node:path";

import { withoutNames } from "../../scripts/environment-names.mjs";

/**
 * Any credential, whatever its name starts with: no prefix keeps one. Each
 * pattern here and below ignores case on every platform, as these probes
 * always have.
 */
const CREDENTIALS = [/API_KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|ACCESS_KEY/i];

/**
 * Inherited settings a probe must not hand Codex or the hooks it starts: other
 * harnesses' configuration, an enclosing agent session's markers, and every
 * CODEX_* name (the probe sets CODEX_HOME itself).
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
];

/** The probe's own settings, kept where a {@link STRIPPED} pattern matches them, never past {@link CREDENTIALS}. */
const KEPT = [/^(?:HKN|HOOKNOSTIC)_/i];

/**
 * `env` without credentials, then without what {@link STRIPPED} matches
 * outside the probe's own settings, then with `extra`. The runner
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
  const kept = withoutNames(withoutNames(env, CREDENTIALS, { platform }), STRIPPED, { except: KEPT, platform });
  return { ...withoutNames(kept, ["HKN_CAPTURE_DIR", ...Object.keys(extra)], { platform }), ...extra };
}

/**
 * `value` as a TOML basic string, valid for any path: a backslash, a double
 * quote and every control character are escaped. A literal string cannot hold
 * an apostrophe at all, so `O'Brien` needs this form.
 *
 * @param {string} value
 * @returns {string}
 */
export function tomlString(value) {
  const escaped = String(value).replace(/[\\"\u0000-\u001f\u007f]/g, (char) => {
    if (char === "\\") return "\\\\";
    if (char === '"') return '\\"';
    return `\\u${char.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}`;
  });
  return `"${escaped}"`;
}

/**
 * The config.toml both runners write into their CODEX_HOME: the loopback
 * playback provider at `baseUrl`, trust for `project`, and the unelevated
 * Windows sandbox. `settings` are extra top-level lines, `provider` the
 * provider table's retry lines.
 *
 * @param {{ model: string, baseUrl: string, project: string, settings?: string[], provider?: string[] }} options
 * @returns {string}
 */
export function codexConfig({
  model,
  baseUrl,
  project,
  settings = [],
  provider = ["request_max_retries = 0", "stream_max_retries = 0"],
}) {
  return [
    `model = ${tomlString(model)}`,
    'model_provider = "hooknostic_playback"',
    'approval_policy = "never"',
    'sandbox_mode = "danger-full-access"',
    "check_for_update_on_startup = false",
    ...settings,
    "",
    "[analytics]",
    "enabled = false",
    "",
    "[model_providers.hooknostic_playback]",
    'name = "Hooknostic Playback"',
    `base_url = ${tomlString(`${baseUrl}/v1`)}`,
    'wire_api = "responses"',
    "requires_openai_auth = false",
    ...provider,
    "",
    `[projects.${tomlString(project)}]`,
    'trust_level = "trusted"',
    "",
    "[windows]",
    'sandbox = "unelevated"',
    "",
  ].join("\n");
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
