// The launch and environment of each Copilot process the interrupt probe
// (copilot-pty.mjs) starts, importable on their own so a test can check them
// without starting the probe (scripts/copilot-runner-launches.test.mjs).
import { join } from "node:path";

import { copilotEnvironment, copilotLaunch } from "../copilot/isolation.mjs";

/**
 * The probe's own inherited families, in any case, on top of the shared
 * Copilot launch: every CODEX_*, COPILOT_*, GH_* and GITHUB_* name, not only
 * the ones the shared launch already removes. So GITHUB_WORKSPACE and every
 * other GITHUB_* name a GitHub-hosted shell holds never reach the probe's
 * Copilot, as its own base never let them.
 */
export const INTERRUPT_DROP = Object.freeze([/^(?:CODEX_|COPILOT_|GH_|GITHUB_)/i]);

/** The case's own settings: BYOK against the loopback model. */
export function interruptSettings(baseUrl) {
  return {
    COPILOT_PROVIDER_BASE_URL: `${baseUrl}/v1`,
    COPILOT_PROVIDER_TYPE: "openai",
    COPILOT_PROVIDER_WIRE_API: "completions",
    COPILOT_PROVIDER_API_KEY: "hooknostic-playback",
    COPILOT_MODEL: "hooknostic-playback",
    COPILOT_PROVIDER_MODEL_ID: "gpt-5.4",
    COPILOT_PROVIDER_WIRE_MODEL: "hooknostic-playback",
    COPILOT_PROVIDER_MAX_PROMPT_TOKENS: "128000",
    COPILOT_PROVIDER_MAX_OUTPUT_TOKENS: "8192",
  };
}

/**
 * A case's Copilot launch of its run folder `scratch.root` (isolation.mjs):
 * COPILOT_HOME `scratch.home`, the probe's record folder HKN_CAPTURE_DIR
 * `scratch.captureDir` one of the launch's own locations (checked where it
 * resolves at each start), the launch's folders in `<root>/tmp`, and
 * {@link INTERRUPT_DROP}.
 *
 * @param {{ root: string, home: string, captureDir: string }} scratch
 */
export function interruptLaunch(scratch) {
  return copilotLaunch(scratch.root, {
    home: scratch.home,
    caseRoot: join(scratch.root, "tmp"),
    set: { HKN_CAPTURE_DIR: scratch.captureDir },
    drop: [...INTERRUPT_DROP],
  });
}

/**
 * The environment of one start of the case's Copilot, in its project: the
 * case's launch (`scratch.launch`, {@link interruptLaunch}) with the loopback
 * settings over it, checked for the project as it starts. A `--scratch`
 * project lies outside the run folder; prepare() names it as the work root.
 *
 * @param {{ launch: ReturnType<typeof copilotLaunch>, project: string, workRoot?: string }} scratch
 * @param {string} baseUrl
 */
export function copilotInterruptEnvironment(scratch, baseUrl) {
  return copilotEnvironment(scratch.launch, scratch.project, { extra: interruptSettings(baseUrl), workRoot: scratch.workRoot });
}
