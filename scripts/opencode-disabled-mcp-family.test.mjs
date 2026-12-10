// .capture/opencode-disabled-mcp/drive.mjs `v1` runs `debug config`, which on
// OpenCode 2.x starts a detached `serve --service` that outlives it. The mode
// refuses any build but 1.x before it runs anything but `--version`. No
// OpenCode runs here: Node stands in for it, reporting its own version, and a
// preload records any run whose script is `debug`, as `debug config` is.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
    const log = join(dir, "debug-config.log");
    const recorder = join(dir, "recorder.cjs");
    writeFileSync(
      recorder,
      `if (process.argv.slice(1).some((arg) => /(^|[\\\\/])debug$/.test(arg))) require("node:fs").appendFileSync(${JSON.stringify(log)}, process.argv.join(" ") + "\\n");\n`,
    );
    const result = spawnSync(process.execPath, [join(repo, ".capture", "opencode-disabled-mcp", "drive.mjs"), "v1"], {
      cwd: dir,
      encoding: "utf8",
      timeout: 60_000,
      env: {
        ...process.env,
        HKN_OPENCODE_BINARY: process.execPath,
        HKN_CAPTURE_ARTIFACT_DIR: dir,
        NODE_OPTIONS: `--require ${JSON.stringify(recorder)}`,
      },
    });
    expect(existsSync(log), "drive.mjs ran debug config on a build that is not 1.x").toBe(false);
    expect(result.status, result.stdout + result.stderr).not.toBe(0);
    expect(result.stderr).toContain("v1 runs `debug config` on OpenCode 1.x only");
  }, 90_000);
});
