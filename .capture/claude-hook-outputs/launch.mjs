// Every child a claude-hook-outputs runner starts goes through one launcher:
// binary discovery, `--version`, each project's `git init`, CLI builds, the
// generated runtime run on its own, and Claude Code headless or under a pty.
// The launcher holds the runner's isolated environment, and checks the
// environment each launch would actually get before starting it, so a home,
// application-data, temp or config path outside the scratch folder stops the
// launch (.capture/README.md; the owner's rule: no harness runs against the
// real account home). Kept free of the playback harness, so a test can drive
// it (scripts/claude-hook-outputs-environment.test.mjs).
import { execFileSync, spawn } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { withoutNames } from "../../scripts/environment-names.mjs";
import { startPtyHost } from "../../scripts/pty-process.mjs";
import {
  assertIsolatedEnvironment,
  assertPathInside,
  cleanEnv,
  GIT_FAMILY,
  isolatedHome,
  LOOPBACK_API_KEY,
  NODE_RUNTIME_NAMES,
  REDIRECT_NAMES,
  REQUIRED_CHILD_ENV,
  withValues,
} from "./environment.mjs";
import { claudeBinary, claudeVersion, prepareRun } from "./run.mjs";

/**
 * A launcher for one runner invocation: a fresh home inside `scratch`
 * (isolatedHome), and an environment from `base` without credentials or an
 * enclosing session's variables (cleanEnv) with that home and no
 * auto-update. `runProcess` is the runner's own way to start Claude Code
 * headless; `execFile` defaults to execFileSync, and `startProcess`, which
 * starts the pty host, to spawn (tests give stand-ins). Each launch method
 * checks the environment its child gets first (assertIsolatedEnvironment), and
 * the pty host's working folder, and throws without starting it if a check
 * fails.
 *
 * @param {string} scratch the runner's scratch folder (runnerArgs), existing
 * @param {{ base?: Record<string, string | undefined>, platform?: string, execFile?: Function, runProcess?: Function, startProcess?: Function }} [options]
 */
/**
 * The real home's Claude files: ~/.claude itself, each entry at its top level,
 * and ~/.claude.json, each with its size and modification time (null if
 * absent). Read only. Deeper files show only as their top-level folder's
 * time, and only where the filesystem updates it.
 */
export function listRealHome(realHome) {
  const listing = new Map();
  const add = (path) => {
    try {
      const stat = lstatSync(path);
      listing.set(path, { size: stat.size, mtimeMs: stat.mtimeMs });
    } catch {
      listing.set(path, null);
    }
  };
  const claude = join(realHome, ".claude");
  add(claude);
  add(join(realHome, ".claude.json"));
  let names = [];
  try {
    names = readdirSync(claude);
  } catch {
    // no ~/.claude
  }
  for (const name of names) add(join(claude, name));
  return listing;
}

/** What differs between two listRealHome listings: added, removed or changed paths. */
export function compareListings(before, after) {
  const changes = [];
  for (const path of new Set([...before.keys(), ...after.keys()])) {
    const was = before.get(path) ?? null;
    const now = after.get(path) ?? null;
    if (was === null && now === null) continue;
    if (was === null) changes.push({ path, kind: "added", after: now });
    else if (now === null) changes.push({ path, kind: "removed", before: was });
    else if (was.size !== now.size || was.mtimeMs !== now.mtimeMs) changes.push({ path, kind: "changed", before: was, after: now });
  }
  return changes;
}

export function createLauncher(
  scratch,
  { base = process.env, platform = process.platform, execFile = execFileSync, runProcess, startProcess = spawn, realHome = homedir() } = {},
) {
  const root = mkdtempSync(join(scratch, "home-"));
  const home = isolatedHome(root, { platform });
  for (const name of ["HOME", "APPDATA", "LOCALAPPDATA", "TEMP", "CLAUDE_CONFIG_DIR"]) mkdirSync(home[name], { recursive: true });
  // The working folder of a child its caller gives none, so that none runs in
  // the runner's own (the checkout): `where claude`, which on Windows looks in
  // the working folder first, --version, the generated runtime's cold starts.
  const workdir = join(root, "work");
  mkdirSync(workdir);
  // Removed before anything is set, in any spelling on Windows: credentials
  // and their selectors (cleanEnv), every Git override (GIT_DIR,
  // GIT_CONFIG_SYSTEM, ...), the XDG folders, and Node's preloads and paths
  // (NODE_OPTIONS, ...). Then the home, GIT_CHILD_ENV, and no auto-update.
  const inherited = withoutNames(cleanEnv(base, { platform }), [GIT_FAMILY, ...REDIRECT_NAMES, ...NODE_RUNTIME_NAMES], { platform });
  // NODE_CHILD_ENV turns coverage off under the exact key Node's spawn checks,
  // so it cannot copy this process's NODE_V8_COVERAGE back into a child.
  const env = withValues(inherited, { ...home, ...REQUIRED_CHILD_ENV }, { platform });

  /** `childEnv` if a child may start with it; throws otherwise. */
  const check = (childEnv) => {
    assertIsolatedEnvironment(childEnv, scratch, { platform });
    return childEnv;
  };
  check(env);

  /**
   * `start`, run only once the environment in its options passes the check
   * and its working folder (`workdir` when the caller gives none) is inside
   * the scratch folder.
   */
  const guarded = (start, what) => (file, args, options = {}) => {
    const effective = { ...options, cwd: options.cwd ?? workdir };
    check(effective.env);
    assertPathInside(effective.cwd, "the child's working folder", scratch, { platform });
    if (typeof start !== "function") throw new Error(`createLauncher was given no ${what}`);
    return start(file, args, effective);
  };
  const exec = guarded(execFile, "execFile");
  const startHeadless = guarded(runProcess, "runProcess");

  // The real home's Claude files around each Claude run. Scratch paths direct
  // where Claude Code writes; they do not take away access to the real home.
  // So each run lists the real ~/.claude top level and ~/.claude.json (path,
  // size, modification time) before and after, and keeps what changed, without
  // claiming who changed it: another Claude Code session on the host may have.
  const realHomeChanges = [];
  const watchRealHome = (launch) => {
    const before = listRealHome(realHome);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const changes = compareListings(before, listRealHome(realHome));
      if (changes.length === 0) return;
      realHomeChanges.push({ launch, at: new Date().toISOString(), note: "changed during the run, writer unknown", changes });
      process.stderr.write(`real home: ${changes.length} change(s) to ~/.claude or ~/.claude.json during a ${launch} run, writer unknown\n`);
    };
  };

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
        ANTHROPIC_API_KEY: LOOPBACK_API_KEY,
        ANTHROPIC_BASE_URL: baseUrl,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT: "1",
        DISABLE_AUTOUPDATER: "1",
        DISABLE_TELEMETRY: "1",
        ...extra,
      }),
    /** A synchronous child: a CLI build, the generated runtime on its own. */
    exec,
    /** Claude Code headless (the runner's runProcess), with the real home watched around it. */
    runProcess: (file, args, options = {}) => {
      const finish = watchRealHome("headless");
      return Promise.resolve(startHeadless(file, args, options)).finally(finish);
    },
    /**
     * What changed in the real ~/.claude top level or ~/.claude.json during
     * each Claude run since the last call, each marked "changed during the
     * run, writer unknown"; the runners put it in their summaries.
     */
    takeRealHomeChanges: () => realHomeChanges.splice(0),
    /**
     * Claude Code under a pty, opened by a separate host process
     * (scripts/pty-host.mjs) started in the checked environment and a working
     * folder inside the scratch folder. node-pty's own children (on Windows,
     * the console-list agent it forks to kill a terminal) inherit the host's
     * environment and folder, never the runner's.
     */
    spawnPty: (file, args, options = {}) => {
      check(options.env);
      if (typeof options.cwd !== "string") {
        throw new Error("the pty host needs a working folder inside the scratch folder: without one it would inherit the runner's");
      }
      assertPathInside(options.cwd, "the pty host's working folder", scratch, { platform });
      const finish = watchRealHome("pty");
      const term = startPtyHost(file, args, { ...options, platform, startProcess });
      term.onExit(finish);
      return term;
    },
    binary: () => claudeBinary(launcher.env, { exec, platform }),
    version: (binary) => claudeVersion(binary, launcher.env, { exec, platform }),
    prepareRun: (root, name, hooks, answers = {}, settings = {}) =>
      prepareRun(root, name, hooks, answers, settings, { env: launcher.env, exec }),
  };
  return launcher;
}
