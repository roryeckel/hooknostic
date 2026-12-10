import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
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
    // The drive runs in the checkout, where the relative path would name another folder.
    expect(drive.cwd).toBe(repo);
    expect(drive.args).toEqual(["--experimental-strip-types", join(repo, ".capture/opencode-v2/drive.mjs"), "observe"]);
    expect(drive.env.HKN_SYNTHETIC).toBe("kept");
    expect(existsSync(launchedFrom)).toBe(false);
    expect(existsSync(join(repo, "relative-scratch"))).toBe(false);
  });

  it("keeps an absolute --scratch as given", () => {
    const scratch = join(tmpdir(), "hooknostic-v2-scratch-never-created");
    const drive = openCodeV2Drive(repo, scratch, {}, launchedFrom);
    expect(drive.env.HKN_CAPTURE_ROOT).toBe(scratch);
    expect(drive.scratch).toBe(scratch);
  });
});
