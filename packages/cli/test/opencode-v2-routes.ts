// What the OpenCode v2 route playbacks (approval, prompt context) decide and
// print, kept apart from opencode-v2-playback.test.ts so it is tested without a
// harness (opencode-v2-routes.test.ts).
//
// A lane log has to show, from inside the lane's isolation wrapper, which
// build a route test was asked for, that the drive ran the harness it asked
// for, that the drive's native-lifecycle phase completed, and that the test
// passed. The drive's own phase lines go to its stderr, which the test keeps
// unless it fails, so a passing run printed none of that.
import semver from "semver";

/** One drive phase record, as playback-diagnostics.ts appends it to phases.jsonl. */
export interface PhaseRecord {
  phase: string;
  status: "started" | "completed" | "failed";
}

/**
 * Whether a route test drives the harness for `version` (the pinned
 * HOOKNOSTIC_PLAYBACK_VERSION, or the reference build), given the first build
 * whose route the capability rests on. Below it the test only checks that the
 * cell is unclaimed, and says so in `line`; at or above it, the test must run
 * the drive, so there is no line to print instead.
 */
export function routePlan(
  route: string,
  version: string,
  firstBuild: string,
): { drive: true } | { drive: false; line: string } {
  if (!semver.valid(version) || !semver.valid(firstBuild))
    throw new Error(`${route}: not a version: ${JSON.stringify(version)} or ${JSON.stringify(firstBuild)}`);
  if (semver.gte(version, firstBuild)) return { drive: true };
  return {
    drive: false,
    line: `[opencode-v2 route] ${route}: not driven: build ${version} is below ${firstBuild}, where the route is first claimed`,
  };
}

/**
 * The line a passing route test prints, after its assertions: the pinned
 * build as the test process sees it inside the lane's isolation wrapper, the
 * version the drive's harness reported, and the phases that completed. Throws,
 * failing the test, unless both native-version and native-lifecycle completed
 * and the reported version is the one the test asked for.
 */
export function routeLine(
  route: string,
  {
    pinned,
    version,
    reported,
    phases,
  }: { pinned: string | undefined; version: string; reported: string; phases: PhaseRecord[] },
): string {
  const completed = phases.filter((record) => record.status === "completed").map((record) => record.phase);
  for (const phase of ["native-version", "native-lifecycle"])
    if (!completed.includes(phase)) throw new Error(`${route}: the drive's ${phase} phase did not complete`);
  if (reported.trim() !== `opencode v${version}`)
    throw new Error(`${route}: the drive ran ${JSON.stringify(reported.trim())}, not opencode v${version}`);
  return (
    `[opencode-v2 route] ${route}: passed; HOOKNOSTIC_PLAYBACK_VERSION=${pinned ?? "(unset)"}; ` +
    `the drive ran "${reported.trim()}"; completed: ${[...new Set(completed)].join(", ")}`
  );
}

/**
 * Prints a route line to the test process's own stdout, which the lane log
 * shows whatever the reporter keeps (the lint rule forbids console in tests).
 */
export function announce(line: string): void {
  process.stdout.write(`${line}\n`);
}

/** phases.jsonl's records. */
export function parsePhases(text: string): PhaseRecord[] {
  return text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as PhaseRecord);
}
