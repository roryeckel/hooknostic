// The environment base probe.mjs and startup.mjs hand Codex, kept apart from
// them, since each starts Codex as soon as it is imported, so a test can
// build it (scripts/session-markers.test.mjs).
import { SESSION_MARKERS, withoutNames } from "../../scripts/environment-names.mjs";

/**
 * `base` (this process's environment) without credential-shaped names,
 * ANTHROPIC* and OPENAI* names, an inherited CODEX_HOME, or an enclosing agent
 * session's AI_AGENT and TRACEPARENT. Each probe sets its own CODEX_HOME and
 * synthetic values over it.
 *
 * @param {Record<string, string | undefined>} base
 * @param {{ platform?: string }} [options]
 */
export function projectProbeEnvironment(base, { platform = process.platform } = {}) {
  return withoutNames(base, [/TOKEN|SECRET|PASSWORD|API_KEY|ANTHROPIC|OPENAI|CODEX_HOME/i, ...SESSION_MARKERS], {
    platform,
  });
}
