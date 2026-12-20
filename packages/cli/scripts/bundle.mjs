#!/usr/bin/env node
/**
 * Build the publishable `hooknostic` package.
 *
 * The adapters/core/runtime remain internal, so the CLI must be self-contained:
 *
 *   dist/index.js         programmatic API with core + adapters inlined
 *                         (esbuild stays external: it runs at build time)
 *   dist/main.js          the command's own entry, which alone takes over
 *                         its process; it shares index.js's code through
 *                         dist/chunk-*.js rather than duplicating it
 *   dist/hooknostic.mjs   the binary, importing ./main.js
 *   dist/shims/<id>.mjs   each adapter's runtime shim with @hooknostic/runtime
 *                         inlined and @hooknostic/sdk (root and /schemas)
 *                         external, so a built artifact carries exactly one
 *                         SDK/zod copy
 *   dist/types/**         declarations for this package plus the workspace
 *                         sources its API exposes, with internal specifiers
 *                         rewritten to relative paths; dist/index.d.ts
 *                         re-exports the CLI entry
 */
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

import { buildDist, exportProblems } from "../../../scripts/dist-output.mjs";
import { createRequireBanner, licenseNoticesPlugin } from "../../core/src/bundle-support.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const packageDir = resolve(here, "..");
const require = createRequire(import.meta.url);
const agentPluginRequire = createRequire(resolve(packageDir, "../agent-plugin/package.json"));
const yamlBrowser = resolve(dirname(agentPluginRequire.resolve("yaml/package.json")), "browser/index.js");

/** Native adapter shims and the standalone Agent Plugins protocol command. */
const SHIMS = {
  "agent-plugins": resolve(packageDir, "../runtime/src/agent-plugins.ts"),
  claude: resolve(packageDir, "../adapter-claude/src/shim.ts"),
  "claude-bridge": resolve(packageDir, "../adapter-claude/src/bridge-shim.ts"),
  codex: resolve(packageDir, "../adapter-codex/src/shim.ts"),
  "codex-bridge": resolve(packageDir, "../adapter-codex/src/bridge-shim.ts"),
  copilot: resolve(packageDir, "../adapter-copilot/src/shim.ts"),
  opencode: resolve(packageDir, "../adapter-opencode/src/shim.ts"),
  pi: resolve(packageDir, "../adapter-pi/src/shim.ts"),
};

/** Bare specifiers of workspace packages that are not published. */
const internalSpecifier = () => /(["'])@hooknostic\/(agent-plugin|core|runtime|adapter-[a-z]+)(\/[^"']*)?\1/g;

/** Fail the bundle; thrown, so the lock and staging directory are released first. */
function fail(message) {
  throw new Error(message);
}

async function walk(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const nested = await Promise.all(
    entries.map((entry) => (entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)])),
  );
  return nested.flat();
}

const node = {
  format: "esm",
  platform: "node",
  target: "node22",
  logLevel: "warning",
  legalComments: "eof",
  // Lists each output's exports, checked once the license pass has rewritten them.
  metafile: true,
};

/** Outputs besides the entries package.json declares that must be built, in publishing order. */
const REQUIRED = ["main.js", "hooknostic.mjs", ...Object.keys(SHIMS).map((id) => `shims/${id}.mjs`)];

// Everything is built into a staging directory, checked, and published under
// the package's build lock, the entry points last (scripts/dist-output.mjs).
let declarationCount = 0;
try {
  await buildDist(
    packageDir,
    async (out) => {
      // 1. Programmatic entry: everything imported is inlined except esbuild.
      //    cross-spawn is a registry dependency resolved by the projector at build
      //    time and bundled into its emitted MCP launcher, not into this entry.
      //    Inlined CommonJS
      //    dependencies (npm-package-arg and its tree) `require` Node builtins; in
      //    ESM output esbuild routes those through a `__require` shim that throws
      //    unless a top-level `require` exists, so the banner provides one.
      //    The command's own entry, main.js, is built beside it and shares its code
      //    through chunks in dist/ itself, where `./shims/` still resolves: only
      //    the command takes over its process, so `main` is not the package's to
      //    export (#193).
      const entries = await build({
        ...node,
        bundle: true,
        entryPoints: { index: join(packageDir, "src/index.ts"), main: join(packageDir, "src/main.ts") },
        outdir: out,
        splitting: true,
        chunkNames: "chunk-[hash]",
        external: ["esbuild"],
        alias: { yaml: yamlBrowser },
        plugins: [licenseNoticesPlugin({ noticeFile: join(out, "THIRD_PARTY_NOTICES.txt") })],
        banner: {
          js: createRequireBanner,
        },
      });

      // An output that is neither index.js nor main.js and that no output
      // imports, statically or dynamically, is dead: code splitting makes an
      // entry of every import() target it sees, even in code it then drops.
      // The SDK's runProcess loads its inlined quoting that way (ADR-0050),
      // and the CLI never calls it. Removing one can leave another
      // unimported, so until none is left.
      const workingDir = realpathSync(process.cwd());
      const configured = new Set(
        [join(packageDir, "src/index.ts"), join(packageDir, "src/main.ts")].map((path) =>
          relative(workingDir, path).split("\\").join("/"),
        ),
      );
      for (let removed = true; removed;) {
        removed = false;
        const outputs = entries.metafile.outputs;
        const imported = new Set(Object.values(outputs).flatMap(({ imports }) => imports.map(({ path }) => path)));
        for (const [output, { entryPoint }] of Object.entries(outputs)) {
          if (configured.has(entryPoint) || imported.has(output) || !output.endsWith(".js")) continue;
          await rm(resolve(workingDir, output));
          delete outputs[output];
          removed = true;
        }
      }

      // 2. Binary: transpile only; it imports ./main.js.
      const binary = await build({
        ...node,
        bundle: false,
        entryPoints: [join(packageDir, "src/bin.ts")],
        outfile: join(out, "hooknostic.mjs"),
      });

      // 3. Adapter shims.
      const shims = await build({
        ...node,
        bundle: true,
        entryPoints: SHIMS,
        outdir: join(out, "shims"),
        outExtension: { ".js": ".mjs" },
        // The runtime validates effects through the /schemas subpath; both entries
        // resolve from the consuming project's SDK at artifact build time.
        external: ["@hooknostic/sdk", "@hooknostic/sdk/schemas"],
        plugins: [licenseNoticesPlugin()],
      });
      for (const id of Object.keys(SHIMS)) {
        const code = await readFile(join(out, "shims", `${id}.mjs`), "utf8");
        const leaked = [...code.matchAll(/\bfrom\s+"(@hooknostic\/(?!sdk(?:\/schemas)?")[^"]*)"/g)].map((m) => m[1]);
        if (leaked.length > 0) fail(`dist/shims/${id}.mjs still imports ${leaked.join(", ")}`);
        // esbuild emits this shim when a CommonJS dependency is inlined into ESM
        // output. Such a bundle throws `Dynamic require of "fs" is not supported`
        // the moment Node imports it, so a shim that needs it has pulled in a
        // build-time dependency (typically esbuild, via @hooknostic/core) that a
        // dependency-free runtime artifact must not carry.
        if (code.includes('Dynamic require of "')) {
          fail(
            `dist/shims/${id}.mjs bundles a CommonJS dependency; keep the shim's value imports on @hooknostic/sdk and @hooknostic/runtime`,
          );
        }
      }
      // Each output still declares the exports esbuild reported for it: a
      // chunk torn down to its license notices declares none. Metafile paths
      // are relative to the working directory as esbuild resolved it.
      const missingExports = [entries, binary, shims].flatMap((result) =>
        Object.entries(result.metafile.outputs).flatMap(([output, { exports }]) =>
          exports?.length ? exportProblems(resolve(workingDir, output), exports) : [],
        ),
      );
      if (missingExports.length > 0) fail(missingExports.join("\n"));

      // 4. Declarations.
      const typesRoot = join(out, "types");
      const tsc = spawnSync(
        process.execPath,
        [
          join(dirname(require.resolve("@typescript/native/package.json")), "bin", "tsc"),
          "-p",
          join(packageDir, "tsconfig.types.json"),
          "--outDir",
          typesRoot,
        ],
        { stdio: "inherit" },
      );
      if (tsc.status !== 0) fail("declaration emit failed");

      const declarations = (await walk(typesRoot)).filter((file) => file.endsWith(".d.ts"));
      for (const file of declarations) {
        const original = await readFile(file, "utf8");
        const rewritten = original.replace(internalSpecifier(), (_match, quote, name, subpath) => {
          const entry = subpath ? subpath.slice(1) : "index";
          const target = join(typesRoot, "packages", name, "src", `${entry}.js`);
          let specifier = relative(dirname(file), target).split("\\").join("/");
          if (!specifier.startsWith(".")) specifier = `./${specifier}`;
          return `${quote}${specifier}${quote}`;
        });
        if (rewritten !== original) await writeFile(file, rewritten, "utf8");
        if (internalSpecifier().test(rewritten)) {
          fail(
            `dist/types/${relative(typesRoot, file).split("\\").join("/")} still references an internal workspace package`,
          );
        }
      }
      const cliEntry = join(typesRoot, "packages/cli/src/index.d.ts");
      if (!declarations.includes(cliEntry)) fail("expected dist/types/packages/cli/src/index.d.ts to be emitted");
      await writeFile(join(out, "index.d.ts"), 'export * from "./types/packages/cli/src/index.js";\n', "utf8");
      declarationCount = declarations.length;
    },
    { required: REQUIRED },
  );
} catch (error) {
  console.error(`hooknostic bundle: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}

console.log(
  `hooknostic bundle: dist/index.js, dist/main.js, dist/hooknostic.mjs, dist/shims/{${Object.keys(SHIMS).join(",")}}.mjs, ${declarationCount} declaration files`,
);
