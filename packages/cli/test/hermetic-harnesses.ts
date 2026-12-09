import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";

import type { AdapterRegistry, DetectionResult, HarnessAdapter } from "@hooknostic/core";

import { defaultAdapterRegistry } from "../src/registry.js";

/**
 * The bundled adapters as `defaultAdapterRegistry()` returns them, each with
 * its `detect` replaced by `detection`: by default, not installed.
 *
 * Doctor calls `detect`, and the bundled adapters' detect runs
 * `<harness> --version` from the PATH with the inherited environment, so a
 * test on the real registry launches whatever harness the machine has against
 * its user's home: Pi takes a lock in its agent directory before it answers.
 * A default-suite test that does not test detection itself uses this instead.
 */
export function hermeticAdapterRegistry(
  detection: (adapter: HarnessAdapter) => DetectionResult = () => ({ installed: false }),
): AdapterRegistry {
  const registry = defaultAdapterRegistry();
  for (const [id, adapter] of Object.entries(registry)) {
    const result = detection(adapter);
    registry[id] = { ...adapter, detect: async () => result };
  }
  return registry;
}

/**
 * The binary each bundled adapter's detect runs. They happen to be the
 * adapter ids; hermetic-harnesses.test.ts fails when an adapter's is missing.
 */
export const HARNESS_BINARIES = ["claude", "codex", "copilot", "opencode", "pi"] as const;

export interface HarnessStandIns {
  /** The directory holding them, for PATH. */
  dir: string;
  /** Each run so far, in order: which binary, with which arguments. */
  invocations(): Promise<{ name: string; args: string[] }[]>;
}

/**
 * `env` with `dir` first on its PATH, for a child process: the CLI a test
 * spawns builds its own registry, so stand-ins first on its PATH are what keep
 * its doctor from launching a harness. On Windows, under the PATH key `env`
 * already has, as a second spelling would be a second variable.
 */
export function withFirstOnPath(env: NodeJS.ProcessEnv, dir: string): NodeJS.ProcessEnv {
  const key =
    (process.platform === "win32" ? Object.keys(env).find((name) => name.toUpperCase() === "PATH") : undefined) ??
    "PATH";
  const rest = env[key];
  return { ...env, [key]: rest ? `${dir}${delimiter}${rest}` : dir };
}

/**
 * A stand-in in `dir` for each of {@link HARNESS_BINARIES}, which records its
 * run and exits 1, as a harness that is not installed fails its probe. A
 * `.cmd` on Windows, where detection resolves an npm shim through cmd.exe,
 * and a shell script elsewhere.
 */
export async function harnessStandIns(dir: string): Promise<HarnessStandIns> {
  const log = join(dir, "invocations.jsonl");
  const recorder = join(dir, "record-harness.mjs");
  await writeFile(
    recorder,
    `import { appendFileSync } from "node:fs";
const [log, name, ...args] = process.argv.slice(2);
appendFileSync(log, JSON.stringify({ name, args }) + "\\n");
process.exitCode = 1;
`,
  );
  for (const name of HARNESS_BINARIES) {
    if (process.platform === "win32") {
      await writeFile(join(dir, `${name}.cmd`), `@"${process.execPath}" "${recorder}" "${log}" ${name} %*\r\n`);
    } else {
      await writeFile(join(dir, name), `#!/bin/sh\nexec "${process.execPath}" "${recorder}" "${log}" ${name} "$@"\n`, {
        mode: 0o755,
      });
    }
  }
  return {
    dir,
    async invocations() {
      if (!existsSync(log)) return [];
      return (await readFile(log, "utf8"))
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { name: string; args: string[] });
    },
  };
}
