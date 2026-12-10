// The analyzer for a traced run (.capture/claude-hook-outputs/trace-read.mjs):
// given exported kernel events, it attributes file changes to the runner's
// process tree or to other processes. Synthetic events; no trace is needed.
import { describe, expect, it } from "vitest";

import { readTrace } from "../.capture/claude-hook-outputs/trace-read.mjs";

const PROCESS = "Microsoft-Windows-Kernel-Process";
const FILE = "Microsoft-Windows-Kernel-File";
const volumes = { "\\Device\\HarddiskVolume3": "C:" };
const scratch = "C:\\Users\\someone\\scratch\\run";
const realHome = "C:\\Users\\someone";
const nt = (path) => path.replace(/^C:/, "\\Device\\HarddiskVolume3");
const start = (pid, parent, image) => ({
  provider: PROCESS,
  id: 1,
  pid: parent,
  time: "t",
  props: { ProcessID: pid, ParentProcessID: parent, ImageName: image },
});
// A create's disposition is CreateOptions' top byte: 1 open, 2 create, 5 overwrite-if.
const create = (pid, object, path, disposition) => ({
  provider: FILE,
  id: 12,
  pid,
  time: "t",
  props: { FileObject: object, FileName: nt(path), CreateOptions: disposition * 2 ** 24 },
});
const write = (pid, object) => ({
  provider: FILE,
  id: 16,
  pid,
  time: "t",
  props: { FileObject: object, FileKey: "k" },
});
const rename = (pid, from, to) => ({
  provider: FILE,
  id: 27,
  pid,
  time: "t",
  props: { FileName: nt(from), FilePath: nt(to) },
});

describe("readTrace", () => {
  const events = [
    // The runner (100) starts a pty host (101), which starts Claude (102).
    start(101, 100, "node.exe"),
    start(102, 101, "claude.exe"),
    // A process outside the tree, such as another Claude Code session.
    start(900, 4, "claude.exe"),
    // The tree writes in scratch, and opens the real ~/.claude.json to read it.
    create(102, "o1", `${scratch}\\claude-config\\.claude.json`, 5),
    write(102, "o1"),
    create(102, "o2", `${realHome}\\.claude.json`, 1),
    // The other process replaces the real ~/.claude.json.
    create(900, "o3", `${realHome}\\.claude.json.tmp`, 2),
    write(900, "o3"),
    rename(900, `${realHome}\\.claude.json.tmp`, `${realHome}\\.claude.json`),
  ];
  const summary = readTrace({ events, rootPid: 100, scratch, realHome, volumes });

  it("builds the run's process tree from process starts", () => {
    expect(summary.tree.map((entry) => entry.pid).sort()).toEqual([100, 101, 102]);
  });

  it("finds nothing the tree changed outside scratch, and ignores opens for reading", () => {
    expect(summary.treeOutsideScratch).toEqual([]);
    expect(summary.realClaudeByTree).toEqual([]);
  });

  it("attributes the real ~/.claude.json's replacement to the process that did it", () => {
    expect(summary.realClaudeByOthers.map(({ pid, operation, path }) => [pid, operation, path])).toEqual([
      [900, "create (create)", `${realHome}\\.claude.json.tmp`],
      [900, "write", `${realHome}\\.claude.json.tmp`],
      [900, "rename", `${realHome}\\.claude.json`],
    ]);
  });

  it("reports a write by the tree to the real home, and anywhere outside scratch", () => {
    const more = readTrace({
      events: [
        ...events,
        create(102, "o4", `${realHome}\\.claude\\x.json`, 2),
        write(102, "o4"),
        create(101, "o5", "C:\\elsewhere\\f", 2),
      ],
      rootPid: 100,
      scratch,
      realHome,
      volumes,
    });
    expect(more.realClaudeByTree.map(({ pid, operation }) => [pid, operation])).toEqual([
      [102, "create (create)"],
      [102, "write"],
    ]);
    expect(more.treeOutsideScratch.map(({ pid, path }) => [pid, path])).toEqual([
      [102, `${realHome}\\.claude\\x.json`],
      [102, `${realHome}\\.claude\\x.json`],
      [101, "C:\\elsewhere\\f"],
    ]);
  });
});
