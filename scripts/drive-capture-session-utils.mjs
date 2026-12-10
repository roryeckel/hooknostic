// Small, runtime-independent helpers for the drift capture driver. Keeping
// these separate lets their filesystem and entrypoint behavior be tested
// without loading the driver's TypeScript playback dependencies.
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { readSetting, runnerEnvironment } from "./isolated-launch.mjs";

const SYNTHETIC_CAPTURE_FILES = {
  // The OpenCode tee records its own module initialization as a diagnostic.
  // It is not a native hook callback and has no fixture counterpart.
  opencode: new Set(["plugin-load.jsonl"]),
};

/** True only when Node invoked this module as the CLI entrypoint. */
export { isMainModule as isEntrypoint } from "./is-main-module.mjs";

/** List raw tee output files, including diagnostics preserved for artifacts. */
export function listCaptured(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((file) => file.endsWith(".jsonl"));
}

/**
 * Clear and recreate a tee capture directory. Tee files are append-only, so a
 * reused `--scratch` must not let an earlier run's events satisfy a later
 * verdict.
 */
export function resetCaptureDir(dir) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
}

/**
 * The folder a drive's tee writes this run's records to, which is the one the
 * driver must empty before the run and read after it: Claude's, Codex's,
 * Copilot's and Pi's `<scratch>/captured`; OpenCode v1's plugin tees beside
 * its load location, `<scratch>/.opencode/plugins/captured`; and OpenCode v2's
 * drive.mjs sets HKN_CAPTURE_DIR to `<root>/captured`.
 *
 * @param {string} harness
 * @param {string} scratch the scratch folder, or v2's root
 */
export function captureSink(harness, scratch) {
  return harness === "opencode" ? join(scratch, ".opencode", "plugins", "captured") : join(scratch, "captured");
}

/**
 * The events v2's tee recorded in `sink` (captureSink("opencode-v2", root)),
 * one per line, or none when it wrote no file: the driver emptied the sink
 * before the run, so nothing in it is an earlier run's.
 */
export function readV2Events(sink) {
  const path = join(sink, "events.jsonl");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line));
}

/**
 * A new, uniquely named folder for one run, `<callerRoot>/<label>-XXXXXX`,
 * created here and checked to be strictly inside `callerRoot` by real location
 * (links, junctions and short names followed). The run works only there, so a
 * reused caller's root keeps every earlier run in its own folder and nothing
 * the caller placed is emptied or read. The caller removes old run folders.
 *
 * @param {string} callerRoot
 * @param {string} label
 */
export function freshRunFolder(callerRoot, label) {
  mkdirSync(callerRoot, { recursive: true });
  const real = realpathSync.native(callerRoot);
  const run = mkdtempSync(join(real, `${label}-`));
  const rest = relative(real, realpathSync.native(run));
  if (rest === "" || rest.startsWith("..") || isAbsolute(rest)) throw new Error(`${run} is not inside ${callerRoot}`);
  return run;
}

/**
 * The run root `.capture/opencode-v2/drive.mjs` printed (`{"root": ...}`), if
 * it is a folder strictly inside `callerRoot` by real location (links,
 * junctions and short names followed); otherwise undefined.
 *
 * @param {string} stdout
 * @param {string} callerRoot
 */
export function v2RunRoot(stdout, callerRoot) {
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.startsWith('{"root"')) continue;
    let root;
    try {
      root = JSON.parse(line).root;
    } catch {
      continue;
    }
    if (typeof root !== "string" || !existsSync(root)) return undefined;
    const rest = relative(realpathSync.native(callerRoot), realpathSync.native(root));
    return rest !== "" && !rest.startsWith("..") && !isAbsolute(rest) ? root : undefined;
  }
  return undefined;
}

/**
 * One v2 drive as the driver runs it: the caller's root and the working folder
 * made, `start` called with the drive, and the events this run's tee wrote. The
 * drive makes a fresh run folder under the caller's root and prints it
 * (drive.mjs); only that folder's records are read, and none unless the drive
 * exited 0 and printed a root inside the caller's. Nothing in the caller's root
 * is emptied or read: an earlier run's records stay in their own run folder.
 *
 * @param {ReturnType<typeof openCodeV2Drive>} drive
 * @param {(drive: ReturnType<typeof openCodeV2Drive>) => Promise<{ code: number | null, stdout?: string }>} start
 */
export async function runV2Drive(drive, start) {
  mkdirSync(drive.scratch, { recursive: true });
  mkdirSync(drive.cwd, { recursive: true });
  const result = await start(drive);
  // The root, whatever the exit, so a failed run's records can still be kept;
  // its events, only after a drive that exited 0.
  const root = v2RunRoot(result.stdout ?? "", drive.scratch);
  return {
    result,
    root,
    events: root === undefined || result.code !== 0 ? [] : readV2Events(captureSink("opencode-v2", root)),
  };
}

/**
 * How the drift driver's OpenCode v2 lane launches `.capture/opencode-v2/drive.mjs`
 * with Node: its arguments (the script by absolute path), its working folder,
 * and its environment. The root is the caller's: `scratch` resolved against
 * `cwd`, where the driver started, returned as `scratch`. The drive makes a
 * fresh run folder under it for each run and records there (runV2Drive reads
 * it), so a reused root keeps earlier runs in their own folders. The working
 * folder is `<root>/driver`, never the checkout. The environment is built
 * before the drive starts (runnerEnvironment in scripts/isolated-launch.mjs):
 * nothing inherited but the scrubbed base, so no host NODE_OPTIONS preload runs
 * in the drive and no inherited record folder reaches it; explicitly, the
 * runner settings (the build, the binary, the network mode), npm's cache,
 * HKN_CAPTURE_ROOT set to the caller's root, and HKN_RIPGREP_DIR made absolute,
 * since the drive no longer starts where the driver did. Creates nothing;
 * runV2Drive makes both folders and starts the drive.
 *
 * @param {string} repo
 * @param {string} scratch
 * @param {Record<string, string | undefined>} env
 * @param {string} [cwd]
 */
export function openCodeV2Drive(repo, scratch, env, cwd = process.cwd(), platform = process.platform) {
  const root = resolve(cwd, scratch);
  // As the drive would read it: any spelling on Windows, the exact name elsewhere.
  const ripgrep = readSetting(env, "HKN_RIPGREP_DIR", platform);
  const set = { HKN_CAPTURE_ROOT: root };
  if (ripgrep) set.HKN_RIPGREP_DIR = resolve(cwd, ripgrep);
  return {
    scratch: root,
    args: ["--experimental-strip-types", resolve(repo, ".capture/opencode-v2/drive.mjs"), "observe"],
    cwd: join(root, "driver"),
    env: runnerEnvironment(env, { set, platform }),
  };
}

/**
 * A drift invocation's capture manifest, at a path its caller chooses
 * (`--capture-manifest <path>`): `{ "harness", "captured" }`, with
 * `captured` the folder this run's tee writes to, relative to the manifest's
 * own folder with "/" separators, so a reader that sees both at another mount
 * (harness-watch's staging container) resolves it. Nothing is ever deleted:
 * the path is claimed by exclusive create before the run (an existing file is
 * refused), and the content is written to a new file beside it and renamed
 * onto the claimed one. A run that ends before it knows its folder leaves the
 * claimed file empty, which readers take as no export.
 */

/** Claims `path` by exclusive create; throws if anything is already there. Returns the absolute path. */
export function claimCaptureManifest(path) {
  const manifest = resolve(path);
  mkdirSync(dirname(manifest), { recursive: true });
  try {
    closeSync(openSync(manifest, "wx"));
  } catch (error) {
    if (error?.code === "EEXIST") throw new Error(`${manifest} already exists; name a new --capture-manifest path`);
    throw error;
  }
  return manifest;
}

/** `path` by real location (links, junctions and short names followed), for a path whose tail may not exist (yet, or any more). */
export function realLocation(path) {
  let base = path;
  const rest = [];
  while (!existsSync(base)) {
    if (dirname(base) === base) throw new Error(`${path} has no existing parent`);
    rest.unshift(basename(base));
    base = dirname(base);
  }
  return join(realpathSync.native(base), ...rest);
}

/**
 * Writes the claimed `manifest` ({@link claimCaptureManifest}) for `captured`.
 *
 * @param {string} manifest
 * @param {string} harness
 * @param {string} captured
 */
export function writeCaptureManifest(manifest, harness, captured) {
  const inside = relative(realpathSync.native(dirname(manifest)), realLocation(captured));
  const staged = `${manifest}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(staged, `${JSON.stringify({ harness, captured: inside.split(sep).join("/") })}\n`, { flag: "wx" });
  renameSync(staged, manifest);
}

/**
 * The manifest's harness and capture folder (absolute, resolved against the
 * manifest's folder), or undefined when the file is missing or empty.
 *
 * @param {string} manifest
 */
export function readCaptureManifest(manifest) {
  if (!existsSync(manifest)) return undefined;
  const text = readFileSync(manifest, "utf8").trim();
  if (text === "") return undefined;
  const { harness, captured } = JSON.parse(text);
  if (typeof harness !== "string" || typeof captured !== "string" || captured === "" || isAbsolute(captured)) {
    throw new Error(`${manifest} names no relative capture folder`);
  }
  return { harness, captured: resolve(dirname(manifest), captured) };
}

/**
 * Convert raw per-event JSONL tee output to one payload per JSON file for the
 * comparator. Synthetic tee diagnostics remain in the raw-capture artifact
 * but never become comparator input.
 */
export function flattenCaptured(dir, harness) {
  const dst = `${dir}-json`;
  rmSync(dst, { recursive: true, force: true });
  mkdirSync(dst, { recursive: true });
  const ignored = SYNTHETIC_CAPTURE_FILES[harness] ?? new Set();
  let count = 0;
  for (const file of listCaptured(dir)) {
    if (ignored.has(file)) continue;
    const lines = readFileSync(join(dir, file), "utf8")
      .split("\n")
      .filter((line) => line.trim() !== "");
    for (const [index, line] of lines.entries()) {
      // Pi tees {event: <channel>, payload: {event, ctx}}; its fixtures
      // contain the invocation envelope, not the tee's recording wrapper.
      // Copilot's tee records {at, input} where input is the native payload as
      // a JSON string; the comparator expects that payload itself.
      const payload =
        harness === "pi"
          ? JSON.stringify(JSON.parse(line).payload)
          : harness === "copilot"
            ? JSON.stringify(JSON.parse(JSON.parse(line).input))
            : line;
      writeFileSync(join(dst, `${file.replace(".jsonl", "")}-${index}.json`), payload, "utf8");
      count += 1;
    }
  }
  return { dst, count };
}
