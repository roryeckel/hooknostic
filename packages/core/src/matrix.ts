import semver from "semver";

import type { CapabilityId, EventFieldId } from "@hooknostic/sdk";
import { ALL_CAPABILITY_IDS, ALL_EVENT_FIELD_IDS, isModelField, leastCapable } from "@hooknostic/sdk";

import type { CapabilityEntry, CapabilityProfile, CapabilityResolutionResult, FieldMatrix } from "./adapter.js";
import type { Diagnostic } from "./diagnostics.js";
import {
  admitsPrerelease,
  covers,
  coversWithin,
  isAbove,
  profileSpans,
  reaches,
  readingOf,
  targetSpans,
} from "./version-spans.js";

/**
 * Whether the profile ranges cover every build of the requested range, read
 * as capability resolution reads it (ADR-0043, amendment of 2026-12-15): a
 * range that names no prerelease over stable builds only, so `<2.0.0-0` and
 * `<2` cover alike, and one that names a prerelease over every build in its
 * bounds. Throws on an invalid range.
 */
export function isRangeFullyCovered(requestedRange: string, profileRanges: readonly string[]): boolean {
  const reading = readingOf(requestedRange);
  return covers(targetSpans(requestedRange, reading), profileSpans(profileRanges, reading).flat());
}

/**
 * The profiles a requested range reaches, in declaration order: each that
 * holds one of its builds, read as {@link isRangeFullyCovered} reads them. A
 * range that names no prerelease reaches a profile only through a stable build
 * both hold, so `>=1.2.0 <1.2.1` reaches what `1.2.0` reaches. A prerelease of
 * the stable build a profile starts at reaches the profile that ends there
 * instead. Throws on an invalid range.
 */
export function profilesForRange<Profile extends { readonly range: string }>(
  profiles: readonly Profile[],
  requestedRange: string,
): Profile[] {
  const reading = readingOf(requestedRange);
  const target = targetSpans(requestedRange, reading);
  const spans = profileSpans(
    profiles.map((profile) => profile.range),
    reading,
  );
  return profiles.filter((_, index) => reaches(target, spans[index]!));
}

/**
 * Where one harness build stands against version ranges, as capability
 * resolution would judge a target of exactly that build (ADR-0043, amendment
 * of 2026-12-15): `within` when they cover it, `above` when it is newer than
 * every build they admit, `outside` otherwise. A prerelease build is judged
 * as it is, never as its release: a prerelease of the build where a profile's
 * evidence starts lies within the profile that ends there, if any. Undefined
 * for a build that is not a SemVer version.
 */
export function placeBuild(build: string, ranges: readonly string[]): "within" | "above" | "outside" | undefined {
  const parsed = semver.parse(build);
  if (parsed === null) return undefined;
  const target = parsed.version;
  const reading = readingOf(target);
  const spans = targetSpans(target, reading);
  const profiles = profileSpans(ranges, reading).flat();
  if (covers(spans, profiles)) return "within";
  return isAbove(spans, profiles) ? "above" : "outside";
}

/**
 * Whether an exact harness version falls inside a validated range. Exported so
 * the contract suite (and third-party adapters) can pin metadata like
 * `referenceVersion` against `recommendedRange` without a second semver dep.
 * `includePrerelease` so a prerelease build of an in-range version still
 * counts -- validation evidence is about the build actually run.
 */
export function rangeCoversVersion(range: string, version: string): boolean {
  return semver.satisfies(version, range, { includePrerelease: true });
}

export interface CapabilityResolutionOptions {
  /**
   * What the adapter adds to the remediation of an HN203 for a requested
   * range its capability data does not fully cover: why the data starts or
   * ends where it does, and what a user changes. Called with the requested
   * range; its text is appended after the generic remediation. An adapter that
   * sets nothing, or returns nothing for a range, keeps that text unchanged.
   */
  rangeRemediation?: (requestedRange: string) => string | undefined;
}

/**
 * Resolve an adapter's versioned capability profiles against a requested
 * version range, read as {@link isRangeFullyCovered} reads it.
 *
 * - No profile the range reaches ({@link profilesForRange}) → HN203 (target
 *   version outside adapter data).
 * - Multiple profiles reached → the least-capable guaranteed intersection per
 *   capability. Never assume the newest profile for a broad range.
 */
export function resolveCapabilityMatrix(
  adapterId: string,
  profiles: readonly CapabilityProfile[],
  requestedRange: string,
  options: CapabilityResolutionOptions = {},
): CapabilityResolutionResult {
  const diagnostics: Diagnostic[] = [];
  const withRangeRemediation = (generic: string) => {
    const extra = options.rangeRemediation?.(requestedRange);
    return extra === undefined ? generic : `${generic} ${extra}`;
  };

  if (!semver.validRange(requestedRange)) {
    diagnostics.push({
      code: "HN203",
      severity: "error",
      target: adapterId,
      message: `"${requestedRange}" is not a valid semver range.`,
      // The adapter's own ranges, never a fixed example: no one range resolves
      // on every adapter, and a harness's range fails HN203 on the others.
      remediation:
        profiles.length === 0
          ? "the adapter has no validated capability data for any range."
          : `set the target's version field to a valid semver range that the adapter's validated capability data covers: ${profiles.map((profile) => JSON.stringify(profile.range)).join(", ")}, or any range they cover together.`,
    });
    return { profilesUsed: [], diagnostics };
  }

  // One reading of the range and of every profile, so that a prerelease of
  // the build one profile starts at is placed in the profile that ends there.
  const reading = readingOf(requestedRange);
  const target = targetSpans(requestedRange, reading);
  const spans = profileSpans(
    profiles.map((profile) => profile.range),
    reading,
  );
  const reached = profiles.flatMap((profile, index) =>
    reaches(target, spans[index]!) ? [{ profile, spans: spans[index]! }] : [],
  );
  const used = reached.map((entry) => entry.profile);
  if (used.length === 0) {
    diagnostics.push({
      code: "HN203",
      severity: "error",
      target: adapterId,
      message: `requested version range "${requestedRange}" is outside the adapter's validated capability data (${profiles.map((p) => p.range).join(", ") || "none"}).`,
      remediation: withRangeRemediation(
        "narrow the target's version range to a validated range, or update the adapter's capability profiles.",
      ),
    });
    return { profilesUsed: [], diagnostics };
  }

  if (
    !covers(
      target,
      reached.flatMap((entry) => entry.spans),
    )
  ) {
    diagnostics.push({
      code: "HN203",
      severity: "error",
      target: adapterId,
      message: `requested version range "${requestedRange}" is not fully covered by the adapter's validated capability data (${profiles.map((p) => p.range).join(", ") || "none"}).`,
      remediation: withRangeRemediation(
        "add explicit lower and upper bounds that stay within validated profiles, or update the adapter's capability data.",
      ),
    });
    return { profilesUsed: [...used], diagnostics };
  }

  // Each profile's fields as this range sees them: a rating scoped to part of
  // its profile counts only where the range stays within that part (ADR-0049).
  const scoped = used.map((profile) => profileFieldsFor(profile, requestedRange));

  if (used.length === 1) {
    return { matrix: used[0]!.matrix, fields: scoped[0]!, profilesUsed: [...used], diagnostics };
  }

  return {
    matrix: leastCapableMatrix(
      ALL_CAPABILITY_IDS,
      used.map((profile) => profile.matrix),
    ),
    fields: withSharedSources(leastCapableMatrix(ALL_EVENT_FIELD_IDS, scoped) as FieldMatrix, scoped),
    profilesUsed: [...used],
    diagnostics,
  };
}

/**
 * `profile`'s field ratings for `requestedRange` (ADR-0049), as resolution
 * gives them for the builds of the range in this profile. Every field but the
 * model's is returned as the profile states it. The model's are kept only
 * where they are proved to hold:
 *
 * - a target range admitting any prerelease build leaves them all unrated,
 *   since no model rating rests on a prerelease's payload;
 * - a rating with its own range stays only when every build of the target in
 *   THIS profile is proved to lie in that range (see {@link withinScope}).
 *   Each intersecting profile is judged on its own builds, so another profile,
 *   even an overlapping one, never vouches for this one's.
 *
 * Left out reads as never produced, and resolves the field to the least
 * capable. `inspect` prints it per profile, so a profile never shows a rating
 * the range's builds in it do not get.
 */
export function profileFieldsFor(profile: CapabilityProfile, requestedRange: string): FieldMatrix {
  const fields = profile.fields ?? {};
  const entries = Object.entries(fields) as [EventFieldId, NonNullable<FieldMatrix[EventFieldId]>][];
  if (entries.every(([id, entry]) => !isModelField(id) && entry.range === undefined)) return fields;
  const prerelease = admitsPrerelease(requestedRange);
  const result: FieldMatrix = {};
  for (const [id, entry] of entries) {
    if (isModelField(id) && prerelease) continue;
    if (entry.range === undefined || withinScope(requestedRange, profile.range, entry.range)) result[id] = entry;
  }
  return result;
}

/**
 * Whether every build of (requested ∩ profile) lies in `scope`, for a target
 * range that admits no prerelease, so over stable versions only: each
 * nonempty conjunction of a request arm with a profile arm must lie inside the
 * scope's arms, joined wherever no stable version lies between them. Anything
 * it cannot compute is answered false: the field is then unrated, never
 * wrongly rated.
 */
function withinScope(requestedRange: string, profileRange: string, scope: string): boolean {
  try {
    return coversWithin(
      targetSpans(requestedRange, "stable"),
      targetSpans(profileRange, "stable"),
      targetSpans(scope, "stable"),
    );
  } catch {
    return false;
  }
}

/** Whether two semver ranges share a build, prereleases included. */
export function rangesIntersect(a: string, b: string): boolean {
  return semver.intersects(a, b, { includePrerelease: true });
}

/**
 * A field's native sources over several profiles (ADR-0049): only those every
 * profile declares, since a shim built for the range must fill the field on
 * every build in it. A field no profile names sources for keeps none. One whose
 * profiles share no source is never filled on the range, so it is left out:
 * absent, as unsupported, for `check` and `hooknostic dispatch` as for the shim.
 */
function withSharedSources(fields: FieldMatrix, matrices: readonly FieldMatrix[]): FieldMatrix {
  const result: FieldMatrix = {};
  for (const [id, entry] of Object.entries(fields) as [EventFieldId, NonNullable<FieldMatrix[EventFieldId]>][]) {
    const declared = matrices.map((matrix) => matrix[id]?.sources);
    if (declared.every((sources) => sources === undefined)) {
      result[id] = entry;
      continue;
    }
    const shared = (declared[0] ?? []).filter((source) =>
      declared.every((sources) => sources?.includes(source) === true),
    );
    if (shared.length > 0) result[id] = { ...entry, sources: shared };
  }
  return result;
}

/**
 * The native sources of each model field a resolved matrix rates (ADR-0049),
 * keyed by field id: what an adapter hands its shim at build time, and its
 * decoder in `hooknostic dispatch` and tests. An unrated field is left out.
 */
export function modelSourcesOf(fields: FieldMatrix | undefined): Record<string, readonly string[]> {
  const sources: Record<string, readonly string[]> = {};
  for (const [id, entry] of Object.entries(fields ?? {}) as [string, NonNullable<FieldMatrix[EventFieldId]>][]) {
    if (entry.level === "unsupported" || entry.sources === undefined || !isModelField(id)) continue;
    if (entry.sources.length > 0) sources[id] = entry.sources;
  }
  return sources;
}

/**
 * Least-capable guaranteed intersection: an id's level is the lowest level
 * across all intersecting profiles; missing entries are unsupported. Shared by
 * capabilities and event fields, which resolve by the same rule (ADR-0027).
 *
 * A profile's own `unsupported` entry stays in the result, as it does when one
 * profile resolves alone, so the reason it states reaches `inspect` for a range
 * spanning several profiles too. An id no intersecting profile states as
 * unsupported is left out.
 */
function leastCapableMatrix<Id extends CapabilityId | EventFieldId>(
  ids: readonly Id[],
  matrices: readonly Partial<Record<Id, CapabilityEntry>>[],
): Partial<Record<Id, CapabilityEntry>> {
  const matrix: Partial<Record<Id, CapabilityEntry>> = {};
  for (const id of ids) {
    let entry: CapabilityEntry | undefined;
    let stated = false;
    for (const profileMatrix of matrices) {
      const own = profileMatrix[id];
      const candidate = own ?? { level: "unsupported" as const };
      if (entry === undefined) {
        entry = candidate;
        stated = own !== undefined;
        continue;
      }
      if (leastCapable(entry.level, candidate.level) !== candidate.level) continue;
      // Between two unsupported entries, keep the one that says why, and a
      // profile's own entry over an absent one.
      if (
        entry.level === "unsupported" &&
        candidate.level === "unsupported" &&
        candidate.rationale === undefined &&
        (entry.rationale !== undefined || own === undefined)
      ) {
        continue;
      }
      entry = candidate;
      stated = own !== undefined;
    }
    if (entry && (entry.level !== "unsupported" || stated)) {
      matrix[id] = entry;
    }
  }
  return matrix;
}
