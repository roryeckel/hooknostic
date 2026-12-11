// The names a run of OpenCode v2's drive (drive.mjs) creates in its case root,
// and how it creates them. A case root is single-use: a run starts only in a
// root that holds none of those names (startRun), and it never deletes or
// changes anything in a root it did not create in this run. A caller's own
// files at other names are left alone, and an old root is the developer's to
// remove (.capture/opencode-v2/README.md, "A case root is single-use").
//
// While the run goes:
// - each file it writes is created exclusively the first time (writeOutput,
//   appendOutput, writeOwned), or when the run starts, for what OpenCode's
//   processes append to, and its descriptor is held for the run and written
//   through. Before every later write the path must still be that file
//   (sameFile). A file another has put at that name stops the run, its bytes
//   untouched.
// - each folder it creates (ownFolder: project, npm-cache, package-source,
//   relocated, packed-<hex>) is created exclusively, and its device and inode
//   are recorded. OpenCode creates its XDG homes (data, config, cache, state),
//   which its launch names in the root (playbackLaunch).
// - at exit, every file and folder it created is checked once more
//   (replacedEntries): one replaced or removed fails the run. Folders are
//   checked only then; a sink replaced and put back before the end passes.
// scripts/opencode-v2-containment.test.mjs pins the literal names against the
// drive's code, and covers the computed ones by behaviour.
import {
  appendFileSync,
  closeSync,
  existsSync,
  fstatSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { join, resolve } from "node:path";

import { DIAGNOSTIC_FILES, outputLog } from "../../packages/cli/test/playback-diagnostics.ts";

/**
 * The harness-side sinks, by the variable that names each in the drive's
 * environment: the drive builds those variables from this table.
 */
export const SINKS = {
  HOOKNOSTIC_PLAYBACK_TRACE: "trace.jsonl",
  HKN_MCP_CALLS: "mcp-calls.jsonl",
  HKN_RESULTS_TRACE: "results.jsonl",
  HKN_NOTIFICATION_TRACE: "notifications.jsonl",
  HKN_MCP_GUARD_TRACE: "guard.jsonl",
};

/** The tee's folder (HKN_CAPTURE_DIR), and the one file it appends to there (capture.js). */
export const CAPTURE_DIR = "captured";
export const TEE_RECORDS = ["events.jsonl"];

/**
 * The phases whose output the diagnostics log: every runCaptureProcess phase
 * and the native run. The drive refuses to log a phase not named here.
 */
export const OUTPUT_PHASES = ["pnpm-pack", "npm-install", "native-version", "native-run"];

/** The files the drive and its modes write whole, only in some modes. */
export const WRITTEN_FILES = [
  // drive.mjs: its snapshots and results.
  "model.json",
  "remote.json",
  "registry.json",
  "ripgrep.json",
  "result.json",
  "mcp-startup.json",
  // lifecycle.mjs
  "lifecycle.json",
  "sessions.json",
  "codemode.json",
  "decline.json",
  "stops.json",
  "reload.json",
  "prompt-context.json",
  "approval.json",
  "routes.json",
  // drive.mjs's route modes (../opencode-v2-routes): the probe's control file,
  // and the TUI probe's outcome and transcripts.
  "route-control.json",
  "tui.json",
  "terminal-plain.txt",
  // nested.mjs, notification-drive.mjs, oauth-audit.mjs
  "nested.json",
  "terminal.txt",
  "oauth.json",
];

/** The session model's shell probe appends here, in the project (session-model.mjs). */
export const PROJECT_RECORDS = ["permission-executed.txt"];

/**
 * The folders a run creates in its root: the project, the package source and
 * install, the registry mode's npm cache, and OpenCode's XDG homes, which its
 * launch names there and OpenCode creates. With the pack folder (PACKED) and
 * every output name, a root must hold none of them.
 */
export const RUN_FOLDERS = ["project", "package-source", "relocated", "data", "config", "cache", "state", "npm-cache"];

/** The folder package mode packs into, `packed-<hex>`: a root holding any `packed-*` is refused. */
const PACKED = /^packed-/;

/** The output names every mode writes or appends to, relative to its case root. */
export function outputFiles() {
  return [
    ...TEE_RECORDS.map((file) => join(CAPTURE_DIR, file)),
    ...Object.values(SINKS),
    ...DIAGNOSTIC_FILES,
    ...OUTPUT_PHASES.flatMap((phase) => [outputLog(phase, "stdout"), outputLog(phase, "stderr")]),
    ...WRITTEN_FILES,
    ...PROJECT_RECORDS.map((file) => join("project", file)),
  ];
}

/**
 * The names in `root` that a run of `effect` would create and that are
 * already there: every output name of any mode, every run folder, any
 * `packed-*`, and, in package-registry mode (the one that writes it),
 * .npmrc. With forward slashes.
 */
export function occupiedNames(root, effect) {
  const names = [...outputFiles(), ...RUN_FOLDERS, ...(effect === "package-registry" ? [".npmrc"] : [])];
  const found = names.filter((name) => existsSync(join(root, name))).map((name) => name.replaceAll("\\", "/"));
  const packed = existsSync(root) ? readdirSync(root).filter((name) => PACKED.test(name)) : [];
  return [...found, ...packed];
}

/** The outputs OpenCode's processes append to, which the run creates when it starts. */
const APPENDED = [...Object.values(SINKS), ...TEE_RECORDS.map((file) => `${CAPTURE_DIR}/${file}`)];

/**
 * The run this process started (startRun): its root; each file it created,
 * with the descriptor it keeps open for it for the run's lifetime; and each
 * folder it created, by identity.
 */
let active;

const isOutput = (key) => outputFiles().some((file) => file.replaceAll("\\", "/") === key);

/**
 * Whether `held` (the fstat of a descriptor the run keeps open) and `atPath`
 * (the lstat of the path, or undefined if nothing is there) are the same
 * file: the held file still has a link, and the path is it, by device and
 * inode. A held descriptor keeps its inode allocated, so no other file can
 * take that number while the run lives; a held file with no link was
 * unlinked, whatever the path's number says.
 */
export function sameFile(held, atPath) {
  return atPath !== undefined && held.nlink > 0n && atPath.dev === held.dev && atPath.ino === held.ino;
}

const statAt = (path) => {
  try {
    return lstatSync(path, { bigint: true });
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
};

/** Writes all of `data` through `fd`, from `position`. */
function writeAllAt(fd, data, position) {
  const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
  let offset = 0;
  while (offset < bytes.length) {
    offset += writeSync(fd, bytes, offset, bytes.length - offset, position + offset);
  }
}

/**
 * Writes (or appends) `data` to `name` in `root`. In the root of this
 * process's run, the first write creates the file exclusively and keeps its
 * descriptor open for the run; something already there is refused. Every
 * write goes through that descriptor, and every later one first checks that
 * the path is still that file (sameFile): if another file has taken the name,
 * or the run's was unlinked, the run stops with a refusal naming it, and the
 * other file's bytes are left as they are. In any other root (a mode driven
 * alone, by a test), a plain write.
 */
function writeRunFile(root, name, data, { append, allowed, what }) {
  const key = name.replaceAll("\\", "/");
  const path = join(root, key);
  if (active === undefined || resolve(root) !== active.root) {
    (append ? appendFileSync : writeFileSync)(path, data);
    return path;
  }
  if (!allowed(key)) throw new Error(`${key} is not ${what} (run-files.mjs)`);
  let fd = active.created.get(key);
  if (fd === undefined) {
    try {
      fd = openSync(path, "wx");
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      throw new Error(
        `Refusing to write ${key} in ${root}: something is already there that this run did not create. Use a fresh case root.`,
      );
    }
    active.created.set(key, fd);
  } else if (!sameFile(fstatSync(fd, { bigint: true }), statAt(path))) {
    throw new Error(
      `Refusing to write ${key} in ${root}: it is no longer the file this run created, and its bytes are left as they are. ` +
        "Use a fresh case root.",
    );
  }
  if (append) writeAllAt(fd, data, fstatSync(fd).size);
  else {
    ftruncateSync(fd, 0);
    writeAllAt(fd, data, 0);
  }
  return path;
}

/** Writes output `name` whole (writeRunFile). */
export const writeOutput = (root, name, data) =>
  writeRunFile(root, name, data, { append: false, allowed: isOutput, what: "an output of this drive" });
/** Appends to output `name` (writeRunFile). */
export const appendOutput = (root, name, data) =>
  writeRunFile(root, name, data, { append: true, allowed: isOutput, what: "an output of this drive" });
/** Writes .npmrc, which only package-registry mode writes, whole (writeRunFile). */
export const writeOwned = (root, name, data) =>
  writeRunFile(root, name, data, { append: false, allowed: (key) => key === ".npmrc", what: "a file this drive creates when needed" });

/**
 * What this run created that is no longer what it created, as sentences:
 * - each file, its held descriptor checked against its path (sameFile), and
 *   its size against the path's. OpenCode, the tee and the MCP servers append
 *   to the sinks by name, through their own handles, without any such check;
 *   this is how the run finds a sink another replaced while it ran. A sink
 *   replaced and then put back before the end passes: what went to the
 *   replacement meanwhile is not seen.
 * - each folder it created (ownFolder), by the device and inode recorded when
 *   it created it. No descriptor is held for a folder, so a folder removed and
 *   recreated with a reused inode number passes.
 */
function replacedEntries() {
  const replaced = [];
  for (const [key, fd] of active.created) {
    const held = fstatSync(fd, { bigint: true });
    const atPath = statAt(join(active.root, key));
    if (!sameFile(held, atPath) || held.size !== atPath.size) replaced.push(`${key} is no longer the file this run created`);
  }
  for (const [entry, { dev, ino }] of active.folders) {
    const atPath = statAt(join(active.root, entry));
    if (!atPath?.isDirectory() || atPath.dev !== dev || atPath.ino !== ino) {
      replaced.push(`${entry} is no longer the folder this run created`);
    }
  }
  return replaced;
}

/**
 * Starts a run of `effect` in `root` (already checked for links:
 * outward-links.mjs). Refuses, before anything is written, a root that
 * already holds any name the run would create (occupiedNames), naming them:
 * nothing is deleted or changed. Then creates, exclusively, the outputs
 * OpenCode's processes append to (APPENDED), so that they append to files the
 * run made.
 *
 * When the process exits (unless `verifyAtExit` is false, for a test), every
 * file and folder the run created is checked (replacedEntries). If any was
 * replaced or removed, the run fails: exit code 1, and on stderr and in
 * failure.json "Refusing to accept this run's records: ...". Its records are
 * not to be used; nothing is deleted. Folders are checked there only, not
 * before each write into them.
 *
 * Returns ownFolder, and close, which closes the descriptors the run holds.
 */
export function startRun(root, effect, { verifyAtExit = true } = {}) {
  const occupied = occupiedNames(root, effect);
  if (occupied.length > 0) {
    throw new Error(
      `Refusing to run in the case root ${root}: it already holds ${occupied.join(", ")}, which this run would create. ` +
        "A case root is single-use: nothing in it was deleted or changed. Use a fresh case root.",
    );
  }
  active = { root: resolve(root), created: new Map(), folders: new Map() };
  const run = active;
  mkdirSync(join(root, CAPTURE_DIR), { recursive: true });
  for (const name of APPENDED) appendOutput(root, name, "");
  const close = () => {
    for (const fd of run.created.values()) {
      try {
        closeSync(fd);
      } catch {
        // Already closed.
      }
    }
    run.created.clear();
  };
  if (verifyAtExit) {
    process.on("exit", () => {
      const replaced = replacedEntries();
      if (replaced.length > 0) {
        const message =
          `Refusing to accept this run's records: ${replaced.join("; ")} (replaced or removed while it ran). ` +
          "Do not use this run's records; nothing was deleted. Use a fresh case root.";
        process.stderr.write(`${message}\n`);
        try {
          writeOutput(root, "failure.json", `${JSON.stringify({ phase: "exit-verification", error: message })}\n`);
        } catch {
          // failure.json is itself one of them: the message on stderr stands.
        }
        process.exitCode = 1;
      }
      close();
    });
  }
  return {
    /**
     * Creates `entry`, a folder the run is about to fill, exclusively, and
     * records its identity (device and inode), which the exit verification
     * checks: refused if something is there, as one that appeared after the
     * absent-outputs check would be.
     */
    ownFolder(entry) {
      if (!(RUN_FOLDERS.includes(entry) || PACKED.test(entry)) || /[\\/]/.test(entry)) {
        throw new Error(`${entry} is not a folder this drive creates (run-files.mjs)`);
      }
      const path = join(root, entry);
      try {
        mkdirSync(path);
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
        throw new Error(`Refusing to create ${entry} in ${root}: something is already there. Use a fresh case root.`);
      }
      const { dev, ino } = lstatSync(path, { bigint: true });
      run.folders.set(entry, { dev, ino });
      return path;
    },
    close,
  };
}
