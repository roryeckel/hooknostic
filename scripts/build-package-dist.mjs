#!/usr/bin/env node
/**
 * `bundle` for the packages compiled by tsc alone (sdk, agent-plugin): compile
 * the package's tsconfig.build.json into a staging directory, check it, and
 * publish it whole, under the package's build lock (dist-output.mjs). Run
 * from the package.
 *
 * `--after <module>`, relative to the package, names a step that runs on the
 * staged output after tsc and before it is checked: its default export is
 * called with `(staging, packageDir)`, and its `required` export lists the
 * staged files it must have produced. The SDK inlines its vendored code there
 * (packages/sdk/scripts/inline-vendored.mjs, ADR-0050).
 *
 * Every staged script and declaration may import only Node's builtins, the
 * package itself, and what its manifest declares as dependencies or peers: a
 * devDependency import left in dist/ would fail in every consumer's install
 * (stagedImportProblems). A relative import must stay inside the staged output
 * and outside any `node_modules`: the SDK's source reaches cross-spawn's files
 * by such a path, which only the inlining step may leave behind. It scans the text for the forms tsc and esbuild
 * write (`from "x"`, `import "x"`, `import("x")`, `require("x")`); it is no
 * parser, and an import built at runtime passes it.
 */
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { createRequire, isBuiltin } from "node:module";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { buildDist } from "./dist-output.mjs";
import { isMainModule } from "./is-main-module.mjs";

const packageDir = process.cwd();
const tsc = join(dirname(createRequire(import.meta.url).resolve("@typescript/native/package.json")), "bin", "tsc");

function argument(name) {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
}

function files(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? files(join(dir, entry.name)) : [join(dir, entry.name)],
  );
}

/** The bare package name a specifier imports, or undefined for a relative or builtin one. */
function packageOf(specifier) {
  if (specifier.startsWith(".") || specifier.startsWith("/") || isBuiltin(specifier)) return undefined;
  const parts = specifier.split("/");
  return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
}

/**
 * The staged files that import a package the manifest does not declare as a
 * dependency or peer. Exported for tests.
 */
export function stagedImportProblems(staging, manifest) {
  const allowed = new Set([
    manifest.name,
    ...Object.keys(manifest.dependencies ?? {}),
    ...Object.keys(manifest.peerDependencies ?? {}),
    ...Object.keys(manifest.optionalDependencies ?? {}),
  ]);
  const problems = [];
  const specifiers = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)["']([^"']+)["']/g;
  for (const file of files(staging).filter((path) => /\.(?:[cm]?js|d\.[cm]?ts)$/.test(path))) {
    for (const [, specifier] of readFileSync(file, "utf8").matchAll(specifiers)) {
      if (specifier.startsWith(".")) {
        const target = relative(staging, resolve(dirname(file), specifier));
        if (/^\.\.(?:[\\/]|$)/.test(target) || isAbsolute(target) || target.split(/[\\/]/).includes("node_modules")) {
          problems.push(
            `${relative(staging, file).split("\\").join("/")} imports ${JSON.stringify(specifier)}, which is not in the build's own output and would not resolve once published`,
          );
        }
        continue;
      }
      const name = packageOf(specifier);
      if (name !== undefined && !allowed.has(name)) {
        problems.push(
          `${relative(staging, file).split("\\").join("/")} imports ${JSON.stringify(specifier)}, which ${manifest.name} does not declare as a dependency or peer`,
        );
      }
    }
  }
  return problems;
}

// Run as the bundle script, not when a test imports stagedImportProblems.
if (isMainModule(import.meta.url, process.argv[1])) {
  try {
    const afterPath = argument("--after");
    const after =
      afterPath === undefined ? undefined : await import(pathToFileURL(resolve(packageDir, afterPath)).href);
    const manifest = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));
    await buildDist(
      packageDir,
      async (staging) => {
        const result = spawnSync(
          process.execPath,
          [tsc, "-p", join(packageDir, "tsconfig.build.json"), "--outDir", staging],
          {
            stdio: "inherit",
          },
        );
        if (result.status !== 0)
          throw new Error(`tsc -p tsconfig.build.json failed (${result.status ?? result.signal})`);
        if (after) await after.default(staging, packageDir);
        const problems = stagedImportProblems(staging, manifest);
        if (problems.length > 0)
          throw new Error(`the build's output imports undeclared packages:\n${problems.join("\n")}`);
      },
      { required: after?.required ?? [] },
    );
  } catch (error) {
    console.error(`${basename(packageDir)} bundle: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
