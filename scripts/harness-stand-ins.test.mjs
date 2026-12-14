// No test may start a real harness: every test file that runs a drift drive
// puts a stand-in for every harness the driver can start first on PATH
// (scripts/harness-stand-ins.mjs) before any drive runs.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

import { assertHarnessesShadowed, DRIFT_HARNESS_BINARIES, resolveOnPath, writeStandIns } from "./harness-stand-ins.mjs";
import { STAND_IN_RUN, standInTemp } from "./stand-in-run.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
// Inside the live run's folder, where the stand-ins written here are registered.
const root = standInTemp("stand-ins-");
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("the harness stand-ins", () => {
  it("cover every harness binary the drift driver can start", () => {
    // Read from the driver's source: every command its drives start, but the
    // helpers (git, npm), and OpenCode v2's binary (.capture/opencode-v2/drive.mjs).
    const driver = readFileSync(join(ROOT, "scripts/drive-capture-session.mjs"), "utf8");
    const started = new Set(
      [...driver.matchAll(/runHarness\(\s*(?:launch,\s*)?"([\w-]+)"/g)]
        .map((match) => match[1])
        .filter((name) => !["git", "npm"].includes(name)),
    );
    const v2 = readFileSync(join(ROOT, ".capture/opencode-v2/drive.mjs"), "utf8");
    for (const match of v2.matchAll(/(?:HKN_OPENCODE_BINARY|checkedOverride) \?\? "([\w-]+)"/g)) started.add(match[1]);
    expect([...started].sort()).toEqual([...DRIFT_HARNESS_BINARIES].sort());
  });

  it("refuses an environment where a harness resolves anywhere but to a stand-in", () => {
    const stand = writeStandIns(join(root, "stand-ins"), join(root, "record.mjs"));
    const real = join(root, "installed");
    mkdirSync(real);
    // An installed harness, the way npm puts one on PATH.
    writeFileSync(join(real, process.platform === "win32" ? "codex.cmd" : "codex"), "", { mode: 0o755 });
    const sep = process.platform === "win32" ? ";" : ":";
    const pathName = Object.keys(process.env).find((name) => name.toUpperCase() === "PATH") ?? "PATH";
    const env = (path) => ({ ...process.env, [pathName]: path });
    expect(() => assertHarnessesShadowed(env(`${real}${sep}${stand}`))).toThrow(/codex resolves to .*installed/);
    expect(() => assertHarnessesShadowed(env(`${stand}${sep}${real}`))).not.toThrow();
    // A harness with no stand-in at all is not shadowed either.
    const partial = writeStandIns(join(root, "partial"), join(root, "record.mjs"), { names: ["claude"] });
    expect(() => assertHarnessesShadowed(env(partial))).toThrow(/codex resolves to nothing/);
    // A test that runs one harness for real says so by name.
    expect(() => assertHarnessesShadowed(env(`${real}${sep}${stand}`), { except: ["codex"] })).not.toThrow();
    expect(resolveOnPath("codex", env(`${stand}${sep}${real}`))?.folder).toBe(stand);
  });

  it("says why there is no live run, rather than naming a harness, when the run cannot be identified", () => {
    const stand = writeStandIns(join(root, "stand-ins-no-run"), join(root, "record.mjs"));
    const pathName = Object.keys(process.env).find((name) => name.toUpperCase() === "PATH") ?? "PATH";
    // A run whose owner cannot be identified, as when a start-time lookup timed out.
    const run = join(root, "unidentified-run");
    mkdirSync(run);
    writeFileSync(join(run, "stand-ins.txt"), "");
    writeFileSync(join(run, "run.json"), JSON.stringify({ pid: process.pid, unavailable: "the lookup timed out" }));
    const saved = process.env[STAND_IN_RUN];
    process.env[STAND_IN_RUN] = run;
    let message = "";
    try {
      assertHarnessesShadowed({ ...process.env, [pathName]: stand });
    } catch (error) {
      message = error.message;
    } finally {
      process.env[STAND_IN_RUN] = saved;
    }
    expect(message).toMatch(/without a live stand-in run .*the lookup timed out/);
    expect(message).not.toMatch(/resolves to/);
  });
});
