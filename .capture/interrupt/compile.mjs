#!/usr/bin/env node
// Reduce captured/<harness>/<version>/summary.json to observations-<harness>-<version>.json:
// per case, the hooks that ran with their full payloads (paths kept, with the
// account name redacted to `user`, as in fixtures/), the held model request's
// timings, whether the interrupt hook's notice was seen, the interrupt lines on
// screen, and what the next request told the model.
//
//   node .capture/interrupt/compile.mjs
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const CAPTURED = join(HERE, "captured");
/** The account segment of a Windows home path, raw or JSON-escaped. */
const ACCOUNT = /([A-Za-z]:(?:\\\\|\\|\/)Users(?:\\\\|\\|\/))[^\\/"'\s]+/g;
/**
 * The account name in any other spelling, such as Claude's project slug
 * (`C--Users-<name>-AppData-...`). Every capture here ran as this account.
 */
const name = userInfo().username;
const NAME = name.length >= 3 ? new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi") : null;
const redact = (text) => {
  const pathRedacted = String(text).replace(ACCOUNT, "$1user");
  return NAME ? pathRedacted.replace(NAME, "user") : pathRedacted;
};
const redactDeep = (value) => {
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map(redactDeep);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, member]) => [key, redactDeep(member)]));
  return value;
};
const payload = (received) => redactDeep(received ?? {});
const screenLines = (viewports) =>
  [...new Set((viewports ?? []).flatMap((text) => text.split("\n")))]
    .map((line) => line.trim())
    .filter((line) => /interrupt|cancel|abort|HKN-INTERRUPT|Hook ·|■|✗/i.test(line))
    .map(redact);

/** Strings in a request's last messages that tell the model about an interruption. */
function interruptionNotes(messages) {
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

function compileCase(entry, harness) {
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
    hooks: (entry.hooks ?? []).map((hook) => ({ event: hook.event, payload: payload(hook.received), replied: hook.replied ?? null })),
    ...(held ? { heldRequest: held } : {}),
    ...(entry.noticeOnScreen !== undefined ? { noticeOnScreen: entry.noticeOnScreen, noticeInRequests: entry.noticeInRequests } : {}),
    screen: screenLines(entry.viewports ?? (entry.screenTail ? [entry.screenTail] : [])),
    ...(entry.case === "after"
      ? { modelToldOnNextTurn: interruptionNotes(harness === "codex" ? entry.lastRequestInput : entry.lastRequestMessages) }
      : {}),
  };
}

for (const harness of readdirSync(CAPTURED)) {
  for (const version of readdirSync(join(CAPTURED, harness))) {
    const path = join(CAPTURED, harness, version, "summary.json");
    if (!existsSync(path)) continue;
    const summary = JSON.parse(readFileSync(path, "utf8"));
    const cases = summary.cases ?? summary.processes.flatMap((p) => p.cases.map((c) => ({ ...c, process: p.process })));
    // A captured directory named before copilot-pty.mjs normalized its version.
    const clean = version.replace(/[^0-9.]+$|\.+$/g, "");
    const out = { harness, version: clean, notice: summary.notice ?? null, cases: cases.map((entry) => compileCase(entry, harness)) };
    writeFileSync(join(HERE, `observations-${harness}-${clean}.json`), JSON.stringify(out, null, 2) + "\n");
    console.log(`${harness} ${clean}: ${out.cases.length} cases`);
  }
}
