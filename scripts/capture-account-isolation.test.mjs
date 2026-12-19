// No capture runner starts a harness against the account's own home: every
// Copilot capture process starts in a Copilot launch of a run folder of its own
// (.capture/copilot/isolation.mjs: copilotLaunch and copilotEnvironment, on
// scripts/isolated-launch.mjs's caseLaunch; scripts/copilot-runner-launches.test.mjs
// pins each runner's), and
// the Codex account-skills control runs under a disposable profile, or not at
// all where Codex would read the real one.
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

import { profileReadLimit } from "./isolated-launch.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const root = mkdtempSync(join(tmpdir(), "hooknostic-capture-isolation-"));

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

/**
 * Every runner that starts a Copilot process, and how many raw `...process.env`
 * spreads each may keep: none.
 */
const COPILOT_RUNNERS = {
  ".capture/copilot/surface-probe.mjs": 0,
  ".capture/copilot/surface-probe-pty.mjs": 0,
  ".capture/copilot/claude-settings-probe.mjs": 0,
  ".capture/copilot/session-start-notify.mjs": 0,
  ".capture/copilot/session-start-notify-pty.mjs": 0,
  ".capture/copilot/probe.mjs": 0,
  ".capture/copilot/transport-probe.mjs": 0,
  ".capture/copilot/project-transport-probe.mjs": 0,
  ".capture/copilot/interactive-skill-probe.mjs": 0,
  ".capture/copilot/interactive-compact-probe.mjs": 0,
  ".capture/copilot/interactive-approval-run.mjs": 0,
  ".capture/copilot/installed-plugin-probe.mjs": 0,
  ".capture/copilot/stop-prevent-probe.mjs": 0,
  ".capture/copilot/stop-transcript-probe.mjs": 0,
  // The one stop probe that passes a provider on: by name, through isolation.mjs.
  ".capture/copilot/stop-transcript-provider-probe.mjs": 0,
  ".capture/interrupt/copilot-pty.mjs": 0,
  ".capture/reply-surrogates/drive.mjs": 0,
  // The two runners' own environment builders, held to the same rules.
  ".capture/interrupt/copilot-env.mjs": 0,
  ".capture/reply-surrogates/copilot-env.mjs": 0,
};

describe("the Copilot capture runners", () => {
  it.each(Object.entries(COPILOT_RUNNERS))(
    "%s builds every Copilot environment through isolation.mjs",
    (file, spreads) => {
      const source = readFileSync(join(ROOT, file), "utf8");
      // Through the shared builder, directly, by the probe module's copilotEnv,
      // or by the runner's own builder module (listed above, which names it).
      expect(source, file).toMatch(
        /copilotEnvironment\(|copilotEnv\(|headless\(|copilotInterruptEnvironment\(|copilotSurrogateEnvironment\(/,
      );
      expect(source.match(/\.\.\.process\.env\b/g) ?? [], file).toHaveLength(spreads);
      // Nor this process's whole environment handed over as is, or as a fallback.
      expect(source, file).not.toMatch(/env:\s*process\.env\s*[,}]|:\s*process\.env\s*\)/);
      // Git setup runs in the case's launch (isolation.mjs runInLaunch), on
      // every harness branch, and the binary lookup's npm through the shared
      // lookup (isolated-launch.mjs npmGlobalModules).
      expect(source.match(/exec(?:File)?Sync\("(?:git|npm)"/g) ?? [], file).toEqual([]);
      // No raw --version either: Copilot's runs under a session's isolation,
      // and the surrogate driver's Claude branch's as a helper in scratch.
      expect(source.match(/execFileSync\(BIN, \["--version"\]/g) ?? [], file).toEqual([]);
    },
  );
});

describe("every child a Copilot runner starts", () => {
  // A recording spawn: child_process patched in a Node child, with the change
  // synced into ES module imports, so isolation.mjs's own calls are recorded
  // and nothing runs.
  const RECORDER = `import { createRequire, syncBuiltinESMExports } from "node:module";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
const childProcess = createRequire(import.meta.url)("node:child_process");
const records = [];
for (const name of ["execFileSync", "spawn"]) {
  const real = childProcess[name];
  childProcess[name] = (command, args, options) => {
    records.push({ name, command, args, cwd: options?.cwd ?? null, claudeConfig: options?.env?.CLAUDE_CONFIG_DIR ?? null });
    if (name === "spawn") return real(process.execPath, ["-e", ""], { stdio: "ignore", cwd: process.cwd() });
    return "GitHub Copilot CLI 9.9.9\\n";
  };
}
syncBuiltinESMExports();
const isolation = await import(process.argv[2]);
const root = process.argv[3];
const scratch = mkdtempSync(join(root, "case-"));
const outcome = (run) => {
  try {
    run();
    return "ran";
  } catch (error) {
    return String(error.message);
  }
};
const launch = isolation.copilotLaunch(scratch);
const project = join(scratch, "project");
const result = {
  version: (() => {
    try {
      return isolation.copilotVersion("copilot", root);
    } catch (error) {
      return String(error.message);
    }
  })(),
  helperWithout: outcome(() => isolation.runInLaunch(launch, "git", ["init", "-q"], {})),
  helperOutside: outcome(() => isolation.runInLaunch(launch, "git", ["init", "-q"], { cwd: root })),
  helperInside: outcome(() => isolation.runInLaunch(launch, "git", ["init", "-q"], { cwd: project })),
  spawnWithout: outcome(() => isolation.spawnInLaunch(launch, "git", ["http-backend"], {})),
  records,
  scratch,
  project,
};
process.stdout.write(JSON.stringify(result));
`;

  it("gets a working folder inside its scratch folder, and one given none is refused", () => {
    const script = join(root, "record-children.mjs");
    writeFileSync(script, RECORDER);
    const folder = mkdtempSync(join(root, "children-"));
    const isolation = pathToFileURL(join(ROOT, ".capture/copilot/isolation.mjs")).href;
    const result = spawnSync(process.execPath, ["--experimental-strip-types", script, isolation, folder], {
      cwd: folder,
      encoding: "utf8",
      timeout: 120_000,
    });
    expect(result.status, result.stderr).toBe(0);
    const seen = JSON.parse(result.stdout.trim().split("\n").at(-1));
    // --version runs in a scratch folder of its own, inside the root it was given.
    expect(seen.version).toBe("GitHub Copilot CLI 9.9.9");
    const version = seen.records.find((record) => record.args?.[0] === "--version");
    expect(version?.cwd ?? null, "the --version call's working folder").not.toBeNull();
    expect(version.cwd.startsWith(folder), version.cwd).toBe(true);
    // A helper with no working folder, or one outside its run folder, never starts.
    expect(seen.helperWithout).toMatch(/working folder/);
    expect(seen.helperOutside).toMatch(/working folder/);
    expect(seen.spawnWithout).toMatch(/working folder/);
    expect(seen.helperInside).toBe("ran");
    const git = seen.records.filter((record) => record.command === "git");
    expect(git.map((record) => record.cwd)).toEqual([seen.project]);
  });

  it("starts reply-surrogates' Claude --version in a Claude launch of its own", () => {
    // claudeQuery (.capture/claude-launch.mjs) makes the read's config folder
    // and checks its launch (scripts/claude-runner-launches.test.mjs).
    const source = readFileSync(join(ROOT, ".capture/reply-surrogates/drive.mjs"), "utf8");
    expect(source).toMatch(/claudeQuery\(BIN, \["--version"\], \{ parent: SCRATCH,/);
  });
});

describe("the transport probes' loopback MCP server", () => {
  // A stand-in for mcp-transport-runner.mjs: records where and how it started,
  // then announces a port as the real one does.
  const STAND_IN = `const { writeFileSync } = require("node:fs");
writeFileSync(process.argv[2] + ".started.json", JSON.stringify({ cwd: process.cwd(), home: process.env.HOME ?? null }));
process.stdout.write(JSON.stringify({ port: 1 }) + "\\n");
setInterval(() => {}, 1000);
`;
  // The case's launch is made of the run folder; the server starts in its project.
  const START = `const [probe, isolation, logPath, root, project, runner] = process.argv.slice(2);
const { copilotLaunch } = await import(isolation);
const { startRunner } = await import(probe);
const { child } = await startRunner(logPath, copilotLaunch(root), project, runner);
child.kill();
`;
  const ISOLATION = pathToFileURL(join(ROOT, ".capture/copilot/isolation.mjs")).href;

  it.each([".capture/copilot/transport-probe.mjs", ".capture/copilot/project-transport-probe.mjs"])(
    "%s starts its server in the case's project, in the case's launch",
    (probe) => {
      const folder = realpathSync.native(mkdtempSync(join(root, "transport-")));
      const run = join(folder, "run");
      const scratch = join(run, "project");
      const captured = join(folder, "captured");
      mkdirSync(scratch, { recursive: true });
      mkdirSync(captured);
      const runner = join(folder, "stand-in-runner.cjs");
      writeFileSync(runner, STAND_IN);
      const start = join(folder, "start.mjs");
      writeFileSync(start, START);
      const logPath = join(captured, "requests.jsonl");
      const result = spawnSync(
        process.execPath,
        [
          "--experimental-strip-types",
          start,
          pathToFileURL(join(ROOT, probe)).href,
          ISOLATION,
          logPath,
          run,
          scratch,
          runner,
        ],
        { cwd: folder, encoding: "utf8", timeout: 120_000 },
      );
      expect(result.status, result.stderr).toBe(0);
      const started = JSON.parse(readFileSync(`${logPath}.started.json`, "utf8"));
      const same = (left, right) =>
        process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
      // In the case's project: not the runner's folder, and not the capture-log
      // folder; its home the launch's own, beside the project in the run folder.
      expect(same(realpathSync.native(started.cwd), scratch), started.cwd).toBe(true);
      expect(started.home, started.home).toBe(join(run, "tmp", "home"));
    },
  );

  it.each([".capture/copilot/transport-probe.mjs", ".capture/copilot/project-transport-probe.mjs"])(
    "%s reports a server that cannot start, rather than an unhandled error",
    (probe) => {
      const folder = realpathSync.native(mkdtempSync(join(root, "transport-missing-")));
      // A project that is not there yet: the spawn itself fails (ENOENT).
      const run = join(folder, "run");
      const scratch = join(run, "missing");
      const runner = join(folder, "stand-in-runner.cjs");
      writeFileSync(runner, STAND_IN);
      const start = join(folder, "start.mjs");
      writeFileSync(start, START);
      const result = spawnSync(
        process.execPath,
        [
          "--experimental-strip-types",
          start,
          pathToFileURL(join(ROOT, probe)).href,
          ISOLATION,
          join(folder, "requests.jsonl"),
          run,
          scratch,
          runner,
        ],
        { cwd: folder, encoding: "utf8", timeout: 120_000 },
      );
      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/transport runner did not start: spawn/);
      expect(result.stderr).not.toMatch(/Unhandled 'error' event/);
    },
  );
});

/** The Copilot runners that drive a terminal. */
const COPILOT_PTY_RUNNERS = [
  ".capture/interrupt/copilot-pty.mjs",
  ".capture/copilot/surface-probe-pty.mjs",
  ".capture/copilot/interactive-approval-run.mjs",
  ".capture/copilot/interactive-compact-probe.mjs",
  ".capture/copilot/interactive-skill-probe.mjs",
  ".capture/copilot/session-start-notify-pty.mjs",
  // Its `tui` cases.
  ".capture/copilot/stop-transcript-probe.mjs",
];

describe("the Copilot terminal runners", () => {
  it.each(COPILOT_PTY_RUNNERS)(
    "%s owns no terminal itself: the shared host does (startPtyHost, scripts/pty-process.mjs)",
    (file) => {
      const source = readFileSync(join(ROOT, file), "utf8");
      expect(source, file).not.toMatch(/node-pty"\)|\bpty\.spawn\(/);
      expect(source, file).toMatch(/import \{ startPtyHost \} from "\.\.\/\.\.\/scripts\/pty-process\.mjs";/);
      expect(source, file).toMatch(/startPtyHost\(/);
    },
  );
});

describe("the Codex account-skills control", () => {
  const runner = join(ROOT, ".capture/harness-playback/codex-account-skills.mjs");
  const record = join(root, "codex-starts.jsonl");
  const bin = join(root, "bin");

  /** A stand-in Codex that appends the environment it was started with. */
  function standIn() {
    mkdirSync(bin, { recursive: true });
    writeFileSync(
      join(bin, "record.mjs"),
      'import { appendFileSync } from "node:fs"; appendFileSync(process.env.HKN_ENV_RECORD, JSON.stringify(process.env) + "\\n");\n',
    );
    if (process.platform === "win32") {
      writeFileSync(join(bin, "codex.cmd"), '@node "%~dp0\\record.mjs" %*\r\n');
      return join(bin, "codex.cmd");
    }
    const launcher = join(bin, "codex");
    writeFileSync(launcher, '#!/bin/sh\nexec node "$(dirname "$0")/record.mjs" "$@"\n');
    chmodSync(launcher, 0o755);
    return launcher;
  }

  function run(scratch) {
    return spawnSync(process.execPath, ["--experimental-strip-types", runner, standIn(), "--scratch", scratch], {
      cwd: root,
      encoding: "utf8",
      timeout: 240_000,
      env: {
        ...process.env,
        HKN_ENV_RECORD: record,
        // The account's directories, as this shell holds them.
        XDG_CONFIG_HOME: join(root, "account", ".config"),
        CODEX_HOME: join(root, "account", ".codex"),
      },
    });
  }

  // Warn and run (docs/testing.md, "Before you run a lane"): on Windows, where
  // Codex reads the profile's .agents\skills whatever HOME says, the probe
  // says so in a limit: line when that folder exists, and runs, as whichever
  // account runs it.
  it("starts every Codex under a disposable profile inside its scratch folder, on every platform", () => {
    const scratch = join(root, "probe-scratch");
    const result = run(scratch);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr + result.stdout).not.toMatch(/refuses to run/);
    // The limit this account has, if any, as the probe would report it.
    if (profileReadLimit("codex", scratch) !== undefined) {
      expect(result.stdout).toMatch(/\[launch\] limit: on Windows Codex reads /);
    }
    {
      const starts = readFileSync(record, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      expect(starts.length).toBeGreaterThan(0);
      for (const env of starts) {
        // Exact folders: the run folder the probe made directly in the
        // scratch folder (hooknostic-codex-account-skills-XXXXXX), one case
        // folder in it, and every home and state location where the probe
        // puts it there. A sibling of the scratch folder that merely starts
        // with its name does not pass.
        const caseRoot = dirname(env.HOME ?? "");
        const runRoot = dirname(caseRoot);
        expect(dirname(runRoot), `HOME=${env.HOME}`).toBe(scratch);
        expect(basename(runRoot)).toMatch(/^hooknostic-codex-account-skills-/);
        const profile = join(caseRoot, "profile");
        const launch = join(caseRoot, "launch");
        expect({
          HOME: env.HOME,
          USERPROFILE: env.USERPROFILE,
          APPDATA: env.APPDATA,
          LOCALAPPDATA: env.LOCALAPPDATA,
          CODEX_HOME: env.CODEX_HOME,
        }).toEqual({
          HOME: profile,
          USERPROFILE: profile,
          APPDATA: join(profile, "AppData", "Roaming"),
          LOCALAPPDATA: join(profile, "AppData", "Local"),
          CODEX_HOME: join(caseRoot, "codex-home"),
        });
        // The launch's own XDG folders (scripts/isolated-launch.mjs), never
        // the account's planted one.
        const xdg = Object.fromEntries(Object.entries(env).filter(([name]) => name.toUpperCase().startsWith("XDG_")));
        expect(xdg).toEqual({
          XDG_CACHE_HOME: join(launch, "xdg", "cache"),
          XDG_CONFIG_HOME: join(launch, "xdg", "config"),
          XDG_DATA_HOME: join(launch, "xdg", "data"),
          XDG_STATE_HOME: join(launch, "xdg", "state"),
        });
      }
    }
  }, 300_000);
});
