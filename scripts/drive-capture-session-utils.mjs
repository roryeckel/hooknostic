// Small, runtime-independent helpers for the drift capture driver. Keeping
// these separate lets their filesystem and entrypoint behavior be tested
// without loading the driver's TypeScript playback dependencies.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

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
 * One v2 drive as the driver runs it: its root and working folder made, its
 * sink emptied (a reused root's events.jsonl is an earlier run's), `start`
 * called with the drive, and the events this run's tee wrote, none unless it
 * exited 0.
 *
 * @param {ReturnType<typeof openCodeV2Drive>} drive
 * @param {(drive: ReturnType<typeof openCodeV2Drive>) => Promise<{ code: number | null }>} start
 */
export async function runV2Drive(drive, start) {
  mkdirSync(drive.scratch, { recursive: true });
  mkdirSync(drive.cwd, { recursive: true });
  const sink = captureSink("opencode-v2", drive.scratch);
  resetCaptureDir(sink);
  const result = await start(drive);
  return { result, events: result.code === 0 ? readV2Events(sink) : [] };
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
 * and its environment. The working folder is `<root>/driver`, inside the
 * folder the drive records in, never the checkout. The environment is `env`
 * without any inherited record selector in any letter case, then
 * HKN_CAPTURE_ROOT set to that root, and a relative HKN_RIPGREP_DIR made
 * absolute, since the drive no longer starts where the driver did. The root is
 * `scratch` resolved against `cwd`, where the driver started, and is returned
 * as well. Creates nothing; the driver makes both folders and starts the drive.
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
