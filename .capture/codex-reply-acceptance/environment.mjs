// The environment drive.mjs gives the Codex it starts, kept apart from the
// driver so a test can build it without running Codex
// (scripts/capture-driver-environments.test.mjs).
import { withoutNames } from "../../scripts/environment-names.mjs";

/**
 * What an enclosing agent session hands down: a drive must not look like its
 * child. HKN_CAPTURE_DIR goes too: the driver owns its run and names its
 * probe's files itself (.capture/README.md).
 */
const INHERITED = [/^(?:CLAUDE|CODEX_)/, "AI_AGENT", "HKN_CAPTURE_DIR"];

/**
 * `base` (the driver passes `withoutCredentials()`) without the inherited
 * session variables, and without any spelling of a name the case sets, then
 * the case's isolated CODEX_HOME and probe files. Names are removed as the
 * child reads them (scripts/environment-names.mjs): on Windows, every spelling.
 *
 * @param {Record<string, string | undefined>} base
 * @param {{ home: string, log: string, spec: string }} run
 * @param {{ platform?: string }} [options]
 */
export function replyEnvironment(base, { home, log, spec }, { platform = process.platform } = {}) {
  const settings = { CODEX_HOME: home, HKN_REPLY_LOG: log, HKN_REPLY_SPEC: spec };
  return { ...withoutNames(base, [...INHERITED, ...Object.keys(settings)], { platform }), ...settings };
}
