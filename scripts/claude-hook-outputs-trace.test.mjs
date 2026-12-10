// The analyzer for a traced run (.capture/claude-hook-outputs/trace-read.mjs):
// given exported kernel events in order, it attributes each file change to
// the process and path current at that moment. Synthetic events; no trace is
// needed. Then the traced run's PowerShell script (trace-real-home.ps1): its
// own functions, run under Windows PowerShell 5.1, for the files it writes
// for the analyzer and the checks its elevated Start phase makes before it
// writes anything. The elevated phases themselves are not run.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

import { readTrace, readTraceText } from "../.capture/claude-hook-outputs/trace-read.mjs";

const PROCESS = "Microsoft-Windows-Kernel-Process";
const FILE = "Microsoft-Windows-Kernel-File";
const volumes = { "\\Device\\HarddiskVolume3": "C:" };
const scratch = "C:\\Users\\someone\\scratch\\run";
const realHome = "C:\\Users\\someone";
const nt = (path) => path.replace(/^C:/, "\\Device\\HarddiskVolume3");

let clock = 0;
const at = () => `t${String((clock += 1)).padStart(4, "0")}`;
const start = (pid, parent, image) => ({
  provider: PROCESS,
  id: 1,
  pid: parent,
  time: at(),
  props: { ProcessID: String(pid), ParentProcessID: String(parent), ImageName: image },
});
const stop = (pid) => ({ provider: PROCESS, id: 2, pid, time: at(), props: { ProcessID: String(pid) } });
// A create's disposition is CreateOptions' top byte: 1 open, 2 create, 5 overwrite-if.
const create = (pid, object, irp, path, disposition) => ({
  provider: FILE,
  id: 12,
  pid,
  time: at(),
  props: { Irp: irp, FileObject: object, FileName: nt(path), CreateOptions: String(disposition * 2 ** 24) },
});
const done = (pid, irp, status = "0x0") => ({
  provider: FILE,
  id: 24,
  pid,
  time: at(),
  props: { Irp: irp, Status: status },
});
const write = (pid, object) => ({
  provider: FILE,
  id: 16,
  pid,
  time: at(),
  props: { FileObject: object, FileKey: "k" },
});
const close = (pid, object) => ({ provider: FILE, id: 14, pid, time: at(), props: { FileObject: object } });
const rename = (pid, object, to) => ({
  provider: FILE,
  id: 27,
  pid,
  time: at(),
  props: { FileObject: object, FilePath: nt(to) },
});
const read = (events, rootPid = 100) => readTrace({ events, rootPid, scratch, realHome, volumes });
const brief = (list) => list.map(({ pid, operation, path }) => [pid, operation, path]);

describe("readTrace", () => {
  const events = [
    // The runner (100) starts a pty host (101), which starts Claude (102).
    start(100, 50, "node.exe"),
    start(101, 100, "node.exe"),
    start(102, 101, "claude.exe"),
    // A process outside the tree, such as another Claude Code session.
    start(900, 4, "claude.exe"),
    // The tree writes in scratch, and opens the real ~/.claude.json to read it.
    create(102, "o1", "i1", `${scratch}\\claude-config\\.claude.json`, 5),
    done(102, "i1"),
    write(102, "o1"),
    close(102, "o1"),
    create(102, "o2", "i2", `${realHome}\\.claude.json`, 1),
    done(102, "i2"),
    close(102, "o2"),
    // The other process replaces the real ~/.claude.json through a temporary file.
    create(900, "o3", "i3", `${realHome}\\.claude.json.tmp`, 2),
    done(900, "i3"),
    write(900, "o3"),
    rename(900, "o3", `${realHome}\\.claude.json`),
    close(900, "o3"),
  ];
  const summary = read(events);

  it("builds the run's process tree from process starts", () => {
    expect(summary.tree.map((entry) => entry.pid).sort()).toEqual([100, 101, 102]);
  });

  it("finds nothing the tree changed outside scratch, and ignores opens for reading", () => {
    expect(summary.treeOutsideScratch).toEqual([]);
    expect(summary.realClaudeByTree).toEqual([]);
  });

  it("attributes the real ~/.claude.json's replacement to the process that did it", () => {
    expect(brief(summary.realClaudeByOthers)).toEqual([
      [900, "create (create)", `${realHome}\\.claude.json.tmp`],
      [900, "write", `${realHome}\\.claude.json.tmp`],
      [900, "rename", `${realHome}\\.claude.json`],
    ]);
  });

  // Review finding: the analyzer took the last name seen for a file object
  // and treated a pid as one process for the whole trace. Both are reused.
  it("names a write by the path its file object had then, not a later path for a reused object", () => {
    const later = read([
      start(100, 50, "node.exe"),
      create(100, "o1", "i1", `${realHome}\\.claude\\first.json`, 2),
      done(100, "i1"),
      write(100, "o1"),
      close(100, "o1"),
      // The same file object, reused for a file in scratch.
      create(100, "o1", "i2", `${scratch}\\second.json`, 2),
      done(100, "i2"),
    ]);
    expect(brief(later.realClaudeByTree)).toEqual([
      [100, "create (create)", `${realHome}\\.claude\\first.json`],
      [100, "write", `${realHome}\\.claude\\first.json`],
    ]);
  });

  it("gives a reused pid's events to the process that had it at the time", () => {
    const reused = read([
      start(100, 50, "node.exe"),
      // A tree process with pid 500 ends...
      start(500, 100, "node.exe"),
      stop(500),
      // ...and an unrelated process gets pid 500, then writes the real ~/.claude.json.
      start(500, 4, "claude.exe"),
      create(500, "o1", "i1", `${realHome}\\.claude.json`, 5),
      done(500, "i1"),
      write(500, "o1"),
    ]);
    expect(reused.realClaudeByTree).toEqual([]);
    expect(brief(reused.realClaudeByOthers)).toEqual([
      [500, "create (overwrite-if)", `${realHome}\\.claude.json`],
      [500, "write", `${realHome}\\.claude.json`],
    ]);
    expect(reused.realClaudeByOthers[0].image).toBe("claude.exe");
  });

  it("reports an event on a file object never seen created as unresolved, attributed nowhere", () => {
    const unknown = read([start(100, 50, "node.exe"), write(100, "o9")]);
    expect(unknown.treeOutsideScratch).toEqual([]);
    expect(unknown.realClaudeByTree).toEqual([]);
    expect(unknown.unresolved.map(({ pid, operation, reason }) => [pid, operation, reason])).toEqual([
      [100, "write", "file object not open at that time"],
    ]);
  });

  it("reports an event by a pid with no process at that time as unresolved", () => {
    const gone = read([start(100, 50, "node.exe"), start(500, 100, "node.exe"), stop(500), write(500, "o1")]);
    expect(gone.unresolved.map(({ pid, reason }) => [pid, reason])).toEqual([
      [500, "no process had this pid at that time"],
    ]);
  });

  it("reports a create attempt that never completed separately, and one refused not at all as a change", () => {
    const attempts = read([
      start(100, 50, "node.exe"),
      create(100, "o1", "i1", `${realHome}\\.claude\\never.json`, 2),
      create(100, "o2", "i2", `${realHome}\\.claude\\refused.json`, 2),
      done(100, "i2", "0xC0000022"),
    ]);
    expect(attempts.realClaudeByTree).toEqual([]);
    expect(brief(attempts.unconfirmedCreates)).toEqual([[100, "create (create)", `${realHome}\\.claude\\never.json`]]);
    expect(brief(attempts.refusedCreates)).toEqual([[100, "create (create)", `${realHome}\\.claude\\refused.json`]]);
  });

  it("reports a write by the tree to the real home, and anywhere outside scratch", () => {
    const more = read([
      ...events,
      create(102, "o4", "i4", `${realHome}\\.claude\\x.json`, 2),
      done(102, "i4"),
      write(102, "o4"),
      create(101, "o5", "i5", "C:\\elsewhere\\f", 2),
      done(101, "i5"),
    ]);
    expect(brief(more.realClaudeByTree)).toEqual([
      [102, "create (create)", `${realHome}\\.claude\\x.json`],
      [102, "write", `${realHome}\\.claude\\x.json`],
    ]);
    expect(brief(more.treeOutsideScratch).map(([pid, , path]) => [pid, path])).toEqual([
      [102, `${realHome}\\.claude\\x.json`],
      [102, `${realHome}\\.claude\\x.json`],
      [101, "C:\\elsewhere\\f"],
    ]);
  });
});

const repo = resolve(fileURLToPath(new URL("..", import.meta.url)));
const script = join(repo, ".capture", "claude-hook-outputs", "trace-real-home.ps1");
const made = [];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});
const fresh = (prefix) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  made.push(dir);
  return dir;
};
const ps = (text) => `'${text.replaceAll("'", "''")}'`;

/**
 * Runs `call` with trace-real-home.ps1's functions and top-level assignments
 * defined, and nothing else of it: no phase runs. Returns { ok, result } or
 * { ok: false, error }. With `elevatedPhase`, the call runs as Start and Stop
 * do, with PowerShell's module autoloading off, so it may use only what needs
 * no module.
 */
function callScript(call, { elevatedPhase = false } = {}) {
  const dir = fresh("hkn-trace-ps-");
  const helper = join(dir, "call.ps1");
  writeFileSync(
    helper,
    [
      "param([string]$Script, [string]$Call, [string]$Autoload)",
      "$ast = [Management.Automation.Language.Parser]::ParseFile($Script, [ref]$null, [ref]$null)",
      "foreach ($s in $ast.EndBlock.Statements) {",
      "  if ($s -is [Management.Automation.Language.FunctionDefinitionAst] -or $s -is [Management.Automation.Language.AssignmentStatementAst]) { . ([scriptblock]::Create($s.Extent.Text)) }",
      "}",
      "$PSModuleAutoLoadingPreference = $Autoload",
      "try { $answer = @{ ok = $true; result = (. ([scriptblock]::Create($Call))) } }",
      "catch { $answer = @{ ok = $false; error = $_.Exception.Message } }",
      "$PSModuleAutoLoadingPreference = 'All'",
      "[Console]::Out.Write(($answer | ConvertTo-Json -Compress -Depth 5))",
      "",
    ].join("\r\n"),
  );
  const out = execFileSync(
    "powershell.exe",
    [
      ...["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", helper],
      ...["-Script", script, "-Call", call, "-Autoload", elevatedPhase ? "None" : "All"],
    ],
    { encoding: "utf8", timeout: 60_000, windowsHide: true },
  );
  return JSON.parse(out);
}

describe.runIf(process.platform === "win32")("trace-real-home.ps1, under Windows PowerShell 5.1", () => {
  // Review finding: PowerShell 5.1's Set-Content -Encoding utf8 wrote
  // volumes.json with a byte-order mark, and the analyzer's JSON.parse
  // rejected it. The real boundary: the export step's writer, then the
  // analyzer's reader.
  it("writes volumes.json the analyzer can read", () => {
    const path = join(fresh("hkn-trace-volumes-"), "volumes.json");
    expect(callScript(`Write-VolumeMap ${ps(path)}`)).toMatchObject({ ok: true });
    const volumes = JSON.parse(readTraceText(path));
    expect(Object.values(volumes)).toContain(process.env.SystemDrive ?? "C:");
    expect(Object.keys(volumes).every((device) => device.startsWith("\\Device\\"))).toBe(true);
  }, 60_000);

  it("writes the run's text files without a byte-order mark, and in UTF-8", () => {
    const path = join(fresh("hkn-trace-text-"), "scratch.txt");
    const text = "C:\\Users\\Zo\u00eb\\runs";
    expect(callScript(`Write-TraceText ${ps(path)} ${ps(`${text}\n`)}`)).toMatchObject({ ok: true });
    expect([...readFileSync(path).subarray(0, 3)]).not.toEqual([0xef, 0xbb, 0xbf]);
    expect(readTraceText(path)).toBe(`${text}\n`);
  }, 60_000);

  it("reads a file PowerShell wrote with a byte-order mark", () => {
    const path = join(fresh("hkn-trace-bom-"), "volumes.json");
    writeFileSync(path, `\uFEFF{"\\\\Device\\\\HarddiskVolume3": "C:"}`);
    expect(JSON.parse(readTraceText(path))).toEqual({ "\\Device\\HarddiskVolume3": "C:" });
  });

  // Review finding: the elevated Start phase reused -Out after a text check.
  const refusal = (path) => {
    const answer = callScript(`Assert-TraceFolder ${ps(path)} (Get-AvoidedFolders ${ps(repo)})`, {
      elevatedPhase: true,
    });
    expect(answer.ok).toBe(false);
    return answer.error;
  };

  it("refuses a trace folder that already exists", () => {
    expect(refusal(fresh("hkn-trace-exists-"))).toContain("already exists");
  }, 60_000);

  it("refuses a path through a junction", () => {
    const base = fresh("hkn-trace-junction-");
    mkdirSync(join(base, "target"));
    symlinkSync(join(base, "target"), join(base, "link"), "junction");
    expect(refusal(join(base, "link", "trace"))).toContain("junction, symlink or other reparse point");
  }, 60_000);

  it("refuses a relative path, and a path with a .. segment", () => {
    expect(refusal("hkn-trace")).toContain("absolute local path");
    expect(refusal("C:\\hkn-a\\..\\hkn-trace")).toContain(".. segment");
  }, 60_000);

  it("refuses a path inside the repository or the temporary folder", () => {
    expect(refusal(join(repo, ".capture", `hkn-trace-${process.pid}`))).toContain(`must not be inside`);
    expect(refusal(join(tmpdir(), `hkn-trace-${process.pid}`))).toContain("must not be inside");
  }, 60_000);

  it("refuses a folder under one a non-administrator could rename, such as the user's own profile", () => {
    expect(refusal(join(homedir(), `hkn-trace-${process.pid}`))).toContain("could rename or re-permission");
  }, 60_000);

  it("creates the folder with inheritance off and explicit permissions, and only once", () => {
    const path = join(fresh("hkn-trace-new-"), "trace");
    // Unelevated, this process stands in for Administrators (as the owner and
    // the full-control entry), and the Users group for the user, whose
    // read-only access to the top folder would stop this process making `run`.
    const me = "([Security.Principal.WindowsIdentity]::GetCurrent().User)";
    const users = "([Security.Principal.SecurityIdentifier]::new('S-1-5-32-545'))";
    const show = (folder) =>
      `& { $s = [IO.Directory]::GetAccessControl(${ps(folder)}); @{ protected = $s.AreAccessRulesProtected; owner = $s.GetOwner([Security.Principal.SecurityIdentifier]).Value; rules = @($s.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) | % { '{0} {1} {2} {3}' -f $_.IdentityReference.Value, $_.FileSystemRights, $_.InheritanceFlags, $_.IsInherited }) } }`;
    const created = callScript(
      `[void](New-TraceFolder ${ps(path)} ${me} ${users} ${me}); @{ top = (${show(path)}); run = (${show(join(path, "run"))}); me = (${me}).Value }`,
      { elevatedPhase: true },
    );
    expect(created).toMatchObject({ ok: true });
    const { top, run, me: sid } = created.result;
    for (const folder of [top, run]) {
      expect(folder.protected).toBe(true);
      expect(folder.owner).toBe(sid);
    }
    const entry = (who, rights) => `${who} ${rights} ContainerInherit, ObjectInherit False`;
    const expected = (userRights) =>
      [entry(sid, "FullControl"), entry("S-1-5-18", "FullControl"), entry("S-1-5-32-545", userRights)].sort();
    expect(top.rules.sort()).toEqual(expected("ReadAndExecute, Synchronize"));
    expect(run.rules.sort()).toEqual(expected("Modify, Synchronize"));
    const again = callScript(`New-TraceFolder ${ps(path)} ${me} ${users} ${me}`, { elevatedPhase: true });
    expect(again).toMatchObject({ ok: false });
    expect(again.error).toContain("already exists");
  }, 60_000);
});
