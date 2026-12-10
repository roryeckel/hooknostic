// Where and how the pi probes start pi (.capture/pi/isolated-pi.mjs): no
// inherited PI_* variable as the child reads names, so every spelling on
// Windows and the exact names elsewhere; and the `--scratch <dir>` option new
// runners take, with one new folder per case under it (.capture/README.md).
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  caseRoot,
  isolatedPiEnvironment,
  removeCaseRoot,
  scratchOption,
  withoutPiVariables,
} from "../.capture/pi/isolated-pi.mjs";

const tempDirs = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const inherited = {
  PATH: "/bin",
  PI_PACKAGE_DIR: "/inherited/package",
  Pi_Managed_Install_Root: "/inherited/managed",
  pi_coding_agent_session_dir: "/inherited/sessions",
  PIPELINE: "kept",
};

describe("withoutPiVariables", () => {
  it("removes a PI_* variable in every spelling on Windows", () => {
    expect(withoutPiVariables(inherited, { platform: "win32" })).toEqual({ PATH: "/bin", PIPELINE: "kept" });
  });

  it("removes only the exact PI_* names elsewhere, where another spelling is another variable", () => {
    expect(withoutPiVariables(inherited, { platform: "linux" })).toEqual({
      PATH: "/bin",
      Pi_Managed_Install_Root: "/inherited/managed",
      pi_coding_agent_session_dir: "/inherited/sessions",
      PIPELINE: "kept",
    });
  });

  it("leaves the environment it was given unchanged", () => {
    const env = { ...inherited };
    withoutPiVariables(env, { platform: "win32" });
    expect(env).toEqual(inherited);
  });
});

describe("isolatedPiEnvironment", () => {
  it("drops every inherited spelling on Windows before setting its own PI_* values", () => {
    const env = isolatedPiEnvironment(inherited, "/scratch", { platform: "win32" });
    expect(Object.keys(env).filter((name) => /^PI_/i.test(name))).toEqual([
      "PI_CODING_AGENT_DIR",
      "PI_OFFLINE",
      "PI_SKIP_VERSION_CHECK",
    ]);
    expect(env.HOME).toBe("/scratch");
    expect(env.USERPROFILE).toBe("/scratch");
  });
});

describe("scratchOption", () => {
  it("takes --scratch from any position and resolves it against the working directory", () => {
    expect(scratchOption(["aborted", "--scratch", "rel/dir"])).toEqual({
      scratch: resolve("rel/dir"),
      rest: ["aborted"],
    });
    expect(scratchOption(["--scratch", "rel/dir", "a", "b"])).toEqual({
      scratch: resolve("rel/dir"),
      rest: ["a", "b"],
    });
  });

  it("leaves the arguments as they are without the option", () => {
    expect(scratchOption(["aborted"])).toEqual({ scratch: undefined, rest: ["aborted"] });
  });

  it("refuses --scratch without a folder", () => {
    expect(() => scratchOption(["aborted", "--scratch"])).toThrow("--scratch needs a folder");
  });
});

describe("caseRoot", () => {
  it("gives each case its own new folder inside --scratch, creating it, and leaves it there", () => {
    const parent = mkdtempSync(join(tmpdir(), "hkn-pi-scratch-test-"));
    tempDirs.push(parent);
    const scratch = join(parent, "not-yet");
    const first = caseRoot(scratch, "hkn-pi-test-", "aborted");
    const second = caseRoot(scratch, "hkn-pi-test-", "aborted");
    expect(dirname(first)).toBe(scratch);
    expect(dirname(second)).toBe(scratch);
    expect(first).not.toBe(second);
    removeCaseRoot(scratch, first);
    expect(existsSync(first)).toBe(true);
  });

  it("uses and removes a temporary folder without --scratch", () => {
    const root = caseRoot(undefined, "hkn-pi-test-", "aborted");
    tempDirs.push(root);
    expect(dirname(root)).toBe(tmpdir());
    removeCaseRoot(undefined, root);
    expect(existsSync(root)).toBe(false);
  });
});
