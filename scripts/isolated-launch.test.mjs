// The shared launch builder (scripts/isolated-launch.mjs) as the lanes, the
// drift driver and the capture runners use it: caseLaunch, caseEnvironment and
// assertCaseLaunch. The #352 runner's forms of the same checks are pinned in
// capture-conventions.test.mjs.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { assertCaseLaunch, caseEnvironment, caseLaunch, RECORD_LOCATIONS } from "./isolated-launch.mjs";

const made = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const tempDir = (prefix) => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  made.push(dir);
  return dir;
};

describe("a case launch", () => {
  it.each(["win32", "linux"])(
    "removes every inherited record location on %s, in any spelling a child reads",
    (platform) => {
      const scratch = tempDir("hooknostic-launch-records-");
      const launch = caseLaunch({ scratch, caseRoot: join(scratch, "case"), platform });
      const inherited = {
        PATH: "/bin",
        HKN_CAPTURE_ROOT: "/elsewhere",
        HKN_PLAYBACK_ARTIFACT_DIR: "/elsewhere",
        HKN_CAPTURE_DIR: "/elsewhere",
        HKN_OPENCODE_BINARY: "/opt/opencode",
        ...(platform === "win32" ? { hkn_capture_root: "/elsewhere" } : {}),
      };
      const { env } = caseEnvironment(launch, {}, inherited);
      for (const name of [...RECORD_LOCATIONS, "hkn_capture_root"]) expect(env[name], name).toBeUndefined();
      // The repository's other settings stay: a lane needs its binary.
      expect(env["HKN_OPENCODE_BINARY"]).toBe("/opt/opencode");
    },
  );

  it("sets a record location the launch names itself, once", () => {
    const scratch = tempDir("hooknostic-launch-own-record-");
    const launch = caseLaunch({ scratch, caseRoot: join(scratch, "case"), platform: "win32" });
    const records = join(scratch, "records");
    const { env, expected } = caseEnvironment(launch, { HKN_CAPTURE_DIR: records }, { Hkn_Capture_Dir: "/elsewhere" });
    expect(Object.keys(env).filter((name) => name.toUpperCase() === "HKN_CAPTURE_DIR")).toEqual(["HKN_CAPTURE_DIR"]);
    expect(env["HKN_CAPTURE_DIR"]).toBe(records);
    expect(() => assertCaseLaunch(launch, join(scratch, "case", "home"), env, expected)).not.toThrow();
  });

  it("refuses a child that inherits a record location the launch did not set", () => {
    const scratch = tempDir("hooknostic-launch-record-check-");
    const launch = caseLaunch({ scratch, caseRoot: join(scratch, "case") });
    const { env, expected } = caseEnvironment(launch, {}, { PATH: "/bin" });
    expect(() =>
      assertCaseLaunch(launch, join(scratch, "case", "home"), { ...env, HKN_CAPTURE_ROOT: "/elsewhere" }, expected),
    ).toThrow(/HKN_CAPTURE_ROOT is inherited/);
  });

  it("keeps a harness setting a caller names, never a credential", () => {
    const scratch = tempDir("hooknostic-launch-keep-");
    const launch = caseLaunch({
      scratch,
      caseRoot: join(scratch, "case"),
      keep: ["CLAUDE_CODE_SHELL", "ANTHROPIC_API_KEY"],
    });
    const { env } = caseEnvironment(
      launch,
      {},
      {
        CLAUDE_CODE_SHELL: "/usr/bin/zsh",
        CLAUDE_CODE_SESSION_ID: "outer",
        ANTHROPIC_API_KEY: "sk-ant-outer",
      },
    );
    expect(env["CLAUDE_CODE_SHELL"]).toBe("/usr/bin/zsh");
    expect(env["CLAUDE_CODE_SESSION_ID"]).toBeUndefined();
    expect(env["ANTHROPIC_API_KEY"]).toBeUndefined();
  });

  it("names every home inside the case, and a prepared folder where it is", () => {
    const scratch = tempDir("hooknostic-launch-prepared-");
    const prepared = tempDir("hooknostic-launch-prepared-config-");
    const launch = caseLaunch({
      scratch,
      caseRoot: join(scratch, "case"),
      own: { CODEX_HOME: "codex-home" },
      set: { CLAUDE_CONFIG_DIR: prepared },
      roots: [prepared],
      platform: "win32",
    });
    const { env, expected } = caseEnvironment(launch, {}, { PATH: "/bin", CODEX_HOME: "/account/.codex" });
    expect(env["CODEX_HOME"]).toBe(join(scratch, "case", "codex-home"));
    expect(env["CLAUDE_CONFIG_DIR"]).toBe(prepared);
    expect(env["HOMEPATH"]).toBe(join(scratch, "case", "home").slice(2));
    expect(env["NODE_V8_COVERAGE"]).toBe("");
    expect(() => assertCaseLaunch(launch, join(scratch, "case", "home"), env, expected)).not.toThrow();
    // The same prepared folder, not allowed by the launch, is refused.
    const strict = caseLaunch({ scratch, caseRoot: join(scratch, "strict"), set: { CLAUDE_CONFIG_DIR: prepared } });
    const built = caseEnvironment(strict, {}, { PATH: "/bin" });
    expect(() => assertCaseLaunch(strict, join(scratch, "strict", "home"), built.env, built.expected)).toThrow(
      /CLAUDE_CONFIG_DIR=.* is not inside the scratch folder/,
    );
  });

  it("gives a child its own temporary folder under every name a platform reads", () => {
    const scratch = tempDir("hooknostic-launch-tmp-");
    const outside = tempDir("hooknostic-launch-account-tmp-");
    const launch = caseLaunch({ scratch, caseRoot: join(scratch, "case") });
    const inherited = { ...process.env, TMPDIR: outside, TEMP: outside, TMP: outside };
    const { env, expected } = caseEnvironment(launch, {}, inherited);
    const work = join(scratch, "case", "home");
    assertCaseLaunch(launch, work, env, expected);
    // What the child itself sees: only these names and os.tmpdir() are printed.
    const seen = JSON.parse(
      execFileSync(
        process.execPath,
        [
          "-e",
          "const os = require('node:os'); process.stdout.write(JSON.stringify({ TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP, tmpdir: os.tmpdir() }))",
        ],
        { cwd: work, env, encoding: "utf8" },
      ),
    );
    const own = join(scratch, "case", "tmp");
    expect(seen).toEqual({ TMPDIR: own, TEMP: own, TMP: own, tmpdir: own });
  });

  it("refuses a child that inherits a temporary folder outside the case", () => {
    const scratch = tempDir("hooknostic-launch-tmp-check-");
    const launch = caseLaunch({ scratch, caseRoot: join(scratch, "case") });
    const { env, expected } = caseEnvironment(launch, {}, { PATH: "/bin" });
    expect(() =>
      assertCaseLaunch(launch, join(scratch, "case", "home"), { ...env, TMPDIR: tmpdir() }, expected),
    ).toThrow(/TMPDIR/);
  });

  it("refuses a working folder outside the case unless the caller names it", () => {
    const scratch = tempDir("hooknostic-launch-cwd-");
    const project = tempDir("hooknostic-launch-project-");
    const launch = caseLaunch({ scratch, caseRoot: join(scratch, "case") });
    const { env, expected } = caseEnvironment(launch, {}, { PATH: "/bin" });
    expect(() => assertCaseLaunch(launch, project, env, expected)).toThrow(/is not inside the scratch folder/);
    expect(() => assertCaseLaunch(launch, project, env, expected, project)).not.toThrow();
  });

  it("creates nothing through a case folder a junction or symbolic link points outside", (context) => {
    const scratch = tempDir("hooknostic-launch-link-");
    const outside = tempDir("hooknostic-launch-outside-");
    mkdirSync(join(scratch, "case"));
    try {
      symlinkSync(outside, join(scratch, "case", "home"), process.platform === "win32" ? "junction" : "dir");
    } catch (error) {
      context.skip(`this host cannot create a link: ${error.code}`);
    }
    expect(() => caseLaunch({ scratch, caseRoot: join(scratch, "case") })).toThrow(/is not inside the scratch folder/);
    expect(readdirSync(outside)).toEqual([]);
  });
});
