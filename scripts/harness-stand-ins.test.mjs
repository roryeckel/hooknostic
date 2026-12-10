// No test may start a real harness: every test file that runs a drift drive
// puts a stand-in for every harness the driver can start first on PATH
// (scripts/harness-stand-ins.mjs) before any drive runs.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

import { assertHarnessesShadowed, DRIFT_HARNESS_BINARIES, resolveOnPath, writeStandIns } from "./harness-stand-ins.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const root = mkdtempSync(join(tmpdir(), "hooknostic-stand-ins-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("the harness stand-ins", () => {
  it("cover every harness binary the drift driver can start", () => {
    // Read from the driver's source: every command its drives start, but the
    // helpers (git, npm), and OpenCode v2's binary (.capture/opencode-v2/drive.mjs).
    const driver = readFileSync(join(ROOT, "scripts/drive-capture-session.mjs"), "utf8");
    const started = new Set(
      [...driver.matchAll(/runProcess\(\s*"([\w-]+)"/g)]
        .map((match) => match[1])
        .filter((name) => !["git", "npm"].includes(name)),
    );
    const v2 = readFileSync(join(ROOT, ".capture/opencode-v2/drive.mjs"), "utf8");
    for (const match of v2.matchAll(/HKN_OPENCODE_BINARY \?\? "([\w-]+)"/g)) started.add(match[1]);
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

  it("are put first on PATH by every test file that runs a drift drive", () => {
    // A file runs a drive when it calls one of the driver's drives, or starts
    // the driver's CLI with a harness.
    const runsDrive =
      /\bdrive(?:Claude|Codex|Copilot|Opencode|Pi)\b|\bplanCodexDrive\b|\bdriver, (?:harness|"(?:claude|codex|copilot|opencode|opencode-v1|opencode-v2|pi)")/;
    const files = [
      ...readdirSync(join(ROOT, "scripts"))
        .filter((name) => name.endsWith(".test.mjs"))
        .map((name) => join(ROOT, "scripts", name)),
      ...readdirSync(join(ROOT, "packages", "cli", "test"))
        .filter((name) => /\.test\.(?:ts|mjs)$/.test(name))
        .map((name) => join(ROOT, "packages", "cli", "test", name)),
    ];
    const running = files.filter((file) => {
      const source = readFileSync(file, "utf8");
      return source.includes("drive-capture-session") && runsDrive.test(source);
    });
    expect(running.map((file) => relative(ROOT, file).replaceAll("\\", "/")).sort()).toEqual([
      "scripts/capture-conventions.test.mjs",
      "scripts/drift-driver-environment.test.mjs",
      "scripts/pi-drift-driver.test.mjs",
    ]);
    for (const file of running) {
      const source = readFileSync(file, "utf8");
      expect(source, relative(ROOT, file)).toMatch(/\b(?:shadowHarnesses|assertHarnessesShadowed)\(/);
    }
  });
});
