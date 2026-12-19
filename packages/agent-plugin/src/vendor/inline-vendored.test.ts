/**
 * The build step that builds arborist's `dep-valid` into agent-plugin
 * (packages/agent-plugin/scripts/inline-vendored.mjs): it must fail loudly
 * when arborist moves a file it takes, changes what the runtime package check
 * relies on, asks for a semver or npm-package-arg this package does not give
 * it, or is a release nobody reviewed, and otherwise leave a module that
 * imports only this package's own dependencies, attributed and reproducible.
 * Each case runs it against a copy of the installed arborist, changed as the
 * case says.
 */
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

// @ts-expect-error The build step is plain JavaScript.
import inlineVendored, { REVIEWED } from "../../scripts/inline-vendored.mjs";

const agentPlugin = fileURLToPath(new URL("../..", import.meta.url));
const resolveHere = createRequire(join(agentPlugin, "package.json"));
const installed = join(dirname(resolveHere.resolve("npm-12/package.json")), "node_modules", "@npmcli", "arborist");
const FILES = Object.keys(REVIEWED.files as Record<string, string>);
// A release other than the reviewed one, whichever that is.
const UNREVIEWED = `${REVIEWED.version}-unreviewed.0`;
// What tsc leaves in dist/ for src/vendor/arborist/dep-valid.ts, in short.
const TSC_OUTPUT =
  'import validate from "../../../node_modules/npm-12/node_modules/@npmcli/arborist/lib/dep-valid.js";\n' +
  "export function depValid(child, requested, accept, requestor) { return Boolean(validate(child, requested, accept, requestor)); }\n";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Fixture {
  packageDir: string;
  workspace: string;
  staging: string;
  arborist: string;
}

/**
 * A package that resolves a copy of the installed arborist, and this
 * package's own semver and npm-package-arg, with a staged tsc output to
 * inline into.
 */
function fixture(staged = "staged"): Fixture {
  const root = mkdtempSync(join(tmpdir(), "hooknostic-inline-arborist-"));
  dirs.push(root);
  const workspace = join(root, "pnpm-workspace.yaml");
  writeFileSync(workspace, `catalog:\n  "@npmcli/arborist": "^${REVIEWED.version}"\n`);
  const packageDir = join(root, "packages", "agent-plugin");
  mkdirSync(packageDir, { recursive: true });
  writeFileSync(join(packageDir, "package.json"), JSON.stringify({ name: "@hooknostic/agent-plugin", type: "module" }));
  const host = join(packageDir, "node_modules", "npm-12");
  const arborist = join(host, "node_modules", "@npmcli", "arborist");
  mkdirSync(join(arborist, "lib"), { recursive: true });
  writeFileSync(join(host, "package.json"), JSON.stringify({ name: "npm", version: "12.2.3" }));
  for (const file of ["package.json", "LICENSE.md", ...FILES]) cpSync(join(installed, file), join(arborist, file));
  for (const name of ["semver", "npm-package-arg"]) {
    symlinkSync(
      dirname(resolveHere.resolve(`${name}/package.json`)),
      join(packageDir, "node_modules", name),
      "junction",
    );
  }
  const staging = join(packageDir, staged);
  mkdirSync(join(staging, "vendor", "arborist"), { recursive: true });
  writeFileSync(join(staging, "vendor", "arborist", "dep-valid.js"), TSC_OUTPUT);
  return { packageDir, workspace, staging, arborist };
}

const fileIn = (f: Fixture, file: string) => join(f.arborist, ...file.split("/"));
const edit = (path: string, change: (text: string) => string) =>
  writeFileSync(path, change(readFileSync(path, "utf8")));
/** REVIEWED, as if someone had reviewed the fixture's arborist as it now is. */
const reviewedAsIs = (f: Fixture) => ({
  ...REVIEWED,
  version: JSON.parse(readFileSync(join(f.arborist, "package.json"), "utf8")).version,
  files: Object.fromEntries(
    FILES.map((file) => [
      file,
      createHash("sha256")
        .update(readFileSync(fileIn(f, file), "utf8"))
        .digest("hex"),
    ]),
  ),
});

const imports = (code: string) =>
  [...code.matchAll(/\b(?:from\s*|import\s*\(\s*|import\s+|require\(\s*)["']([^"']+)["']/g)].map((match) => match[1]);

describe("building arborist's dep-valid into agent-plugin", () => {
  it("covers every file it takes from arborist in the reviewed release", () => {
    expect(FILES.sort()).toEqual(["lib/dep-valid.js", "lib/from-path.js"]);
  });

  it("leaves a module importing only this package's own dependencies, the origin's licence and a manifest", async () => {
    const f = fixture();
    await inlineVendored(f.staging, f.packageDir);
    const vendor = join(f.staging, "vendor", "arborist");
    const code = readFileSync(join(vendor, "dep-valid.js"), "utf8");
    expect(imports(code).sort()).toEqual(["node:path", "npm-package-arg", "semver"]);
    expect(readFileSync(join(vendor, "LICENSE.md"), "utf8")).toBe(readFileSync(join(installed, "LICENSE.md"), "utf8"));
    expect(JSON.parse(readFileSync(join(vendor, "package.json"), "utf8"))).toMatchObject({
      name: "@hooknostic/agent-plugin-vendored-arborist",
      version: REVIEWED.version,
      license: "ISC",
      type: "module",
      hooknostic: { vendored: `@npmcli/arborist@${REVIEWED.version}` },
    });
    const module = await import(pathToFileURL(join(vendor, "dep-valid.js")).href);
    const requestor = {
      location: "",
      realpath: "/",
      root: { realpath: "/", meta: { data: { packages: {} } } },
      edgesOut: new Map([["x", { name: "x" }]]),
      installLinks: false,
      errors: [],
    };
    const child = (version: string) => ({
      name: "x",
      version,
      resolved: `https://registry.npmjs.org/x/-/x-${version}.tgz`,
      package: { version },
      isLink: false,
      realpath: "/node_modules/x",
    });
    expect(module.depValid(child("1.2.0"), "^1.0.0", undefined, requestor)).toBe(true);
    expect(module.depValid(child("1.1.0-beta.1"), "^1.0.0", undefined, requestor)).toBe(false);
    expect(module.depValid(child("2.0.0"), "^1.0.0", "^2.0.0", requestor)).toBe(true);
  });

  it("writes the same bytes from any staging directory", async () => {
    const [one, two] = [fixture("staging-one"), fixture("staging-two-longer")];
    await inlineVendored(one.staging, one.packageDir);
    await inlineVendored(two.staging, two.packageDir);
    const read = (f: Fixture) => readFileSync(join(f.staging, "vendor", "arborist", "dep-valid.js"), "utf8");
    expect(read(one)).toBe(read(two));
    expect(read(one)).not.toContain("staging");
  });

  it("refuses an arborist release nobody has reviewed the check against, even with the same bytes", async () => {
    const f = fixture();
    edit(join(f.arborist, "package.json"), (text) =>
      text.replace(`"version": "${REVIEWED.version}"`, `"version": "${UNREVIEWED}"`),
    );
    await expect(inlineVendored(f.staging, f.packageDir)).rejects.toThrow(
      `agent-plugin resolves @npmcli/arborist@${UNREVIEWED}, but the runtime package check was reviewed against @npmcli/arborist@${REVIEWED.version}`,
    );
  });

  for (const file of ["lib/dep-valid.js", "lib/from-path.js"]) {
    it(`refuses ${file} when it differs from the reviewed bytes`, async () => {
      const f = fixture();
      edit(fileIn(f, file), (text) => `${text}\n// patched\n`);
      await expect(inlineVendored(f.staging, f.packageDir)).rejects.toThrow(`(changed: ${file} sha256 `);
    });

    it(`fails loudly when ${file} has moved`, async () => {
      const f = fixture();
      rmSync(fileIn(f, file));
      await expect(inlineVendored(f.staging, f.packageDir)).rejects.toThrow(
        `@npmcli/arborist@${REVIEWED.version} has no ${file} (ENOENT): a file the runtime package check uses has moved or gone`,
      );
    });
  }

  it("refuses an arborist that asks for a semver this package does not give it", async () => {
    const f = fixture();
    edit(join(f.arborist, "package.json"), (text) => text.replace(/"semver": "[^"]+"/, '"semver": "^99.0.0"'));
    await expect(inlineVendored(f.staging, f.packageDir)).rejects.toThrow(
      `@npmcli/arborist@${REVIEWED.version} requires semver ^99.0.0, but agent-plugin gives it semver@`,
    );
  });

  it("refuses a catalog pin for an arborist release npm-12 does not bundle yet", async () => {
    const f = fixture();
    writeFileSync(f.workspace, 'catalog:\n  "@npmcli/arborist": "^99.0.0"\n');
    await expect(inlineVendored(f.staging, f.packageDir)).rejects.toThrow(
      `@npmcli/arborist@${REVIEWED.version} is bundled by npm-12, but the pnpm-workspace.yaml catalog pin is ^99.0.0`,
    );
  });

  for (const pin of ["", " ", "*"]) {
    it(`refuses an unconstrained arborist catalog pin (${JSON.stringify(pin)})`, async () => {
      const f = fixture();
      writeFileSync(f.workspace, `catalog:\n  "@npmcli/arborist": ${JSON.stringify(pin)}\n`);
      await expect(inlineVendored(f.staging, f.packageDir)).rejects.toThrow("must be a constrained semver range");
    });
  }

  // Past the reviewed-bytes gate (a reviewer updated REVIEWED), the contract
  // check is what catches a change the review missed.
  for (const [what, file, change, said] of [
    [
      "counts a prerelease of a later minor as satisfying a caret range",
      "lib/dep-valid.js",
      (text: string) =>
        text.replace(
          "return semver.satisfies(child.version, requested.fetchSpec, true)",
          "return semver.satisfies(child.version, requested.fetchSpec, { loose: true, includePrerelease: true })",
        ),
      'depValid("^1.0.0" against {"version":"1.1.0-beta.1"',
    ],
    [
      "no longer compares a git edge with the ref the lockfile recorded",
      "lib/dep-valid.js",
      (text: string) =>
        text.replace("if (locked !== null && locked !== (requested.gitCommittish || ''))", "if (false)"),
      'depValid("github:o/x#v2" against',
    ],
    [
      "accepts a tarball URL resolved elsewhere",
      "lib/dep-valid.js",
      (text: string) => text.replace("return child.resolved === requested.fetchSpec", "return true"),
      'depValid("https://example.com/x.tgz" against {"version":"1.0.0","resolved":"https://example.com/y.tgz"}',
    ],
    [
      "starts to require a module by a name computed at run time",
      "lib/from-path.js",
      (text: string) => `const which = ["node", "fs"].join(":");\nrequire(which);\n${text}`,
      "the bundle loads a module it cannot name at build time",
    ],
    [
      "starts to require another module",
      "lib/from-path.js",
      (text: string) => `require("node:fs");\n${text}`,
      'imports "node:fs"; the vendored module may import only @npmcli/arborist\'s lib/dep-valid.js and lib/from-path.js, and they only semver, npm-package-arg, node:path',
    ],
  ] as const) {
    it(`fails loudly when arborist ${what}`, async () => {
      const f = fixture();
      edit(fileIn(f, file), change);
      expect(readFileSync(fileIn(f, file), "utf8"), "the case changed nothing").not.toBe(
        readFileSync(join(installed, ...file.split("/")), "utf8"),
      );
      await expect(inlineVendored(f.staging, f.packageDir, reviewedAsIs(f))).rejects.toThrow(said);
    });
  }
});
