#!/usr/bin/env node
// Read an exported kernel trace of a traced run (trace-real-home.ps1, phase
// Export) and say who wrote what: the runner's process tree, built from
// Microsoft-Windows-Kernel-Process ProcessStart events, and every
// Microsoft-Windows-Kernel-File create-or-overwrite, new file, write, delete,
// rename and link, by the process it ran in. See README.md, "Who can write
// the real home".
//
//   node .capture/claude-hook-outputs/trace-read.mjs <trace folder>
//
// The folder holds events.jsonl, volumes.json, root-pid.txt and scratch.txt
// (the run's --scratch) from the other phases; this writes summary.json
// there and prints it. It reads only that folder.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, win32 } from "node:path";
import { fileURLToPath } from "node:url";

const KERNEL_PROCESS = "Microsoft-Windows-Kernel-Process";
const KERNEL_FILE = "Microsoft-Windows-Kernel-File";

/** The file operations that change something, by Kernel-File event id. */
const OPERATIONS = { 12: "create", 16: "write", 26: "delete", 27: "rename", 28: "link", 30: "create-new" };

/** A create's disposition (the top byte of CreateOptions): only OPEN (1) cannot create or replace a file. */
const DISPOSITIONS = ["supersede", "open", "create", "open-if", "overwrite", "overwrite-if"];

/** `\Device\HarddiskVolumeN\...` as `C:\...`, by the volume map; other paths as they are. */
function dosPath(path, volumes) {
  for (const [device, drive] of Object.entries(volumes)) {
    if (path.toLowerCase().startsWith(`${device.toLowerCase()}\\`)) return `${drive}${path.slice(device.length)}`;
  }
  return path;
}

const under = (path, folder) => {
  const p = path.toLowerCase();
  const f = folder.toLowerCase().replace(/\\+$/, "");
  return p === f || p.startsWith(`${f}\\`);
};

/**
 * The run's process tree and the changing file operations, attributed.
 *
 * @param {{ events: Array<{ provider: string, id: number, pid: number, time: string, props: Record<string, unknown> }>,
 *   rootPid: number, scratch: string, realHome: string, volumes: Record<string, string> }} trace
 */
export function readTrace({ events, rootPid, scratch, realHome, volumes }) {
  // The tree: the root, then every process a member started during the trace.
  const tree = new Map([[rootPid, { pid: rootPid, parent: null, image: null }]]);
  for (const event of events) {
    if (event.provider !== KERNEL_PROCESS || event.id !== 1) continue;
    const pid = Number(event.props.ProcessID);
    const parent = Number(event.props.ParentProcessID);
    if (tree.has(parent) && !tree.has(pid)) tree.set(pid, { pid, parent, image: event.props.ImageName ?? null });
  }
  // Names for file objects and keys, from the creates and name events.
  const byObject = new Map();
  const byKey = new Map();
  for (const event of events) {
    if (event.provider !== KERNEL_FILE) continue;
    const name = event.props.FileName ?? event.props.FilePath;
    if (typeof name !== "string") continue;
    if (event.props.FileObject !== undefined) byObject.set(`${event.pid}:${event.props.FileObject}`, name);
    if (event.props.FileKey !== undefined) byKey.set(String(event.props.FileKey), name);
  }
  const operations = [];
  for (const event of events) {
    if (event.provider !== KERNEL_FILE || !(event.id in OPERATIONS)) continue;
    let operation = OPERATIONS[event.id];
    if (operation === "create") {
      const disposition = DISPOSITIONS[(Number(event.props.CreateOptions) >>> 24) & 0xff] ?? "unknown";
      if (disposition === "open") continue;
      operation = `create (${disposition})`;
    }
    const raw =
      (event.id === 27 || event.id === 28 ? event.props.FilePath : undefined) ??
      event.props.FileName ??
      byObject.get(`${event.pid}:${event.props.FileObject}`) ??
      byKey.get(String(event.props.FileKey)) ??
      null;
    const path = raw === null ? null : dosPath(String(raw), volumes);
    operations.push({ time: event.time, pid: event.pid, inTree: tree.has(event.pid), operation, path });
  }
  // A Windows trace: Windows paths whatever platform reads it. ~/.claude.json
  // is replaced through siblings (a temporary file, then a rename), so any
  // file in the home folder whose name starts .claude.json counts too.
  const claudeFolder = win32.join(realHome, ".claude");
  const touchesRealClaude = (op) =>
    op.path !== null &&
    (under(op.path, claudeFolder) ||
      (win32.dirname(op.path).toLowerCase() === realHome.toLowerCase().replace(/\\+$/, "") &&
        win32.basename(op.path).toLowerCase().startsWith(".claude.json")));
  return {
    rootPid,
    scratch,
    realHome,
    tree: [...tree.values()],
    // Everything the tree changed outside its scratch folder, real home or not.
    treeOutsideScratch: operations.filter((op) => op.inTree && (op.path === null || !under(op.path, scratch))),
    // The real ~/.claude and ~/.claude.json: by the tree, and by anyone else.
    realClaudeByTree: operations.filter((op) => op.inTree && touchesRealClaude(op)),
    realClaudeByOthers: operations.filter((op) => !op.inTree && touchesRealClaude(op)),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const folder = process.argv[2];
  if (!folder) throw new Error("usage: trace-read.mjs <trace folder>");
  const need = (name) => {
    const path = join(folder, name);
    if (!existsSync(path)) throw new Error(`${path} is missing: run the earlier phases first`);
    return readFileSync(path, "utf8");
  };
  const events = need("events.jsonl")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line));
  const summary = readTrace({
    events,
    rootPid: Number(need("root-pid.txt").trim()),
    scratch: need("scratch.txt").trim(),
    realHome: need("real-home.txt").trim(),
    volumes: JSON.parse(need("volumes.json")),
  });
  writeFileSync(join(folder, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
  console.log(
    JSON.stringify(
      {
        treeProcesses: summary.tree.length,
        treeOutsideScratch: summary.treeOutsideScratch.length,
        realClaudeByTree: summary.realClaudeByTree.length,
        realClaudeByOthers: summary.realClaudeByOthers.length,
      },
      null,
      2,
    ),
  );
}
