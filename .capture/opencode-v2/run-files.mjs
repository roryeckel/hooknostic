// What a run of OpenCode v2's drive (drive.mjs) owns in its case root: only
// what a run of this drive created. A run records each file and folder it
// created in a manifest in the root (MANIFEST). The next run removes exactly
// what that manifest names, and only names this drive can create (claimable).
// Then it refuses, rather than deletes or appends to, any file left at one of
// its own output names (outputFiles), which no run of this drive created.
// Everything else in the root, such as what a caller placed there
// (configuration such as .npmrc, an archive, notes), is left alone.
// scripts/opencode-v2-containment.test.mjs pins the literal names against the
// drive's code, and covers the computed ones by behaviour.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join, normalize } from "node:path";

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

/** Whether `entry` (relative to the root) names something this drive can create. */
export function claimable(entry) {
  if (typeof entry !== "string" || entry === "" || isAbsolute(entry)) return false;
  const name = normalize(entry);
  if (name.split(/[\\/]/).includes("..")) return false;
  return (
    outputFiles().map(normalize).includes(name) || CREATED_WHEN_NEEDED.includes(name) || PACKED.test(name)
  );
}

/**
 * Starts a run in `root` (already checked for links: outward-links.mjs).
 * Removes what the previous run's manifest names, where claimable; refuses if
 * a file is left at an output name; and records, when this process exits,
 * every output and claimed entry present, as this run's manifest. Returns
 * `own(entry)`, which claims a name the run is about to create: its path in the
 * root, refused if something is already there.
 */
export function startRun(root) {
  let previous = [];
  try {
    previous = JSON.parse(readFileSync(join(root, MANIFEST), "utf8"));
  } catch {
    previous = [];
  }
  for (const entry of Array.isArray(previous) ? previous : []) {
    if (claimable(entry)) rmSync(join(root, entry), { recursive: true, force: true });
  }
  rmSync(join(root, MANIFEST), { force: true });
  for (const file of outputFiles()) {
    if (existsSync(join(root, file))) {
      throw new Error(
        `Refusing to run in ${root}: ${file} is there, and no earlier run of this drive recorded creating it (${MANIFEST}). ` +
          "Remove it, or use a fresh case root.",
      );
    }
  }
  const claimed = new Set();
  process.on("exit", () => {
    const present = [...outputFiles(), ...claimed].filter((entry) => existsSync(join(root, entry)));
    writeFileSync(join(root, MANIFEST), `${JSON.stringify(present, null, 2)}\n`);
  });
  return {
    own(entry) {
      if (!claimable(entry)) throw new Error(`${entry} is not a name this drive creates (run-files.mjs)`);
      if (existsSync(join(root, entry))) {
        throw new Error(
          `Refusing to create ${entry} in ${root}: something is already there that no run of this drive recorded creating.`,
        );
      }
      claimed.add(entry);
      return join(root, entry);
    },
  };
}
