#!/usr/bin/env node
// Compile the scratch folders drive.mjs leaves (hkn-codex-model-request-<scenario>-XXXXXX)
// into observations.json: for each run the build, the hooks it configured and
// what each was told to answer, the provider and compaction settings, every
// hook payload the tee recorded, and the shape of Codex's own session record.
//
//   node .capture/codex-model-request/compile.mjs [--replace] [<scratch folder>...]
//
// Without folders it reads every such folder in the OS temp folder. The
// committed file is the only record left of the runs it holds, so without
// --replace a compile that finds no folder, or would drop a run the file holds
// (by scenario, build and start time), writes nothing. It only
// reads: answers.json, tee.jsonl, project/.codex/hooks.json,
// codex-home/config.toml, the session rollout and the tool's marker file;
// never a SQLite database, whose -shm file an open can write.
//
// Redaction: no path is kept (a payload's cwd becomes <project>, its
// transcript_path <rollout>); each run's session, turn and request ids become
// <session-n>, <turn-n> and <request-n>, numbered in order of appearance within
// that run, so equal ids stay equal; the rollout keeps only its record types,
// never a message's text. The file is refused if a UUID, a home folder or the
// running account's name survives.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const FOLDER = /^hkn-codex-model-request-(.+)-[A-Za-z0-9]{6}$/;

const OUT = join(HERE, "observations.json");
const REPLACE = process.argv.includes("--replace");
const named = process.argv.slice(2).filter((arg) => arg !== "--replace");
const folders =
  named.length > 0
    ? named.map((path) => resolve(path))
    : readdirSync(tmpdir())
        .filter((name) => FOLDER.test(name))
        .map((name) => join(tmpdir(), name));
if (folders.length === 0) throw new Error("no hkn-codex-model-request-* folder to compile; nothing written");

function readJsonLines(path) {
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line));
}

/** Every file under `dir`, recursively. */
function filesUnder(dir) {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
}

/** A placeholder per distinct id, numbered in order of appearance within one run. */
function placeholders(kind) {
  const seen = new Map();
  return (id) => {
    if (id === null || id === undefined) return id;
    if (!seen.has(id)) seen.set(id, `<${kind}-${seen.size + 1}>`);
    return seen.get(id);
  };
}

/** The settings a scenario adds to config.toml, as `key = value` lines outside the paths. */
function settings(path) {
  const keys = ["model_auto_compact_token_limit", "model_context_window", "request_max_retries", "stream_max_retries"];
  const found = {};
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    const match = /^\s*([a-z_]+)\s*=\s*(\d+)\s*$/.exec(line);
    if (match !== null && keys.includes(match[1])) found[match[1]] = Number(match[2]);
  }
  return found;
}

/** The handlers hooks.json configured: event, the tee's label, and every key but the command. */
function handlers(path) {
  const { hooks } = JSON.parse(readFileSync(path, "utf8"));
  return Object.entries(hooks).flatMap(([event, groups]) =>
    groups.flatMap((group) =>
      group.hooks.map(({ command, ...rest }) => ({
        event,
        label: command.split(" ").at(-1),
        ...(group.matcher === undefined ? {} : { matcher: group.matcher }),
        ...rest,
      })),
    ),
  );
}

/** The payload fields kept, in a fixed order; ids and paths through placeholders. */
const KEPT = [
  "hook_event_name",
  "kind",
  "request_id",
  "attempt_number",
  "session_id",
  "thread_id",
  "turn_id",
  "model",
  "trigger",
  "status",
  "error",
  "token_usage",
  "response_id",
  "tool_name",
  "stop_hook_active",
];

function compileRun(folder) {
  const scenario = FOLDER.exec(basename(folder))?.[1];
  if (scenario === undefined) throw new Error(`${folder} is not a drive.mjs scratch folder`);
  const sessions = join(folder, "codex-home", "sessions");
  const rollouts = existsSync(sessions) ? filesUnder(sessions).filter((file) => /rollout-.*\.jsonl$/.test(file)) : [];
  if (rollouts.length !== 1) throw new Error(`${folder}: ${rollouts.length} rollouts, expected one`);
  const rolloutText = readFileSync(rollouts[0], "utf8");
  const rollout = readJsonLines(rollouts[0]);
  const meta = rollout.find((record) => record.type === "session_meta")?.payload ?? {};

  const session = placeholders("session");
  const turn = placeholders("turn");
  const request = placeholders("request");
  const ids = { session_id: session, thread_id: session, turn_id: turn, request_id: request };
  const tee = existsSync(join(folder, "tee.jsonl")) ? readJsonLines(join(folder, "tee.jsonl")) : [];
  const fired = tee.map(({ label, received }) => {
    const fields = {};
    for (const key of KEPT) {
      if (!Object.hasOwn(received, key)) continue;
      const value = received[key];
      fields[key] = ids[key] !== undefined ? ids[key](value) : value;
    }
    return { label, keys: Object.keys(received).join(", "), fields };
  });

  const records = rollout.map((record) => {
    const payload = record.payload ?? {};
    if (record.type === "event_msg") {
      const item = payload.item?.type;
      return `event_msg:${payload.type}${item === undefined ? "" : `/${item}`}`;
    }
    if (record.type === "response_item") {
      return `response_item:${payload.type}${payload.role === undefined ? "" : `/${payload.role}`}`;
    }
    return record.type;
  });
  const aborted = rollout.find((record) => record.type === "event_msg" && record.payload?.type === "turn_aborted");
  const marker = join(folder, "project", "hooknostic-tool.txt");
  return {
    scenario,
    codex: meta.cli_version ?? null,
    started: meta.timestamp ?? null,
    handlers: handlers(join(folder, "project", ".codex", "hooks.json")),
    answers: JSON.parse(readFileSync(join(folder, "answers.json"), "utf8")),
    settings: settings(join(folder, "codex-home", "config.toml")),
    fired,
    toolMarker: existsSync(marker) ? readFileSync(marker, "utf8") : null,
    rollout: {
      // The record types in order; a message's text is never kept.
      records: records.join(" > "),
      compacted: records.filter((record) => record === "compacted").length,
      turnAborted: aborted === undefined ? null : (aborted.payload.reason ?? "unstated"),
      taskComplete: records.includes("event_msg:task_complete"),
      // Each nonced string a hook answered with (HKN-<nonce>-<name>), wherever it appears.
      markers: [...new Set(rolloutText.match(/HKN-[0-9a-f]{8}-[\w-]+/g) ?? [])],
    },
  };
}

const version = (run) => (run.codex ?? "0").split(".").map(Number);
const runs = folders.map(compileRun).sort((a, b) => {
  if (a.scenario !== b.scenario) return a.scenario.localeCompare(b.scenario);
  const [x, y] = [version(a), version(b)];
  for (let index = 0; index < 3; index += 1) if (x[index] !== y[index]) return x[index] - y[index];
  return String(a.started).localeCompare(String(b.started));
});

if (!REPLACE && existsSync(OUT)) {
  const identity = (run) => `${run.scenario} ${run.codex} ${run.started}`;
  const now = new Set(runs.map(identity));
  const dropped = JSON.parse(readFileSync(OUT, "utf8"))
    .map(identity)
    .filter((run) => !now.has(run));
  if (dropped.length > 0) throw new Error(`this compile would drop ${dropped.join(", ")}; pass --replace to mean it`);
}

const text = `${JSON.stringify(runs, null, 2)}\n`;
const account = userInfo().username;
const survivors = [
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(text) ? "a UUID" : "",
  /[\\/](?:Users|home)[\\/]/i.test(text) ? "a home folder" : "",
  account.length > 2 && text.toLowerCase().includes(account.toLowerCase()) ? "the account's name" : "",
].filter(Boolean);
if (survivors.length > 0) throw new Error(`${survivors.join(", ")} survived redaction; nothing written`);
writeFileSync(OUT, text);
console.log(`observations: ${runs.length} runs`);
