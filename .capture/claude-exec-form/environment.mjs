// The environments the exec-form drive hands Claude Code (.capture/README.md,
// "Removing variables from a harness's environment"). Kept apart from the
// drive, which runs a harness as soon as it is imported, so a test can pin it.
import { withoutClaudeSession, withoutNames } from "../../scripts/environment-names.mjs";

/**
 * `base` (the drive passes `withoutCredentials()`) without an enclosing Claude
 * Code session's variables: withoutClaudeSession removes CLAUDECODE, AI_AGENT,
 * TRACEPARENT and every CLAUDE_* name but the Git Bash locator. On Windows,
 * where a child reads a name in any case, every spelling goes. The drive's
 * `--version` and `--help` reads run with this, so no start of Claude sees the
 * session or the host's credentials.
 *
 * @param {Record<string, string | undefined>} base
 * @param {{ platform?: string }} [options]
 */
export function queryEnvironment(base, { platform = process.platform } = {}) {
  return withoutClaudeSession(base, { platform });
}

/**
 * The session's environment: {@link queryEnvironment}, without any spelling of
 * a name the drive sets, then the drive's own settings: an isolated config
 * folder, the loopback model and no background traffic.
 *
 * @param {Record<string, string | undefined>} base
 * @param {{ configDir: string, baseUrl: string }} run
 * @param {{ platform?: string }} [options]
 */
export function execFormEnvironment(base, { configDir, baseUrl }, { platform = process.platform } = {}) {
  const settings = {
    CLAUDE_CONFIG_DIR: configDir,
    ANTHROPIC_API_KEY: "hkn-exec-form",
    ANTHROPIC_BASE_URL: baseUrl,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT: "1",
    DISABLE_AUTOUPDATER: "1",
    DISABLE_TELEMETRY: "1",
  };
  return {
    ...withoutNames(queryEnvironment(base, { platform }), Object.keys(settings), { platform }),
    ...settings,
  };
}
