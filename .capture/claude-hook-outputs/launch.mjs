// Every child a claude-hook-outputs runner starts goes through one launcher:
// binary discovery, `--version`, each project's `git init`, CLI builds, the
// generated runtime run on its own, and Claude Code headless or under a pty.
// The launcher holds the runner's isolated environment, and checks the
// environment each launch would actually get before starting it, so a home,
// application-data, temp or config path outside the scratch folder stops the
// launch (.capture/README.md; the owner's rule: no harness runs against the
// real account home). Kept free of the playback harness, so a test can drive
// it (scripts/claude-hook-outputs-environment.test.mjs).
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";

import { withoutNames } from "../../scripts/environment-names.mjs";
import { assertIsolatedEnvironment, cleanEnv, GIT_CHILD_ENV, GIT_FAMILY, isolatedHome, REDIRECT_NAMES, withValues } from "./environment.mjs";
import { claudeBinary, claudeVersion, prepareRun } from "./run.mjs";

/**
 * A launcher for one runner invocation: a fresh home inside `scratch`
 * (isolatedHome), and an environment from `base` without credentials or an
 * enclosing session's variables (cleanEnv) with that home and no
 * auto-update. `runProcess` and `spawnPty` are the runner's own ways to start
 * Claude Code; `execFile` defaults to execFileSync. Each launch method checks
 * the environment its child gets first (assertIsolatedEnvironment) and throws
 * without starting it if that check fails.
 *
 * @param {string} scratch the runner's scratch folder (runnerArgs), existing
 * @param {{ base?: Record<string, string | undefined>, platform?: string, execFile?: Function, runProcess?: Function, spawnPty?: Function }} [options]
 */
export function createLauncher(scratch, { base = process.env, platform = process.platform, execFile = execFileSync, runProcess, spawnPty } = {}) {
  const home = isolatedHome(mkdtempSync(join(scratch, "home-")), { platform });
  for (const name of ["HOME", "APPDATA", "LOCALAPPDATA", "TEMP", "CLAUDE_CONFIG_DIR"]) mkdirSync(home[name], { recursive: true });
  // Inherited redirections would lead lookups back outside: every Git
  // override (GIT_DIR, GIT_CONFIG_SYSTEM, ...) and the XDG folders are
  // removed, so each derives from the new home; of Git's variables only
  // GIT_CHILD_ENV is set.
  const inherited = withoutNames(cleanEnv(base, { platform }), [GIT_FAMILY, ...REDIRECT_NAMES], { platform });
  const env = withValues(inherited, { ...home, ...GIT_CHILD_ENV, DISABLE_AUTOUPDATER: "1" }, { platform });

  /** `childEnv` if a child may start with it; throws otherwise. */
  const check = (childEnv) => {
    assertIsolatedEnvironment(childEnv, scratch, { platform });
    return childEnv;
  };
  check(env);

  /** `start`, run only once the environment in its options passes the check. */
  const guarded = (start, what) => (file, args, options = {}) => {
    check(options.env);
    if (typeof start !== "function") throw new Error(`createLauncher was given no ${what}`);
    return start(file, args, options);
  };
  const exec = guarded(execFile, "execFile");

  const launcher = {
    scratch,
    home,
    /** The environment every child starts from. */
    env,
    check,
    /** The base environment with `extra` set (every spelling replaced), checked. */
    childEnv: (extra = {}) => check(withValues(launcher.env, extra, { platform })),
    /** Claude Code's environment against the loopback model at `baseUrl`, with a per-run config dir. */
    claudeEnv: (baseUrl, configDir, extra = {}) =>
      launcher.childEnv({
        CLAUDE_CONFIG_DIR: configDir,
        ANTHROPIC_API_KEY: "hooknostic-playback",
        ANTHROPIC_BASE_URL: baseUrl,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT: "1",
        DISABLE_AUTOUPDATER: "1",
        DISABLE_TELEMETRY: "1",
        ...extra,
      }),
    /** A synchronous child: a CLI build, the generated runtime on its own. */
    exec,
    /** Claude Code headless (the runner's runProcess). */
    runProcess: guarded(runProcess, "runProcess"),
    /** Claude Code under a pty (the runner's spawnTui). */
    spawnPty: guarded(spawnPty, "spawnPty"),
    binary: () => claudeBinary(launcher.env, { exec, platform }),
    version: (binary) => claudeVersion(binary, launcher.env, { exec, platform }),
    prepareRun: (root, name, hooks, answers = {}, settings = {}) =>
      prepareRun(root, name, hooks, answers, settings, { env: launcher.env, exec }),
  };
  return launcher;
}
