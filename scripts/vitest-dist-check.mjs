/**
 * Vitest global setup: before any test file runs, wait for a package build
 * still publishing its dist/ (another `pnpm run bundle` in this checkout), then
 * refuse a dist/ whose JavaScript is empty or holds NUL bytes, the marks of a
 * torn write. A run against such a dist/ fails in dozens of unrelated tests;
 * this names the cause instead (scripts/dist-output.mjs). A missing dist/ is
 * left to the tests that need it.
 */
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { awaitIdle, distProblems } from "./dist-output.mjs";

const REPO = fileURLToPath(new URL("..", import.meta.url));
/** The packages whose dist/ the suite imports. */
export const BUILT_PACKAGES = ["agent-plugin", "sdk", "cli"];

export function checkBuiltPackages(repo = REPO) {
  const problems = [];
  for (const name of BUILT_PACKAGES) {
    const packageDir = join(repo, "packages", name);
    awaitIdle(packageDir);
    problems.push(...distProblems(join(packageDir, "dist")));
  }
  return problems;
}

export default function setup() {
  const problems = checkBuiltPackages();
  if (problems.length > 0) {
    throw new Error(
      `a package's dist/ is damaged; run \`pnpm run bundle\` again, with no other build in this checkout:\n${problems.join("\n")}`,
    );
  }
}
