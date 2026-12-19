#!/usr/bin/env node
// Writes evidence.json, the committed and redacted record of drive.mjs runs, from
// the git-ignored captured/<version>/<variant>/ directories.
//
//   node .capture/codex-stop-notice/evidence.mjs [--account <name> ...] <version>...
//
// Kept: each surface's exit code, which hooks fired, Codex's own hook status
// lines, whether the nonce was on screen or in the raw terminal stream, which
// events' nonces any model request carried, and the TUI line that showed the
// notice. Dropped: everything else in the captures, which holds paths and the
// TUI's surrounding text.
//
// Redaction does not depend on the machine running this. The account names come
// from the captures themselves, plus any --account given: every home-path
// segment a separator closes (X:\Users\<name>\, X:/Users/<name>/, /home/<name>/,
// /Users/<name>/, with any number of escaping backslashes), so a name may hold
// spaces, dots or apostrophes. Each is rewritten to `user` wherever it is such a
// path segment, or the project slug a harness derives from a path
// (X--Users-<name>-..., every character but letters and digits made `-`). Any
// other home segment a separator closes is rewritten too. Text elsewhere that
// contains the same letters is left alone. Every string in the output goes
// through it.
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const explicitAccounts = argv.flatMap((arg, index) => (argv[index - 1] === "--account" ? [arg] : []));
const versions = argv.filter((arg, index) => arg !== "--account" && argv[index - 1] !== "--account");
if (versions.length === 0) throw new Error("usage: evidence.mjs [--account <name> ...] <version>...");

/** A path separator as the captures spell it: a slash, or one or more (escaping) backslashes. */
const SEP = String.raw`(?:\\+|/)`;
/** A home directory's parent, up to and including the separator before the account. */
const HOME = String.raw`(?:[A-Za-z]:${SEP}Users${SEP}|${SEP}home${SEP}|${SEP}Users${SEP})`;
/** Characters an account folder cannot hold, and line ends. */
const NAME_CHAR = String.raw`[^\\/:*?"<>|\r\n]`;
const CLOSED_HOME = new RegExp(String.raw`(${HOME})(${NAME_CHAR}+?)(?=${SEP})`, "g");
const KEEP = new Set(["user", "public", "default", "default user", "all users", "shared"]);
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const slugOf = (name) => name.replace(/[^A-Za-z0-9]/g, "-");

const files = (dir) =>
  readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    return statSync(path).isDirectory() ? files(path) : [path];
  });

/** The account names in the captures' home paths, and any given explicitly, longest first. */
function accountsOf(texts) {
  const found = new Set(explicitAccounts);
  for (const text of texts) {
    for (const match of text.matchAll(CLOSED_HOME)) {
      if (!KEEP.has(match[2].toLowerCase())) found.add(match[2]);
    }
  }
  return [...found].sort((a, b) => b.length - a.length);
}

function redactorFor(accounts) {
  const KNOWN =
    accounts.length > 0
      ? new RegExp(String.raw`(${HOME})(?:${accounts.map(escapeRegExp).join("|")})(?![A-Za-z0-9])`, "g")
      : null;
  const SLUG =
    accounts.length > 0
      ? new RegExp(String.raw`([A-Za-z])--Users-(?:${accounts.map((name) => escapeRegExp(slugOf(name))).join("|")})(?=-|$)`, "g")
      : null;
  const redact = (text) => {
    let out = text;
    if (KNOWN) out = out.replace(KNOWN, "$1user");
    out = out.replace(CLOSED_HOME, (whole, home, name) => (KEEP.has(name.toLowerCase()) ? whole : `${home}user`));
    return SLUG ? out.replace(SLUG, "$1--Users-user") : out;
  };
  const deep = (value) => {
    if (typeof value === "string") return redact(value);
    if (Array.isArray(value)) return value.map(deep);
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, member]) => [key, deep(member)]));
    return value;
  };
  return deep;
}

const read = (version, variant, name) => readFileSync(join(here, "captured", version, variant, name), "utf8");
const hookStatus = (text) => [...new Set(text.match(/hook: (?:Stop|SubagentStop) \w+/g) ?? [])];
const noticeLines = (text) =>
  text
    .split(/\r?\n/)
    .filter((line) => line.includes("HKN-NOTICE"))
    .map((line) => line.trim());

const builds = {};
for (const version of versions) {
  builds[version] = {};
  for (const variant of ["notify", "invalid"]) {
    const summary = JSON.parse(read(version, variant, "summary.json"));
    const exec = Object.fromEntries(
      summary.exec.runs.map((run) => [
        run.label,
        {
          exit: run.exit,
          fired: run.fired,
          hookStatus: hookStatus(read(version, variant, `exec-${run.label}.stderr.txt`) + read(version, variant, `exec-${run.label}.stdout.txt`)),
          noticeShown: run.notice.stdout.length > 0 || run.notice.stderr.length > 0,
        },
      ]),
    );
    const subagent = summary.subagent.runs.map((run) => ({
      exit: run.exit,
      fired: run.fired,
      noticeShown: run.notice.stdout.length > 0 || run.notice.stderr.length > 0,
    }))[0];
    const tui = (surface, prefix) => {
      const run = summary[surface].runs[0];
      return {
        snapshots: run.snapshots.map((snapshot) => ({
          step: snapshot.step,
          fired: snapshot.fired,
          noticeOnScreen: snapshot.noticeOnScreen,
          noticeInRaw: snapshot.noticeInRaw,
          noticeInRequests: snapshot.requests,
        })),
        noticeLines: noticeLines(read(version, variant, `${prefix}-after-second-turn.viewport.txt`)),
      };
    };
    builds[version][variant] = {
      nonce: summary.nonce,
      exec,
      subagent,
      tui: tui("tui", "tui"),
      tuiSubagent: tui("tuiSubagent", "tui-subagent"),
    };
  }
}

const capturedTexts = versions.flatMap((version) =>
  files(join(here, "captured", version)).map((path) => readFileSync(path, "utf8")),
);
const redact = redactorFor(accountsOf(capturedTexts));
const evidence = {
  generatedBy: ".capture/codex-stop-notice/evidence.mjs from drive.mjs --surface all (variants notify and invalid)",
  redaction:
    "home-path account segments and path slugs are rewritten to user, by path structure (check-redaction.mjs); nonces are kept",
  builds: redact(builds),
};
writeFileSync(join(here, "evidence.json"), `${JSON.stringify(evidence, null, 2)}\n`);
console.log(`wrote evidence.json for ${versions.join(", ")}`);
