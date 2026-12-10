// What .capture/pi/probe-sessions.mjs decides before it starts pi
// (.capture/pi/probe-sessions-runner.mjs): `--scratch` and `--runs` operands
// never name a session, every name a child gets is set once in any spelling,
// a home or state location outside the scratch folder is refused, a
// committed record is written whole and never replaced, and a library's
// child sees the isolated environment (.capture/README.md). No secret
// reaches a child, each child starts in its own scratch folder, git reads no
// outside configuration and writes nothing, and a PTY's helpers start in the
// PTY host's isolated folder and environment.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

import { afterEach, describe, expect, it } from "vitest";

import {
  assertInside,
  childEnvironment,
  gitEnvironment,
  gitInCheckout,
  loadInFolder,
  parseSessionArguments,
  runnerBaseEnvironment,
  sessionEnvironment,
  startPty,
  withProcessEnvironment,
  writeNewRecord,
} from "../.capture/pi/probe-sessions-runner.mjs";

const tempDirs = [];
const tempDir = (prefix) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});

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

describe("git", () => {
  // A stand-in for git that records what it was started with.
  const recorder = (log) => (file, args, options) => {
    const script = join(log, "..", "record.cjs");
    writeFileSync(
      script,
      `require("node:fs").writeFileSync(${JSON.stringify(log)}, JSON.stringify({ cwd: process.cwd(), argv: process.argv.slice(2), env: Object.fromEntries(Object.entries(process.env).filter(([name]) => /^GIT_/i.test(name))) }));`,
    );
    return execFileSync(process.execPath, [script, file, ...args], options);
  };

  it("starts in its scratch folder, pointed at the checkout, with no configuration from outside and no optional locks", () => {
    const scratch = tempDir("hkn-pi-git-test-");
    const root = join(scratch, "git");
    // Mixed case where a Windows child reads it as git's own name.
    const spelled = (name) => (process.platform === "win32" ? name.toLowerCase().replace(/^git/, "Git") : name);
    const inherited = {
      ...process.env,
      [spelled("GIT_DIR")]: join(scratch, "elsewhere", ".git"),
      GIT_CONFIG_SYSTEM: join(scratch, "elsewhere", "gitconfig"),
      [spelled("GIT_CONFIG_GLOBAL")]: join(scratch, "elsewhere", "global"),
    };
    const env = gitEnvironment(inherited, root);
    const log = join(scratch, "git.json");
    gitInCheckout("/the/checkout", ["diff", "--name-only", "HEAD"], { cwd: root, env, exec: recorder(log) });
    const seen = JSON.parse(readFileSync(log, "utf8"));
    expect(realpathSync.native(seen.cwd)).toBe(realpathSync.native(root));
    expect(seen.argv).toEqual(["git", "--no-optional-locks", "-C", "/the/checkout", "diff", "--name-only", "HEAD"]);
    expect(
      Object.keys(seen.env)
        .map((name) => name.toUpperCase())
        .sort(),
    ).toEqual(["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "GIT_OPTIONAL_LOCKS"].sort());
    const global = Object.entries(seen.env).find(([name]) => name.toUpperCase() === "GIT_CONFIG_GLOBAL")[1];
    expect(readFileSync(global, "utf8")).toBe("");
    expect(() => assertInside(scratch, env, [root])).not.toThrow();
  });

  it("leaves the checkout's index as it was when a file's stat changed", () => {
    const repo = tempDir("hkn-pi-git-repo-");
    const git = (...args) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
        cwd: repo,
        encoding: "utf8",
      });
    git("init", "-q");
    writeFileSync(join(repo, "tracked.txt"), "x\n");
    git("add", "tracked.txt");
    git("commit", "-q", "-m", "c");
    // Same content, new mtime: a refreshing git would rewrite the index.
    const later = new Date(Date.now() + 60_000);
    utimesSync(join(repo, "tracked.txt"), later, later);
    const index = () =>
      createHash("sha256")
        .update(readFileSync(join(repo, ".git", "index")))
        .digest("hex");
    const before = index();
    const scratch = tempDir("hkn-pi-git-test-");
    const run = (args) => gitInCheckout(repo, args, { cwd: scratch, env: gitEnvironment(process.env, scratch) });
    // What cleanRevision runs.
    expect(run(["status", "--porcelain=v1", "--untracked-files=all", "--", "."])).toBe("");
    expect(run(["rev-parse", "--short", "HEAD"])).toMatch(/^[0-9a-f]{7,}$/);
    expect(index()).toBe(before);
    // And it still reports a real change, staged or not, and an untracked file.
    writeFileSync(join(repo, "tracked.txt"), "y\n");
    writeFileSync(join(repo, "new.txt"), "n\n");
    const changed = run(["status", "--porcelain=v1", "--untracked-files=all", "--", "."]).split("\n");
    expect(changed.map((line) => line.trim()).sort()).toEqual(["?? new.txt", "M tracked.txt"]);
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

  it("runs the PTY from a host in the scratch folder, and node-pty's teardown helper starts there, isolated", async () => {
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
    const child = startPty(process.execPath, [target(scratch), seen], {
      cwd: project,
      env,
      hostCwd: host,
      execArgv: ["--import", forkRecorder(scratch)],
    });
    try {
      const { hostCwd } = await child.ready;
      expect(realpathSync.native(hostCwd)).toBe(realpathSync.native(host));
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
        // ConPTY's kill forks conpty_console_list_agent, with no options.
        await until(() => existsSync(forks), "node-pty's fork");
        const [helper] = readFileSync(forks, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line));
        expect(helper.module).toMatch(/conpty_console_list_agent/);
        expect(helper.options).toBeNull();
        expect(realpathSync.native(helper.cwd)).toBe(realpathSync.native(host));
        expect(helper.marker).toBe("isolated");
        expect(helper.secret).toBeNull();
      }
    } finally {
      child.kill();
      await Promise.race([child.exited, delay(5000)]);
      // The host stays a moment for node-pty's helper, in its scratch folder.
      const gone = new Promise((done) => (child.host.exitCode !== null ? done() : child.host.once("exit", done)));
      if (child.host.connected) child.host.disconnect();
      await Promise.race([gone, delay(10_000)]);
    }
  });
});
