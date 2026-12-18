import { readdir, readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { cwd } from "node:process";
import { TextEncoder } from "node:util";

// Node >=22.13 supplies getBuiltinModule. Avoid an extra top-level import
// binding: esbuild cannot rename banner identifiers when rebundling an artifact.
// It does reserve `require`, renaming bundled source bindings as needed.
export const createRequireBanner =
  'const require = globalThis.process.getBuiltinModule("node:module").createRequire(import.meta.url);';

async function manifestAt(directory) {
  try {
    return JSON.parse(await readFile(join(directory, "package.json"), "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  }
}

const LICENSE_FILE = /^(licen[cs]e|copying|notice|copyright)(?:[._-].*)?$/i;
const NOTICE_FILE = /^notice(?:[._-].*)?$/i;

async function licenseText(directory, accept = () => true) {
  const names = (await readdir(directory, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && LICENSE_FILE.test(entry.name) && accept(entry.name))
    .map((entry) => entry.name)
    .sort();
  const parts = await Promise.all(
    names.map(
      async (name) => `${name}\n${(await readFile(join(directory, name), "utf8")).replaceAll("\r\n", "\n").trim()}`,
    ),
  );
  return parts.join("\n\n");
}

async function packageNotice(input, workingDir, cache) {
  if (input.startsWith("<")) return [];
  const absolute = resolve(workingDir, input);
  const dependency = /[/\\]node_modules[/\\]/.test(absolute);
  let directory = dirname(absolute);
  while (directory !== dirname(directory)) {
    // Some packages (e.g. zod/v3) have nested manifests that only set module type.
    const manifest = await manifestAt(directory);
    if (manifest?.name) {
      const own = manifest.name === "hooknostic" || manifest.name.startsWith("@hooknostic/");
      if (!dependency && !own) return []; // authored source retains its legal comments
      if (!cache.has(directory)) {
        // A Hooknostic package's NOTICE (the code it translated from another
        // project, ADR-0050) is an entry of its own, so that the packages
        // sharing one licence text still share one copy of it.
        let text = await licenseText(directory, (name) => !own || !NOTICE_FILE.test(name));
        if (!text && own) {
          // Private workspace libraries use the root license. Published packages
          // have their own LICENSE; never search an installed consumer's parents.
          const root = resolve(directory, "../..");
          if ((await manifestAt(root))?.name === "hooknostic-monorepo") text = await licenseText(root);
        }
        if (!text)
          throw new Error(
            `Bundled dependency ${manifest.name}@${manifest.version} has no license/notice file; supply its redistribution notice before bundling.`,
          );
        // A package's code that a Hooknostic package's build inlined sits under
        // a manifest of the Hooknostic package's own, beside the origin's
        // LICENSE, and names its origin (packages/sdk/scripts/inline-vendored.mjs).
        const vendored =
          own && typeof manifest.hooknostic?.vendored === "string" ? manifest.hooknostic.vendored : undefined;
        const id = vendored ?? `${manifest.name}@${manifest.version}`;
        const notice = own ? await licenseText(directory, (name) => NOTICE_FILE.test(name)) : "";
        // A NOTICE may concern only some of the package's files (`hooknostic.notice`,
        // paths from the package root); then it goes only where they have bytes.
        const scope =
          own && Array.isArray(manifest.hooknostic?.notice) ? new Set(manifest.hooknostic.notice) : undefined;
        cache.set(directory, { license: { id, text }, notice: notice ? { id, text: notice } : undefined, scope });
      }
      const { license, notice, scope } = cache.get(directory);
      const file = relative(directory, absolute).split(sep).join("/");
      return notice !== undefined && (scope === undefined || scope.has(file)) ? [license, notice] : [license];
    }
    directory = dirname(directory);
  }
  return [];
}

function formatNotices(notices) {
  const groups = new Map();
  for (const { id, text } of notices) {
    if (!groups.has(text)) groups.set(text, new Set());
    groups.get(text).add(id);
  }
  return [...groups]
    .map(([text, names]) => `${[...names].sort().join("\n")}\n${text}`)
    .sort()
    .join("\n\n---\n\n");
}

/** Carry full package notices in legal comments so another bundling pass preserves them. */
export function licenseNoticesPlugin({ noticeFile, additionalSources = [] } = {}) {
  return {
    name: "hooknostic-license-notices",
    setup(build) {
      build.initialOptions.metafile = true;
      build.onEnd(async (result) => {
        if (result.errors.length || !result.metafile) return;
        // esbuild canonicalizes its output paths, including /var -> /private/var
        // on macOS. Match that spelling when finding an in-memory output file.
        const workingDir = await realpath(build.initialOptions.absWorkingDir ?? cwd());
        const notices = new Map();
        const packages = new Map();
        const all = new Set();
        for (const [output, metadata] of Object.entries(result.metafile.outputs)) {
          if (!/\.[cm]?js$/.test(output)) continue;
          const included = new Set();
          // Generated stdin templates have no module path in the metafile.
          for (const source of additionalSources) {
            for (const notice of await packageNotice(source, workingDir, packages)) {
              included.add(notice);
              all.add(notice);
            }
          }
          for (const [input, contribution] of Object.entries(metadata.inputs)) {
            if (contribution.bytesInOutput === 0) continue;
            if (!notices.has(input)) notices.set(input, await packageNotice(input, workingDir, packages));
            for (const notice of notices.get(input)) {
              included.add(notice);
              all.add(notice);
            }
          }
          if (included.size === 0) continue;
          const comment = `\n/*!\nBundled package notices\n\n${formatNotices(included).replaceAll("*/", "* /")}\n*/\n`;
          const path = resolve(workingDir, output);
          const file = result.outputFiles?.find((file) => file.path === path);
          if (file) file.contents = new TextEncoder().encode(file.text + comment);
          else if (build.initialOptions.write !== false)
            await writeFile(path, (await readFile(path, "utf8")) + comment);
        }
        if (noticeFile) await writeFile(noticeFile, `Bundled package notices\n\n${formatNotices(all)}\n`);
      });
    },
  };
}
