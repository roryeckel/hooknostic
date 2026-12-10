// Every capture runner that starts OpenCode runs it on its own settings and in
// its own homes: none of the host's OPENCODE* variables, and data, state and
// cache homes in its scratch folder (.capture/README.md). Each case runs one
// runner as an OpenCode host would run it, with:
// - an OPENCODE_CONFIG that OpenCode v1 rejects, as an OpenChamber session
//   passes down (in lower case on Windows, where a child reads any spelling
//   and a case-sensitive strip misses it);
// - HOME, USERPROFILE and every XDG home pointed at a sentinel folder.
// A case fails if the runner fails, if OpenCode reports the host configuration
// invalid, or if OpenCode made a folder in the sentinel.
//
// The runners drive the real harness against the loopback model, so the cases
// run only for an OpenCode lane, like the playback suites:
//   HOOKNOSTIC_PLAYBACK=opencode-v1, with that build first on PATH;
//   HOOKNOSTIC_PLAYBACK=opencode-v2.
// Either way HKN_OPENCODE_BINARY names the native binary of the build under
// test, which runners that start it without a shell need.
// TEMP points into a folder each case removes, so the roots the runners keep
// for inspection go with it.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { opencodeHarness } from "../packages/adapter-opencode/src/harness.ts";

const repo = fileURLToPath(new URL("..", import.meta.url));
const lane = process.env["HOOKNOSTIC_PLAYBACK"];
const family = lane === "opencode" || lane === "opencode-v1" ? "v1" : lane === "opencode-v2" ? "v2" : undefined;
const binary = process.env["HKN_OPENCODE_BINARY"];
const RUNNER_TIMEOUT_MS = 240_000;

const cleanup = [];
// A case's TEMP holds the native module OpenCode's runtime extracts and keeps
// loaded, which Windows releases a moment after the process tree is killed. The
// promise rm retries the EPERM that leaves; rmSync gave up at once.
afterEach(async () => {
  for (const path of cleanup.splice(0))
    await rm(path, { recursive: true, force: true, maxRetries: 30, retryDelay: 250 });
}, 180_000);

/** Every folder named `opencode` under `root`: what OpenCode makes in a home it uses. */
function opencodeFolders(root, depth = 6) {
  const found = [];
  const walk = (dir, level) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const path = join(dir, entry.name);
      if (entry.name === "opencode") found.push(path.slice(root.length + 1));
      else if (level < depth) walk(path, level + 1);
    }
  };
  walk(root, 0);
  return found.sort();
}

/** Entries a runner adds to a git-ignored `captured` folder of the checkout, removed with the case. */
function capturedBy(runner) {
  const dir = join(repo, ".capture", runner, "captured");
  const before = new Set(existsSync(dir) ? readdirSync(dir) : []);
  return () => {
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir)) if (!before.has(name)) cleanup.push(join(dir, name));
  };
}

/**
 * Runs `args` (a runner and its arguments; a function receives the case's work
 * folder) under a hostile host, with `extra` (likewise) added to its
 * environment. Returns what to assert.
 */
function runAsHosted(args, extra = () => ({})) {
  const root = mkdtempSync(join(tmpdir(), "hooknostic-capture-runner-"));
  cleanup.push(root);
  const sentinel = join(root, "host");
  const temp = join(root, "temp");
  const work = join(root, "work");
  for (const dir of [sentinel, temp, work]) mkdirSync(dir, { recursive: true });
  const config = join(root, "opencode.managed.json");
  writeFileSync(config, JSON.stringify({ skills: [join(root, "skills")] }));
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => name.toUpperCase() !== "OPENCODE_CONFIG"),
  );
  Object.assign(env, {
    HOME: join(sentinel, "home"),
    USERPROFILE: join(sentinel, "home"),
    XDG_CONFIG_HOME: join(sentinel, "config"),
    XDG_DATA_HOME: join(sentinel, "data"),
    XDG_STATE_HOME: join(sentinel, "state"),
    XDG_CACHE_HOME: join(sentinel, "cache"),
    TEMP: temp,
    TMP: temp,
    TMPDIR: temp,
    HOOKNOSTIC_PLAYBACK_VERSION: process.env["HOOKNOSTIC_PLAYBACK_VERSION"] ?? opencodeHarness.referenceVersion,
    [process.platform === "win32" ? "opencode_config" : "OPENCODE_CONFIG"]: config,
    ...extra(work),
  });
  mkdirSync(env.HOME, { recursive: true });
  const resolved = args.map((arg) => (typeof arg === "function" ? arg(work) : arg));
  const result = spawnSync(process.execPath, ["--experimental-strip-types", ...resolved], {
    cwd: repo,
    env,
    encoding: "utf8",
    timeout: RUNNER_TIMEOUT_MS,
    maxBuffer: 64 * 1024 * 1024,
  });
  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  return {
    status: result.status,
    output,
    rejected: /Configuration is invalid|is not valid JSON/.test(output),
    made: opencodeFolders(sentinel),
  };
}

function expectHostedRun(run) {
  expect({ status: run.status, rejected: run.rejected, made: run.made }, run.output.slice(-4000)).toEqual({
    status: 0,
    rejected: false,
    made: [],
  });
}

const runnerTimeout = RUNNER_TIMEOUT_MS + 30_000;
// shell-dialects writes its records under HKN_CAPTURE_ROOT, set to the case's
// work folder; opencode-notice and skill-invocation write to a git-ignored
// `captured` folder of the checkout, and the case removes what they added.

describe.skipIf(family !== "v1")("OpenCode v1 capture runners, run as an OpenCode host would", () => {
  it("names the native binary of the build under test", () => {
    expect(binary, "HKN_OPENCODE_BINARY").toBeTruthy();
  });

  it.each([
    ["opencode-turn-fields", [".capture/opencode-turn-fields/drive.mjs"]],
    ["opencode-dispose", [".capture/opencode-dispose/drive.mjs", "await"]],
    ["skill-directory", [".capture/skill-directory/drive.mjs", "opencode-v1"]],
    ["opencode-permission", [".capture/opencode-permission/run-capture.mjs", "observe", "20000"]],
    ["shell-dialects", [".capture/shell-dialects/drive.mjs", "opencode-v1"]],
  ])(
    "%s",
    (runner, args) => {
      expectHostedRun(runAsHosted(args, (work) => (runner === "shell-dialects" ? { HKN_CAPTURE_ROOT: work } : {})));
    },
    runnerTimeout,
  );

  it.each([
    ["opencode-notice", [".capture/opencode-notice/drive.mjs", "v1", "run"]],
    ["skill-invocation", [".capture/skill-invocation/drive.mjs", "opencode-v1", "--case=baseline"]],
  ])(
    "%s",
    (runner, args) => {
      const collect = capturedBy(runner);
      try {
        // skill-invocation names its binary in HKN_SKILL_HARNESS_BINARY, the build under test.
        expectHostedRun(
          runAsHosted(args, () => (runner === "skill-invocation" ? { HKN_SKILL_HARNESS_BINARY: binary } : {})),
        );
      } finally {
        collect();
      }
    },
    runnerTimeout,
  );
});

describe.skipIf(family !== "v2")("OpenCode v2 capture runners, run as an OpenCode host would", () => {
  it("names the native binary of the build under test", () => {
    expect(binary, "HKN_OPENCODE_BINARY").toBeTruthy();
  });

  it.each([
    ["opencode-dispose v2", [".capture/opencode-dispose/drive-v2.mjs", "standalone"]],
    ["skill-directory", [".capture/skill-directory/drive.mjs", "opencode-v2"]],
    ["opencode-v2-plugin-stderr", [".capture/opencode-v2-plugin-stderr/drive.mjs", "standalone"]],
    ["opencode-v2-plugin-throw", [".capture/opencode-v2-plugin-throw/drive.mjs", "run:none", "serve-allow:none"]],
    [
      "opencode-v2-audit session-get",
      [".capture/opencode-v2-audit/session-get/probe.mjs", () => binary, "baseline", (work) => work],
    ],
    ["opencode-disabled-mcp", [".capture/opencode-disabled-mcp/drive.mjs", "shape", "content"]],
    ["shell-dialects", [".capture/shell-dialects/drive.mjs", "opencode-v2"]],
  ])(
    "%s",
    (runner, args) => {
      expectHostedRun(runAsHosted(args, (work) => (runner === "shell-dialects" ? { HKN_CAPTURE_ROOT: work } : {})));
    },
    runnerTimeout,
  );

  it.each([
    ["opencode-notice", [".capture/opencode-notice/drive.mjs", "v2", "run"]],
    ["skill-invocation", [".capture/skill-invocation/drive.mjs", "opencode-v2", "--case=baseline"]],
  ])(
    "%s",
    (runner, args) => {
      const collect = capturedBy(runner);
      try {
        // skill-invocation names its binary in HKN_SKILL_HARNESS_BINARY, the build under test.
        expectHostedRun(
          runAsHosted(args, () => (runner === "skill-invocation" ? { HKN_SKILL_HARNESS_BINARY: binary } : {})),
        );
      } finally {
        collect();
      }
    },
    runnerTimeout,
  );
});
