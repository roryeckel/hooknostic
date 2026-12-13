// Copilot's account check, and the Copilot playback lane's opt-in scratch
// retention (HOOKNOSTIC_PLAYBACK_KEEP_SCRATCH).
//
// On Windows, Copilot can sign in through a GitHub login stored outside every
// home a launch gives it (.capture/copilot/README.md, "Account isolation"):
// its process log then says "Signed in to <host> as <account>" and records a
// managed-settings fetch for the account. A run made where that can happen is
// not one the owner allows, so a kept run, and every session the stop-prevent
// probe drives, is checked here and refused when a log shows it, or when no
// process log was kept to show it either way.
//
// This module reads and copies files; it starts nothing.
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/** The switch: a destination folder that must not exist yet. Unset or empty, retention is off. */
export const KEEP_SCRATCH_SETTING = "HOOKNOSTIC_PLAYBACK_KEEP_SCRATCH";

/**
 * Lines in a Copilot process log that show an account was used. The line a
 * clean run writes instead, "server policy fetch skipped: no authenticated
 * GitHub host available", matches none of them.
 */
export const ACCOUNT_PATTERNS = Object.freeze([
  /Signed in to /,
  /self-fetch (?:starting|complete) for https?:\/\/[^\s/]+\/[^\s:]+/,
  /server policy: .* from https?:\/\//,
  /no fresh cached server policy for https?:\/\//,
]);

const PROCESS_LOG = /^process-.*\.log$/;

/** Every file under `root`, relative to it, with forward slashes; none when it does not exist. */
function filesUnder(root) {
  if (!existsSync(root)) return [];
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(root, join(entry.parentPath, entry.name)).split(sep).join("/"));
}

/**
 * What `root` holds of Copilot's process logs: each `logs/process-*.log`, each
 * line in them matching {@link ACCOUNT_PATTERNS}, and each Copilot home (a
 * folder holding `session-state`) that kept a session but no process log.
 *
 * @param {string} root
 */
export function copilotLogFindings(root) {
  const files = filesUnder(root);
  const logs = files.filter((file) => PROCESS_LOG.test(basename(file)) && basename(dirname(file)) === "logs");
  const hits = logs.flatMap((file) =>
    readFileSync(join(root, file), "utf8")
      .split(/\r?\n/)
      .filter((line) => ACCOUNT_PATTERNS.some((pattern) => pattern.test(line)))
      .map((line) => ({ file, line: line.slice(0, 300) })),
  );
  const homes = [
    ...new Set(
      files
        .filter((file) => file.split("/").includes("session-state"))
        .map((file) => file.split("/").slice(0, file.split("/").indexOf("session-state")).join("/")),
    ),
  ];
  const homesWithoutLogs = homes.filter(
    (home) => !logs.some((log) => log === `${home ? `${home}/` : ""}logs/${basename(log)}`),
  );
  return { logs, hits, homesWithoutLogs };
}

/**
 * Throws unless `root` kept at least one Copilot process log, every Copilot
 * home that kept a session kept its process log, and no log line shows an
 * account. `what` names the run in the message.
 *
 * @param {string} root
 * @param {string} what
 */
export function assertNoCopilotAccount(root, what) {
  const { logs, hits, homesWithoutLogs } = copilotLogFindings(root);
  if (logs.length === 0)
    throw new Error(`${what}: no Copilot process log in ${root}, so the account check cannot be made`);
  if (homesWithoutLogs.length > 0)
    throw new Error(`${what}: Copilot home(s) kept a session but no process log: ${homesWithoutLogs.join(", ")}`);
  if (hits.length > 0)
    throw new Error(
      `${what}: Copilot used an account (stop; run only as a user with no stored login):\n` +
        hits.map((hit) => `  ${hit.file}: ${hit.line}`).join("\n"),
    );
  return { logs: logs.length };
}

/**
 * The retention destination `env` names, absolute; undefined when the switch
 * is off (unset or empty).
 *
 * @param {Record<string, string | undefined>} env
 */
export function keepScratchDestination(env) {
  const value = env[KEEP_SCRATCH_SETTING];
  return value === undefined || value.trim() === "" ? undefined : resolve(value);
}

/**
 * Refuses retention before a run starts: only the Copilot lane keeps its
 * scratch, and the destination must be new.
 *
 * @param {string} destination
 * @param {string | undefined} lane
 */
export function assertKeepable(destination, lane) {
  if (lane !== "copilot")
    throw new Error(`${KEEP_SCRATCH_SETTING} applies to the copilot playback lane only (this lane: ${lane ?? "none"})`);
  if (!isAbsolute(destination)) throw new Error(`${KEEP_SCRATCH_SETTING}: ${destination} is not absolute`);
  if (existsSync(destination))
    throw new Error(`${KEEP_SCRATCH_SETTING}: ${destination} already exists; name a fresh destination for each run`);
}

/**
 * The playback suite's retention, from its environment and selected lane:
 * undefined when the switch is off, so the suite behaves as before. On, it
 * refuses here, before any drive, a lane other than copilot or a destination
 * that exists; `keep(dirs)` runs before the suite removes its scratch folders.
 *
 * @param {Record<string, string | undefined>} env
 * @param {string | undefined} lane
 */
export function laneScratchRetention(env, lane) {
  const destination = keepScratchDestination(env);
  if (destination === undefined) return undefined;
  assertKeepable(destination, lane);
  return { destination, keep: (dirs) => keepCopilotScratch(dirs, destination) };
}

/**
 * Copilot's unpacked runtime (`<LOCALAPPDATA>/copilot/pkg`, about 200 MB per
 * launch on Windows): the same files as the scratch install, left out of a
 * kept copy. Everything else, logs and session state included, is copied.
 */
function isUnpackedRuntime(path) {
  const parts = path.split(/[\\/]/);
  return parts.some((part, index) => part === "pkg" && parts[index - 1] === "copilot");
}

/**
 * Copies each existing folder in `dirs` to `<destination>/<n>-<name>`, writes
 * `kept.json`, then checks the copy ({@link assertNoCopilotAccount}). Refuses
 * a destination that already exists before copying anything.
 *
 * @param {readonly string[]} dirs
 * @param {string} destination
 */
export function keepCopilotScratch(dirs, destination) {
  if (existsSync(destination))
    throw new Error(`${KEEP_SCRATCH_SETTING}: ${destination} already exists; name a fresh destination for each run`);
  mkdirSync(destination, { recursive: true });
  const kept = [];
  [...new Set(dirs)].forEach((dir, index) => {
    if (!existsSync(dir)) return;
    const target = join(destination, `${index}-${basename(dir)}`);
    cpSync(dir, target, { recursive: true, filter: (source) => !isUnpackedRuntime(source) });
    kept.push({ from: dir, to: target });
  });
  const findings = copilotLogFindings(destination);
  writeFileSync(
    join(destination, "kept.json"),
    `${JSON.stringify({ kept, processLogs: findings.logs, accountHits: findings.hits, homesWithoutLogs: findings.homesWithoutLogs }, null, 2)}\n`,
  );
  return { kept, ...assertNoCopilotAccount(destination, `kept playback scratch ${destination}`) };
}
