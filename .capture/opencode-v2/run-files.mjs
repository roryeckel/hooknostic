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
//   processes append to; before every later write it checks, on the opened
//   file, that it is still that file (its file id). A file another has put at
//   that name stops the run, its bytes untouched.
// - each folder it fills with a tool (ownFolder: package-source, relocated,
//   packed-<uuid>) is created exclusively.
// scripts/opencode-v2-containment.test.mjs pins the literal names against the
// drive's code, and covers the computed ones by behaviour.
import {
  appendFileSync,
  closeSync,
  constants,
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
export const OUTPUT_PHASES = ["pnpm-pack", "npm-install", "npm-root", "native-version", "native-run"];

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
  // nested.mjs, notification-drive.mjs, oauth-audit.mjs
  "nested.json",
  "terminal.txt",
  "oauth.json",
];

/** The session model's shell probe appends here, in the project (session-model.mjs). */
export const PROJECT_RECORDS = ["permission-executed.txt"];

/**
 * The folders a run creates in its root: the project, the package source and
 * install, and OpenCode's XDG homes and npm cache. With the pack folder
 * (PACKED) and every output name, a root must hold none of them.
 */
export const RUN_FOLDERS = ["project", "package-source", "relocated", "data", "config", "cache", "state", "npm-cache"];

/** The folder package mode packs into, `packed-<uuid>`: a root holding any `packed-*` is refused. */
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

/** The run this process started (startRun): its root, and each file it created, by file id. */
let active;

const isOutput = (key) => outputFiles().some((file) => file.replaceAll("\\", "/") === key);

function writeAll(fd, data) {
  const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
  let offset = 0;
  while (offset < bytes.length) offset += writeSync(fd, bytes, offset, bytes.length - offset);
}

/**
 * Writes (or appends) `data` to `name` in `root`. In the root of this
 * process's run, the first write creates the file exclusively and records its
 * file id; something already there is refused. Every later write opens the
 * file without creating or truncating it and checks, on the open file, that
 * it is still the one the run created, before writing; if it is not (another
 * file has taken the name) or it is gone, the run stops with a refusal naming
 * it, and the other file's bytes are left as they are. In any other root (a
 * mode driven alone, by a test), a plain write.
 */
function writeRunFile(root, name, data, { append, allowed, what }) {
  const key = name.replaceAll("\\", "/");
  const path = join(root, key);
  if (active === undefined || resolve(root) !== active.root) {
    (append ? appendFileSync : writeFileSync)(path, data);
    return path;
  }
  if (!allowed(key)) throw new Error(`${key} is not ${what} (run-files.mjs)`);
  let fd;
  if (!active.created.has(key)) {
    try {
      fd = openSync(path, "wx");
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      throw new Error(
        `Refusing to write ${key} in ${root}: something is already there that this run did not create. Use a fresh case root.`,
      );
    }
    active.created.set(key, fstatSync(fd, { bigint: true }).ino);
  } else {
    try {
      fd = openSync(path, append ? constants.O_WRONLY | constants.O_APPEND : constants.O_WRONLY);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      throw new Error(`Refusing to write ${key} in ${root}: the file this run created there is gone. Use a fresh case root.`);
    }
    if (fstatSync(fd, { bigint: true }).ino !== active.created.get(key)) {
      closeSync(fd);
      throw new Error(
        `Refusing to write ${key} in ${root}: it is no longer the file this run created, and its bytes are left as they are. ` +
          "Use a fresh case root.",
      );
    }
    if (!append) ftruncateSync(fd, 0);
  }
  try {
    writeAll(fd, data);
  } finally {
    closeSync(fd);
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
 * Starts a run of `effect` in `root` (already checked for links:
 * outward-links.mjs). Refuses, before anything is written, a root that
 * already holds any name the run would create (occupiedNames), naming them:
 * nothing is deleted or changed. Then creates, exclusively, the outputs
 * OpenCode's processes append to (APPENDED), so that they append to files the
 * run made. Returns ownFolder.
 */
export function startRun(root, effect) {
  const occupied = occupiedNames(root, effect);
  if (occupied.length > 0) {
    throw new Error(
      `Refusing to run in the case root ${root}: it already holds ${occupied.join(", ")}, which this run would create. ` +
        "A case root is single-use: nothing in it was deleted or changed. Use a fresh case root.",
    );
  }
  active = { root: resolve(root), created: new Map(), folders: new Map() };
  mkdirSync(join(root, CAPTURE_DIR), { recursive: true });
  for (const name of APPENDED) appendOutput(root, name, "");
  return {
    /**
     * Creates `entry`, a folder the run is about to fill, exclusively, and
     * records its identity (device and inode): refused if something is
     * there, as one that appeared after the absent-outputs check would be.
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
      active.folders.set(entry, { dev, ino });
      return path;
    },
  };
}
