// What drive.mjs's cases set and drop over their launches, kept apart from
// the driver so a test can build them without running a harness
// (scripts/claude-runner-launches.test.mjs, scripts/copilot-runner-launches.test.mjs).
import { join } from "node:path";

/**
 * The driver's own inherited families, for every case's launch and version
 * read (claudeLaunch and claudeQuery `drop`, copilotSurrogateLaunch and
 * copilotVersion `drop`), in any case: every CODEX_*, COPILOT_*,
 * GH_* and GITHUB_* name, not only the credential-shaped ones the shared
 * launch already removes. So GH_CONFIG_DIR, which could point a child at the
 * account's gh configuration, GITHUB_WORKSPACE, GITHUB_SERVER_URL and
 * GITHUB_API_URL never reach Claude.
 */
export const SURROGATE_DROP = Object.freeze([/^(?:CODEX_|COPILOT_|GH_|GITHUB_)/i]);

/** The settings a surrogate case sets for `harness` over its launch. */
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
