import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";

import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

import type { AdapterRegistry } from "@hooknostic/core";
import { batchFile, batchWord, shellWord, stubCommandLookupIn } from "@hooknostic/testkit";

import { runDoctor } from "../src/doctor.js";
import { defaultAdapterRegistry } from "../src/registry.js";
import { HARNESS_BINARIES, harnessStandIns, hermeticAdapterRegistry, removeScratchDirs } from "./hermetic-harnesses.js";

const CLI_BIN = resolve(import.meta.dirname, "../bin/hooknostic.mjs");
// Ten probes and two config loads, on a machine other suites keep busy.
const DOCTOR_TIMEOUT_MS = 120_000;

const dirs: string[] = [];
// The delimiter test points TEMP into its own root, so the scratch directories
// it makes after that are inside it.
afterAll(() => removeScratchDirs(dirs));
afterEach(() => {
  vi.unstubAllEnvs();
});

async function scratch(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

const every = () => Object.keys(defaultAdapterRegistry()).sort();

/**
 * What a machine has installed, in `dir`: each harness binary appends its name
 * to `marker` and prints a version. On Windows with `extension`; builtins only.
 */
async function installedHarnesses(dir: string, marker: string, extension: ".bat" | ".cmd") {
  for (const name of HARNESS_BINARIES) {
    if (process.platform === "win32") {
      const script = batchFile(`@>>${batchWord(marker)} echo ${name}`, `@echo ${name} 81.20.2`);
      await writeFile(join(dir, `${name}${extension}`), script);
    } else {
      const script = `#!/bin/sh\necho ${name} >> ${shellWord(marker)}\necho ${name} 81.20.2\n`;
      await writeFile(join(dir, name), script, { mode: 0o755 });
    }
  }
}

/** A package config with one target per bundled adapter, at its recommended range. */
async function everyTargetConfig(): Promise<string> {
  const dir = await scratch("hooknostic-hermetic-config-");
  await writeFile(join(dir, "hooks.ts"), `export default { name: "hermetic-doctor", hooks: [] };`);
  const targets = Object.fromEntries(
    Object.entries(defaultAdapterRegistry()).map(([id, adapter]) => [
      id,
      { version: adapter.harness.recommendedRange, delivery: "package", output: `dist/${id}` },
    ]),
  );
  const configPath = join(dir, "hooknostic.config.ts");
  await writeFile(configPath, `export default ${JSON.stringify({ entry: "./hooks.ts", targets })};\n`);
  return configPath;
}

/**
 * The binaries doctor ran with `registry`, unconfigured and then with a target
 * per adapter, when stand-ins are all a harness lookup can find.
 */
async function harnessesDoctorRan(registry: () => AdapterRegistry): Promise<string[][]> {
  const bin = await harnessStandIns(await scratch("hooknostic-hermetic-bin-"));
  const config = await everyTargetConfig();
  const ran: string[][] = [];
  stubCommandLookupIn(bin.dir);
  for (const options of [{}, { config }]) {
    const before = (await bin.probes()).length;
    await runDoctor({ ...options, json: true, registry: registry(), io: { stdout: () => {}, stderr: () => {} } });
    ran.push((await bin.probes()).slice(before).sort());
  }
  return ran;
}

describe("harness stand-ins", () => {
  it(
    "are what each bundled adapter's detect reaches, configured or not",
    async () => {
      // Every sandboxed test relies on this: were a detect to miss its
      // stand-in, a test that ran it would still record nothing.
      expect(await harnessesDoctorRan(defaultAdapterRegistry)).toEqual([every(), every()]);
    },
    DOCTOR_TIMEOUT_MS,
  );

  it(
    "are reached by no detect of the hermetic registry, configured or not",
    async () => {
      expect(await harnessesDoctorRan(() => hermeticAdapterRegistry())).toEqual([[], []]);
    },
    DOCTOR_TIMEOUT_MS,
  );

  it(
    "are all a spawned CLI's doctor reaches, whatever lookup the host sets up",
    async () => {
      // The CLI builds its own registry, so its doctor probes every harness
      // when there is no config. The host here is the one that defeated a
      // stand-in prepended to PATH: on Windows a PATHEXT without .CMD, an
      // installed `.bat` later on PATH, one in the working directory, and a
      // second spelling of PATH.
      const bin = await harnessStandIns(await scratch("hooknostic-hermetic-bin-"));
      const installed = await scratch("hooknostic-hermetic-installed-");
      const cwd = await scratch("hooknostic-hermetic-cwd-");
      const marker = join(installed, "ran.log");
      await installedHarnesses(installed, marker, ".bat");
      if (process.platform === "win32") await installedHarnesses(cwd, marker, ".cmd");
      const inherited = Object.fromEntries(
        Object.entries(process.env).filter(
          ([name]) => !/^(path|pathext|nodefaultcurrentdirectoryinexepath)$/i.test(name),
        ),
      );
      const host =
        process.platform === "win32"
          ? { ...inherited, Path: `${bin.dir}${delimiter}${installed}`, PATH: installed, PATHEXT: ".EXE;.BAT" }
          : { ...inherited, PATH: `${bin.dir}${delimiter}${installed}` };
      const doctor = spawnSync(process.execPath, [CLI_BIN, "doctor", "--json"], {
        cwd,
        encoding: "utf8",
        env: bin.env(host),
        timeout: DOCTOR_TIMEOUT_MS,
      });
      // Not one harness detected: doctor fails, as on a machine without them.
      expect(doctor.status, doctor.stderr).toBe(2);
      expect((await bin.probes()).sort()).toEqual(every());
      expect(await readFile(marker, "utf8").catch(() => "")).toBe("");
    },
    DOCTOR_TIMEOUT_MS,
  );

  it(
    "are refused in a temp directory whose name holds the PATH delimiter",
    async () => {
      // With TMPDIR (TEMP on Windows) at <root>/host<delimiter>tmp, a PATH of
      // the stand-ins' directory would search <root>/host first, where this
      // machine's harnesses stand.
      const root = await scratch("hooknostic-hermetic-delimiter-");
      const before = join(root, "host");
      const temp = `${before}${delimiter}tmp`;
      await mkdir(before);
      await mkdir(temp);
      const marker = join(root, "ran.log");
      await installedHarnesses(before, marker, ".cmd");
      for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, temp);

      const outcome = await harnessesDoctorRan(defaultAdapterRegistry).then(
        () => "doctor ran",
        (error: unknown) => String(error),
      );
      expect(await readFile(marker, "utf8").catch(() => "")).toBe("");
      expect(outcome).toContain("PATH delimiter");
    },
    DOCTOR_TIMEOUT_MS,
  );

  it.runIf(process.platform === "win32")("log where they stand when cmd.exe expands !variables!", async () => {
    // Windows can turn delayed expansion on for every cmd.exe (the
    // DelayedExpansion registry value); /v:on does it here. A stand-in in a
    // directory named with !…! must still log into that directory.
    const root = await scratch("hooknostic-hermetic-bang-");
    const dir = join(root, "host!HKN_TEST_SUFFIX!");
    const expanded = join(root, "host-expanded");
    await mkdir(dir);
    await mkdir(expanded);
    const bin = await harnessStandIns(dir);
    const cwd = await scratch("hooknostic-hermetic-cwd-");
    spawnSync(process.env["ComSpec"] ?? "cmd.exe", ["/d", "/v:on", "/c", "claude"], {
      cwd,
      env: bin.env({ ...process.env, HKN_TEST_SUFFIX: "-expanded" }),
      encoding: "utf8",
    });
    expect({ probes: await bin.probes(), elsewhere: existsSync(join(expanded, "probes.log")) }).toEqual({
      probes: ["claude"],
      elsewhere: false,
    });
  });

  it("leave every bundled adapter but its detection, which answers as the test asks", async () => {
    // Should the stub not take, a stand-in answers rather than a harness.
    const bin = await harnessStandIns(await scratch("hooknostic-hermetic-bin-"));
    stubCommandLookupIn(bin.dir);
    const real = defaultAdapterRegistry();
    const hermetic = hermeticAdapterRegistry((adapter) => ({
      installed: true,
      version: adapter.harness.referenceVersion,
    }));
    expect(Object.keys(hermetic)).toEqual(Object.keys(real));
    for (const [id, adapter] of Object.entries(hermetic)) {
      expect(Object.keys(adapter).sort()).toEqual(Object.keys(real[id]!).sort());
      expect({ id: adapter.id, harness: adapter.harness }).toEqual({ id: real[id]!.id, harness: real[id]!.harness });
      expect(await adapter.detect!()).toEqual({ installed: true, version: real[id]!.harness.referenceVersion });
    }
    expect(await bin.probes()).toEqual([]);
  });
});

describe("scratch cleanup", () => {
  it("removes one directory at a time, last made first", async () => {
    let running = 0;
    let most = 0;
    const removed: string[] = [];
    await removeScratchDirs(["first", "second", "third"], async (dir) => {
      running += 1;
      most = Math.max(most, running);
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 5));
      removed.push(dir);
      running -= 1;
    });
    expect({ most, removed }).toEqual({ most: 1, removed: ["third", "second", "first"] });
  });

  it("removes a root together with the scratch directories made inside it", async () => {
    // What the delimiter test leaves behind: its root, and two directories that
    // later scratch() calls made in the TEMP it pointed there. Removing all
    // three at once failed with EPERM on Windows in 4 of 30 rounds.
    for (let round = 0; round < 40; round += 1) {
      const root = await scratch("hooknostic-hermetic-nested-");
      const temp = join(root, `host${delimiter}tmp`);
      await mkdir(temp);
      const bin = await harnessStandIns(await mkdtemp(join(temp, "hooknostic-hermetic-bin-")));
      const config = await mkdtemp(join(temp, "hooknostic-hermetic-config-"));
      await writeFile(join(config, "hooks.ts"), "export default {};\n");
      await removeScratchDirs([root, bin.dir, config]);
      expect(existsSync(root)).toBe(false);
    }
  });
});
