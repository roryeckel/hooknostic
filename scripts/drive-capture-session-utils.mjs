// Small, runtime-independent helpers for the drift capture driver. Keeping
// these separate lets their filesystem and entrypoint behavior be tested
// without loading the driver's TypeScript playback dependencies.
import { randomUUID } from "node:crypto";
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
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";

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
 * How the drift driver's OpenCode v2 lane launches `.capture/opencode-v2/drive.mjs`
 * with Node: its arguments, its working folder (`repo`), its environment
 * (`env`), and `scratch` resolved against `cwd`, where the driver started:
 * absolute, as prepareScratch makes it for the other lanes, because the drive
 * runs in the checkout, where a relative path would name another folder. The
 * drive's case root is single-use, so it is not `scratch` but a fresh folder
 * under it for each run (openCodeV2Run). Creates nothing.
 *
 * @param {string} repo
 * @param {string} scratch
 * @param {Record<string, string | undefined>} env
 * @param {string} [cwd]
 */
export function openCodeV2Drive(repo, scratch, env, cwd = process.cwd()) {
  const root = resolve(cwd, scratch);
  return {
    scratch: root,
    args: ["--experimental-strip-types", join(repo, ".capture/opencode-v2/drive.mjs"), "observe"],
    cwd: repo,
    env: { ...env },
  };
}

/** The file under the lane's scratch folder that names the run it reported last. */
export const OPENCODE_V2_RUN_FILE = "opencode-v2-run.txt";

/**
 * A run of the lane `drive` (openCodeV2Drive) describes: a fresh, uniquely
 * named case root under its scratch folder (`opencode-v2-run-*`, created
 * here, empty), and the drive's environment naming it in HKN_CAPTURE_ROOT.
 * Its name, relative to the scratch folder, is published as
 * OPENCODE_V2_RUN_FILE there (a fresh file renamed over the name), so a workflow copies exactly this run's records
 * without reading a log. An earlier run's root is never reused or touched;
 * old roots are the developer's to remove.
 *
 * @param {{ scratch: string, env: Record<string, string | undefined> }} drive
 */
export function openCodeV2Run(drive) {
  mkdirSync(drive.scratch, { recursive: true });
  const root = mkdtempSync(join(drive.scratch, "opencode-v2-run-"));
  // Published, never written in place: a fresh file, created exclusively in
  // the scratch folder at its real location, renamed over the marker's name.
  // A rename replaces the name, so a link already there (to a file anywhere)
  // is replaced, never written through.
  const folder = realpathSync.native(drive.scratch);
  if (!statSync(folder).isDirectory()) throw new Error(`${drive.scratch} is not a folder`);
  const fresh = join(folder, `.${OPENCODE_V2_RUN_FILE}.${process.pid}-${randomUUID()}`);
  const fd = openSync(fresh, "wx");
  try {
    writeSync(fd, `${basename(root)}\n`);
  } finally {
    closeSync(fd);
  }
  renameSync(fresh, join(folder, OPENCODE_V2_RUN_FILE));
  return { root, env: { ...drive.env, HKN_CAPTURE_ROOT: root } };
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
