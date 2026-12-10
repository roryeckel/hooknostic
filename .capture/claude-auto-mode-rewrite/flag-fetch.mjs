// What probe.mjs checks and records about feature-flag fetching and server
// review. Pure helpers: nothing here starts a process.

/**
 * Variables that turn Claude Code's feature-flag fetching off. The env-vars
 * reference ("Features that need feature-flag fetching", fetched 2026-12-09)
 * names CLAUDE_CODE_DISABLE_FEATURE_FLAGS, DISABLE_TELEMETRY, DO_NOT_TRACK and
 * CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, and keeps DISABLE_GROWTHBOOK as
 * the older name. Any non-empty value counts: the reference reads some of
 * them as set-or-unset, so an off-looking value can still turn fetching off.
 */
export const FLAG_FETCH_OFF = [
  "CLAUDE_CODE_DISABLE_FEATURE_FLAGS",
  "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
  "DISABLE_GROWTHBOOK",
  "DISABLE_TELEMETRY",
  "DO_NOT_TRACK",
];

/**
 * Names (as spelled in `env`) of set variables that turn fetching off, matched
 * as a child on `platform` reads them: in any case on Windows, exactly on
 * POSIX, where `do_not_track` is a different variable from `DO_NOT_TRACK`.
 */
export function flagFetchOffVariables(env, { platform = process.platform } = {}) {
  const fold = platform === "win32" ? (name) => name.toUpperCase() : (name) => name;
  return Object.entries(env)
    .filter(([name, value]) => FLAG_FETCH_OFF.includes(fold(name)) && value !== undefined && value !== "")
    .map(([name]) => name)
    .sort();
}

/** The value of a `/status` row, from a screen dump, or null when the row is not on screen. */
export function statusRow(screen, label) {
  const line = screen
    .split("\n")
    .map((text) => text.trim())
    .find((text) => text.startsWith(label));
  return line === undefined ? null : line.slice(label.length).replace(/^:?\s*/, "");
}

/** The model names of the `/cost` screen's per-model lines ("<model>:  1.8k input, ..."). */
export function costModels(screen) {
  return screen
    .split("\n")
    .map((text) => /^\s*([a-z][\w.-]*):\s+[\d.]+k? input/.exec(text)?.[1])
    .filter((model) => model !== undefined);
}

/**
 * Whether fetching was enabled, which is a property of the session's
 * environment, and indirect evidence of a fetch: whether the flag cache in the
 * session's config (`<CLAUDE_CONFIG_DIR>/.claude.json`, cachedFeatureFlagsAt)
 * was written inside the session's window. The config dir is the run's own
 * scratch folder, seeded without a cache, which no other Claude Code process
 * uses. Still recorded as indirect evidence only, never as a confirmed fetch:
 * what Claude Code writes there, and when, is read off the file, not observed.
 */
export function featureFlagRecord({ env, before, after, startedAt, endedAt }) {
  const offVariables = flagFetchOffVariables(env);
  const at = (json) => (typeof json?.cachedFeatureFlagsAt === "number" ? json.cachedFeatureFlagsAt : null);
  const cacheBefore = at(before);
  const cacheAfter = at(after);
  return {
    fetching: offVariables.length === 0 ? "enabled" : "disabled",
    offVariables,
    indirectFetchEvidence: {
      sessionConfigFlagCacheWrittenInWindow: cacheAfter !== null && cacheAfter !== cacheBefore && cacheAfter >= startedAt && cacheAfter <= endedAt,
      sessionConfigFlagCacheBefore: cacheBefore !== null,
    },
  };
}
