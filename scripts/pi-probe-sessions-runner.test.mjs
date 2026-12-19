// What .capture/pi/probe-sessions.mjs decides before it starts pi
// (.capture/pi/probe-sessions-runner.mjs): `--scratch` and `--runs` operands
// never name a session, every name a child gets is set once in any spelling,
// a home or state location outside the scratch folder is refused, a
// committed record is written whole and never replaced, and a library's
// child sees the isolated environment (.capture/README.md). No secret
// reaches a child, each child starts in its own scratch folder, git reads no
// outside configuration and writes nothing, and a PTY's helpers start in the
// PTY host's isolated folder and environment.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  afterStep,
  assertInside,
  bundledModules,
  checkoutState,
  childEnvironment,
  compareDist,
  distPackages,
  EVIDENCE_SOURCES,
  isEvidenceSource,
  loadInFolder,
  observePty,
  parseSessionArguments,
  PI_COLUMNS,
  PI_ROWS,
  piVersion,
  printModeExitProblem,
  recordedLoads,
  runnerBaseEnvironment,
  sessionEnvironment,
  startPty,
  stopPty,
  strayManifests,
  uncoveredLoads,
  verifyDist,
  withProcessEnvironment,
  writeNewRecord,
} from "../.capture/pi/probe-sessions-runner.mjs";
import { CREDENTIAL_NAMES, CREDENTIAL_SELECTORS, withoutSecrets } from "./environment-names.mjs";
import {
  nodePtyRoot,
  spawnFailureDetails,
  spawnHelperCheck,
  spawnHelperPath,
  spawnHelperProblem,
} from "./pty-helper.mjs";
import { PTY_HOST } from "./pty-process.mjs";
import { removeHeldFolder } from "./remove-held-folder.mjs";

// Why this install's node-pty cannot open a terminal, or undefined. Only on
// macOS, where node-pty 1.1.0's published spawn-helper is not executable
// (scripts/pty-helper.mjs, which the shared PTY host the runner uses checks);
// a test that needs a real terminal skips with it.
const ptyUnavailable = spawnHelperCheck();
// Once in the log, whatever the reporter shows of a skip's note.
if (ptyUnavailable !== undefined) console.warn(`Skipping the PTY host tests: ${ptyUnavailable}`);

const tempDirs = [];
const tempDir = (prefix) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};
// The observePty cases open a real pseudo-console in their folder, which
// Windows can hold for a few seconds after every process in it has gone
// (scripts/remove-held-folder.mjs says what was checked). A folder still held
// after the bound fails the test: that would be a leak.
afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await removeHeldFolder(dir);
}, 30_000);

/**
 * A startProcess for startPty that starts the shared PTY host with Node
 * options `execArgv` in front of its script (a fork recorder, a failing
 * node-pty), and keeps each host process so a test can wait for it to go.
 */
const hostStarter = (execArgv = []) => {
  const hosts = [];
  const folders = [];
  return {
    hosts,
    folders,
    startProcess: (file, args, options) => {
      const host = spawn(file, [...execArgv, ...args], options);
      hosts.push(host);
      folders.push(options.cwd);
      return host;
    },
  };
};
/** Kills `child` and waits, each wait bounded, for its terminal and then its host to go. */
const endPty = async (child, { hosts }) => {
  child.kill();
  await Promise.race([child.exited, delay(5000)]);
  // Reported or not, the host is let go; it stays a moment for node-pty's
  // helper, in its scratch folder.
  child.release();
  for (const host of hosts) {
    const gone = new Promise((done) =>
      host.exitCode !== null || host.signalCode !== null ? done() : host.once("exit", done),
    );
    await Promise.race([gone, delay(10_000)]);
  }
};

const SESSIONS = {
  basic: {},
  continuation: {},
  "stop-prevent-rpc": { named: true },
  "stop-prevent-tui": { named: true },
};
const labels = (parsed) => parsed.selected.map(([label]) => label);

describe("parseSessionArguments", () => {
  it("takes --scratch and its operand out before reading sessions, in any position", () => {
    // The folder is named like a session: it must not select one.
    const first = parseSessionArguments(["--scratch", "stop-prevent-tui", "stop-prevent-rpc"], SESSIONS);
    expect(first.scratch).toBe(resolve("stop-prevent-tui"));
    expect(labels(first)).toEqual(["stop-prevent-rpc"]);
    const last = parseSessionArguments(["stop-prevent-rpc", "--scratch", "basic"], SESSIONS);
    expect(last.scratch).toBe(resolve("basic"));
    expect(labels(last)).toEqual(["stop-prevent-rpc"]);
  });

  it("takes --runs and its count out, and refuses a count that is not a positive integer", () => {
    const parsed = parseSessionArguments(["--runs", "3", "basic"], SESSIONS);
    expect(parsed.runs).toBe(3);
    expect(labels(parsed)).toEqual(["basic"]);
    for (const bad of [["--runs"], ["--runs", "0"], ["--runs", "2.5"], ["--runs", "basic"]]) {
      expect(() => parseSessionArguments(bad, SESSIONS), bad.join(" ")).toThrow("--runs takes a positive integer");
    }
  });

  it("runs only the unscoped sessions by default, and needs --scratch for a scoped one", () => {
    expect(labels(parseSessionArguments([], SESSIONS))).toEqual(["basic", "continuation"]);
    expect(() => parseSessionArguments(["stop-prevent-rpc"], SESSIONS)).toThrow("needs --scratch");
    expect(() => parseSessionArguments(["stop-prevent-rpc", "stop-prevent-tui"], SESSIONS)).toThrow("need --scratch");
    expect(() => parseSessionArguments(["--evidence", "basic"], SESSIONS)).toThrow("--evidence needs");
  });

  it("refuses an unknown session or option", () => {
    expect(() => parseSessionArguments(["nope"], SESSIONS)).toThrow("Unknown session: nope");
    expect(() => parseSessionArguments(["--scratc", "x", "basic"], SESSIONS)).toThrow("Unknown option: --scratc");
  });
});

describe("sessionEnvironment", () => {
  // Spellings a Windows child reads as the names the runner sets or owns.
  const inherited = {
    PATH: "/bin",
    UserProfile: "/inherited/profile",
    Home: "/inherited/home",
    Hkn_Capture_Dir: "/inherited/captured",
    hkn_pi_probe: "mutate-input",
    HKN_OBSERVE_FILE: "/inherited/observe",
    Hooknostic_Playback_Trace: "/inherited/trace",
    HOOKNOSTIC_PLAYBACK_EFFECTS: "handler-error",
    Pi_Offline: "0",
    Git_Dir: "/inherited/.git",
    GIT_CONFIG_GLOBAL: "/inherited/gitconfig",
  };
  const set = {
    HKN_CAPTURE_DIR: "/scratch/case/captured",
    HKN_PI_PROBE: "tee",
    HOOKNOSTIC_PLAYBACK_TRACE: "/scratch/case/project/hook-trace.jsonl",
  };
  const spellingsOf = (env, name) => Object.keys(env).filter((key) => key.toUpperCase() === name);

  it("sets each name once on Windows, and keeps no inherited HKN_, HOOKNOSTIC_, PI_ or GIT_ name", () => {
    const env = sessionEnvironment(inherited, "/scratch/case", set, { platform: "win32" });
    for (const name of ["HOME", "USERPROFILE", "PI_OFFLINE", ...Object.keys(set)]) {
      expect(spellingsOf(env, name), name).toEqual([name]);
    }
    expect(env).toMatchObject({ ...set, HOME: "/scratch/case", USERPROFILE: "/scratch/case", PI_OFFLINE: "1" });
    const families = Object.keys(env).filter((name) => /^(?:HKN_|HOOKNOSTIC_|PI_|GIT_)/i.test(name));
    expect(families.sort()).toEqual(
      [...Object.keys(set), "PI_CODING_AGENT_DIR", "PI_OFFLINE", "PI_SKIP_VERSION_CHECK"].sort(),
    );
    expect(env.PATH).toBe("/bin");
  });

  it("removes only the exact names elsewhere, where another spelling is another variable", () => {
    const env = sessionEnvironment(inherited, "/scratch/case", set, { platform: "linux" });
    expect(env).toMatchObject({ Home: "/inherited/home", Git_Dir: "/inherited/.git", ...set });
    expect(env.HKN_OBSERVE_FILE).toBeUndefined();
    expect(env.GIT_CONFIG_GLOBAL).toBeUndefined();
    expect(env.HOOKNOSTIC_PLAYBACK_EFFECTS).toBeUndefined();
  });

  it("gives git and taskkill the same isolation, with nothing set", () => {
    const env = childEnvironment(inherited, "/scratch/git", { platform: "win32" });
    expect(env).toMatchObject({ HOME: "/scratch/git", USERPROFILE: "/scratch/git" });
    expect(Object.keys(env).filter((name) => /^(?:HKN_|HOOKNOSTIC_|GIT_)/i.test(name))).toEqual([]);
  });
});

describe("assertInside", () => {
  it("accepts a session whose locations and working folder lie in the boundary", () => {
    const scratch = tempDir("hkn-pi-sessions-test-");
    const root = join(scratch, "case");
    const env = sessionEnvironment({}, root, { HKN_CAPTURE_DIR: join(root, "captured") });
    expect(() => assertInside(scratch, env, [join(root, "project")])).not.toThrow();
  });

  it("refuses a home, a state location or a working folder outside it, a sibling sharing its prefix included", () => {
    const parent = tempDir("hkn-pi-sessions-test-");
    const scratch = join(parent, "scratch");
    mkdirSync(scratch);
    const root = join(scratch, "case");
    const inside = sessionEnvironment({}, root, { HKN_CAPTURE_DIR: join(root, "captured") });
    expect(() => assertInside(scratch, { ...inside, HOME: join(parent, "scratch-other") })).toThrow(/HOME/);
    expect(() => assertInside(scratch, { ...inside, HKN_CAPTURE_DIR: parent })).toThrow(/HKN_CAPTURE_DIR/);
    expect(() => assertInside(scratch, { ...inside, PI_CODING_AGENT_DIR: join(root, "..", "..", "agent") })).toThrow(
      /PI_CODING_AGENT_DIR/,
    );
    expect(() => assertInside(scratch, inside, [parent])).toThrow(/working folder/);
  });

  it("reads a Windows name in any spelling", () => {
    const scratch = tempDir("hkn-pi-sessions-test-");
    expect(() => assertInside(scratch, { UserProfile: tmpdir() }, [], { platform: "win32" })).toThrow(/UserProfile/);
  });
});

describe("writeNewRecord", () => {
  it("writes a record where none is, leaving nothing staged beside it", () => {
    const dir = join(tempDir("hkn-pi-record-test-"), "evidence");
    const path = join(dir, "0.84.4.json");
    writeNewRecord(path, "{}\n");
    expect(readFileSync(path, "utf8")).toBe("{}\n");
    expect(readdirSync(dir)).toEqual(["0.84.4.json"]);
  });

  it("never replaces or touches an existing record", () => {
    const dir = tempDir("hkn-pi-record-test-");
    const path = join(dir, "0.84.4.json");
    writeFileSync(path, "committed\n");
    expect(() => writeNewRecord(path, "new\n")).toThrow("Refusing to replace");
    expect(readFileSync(path, "utf8")).toBe("committed\n");
    expect(readdirSync(dir)).toEqual(["0.84.4.json"]);
  });
});

describe("withProcessEnvironment", () => {
  it("starts a library's child, which inherits process.env, in the given environment, and restores it", async () => {
    const saved = process.env;
    const home = tempDir("hkn-pi-env-test-");
    const env = childEnvironment(process.env, home);
    const seen = await withProcessEnvironment(env, () =>
      spawnSync(
        process.execPath,
        ["-e", "process.stdout.write(String(process.env.HKN_CAPTURE_DIR) + '|' + process.env.USERPROFILE)"],
        {
          encoding: "utf8",
        },
      ),
    );
    expect(seen.stdout).toBe(`undefined|${home}`);
    expect(process.env).toBe(saved);
    await expect(
      withProcessEnvironment(env, () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(process.env).toBe(saved);
    expect(existsSync(home)).toBe(true);
  });
});

describe("secrets", () => {
  // Credentials pi 0.84.4 reads (pi-ai dist/env-api-keys.js), none of them in
  // the shared CREDENTIAL_NAMES, in the spellings a Windows child reads as
  // them, and an enclosing Claude Code session's names in mixed case.
  const inherited = {
    PATH: "/bin",
    Anthropic_OAuth_Token: "sk-ant-oat-secret",
    GEMINI_API_KEY: "gemini-secret",
    copilot_github_token: "ghu-secret",
    Claude_Code_Entrypoint: "cli",
    ClaudeCode: "1",
    CLAUDE_CODE_GIT_BASH_PATH: "C:/Git/bin/bash.exe",
  };
  const secretNames = [
    "ANTHROPIC_OAUTH_TOKEN",
    "GEMINI_API_KEY",
    "COPILOT_GITHUB_TOKEN",
    "CLAUDE_CODE_ENTRYPOINT",
    "CLAUDECODE",
  ];
  const reaching = (env) => Object.keys(env).filter((name) => secretNames.includes(name.toUpperCase()));

  it("reach no pi session and no other child, in any Windows spelling", () => {
    for (const env of [
      runnerBaseEnvironment(inherited, { platform: "win32" }),
      sessionEnvironment(inherited, "/scratch/case", { HKN_PI_PROBE: "tee" }, { platform: "win32" }),
      childEnvironment(inherited, "/scratch/case", { platform: "win32" }),
    ]) {
      expect(reaching(env)).toEqual([]);
      expect(env.PATH).toBe("/bin");
    }
  });
});

describe("checkoutState", () => {
  // A stand-in for git that records what it was started with, then runs git
  // with the same arguments, so the check still works.
  const recordingGit = (log) => (file, args, options) => {
    const script = join(log, "..", "record-git.cjs");
    writeFileSync(
      script,
      `const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ cwd: process.cwd(), argv: process.argv.slice(2), env: Object.fromEntries(Object.entries(process.env).filter(([name]) => /^GIT_/i.test(name))) }) + "\\n");
const run = require("node:child_process").spawnSync(process.argv[2], process.argv.slice(3), { stdio: "inherit" });
process.exit(run.status ?? 1);`,
    );
    return execFileSync(process.execPath, [script, file, ...args], options);
  };

  /** A repository whose own config includes an external file that would change the answer. */
  function repositoryWithExternalConfig() {
    const repo = tempDir("hkn-pi-git-repo-");
    const external = tempDir("hkn-pi-git-external-");
    const git = (...args) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
        cwd: repo,
        encoding: "utf8",
      });
    git("init", "-q");
    // As in this repository: line endings are fixed by attributes, not config.
    writeFileSync(join(repo, ".gitattributes"), "* text=auto eol=lf\n");
    mkdirSync(join(repo, "packages", "a", "src"), { recursive: true });
    writeFileSync(join(repo, "packages", "a", "src", "tracked.ts"), "export {};\n");
    git("add", ".");
    git("commit", "-q", "-m", "c");
    // The external file hides an untracked source from status, and names an
    // fsmonitor command that leaves a marker if git runs it.
    const marker = join(external, "fsmonitor-ran");
    const hook = join(external, "fsmonitor.cjs");
    writeFileSync(hook, `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran");\n`);
    writeFileSync(join(external, "ignore"), "packages/a/src/hidden.ts\n");
    writeFileSync(
      join(external, "included.gitconfig"),
      `[core]\n\texcludesFile = ${join(external, "ignore").replaceAll("\\", "/")}\n\tfsmonitor = "\\"${process.execPath.replaceAll("\\", "/")}\\" ${hook.replaceAll("\\", "/")}"\n`,
    );
    git("config", "include.path", join(external, "included.gitconfig").replaceAll("\\", "/"));
    // With the checkout's config, the external file applies (the check below must not see this).
    writeFileSync(join(repo, "packages", "a", "src", "hidden.ts"), "export {};\n");
    const seenWithConfig = git("status", "--porcelain=v1", "--untracked-files=all");
    rmSync(marker, { force: true });
    return { repo, git, marker, seenWithConfig };
  }
  const SOURCES = [":(glob)packages/*/src/**", ":(exclude,glob)**/*.test.ts"];

  it("reads neither the checkout's config nor what it includes, and still sees every change", () => {
    const { repo, git, marker, seenWithConfig } = repositoryWithExternalConfig();
    // The external excludes file hides hidden.ts from a git that reads the checkout's config.
    expect(seenWithConfig).not.toContain("hidden.ts");
    const index = () =>
      createHash("sha256")
        .update(readFileSync(join(repo, ".git", "index")))
        .digest("hex");
    const before = index();
    // A stat-only change, which a refreshing git would write back to the index.
    const later = new Date(Date.now() + 60_000);
    utimesSync(join(repo, "packages", "a", "src", "tracked.ts"), later, later);
    const root = tempDir("hkn-pi-git-root-");
    const state = checkoutState(repo, SOURCES, { root, baseEnv: process.env });
    expect(state.commit).toBe(git("rev-parse", "HEAD").trim());
    expect(state.revision).toBe(git("rev-parse", "--short", "HEAD").trim());
    expect(state.differing).toEqual(["?? packages/a/src/hidden.ts"]);
    expect(existsSync(marker)).toBe(false);
    expect(index()).toBe(before);
    // A tracked change counts too.
    writeFileSync(join(repo, "packages", "a", "src", "tracked.ts"), "export const x = 1;\n");
    const changed = checkoutState(repo, SOURCES, { root: tempDir("hkn-pi-git-root-"), baseEnv: process.env });
    expect(changed.differing.sort()).toEqual([" M packages/a/src/tracked.ts", "?? packages/a/src/hidden.ts"].sort());
    expect(existsSync(marker)).toBe(false);
  });

  it("reads a linked worktree's HEAD and the common objects", () => {
    const { repo, git } = repositoryWithExternalConfig();
    const worktree = join(tempDir("hkn-pi-git-worktree-"), "wt");
    git("worktree", "add", "-q", "-b", "side", worktree);
    rmSync(join(repo, "packages", "a", "src", "hidden.ts"));
    const state = checkoutState(worktree, SOURCES, { root: tempDir("hkn-pi-git-root-"), baseEnv: process.env });
    expect(state.commit).toBe(git("rev-parse", "HEAD").trim());
    expect(state.differing).toEqual([]);
  });

  it("starts every git process in its scratch folder, with no configuration from outside", () => {
    const { repo } = repositoryWithExternalConfig();
    const root = tempDir("hkn-pi-git-root-");
    const log = join(tempDir("hkn-pi-git-log-"), "git.jsonl");
    // Mixed case where a Windows child reads it as git's own name.
    const spelled = (name) => (process.platform === "win32" ? name.toLowerCase().replace(/^git/, "Git") : name);
    const inherited = {
      ...process.env,
      [spelled("GIT_DIR")]: join(repo, ".git"),
      GIT_CONFIG_SYSTEM: join(repo, "elsewhere"),
      [spelled("GIT_CONFIG_GLOBAL")]: join(repo, "elsewhere-global"),
    };
    checkoutState(repo, SOURCES, { root, baseEnv: inherited, exec: recordingGit(log) });
    const calls = readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    // init, read-tree, status, rev-parse: each `git --no-optional-locks ...`.
    expect(calls.map((call) => call.argv.slice(0, 2))).toEqual(Array(4).fill(["git", "--no-optional-locks"]));
    for (const call of calls) {
      expect(realpathSync.native(call.cwd)).toBe(realpathSync.native(root));
      const names = Object.keys(call.env)
        .map((name) => name.toUpperCase())
        .sort();
      expect(names).toEqual(["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "GIT_INDEX_FILE", "GIT_OPTIONAL_LOCKS"]);
      // Every git-dir is the scratch repository.
      const gitDir = call.argv[call.argv.indexOf("--git-dir") + 1];
      if (call.argv.includes("--git-dir")) expect(gitDir.startsWith(resolve(root))).toBe(true);
    }
  });
});

describe("loadInFolder", () => {
  it("leaves a library that keeps its load-time folder, as esbuild does, starting children in the scratch folder", async () => {
    const scratch = tempDir("hkn-pi-load-test-");
    const lib = join(tempDir("hkn-pi-load-lib-"), "keeps-folder.cjs");
    // esbuild 0.28.2: `var defaultWD = process.cwd()` at load, then
    // `child_process.spawn(command, args, { cwd: defaultWD, ... })`.
    writeFileSync(
      lib,
      `const wd = process.cwd();
module.exports = () => require("node:child_process").spawnSync(process.execPath, ["-e", "process.stdout.write(process.cwd())"], { cwd: wd, encoding: "utf8" }).stdout;`,
    );
    const before = process.cwd();
    const loaded = await loadInFolder(scratch, () => import(pathToFileURL(lib).href));
    expect(process.cwd()).toBe(before);
    expect(realpathSync.native(loaded.default())).toBe(realpathSync.native(scratch));
  });
});

describe("assertInside resolves links", () => {
  it("refuses a location under a junction or symlink inside scratch that resolves outside it", () => {
    const parent = tempDir("hkn-pi-link-test-");
    const scratch = join(parent, "scratch");
    const outside = join(parent, "outside");
    mkdirSync(scratch);
    mkdirSync(outside);
    const link = join(scratch, "link");
    symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");
    const env = { HOME: join(link, "home"), USERPROFILE: join(scratch, "case") };
    expect(() => assertInside(scratch, env)).toThrow(/HOME/);
    expect(() => assertInside(scratch, {}, [link])).toThrow(/working folder/);
    // A boundary given through a link resolves the same way.
    const viaLink = join(parent, "scratch-link");
    symlinkSync(scratch, viaLink, process.platform === "win32" ? "junction" : "dir");
    expect(() => assertInside(viaLink, { HOME: join(scratch, "case") })).not.toThrow();
  });

  it("refuses a location that climbs with `..`, which would read as inside before the link is followed", () => {
    const parent = tempDir("hkn-pi-link-test-");
    const scratch = join(parent, "scratch");
    const outside = join(parent, "outside", "deep");
    mkdirSync(scratch);
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, join(scratch, "link"), process.platform === "win32" ? "junction" : "dir");
    // Lexically scratch/x; a POSIX system follows link first, to outside/x.
    expect(() => assertInside(scratch, { HOME: `${scratch}/link/../x` })).toThrow(/HOME/);
  });
});

describe("startPty", () => {
  // The PTY's own process: records the folder and environment it was given.
  const target = (dir) => {
    const script = join(dir, "pty-target.cjs");
    writeFileSync(
      script,
      `require("node:fs").writeFileSync(process.argv[2], JSON.stringify({ cwd: process.cwd(), marker: process.env.HKN_TEST_MARKER ?? null, secret: process.env.GEMINI_API_KEY ?? null }));
setInterval(() => {}, 1000);`,
    );
    return script;
  };
  // Loaded into the PTY host: records every child_process.fork, as node-pty's
  // Windows kill makes one for conpty_console_list_agent.
  const forkRecorder = (dir) => {
    const script = join(dir, "fork-recorder.mjs");
    writeFileSync(
      script,
      `import { appendFileSync } from "node:fs";
import { createRequire } from "node:module";
const childProcess = createRequire(import.meta.url)("node:child_process");
const original = childProcess.fork;
childProcess.fork = function (modulePath, args, options) {
  appendFileSync(process.env.HKN_FORK_LOG, JSON.stringify({ module: String(modulePath), options: options ?? null, cwd: process.cwd(), marker: process.env.HKN_TEST_MARKER ?? null, secret: process.env.GEMINI_API_KEY ?? null }) + "\\n");
  return original.apply(this, arguments);
};`,
    );
    return pathToFileURL(script).href;
  };
  const until = async (predicate, label) => {
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      if (predicate()) return;
      await delay(50);
    }
    throw new Error(`Timed out: ${label}`);
  };

  it("runs the PTY in its project from the shared host in its own scratch folder, and node-pty's teardown helper starts there, isolated", async (ctx) => {
    if (ptyUnavailable !== undefined) ctx.skip(ptyUnavailable);
    const scratch = tempDir("hkn-pi-pty-test-");
    const host = join(scratch, "host");
    const project = join(scratch, "project");
    mkdirSync(project, { recursive: true });
    mkdirSync(host, { recursive: true });
    const seen = join(scratch, "target.json");
    const forks = join(scratch, "forks.jsonl");
    const env = sessionEnvironment({ ...process.env, GEMINI_API_KEY: "gemini-secret" }, host, {
      HKN_TEST_MARKER: "isolated",
      HKN_FORK_LOG: forks,
    });
    const starter = hostStarter(["--import", forkRecorder(scratch)]);
    const child = startPty(process.execPath, [target(scratch), seen], {
      cwd: project,
      env,
      hostCwd: host,
      root: scratch,
      startProcess: starter.startProcess,
    });
    try {
      const { pid } = await child.ready;
      expect(pid).toEqual(expect.any(Number));
      // The shared host, started in its own scratch folder.
      expect(starter.hosts).toHaveLength(1);
      expect(starter.hosts[0].spawnargs).toContain(PTY_HOST);
      expect(starter.folders).toEqual([host]);
      await until(() => existsSync(seen), "the PTY's process");
      expect(JSON.parse(readFileSync(seen, "utf8"))).toEqual({
        cwd: expect.any(String),
        marker: "isolated",
        secret: null,
      });
      expect(realpathSync.native(JSON.parse(readFileSync(seen, "utf8")).cwd)).toBe(realpathSync.native(project));
      child.kill();
      await child.exited;
      if (process.platform === "win32") {
        // ConPTY's kill forks conpty_console_list_agent with no folder or
        // environment of its own (the host only hides its console).
        await until(() => existsSync(forks), "node-pty's fork");
        const [helper] = readFileSync(forks, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line));
        expect(helper.module).toMatch(/conpty_console_list_agent/);
        expect(helper.options?.cwd).toBeUndefined();
        expect(helper.options?.env).toBeUndefined();
        expect(realpathSync.native(helper.cwd)).toBe(realpathSync.native(host));
        expect(helper.marker).toBe("isolated");
        expect(helper.secret).toBeNull();
      }
    } finally {
      await endPty(child, starter);
    }
  });
});

// startPty and stopPty against a stand-in host process: nothing starts. The
// stand-in speaks the shared host's IPC (scripts/pty-host.mjs): `ready` with a
// pid, then, on the first `kill`, whatever the case scripts. Its `kill()`
// method stands for the runner's ChildProcess handle.
describe("startPty and stopPty with a stand-in host", () => {
  /**
   * `onKill`: "report" (the program's exit is reported, then the host exits),
   * "report-after-exit" (the host's exit event, then the report, in one turn),
   * "exit" (the host exits with no report, as when node-pty never reports the
   * exit before the host's timer), or "nothing" (the kill is accepted and
   * nothing is ever reported, and the host never exits by itself).
   * `exitsOnTerminate`: whether the handle's kill() ends it.
   */
  const standInHost = ({ pid = 4242, onKill = "report", spawnError = false, exitsOnTerminate = true } = {}) => {
    const specs = [];
    const terminated = [];
    let host;
    let killed = false;
    const exit = () => {
      if (host.exited) return;
      host.exited = true;
      host.connected = false;
      host.emit("exit", 0, null);
    };
    const startProcess = (file, args) => {
      specs.push(JSON.parse(args[1]));
      host = new EventEmitter();
      host.connected = true;
      host.exited = false;
      host.pid = spawnError ? undefined : 7777;
      host.unref = () => {};
      host.disconnect = () => (host.connected = false);
      host.kill = () => {
        terminated.push(host.pid);
        if (exitsOnTerminate) process.nextTick(exit);
        return true;
      };
      host.send = (message, callback) => {
        process.nextTick(() => {
          callback?.(null);
          if (message?.type !== "kill" || killed) return;
          killed = true;
          if (onKill === "report") {
            host.emit("message", { type: "exit", exitCode: 0, signal: null });
            exit();
          } else if (onKill === "report-after-exit") {
            exit();
            host.emit("message", { type: "exit", exitCode: 0, signal: null });
          } else if (onKill === "exit") {
            exit();
          }
        });
        return true;
      };
      process.nextTick(() =>
        spawnError
          ? host.emit("error", Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }))
          : host.emit("message", { type: "ready", pid }),
      );
      return host;
    };
    return { startProcess, specs, terminated, host: () => host };
  };
  const caseFolder = () => {
    const root = tempDir("hkn-pi-stand-in-case-");
    mkdirSync(join(root, "project"));
    return root;
  };
  const start = (standIn, root = caseFolder()) =>
    startPty("pi", [], {
      cwd: join(root, "project"),
      hostCwd: root,
      root,
      env: {},
      startProcess: standIn.startProcess,
    });
  // Short waits: a stand-in either answers at once or never does.
  const QUICK = { waitMs: 300, cleanupMs: 300, killWaitMs: 300 };
  const signalled = [];
  afterEach(() => {
    vi.restoreAllMocks();
    signalled.length = 0;
  });
  /** Records every process.kill this process makes, and makes none of them. */
  const watchSignals = () =>
    vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      signalled.push([pid, signal]);
      return true;
    });

  it("starts pi's terminal at 120 columns by 40 rows", async () => {
    const standIn = standInHost();
    const child = start(standIn);
    await child.ready;
    expect([PI_COLUMNS, PI_ROWS]).toEqual([120, 40]);
    expect(standIn.specs.map(({ cols, rows }) => ({ cols, rows }))).toEqual([{ cols: 120, rows: 40 }]);
    await stopPty(child, QUICK);
  });

  it("confirms the kill by the host's report of the program's exit, and needs nothing else", async () => {
    watchSignals();
    const standIn = standInHost({ onKill: "report" });
    const child = start(standIn);
    await child.ready;
    await expect(stopPty(child, QUICK)).resolves.toEqual({ confirmed: true, pid: 4242 });
    expect(standIn.terminated).toEqual([]);
    expect(signalled).toEqual([]);
  });

  it("counts a report that arrives with the host's exit", async () => {
    const child = start(standInHost({ onKill: "report-after-exit" }));
    await child.ready;
    await expect(stopPty(child, QUICK)).resolves.toEqual({ confirmed: true, pid: 4242 });
  });

  it("fails without a report, and leaves an occupied, unverified pid alone", async () => {
    watchSignals();
    // pi's pid as the stand-in reports it is this process's own: a pid that
    // answers, held by something that is not pi.
    const standIn = standInHost({ pid: process.pid, onKill: "exit" });
    const child = start(standIn);
    await child.ready;
    await expect(stopPty(child, QUICK)).rejects.toThrow(
      new RegExp(
        `pi \\(pid ${process.pid}\\) did not report its exit after the kill: .*nothing was signalled by its pid`,
      ),
    );
    expect(signalled).toEqual([]);
    expect(standIn.terminated).toEqual([]);
    expect(child.hostExited).toBe(true);
    expect(child.exitReported).toBe(false);
  });

  it("ends a host that accepts the kill and never reports or exits, through its handle, and still fails", async () => {
    watchSignals();
    const standIn = standInHost({ onKill: "nothing", exitsOnTerminate: true });
    const child = start(standIn);
    await child.ready;
    await expect(stopPty(child, QUICK)).rejects.toThrow(/did not report its exit after the kill/);
    expect(standIn.terminated).toEqual([7777]);
    expect(child.hostExited).toBe(true);
    expect(signalled).toEqual([]);
  });

  it("reports an incomplete teardown when the host outlives its handle's kill", async () => {
    const standIn = standInHost({ onKill: "nothing", exitsOnTerminate: false });
    const child = start(standIn);
    await child.ready;
    await expect(stopPty(child, QUICK)).rejects.toThrow(
      /the PTY host \(pid 7777\) had not exited: the teardown is incomplete/,
    );
    expect(standIn.terminated).toEqual([7777]);
  });

  it("does not take a host's error after it started for its exit", async () => {
    const standIn = standInHost({ onKill: "report" });
    const child = start(standIn);
    await child.ready;
    standIn.host().emit("error", new Error("send failed"));
    expect(child.hostExited).toBe(false);
    await expect(stopPty(child, QUICK)).resolves.toEqual({ confirmed: true, pid: 4242 });
  });

  it("settles a host that failed to start, with nothing to confirm and nothing signalled", async () => {
    watchSignals();
    const standIn = standInHost({ spawnError: true });
    const child = start(standIn);
    await expect(child.ready).rejects.toThrow();
    await expect(stopPty(child, QUICK)).resolves.toEqual({ confirmed: false, pid: undefined });
    expect(signalled).toEqual([]);
    expect(standIn.terminated).toEqual([]);
  });

  it("refuses a relative folder before anything starts", () => {
    const root = caseFolder();
    const standIn = standInHost();
    for (const options of [
      { cwd: "project", hostCwd: root, root },
      { cwd: join(root, "project"), hostCwd: ".", root },
      { cwd: join(root, "project"), hostCwd: root, root: "relative-root" },
    ]) {
      expect(() => startPty("pi", [], { ...options, env: {}, startProcess: standIn.startProcess })).toThrow(
        /startPty needs an absolute (?:cwd|hostCwd|root)/,
      );
    }
    expect(standIn.specs).toEqual([]);
  });

  it("refuses a project that leads into another case's folder, before anything starts", (context) => {
    const scratch = tempDir("hkn-pi-sibling-");
    const own = join(scratch, "stop-prevent-tui-a");
    const sibling = join(scratch, "stop-prevent-tui-b");
    mkdirSync(own);
    mkdirSync(join(sibling, "project"), { recursive: true });
    try {
      symlinkSync(join(sibling, "project"), join(own, "project"), process.platform === "win32" ? "junction" : "dir");
    } catch (error) {
      if (!["EPERM", "EACCES", "ENOTSUP", "ENOSYS"].includes(error?.code)) throw error;
      context.skip(`this host cannot create a link: ${error.code}`);
    }
    const standIn = standInHost();
    expect(() => start(standIn, own)).toThrow(/working folder .* is outside/);
    expect(standIn.specs).toEqual([]);
    // A host folder outside the case is refused the same way.
    expect(() =>
      startPty("pi", [], {
        cwd: join(sibling, "project"),
        hostCwd: sibling,
        root: own,
        env: {},
        startProcess: standIn.startProcess,
      }),
    ).toThrow(/is outside/);
    expect(() => startPty("pi", [], { cwd: own, env: {}, startProcess: standIn.startProcess })).toThrow(
      "startPty needs the case's root folder",
    );
    expect(standIn.specs).toEqual([]);
  });
});

describe("Node's own variables", () => {
  // Each, in a spelling a Windows child reads as Node's own name.
  const NODE_NAMES = ["NODE_OPTIONS", "NODE_PATH", "NODE_EXTRA_CA_CERTS", "NODE_REPL_EXTERNAL_MODULE"];
  const mixed = (name) =>
    name
      .split("_")
      .map((part) => part[0] + part.slice(1).toLowerCase())
      .join("_");

  it("reach no child of the runner, in any Windows spelling", () => {
    const inherited = Object.fromEntries(NODE_NAMES.map((name) => [mixed(name), "/inherited"]));
    const base = runnerBaseEnvironment(inherited, { platform: "win32" });
    expect(Object.keys(base).filter((name) => /^NODE_/i.test(name))).toEqual([]);
    // A child's only NODE_* name is NODE_V8_COVERAGE, empty, set so that Node
    // copies no parent value in.
    for (const env of [
      sessionEnvironment(inherited, "/scratch/case", {}, { platform: "win32" }),
      childEnvironment(inherited, "/scratch/case", { platform: "win32" }),
    ]) {
      expect(Object.keys(env).filter((name) => /^NODE_/i.test(name))).toEqual(["NODE_V8_COVERAGE"]);
      expect(env.NODE_V8_COVERAGE).toBe("");
    }
  });

  it("cannot preload code into the PTY host or anything it starts", async (ctx) => {
    if (ptyUnavailable !== undefined) ctx.skip(ptyUnavailable);
    const scratch = tempDir("hkn-pi-node-test-");
    const host = join(scratch, "host");
    mkdirSync(host);
    const marker = join(scratch, "preloaded");
    const preload = join(scratch, "preload.cjs");
    writeFileSync(preload, `require("node:fs").appendFileSync(${JSON.stringify(marker)}, process.pid + "\\n");\n`);
    const name = process.platform === "win32" ? "Node_Options" : "NODE_OPTIONS";
    const env = sessionEnvironment({ ...process.env, [name]: `--require ${preload}` }, host, {});
    const target = join(scratch, "target.cjs");
    const started = join(scratch, "started");
    writeFileSync(
      target,
      `require("node:fs").writeFileSync(${JSON.stringify(started)}, "1");\nsetInterval(() => {}, 1000);\n`,
    );
    const starter = hostStarter();
    const child = startPty(process.execPath, [target], {
      cwd: host,
      env,
      root: scratch,
      startProcess: starter.startProcess,
    });
    try {
      await child.ready;
      const deadline = Date.now() + 20_000;
      while (!existsSync(started) && Date.now() < deadline) await delay(50);
      expect(existsSync(started)).toBe(true);
      child.kill();
      await Promise.race([child.exited, delay(5000)]);
      expect(existsSync(marker)).toBe(false);
    } finally {
      await endPty(child, starter);
    }
  });
});

describe("credential selectors", () => {
  const mixed = (name) =>
    name
      .split("_")
      .map((part) => part[0] + part.slice(1).toLowerCase())
      .join("_");

  it.each(CREDENTIAL_SELECTORS)("%s reaches no capture child, in any Windows spelling", (name) => {
    const inherited = { PATH: "/bin", [mixed(name)]: "/outside/credentials" };
    for (const env of [
      withoutSecrets(inherited, { platform: "win32" }),
      runnerBaseEnvironment(inherited, { platform: "win32" }),
    ]) {
      expect(Object.keys(env).filter((key) => key.toUpperCase() === name)).toEqual([]);
      expect(env.PATH).toBe("/bin");
    }
  });

  it("covers the profile and config-file selectors the review found, and pi's whole AWS and Google chain", () => {
    for (const name of [
      "AWS_PROFILE",
      "AWS_CONFIG_FILE",
      "AWS_SHARED_CREDENTIALS_FILE",
      "AWS_DEFAULT_PROFILE",
      "AWS_ROLE_ARN",
      "AWS_WEB_IDENTITY_TOKEN_FILE",
      "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
      "AWS_CONTAINER_CREDENTIALS_FULL_URI",
      "GOOGLE_APPLICATION_CREDENTIALS",
      "CLOUDSDK_CONFIG",
      "AZURE_CONFIG_DIR",
    ]) {
      expect(CREDENTIAL_SELECTORS).toContain(name);
    }
  });

  it("sets each pi session's AppData inside it and switches instance-metadata lookups off", () => {
    const inherited = { APPDATA: "/real/appdata", LocalAppData: "/real/local", Aws_Ec2_Metadata_Disabled: "false" };
    const env = sessionEnvironment(inherited, "/scratch/case", {}, { platform: "win32" });
    expect(env).toMatchObject({
      APPDATA: resolve("/scratch/case", "AppData", "Roaming"),
      LOCALAPPDATA: resolve("/scratch/case", "AppData", "Local"),
      AWS_EC2_METADATA_DISABLED: "true",
      METADATA_SERVER_DETECTION: "none",
    });
    for (const name of ["APPDATA", "LOCALAPPDATA", "AWS_EC2_METADATA_DISABLED"]) {
      expect(Object.keys(env).filter((key) => key.toUpperCase() === name)).toEqual([name]);
    }
  });

  it("leaves the drift driver's credential list as it was", () => {
    // AI_PAT, last, came back with the shared launch: a replaced runner's own
    // strip list removed it (scripts/isolated-launch.test.mjs, REPLACED_RULES).
    expect([...CREDENTIAL_NAMES]).toEqual([
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
      "AWS_ACCESS_KEY_ID",
      "AWS_SECRET_ACCESS_KEY",
      "AWS_SESSION_TOKEN",
      "AZURE_OPENAI_API_KEY",
      "CLAUDE_CODE_USE_BEDROCK",
      "CLAUDE_CODE_USE_FOUNDRY",
      "CLAUDE_CODE_USE_VERTEX",
      "GOOGLE_APPLICATION_CREDENTIALS",
      "OPENAI_API_KEY",
      "OPENROUTER_API_KEY",
      "HARNESS_LLM_API_KEY",
      "AI_PAT",
    ]);
  });
});

describe("piVersion", () => {
  it("runs pi --version in the environment a session gets: scratch AppData and XDG, no instance metadata", () => {
    const root = tempDir("hkn-pi-version-test-");
    const fake = join(tempDir("hkn-pi-version-bin-"), "fake-pi.cjs");
    const record = join(root, "seen.json");
    writeFileSync(
      fake,
      `const pick = (name) => Object.entries(process.env).find(([key]) => key.toUpperCase() === name)?.[1] ?? null;
require("node:fs").writeFileSync(${JSON.stringify(record)}, JSON.stringify({ cwd: process.cwd(), APPDATA: pick("APPDATA"), LOCALAPPDATA: pick("LOCALAPPDATA"), XDG_CONFIG_HOME: pick("XDG_CONFIG_HOME"), AWS_EC2_METADATA_DISABLED: pick("AWS_EC2_METADATA_DISABLED"), METADATA_SERVER_DETECTION: pick("METADATA_SERVER_DETECTION") }));
process.stdout.write(process.argv.includes("--version") ? "9.9.9\\n" : "");`,
    );
    const inherited = { ...process.env, APPDATA: "C:/real/AppData/Roaming", LOCALAPPDATA: "C:/real/AppData/Local" };
    const version = piVersion({ command: process.execPath, args: [fake] }, { root, baseEnv: inherited });
    expect(version).toBe("9.9.9");
    const seen = JSON.parse(readFileSync(record, "utf8"));
    expect(realpathSync.native(seen.cwd)).toBe(realpathSync.native(root));
    for (const name of ["APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME"]) {
      expect(resolve(seen[name]).startsWith(resolve(root)), name).toBe(true);
    }
    expect(seen).toMatchObject({ AWS_EC2_METADATA_DISABLED: "true", METADATA_SERVER_DETECTION: "none" });
  });
});

describe("proxies", () => {
  it("reach no child under POSIX rules, in either spelling", () => {
    const names = ["http_proxy", "https_proxy", "all_proxy", "no_proxy", "ftp_proxy"];
    const inherited = {
      PATH: "/bin",
      PROXY_PAC_NOTE: "kept",
      ...Object.fromEntries(
        names.flatMap((name) => [
          [name, "http://proxy.example"],
          [name.toUpperCase(), "http://proxy.example"],
        ]),
      ),
    };
    for (const env of [
      runnerBaseEnvironment(inherited, { platform: "linux" }),
      sessionEnvironment(inherited, "/scratch/case", {}, { platform: "linux" }),
      childEnvironment(inherited, "/scratch/case", { platform: "linux" }),
    ]) {
      expect(Object.keys(env).filter((name) => /_proxy$/i.test(name))).toEqual([]);
      expect(env.PROXY_PAC_NOTE).toBe("kept");
    }
  });
});

describe("NODE_V8_COVERAGE", () => {
  it("is set empty for every child, so Node does not copy the parent's value back in", () => {
    const env = sessionEnvironment(
      { Node_V8_Coverage: "/inherited/coverage" },
      "/scratch/case",
      {},
      { platform: "win32" },
    );
    expect(Object.keys(env).filter((name) => name.toUpperCase() === "NODE_V8_COVERAGE")).toEqual(["NODE_V8_COVERAGE"]);
    expect(env.NODE_V8_COVERAGE).toBe("");
  });

  it("writes no coverage from a real child of a parent that has it set", () => {
    const dir = tempDir("hkn-pi-coverage-test-");
    const coverage = join(dir, "coverage");
    mkdirSync(coverage);
    const child = join(dir, "child.cjs");
    writeFileSync(
      child,
      `process.stdout.write(JSON.stringify({ pid: process.pid, coverage: process.env.NODE_V8_COVERAGE ?? null }));`,
    );
    // The parent builds the child's environment as the runner does, from its own.
    const parent = join(dir, "parent.mjs");
    const runner = new URL("../.capture/pi/probe-sessions-runner.mjs", import.meta.url).href;
    writeFileSync(
      parent,
      `import { spawnSync } from "node:child_process";
const { sessionEnvironment } = await import(${JSON.stringify(runner)});
const env = sessionEnvironment(process.env, ${JSON.stringify(join(dir, "case"))}, {});
const run = spawnSync(process.execPath, [${JSON.stringify(child)}], { env, encoding: "utf8" });
process.stdout.write(run.stdout);`,
    );
    const run = spawnSync(process.execPath, [parent], {
      env: { ...process.env, NODE_V8_COVERAGE: coverage },
      encoding: "utf8",
    });
    expect(run.status, run.stderr).toBe(0);
    const seen = JSON.parse(run.stdout);
    expect(seen.coverage ?? "").toBe("");
    // The parent writes its own coverage file; the child writes none.
    expect(readdirSync(coverage).filter((file) => file.includes(`-${seen.pid}-`))).toEqual([]);
  });
});

describe("XDG base directories", () => {
  it("move into the case folder, and no inherited XDG name survives, in any Windows spelling", () => {
    const inherited = {
      Xdg_Config_Home: "/real/.config",
      XDG_CONFIG_DIRS: "/etc/xdg",
      Xdg_Data_Dirs: "/usr/share",
      XDG_RUNTIME_DIR: "/run/user/1000",
    };
    const env = sessionEnvironment(inherited, "/scratch/case", {}, { platform: "win32" });
    expect(
      Object.keys(env)
        .filter((name) => /^XDG_/i.test(name))
        .sort(),
    ).toEqual(["XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME"]);
    expect(env.XDG_CONFIG_HOME).toBe(resolve("/scratch/case", "xdg", "config"));
  });

  it("keep an inherited git/ignore from hiding an untracked source from the evidence check", () => {
    const repo = tempDir("hkn-pi-xdg-repo-");
    const git = (...args) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
        cwd: repo,
        encoding: "utf8",
      });
    git("init", "-q");
    writeFileSync(join(repo, ".gitattributes"), "* text=auto eol=lf\n");
    mkdirSync(join(repo, "packages", "a", "src"), { recursive: true });
    writeFileSync(join(repo, "packages", "a", "src", "tracked.ts"), "export {};\n");
    git("add", ".");
    git("commit", "-q", "-m", "c");
    writeFileSync(join(repo, "packages", "a", "src", "hidden.ts"), "export {};\n");
    // An inherited XDG_CONFIG_HOME whose git/ignore hides it.
    const xdg = tempDir("hkn-pi-xdg-home-");
    mkdirSync(join(xdg, "git"));
    writeFileSync(join(xdg, "git", "ignore"), "packages/a/src/hidden.ts\n");
    const name = process.platform === "win32" ? "Xdg_Config_Home" : "XDG_CONFIG_HOME";
    const state = checkoutState(repo, [":(glob)packages/*/src/**"], {
      root: tempDir("hkn-pi-xdg-root-"),
      baseEnv: { ...process.env, [name]: xdg },
    });
    expect(state.differing).toEqual(["?? packages/a/src/hidden.ts"]);
  });
});

describe("withProcessEnvironment changes the real environment", () => {
  it("keeps the process.env object, so a child spawned from the environment block sees the change too", async () => {
    const saved = process.env;
    const home = tempDir("hkn-pi-env-block-test-");
    let inside;
    await withProcessEnvironment(childEnvironment(process.env, home), () => {
      inside = process.env;
    });
    // Replacing the object would not reach Node 24.23's getEnvPairs() path.
    expect(inside).toBe(saved);
    expect(process.env).toBe(saved);
  });
});

describe("evidence sources", () => {
  it("refuse the evidence when harness-playback.ts, which writes the hook, has an uncommitted change", () => {
    const repo = tempDir("hkn-pi-evidence-repo-");
    const git = (...args) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
        cwd: repo,
        encoding: "utf8",
      });
    git("init", "-q");
    writeFileSync(join(repo, ".gitattributes"), "* text=auto eol=lf\n");
    mkdirSync(join(repo, "packages", "cli", "test"), { recursive: true });
    mkdirSync(join(repo, "packages", "adapter-pi", "src"), { recursive: true });
    writeFileSync(join(repo, "packages", "cli", "test", "harness-playback.ts"), "export const reason = 'a';\n");
    writeFileSync(join(repo, "packages", "adapter-pi", "src", "shim.ts"), "export {};\n");
    git("add", ".");
    git("commit", "-q", "-m", "c");
    const clean = checkoutState(repo, EVIDENCE_SOURCES, {
      root: tempDir("hkn-pi-evidence-root-"),
      baseEnv: process.env,
    });
    expect(clean.differing).toEqual([]);
    writeFileSync(join(repo, "packages", "cli", "test", "harness-playback.ts"), "export const reason = 'b';\n");
    const edited = checkoutState(repo, EVIDENCE_SOURCES, {
      root: tempDir("hkn-pi-evidence-root-"),
      baseEnv: process.env,
    });
    expect(edited.differing).toEqual([" M packages/cli/test/harness-playback.ts"]);
  });

  it("cover what the extension's build loads, and nothing a test changes", () => {
    for (const path of [
      "packages/cli/test/harness-playback.ts",
      "packages/adapter-pi/src/shim.ts",
      "packages/runtime/src/dispatch.ts",
      "packages/sdk/src/index.ts",
      "packages/sdk/package.json",
      "pnpm-lock.yaml",
      "scripts/ts-resolve-hook.mjs",
      ".capture/pi/hooknostic-capture.ts",
      "scripts/pty-host.mjs",
      "scripts/pty-process.mjs",
      ".capture/shell-dialects/redaction.mjs",
    ]) {
      expect(isEvidenceSource(path), path).toBe(true);
    }
    for (const path of ["packages/adapter-pi/src/shim.test.ts", "packages/cli/test/other.test.ts", "docs/design.md"]) {
      expect(isEvidenceSource(path), path).toBe(false);
    }
  });

  it("report a loaded file the check does not cover, and an unverified dist folder", () => {
    const repo = resolve("/repo");
    const scratch = resolve("/scratch");
    const files = [
      resolve(repo, "packages/cli/test/harness-playback.ts"),
      resolve(repo, "packages/sdk/dist/index.js"),
      resolve(repo, "packages/agent-plugin/dist/index.js"),
      resolve(repo, "node_modules/.pnpm/zod@4.6.7/node_modules/zod/index.js"),
      resolve(scratch, "template/project/playback-hooks.ts"),
      resolve(repo, "packages/cli/test/helper.ts"),
      resolve("/elsewhere/module.mjs"),
    ];
    expect(distPackages(repo, files)).toEqual(["agent-plugin", "sdk"]);
    expect(uncoveredLoads(repo, files, { root: scratch, verifiedDists: ["sdk"] })).toEqual(
      [resolve("/elsewhere/module.mjs"), "packages/agent-plugin/dist/index.js", "packages/cli/test/helper.ts"].sort(),
    );
  });

  it("find a dist file that differs from a fresh compile, or is missing from either side", () => {
    const built = tempDir("hkn-pi-dist-built-");
    const dist = tempDir("hkn-pi-dist-current-");
    for (const dir of [built, dist]) mkdirSync(join(dir, "sub"));
    writeFileSync(join(built, "same.js"), "a");
    writeFileSync(join(dist, "same.js"), "a");
    writeFileSync(join(built, "sub", "changed.js"), "new");
    writeFileSync(join(dist, "sub", "changed.js"), "old");
    writeFileSync(join(built, "added.js"), "x");
    writeFileSync(join(dist, "stale.js"), "x");
    // Maps and declarations differ by their build folder's paths: presence only.
    writeFileSync(join(built, "same.js.map"), '{"sources":["../src/same.ts"]}');
    writeFileSync(join(dist, "same.js.map"), '{"sources":["../../elsewhere/src/same.ts"]}');
    expect(compareDist(built, dist)).toEqual(["added.js", "stale.js", "sub/changed.js"]);
  });

  it("find a vendored manifest or licence whose bytes differ, whose text the notices carry", () => {
    const built = tempDir("hkn-pi-dist-built-");
    const dist = tempDir("hkn-pi-dist-current-");
    for (const dir of [built, dist]) mkdirSync(join(dir, "vendor"));
    writeFileSync(join(built, "vendor", "LICENSE"), "fresh licence");
    writeFileSync(join(dist, "vendor", "LICENSE"), "stale licence");
    writeFileSync(join(built, "vendor", "package.json"), '{"version":"7.1.2"}');
    writeFileSync(join(dist, "vendor", "package.json"), '{"version":"7.1.1"}');
    writeFileSync(join(built, "index.d.ts"), "// built here");
    writeFileSync(join(dist, "index.d.ts"), "// built elsewhere");
    expect(compareDist(built, dist)).toEqual(["vendor/LICENSE", "vendor/package.json"]);
  });

  it("name the step a package's bundle script runs after tsc", () => {
    expect(
      afterStep({
        scripts: { bundle: "node ../../scripts/build-package-dist.mjs --after scripts/inline-vendored.mjs" },
      }),
    ).toBe("scripts/inline-vendored.mjs");
    expect(afterStep({ scripts: { bundle: "node ../../scripts/build-package-dist.mjs" } })).toBeUndefined();
    expect(afterStep({})).toBeUndefined();
  });

  it.runIf(existsSync(resolve(import.meta.dirname, "../packages/sdk/dist/vendor/cross-spawn/escape.js")))(
    "find the SDK's dist to be what its sources build to, its inlined cross-spawn included (ADR-0050)",
    () => {
      // A plain tsc compile lacks the inlining step, so every vendored file
      // would differ, and a correctly built SDK would fail the evidence check.
      const repo = resolve(import.meta.dirname, "..");
      expect(verifyDist(repo, "sdk", { root: tempDir("hkn-pi-verify-sdk-"), baseEnv: process.env })).toEqual([]);
    },
    120_000,
  );
  it("find a file in dist that tsc does not write, such as a package.json the license plugin would read", () => {
    const built = tempDir("hkn-pi-dist-built-");
    const dist = tempDir("hkn-pi-dist-current-");
    writeFileSync(join(built, "index.js"), "a");
    writeFileSync(join(dist, "index.js"), "a");
    writeFileSync(join(dist, "package.json"), '{"name":"@hooknostic/sdk","version":"9.9.9"}');
    expect(compareDist(built, dist)).toEqual(["package.json"]);
  });
});

describe("observePty", () => {
  const standIn = (dir, body) => {
    const script = join(dir, "stand-in.cjs");
    writeFileSync(script, body);
    return script;
  };
  const watch = async (ms, check) => {
    const stop = Date.now() + ms;
    while (Date.now() < stop) {
      check();
      await delay(50);
    }
  };

  it("fails the session, with the exit code, when the PTY's process exits during the observation", async (ctx) => {
    if (ptyUnavailable !== undefined) ctx.skip(ptyUnavailable);
    const scratch = tempDir("hkn-pi-observe-test-");
    const host = join(scratch, "host");
    mkdirSync(host);
    // Exits 3 shortly after starting, as a crash after the first settle would.
    const script = standIn(scratch, "setTimeout(() => process.exit(3), 300);\n");
    const starter = hostStarter();
    const child = startPty(process.execPath, [script], {
      cwd: host,
      env: sessionEnvironment(process.env, host, {}),
      root: scratch,
      startProcess: starter.startProcess,
    });
    try {
      await child.ready;
      await expect(observePty(child, (check) => watch(4000, check))).rejects.toThrow(/exit code 3/);
    } finally {
      await endPty(child, starter);
    }
  });

  it("passes when the PTY's process stays up until the runner's own teardown", async (ctx) => {
    if (ptyUnavailable !== undefined) ctx.skip(ptyUnavailable);
    const scratch = tempDir("hkn-pi-observe-test-");
    const host = join(scratch, "host");
    mkdirSync(host);
    const script = standIn(scratch, "setInterval(() => {}, 1000);\n");
    const starter = hostStarter();
    const child = startPty(process.execPath, [script], {
      cwd: host,
      env: sessionEnvironment(process.env, host, {}),
      root: scratch,
      startProcess: starter.startProcess,
    });
    try {
      await child.ready;
      await expect(observePty(child, (check) => watch(1500, check))).resolves.toBeUndefined();
    } finally {
      await endPty(child, starter);
    }
  });
});

describe("printModeExitProblem", () => {
  const events = { agent_settled: 1, session_shutdown: 1 };
  // The stop-prevent sessions' scripted model.
  const turns = [
    { kind: "text", text: "FIRST_REPLY" },
    { kind: "text", text: "CONTINUED_REPLY" },
  ];

  it("accepts an orderly exit after one request, printing the first reply: no continuation", () => {
    expect(printModeExitProblem({ code: 0, stdout: "FIRST_REPLY\n" }, { turns, served: 1, events })).toBeUndefined();
  });

  it("accepts an orderly exit after two requests, printing the continuation's reply", () => {
    const continued = { agent_settled: 2, session_shutdown: 1 };
    expect(
      printModeExitProblem({ code: 0, stdout: "CONTINUED_REPLY\n" }, { turns, served: 2, events: continued }),
    ).toBeUndefined();
  });

  it("rejects a printed reply that is not the last one served", () => {
    expect(printModeExitProblem({ code: 0, stdout: "FIRST_REPLY" }, { turns, served: 2, events })).toMatch(
      /not the reply to the last of 2/,
    );
    expect(printModeExitProblem({ code: 0, stdout: "CONTINUED_REPLY" }, { turns, served: 1, events })).toMatch(
      /not the reply to the last of 1/,
    );
    expect(printModeExitProblem({ code: 0, stdout: "" }, { turns, served: 1, events })).toMatch(/not the reply/);
  });

  it("rejects a crash: a non-zero code, a signal, no request served, or no session_shutdown", () => {
    expect(printModeExitProblem({ code: 1, stdout: "" }, { turns, served: 1, events })).toMatch(/code 1/);
    expect(printModeExitProblem({ code: null, signal: "SIGKILL", stdout: "" }, { turns, served: 1, events })).toMatch(
      /SIGKILL/,
    );
    expect(printModeExitProblem({ code: 0, stdout: "FIRST_REPLY" }, { turns, served: 0, events })).toMatch(
      /served no request/,
    );
    expect(
      printModeExitProblem({ code: 0, stdout: "FIRST_REPLY" }, { turns, served: 1, events: { agent_settled: 1 } }),
    ).toMatch(/session_shutdown/);
  });
});

describe("bundledModules", () => {
  it("lists a bundled module whose path contains a space, from esbuild's own input list", async () => {
    const { bundleRuntime } = await import("../packages/core/src/bundle.ts");
    const project = tempDir("hkn-pi-bundle-test-");
    mkdirSync(join(project, "dir with space"));
    writeFileSync(join(project, "dir with space", "spaced module.ts"), "export const spaced = 'hkn-spaced';\n");
    const bundle = await bundleRuntime({
      source: 'import { spaced } from "./dir with space/spaced module.ts";\nconsole.log(spaced);\n',
      resolveDir: project,
    });
    // As the runner keeps it: the extension on disk beside its input list.
    const artifactDir = join(project, "artifact");
    mkdirSync(join(artifactDir, ".pi", "extensions"), { recursive: true });
    writeFileSync(join(artifactDir, ".pi", "extensions", "hooknostic.js"), bundle.code);
    const listed = bundledModules({ artifactDir, bundleInputs: bundle.inputs }).map((file) =>
      realpathSync.native(file),
    );
    expect(listed).toContain(realpathSync.native(join(project, "dir with space", "spaced module.ts")));
  });

  it("refuses a build that reported no input list", () => {
    expect(() => bundledModules({ artifactDir: "/nowhere" })).toThrow(/no bundle inputs/);
  });
});

describe("unknown is never nothing", () => {
  it("refuses a bundle input list that is missing, undefined, empty, or names no file", () => {
    const real = join(tempDir("hkn-pi-inputs-test-"), "module.ts");
    writeFileSync(real, "export {};\n");
    expect(() => bundledModules({})).toThrow(/no bundle inputs/);
    expect(() => bundledModules({ bundleInputs: undefined })).toThrow(/no bundle inputs/);
    // What bundleInputs leaves when every metafile entry was excluded.
    expect(() => bundledModules({ bundleInputs: [] })).toThrow(/empty list/);
    expect(() => bundledModules({ bundleInputs: ["relative/module.ts"] })).toThrow(/no file on disk/);
    expect(() => bundledModules({ bundleInputs: [join(real, "..", "missing.ts")] })).toThrow(/no file on disk/);
    expect(bundledModules({ bundleInputs: [real] })).toEqual([real]);
  });

  it("refuses a load record that is empty, or lacks harness-playback.ts, which the build always loads", () => {
    const repo = tempDir("hkn-pi-loads-repo-");
    const fixture = join(repo, "packages", "cli", "test", "harness-playback.ts");
    expect(() => recordedLoads(repo, [])).toThrow(/did not report harness-playback.ts/);
    expect(() => recordedLoads(repo, [join(repo, "packages", "core", "src", "bundle.ts")])).toThrow(
      /did not report harness-playback.ts/,
    );
    expect(recordedLoads(repo, [fixture])).toEqual([fixture]);
  });
});

describe("license files", () => {
  it("refuse the evidence when a workspace license or notice file has an uncommitted change", () => {
    const repo = tempDir("hkn-pi-license-repo-");
    const git = (...args) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
        cwd: repo,
        encoding: "utf8",
      });
    git("init", "-q");
    writeFileSync(join(repo, ".gitattributes"), "* text=auto eol=lf\n");
    writeFileSync(join(repo, "LICENSE"), "root license\n");
    mkdirSync(join(repo, "packages", "sdk", "src"), { recursive: true });
    writeFileSync(join(repo, "packages", "sdk", "LICENSE"), "sdk license\n");
    writeFileSync(join(repo, "packages", "sdk", "src", "index.ts"), "export {};\n");
    git("add", ".");
    git("commit", "-q", "-m", "c");
    const state = () =>
      checkoutState(repo, EVIDENCE_SOURCES, { root: tempDir("hkn-pi-license-root-"), baseEnv: process.env }).differing;
    expect(state()).toEqual([]);
    writeFileSync(join(repo, "LICENSE"), "root license, edited\n");
    writeFileSync(join(repo, "packages", "sdk", "LICENSE"), "sdk license, edited\n");
    // A new notice file the plugin would read too.
    writeFileSync(join(repo, "packages", "sdk", "NOTICE.md"), "notice\n");
    expect(state().sort()).toEqual([" M LICENSE", " M packages/sdk/LICENSE", "?? packages/sdk/NOTICE.md"].sort());
  });

  it("are evidence sources, at the root and in each package, in any case", () => {
    for (const path of ["LICENSE", "license.md", "packages/sdk/LICENSE", "packages/core/Notice", "COPYING"]) {
      expect(isEvidenceSource(path), path).toBe(true);
    }
    expect(isEvidenceSource("packages/sdk/src/LICENSE.ts")).toBe(true);
    expect(isEvidenceSource("docs/LICENSE")).toBe(false);
  });
});

describe("strayManifests", () => {
  it("finds a package.json between the scratch folder and the checkout, or a Plug'n'Play manifest above it", () => {
    const outside = tempDir("hkn-pi-stray-outside-");
    const repo = join(outside, "checkout");
    mkdirSync(repo);
    // Past the checkout's named manifest, which ends the license plugin's walk.
    writeFileSync(join(outside, "package.json"), '{"name":"elsewhere"}');
    const scratch = join(repo, ".capture", "pi", "scratch", "runs");
    mkdirSync(scratch, { recursive: true });
    writeFileSync(join(repo, "package.json"), '{"name":"hooknostic-monorepo"}');
    expect(strayManifests(repo, scratch)).toEqual([]);
    writeFileSync(join(repo, ".capture", "pi", "scratch", "package.json"), '{"name":"@hooknostic/stray"}');
    writeFileSync(join(scratch, ".pnp.cjs"), "");
    writeFileSync(join(outside, ".pnp.data.json"), "{}");
    expect(strayManifests(repo, scratch).sort()).toEqual(
      [
        join(repo, ".capture", "pi", "scratch", "package.json"),
        join(scratch, ".pnp.cjs"),
        join(outside, ".pnp.data.json"),
      ].sort(),
    );
  });
});

describe("node-pty's spawn-helper", () => {
  // A node-pty folder whose native module loaded from prebuilds/darwin-arm64.
  const fakeNodePty = (helper) => {
    const root = tempDir("hkn-pi-node-pty-");
    mkdirSync(join(root, "lib"));
    mkdirSync(join(root, "prebuilds", "darwin-arm64"), { recursive: true });
    writeFileSync(join(root, "package.json"), '{"name":"node-pty","version":"1.1.0"}');
    writeFileSync(
      join(root, "lib", "utils.js"),
      'exports.loadNativeModule = () => ({ dir: "../prebuilds/darwin-arm64/", module: {} });\n',
    );
    const path = join(root, "prebuilds", "darwin-arm64", "spawn-helper");
    if (helper !== undefined) {
      writeFileSync(path, "");
      // Windows has no execute bit: there every file reads as not executable.
      if (process.platform !== "win32") chmodSync(path, helper);
    }
    return { root, path };
  };

  it("is refused when not executable, as node-pty 1.1.0 publishes it (0644), saying how to fix it", () => {
    const problem = spawnHelperProblem("/pty/prebuilds/darwin-arm64/spawn-helper", 0o100644);
    expect(problem).toMatch(/not executable \(mode 0644\)/);
    expect(problem).toMatch(/posix_spawnp failed/);
    expect(problem).toContain('chmod +x "/pty/prebuilds/darwin-arm64/spawn-helper"');
    expect(spawnHelperProblem("/pty/spawn-helper", undefined)).toMatch(/missing/);
    expect(spawnHelperProblem("/pty/spawn-helper", 0o100755)).toBeUndefined();
  });

  it("is found where node-pty loaded its native module from, and checked there on macOS only", () => {
    const fake = fakeNodePty(0o644);
    expect(spawnHelperPath(fake.root)).toBe(fake.path);
    expect(spawnHelperCheck({ platform: "darwin", root: fake.root })).toMatch(/not executable/);
    expect(spawnHelperCheck({ platform: "darwin", root: fakeNodePty(undefined).root })).toMatch(/missing/);
    // Linux uses forkpty and Windows ConPTY: no helper to check.
    expect(spawnHelperCheck({ platform: "linux", root: fake.root })).toBeUndefined();
    expect(spawnHelperCheck({ platform: "win32", root: fake.root })).toBeUndefined();
    // This install: the helper sits beside the pty.node node-pty loads.
    expect(existsSync(join(dirname(spawnHelperPath()), "pty.node"))).toBe(true);
    expect(spawnHelperPath().startsWith(nodePtyRoot())).toBe(true);
  });

  it("is described, with the command and folder, without any environment value", () => {
    const fake = fakeNodePty(0o644);
    const missing = join(fake.root, "no-such-folder");
    const details = spawnFailureDetails({
      command: process.execPath,
      cwd: missing,
      platform: "darwin",
      root: fake.root,
    });
    expect(details).toContain(`file: ${process.execPath} (exists, a file`);
    expect(details).toContain(`working folder: ${missing} (does not exist)`);
    expect(details).toContain(`spawn-helper: ${fake.path} (exists, a file`);
    expect(details).toMatch(/errno: not reported/);
    expect(spawnFailureDetails({ command: "pi", cwd: fake.root, platform: "linux" })).toBe(
      `file: pi (not absolute: looked up on the PTY's PATH)\nworking folder: ${fake.root} (exists, a folder, mode ${`0${(statSync(fake.root).mode & 0o7777).toString(8)}`})`,
    );
  });
});

describe("a PTY that cannot start", () => {
  it("is reported by the host with the file, the folder and whether each exists, and no environment value", async () => {
    const scratch = tempDir("hkn-pi-pty-fail-");
    const host = join(scratch, "host");
    mkdirSync(host);
    // node-pty's own failure, as pty.cc throws it on macOS.
    const failing = join(scratch, "failing-spawn.mjs");
    writeFileSync(
      failing,
      `import { createRequire } from "node:module";
createRequire(${JSON.stringify(pathToFileURL(join(process.cwd(), "packages", "cli", "package.json")).href)})("node-pty").spawn = () => {
  throw new Error("posix_spawnp failed.");
};
`,
    );
    const missing = join(scratch, "no-such-folder");
    const env = sessionEnvironment(process.env, host, { HKN_TEST_MARKER: "hkn-marker-value-7f3" });
    const starter = hostStarter(["--import", pathToFileURL(failing).href]);
    const child = startPty(process.execPath, [], {
      cwd: missing,
      env,
      hostCwd: host,
      root: scratch,
      startProcess: starter.startProcess,
    });
    let message;
    try {
      await child.ready.catch((error) => (message = error.message));
    } finally {
      await endPty(child, starter);
    }
    expect(message).toBeDefined();
    // On a Mac whose helper cannot run, the host refuses before node-pty fails.
    expect(message).toMatch(ptyUnavailable === undefined ? /posix_spawnp failed\./ : /spawn-helper/);
    // node-pty's own failure is described with the PTY's folder, not the
    // host's. The shared host's spawn-helper refusal on a Mac is the reason
    // alone (scripts/pty-process.test.mjs).
    if (ptyUnavailable === undefined) {
      expect(message).toContain(`file: ${process.execPath} (exists, a file`);
      expect(message).toContain(`working folder: ${missing} (does not exist)`);
    }
    expect(message).not.toContain("hkn-marker-value-7f3");
  });
});
