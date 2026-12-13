// The environment base run.mts hands Codex, kept apart from the probe, which
// starts Codex as soon as it is imported, so a test can build it
// (scripts/session-markers.test.mjs).
import { SESSION_MARKERS, withoutNames } from "../../../scripts/environment-names.mjs";

/**
 * `base` (this process's environment) without model and cloud credentials,
 * every spelling on Windows, where a child reads `Openai_Api_Key` as
 * OPENAI_API_KEY, and without an enclosing agent session's AI_AGENT and
 * TRACEPARENT. The probe sets its homes over it.
 *
 * @param {Record<string, string | undefined>} base
 * @param {{ platform?: string }} [options]
 */
export function clientProbeEnvironment(base, { platform = process.platform } = {}) {
  return withoutNames(
    base,
    [
      "OPENAI_API_KEY",
      "OPENROUTER_API_KEY",
      "AZURE_OPENAI_API_KEY",
      "AWS_ACCESS_KEY_ID",
      "AWS_SECRET_ACCESS_KEY",
      "AWS_SESSION_TOKEN",
      "GOOGLE_APPLICATION_CREDENTIALS",
      ...SESSION_MARKERS,
    ],
    { platform },
  );
}
