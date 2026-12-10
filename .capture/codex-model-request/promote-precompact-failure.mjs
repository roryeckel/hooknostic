#!/usr/bin/env node
// Reviewed precompact-* captures -> .capture/hook-on-failure/observations.json,
// beside the onFailure records they extend.
//
//   node .capture/codex-model-request/promote-precompact-failure.mjs --from <drive --out dir> \
//     [--into <observations.json>] [--test-pause-after-read-ms <0..10000>] <version>...
//
// Reads <from>/<version>/precompact-*/summary.json, and Codex's status lines
// from the same folder's stdout.txt and stderr.txt. Each becomes one record in
// that file's shape, with the compaction fields this probe adds. Scratch paths
// become `<scratch>`, and any home folder's account segment `user`. A record
// that still holds the account name this process runs as is refused.
//
// The write cannot drop a record: the new file is the old one's records, each
// unchanged and in order, then the new ones. A record already present with the
// same harness, version and case is kept as it is if identical, and refused if
// not. The file is written beside itself and renamed over the old one, then
// read back and checked. The read, the merge and the replace all happen under
// the folder's lock, so two promoters at once cannot lose each other's records.
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

import { withLock } from "../../scripts/dist-output.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

const argv = process.argv.slice(2);
/** Removes `--name <value>` from argv, returning the value. */
function take(name) {
  const at = argv.indexOf(name);
  if (at === -1) return undefined;
  const value = argv[at + 1];
  if (value === undefined || value.startsWith("--")) throw new Error(`${name} needs a value`);
  argv.splice(at, 2);
  return value;
}
const fromOption = take("--from");
if (fromOption === undefined) throw new Error("usage: --from <dir> [--into <observations.json>] <version>...");
const FROM = resolve(fromOption);
// --into names another file of the same shape, for a test; the record is the default.
const TARGET = resolve(take("--into") ?? join(HERE, "../hook-on-failure/observations.json"));
// Test-only: hold the promotion between reading the file and replacing it, so a
// test can run two at once and see whether the second waits for the first.
// Only this flag sets it, never the environment, and it is bounded.
const TEST_PAUSE = take("--test-pause-after-read-ms");

/** The longest test pause accepted, in milliseconds. */
const MAX_TEST_PAUSE_MS = 10_000;

/** `value` (a flag's text, or undefined) as a pause in milliseconds: 0 without it. */
function pauseAfterRead(value) {
  if (value === undefined) return 0;
  const ms = Number(value);
  if (value.trim() === "" || !Number.isFinite(ms) || ms < 0 || ms > MAX_TEST_PAUSE_MS) {
    throw new Error(
      `--test-pause-after-read-ms must be a number of milliseconds from 0 to ${MAX_TEST_PAUSE_MS}, not ${JSON.stringify(value)}`,
    );
  }
  return ms;
}
const PAUSE_MS = pauseAfterRead(TEST_PAUSE);
const versions = argv;
if (versions.length === 0) throw new Error("name at least one version");

/** Every spelling of `path` a string may hold: raw, JSON-escaped, doubly escaped, forward slashes. */
const spellings = (path) => {
  const once = path.replaceAll("\\", "\\\\");
  return [once.replaceAll("\\", "\\\\"), once, path, path.replaceAll("\\", "/")];
};
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function redact(text, scratch) {
  let out = text;
  for (const form of spellings(scratch)) out = out.split(form).join("<scratch>");
  // Any home folder's account segment, however its separators are escaped.
  return out
    .replace(/([A-Za-z]:(?:\\+|\/)Users(?:\\+|\/))[^\\/:*?"<>|\r\n]+?(?=\\|\/)/g, "$1user")
    .replace(/(\/(?:home|Users)\/)[^/\s"]+(?=\/)/g, "$1user");
}

function record(version, scenario, summary, output) {
  const [, mode, onFailure] = /^precompact-(\w+)-(\w+)$/.exec(scenario);
  const messages = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^hook: |^turn interrupted$|^context compacted$/.test(line));
  const entry = {
    harness: "codex",
    version,
    case: scenario,
    hooks: { PreCompact: [`${mode}:${onFailure}`] },
    exit: summary.exit,
    preCompactRuns: summary.preCompactRuns,
    compactionRequests: summary.compactionRequests,
    postCompactRuns: summary.postCompactRuns,
    requestsAfterPreCompact: summary.requestsAfterPreCompact,
    stopRuns: summary.stopRuns,
    // Codex's own status lines: which hooks ran and how they ended, and what
    // became of the compaction and the turn.
    messages,
  };
  const text = redact(JSON.stringify(entry), summary.scratch);
  const account = userInfo().username;
  if (account.length > 0 && new RegExp(escapeRegExp(account), "i").test(text)) {
    throw new Error(`${version} ${scenario}: the account name survived redaction`);
  }
  return JSON.parse(text);
}

const additions = [];
for (const version of versions) {
  const dir = join(FROM, version);
  const scenarios = readdirSync(dir).filter((name) => name.startsWith("precompact-"));
  if (scenarios.length === 0) throw new Error(`no precompact-* captures in ${dir}`);
  for (const scenario of scenarios.sort()) {
    const summaryPath = join(dir, scenario, "summary.json");
    if (!existsSync(summaryPath)) throw new Error(`${summaryPath} is missing`);
    const output = ["stdout.txt", "stderr.txt"]
      .map((name) => join(dir, scenario, name))
      .filter((path) => existsSync(path))
      .map((path) => readFileSync(path, "utf8"))
      .join("\n");
    additions.push(record(version, scenario, JSON.parse(readFileSync(summaryPath, "utf8")), output));
  }
}


// The whole read-merge-replace runs under the folder's lock
// (scripts/dist-output.mjs withLock, `<folder>/.dist.lock`): a second promoter
// waits for a live holder, and reclaims the lock from one that has exited. The
// rename alone is atomic, but two promoters that both read before either
// replaced would each write the file without the other's records.
const summary = withLock(dirname(TARGET), () => {
  const existing = JSON.parse(readFileSync(TARGET, "utf8"));
  if (!Array.isArray(existing)) throw new Error(`${TARGET} is not an array`);
  if (PAUSE_MS > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, PAUSE_MS);
  const same = (a, b) => a.harness === b.harness && a.version === b.version && a.case === b.case;
  const added = [];
  for (const entry of additions) {
    const present = existing.find((candidate) => same(candidate, entry));
    if (present === undefined) added.push(entry);
    else if (!isDeepStrictEqual(present, entry)) {
      throw new Error(`${entry.version} ${entry.case} is already recorded, differently; not replacing it`);
    }
  }
  const next = [...existing, ...added];
  const staged = `${TARGET}.${process.pid}.tmp`;
  writeFileSync(staged, JSON.stringify(next, null, 2) + "\n", "utf8");
  renameSync(staged, TARGET);
  const written = JSON.parse(readFileSync(TARGET, "utf8"));
  if (written.length !== next.length || !existing.every((entry, index) => isDeepStrictEqual(written[index], entry))) {
    throw new Error(`${TARGET} does not hold every earlier record after the write`);
  }
  return `${existing.length} kept, ${added.length} added, ${additions.length - added.length} already present`;
});
console.log(`${TARGET}: ${summary}`);
