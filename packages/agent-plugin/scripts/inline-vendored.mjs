/**
 * Build npm arborist's own `dep-valid` into the published
 * @hooknostic/agent-plugin (ADR-0050). Runs on the staged dist/ after tsc and
 * before it is checked and published (scripts/build-package-dist.mjs
 * --after), as the SDK's step does for cross-spawn.
 *
 * tsc leaves dist/vendor/arborist/dep-valid.js importing `lib/dep-valid.js`
 * of @npmcli/arborist, taken from the copy bundled in the devDependency
 * `npm-12` that no consumer installs (a separate @npmcli/arborist dependency
 * resolved a vulnerable tar 7.x tree; docs/dependencies.md, 2026-12-19). This
 * step bundles that file and the `lib/from-path.js` it requires into it, so
 * the published package installs no arborist, and fails the build loudly
 * when:
 *
 * - the resolved arborist is not the version reviewed below, or any file it
 *   takes differs from the reviewed bytes. A new arborist, even a patch,
 *   stops here until someone has reviewed the runtime package check against
 *   it and updated REVIEWED (docs/dependencies.md, "Reviewing an arborist
 *   release");
 * - a file moved, or anything requires a module it does not list;
 * - the `semver` or `npm-package-arg` this package depends on, which the
 *   bundle hands to arborist's files in place of arborist's own, falls
 *   outside the range arborist declares for it;
 * - `depValid` decides any of the vectors below differently.
 *
 * arborist is CommonJS and this package is ES modules. The bundle keeps
 * arborist's two files as they are and gives their `require` of `semver`,
 * `npm-package-arg` and `node:path` the modules this package imports, through
 * one bridge module, so the output imports only those three, as ES modules.
 * It also writes arborist's LICENSE.md and a manifest beside the bundled file,
 * so that a build that bundles this package attributes those bytes, and only
 * those, to arborist (packages/core/src/bundle-support.mjs).
 */
import { createHash } from "node:crypto";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import { build } from "esbuild";
import semver from "semver";
import { parse } from "yaml";

/**
 * The arborist release the runtime package check was last reviewed against,
 * and the SHA-256 of every file the build takes from it. Changing it is that
 * review's record.
 */
export const REVIEWED = {
  name: "@npmcli/arborist",
  version: "10.0.5",
  files: {
    "lib/dep-valid.js": "10d58dfb42236333c0f6f68f44e7ba51264927da27acaea3472a2dde91d1c4ed",
    "lib/from-path.js": "e0d196140ccb9315ccf206fd77364d1428738dfc56320bf51cd04e58801203fb",
  },
};

/** The modules arborist's files may require, each given this package's own copy. */
const SHARED = ["semver", "npm-package-arg", "node:path"];

/** Where the bundled module lives in dist/, and the files this step must produce. */
const ENTRY = "vendor/arborist/dep-valid.js";
export const required = [ENTRY, "vendor/arborist/LICENSE.md", "vendor/arborist/package.json"];

const COMMIT = "a".repeat(40);
const OTHER_COMMIT = "b".repeat(40);
const registry = (version) => ({ version, resolved: `https://registry.npmjs.org/x/-/x-${version}.tgz` });
const git = (version, repo = "o/x", commit = COMMIT) => ({
  version,
  resolved: `git+ssh://git@github.com/${repo}.git#${commit}`,
});

/**
 * What the runtime package check relies on: a lock entry for `x`, the spec
 * that depends on it, the spec the lockfile records for that edge, the
 * verdict arborist 10.0.5 gives, and the edge's `acceptDependencies` range,
 * if any. Loose semver without prereleases, a registry resolution for a
 * dist-tag, the exact URL for a tarball, the same repository (and commit, or
 * `#semver:` range) for git, since arborist 9.8.0 a git ref equal to the one
 * the lockfile recorded, and a version the accepted range allows.
 */
const VECTORS = [
  ["^1.0.0", registry("1.2.0"), undefined, true],
  ["^1.0.0", registry("1.1.0-beta.1"), undefined, false],
  ["01.2.3", registry("1.2.3"), undefined, true],
  ["*", registry("3.0.0-rc.1"), undefined, true],
  ["npm:y@^2", registry("2.1.0"), undefined, true],
  ["npm:y@^2", registry("3.0.0"), undefined, false],
  ["latest", registry("9.9.9"), undefined, true],
  ["latest", { version: "9.9.9" }, undefined, false],
  ["https://example.com/x.tgz", { version: "1.0.0", resolved: "https://example.com/x.tgz" }, undefined, true],
  ["https://example.com/x.tgz", { version: "1.0.0", resolved: "https://example.com/y.tgz" }, undefined, false],
  ["github:o/x#v2", git("1.0.0"), "github:o/x#v2", true],
  ["github:o/x#v2", git("1.0.0", "o/y"), "github:o/x#v2", false],
  ["github:o/x#v2", git("1.0.0"), "github:o/x#v1", false],
  [`github:o/x#${COMMIT}`, git("1.0.0"), undefined, true],
  [`github:o/x#${OTHER_COMMIT}`, git("1.0.0"), undefined, false],
  ["github:o/x#semver:^1", git("1.4.0"), undefined, true],
  ["github:o/x#semver:^2", git("1.4.0"), undefined, false],
  ["^1.0.0", registry("2.0.0"), undefined, false],
  ["^1.0.0", registry("2.0.0"), undefined, true, "^2.0.0"],
];

function fail(message) {
  throw new Error(`inlining @npmcli/arborist: ${message}`);
}

const sha256 = (text) => createHash("sha256").update(text).digest("hex");

/** The installed package `name` resolves to from `packageDir`: its root and manifest. */
function resolvePackage(packageDir, name) {
  const require = createRequire(join(packageDir, "package.json"));
  let manifestPath;
  try {
    manifestPath = require.resolve(`${name}/package.json`);
  } catch (error) {
    fail(
      `${name} does not resolve from ${packageDir} (${error.message.split("\n")[0]}); install agent-plugin's devDependencies`,
    );
  }
  const root = realpathSync(dirname(manifestPath));
  return { root, manifest: JSON.parse(readFileSync(join(root, "package.json"), "utf8")) };
}

/** The devDependency whose bundled arborist is the origin; the lockfile pins its version. */
const ORIGIN_HOST = "npm-12";

/** The installed arborist: its root, manifest and the text of each reviewed file. */
function resolveOrigin(packageDir, reviewed) {
  const host = resolvePackage(packageDir, ORIGIN_HOST);
  const root = join(host.root, "node_modules", ...reviewed.name.split("/"));
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  } catch (error) {
    fail(
      `${ORIGIN_HOST}@${host.manifest.version} does not bundle ${reviewed.name} (${error.code ?? error.message}); install agent-plugin's devDependencies`,
    );
  }
  const texts = {};
  for (const file of Object.keys(reviewed.files)) {
    try {
      texts[file] = readFileSync(join(root, ...file.split("/")), "utf8");
    } catch (error) {
      fail(
        `${manifest.name}@${manifest.version} has no ${file} (${error.code}): a file the runtime package check uses has moved or gone, so the build cannot use it; review the check against this release`,
      );
    }
  }
  return { root, manifest, texts };
}

/**
 * The catalog pin lets Renovate track upstream @npmcli/arborist releases
 * without installing its dependency tree; the bundled copy agent-plugin
 * actually builds in must satisfy it.
 */
function checkCatalogPin(packageDir, manifest) {
  const workspace = join(packageDir, "..", "..", "pnpm-workspace.yaml");
  let pin;
  try {
    pin = parse(readFileSync(workspace, "utf8"))?.catalog?.["@npmcli/arborist"];
  } catch (error) {
    fail(`cannot read the arborist tracking pin from ${workspace} (${error.code ?? error.message})`);
  }
  if (typeof pin !== "string")
    fail(`pnpm-workspace.yaml has no @npmcli/arborist catalog pin for the reviewed arborist`);
  const range = semver.validRange(pin);
  if (range === null || range === "*") {
    fail(`pnpm-workspace.yaml's @npmcli/arborist pin ${JSON.stringify(pin)} must be a constrained semver range`);
  }
  if (!semver.satisfies(manifest.version, pin)) {
    fail(
      `${manifest.name}@${manifest.version} is bundled by ${ORIGIN_HOST}, but the pnpm-workspace.yaml catalog pin is ${pin}; review the new arborist release and update REVIEWED once npm-12 bundles it (docs/dependencies.md, "Reviewing an arborist release")`,
    );
  }
}

/** An arborist `Node` pair for one vector: the locked `x`, and the root that depends on it. */
function edge(spec, entry, lockedSpec) {
  const packages = { "": { dependencies: lockedSpec === undefined ? {} : { x: lockedSpec } } };
  const root = { realpath: "/", meta: { data: { packages } } };
  return {
    child: {
      name: "x",
      version: entry.version,
      resolved: entry.resolved,
      package: { version: entry.version },
      isLink: false,
      realpath: "/node_modules/x",
    },
    requestor: {
      location: "",
      realpath: "/",
      root,
      edgesOut: new Map([["x", { name: "x" }]]),
      installLinks: false,
      errors: [],
    },
    spec,
  };
}

/** Load the bundled module and check that it still decides as the runtime package check relies on. */
async function checkContract(bundledPath, id) {
  const module = await import(`${pathToFileURL(bundledPath).href}?check=${Date.now()}`);
  if (typeof module.depValid !== "function") fail(`${id}: depValid is ${typeof module.depValid}, not a function`);
  const problems = [];
  for (const [spec, entry, lockedSpec, expected, accept] of VECTORS) {
    const { child, requestor } = edge(spec, entry, lockedSpec);
    let actual;
    try {
      actual = module.depValid(child, spec, accept, requestor);
    } catch (error) {
      actual = `<threw ${error.message}>`;
    }
    if (actual !== expected) {
      problems.push(
        `depValid(${JSON.stringify(spec)} against ${JSON.stringify(entry)}${lockedSpec === undefined ? "" : `, locked from ${JSON.stringify(lockedSpec)}`}${accept === undefined ? "" : `, accepting ${accept}`}) gives ${JSON.stringify(actual)}, not ${expected}`,
      );
    }
  }
  if (problems.length > 0) {
    fail(
      `${id} changed what the runtime package check relies on:\n${problems.join("\n")}\nreview the check against it (docs/dependencies.md)`,
    );
  }
}

/** The reviewed file an import names, by its path inside the package, or undefined. */
function vendoredFile(reviewed, specifier, importer) {
  const normalized = specifier.replaceAll("\\", "/");
  if (importer !== undefined && normalized.startsWith("./")) {
    const file = `${dirname(importer)}/${normalized.slice(2)}`;
    return Object.hasOwn(reviewed.files, file) ? file : undefined;
  }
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
      `agent-plugin resolves ${id}${changed.length > 0 ? ` (changed: ${changed.join(", ")})` : ""}, but the runtime package check was reviewed against ${reviewed.name}@${reviewed.version}. ` +
        'Review the check against the new release, then update REVIEWED in packages/agent-plugin/scripts/inline-vendored.mjs (docs/dependencies.md, "Reviewing an arborist release")',
    );
  }
  checkCatalogPin(packageDir, origin.manifest);
  // The bundle hands arborist this package's own semver and npm-package-arg:
  // each must be one arborist accepts.
  for (const name of SHARED.filter((name) => !name.startsWith("node:"))) {
    const range = origin.manifest.dependencies?.[name];
    const { manifest } = resolvePackage(packageDir, name);
    if (range === undefined || !semver.satisfies(manifest.version, range)) {
      fail(
        `${id} ${range === undefined ? `no longer depends on ${name}` : `requires ${name} ${range}`}, but agent-plugin gives it ${name}@${manifest.version}; align agent-plugin's dependency with arborist's`,
      );
    }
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
            if (args.namespace === "bridge") return { path: args.path, external: true };
            if (args.namespace === "vendored" && SHARED.includes(args.path)) {
              return { path: args.path, namespace: "shared" };
            }
            if (args.namespace === "shared" && args.path === "bridge") return { path: "bridge", namespace: "bridge" };
            const importer = args.namespace === "vendored" ? args.importer.slice(reviewed.name.length + 1) : undefined;
            const file = vendoredFile(reviewed, args.path, importer);
            if (file !== undefined) return { path: `${reviewed.name}/${file}`, namespace: "vendored" };
            return {
              errors: [
                {
                  text: `${args.namespace === "vendored" ? args.importer : ENTRY} imports ${JSON.stringify(args.path)}; the vendored module may import only ${reviewed.name}'s ${listed}, and they only ${SHARED.join(", ")}`,
                },
              ],
            };
          });
          pluginBuild.onLoad({ filter: /.*/, namespace: "vendored" }, (args) => ({
            contents: origin.texts[args.path.slice(reviewed.name.length + 1)],
            loader: "js",
          }));
          // CommonJS `require(name)` of a module this package imports as ES.
          pluginBuild.onLoad({ filter: /.*/, namespace: "shared" }, (args) => ({
            contents: `module.exports = require("bridge").modules[${JSON.stringify(args.path)}];`,
            loader: "js",
          }));
          pluginBuild.onLoad({ filter: /.*/, namespace: "bridge" }, () => ({
            contents:
              SHARED.map((name, index) =>
                name.startsWith("node:")
                  ? `import * as m${index} from ${JSON.stringify(name)};`
                  : `import m${index} from ${JSON.stringify(name)};`,
              ).join("\n") +
              `\nexport const modules = { ${SHARED.map((name, index) => `${JSON.stringify(name)}: m${index}`).join(", ")} };\n`,
            loader: "js",
          }));
        },
      },
    ],
  }).catch((error) => fail(error.message));
  const inputs = Object.keys(result.metafile.inputs).sort();
  const expectedInputs = [
    ENTRY,
    "bridge:bridge",
    ...SHARED.map((name) => `shared:${name}`),
    ...Object.keys(reviewed.files).map((file) => `vendored:${reviewed.name}/${file}`),
  ].sort();
  if (JSON.stringify(inputs) !== JSON.stringify(expectedInputs)) fail(`the bundle read ${inputs.join(", ")}`);
  const output = Object.values(result.metafile.outputs)[0];
  const imports = output.imports.map((entry) => entry.path).sort();
  if (JSON.stringify(imports) !== JSON.stringify([...SHARED].sort())) {
    fail(`the bundle imports ${imports.join(", ")}, not exactly ${SHARED.join(", ")}`);
  }
  // A `require` or `import()` of a name computed at run time is not in the
  // metafile; esbuild leaves its run-time require helper (or the import) in.
  const dynamic = /\bvar __require\b|\btypeof require\b|\bimport\s*\(/.exec(result.outputFiles[0].text);
  if (dynamic !== null) {
    fail(
      `the bundle loads a module it cannot name at build time (${dynamic[0]}); the vendored module may load only ${SHARED.join(", ")}`,
    );
  }

  // An ordinary comment; the notice that travels is the LICENSE.md beside this file.
  const header =
    `// ${listed} of ${id} (${origin.manifest.license}; its LICENSE.md is beside this file),\n` +
    "// built into @hooknostic/agent-plugin by packages/agent-plugin/scripts/inline-vendored.mjs (ADR-0050).\n";
  writeFileSync(entryPath, header + result.outputFiles[0].text);

  const vendorDir = dirname(entryPath);
  writeFileSync(join(vendorDir, "LICENSE.md"), readFileSync(join(origin.root, "LICENSE.md"), "utf8"));
  writeFileSync(
    join(vendorDir, "package.json"),
    `${JSON.stringify(
      {
        name: "@hooknostic/agent-plugin-vendored-arborist",
        version: origin.manifest.version,
        private: true,
        description: `${listed} of ${id}, built into @hooknostic/agent-plugin by its build (ADR-0050); not a package of its own`,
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
