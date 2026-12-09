import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

import type { AdapterRegistry } from "@hooknostic/core";

import { runDoctor } from "../src/doctor.js";
import { defaultAdapterRegistry } from "../src/registry.js";
import { harnessStandIns, hermeticAdapterRegistry, withFirstOnPath } from "./hermetic-harnesses.js";

const CLI_BIN = resolve(import.meta.dirname, "../bin/hooknostic.mjs");

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});
afterEach(() => {
  vi.unstubAllEnvs();
});

async function scratch(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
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
 * per adapter, when the PATH holds nothing but stand-ins for the harnesses.
 */
async function harnessesDoctorRan(registry: () => AdapterRegistry): Promise<string[][]> {
  const bin = await harnessStandIns(await scratch("hooknostic-hermetic-bin-"));
  const config = await everyTargetConfig();
  const ran: string[][] = [];
  vi.stubEnv("PATH", bin.dir);
  for (const options of [{}, { config }]) {
    const before = (await bin.invocations()).length;
    await runDoctor({ ...options, json: true, registry: registry(), io: { stdout: () => {}, stderr: () => {} } });
    ran.push(
      (await bin.invocations())
        .slice(before)
        .map(({ name }) => name)
        .sort(),
    );
  }
  return ran;
}

describe("doctor in the default suite", () => {
  it("reaches each bundled harness's stand-in through the real registry", async () => {
    // The guard below is only as good as its stand-ins: each real detect()
    // must find one, configured or not, or that test passes for nothing.
    const every = Object.keys(defaultAdapterRegistry()).sort();
    expect(await harnessesDoctorRan(defaultAdapterRegistry)).toEqual([every, every]);
  });

  it("launches no harness through the hermetic registry, configured or not", async () => {
    expect(await harnessesDoctorRan(() => hermeticAdapterRegistry())).toEqual([[], []]);
  });

  it("leaves a spawned CLI's doctor to the stand-ins first on its PATH", async () => {
    // The CLI builds its own registry, so evaluation-guard.test.ts's children
    // rely on this: every harness they probe is a stand-in.
    const bin = await harnessStandIns(await scratch("hooknostic-hermetic-bin-"));
    const cwd = await scratch("hooknostic-hermetic-cwd-");
    const doctor = spawnSync(process.execPath, [CLI_BIN, "doctor", "--json"], {
      cwd,
      encoding: "utf8",
      env: withFirstOnPath(process.env, bin.dir),
      timeout: 60_000,
    });
    // Not one harness detected: doctor fails, as on a machine without them.
    expect(doctor.status, doctor.stderr).toBe(2);
    expect((await bin.invocations()).map(({ name }) => name).sort()).toEqual(
      Object.keys(defaultAdapterRegistry()).sort(),
    );
  });

  it("keeps every bundled adapter, answering detection as the test asks", async () => {
    // Should the stub not take, a stand-in answers rather than a real harness.
    const bin = await harnessStandIns(await scratch("hooknostic-hermetic-bin-"));
    vi.stubEnv("PATH", bin.dir);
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
    expect(await bin.invocations()).toEqual([]);
  });
});
