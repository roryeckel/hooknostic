// scripts/copy-drift-capture.mjs: harness-watch's copy of one drift
// invocation's raw captures, from the folder the driver exported.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { copyDriftCapture } from "./copy-drift-capture.mjs";
import { CAPTURE_EXPORT, clearCaptureExport, writeCaptureExport } from "./drive-capture-session-utils.mjs";

const temp = [];
afterAll(() => {
  for (const dir of temp) rmSync(dir, { recursive: true, force: true });
});
const tempDir = () => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "hooknostic-copy-capture-")));
  temp.push(dir);
  return dir;
};

describe("copyDriftCapture", () => {
  it("copies the exported folder only", () => {
    const root = tempDir();
    const scratch = join(root, "scratch");
    for (const run of ["claude-older", "claude-this"]) mkdirSync(join(scratch, run, "captured"), { recursive: true });
    writeFileSync(join(scratch, "claude-older", "captured", "earlier.jsonl"), "{}\n");
    writeFileSync(join(scratch, "claude-this", "captured", "this-run.jsonl"), "{}\n");
    writeCaptureExport(scratch, "claude", join(scratch, "claude-this", "captured"));
    expect(copyDriftCapture(scratch, join(root, "out"))).toBe(join(scratch, "claude-this", "captured"));
    expect(readdirSync(join(root, "out"))).toEqual(["this-run.jsonl"]);
  });

  it("copies nothing when no folder is exported, or the exported one was never made", () => {
    const root = tempDir();
    const scratch = join(root, "scratch");
    mkdirSync(join(scratch, "claude-older", "captured"), { recursive: true });
    expect(copyDriftCapture(scratch, join(root, "none"))).toBeUndefined();
    mkdirSync(join(scratch, "claude-this"));
    writeCaptureExport(scratch, "claude", join(scratch, "claude-this", "captured"));
    expect(copyDriftCapture(scratch, join(root, "unmade"))).toBeUndefined();
    expect(existsSync(join(root, "unmade"))).toBe(false);
    clearCaptureExport(scratch);
    expect(existsSync(join(scratch, CAPTURE_EXPORT))).toBe(false);
  });

  it("refuses an export that names a folder outside the scratch folder, and an existing destination", () => {
    const root = tempDir();
    const scratch = join(root, "scratch");
    mkdirSync(join(root, "elsewhere"), { recursive: true });
    mkdirSync(scratch, { recursive: true });
    writeFileSync(join(scratch, CAPTURE_EXPORT), JSON.stringify({ harness: "claude", captured: "../elsewhere" }));
    expect(() => copyDriftCapture(scratch, join(root, "out"))).toThrow(/not inside/);
    expect(() => writeCaptureExport(scratch, "claude", join(root, "elsewhere"))).toThrow(/not inside/);
    mkdirSync(join(root, "taken"));
    expect(() => copyDriftCapture(scratch, join(root, "taken"))).toThrow(/exists/);
  });
});
