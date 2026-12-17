/**
 * The SDK build step that inlines cross-spawn's quoting
 * (packages/sdk/scripts/inline-vendored.mjs): it must fail loudly when
 * cross-spawn moves the file, renames or changes what runProcess uses, or is
 * a release nobody reviewed, and otherwise leave a self-contained,
 * attributed, reproducible module. Each case runs it against a copy of the
 * installed cross-spawn, changed as the case says.
 */
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

// @ts-expect-error The build step is plain JavaScript.
import inlineVendored, { REVIEWED } from "../../scripts/inline-vendored.mjs";

const sdk = fileURLToPath(new URL("../..", import.meta.url));
const installed = dirname(createRequire(join(sdk, "package.json")).resolve("cross-spawn/package.json"));
const TSC_OUTPUT =
  'import escape from "cross-spawn/lib/util/escape.js";\n' +
  "export const batchCommand = escape.batchCommand;\n" +
  "export const batchArgument = escape.batchArgument;\n";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Fixture {
  packageDir: string;
  staging: string;
  crossSpawn: string;
}

/** A package that resolves a copy of the installed cross-spawn, and a staged tsc output to inline into. */
function fixture(staged = "staged"): Fixture {
  const packageDir = mkdtempSync(join(tmpdir(), "hooknostic-inline-"));
  dirs.push(packageDir);
  writeFileSync(join(packageDir, "package.json"), JSON.stringify({ name: "@hooknostic/sdk", type: "module" }));
  const crossSpawn = join(packageDir, "node_modules", "cross-spawn");
  mkdirSync(join(crossSpawn, "lib", "util"), { recursive: true });
  for (const file of ["package.json", "LICENSE", "lib/util/escape.js"])
    cpSync(join(installed, file), join(crossSpawn, file));
  const staging = join(packageDir, staged);
  mkdirSync(join(staging, "vendor", "cross-spawn"), { recursive: true });
  writeFileSync(join(staging, "vendor", "cross-spawn", "escape.js"), TSC_OUTPUT);
  return { packageDir, staging, crossSpawn };
}

const escapeFile = (f: Fixture) => join(f.crossSpawn, "lib", "util", "escape.js");
const edit = (path: string, change: (text: string) => string) =>
  writeFileSync(path, change(readFileSync(path, "utf8")));
/** REVIEWED, as if someone had reviewed the fixture's cross-spawn as it now is. */
const reviewedAsIs = (f: Fixture) => ({
  ...REVIEWED,
  version: JSON.parse(readFileSync(join(f.crossSpawn, "package.json"), "utf8")).version,
  sha256: createHash("sha256")
    .update(readFileSync(escapeFile(f), "utf8"))
    .digest("hex"),
});

describe("inlining cross-spawn's quoting into the SDK", () => {
  it("leaves a self-contained module, the origin's licence and a manifest that names it", async () => {
    const f = fixture();
    await inlineVendored(f.staging, f.packageDir);
    const vendor = join(f.staging, "vendor", "cross-spawn");
    const code = readFileSync(join(vendor, "escape.js"), "utf8");
    expect(code).not.toMatch(/\bfrom\s*["']|\brequire\(\s*["']|\bimport\(/);
    expect(code).toContain("/* @__PURE__ */ __commonJS(");
    expect(readFileSync(join(vendor, "LICENSE"), "utf8")).toBe(readFileSync(join(installed, "LICENSE"), "utf8"));
    expect(JSON.parse(readFileSync(join(vendor, "package.json"), "utf8"))).toMatchObject({
      name: "@hooknostic/sdk-vendored-cross-spawn",
      version: REVIEWED.version,
      license: "MIT",
      type: "module",
      hooknostic: { vendored: `cross-spawn@${REVIEWED.version}` },
    });
    const module = await import(pathToFileURL(join(vendor, "escape.js")).href);
    expect(module.batchArgument('a "b"')).toBe('"a ""b"""');
  });

  it("writes the same bytes from any staging directory", async () => {
    const [one, two] = [fixture("staging-one"), fixture("staging-two-longer")];
    await inlineVendored(one.staging, one.packageDir);
    await inlineVendored(two.staging, two.packageDir);
    const read = (f: Fixture) => readFileSync(join(f.staging, "vendor", "cross-spawn", "escape.js"), "utf8");
    expect(read(one)).toBe(read(two));
    expect(read(one)).not.toContain("staging");
  });

  it("refuses a cross-spawn release nobody has reviewed runProcess against, even with the same bytes", async () => {
    const f = fixture();
    edit(join(f.crossSpawn, "package.json"), (text) =>
      text.replace(`"version": "${REVIEWED.version}"`, '"version": "7.1.3"'),
    );
    await expect(inlineVendored(f.staging, f.packageDir)).rejects.toThrow(
      `the SDK resolves cross-spawn@7.1.3 (lib/util/escape.js sha256 ${REVIEWED.sha256}), but runProcess was reviewed against cross-spawn@${REVIEWED.version}`,
    );
  });

  it("refuses a quoting file that differs from the reviewed bytes", async () => {
    const f = fixture();
    edit(escapeFile(f), (text) => `${text}\n// patched\n`);
    await expect(inlineVendored(f.staging, f.packageDir)).rejects.toThrow("but runProcess was reviewed against");
  });

  it("fails loudly when the quoting file has moved, as cross-spawn 8 moved it", async () => {
    const f = fixture();
    rmSync(escapeFile(f));
    await expect(inlineVendored(f.staging, f.packageDir)).rejects.toThrow(
      `cross-spawn@${REVIEWED.version} has no lib/util/escape.js (ENOENT): the file runProcess quotes with has moved or gone`,
    );
  });

  // Past the reviewed-bytes gate (a reviewer updated REVIEWED), the contract
  // check is what catches a change the review missed.
  for (const [what, change, said] of [
    [
      "renames a function runProcess calls",
      (text: string) => text.replace("module.exports.batchArgument =", "module.exports.batchArg ="),
      "batchArgument is undefined, not a function",
    ],
    [
      "quotes an argument differently",
      (text: string) => text.replace("quoteArgument(arg, '\"\"')", "quoteArgument(arg, '\\\\\"')"),
      'batchArgument("a \\"quoted\\" word") is',
    ],
    [
      "no longer refuses a line break",
      (text: string) => text.replace("const lineBreakRegExp = /[\\r\\n]/;", "const lineBreakRegExp = /(?!)/;"),
      'batchCommand("a\\nb") does not throw a TypeError',
    ],
    [
      "starts to import another module",
      (text: string) => `require("node:path");\n${text}`,
      'imports "node:path"; the vendored module may import only cross-spawn/lib/util/escape.js',
    ],
  ] as const) {
    it(`fails loudly when cross-spawn ${what}`, async () => {
      const f = fixture();
      edit(escapeFile(f), change);
      expect(readFileSync(escapeFile(f), "utf8"), "the case changed nothing").not.toBe(
        readFileSync(join(installed, "lib", "util", "escape.js"), "utf8"),
      );
      await expect(inlineVendored(f.staging, f.packageDir, reviewedAsIs(f))).rejects.toThrow(said);
    });
  }
});
