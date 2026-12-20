// Every raw process start in the files that run harnesses for the lanes, the
// drift driver and the capture runners the suites start, each either through
// a checked launch (scripts/isolated-launch.mjs: playbackLaunch, caseLaunch,
// runLaunched, launchEnvironment with assertPlaybackLaunch) or excepted with
// its reason. A new raw start fails here until it is listed: route it through
// a launch, or say why it is not. Lines that hand this process's environment
// to a child are pinned the same way.
//
// The scope is derived, not listed (SCOPE below): the playback suites and the
// drift driver, which start harnesses themselves; every runner a suite names
// (a .capture/ or scripts/ path in the source of any test under scripts/ or
// packages/cli/test/ that names a .capture/ file); and, transitively, every
// file those import by a relative path. A runner a suite starts is therefore
// pinned as soon as a suite names it.
//
// The pin reads source text only. It starts nothing but `git ls-files`, to
// list the tracked files whose terminals it checks.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { toolEnvironment, toolFolder } from "./isolated-launch.mjs";

const repo = fileURLToPath(new URL("..", import.meta.url));

/** A raw start: a child_process call, a pty start, or one of the repository's process helpers. */
const RAW =
  /(?:(?<![\w.$])(?:spawn|spawnSync|exec|execSync|execFile|execFileSync|fork|runProcess|runCaptureProcess|runNode)|\b(?:crossSpawn(?:\.sync|Sync)?|pty\.spawn|ptyModule!?\.spawn))\s*\(/;
/** A helper's own definition, not a start. */
const DEFINITION = /\bfunction\s+(?:runProcess|runCaptureProcess|runNode|spawn\w*|exec\w*)\s*\(/;
/** This process's environment handed on whole. */
const WHOLE_ENV = /env:\s*process\.env\b|\.\.\.process\.env\b/;

const CHECKED_RUN_PROCESS = "checked: runLaunched's own call, after assertPlaybackLaunch";
const V2_RUNNER =
  "runner: .capture/opencode-v2/drive.mjs, which builds and checks every harness launch itself; " +
  "it starts in driveCwd(), the suite's folder, with v2DriveEnv's record selectors";
const KILL_TREE =
  "excepted: taskkill stops a child's process tree, from toolFolder() with toolEnvironment(); it starts nothing";
const LOOKUP = "excepted: a PATH lookup, from toolFolder() with toolEnvironment(); it starts no harness";
const ARCHIVE = "excepted: tar builds a test archive, with toolEnvironment(); it starts no harness";

/** Suites that start harnesses themselves, and the drift driver: in the scope as files of their own. */
const STARTING = [
  "packages/cli/test/harness-playback.test.ts",
  "packages/cli/test/opencode-v2-playback.test.ts",
  "scripts/drive-capture-session.mjs",
];
/**
 * Suites that start runners: every test under scripts/ or packages/cli/test/
 * that names a .capture/ file. The runners they name are in the scope; the
 * suites' own starts of them are not.
 */
const RUNNER_SUITES = ["scripts", "packages/cli/test"].flatMap((folder) =>
  readdirSync(join(repo, folder))
    .filter((name) => /\.test\.(?:mjs|ts)$/.test(name))
    .map((name) => `${folder}/${name}`)
    .filter(
      (file) =>
        file !== "scripts/launch-inventory.test.mjs" && readFileSync(join(repo, file), "utf8").includes(".capture"),
    ),
);
/** Files pinned before the scope was derived that no suite names; kept. */
const ALSO_PINNED = [
  "packages/cli/test/hermetic-harnesses.ts",
  ".capture/claude-hook-surface/common.mjs",
  ".capture/claude-hook-surface/mcp.mjs",
  ".capture/claude-hook-surface/monitor.mjs",
  ".capture/claude-hook-surface/permission-headless.mjs",
  ".capture/claude-hook-surface/permission-context-pty.mjs",
  ".capture/codex-model-request/drive.mjs",
  ".capture/file-tools/drive.mjs",
  // Its call builders and version read (calls.mjs) are named by
  // scripts/codex-hook-ask-drive.test.mjs; the sessions start here.
  ".capture/codex-hook-ask/drive.mjs",
];

const NAMED = /["'`]((?:\.capture|scripts)\/[\w./-]+\.(?:mjs|js|ts))["'`]/g;
const JOINED = /join\(\s*(?:repo|root|repoRoot)\s*,\s*((?:"[\w.-]+"\s*,\s*)+"[\w.-]+\.(?:mjs|js|ts)")\s*\)/g;
const IMPORTED = /(?:from\s+|import\(\s*|new URL\(\s*)["'](\.\.?\/[\w./-]+\.(?:mjs|js|ts))["']/g;

/** The files `file` names or imports, relative to the checkout. */
function referenced(file) {
  const text = readFileSync(join(repo, file), "utf8");
  const found = [...text.matchAll(NAMED)].map((match) => match[1]);
  for (const match of text.matchAll(JOINED)) {
    found.push(
      match[1]
        .split(",")
        .map((part) => part.trim().replaceAll('"', ""))
        .join("/"),
    );
  }
  for (const match of text.matchAll(IMPORTED)) {
    // TypeScript imports name the emitted .js; the source is the .ts beside it.
    const target = file.startsWith("packages/") ? match[1].replace(/\.js$/, ".ts") : match[1];
    found.push(relative(repo, resolve(repo, dirname(file), target)).replaceAll("\\", "/"));
  }
  return found.filter(
    (path) =>
      /^(?:\.capture\/|scripts\/|packages\/cli\/test\/)/.test(path) &&
      !/\.test\.(?:mjs|ts)$/.test(path) &&
      existsSync(join(repo, path)),
  );
}

/** STARTING, everything the suites name, and everything those import, transitively. */
function deriveScope() {
  const scope = new Set(STARTING);
  const queue = [...STARTING];
  for (const suite of RUNNER_SUITES)
    queue.push(...referenced(suite).filter((path) => !scope.has(path) && scope.add(path)));
  while (queue.length > 0) {
    for (const path of referenced(queue.shift())) {
      if (scope.has(path)) continue;
      scope.add(path);
      queue.push(path);
    }
  }
  return [...scope].sort();
}

const SCOPE = deriveScope();

/**
 * file -> [pattern, count, route]. `pattern` is a substring of the trimmed
 * line (or a RegExp); `count`, how many raw lines it must match.
 */
const INVENTORY = {
  "packages/cli/test/harness-playback.ts": [
    ['const killed = spawnSync("taskkill"', 1, KILL_TREE],
    [
      'const lister = spawn("powershell.exe"',
      1,
      "excepted: PowerShell lists the running processes for a timed-out child's report, from toolFolder() with toolEnvironment(), under a deadline; it starts no harness",
    ],
    [
      'execSync("git init -q", { cwd: project, env: helperProcessEnv({ scratch }), stdio: "ignore" });',
      1,
      "excepted: git init in a scratch project under helperProcessEnv (no account Git configuration); it starts no harness",
    ],
    [
      "const child = spawn(process.execPath, args, {",
      1,
      "checked: runNode, whose one caller passes a checked launch's env",
    ],
    [
      "return crossSpawn(command, args, options)",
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
      'const short = spawnSync("cmd.exe", ["/d", "/c",',
      1,
      "excepted: cmd expands the scratch folder's 8.3 short name; it starts no harness",
    ],
    [
      'const result = spawnSync("git", ["config", "--show-origin",',
      1,
      "checked: copilotAccountEnv's environment, the builder under test; git reads its configuration only",
    ],
    [
      'const child = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"]',
      1,
      "checked: copilotAccountEnv's environment, the builder under test; Node prints its pid",
    ],
    [
      'const result = spawnSync(process.execPath, ["--experimental-strip-types", parent, home("inherit")]',
      1,
      "excepted: a Node parent that collects coverage, to test copilotAccountEnv's child; it starts no harness",
    ],
    [
      'const npmCache = execSync("npm config get cache"',
      1,
      "excepted: npm reads its cache setting; it starts no harness",
    ],
    [
      'execSync("git init -q", { cwd: project, env: helperProcessEnv({ scratch: dir }) });',
      2,
      "excepted: git init in a scratch project under helperProcessEnv (no account Git configuration); it starts no harness",
    ],
    [
      'const result = await runProcess("node", [script, ...ARGS]',
      1,
      "excepted: tests runProcess's own argument quoting with Node and a fixture script",
    ],
    [
      'runProcess("node", [join(dir, "leave-holder.mjs")], {',
      1,
      "excepted: tests runProcess's own timeout report with a Node fixture, with toolEnvironment()",
    ],
    [
      'const held = spawn(process.execPath, ["-e", ${JSON.stringify(lingerer(keepalive))}]',
      1,
      "excepted: the text of that fixture, a Node child that holds its parent's output until the test removes its keepalive file; it starts no harness",
    ],
    [
      'runProcess("node", ["-e", lingerer(keepalive)], {',
      4,
      "excepted: tests runProcess's own timeout report with a Node fixture that ends when the test removes its keepalive file, with toolEnvironment()",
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
    ["const resolved = execSync(probe, { ...toolOptions()", 1, LOOKUP],
    ['? ptyModule!.spawn(process.env["ComSpec"]', 1, "checked: spawnClaudePty's callers pass launchedEnv(launch, dir)"],
    [
      ": ptyModule!.spawn(binary, argv, options);",
      1,
      "checked: spawnClaudePty's callers pass launchedEnv(launch, dir)",
    ],
  ],
  "packages/cli/test/opencode-v2-playback.test.ts": [
    [/^execFileSync\($/, 1, ARCHIVE],
    ['else execFileSync("tar"', 1, ARCHIVE],
    [/runProcess\(process\.execPath, \["--experimental-strip-types", (?:V2_DRIVER|driver), /, 24, V2_RUNNER],
    [
      /^const result = await runProcess\($/,
      3,
      V2_RUNNER + "; one is the runner-environment test's Node, standing in for drive.mjs",
    ],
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
      "const result = crossSpawnSync(command, args, {",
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
      "const result = crossSpawnSync(command, args, {",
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
  ".capture/agent-plugins-boundaries/session-package.mjs": [
    [
      'execFileSync(process.execPath, [join(repo, "packages/cli/bin/hooknostic.mjs"), "build", "--json"], {',
      1,
      "excepted: the CLI builds scratch packages only; both marketplace probes start clients through runLaunched",
    ],
  ],
  // scripts/claude-session-environment.test.mjs also requires each start of
  // Claude here to carry an environment from environment.mjs.
  ".capture/claude-exec-form/drive.mjs": [
    [
      'execFileSync(process.execPath, [join(REPO, "packages/cli/bin/hooknostic.mjs"), "build", "--config", config], {',
      1,
      "excepted: the CLI build of examples/context-injection for --generated; it starts no harness",
    ],
    [
      "result = await runProcess(",
      1,
      "checked: the session in the route's project, over the loopback model (execFormSettings); --version and --help are claudeQuery's, with launchedEnvironment: its run folder's Claude launch (claudeLaunch, the Git Bash locator kept), built and checked at the start for the start's folder (scripts/claude-runner-launches.test.mjs)",
    ],
  ],
  ".capture/claude-hook-surface/common.mjs": [
    ['const found = execSync(process.platform === "win32" ? "where claude"', 1, LOOKUP],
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
  ".capture/codex-hook-ask/calls.mjs": [
    [
      'const version = String(exec(bin, ["--version"], options))',
      1,
      "checked: probeBinary, after assertScratchInstall, with codexLaunch's env (assertCaseLaunch) and work folder",
    ],
    [
      'const help = String(exec(bin, ["--help"], options));',
      1,
      "checked: probeBinary, after assertScratchInstall, with codexLaunch's env (assertCaseLaunch) and work folder",
    ],
  ],
  ".capture/codex-hook-ask/drive.mjs": [
    [
      'execFileSync("git", ["init", "-q"]',
      1,
      "checked: environment(), codexLaunch's assertCaseLaunch, cwd the project",
    ],
    ["runProcess(BIN, [", 2, "checked: environment(), codexLaunch's assertCaseLaunch, cwd the project"],
    [
      "const child = pty.spawn(BIN, args, options);",
      1,
      "checked: environment(), codexLaunch's assertCaseLaunch, cwd the project",
    ],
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
      "const result = await runProcess(launch.command, launch.args, {",
      1,
      "checked: runCaptureProcess, whose callers pass the drive's launch env or packageStepEnv; a harness start's command is launchHarness's",
    ],
    ['await runCaptureProcess("pnpm-pack"', 1, 'checked: packageStepEnv("pnpm") (assertPlaybackLaunch)'],
    [/^await runCaptureProcess\($/, 1, 'checked: packageStepEnv("npm") (assertPlaybackLaunch)'],
    ['const reported = (await runCaptureProcess("native-version"', 1, "checked: the drive's launch, cwd the project"],
    ["const child = spawn(", 1, "checked: the drive's launch, cwd the project"],
  ],
  ".capture/claude-hook-outputs/run.mjs": [
    [
      'const found = exec(platform === "win32" ? "where" : "which", ["claude"], { encoding: "utf8", env })',
      1,
      "checked: claudeBinary requires the env the runner built for its children (#348's launcher)",
    ],
    [
      '? exec(process.env["ComSpec"] ?? "cmd.exe", ["/d", "/c", binary, "--version"]',
      1,
      "checked: claudeVersion requires the runner's built env (#348)",
    ],
    [
      ': exec(binary, ["--version"], { encoding: "utf8", env });',
      1,
      "checked: claudeVersion requires the runner's built env (#348)",
    ],
    [
      'exec("git", ["init", "-q", "--initial-branch=master"], { cwd: project, env });',
      1,
      "checked: prepareRun requires the runner's built env (#348)",
    ],
  ],
  ".capture/pi/probe-sessions-runner.mjs": [
    ["exec(process.execPath, [tsc,", 1, "checked: childEnvironment, assertInside the case root (#362)"],
    [
      'exec(process.execPath, ["--input-type=module", "-e", script]',
      1,
      "checked: the package's --after build step (ADR-0050), with the same childEnvironment as the tsc compile",
    ],
    [
      'const git = (args) => String(exec("git", ["--no-optional-locks"',
      1,
      "checked: gitEnvironment, assertInside the case root (#362)",
    ],
    [
      'return String(exec(pi.command, [...pi.args, "--version"], { cwd: root, env,',
      1,
      "checked: sessionEnvironment, assertInside the case root (#362)",
    ],
  ],
  "scripts/isolated-launch.mjs": [
    [
      'exec(node, [resolve(cli), "root", "-g"]',
      1,
      "excepted: npmGlobalModules runs `npm root -g` (node and npm-cli.js, no shell) from toolFolder() with " +
        "toolEnvironment() and the npm prefix names only; it starts no harness",
    ],
  ],
  "scripts/smoke-home.mjs": [
    [
      "const result = spawnSync(",
      1,
      "excepted: windowsAcl runs smoke-home-acl.ps1 (Windows PowerShell) from toolFolder() with toolEnvironment(); it starts no harness",
    ],
    [
      'spawnSync("/bin/ps", ["-o", "stat=", "-p", String(target)], {',
      1,
      "excepted: processRuns reads one process's state with /bin/ps (macOS) from toolFolder() with toolEnvironment(); it starts no harness",
    ],
    [
      'const listed = spawnSync("/bin/ps", ["-A", "-o", "stat=,pgid="], {',
      1,
      "excepted: psGroupStates lists process states and groups with /bin/ps (macOS) from toolFolder() with toolEnvironment(); it starts no harness",
    ],
    [
      "const child = spawn(file, [...prefix, ...args], {",
      1,
      "checked: startContained's POSIX start, whose one caller passes a smoke home's environment(), checked by assertCaseLaunch",
    ],
  ],
  "scripts/pty-host.mjs": [
    [
      "term = pty.spawn(spec.file, spec.args ?? [], {",
      1,
      "checked: the host's own env, which pty-process.mjs's caller chose (#348), plus, only when the caller opts in, the caller's privateEnv received over IPC (#364); the program runs in the host's cwd, or in the programCwd its caller checked and named; the PTY host every runner that drives a terminal from a separate process uses",
    ],
  ],
  "scripts/harness-surface.mjs": [
    [
      '? execSync(["npm", ...args].join(" "), options)',
      1,
      "excepted: npm view/pack of a harness package's published surface; it starts no harness",
    ],
    [
      ': execFileSync("npm", args, options);',
      1,
      "excepted: npm view/pack of a harness package's published surface; it starts no harness",
    ],
    [
      'const git = (args) => execFileSync("git", args, { cwd: dir,',
      1,
      "excepted: a sparse git fetch of a harness's sources; it starts no harness",
    ],
  ],
  "scripts/prepare-offline-playback.mjs": [
    [
      /^const control = spawnSync\($/,
      1,
      "excepted: lane preparation's network control (assert-no-network.mjs); it starts no harness",
    ],
    [
      /^execFileSync\($/,
      1,
      "excepted: lane preparation reads the lane's version (harness-playback-version.mjs); it starts no harness",
    ],
  ],
  ".capture/opencode-v2/ripgrep.mjs": [
    ['execFile(executable, ["--version"]', 1, "excepted: the pinned ripgrep's --version, with toolEnvironment()"],
    [
      "const child = spawn(command, args, { cwd, env: toolEnvironment()",
      1,
      "excepted: run(), which unpacks the pinned ripgrep with tar, with toolEnvironment()",
    ],
  ],
  ".capture/opencode-dispose/drive-v2.mjs": [
    ["const child = spawn(executable, args, { cwd: project, env,", 1, "checked: the drive's launch, cwd the project"],
    [/^const child = spawn\(executable, args, \{$/, 1, "checked: the drive's launch, cwd the project"],
  ],
  ".capture/opencode-v2-plugin-stderr/drive.mjs": [
    ['runProcess(binary, ["--version"], { cwd: project, env })', 1, "checked: checked()'s launch, cwd the project"],
    [
      "const result = await runProcess(binary, args, { cwd: project, env,",
      1,
      "checked: checked()'s launch, cwd the project",
    ],
  ],
  ".capture/opencode-v2-plugin-throw/drive.mjs": [
    ['const server = spawn(binary, ["serve"', 1, "checked: env from the case's launch, cwd the project"],
    ['runProcess(binary, ["--version"], { cwd: project, env })', 1, "checked: the case's launch, cwd the project"],
    [/^const result = await runProcess\(binary, args, \{/, 1, "checked: the case's launch, cwd the project"],
  ],
  ".capture/opencode-v2-audit/session-get/probe.mjs": [
    ['const server = spawn(executable, ["serve"', 1, "checked: the probe's caseLaunch (assertCaseLaunch)"],
  ],
  ".capture/pi/isolated-pi.mjs": [
    [
      'const prefix = exec("npm prefix -g", {',
      1,
      "excepted: a lookup of npm's global prefix, with npmPrefixEnvironment (no credentials, NODE_*); it starts no harness",
    ],
    [
      'const result = await runProcess(pi.command, [...pi.args, "--version"], {',
      1,
      "checked: isolatedPiVersion's base comes from its caller; in this scope, a launch's environment (probe-abort-prevent), through isolatedPiEnvironment",
    ],
  ],
  ".capture/pi/feature-launch.mjs": [
    [
      'const result = await runProcess(pi.command, [...pi.args, "--version"], {',
      1,
      "checked: featureVersion's pi --version, in one fresh run folder's feature launch, its agent and work folders made, env: launchedEnvironment for the work folder at the start (scripts/pi-runner-launches.test.mjs)",
    ],
  ],
  // scripts/pi-runner-launches.test.mjs pins each start's environment().
  ".capture/pi/probe-features.mjs": [
    [
      "result = await runProcess(",
      1,
      "checked: a feature case's pi, env: environment(), the session's launch (featureLaunch: its home the run folder itself) built and checked at the start for the project",
    ],
    [
      'const installed = await runProcess(pi.command, [...pi.args, "install", "-l", "--approve", pkg], { cwd: project, env: environment() });',
      1,
      "checked: pi installs the case's package, env: environment(), the session's launch built and checked at the start for the project",
    ],
  ],
  ".capture/pi/probe-completion.mjs": [
    ['await runProcess("taskkill"', 1, KILL_TREE],
    [
      'const detected = await runProcess(executable, ["--version"], { cwd: project, env });',
      1,
      "checked: the probe's caseLaunch (assertCaseLaunch)",
    ],
  ],
  ".capture/pi/probe-abort-prevent.mjs": [
    [
      'execFileSync("git", ["-C", repo, ...args], { cwd: toolFolder(), env: toolEnvironment()',
      1,
      "excepted: git reads the checkout by -C, with toolEnvironment(); it starts no harness",
    ],
    ['await runProcess("taskkill"', 1, KILL_TREE],
    [
      "const child = pty.spawn(pi.command, [...pi.args, ...ws.args], {",
      1,
      "checked: piLaunchEnvironment's caseLaunch, cwd the project",
    ],
  ],
  "scripts/dist-output.mjs": [
    [
      'const result = spawnSync(process.execPath, ["--experimental-vm-modules"',
      1,
      "excepted: Node parses built scripts for syntax; it starts no harness",
    ],
  ],
  "scripts/verify-code-mode.mjs": [
    [
      /^const result = spawnSync\($/,
      1,
      "excepted: runs vitest only as a CLI (isMainModule); the suites import its helpers",
    ],
  ],
  "scripts/verify-marketplaces.mjs": [
    [
      /^const result = spawnSync\($/,
      1,
      "excepted: runs vitest only as a CLI (isMainModule); the suites import its helpers",
    ],
  ],
  ".capture/opencode-v2/lifecycle.mjs": [
    [
      "server = spawn(serverStart.command, serverStart.args, {",
      1,
      "checked: launchHarness's command for the file drive.mjs checked, with env and project from drive.mjs's launch (and, in the route modes, checkStart before each start)",
    ],
  ],
  ".capture/opencode-v2/nested.mjs": [
    [
      "const server = spawn(launch.command, launch.args, {",
      1,
      "checked: launchHarness's command for the file drive.mjs checked, with env and project from drive.mjs's launch",
    ],
  ],
  ".capture/opencode-v2/notification-drive.mjs": [
    [
      "const child = spawn(launch.command, launch.args, {",
      1,
      "checked: launchHarness's command for the file drive.mjs checked, with env and project from drive.mjs's launch",
    ],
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
      'const version = (await runProcess("claude", ["--version"], { cwd: project, env: accountEnvironment() })',
      1,
      "excepted: the claude mode runs the account's Claude Code against Sonnet on purpose (README), with accountEnvironment(): the account's environment without AI_AGENT or TRACEPARENT; a launch would remove its login",
    ],
    [/^const result = await runProcess\($/, 1, "excepted: the claude mode's paid skill turns, as the account (README)"],
    [
      "const quoted = await runProcess(",
      1,
      "excepted: the claude mode's paid frontmatter turn, as the account (README)",
    ],
  ],
  ".capture/copilot/job-launch.mjs": [
    [
      "const launcher = spawn(",
      1,
      "excepted: the Job Object launcher (job-launch.ps1), Windows PowerShell from toolFolder() with toolEnvironment(); it starts the same runner again inside the job, whose harness launch is built and checked there",
    ],
    [
      "const check = spawn(",
      1,
      "excepted: the job check (job-check.ps1), Windows PowerShell from toolFolder() with toolEnvironment(); it starts no harness",
    ],
  ],
  ".capture/copilot/installed-plugin-probe.mjs": [
    [
      'const child = spawn("copilot", args, {',
      1,
      "checked: a route's Copilot, env: copilotEnvironment for the start's own cwd, the route's Copilot launch (routeLaunch: its own COPILOT_HOME and launch folders in the run folder) (scripts/copilot-runner-launches.test.mjs)",
    ],
  ],
  ".capture/copilot/interactive-skill-probe.mjs": [
    [
      "const result = spawnSync(copilotBinary(), args, {",
      1,
      "checked: the headless control, env: copilotEnvironment(launch, scratch), its own Copilot launch of the mode's run folder (COPILOT_HOME project/.copilot-home-headless, launch folders in tmp-headless) (scripts/copilot-runner-launches.test.mjs)",
    ],
  ],
  ".capture/copilot/isolation.mjs": [
    [
      "return execFileSync(command, args, { ...options, cwd, env: copilotEnvironment(launch, cwd, { extra, workRoot }) });",
      1,
      "checked: runInLaunch, a helper (git) in a Copilot or Claude launch, env: copilotEnvironment, launchedEnvironment for the helper's own cwd at the start (scripts/copilot-runner-launches.test.mjs)",
    ],
    [
      "return spawn(command, args, { ...options, cwd, env: copilotEnvironment(launch, cwd, { extra, workRoot }) });",
      1,
      "checked: spawnInLaunch, a helper (a loopback server, git http-backend) in a Copilot launch, env: copilotEnvironment for its own cwd at the start (scripts/copilot-runner-launches.test.mjs)",
    ],
    [
      'return String(exec(bin, ["--version"], { cwd: work, env: copilotEnvironment(launch, work, settings), encoding: "utf8" }))',
      1,
      "checked: copilotVersion, Copilot's --version in a fresh run folder's Copilot launch, its work folder made, env: copilotEnvironment for that folder at the start (scripts/copilot-runner-launches.test.mjs)",
    ],
    [
      'exec("npm", ["root", "-g"], { cwd: work, env: launchedEnvironment(launch, work), encoding: "utf8", shell: true }),',
      1,
      "checked: scratchNpmRoot, the binary discovery's npm root -g in a fresh run folder's launch without PACKAGE_TOOL_SETTINGS, env: launchedEnvironment for its work folder at the start; it starts no harness (scripts/copilot-runner-launches.test.mjs)",
    ],
  ],
  ".capture/copilot/probe.mjs": [
    [/\bentry: exec\("shape-/, 6, "excepted: exec builds a hook entry's object for the hook file; it starts nothing"],
    [
      /^const result = spawnSync\($/,
      1,
      "checked: the probe's Copilot, env: copilotEnvironment(launch, scratch), the run folder's Copilot launch (COPILOT_HOME project/.copilot-home, launch folders in tmp/) (scripts/copilot-runner-launches.test.mjs)",
    ],
  ],
  ".capture/copilot/project-transport-probe.mjs": [
    [
      /^const result = spawnSync\($/,
      1,
      "checked: the probe's Copilot, env: copilotEnvironment(launch, scratch), the run folder's Copilot launch (COPILOT_HOME project/.copilot-home, launch folders in tmp/) (scripts/copilot-runner-launches.test.mjs)",
    ],
  ],
  ".capture/copilot/session-start-notify.mjs": [
    [
      /^result = await runProcess\($/,
      1,
      "checked: a variant's Copilot, env: copilotEnv(baseUrl, paths), copilotEnvironment for paths.project in the case's Copilot launch (scripts/copilot-runner-launches.test.mjs)",
    ],
  ],
  ".capture/copilot/stop-transcript-probe.mjs": [
    [
      "const child = spawn(BIN, args, { cwd: paths.project, env: copilotEnv(baseUrl, paths, spec),",
      1,
      "checked: a session's headless Copilot, env: copilotEnv(baseUrl, paths, spec), copilotEnvironment for paths.project in the session's Copilot launch, with COPILOT_OFFLINE=true (scripts/copilot-runner-launches.test.mjs)",
    ],
    ['spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { cwd: toolFolder(),', 1, KILL_TREE],
  ],
  ".capture/copilot/stop-transcript-provider-probe.mjs": [
    [
      'const child = spawn(BIN, args, { cwd: paths.project, env: copilotEnv(paths), stdio: ["ignore", "pipe", "pipe"], windowsHide: true });',
      1,
      "checked: a session's headless Copilot against a real model, env: copilotEnv(paths), copilotEnvironment for paths.project in the session's Copilot launch, with the provider's variables passed by name and COPILOT_OFFLINE=true set after them (scripts/copilot-runner-launches.test.mjs)",
    ],
    [
      'spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { cwd: toolFolder(), env: toolEnvironment(), stdio: "ignore", windowsHide: true });',
      1,
      KILL_TREE,
    ],
  ],
  ".capture/copilot/surface-probe.mjs": [
    [
      /^result = await runProcess\($/,
      2,
      "checked: a case's Copilot, env: copilotEnv(baseUrl, paths), copilotEnvironment for paths.project in the case's Copilot launch (scripts/copilot-runner-launches.test.mjs)",
    ],
  ],
  ".capture/copilot/transport-probe.mjs": [
    [
      /^const result = spawnSync\($/,
      1,
      "checked: the probe's Copilot, env: copilotEnvironment(launch, scratch), the run folder's Copilot launch (COPILOT_HOME project/.copilot-home, launch folders in tmp/) (scripts/copilot-runner-launches.test.mjs)",
    ],
  ],
  ".capture/harness-playback/codex-account-skills.mjs": [
    [
      'await runProcess("git", ["init", "-q"], { cwd: project, env: launchedEnvironment(launch, project), timeoutMs: 30_000 });',
      1,
      "checked: git init in the case's project (its disposable profile's launch), with launchedEnvironment: its run folder's launch, checked for the start's folder (scripts/codex-runner-launches.test.mjs)",
    ],
    [
      /^const result = await runProcess\($/,
      1,
      "checked: the Codex account-skills case, env: its disposable profile's launch, checked again as it starts, with launchedEnvironment: its run folder's launch, checked for the start's folder (scripts/codex-runner-launches.test.mjs)",
    ],
  ],
  ".capture/interrupt/copilot-pty.mjs": [
    [
      /^const [ab] = await runProcess\("[AB]", /,
      2,
      "excepted: the runner's own runProcess(label, args, cases), which starts each case's PTY in its Copilot launch (interruptLaunch), env: copilotInterruptEnvironment for the case's project (scripts/copilot-runner-launches.test.mjs)",
    ],
  ],
  // scripts/session-markers.test.mjs requires each harness start in these six
  // runners to carry an environment without AI_AGENT or TRACEPARENT (INLINE).
  ".capture/codex-hook-ask/exec-approval.mjs": [
    [
      'execFileSync("git", ["init", "-q"], { cwd: project, env: launchedEnvironment(launch, project) });',
      1,
      "checked: git init in the case's project (approvalLaunch), with launchedEnvironment: its run folder's launch, built and checked at the start for the start's folder (scripts/codex-runner-launches.test.mjs)",
    ],
    [
      "const result = await runProcess(",
      1,
      "checked: a codex exec case, in the case's project (approvalLaunch), with launchedEnvironment: its run folder's launch, built and checked at the start for the start's folder (scripts/codex-runner-launches.test.mjs)",
    ],
  ],
  ".capture/claude-launch.mjs": [
    [
      'return String(exec(file, args, { cwd: work, env: launchedEnvironment(launch, work), encoding: "utf8", shell }));',
      1,
      "checked: Claude's --version or --help in a run folder of its own, after its work folder and config folder are made inside it, with launchedEnvironment: its run folder's Claude launch (claudeLaunch, the Git Bash locator kept), built and checked at the start for the start's folder (scripts/claude-runner-launches.test.mjs)",
    ],
  ],
  ".capture/claude-output/session-start-pty.mjs": [
    [
      'const found = execSync(process.platform === "win32" ? "where claude" : "which claude", {',
      1,
      "excepted: a PATH lookup for claude, from toolFolder() with toolEnvironment(); it starts no harness",
    ],
    [
      /^[?:] pty\.spawn\(/,
      2,
      "checked: a Claude TUI session, environment(): the run's launch for its project, directly or through cmd for a .cmd shim; in this process's own terminal, not yet on the shared host; --version is claudeQuery's, with launchedEnvironment: its run folder's Claude launch (claudeLaunch, the Git Bash locator kept), built and checked at the start for the start's folder (scripts/claude-runner-launches.test.mjs)",
    ],
  ],
  ".capture/codex-plugin-mcp-environment/probe.mjs": [
    [
      /^(?:const (?:child|version|install) = )?spawn(?:Sync)?\("codex", /,
      5,
      "checked: Codex's session, --version and plugin commands in the project, env: probeEnvironment(project) (pluginProbeLaunch), with launchedEnvironment: its run folder's launch, built and checked at the start for the start's folder (scripts/codex-runner-launches.test.mjs)",
    ],
    [
      'spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { cwd: toolFolder(), env: toolEnvironment() });',
      1,
      "excepted: taskkill stops Codex's process tree, from toolFolder() with toolEnvironment(); it starts nothing",
    ],
    [
      'spawnSync("git", ["init"], { cwd: project, env: probeEnvironment(project), shell: process.platform === "win32" });',
      1,
      "checked: git init in the probe's project, env: probeEnvironment(project), with launchedEnvironment: its run folder's launch, built and checked at the start for the start's folder (scripts/codex-runner-launches.test.mjs)",
    ],
  ],
  ".capture/codex-project-mcp/probe.mjs": [
    [
      'const result = spawnSync(command, args, { cwd, env, shell: process.platform === "win32", encoding: "utf8", timeout: 20000 });',
      1,
      "checked: run() starts Codex and git, env: the probe's launch for each start's folder (projectProbeLaunch), with launchedEnvironment: its run folder's launch, checked for the start's folder (scripts/codex-runner-launches.test.mjs)",
    ],
  ],
  ".capture/codex-project-mcp/startup.mjs": [
    [
      'const child = spawn("codex", args, { cwd: nested, env: launchedEnvironment(launch, nested, SETTINGS),',
      1,
      "checked: Codex's session in project/nested (projectProbeLaunch), with launchedEnvironment: its run folder's launch, built and checked at the start for the start's folder (scripts/codex-runner-launches.test.mjs)",
    ],
    [
      'spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { cwd: toolFolder(), env: toolEnvironment() });',
      1,
      "excepted: taskkill stops Codex's process tree, from toolFolder() with toolEnvironment(); it starts nothing",
    ],
    [
      'spawnSync("git", ["init"], { cwd: project, env: launchedEnvironment(launch, project), shell: process.platform === "win32" });',
      1,
      "checked: git init in the probe's project, with launchedEnvironment: its run folder's launch, built and checked at the start for the start's folder (scripts/codex-runner-launches.test.mjs)",
    ],
  ],
  ".capture/skill-directory/compare-codex-paths.mjs": [
    [
      "const child = spawn(command, args, { cwd, env: launchedEnvironment(launch, cwd, settings),",
      1,
      "checked: run() starts Codex, git and bash, each call with its own arm's launch (compareLaunch, bounded by the arm's folder; no inherited HKN_*) and the probe's PATH and npm-managed package, with launchedEnvironment: its run folder's launch, built and checked at the start for the start's folder (scripts/codex-runner-launches.test.mjs)",
    ],
  ],
  ".capture/skill-directory/control-codex-execution.mjs": [
    [
      "const child = spawn(binary, args, { cwd: project, env: launchedEnvironment(launch, project, SETTINGS), stdio:",
      1,
      "checked: Codex in the project, with launchedEnvironment at the start: the run folder's launch (controlLaunch) and the npm-managed package (scripts/codex-runner-launches.test.mjs)",
    ],
  ],
  // scripts/session-markers.test.mjs requires these four runners' version and
  // help reads to carry the runner's deleteClaudeNames environment.
  ".capture/codex-session-start/drive.mjs": [
    [
      'const found = execSync(process.platform === "win32" ? "where codex" : "which codex", {',
      1,
      "excepted: a PATH lookup for codex, from toolFolder() with toolEnvironment(); it starts no harness",
    ],
    [
      'execFileSync("git", ["init", "-q"], { cwd: project, env: launchedEnvironment(launch, project) });',
      1,
      "checked: git init in the case's project, with launchedEnvironment: its run folder's launch, built and checked at the start for the start's folder (scripts/codex-runner-launches.test.mjs)",
    ],
    [
      "const result = await runProcess(",
      1,
      "checked: a codex exec case, environment(): the case's launch for its project, with launchedEnvironment: its run folder's launch, built and checked at the start for the start's folder (scripts/codex-runner-launches.test.mjs)",
    ],
    [
      /^(?:if \(\w+\) )?runs\.push\(await exec\(scratch, variant, playback, /,
      4,
      "runner: the runner's own exec(), whose one runProcess is listed above",
    ],
    [
      /^[?:] pty\.spawn\(/,
      2,
      "checked: a Codex TUI case, environment(): the case's launch for its project; in this process's own terminal, not yet on the shared host, with launchedEnvironment: its run folder's launch, built and checked at the start for the start's folder (scripts/codex-runner-launches.test.mjs)",
    ],
  ],
  ".capture/interrupt/codex-pty.mjs": [
    [
      'execFileSync("git", ["init", "-q"], { cwd: project, env: launchedEnvironment(launch, project, {}, process.env, WORK_ROOT) });',
      1,
      "checked: git init in the project: the run folder's, or the folder --scratch named (WORK_ROOT), never the start's own folder, with launchedEnvironment: its run folder's launch, built and checked at the start for the start's folder (scripts/codex-runner-launches.test.mjs)",
    ],
    [
      'const term = pty.spawn(BIN, ["--dangerously-bypass-hook-trust", ...extra], {',
      1,
      "checked: the Codex TUI, environment(): the run's launch for its project; in this process's own terminal, not yet on the shared host, with launchedEnvironment: its run folder's launch, built and checked at the start for the start's folder (scripts/codex-runner-launches.test.mjs)",
    ],
  ],
  ".capture/interrupt/claude-pty.mjs": [
    [
      "const term = pty.spawn(binary, argv, options);",
      1,
      "checked: the Claude TUI, environment(): the process's own launch for the project (the run folder's, or --scratch's, WORK_ROOT); in this process's own terminal, not yet on the shared host; --version is claudeQuery's, with launchedEnvironment: its run folder's Claude launch (claudeLaunch, the Git Bash locator kept), built and checked at the start for the start's folder (scripts/claude-runner-launches.test.mjs)",
    ],
    [
      /^const [ab] = await runProcess\(root, "[AB]", /,
      2,
      "runner: the runner's own runProcess(root, label, args, cases), whose one pty.spawn is listed above",
    ],
  ],
  ".capture/copilot/claude-mcp-fence-probe.mjs": [
    [
      'spawnSync("git", ["init", "-q"], { cwd: PROJECT, env: launchedEnvironment(LAUNCH, PROJECT) });',
      1,
      "checked: git init in the probe's project, with launchedEnvironment: its run folder's Claude launch (claudeLaunch, the Git Bash locator kept), built and checked at the start for the start's folder (scripts/claude-runner-launches.test.mjs)",
    ],
    [
      'const run = spawnSync(CLAUDE, ["-p", "Reply OK.", "--max-turns", "1"], {',
      1,
      "checked: Claude's run in the project, its config prepared, against an unreachable endpoint; --version is claudeQuery's, with launchedEnvironment: its run folder's Claude launch (claudeLaunch, the Git Bash locator kept), built and checked at the start for the start's folder (scripts/claude-runner-launches.test.mjs)",
    ],
  ],
  ".capture/copilot/claude-tolerance-probe.mjs": [
    [
      'spawnSync("git", ["init", "-q"], { cwd: project, env: launchedEnvironment(LAUNCH, project) });',
      1,
      "checked: git init in a variant's project, with launchedEnvironment: its run folder's Claude launch (claudeLaunch, the Git Bash locator kept), built and checked at the start for the start's folder (scripts/claude-runner-launches.test.mjs)",
    ],
    [
      'const run = spawnSync(CLAUDE, ["-p", "Reply OK.", "--max-turns", "1"], {',
      1,
      "checked: Claude's run in a variant's project, its config prepared, against an unreachable endpoint; --version is claudeQuery's, with launchedEnvironment: its run folder's Claude launch (claudeLaunch, the Git Bash locator kept), built and checked at the start for the start's folder (scripts/claude-runner-launches.test.mjs)",
    ],
  ],
  // scripts/claude-session-environment.test.mjs also requires each start of a
  // harness in these three drivers to carry the driver's session filter
  // (environment.mjs).
  ".capture/codex-query.mjs": [
    [
      'return String(exec(bin, args, { cwd: work, env: launchedEnvironment(launch, work), encoding: "utf8", shell }));',
      1,
      "checked: Codex's --version or --help in a run folder of its own, after its work folder and CODEX_HOME are made inside it, with launchedEnvironment: its run folder's launch, built and checked at the start for the start's folder (scripts/codex-runner-launches.test.mjs)",
    ],
  ],
  ".capture/codex-reply-acceptance/drive.mjs": [
    [
      'execFileSync("git", ["init", "-q"], { cwd: project, env: launchedEnvironment(launch, project) });',
      1,
      "checked: git init in the case's project (replyLaunch), with launchedEnvironment: its run folder's launch, built and checked at the start for the start's folder (scripts/codex-runner-launches.test.mjs)",
    ],
    [
      "result = await runProcess(BIN, [",
      1,
      "checked: a reply case, environment(): the case's launch for its project and its probe files (replyLaunch), with launchedEnvironment: its run folder's launch, built and checked at the start for the start's folder (scripts/codex-runner-launches.test.mjs)",
    ],
  ],
  ".capture/hook-on-failure/drive.mjs": [
    [
      'execFileSync("git", ["init", "-q"], { cwd: project, env: launchedEnvironment(launch, project) });',
      1,
      "checked: git init in the case's project (onFailureLaunch: Claude's, or Codex's with its own CODEX_HOME), with launchedEnvironment: its run folder's Claude launch (claudeLaunch, the Git Bash locator kept), built and checked at the start for the start's folder (scripts/claude-runner-launches.test.mjs)",
    ],
    [
      /^return runProcess\((?:$|BIN, \[)/,
      2,
      "checked: a Claude or Codex case, environment(): the case's launch (onFailureLaunch) for its project and its settings; --version is claudeQuery's or codexQuery's, with launchedEnvironment: its run folder's Claude launch (claudeLaunch, the Git Bash locator kept), built and checked at the start for the start's folder (scripts/claude-runner-launches.test.mjs)",
    ],
  ],
  ".capture/reply-surrogates/drive.mjs": [
    [
      "result = await runProcess(BIN, args, { cwd: project, env: environment(root, home, project, playback.baseUrl),",
      1,
      "checked: a Claude case's environment() is its Claude launch (claudeLaunch) for the project (scripts/claude-runner-launches.test.mjs); a Copilot case's is its Copilot launch (copilotSurrogateLaunch), copilotEnvironment for the project (scripts/copilot-runner-launches.test.mjs)",
    ],
  ],
  "scripts/stand-in-run.mjs": [
    [
      "out = execFileSync(",
      1,
      "excepted: PowerShell reads a process's start time, with toolEnvironment(); it starts no harness",
    ],
    [
      'const result = spawnSync("/bin/ps", ["-o", "lstart=",',
      1,
      "excepted: ps reads a process's start time, with toolEnvironment(); it starts no harness",
    ],
  ],
};

/** file -> [pattern, count, reason] for lines that hand this process's environment on whole. */
const WHOLE_ENV_ALLOWED = {
  "packages/cli/test/harness-playback.test.ts": [
    [
      "env: { ...process.env, NODE_V8_COVERAGE: coverage },",
      1,
      "a Node parent that collects coverage, to test copilotAccountEnv's child",
    ],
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
  ".capture/copilot/claude-tolerance-probe.mjs": [
    [
      "appendFileSync(process.argv[2], JSON.stringify({ label: process.argv[3], env: process.env.HKN_PROBE_ENV ?? null })",
      1,
      "the probe hook's script records one variable, HKN_PROBE_ENV; it hands no environment on",
    ],
  ],
  ".capture/pi/probe-sessions-runner.mjs": [
    ["const saved = { ...process.env };", 1, "withProcessEnvironment saves this process's environment to restore it"],
  ],
  "scripts/pty-host.mjs": [
    [
      "const env = { ...process.env };",
      1,
      "the host's own environment, the checked one pty-process.mjs started it with (#348)",
    ],
  ],
  "scripts/merge-harness-watch.mjs": [
    [
      "env: { ...process.env, GH_TOKEN: token }",
      1,
      "gh, merging a harness-watch pull request in CI; it starts no harness",
    ],
  ],
  "packages/cli/test/opencode-v2-playback.test.ts": [
    [
      "{ ...process.env, NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`, HKN_RAW_DIR: raw },",
      1,
      "the hostile host v2DriveEnv is tested against; the child gets v2DriveEnv's result",
    ],
  ],
  "scripts/verify-code-mode.mjs": [
    ["...process.env,", 1, "the CLI's vitest run of the playback suite, whose lanes build their own launches"],
  ],
  "scripts/verify-marketplaces.mjs": [
    ["...process.env,", 1, "the CLI's vitest run of the playback suites, whose lanes build their own launches"],
  ],
};

/**
 * Tracked files that open a terminal with node-pty in their own process, not
 * through the shared PTY host, and why each still does. Each moves to the host
 * in its own change, with its dimensions, input and readiness sequence and
 * what counts as its program's exit pinned first.
 */
const NOT_YET = "not yet on the shared host: ";
const IN_PROCESS_TERMINALS = {
  ".capture/claude-hook-surface/permission-context-pty.mjs": `${NOT_YET}Claude's permission-context TUI, in its checked launch`,
  ".capture/claude-output/session-start-pty.mjs": `${NOT_YET}Claude's SessionStart TUI`,
  ".capture/claude-permission-mode/probe.test.ts": `${NOT_YET}a Vitest probe of Claude's permission modes`,
  ".capture/codex-hook-ask/drive.mjs": `${NOT_YET}Codex's ask TUI, in its checked launch`,
  ".capture/codex-session-start/drive.mjs": `${NOT_YET}Codex's SessionStart TUI`,
  ".capture/codex-stop-notice/drive.mjs": `${NOT_YET}Codex's Stop-notice TUI`,
  ".capture/interrupt/claude-pty.mjs": `${NOT_YET}Claude's interrupt TUI`,
  ".capture/interrupt/codex-pty.mjs": `${NOT_YET}Codex's interrupt TUI`,
  ".capture/opencode-notice/drive.mjs": `${NOT_YET}OpenCode's notice TUI, in its checked launch`,
  ".capture/pi/probe-abort-prevent.mjs": `${NOT_YET}pi's abort-prevent TUI, in its checked launch`,
  ".capture/pi/probe-console-close.mjs": `${NOT_YET}pi's console-close probe`,
  ".capture/pi/probe-session-start-notice.mjs": `${NOT_YET}pi's session-start notice TUI`,
  "packages/cli/test/harness-playback.test.ts": `${NOT_YET}the Claude playback lane's TUI drives (spawnClaudePty), in their checked launch`,
};

/** Every file the pin reads: the derived scope and the files pinned before it. */
const PINNED = [...new Set([...SCOPE, ...ALSO_PINNED])].sort();

/** A file that builds a harness launch and names OpenCode or Codex starts one of them. */
const BUILDS_LAUNCH = /\b(?:playbackLaunch|caseLaunch|rootedLaunch|isolated)\(/;
const NAMES_OPENCODE_OR_CODEX = /["'`](?:opencode|codex)["'`]|HKN_OPENCODE_BINARY|"opencode-v[12]"/;
const REPORTS_LIMIT = /\b(?:reportProfileLimit|recordProfileLimit|reportLimit|profileReadLimit)\(/;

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
  it("derives its scope from what the suites start", () => {
    // A parser that found nothing would pass every check below vacuously.
    for (const runner of [
      ".capture/opencode-v2/drive.mjs",
      ".capture/opencode-v2-plugin-throw/drive.mjs",
      ".capture/opencode-v2-plugin-stderr/drive.mjs",
      ".capture/opencode-dispose/drive-v2.mjs",
      ".capture/opencode-v2-audit/session-get/probe.mjs",
      ".capture/pi/probe-completion.mjs",
      ".capture/pi/probe-abort-prevent.mjs",
      ".capture/shell-dialects/drive.mjs",
      ".capture/skill-directory/drive.mjs",
      "packages/cli/test/harness-playback.ts",
    ])
      expect(SCOPE).toContain(runner);
    // No entry outlives its file's place in the pin.
    expect(Object.keys(INVENTORY).filter((file) => !PINNED.includes(file))).toEqual([]);
  });

  it.each(PINNED)("lists every raw process start in %s with its route", (file) => {
    expect(audit(file, (text) => RAW.test(text) && !DEFINITION.test(text), INVENTORY[file] ?? [])).toEqual([]);
  });

  it.each(PINNED)("lists every line in %s that hands this process's environment on whole", (file) => {
    expect(audit(file, (text) => WHOLE_ENV.test(text), WHOLE_ENV_ALLOWED[file] ?? [])).toEqual([]);
  });

  // Each file that starts an OpenCode or Codex session reports what its launch
  // cannot redirect (docs/testing.md), before the session starts: every pinned
  // file that builds a launch and names OpenCode or Codex.
  const starters = PINNED.filter((file) => {
    const code = lines(file).map(({ text }) => text);
    return code.some((text) => BUILDS_LAUNCH.test(text)) && code.some((text) => NAMES_OPENCODE_OR_CODEX.test(text));
  });

  it("finds the files that start OpenCode or Codex", () => {
    for (const file of [
      ".capture/opencode-v2/drive.mjs",
      ".capture/opencode-v2-plugin-throw/drive.mjs",
      "scripts/drive-capture-session.mjs",
    ])
      expect(starters).toContain(file);
  });

  it.each(starters)("reports the profile-read limit in %s", (file) => {
    const calls = lines(file).filter(({ text }) => REPORTS_LIMIT.test(text));
    expect(calls.length, `${file} starts OpenCode or Codex without reporting its limit`).toBeGreaterThan(0);
  });

  // A runner's own import written inside a template literal (a tee or hook it
  // writes out) is no import of the runner's: the name is undefined when the
  // runner calls it, and the written file imports a path that does not exist
  // where it lands. c6950f13 put reportProfileLimit's import in
  // codex-model-request's TEE that way.
  it.each(PINNED)("imports no repository module from inside a template literal in %s", (file) => {
    const text = readFileSync(join(repo, file), "utf8");
    const found = [];
    let inTemplate = false;
    let line = 1;
    for (let index = 0; index < text.length; index += 1) {
      const atLineStart = index === 0 || text[index - 1] === "\n";
      if (atLineStart && inTemplate && /^import [^\n]*["'](?:\.\.?\/|[^"']*scripts\/)/.test(text.slice(index))) {
        found.push(`${file}:${line}: ${text.slice(index, text.indexOf("\n", index)).trim()}`);
      }
      const char = text[index];
      if (char === "\\") index += 1;
      else if (char === "`") inTemplate = !inTemplate;
      else if (char === "\n") line += 1;
    }
    expect(found).toEqual([]);
  });

  // Every tracked source file that opens a terminal with node-pty itself
  // (`pty.spawn(`), comment lines aside: the shared PTY host
  // (scripts/pty-host.mjs, started by pty-process.mjs's startPtyHost), whose
  // isolation and teardown are pinned in one place (docs/testing.md, "The
  // shared PTY host"), and the runners below that still open their terminal in
  // their own process, each until it moves to the host. Any other file that
  // starts one fails here, whatever it is named. The pi sessions runner's own
  // host was the last other host. Tracked files only (git ls-files), so a run's
  // scratch copy under .capture/ is not read.
  it("opens terminals only in the shared PTY host and the listed in-process runners", () => {
    const tracked = String(
      execFileSync("git", ["-C", repo, "ls-files", "-z", "--", ".capture", "scripts", "packages"], {
        cwd: toolFolder(),
        env: toolEnvironment(),
        encoding: "utf8",
      }),
    )
      .split("\0")
      .filter((path) => /\.(?:mjs|cjs|js|mts|ts)$/.test(path) && path !== "scripts/launch-inventory.test.mjs");
    const opens = tracked.filter((path) => {
      let text;
      try {
        text = readFileSync(join(repo, path), "utf8");
      } catch (error) {
        if (error.code === "ENOENT") return false;
        throw error;
      }
      return text
        .split("\n")
        .some((line) => !/^\s*(?:\/\/|\*|\/\*)/.test(line) && /\b(?:pty|ptyModule)!?\.spawn\s*\(/.test(line));
    });
    expect(opens.sort()).toEqual(["scripts/pty-host.mjs", ...Object.keys(IN_PROCESS_TERMINALS)].sort());
    for (const reason of Object.values(IN_PROCESS_TERMINALS)) expect(reason).toMatch(/^not yet on the shared host: /);
  });

  it("names a route for every entry", () => {
    for (const entries of Object.values(INVENTORY)) {
      for (const [, , route] of entries) expect(route).toMatch(/^(?:checked|excepted|runner): /);
    }
  });
});
