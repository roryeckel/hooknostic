// What probe-sessions.mjs decides before it starts anything, kept apart so
// scripts/pi-probe-sessions-runner.test.mjs can check it without a harness:
// its arguments, the environment each child gets, where that environment may
// point, and how a committed record is written (.capture/README.md).
import { execFileSync, fork } from "node:child_process";
import { existsSync, linkSync, mkdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { withoutNames, withoutSecrets } from "../../scripts/environment-names.mjs";
import { isolatedPiEnvironment, scratchOption, within } from "./isolated-pi.mjs";

/**
 * Inherited families no child of the runner keeps, in any spelling a Windows
 * child reads: the capture and playback variables its own tee and hooks read
 * (the runner sets the ones it means); git's, which can redirect the
 * repository or its configuration; and Node's, which can load code into every
 * Node child (NODE_OPTIONS --require/--import, NODE_PATH, NODE_REPL_EXTERNAL_
 * MODULE), change what it trusts (NODE_EXTRA_CA_CERTS) or write outside scratch
 * (NODE_COMPILE_CACHE, NODE_V8_COVERAGE). No child needs one: pi runs offline
 * against loopback HTTP, and git and esbuild are not Node. Also proxies, in
 * both spellings on POSIX, where `http_proxy` and `HTTP_PROXY` are two
 * variables and clients read both: an inherited one can send loopback
 * traffic elsewhere. And the XDG base directories, which the defaults below
 * set inside the case folder: git reads `$XDG_CONFIG_HOME/git/ignore`,
 * `attributes` and `config` whatever GIT_CONFIG_GLOBAL says. PI_* goes in
 * isolatedPiEnvironment.
 */
const RUNNER_FAMILIES = [
  /^HKN_/,
  /^HOOKNOSTIC_/,
  /^GIT_/,
  /^NODE_/,
  /^(?:HTTPS?|ALL|NO|FTP)_PROXY$/i,
  /^XDG_/,
];

/**
 * What every session, and every other child, sets besides
 * isolatedPiEnvironment's home:
 * - AppData in the case folder: on Windows, google-auth-library looks for
 *   application default credentials under %APPDATA%\gcloud, which the scratch
 *   home does not move.
 * - The XDG base directories in the case folder (git's ignore, attributes and
 *   config files among what they hold).
 * - No instance-metadata lookups (AWS SDK v3's IMDS provider and
 *   gcp-metadata), which no home can hide.
 * - NODE_V8_COVERAGE empty. Removing it is not enough: when a child's `env`
 *   has no own key of exactly that name, child_process copies the parent's
 *   value back in at spawn (lib/child_process.js, copyProcessEnvToEnv, in
 *   Node 22.22.2, 24.23.0 and 26.0.0). An own empty key stops the copy, and
 *   Node writes coverage only for a non-empty directory.
 */
function sessionDefaults(root) {
  return {
    APPDATA: resolve(root, "AppData", "Roaming"),
    LOCALAPPDATA: resolve(root, "AppData", "Local"),
    XDG_CONFIG_HOME: resolve(root, "xdg", "config"),
    XDG_DATA_HOME: resolve(root, "xdg", "data"),
    XDG_STATE_HOME: resolve(root, "xdg", "state"),
    XDG_CACHE_HOME: resolve(root, "xdg", "cache"),
    AWS_EC2_METADATA_DISABLED: "true",
    METADATA_SERVER_DETECTION: "none",
    NODE_V8_COVERAGE: "",
  };
}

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
  return isolatedPiEnvironment(runnerBaseEnvironment(baseEnv, { platform }), root, {
    set: { ...sessionDefaults(root), ...set },
    platform,
  });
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
  "GIT_INDEX_FILE",
  "APPDATA",
  "LOCALAPPDATA",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "XDG_CACHE_HOME",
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
 * never rewrites the index), plus `set` (GIT_INDEX_FILE). The repository's own
 * configuration is the only other one git reads: {@link checkoutState} gives
 * it a scratch repository, so the checkout's is never read. Creates the empty
 * file.
 */
export function gitEnvironment(baseEnv, root, { platform = process.platform, set = {} } = {}) {
  const globalConfig = resolve(root, "empty.gitconfig");
  mkdirSync(root, { recursive: true });
  if (!existsSync(globalConfig)) writeFileSync(globalConfig, "");
  return sessionEnvironment(
    baseEnv,
    root,
    { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: globalConfig, GIT_OPTIONAL_LOCKS: "0", ...set },
    { platform },
  );
}

/** The checkout's git directory and common directory, read from its `.git` without git. */
function gitDirectories(checkout) {
  const dotGit = resolve(checkout, ".git");
  if (!existsSync(dotGit)) throw new Error(`${checkout} has no .git`);
  let gitDir = dotGit;
  if (!statSync(dotGit).isDirectory()) {
    const pointer = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotGit, "utf8"));
    if (!pointer) throw new Error(`${dotGit} names no gitdir`);
    gitDir = resolve(checkout, pointer[1]);
  }
  const commonFile = resolve(gitDir, "commondir");
  const commonDir = existsSync(commonFile) ? resolve(gitDir, readFileSync(commonFile, "utf8").trim()) : gitDir;
  if (existsSync(resolve(commonDir, "reftable"))) throw new Error(`${checkout} keeps reftable refs, which this check does not read`);
  return { gitDir, commonDir };
}

/** The commit `HEAD` names, read from the HEAD, loose ref and packed-refs files. */
function headCommit({ gitDir, commonDir }) {
  let value = readFileSync(resolve(gitDir, "HEAD"), "utf8").trim();
  for (let depth = 0; depth < 5; depth++) {
    if (/^[0-9a-f]{40}$/.test(value)) return value;
    const symbolic = /^ref:\s*(\S+)$/.exec(value);
    if (!symbolic) break;
    const ref = symbolic[1];
    const loose = [resolve(gitDir, ref), resolve(commonDir, ref)].find((path) => existsSync(path));
    if (loose !== undefined) {
      value = readFileSync(loose, "utf8").trim();
      continue;
    }
    const packed = resolve(commonDir, "packed-refs");
    const line = existsSync(packed)
      ? readFileSync(packed, "utf8")
          .split(/\r?\n/)
          .find((entry) => entry.endsWith(` ${ref}`))
      : undefined;
    if (line === undefined) break;
    value = line.split(" ")[0];
  }
  throw new Error(`HEAD does not name a SHA-1 commit this check can read (${value})`);
}

/**
 * Whether `checkout`'s `sources` (pathspecs) match its HEAD commit, without
 * reading the checkout's git configuration: that configuration can include
 * files from anywhere (`include.path`, `includeIf`) and name commands git runs
 * (`core.fsmonitor`). HEAD is read from the ref files; a scratch repository in
 * `root` borrows the checkout's objects through `objects/info/alternates`;
 * a scratch index is built from HEAD (`read-tree`); and `git status` compares
 * the checkout's files with it, through `--git-dir` and `--work-tree`. Git
 * reads the scratch repository's configuration, the checkout's objects, and its
 * files, `.gitignore` and `.gitattributes` included, but not its
 * `.git/info/exclude`, so a file ignored only there counts as a change. Line
 * endings follow `.gitattributes` alone (this repository's `* text=auto
 * eol=lf`): a checkout whose files got CRLF from a `core.autocrlf` setting
 * would read as changed, which refuses evidence rather than passing it. Every
 * git process starts in `root` in
 * {@link gitEnvironment}. Returns `{ commit, revision, differing }`. `exec` is
 * execFileSync, or a recorder in tests.
 */
export function checkoutState(checkout, sources, { root, baseEnv, exec = execFileSync, platform = process.platform }) {
  const dirs = gitDirectories(checkout);
  const commit = headCommit(dirs);
  const meta = resolve(root, "meta");
  const metaGit = resolve(meta, ".git");
  const env = gitEnvironment(baseEnv, root, { platform, set: { GIT_INDEX_FILE: resolve(root, "index") } });
  assertInside(root, env, [root], { platform });
  const git = (args) => String(exec("git", ["--no-optional-locks", ...args], { cwd: root, env, encoding: "utf8" }));
  git(["init", "-q", "--template=", meta]);
  writeFileSync(resolve(metaGit, "objects", "info", "alternates"), `${resolve(dirs.commonDir, "objects").replaceAll("\\", "/")}\n`);
  // The scratch HEAD is the checkout's commit, detached, so status compares
  // that commit, the index read from it, and the checkout's files.
  writeFileSync(resolve(metaGit, "HEAD"), `${commit}\n`);
  git(["--git-dir", metaGit, "read-tree", commit]);
  // `-C` moves git's own folder into the work tree, where pathspecs resolve
  // (from outside it, status matched nothing); the process still starts in
  // `root`, and an explicit --git-dir means the checkout's .git is not used.
  const status = git([
    "-C",
    checkout,
    "--git-dir",
    metaGit,
    "--work-tree",
    checkout,
    "status",
    "--porcelain=v1",
    "--untracked-files=all",
    "--",
    ...sources,
  ]);
  const differing = status.split("\n").filter((line) => line.trim() !== "");
  const revision = git(["--git-dir", metaGit, "rev-parse", "--short", commit]).trim();
  return { commit, revision, differing };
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
 * Runs `fn` with this process's environment set to `env`, for children a
 * library starts without an `env` of its own (esbuild's service, started by the
 * generated extension's build), then puts the environment back.
 *
 * It changes the real environment, not just the `process.env` object: from
 * Node 24.23.0, a child spawned without `env` gets the process's environment
 * block (getEnvPairs() in lib/child_process.js), so replacing the object would
 * not reach it, as it did through Node 24.20.0. Assigning and deleting
 * `process.env` keys changes the block on every version.
 */
export async function withProcessEnvironment(env, fn) {
  const saved = { ...process.env };
  const replace = (next) => {
    for (const name of Object.keys(process.env)) delete process.env[name];
    for (const [name, value] of Object.entries(next)) if (value !== undefined) process.env[name] = value;
  };
  replace(env);
  try {
    return await fn();
  } finally {
    replace(saved);
  }
}

/**
 * `pi --version` for a scratch build `pi` ({ command, args }), in `root` and
 * in the environment a session gets ({@link sessionEnvironment}: scratch
 * home, AppData and XDG folders, no instance metadata, no secrets, no
 * inherited NODE_*, proxy or capture names). Before it prints, pi reads
 * settings and runs install cleanup, so it is a session's child like any
 * other. isolated-pi.mjs's isolatedPiVersion, which other probes share, is
 * left as it is.
 */
export function piVersion(pi, { root, baseEnv, platform = process.platform, exec = execFileSync }) {
  const env = sessionEnvironment(baseEnv, root, {}, { platform });
  assertInside(root, env, [root], { platform });
  return String(exec(pi.command, [...pi.args, "--version"], { cwd: root, env, encoding: "utf8", timeout: 30000 })).trim();
}
