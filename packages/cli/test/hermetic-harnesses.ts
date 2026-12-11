import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, onTestFinished, vi } from "vitest";

import type { AdapterRegistry, DetectionResult, HarnessAdapter } from "@hooknostic/core";
import { batchFile, batchWord, shellWord, stubCommandLookupIn, withCommandLookupIn } from "@hooknostic/testkit";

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
    registry[id] = { ...adapter, detect: async () => detection(adapter) };
  }
  return registry;
}

/**
 * The binary each bundled adapter's detect runs. They happen to be the
 * adapter ids; hermetic-harnesses.test.ts fails when an adapter's is missing.
 */
export const HARNESS_BINARIES = ["claude", "codex", "copilot", "opencode", "pi"] as const;

export interface HarnessStandIns {
  /** The directory holding them, and nothing else a lookup could find. */
  dir: string;
  /** `env` for a child process whose harness lookups resolve to these alone. */
  env(env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
  /** The binary each run so far was for, in order. */
  probes(): Promise<string[]>;
}

/**
 * A stand-in in `dir` for each of {@link HARNESS_BINARIES}, which records its
 * run and exits 1, as a harness that is not installed fails its probe. A
 * `.cmd` on Windows, where detection resolves an npm shim through cmd.exe,
 * and a shell script elsewhere: neither starts a Node process, so a doctor
 * run that reaches all five stays quick on a loaded machine.
 */
export async function harnessStandIns(dir: string): Promise<HarnessStandIns> {
  const log = join(dir, "probes.log");
  for (const name of HARNESS_BINARIES) {
    // Builtins only: the stand-ins' directory is the whole PATH. A batch
    // file keeps `%` and `!` in the log's path literal (batchWord, batchFile).
    if (process.platform === "win32") {
      await writeFile(join(dir, `${name}.cmd`), batchFile(`@>>${batchWord(log)} echo ${name}`, "@exit /b 1"));
    } else {
      await writeFile(join(dir, name), `#!/bin/sh\necho ${name} >> ${shellWord(log)}\nexit 1\n`, { mode: 0o755 });
    }
  }
  return {
    dir,
    env: (env = process.env) => withCommandLookupIn(dir, env),
    async probes() {
      if (!existsSync(log)) return [];
      return (await readFile(log, "utf8"))
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
    },
  };
}

/**
 * Removes a test's scratch directories one at a time, last made first.
 *
 * They can nest: a test that points TEMP into its own scratch root makes every
 * later `mkdtemp(tmpdir())` land inside it. Two recursive removals of one tree
 * at once race on Windows: one finds a directory the other is deleting and
 * fails with EPERM, though the tree goes either way.
 */
export async function removeScratchDirs(
  dirs: readonly string[],
  remove: (dir: string) => Promise<void> = (dir) => rm(dir, { recursive: true, force: true }),
): Promise<void> {
  for (const dir of [...dirs].reverse()) await remove(dir);
}

/**
 * For the rest of the current test (call it from the test or a `beforeEach`),
 * this process, and every child that inherits its environment, resolves a
 * harness binary to a stand-in or to nothing; the test then fails if any
 * stand-in ran. Doctor on {@link hermeticAdapterRegistry} probes none, so a
 * call site that went back to the real registry fails here rather than
 * launching what the machine has installed.
 */
export async function sandboxHarnesses(): Promise<HarnessStandIns> {
  const standIns = await harnessStandIns(await mkdtemp(join(tmpdir(), "hooknostic-harness-sandbox-")));
  onTestFinished(async () => {
    vi.unstubAllEnvs();
    const probes = await standIns.probes();
    await rm(standIns.dir, { recursive: true, force: true });
    expect(probes, "harness binaries this test ran").toEqual([]);
  });
  // Refuses a directory that would not be the whole PATH, failing the test.
  stubCommandLookupIn(standIns.dir);
  return standIns;
}
