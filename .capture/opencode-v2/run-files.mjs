// What a run of OpenCode v2's drive (drive.mjs) owns in its case root: only
// what it can show it created.
//
// - A file: the run creates it exclusively when it first writes it
//   (writeOutput, appendOutput, writeOwned) or, for what OpenCode's processes
//   append to, when the run starts; and before every later write it checks,
//   on the opened file, that it is still that file (its file id). A file
//   another has put at that name stops the run, its bytes untouched.
// - A folder the run fills with a tool (ownFolder: package-source, relocated,
//   packed-<uuid>): created exclusively, its file id recorded; and owned at
//   exit only if it is still that folder and holds exactly what its writer
//   reported (establish), file for file.
//
// The run's manifest in the root (MANIFEST) records only those, and what it
// left (a file replaced since the run created it, a folder whose contents it
// could not establish). The next run decides its whole cleanup first, refuses
// if anything is ambiguous or left, and only then removes the recorded files
// one by one, and a recorded folder only if it is then empty. Everything else
// in the root, such as what a caller placed there (configuration such as
// .npmrc, an archive, notes), is left alone.
// scripts/opencode-v2-containment.test.mjs pins the literal names against the
// drive's code, and covers the computed ones by behaviour.
import { createHash, randomUUID } from "node:crypto";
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
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { isAbsolute, join, normalize, resolve } from "node:path";
import { gunzipSync } from "node:zlib";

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

/** The run's record of what it created, in the root. */
export const MANIFEST = "run-manifest.json";

/**
 * What the drive creates only when a mode needs it, and claims as it does
 * (own): never an output name, since a caller may place a file of that name,
 * such as configuration, that the run must leave alone.
 */
const CREATED_WHEN_NEEDED = [".npmrc", "package-source", "relocated"];
/** The folder package mode packs into: new each run, `packed-<uuid>`. */
const PACKED = /^packed-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The output names every run writes or appends to, relative to its case root. */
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

/** `entry` as a relative path with forward slashes, or undefined if it climbs out or is absolute. */
function relativeEntry(entry) {
  if (typeof entry !== "string" || entry === "" || isAbsolute(entry)) return undefined;
  const name = normalize(entry).replaceAll("\\", "/");
  if (name.split("/").includes("..")) return undefined;
  return name;
}

/**
 * Whether `entry` (relative to the root) names something this drive can
 * create: an output name, a name it creates when needed, the pack folder, or
 * anything inside a folder it creates. On Windows, in any case: the file
 * system folds it, so PHASES.jsonl is phases.jsonl (and a manifest naming both
 * records one file twice).
 */
export function claimable(entry) {
  const spelled = relativeEntry(entry);
  if (spelled === undefined) return false;
  const name = fold(spelled);
  if (outputFiles().some((file) => fold(file.replaceAll("\\", "/")) === name)) return true;
  const [first, ...rest] = name.split("/");
  if (rest.length === 0) return CREATED_WHEN_NEEDED.includes(first) || PACKED.test(first);
  return (CREATED_WHEN_NEEDED.includes(first) && first !== ".npmrc") || PACKED.test(first);
}

const fold = (path) => (process.platform === "win32" ? path.toLowerCase() : path);
const digest = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");

/** Every file and folder under `folder` (relative to `root`), folders included. */
function walk(root, folder) {
  const files = [];
  const folders = [folder];
  for (const name of readdirSync(join(root, folder))) {
    const entry = `${folder}/${name}`;
    if (lstatSync(join(root, entry)).isDirectory()) {
      const inner = walk(root, entry);
      files.push(...inner.files);
      folders.push(...inner.folders);
    } else files.push(entry);
  }
  return { files, folders };
}

/** The manifest's format: version 2 records file and folder identities, and what a run left. */
const VERSION = 2;

/**
 * The previous run's manifest, as a cleanup plan: the recorded files still
 * present and unchanged (to remove), the recorded folders (to remove if then
 * empty), and what makes it ambiguous. A missing manifest is an empty plan.
 */
function planCleanup(root, realRoot) {
  const plan = { files: [], folders: [], recorded: new Set(), problems: [] };
  const seen = new Map();
  const path = join(root, MANIFEST);
  if (!existsSync(path)) return plan;
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    plan.problems.push(`${MANIFEST} is not readable JSON`);
    return plan;
  }
  const shaped =
    manifest !== null &&
    typeof manifest === "object" &&
    manifest.version === VERSION &&
    typeof manifest.runId === "string" &&
    typeof manifest.root === "string" &&
    Array.isArray(manifest.files) &&
    Array.isArray(manifest.folders) &&
    Array.isArray(manifest.left);
  if (!shaped) {
    plan.problems.push(`${MANIFEST} is not a manifest this drive writes`);
    return plan;
  }
  if (fold(manifest.root) !== fold(realRoot)) {
    plan.problems.push(`${MANIFEST} describes another root, ${manifest.root}`);
    return plan;
  }
  for (const file of manifest.files) {
    const name = relativeEntry(file?.path);
    if (name === undefined || !claimable(name) || typeof file.size !== "number" || typeof file.sha256 !== "string") {
      plan.problems.push(`${MANIFEST} records ${JSON.stringify(file?.path)}, which is not a file this drive creates`);
      continue;
    }
    // One entry per file: by name (case-folded on Windows), and by real location.
    const full = join(root, name);
    const keys = [`name:${fold(name)}`];
    if (existsSync(full)) keys.push(`real:${fold(realpathSync.native(full))}`);
    const earlier = keys.map((key) => seen.get(key)).find((entry) => entry !== undefined);
    if (earlier !== undefined) {
      plan.problems.push(`${MANIFEST} records ${earlier} more than once${earlier === name ? "" : ` (also as ${name})`}`);
      continue;
    }
    for (const key of keys) seen.set(key, name);
    plan.recorded.add(name);
    if (!existsSync(full)) continue;
    const stat = lstatSync(full);
    if (!stat.isFile() || stat.size !== file.size || digest(full) !== file.sha256) {
      plan.problems.push(`${name} has changed since the run that recorded it`);
    } else plan.files.push(full);
  }
  for (const folder of manifest.folders) {
    const name = relativeEntry(folder?.path);
    if (name === undefined || !claimable(name) || typeof folder.ino !== "string") {
      plan.problems.push(`${MANIFEST} records the folder ${JSON.stringify(folder?.path)}, which this drive does not create`);
      continue;
    }
    const full = join(root, name);
    if (!existsSync(full)) continue;
    const stat = lstatSync(full, { bigint: true });
    if (!stat.isDirectory() || String(stat.ino) !== folder.ino) {
      plan.problems.push(`${name} has been replaced since the run that recorded it`);
    } else plan.folders.push(full);
  }
  for (const entry of manifest.left) {
    const name = relativeEntry(entry?.path);
    if (name === undefined || !claimable(name) || typeof entry.reason !== "string") {
      plan.problems.push(`${MANIFEST} records leaving ${JSON.stringify(entry?.path)}, which this drive does not create`);
      continue;
    }
    plan.recorded.add(name);
    if (existsSync(join(root, name))) {
      plan.problems.push(
        `${name} was left by the run that created it (${entry.reason}): nothing in it is this drive's to remove`,
      );
    }
  }
  return plan;
}

/** The outputs OpenCode's processes append to, which the run creates when it starts. */
const APPENDED = [...Object.values(SINKS), ...TEE_RECORDS.map((file) => `${CAPTURE_DIR}/${file}`)];

/**
 * The run this process started (startRun): its root; each file it created,
 * by file id; and each folder it claimed, with its file id and, once
 * established, what its writer reported putting in it.
 */
let active;

const isOutput = (key) => outputFiles().some((file) => file.replaceAll("\\", "/") === key);
const isOwnedFile = (key) => CREATED_WHEN_NEEDED.includes(key) && !key.includes("/");

function writeAll(fd, data) {
  const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
  let offset = 0;
  while (offset < bytes.length) offset += writeSync(fd, bytes, offset, bytes.length - offset);
}

/**
 * Writes (or appends) `data` to `name` in `root`. In the root of this
 * process's run, the first write creates the file exclusively and records it
 * as the run's, by file id; something already there is refused. Every later
 * write opens the file without creating or truncating it and checks, on the
 * open file, that it is still the one the run created, before writing; if it
 * is not (another file has taken the name) or it is gone, the run stops with
 * a refusal naming it, and the other file's bytes are left as they are. In any
 * other root (a mode driven alone, by a test), a plain write.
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
/** Writes `name`, a file the drive creates only when a mode needs it (.npmrc), whole (writeRunFile). */
export const writeOwned = (root, name, data) =>
  writeRunFile(root, name, data, { append: false, allowed: isOwnedFile, what: "a file this drive creates when needed" });

/** Every file under `folder` (relative to the root), relative to that folder, with its digest. */
function contents(root, folder) {
  return new Map(walk(root, folder).files.map((file) => [file.slice(folder.length + 1), digest(join(root, file))]));
}

/**
 * The files in the gzipped tar `archive`, by path inside its top folder
 * (npm's "package/"), with their digests: what npm writes when it installs it.
 * Reads ustar headers, pax path records and GNU long names.
 */
export function tarballFiles(archive) {
  const tar = gunzipSync(readFileSync(archive));
  const files = new Map();
  const field = (block, start, length) => block.subarray(start, start + length).toString("utf8").replace(/\0.*$/s, "");
  let longName;
  for (let offset = 0; offset + 512 <= tar.length; ) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const size = Number.parseInt(field(header, 124, 12).trim() || "0", 8);
    const type = String.fromCharCode(header[156] || 48);
    const body = tar.subarray(offset + 512, offset + 512 + size);
    offset += 512 + Math.ceil(size / 512) * 512;
    if (type === "x") {
      const record = body.toString("utf8").match(/(?:^|\n)\d+ path=([^\n]*)\n/);
      if (record) longName = record[1];
      continue;
    }
    if (type === "L") {
      longName = body.toString("utf8").replace(/\0.*$/s, "");
      continue;
    }
    if (type === "g") continue;
    const prefix = field(header, 345, 155);
    const name = longName ?? (prefix ? `${prefix}/${field(header, 0, 100)}` : field(header, 0, 100));
    longName = undefined;
    if (type !== "0" && type !== "7") continue;
    const inside = name.replace(/^[^/]+\//, "");
    files.set(inside, createHash("sha256").update(body).digest("hex"));
  }
  return files;
}

/**
 * Starts a run in `root` (already checked for links: outward-links.mjs).
 *
 * First the whole cleanup is decided: the previous run's manifest must be one
 * this drive wrote for this root (its real location). Each file it records
 * must be absent or unchanged (size and digest). Each folder it records must
 * be absent or still that folder (its file id). Nothing it records as left
 * may still be there. And no file may sit at one of this run's output names
 * unless the manifest recorded it. Anything else is ambiguous, and the run
 * refuses before deleting anything. Only then are the recorded files removed,
 * one by one, and each recorded folder if it is then empty: anything else in
 * it stays.
 *
 * Then the run creates, exclusively, the outputs OpenCode's processes append
 * to (APPENDED), so that they append to files the run made. Every other output
 * is created when the run first writes it (writeOutput, appendOutput,
 * writeOwned). project/permission-executed.txt is the exception: a shell
 * command the model runs creates it, and decline-audit.mjs reads its absence,
 * so the run neither creates nor records it, and a later run in the same root
 * refuses it as an unrecorded output.
 *
 * When this process exits, the run records only what it can show it created:
 * - each file it created, while it is still that file (its file id), with
 *   size and digest; one replaced since is recorded as left;
 * - each folder it claimed (ownFolder), while it is still that folder, and
 *   only if it holds exactly what its writer reported (establish): the files,
 *   with size and digest, and the folders in it. Otherwise the folder is
 *   recorded as left, with why, and nothing in it is recorded.
 * Returns ownFolder and establish.
 */
export function startRun(root) {
  const realRoot = realpathSync.native(root);
  const plan = planCleanup(root, realRoot);
  for (const file of outputFiles()) {
    const name = file.replaceAll("\\", "/");
    if (existsSync(join(root, file)) && !plan.recorded.has(name)) {
      plan.problems.push(`${name} is there, and no earlier run of this drive recorded creating it`);
    }
  }
  if (plan.problems.length > 0) {
    throw new Error(
      `Refusing to reuse the case root ${root}: ${plan.problems.join("; ")}. Nothing was deleted: use a fresh case root.`,
    );
  }
  for (const file of plan.files) rmSync(file);
  for (const folder of plan.folders.sort((left, right) => right.length - left.length)) {
    try {
      rmdirSync(folder);
    } catch {
      // Not empty: something not recorded is in it, and stays.
    }
  }
  rmSync(join(root, MANIFEST), { force: true });
  const runId = randomUUID();
  active = { root: resolve(root), created: new Map(), folders: new Map() };
  const { created, folders: claimed } = active;
  mkdirSync(join(root, CAPTURE_DIR), { recursive: true });
  for (const name of APPENDED) appendOutput(root, name, "");
  process.on("exit", () => {
    const files = new Set();
    const folders = [];
    const left = [];
    const identity = (path) => (existsSync(path) ? lstatSync(path, { bigint: true }) : undefined);
    for (const [name, id] of created) {
      // Still the file the run created: not removed, not replaced by another.
      const stat = identity(join(root, name));
      if (stat === undefined) continue;
      if (stat.isFile() && stat.ino === id) files.add(name);
      else left.push({ path: name, reason: "another file has taken its name since this run created it" });
    }
    for (const [entry, { ino, expected, writer }] of claimed) {
      const stat = identity(join(root, entry));
      if (stat === undefined) continue;
      const leave = (reason) => left.push({ path: entry, reason });
      if (!stat.isDirectory() || stat.ino !== ino) {
        leave("another has taken its name since this run created it");
        continue;
      }
      if (expected === undefined) {
        leave("the run ended before it established what was written in it");
        continue;
      }
      const found = contents(root, entry);
      const extra = [...found.keys()].filter((file) => !expected.has(file));
      const missing = [...expected.keys()].filter((file) => !found.has(file));
      const changed = [...expected].filter(
        ([file, sha256]) => sha256 !== null && found.has(file) && found.get(file) !== sha256,
      );
      if (extra.length > 0 || missing.length > 0 || changed.length > 0) {
        const say = (label, list) => (list.length > 0 ? [`${label} ${list.slice(0, 3).join(", ")}`] : []);
        leave(
          [
            `it does not hold exactly what ${writer} reported`,
            ...say("it also holds", extra),
            ...say("it lacks", missing),
            ...say("these differ", changed.map(([file]) => file)),
          ].join("; "),
        );
        continue;
      }
      const inner = walk(root, entry);
      for (const file of inner.files) files.add(file);
      for (const folder of inner.folders) {
        folders.push({ path: folder, ino: String(lstatSync(join(root, folder), { bigint: true }).ino) });
      }
    }
    const manifest = {
      version: VERSION,
      runId,
      root: realRoot,
      files: [...files].map((name) => ({ path: name, size: statSync(join(root, name)).size, sha256: digest(join(root, name)) })),
      folders,
      left,
    };
    writeFileSync(join(root, MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`);
  });
  return {
    /**
     * Claims `entry`, a folder the run is about to fill: creates it
     * exclusively (refused if something is there) and records its file id.
     */
    ownFolder(entry) {
      if (!claimable(entry) || entry.includes("/") || entry === ".npmrc") {
        throw new Error(`${entry} is not a folder this drive creates (run-files.mjs)`);
      }
      const path = join(root, entry);
      try {
        mkdirSync(path);
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
        throw new Error(
          `Refusing to create ${entry} in ${root}: something is already there that no run of this drive recorded creating. ` +
            "Use a fresh case root.",
        );
      }
      claimed.set(entry, { ino: lstatSync(path, { bigint: true }).ino, expected: undefined, writer: undefined });
      return path;
    },
    /**
     * Records what `writer` reported putting in claimed folder `entry`: a map
     * of each file, relative to the folder, to its digest, or to null for a
     * file whose bytes are the writer's own to choose (accepted by name).
     */
    establish(entry, expected, writer) {
      const folder = claimed.get(entry);
      if (folder === undefined) throw new Error(`${entry} is not a folder this run claimed (run-files.mjs)`);
      folder.expected = expected;
      folder.writer = writer;
    },
    /** What is in claimed folder `entry` now, with digests: for a folder the drive filled itself. */
    listing: (entry) => contents(root, entry),
  };
}
