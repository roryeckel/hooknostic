// Shared by the pi probes: which pi build they drive, and its version,
// established without the user's home or any shared install. Before pi
// handles --version it resolves its agent directory and reads the global
// settings there (pi 1.8.0's SettingsManager takes a lockfile beside an
// existing settings.json), cleans its package directory's Windows
// self-update quarantine, and cleans a managed install's staging directory
// (installed dist/main.js, schema-derived). PI_PACKAGE_DIR and
// PI_MANAGED_INSTALL_ROOT redirect the last two, and pi reads further PI_*
// settings, so every pi a covered probe starts gets no inherited PI_*
// variable at all and a disposable home and agent directory, the build must
// be installed under a designated scratch root, and it is started from its
// package's own entry rather than through any launcher.
//
// Covered: probe-sessions, probe-features, probe-session-start-notice,
// probe-tool-failures, probe-console-close, probe-abort-prevent,
// probe-settle-delivery, and ../pi-mcp/probe.mjs. probe-abort-prevent's
// playback mode, like probe-completion, drives the lane's installed pi rather
// than a scratch build, though still in isolatedPiEnvironment.
// probe-completion is not covered.
import { execSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { SESSION_MARKERS, withoutNames, withoutSecrets } from "../../scripts/environment-names.mjs";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const PACKAGE = "@earendil-works/pi-coding-agent";

const HOW =
  "Install pi into a scratch directory outside this repository and outside npm's global prefix, " +
  `e.g. \`npm install --prefix <scratch>/pi-<version> ${PACKAGE}@<version> --ignore-scripts\`, ` +
  "then set HKN_PI_SCRATCH_ROOT=<scratch> and name <scratch>/pi-<version>/node_modules/.bin/pi " +
  "(pi.cmd on Windows) as the binary, or <scratch>/pi-<version> as the prefix.";

/** A real, comparable path: symlinks and junctions resolved, case folded on Windows. */
function canonical(path) {
  const real = realpathSync.native(path);
  return process.platform === "win32" ? real.toLowerCase() : real;
}

/**
 * True when `child` is `parent` or inside it (both canonical). Only `..`
 * itself, or `..` followed by a separator, leaves the parent: a child named
 * `..shared` is inside it.
 */
export function within(child, parent) {
  const rel = relative(parent, child);
  return rel === "" || (!/^\.\.(?:[\\/]|$)/.test(rel) && !isAbsolute(rel));
}

/**
 * The environment `npm prefix -g` runs in, for every probe that calls
 * scratchRoot(), not only probe-sessions: this process's, so npm still reads
 * the real configuration that decides the global prefix (its npm_config_*
 * names, proxies included, and the home and AppData folders its .npmrc and
 * default prefix live in), without:
 * - anything withoutSecrets removes (scripts/environment-names.mjs): the shared
 *   credential names, credential-shaped names, credential selectors such as
 *   AWS_PROFILE, and an enclosing Claude session's names;
 * - any NODE_* name, NODE_EXTRA_CA_CERTS included, with NODE_V8_COVERAGE set
 *   empty.
 * `npm prefix -g` makes no network call, so neither a CA bundle nor a proxy
 * matters to it; on this machine it printed the same prefix with and without
 * those names (scripts/pi-isolated-environment.test.mjs pins what it removes).
 */
export function npmPrefixEnvironment(env = process.env, { platform = process.platform } = {}) {
  // npm is a Node child: no inherited NODE_* name (NODE_OPTIONS preloads,
  // NODE_PATH, ...) runs code in it or redirects it, in any spelling. An own
  // empty NODE_V8_COVERAGE stops child_process from copying this process's
  // value back in at spawn (lib/child_process.js, copyProcessEnvToEnv).
  return { ...withoutNames(withoutSecrets(env, { platform }), [/^NODE_/], { platform }), NODE_V8_COVERAGE: "" };
}

/**
 * The global npm prefix, or undefined without npm. `exec` is execSync, or a
 * recorder in tests.
 */
export function globalNpmPrefix(exec = execSync, env = process.env) {
  try {
    // A fixed command line: npm is npm.cmd on Windows, which needs a shell.
    const prefix = exec("npm prefix -g", {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      env: npmPrefixEnvironment(env),
    });
    return String(prefix).trim() || undefined;
  } catch {
    // No npm on PATH: the environment names forbiddenRoots also reads still apply.
    return undefined;
  }
}

/** Directories no scratch root may be inside or contain: this checkout and global package prefixes. */
function forbiddenRoots() {
  const roots = [repo];
  const npm = globalNpmPrefix();
  if (npm) roots.push(npm);
  for (const name of ["npm_config_prefix", "PNPM_HOME"]) {
    if (process.env[name]) roots.push(process.env[name]);
  }
  return roots.filter((root) => existsSync(root)).map((root) => ({ path: root, canonical: canonical(root) }));
}

let validatedRoot;

/**
 * HKN_PI_SCRATCH_ROOT, which must exist outside the checkout and every global
 * prefix, and contain neither: `{ path }` as given (resolved), `{ canonical }`
 * for comparisons.
 */
export function scratchRoot() {
  if (validatedRoot !== undefined) return validatedRoot;
  const value = process.env.HKN_PI_SCRATCH_ROOT;
  if (!value) throw new Error(`HKN_PI_SCRATCH_ROOT is not set. ${HOW}`);
  const root = resolve(value);
  if (!existsSync(root)) throw new Error(`HKN_PI_SCRATCH_ROOT ${root} does not exist. ${HOW}`);
  const real = canonical(root);
  for (const forbidden of forbiddenRoots()) {
    if (within(real, forbidden.canonical) || within(forbidden.canonical, real)) {
      throw new Error(`HKN_PI_SCRATCH_ROOT ${root} overlaps ${forbidden.path}. ${HOW}`);
    }
  }
  validatedRoot = { path: root, canonical: real };
  return validatedRoot;
}

/**
 * A pi build installed under the scratch root with `npm install --prefix`,
 * and how to start it. The prefix, the package directory, and the package's
 * own `bin.pi` entry must each lie under the root once symlinks and junctions
 * are resolved. Probes start `command` (this process's absolute Node) with
 * `args` (that entry's real path) and never the `.bin` launcher, which can be
 * a link or a shim pointing at another install.
 */
export function scratchPiPrefix(prefixPath) {
  const prefix = resolve(prefixPath);
  const pkg = join(prefix, "node_modules", ...PACKAGE.split("/"));
  if (!existsSync(join(pkg, "package.json"))) throw new Error(`No ${PACKAGE} under ${prefix}. ${HOW}`);
  const root = scratchRoot();
  const manifest = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8"));
  const binEntry = typeof manifest.bin === "string" ? manifest.bin : manifest.bin?.pi;
  if (typeof binEntry !== "string") throw new Error(`${pkg}/package.json declares no bin.pi. ${HOW}`);
  const entry = resolve(pkg, binEntry);
  if (!existsSync(entry)) throw new Error(`${entry}, ${PACKAGE}'s bin.pi, does not exist. ${HOW}`);
  for (const path of [prefix, pkg, entry]) {
    if (!within(canonical(path), root.canonical)) {
      throw new Error(`${path} is not inside HKN_PI_SCRATCH_ROOT (${root.path}). ${HOW}`);
    }
  }
  return {
    prefix,
    packageDir: pkg,
    version: manifest.version,
    command: process.execPath,
    args: [realpathSync.native(entry)],
  };
}

/**
 * The build behind a `<prefix>/node_modules/.bin/pi` path, as
 * {@link scratchPiPrefix} returns it. The path only names the prefix: what
 * the launcher itself points at is never executed.
 */
export function scratchPi(binaryPath) {
  const binary = resolve(binaryPath);
  const bin = dirname(binary);
  if (
    !/^pi(?:\.cmd|\.ps1)?$/i.test(basename(binary)) ||
    basename(bin) !== ".bin" ||
    basename(dirname(bin)) !== "node_modules"
  ) {
    throw new Error(`${binary} is not <prefix>/node_modules/.bin/pi. ${HOW}`);
  }
  return scratchPiPrefix(dirname(dirname(bin)));
}

/** The build named by `HKN_PI_BINARY` (required), as {@link scratchPi} returns it. */
export function scratchPiBinary(variable = "HKN_PI_BINARY") {
  const value = process.env[variable];
  if (!value) throw new Error(`${variable} is not set. ${HOW}`);
  return scratchPi(value);
}

/**
 * A copy of `env` without any PI_* variable as a child on `platform` reads it:
 * every spelling on Windows, the exact names elsewhere
 * (scripts/environment-names.mjs).
 */
export function withoutPiVariables(env, { platform = process.platform } = {}) {
  return withoutNames(env, [/^PI_/], { platform });
}

/**
 * The environment a pi process gets inside `root`: no inherited PI_* variable,
 * no enclosing agent session's AI_AGENT or TRACEPARENT (SESSION_MARKERS), that
 * home and agent directory, offline, and `set`. Every name it sets is
 * first removed as the child reads it (every spelling on Windows), so an
 * inherited `UserProfile` or `Hkn_Capture_Dir` cannot sit beside the value
 * the runner chose (.capture/README.md).
 */
export function isolatedPiEnvironment(baseEnv, root, { set = {}, platform = process.platform } = {}) {
  const values = {
    HOME: root,
    USERPROFILE: root,
    PI_CODING_AGENT_DIR: join(root, "agent"),
    PI_OFFLINE: "1",
    PI_SKIP_VERSION_CHECK: "1",
    ...set,
  };
  return { ...withoutNames(baseEnv, [/^PI_/, ...SESSION_MARKERS, ...Object.keys(values)], { platform }), ...values };
}

/**
 * The environment a probe's pi runs in with the passive tee loaded: the
 * {@link isolatedPiEnvironment} of `root`, with the tee writing to `capture`
 * in `probe` mode. The runner owns the run, so no inherited spelling of
 * HKN_CAPTURE_DIR or HKN_PI_PROBE reaches the tee.
 */
export function teeEnvironment(baseEnv, root, capture, probe, { platform = process.platform } = {}) {
  return isolatedPiEnvironment(baseEnv, root, { set: { HKN_CAPTURE_DIR: capture, HKN_PI_PROBE: probe }, platform });
}

/**
 * A runner's `--scratch <dir>` option (.capture/README.md), taken out of
 * `argv` in any position: `scratch`, resolved against this process's working
 * directory (undefined without the option), and `rest`, the other arguments
 * in order.
 */
export function scratchOption(argv) {
  const at = argv.indexOf("--scratch");
  if (at === -1) return { scratch: undefined, rest: [...argv] };
  const value = argv[at + 1];
  if (value === undefined || value === "") throw new Error("--scratch needs a folder");
  return { scratch: resolve(value), rest: argv.filter((_, index) => index !== at && index !== at + 1) };
}

/**
 * The folder one case runs in: a new directory named `<label>-<random>` inside
 * `scratch`, which is created if missing, so every case is isolated from the
 * others and from earlier runs. Without `scratch`, a new temporary directory
 * named by `prefix`, as before the option existed.
 */
export function caseRoot(scratch, prefix, label) {
  if (scratch === undefined) return mkdtempSync(join(tmpdir(), prefix));
  mkdirSync(scratch, { recursive: true });
  return mkdtempSync(join(scratch, `${label}-`));
}

/**
 * Removes a case folder made by {@link caseRoot}. A folder under `--scratch`
 * is left for inspection: the caller chose where it lives.
 */
export function removeCaseRoot(scratch, root, options = {}) {
  if (scratch === undefined) rmSync(root, { recursive: true, force: true, ...options });
}

/**
 * `pi --version` for a {@link scratchPiPrefix} build, run in a disposable home
 * and agent directory: under `scratch` when given ({@link caseRoot}).
 */
export async function isolatedPiVersion(runProcess, pi, baseEnv, scratch) {
  const root = caseRoot(scratch, "hkn-pi-version-", "version");
  try {
    const result = await runProcess(pi.command, [...pi.args, "--version"], {
      cwd: root,
      env: isolatedPiEnvironment(baseEnv, root),
      timeoutMs: 30000,
    });
    if (result.code !== 0) throw new Error(`${pi.args[0]} --version exited ${result.code}: ${result.stderr}`);
    return result.stdout.trim();
  } finally {
    removeCaseRoot(scratch, root, { maxRetries: 10, retryDelay: 100 });
  }
}
