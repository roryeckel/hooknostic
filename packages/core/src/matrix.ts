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

/**
 * Whether a target range admits any prerelease build, by node-semver's own
 * parse of its comparators, so every SemVer spelling counts (`2.1.347--alpha`,
 * `2.1.347-0`). The `<X.Y.Z-0` bound node-semver writes for `<X` admits none of
 * its own and does not count. Unparsable input counts. Used only for the model
 * fields (ADR-0049): such a target leaves them unrated. Target coverage keeps
 * {@link hasExplicitPrerelease}.
 */
function admitsPrerelease(range: string): boolean {
  let parsed: semver.Range;
  try {
    parsed = new semver.Range(range);
  } catch {
    return true;
  }
  return parsed.set.some((set) =>
    set.some(
      (comparator) =>
        comparator.value !== "" &&
        comparator.semver.prerelease.length > 0 &&
        !(
          comparator.operator === "<" &&
          comparator.semver.prerelease.length === 1 &&
          comparator.semver.prerelease[0] === 0
        ),
    ),
  );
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
  const prerelease = admitsPrerelease(requestedRange);
  const scoped = used.map((profile) => scopedFields(profile, requestedRange, prerelease));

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
 * `profile`'s field ratings for `requestedRange` (ADR-0049). Every field but
 * the model's is returned as the profile states it. The model's are kept only
 * where they are proved to hold:
 *
 * - a target range admitting any prerelease build leaves them all unrated,
 *   since node-semver's per-comparator prerelease rules are not proved here;
 * - a rating with its own range stays only when every build of the target in
 *   THIS profile is proved to lie in that range (see {@link withinScope}).
 *   Each intersecting profile is judged on its own builds, so another profile,
 *   even an overlapping one, never vouches for this one's.
 *
 * Left out reads as never produced, and resolves the field to the least capable.
 */
function scopedFields(profile: CapabilityProfile, requestedRange: string, prerelease: boolean): FieldMatrix {
  const fields = profile.fields ?? {};
  const entries = Object.entries(fields) as [EventFieldId, NonNullable<FieldMatrix[EventFieldId]>][];
  if (entries.every(([id, entry]) => !isModelField(id) && entry.range === undefined)) return fields;
  const result: FieldMatrix = {};
  for (const [id, entry] of entries) {
    if (isModelField(id) && prerelease) continue;
    if (entry.range === undefined || withinScope(requestedRange, profile.range, entry.range)) result[id] = entry;
  }
  return result;
}

/**
 * Whether every build of (requested ∩ profile) lies in `scope`, for a target
 * range that admits no prerelease, so over stable versions only. Each
 * conjunction of a request arm with a profile arm becomes an interval, dropped
 * when it holds no stable version; the scope's arms are merged wherever no
 * stable version lies between them; and each nonempty interval must lie inside
 * one merged arm. Anything it cannot compute is answered false: the field is
 * then unrated, never wrongly rated.
 */
function withinScope(requestedRange: string, profileRange: string, scope: string): boolean {
  try {
    const arms = (range: string) => new semver.Range(range).set;
    const covering = mergeIntervals(arms(scope).flatMap((arm) => stableInterval(intervalOf(arm)) ?? []));
    for (const requested of arms(requestedRange)) {
      for (const profile of arms(profileRange)) {
        const both = stableInterval(intervalOf([...requested, ...profile]));
        if (both === undefined) continue; // no stable build of the request in this arm of the profile
        if (!covering.some((arm) => intervalContains(arm, both))) return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

/** A bound of the SemVer order; `null` is unbounded. */
type Bound = { version: semver.SemVer; inclusive: boolean } | null;
/** An interval of stable versions, its lower bound an inclusive stable version. */
interface Interval {
  lower: semver.SemVer;
  upper: Bound;
}

/** The bounds one comparator conjunction sets. */
function intervalOf(set: readonly semver.Comparator[]): { lower: Bound; upper: Bound } {
  let lower: Bound = null;
  let upper: Bound = null;
  for (const comparator of set) {
    if (comparator.value === "") continue; // matches anything
    const bound = (inclusive: boolean) => ({ version: comparator.semver, inclusive });
    const op = comparator.operator;
    if (op === ">" || op === ">=" || op === "" || op === "=") {
      const candidate = bound(op !== ">");
      const order = lower === null ? 1 : semver.compare(candidate.version, lower.version);
      if (lower === null || order > 0 || (order === 0 && !candidate.inclusive)) lower = candidate;
    }
    if (op === "<" || op === "<=" || op === "" || op === "=") {
      const candidate = bound(op !== "<");
      const order = upper === null ? -1 : semver.compare(candidate.version, upper.version);
      if (upper === null || order < 0 || (order === 0 && !candidate.inclusive)) upper = candidate;
    }
  }
  return { lower, upper };
}

const release = (version: semver.SemVer) => new semver.SemVer(`${version.major}.${version.minor}.${version.patch}`);
const nextPatch = (version: semver.SemVer) =>
  new semver.SemVer(`${version.major}.${version.minor}.${version.patch + 1}`);

/** The stable versions between the bounds, as an interval; undefined when there are none. */
function stableInterval(bounds: { lower: Bound; upper: Bound }): Interval | undefined {
  const from = bounds.lower;
  // A prerelease bound's least stable version above it is its release.
  const lower =
    from === null
      ? new semver.SemVer("0.0.0")
      : from.version.prerelease.length > 0
        ? release(from.version)
        : from.inclusive
          ? from.version
          : nextPatch(from.version);
  let upper = bounds.upper;
  // A stable version is below X.Y.Z-pre exactly when it is below X.Y.Z.
  if (upper !== null && upper.version.prerelease.length > 0)
    upper = { version: release(upper.version), inclusive: false };
  if (upper !== null) {
    const order = semver.compare(lower, upper.version);
    if (order > 0 || (order === 0 && !upper.inclusive)) return undefined;
  }
  return { lower, upper };
}

/** Whether the stable versions below `upper` reach up to `version` with none missing. */
function reaches(upper: Bound, version: semver.SemVer): boolean {
  if (upper === null) return true;
  return semver.compare(version, upper.inclusive ? nextPatch(upper.version) : upper.version) <= 0;
}

function higherUpper(a: Bound, b: Bound): Bound {
  if (a === null || b === null) return null;
  const order = semver.compare(a.version, b.version);
  if (order !== 0) return order > 0 ? a : b;
  return a.inclusive ? a : b;
}

/** Arms merged wherever no stable version lies between them. */
function mergeIntervals(intervals: readonly Interval[]): Interval[] {
  const sorted = [...intervals].sort((a, b) => semver.compare(a.lower, b.lower));
  const merged: Interval[] = [];
  for (const interval of sorted) {
    const last = merged.at(-1);
    if (last !== undefined && reaches(last.upper, interval.lower)) {
      merged[merged.length - 1] = { lower: last.lower, upper: higherUpper(last.upper, interval.upper) };
    } else {
      merged.push(interval);
    }
  }
  return merged;
}

/** Whether every stable version of `inner` lies in `outer`. */
function intervalContains(outer: Interval, inner: Interval): boolean {
  if (semver.compare(outer.lower, inner.lower) > 0) return false;
  if (outer.upper === null) return true;
  if (inner.upper === null) return false;
  const order = semver.compare(inner.upper.version, outer.upper.version);
  if (inner.upper.inclusive) return outer.upper.inclusive ? order <= 0 : order < 0;
  // Below inner's bound, exclusive: within outer's, or just above an inclusive one.
  if (order <= 0) return true;
  return outer.upper.inclusive && semver.compare(inner.upper.version, nextPatch(outer.upper.version)) === 0;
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
