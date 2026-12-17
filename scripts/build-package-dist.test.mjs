import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { stagedImportProblems } from "./build-package-dist.mjs";

const dirs = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function staged(files) {
  const dir = mkdtempSync(join(tmpdir(), "hooknostic-staged-"));
  dirs.push(dir);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
}

const manifest = {
  name: "@hooknostic/sdk",
  dependencies: { yaml: "^2" },
  peerDependencies: { zod: "^4" },
  devDependencies: { "cross-spawn": "^7" },
};

describe("build-package-dist.mjs as a command", () => {
  it("builds when started through a linked folder, not only by its real path", () => {
    // Node reports the module by its real path; a check against the path as
    // typed would exit 0 having built and checked nothing (the SDK's REVIEWED
    // gate included).
    const pkg = staged({
      "package.json": JSON.stringify({ name: "@hooknostic/fixture", type: "module", main: "./dist/index.js" }),
      "tsconfig.build.json": JSON.stringify({
        compilerOptions: { target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", rootDir: "src" },
        include: ["src/**/*.ts"],
      }),
      "src/index.ts": "export const answer = 42;\n",
    });
    const linked = join(mkdtempSync(join(tmpdir(), "hooknostic-linked-scripts-")), "scripts");
    dirs.push(dirname(linked));
    symlinkSync(import.meta.dirname, linked, process.platform === "win32" ? "junction" : "dir");
    const run = spawnSync(process.execPath, [join(linked, "build-package-dist.mjs")], { cwd: pkg, encoding: "utf8" });
    expect(run.status, run.stderr).toBe(0);
    expect(existsSync(join(pkg, "dist", "index.js"))).toBe(true);
  }, 120_000);
});

describe("stagedImportProblems", () => {
  it("allows builtins, relative paths, the package itself, its dependencies and its peers", () => {
    const dir = staged({
      "index.js":
        'import { spawn } from "node:child_process";\nimport fs from "fs";\nexport * from "./process.js";\n' +
        'import "@hooknostic/sdk/schemas";\nimport YAML from "yaml";\nconst z = await import("zod/v4");\n',
      "schemas.d.ts": 'import type { z } from "zod/v4";\n',
    });
    expect(stagedImportProblems(dir, manifest)).toEqual([]);
  });

  it("names a staged script or declaration that imports a devDependency or an undeclared package", () => {
    // A devDependency left imported in dist/ fails in every consumer's install:
    // the SDK inlines cross-spawn's quoting rather than importing it.
    const dir = staged({
      "vendor/cross-spawn/escape.js": 'import escape from "cross-spawn/lib/util/escape.js";\n',
      "process.js": 'const quoting = await import("cross-spawn");\n',
      "other.d.ts": 'export { x } from "left-pad";\n',
      "plain.cjs": 'const y = require("undeclared");\n',
    });
    expect(stagedImportProblems(dir, manifest).sort()).toEqual([
      'other.d.ts imports "left-pad", which @hooknostic/sdk does not declare as a dependency or peer',
      'plain.cjs imports "undeclared", which @hooknostic/sdk does not declare as a dependency or peer',
      'process.js imports "cross-spawn", which @hooknostic/sdk does not declare as a dependency or peer',
      'vendor/cross-spawn/escape.js imports "cross-spawn/lib/util/escape.js", which @hooknostic/sdk does not declare as a dependency or peer',
    ]);
  });
});
