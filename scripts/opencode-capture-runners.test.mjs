// Every capture runner that starts OpenCode runs it on its own settings and in
// its own homes: none of the host's OPENCODE* variables, and data, state and
// cache homes in its scratch folder (.capture/README.md). Each case runs one
// runner as an OpenCode host would run it, with:
// - an OPENCODE_CONFIG that OpenCode v1 rejects, as an OpenChamber session
//   passes down (in lower case on Windows, where a child reads any spelling
//   and a case-sensitive strip misses it);
// - HOME, USERPROFILE, APPDATA, LOCALAPPDATA and every XDG home pointed at a
//   sentinel folder.
// A case fails if the runner fails, if OpenCode reports the host configuration
// invalid, or if anything wrote a file in the sentinel but npm's own cache
// (the runners' plugin-dependency install keeps that one on purpose).
//
// A runner that keeps records gets a private output folder (`--out`) in the
// case's own work folder, and the case fails if the runner touched the
// checkout's records: its committed evidence, or its git-ignored captured/
// folder, where another capture may be running. Nothing in the checkout is
// deleted by a case.
//
// The runners drive the real harness against the loopback model, so the cases
// run only for an OpenCode lane, like the playback suites:
//   HOOKNOSTIC_PLAYBACK=opencode-v1, with that build first on PATH;
//   HOOKNOSTIC_PLAYBACK=opencode-v2.
// Either way HKN_OPENCODE_BINARY names the native binary of the build under
// test, which runners that start it without a shell need. The two MCP probes
// also start Claude Code and Codex (no model request: `mcp list`, plugin
// installs, and a Codex turn the loopback answers 503); they run only when
// HKN_CAPTURE_MCP_PROBES=1 and both are on PATH, never because a developer
// happens to have them installed. Even in homes of their own, Codex and
// OpenCode 1.18.18 on Windows read folders they resolve from the OS profile
// (~/.agents, ~/.opencode), which no environment variable redirects, and
// OpenCode installs the probe's projected plugin's dependencies from the
// network.
// TEMP points into a folder each case removes, so the roots the runners keep
// for inspection go with it.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { opencodeHarness } from "../packages/adapter-opencode/src/harness.ts";
import { runnerEnvironment, toolEnvironment, toolFolder } from "./isolated-launch.mjs";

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

/** Every file under `root`, relative, but npm's cache, which the runners' own installs use. */
function filesIn(root) {
  const found = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "npm-cache") walk(path);
      } else {
        found.push(path.slice(root.length + 1));
      }
    }
  };
  walk(root);
  return found.sort();
}

/** What a runner keeps in the checkout: git's view of its folder, and its git-ignored captured/ listing. */
function checkoutRecords(folders) {
  return folders.map((folder) => {
    const captured = join(repo, ".capture", folder, "captured");
    const listing = [];
    const walk = (dir) => {
      if (!existsSync(dir)) return;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        listing.push(path.slice(captured.length + 1));
        if (entry.isDirectory()) walk(path);
      }
    };
    walk(captured);
    const status = execFileSync("git", ["status", "--porcelain", "--", `.capture/${folder}`], {
      cwd: repo,
      encoding: "utf8",
    });
    return { folder, status, captured: listing.sort() };
  });
}

/**
 * The environment a runner starts with here, built before it starts
 * (runnerEnvironment in scripts/isolated-launch.mjs): `host` scrubbed, so no
 * host NODE_OPTIONS preload runs in the runner and no inherited HKN_RAW_DIR or
 * other record folder reaches it, the lane's settings (the build, the binary,
 * the network mode, the ripgrep and npm caches) handed on by name, and then,
 * set on purpose, the hostile host this suite stands for: its homes, temp
 * folders and OpenCode configuration in `sentinel`, `temp` and `config`, and
 * `extra`.
 */
function hostedEnvironment(host, { sentinel, temp, config, extra = {} }) {
  const home = join(sentinel, "home");
  return runnerEnvironment(host, {
    set: {
      HOME: home,
      USERPROFILE: home,
      APPDATA: join(sentinel, "appdata"),
      LOCALAPPDATA: join(sentinel, "localappdata"),
      ...(process.platform === "win32" ? { HOMEDRIVE: home.slice(0, 2), HOMEPATH: home.slice(2) } : {}),
      XDG_CONFIG_HOME: join(sentinel, "config"),
      XDG_DATA_HOME: join(sentinel, "data"),
      XDG_STATE_HOME: join(sentinel, "state"),
      XDG_CACHE_HOME: join(sentinel, "cache"),
      TEMP: temp,
      TMP: temp,
      TMPDIR: temp,
      HOOKNOSTIC_PLAYBACK_VERSION: host["HOOKNOSTIC_PLAYBACK_VERSION"] ?? opencodeHarness.referenceVersion,
      [process.platform === "win32" ? "opencode_config" : "OPENCODE_CONFIG"]: config,
      ...extra,
    },
  });
}

/**
 * Runs `args` (a runner and its arguments; a function receives the case's work
 * folder) under a hostile host, with `extra` (likewise) added to its
 * environment. `records` names the .capture/ folders whose checkout records
 * the runner must leave as they were. Returns what to assert.
 */
function runAsHosted(args, { extra = () => ({}), records = [] } = {}) {
  const root = mkdtempSync(join(tmpdir(), "hooknostic-capture-runner-"));
  cleanup.push(root);
  const sentinel = join(root, "host");
  const temp = join(root, "temp");
  const work = join(root, "work");
  for (const dir of [sentinel, temp, work]) mkdirSync(dir, { recursive: true });
  const config = join(root, "opencode.managed.json");
  writeFileSync(config, JSON.stringify({ skills: [join(root, "skills")] }));
  const home = join(sentinel, "home");
  const env = hostedEnvironment(process.env, { sentinel, temp, config, extra: extra(work) });
  mkdirSync(home, { recursive: true });
  const resolved = args.map((arg) => (typeof arg === "function" ? arg(work) : arg));
  const before = checkoutRecords(records);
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
    written: filesIn(sentinel),
    checkout: { before, after: checkoutRecords(records) },
    out: join(work, "out"),
  };
}

function expectHostedRun(run) {
  expect(
    { status: run.status, rejected: run.rejected, written: run.written, checkout: run.checkout.after },
    run.output.slice(-4000),
  ).toEqual({ status: 0, rejected: false, written: [], checkout: run.checkout.before });
}

/** True when `command` resolves on this PATH. */
function onPath(command) {
  const result = spawnSync(process.platform === "win32" ? "where" : "which", [command], {
    cwd: toolFolder(),
    env: toolEnvironment(),
    encoding: "utf8",
  });
  return result.status === 0;
}

const runnerTimeout = RUNNER_TIMEOUT_MS + 30_000;
const out = (work) => join(work, "out");
// shell-dialects writes its records under HKN_CAPTURE_ROOT, set to the case's
// work folder; the runners that otherwise write to the checkout get --out.

describe("a hosted runner's environment", () => {
  it("is built before the runner starts: no host preload runs in it, and no inherited raw folder reaches it", () => {
    const root = mkdtempSync(join(tmpdir(), "hooknostic-hosted-env-"));
    cleanup.push(root);
    const marker = join(root, "preload-ran");
    const preload = join(root, "preload.mjs");
    writeFileSync(
      preload,
      `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "ran");\n`,
    );
    const raw = join(root, "host-raw");
    const config = join(root, "opencode.managed.json");
    const env = hostedEnvironment(
      { ...process.env, NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`, HKN_RAW_DIR: raw },
      { sentinel: join(root, "host"), temp: join(root, "temp"), config },
    );
    // A Node process started as runAsHosted starts a runner, reporting what it got.
    const result = spawnSync(
      process.execPath,
      [
        "-e",
        "console.log(JSON.stringify(Object.keys(process.env).filter((name) => /^(node_options|hkn_raw_dir|opencode_config)$/i.test(name)).map((name) => name.toUpperCase())))",
      ],
      { cwd: root, env, encoding: "utf8" },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(marker), "the host's preload ran in the runner's process").toBe(false);
    // The hostile OpenCode configuration is this suite's on purpose; the rest is gone.
    expect(JSON.parse(result.stdout)).toEqual(["OPENCODE_CONFIG"]);
    expect(existsSync(raw)).toBe(false);
  });
});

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
      expectHostedRun(
        runAsHosted(args, { extra: (work) => (runner === "shell-dialects" ? { HKN_CAPTURE_ROOT: work } : {}) }),
      );
    },
    runnerTimeout,
  );

  it.each([
    ["opencode-notice", [".capture/opencode-notice/drive.mjs", "--out", out, "v1", "run"], "opencode-notice"],
    [
      "skill-invocation",
      [".capture/skill-invocation/drive.mjs", "opencode-v1", "--case=baseline", (work) => `--out=${out(work)}`],
      "skill-invocation",
    ],
    [
      "skill-invocation permission-preservation",
      [".capture/skill-invocation/permission-preservation.mjs", "--out", out],
      "skill-invocation",
    ],
  ])(
    "%s keeps its records in its own folder",
    (runner, args, folder) => {
      // skill-invocation's runners name their binary in HKN_SKILL_HARNESS_BINARY, the build under test.
      const run = runAsHosted(args, {
        extra: () => (runner.startsWith("skill-invocation") ? { HKN_SKILL_HARNESS_BINARY: binary } : {}),
        records: [folder],
      });
      expectHostedRun(run);
      expect(existsSync(run.out) && readdirSync(run.out).length > 0, "the runner wrote nothing under --out").toBe(true);
    },
    runnerTimeout,
  );

  it.skipIf(process.env["HKN_CAPTURE_MCP_PROBES"] !== "1" || !onPath("claude") || !onPath("codex")).each([
    ["mcp-child-path", [".capture/mcp-child-path/probe.mjs", "--out", out], "mcp-child-path"],
    [
      "agent-plugin-mcp-placeholders",
      [".capture/agent-plugin-mcp-placeholders/probe.mjs", "--out", out],
      "agent-plugin-mcp-placeholders",
    ],
  ])(
    "%s keeps every harness out of the account and its records in its own folder",
    (runner, args, folder) => {
      const run = runAsHosted(args, { records: [folder] });
      expectHostedRun(run);
      expect(
        readdirSync(run.out).some((name) => name.endsWith(".json")),
        "the probe wrote no observations under --out",
      ).toBe(true);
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
      expectHostedRun(
        runAsHosted(args, { extra: (work) => (runner === "shell-dialects" ? { HKN_CAPTURE_ROOT: work } : {}) }),
      );
    },
    runnerTimeout,
  );

  it.each([
    ["opencode-notice", [".capture/opencode-notice/drive.mjs", "--out", out, "v2", "run"], "opencode-notice"],
    [
      "skill-invocation",
      [".capture/skill-invocation/drive.mjs", "opencode-v2", "--case=baseline", (work) => `--out=${out(work)}`],
      "skill-invocation",
    ],
  ])(
    "%s keeps its records in its own folder",
    (runner, args, folder) => {
      const run = runAsHosted(args, {
        extra: () => (runner === "skill-invocation" ? { HKN_SKILL_HARNESS_BINARY: binary } : {}),
        records: [folder],
      });
      expectHostedRun(run);
      expect(existsSync(run.out) && readdirSync(run.out).length > 0, "the runner wrote nothing under --out").toBe(true);
    },
    runnerTimeout,
  );
});
