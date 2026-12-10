import { execFileSync } from "node:child_process";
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
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import {
  flattenCaptured,
  isEntrypoint,
  listCaptured,
  openCodeV2Drive,
  resetCaptureDir,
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
    const drive = openCodeV2Drive(repo, "relative-scratch", { HKN_SYNTHETIC: "kept" }, launchedFrom);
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
    expect(drive.env.HKN_SYNTHETIC).toBe("kept");
    expect(existsSync(launchedFrom)).toBe(false);
    expect(existsSync(join(repo, "relative-scratch"))).toBe(false);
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

  it("keeps an absolute --scratch as given", () => {
    const scratch = join(tmpdir(), "hooknostic-v2-scratch-never-created");
    const drive = openCodeV2Drive(repo, scratch, {}, launchedFrom);
    expect(drive.env.HKN_CAPTURE_ROOT).toBe(scratch);
    expect(drive.scratch).toBe(scratch);
  });
});
