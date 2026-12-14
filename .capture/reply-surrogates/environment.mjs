// The environment drive.mjs gives the harness it starts, kept apart from the
// driver so a test can build it without running a harness
// (scripts/capture-driver-environments.test.mjs).
import { join } from "node:path";

import { withoutClaudeSession, withoutNames } from "../../scripts/environment-names.mjs";

/**
 * What an enclosing Codex or Copilot session, or a GitHub login, hands down: a
 * case starts each harness with none of it. HKN_CAPTURE_DIR goes too: the
 * driver owns its run and names its probe's log itself (.capture/README.md).
 * An enclosing Claude Code session's variables go through the shared filter
 * instead (withoutClaudeSession), which keeps Claude Code's Git Bash locator:
 * host configuration, not session state.
 */
const INHERITED = [/^(?:CODEX_|COPILOT_|GH_|GITHUB_)/, "HKN_CAPTURE_DIR"];

/**
 * The same inherited families for a Claude case's launch and its version read
 * (claudeLaunch, claudeQuery `drop`), in any case: every CODEX_*, COPILOT_*,
 * GH_* and GITHUB_* name, not only the credential-shaped ones the shared
 * launch already removes. So GH_CONFIG_DIR, which could point a child at the
 * account's gh configuration, GITHUB_WORKSPACE, GITHUB_SERVER_URL and
 * GITHUB_API_URL never reach Claude.
 */
export const SURROGATE_DROP = Object.freeze([/^(?:CODEX_|COPILOT_|GH_|GITHUB_)/i]);

/** The settings a surrogate case sets for `harness`, over the base surrogateEnvironment strips. */
export function surrogateSettings({ harness, root, home, baseUrl }) {
  return {
    HKN_SURROGATE_LOG: join(root, "probe.log"),
    ...(harness === "claude"
      ? {
          CLAUDE_CONFIG_DIR: home,
          ANTHROPIC_API_KEY: "hkn-surrogate",
          ANTHROPIC_BASE_URL: baseUrl,
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
          CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT: "1",
          DISABLE_AUTOUPDATER: "1",
          DISABLE_TELEMETRY: "1",
        }
      : {
          COPILOT_HOME: home,
          COPILOT_PROVIDER_BASE_URL: `${baseUrl}/v1`,
          COPILOT_PROVIDER_TYPE: "openai",
          COPILOT_PROVIDER_WIRE_API: "completions",
          COPILOT_PROVIDER_API_KEY: "hkn-surrogate",
          COPILOT_MODEL: "hooknostic-playback",
          COPILOT_PROVIDER_MODEL_ID: "gpt-5.4",
          COPILOT_PROVIDER_WIRE_MODEL: "hooknostic-playback",
          COPILOT_PROVIDER_MAX_PROMPT_TOKENS: "128000",
          COPILOT_PROVIDER_MAX_OUTPUT_TOKENS: "8192",
        }),
  };
}

/**
 * `base` (the driver passes `withoutCredentials()`) without an enclosing
 * session's or login's variables (withoutClaudeSession's CLAUDECODE,
 * AI_AGENT, TRACEPARENT and CLAUDE_* names but the locator, and INHERITED),
 * and without any spelling of a name the case sets, then the case's own
 * settings for `harness`. Names are removed as the child reads them
 * (scripts/environment-names.mjs): on Windows, every spelling.
 *
 * @param {Record<string, string | undefined>} base
 * @param {{ harness: "claude" | "copilot", root: string, home: string, baseUrl: string }} run
 * @param {{ platform?: string }} [options]
 */
export function surrogateEnvironment(base, { harness, root, home, baseUrl }, { platform = process.platform } = {}) {
  const settings = surrogateSettings({ harness, root, home, baseUrl });
  const inherited = withoutClaudeSession(withoutNames(base, INHERITED, { platform }), { platform });
  return {
    ...withoutNames(inherited, Object.keys(settings), { platform }),
    ...settings,
  };
}
