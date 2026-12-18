/**
 * Build cross-spawn's own batch-file quoting into the published SDK
 * (ADR-0050). Runs on the staged dist/ after tsc and before it is checked and
 * published (scripts/build-package-dist.mjs --after).
 *
 * tsc leaves dist/vendor/cross-spawn/escape.js importing two files of
 * cross-spawn 8, a devDependency no consumer installs: `src/util/escape.js`
 * (the quoting) and `src/util/validate.js` (what it refuses). 8's `exports`
 * map exports neither, so the SDK's source imports them by their path in
 * node_modules. This step bundles exactly those two files into it, so the
 * published SDK has no runtime dependency, and fails the build loudly when:
 *
 * - the resolved cross-spawn is not the version reviewed below, or any file
 *   it takes differs from the reviewed bytes. A new cross-spawn, even a
 *   patch, stops here until someone has reviewed runProcess and the MCP
 *   launcher as a whole against it and updated REVIEWED (docs/dependencies.md,
 *   "Reviewing a cross-spawn release");
 * - a file moved, or anything imports a file it does not list;
 * - `batchCommand` or `batchArgument` is missing, quotes any of the vectors
 *   below differently, or no longer refuses what the vectors say it refuses.
 *
 * It also writes cross-spawn's LICENSE and a manifest beside the bundled file,
 * so that a consumer's build attributes those bytes, and only those, to
 * cross-spawn (bundle-support.mjs, licenseNoticesPlugin). 8 is ES modules, so
 * the bundle has no CommonJS wrapper to keep in a hook that never calls
 * runProcess; one appearing fails the build.
 */
import { createHash } from "node:crypto";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import { build } from "esbuild";

/**
 * The cross-spawn release runProcess was last reviewed against, as a whole
 * (its lookup, batch-file recognition, how cmd.exe is started, its refusals,
 * and these files' quoting and validation), and the SHA-256 of every file the
 * build takes from it. Changing it is that review's record.
 */
export const REVIEWED = {
  name: "cross-spawn",
  version: "8.0.0",
  files: {
    "src/util/escape.js": "e6968e0e0a1a0d0db022ad6f45887507ee4578d6460ac57ce7c28c5d21b221fc",
    "src/util/validate.js": "5ae0147e85322115c406a36410bf655b1ecc1d4f7edb0db303b3dce9152b7505",
  },
};

/** Where the bundled module lives in dist/, and the files this step must produce. */
const ENTRY = "vendor/cross-spawn/escape.js";
export const required = [ENTRY, "vendor/cross-spawn/LICENSE", "vendor/cross-spawn/package.json"];

/** A vector whose call must throw cross-spawn's refusal, a TypeError with this code. */
const REFUSED = { refused: "ERR_INVALID_ARG_VALUE" };

/**
 * What runProcess relies on, as input and the exact output 8.0.0 gives, or its
 * refusal. The path is quoted as it is, and refused when it holds `^` or `%`
 * (a batch file reading its own path would have cmd.exe expand or drop them)
 * or a line break. Each argument is quoted whole, an embedded quote doubled, a
 * run of backslashes doubled before the closing quote and left alone
 * elsewhere, every `%` neutralized, no metacharacter escaped, and a line
 * break refused. A run of backslashes before an embedded quote goes through
 * the same doubling code; the Windows batch-file tests send generated cases of
 * it through real shims.
 */
const VECTORS = {
  batchCommand: [
    ["C:\\dir with space\\x.cmd", '"C:\\dir with space\\x.cmd"'],
    ["C:\\a&b(c)!d,e;f=g\\x.bat", '"C:\\a&b(c)!d,e;f=g\\x.bat"'],
    ["C:\\100%\\x.bat", REFUSED],
    ["C:\\a^b\\x.cmd", REFUSED],
    ["C:\\dir\\x\n.cmd", REFUSED],
  ],
  batchArgument: [
    ["", '""'],
    ["plain", '"plain"'],
    ['a "quoted" word', '"a ""quoted"" word"'],
    ["a\\b", '"a\\b"'],
    ["end\\", '"end\\\\"'],
    ["end\\\\", '"end\\\\\\\\"'],
    ["%PATH%", '"%%cd:~,%PATH%%cd:~,%"'],
    ["&|<>^()!,;= \t`*?", '"&|<>^()!,;= \t`*?"'],
    ["héllo 😀", '"héllo 😀"'],
    ["a\nb", REFUSED],
    ["a\rb", REFUSED],
  ],
};

function fail(message) {
  throw new Error(`inlining cross-spawn: ${message}`);
}

const sha256 = (text) => createHash("sha256").update(text).digest("hex");

/** The installed cross-spawn the SDK resolves: its root, manifest and the text of each reviewed file. */
function resolveOrigin(packageDir, reviewed) {
  const require = createRequire(join(packageDir, "package.json"));
  let manifestPath;
  try {
    manifestPath = require.resolve(`${reviewed.name}/package.json`);
  } catch (error) {
    fail(`it does not resolve from ${packageDir} (${error.message.split("\n")[0]}); install the SDK's devDependencies`);
  }
  const root = realpathSync(dirname(manifestPath));
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const texts = {};
  for (const file of Object.keys(reviewed.files)) {
    try {
      texts[file] = readFileSync(join(root, ...file.split("/")), "utf8");
    } catch (error) {
      fail(
        `${manifest.name}@${manifest.version} has no ${file} (${error.code}): a file runProcess quotes with has moved or gone, so the build cannot use it; review runProcess against this release`,
      );
    }
  }
  return { root, manifest, texts };
}

/** Load the bundled module and check that it still does what runProcess relies on. */
async function checkContract(bundledPath, version) {
  const module = await import(`${pathToFileURL(bundledPath).href}?check=${Date.now()}`);
  const problems = [];
  for (const [name, vectors] of Object.entries(VECTORS)) {
    if (typeof module[name] !== "function") {
      problems.push(`${name} is ${typeof module[name]}, not a function`);
      continue;
    }
    for (const [input, expected] of vectors) {
      let actual;
      try {
        actual = module[name](input);
      } catch (error) {
        actual =
          error instanceof TypeError && error.code !== undefined ? { refused: error.code } : `<threw ${error.message}>`;
      }
      if (JSON.stringify(actual) !== JSON.stringify(expected)) {
        problems.push(
          `${name}(${JSON.stringify(input)}) gives ${JSON.stringify(actual)}, not ${JSON.stringify(expected)}`,
        );
      }
    }
  }
  if (problems.length > 0) {
    fail(
      `${version} changed what runProcess relies on:\n${problems.join("\n")}\nreview runProcess and the MCP launcher as a whole against it (docs/dependencies.md)`,
    );
  }
}

/** The reviewed file an import names, by its path inside the package, or undefined. */
function vendoredFile(reviewed, specifier) {
  const normalized = specifier.replaceAll("\\", "/");
  return Object.keys(reviewed.files).find((file) => normalized.endsWith(`/${reviewed.name}/${file}`));
}

/** `reviewed` stands for REVIEWED, for tests only. */
export default async function inlineVendored(staging, packageDir, reviewed = REVIEWED) {
  const origin = resolveOrigin(packageDir, reviewed);
  const id = `${origin.manifest.name}@${origin.manifest.version}`;
  if (origin.manifest.name !== reviewed.name) fail(`${origin.root} is ${origin.manifest.name}, not ${reviewed.name}`);
  const changed = Object.entries(reviewed.files)
    .filter(([file, hash]) => sha256(origin.texts[file]) !== hash)
    .map(([file]) => `${file} sha256 ${sha256(origin.texts[file])}`);
  if (origin.manifest.version !== reviewed.version || changed.length > 0) {
    fail(
      `the SDK resolves ${id}${changed.length > 0 ? ` (changed: ${changed.join(", ")})` : ""}, but runProcess was reviewed against ${reviewed.name}@${reviewed.version}. ` +
        'Review runProcess and the MCP launcher as a whole against the new release, then update REVIEWED in packages/sdk/scripts/inline-vendored.mjs (docs/dependencies.md, "Reviewing a cross-spawn release")',
    );
  }

  const entryPath = join(staging, ...ENTRY.split("/"));
  const listed = Object.keys(reviewed.files).join(" and ");
  const result = await build({
    // Fixed logical names rather than file paths, so that the bundle's
    // comments name neither the staging directory nor the install layout.
    stdin: { contents: readFileSync(entryPath, "utf8"), sourcefile: ENTRY, loader: "js" },
    absWorkingDir: packageDir,
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node22",
    legalComments: "none",
    metafile: true,
    write: false,
    logLevel: "silent",
    plugins: [
      {
        name: "hooknostic-vendored",
        setup(pluginBuild) {
          pluginBuild.onResolve({ filter: /.*/ }, (args) => {
            const file = args.namespace === "vendored" ? undefined : vendoredFile(reviewed, args.path);
            if (file !== undefined) return { path: `${reviewed.name}/${file}`, namespace: "vendored" };
            const importer = args.namespace === "vendored" ? args.importer : ENTRY;
            return {
              errors: [
                {
                  text: `${importer} imports ${JSON.stringify(args.path)}; the vendored module may import only ${reviewed.name}'s ${listed}, and they nothing`,
                },
              ],
            };
          });
          pluginBuild.onLoad({ filter: /.*/, namespace: "vendored" }, (args) => ({
            contents: origin.texts[args.path.slice(reviewed.name.length + 1)],
            loader: "js",
          }));
        },
      },
    ],
  }).catch((error) => fail(error.message));
  const inputs = Object.keys(result.metafile.inputs).sort();
  const expectedInputs = [
    ENTRY,
    ...Object.keys(reviewed.files).map((file) => `vendored:${reviewed.name}/${file}`),
  ].sort();
  if (JSON.stringify(inputs) !== JSON.stringify(expectedInputs)) fail(`the bundle read ${inputs.join(", ")}`);
  const output = Object.values(result.metafile.outputs)[0];
  if (output.imports.length > 0)
    fail(`the bundle still imports ${output.imports.map((entry) => entry.path).join(", ")}`);

  // A CommonJS wrapper would stay in every hook a consumer builds, called or
  // not (esbuild cannot tell it is free of side effects); 8 needs none.
  const wrappers = [...result.outputFiles[0].text.matchAll(/__commonJS\(/g)].length;
  if (wrappers !== 0) fail(`the bundle has ${wrappers} CommonJS wrappers; ${id} is no longer ES modules`);
  // An ordinary comment, which a consumer's build drops: the notice that
  // travels is the LICENSE beside this file.
  const header =
    `// ${listed} of ${id} (${origin.manifest.license}; its LICENSE is beside this file),\n` +
    "// built into @hooknostic/sdk by packages/sdk/scripts/inline-vendored.mjs (ADR-0050).\n";
  writeFileSync(entryPath, header + result.outputFiles[0].text);

  const vendorDir = dirname(entryPath);
  writeFileSync(join(vendorDir, "LICENSE"), readFileSync(join(origin.root, "LICENSE"), "utf8"));
  writeFileSync(
    join(vendorDir, "package.json"),
    `${JSON.stringify(
      {
        name: "@hooknostic/sdk-vendored-cross-spawn",
        version: origin.manifest.version,
        private: true,
        description: `${listed} of ${id}, built into @hooknostic/sdk by its build (ADR-0050); not a package of its own`,
        license: origin.manifest.license,
        type: "module",
        hooknostic: { vendored: id },
      },
      null,
      2,
    )}\n`,
  );

  await checkContract(entryPath, id);
}
