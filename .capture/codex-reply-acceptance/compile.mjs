#!/usr/bin/env node
// Compile captured/<version>/<case>/summary.json into observations.json, keeping
// what the reply-acceptance test reads: the reply, Codex's status for the hook
// that sent it, and the effect. Scratch paths are dropped.
//
//   node .capture/codex-reply-acceptance/compile.mjs
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const CAPTURED = join(HERE, "captured");
const rows = [];
for (const version of readdirSync(CAPTURED).sort()) {
  for (const name of readdirSync(join(CAPTURED, version)).sort()) {
    const path = join(CAPTURED, version, name, "summary.json");
    if (!existsSync(path)) continue;
    const s = JSON.parse(readFileSync(path, "utf8"));
    // Codex prints `hook: <Event>` as it starts a run and `hook: <Event> <Status>` as it ends.
    const statuses = s.hookLines
      .map((line) => new RegExp(`^hook: ${s.event} (\\w+)$`).exec(line.trim())?.[1])
      .filter((status) => status !== undefined);
    const fired = s.hookRuns.some((run) => run === `${s.event}*`);
    rows.push({
      version,
      case: s.case,
      event: s.event,
      reply: s.reply,
      fired,
      // The status of the run that replied: the first one for the event.
      status: fired ? (statuses[0] ?? null) : null,
      callRan: s.callRan,
      rewrittenRan: s.rewrittenRan,
      agentRequests: s.agentRequests,
      codexError:
        s.hookLines
          .map((line) => /ERROR codex_core::tools::router: error=(.*)$/.exec(line)?.[1])
          .find((text) => text !== undefined)
          ?.replace(/[A-Z]:\\[^\s"]*/g, "<path>") ?? null,
    });
  }
}
writeFileSync(join(HERE, "observations.json"), JSON.stringify(rows, null, 2) + "\n");
console.log(`observations: ${rows.length}`);
