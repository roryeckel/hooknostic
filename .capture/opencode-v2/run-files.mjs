// What a run of OpenCode v2's drive (drive.mjs) owns in its case root: only
// what a run of this drive created. A run creates each output exclusively, at
// the moment it first writes it (outputPath) or, for what OpenCode's processes
// append to, when the run starts; and records in a manifest in the root
// (MANIFEST) only those files, while they are still the files it created. The next run removes exactly
// what that manifest names, and only names this drive can create (claimable).
// Then it refuses, rather than deletes or appends to, any file left at one of
// its own output names (outputFiles), which no run of this drive created.
// Everything else in the root, such as what a caller placed there
// (configuration such as .npmrc, an archive, notes), is left alone.
// scripts/opencode-v2-containment.test.mjs pins the literal names against the
// drive's code, and covers the computed ones by behaviour.
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join, normalize, resolve } from "node:path";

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
    manifest.version === 1 &&
    typeof manifest.runId === "string" &&
    typeof manifest.root === "string" &&
    Array.isArray(manifest.files) &&
    Array.isArray(manifest.folders);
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
    const name = relativeEntry(folder);
    if (name === undefined || !claimable(name)) {
      plan.problems.push(`${MANIFEST} records the folder ${JSON.stringify(folder)}, which this drive does not create`);
      continue;
    }
    plan.folders.push(join(root, name));
  }
  return plan;
}

/** The outputs OpenCode's processes append to, which the run creates when it starts. */
const APPENDED = [...Object.values(SINKS), ...TEE_RECORDS.map((file) => `${CAPTURE_DIR}/${file}`)];

/** The run this process started (startRun): its root, and each output it created, by file id. */
let active;

/**
 * The path of output `name` in `root`, for writing. In the root of this
 * process's run, the first ask creates the file exclusively, and records it
 * as the run's, by file id; something already there is refused, being no
 * creation of this run's. Later asks return the same path. In any other root
 * (a mode driven alone, by a test), only the path.
 */
export function outputPath(root, name) {
  const key = name.replaceAll("\\", "/");
  const path = join(root, key);
  if (active === undefined || resolve(root) !== active.root || active.created.has(key)) return path;
  if (!outputFiles().some((file) => file.replaceAll("\\", "/") === key)) {
    throw new Error(`${key} is not an output of this drive (run-files.mjs)`);
  }
  try {
    writeFileSync(path, "", { flag: "wx" });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    throw new Error(
      `Refusing to write ${key} in ${root}: something is already there that this run did not create. Use a fresh case root.`,
    );
  }
  active.created.set(key, lstatSync(path, { bigint: true }).ino);
  return path;
}

/**
 * Starts a run in `root` (already checked for links: outward-links.mjs).
 *
 * First the whole cleanup is decided: the previous run's manifest must be one
 * this drive wrote for this root (its real location), and each file it records
 * must be absent or unchanged (size and digest), and no file may sit at one of
 * this run's output names unless the manifest recorded it. Anything else is
 * ambiguous, and the run refuses before deleting anything. Only then are the
 * recorded files removed, one by one, and each recorded folder if it is then
 * empty: anything else in it stays.
 *
 * Then the run creates, exclusively, the outputs OpenCode's processes append
 * to (the sinks and the tee's record: APPENDED), so that they append to files
 * the run made. Every other output is created exclusively when the run first
 * writes it (outputPath). project/permission-executed.txt is the exception:
 * a shell command the model runs creates it, and decline-audit.mjs reads its
 * absence, so the run neither creates nor records it, and a later run in the
 * same root refuses it as an unrecorded output.
 *
 * When this process exits, the run records only what it created: each output
 * it created, while it is still that file (the same file id), and every file
 * under what it claimed (own), with size and digest; the folders it claimed;
 * the root's real location; and a run id. Returns `own(entry)`, which claims
 * a name the run is about to create: its path in the root, refused if
 * something is already there.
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
  const claimed = new Set();
  const runId = randomUUID();
  const created = new Map();
  active = { root: resolve(root), created };
  mkdirSync(join(root, CAPTURE_DIR), { recursive: true });
  for (const name of APPENDED) outputPath(root, name);
  process.on("exit", () => {
    const files = new Set();
    const folders = new Set();
    for (const [name, id] of created) {
      // Still the file the run created: not removed, not replaced by another.
      const stat = existsSync(join(root, name)) ? lstatSync(join(root, name), { bigint: true }) : undefined;
      if (stat?.isFile() && stat.ino === id) files.add(name);
    }
    for (const entry of claimed) {
      if (!existsSync(join(root, entry))) continue;
      if (lstatSync(join(root, entry)).isDirectory()) {
        const inner = walk(root, entry);
        for (const file of inner.files) files.add(file);
        for (const folder of inner.folders) folders.add(folder);
      } else files.add(entry);
    }
    const manifest = {
      version: 1,
      runId,
      root: realRoot,
      files: [...files].map((name) => ({ path: name, size: statSync(join(root, name)).size, sha256: digest(join(root, name)) })),
      folders: [...folders],
    };
    writeFileSync(join(root, MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`);
  });
  return {
    own(entry) {
      if (!claimable(entry)) throw new Error(`${entry} is not a name this drive creates (run-files.mjs)`);
      if (existsSync(join(root, entry))) {
        throw new Error(
          `Refusing to create ${entry} in ${root}: something is already there that no run of this drive recorded creating. ` +
            "Use a fresh case root.",
        );
      }
      claimed.add(entry);
      return join(root, entry);
    },
  };
}
