// The approval probe's session, reconciled again once nothing can still be
// running: after interactive-approval-probe.mjs has returned, which is after
// job-launch.ps1 has ended its job and waited for every process in it. The
// probe's own final.json is written inside that job, before the drain; this
// one is what a batch compares it with.
//
// usage: node .capture/copilot/approval-reconcile.mjs <probe folder> <out file>
//   <probe folder>: the run's own folder, hkn-copilot-approval-<mode>[-<plan>]-XXXXXX
//   (the probe prints it as "run folder"), or a kept copy of it, as long as it
//   keeps project/.copilot-home; <out file> must not exist yet.
//
// It reads files only: every events.jsonl under project/.copilot-home/
// session-state, and whether project/approval.txt exists, never following a
// link (a link anywhere it reads is refused). Writes reconcileSession's record
// with `drained: true`. Exits 0 when written, 1 when refused, 2 on bad usage.
import { existsSync, lstatSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { reconcileSession } from "./approval-dialog.mjs";

/** Every events.jsonl under `dir`, refusing any link on the way. */
function eventLogs(dir) {
  const found = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isSymbolicLink() || (lstatSync(path).isDirectory() && !entry.isDirectory())) throw new Error(`a link: ${path}`);
    if (entry.isDirectory()) found.push(...eventLogs(path));
    else if (entry.isFile() && entry.name === "events.jsonl") found.push(path);
  }
  return found;
}

/** The record for one probe folder (no write). Throws on a link or an unreadable line. */
export function reconcileFolder(root) {
  const project = join(root, "project");
  const state = join(project, ".copilot-home", "session-state");
  for (const path of [root, project, join(project, ".copilot-home"), state]) {
    if (existsSync(path) && lstatSync(path).isSymbolicLink()) throw new Error(`a link: ${path}`);
  }
  const events = existsSync(state)
    ? eventLogs(state).flatMap((path) =>
        readFileSync(path, "utf8")
          .split(/\r?\n/)
          .filter((line) => line.trim() !== "")
          .map((line) => JSON.parse(line)),
      )
    : [];
  const marker = join(project, "approval.txt");
  if (existsSync(marker) && lstatSync(marker).isSymbolicLink()) throw new Error(`a link: ${marker}`);
  return { drained: true, sessionState: existsSync(state), ...reconcileSession(events, { approvalFile: existsSync(marker) }) };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [root, out] = process.argv.slice(2);
  if (!root || !out) {
    console.error("usage: node approval-reconcile.mjs <probe folder> <out file>");
    process.exit(2);
  }
  try {
    if (existsSync(out)) throw new Error(`${out} exists`);
    writeFileSync(resolve(out), `${JSON.stringify(reconcileFolder(resolve(root)), null, 2)}\n`, { flag: "wx" });
  } catch (error) {
    console.error(`approval-reconcile: refused: ${error?.message ?? error}`);
    process.exit(1);
  }
}
