#!/usr/bin/env node
// Read an exported kernel trace of a traced run (trace-real-home.ps1, phase
// Export) and say who changed what: the runner's process tree, and every
// Microsoft-Windows-Kernel-File create-or-overwrite, new file, write, delete,
// rename and link, by the process it ran in. See README.md, "Who can write
// the real home".
//
//   node .capture/claude-hook-outputs/trace-read.mjs <trace folder>\run
//
// The folder holds events.jsonl, volumes.json, root-pid.txt, scratch.txt and
// real-home.txt from the other phases; this writes summary.json there and
// prints counts. It reads only that folder.
//
// File objects and process ids are both reused, so nothing is named by the
// last thing seen for it. The events are replayed in the order the export
// wrote them (oldest first), tracking each process id's current process
// (ProcessStart, ProcessStop) and each file object's current file (a Create
// confirmed by its OperationEnd, until its Close), and every change is
// resolved against that state at its own moment. A change whose process or
// file cannot be resolved then is listed in `unresolved`, and a create with
// no confirming OperationEnd in `unconfirmedCreates`; neither is in the
// attributed lists. Field names and event ids are the providers' manifest's
// (Get-WinEvent -ListProvider); no real trace has been read yet.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, win32 } from "node:path";
import { fileURLToPath } from "node:url";

const KERNEL_PROCESS = "Microsoft-Windows-Kernel-Process";
const KERNEL_FILE = "Microsoft-Windows-Kernel-File";

/** Kernel-File event ids. */
const CREATE = 12;
const CLOSE = 14;
const WRITE = 16;
const OPERATION_END = 24;
const DELETE_PATH = 26;
const RENAME_PATH = 27;
const SET_LINK_PATH = 28;
const CREATE_NEW_FILE = 30;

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
 * The run's process tree and the changing file operations, each attributed to
 * the process and file current when it happened.
 *
 * @param {{ events: Array<{ provider: string, id: number, pid: number, time: string, props: Record<string, unknown> }>,
 *   rootPid: number, scratch: string, realHome: string, volumes: Record<string, string> }} trace
 */
export function readTrace({ events, rootPid, scratch, realHome, volumes }) {
  // Each pid's current process: an object, or null once it has stopped. A
  // pid with no entry was never seen starting or stopping, so it is a process
  // that was already running when the trace began.
  const processes = new Map();
  const tree = [];
  let rootSeen = false;
  const instance = (pid, parent, image, sequence) => {
    const inTree = pid === rootPid && !rootSeen ? ((rootSeen = true), true) : (parent?.inTree ?? false);
    const made = { pid, parent: parent?.pid ?? null, image, sequence, inTree };
    processes.set(pid, made);
    if (inTree) tree.push(made);
    return made;
  };
  /** The process that had `pid` at this moment, or null if none did. */
  const processAt = (pid) => {
    if (!processes.has(pid)) return instance(pid, null, null, null);
    return processes.get(pid);
  };

  const open = new Map(); // file object -> its file's path, while open
  const pending = new Map(); // irp -> a create waiting for its OperationEnd
  const operations = [];
  const unresolved = [];
  const refusedCreates = [];
  const record = (event, process, operation, path) => ({
    time: event.time,
    pid: event.pid,
    image: process?.image ?? null,
    inTree: process?.inTree ?? false,
    operation,
    path,
  });

  for (const event of events) {
    if (event.provider === KERNEL_PROCESS) {
      const pid = Number(event.props.ProcessID);
      if (event.id === 1) {
        // The parent is whichever process had its pid at this moment.
        const parent = processAt(Number(event.props.ParentProcessID));
        instance(pid, parent, event.props.ImageName ?? null, event.props.ProcessSequenceNumber ?? null);
      } else if (event.id === 2) {
        processes.set(pid, null);
      }
      continue;
    }
    if (event.provider !== KERNEL_FILE) continue;
    const object = event.props.FileObject === undefined ? undefined : String(event.props.FileObject);
    switch (event.id) {
      case CREATE: {
        const disposition = DISPOSITIONS[(Number(event.props.CreateOptions) >>> 24) & 0xff] ?? "unknown";
        pending.set(String(event.props.Irp), {
          event,
          object,
          disposition,
          path: dosPath(String(event.props.FileName), volumes),
          process: processAt(event.pid),
        });
        break;
      }
      case OPERATION_END: {
        const create = pending.get(String(event.props.Irp));
        if (create === undefined) break;
        pending.delete(String(event.props.Irp));
        const changes = create.disposition !== "open";
        const entry = () => record(create.event, create.process, `create (${create.disposition})`, create.path);
        if (Number(event.props.Status) !== 0) {
          if (changes) refusedCreates.push(entry());
          break;
        }
        open.set(create.object, create.path);
        if (!changes) break;
        if (create.process === null) unresolved.push({ ...entry(), reason: "no process had this pid at that time" });
        else operations.push(entry());
        break;
      }
      case CLOSE:
        open.delete(object);
        break;
      case WRITE:
      case DELETE_PATH:
      case RENAME_PATH:
      case SET_LINK_PATH:
      case CREATE_NEW_FILE: {
        const operation = { [WRITE]: "write", [DELETE_PATH]: "delete", [RENAME_PATH]: "rename", [SET_LINK_PATH]: "link", [CREATE_NEW_FILE]: "create-new" }[event.id];
        const process = processAt(event.pid);
        // Delete, rename, link and new-file events name their path; a write
        // has only its file object, named by the create that opened it.
        const named = event.props.FilePath ?? (event.id === CREATE_NEW_FILE ? event.props.FileName : undefined);
        const path = named !== undefined ? dosPath(String(named), volumes) : (open.get(object) ?? null);
        if (process === null) unresolved.push({ ...record(event, null, operation, path), reason: "no process had this pid at that time" });
        else if (path === null) unresolved.push({ ...record(event, process, operation, null), reason: "file object not open at that time" });
        else operations.push(record(event, process, operation, path));
        break;
      }
      default:
        break;
    }
  }
  const unconfirmedCreates = [...pending.values()]
    .filter((create) => create.disposition !== "open")
    .map((create) => record(create.event, create.process, `create (${create.disposition})`, create.path));

  // A Windows trace: Windows paths whatever platform reads it. ~/.claude.json
  // is replaced through siblings (a temporary file, then a rename), so any
  // file in the home folder whose name starts .claude.json counts too.
  const claudeFolder = win32.join(realHome, ".claude");
  const touchesRealClaude = (op) =>
    under(op.path, claudeFolder) ||
    (win32.dirname(op.path).toLowerCase() === realHome.toLowerCase().replace(/\\+$/, "") &&
      win32.basename(op.path).toLowerCase().startsWith(".claude.json"));
  return {
    rootPid,
    scratch,
    realHome,
    tree,
    // Everything the tree changed outside its scratch folder, real home or not.
    treeOutsideScratch: operations.filter((op) => op.inTree && !under(op.path, scratch)),
    // The real ~/.claude and ~/.claude.json: by the tree, and by anyone else.
    realClaudeByTree: operations.filter((op) => op.inTree && touchesRealClaude(op)),
    realClaudeByOthers: operations.filter((op) => !op.inTree && touchesRealClaude(op)),
    // Not attributed: a change whose process or file could not be resolved at
    // its moment, a create with no OperationEnd, and a create refused.
    unresolved,
    unconfirmedCreates,
    refusedCreates,
  };
}

/**
 * A text file the PowerShell phases wrote. They write UTF-8 without a
 * byte-order mark, but Windows PowerShell 5.1's `-Encoding utf8` adds one, and
 * JSON.parse rejects it, so a leading mark is dropped.
 */
export function readTraceText(path) {
  return readFileSync(path, "utf8").replace(/^\uFEFF/, "");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const folder = process.argv[2];
  if (!folder) throw new Error("usage: trace-read.mjs <trace folder>\\run");
  const need = (name) => {
    const path = join(folder, name);
    if (!existsSync(path)) throw new Error(`${path} is missing: run the earlier phases first`);
    return readTraceText(path);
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
  const counts = Object.fromEntries(
    Object.entries(summary)
      .filter(([, value]) => Array.isArray(value))
      .map(([name, value]) => [name, value.length]),
  );
  console.log(JSON.stringify(counts, null, 2));
}
