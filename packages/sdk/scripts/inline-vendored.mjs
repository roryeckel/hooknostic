/**
 * Build cross-spawn's own batch-file quoting into the published SDK
 * (ADR-0050). Runs on the staged dist/ after tsc and before it is checked and
 * published (scripts/build-package-dist.mjs --after).
 *
 * tsc leaves dist/vendor/cross-spawn/escape.js importing
 * `cross-spawn/lib/util/escape.js`, a devDependency no consumer installs. This
 * step bundles that one file of the package into it, so the published SDK has
 * no runtime dependency, and fails the build loudly when:
 *
 * - the resolved cross-spawn is not the version reviewed below, or its file
 *   differs from the reviewed bytes. A new cross-spawn, even a patch, stops
 *   here until someone has reviewed runProcess and the MCP launcher as a
 *   whole against it and updated REVIEWED (docs/dependencies.md, "Reviewing
 *   a cross-spawn release");
 * - the file moved, or imports anything (it is bundled alone);
 * - `batchCommand` or `batchArgument` is missing, or quotes any of the
 *   vectors below differently, or no longer throws for a line break.
 *
 * It also writes cross-spawn's LICENSE and a manifest beside the bundled file,
 * so that a consumer's build attributes those bytes, and only those, to
 * cross-spawn (bundle-support.mjs, licenseNoticesPlugin), and marks the
 * CommonJS wrapper pure, so that a hook that never calls runProcess carries
 * none of it.
 */
import { createHash } from "node:crypto";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import { build } from "esbuild";

/**
 * The cross-spawn release runProcess was last reviewed against, as a whole:
 * its lookup, batch-file recognition, how cmd.exe is started, its refusals,
 * and this file's quoting. Changing it is that review's record.
 */
export const REVIEWED = {
  name: "cross-spawn",
  version: "7.1.2",
  file: "lib/util/escape.js",
  sha256: "7009f31c0a9a8a40efd61445b79558de47da9dc8c30b405c02d8b49902d649f7",
};

/** Where the bundled module lives in dist/, and the files this step must produce. */
const ENTRY = "vendor/cross-spawn/escape.js";
export const required = [ENTRY, "vendor/cross-spawn/LICENSE", "vendor/cross-spawn/package.json"];

/**
 * What runProcess relies on, as input and the exact output 7.1.2 gives: the
 * path quoted with `%` neutralized; each argument quoted whole, an embedded
 * quote doubled, a run of backslashes doubled before the closing quote and
 * left alone elsewhere, every `%` neutralized, and no metacharacter escaped.
 * A run of backslashes before an embedded quote goes through the same doubling
 * code; the Windows batch-file tests send generated cases of it through real
 * shims.
 */
const VECTORS = {
  batchCommand: [
    ["C:\\dir with space\\x.cmd", '"C:\\dir with space\\x.cmd"'],
    ["C:\\a&b^c\\100%\\x.bat", '"C:\\a&b^c\\100%%cd:~,%\\x.bat"'],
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
  ],
};

function fail(message) {
  throw new Error(`inlining cross-spawn: ${message}`);
}

const sha256 = (text) => createHash("sha256").update(text).digest("hex");

/** The installed cross-spawn the SDK resolves: its root, manifest and the file runProcess uses. */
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
  const filePath = join(root, ...reviewed.file.split("/"));
  let text;
  try {
    text = readFileSync(filePath, "utf8");
  } catch (error) {
    fail(
      `${manifest.name}@${manifest.version} has no ${reviewed.file} (${error.code}): the file runProcess quotes with has moved or gone, so the build cannot use it; review runProcess against this release`,
    );
  }
  return { root, manifest, filePath, text };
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
        actual = `<threw ${error.message}>`;
      }
      if (actual !== expected) {
        problems.push(
          `${name}(${JSON.stringify(input)}) is ${JSON.stringify(actual)}, not ${JSON.stringify(expected)}`,
        );
      }
    }
    // runProcess refuses a line break before quoting; the quoting must not
    // carry one either, whatever calls it.
    let threw = false;
    try {
      module[name]("a\nb");
    } catch (error) {
      threw = error instanceof TypeError;
    }
    if (!threw) problems.push(`${name}("a\\nb") does not throw a TypeError`);
  }
  if (problems.length > 0) {
    fail(
      `${version} changed what runProcess relies on:\n${problems.join("\n")}\nreview runProcess and the MCP launcher as a whole against it (docs/dependencies.md)`,
    );
  }
}

/** `reviewed` stands for REVIEWED, for tests only. */
export default async function inlineVendored(staging, packageDir, reviewed = REVIEWED) {
  const origin = resolveOrigin(packageDir, reviewed);
  const id = `${origin.manifest.name}@${origin.manifest.version}`;
  if (origin.manifest.name !== reviewed.name) fail(`${origin.root} is ${origin.manifest.name}, not ${reviewed.name}`);
  if (origin.manifest.version !== reviewed.version || sha256(origin.text) !== reviewed.sha256) {
    fail(
      `the SDK resolves ${id} (${reviewed.file} sha256 ${sha256(origin.text)}), but runProcess was reviewed against ${reviewed.name}@${reviewed.version} (sha256 ${reviewed.sha256}). ` +
        'Review runProcess and the MCP launcher as a whole against the new release, then update REVIEWED in packages/sdk/scripts/inline-vendored.mjs (docs/dependencies.md, "Reviewing a cross-spawn release")',
    );
  }

  const entryPath = join(staging, ...ENTRY.split("/"));
  const specifier = `${reviewed.name}/${reviewed.file}`;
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
          pluginBuild.onResolve({ filter: /.*/ }, (args) =>
            args.namespace !== "vendored" && args.path === specifier
              ? { path: specifier, namespace: "vendored" }
              : {
                  errors: [
                    {
                      text: `${args.namespace === "vendored" ? specifier : ENTRY} imports ${JSON.stringify(args.path)}; the vendored module may import only ${specifier}, alone`,
                    },
                  ],
                },
          );
          pluginBuild.onLoad({ filter: /.*/, namespace: "vendored" }, () => ({
            contents: origin.text,
            loader: "js",
          }));
        },
      },
    ],
  }).catch((error) => fail(error.message));
  const inputs = Object.keys(result.metafile.inputs).sort();
  const expectedInputs = [ENTRY, `vendored:${specifier}`].sort();
  if (JSON.stringify(inputs) !== JSON.stringify(expectedInputs)) fail(`the bundle read ${inputs.join(", ")}`);
  const output = Object.values(result.metafile.outputs)[0];
  if (output.imports.length > 0)
    fail(`the bundle still imports ${output.imports.map((entry) => entry.path).join(", ")}`);

  // esbuild cannot tell that its CommonJS wrapper is free of side effects
  // when a consumer's build bundles this file again, and would keep it in
  // every hook; marked pure, it goes wherever runProcess is unused.
  const wrappers = [...result.outputFiles[0].text.matchAll(/= __commonJS\(/g)].length;
  if (wrappers !== 1) fail(`the bundle has ${wrappers} CommonJS wrappers, not one`);
  // An ordinary comment, which a consumer's build drops: the notice that
  // travels is the LICENSE beside this file.
  const header =
    `// ${reviewed.file} of ${id} (${origin.manifest.license}; its LICENSE is beside this file),\n` +
    "// built into @hooknostic/sdk by packages/sdk/scripts/inline-vendored.mjs (ADR-0050).\n";
  const code = header + result.outputFiles[0].text.replace("= __commonJS(", "= /* @__PURE__ */ __commonJS(");
  writeFileSync(entryPath, code);

  const vendorDir = dirname(entryPath);
  writeFileSync(join(vendorDir, "LICENSE"), readFileSync(join(origin.root, "LICENSE"), "utf8"));
  writeFileSync(
    join(vendorDir, "package.json"),
    `${JSON.stringify(
      {
        name: "@hooknostic/sdk-vendored-cross-spawn",
        version: origin.manifest.version,
        private: true,
        description: `${reviewed.file} of ${id}, built into @hooknostic/sdk by its build (ADR-0050); not a package of its own`,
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
