// What probe-sessions.mjs decides before it starts anything, kept apart so
// scripts/pi-probe-sessions-runner.test.mjs can check it without a harness:
// its arguments, the environment each child gets, where that environment may
// point, and how a committed record is written (.capture/README.md).
import { execFileSync, fork } from "node:child_process";
import { existsSync, linkSync, mkdirSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { withoutNames, withoutSecrets } from "../../scripts/environment-names.mjs";
import { isolatedPiEnvironment, scratchOption, within } from "./isolated-pi.mjs";

/**
 * Inherited families no child of the runner keeps, in any spelling a Windows
 * child reads: the capture and playback variables its own tee and hooks read
 * (the runner sets the ones it means), and git's, which can redirect the
 * repository or its configuration. PI_* goes in isolatedPiEnvironment.
 */
const RUNNER_FAMILIES = [/^HKN_/, /^HOOKNOSTIC_/, /^GIT_/];

/**
 * The runner's arguments. `--scratch <dir>` and `--runs <n>` are taken out,
 * operands included, before any argument is read as a session, so neither
 * operand can name one. A session marked `named` runs only when named, and
 * needs `--scratch`. `sessions` maps each label to its configuration.
 */
export function parseSessionArguments(argv, sessions) {
  const { scratch, rest } = scratchOption(argv);
  const args = [...rest];
  let runs = 1;
  const runsAt = args.indexOf("--runs");
  if (runsAt !== -1) {
    const value = args[runsAt + 1];
    runs = Number(value);
    if (value === undefined || !/^\d+$/.test(value) || runs < 1) throw new Error("--runs takes a positive integer");
    args.splice(runsAt, 2);
  }
  const evidence = args.includes("--evidence");
  const unknownOption = args.find((value) => value.startsWith("--") && value !== "--evidence");
  if (unknownOption !== undefined) throw new Error("Unknown option: " + unknownOption);
  const named = args.filter((value) => value !== "--evidence");
  for (const label of named) if (!(label in sessions)) throw new Error("Unknown session: " + label);
  const selected = Object.entries(sessions).filter(([label, config]) =>
    named.length > 0 ? named.includes(label) : config.named !== true,
  );
  const scoped = selected.filter(([, config]) => config.named === true).map(([label]) => label);
  if (scoped.length > 0 && scratch === undefined) {
    const verb = scoped.length === 1 ? "needs" : "need";
    throw new Error(`${scoped.join(", ")} ${verb} --scratch <dir>: each case runs in its own folder under it`);
  }
  if (evidence && scoped.length === 0) throw new Error("--evidence needs a stop-prevent-* session");
  return { scratch, runs, evidence, named, selected };
}

/**
 * The environment of a pi session in `root`: no credential and no enclosing
 * Claude session's names (withoutSecrets), no inherited PI_*, HKN_*,
 * HOOKNOSTIC_* or GIT_* name, each in any spelling a child reads, and only
 * what `set` adds beside isolatedPiEnvironment's home, agent directory and
 * offline switches.
 */
export function sessionEnvironment(baseEnv, root, set, { platform = process.platform } = {}) {
  return isolatedPiEnvironment(runnerBaseEnvironment(baseEnv, { platform }), root, { set, platform });
}

/**
 * `baseEnv` without secrets (the shared credential names, every
 * credential-shaped name, and an enclosing Claude session's names) and
 * without the runner's families, for a helper that builds its own
 * isolatedPiEnvironment from it (isolatedPiVersion). pi needs no secret: the
 * loopback provider's key is written into its extension.
 */
export function runnerBaseEnvironment(baseEnv, { platform = process.platform } = {}) {
  return withoutNames(withoutSecrets(baseEnv, { platform }), RUNNER_FAMILIES, { platform });
}

/** The environment of any other child (git, taskkill, the bundler): a session's, with nothing set. */
export function childEnvironment(baseEnv, root, { platform = process.platform } = {}) {
  return sessionEnvironment(baseEnv, root, {}, { platform });
}

/** The names whose values are a home or state location a child reads or writes. */
const LOCATIONS = [
  "HOME",
  "USERPROFILE",
  "PI_CODING_AGENT_DIR",
  "HKN_CAPTURE_DIR",
  "HOOKNOSTIC_PLAYBACK_TRACE",
  "GIT_CONFIG_GLOBAL",
];

/** `path` made comparable: the nearest existing ancestor's real path, case folded on Windows. */
function comparable(path, platform) {
  let existing = resolve(path);
  const tail = [];
  while (!existsSync(existing)) {
    const parent = dirname(existing);
    if (parent === existing) break;
    tail.unshift(existing.slice(parent.length).replace(/^[\\/]/, ""));
    existing = parent;
  }
  const real = existsSync(existing) ? resolve(realpathSync.native(existing), ...tail) : resolve(path);
  return platform === "win32" ? real.toLowerCase() : real;
}

/**
 * Refuses an environment whose home or state locations, or a working folder,
 * lie outside `boundary` (the runner's --scratch folder, or the case's own
 * temporary folder without one).
 */
export function assertInside(boundary, env, cwds = [], { platform = process.platform } = {}) {
  const limit = comparable(boundary, platform);
  const named = Object.entries(env).filter(([name]) =>
    LOCATIONS.includes(platform === "win32" ? name.toUpperCase() : name),
  );
  for (const [name, value] of [...named, ...cwds.map((cwd) => ["working folder", cwd])]) {
    // `..` is refused as written: resolve() drops it before any link is
    // followed, and a POSIX system follows the link first.
    const climbs = typeof value === "string" && value.split(/[\\/]+/).includes("..");
    if (typeof value !== "string" || value === "" || climbs || !within(comparable(value, platform), limit)) {
      throw new Error(`${name} (${value}) is outside ${boundary}: the runner keeps every home and state location there`);
    }
  }
}

/**
 * Writes `text` to `path` only where no file is: the whole file appears at
 * once or not at all, and an existing record is never replaced.
 */
export function writeNewRecord(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  if (existsSync(path)) throw new Error(`Refusing to replace ${path}`);
  const staged = `${path}.${process.pid}.staged`;
  writeFileSync(staged, text, { flag: "wx" });
  try {
    // A hard link to the complete staged file: atomic, and fails if `path` exists.
    linkSync(staged, path);
  } catch (error) {
    if (error?.code === "EEXIST") throw new Error(`Refusing to replace ${path}`);
    throw error;
  } finally {
    unlinkSync(staged);
  }
}

/**
 * The environment git runs in from `root`: a child's (every inherited GIT_*
 * name gone in any spelling), then, set after that removal, no system
 * configuration (GIT_CONFIG_NOSYSTEM), a global configuration that is an empty
 * file in `root` (GIT_CONFIG_GLOBAL, so neither ~/.gitconfig nor an XDG one is
 * read), and no optional locks (GIT_OPTIONAL_LOCKS=0, so a read-only command
 * never rewrites the index). Only the checkout's own repository configuration
 * is read. Creates the empty file.
 */
export function gitEnvironment(baseEnv, root, { platform = process.platform } = {}) {
  const globalConfig = resolve(root, "empty.gitconfig");
  mkdirSync(root, { recursive: true });
  if (!existsSync(globalConfig)) writeFileSync(globalConfig, "");
  return sessionEnvironment(
    baseEnv,
    root,
    { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: globalConfig, GIT_OPTIONAL_LOCKS: "0" },
    { platform },
  );
}

/**
 * Runs git against the checkout `repo` from `cwd` (a scratch folder, so git's
 * process starts there), in an environment from {@link gitEnvironment}: `-C`
 * points it at the checkout, and `--no-optional-locks` keeps `git status`
 * from writing the refreshed index back. Callers use only commands that never
 * write otherwise (`status`, `ls-files`, `rev-parse`): porcelain `git diff`
 * rewrites the index after a stat change whatever the locks setting, which
 * scripts/pi-probe-sessions-runner.test.mjs showed. `exec` is execFileSync,
 * or a recorder in tests.
 */
export function gitInCheckout(repo, args, { cwd, env, exec = execFileSync }) {
  return String(exec("git", ["--no-optional-locks", "-C", repo, ...args], { cwd, env, encoding: "utf8" })).trim();
}

/**
 * Imports through `load` with this process in `folder`, then returns to its
 * own folder. A module that reads the working folder when it loads keeps
 * `folder`: esbuild 0.28.2 sets `defaultWD = process.cwd()` at load and later
 * starts its service with `cwd: defaultWD` (lib/main.js), so the folder its
 * service starts in is decided when the bundler is first imported, not when it
 * first builds.
 */
export async function loadInFolder(folder, load) {
  const saved = process.cwd();
  process.chdir(folder);
  try {
    return await load();
  } finally {
    process.chdir(saved);
  }
}

/**
 * Starts `command` in a PTY owned by pty-host.mjs, forked in `hostCwd` (a
 * scratch folder) with `env` and no execArgv. node-pty passes no environment
 * or folder to what it starts besides the PTY's own process: under ConPTY the
 * console host, and on kill the conpty_console_list_agent fork
 * (WindowsPtyAgent.kill: `child_process.fork(path, [pid])`, no options). So
 * both inherit the host's isolated environment and scratch folder, not the
 * runner's. `execArgv` is for tests (a fork recorder).
 *
 * Returns `ready` (the PTY's pid and the host's folder), `write`, `kill`, and
 * `exited` (the PTY's exit code).
 */
export function startPty(command, args, { cwd, env, hostCwd, execArgv = [] }) {
  const host = fork(fileURLToPath(new URL("./pty-host.mjs", import.meta.url)), [], {
    cwd: hostCwd,
    env,
    execArgv,
    stdio: ["ignore", "inherit", "inherit", "ipc"],
  });
  let onReady;
  let onFailure;
  const ready = new Promise((done, fail) => ((onReady = done), (onFailure = fail)));
  const exited = new Promise((done) => {
    host.on("message", (message) => {
      if (message.type === "spawned") onReady({ pid: message.pid, hostCwd: message.hostCwd });
      else if (message.type === "error") onFailure(new Error(`pty host: ${message.message}`));
      else if (message.type === "exit") done(message.exitCode);
    });
    host.on("exit", () => {
      onFailure(new Error("pty host exited before the PTY started"));
      done(undefined);
    });
    host.on("error", (error) => {
      onFailure(new Error(`pty host did not start: ${error.message}`));
      done(undefined);
    });
  });
  if (host.connected) host.send({ type: "spawn", command, args, cwd });
  return {
    ready,
    exited,
    host,
    write: (data) => host.send({ type: "write", data }),
    kill: () => host.connected && host.send({ type: "kill" }),
  };
}

/**
 * Runs `fn` with `process.env` replaced by `env`, for children a library
 * starts with the process environment (esbuild's service, started by the
 * generated extension's build).
 */
export async function withProcessEnvironment(env, fn) {
  const saved = process.env;
  process.env = { ...env };
  try {
    return await fn();
  } finally {
    process.env = saved;
  }
}
