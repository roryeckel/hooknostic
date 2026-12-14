// The launch probe.mjs and startup.mjs start Codex and git in, kept apart
// from them, since each starts Codex as soon as it is imported, so a test can
// build it (scripts/codex-runner-launches.test.mjs).
import { join } from "node:path";

import { caseLaunch } from "../../scripts/isolated-launch.mjs";

/**
 * A probe's launch in its scratch folder (scripts/isolated-launch.mjs): a
 * home, application data, temp, git and XDG folders in `<scratch>/launch`,
 * CODEX_HOME = `home`, and no inherited credential (by name, shape or
 * selector), CODEX_HOME, or enclosing agent session's AI_AGENT and
 * TRACEPARENT. As these probes always did, any inherited name that merely
 * contains ANTHROPIC, OPENAI or CODEX_HOME, in any case, goes too
 * (MCP_PROBE_DROP), not only the shared launch's prefixes. Each start takes
 * its environment from it with launchedEnvironment, and each probe sets its
 * synthetic values there.
 *
 * @param {string} scratch
 * @param {string} home
 */
export function projectProbeLaunch(scratch, home) {
  return caseLaunch({ scratch, caseRoot: join(scratch, "launch"), set: { CODEX_HOME: home }, drop: [MCP_PROBE_DROP] });
}

/** The probes' own older filter, kept beside the shared one: any name containing these, in any case. */
export const MCP_PROBE_DROP = /ANTHROPIC|OPENAI|CODEX_HOME/i;
