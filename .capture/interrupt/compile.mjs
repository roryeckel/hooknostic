#!/usr/bin/env node
// Reduce captured/<harness>/<version>/summary.json to observations-<harness>-<version>.json:
// per case, the hooks that ran with their payloads (cwd, transcript and session
// paths dropped), how long the held model request stayed open after the key,
// whether the interrupt hook's notice was seen, the interrupt lines on screen,
// and what the next request told the model.
//
//   node .capture/interrupt/compile.mjs
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const CAPTURED = join(HERE, "captured");
const PATHS = /[A-Z]:\\[^\s"']*|~\\[^\s"']*/g;
const redact = (text) => String(text).replace(PATHS, "<path>");
const DROP = new Set(["cwd", "transcript_path", "transcriptPath", "session_id", "sessionId", "agent_transcript_path"]);
const payload = (received) =>
  Object.fromEntries(Object.entries(received ?? {}).filter(([key]) => !DROP.has(key)).map(([key, value]) => [key, typeof value === "string" ? redact(value) : value]));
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
  const held = entry.held
    ? {
        heldMs: entry.held.clientClosedAt ? entry.held.clientClosedAt - entry.held.heldAt : null,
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
    const clean = version.replace(/\.$/, "");
    const out = { harness, version: clean, notice: summary.notice ?? null, cases: cases.map((entry) => compileCase(entry, harness)) };
    writeFileSync(join(HERE, `observations-${harness}-${clean}.json`), JSON.stringify(out, null, 2) + "\n");
    console.log(`${harness} ${clean}: ${out.cases.length} cases`);
  }
}
