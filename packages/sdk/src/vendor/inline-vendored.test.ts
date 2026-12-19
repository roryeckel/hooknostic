/**
 * The SDK build step that inlines cross-spawn's quoting
 * (packages/sdk/scripts/inline-vendored.mjs): it must fail loudly when
 * cross-spawn moves a file it takes, renames or changes what runProcess uses,
 * or is a release nobody reviewed, and otherwise leave a self-contained,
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
const FILES = Object.keys(REVIEWED.files as Record<string, string>);
// A release other than the reviewed one, whichever that is.
const UNREVIEWED = `${REVIEWED.version}-unreviewed.0`;
// What tsc leaves in dist/ for src/vendor/cross-spawn/escape.ts, in short.
const TSC_OUTPUT =
  'import { batchArgument as quoteArgument, command as quoteCommand } from "../../../node_modules/cross-spawn/src/util/escape.js";\n' +
  'import { assertValidArgument, assertValidCommand } from "../../../node_modules/cross-spawn/src/util/validate.js";\n' +
  "export function batchCommand(command) { assertValidCommand(command); return quoteCommand(command); }\n" +
  "export function batchArgument(argument) { assertValidArgument(argument); return quoteArgument(argument); }\n";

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
  mkdirSync(join(crossSpawn, "src", "util"), { recursive: true });
  for (const file of ["package.json", "LICENSE", ...FILES]) cpSync(join(installed, file), join(crossSpawn, file));
  const staging = join(packageDir, staged);
  mkdirSync(join(staging, "vendor", "cross-spawn"), { recursive: true });
  writeFileSync(join(staging, "vendor", "cross-spawn", "escape.js"), TSC_OUTPUT);
  return { packageDir, staging, crossSpawn };
}

const fileIn = (f: Fixture, file: string) => join(f.crossSpawn, ...file.split("/"));
const edit = (path: string, change: (text: string) => string) =>
  writeFileSync(path, change(readFileSync(path, "utf8")));
/** REVIEWED, as if someone had reviewed the fixture's cross-spawn as it now is. */
const reviewedAsIs = (f: Fixture) => ({
  ...REVIEWED,
  version: JSON.parse(readFileSync(join(f.crossSpawn, "package.json"), "utf8")).version,
  files: Object.fromEntries(
    FILES.map((file) => [
      file,
      createHash("sha256")
        .update(readFileSync(fileIn(f, file), "utf8"))
        .digest("hex"),
    ]),
  ),
});

describe("inlining cross-spawn's quoting into the SDK", () => {
  it("covers every file it takes from cross-spawn in the reviewed release", () => {
    expect(FILES.sort()).toEqual(["src/util/escape.js", "src/util/validate.js"]);
  });

  it("leaves a self-contained module, the origin's licence and a manifest that names it", async () => {
    const f = fixture();
    await inlineVendored(f.staging, f.packageDir);
    const vendor = join(f.staging, "vendor", "cross-spawn");
    const code = readFileSync(join(vendor, "escape.js"), "utf8");
    expect(code).not.toMatch(/\bfrom\s*["']|\brequire\(\s*["']|\bimport\(/);
    expect(code).not.toContain("__commonJS");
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
    expect(() => module.batchCommand("C:\\100%\\x.cmd")).toThrow(
      expect.objectContaining({ code: "ERR_INVALID_ARG_VALUE" }),
    );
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
      text.replace(`"version": "${REVIEWED.version}"`, `"version": "${UNREVIEWED}"`),
    );
    await expect(inlineVendored(f.staging, f.packageDir)).rejects.toThrow(
      `the SDK resolves cross-spawn@${UNREVIEWED}, but runProcess was reviewed against cross-spawn@${REVIEWED.version}`,
    );
  });

  for (const file of ["src/util/escape.js", "src/util/validate.js"]) {
    it(`refuses ${file} when it differs from the reviewed bytes`, async () => {
      const f = fixture();
      edit(fileIn(f, file), (text) => `${text}\n// patched\n`);
      await expect(inlineVendored(f.staging, f.packageDir)).rejects.toThrow(`(changed: ${file} sha256 `);
    });

    it(`fails loudly when ${file} has moved`, async () => {
      const f = fixture();
      rmSync(fileIn(f, file));
      await expect(inlineVendored(f.staging, f.packageDir)).rejects.toThrow(
        `cross-spawn@${REVIEWED.version} has no ${file} (ENOENT): a file runProcess quotes with has moved or gone`,
      );
    });
  }

  // Past the reviewed-bytes gate (a reviewer updated REVIEWED), the contract
  // check is what catches a change the review missed.
  for (const [what, file, change, said] of [
    [
      "renames a function runProcess calls",
      "src/util/escape.js",
      (text: string) => text.replace("escapeBatchArgument as batchArgument", "escapeBatchArgument as batchArg"),
      "No matching export",
    ],
    [
      "quotes an argument differently",
      "src/util/escape.js",
      (text: string) => text.replace("quoteArgument(arg, '\"\"')", "quoteArgument(arg, '\\\\\"')"),
      'batchArgument("a \\"quoted\\" word") gives',
    ],
    [
      "no longer refuses a line break in an argument",
      "src/util/validate.js",
      (text: string) => text.replace("const lineBreakRegExp = /[\\r\\n]/;", "const lineBreakRegExp = /(?!)/;"),
      'batchArgument("a\\nb") gives',
    ],
    [
      "no longer refuses ^ or % in a batch file's path",
      "src/util/validate.js",
      (text: string) => text.replace("const caretOrPercentRegExp = /[\\^%]/;", "const caretOrPercentRegExp = /(?!)/;"),
      'batchCommand("C:\\\\100%\\\\x.bat") gives',
    ],
    [
      "refuses % but no longer ^ in a batch file's path",
      "src/util/validate.js",
      (text: string) => text.replace("const caretOrPercentRegExp = /[\\^%]/;", "const caretOrPercentRegExp = /[%]/;"),
      'batchCommand("C:\\\\a^b\\\\x.cmd") gives',
    ],
    [
      "is no longer ES modules",
      "src/util/validate.js",
      (text: string) =>
        text.replace(
          "export { assertValidCommand, assertValidArgument };",
          "module.exports = { assertValidCommand, assertValidArgument };",
        ),
      "CommonJS wrappers",
    ],
    [
      "starts to import another module",
      "src/util/escape.js",
      (text: string) => `import "node:path";\n${text}`,
      'imports "node:path"; the vendored module may import only cross-spawn\'s src/util/escape.js and src/util/validate.js',
    ],
  ] as const) {
    it(`fails loudly when cross-spawn ${what}`, async () => {
      const f = fixture();
      edit(fileIn(f, file), change);
      expect(readFileSync(fileIn(f, file), "utf8"), "the case changed nothing").not.toBe(
        readFileSync(join(installed, ...file.split("/")), "utf8"),
      );
      await expect(inlineVendored(f.staging, f.packageDir, reviewedAsIs(f))).rejects.toThrow(said);
    });
  }
});
