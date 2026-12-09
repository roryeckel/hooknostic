#!/usr/bin/env node
// Reduce captured/<harness>/<version>/summary.json to observations-<harness>-<version>.json:
// per case, the hooks that ran with their full payloads (paths kept, with the
// account name redacted to `user`, as in fixtures/), the held model request's
// timings, whether the interrupt hook's notice was seen, the interrupt lines on
// screen, and what the next request told the model.
//
//   node .capture/interrupt/compile.mjs [--account <name> ...]
//
// Redaction does not depend on the machine running the reducer. The account
// names come from the capture itself: every Windows home path it holds
// (`X:\Users\<name>\...`, raw or JSON-escaped), plus any `--account` given.
// Only two shapes are rewritten: that path segment, and the project slug Claude
// Code derives from a path (`X--Users-<name>-...`). Text elsewhere that happens
// to contain the same letters is left alone.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const CAPTURED = join(HERE, "captured");
const argv = process.argv.slice(2);
const explicitAccounts = argv.flatMap((arg, index) => (argv[index - 1] === "--account" ? [arg] : []));
/** A Windows home path's account segment: separator, `Users`, separator, name. */
const HOME_SEGMENT = /([A-Za-z]:(?:\\\\|\\|\/)Users(?:\\\\|\\|\/))([^\\/"'\s]+)/g;
const KEEP = new Set(["user", "public", "default", "all users"]);
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The account names in a capture's own home paths, and any given explicitly. */
function accountsOf(rawText) {
  const found = new Set(explicitAccounts);
  for (const match of rawText.matchAll(HOME_SEGMENT)) {
    if (!KEEP.has(match[2].toLowerCase())) found.add(match[2]);
  }
  return [...found];
}

/** A redactor for one capture: home-path segments, and the slugs derived from them. */
function redactorFor(accounts) {
  // Claude's slug replaces every character but letters and digits with "-".
  const slugs = accounts.map((name) => escapeRegExp(name.replace(/[^A-Za-z0-9]/g, "-")));
  const SLUG = slugs.length > 0 ? new RegExp(`([A-Za-z])--Users-(?:${slugs.join("|")})(?=-|$)`, "g") : null;
  const redact = (text) => {
    const paths = String(text).replace(HOME_SEGMENT, "$1user");
    return SLUG ? paths.replace(SLUG, "$1--Users-user") : paths;
  };
  const deep = (value) => {
    if (typeof value === "string") return redact(value);
    if (Array.isArray(value)) return value.map(deep);
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, member]) => [key, deep(member)]));
    return value;
  };
  return { redact, deep };
}
const screenLines = (viewports, redact) =>
  [...new Set((viewports ?? []).flatMap((text) => text.split("\n")))]
    .map((line) => line.trim())
    .filter((line) => /interrupt|cancel|abort|HKN-INTERRUPT|Hook ·|■|✗/i.test(line))
    .map(redact);

/** Strings in a request's last messages that tell the model about an interruption. */
function interruptionNotes(messages, redact) {
  const found = [];
  const walk = (value) => {
    if (typeof value === "string") {
      if (/interrupt|abort|reject|cancel/i.test(value)) found.push(redact(value).slice(0, 400));
    } else if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === "object") Object.values(value).forEach(walk);
  };
  walk(messages);
  return [...new Set(found)];
}

function compileCase(entry, harness, { redact, deep }) {
  // holdMs: from the proxy holding the request to the harness closing it, which
  // includes the drive's own wait before the key. keyToCloseMs: from the key to
  // the close, only where the drive recorded when it sent the key.
  const closed = entry.held?.clientClosedAt ?? null;
  const held = entry.held
    ? {
        holdMs: closed === null ? null : closed - entry.held.heldAt,
        keyToCloseMs: closed !== null && typeof entry.keyAt === "number" ? closed - entry.keyAt : null,
      }
    : null;
  return {
    ...(entry.process ? { process: entry.process } : {}),
    case: entry.case,
    ...(entry.error ? { error: redact(entry.error) } : {}),
    hooks: (entry.hooks ?? []).map((hook) => ({ event: hook.event, payload: deep(hook.received ?? {}), replied: hook.replied ?? null })),
    ...(held ? { heldRequest: held } : {}),
    ...(entry.noticeOnScreen !== undefined ? { noticeOnScreen: entry.noticeOnScreen, noticeInRequests: entry.noticeInRequests } : {}),
    screen: screenLines(entry.viewports ?? (entry.screenTail ? [entry.screenTail] : []), redact),
    ...(entry.case === "after"
      ? {
          modelToldOnNextTurn: interruptionNotes(
            harness === "codex" ? entry.lastRequestInput : entry.lastRequestMessages,
            redact,
          ),
        }
      : {}),
  };
}

for (const harness of readdirSync(CAPTURED)) {
  for (const version of readdirSync(join(CAPTURED, harness))) {
    const path = join(CAPTURED, harness, version, "summary.json");
    if (!existsSync(path)) continue;
    const raw = readFileSync(path, "utf8");
    const summary = JSON.parse(raw);
    const redactor = redactorFor(accountsOf(raw));
    const cases = summary.cases ?? summary.processes.flatMap((p) => p.cases.map((c) => ({ ...c, process: p.process })));
    // A captured directory named before copilot-pty.mjs normalized its version.
    const clean = version.replace(/[^0-9.]+$|\.+$/g, "");
    const out = {
      harness,
      version: clean,
      notice: summary.notice ?? null,
      cases: cases.map((entry) => compileCase(entry, harness, redactor)),
    };
    writeFileSync(join(HERE, `observations-${harness}-${clean}.json`), JSON.stringify(out, null, 2) + "\n");
    console.log(`${harness} ${clean}: ${out.cases.length} cases`);
  }
}
