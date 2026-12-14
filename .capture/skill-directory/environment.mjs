// The launches and environments the skill-directory runners hand a harness,
// kept apart from the runners, which start one as soon as they are imported,
// so a test can build them (scripts/codex-runner-launches.test.mjs,
// scripts/session-markers.test.mjs).
import { join } from "node:path";

import { withoutSessionMarkers } from "../../scripts/environment-names.mjs";
import { caseLaunch } from "../../scripts/isolated-launch.mjs";

/**
 * compare-codex-paths.mjs's launch for one run folder `state` inside `root`
 * (scripts/isolated-launch.mjs): a home, application data, temp, git and XDG
 * folders in `<state>/launch`, CODEX_HOME = `home`, no inherited credential
 * (by name, shape or selector), OPENAI_*, CODEX_* setting or enclosing
 * session's AI_AGENT and TRACEPARENT, and, as this runner always dropped them,
 * no inherited HKN_* name. The runner adds its own settings to each start.
 *
 * @param {string} root
 * @param {string} state
 * @param {string} home
 */
export function compareLaunch(root, state, home) {
  return caseLaunch({ scratch: root, caseRoot: join(state, "launch"), set: { CODEX_HOME: home }, drop: [/^HKN_/i] });
}

/**
 * control-codex-execution.mjs's launch in its run folder `root`: as
 * {@link compareLaunch}, with its folders in `<root>/launch`, and HKN_* names
 * kept, as they always have been there.
 *
 * @param {string} root
 * @param {string} home
 */
export function controlLaunch(root, home) {
  return caseLaunch({ scratch: root, caseRoot: join(root, "launch"), set: { CODEX_HOME: home } });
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
