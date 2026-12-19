// .capture/opencode-disabled-mcp/drive.mjs `v1` runs `debug config`, which on
// OpenCode 2.x starts a detached `serve --service` that outlives it. The mode
// refuses any build but 1.x before it runs anything but `--version`. No
// OpenCode runs here: Node stands in for it, reporting its own version.
//
// The drive starts its harness in a launch that removes NODE_OPTIONS
// (scripts/isolated-launch.mjs), so no preload can watch the stand-in. What
// the disk shows instead: the v1 path makes one folder per control in the
// run's root before it runs `debug config`, so a refusal leaves only the
// version probe's folder there.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

const repo = fileURLToPath(new URL("..", import.meta.url));
const temp = [];
afterAll(() => {
  for (const dir of temp) rmSync(dir, { recursive: true, force: true });
});

describe("opencode-disabled-mcp v1", () => {
  it("refuses a build that is not OpenCode 1.x before it runs debug config", () => {
    const dir = mkdtempSync(join(tmpdir(), "hooknostic-disabled-mcp-family-"));
    temp.push(dir);
    const result = spawnSync(process.execPath, [join(repo, ".capture", "opencode-disabled-mcp", "drive.mjs"), "v1"], {
      cwd: dir,
      encoding: "utf8",
      timeout: 60_000,
      env: {
        ...process.env,
        HKN_OPENCODE_BINARY: process.execPath,
        HKN_CAPTURE_ARTIFACT_DIR: dir,
      },
    });
    expect(result.status, result.stdout + result.stderr).not.toBe(0);
    expect(result.stderr).toContain("v1 runs `debug config` on OpenCode 1.x only");
    const roots = readdirSync(dir).filter((name) => name.startsWith("hooknostic-disabled-mcp-"));
    expect(roots).toHaveLength(1);
    // Only the version probe's folder: no control was prepared, so none ran.
    expect(readdirSync(join(dir, roots[0]))).toEqual(["version"]);
  }, 90_000);
});
