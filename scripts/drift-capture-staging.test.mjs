// harness-watch's drift records: stage-drift-capture.mjs (as the container's
// user) and collect-drift-capture.mjs (on the host), with the evidence each
// harness's tee leaves.
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { collectDriftCapture, recordEvidence } from "./collect-drift-capture.mjs";
import { claimCaptureManifest, writeCaptureManifest } from "./drive-capture-session-utils.mjs";
import { stageDriftCapture } from "./stage-drift-capture.mjs";

const temp = [];
afterAll(() => {
  for (const dir of temp) rmSync(dir, { recursive: true, force: true });
});
const tempDir = () => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "hooknostic-drift-staging-")));
  temp.push(dir);
  return dir;
};

/** A run's capture folder under `root`/drift, named in a manifest there. */
function run(root, files) {
  const drift = join(root, "drift");
  const captured = join(drift, "claude", "claude-run", "captured");
  mkdirSync(captured, { recursive: true });
  for (const [name, text] of Object.entries(files)) writeFileSync(join(captured, name), text);
  const manifest = claimCaptureManifest(join(drift, "manifest.json"));
  writeCaptureManifest(manifest, "claude", captured);
  return { drift, captured, manifest };
}

describe("staging a drift run's records", () => {
  it("copies only the capture folder's regular files, readable to another user", () => {
    const root = tempDir();
    const { drift, captured, manifest } = run(root, { "SessionStart.jsonl": "{}\n" });
    mkdirSync(join(captured, "nested"));
    writeFileSync(join(captured, "nested", "hidden.jsonl"), "{}\n");
    const staging = join(drift, "staged");
    const result = stageDriftCapture(manifest, drift, staging);
    expect(result).toMatchObject({ status: "staged", files: ["SessionStart.jsonl"], skipped: 1 });
    expect(readdirSync(staging)).toEqual(["SessionStart.jsonl"]);
    if (process.platform !== "win32") {
      expect(statSync(staging).mode & 0o777).toBe(0o755);
      expect(statSync(join(staging, "SessionStart.jsonl")).mode & 0o777).toBe(0o644);
    }
  });

  it("refuses a capture folder outside the root, and an existing staging folder; stages nothing without a manifest", () => {
    const root = tempDir();
    const { drift, manifest } = run(root, { "SessionStart.jsonl": "{}\n" });
    // A root that exists but does not hold the capture folder.
    const other = join(root, "other");
    mkdirSync(other);
    expect(() => stageDriftCapture(manifest, other, join(root, "s1"))).toThrow(/is not inside/);
    // Only a plainly named folder directly in the root.
    expect(() => stageDriftCapture(manifest, drift, join(drift, "claude", "nested"))).toThrow(/plainly named/);
    expect(() => stageDriftCapture(manifest, drift, join(drift, "-dash"))).toThrow(/plainly named/);
    mkdirSync(join(drift, "taken"));
    expect(() => stageDriftCapture(manifest, drift, join(drift, "taken"))).toThrow(/exists/);
    expect(stageDriftCapture(join(drift, "none.json"), drift, join(drift, "s2"))).toMatchObject({ status: "nothing" });
    const claimed = claimCaptureManifest(join(drift, "empty.json"));
    expect(stageDriftCapture(claimed, drift, join(drift, "s3"))).toMatchObject({ status: "nothing" });
  });
});

describe("what counts as a drift run's records", () => {
  const dir = (files) => {
    const path = join(tempDir(), "records");
    mkdirSync(path);
    for (const [name, text] of Object.entries(files)) writeFileSync(join(path, name), text);
    return path;
  };

  it.each(["claude", "codex", "copilot", "pi"])("is a non-empty <event>.jsonl for %s", (harness) => {
    expect(recordEvidence(harness, dir({ "SessionStart.jsonl": "{}\n" }))).toEqual(["SessionStart.jsonl"]);
    expect(recordEvidence(harness, dir({ "SessionStart.jsonl": "" }))).toEqual([]);
    expect(recordEvidence(harness, dir({ "notes.txt": "x" }))).toEqual([]);
  });

  it("is a non-empty hook record other than plugin-load.jsonl for opencode-v1", () => {
    expect(recordEvidence("opencode-v1", dir({ "plugin-load.jsonl": "{}\n" }))).toEqual([]);
    expect(recordEvidence("opencode-v1", dir({ "plugin-load.jsonl": "{}\n", "chat.message.jsonl": "{}\n" }))).toEqual([
      "chat.message.jsonl",
    ]);
  });

  it("is a non-empty events.jsonl for opencode-v2", () => {
    expect(recordEvidence("opencode-v2", dir({ "events.jsonl": "{}\n" }))).toEqual(["events.jsonl"]);
    expect(recordEvidence("opencode-v2", dir({ "events.jsonl": "" }))).toEqual([]);
    expect(recordEvidence("opencode-v2", dir({ "other.jsonl": "{}\n" }))).toEqual([]);
  });

  it("is collected from staging into a new folder only", () => {
    const staging = dir({ "events.jsonl": "{}\n" });
    const out = join(tempDir(), "out");
    expect(collectDriftCapture("opencode-v2", staging, out)).toEqual({
      copied: ["events.jsonl"],
      evidence: ["events.jsonl"],
    });
    expect(() => collectDriftCapture("opencode-v2", staging, out)).toThrow(/exists/);
    expect(collectDriftCapture("opencode-v2", join(staging, "missing"), join(tempDir(), "o2"))).toEqual({
      copied: [],
      evidence: [],
    });
  });
});
