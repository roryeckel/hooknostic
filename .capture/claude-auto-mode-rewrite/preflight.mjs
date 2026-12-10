// Everything probe.mjs decides before it loads anything else, creates a
// folder, or starts a process: the command line, the refusals, and the paid
// session's environment and its check. No process is started here, so a test
// can drive every refusal in its own process
// (scripts/claude-auto-mode-probe.test.mjs).
import { Buffer } from "node:buffer";
import { closeSync, existsSync, openSync, readSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import nodePath, { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { assertIsolatedEnvironment, realLocation, withValues } from "../claude-hook-outputs/environment.mjs";
import { flagFetchOffVariables } from "./flag-fetch.mjs";
import { assertRedactable, exactRedactor } from "./redact-secret.mjs";

const REPO = resolve(fileURLToPath(new URL("../..", import.meta.url)));

/** The flag a paid run needs, naming what it does. */
export const SPEND_FLAG = "--spend-model-credits";

/**
 * Where the paid run's login comes from: an OAuth token from `claude
 * setup-token`, handed to the session as CLAUDE_CODE_OAUTH_TOKEN (Claude
 * Code's env-vars reference, fetched 2026-12-09: "OAuth access token for
 * claude.ai authentication. Alternative to /login ... Takes precedence over
 * keychain-stored credentials"). It is the one thing the run takes from the
 * real account. The session's home and config dir are scratch folders.
 */
export const TOKEN_VARIABLE = "HKN_CLAUDE_OAUTH_TOKEN";
export const SESSION_TOKEN_NAME = "CLAUDE_CODE_OAUTH_TOKEN";

/**
 * Variables that mean an automated run: a CI service, or a test runner. A
 * marker counts as set when it is present at all, empty included: an empty
 * value is still a deliberate setting, and no marker here has a documented
 * reason to read an empty one as "not CI". Under any of them the probe starts
 * nothing: it is never started by a pipeline or a test.
 */
export const AUTOMATION_NAMES = [
  "CI",
  "GITHUB_ACTIONS",
  "GITLAB_CI",
  "BUILDKITE",
  "TF_BUILD",
  "VITEST",
  "VITEST_WORKER_ID",
  "VITEST_POOL_ID",
  "JEST_WORKER_ID",
  "NODE_TEST_CONTEXT",
];

/**
 * Variables that mean the probe was started from inside an agent session: by
 * an agent's tool call or hook, not by hand. Each is a marker the harness puts
 * in its children's environment, as this repository records it; present at
 * all counts as set. Codex, Copilot and pi are not listed: no capture or doc
 * here records a variable they set for their children.
 */
export const AGENT_MARKERS = [
  // Claude Code's child-process environment builder sets these on every child
  // (.capture/claude-permission-mode/README.md, "Read from the installed
  // binaries", 2.1.238 and 2.1.283; packages/cli/test/harness-playback.test.ts,
  // "Claude PTY environment"). The env-vars reference documents CLAUDECODE and
  // CLAUDE_CODE_CHILD_SESSION as set in the processes Claude Code spawns.
  "CLAUDECODE",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_PID",
  // Added by the same builder on 2.1.283 (same README).
  "CLAUDE_CODE_SESSION_ATTENDED",
  // Added by the same builder under some conditions (same README).
  "AI_AGENT",
  // The launcher of an enclosing session sets it, and Claude Code keeps an
  // inherited one (same README; the playback test's enclosing-session case).
  "CLAUDE_CODE_ENTRYPOINT",
  // An OpenCode-hosted session's children carry these
  // (packages/cli/test/harness-playback.test.ts, the OpenCode serve lane).
  "OPENCODE",
  "OPENCODE_PID",
];

const USAGE =
  "usage: probe.mjs [--scratch <dir>] --dry-run --claude <absolute path> --claude-version <x.y.z>\n" +
  `       probe.mjs [--scratch <dir>] --paid ${SPEND_FLAG} [--flags-on] --claude <absolute path> --claude-version <x.y.z>`;

/** `name`'s value as a child on `platform` reads it: any spelling on Windows. Throws on several. */
function read(env, name, platform) {
  const keys = Object.keys(env).filter((key) => (platform === "win32" ? key.toUpperCase() === name : key === name));
  if (keys.length > 1) throw new Error(`${name} is set under ${keys.length} spellings`);
  return keys.length === 1 ? env[keys[0]] : undefined;
}

/**
 * The command line. `--scratch <dir>` (or `--scratch=<dir>`) is taken out with
 * its operand first, so its operand is never read as an option. Every other
 * argument must be one of the options above; anything else is refused rather
 * than dropped.
 */
export function parseArgs(argv) {
  let scratch;
  const rest = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = arg === "--scratch" ? argv[(index += 1)] : arg.startsWith("--scratch=") ? arg.slice("--scratch=".length) : null;
    if (value === null) {
      rest.push(arg);
      continue;
    }
    if (value === undefined || value === "" || value.startsWith("--")) throw new Error("--scratch needs a folder");
    if (scratch !== undefined) throw new Error("--scratch given twice");
    scratch = value;
  }
  const flags = new Set();
  const values = {};
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    const [name, inline] = arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, undefined];
    if (["--dry-run", "--paid", "--flags-on", SPEND_FLAG].includes(name) && inline === undefined) {
      if (flags.has(name)) throw new Error(`${name} given twice`);
      flags.add(name);
    } else if (name === "--claude" || name === "--claude-version") {
      const value = inline ?? rest[(index += 1)];
      if (value === undefined || value === "" || value.startsWith("--")) throw new Error(`${name} needs a value`);
      if (values[name] !== undefined) throw new Error(`${name} given twice`);
      values[name] = value;
    } else {
      throw new Error(`unknown argument ${arg}\n${USAGE}`);
    }
  }
  const paid = flags.has("--paid");
  if (paid === flags.has("--dry-run")) throw new Error(`pass exactly one of --dry-run and --paid\n${USAGE}`);
  if (paid && !flags.has(SPEND_FLAG)) throw new Error(`--paid spends model credits: pass ${SPEND_FLAG} as well`);
  if (!paid && flags.has(SPEND_FLAG)) throw new Error(`${SPEND_FLAG} goes with --paid`);
  if (flags.has("--flags-on") && !paid) throw new Error("--flags-on goes with --paid");
  const claude = values["--claude"];
  const claudeVersion = values["--claude-version"];
  if (claude === undefined || !isAbsolute(claude)) throw new Error(`--claude must name the binary by absolute path\n${USAGE}`);
  if (claudeVersion === undefined || !/^\d+\.\d+\.\d+$/.test(claudeVersion)) {
    throw new Error(`--claude-version must name the binary's version, as x.y.z\n${USAGE}`);
  }
  return { mode: paid ? (flags.has("--flags-on") ? "paid-flags-on" : "paid") : "dry-run", paid, flagsOn: flags.has("--flags-on"), scratch, claude, claudeVersion };
}

/**
 * True when `path` is `root` or inside it, on disk (links and short names
 * resolved), case ignored on Windows. Compared by whole path segments of the
 * platform's own separator (`pathModule.sep`): only a first segment that is
 * exactly `..` leaves `root`, so a folder named `..scratch` inside it is
 * inside, and on POSIX, where a backslash is an ordinary filename character,
 * so is one named `..\scratch`. `pathModule` and `realpath` are the host's
 * unless a test gives another platform's rules (path.posix, path.win32).
 *
 * @param {string} path
 * @param {string} root
 * @param {{ platform?: string, pathModule?: typeof nodePath, realpath?: (path: string) => string }} [options]
 */
export function within(path, root, { platform = process.platform, pathModule = nodePath, realpath = realLocation } = {}) {
  const fold = platform === "win32" ? (text) => text.toLowerCase() : (text) => text;
  const from = pathModule.relative(fold(realpath(root)), fold(realpath(path)));
  if (from === "") return true;
  if (pathModule.isAbsolute(from)) return false;
  return from.split(pathModule.sep)[0] !== "..";
}

/**
 * Names of the variables in `env`, other than `except`, whose value or name
 * holds `token`: a credential under another name would reach every child the
 * runner starts, and a child's NODE_DEBUG spawn log would print it. `except`
 * is matched as a child on `platform` reads names: in any case on Windows,
 * exactly on POSIX, where `hkn_claude_oauth_token` is a variable of its own.
 * The names come back with the token redacted from them, for a message.
 */
export function namesHolding(env, token, except = [], { platform = process.platform } = {}) {
  const fold = platform === "win32" ? (name) => name.toUpperCase() : (name) => name;
  const skip = new Set(except.map(fold));
  const redact = exactRedactor(token);
  return Object.entries(env)
    .filter(([name, value]) => !skip.has(fold(name)) && (name.includes(token) || (typeof value === "string" && value.includes(token))))
    .map(([name]) => redact(name))
    .sort();
}

/**
 * The 4-byte magic numbers of Mach-O, as they appear at the start of a file:
 * thin 32- and 64-bit (MH_MAGIC 0xFEEDFACE, MH_MAGIC_64 0xFEEDFACF) and
 * universal (FAT_MAGIC 0xCAFEBABE, FAT_MAGIC_64 0xCAFEBABF), each in both
 * byte orders.
 */
const MACH_O_MAGICS = ["feedface", "cefaedfe", "feedfacf", "cffaedfe", "cafebabe", "bebafeca", "cafebabf", "bfbafeca"];

/** The header signatures recognised for `platform`'s native executable format: a match says what the first bytes are, no more. */
const NATIVE_FORMATS = {
  // A PE image: the DOS header's "MZ", and the "PE\0\0" signature at the
  // offset the DOS header gives at 0x3C (e_lfanew).
  win32: {
    name: "a PE image",
    matches: (read) => {
      if (read(0, 2).toString("latin1") !== "MZ") return false;
      const at = read(0x3c, 4);
      if (at.length < 4) return false;
      const offset = at.readUInt32LE(0);
      return offset >= 0x40 && offset < 0x10000 && read(offset, 4).toString("latin1") === "PE\0\0";
    },
  },
  linux: { name: "an ELF image", matches: (read) => read(0, 4).toString("hex") === "7f454c46" },
  darwin: { name: "a Mach-O image, thin or universal", matches: (read) => MACH_O_MAGICS.includes(read(0, 4).toString("hex")) },
};

/**
 * Why a paid run may not launch `path`, or undefined when its header matches a
 * recognised signature for the runner's platform's native executable format.
 * The pty host gives the terminal's program the token, so anything else would
 * hand it to another program first: on Windows the host runs a `.cmd` or
 * `.bat` through cmd.exe (scripts/pty-process.mjs); on POSIX the kernel runs
 * a `#!` script's interpreter, and node-pty's execvp falls back to /bin/sh for
 * an executable file the kernel cannot run (ENOEXEC). So the file's header must
 * match a recognised signature for the runner's platform's native format: PE
 * on Windows, ELF on Linux, Mach-O on macOS (a Java class file's CAFEBABE
 * matches too). Any other platform is refused.
 * A header match is not authentication: a native launcher stub passes too (see
 * the README). `readBytes(path, offset, count)` reads the file; `platform` is
 * the runner's; a test can give others.
 */
export function wrapperProblem(path, { platform = process.platform, readBytes = bytesAt } = {}) {
  const how =
    platform === "win32"
      ? "pass the native claude.exe (`where.exe claude`) or the pinned file under ~/.local/share/claude/versions"
      : "pass the native binary (`command -v claude`, resolved through its links) or the pinned file under ~/.local/share/claude/versions";
  if (platform === "win32" && /\.(?:cmd|bat)$/i.test(path)) {
    return `${path} is a .cmd or .bat wrapper, which the pty host runs through cmd.exe, so cmd.exe would get the token: ${how}`;
  }
  const format = Object.hasOwn(NATIVE_FORMATS, platform) ? NATIVE_FORMATS[platform] : undefined;
  if (format === undefined) return `no native executable format is known for ${platform}, so a paid run cannot check ${path}`;
  if (!format.matches((offset, count) => readBytes(path, offset, count))) {
    return `${path}'s header does not match a recognised signature for ${format.name}, the native executable format here, so another program (an interpreter, cmd.exe or /bin/sh) could get the token first: ${how}`;
  }
  return undefined;
}

/** Up to `count` bytes of `path` from `offset`: fewer at the end of the file. */
function bytesAt(path, offset, count) {
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.alloc(count);
    return buffer.subarray(0, readSync(fd, buffer, 0, count, offset));
  } finally {
    closeSync(fd);
  }
}

/**
 * The run's plan, or a refusal. Nothing is created or started. The order: the
 * command line; an automated run (CI or a test runner); an agent session;
 * stdin or stdout not a terminal; for a paid run, the token (present and of a
 * shape the hook and MCP server can redact by digest); for --flags-on,
 * whatever would turn fetching off (read before any variable is removed, so
 * CLAUDE_CODE_DISABLE_FEATURE_FLAGS and CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC
 * are refused, not dropped); then the folders: the scratch folder, where it
 * is on disk, may not be in the checkout (Claude Code would read its
 * CLAUDE.md and settings from there), in the real ~/.claude, or hold the real
 * home; and the pinned binary must exist.
 *
 * @param {{ argv: readonly string[], env: Record<string, string | undefined>, terminal: { stdin: boolean, stdout: boolean }, platform?: string, realHome?: string, repo?: string }} input
 */
export function preflight({ argv, env, terminal, platform = process.platform, realHome = homedir(), repo = REPO }) {
  const args = parseArgs(argv);
  const automated = AUTOMATION_NAMES.filter((name) => read(env, name, platform) !== undefined);
  if (automated.length > 0) {
    throw new Error(`refused: ${automated.join(", ")} ${automated.length === 1 ? "is" : "are"} set, so this is CI or a test runner; this probe starts a live harness and is run only by hand`);
  }
  const agent = AGENT_MARKERS.filter((name) => read(env, name, platform) !== undefined);
  if (agent.length > 0) {
    throw new Error(`refused: ${agent.join(", ")} ${agent.length === 1 ? "is" : "are"} set, so this runs inside an agent session; run it by hand from your own terminal`);
  }
  if (terminal?.stdin !== true || terminal?.stdout !== true) {
    throw new Error("refused: stdin and stdout must both be a terminal; this probe is run by hand");
  }
  if (args.paid) {
    const token = read(env, TOKEN_VARIABLE, platform) ?? "";
    if (token === "") throw new Error(`--paid needs ${TOKEN_VARIABLE}: an OAuth token from \`claude setup-token\`, the run's only login`);
    assertRedactable(token);
    // Before any child: the launcher keeps every variable not named like a
    // credential, so the token's value under another name would reach
    // `--version` and `git init`.
    const holding = namesHolding(env, token, [TOKEN_VARIABLE], { platform });
    if (holding.length > 0) {
      throw new Error(`refused: ${holding.join(", ")} also ${holding.length === 1 ? "holds" : "hold"} the token's value; unset ${holding.length === 1 ? "it" : "them"} so no child inherits it`);
    }
  }
  if (args.flagsOn) {
    const conflicting = flagFetchOffVariables(env, { platform });
    if (conflicting.length > 0) {
      throw new Error(
        `--flags-on needs feature-flag fetching, but the environment sets ${conflicting.join(", ")}, which turns it off: unset ${conflicting.length === 1 ? "it" : "them"} and run again`,
      );
    }
  }
  const scratch = resolve(args.scratch ?? read(env, "HKN_PROBE_SCRATCH", platform) ?? tmpdir());
  if (within(scratch, repo, { platform })) throw new Error(`the scratch folder is inside the checkout: ${scratch}`);
  if (within(scratch, join(realHome, ".claude"), { platform })) throw new Error(`the scratch folder is inside the real ~/.claude: ${scratch}`);
  if (within(realHome, scratch, { platform })) throw new Error(`the scratch folder holds the real home: ${scratch}`);
  if (!existsSync(args.claude)) throw new Error(`--claude names no file: ${args.claude}`);
  // A paid run launches only a file whose header matches the native format; the dry run, which holds
  // no credential, takes a wrapper as before.
  if (args.paid) {
    const problem = wrapperProblem(args.claude, { platform });
    if (problem !== undefined) throw new Error(`refused: ${problem}`);
  }
  return { ...args, scratch };
}

/** The pinned version, or a refusal: `reported` is the first word of `--version`. */
export function checkVersion(reported, pinned) {
  if (reported !== pinned) throw new Error(`the binary is ${reported}, not the pinned ${pinned}: stopped before the project or the session`);
  return reported;
}

/**
 * The paid session's environments. `env` is what the pty host and everything
 * it starts get: the launcher's (credentials, an enclosing session's
 * variables, Git, XDG, Node and proxy variables gone; a scratch home, temp and
 * config dir; DISABLE_AUTOUPDATER=1, GIT_CONFIG_NOSYSTEM=1,
 * NODE_V8_COVERAGE=""), the run's own config dir, and for a flags-off run
 * CLAUDE_CODE_DISABLE_FEATURE_FLAGS=1. It holds no credential. `privateEnv`
 * holds the token as CLAUDE_CODE_OAUTH_TOKEN alone, for the host to merge
 * into Claude Code's own launch (scripts/pty-host.mjs, privateEnv). Both are
 * checked before they are returned.
 */
export function paidEnvironment(launcherEnv, { token, configDir, flagsOn, scratch, platform = process.platform }) {
  const env = withValues(launcherEnv, { CLAUDE_CONFIG_DIR: configDir, ...(flagsOn ? {} : { CLAUDE_CODE_DISABLE_FEATURE_FLAGS: "1" }) }, { platform });
  const privateEnv = { [SESSION_TOKEN_NAME]: token };
  assertPaidEnvironment(env, privateEnv, { scratch, flagsOn, platform });
  return { env, privateEnv };
}

/**
 * Throws unless `env` and `privateEnv` are what the paid session may start
 * with. `env` holds no credential at all, the token included in any
 * spelling, and passes the launcher's check of any child
 * (assertIsolatedEnvironment: no credential, selector, Git, XDG outside the
 * scratch folder, Node preload or proxy), with the feature-flag setting the
 * mode names. `privateEnv` is exactly the token, under its exact name.
 */
export function assertPaidEnvironment(env, privateEnv, { scratch, flagsOn, platform = process.platform }) {
  const names = Object.keys(privateEnv ?? {});
  if (names.length !== 1 || names[0] !== SESSION_TOKEN_NAME || (privateEnv[SESSION_TOKEN_NAME] ?? "") === "") {
    throw new Error(`the paid session's private environment must be ${SESSION_TOKEN_NAME} alone`);
  }
  if (read(env, SESSION_TOKEN_NAME, platform) !== undefined) {
    throw new Error(`${SESSION_TOKEN_NAME} may not be in the environment the pty host and its children get`);
  }
  const secret = privateEnv[SESSION_TOKEN_NAME];
  if (Object.entries(env).some(([name, value]) => name.includes(secret) || String(value).includes(secret))) {
    throw new Error("the token may not be in the environment the pty host and its children get");
  }
  assertIsolatedEnvironment(env, scratch, { platform });
  const off = flagFetchOffVariables(env, { platform });
  const expected = flagsOn ? [] : ["CLAUDE_CODE_DISABLE_FEATURE_FLAGS"];
  if (JSON.stringify(off) !== JSON.stringify(expected)) {
    throw new Error(`the paid session's feature-flag setting is ${JSON.stringify(off)}, not ${JSON.stringify(expected)}`);
  }
}

/** The token, for the paid session alone; never written anywhere. */
export function readToken(env, platform = process.platform) {
  return read(env, TOKEN_VARIABLE, platform);
}
