// The environment the pi probes start pi in (.capture/pi/isolated-pi.mjs):
// no inherited PI_* variable as the child reads names, so every spelling on
// Windows and the exact names elsewhere (.capture/README.md).
import { describe, expect, it } from "vitest";

import { isolatedPiEnvironment, withoutPiVariables } from "../.capture/pi/isolated-pi.mjs";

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
