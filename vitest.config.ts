import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";

import { defineConfig } from "vitest/config";

// @ts-expect-error The stand-in registry is plain JavaScript.
import { startStandInRun } from "./scripts/stand-in-run.mjs";

// Baseline fixtures compare paths returned by child Node processes, which use
// real paths (macOS /private/var and Windows long names). Tests of aliases create
// explicit symlinks/junctions so those regressions remain covered on every OS.
const testTemp = realpathSync.native(tmpdir());
process.env.TMPDIR = process.env.TMP = process.env.TEMP = testTemp;
// A real harness starts under the test runner only in a case that grants it
// by name (scripts/harness-launch.mjs, grantRealHarness): never by inheritance
// from the shell that started the run.
for (const name of Object.keys(process.env)) if (name.toUpperCase() === "HKN_REAL_HARNESS") delete process.env[name];
// This run's stand-in registry: a fresh folder, named in HKN_STAND_IN_RUN for
// every worker; an inherited value is replaced (scripts/stand-in-run.mjs).
startStandInRun(process.env, { base: testTemp });

export default defineConfig({
  test: {
    include: [
      "packages/*/src/**/*.test.ts",
      "packages/*/test/**/*.test.ts",
      // Repo scripts with load-bearing logic (release notes composition).
      "scripts/**/*.test.mjs",
    ],
    // Smoke tests drive real installed harnesses and are opt-in via env flag.
    exclude: ["**/node_modules/**", "**/dist/**"],
    // Refuse a torn dist/ before any test runs, and wait out a build still
    // publishing one (scripts/dist-output.mjs).
    globalSetup: ["./scripts/vitest-dist-check.mjs"],
    // Each test file's worker tool folder, removed when the file ends.
    setupFiles: ["./scripts/vitest-tool-folder.mjs"],
    testTimeout: 30_000,
  },
});
