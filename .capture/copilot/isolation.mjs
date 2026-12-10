// The one way a Copilot capture runner builds a harness environment. Every
// Copilot process this repository starts, the playback lane's, the drift
// driver's and every probe's, goes through copilotAccountEnv in
// packages/cli/test/harness-playback.ts. That means the shared strip, no
// inherited XDG_* directory, a scratch account home with Copilot's Windows
// application data in it, and a private COPILOT_HOME. A runner here also
// asserts, before it starts a harness (`--version` included), that every home
// and state location lies inside the case's scratch folder. A probe never
// runs against the account's own home, and running one by hand is no
// exemption.
//
// A probe that drives a real provider passes on only the variables its
// caller names, with `--pass NAME` (repeatable, or comma-separated), such as
// `--pass COPILOT_GITHUB_TOKEN`. The scratch home holds no login, so without
// one such a session has no provider. Nothing else the shell holds reaches the
// harness.
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO = resolve(fileURLToPath(new URL("../..", import.meta.url)));
register(new URL("../../scripts/ts-resolve-hook.mjs", import.meta.url).href);
const { assertScratchEnv, assertScratchFolder, copilotAccountEnv, harnessProbeEnv, helperProcessEnv } = await import(
  pathToFileURL(join(REPO, "packages/cli/test/harness-playback.ts")).href
);

/**
 * A helper process's checked environment (helperProcessEnv): Git setup, a
 * package lookup, a loopback server. Nothing of the shell's Git, Node, proxy
 * or cloud settings, and a scratch home in `scratch` that is never created.
 *
 * @param {string | string[]} scratch
 */
export function helperEnv(scratch, extra = {}) {
  return helperProcessEnv({ scratch, extra });
}

/**
 * execFileSync for a helper under its checked environment, in `options.cwd`,
 * which must be given and lie inside `scratch` (assertScratchFolder): a helper
 * given no working folder would run in the runner's own, the checkout.
 *
 * @param {string} command
 * @param {string[]} args
 * @param {{ scratch: string | string[], cwd: string, extra?: Record<string, string>, harness?: string } & import("node:child_process").ExecFileSyncOptions} options
 *   `harness`: the adapter id of a helper that is that harness itself.
 */
export function runHelper(command, args, { scratch, extra, harness, ...options }) {
  assertScratchFolder(options.cwd, scratch);
  // A helper that is a harness itself (its --version) gets a scratch home of
  // its own in place of the one the helper environment strips (harnessProbeEnv).
  const env = harness === undefined ? helperEnv(scratch, extra) : harnessProbeEnv(harness, { scratch, extra });
  return execFileSync(command, args, { ...options, env });
}

/**
 * spawn for a helper under its checked environment.
 *
 * @param {string} command
 * @param {string[]} args
 * @param {{ scratch: string | string[], extra?: Record<string, string> } & import("node:child_process").SpawnOptions} options
 */
export function spawnHelper(command, args, { scratch, extra, ...options }) {
  // As runHelper: a working folder inside the scratch folder, or no start.
  assertScratchFolder(options.cwd, scratch);
  return spawn(command, args, { ...options, env: helperEnv(scratch, extra) });
}

/**
 * A scratch folder of its own for a helper that belongs to no case, such as
 * the package lookup that finds the Copilot binary.
 */
export function helperScratch() {
  return mkdtempSync(join(tmpdir(), "hkn-copilot-helper-"));
}

/**
 * `--pass NAME` and `--pass A,B` taken out of `argv`: the names, and the other
 * arguments in order.
 *
 * @param {string[]} argv
 * @returns {{ pass: string[], rest: string[] }}
 */
export function takePass(argv) {
  const pass = [];
  const rest = [];
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] !== "--pass") {
      rest.push(argv[index]);
      continue;
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) throw new Error("--pass needs a variable name");
    pass.push(...value.split(",").filter(Boolean));
    index += 1;
  }
  return { pass, rest };
}

/**
 * The environment of one Copilot process of a capture case whose scratch
 * folder is `scratch`. The account home is `<scratch>/account-home`, and
 * COPILOT_HOME is `home` (by default `<scratch>/copilot-home`). `pass` names
 * the variables passed on from this shell, and `extra` is the probe's own
 * settings, where `null` unsets a name. Throws before anything starts if a
 * home or state location would fall outside `scratch`.
 *
 * `accountHome` moves the account home elsewhere inside `scratch`, as the older
 * probes do beside their in-project `.copilot-home`. `base` replaces the shared
 * strip for a runner that strips more and sets its own settings first; its
 * homes are replaced all the same.
 *
 * @param {{ scratch: string, home?: string, accountHome?: string, base?: Record<string, string | undefined>, pass?: string[], extra?: Record<string, string | null | undefined> }} options
 * @returns {Record<string, string>}
 */
export function copilotCaptureEnv({
  scratch,
  home = join(scratch, "copilot-home"),
  accountHome = join(scratch, "account-home"),
  base,
  pass = [],
  extra = {},
}) {
  // Checked where each location is on disk before any folder is made
  // (copilotAccountEnv), and again as the probe starts the harness.
  const env = copilotAccountEnv({ scratch, home, accountHome, ...(base === undefined ? {} : { base }), pass, extra });
  assertScratchEnv(env, scratch, { required: ["COPILOT_HOME"] });
  return env;
}

/**
 * `bin --version`, first line, run in a scratch folder of its own made inside
 * `scratchRoot`, under the same isolation as a session.
 *
 * @param {string} bin
 * @param {string} scratchRoot
 * @param {{ pass?: string[], extra?: Record<string, string | null | undefined> }} [options]
 */
export function copilotVersion(bin, scratchRoot, { pass = [], extra = {} } = {}) {
  mkdirSync(scratchRoot, { recursive: true });
  const scratch = mkdtempSync(join(scratchRoot, "hkn-copilot-version-"));
  const env = copilotCaptureEnv({ scratch, pass, extra: { COPILOT_AUTO_UPDATE: "false", ...extra } });
  // In its own scratch folder, never the runner's.
  assertScratchFolder(scratch, scratch);
  return execFileSync(bin, ["--version"], { cwd: scratch, env, encoding: "utf8" }).split(/\r?\n/)[0].trim();
}
