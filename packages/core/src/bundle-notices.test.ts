/**
 * How licenseNoticesPlugin carries a Hooknostic package's NOTICE, the record
 * of code it translated from another project (ADR-0050): as an entry of its
 * own, so that packages sharing one licence still share one copy of it, and,
 * where the package scopes it to some files, only where those have bytes.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { build } from "esbuild";
import { afterEach, describe, expect, it } from "vitest";

import { licenseNoticesPlugin } from "./bundle-support.mjs";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const LICENSE = "Shared licence text";

async function project() {
  const root = await mkdtemp(join(tmpdir(), "hooknostic-notices-"));
  dirs.push(root);
  const own = async (name: string, files: Record<string, string>, hooknostic?: object) => {
    const dir = join(root, "node_modules", "@hooknostic", name);
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, "package.json"),
      JSON.stringify({ name: `@hooknostic/${name}`, version: "1.0.0", ...(hooknostic ? { hooknostic } : {}) }),
    );
    for (const [file, text] of Object.entries(files)) await writeFile(join(dir, file), text);
  };
  await own("plain", { LICENSE, "index.js": "export const plain = () => 'plain';\n" });
  await own("translated", {
    LICENSE,
    NOTICE: "Translated from elsewhere, Copyright Elsewhere",
    "index.js": "export const translated = () => 'translated';\n",
  });
  await own(
    "scoped",
    {
      LICENSE,
      NOTICE: "Copied matcher, Copyright Matcher Authors",
      "copied.js": "export const copied = () => 'copied';\n",
      "other.js": "export const other = () => 'other';\n",
    },
    { notice: ["copied.js"] },
  );
  return root;
}

async function notices(root: string, source: string): Promise<string> {
  const result = await build({
    stdin: { contents: source, resolveDir: root, loader: "js" },
    absWorkingDir: root,
    bundle: true,
    format: "esm",
    write: false,
    outfile: "out.js",
    logLevel: "silent",
    plugins: [licenseNoticesPlugin()],
  });
  const text = result.outputFiles[0]!.text;
  return text.slice(text.indexOf("Bundled package notices"));
}

describe("licenseNoticesPlugin with a Hooknostic package's NOTICE", () => {
  it("lists the NOTICE as its own entry, keeping one copy of a licence the packages share", async () => {
    const root = await project();
    const text = await notices(
      root,
      'import { plain } from "@hooknostic/plain";\nimport { translated } from "@hooknostic/translated";\nconsole.log(plain(), translated());\n',
    );
    expect(text.split(LICENSE)).toHaveLength(2);
    expect(text).toContain("@hooknostic/plain@1.0.0\n@hooknostic/translated@1.0.0\nLICENSE\nShared licence text");
    expect(text).toContain("@hooknostic/translated@1.0.0\nNOTICE\nTranslated from elsewhere");
  });

  it("carries a scoped NOTICE only where a file it names has bytes", async () => {
    const root = await project();
    const without = await notices(
      root,
      'import { other } from "@hooknostic/scoped/other.js";\nconsole.log(other());\n',
    );
    expect(without).toContain("@hooknostic/scoped@1.0.0\nLICENSE");
    expect(without).not.toContain("Copied matcher");
    const withCopy = await notices(
      root,
      'import { copied } from "@hooknostic/scoped/copied.js";\nconsole.log(copied());\n',
    );
    expect(withCopy).toContain("@hooknostic/scoped@1.0.0\nNOTICE\nCopied matcher, Copyright Matcher Authors");
  });
});
