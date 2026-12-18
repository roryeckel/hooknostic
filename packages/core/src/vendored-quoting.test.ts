/**
 * A hook built from the published SDK (packages/sdk/dist, as `pnpm run
 * bundle` leaves it) carries cross-spawn's inlined quoting, and its licence
 * notice, exactly when it calls runProcess (ADR-0050): a hook that never
 * calls it grows by nothing, notice included, and one that does runs the
 * inlined code after the second bundling.
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

// @ts-expect-error The SDK's build step is plain JavaScript.
import { REVIEWED } from "../../sdk/scripts/inline-vendored.mjs";
import { bundleRuntime } from "./bundle.js";

const sdkDist = fileURLToPath(new URL("../../sdk/dist/index.js", import.meta.url));
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function hook(source: string) {
  const dir = await mkdtemp(join(tmpdir(), "hooknostic-vendored-"));
  dirs.push(dir);
  const { code } = await bundleRuntime({ source, resolveDir: dir, alias: { "@hooknostic/sdk": sdkDist } });
  return { dir, code };
}

describe.runIf(existsSync(sdkDist))("cross-spawn's quoting in a hook built from the published SDK", () => {
  it("is absent, with its notice, from a hook that never calls runProcess", async () => {
    const { code } = await hook('import { block } from "@hooknostic/sdk";\nglobalThis.effect = block("no");\n');
    expect(code).toContain("@hooknostic/sdk@"); // the SDK's own notice: its code is there
    for (const absent of ["escapeBatchArgument", "vendor/cross-spawn", "cross-spawn@", "Made With MOXY"]) {
      expect(code).not.toContain(absent);
    }
  });

  it("is present, attributed to cross-spawn, in a hook that calls runProcess, and runs", async () => {
    const source =
      'import { block, runProcess } from "@hooknostic/sdk";\n' +
      "globalThis.effect = block;\n" +
      "const result = await runProcess(process.argv[2], process.argv.slice(3));\n" +
      "console.log(JSON.stringify(result));\n";
    const { dir, code } = await hook(source);
    expect(code).toContain("escapeBatchArgument");
    expect(code).toContain(`cross-spawn@${(REVIEWED as { version: string }).version}`);
    expect(code).toContain("Made With MOXY Lda");
    expect(code).not.toContain("@hooknostic/sdk-vendored-cross-spawn");

    const artifact = join(dir, "hook.mjs");
    await writeFile(artifact, code);
    const args = ['a "quoted" word', "x\\\\", "%PATH%", "&|<>^!"];
    let command = process.execPath;
    let expected = args;
    let commandArgs = ["-e", "console.log(JSON.stringify(process.argv.slice(1)))", "--", ...args];
    if (process.platform === "win32") {
      // Through a real shim, so the inlined module is loaded and used.
      await writeFile(join(dir, "echo.mjs"), "console.log(JSON.stringify(process.argv.slice(2)));\n");
      await writeFile(join(dir, "hn-echo.cmd"), `@"${process.execPath}" "%~dp0echo.mjs" %*\r\n`);
      command = join(dir, "hn-echo.cmd");
      commandArgs = args;
      expected = args;
    }
    const result = JSON.parse(
      execFileSync(process.execPath, [artifact, command, ...commandArgs], { encoding: "utf8" }),
    );
    expect(result.failure).toBeUndefined();
    expect(JSON.parse(result.stdout)).toEqual(expected);
  });
});
