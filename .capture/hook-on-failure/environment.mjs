// The environment drive.mjs gives the harness it starts, kept apart from the
// driver so a test can build it without running a harness
// (scripts/capture-driver-environments.test.mjs).
import { withoutNames } from "../../scripts/environment-names.mjs";

/**
 * What an enclosing agent session hands down: a drive started from inside one
 * must not look like its child. HKN_CAPTURE_DIR goes too: the driver owns its
 * run and names its probe's log itself (.capture/README.md). Claude Code's Git
 * Bash locator is host configuration and stays.
 */
const INHERITED = [/^(?:CLAUDE|CODEX_)/, "AI_AGENT", "HKN_CAPTURE_DIR"];
const KEPT = ["CLAUDE_CODE_GIT_BASH_PATH"];

/**
 * `base` (the driver passes `withoutCredentials()`) without the inherited
 * session variables, and without any spelling of a name the case sets, then
 * the case's own settings for `harness`. Names are removed as the child reads
 * them (scripts/environment-names.mjs): on Windows, every spelling.
 *
 * @param {Record<string, string | undefined>} base
 * @param {{ harness: "claude" | "codex", home: string, log: string, baseUrl: string }} run
 * @param {{ platform?: string }} [options]
 */
export function onFailureEnvironment(base, { harness, home, log, baseUrl }, { platform = process.platform } = {}) {
  const settings = {
    HKN_ONFAIL_LOG: log,
    ...(harness === "claude"
      ? {
          CLAUDE_CONFIG_DIR: home,
          ANTHROPIC_API_KEY: "hkn-onfail",
          ANTHROPIC_BASE_URL: baseUrl,
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
          CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT: "1",
          DISABLE_AUTOUPDATER: "1",
          DISABLE_TELEMETRY: "1",
        }
      : { CODEX_HOME: home }),
  };
  return {
    ...withoutNames(base, [...INHERITED, ...Object.keys(settings)], { except: KEPT, platform }),
    ...settings,
  };
}
