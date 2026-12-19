// What the exec-form drive hands Claude Code over its launch
// (.capture/claude-launch.mjs). Kept apart from the drive, which runs a
// harness as soon as it is imported, so a test can pin it
// (scripts/claude-runner-launches.test.mjs).
import { loopbackSettings } from "../claude-launch.mjs";

/** The placeholder key the drive's isolated config approves. */
export const EXEC_FORM_KEY = "hkn-exec-form";

/**
 * The session's settings over its launch: the loopback model, the approved
 * placeholder key, and no background traffic.
 *
 * @param {string} baseUrl
 */
export function execFormSettings(baseUrl) {
  return loopbackSettings(baseUrl, EXEC_FORM_KEY);
}
