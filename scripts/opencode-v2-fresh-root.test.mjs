// .capture/opencode-v2/drive.mjs works in a fresh run folder under the
// caller's root (HKN_CAPTURE_ROOT), every run: it packs into and installs from
// that folder only, and nothing the caller placed is read or touched. No
// OpenCode runs here: Node stands in for it (HKN_OPENCODE_BINARY), so the
// drive's package steps run for real and its harness step fails at once.
// Stand-ins for every harness name go first on PATH and record any lookup
// that reaches them; none may.
import { spawnSync } from "node:child_process";
import {
  chmodSync,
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
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

const repo = fileURLToPath(new URL("..", import.meta.url));
const drive = join(repo, ".capture", "opencode-v2", "drive.mjs");
const temp = [];
afterAll(() => {
  for (const dir of temp) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

/** A folder of stand-ins for every harness name, each appending its name to `log` and failing. */
function tripwire(root, log) {
  const bin = join(root, "tripwire");
  mkdirSync(bin);
  for (const name of ["claude", "codex", "copilot", "opencode", "opencode2", "pi"]) {
    if (process.platform === "win32") {
      writeFileSync(join(bin, `${name}.cmd`), `@echo ${name}>>"${log}"\r\n@exit /b 1\r\n`);
    } else {
      writeFileSync(join(bin, name), `#!/bin/sh\necho ${name} >> '${log}'\nexit 1\n`);
      chmodSync(join(bin, name), 0o755);
    }
  }
  return bin;
}

describe("the v2 drive's run folder", () => {
  it("packs into and installs from a fresh folder under the caller's root, and leaves the caller's files alone", () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "hooknostic-v2-fresh-")));
    temp.push(root);
    const caller = join(root, "caller");
    mkdirSync(join(caller, "captured"), { recursive: true });
    // The caller's own file, an earlier run's events, and an earlier tarball
    // that sorts first: none may be read, installed or touched.
    writeFileSync(join(caller, "captured", "caller.txt"), "the caller's\n");
    writeFileSync(join(caller, "captured", "events.jsonl"), '{"hook":"earlier-run"}\n');
    writeFileSync(join(caller, "aaa-stale.tgz"), "not a tarball\n");
    const log = join(root, "tripwire.log");
    // A recorder named in HKN_STAND_IN_PRELOAD, as a person might have it set:
    // no launch reads that variable, so no child (pnpm, npm, the Node standing
    // in for OpenCode) runs it.
    const marker = join(root, "recorder-ran");
    const recorder = join(root, "recorder.mjs");
    writeFileSync(
      recorder,
      `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(marker)}, process.argv[1] + "\\n");\n`,
    );
    const pathName = Object.keys(process.env).find((name) => name.toUpperCase() === "PATH") ?? "PATH";
    const result = spawnSync(process.execPath, ["--experimental-strip-types", drive, "package"], {
      cwd: root,
      encoding: "utf8",
      timeout: 120_000,
      env: {
        ...process.env,
        [pathName]: `${tripwire(root, log)}${delimiter}${process.env[pathName] ?? ""}`,
        HKN_OPENCODE_BINARY: process.execPath,
        HKN_CAPTURE_ROOT: caller,
        HOOKNOSTIC_PLAYBACK: "",
        HKN_STAND_IN_PRELOAD: recorder,
      },
    });
    const output = result.stdout + result.stderr;
    const printed = JSON.parse(result.stdout.split(/\r?\n/).find((line) => line.startsWith('{"root"')) ?? "null");
    expect(printed, output).not.toBeNull();
    // A new folder directly under the caller's root, never the root itself.
    expect(dirname(printed.root)).toBe(caller);
    expect(printed.root).not.toBe(caller);
    // The run's own tarball, packed there and installed from there.
    expect(readdirSync(printed.root).filter((name) => name.endsWith(".tgz"))).toEqual([
      "hooknostic-probe-v2-1.0.0.tgz",
    ]);
    const installed = join(printed.root, "relocated", "node_modules", "@hooknostic-probe");
    expect(existsSync(installed), output.slice(-3000)).toBe(true);
    // The caller's files, as they were; no record of this run among them.
    expect(readFileSync(join(caller, "captured", "caller.txt"), "utf8")).toBe("the caller's\n");
    expect(readFileSync(join(caller, "captured", "events.jsonl"), "utf8")).toBe('{"hook":"earlier-run"}\n');
    expect(readFileSync(join(caller, "aaa-stale.tgz"), "utf8")).toBe("not a tarball\n");
    expect(readdirSync(caller).sort()).toEqual(
      ["aaa-stale.tgz", "captured", printed.root.slice(caller.length + 1)].sort(),
    );
    expect(existsSync(log) ? readFileSync(log, "utf8") : "", "a harness name was looked up on PATH").toBe("");
    expect(
      existsSync(marker) ? readFileSync(marker, "utf8") : "",
      "a launched child ran HKN_STAND_IN_PRELOAD's recorder",
    ).toBe("");
  }, 150_000);
});
