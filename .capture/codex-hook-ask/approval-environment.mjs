// The environments exec-approval.mjs hands Codex, kept apart from the runner,
// which starts Codex as soon as it is imported, so a test can build them
// (scripts/session-markers.test.mjs).
import { SESSION_MARKERS, withoutNames, withoutSessionMarkers } from "../../scripts/environment-names.mjs";

/**
 * The `--version` read's: `base` (this process's environment) without an
 * enclosing agent session's AI_AGENT and TRACEPARENT, otherwise as it is.
 *
 * @param {Record<string, string | undefined>} base
 * @param {{ platform?: string }} [options]
 */
export function approvalVersionEnvironment(base, { platform = process.platform } = {}) {
  return withoutSessionMarkers(base, { platform });
}

/**
 * A case's: `base` (the driver's withoutCredentials()) without any CODEX_*
 * name or the session markers, with the case's own CODEX_HOME.
 *
 * @param {Record<string, string | undefined>} base
 * @param {string} home
 * @param {{ platform?: string }} [options]
 */
export function approvalCaseEnvironment(base, home, { platform = process.platform } = {}) {
  const withoutCodex = Object.fromEntries(Object.entries(base).filter(([name]) => !name.startsWith("CODEX_")));
  return { ...withoutNames(withoutCodex, SESSION_MARKERS, { platform }), CODEX_HOME: home };
}
