// The environments the Vitest capture probes under .capture/ hand a harness,
// kept here so a test can build them without running a probe
// (scripts/session-markers.test.mjs). Each removes an enclosing agent
// session's AI_AGENT and TRACEPARENT besides what the probe always removed;
// names are removed as the child reads them (environment-names.mjs).
import { deleteNames, SESSION_MARKERS, withoutNames } from "./environment-names.mjs";

/**
 * The Codex probes' (codex-code-mode, codex-hook-failure, codex-hook-matcher,
 * codex-worktree-hooks): `base` without credential-shaped names, ANTHROPIC*
 * and OPENAI* names, an inherited CODEX_HOME, AI_PAT, or the session markers.
 *
 * @param {Record<string, string | undefined>} base
 * @param {{ platform?: string }} [options]
 */
export function codexProbeEnvironment(base, { platform = process.platform } = {}) {
  return withoutNames(base, [/TOKEN|SECRET|PASSWORD|API_KEY|ANTHROPIC|OPENAI|CODEX_HOME|AI_PAT/i, ...SESSION_MARKERS], {
    platform,
  });
}

/** The model and cloud credentials the Claude Code probes remove. */
const CLAUDE_PROBE_CREDENTIALS = Object.freeze([
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "AZURE_OPENAI_API_KEY",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDE_CODE_USE_VERTEX",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "OPENAI_API_KEY",
  "OPENROUTER_API_KEY",
]);

/**
 * The remote Claude Code probes' (agent-plugin-mcp-placeholders'
 * package-remote, claude-project-mcp-environment's probe): `base` without
 * their model and cloud credentials or the session markers. Claude Code's Git
 * Bash locator stays.
 *
 * @param {Record<string, string | undefined>} base
 * @param {{ platform?: string }} [options]
 */
export function claudeProbeEnvironment(base, { platform = process.platform } = {}) {
  return withoutNames(base, [...CLAUDE_PROBE_CREDENTIALS, ...SESSION_MARKERS], { platform });
}

/**
 * claude-project-mcp-environment's stdio probe: `base` with `settings` over
 * it, then without the variables the probe's cases must not find set, or the
 * session markers. The Git Bash locator stays.
 *
 * @param {Record<string, string | undefined>} base
 * @param {Record<string, string>} settings
 * @param {{ platform?: string }} [options]
 */
export function claudeStdioEnvironment(base, settings, { platform = process.platform } = {}) {
  return deleteNames(
    { ...base, ...settings },
    ["HOOKNOSTIC_CAPTURE_UNSET", "CLAUDE_PROJECT_DIR", "PLUGIN_ROOT", "PLUGIN_DATA", ...SESSION_MARKERS],
    { platform },
  );
}
