// Small, runtime-independent helpers for the drift capture driver. Keeping
// these separate lets their filesystem and entrypoint behavior be tested
// without loading the driver's TypeScript playback dependencies.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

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
 * The names that say where a run records (scripts/isolated-launch.mjs
 * RECORD_LOCATIONS), matched in any letter case: a Windows child reads any
 * spelling, and a POSIX drive started from a Windows-made environment can carry
 * one too, so no inherited spelling may sit beside the root the driver owns.
 */
const RECORD_SELECTORS = /^(?:HKN_CAPTURE_DIR|HKN_CAPTURE_ROOT|HKN_PLAYBACK_ARTIFACT_DIR)$/i;

/**
 * How the drift driver's OpenCode v2 lane launches `.capture/opencode-v2/drive.mjs`
 * with Node: its arguments (the script by absolute path), its working folder,
 * and its environment. The root is the caller's: `scratch` resolved against
 * `cwd`, where the driver started, returned as `scratch`. The drive makes a
 * fresh run folder under it for each run and records there (runV2Drive reads
 * it), so a reused root keeps earlier runs in their own folders. The working
 * folder is `<root>/driver`, never the checkout. The environment is `env`
 * without any inherited record selector in any letter case, then
 * HKN_CAPTURE_ROOT set to the caller's root, and a relative HKN_RIPGREP_DIR made
 * absolute, since the drive no longer starts where the driver did. Creates
 * nothing; runV2Drive makes both folders and starts the drive.
 *
 * @param {string} repo
 * @param {string} scratch
 * @param {Record<string, string | undefined>} env
 * @param {string} [cwd]
 */
export function openCodeV2Drive(repo, scratch, env, cwd = process.cwd()) {
  const root = resolve(cwd, scratch);
  const kept = Object.fromEntries(Object.entries(env).filter(([name]) => !RECORD_SELECTORS.test(name)));
  const ripgrep = Object.keys(kept).find((name) => name.toUpperCase() === "HKN_RIPGREP_DIR");
  if (ripgrep !== undefined && kept[ripgrep]) kept[ripgrep] = resolve(cwd, kept[ripgrep]);
  return {
    scratch: root,
    args: ["--experimental-strip-types", resolve(repo, ".capture/opencode-v2/drive.mjs"), "observe"],
    cwd: join(root, "driver"),
    env: { ...kept, HKN_CAPTURE_ROOT: root },
  };
}

/**
 * The file the driver writes under a given --scratch naming this invocation's
 * capture folder: `{ "harness", "captured" }`, `captured` relative to the
 * --scratch folder with "/" separators, so a caller that sees the folder at
 * another path (the workflow outside its container) finds it. The driver
 * removes it first thing, so a run that ends before it knows its folder leaves
 * none, and never an earlier run's.
 */
export const CAPTURE_EXPORT = "drift-capture.json";

/** Removes {@link CAPTURE_EXPORT} from `callerRoot`, if any: the driver's own file there. */
export function clearCaptureExport(callerRoot) {
  rmSync(join(callerRoot, CAPTURE_EXPORT), { force: true });
}

/**
 * Writes {@link CAPTURE_EXPORT} in `callerRoot` for `captured`, which must be
 * strictly inside it by real location (it need not exist yet; its parent must).
 *
 * @param {string} callerRoot
 * @param {string} harness
 * @param {string} captured
 */
export function writeCaptureExport(callerRoot, harness, captured) {
  const real = realpathSync.native(callerRoot);
  let base = captured;
  const rest = [];
  while (!existsSync(base)) {
    if (dirname(base) === base) throw new Error(`${captured} has no existing parent`);
    rest.unshift(basename(base));
    base = dirname(base);
  }
  const inside = relative(real, join(realpathSync.native(base), ...rest));
  if (inside === "" || inside.startsWith("..") || isAbsolute(inside)) {
    throw new Error(`${captured} is not inside ${callerRoot}`);
  }
  const path = join(callerRoot, CAPTURE_EXPORT);
  writeFileSync(path, `${JSON.stringify({ harness, captured: inside.split(sep).join("/") })}\n`);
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
