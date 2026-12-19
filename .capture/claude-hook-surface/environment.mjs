// The inherited environment common.mjs hands a Claude it starts in a folder of
// its own (.capture/README.md, "Removing variables from a harness's
// environment"). Kept apart from common.mjs, which registers a resolve hook
// and loads the playback module as it is imported, so a test can pin it.
import { withoutClaudeSession, withoutNames } from "../../scripts/environment-names.mjs";

/** Model credentials and the settings that pick a provider, by prefix. */
const CREDENTIAL_FAMILIES = /^(?:ANTHROPIC|OPENAI|OPENROUTER|AZURE_OPENAI|AWS|GOOGLE_APPLICATION|HARNESS_LLM)_/;

/**
 * `env` minus model credentials and an enclosing Claude session's variables
 * (withoutClaudeSession: CLAUDECODE, AI_AGENT, TRACEPARENT and every CLAUDE_*
 * name but the Git Bash locator). On Windows, where a child reads a name in
 * any case, every spelling goes.
 *
 * @param {Record<string, string | undefined>} [env]
 * @param {{ platform?: string }} [options]
 */
export function cleanEnv(env = process.env, { platform = process.platform } = {}) {
  return withoutNames(withoutClaudeSession(env, { platform }), [CREDENTIAL_FAMILIES], { platform });
}
