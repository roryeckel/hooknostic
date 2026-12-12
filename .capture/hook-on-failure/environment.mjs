// The environment drive.mjs gives the harness it starts, kept apart from the
// driver so a test can build it without running a harness
// (scripts/capture-driver-environments.test.mjs).
import { withoutClaudeSession, withoutNames } from "../../scripts/environment-names.mjs";

/**
 * What an enclosing Codex session hands down: a drive started from inside one
 * must not look like its child. HKN_CAPTURE_DIR goes too: the driver owns its
 * run and names its probe's log itself (.capture/README.md). An enclosing
 * Claude Code session's variables go through the shared filter instead
 * (withoutClaudeSession), which keeps Claude Code's Git Bash locator: host
 * configuration, not session state.
 */
const INHERITED = [/^CODEX_/, "HKN_CAPTURE_DIR"];

/**
 * `base` (the driver passes `withoutCredentials()`) without an enclosing
 * session's variables: withoutClaudeSession's CLAUDECODE, AI_AGENT,
 * TRACEPARENT and CLAUDE_* names but the locator, and INHERITED. The driver's
 * `--version` read runs with this, so no start of a harness sees the session.
 *
 * @param {Record<string, string | undefined>} base
 * @param {{ platform?: string }} [options]
 */
export function queryEnvironment(base, { platform = process.platform } = {}) {
  return withoutClaudeSession(withoutNames(base, INHERITED, { platform }), { platform });
}

/**
 * {@link queryEnvironment}, without any spelling of a name the case sets, then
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
    ...withoutNames(queryEnvironment(base, { platform }), Object.keys(settings), { platform }),
    ...settings,
  };
}
