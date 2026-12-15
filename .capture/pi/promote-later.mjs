// What promote-sessions.mjs --later decides before it writes anything:
// which build it may promote, the name its fixtures take, and that no file
// is replaced. Pure, so scripts/pi-promote-later.test.mjs can pin it.
import { existsSync, writeFileSync } from "node:fs";

import semver from "semver";

/**
 * The build `--later <version>` may promote: a release newer than the
 * reference build and inside the range of the profile whose captured
 * fixtures it joins. An older build, the reference build, a prerelease, or a
 * build of another line is refused.
 */
export function laterBuild(version, { referenceVersion, range }) {
  if (typeof version !== "string" || semver.valid(version) !== version || semver.prerelease(version) !== null) {
    throw new Error(`--later needs a release version such as 1.10.0, not ${JSON.stringify(version)}`);
  }
  if (!semver.gt(version, referenceVersion)) {
    throw new Error(`--later ${version} is not newer than the reference build ${referenceVersion}`);
  }
  if (!semver.satisfies(version, range)) {
    throw new Error(`--later ${version} is outside the profile range ${range}`);
  }
  return version;
}

/** A later build's fixture suffix: `-<major>.<minor>`. */
export function laterSuffix(version) {
  return `-${semver.major(version)}.${semver.minor(version)}`;
}

/**
 * Write each file as new. Every path is checked before any is written, so a
 * file that holds another build's evidence (a 1.10.0 capture, when 1.10.1 is
 * promoted under the same `-1.10` suffix) is never replaced or left beside a
 * partial set.
 */
export function writeNewFiles(files) {
  const existing = [...files.keys()].filter((path) => existsSync(path));
  if (existing.length > 0) {
    throw new Error(
      `Refusing to replace existing fixtures, which may hold another build's evidence:\n${existing.join("\n")}`,
    );
  }
  for (const [path, text] of files) writeFileSync(path, text, { flag: "wx" });
}
