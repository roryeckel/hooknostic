// The environments the skill-directory runners hand a harness, kept apart
// from the runners, which start one as soon as they are imported, so a test
// can build them (scripts/session-markers.test.mjs).
import { SESSION_MARKERS, withoutNames, withoutSessionMarkers } from "../../scripts/environment-names.mjs";

/**
 * compare-codex-paths.mjs's base: `base` (this process's environment) without
 * credential-shaped names, OPENAI_*, CODEX_* or HKN_* names, or an enclosing
 * agent session's AI_AGENT and TRACEPARENT. The runner adds its own settings.
 *
 * @param {Record<string, string | undefined>} base
 * @param {{ platform?: string }} [options]
 */
export function compareBaseEnvironment(base, { platform = process.platform } = {}) {
  return withoutNames(base, [/TOKEN|SECRET|PASSWORD|API_KEY|^OPENAI_|^CODEX_|^HKN_/i, ...SESSION_MARKERS], { platform });
}

/**
 * control-codex-execution.mjs's base: as {@link compareBaseEnvironment}, but
 * HKN_* names stay, as they always have there.
 *
 * @param {Record<string, string | undefined>} base
 * @param {{ platform?: string }} [options]
 */
export function controlBaseEnvironment(base, { platform = process.platform } = {}) {
  return withoutNames(base, [/TOKEN|SECRET|PASSWORD|API_KEY|^OPENAI_|^CODEX_/i, ...SESSION_MARKERS], { platform });
}

/**
 * drive.mjs's claude mode, which runs Claude Code as the account on purpose,
 * login included: `base` (this process's environment) without an enclosing
 * agent session's AI_AGENT and TRACEPARENT, otherwise as it is.
 *
 * @param {Record<string, string | undefined>} base
 * @param {{ platform?: string }} [options]
 */
export function accountEnvironment(base, { platform = process.platform } = {}) {
  return withoutSessionMarkers(base, { platform });
}
