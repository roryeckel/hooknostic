import semver from "semver";

/**
 * Version ranges read as sets of harness builds, for capability resolution
 * (ADR-0043, amendment of 2026-12-15). Every question resolution asks of a
 * range — which profiles a target reaches, whether they cover it, whether a
 * rating's scope holds, where one build stands — is answered here, by one
 * reading of both the target and the profiles:
 *
 * - A target range that names no prerelease is about stable builds only, and
 *   is read over them. The `<X.Y.Z-0` node-semver writes for `<X.Y` names
 *   none: `<2.0.0-0` and `<2` are the same target.
 * - A target range that names one admits every build within its bounds,
 *   prereleases included, and is read over all of them.
 * - A bound that names a stable build starts or ends at that build, however
 *   it is spelled: `>=1.4` starts at 1.4.0, never at a 1.4.0 prerelease.
 * - A profile's builds start at the stable build its lower bound names. A
 *   prerelease of that build comes before it, and is one of the builds of the
 *   profile that ends there, where one does; where none does, it is outside
 *   the data.
 *
 * Ranges are parsed with node-semver's default options, so its comparators
 * name the bounds as written; each comparator set is then read as one span of
 * the SemVer order.
 */

/** A half-open span `[lower, upper)` of the SemVer order; `upper` null is unbounded. */
export interface Span {
  readonly lower: semver.SemVer;
  readonly upper: semver.SemVer | null;
}

/** Which builds a span holds: stable builds only, or every build, prereleases included. */
export type Reading = "stable" | "all";

const version = (text: string) => new semver.SemVer(text);
const release = (build: semver.SemVer) => version(`${build.major}.${build.minor}.${build.patch}`);
const isPrerelease = (build: semver.SemVer) => build.prerelease.length > 0;

/** The least build of the reading. */
const LEAST: Record<Reading, semver.SemVer> = { stable: version("0.0.0"), all: version("0.0.0-0") };

/** The least build of the reading above `build`. */
function successor(build: semver.SemVer, reading: Reading): semver.SemVer {
  if (reading === "stable") {
    return isPrerelease(build) ? release(build) : version(`${build.major}.${build.minor}.${build.patch + 1}`);
  }
  // Nothing lies between X.Y.Z and X.Y.(Z+1)-0, or between a prerelease and
  // the same prerelease with a further `.0` identifier.
  return isPrerelease(build)
    ? version(`${build.version}.0`)
    : version(`${build.major}.${build.minor}.${build.patch + 1}-0`);
}

/** The least build of the reading at or above `build`. */
function atOrAbove(build: semver.SemVer, reading: Reading): semver.SemVer {
  return reading === "stable" && isPrerelease(build) ? release(build) : version(build.version);
}

/** The exclusive upper bound, in the reading, of the builds below `build`. */
function exclusiveUpper(build: semver.SemVer, reading: Reading): semver.SemVer {
  // A stable build is below X.Y.Z-pre exactly when it is below X.Y.Z.
  return reading === "stable" && isPrerelease(build) ? release(build) : version(build.version);
}

const later = (a: semver.SemVer, b: semver.SemVer) => (semver.compare(a, b) >= 0 ? a : b);
const earlier = (a: semver.SemVer | null, b: semver.SemVer) => (a === null || semver.compare(b, a) < 0 ? b : a);

/** One comparator set as a span of the reading; undefined when it holds no build of it. */
function spanOf(set: readonly semver.Comparator[], reading: Reading): Span | undefined {
  let lower = LEAST[reading];
  let upper: semver.SemVer | null = null;
  for (const comparator of set) {
    if (comparator.value === "") continue; // matches every build
    const bound = comparator.semver;
    switch (comparator.operator) {
      case ">=":
        lower = later(lower, atOrAbove(bound, reading));
        break;
      case ">":
        lower = later(lower, successor(bound, reading));
        break;
      case "<":
        upper = earlier(upper, exclusiveUpper(bound, reading));
        break;
      case "<=":
        upper = earlier(upper, successor(bound, reading));
        break;
      default: // "" or "=": exactly this build
        lower = later(lower, atOrAbove(bound, reading));
        upper = earlier(upper, successor(bound, reading));
    }
  }
  return upper !== null && semver.compare(lower, upper) >= 0 ? undefined : { lower, upper };
}

/** The comparator sets of `range`, as node-semver parses it by default. Throws on an invalid range. */
function setsOf(range: string): readonly (readonly semver.Comparator[])[] {
  return new semver.Range(range).set;
}

/**
 * Whether `range` admits a prerelease build: one of its comparators names a
 * prerelease, other than the `<X.Y.Z-0` node-semver writes for `<X.Y`, which
 * admits none of its own. Unparsable input counts.
 */
export function admitsPrerelease(range: string): boolean {
  let sets: readonly (readonly semver.Comparator[])[];
  try {
    sets = setsOf(range);
  } catch {
    return true;
  }
  return sets.some((set) =>
    set.some(
      (comparator) =>
        comparator.value !== "" &&
        isPrerelease(comparator.semver) &&
        !(comparator.operator === "<" && isSentinel(comparator.semver)),
    ),
  );
}

/** `X.Y.Z-0`, the least prerelease of X.Y.Z. */
function isSentinel(build: semver.SemVer): boolean {
  return build.prerelease.length === 1 && build.prerelease[0] === 0;
}

/** How a target range is read: over stable builds, unless it admits a prerelease. */
export function readingOf(targetRange: string): Reading {
  return admitsPrerelease(targetRange) ? "all" : "stable";
}

/** The builds a target range admits, in the reading. Throws on an invalid range. */
export function targetSpans(range: string, reading: Reading): Span[] {
  return setsOf(range).flatMap((set) => spanOf(set, reading) ?? []);
}

/**
 * The builds of each profile range, in the reading, aligned with `ranges`.
 * Over all builds, a span that ends just below every prerelease of a stable
 * build where another span of these profiles starts (`<X.Y` before `>=X.Y`)
 * reaches up to that build: its prereleases are builds of the profile that
 * ends there, not of the one whose evidence starts on the stable build.
 * Throws on an invalid range.
 */
export function profileSpans(ranges: readonly string[], reading: Reading): Span[][] {
  const spans = ranges.map((range) => targetSpans(range, reading));
  if (reading === "stable") return spans;
  const starts = new Set(
    spans.flatMap((list) => list.flatMap((span) => (isPrerelease(span.lower) ? [] : [span.lower.version]))),
  );
  return spans.map((list) =>
    list.map((span) =>
      span.upper !== null && isSentinel(span.upper) && starts.has(release(span.upper).version)
        ? { lower: span.lower, upper: release(span.upper) }
        : span,
    ),
  );
}

function intersection(a: Span, b: Span): Span | undefined {
  const lower = later(a.lower, b.lower);
  const upper = a.upper === null ? b.upper : b.upper === null ? a.upper : earlier(a.upper, b.upper);
  return upper !== null && semver.compare(lower, upper) >= 0 ? undefined : { lower, upper };
}

/** Spans joined wherever no build lies between them. */
function merged(spans: readonly Span[]): Span[] {
  const sorted = [...spans].sort((a, b) => semver.compare(a.lower, b.lower));
  const result: Span[] = [];
  for (const span of sorted) {
    const last = result.at(-1);
    if (last !== undefined && (last.upper === null || semver.compare(last.upper, span.lower) >= 0)) {
      const upper = last.upper === null || span.upper === null ? null : later(last.upper, span.upper);
      result[result.length - 1] = { lower: last.lower, upper };
    } else {
      result.push(span);
    }
  }
  return result;
}

function contains(outer: Span, inner: Span): boolean {
  if (semver.compare(outer.lower, inner.lower) > 0) return false;
  if (outer.upper === null) return true;
  return inner.upper !== null && semver.compare(inner.upper, outer.upper) <= 0;
}

/** Whether the target shares a build with the profile. */
export function reaches(target: readonly Span[], profile: readonly Span[]): boolean {
  return target.some((t) => profile.some((p) => intersection(t, p) !== undefined));
}

/** Whether every build of the target lies in some profile's. */
export function covers(target: readonly Span[], profiles: readonly Span[]): boolean {
  const union = merged(profiles);
  return target.every((t) => union.some((span) => contains(span, t)));
}

/** Whether every build the target shares with the profile lies in `scope`. */
export function coversWithin(target: readonly Span[], profile: readonly Span[], scope: readonly Span[]): boolean {
  const union = merged(scope);
  return target.every((t) =>
    profile.every((p) => {
      const both = intersection(t, p);
      return both === undefined || union.some((span) => contains(span, both));
    }),
  );
}

/** Whether every build of the target lies above every build of the profiles. */
export function isAbove(target: readonly Span[], profiles: readonly Span[]): boolean {
  return target.every((t) => profiles.every((p) => p.upper !== null && semver.compare(p.upper, t.lower) <= 0));
}
