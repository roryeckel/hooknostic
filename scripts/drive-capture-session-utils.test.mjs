import {
  existsSync,
  linkSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import {
  flattenCaptured,
  isEntrypoint,
  listCaptured,
  OPENCODE_V2_RUN_FILE,
  openCodeV2Drive,
  openCodeV2Run,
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

  it("resolves a relative --scratch from where the driver started, and names no case root yet", () => {
    const drive = openCodeV2Drive(repo, "relative-scratch", { HKN_SYNTHETIC: "kept" }, launchedFrom);
    expect(isAbsolute(drive.scratch)).toBe(true);
    expect(drive.scratch).toBe(join(launchedFrom, "relative-scratch"));
    // Each run's case root is a fresh folder under it (openCodeV2Run).
    expect(drive.env.HKN_CAPTURE_ROOT).toBeUndefined();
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
    expect(drive.scratch).toBe(scratch);
  });

  // The marker is published by an exclusive new file renamed over its name,
  // so a link already at that name is replaced, never written through.
  it.for(["symbolic link", "hard link"])(
    "publishes the run marker over a %s at its name without writing through it",
    (kind, ctx) => {
      const scratch = mkdtempSync(join(tmpdir(), "hooknostic-v2-marker-"));
      const outside = mkdtempSync(join(tmpdir(), "hooknostic-v2-marker-outside-"));
      try {
        const target = join(outside, "target.txt");
        writeFileSync(target, "outside\n");
        const marker = join(scratch, OPENCODE_V2_RUN_FILE);
        try {
          if (kind === "symbolic link") symlinkSync(target, marker, "file");
          else linkSync(target, marker);
        } catch (error) {
          ctx.skip(`this host cannot create a ${kind} (${error.code})`);
        }
        const run = openCodeV2Run(openCodeV2Drive(repo, scratch, {}, launchedFrom));
        expect(readFileSync(target, "utf8"), "the outside file").toBe("outside\n");
        const stat = lstatSync(marker);
        expect(stat.isFile() && !stat.isSymbolicLink(), "a regular file").toBe(true);
        expect(stat.nlink).toBe(1);
        expect(readFileSync(marker, "utf8")).toBe(`${basename(run.root)}\n`);
      } finally {
        rmSync(scratch, { recursive: true, force: true });
        rmSync(outside, { recursive: true, force: true });
      }
    },
  );

  it("gives each run a fresh, empty case root of its own under --scratch, and hands it to the drive", () => {
    const scratch = mkdtempSync(join(tmpdir(), "hooknostic-v2-runs-"));
    try {
      // A run before this one left its root; the next run never reuses it.
      const drive = openCodeV2Drive(repo, scratch, { HKN_SYNTHETIC: "kept" }, launchedFrom);
      const first = openCodeV2Run(drive);
      writeFileSync(join(first.root, "phases.jsonl"), "an earlier run's\n");
      const second = openCodeV2Run(drive);
      for (const run of [first, second]) {
        expect(dirname(run.root)).toBe(scratch);
        expect(basename(run.root)).toMatch(/^opencode-v2-run-/);
        expect(run.env.HKN_CAPTURE_ROOT).toBe(run.root);
        expect(run.env.HKN_SYNTHETIC).toBe("kept");
      }
      expect(second.root).not.toBe(first.root);
      expect(readdirSync(second.root)).toEqual([]);
      // The scratch folder names the run reported last, by its name there.
      expect(readFileSync(join(scratch, OPENCODE_V2_RUN_FILE), "utf8")).toBe(`${basename(second.root)}\n`);
      // The earlier root is left as it was.
      expect(readFileSync(join(first.root, "phases.jsonl"), "utf8")).toBe("an earlier run's\n");
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});
