// The environment of each Copilot process the interrupt probe
// (copilot-pty.mjs) starts, importable on its own so a test can check it
// without starting the probe.
import { register } from "node:module";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { deleteClaudeNames } from "../../scripts/environment-names.mjs";

const REPO = resolve(fileURLToPath(new URL("../..", import.meta.url)));
register(new URL("../../scripts/ts-resolve-hook.mjs", import.meta.url).href);
const { withoutCredentials } = await import(pathToFileURL(join(REPO, "scripts/drive-capture-session.mjs")).href);
const { copilotCaptureEnv } = await import(pathToFileURL(join(REPO, ".capture/copilot/isolation.mjs")).href);

/** The case's own settings: BYOK against the loopback model, and the probe's capture folder. */
export function interruptSettings(scratch, baseUrl) {
  return {
    COPILOT_HOME: scratch.home,
    COPILOT_PROVIDER_BASE_URL: `${baseUrl}/v1`,
    COPILOT_PROVIDER_TYPE: "openai",
    COPILOT_PROVIDER_WIRE_API: "completions",
    COPILOT_PROVIDER_API_KEY: "hooknostic-playback",
    COPILOT_MODEL: "hooknostic-playback",
    COPILOT_PROVIDER_MODEL_ID: "gpt-5.4",
    COPILOT_PROVIDER_WIRE_MODEL: "hooknostic-playback",
    COPILOT_PROVIDER_MAX_PROMPT_TOKENS: "128000",
    COPILOT_PROVIDER_MAX_OUTPUT_TOKENS: "8192",
    HKN_CAPTURE_DIR: scratch.captureDir,
  };
}

/**
 * No credentials, no GitHub token, and no enclosing agent session's
 * variables, in every spelling a Windows child reads; then, through
 * copilotCaptureEnv (isolation.mjs), the case's own settings as `extra`, set
 * after its credential filter (a provider key and token limits are
 * credential-shaped names, and a base loses them), a scratch account
 * home in the case's root, no inherited XDG_* directory, and a check that no
 * home or state location leaves the root.
 *
 * @param {{ root: string, home: string, captureDir: string }} scratch
 * @param {string} baseUrl
 */
export function copilotInterruptEnvironment(scratch, baseUrl) {
  const env = deleteClaudeNames(withoutCredentials(), [/^CODEX_/, /^COPILOT_/, /^GH_/, /^GITHUB_/, "AI_AGENT"]);
  return copilotCaptureEnv({
    scratch: scratch.root,
    home: scratch.home,
    base: env,
    extra: interruptSettings(scratch, baseUrl),
  });
}
