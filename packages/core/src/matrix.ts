import semver from "semver";

import type { CapabilityId, EventFieldId } from "@hooknostic/sdk";
import { ALL_CAPABILITY_IDS, ALL_EVENT_FIELD_IDS, isModelField, leastCapable } from "@hooknostic/sdk";

import type { CapabilityEntry, CapabilityProfile, CapabilityResolutionResult, FieldMatrix } from "./adapter.js";
import type { Diagnostic } from "./diagnostics.js";

interface StableInterval {
  lower?: semver.SemVer;
  lowerInclusive: boolean;
  upper?: semver.SemVer;
  upperInclusive: boolean;
}

function withoutSentinelPrerelease(version: semver.SemVer): semver.SemVer {
  if (version.prerelease.length === 1 && version.prerelease[0] === 0) {
    return new semver.SemVer(`${version.major}.${version.minor}.${version.patch}`);
  }
  return version;
}

function strongerLower(
  current: Pick<StableInterval, "lower" | "lowerInclusive">,
  candidate: semver.SemVer,
  inclusive: boolean,
): Pick<StableInterval, "lower" | "lowerInclusive"> {
  if (!current.lower) return { lower: candidate, lowerInclusive: inclusive };
  const compared = candidate.compare(current.lower);
  if (compared > 0) return { lower: candidate, lowerInclusive: inclusive };
  if (compared < 0) return current;
  return { lower: current.lower, lowerInclusive: current.lowerInclusive && inclusive };
}

function strongerUpper(
  current: Pick<StableInterval, "upper" | "upperInclusive">,
  candidate: semver.SemVer,
  inclusive: boolean,
): Pick<StableInterval, "upper" | "upperInclusive"> {
  if (!current.upper) return { upper: candidate, upperInclusive: inclusive };
  const compared = candidate.compare(current.upper);
  if (compared < 0) return { upper: candidate, upperInclusive: inclusive };
  if (compared > 0) return current;
  return { upper: current.upper, upperInclusive: current.upperInclusive && inclusive };
}

/** Convert node-semver comparator sets into intervals over stable versions. */
function stableIntervals(range: semver.Range): StableInterval[] {
  return range.set.map((comparators) => {
    let interval: StableInterval = { lowerInclusive: false, upperInclusive: false };
    for (const comparator of comparators) {
      if (comparator.value === "") continue;
      const operator = comparator.operator;
      const version = withoutSentinelPrerelease(comparator.semver);
      if (operator === ">" || operator === ">=") {
        interval = {
          ...interval,
          ...strongerLower(interval, version, operator === ">="),
        };
      } else if (operator === "<" || operator === "<=") {
        interval = {
          ...interval,
          ...strongerUpper(interval, version, operator === "<="),
        };
      } else {
        interval = {
          lower: version,
          lowerInclusive: true,
          upper: version,
          upperInclusive: true,
        };
      }
    }
    return interval;
  });
}

function compareLower(a: StableInterval, b: StableInterval): number {
  if (!a.lower) return b.lower ? -1 : 0;
  if (!b.lower) return 1;
  const compared = a.lower.compare(b.lower);
  if (compared !== 0) return compared;
  return Number(b.lowerInclusive) - Number(a.lowerInclusive);
}

function intervalsConnect(left: StableInterval, right: StableInterval): boolean {
  if (!left.upper || !right.lower) return true;
  const compared = left.upper.compare(right.lower);
  return compared > 0 || (compared === 0 && (left.upperInclusive || right.lowerInclusive));
}

function widerUpper(left: StableInterval, right: StableInterval): StableInterval {
  if (!left.upper || !right.upper) {
    const unbounded: StableInterval = {
      lowerInclusive: left.lowerInclusive,
      upperInclusive: false,
    };
    if (left.lower) unbounded.lower = left.lower;
    return unbounded;
  }
  const compared = left.upper.compare(right.upper);
  if (compared > 0) return left;
  if (compared < 0) {
    return { ...left, upper: right.upper, upperInclusive: right.upperInclusive };
  }
  return { ...left, upperInclusive: left.upperInclusive || right.upperInclusive };
}

function containsInterval(container: StableInterval, candidate: StableInterval): boolean {
  const lowerCovered =
    !container.lower ||
    (candidate.lower !== undefined &&
      (container.lower.compare(candidate.lower) < 0 ||
        (container.lower.compare(candidate.lower) === 0 && (container.lowerInclusive || !candidate.lowerInclusive))));
  const upperCovered =
    !container.upper ||
    (candidate.upper !== undefined &&
      (container.upper.compare(candidate.upper) > 0 ||
        (container.upper.compare(candidate.upper) === 0 && (container.upperInclusive || !candidate.upperInclusive))));
  return lowerCovered && upperCovered;
}

function hasExplicitPrerelease(range: string): boolean {
  return /\d+\.\d+\.\d+-[0-9A-Za-z]/.test(range);
}

export function isRangeFullyCovered(requestedRange: string, profileRanges: readonly string[]): boolean {
  const union = profileRanges.join(" || ");
  const options = hasExplicitPrerelease(requestedRange) ? { includePrerelease: true } : undefined;
  if (semver.subset(requestedRange, union, options)) return true;
  // node-semver treats the synthetic `-0` boundaries used for `<major/minor>`
  // ranges as prerelease gaps. Retry over stable-version intervals so adjacent
  // profiles such as `<1.5 || >=1.5` are recognized as continuous. Explicit
  // prerelease requests still require node-semver's exact subset proof above.
  if (hasExplicitPrerelease(requestedRange) || profileRanges.some(hasExplicitPrerelease)) {
    return false;
  }

  const coverage = profileRanges.flatMap((range) => stableIntervals(new semver.Range(range))).sort(compareLower);
  const merged: StableInterval[] = [];
  for (const interval of coverage) {
    const previous = merged.at(-1);
    if (!previous || !intervalsConnect(previous, interval)) {
      merged.push(interval);
    } else {
      merged[merged.length - 1] = widerUpper(previous, interval);
    }
  }
  return stableIntervals(new semver.Range(requestedRange)).every((requested) =>
    merged.some((validated) => containsInterval(validated, requested)),
  );
}

/**
 * Resolve an adapter's versioned capability profiles against a requested
 * version range.
 *
 * - No intersecting profile → HN203 (target version outside adapter data).
 * - Multiple intersecting profiles → the least-capable guaranteed
 *   intersection per capability. Never assume the newest profile for a broad
 *   range.
 */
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
      remediation: 'use a bounded semver range such as ">=2.1 <3" in the target\'s version field.',
    });
    return { profilesUsed: [], diagnostics };
  }

  const rangeOptions = hasExplicitPrerelease(requestedRange) ? { includePrerelease: true } : undefined;
  const used = profiles.filter((p) => semver.intersects(p.range, requestedRange, rangeOptions));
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
    !isRangeFullyCovered(
      requestedRange,
      used.map((profile) => profile.range),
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
  const scoped = used.map((profile) => scopedFields(profile, requestedRange, rangeOptions));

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
 * `profile`'s field ratings for `requestedRange`. A rating with its own range
 * stays only when every build of the requested range that falls in THIS
 * profile is proved to be within that range. Each intersecting profile is
 * judged on its own builds, so another profile covering the rest of the
 * request, even overlapping this one, never vouches for it. When that cannot
 * be proved (a range reaching other builds of the profile, or an explicit
 * prerelease range the resolver cannot prove included), this profile's entry
 * is left out, which reads as never produced and resolves the field to the
 * least capable; the profile's capabilities are untouched.
 */
function scopedFields(
  profile: CapabilityProfile,
  requestedRange: string,
  rangeOptions: { includePrerelease: boolean } | undefined,
): FieldMatrix {
  const fields = profile.fields ?? {};
  if (Object.values(fields).every((entry) => entry?.range === undefined)) return fields;
  const result: FieldMatrix = {};
  for (const [id, entry] of Object.entries(fields) as [EventFieldId, NonNullable<FieldMatrix[EventFieldId]>][]) {
    if (entry.range === undefined || withinScope(requestedRange, profile.range, entry.range, rangeOptions)) {
      result[id] = entry;
    }
  }
  return result;
}

/**
 * Whether (requested ∩ profile) ⊆ scope. The intersection is written out as
 * the pairwise conjunction of the two ranges' comparator sets, keeping only
 * the pairs that share a build: node-semver's subset does not treat an
 * unsatisfiable set beside a satisfiable one as contained, so such a pair (a
 * requested 0.175.0 against a profile's 0.177.4 half) must not reach it.
 */
function withinScope(
  requestedRange: string,
  profileRange: string,
  scope: string,
  rangeOptions: { includePrerelease: boolean } | undefined,
): boolean {
  const comparators = (set: readonly semver.Comparator[]) => set.map((c) => c.value).filter((value) => value !== "");
  const requested = new semver.Range(requestedRange, rangeOptions);
  const profile = new semver.Range(profileRange, rangeOptions);
  const pairs = requested.set.flatMap((a) =>
    profile.set
      .map((b) => [comparators(a).join(" ") || "*", comparators(b).join(" ") || "*"] as const)
      .filter(([a, b]) => semver.intersects(a, b, rangeOptions))
      .map(([a, b]) => `${a} ${b}`),
  );
  if (pairs.length === 0) return true; // no build of the request in this profile
  return semver.subset(pairs.join(" || "), scope, rangeOptions);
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
