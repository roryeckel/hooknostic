// Every raw process start in the files that run harnesses for the lanes, the
// drift driver and the capture runners this branch covers, each either through
// a checked launch (scripts/isolated-launch.mjs: playbackLaunch, caseLaunch,
// runLaunched, launchEnvironment with assertPlaybackLaunch) or excepted with
// its reason. A new raw start fails here until it is listed: route it through
// a launch, or say why it is not. Lines that hand this process's environment
// to a child are pinned the same way.
//
// The pin reads source text only; it starts nothing.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const repo = fileURLToPath(new URL("..", import.meta.url));

/** A raw start: a child_process call, a pty start, or one of the repository's process helpers. */
const RAW =
  /(?:(?<![\w.$])(?:spawn|spawnSync|exec|execSync|execFile|execFileSync|fork|runProcess|runCaptureProcess|runNode)|\b(?:crossSpawn(?:\.sync)?|pty\.spawn|ptyModule!?\.spawn))\s*\(/;
/** A helper's own definition, not a start. */
const DEFINITION = /\bfunction\s+(?:runProcess|runCaptureProcess|runNode|spawn\w*|exec\w*)\s*\(/;
/** This process's environment handed on whole. */
const WHOLE_ENV = /env:\s*process\.env\b|\.\.\.process\.env\b/;

const CHECKED_RUN_PROCESS = "checked: runLaunched's own call, after assertPlaybackLaunch";
const V2_RUNNER =
  "runner: .capture/opencode-v2/drive.mjs, which builds and checks every harness launch itself; " +
  "it starts in driveCwd(), the suite's folder, with v2DriveEnv's record selectors";
const KILL_TREE = "excepted: taskkill stops a child's process tree; it starts nothing and reads no configuration";

/**
 * file -> [pattern, count, route]. `pattern` is a substring of the trimmed
 * line (or a RegExp); `count`, how many raw lines it must match.
 */
const INVENTORY = {
  "packages/cli/test/harness-playback.ts": [
    [
      "const child = spawn(process.execPath, args, {",
      1,
      "checked: runNode, whose one caller passes a checked launch's env",
    ],
    [
      "return spawn(parsed.command, parsed.args, parsed.options)",
      1,
      "excepted: runProcess's own spawn, which every checked launch calls",
    ],
    ["return runProcess(command, args, {", 1, CHECKED_RUN_PROCESS],
    [
      "const result = await runNode([build.runtimePath",
      1,
      "checked: replayCommandFixtures' launch (assertPlaybackLaunch)",
    ],
  ],
  "packages/cli/test/harness-playback.test.ts": [
    [
      'const result = await runProcess("node", [script, ...ARGS]',
      1,
      "excepted: tests runProcess's own argument quoting with Node and a fixture script",
    ],
    [
      'const result = await runProcess("echo-argv", ARGS',
      1,
      "excepted: tests runProcess's own lookup with a stand-in in a temp folder",
    ],
    [
      'const result = await runProcess("node", [StdinEofFixturePath]',
      1,
      "excepted: tests runProcess's own stdin handling with a Node fixture",
    ],
    [
      'const child = spawn("opencode", ["serve"',
      1,
      "checked: serveEnv is launchedEnv(launch, project), cwd the project",
    ],
    ['spawn("taskkill"', 1, KILL_TREE],
    [
      'const resolved = execSync(probe, { encoding: "utf8" })',
      1,
      "excepted: `where`/`which claude` reads PATH to find the pty binary; it starts no harness",
    ],
    ['? ptyModule!.spawn(process.env["ComSpec"]', 1, "checked: spawnClaudePty's callers pass launchedEnv(launch, dir)"],
    [
      ": ptyModule!.spawn(binary, argv, options);",
      1,
      "checked: spawnClaudePty's callers pass launchedEnv(launch, dir)",
    ],
  ],
  "packages/cli/test/opencode-v2-playback.test.ts": [
    [/^execFileSync\($/, 1, "excepted: tar.exe builds a test archive in a temp folder"],
    ['else execFileSync("tar"', 1, "excepted: tar builds a test archive in a temp folder"],
    [/runProcess\(process\.execPath, \["--experimental-strip-types", (?:V2_DRIVER|driver), /, 22, V2_RUNNER],
    [/^const result = await runProcess\($/, 2, V2_RUNNER],
  ],
  "scripts/drive-capture-session.mjs": [
    [
      "runProcess(process.execPath, started.args,",
      1,
      "runner: the drift driver's v2 drive.mjs, started by runV2Drive in its own root's folder (openCodeV2Drive)",
    ],
  ],
  ".capture/agent-plugin-mcp-placeholders/probe.mjs": [
    [
      "const result = crossSpawn.sync(command, args, {",
      1,
      "checked: checked() requires a named cwd and env; every harness call passes launchIn's",
    ],
    [
      "const child = crossSpawn(command, args, {",
      1,
      "checked: asyncRun's one caller passes the Codex launch's env and project",
    ],
    ['spawnSync("taskkill"', 1, KILL_TREE],
  ],
  ".capture/mcp-child-path/probe.mjs": [
    [
      "const result = spawnSync(command, args, {",
      1,
      "checked: checked() requires a named cwd and env; every harness call passes launchIn's",
    ],
    [
      "const child = spawn(command, args, {",
      1,
      "checked: asyncRun's one caller passes the Codex launch's env and project",
    ],
    ['spawnSync("taskkill"', 1, KILL_TREE],
  ],
  ".capture/claude-hook-surface/common.mjs": [
    [
      'const found = execSync(process.platform === "win32" ? "where claude"',
      1,
      "excepted: `where`/`which claude` reads PATH to find the binary; it starts no harness",
    ],
    ['? execFileSync(process.env["ComSpec"]', 1, "checked: claudeVersion's launch (checkedEnv) and working folder"],
    [
      ': execFileSync(binary, ["--version"], options);',
      1,
      "checked: claudeVersion's launch (checkedEnv) and working folder",
    ],
    ['execFileSync("git", ["init", "-q"]', 1, "checked: prepareRun's launch (checkedEnv)"],
  ],
  ".capture/claude-hook-surface/mcp.mjs": [
    ["result = await runProcess(", 1, "checked: probeEnv(baseUrl, r), the run's launch, cwd r.project"],
  ],
  ".capture/claude-hook-surface/monitor.mjs": [
    ["result = await runProcess(", 1, "checked: probeEnv(baseUrl, r), the run's launch, cwd r.project"],
  ],
  ".capture/claude-hook-surface/permission-headless.mjs": [
    ["result = await runProcess(", 1, "checked: probeEnv(baseUrl, r), the run's launch, cwd r.project"],
  ],
  ".capture/claude-hook-surface/permission-context-pty.mjs": [
    ['? pty.spawn(process.env["ComSpec"]', 1, "checked: options.env is probeEnv(baseUrl, r), cwd r.project"],
    [": pty.spawn(binary, argv, options);", 1, "checked: options.env is probeEnv(baseUrl, r), cwd r.project"],
  ],
  ".capture/codex-model-request/drive.mjs": [
    ["return execFileSync(file, args, { ...options, cwd, env });", 1, "checked: runChecked, after assertLaunch (#352)"],
    ["result = await runProcess(", 1, "checked: after assertLaunch on the case's env and project (#352)"],
  ],
  ".capture/opencode-disabled-mcp/drive.mjs": [
    [
      'const result = spawnSync(binary, ["--version"]',
      1,
      "checked: isolated()'s launch (assertCaseLaunch), cwd its work folder",
    ],
    ['spawnSync("taskkill"', 1, KILL_TREE],
    ['const child = spawn(binary, ["serve"', 1, "checked: isolated()'s launch, cwd the project"],
    ['const result = spawnSync(binary, ["debug", "config"]', 1, "checked: isolated()'s launch, cwd the project"],
  ],
  ".capture/opencode-notice/drive.mjs": [
    [
      'const VERSION = execFileSync(BINARY, ["--version"]',
      1,
      "checked: the drive's launch (assertPlaybackLaunch), cwd the project",
    ],
    ['execFileSync("git", ["init", "-q"], { cwd: project, env });', 1, "checked: the drive's launch, cwd the project"],
    ['spawn("taskkill"', 1, KILL_TREE],
    ["const child = pty.spawn(BINARY, args,", 1, "checked: the drive's launch, cwd the project"],
    ["const child = spawn(BINARY, args, { cwd: project, env,", 1, "checked: the drive's launch, cwd the project"],
    ['const child = spawn(BINARY, ["serve"', 1, "checked: the drive's launch, cwd the project"],
  ],
  ".capture/opencode-permission/process-tree.mjs": [
    [
      "const child = spawn(command, args, { ...options, detached:",
      1,
      "checked: spawnOwned's one caller passes the drive's launch env (assertPlaybackLaunch)",
    ],
    ['spawnSync("taskkill"', 1, KILL_TREE],
  ],
  ".capture/opencode-v2/drive.mjs": [
    [
      "const result = await runProcess(command, args, {",
      1,
      "checked: runCaptureProcess, whose callers pass the drive's launch env or packageStepEnv",
    ],
    ['await runCaptureProcess("pnpm-pack"', 1, 'checked: packageStepEnv("pnpm") (assertPlaybackLaunch)'],
    [/^await runCaptureProcess\($/, 1, 'checked: packageStepEnv("npm") (assertPlaybackLaunch)'],
    ['const reported = (await runCaptureProcess("native-version"', 1, "checked: the drive's launch, cwd the project"],
    ["const child = spawn(", 1, "checked: the drive's launch, cwd the project"],
  ],
  ".capture/opencode-v2/lifecycle.mjs": [
    ['server = spawn(executable, ["serve"', 1, "checked: env and project from drive.mjs's launch"],
  ],
  ".capture/opencode-v2/nested.mjs": [
    [
      'const server = spawn(executable, ["serve"',
      1,
      "checked: env from drive.mjs's launch, cwd a folder in its project",
    ],
  ],
  ".capture/opencode-v2/notification-drive.mjs": [
    ['const child = spawn(executable, ["--standalone"', 1, "checked: env and project from drive.mjs's launch"],
  ],
  ".capture/pi/run-capture.mjs": [
    ['const result = await runProcess("pi", args, { cwd, env,', 1, "checked: the run's caseLaunch (assertCaseLaunch)"],
  ],
  ".capture/shell-dialects/drive.mjs": [
    [
      'spawnSync("reg", ["query", key]',
      1,
      "excepted: reg query reads whether Git for Windows is registered; it starts no harness",
    ],
  ],
  ".capture/skill-directory/drive.mjs": [
    [
      'const child = spawn(executable, ["run"',
      1,
      'checked: rootedLaunch("opencode") (assertPlaybackLaunch), cwd the project',
    ],
    [
      'const version = (await runProcess("claude", ["--version"], { cwd: project, env: process.env })',
      1,
      "excepted: the claude mode runs the account's Claude Code against Sonnet on purpose (README); a launch would remove its login",
    ],
    [/^const result = await runProcess\($/, 1, "excepted: the claude mode's paid skill turns, as the account (README)"],
    [
      "const quoted = await runProcess(",
      1,
      "excepted: the claude mode's paid frontmatter turn, as the account (README)",
    ],
  ],
};

/** file -> [pattern, count, reason] for lines that hand this process's environment on whole. */
const WHOLE_ENV_ALLOWED = {
  "packages/cli/test/harness-playback.test.ts": [
    ['await runProcess("node", [script, ...ARGS], { cwd: dir, env: process.env', 1, "runProcess's own quoting test"],
    ["const env = { ...process.env, PATH:", 1, "runProcess's own lookup test, with a stand-in folder first on PATH"],
    ["resolveNativeExecutable(name, { ...process.env, PATH:", 1, "a lookup; nothing starts"],
    [/^env: process\.env,$/, 1, "runProcess's own stdin test with a Node fixture"],
    [
      "const before = { ...process.env };",
      1,
      "inLaunch saves this process's environment to restore it; no child gets it",
    ],
  ],
  ".capture/agent-plugin-mcp-placeholders/probe.mjs": [
    [
      'checked("node", ["packages/cli/bin/hooknostic.mjs", "build"',
      1,
      "the repository's own build of the probe's artifacts; it starts no harness",
    ],
  ],
  ".capture/mcp-child-path/probe.mjs": [
    ["...process.env,", 1, "the repository's own build of the probe's artifacts; it starts no harness"],
  ],
  ".capture/skill-directory/drive.mjs": [
    [
      'runProcess("claude", ["--version"], { cwd: project, env: process.env })',
      1,
      "the claude mode, as the account on purpose",
    ],
    ["{ cwd: project, env: process.env, timeoutMs: 300_000 },", 2, "the claude mode, as the account on purpose"],
  ],
};

/** Files that start harnesses or their children and hold no raw start of their own: checked here too. */
const COVERED_WITHOUT_RAW_STARTS = [
  "packages/cli/test/hermetic-harnesses.ts",
  "scripts/drive-capture-session-utils.mjs",
  ".capture/opencode-dispose/drive.mjs",
  ".capture/opencode-turn-fields/drive.mjs",
  ".capture/skill-invocation/drive.mjs",
  ".capture/skill-invocation/permission-preservation.mjs",
  ".capture/opencode-permission/run-capture.mjs",
  ".capture/file-tools/drive.mjs",
];

function lines(file) {
  return readFileSync(join(repo, file), "utf8")
    .split("\n")
    .map((text, index) => ({ number: index + 1, text: text.trim() }))
    .filter(({ text }) => !text.startsWith("//") && !text.startsWith("*") && !text.startsWith("/*"));
}

function matches(pattern, text) {
  return typeof pattern === "string" ? text.includes(pattern) : pattern.test(text);
}

/** Each line `select` picks must match exactly one entry, and each entry its count of lines. */
function audit(file, select, entries) {
  const picked = lines(file).filter(({ text }) => select(text));
  const problems = [];
  const counts = entries.map(() => 0);
  for (const line of picked) {
    const hits = entries.flatMap(([pattern], index) => (matches(pattern, line.text) ? [index] : []));
    if (hits.length !== 1) {
      problems.push(`${file}:${line.number} matches ${hits.length} entries: ${line.text}`);
      continue;
    }
    counts[hits[0]] += 1;
  }
  for (const [index, [pattern, count]] of entries.entries()) {
    if (counts[index] !== count)
      problems.push(`${file}: ${String(pattern)} matched ${counts[index]} lines, listed ${count}`);
  }
  return problems;
}

describe("the launch inventory", () => {
  it.each(Object.keys(INVENTORY).concat(COVERED_WITHOUT_RAW_STARTS))(
    "lists every raw process start in %s with its route",
    (file) => {
      expect(audit(file, (text) => RAW.test(text) && !DEFINITION.test(text), INVENTORY[file] ?? [])).toEqual([]);
    },
  );

  it.each(Object.keys(INVENTORY).concat(COVERED_WITHOUT_RAW_STARTS))(
    "lists every line in %s that hands this process's environment on whole",
    (file) => {
      expect(audit(file, (text) => WHOLE_ENV.test(text), WHOLE_ENV_ALLOWED[file] ?? [])).toEqual([]);
    },
  );

  // Each file that starts an OpenCode or Codex session reports what its launch
  // cannot redirect (docs/testing.md), before the session starts.
  it.each([
    "packages/cli/test/harness-playback.test.ts",
    "packages/cli/test/opencode-v2-playback.test.ts",
    "scripts/drive-capture-session.mjs",
    ".capture/opencode-v2/drive.mjs",
    ".capture/shell-dialects/drive.mjs",
    ".capture/skill-invocation/drive.mjs",
    ".capture/skill-invocation/permission-preservation.mjs",
    ".capture/skill-directory/drive.mjs",
    ".capture/opencode-dispose/drive.mjs",
    ".capture/opencode-turn-fields/drive.mjs",
    ".capture/opencode-notice/drive.mjs",
    ".capture/opencode-permission/run-capture.mjs",
    ".capture/opencode-disabled-mcp/drive.mjs",
    ".capture/mcp-child-path/probe.mjs",
    ".capture/agent-plugin-mcp-placeholders/probe.mjs",
    ".capture/codex-model-request/drive.mjs",
  ])("reports the profile-read limit in %s", (file) => {
    const calls = lines(file).filter(({ text }) =>
      /\b(?:reportProfileLimit|recordProfileLimit|reportLimit|profileReadLimit)\(/.test(text),
    );
    expect(calls.length, `${file} starts OpenCode or Codex without reporting its limit`).toBeGreaterThan(0);
  });

  it("names a route for every entry", () => {
    for (const entries of Object.values(INVENTORY)) {
      for (const [, , route] of entries) expect(route).toMatch(/^(?:checked|excepted|runner): /);
    }
  });
});
