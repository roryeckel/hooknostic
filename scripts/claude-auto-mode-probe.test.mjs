// .capture/claude-auto-mode-rewrite: the paid probe's refusals, the
// environments its children get, what its records hold, and what
// flag-fetch.mjs records. No harness starts: preflight, the environment
// builders and the version check run in this process (the version check with a
// stand-in `claude`), the hook and the MCP server are started on their own
// with a stand-in token, and the probe itself is spawned only to show that it
// refuses under the test runner.
import { Buffer } from "node:buffer";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { verifyBinary } from "../.capture/claude-auto-mode-rewrite/binary.mjs";
import {
  featureFlagRecord,
  FLAG_FETCH_OFF,
  flagFetchOffVariables,
} from "../.capture/claude-auto-mode-rewrite/flag-fetch.mjs";
import {
  AGENT_MARKERS,
  assertPaidEnvironment,
  AUTOMATION_NAMES,
  checkVersion,
  namesHolding,
  paidEnvironment,
  preflight,
  SPEND_FLAG,
  within,
} from "../.capture/claude-auto-mode-rewrite/preflight.mjs";
import { runEntry } from "../.capture/claude-auto-mode-rewrite/promote-run.mjs";
import {
  digestArgs,
  digestRedactor,
  exactRedactor,
  readDigestArgs,
  REDACTED,
} from "../.capture/claude-auto-mode-rewrite/redact-secret.mjs";
import { createLogicalScreen, writeScreenCaptures } from "../.capture/claude-auto-mode-rewrite/screen-capture.mjs";
import { createLauncher } from "../.capture/claude-hook-outputs/launch.mjs";
import { spawnHelperCheck } from "./pty-helper.mjs";
import { startPtyHost } from "./pty-process.mjs";

// Why the test that opens a real terminal cannot run here, or undefined.
const ptyRuns = (() => {
  try {
    createRequire(new URL("../packages/cli/package.json", import.meta.url))("node-pty");
  } catch {
    return "node-pty does not load";
  }
  return spawnHelperCheck();
})();

const repo = fileURLToPath(new URL("..", import.meta.url));
const here = fileURLToPath(new URL("../.capture/claude-auto-mode-rewrite/", import.meta.url));
const probe = join(here, "probe.mjs");

// A stand-in token: token characters only, long enough to redact by digest.
const TOKEN = "hkn-test-oauth-token_4c1f9e2a7b3d5f60";

function withScratch(run) {
  const scratch = mkdtempSync(join(tmpdir(), "hkn-auto-mode-probe-"));
  try {
    return run(scratch);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

async function withScratchAsync(run) {
  const scratch = mkdtempSync(join(tmpdir(), "hkn-auto-mode-probe-"));
  try {
    return await run(scratch);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** A minimal PE header: "MZ", e_lfanew at 0x3C naming 0x40, and "PE\0\0" there. */
function peStandIn(offset = 0x40) {
  const bytes = Buffer.alloc(Math.max(offset + 8, 0x48));
  bytes.write("MZ", 0, "latin1");
  bytes.writeUInt32LE(offset, 0x3c);
  bytes.write("PE\0\0", offset, "latin1");
  return bytes;
}

/** Stand-in files carrying each platform's native magic; nothing runs them. */
const NATIVE_STAND_INS = {
  win32: peStandIn(),
  linux: Buffer.concat([Buffer.from("7f454c46020101", "hex"), Buffer.alloc(57)]),
  darwin: Buffer.concat([Buffer.from("cffaedfe", "hex"), Buffer.alloc(28)]),
};

/**
 * A file to name as --claude: by default a stand-in in this host's native
 * format, so a paid run's header check passes; nothing runs it.
 */
function binaryIn(dir, name = "claude-binary", content = NATIVE_STAND_INS[process.platform] ?? NATIVE_STAND_INS.linux) {
  const path = join(dir, name);
  writeFileSync(path, content);
  return path;
}

const paidArgs = (claude, ...extra) => [
  "--paid",
  SPEND_FLAG,
  "--claude",
  claude,
  "--claude-version",
  "9.9.9",
  ...extra,
];
const quiet = { PATH: process.env.PATH ?? "", HKN_CLAUDE_OAUTH_TOKEN: TOKEN };
const tty = { stdin: true, stdout: true };
/** preflight as run by hand from a terminal, unless the input says otherwise. */
const run = (input) => preflight({ terminal: tty, ...input });

describe("preflight", () => {
  it("refuses --paid without the flag naming the spend", () => {
    withScratch((scratch) => {
      const claude = binaryIn(scratch);
      expect(() => run({ argv: ["--paid", "--claude", claude, "--claude-version", "9.9.9"], env: quiet })).toThrow(
        `--paid spends model credits: pass ${SPEND_FLAG} as well`,
      );
    });
  });

  it.each(AUTOMATION_NAMES)("refuses to start under %s, a CI service or test runner", (name) => {
    withScratch((scratch) => {
      expect(() =>
        run({ argv: paidArgs(binaryIn(scratch), "--scratch", scratch), env: { ...quiet, [name]: "true" } }),
      ).toThrow(/this is CI or a test runner/);
    });
  });

  // Review finding: an empty marker passed. Present at all is set.
  it.each(AUTOMATION_NAMES)("treats %s set to an empty value as set", (name) => {
    withScratch((scratch) => {
      expect(() =>
        run({ argv: paidArgs(binaryIn(scratch), "--scratch", scratch), env: { ...quiet, [name]: "" } }),
      ).toThrow(/this is CI or a test runner/);
    });
  });

  it("reads an automation variable in any spelling on Windows", () => {
    withScratch((scratch) => {
      expect(() =>
        run({ argv: paidArgs(binaryIn(scratch), "--scratch", scratch), env: { ...quiet, Ci: "1" }, platform: "win32" }),
      ).toThrow(/CI is set/);
    });
  });

  // Review finding: a run from inside an agent session was not refused.
  it.each(AGENT_MARKERS)("refuses to start inside an agent session marked by %s, even empty", (name) => {
    withScratch((scratch) => {
      for (const value of ["1", ""]) {
        expect(() =>
          run({ argv: paidArgs(binaryIn(scratch), "--scratch", scratch), env: { ...quiet, [name]: value } }),
        ).toThrow(/inside an agent session/);
      }
    });
  });

  it("refuses unless stdin and stdout are both a terminal", () => {
    withScratch((scratch) => {
      const argv = paidArgs(binaryIn(scratch), "--scratch", scratch);
      for (const terminal of [{ stdin: false, stdout: true }, { stdin: true, stdout: false }, undefined]) {
        expect(() => preflight({ argv, env: quiet, terminal })).toThrow(/stdin and stdout must both be a terminal/);
      }
      expect(run({ argv, env: quiet }).paid).toBe(true);
    });
  });

  // Review finding: the check once read the environment after cleanEnv() had
  // dropped every CLAUDE_* name, so the two CLAUDE_CODE_* switches were
  // stripped silently and the run went ahead.
  it.each(FLAG_FETCH_OFF)("refuses --flags-on with an inherited %s, before any variable is removed", (name) => {
    withScratch((scratch) => {
      expect(() =>
        run({ argv: paidArgs(binaryIn(scratch), "--flags-on", "--scratch", scratch), env: { ...quiet, [name]: "1" } }),
      ).toThrow(`--flags-on needs feature-flag fetching, but the environment sets ${name}`);
    });
  });

  // Review finding: the token's value under another name was found only after
  // --version and git init had run with it. Preflight refuses it, before any
  // child or folder exists.
  it("refuses the token's value under any other name, before anything starts", () => {
    withScratch((scratch) => {
      const folder = join(scratch, "runs");
      const argv = paidArgs(binaryIn(scratch), "--scratch", folder);
      for (const env of [
        { ...quiet, SOME_SETTING: TOKEN },
        { ...quiet, Another: `prefix:${TOKEN}:suffix` },
      ]) {
        const error = (() => {
          try {
            run({ argv, env });
          } catch (caught) {
            return caught;
          }
          return undefined;
        })();
        expect(error?.message).toMatch(/also holds? the token's value/);
        expect(error.message.includes(TOKEN)).toBe(false);
      }
      expect(existsSync(folder)).toBe(false);
      expect(
        namesHolding({ A: TOKEN, B: "x", HKN_CLAUDE_OAUTH_TOKEN: TOKEN }, TOKEN, ["HKN_CLAUDE_OAUTH_TOKEN"]),
      ).toEqual(["A"]);
    });
  });

  // Review finding: the exemption folded names on every platform, so on POSIX
  // a lower-case twin of the token's variable, a variable of its own, passed.
  it("exempts the token's own variable as each platform reads names", () => {
    const env = { PATH: "x", HKN_CLAUDE_OAUTH_TOKEN: TOKEN, hkn_claude_oauth_token: TOKEN };
    expect(namesHolding(env, TOKEN, ["HKN_CLAUDE_OAUTH_TOKEN"], { platform: "linux" })).toEqual([
      "hkn_claude_oauth_token",
    ]);
    expect(namesHolding(env, TOKEN, ["HKN_CLAUDE_OAUTH_TOKEN"], { platform: "win32" })).toEqual([]);
    withScratch((scratch) => {
      const folder = join(scratch, "runs");
      // A PE stand-in, so the Windows run below passes the header check on any host.
      const argv = paidArgs(binaryIn(scratch, "claude-binary", NATIVE_STAND_INS.win32), "--scratch", folder);
      // POSIX: the twin is refused, before anything exists.
      expect(() => run({ argv, env: { ...quiet, hkn_claude_oauth_token: TOKEN }, platform: "linux" })).toThrow(
        /hkn_claude_oauth_token also holds the token's value/,
      );
      expect(existsSync(folder)).toBe(false);
      // Windows: the lower-case spelling is the token's own variable, and the run goes ahead.
      expect(run({ argv, env: { PATH: "x", hkn_claude_oauth_token: TOKEN }, platform: "win32" }).paid).toBe(true);
    });
  });

  // Review finding: a variable named after the token carried it in its name,
  // and the refusal would have printed that name.
  it("refuses a variable whose name holds the token, naming it with the token redacted", () => {
    withScratch((scratch) => {
      const argv = paidArgs(binaryIn(scratch), "--scratch", join(scratch, "runs"));
      for (const platform of ["linux", "win32"]) {
        const error = (() => {
          try {
            run({ argv, env: { ...quiet, [`SAVED_${TOKEN}`]: "1" }, platform });
          } catch (caught) {
            return caught;
          }
          return undefined;
        })();
        expect(error?.message).toMatch(/also holds the token's value/);
        expect(error.message).toContain(`SAVED_${REDACTED}`);
        expect(error.message.includes(TOKEN)).toBe(false);
      }
      expect(() =>
        assertPaidEnvironment(
          { [`SAVED_${TOKEN}`]: "1" },
          { CLAUDE_CODE_OAUTH_TOKEN: TOKEN },
          { scratch, flagsOn: true },
        ),
      ).toThrow(/the token may not be in the environment/);
    });
  });

  // Review finding: on Windows the pty host runs a .cmd or .bat through
  // cmd.exe, which would then hold the token. A paid run takes only a file whose header matches a native
  // executable only; the dry run, which holds no credential, takes a wrapper.
  it("refuses a .cmd or .bat binary for a paid run, before anything starts, and lets the dry run use one", () => {
    withScratch((scratch) => {
      const folder = join(scratch, "runs");
      for (const name of ["claude.cmd", "claude.bat", "CLAUDE.CMD"]) {
        const wrapper = binaryIn(scratch, name, "@echo off\r\n");
        expect(() => run({ argv: paidArgs(wrapper, "--scratch", folder), env: quiet, platform: "win32" })).toThrow(
          /wrapper, which the pty host runs through cmd\.exe/,
        );
        expect(existsSync(folder)).toBe(false);
        const dry = run({
          argv: ["--dry-run", "--claude", wrapper, "--claude-version", "9.9.9", "--scratch", folder],
          env: { PATH: "x" },
          platform: "win32",
        });
        expect(dry.paid).toBe(false);
      }
      expect(existsSync(folder)).toBe(false);
    });
  });

  // Review finding: on POSIX only a `#!` script was refused, so executable
  // text with no shebang passed, and node-pty's execvp would hand it, with the
  // token, to /bin/sh. The runner's platform's own format is now required,
  // recognised by its magic number.
  describe("a paid run's binary has a header matching the runner's platform's native format", () => {
    const hex = (text, length = 64) => Buffer.concat([Buffer.from(text, "hex"), Buffer.alloc(length)]);
    const machO = ["feedface", "cefaedfe", "feedfacf", "cffaedfe", "cafebabe", "bebafeca", "cafebabf", "bfbafeca"];
    const accepted = {
      win32: { "a PE image": peStandIn(), "a PE image with its signature further in": peStandIn(0x100) },
      linux: { "an ELF image": NATIVE_STAND_INS.linux },
      darwin: Object.fromEntries(machO.map((magic) => [`Mach-O ${magic}`, hex(magic)])),
    };
    const refusedEverywhere = {
      "a shebang script": Buffer.from("#!/usr/bin/env node\nconsole.log(1)\n"),
      "executable text with no shebang": Buffer.from('echo claude\nexec node cli.js "$@"\n'),
      "an empty file": Buffer.alloc(0),
      "a file shorter than the magic": Buffer.from("7f45", "hex"),
    };
    const refusedOn = {
      win32: {
        ...refusedEverywhere,
        "MZ with no PE signature": Buffer.concat([Buffer.from("MZ"), Buffer.alloc(0x46)]),
        "MZ naming a signature past the end": peStandIn(0x40).subarray(0, 0x40),
        "an ELF image": NATIVE_STAND_INS.linux,
        "a Mach-O image": NATIVE_STAND_INS.darwin,
      },
      linux: {
        ...refusedEverywhere,
        "a PE image": peStandIn(),
        "a Mach-O image": NATIVE_STAND_INS.darwin,
        "ELF magic cut short": hex("7f454c", 0),
      },
      darwin: {
        ...refusedEverywhere,
        "a PE image": peStandIn(),
        "an ELF image": NATIVE_STAND_INS.linux,
        "Mach-O magic cut short": hex("cffaed", 0),
      },
    };
    const paid = (scratch, content, platform) =>
      run({
        argv: paidArgs(binaryIn(scratch, "claude-under-test", content), "--scratch", join(scratch, "runs")),
        env: quiet,
        platform,
      });

    for (const platform of ["win32", "linux", "darwin"]) {
      it(`accepts each recognised header signature on ${platform}`, () => {
        withScratch((scratch) => {
          for (const [what, content] of Object.entries(accepted[platform])) {
            expect(paid(scratch, content, platform).paid, what).toBe(true);
          }
          expect(existsSync(join(scratch, "runs"))).toBe(false);
        });
      });

      it(`refuses anything else on ${platform}, before any folder or child`, () => {
        withScratch((scratch) => {
          for (const [what, content] of Object.entries(refusedOn[platform])) {
            expect(() => paid(scratch, content, platform), what).toThrow(
              /header does not match a recognised signature for (a PE image|an ELF image|a Mach-O image)/,
            );
          }
          expect(existsSync(join(scratch, "runs"))).toBe(false);
        });
      });
    }

    it("refuses a platform with no known native format", () => {
      withScratch((scratch) => {
        expect(() => paid(scratch, NATIVE_STAND_INS.linux, "freebsd")).toThrow(
          /no native executable format is known for freebsd/,
        );
      });
    });
  });

  it("needs the OAuth token for a paid run, of a shape the hook and MCP server can redact", () => {
    withScratch((scratch) => {
      const argv = paidArgs(binaryIn(scratch), "--scratch", scratch);
      expect(() => run({ argv, env: { PATH: "x" } })).toThrow(/--paid needs HKN_CLAUDE_OAUTH_TOKEN/);
      expect(() => run({ argv, env: { PATH: "x", HKN_CLAUDE_OAUTH_TOKEN: "short" } })).toThrow(/16 or more/);
      expect(() => run({ argv, env: { PATH: "x", HKN_CLAUDE_OAUTH_TOKEN: `${TOKEN} with spaces` } })).toThrow(
        /16 or more/,
      );
    });
  });

  it("takes --scratch and its operand first, so the operand is never read as an option", () => {
    withScratch((scratch) => {
      const claude = binaryIn(scratch);
      expect(() => run({ argv: ["--scratch", SPEND_FLAG, ...paidArgs(claude)], env: quiet })).toThrow(
        "--scratch needs a folder",
      );
      expect(() =>
        run({ argv: ["--scratch", scratch, "--scratch", scratch, ...paidArgs(claude)], env: quiet }),
      ).toThrow("--scratch given twice");
      const folder = join(scratch, "runs");
      expect(run({ argv: [...paidArgs(claude), `--scratch=${folder}`], env: quiet }).scratch).toBe(folder);
    });
  });

  it("pins the binary by absolute path and version, and refuses anything else on the command line", () => {
    withScratch((scratch) => {
      const claude = binaryIn(scratch);
      const env = quiet;
      expect(() => run({ argv: ["--dry-run", "--claude", "claude", "--claude-version", "9.9.9"], env })).toThrow(
        /absolute path/,
      );
      expect(() => run({ argv: ["--dry-run", "--claude", claude], env })).toThrow(/--claude-version/);
      expect(() => run({ argv: ["--dry-run", "--claude", claude, "--claude-version", "latest"], env })).toThrow(
        /x\.y\.z/,
      );
      expect(() =>
        run({
          argv: ["--dry-run", "--claude", join(scratch, "none"), "--claude-version", "9.9.9", "--scratch", scratch],
          env,
        }),
      ).toThrow(/names no file/);
      expect(() => run({ argv: [...paidArgs(claude), "--extra"], env })).toThrow(/unknown argument --extra/);
      expect(checkVersion("9.9.9", "9.9.9")).toBe("9.9.9");
      expect(() => checkVersion("9.9.8", "9.9.9")).toThrow("the binary is 9.9.8, not the pinned 9.9.9");
    });
  });

  it("refuses a scratch folder in the checkout, in the real ~/.claude, or holding the real home", () => {
    withScratch((scratch) => {
      const claude = binaryIn(scratch);
      const realHome = join(scratch, "home");
      const check = (folder) => () => run({ argv: [...paidArgs(claude), "--scratch", folder], env: quiet, realHome });
      expect(check(join(repo, "scratch-here"))).toThrow(/inside the checkout/);
      expect(check(join(realHome, ".claude", "runs"))).toThrow(/inside the real ~\/.claude/);
      expect(check(scratch)).toThrow(/holds the real home/);
      expect(existsSync(join(repo, "scratch-here"))).toBe(false);
    });
  });

  // Review finding: a name that merely began with ".." was read as a parent
  // step, so a folder inside a prohibited one passed. A fake home: the real
  // one is never touched.
  it("compares whole path segments, so a folder named ..name inside a prohibited one is inside it", () => {
    withScratch((scratch) => {
      const claude = binaryIn(scratch);
      const realHome = join(scratch, "home");
      const check = (folder) => () => run({ argv: [...paidArgs(claude), "--scratch", folder], env: quiet, realHome });
      expect(check(join(repo, "..scratch"))).toThrow(/inside the checkout/);
      expect(check(join(realHome, ".claude", "..runs"))).toThrow(/inside the real ~\/.claude/);
      expect(within(join(scratch, "..runs", "x"), scratch)).toBe(true);
      expect(within(join(scratch, "..", "elsewhere"), scratch)).toBe(false);
      expect(existsSync(join(repo, "..scratch"))).toBe(false);
    });
  });

  // Review finding: segments were split on both slashes on every platform, so
  // on POSIX, where a backslash is an ordinary filename character, a child
  // named `..\scratch` read as a parent step. Each platform's rules, through
  // its own path module, on any host.
  it("splits path segments on the platform's own separator only", () => {
    const posix = { platform: "linux", pathModule: nodePath.posix, realpath: (path) => path };
    expect(within("/repo/..\\scratch", "/repo", posix)).toBe(true);
    expect(within("/repo/..scratch/x", "/repo", posix)).toBe(true);
    expect(within("/repo/../scratch", "/repo", posix)).toBe(false);
    expect(within("/elsewhere", "/repo", posix)).toBe(false);
    const win32 = { platform: "win32", pathModule: nodePath.win32, realpath: (path) => path };
    expect(within("C:\\repo\\..scratch", "C:\\repo", win32)).toBe(true);
    expect(within("C:\\repo\\..\\scratch", "C:\\repo", win32)).toBe(false);
    expect(within("C:/repo/../scratch", "C:\\repo", win32)).toBe(false);
    expect(within("c:\\REPO\\sub", "C:\\repo", win32)).toBe(true);
    expect(within("D:\\repo", "C:\\repo", win32)).toBe(false);
  });

  it("keeps a real folder named ..\\scratch inside its parent, where the filesystem allows the name", (context) => {
    if (nodePath.sep === "\\")
      context.skip("a backslash separates path segments here, so no folder can be named ..\\scratch");
    withScratch((scratch) => {
      const child = join(scratch, "..\\scratch");
      mkdirSync(child);
      expect(within(child, scratch)).toBe(true);
    });
  });

  it("refuses a scratch folder that a link inside an outside folder points into the checkout", (context) => {
    withScratch((scratch) => {
      const link = join(scratch, "to-checkout");
      try {
        symlinkSync(repo, link, process.platform === "win32" ? "junction" : "dir");
      } catch {
        context.skip();
      }
      const claude = binaryIn(scratch);
      expect(() =>
        run({
          argv: [...paidArgs(claude), "--scratch", join(link, "runs")],
          env: quiet,
          realHome: join(scratch, "home"),
        }),
      ).toThrow(/inside the checkout/);
      expect(existsSync(join(repo, "runs"))).toBe(false);
    });
  });
});

describe("the paid session's environments", () => {
  const inherited = {
    PATH: process.env.PATH ?? "",
    ANTHROPIC_API_KEY: "sk-not-real",
    HKN_CLAUDE_OAUTH_TOKEN: TOKEN,
    AWS_PROFILE: "someone",
    GIT_DIR: "/elsewhere/.git",
    NODE_OPTIONS: "--require /elsewhere/preload.js",
    XDG_CONFIG_HOME: "/elsewhere/config",
    HTTPS_PROXY: "http://proxy.invalid:8080",
    CLAUDECODE: "1",
  };

  // Review finding: the token was in the pty host's environment, so every
  // process the host or node-pty started inherited it.
  it("keeps the token out of the environment the pty host gets, and in the private one alone", () => {
    withScratch((scratch) => {
      const launcher = createLauncher(scratch, { base: inherited });
      const configDir = join(scratch, "run", "claude-config");
      const { env, privateEnv } = paidEnvironment(launcher.env, { token: TOKEN, configDir, flagsOn: true, scratch });
      expect(privateEnv).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: TOKEN });
      expect(
        Object.values(env).some((value) => String(value).includes(TOKEN)),
        "the token in the host's environment",
      ).toBe(false);
      expect(Object.keys(env).map((name) => name.toUpperCase())).not.toContain("CLAUDE_CODE_OAUTH_TOKEN");
      for (const name of Object.keys(inherited).filter((name) => name !== "PATH"))
        expect(env[name], name).toBeUndefined();
      expect(env.DISABLE_AUTOUPDATER).toBe("1");
      expect(env.NODE_V8_COVERAGE).toBe("");
      expect(env.CLAUDE_CONFIG_DIR).toBe(configDir);
      for (const name of ["HOME", "USERPROFILE", "TEMP", "TMP", "TMPDIR"])
        expect(within(env[name], scratch), name).toBe(true);
      expect(flagFetchOffVariables(env)).toEqual([]);
      const off = paidEnvironment(launcher.env, { token: TOKEN, configDir, flagsOn: false, scratch });
      expect(flagFetchOffVariables(off.env)).toEqual(["CLAUDE_CODE_DISABLE_FEATURE_FLAGS"]);
    });
  });

  it("refuses the token in the host's environment, a second credential, a Node preload, or auto-update left on", () => {
    withScratch((scratch) => {
      const launcher = createLauncher(scratch, { base: { PATH: "x" } });
      const configDir = join(scratch, "run", "claude-config");
      const good = paidEnvironment(launcher.env, { token: TOKEN, configDir, flagsOn: true, scratch });
      const check =
        (env, privateEnv = good.privateEnv, platform = process.platform) =>
        () =>
          assertPaidEnvironment(env, privateEnv, { scratch, flagsOn: true, platform });
      expect(check({ ...good.env, CLAUDE_CODE_OAUTH_TOKEN: TOKEN })).toThrow(
        /may not be in the environment the pty host/,
      );
      expect(check({ ...good.env, Claude_Code_Oauth_Token: TOKEN }, good.privateEnv, "win32")).toThrow(
        /may not be in the environment/,
      );
      expect(check({ ...good.env, SOMETHING: `x${TOKEN}` })).toThrow(/the token may not be in the environment/);
      expect(check(good.env, { CLAUDE_CODE_OAUTH_TOKEN: TOKEN, OTHER: "x" })).toThrow(/CLAUDE_CODE_OAUTH_TOKEN alone/);
      expect(check({ ...good.env, ANTHROPIC_API_KEY: "sk" })).toThrow(/ANTHROPIC_API_KEY may not be set/);
      expect(check({ ...good.env, NODE_OPTIONS: "--require x" })).toThrow(/NODE_OPTIONS may not be set/);
      expect(check({ ...good.env, DISABLE_AUTOUPDATER: "0" })).toThrow(/DISABLE_AUTOUPDATER must be set/);
      expect(check({ ...good.env, DISABLE_TELEMETRY: "1" })).toThrow(/feature-flag setting/);
      // paidEnvironment checks what it builds: a credential in the env it is given stops it.
      expect(() =>
        paidEnvironment(
          { ...launcher.env, ANTHROPIC_API_KEY: "sk" },
          { token: TOKEN, configDir, flagsOn: true, scratch },
        ),
      ).toThrow(/ANTHROPIC_API_KEY may not be set/);
    });
  });
});

/** A stand-in claude that records its environment and working folder, and reports `version`. */
function standInClaude(dir, record, version) {
  const script = join(dir, "stand-in-claude.mjs");
  writeFileSync(
    script,
    `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(record)}, JSON.stringify({ env: process.env, cwd: process.cwd() })); console.log(${JSON.stringify(`${version} (Claude Code)`)});\n`,
  );
  if (process.platform === "win32") {
    const launcher = join(dir, "claude.cmd");
    writeFileSync(launcher, '@node "%~dp0stand-in-claude.mjs" %*\r\n');
    return launcher;
  }
  const launcher = join(dir, "claude");
  writeFileSync(launcher, '#!/bin/sh\nexec node "$(dirname "$0")/stand-in-claude.mjs" "$@"\n', { mode: 0o755 });
  return launcher;
}

describe("the pinned binary's --version", () => {
  it("runs scrubbed, in a scratch folder, with auto-update off, and stops on an unpinned version", () => {
    withScratch((dir) => {
      const record = join(dir, "started.json");
      const claude = standInClaude(dir, record, "9.9.8");
      const scratch = join(dir, "scratch");
      mkdirSync(scratch);
      const base = {
        PATH: process.env.PATH ?? "",
        ...(process.env.SystemRoot === undefined ? {} : { SystemRoot: process.env.SystemRoot }),
        HKN_CLAUDE_OAUTH_TOKEN: TOKEN,
        ANTHROPIC_API_KEY: "sk-not-real",
        AWS_PROFILE: "someone",
        GIT_DIR: join(dir, "elsewhere.git"),
        XDG_CONFIG_HOME: join(dir, "elsewhere-config"),
        HTTPS_PROXY: "http://127.0.0.1:9",
        NODE_OPTIONS: "--no-deprecation",
      };
      const launcher = createLauncher(scratch, { base });
      expect(() => verifyBinary(launcher, claude, "9.9.9")).toThrow("the binary is 9.9.8, not the pinned 9.9.9");
      const started = JSON.parse(readFileSync(record, "utf8"));
      const names = Object.keys(started.env).map((name) => name.toUpperCase());
      for (const name of [
        "HKN_CLAUDE_OAUTH_TOKEN",
        "CLAUDE_CODE_OAUTH_TOKEN",
        "ANTHROPIC_API_KEY",
        "AWS_PROFILE",
        "GIT_DIR",
        "XDG_CONFIG_HOME",
        "HTTPS_PROXY",
        "NODE_OPTIONS",
      ]) {
        expect(names, name).not.toContain(name);
      }
      expect(Object.values(started.env).some((value) => String(value).includes(TOKEN))).toBe(false);
      expect(started.env.DISABLE_AUTOUPDATER).toBe("1");
      expect(started.env.NODE_V8_COVERAGE).toBe("");
      expect(within(started.cwd, scratch), started.cwd).toBe(true);
      expect(within(started.env.HOME ?? started.env.USERPROFILE, scratch), "home").toBe(true);
      expect(verifyBinary(launcher, standInClaude(dir, record, "9.9.9"), "9.9.9")).toBe("9.9.9");
    });
  });
});

describe("probe.mjs, spawned", () => {
  it("starts nothing under the test runner, and creates no folder", () => {
    withScratch((dir) => {
      const record = join(dir, "started.json");
      const claude = standInClaude(dir, record, "9.9.9");
      const scratch = join(dir, "scratch");
      const result = spawnSync(
        process.execPath,
        ["--experimental-strip-types", probe, ...paidArgs(claude, "--scratch", scratch)],
        {
          encoding: "utf8",
          timeout: 60_000,
          env: { ...process.env, HKN_CLAUDE_OAUTH_TOKEN: TOKEN, VITEST: "true" },
        },
      );
      expect(result.stderr).toMatch(/this is CI or a test runner/);
      expect(result.status).not.toBe(0);
      expect(existsSync(record)).toBe(false);
      expect(existsSync(scratch)).toBe(false);
    });
  }, 90_000);
});

/** Every file under `dir`, with its content. */
function filesUnder(dir) {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath ?? entry.path, entry.name))
    .map((path) => ({ path, text: readFileSync(path, "utf8") }));
}

// Review finding: screens were read row by row, which puts a newline at every
// soft wrap before redaction, so a token wider than the terminal was written
// split, and unredacted, to screen-*.txt.
describe("screen captures", () => {
  // Wider than the 110-column terminal, so it wraps.
  const LONG = `hkn-wide-token-${"0123456789abcdef".repeat(10)}`;
  /** Whether any 12-character piece of LONG is in `text`: a whole or split value. */
  const anyPiece = (text) =>
    Array.from({ length: LONG.length - 11 }, (_, at) => LONG.slice(at, at + 12)).some((piece) => text.includes(piece));
  const captured = async (data) =>
    withScratchAsync(async (dir) => {
      const screen = createLogicalScreen();
      await screen.write(data);
      writeScreenCaptures(dir, { afterTurn: screen.readLogical() }, exactRedactor(LONG));
      screen.dispose();
      return readFileSync(join(dir, "screen-afterTurn.txt"), "utf8");
    });

  it("redacts a value the terminal wrapped, whole, and keeps the program's own newlines", async () => {
    expect(LONG.length).toBeGreaterThan(110);
    const text = await captured(`before\r\nkey: ${LONG} end\r\nafter\r\n`);
    expect(anyPiece(text)).toBe(false);
    expect(text).toContain(`key: ${REDACTED} end`);
    expect(text.split("\n").slice(0, 3)).toEqual(["before", `key: ${REDACTED} end`, "after"]);
  });

  it("redacts a wrapped value whose first row has scrolled above the screen", async () => {
    // The token takes rows 0 and 1, 32 lines follow, and the cursor sits on
    // row 34: on a 34-row screen row 0 is in the scrollback and the top
    // visible row is the token's continuation.
    const filler = Array.from({ length: 32 }, (_, line) => `line ${line}`).join("\r\n");
    const screen = createLogicalScreen();
    await screen.write(`${LONG}\r\n${filler}\r\n`);
    // The case under test: the row read first is a soft-wrapped continuation.
    expect(screen.readLogical().startsWith(LONG)).toBe(true);
    screen.dispose();
    const text = await captured(`${LONG}\r\n${filler}\r\n`);
    expect(anyPiece(text)).toBe(false);
    expect(text.startsWith(REDACTED)).toBe(true);
  });

  it.runIf(ptyRuns === undefined)(
    "redacts a token the stand-in program prints in the session's terminal",
    async () => {
      await withScratchAsync(async (dir) => {
        const screen = createLogicalScreen();
        const term = startPtyHost(
          process.execPath,
          ["-e", "process.stdout.write('[' + process.env.HKN_PRIVATE + ']'); setInterval(() => {}, 1000)"],
          {
            env: {
              PATH: process.env.PATH ?? "",
              ...(process.env.SystemRoot === undefined ? {} : { SystemRoot: process.env.SystemRoot }),
            },
            privateEnv: { HKN_PRIVATE: LONG },
            cwd: dir,
            onError: () => {},
          },
        );
        let seen = "";
        term.onData((data) => {
          seen += data;
          void screen.write(data);
        });
        let exited = false;
        term.onExit(() => (exited = true));
        const end = Date.now() + 20_000;
        while (!seen.replace(/\s+/g, "").includes("]") && Date.now() < end) await delay(50);
        await delay(300);
        writeScreenCaptures(join(dir, "run"), { afterTurn: screen.readLogical() }, exactRedactor(LONG));
        term.kill();
        const stop = Date.now() + 20_000;
        while (!exited && Date.now() < stop) await delay(50);
        screen.dispose();
        const files = readdirSync(join(dir, "run")).filter((name) => /^screen-.*\.txt$/.test(name));
        expect(files).toEqual(["screen-afterTurn.txt"]);
        const text = readFileSync(join(dir, "run", files[0]), "utf8");
        expect(text).toContain(`[${REDACTED}]`);
        expect(anyPiece(text)).toBe(false);
      });
    },
    60_000,
  );
});

// Review finding: the hook and the MCP server wrote payloads as they arrived,
// so the token reached disk before any scrub. Now each redacts at its first
// write, from the digest and length alone.
describe("records the runner owns, redacted at their first write", () => {
  it("the hook writes a payload holding the token redacted, and is never given the token", () => {
    withScratch((dir) => {
      const out = join(dir, "captured");
      mkdirSync(out);
      const args = digestArgs(TOKEN);
      expect(args.join(" ").includes(TOKEN)).toBe(false);
      const payload = {
        tool_name: "Bash",
        tool_input: { command: `echo ${TOKEN}` },
        tool_response: { stdout: `x${TOKEN}y ${TOKEN}` },
      };
      const result = spawnSync(process.execPath, [join(here, "hook.mjs"), out, "PostToolUse", ...args], {
        input: JSON.stringify(payload),
        encoding: "utf8",
        env: {
          PATH: process.env.PATH ?? "",
          ...(process.env.SystemRoot === undefined ? {} : { SystemRoot: process.env.SystemRoot }),
        },
        timeout: 30_000,
      });
      expect(result.status, result.stderr).toBe(0);
      const files = filesUnder(dir);
      expect(files.map((file) => file.path)).toEqual([join(out, "PostToolUse.jsonl")]);
      expect(files[0].text.includes(TOKEN)).toBe(false);
      expect(files[0].text.split(REDACTED)).toHaveLength(4);
    });
  });

  it("the MCP server logs a call holding the token redacted", async () => {
    await withScratchAsync(async (dir) => {
      const log = join(dir, "echo-calls.jsonl");
      const server = spawn(process.execPath, [join(here, "echo-server.mjs"), ...digestArgs(TOKEN)], {
        env: {
          PATH: process.env.PATH ?? "",
          HKN_ECHO_LOG: log,
          ...(process.env.SystemRoot === undefined ? {} : { SystemRoot: process.env.SystemRoot }),
        },
        stdio: ["pipe", "pipe", "inherit"],
      });
      let replies = "";
      server.stdout.on("data", (chunk) => (replies += chunk));
      server.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "echo", arguments: { text: `say ${TOKEN}` } } })}\n`,
      );
      const end = Date.now() + 15_000;
      while (!replies.includes('"id":1') && Date.now() < end) await delay(50);
      server.kill();
      await new Promise((resolve) => server.on("exit", resolve));
      const text = readFileSync(log, "utf8");
      expect(text.includes(TOKEN)).toBe(false);
      expect(text).toContain(REDACTED);
    });
  }, 30_000);

  // Sweep finding: promotion wrote the committed entry redacting home paths
  // only. It now redacts by the run's recorded digest too, so a token that
  // reached the run folder still never reaches the committed file.
  it("promotion redacts a run's entry by the digest the run recorded", () => {
    withScratch((dir) => {
      const summary = {
        mode: "paid-flags-on",
        redaction: readDigestArgs(digestArgs(TOKEN)).target,
        command: "claude",
        env: {},
        prompt: "p",
        promptSent: false,
        exitedOnItsOwn: true,
        preToolUse: [{ tool: "Bash", input: { command: `echo ${TOKEN}` }, rewrote: null }],
        postToolUse: [],
        permissionDenied: [],
        permissionRequest: [],
        mcpServerRan: [],
        toolUses: [],
        toolResults: [{ tool_use_id: "t", is_error: false, content: `out ${TOKEN}` }],
        denialTextSeen: false,
      };
      writeFileSync(
        join(dir, "transcript.jsonl"),
        `${JSON.stringify({ type: "assistant", message: { id: "m", model: "x", usage: {}, content: [{ type: "text", text: TOKEN }] } })}\n`,
      );
      const entry = JSON.stringify(runEntry(dir, summary));
      expect(entry.includes(TOKEN)).toBe(false);
      expect(entry.split(REDACTED)).toHaveLength(4);
    });
  });

  it("finds the token by digest anywhere in a run of token characters, and leaves other text alone", () => {
    const redact = digestRedactor(readDigestArgs(digestArgs(TOKEN)).target);
    expect(redact(`a ${TOKEN} b`)).toBe(`a ${REDACTED} b`);
    expect(redact(`pre${TOKEN}post`)).toBe(`pre${REDACTED}post`);
    expect(redact(`${TOKEN}${TOKEN}`)).toBe(`${REDACTED}${REDACTED}`);
    expect(redact(`"${TOKEN}"`)).toBe(`"${REDACTED}"`);
    expect(redact("nothing secret here")).toBe("nothing secret here");
    expect(digestRedactor(null)(`a ${TOKEN}`)).toBe(`a ${TOKEN}`);
    expect(exactRedactor(TOKEN)(`a ${TOKEN}`)).toBe(`a ${REDACTED}`);
    expect(() => readDigestArgs(["--redact-sha256", "nothex", "--redact-length", "30"])).toThrow(/SHA-256 hex digest/);
  });
});

describe("flag-fetch.mjs", () => {
  it("names every set fetch-off variable as each platform reads names, and ignores empty ones", () => {
    const env = { PATH: "x", Do_Not_Track: "0", DISABLE_TELEMETRY: "", DISABLE_GROWTHBOOK: "1" };
    // Windows reads names in any case; on POSIX Do_Not_Track is not DO_NOT_TRACK.
    expect(flagFetchOffVariables(env, { platform: "win32" })).toEqual(["DISABLE_GROWTHBOOK", "Do_Not_Track"]);
    expect(flagFetchOffVariables(env, { platform: "linux" })).toEqual(["DISABLE_GROWTHBOOK"]);
  });

  it("records a flag-cache write only as indirect evidence, never as a confirmed fetch", () => {
    const record = featureFlagRecord({
      env: { PATH: "x" },
      before: { hasCompletedOnboarding: true },
      after: { cachedFeatureFlagsAt: 150 },
      startedAt: 120,
      endedAt: 200,
    });
    expect(record.fetching).toBe("enabled");
    expect(record.indirectFetchEvidence.sessionConfigFlagCacheWrittenInWindow).toBe(true);
    expect(JSON.stringify(record)).not.toMatch(/confirm/i);
  });
});
