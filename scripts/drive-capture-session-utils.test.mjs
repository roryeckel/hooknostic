import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import {
  captureSink,
  flattenCaptured,
  freshRunFolder,
  isEntrypoint,
  listCaptured,
  openCodeV2Drive,
  resetCaptureDir,
  runV2Drive,
} from "./drive-capture-session-utils.mjs";

const tempDirs = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("drive capture-session helpers", () => {
  it("unwraps Pi tee records without changing raw capture files", () => {
    const captured = mkdtempSync(join(tmpdir(), "hooknostic-drive-pi-"));
    tempDirs.push(captured, `${captured}-json`);
    const payload = {
      event: { type: "tool_call", toolName: "bash", input: { command: "echo probe" } },
      ctx: { cwd: "/project", mode: "print" },
    };
    const raw = JSON.stringify({ event: "tool_call", payload }) + "\n";
    writeFileSync(join(captured, "tool_call.jsonl"), raw);
    const { dst, count } = flattenCaptured(captured, "pi");
    expect(count).toBe(1);
    expect(JSON.parse(readFileSync(join(dst, "tool_call-0.json"), "utf8"))).toEqual(payload);
    expect(readFileSync(join(captured, "tool_call.jsonl"), "utf8")).toBe(raw);
  });
  it("recognizes an absolute CLI path as its own module URL", () => {
    const script = join(process.cwd(), "scripts", "drive-capture-session.mjs");
    expect(isEntrypoint(pathToFileURL(script).href, script)).toBe(true);
  });

  it("keeps OpenCode plugin-load diagnostics out of comparator input", () => {
    const captured = mkdtempSync(join(tmpdir(), "hooknostic-drive-capture-"));
    // flattenCaptured writes its output beside the capture, as `<captured>-json`.
    tempDirs.push(captured, `${captured}-json`);
    writeFileSync(join(captured, "plugin-load.jsonl"), '{"hook":"plugin-load"}\n', "utf8");
    writeFileSync(join(captured, "chat.message.jsonl"), '{"hook":"chat.message","input":{}}\n', "utf8");

    expect(listCaptured(captured).sort()).toEqual(["chat.message.jsonl", "plugin-load.jsonl"]);
    const { dst, count } = flattenCaptured(captured, "opencode");
    expect(count).toBe(1);
    expect(readdirSync(dst)).toEqual(["chat.message-0.json"]);
  });

  it("unwraps a Copilot tee record to the native payload", () => {
    const captured = mkdtempSync(join(tmpdir(), "hooknostic-drive-copilot-"));
    tempDirs.push(captured, `${captured}-json`);
    const payload = { sessionId: "s", cwd: "/work", toolName: "bash", toolArgs: { command: "echo probe" } };
    writeFileSync(
      join(captured, "preToolUse.jsonl"),
      `${JSON.stringify({ at: "now", input: JSON.stringify(payload) })}\n`,
      "utf8",
    );
    const { dst, count } = flattenCaptured(captured, "copilot");
    expect(count).toBe(1);
    expect(JSON.parse(readFileSync(join(dst, "preToolUse-0.json"), "utf8"))).toEqual(payload);
  });

  it("clears a reused tee capture directory before a drive", () => {
    const captured = mkdtempSync(join(tmpdir(), "hooknostic-drive-reset-"));
    tempDirs.push(captured);
    writeFileSync(join(captured, "postToolUse.jsonl"), '{"stale":true}\n', "utf8");
    resetCaptureDir(captured);
    expect(readdirSync(captured)).toEqual([]);
  });
});

describe("the drift driver's OpenCode v2 lane", () => {
  // The launch the driver hands runProcess, built without starting the drive or
  // creating a folder: nothing here writes anywhere, the checkout least of all.
  const repo = fileURLToPath(new URL("..", import.meta.url));
  const launchedFrom = join(tmpdir(), "hooknostic-v2-launch-never-created");

  it("hands a relative --scratch to the drive as an absolute HKN_CAPTURE_ROOT, from where the driver started", () => {
    const drive = openCodeV2Drive(
      repo,
      "relative-scratch",
      { HKN_SYNTHETIC: "inherited", HKN_OPENCODE_BINARY: "/opt/opencode" },
      launchedFrom,
    );
    expect(isAbsolute(drive.env.HKN_CAPTURE_ROOT)).toBe(true);
    expect(drive.env.HKN_CAPTURE_ROOT).toBe(join(launchedFrom, "relative-scratch"));
    // The driver makes this folder and reads the drive's records from it.
    expect(drive.scratch).toBe(drive.env.HKN_CAPTURE_ROOT);
    // The drive runs in a folder inside its root, never the checkout, and the
    // script is named by absolute path.
    expect(drive.cwd).toBe(join(launchedFrom, "relative-scratch", "driver"));
    expect(drive.args).toEqual([
      "--experimental-strip-types",
      resolve(repo, ".capture/opencode-v2/drive.mjs"),
      "observe",
    ]);
    // Only what the driver hands it on purpose: the selected binary, not any other inherited name.
    expect(drive.env.HKN_OPENCODE_BINARY).toBe("/opt/opencode");
    expect(drive.env.HKN_SYNTHETIC).toBeUndefined();
    expect(existsSync(launchedFrom)).toBe(false);
    expect(existsSync(join(repo, "relative-scratch"))).toBe(false);
  });

  it("builds the drive's environment before it starts: no host preload runs in it, and no inherited raw folder reaches it", () => {
    const root = mkdtempSync(join(tmpdir(), "hooknostic-v2-runner-env-"));
    tempDirs.push(root);
    const marker = join(root, "preload-ran");
    const preload = join(root, "preload.mjs");
    writeFileSync(
      preload,
      `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "ran");\n`,
    );
    const raw = join(root, "host-raw");
    const drive = openCodeV2Drive(repo, join(root, "scratch"), {
      ...process.env,
      NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
      HKN_RAW_DIR: raw,
    });
    // A Node process started with the drive's environment, as the driver starts drive.mjs.
    const result = spawnSync(
      process.execPath,
      [
        "-e",
        "console.log(JSON.stringify(Object.keys(process.env).filter((name) => /^(node_options|hkn_raw_dir)$/i.test(name))))",
      ],
      { cwd: root, env: drive.env, encoding: "utf8" },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(marker), "the host's preload ran in the drive's process").toBe(false);
    expect(JSON.parse(result.stdout)).toEqual([]);
    expect(existsSync(raw)).toBe(false);
  });

  // The ripgrep folder as the drive reads it: any spelling on Windows, the exact
  // name elsewhere, where Hkn_Ripgrep_Dir is another variable.
  it.each([
    ["win32", "Hkn_Ripgrep_Dir", true],
    ["linux", "Hkn_Ripgrep_Dir", false],
    ["darwin", "Hkn_Ripgrep_Dir", false],
    ["linux", "HKN_RIPGREP_DIR", true],
  ])("reads the ripgrep folder on %s from %s: %s", (platform, name, read) => {
    const drive = openCodeV2Drive(repo, "relative-scratch", { [name]: "rg" }, launchedFrom, platform);
    expect(drive.env.HKN_RIPGREP_DIR).toBe(read ? join(launchedFrom, "rg") : undefined);
  });

  it("starts the drive with only its own record root, whatever spelling an inherited selector has", () => {
    const root = mkdtempSync(join(tmpdir(), "hooknostic-v2-launch-"));
    tempDirs.push(root);
    const inherited = join(root, "inherited");
    const drive = openCodeV2Drive(
      repo,
      join(root, "scratch"),
      {
        ...process.env,
        hkn_capture_root: inherited,
        Hkn_Capture_Dir: inherited,
        HKN_PLAYBACK_ARTIFACT_DIR: inherited,
        hkn_playback_artifact_dir: inherited,
        HKN_RIPGREP_DIR: "relative-ripgrep",
      },
      root,
    );
    mkdirSync(drive.cwd, { recursive: true });
    // What the started process receives: its working folder and its record
    // and ripgrep settings, names only from these families.
    const seen = JSON.parse(
      execFileSync(
        process.execPath,
        [
          "-e",
          "process.stdout.write(JSON.stringify({ cwd: process.cwd(), env: Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(HKN_CAPTURE|HKN_PLAYBACK_ARTIFACT|HKN_RIPGREP)/i.test(k))) }))",
        ],
        { cwd: drive.cwd, env: drive.env, encoding: "utf8" },
      ),
    );
    expect(realpathSync.native(seen.cwd)).toBe(realpathSync.native(join(root, "scratch", "driver")));
    expect(seen.env).toEqual({
      HKN_CAPTURE_ROOT: join(root, "scratch"),
      HKN_RIPGREP_DIR: join(root, "relative-ripgrep"),
    });
  });

  /**
   * A start that does what drive.mjs does with its root: a fresh run folder
   * under HKN_CAPTURE_ROOT, printed, with `events` (if any) in its captured/.
   */
  const fakeDrive = (events) => async (started) => {
    const run = mkdtempSync(join(started.env.HKN_CAPTURE_ROOT, "hooknostic-v2-"));
    if (events !== undefined) {
      mkdirSync(join(run, "captured"));
      writeFileSync(
        join(run, "captured", "events.jsonl"),
        events.map((event) => `${JSON.stringify(event)}\n`).join(""),
      );
    }
    return { code: 0, stdout: `${JSON.stringify({ root: run, effect: "observe" })}\n` };
  };

  /** A reused caller's root: a file of the caller's under captured/, and an earlier run's events there and in a run folder. */
  function reusedRoot() {
    const root = mkdtempSync(join(tmpdir(), "hooknostic-v2-reused-"));
    tempDirs.push(root);
    const caller = join(root, "scratch");
    mkdirSync(join(caller, "captured"), { recursive: true });
    writeFileSync(join(caller, "captured", "caller.txt"), "the caller's\n");
    writeFileSync(join(caller, "captured", "events.jsonl"), '{"hook":"earlier-run"}\n');
    mkdirSync(join(caller, "hooknostic-v2-earlier", "captured"), { recursive: true });
    writeFileSync(join(caller, "hooknostic-v2-earlier", "captured", "events.jsonl"), '{"hook":"earlier-run"}\n');
    return { root, caller };
  }

  it("reads no session from a reused root when this run's tee writes nothing, and deletes nothing there", async () => {
    const { root, caller } = reusedRoot();
    const drive = openCodeV2Drive(repo, caller, {}, root);
    const silent = await runV2Drive(drive, fakeDrive(undefined));
    expect(silent.events).toEqual([]);
    expect(readFileSync(join(caller, "captured", "caller.txt"), "utf8")).toBe("the caller's\n");
    expect(readFileSync(join(caller, "captured", "events.jsonl"), "utf8")).toBe('{"hook":"earlier-run"}\n');
  });

  it("reads only the run folder the drive printed", async () => {
    const { root, caller } = reusedRoot();
    const drive = openCodeV2Drive(repo, caller, {}, root);
    const recorded = await runV2Drive(drive, fakeDrive([{ hook: "this-run" }]));
    expect(recorded.events).toEqual([{ hook: "this-run" }]);
    // By real location: on macOS the temp folder is reached through /var -> /private/var.
    expect(realpathSync.native(dirname(recorded.root))).toBe(realpathSync.native(caller));
  });

  it("reads nothing from a printed root outside the caller's, or from a drive that failed", async () => {
    const { root, caller } = reusedRoot();
    const elsewhere = mkdtempSync(join(tmpdir(), "hooknostic-v2-elsewhere-"));
    tempDirs.push(elsewhere);
    mkdirSync(join(elsewhere, "captured"));
    writeFileSync(join(elsewhere, "captured", "events.jsonl"), '{"hook":"elsewhere"}\n');
    const drive = openCodeV2Drive(repo, caller, {}, root);
    const outside = await runV2Drive(drive, async () => ({
      code: 0,
      stdout: `${JSON.stringify({ root: elsewhere })}\n`,
    }));
    expect(outside.events).toEqual([]);
    const failed = await runV2Drive(drive, async (started) => ({
      ...(await fakeDrive([{ hook: "x" }])(started)),
      code: 1,
    }));
    expect(failed.events).toEqual([]);
  });

  it("gives each run a fresh folder inside the caller's root, and touches nothing the caller placed", () => {
    const { caller } = reusedRoot();
    const first = freshRunFolder(caller, "claude");
    const second = freshRunFolder(caller, "claude");
    expect(first).not.toBe(second);
    for (const run of [first, second]) {
      expect(dirname(run)).toBe(realpathSync.native(caller));
      expect(readdirSync(run)).toEqual([]);
    }
    expect(readFileSync(join(caller, "captured", "caller.txt"), "utf8")).toBe("the caller's\n");
  });
  it("names each tee's own sink, OpenCode v1's beside its plugin", () => {
    const scratch = join(tmpdir(), "hooknostic-sink-never-created");
    expect(captureSink("opencode", scratch)).toBe(join(scratch, ".opencode", "plugins", "captured"));
    for (const harness of ["claude", "codex", "copilot", "pi", "opencode-v2"]) {
      expect(captureSink(harness, scratch)).toBe(join(scratch, "captured"));
    }
  });

  it("keeps an absolute --scratch as given", () => {
    const scratch = join(tmpdir(), "hooknostic-v2-scratch-never-created");
    const drive = openCodeV2Drive(repo, scratch, {}, launchedFrom);
    expect(drive.env.HKN_CAPTURE_ROOT).toBe(scratch);
    expect(drive.scratch).toBe(scratch);
  });
});
