/**
 * Vitest global setup: before any test file runs, take each built package's
 * build lock in turn (waiting for a `pnpm run bundle` still running in this
 * checkout), and refuse a dist/ that a publish left mixed, that differs from
 * the build that published it, or, built some other way, shows the marks of
 * a torn write. A run against such a dist/ fails in dozens of unrelated
 * tests; this names the cause instead (scripts/dist-output.mjs). A missing
 * dist/ with no published build on record is left to the tests that need it.
 * This checks dist/ once: a bundle in this checkout while the tests run can
 * still change it under them.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { distProblems, withLock } from "./dist-output.mjs";

const REPO = fileURLToPath(new URL("..", import.meta.url));
/** The packages whose dist/ the suite imports. */
export const BUILT_PACKAGES = ["agent-plugin", "sdk", "cli"];

export function checkBuiltPackages(repo = REPO, lockOptions = {}) {
  const problems = [];
  for (const name of BUILT_PACKAGES) {
    const packageDir = join(repo, "packages", name);
    if (!existsSync(packageDir)) continue;
    problems.push(...withLock(packageDir, () => distProblems(packageDir), lockOptions));
  }
  return problems;
}

export default function setup() {
  const problems = checkBuiltPackages();
  if (problems.length > 0) {
    throw new Error(
      `a package's dist/ is damaged, or was changed outside its bundle script; run \`pnpm run bundle\` again, with no other build in this checkout:\n${problems.join("\n")}`,
    );
  }
}
