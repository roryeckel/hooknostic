#!/usr/bin/env node
/**
 * `bundle` for the packages compiled by tsc alone (sdk, agent-plugin): compile
 * the package's tsconfig.build.json into a staging directory, check it, and
 * publish it whole, under the package's build lock (dist-output.mjs). Run
 * from the package.
 */
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { basename, dirname, join } from "node:path";

import { buildDist } from "./dist-output.mjs";

const packageDir = process.cwd();
const tsc = join(dirname(createRequire(import.meta.url).resolve("@typescript/native/package.json")), "bin", "tsc");

try {
  await buildDist(packageDir, (staging) => {
    const result = spawnSync(
      process.execPath,
      [tsc, "-p", join(packageDir, "tsconfig.build.json"), "--outDir", staging],
      {
        stdio: "inherit",
      },
    );
    if (result.status !== 0) throw new Error(`tsc -p tsconfig.build.json failed (${result.status ?? result.signal})`);
  });
} catch (error) {
  console.error(`${basename(packageDir)} bundle: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
