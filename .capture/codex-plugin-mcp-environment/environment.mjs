// The environment probe.mjs hands Codex, kept apart from the probe, which
// starts Codex as soon as it is imported, so a test can build it
// (scripts/session-markers.test.mjs).
import { SESSION_MARKERS, withoutNames } from "../../scripts/environment-names.mjs";

/**
 * `base` (this process's environment) without credential-shaped names,
 * ANTHROPIC* and OPENAI* names, an inherited CODEX_HOME, or an enclosing agent
 * session's AI_AGENT and TRACEPARENT, then the probe's CODEX_HOME and its
 * synthetic marker.
 *
 * @param {Record<string, string | undefined>} base
 * @param {string} home
 * @param {{ platform?: string }} [options]
 */
export function pluginProbeEnvironment(base, home, { platform = process.platform } = {}) {
  return {
    ...withoutNames(base, [/TOKEN|SECRET|PASSWORD|API_KEY|ANTHROPIC|OPENAI|CODEX_HOME/i, ...SESSION_MARKERS], { platform }),
    CODEX_HOME: home,
    SYNTHETIC_MARKER: "synthetic-marker",
  };
}
