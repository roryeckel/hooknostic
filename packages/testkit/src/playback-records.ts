/**
 * What a playback record names (ADR-0043, proposed): the capture directory of
 * the scheduled playback lanes, and the suites that drive them. A rating cites
 * playback by its scenario, never by such a record. The rolling record is
 * rewritten by automation (ADR-0009), and a suite file names no single
 * observation.
 *
 * One rule for the contract (assertCapabilityEvidence) and for
 * scripts/audit-capability-evidence.mjs, which imports this file by path under
 * Node's type stripping. So it imports nothing.
 */
export const PLAYBACK_ARTIFACTS: readonly string[] = [
  ".capture/harness-playback",
  "packages/cli/test/harness-playback.test.ts",
  "packages/cli/test/opencode-v2-playback.test.ts",
];

/** Whether a repository-relative artifact path is a playback artifact, or lies inside one. */
export function isPlaybackArtifact(artifact: string): boolean {
  const path = artifact
    .replace(/\\/g, "/")
    .replace(/^(\.\/)+/, "")
    .replace(/\/+$/, "");
  return PLAYBACK_ARTIFACTS.some((playback) => path === playback || path.startsWith(`${playback}/`));
}
