// The environment drive.mjs gives the Codex it starts, kept apart from the
// driver so a test can build it without running Codex
// (scripts/capture-driver-environments.test.mjs).
import { withoutClaudeSession, withoutNames } from "../../scripts/environment-names.mjs";

/**
 * What an enclosing Codex session hands down: a drive must not look like its
 * child. HKN_CAPTURE_DIR goes too: the driver owns its run and names its
 * probe's files itself (.capture/README.md). An enclosing Claude Code
 * session's variables go through the shared filter instead
 * (withoutClaudeSession), which keeps Claude Code's Git Bash locator: host
 * configuration, not session state.
 */
const INHERITED = [/^CODEX_/, "HKN_CAPTURE_DIR"];

/**
 * `base` (the driver passes `withoutCredentials()`) without an enclosing
 * session's variables: withoutClaudeSession's CLAUDECODE, AI_AGENT,
 * TRACEPARENT and CLAUDE_* names but the locator, and INHERITED. The driver's
 * `--version` read runs with this, so no start of Codex sees the session.
 *
 * @param {Record<string, string | undefined>} base
 * @param {{ platform?: string }} [options]
 */
export function queryEnvironment(base, { platform = process.platform } = {}) {
  return withoutClaudeSession(withoutNames(base, INHERITED, { platform }), { platform });
}

/**
 * {@link queryEnvironment}, without any spelling of a name the case sets, then
 * the case's isolated CODEX_HOME and probe files. Names are removed as the
 * child reads them (scripts/environment-names.mjs): on Windows, every spelling.
 *
 * @param {Record<string, string | undefined>} base
 * @param {{ home: string, log: string, spec: string }} run
 * @param {{ platform?: string }} [options]
 */
export function replyEnvironment(base, { home, log, spec }, { platform = process.platform } = {}) {
  const settings = { CODEX_HOME: home, HKN_REPLY_LOG: log, HKN_REPLY_SPEC: spec };
  return { ...withoutNames(queryEnvironment(base, { platform }), Object.keys(settings), { platform }), ...settings };
}
