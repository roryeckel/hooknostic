// Removing variables by name as a child reads the names (environment-names.mjs),
// and the drift driver's credential scrub, which removes them that way. Every
// value is synthetic, and only names are ever printed.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";

import { deleteClaudeNames, deleteNames, withoutClaudeSession, withoutNames } from "./environment-names.mjs";

describe("withoutNames", () => {
  it("removes every spelling of a name on Windows, where a child reads each as that name", () => {
    const env = {
      Openai_Api_Key: "synthetic-mixed",
      openai_api_key: "synthetic-lower",
      OPENAI_API_KEY: "synthetic-exact",
      HKN_SYNTHETIC: "kept",
    };
    expect(withoutNames(env, ["OPENAI_API_KEY"], { platform: "win32" })).toEqual({ HKN_SYNTHETIC: "kept" });
  });

  it("matches a pattern in any case on Windows", () => {
    const env = { My_Api_Key: "synthetic", claude_code_entrypoint: "synthetic", PATH: "/bin" };
    expect(withoutNames(env, [/API_KEY/, /^CLAUDE_/], { platform: "win32" })).toEqual({ PATH: "/bin" });
  });

  it("keeps an exception in any spelling on Windows", () => {
    const env = { Claude_Code_Git_Bash_Path: "C:\\Git\\bin\\bash.exe", Claude_Code_Entrypoint: "synthetic" };
    expect(withoutNames(env, [/^CLAUDE_/], { except: ["CLAUDE_CODE_GIT_BASH_PATH"], platform: "win32" })).toEqual({
      Claude_Code_Git_Bash_Path: "C:\\Git\\bin\\bash.exe",
    });
  });

  it.each(["linux", "darwin"])(
    "leaves a name that differs only in case on %s, where it is another variable",
    (platform) => {
      const env = {
        Openai_Api_Key: "synthetic-mixed",
        OPENAI_API_KEY: "synthetic-exact",
        my_api_key: "synthetic",
        Claude_Code_Git_Bash_Path: "synthetic",
      };
      expect(
        withoutNames(env, ["OPENAI_API_KEY", /API_KEY/, /^CLAUDE_/], {
          except: ["CLAUDE_CODE_GIT_BASH_PATH"],
          platform,
        }),
      ).toEqual({ Openai_Api_Key: "synthetic-mixed", my_api_key: "synthetic", Claude_Code_Git_Bash_Path: "synthetic" });
    },
  );

  it("keeps a pattern's own i flag on every platform", () => {
    expect(withoutNames({ My_Api_Key: "synthetic" }, [/api_key/i], { platform: "linux" })).toEqual({});
  });

  it.each(["win32", "linux"])(
    "on %s, removes just what exact names removed when no name differs in case",
    (platform) => {
      const env = {
        OPENAI_API_KEY: "synthetic",
        AWS_SESSION_TOKEN: "synthetic",
        // A listed name inside a longer one is still another name.
        OPENAI_API_KEY_FILE: "kept",
        MY_AWS_SESSION_TOKEN: "kept",
        HKN_SYNTHETIC: "kept",
        PATH: "/bin",
      };
      const names = ["OPENAI_API_KEY", "AWS_SESSION_TOKEN", "OPENROUTER_API_KEY"];
      const exact = { ...env };
      for (const name of names) delete exact[name];
      expect(withoutNames(env, names, { platform })).toEqual(exact);
    },
  );

  it("tests a global pattern against each name afresh", () => {
    const env = { A_TOKEN: "synthetic", B_TOKEN: "synthetic", C_TOKEN: "synthetic" };
    expect(withoutNames(env, [/TOKEN/g], { platform: "linux" })).toEqual({});
  });

  it("returns a copy in the original order and leaves its argument as it was", () => {
    const env = { Z_KEPT: "z", OPENAI_API_KEY: "synthetic", A_KEPT: "a" };
    const copy = withoutNames(env, ["OPENAI_API_KEY"]);
    expect(Object.keys(copy)).toEqual(["Z_KEPT", "A_KEPT"]);
    expect(env).toEqual({ Z_KEPT: "z", OPENAI_API_KEY: "synthetic", A_KEPT: "a" });
  });
});

describe("deleteNames", () => {
  it("deletes in place and returns the same object", () => {
    const env = { Openai_Api_Key: "synthetic", HKN_SYNTHETIC: "kept" };
    expect(deleteNames(env, ["OPENAI_API_KEY"], { platform: "win32" })).toBe(env);
    expect(env).toEqual({ HKN_SYNTHETIC: "kept" });
  });
});

/** `env` without the names `removed` tests true for: a filter as the runners wrote it before it ignored case. */
const filteredBefore = (env, removed) => Object.fromEntries(Object.entries(env).filter(([name]) => !removed(name)));

describe("caseInsensitive", () => {
  const inherited = { Git_Config_Parameters: "a", GIT_CONFIG_PARAMETERS: "b", node_options: "c", Kept: "d" };
  const names = ["GIT_CONFIG_PARAMETERS", /^NODE_/];

  it("keeps a POSIX name's other spellings by default, as other variables", () => {
    expect(Object.keys(withoutNames(inherited, names, { platform: "linux" })).sort()).toEqual(
      ["Git_Config_Parameters", "Kept", "node_options"].sort(),
    );
  });

  it("removes every spelling on every platform when asked, and keeps what except names in any spelling", () => {
    for (const platform of ["linux", "darwin", "win32"]) {
      expect(Object.keys(withoutNames(inherited, names, { platform, caseInsensitive: true })), platform).toEqual([
        "Kept",
      ]);
      expect(
        Object.keys(
          withoutNames(inherited, names, { platform, caseInsensitive: true, except: ["git_config_parameters"] }),
        ).sort(),
        platform,
      ).toEqual(["GIT_CONFIG_PARAMETERS", "Git_Config_Parameters", "Kept"].sort());
    }
  });
});

describe("caseInsensitive: false", () => {
  // Windows names are case-insensitive whatever a caller asks: there a child
  // reads every spelling as one name, so matching always folds. The option
  // asks for exact names on POSIX only.
  const inherited = { Git_Config_Parameters: "a", node_options: "b", Kept: "c" };
  const names = ["GIT_CONFIG_PARAMETERS", /^NODE_/];

  it("still removes every spelling under Windows rules", () => {
    expect(Object.keys(withoutNames(inherited, names, { platform: "win32", caseInsensitive: false }))).toEqual([
      "Kept",
    ]);
    expect(
      Object.keys(
        withoutNames(inherited, names, {
          platform: "win32",
          caseInsensitive: false,
          except: ["git_config_parameters"],
        }),
      ),
    ).toEqual(["Git_Config_Parameters", "Kept"]);
  });

  it.for(["linux", "darwin"])("keeps another spelling under %s rules, as another variable", (platform) => {
    expect(Object.keys(withoutNames(inherited, names, { platform, caseInsensitive: false })).sort()).toEqual(
      ["Git_Config_Parameters", "Kept", "node_options"].sort(),
    );
  });
});

describe("withoutClaudeSession", () => {
  // The pty runner's and the playback pty lane's own test, before either ignored case.
  const before = (name) =>
    (name === "CLAUDECODE" || name === "AI_AGENT" || name === "TRACEPARENT" || name.startsWith("CLAUDE_")) &&
    name !== "CLAUDE_CODE_GIT_BASH_PATH";

  it("removes a session variable in any spelling on Windows, and keeps the Git Bash locator in any spelling", () => {
    const env = {
      Claude_Code_Oauth_Token: "synthetic",
      claudecode: "1",
      Ai_Agent: "synthetic",
      traceparent: "synthetic",
      Claude_Code_Git_Bash_Path: "C:\\Git\\bin\\bash.exe",
      CLAUDEX: "kept",
      PATH: "C:\\Windows",
    };
    expect(withoutClaudeSession(env, { platform: "win32" })).toEqual({
      Claude_Code_Git_Bash_Path: "C:\\Git\\bin\\bash.exe",
      CLAUDEX: "kept",
      PATH: "C:\\Windows",
    });
    expect(
      withoutClaudeSession({ CLAUDE_CODE_GIT_BASH_PATH: "C:\\Git\\bin\\bash.exe" }, { platform: "win32" }),
    ).toEqual({
      CLAUDE_CODE_GIT_BASH_PATH: "C:\\Git\\bin\\bash.exe",
    });
  });

  it.each(["linux", "darwin"])("removes on %s exactly what it removed before", (platform) => {
    const env = {
      CLAUDE_CODE_OAUTH_TOKEN: "synthetic",
      Claude_Code_Oauth_Token: "synthetic",
      CLAUDECODE: "1",
      claudecode: "1",
      TRACEPARENT: "synthetic",
      CLAUDE_CODE_GIT_BASH_PATH: "/git/bash",
      Claude_Code_Git_Bash_Path: "/git/bash",
      CLAUDEX: "kept",
      PATH: "/bin",
    };
    expect(withoutClaudeSession(env, { platform })).toEqual(filteredBefore(env, before));
  });
});

describe("deleteClaudeNames", () => {
  // Every runner's /^CLAUDE/ filter: its other names, and its own test before it ignored case.
  const filters = [
    [
      "claude-output/session-start, copilot/session-start-notify, pi/probe-session-start-notice",
      ["AI_AGENT"],
      (name) => /^CLAUDE/.test(name) || name === "AI_AGENT",
    ],
    [
      "claude-skill-listing-budget",
      [/^AI_AGENT/, "ANTHROPIC_BASE_URL"],
      (name) => /^(CLAUDE|AI_AGENT)/.test(name) || name === "ANTHROPIC_BASE_URL",
    ],
    [
      "copilot/claude-mcp-fence-probe, copilot/claude-tolerance-probe",
      [/^ANTHROPIC/],
      (name) => /^(CLAUDE|ANTHROPIC)/.test(name),
    ],
    ["codex-session-start", [/^CODEX_/, "AI_AGENT"], (name) => /^(?:CLAUDE|CODEX_)/.test(name) || name === "AI_AGENT"],
    ["opencode-notice", [/^OPENCODE/, "AI_AGENT"], (name) => /^(CLAUDE|OPENCODE)/.test(name) || name === "AI_AGENT"],
  ];

  it.each(filters)(
    "%s: on Windows, keeps the Git Bash locator in any spelling and removes every other CLAUDE name",
    (_, others) => {
      for (const locator of ["Claude_Code_Git_Bash_Path", "claude_code_git_bash_path", "CLAUDE_CODE_GIT_BASH_PATH"]) {
        const env = {
          [locator]: "C:\\Git\\bin\\bash.exe",
          CLAUDECODE: "1",
          Claude_Code_Entrypoint: "synthetic",
          claude_pid: "1",
          PATH: "C:\\Windows",
        };
        expect(deleteClaudeNames(env, others, { platform: "win32" })).toEqual({
          [locator]: "C:\\Git\\bin\\bash.exe",
          PATH: "C:\\Windows",
        });
      }
    },
  );

  it.each(
    filters.flatMap(([site, others, before]) =>
      ["linux", "darwin"].map((platform) => [site, platform, others, before]),
    ),
  )(
    "%s: on %s, removes exactly what it removed before, plus the session markers, and keeps the locator",
    (_, platform, others, before) => {
      const env = {
        CLAUDE_CODE_GIT_BASH_PATH: "/git/bash",
        Claude_Code_Git_Bash_Path: "/git/bash",
        CLAUDECODE: "1",
        Claude_Code_Entrypoint: "synthetic",
        AI_AGENT: "synthetic",
        AI_AGENT_NAME: "synthetic",
        Ai_Agent: "synthetic",
        TRACEPARENT: "synthetic",
        Traceparent: "synthetic",
        ANTHROPIC_BASE_URL: "http://127.0.0.1:9",
        ANTHROPIC_MODEL: "synthetic",
        CODEX_HOME: "/codex",
        OPENCODE_CONFIG: "/opencode",
        Opencode_Config: "/opencode",
        PATH: "/bin",
      };
      // Exact names on POSIX: AI_AGENT and TRACEPARENT as spelled, and the locator kept.
      const now = (name) =>
        (before(name) || name === "AI_AGENT" || name === "TRACEPARENT") && name !== "CLAUDE_CODE_GIT_BASH_PATH";
      expect(deleteClaudeNames({ ...env }, others, { platform })).toEqual(filteredBefore(env, now));
    },
  );
});

describe("a capture runner whose HKN_REPO predates the helper", () => {
  const runner = fileURLToPath(new URL("../.capture/opencode-v2-plugin-throw/drive.mjs", import.meta.url));

  it("loads the helper from its own checkout and reaches its first launch, which a stand-in takes", () => {
    const root = mkdtempSync(join(tmpdir(), "hooknostic-older-checkout-"));
    try {
      // A checkout with the playback utilities the runner takes from HKN_REPO,
      // and no scripts/environment-names.mjs. Its runProcess launches nothing:
      // it reports which planted names the runner's environment kept, and exits.
      const older = join(root, "older");
      mkdirSync(join(older, "scripts"), { recursive: true });
      mkdirSync(join(older, "packages", "cli", "test"), { recursive: true });
      writeFileSync(join(older, "package.json"), '{ "type": "module" }\n');
      writeFileSync(
        join(older, "scripts", "ts-resolve-hook.mjs"),
        "export async function resolve(specifier, context, next) {\n  return next(specifier, context);\n}\n",
      );
      writeFileSync(
        join(older, "packages", "cli", "test", "harness-playback.ts"),
        `export async function runProcess(command, args, options) {
  const kept = Object.keys(options.env).filter((name) => /^hkn_planted_token$/i.test(name));
  process.stdout.write(JSON.stringify({ args, kept }) + "\\n", () => process.exit(0));
  return new Promise(() => {});
}
export async function startModelPlayback() {
  throw new Error("stand-in: no model");
}
`,
      );
      const temp = join(root, "temp");
      mkdirSync(temp);
      const host = Object.fromEntries(
        Object.entries(process.env).filter(([name]) => !/KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL/i.test(name)),
      );
      const result = spawnSync(process.execPath, ["--experimental-strip-types", runner, "run:none"], {
        cwd: root,
        encoding: "utf8",
        timeout: 60_000,
        env: { ...host, HKN_REPO: older, TEMP: temp, TMP: temp, TMPDIR: temp, Hkn_Planted_Token: "synthetic" },
      });
      expect(result.status, result.stderr).toBe(0);
      // The runner's launch (scripts/isolated-launch.mjs) removes a
      // credential-shaped name in any spelling, on every platform.
      expect(JSON.parse(result.stdout.trim().split("\n").at(-1))).toEqual({ args: ["--version"], kept: [] });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("the drift driver's withoutCredentials", () => {
  const driver = pathToFileURL(fileURLToPath(new URL("./drive-capture-session.mjs", import.meta.url))).href;
  // Prints which of the planted names withoutCredentials() keeps, under the
  // name rules of the platform it is given ("-": none given, as its callers
  // call it): names only. A fourth argument stands in for the host's own
  // process.platform, set before the driver loads.
  const KEPT = `if (process.argv[4]) Object.defineProperty(process, "platform", { value: process.argv[4] });
const { withoutCredentials } = await import(process.argv[1]);
const planted = JSON.parse(process.argv[2]);
const rules = process.argv[3];
const kept = Object.keys(rules === "-" ? withoutCredentials() : withoutCredentials({ platform: rules }));
process.stdout.write(JSON.stringify(kept.filter((name) => planted.includes(name)).sort()));
`;
  const planted = {
    Openai_Api_Key: "synthetic-mixed",
    anthropic_auth_token: "synthetic-lower",
    OPENROUTER_API_KEY: "synthetic-exact",
    Hkn_Unrelated_Name: "synthetic-kept",
  };

  /** The planted names withoutCredentials() keeps, run in a Node child that inherits them. */
  function keptByDriver(platform, hostPlatform = "") {
    // None of the host's credential-shaped variables reaches the child, in any
    // spelling: Windows hands a child one value per name, so a host's
    // OPENAI_API_KEY would stand in for the planted `Openai_Api_Key`.
    const host = Object.fromEntries(
      Object.entries(process.env).filter(
        ([name]) => !/KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|^AWS_|^AZURE_|^CLAUDE_CODE_USE_/i.test(name),
      ),
    );
    const result = spawnSync(
      process.execPath,
      [
        "--experimental-strip-types",
        "--input-type=module",
        "-e",
        KEPT,
        driver,
        JSON.stringify(Object.keys(planted)),
        platform,
        hostPlatform,
      ],
      { env: { ...host, ...planted }, encoding: "utf8", timeout: 60_000 },
    );
    expect(result.status, result.stderr).toBe(0);
    return JSON.parse(result.stdout);
  }

  // The same on every platform: a Windows child reads every spelling as one
  // name, and on POSIX the other spellings are variables no harness needs.
  // Each platform's rules run on every host.
  it.for(["win32", "linux", "darwin"])("removes a credential in any spelling, under %s name rules", (platform) => {
    expect(keptByDriver(platform)).toEqual(["Hkn_Unrelated_Name"]);
  });

  // Whatever host it runs on: a Windows host folds names whatever it is asked,
  // so only a POSIX host shows a driver that follows the host's own rules. The
  // host's platform is set in the child, so a Windows run catches that too.
  it.for(["win32", "linux", "darwin"])(
    "removes a credential in any spelling on a %s host, as its callers call it and under each platform's rules",
    (host) => {
      expect(keptByDriver("-", host), "no platform given").toEqual(["Hkn_Unrelated_Name"]);
      for (const platform of ["win32", "linux", "darwin"]) {
        expect(keptByDriver(platform, host), `${platform} rules`).toEqual(["Hkn_Unrelated_Name"]);
      }
    },
  );
});
