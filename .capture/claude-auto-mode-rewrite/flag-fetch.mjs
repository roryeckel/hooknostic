// What probe.mjs --flags-on checks and records about feature-flag fetching and
// server review. Pure helpers, plus one process listing; nothing here starts
// Claude Code.
import { execFileSync } from "node:child_process";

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

/** Names (as spelled in `env`) of set variables that turn fetching off. Windows names match in any case. */
export function flagFetchOffVariables(env) {
  return Object.entries(env)
    .filter(([name, value]) => FLAG_FETCH_OFF.includes(name.toUpperCase()) && value !== undefined && value !== "")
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
 * Running Claude Code processes, by image name: the PATH launcher (claude,
 * claude.exe) and builds run from the version store (a bare version number).
 * Taken before the session starts and after it exits, so none is the probe's own.
 */
export function claudeProcessCount() {
  const names =
    process.platform === "win32"
      ? execFileSync("tasklist", ["/FO", "CSV", "/NH"], { encoding: "utf8" })
          .split(/\r?\n/)
          .map((line) => /^"([^"]*)"/.exec(line)?.[1])
      : execFileSync("ps", ["-A", "-o", "comm="], { encoding: "utf8" })
          .split("\n")
          .map((line) => line.trim().replace(/.*\//, ""));
  return names.filter((name) => name !== undefined && /^(?:claude(?:\.exe)?|\d+\.\d+\.\d+(?:\.exe)?)$/i.test(name)).length;
}

/**
 * Whether fetching was enabled, which is a property of the session's
 * environment, and indirect evidence of a fetch. The probe has no way to
 * confirm that the session itself fetched flags: ~/.claude.json's flag cache
 * is shared, and any Claude Code process on the machine can rewrite it,
 * including one that starts and ends between the two process counts. A cache
 * update inside the session's window is therefore recorded as indirect
 * evidence only, next to those counts, and never as a confirmed fetch.
 */
export function featureFlagRecord({ env, before, after, startedAt, endedAt, othersAtStart, othersAtEnd }) {
  const offVariables = flagFetchOffVariables(env);
  const at = (json) => (typeof json?.cachedFeatureFlagsAt === "number" ? json.cachedFeatureFlagsAt : null);
  const cacheBefore = at(before);
  const cacheAfter = at(after);
  return {
    fetching: offVariables.length === 0 ? "enabled" : "disabled",
    offVariables,
    indirectFetchEvidence: {
      sharedCacheUpdatedInSessionWindow: cacheAfter !== null && cacheAfter !== cacheBefore && cacheAfter >= startedAt && cacheAfter <= endedAt,
      otherClaudeProcesses: { atStart: othersAtStart, atEnd: othersAtEnd },
    },
  };
}
