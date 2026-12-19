// What probe-sessions.mjs decides before it starts anything, kept apart so
// scripts/pi-probe-sessions-runner.test.mjs can check it without a harness:
// its arguments, the environment each child gets, where that environment may
// point, and how a committed record is written (.capture/README.md).
import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { withoutNames, withoutSecrets } from "../../scripts/environment-names.mjs";
import { startPtyHost } from "../../scripts/pty-process.mjs";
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

/**
 * The checkout files `--evidence` requires to equal HEAD (git pathspecs), and
 * the same set as a test on repository-relative paths. It covers what decides
 * the hook, the extension and the observation:
 * - every package's source, tests excluded (the adapter, core, runtime, sdk
 *   and agent-plugin sources the built dist folders come from);
 * - packages/cli/test/harness-playback.ts, which writes the prevention hook
 *   and builds the extension;
 * - package manifests, tsconfig files and pnpm-lock.yaml, which decide module
 *   resolution, the dist builds, and the node_modules versions (zod is bundled);
 * - scripts/*.mjs (the TypeScript loader hook, the environment helpers) and the
 *   runner's own files, the tee among them, and the evidence redaction.
 * Completeness is checked when the runner runs, not assumed:
 * {@link uncoveredLoads} refuses any file the process loaded or the bundle
 * contains that this set, a verified dist folder, node_modules or the scratch
 * folder does not cover.
 */
export const EVIDENCE_SOURCES = Object.freeze([
  ":(glob)packages/*/src/**",
  "packages/cli/test/harness-playback.ts",
  ":(glob)packages/*/package.json",
  ":(glob)packages/*/tsconfig*.json",
  "package.json",
  "pnpm-lock.yaml",
  ":(glob)tsconfig*.json",
  ":(glob)scripts/*.mjs",
  // A package's build steps after tsc (build-package-dist.mjs --after), such
  // as the SDK's inlining of cross-spawn's quoting, which verifyDist runs.
  ":(glob)packages/*/scripts/*.mjs",
  ":(glob).capture/pi/*.mjs",
  ":(glob).capture/pi/*.ts",
  ".capture/shell-dialects/redaction.mjs",
  // Read with fs, not imported, by core's licenseNoticesPlugin, which embeds
  // their text in the bundle: the license and notice files of the root and of
  // every workspace package (its name pattern, case-insensitive), and the
  // manifests it looks for above the scratch folder inside the checkout.
  ...["", "packages/*/"].flatMap((at) =>
    ["licen[cs]e*", "copying*", "notice*", "copyright*"].map((name) => `:(icase,glob)${at}${name}`),
  ),
  ".capture/package.json",
  ".capture/pi/package.json",
  ":(exclude,glob)**/*.test.ts",
  ":(exclude,glob)**/*.test.mjs",
]);

/** core's licenseNoticesPlugin's license-file pattern (bundle-support.mjs). */
const LICENSE_FILE = /^(?:licen[cs]e|copying|notice|copyright)/i;

/** {@link EVIDENCE_SOURCES} as a test on a repository-relative path with forward slashes. */
export function isEvidenceSource(path) {
  if (/\.test\.(?:ts|mjs)$/.test(path)) return false;
  return (
    /^packages\/[^/]+\/src\//.test(path) ||
    path === "packages/cli/test/harness-playback.ts" ||
    /^packages\/[^/]+\/(?:package\.json|tsconfig[^/]*\.json)$/.test(path) ||
    path === "package.json" ||
    path === "pnpm-lock.yaml" ||
    /^tsconfig[^/]*\.json$/.test(path) ||
    /^scripts\/[^/]+\.mjs$/.test(path) ||
    /^packages\/[^/]+\/scripts\/[^/]+\.mjs$/.test(path) ||
    /^\.capture\/pi\/[^/]+\.(?:mjs|ts)$/.test(path) ||
    path === ".capture/shell-dialects/redaction.mjs" ||
    (/^(?:packages\/[^/]+\/)?[^/]+$/.test(path) && LICENSE_FILE.test(path.split("/").at(-1))) ||
    path === ".capture/package.json" ||
    path === ".capture/pi/package.json"
  );
}

/** The manifests core's resolution and license plugins look for in each folder above a build. */
const SHAPING_MANIFESTS = ["package.json", ".pnp.cjs", ".pnp.data.json", ".pnp.js"];

/**
 * Manifests the extension's build reads with fs while it walks up from the
 * scratch project: a package.json between `scratch` and the checkout root
 * (licenseNoticesPlugin takes the nearest named one, and the license files
 * beside it, for the generated sources' notice), and a Plug'n'Play manifest
 * anywhere up to the filesystem root (sdk-resolution). git sees neither in an
 * ignored folder or outside the checkout, so they are refused here.
 */
export function strayManifests(repo, scratch, { platform = process.platform } = {}) {
  const root = comparable(repo, platform);
  const found = [];
  let dir = resolve(scratch);
  // licenseNoticesPlugin stops at the first named package.json, which at the
  // latest is the checkout's own ("hooknostic-monorepo"): a package.json
  // counts only below it. sdk-resolution's Plug'n'Play walk goes to the root.
  let belowCheckout = true;
  for (;;) {
    if (comparable(dir, platform) === root) belowCheckout = false;
    for (const name of SHAPING_MANIFESTS) {
      if (name === "package.json" && !belowCheckout) continue;
      const path = resolve(dir, name);
      if (existsSync(path)) found.push(path);
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return found;
}

/** The repository-relative form of `path`, or undefined outside the repository. */
function repoRelative(repo, path, platform) {
  const rel = relative(comparable(repo, platform), comparable(path, platform)).replaceAll("\\", "/");
  return rel === "" || rel.startsWith("..") || isAbsolute(rel) ? undefined : rel;
}

/** The packages whose built dist folder any of `files` (absolute paths) comes from. */
export function distPackages(repo, files, { platform = process.platform } = {}) {
  const packages = new Set();
  for (const file of files) {
    const match = /^packages\/([^/]+)\/dist\//.exec(repoRelative(repo, file, platform) ?? "");
    if (match) packages.add(match[1]);
  }
  return [...packages].sort();
}

/**
 * The files among `files` (absolute paths: what the process loaded and what the
 * bundle contains) that the evidence check does not cover: not in the scratch
 * folder `root`, not under node_modules (pinned by pnpm-lock.yaml), not in a
 * dist folder of `verifiedDists`, and not an {@link isEvidenceSource}. Files
 * outside the repository other than in `root` are uncovered too.
 */
export function uncoveredLoads(repo, files, { root, verifiedDists = [], platform = process.platform } = {}) {
  const scratch = comparable(root, platform);
  const uncovered = [];
  for (const file of files) {
    if (within(comparable(file, platform), scratch)) continue;
    const rel = repoRelative(repo, file, platform);
    if (rel === undefined) {
      uncovered.push(file);
      continue;
    }
    if (rel.startsWith("node_modules/") || isEvidenceSource(rel)) continue;
    const dist = /^packages\/([^/]+)\/dist\//.exec(rel);
    if (dist && verifiedDists.includes(dist[1])) continue;
    uncovered.push(rel);
  }
  return [...new Set(uncovered)].sort();
}

/**
 * The files the generated extension was bundled from, as esbuild itself
 * listed them (its metafile, through bundleRuntime and buildPlaybackArtifact's
 * `bundleInputs`). The path comments in the bundle are not read: a path with a
 * space in it does not survive being parsed back out of them. Anything that
 * is not a known list fails, so "unknown" never reads as "nothing bundled": a
 * missing or undefined list (no metafile), an empty one (the extension always
 * bundles the runtime, so a list whose every entry was filtered out is not an
 * answer), or an entry that is not an absolute path to an existing file.
 */
export function bundledModules(build) {
  const inputs = build?.bundleInputs;
  if (!Array.isArray(inputs)) {
    throw new Error("the extension's build reported no bundle inputs (esbuild metafile); --evidence cannot check them");
  }
  if (inputs.length === 0) {
    throw new Error("the extension's build listed no bundle inputs; an empty list is not an answer for a bundle");
  }
  for (const input of inputs) {
    if (typeof input !== "string" || !isAbsolute(input) || !existsSync(input)) {
      throw new Error(`the extension's bundle inputs list ${JSON.stringify(input)}, which is no file on disk`);
    }
  }
  return [...inputs];
}

/**
 * `files` (absolute paths) as the load recorder reported them, once they are
 * shown to be a record at all: a recorder that did not run, or ran too late,
 * reports nothing or a part, and "nothing loaded" would pass every coverage
 * check. The build always loads harness-playback.ts after the recorder is
 * registered, so a record without it is refused.
 */
export function recordedLoads(repo, files, { platform = process.platform } = {}) {
  const fixture = comparable(resolve(repo, "packages", "cli", "test", "harness-playback.ts"), platform);
  if (!files.some((file) => comparable(file, platform) === fixture)) {
    throw new Error(
      "the load recorder did not report harness-playback.ts, which the build loads; its record cannot be checked",
    );
  }
  return [...files];
}

/** Every file under `dir`, relative, with forward slashes. */
function filesUnder(dir) {
  const found = [];
  const walk = (at, prefix) => {
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) walk(resolve(at, entry.name), rel);
      else found.push(rel);
    }
  };
  if (existsSync(dir)) walk(dir, "");
  return found.sort();
}

/**
 * The files that differ between a fresh compile in `built` and `dist`: a file
 * on one side only, whatever its kind (a package.json in dist, which
 * licenseNoticesPlugin would read for a notice, is not one tsc writes), or a
 * file whose bytes differ: a script, or the manifest and LICENSE a package's
 * build step writes beside inlined code, whose text the notices carry. Source
 * maps and declarations are compared for presence only: their paths are
 * relative to the folder they were built into.
 */
export function compareDist(built, dist) {
  const fresh = new Set(filesUnder(built));
  const current = new Set(filesUnder(dist));
  const differing = [];
  for (const file of new Set([...fresh, ...current])) {
    if (!fresh.has(file) || !current.has(file)) differing.push(file);
    else if (!/\.(?:map|d\.[cm]?ts)$/.test(file) && !readFileSync(resolve(built, file)).equals(readFileSync(resolve(dist, file)))) {
      differing.push(file);
    }
  }
  return differing.sort();
}

/**
 * Whether `packages/<name>/dist` is what its sources build to: the package's
 * own `bundle` compile (scripts/build-package-dist.mjs: `tsc -p
 * tsconfig.build.json`), run into `root` in {@link childEnvironment} from
 * `root`, compared file for file on its JavaScript output. git cannot say this:
 * dist is not tracked. Returns the differing files.
 */
export function verifyDist(repo, name, { root, baseEnv, exec = execFileSync, platform = process.platform }) {
  const tsc = resolve(
    dirname(createRequire(resolve(repo, "scripts", "build-package-dist.mjs")).resolve("@typescript/native/package.json")),
    "bin",
    "tsc",
  );
  const built = resolve(root, `dist-${name}`);
  const env = childEnvironment(baseEnv, root, { platform });
  assertInside(root, env, [root], { platform });
  exec(process.execPath, [tsc, "-p", resolve(repo, "packages", name, "tsconfig.build.json"), "--outDir", built], {
    cwd: root,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  // The package's step after tsc, as its bundle script names it: the SDK
  // inlines cross-spawn's quoting there (ADR-0050).
  const packageDir = resolve(repo, "packages", name);
  const after = afterStep(JSON.parse(readFileSync(resolve(packageDir, "package.json"), "utf8")));
  if (after !== undefined) {
    const step = pathToFileURL(resolve(packageDir, after)).href;
    const script = `const step = await import(${JSON.stringify(step)}); await step.default(${JSON.stringify(built)}, ${JSON.stringify(packageDir)});`;
    exec(process.execPath, ["--input-type=module", "-e", script], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
  }
  return compareDist(built, resolve(packageDir, "dist"));
}

/**
 * The step a package's `bundle` script runs after tsc
 * (`build-package-dist.mjs --after <module>`), relative to the package, or
 * undefined for none.
 */
export function afterStep(manifest) {
  const script = manifest?.scripts?.bundle;
  return typeof script === "string" ? /\s--after\s+(\S+)/.exec(script)?.[1] : undefined;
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
 * Starts `command` in `cwd` in a PTY owned by the repository's shared PTY
 * host (scripts/pty-process.mjs startPtyHost, scripts/pty-host.mjs), started
 * in `hostCwd` (a scratch folder; `cwd` by default) with `env`. node-pty
 * passes no environment or folder to what it starts besides the PTY's own
 * process: under ConPTY the console host, and on kill the
 * conpty_console_list_agent fork (WindowsPtyAgent.kill:
 * `child_process.fork(path, [pid])`, no options). So both inherit the host's
 * isolated environment and scratch folder, not the runner's. `startProcess`
 * is for tests (a fork recorder, a stand-in host).
 *
 * Both folders must resolve, links and junctions followed, at or inside
 * `root`, the case's own folder: a project that is a junction into another
 * case is refused before anything starts. The terminal is 120 columns by 40
 * rows, as pi's sessions have always been observed.
 *
 * Returns `ready` (the PTY's pid, once the host has started it; rejected if
 * it cannot), `pid` (that pid, or undefined until then), `write`, `kill` (the
 * kill alone, the channel left open for the exit report), `release` (the
 * channel closed), `hostPid`, `exited` (the PTY's exit code and signal, as the host reported
 * them: resolved only by that report), `hostGone` (the host process exited or
 * failed to start) and `ended` (whichever of those two comes first, with
 * `confirmed` saying which).
 */
export function startPty(command, args, { cwd, env, hostCwd = cwd, root, startProcess }) {
  if (typeof root !== "string" || root === "") throw new Error("startPty needs the case's root folder");
  // Absolute, all three: a relative folder would be checked against this
  // process's folder and then used from the host's, which can differ.
  for (const [what, folder] of [
    ["root", root],
    ["cwd", cwd],
    ["hostCwd", hostCwd],
  ]) {
    if (typeof folder !== "string" || !isAbsolute(folder))
      throw new Error(`startPty needs an absolute ${what}, not ${JSON.stringify(folder)}`);
  }
  assertInside(root, {}, [cwd, hostCwd]);
  let onReady;
  let onFailure;
  const ready = new Promise((done, fail) => ((onReady = done), (onFailure = fail)));
  // A rejection nobody awaits yet is still handled: the caller reads it later.
  ready.catch(() => {});
  let onExited;
  const exited = new Promise((done) => (onExited = done));
  let onHostGone;
  const hostGone = new Promise((done) => (onHostGone = done));
  let pid;
  let hostProcess;
  let exitReported = false;
  let hostExited = false;
  const term = startPtyHost(command, args, {
    cwd: hostCwd,
    programCwd: cwd,
    env,
    cols: PI_COLUMNS,
    rows: PI_ROWS,
    // Before the terminal starts, a refusal or failure is why it did not;
    // after, it is reported as startPtyHost's default reports it.
    onError: (message) => (pid !== undefined ? process.stderr.write(`${message}\n`) : onFailure(new Error(message))),
    // The host's own reports, read on the host process beside startPtyHost's
    // listener: `ready` with the terminal's pid, and `exit` only when node-pty
    // reported the program's exit. The host process going is not that.
    startProcess: (file, hostArgs, options) => {
      const host = (startProcess ?? spawn)(file, hostArgs, options);
      hostProcess = host;
      host.on("message", (message) => {
        if (message?.type === "ready") {
          pid = message.pid;
          onReady({ pid: message.pid });
        } else if (message?.type === "exit") {
          exitReported = true;
          onExited({ exitCode: message.exitCode, signal: message.signal ?? null });
        }
      });
      const gone = (code) => {
        hostExited = true;
        onFailure(new Error("pty host exited before the PTY started"));
        onHostGone({ code: code ?? null });
      };
      host.once("exit", gone);
      // An `error` is the host's end only when it never started (no pid):
      // after a start, it can be a failed send or signal, and the host may
      // still be running.
      host.on("error", () => {
        if (host.pid === undefined && !hostExited) gone(null);
      });
      return host;
    },
  });
  const ended = Promise.race([
    exited.then((exit) => ({ ...exit, confirmed: true })),
    hostGone.then(({ code }) => ({ exitCode: null, signal: null, hostCode: code, confirmed: false })),
  ]);
  return {
    ready,
    get pid() {
      return pid;
    },
    exited,
    hostGone,
    ended,
    /** Whether the host has reported the program's exit, as of now. */
    get exitReported() {
      return exitReported;
    },
    /** Whether the host process has exited (or never started), as of now. */
    get hostExited() {
      return hostExited;
    },
    hostPid: term.hostPid,
    /**
     * Ends the host through the ChildProcess this wrapper holds, a handle it
     * owns, never by a bare pid: on Windows, TerminateProcess on that handle.
     */
    terminateHost: () => {
      try {
        hostProcess?.kill();
      } catch {}
    },
    write: (data) => term.write(data),
    // The kill alone, on the host's channel, which stays open so the host can
    // report the program's exit: startPtyHost's own kill closes the channel
    // as soon as the kill is sent (scripts/pty-process.mjs), and a host then
    // has no way left to report it. The host closes the channel itself once
    // it has reported the exit.
    kill: () => {
      if (hostProcess?.connected) {
        try {
          hostProcess.send({ type: "kill" }, () => {});
        } catch {}
      }
    },
    // Lets the host go without a report: the kill again, and the channel
    // closed, after which the host ends on its own timer.
    release: () => term.kill(),
  };
}

/** pi's terminal: the size every pi TUI session has been observed at. */
export const PI_COLUMNS = 120;
export const PI_ROWS = 40;

/** Whether `promise` settles within `ms`; the timer is cleared either way. */
async function settlesWithin(promise, ms) {
  let timer;
  try {
    return await Promise.race([promise.then(() => true), new Promise((done) => (timer = setTimeout(done, ms, false)))]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Stops a PTY from {@link startPty}, and settles only when both its program's
 * exit and its host's exit are known.
 *
 * - The program: only the host's report of its exit, within `waitMs` of the
 *   kill, confirms it. A pid that no longer answers proves nothing (it can be
 *   reused), so nothing is ever signalled by pid. Without the report, this
 *   throws: pi may still be running, and the capture must not be recorded.
 * - The host: after a report it closes its channel and ends by itself;
 *   without one it is let go (`release`). Either way it gets `cleanupMs`, its
 *   own cleanup interval (6 s after a kill, scripts/pty-host.mjs) and a
 *   margin, to exit. A host still running then is ended through the
 *   ChildProcess handle this runner holds (`terminateHost`), and must exit
 *   within `killWaitMs`, or this throws: the teardown is incomplete.
 *
 * A PTY whose program never started (the host failed to spawn, or refused)
 * needs no report: only the host's exit is required.
 *
 * @returns {Promise<{ confirmed: boolean, pid: number | undefined }>}
 */
export async function stopPty(child, { waitMs = 10_000, cleanupMs = 8_000, killWaitMs = 2_000 } = {}) {
  child.kill();
  await settlesWithin(Promise.race([child.exited, child.hostGone]), waitMs);
  // Read as of now: a report that has arrived counts, whatever finished the wait.
  const reported = child.exitReported;
  if (!reported) child.release();
  let hostGone = child.hostExited || (await settlesWithin(child.hostGone, cleanupMs));
  if (!hostGone) {
    child.terminateHost();
    hostGone = await settlesWithin(child.hostGone, killWaitMs);
  }
  const pid = child.pid;
  const problems = [];
  if (pid !== undefined && !reported) {
    problems.push(
      `pi (pid ${pid}) did not report its exit after the kill: it may still be running, and nothing was signalled by its pid`,
    );
  }
  if (!hostGone) problems.push(`the PTY host (pid ${child.hostPid}) had not exited: the teardown is incomplete`);
  if (problems.length > 0) throw new Error(`${problems.join("; ")}; nothing from this session is recorded`);
  return { confirmed: reported, pid };
}

/**
 * Why a print-mode stop-prevent session's exit is not the expected one, or
 * undefined when it is. In print mode pi exiting is the observation, so a
 * crash has to be told from the orderly exit by what only that exit leaves
 * (installed dist/modes/print-mode.js, schema-derived): exit code 0 with no
 * signal (an error path prints the error and returns 1); stdout exactly the
 * reply to the last request the loopback model served (print mode prints the
 * last assistant message only when it ends normally); and a session_shutdown
 * the tee recorded, which AgentSessionRuntime.dispose() emits from print
 * mode's `finally`.
 *
 * Either outcome the probe exists to tell apart passes: an orderly exit after
 * one request, printing the first reply (no continuation), or after two,
 * printing the continuation's. `turns` is the scripted model; `served` is how
 * many agent requests it answered (the loopback's turnCount). Past the end of
 * the script it repeats the last turn.
 */
export function printModeExitProblem({ code, signal = null, stdout }, { turns, served, events }) {
  if (code !== 0 || signal !== null) return `pi exited with code ${code ?? "none"}, signal ${signal ?? "none"}`;
  if (!(served >= 1)) return "the loopback model served no request";
  const reply = turns[Math.min(served, turns.length) - 1]?.text;
  if (stdout.trim() !== reply) {
    return `pi printed ${JSON.stringify(stdout.trim().slice(0, 80))}, not the reply to the last of ${served} request(s), ${JSON.stringify(reply)}`;
  }
  if (!(events.session_shutdown >= 1)) return "the tee recorded no session_shutdown, so pi did not shut down in order";
  return undefined;
}

/**
 * Runs `observe` against a PTY from {@link startPty}, then tears it down. The
 * PTY's process must stay up until then: a process that exits on its own
 * during the observation (a crash, or pi quitting) is not an observation, so
 * the session fails with its exit code and signal and records nothing.
 * `observe(check)` calls `check()` between its waits; `check` throws once the
 * PTY has exited, and is called once more after `observe` returns. The
 * runner's own kill comes after, and its exit is expected.
 */
export async function observePty(child, observe) {
  let tearingDown = false;
  let early;
  // Its program's reported exit, or its host going, which ends the terminal too.
  child.ended.then((exit) => {
    if (!tearingDown) early = exit;
  });
  const check = () => {
    if (early !== undefined) {
      throw new Error(
        early.confirmed
          ? `the PTY's process exited during the observation (exit code ${early.exitCode ?? "none"}, signal ${early.signal ?? "none"}); nothing was recorded`
          : `the PTY's host exited during the observation (exit code ${early.hostCode ?? "none"}); nothing was recorded`,
      );
    }
  };
  try {
    await observe(check);
    // Let an exit that has already been reported arrive before the verdict.
    await new Promise((done) => setImmediate(done));
    check();
  } finally {
    tearingDown = true;
  }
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
