// The environment and working folder each capture runner below hands its
// harness, as the runner hands them to the operating system. No harness runs:
// a preload in the runner's own process (not the child's, whose NODE_OPTIONS
// the launch removes) wraps node:child_process, and for the stand-in path
// records the start's cwd, the names its env holds and its home values, then
// starts a Node answerer in its place. No environment is printed or kept whole.
//
// The host's environment carries what a shared launch must not pass on
// (scripts/isolated-launch.mjs): a credential, an OpenCode and an OpenChamber
// setting, GIT_DIR, NODE_OPTIONS, a proxy, a record folder and a host
// XDG_CONFIG_HOME.
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

import { codexHarness } from "../packages/adapter-codex/src/harness.ts";
import { opencodeV2Harness } from "../packages/adapter-opencode/src/v2/harness.ts";
import { piHarness } from "../packages/adapter-pi/src/harness.ts";
import { batchFile, batchWord, shellWord, withCommandLookupIn } from "../packages/testkit/src/command-lookup.js";
import { realLocation } from "./drive-capture-session-utils.mjs";
import { REQUIRED_VALUES, runnerEnvironment } from "./isolated-launch.mjs";
import { registerStandIn, standInTemp } from "./stand-in-run.mjs";

const repo = fileURLToPath(new URL("..", import.meta.url));
const OPENCODE_V2 = opencodeV2Harness.referenceVersion;
const temp = [];
afterAll(() => {
  for (const dir of temp) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

const RECORDER = `
import childProcess from "node:child_process";
import { appendFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const log = process.env.HKN_TEST_START_LOG;
const standIn = process.env.HKN_TEST_STAND_IN;
const version = process.env.HKN_TEST_STAND_IN_VERSION;
const KEPT = ["HOME", "USERPROFILE", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "PI_CODING_AGENT_DIR", "NODE_OPTIONS"];
const ANSWER =
  'const [said, ...args] = process.argv.slice(1); if (args.includes("--version")) process.stdout.write(said + "\\\\n"); process.exit(0);';
for (const name of ["spawn", "spawnSync", "execFile", "execFileSync"]) {
  const original = childProcess[name];
  childProcess[name] = function (command, args, ...rest) {
    if (command !== standIn) return original.call(this, command, args, ...rest);
    const options = rest.find((value) => value !== null && typeof value === "object") ?? {};
    const env = options.env ?? process.env;
    const homes = Object.fromEntries(KEPT.filter((key) => env[key] !== undefined).map((key) => [key, env[key]]));
    appendFileSync(log, JSON.stringify({ args, cwd: options.cwd, names: Object.keys(env), homes }) + "\\n");
    return original.call(this, process.execPath, ["-e", ANSWER, "--", version, ...(Array.isArray(args) ? args : [])], ...rest);
  };
}
syncBuiltinESMExports();
`;

const PLANTED = {
  PLANTED_API_KEY: "planted-secret",
  OPENCODE_CONFIG: "planted-opencode.json",
  OPENCHAMBER_PLANTED: "1",
  GIT_DIR: "planted-git-dir",
  NODE_OPTIONS: "--no-deprecation",
  HTTPS_PROXY: "http://127.0.0.1:9",
};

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

/**
 * Runs `runner` with `args` and the planted host environment plus `extra`,
 * the stand-in path in `binaryVariable`; returns the starts of the stand-in
 * and the test's folder.
 */
function runRunner(
  runner,
  args,
  { binaryVariable, version = `opencode v${OPENCODE_V2}`, extra = () => ({}), asCallerStarts = false } = {},
) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "hooknostic-runner-launches-")));
  temp.push(dir);
  const preload = join(dir, "record-starts.mjs");
  writeFileSync(preload, RECORDER);
  const standIn = join(dir, "stand-in", process.platform === "win32" ? "opencode.exe" : "opencode");
  // A file there, so cross-spawn resolves it as the executable it names; the
  // preload starts Node instead, so it never runs. On Windows cross-spawn wants
  // an .exe it can find (a hard link to Node, or a copy across volumes). On
  // POSIX it passes the command through unchanged, so a small script will do:
  // linking Node there fails across file systems (EXDEV) and copying it costs
  // a whole binary per test.
  mkdirSync(dirname(standIn));
  if (process.platform === "win32") {
    try {
      linkSync(process.execPath, standIn);
    } catch {
      copyFileSync(process.execPath, standIn);
    }
  } else {
    writeFileSync(standIn, "#!/bin/sh\nexit 0\n");
    chmodSync(standIn, 0o755);
  }
  const log = join(dir, "starts.jsonl");
  const work = join(dir, "temp");
  mkdirSync(work);
  // Every harness name resolves to a tripwire first, so nothing installed can run.
  const pathName = Object.keys(process.env).find((name) => name.toUpperCase() === "PATH") ?? "PATH";
  const tripped = join(dir, "tripwire.log");
  const env = {
    ...process.env,
    [pathName]: tripwire(dir, tripped) + delimiter + (process.env[pathName] ?? ""),
    ...PLANTED,
    XDG_CONFIG_HOME: join(dir, "host-config"),
    HKN_RAW_DIR: join(dir, "host-raw"),
    TEMP: work,
    TMP: work,
    TMPDIR: work,
    HKN_TEST_START_LOG: log,
    HKN_TEST_STAND_IN: standIn,
    HKN_TEST_STAND_IN_VERSION: version,
    ...(binaryVariable ? { [binaryVariable]: standIn } : {}),
    ...extra(dir),
  };
  // As a caller starts a runner (runnerEnvironment): the host scrubbed, the
  // recorder's names and the selected binary handed on by name.
  const started = asCallerStarts
    ? runnerEnvironment(env, {
        pass: ["HKN_TEST_START_LOG", "HKN_TEST_STAND_IN", "HKN_TEST_STAND_IN_VERSION"],
      })
    : env;
  const result = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "--import", pathToFileURL(preload).href, join(repo, runner), ...args(standIn, dir)],
    { cwd: dir, env: started, encoding: "utf8", timeout: 120_000 },
  );
  const starts = existsSync(log)
    ? readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
    : [];
  expect(existsSync(tripped) ? readFileSync(tripped, "utf8") : "", "a harness name resolved on PATH").toBe("");
  return { dir, work, starts, output: `${result.stdout}\n${result.stderr}`.slice(-3000) };
}

/** Each start: none of the planted names, a home of the run's own, in a folder of the run's own. */
function expectIsolated({ dir, work, starts, output }) {
  expect(starts.length, output).toBeGreaterThan(0);
  for (const start of starts) {
    const upper = start.names.map((name) => name.toUpperCase());
    for (const name of [...Object.keys(PLANTED), "HKN_RAW_DIR"])
      expect(upper, `${name} reached ${start.args}`).not.toContain(name);
    expect(start.homes.HOME).toBeDefined();
    expect(start.homes.HOME).not.toBe(homedir());
    // By real location: the runner reports paths it may have resolved; on macOS /var is a symlink.
    expect(relative(realLocation(work), realLocation(start.homes.HOME)).startsWith(".."), start.homes.HOME).toBe(false);
    if (start.homes.XDG_CONFIG_HOME !== undefined)
      expect(start.homes.XDG_CONFIG_HOME).not.toBe(join(dir, "host-config"));
    expect(
      relative(realLocation(work), realLocation(start.cwd)).startsWith(".."),
      `${start.args} started in ${start.cwd}`,
    ).toBe(false);
    expect(start.cwd).not.toBe(dir);
  }
}

describe("capture runner launches", () => {
  it("opencode-v2-plugin-throw keeps the host's environment, and an earlier run's raw output", () => {
    const run = runRunner(".capture/opencode-v2-plugin-throw/drive.mjs", () => ["run:none"], {
      binaryVariable: "HKN_OPENCODE_BINARY",
      extra: (dir) => {
        // An earlier run's raw output for the same case and version.
        mkdirSync(join(dir, "host-raw", OPENCODE_V2, "run_none"), { recursive: true });
        writeFileSync(join(dir, "host-raw", OPENCODE_V2, "run_none", "stdout.txt"), "an earlier run's\n");
        return {};
      },
    });
    expectIsolated(run);
    expect(run.starts.map((start) => start.args[0])).toEqual(["--version", "run"]);
    expect(readFileSync(join(run.dir, "host-raw", OPENCODE_V2, "run_none", "stdout.txt"), "utf8")).toBe(
      "an earlier run's\n",
    );
    expect(
      readdirSync(join(run.dir, "host-raw", OPENCODE_V2)).filter((name) => name.startsWith("run_none-")),
    ).toHaveLength(1);
  }, 150_000);

  it("opencode-v2-plugin-throw, started as a caller starts it, neither reads nor writes an inherited HKN_RAW_DIR", () => {
    const run = runRunner(".capture/opencode-v2-plugin-throw/drive.mjs", () => ["run:none"], {
      binaryVariable: "HKN_OPENCODE_BINARY",
      asCallerStarts: true,
      extra: (dir) => {
        mkdirSync(join(dir, "host-raw"));
        return {};
      },
    });
    expectIsolated(run);
    expect(run.starts.map((start) => start.args[0])).toEqual(["--version", "run"]);
    expect(readdirSync(join(run.dir, "host-raw"))).toEqual([]);
  }, 150_000);

  // No launch reads HKN_STAND_IN_PRELOAD: a runner started by hand with it set
  // puts no NODE_OPTIONS on any child, and its recorder never runs. A stand-in
  // loads its own recorder (this file's preload does, in the runner's process).
  it("ignores HKN_STAND_IN_PRELOAD when a runner is started by hand", () => {
    const run = runRunner(".capture/opencode-v2-plugin-throw/drive.mjs", () => ["run:none"], {
      binaryVariable: "HKN_OPENCODE_BINARY",
      extra: (dir) => {
        const recorder = join(dir, "recorder.mjs");
        writeFileSync(
          recorder,
          `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(join(dir, "recorder-ran"))}, "ran\\n");\n`,
        );
        return { HKN_STAND_IN_PRELOAD: recorder };
      },
    });
    expect(
      run.starts.map((start) => start.args[0]),
      run.output,
    ).toEqual(["--version", "run"]);
    for (const start of run.starts) expect(start.homes.NODE_OPTIONS).toBeUndefined();
    expect(existsSync(join(run.dir, "recorder-ran"))).toBe(false);
  }, 150_000);

  it("opencode-v2-plugin-stderr keeps the host's environment", () => {
    const run = runRunner(".capture/opencode-v2-plugin-stderr/drive.mjs", () => ["standalone"], {
      binaryVariable: "HKN_OPENCODE_BINARY",
    });
    expectIsolated(run);
    expect(run.starts.map((start) => start.args[0])).toEqual(["--version", "run"]);
  }, 150_000);

  it("opencode-dispose drive-v2 keeps the host's environment", () => {
    const run = runRunner(".capture/opencode-dispose/drive-v2.mjs", () => ["standalone"], {
      binaryVariable: "HKN_OPENCODE_BINARY",
    });
    expectIsolated(run);
  }, 150_000);

  it("opencode-v2-audit session-get keeps the host's environment", () => {
    const run = runRunner(".capture/opencode-v2-audit/session-get/probe.mjs", (standIn, dir) => [
      standIn,
      "same",
      join(dir, "temp", "session-get"),
    ]);
    expectIsolated(run);
  }, 150_000);

  it("opencode-v2-audit session-get refuses a root the caller already filled, and deletes nothing there", () => {
    let root;
    const run = runRunner(".capture/opencode-v2-audit/session-get/probe.mjs", (standIn, dir) => {
      root = join(dir, "temp", "callers-root");
      mkdirSync(root, { recursive: true });
      writeFileSync(join(root, "caller.txt"), "the caller's\n");
      return [standIn, "baseline", root];
    });
    expect(run.output).toContain("is not empty");
    expect(run.starts).toEqual([]);
    expect(readdirSync(root)).toEqual(["caller.txt"]);
    expect(readFileSync(join(root, "caller.txt"), "utf8")).toBe("the caller's\n");
  }, 150_000);

  it("pi probe-completion keeps the host's environment", () => {
    const run = runRunner(".capture/pi/probe-completion.mjs", () => [], {
      binaryVariable: "HKN_PI_BINARY",
      version: piHarness.referenceVersion,
    });
    expectIsolated(run);
  }, 150_000);

  it("pi probe-abort-prevent keeps the host's environment", () => {
    const run = runRunner(
      ".capture/pi/probe-abort-prevent.mjs",
      (standIn, dir) => ["--playback", "--output", join(dir, "temp", "out.json")],
      { binaryVariable: "HKN_PI_BINARY", version: piHarness.referenceVersion },
    );
    expectIsolated(run);
  }, 150_000);
});

// A lookup or process-control tool a runner starts itself (where/which, reg,
// taskkill) gets only what it needs to run, from a scratch folder
// (toolEnvironment and toolFolder in scripts/isolated-launch.mjs). The
// preload records the tool's start and ends the runner before the tool runs,
// so nothing after it, harness or not, starts.
const TOOL_RECORDER = `
import childProcess from "node:child_process";
import { appendFileSync } from "node:fs";
import { basename } from "node:path";
import { syncBuiltinESMExports } from "node:module";

const log = process.env.HKN_TEST_START_LOG;
const TOOLS = ["where", "which", "reg", "taskkill"];
for (const name of ["spawn", "spawnSync", "execSync", "execFile", "execFileSync"]) {
  const original = childProcess[name];
  childProcess[name] = function (command, ...rest) {
    const tool = basename(String(command).split(" ")[0]).replace(/\\.exe$/i, "").toLowerCase();
    if (!TOOLS.includes(tool)) return original.call(this, command, ...rest);
    const options = rest.find((value) => value !== null && typeof value === "object" && !Array.isArray(value)) ?? {};
    appendFileSync(log, JSON.stringify({ tool, cwd: options.cwd, names: Object.keys(options.env ?? process.env) }) + "\\n");
    process.exit(3);
  };
}
syncBuiltinESMExports();
`;

/** What a tool may see: the names toolEnvironment keeps, and the values every launch sets. */
const TOOL_NAMES = [
  "PATH",
  "PATHEXT",
  "SYSTEMROOT",
  "WINDIR",
  "COMSPEC",
  "SYSTEMDRIVE",
  ...Object.keys(REQUIRED_VALUES),
];

/** Runs `args` under Node with the tool recorder and the planted host environment; returns the tool starts. */
function runTool(args) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "hooknostic-runner-tools-")));
  temp.push(dir);
  const preload = join(dir, "record-tools.mjs");
  writeFileSync(preload, TOOL_RECORDER);
  const log = join(dir, "tools.jsonl");
  const pathName = Object.keys(process.env).find((name) => name.toUpperCase() === "PATH") ?? "PATH";
  const tripped = join(dir, "tripwire.log");
  const result = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "--import", pathToFileURL(preload).href, ...args(dir)],
    {
      cwd: dir,
      env: {
        ...process.env,
        [pathName]: tripwire(dir, tripped) + delimiter + (process.env[pathName] ?? ""),
        ...PLANTED,
        HKN_TEST_START_LOG: log,
      },
      encoding: "utf8",
      timeout: 120_000,
    },
  );
  expect(existsSync(tripped) ? readFileSync(tripped, "utf8") : "", "a harness name resolved on PATH").toBe("");
  const starts = existsSync(log)
    ? readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
    : [];
  expect(starts.length, `${result.stdout}\n${result.stderr}`.slice(-3000)).toBeGreaterThan(0);
  for (const start of starts) {
    expect(
      start.names.filter((name) => !TOOL_NAMES.includes(name.toUpperCase())),
      start.tool,
    ).toEqual([]);
    expect(start.cwd, `${start.tool} started in the runner's folder`).toBeDefined();
    expect(start.cwd).not.toBe(dir);
    expect(start.cwd).not.toBe(repo.replace(/[\\/]$/, ""));
  }
  return starts;
}

describe("the tools a capture runner starts itself", () => {
  it("claude-hook-surface looks claude up on PATH with nothing but what where/which needs", () => {
    const common = pathToFileURL(join(repo, ".capture", "claude-hook-surface", "common.mjs")).href;
    const starts = runTool(() => [
      "--input-type=module",
      "-e",
      `const { claudeBinary } = await import(${JSON.stringify(common)}); claudeBinary();`,
    ]);
    expect(starts.map((start) => start.tool)).toEqual([process.platform === "win32" ? "where" : "which"]);
  }, 150_000);

  it.skipIf(process.platform !== "win32")(
    "shell-dialects queries the registry with nothing but what reg needs",
    () => {
      const starts = runTool(() => [join(repo, ".capture", "shell-dialects", "drive.mjs"), "claude", "without-git"]);
      expect(starts[0].tool).toBe("reg");
    },
    150_000,
  );

  it.skipIf(process.platform !== "win32")(
    "the OpenCode permission runner stops a process tree with nothing but what taskkill needs",
    () => {
      const tree = pathToFileURL(join(repo, ".capture", "opencode-permission", "process-tree.mjs")).href;
      const starts = runTool(() => [
        "--input-type=module",
        "-e",
        `const { reap, spawnOwned } = await import(${JSON.stringify(tree)});
const child = spawnOwned(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], { stdio: "ignore" });
reap(child);`,
      ]);
      expect(starts.map((start) => start.tool)).toEqual(["taskkill"]);
    },
    150_000,
  );
});

// A runner writes where its caller pointed it (--out, --output, --project)
// only beside what is there: it refuses to replace an earlier result before
// it starts anything (scripts/caller-outputs.mjs).
describe("what a capture runner does to a location its caller names", () => {
  const CODEX = `codex-cli ${codexHarness.referenceVersion}`;

  it("codex-model-request reaches codex exec, and refuses a case folder an earlier run filled", () => {
    // A fresh --out: the runner imports what it calls and gets to the harness.
    const fresh = runRunner(
      ".capture/codex-model-request/drive.mjs",
      (standIn, dir) => [
        "--bin",
        standIn,
        "--out",
        join(dir, "temp", "out"),
        "--scratch",
        join(dir, "temp", "scratch"),
        "cadence",
      ],
      { version: CODEX },
    );
    expect(
      fresh.starts.map((start) => start.args[0]),
      fresh.output,
    ).toEqual(["--version", "exec"]);
    // An earlier run's records in the case folder: refused before Codex runs, and kept.
    let earlier;
    const refused = runRunner(
      ".capture/codex-model-request/drive.mjs",
      (standIn, dir) => {
        earlier = join(dir, "temp", "out", codexHarness.referenceVersion, "cadence");
        mkdirSync(earlier, { recursive: true });
        writeFileSync(join(earlier, "summary.json"), "an earlier run's\n");
        return [
          "--bin",
          standIn,
          "--out",
          join(dir, "temp", "out"),
          "--scratch",
          join(dir, "temp", "scratch"),
          "cadence",
        ];
      },
      { version: CODEX },
    );
    expect(refused.output).toContain("is not empty");
    expect(refused.starts.map((start) => start.args[0])).toEqual(["--version"]);
    expect(readdirSync(earlier)).toEqual(["summary.json"]);
    expect(readFileSync(join(earlier, "summary.json"), "utf8")).toBe("an earlier run's\n");
  }, 300_000);

  it("pi probe-completion refuses an earlier --output, and a Pi setting already in its --project", () => {
    let output;
    const run = runRunner(
      ".capture/pi/probe-completion.mjs",
      (standIn, dir) => {
        output = join(dir, "temp", "completion.json");
        writeFileSync(output, "an earlier run's\n");
        return ["--output", output];
      },
      { binaryVariable: "HKN_PI_BINARY", version: piHarness.referenceVersion },
    );
    expect(run.output).toContain("already exists");
    expect(run.starts).toEqual([]);
    expect(readFileSync(output, "utf8")).toBe("an earlier run's\n");
    let settings;
    const project = runRunner(
      ".capture/pi/probe-completion.mjs",
      (standIn, dir) => {
        settings = join(dir, "temp", "project", ".pi", "settings.json");
        mkdirSync(dirname(settings), { recursive: true });
        writeFileSync(settings, "{}\n");
        return ["--project", join(dir, "temp", "project"), "--output", join(dir, "temp", "completion.json")];
      },
      { binaryVariable: "HKN_PI_BINARY", version: piHarness.referenceVersion },
    );
    expect(project.output).toContain("already exists");
    expect(project.starts).toEqual([]);
    expect(readFileSync(settings, "utf8")).toBe("{}\n");
  }, 150_000);

  it("pi probe-abort-prevent refuses an earlier --output", () => {
    let output;
    const run = runRunner(
      ".capture/pi/probe-abort-prevent.mjs",
      (standIn, dir) => {
        output = join(dir, "temp", "out.json");
        writeFileSync(output, "an earlier run's\n");
        return ["--playback", "--output", output];
      },
      { binaryVariable: "HKN_PI_BINARY", version: piHarness.referenceVersion },
    );
    expect(run.output).toContain("Refusing to replace");
    expect(run.starts).toEqual([]);
    expect(readFileSync(output, "utf8")).toBe("an earlier run's\n");
  }, 150_000);
});

// .capture/file-tools/drive.mjs drives the harness through the drift driver's
// own drives, so a stand-in claude (and git, for its git init) on a PATH of
// their own is what it starts: the run proves the runner imports and reaches
// its first launch, and writes only under --out.
describe("file-tools", () => {
  it("imports, reaches its first launch (a stand-in claude), and writes only under --out", () => {
    // Inside the live run's folder, where the stand-ins written here are
    // registered: the launch check starts no other (scripts/harness-launch.mjs).
    const dir = standInTemp("file-tools-");
    const log = join(dir, "starts.jsonl");
    const standIn = join(dir, "stand-in.mjs");
    writeFileSync(
      standIn,
      `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(log)}, JSON.stringify({ name: process.argv[2], cwd: process.cwd() }) + "\\n");\n`,
    );
    const bin = join(dir, "bin");
    mkdirSync(bin);
    for (const name of ["claude", "git"]) {
      if (process.platform === "win32") {
        writeFileSync(
          join(bin, `${name}.cmd`),
          batchFile(`@${batchWord(process.execPath)} ${batchWord(standIn)} ${name} %*`),
        );
      } else {
        writeFileSync(
          join(bin, name),
          `#!/bin/sh\nexec ${shellWord(process.execPath)} ${shellWord(standIn)} ${name} "$@"\n`,
        );
        chmodSync(join(bin, name), 0o755);
      }
      registerStandIn(join(bin, process.platform === "win32" ? `${name}.cmd` : name));
    }
    const work = join(dir, "temp");
    mkdirSync(work);
    const checkout = join(repo, ".capture", "file-tools", "captured");
    const before = existsSync(checkout) ? readdirSync(checkout, { recursive: true }).map(String).sort() : [];
    const out = join(dir, "out");
    const result = spawnSync(
      process.execPath,
      ["--experimental-strip-types", join(repo, ".capture", "file-tools", "drive.mjs"), "claude", "--out", out],
      {
        cwd: dir,
        encoding: "utf8",
        timeout: 120_000,
        env: withCommandLookupIn(bin, { ...process.env, TEMP: work, TMP: work, TMPDIR: work }),
      },
    );
    const output = `${result.stdout}\n${result.stderr}`.slice(-3000);
    const starts = existsSync(log)
      ? readFileSync(log, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line))
      : [];
    const claude = starts.filter((start) => start.name === "claude");
    expect(claude.length, output).toBeGreaterThan(0);
    // In a scratch folder of its own, never the checkout or where it was started.
    for (const start of claude) {
      expect(relative(realLocation(work), realLocation(start.cwd)).startsWith(".."), start.cwd).toBe(false);
    }
    // Nothing written into the checkout's captured/; what it wrote is under --out.
    expect(existsSync(checkout) ? readdirSync(checkout, { recursive: true }).map(String).sort() : []).toEqual(before);
    if (existsSync(out)) expect(readdirSync(out)).toEqual(["claude"]);
  }, 150_000);

  it("refuses an --out whose harness folder an earlier run filled, before anything starts", () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "hooknostic-file-tools-out-")));
    temp.push(dir);
    const earlier = join(dir, "out", "claude");
    mkdirSync(earlier, { recursive: true });
    writeFileSync(join(earlier, "discovery.json"), "an earlier run's\n");
    const result = spawnSync(
      process.execPath,
      [
        "--experimental-strip-types",
        join(repo, ".capture", "file-tools", "drive.mjs"),
        "claude",
        "--out",
        join(dir, "out"),
      ],
      {
        cwd: dir,
        encoding: "utf8",
        timeout: 60_000,
        env: withCommandLookupIn(join(dir, "no-bin"), { ...process.env }),
      },
    );
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("is not empty");
    expect(readFileSync(join(earlier, "discovery.json"), "utf8")).toBe("an earlier run's\n");
  }, 90_000);
});

// .capture/claude-hook-surface/mcp.mjs, started as its README says
// (HOOKNOSTIC_CLAUDE_BIN), with a stand-in claude that answers --version and
// records every start: it imports, and reaches its first session launch (-p)
// in a run folder of its own, writing only under HKN_PROBE_OUT.
describe("claude-hook-surface mcp", () => {
  it("imports and reaches its first session launch, a stand-in claude", () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "hooknostic-hook-surface-mcp-")));
    temp.push(dir);
    const log = join(dir, "starts.jsonl");
    const script = join(dir, "stand-in.mjs");
    writeFileSync(
      script,
      `import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, cwd: process.cwd() }) + "\\n");
if (args.includes("--version")) console.log("2.1.999 (Claude Code)");
`,
    );
    const standIn = join(dir, process.platform === "win32" ? "claude.cmd" : "claude");
    writeFileSync(
      standIn,
      process.platform === "win32"
        ? batchFile(`@${batchWord(process.execPath)} ${batchWord(script)} %*`)
        : `#!/bin/sh\nexec ${shellWord(process.execPath)} ${shellWord(script)} "$@"\n`,
    );
    if (process.platform !== "win32") chmodSync(standIn, 0o755);
    const runs = join(dir, "runs");
    const out = join(dir, "out");
    const checkout = join(repo, ".capture", "claude-hook-surface", "captured");
    const before = existsSync(checkout) ? readdirSync(checkout, { recursive: true }).map(String).sort() : [];
    const result = spawnSync(
      process.execPath,
      ["--experimental-strip-types", join(repo, ".capture", "claude-hook-surface", "mcp.mjs")],
      {
        cwd: dir,
        encoding: "utf8",
        timeout: 120_000,
        env: { ...process.env, HOOKNOSTIC_CLAUDE_BIN: standIn, HKN_PROBE_OUT: out, HKN_PROBE_SCRATCH: runs },
      },
    );
    const output = `${result.stdout}\n${result.stderr}`.slice(-3000);
    const starts = existsSync(log)
      ? readFileSync(log, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line))
      : [];
    expect(
      starts.some((start) => start.args.includes("--version")),
      output,
    ).toBe(true);
    const sessions = starts.filter((start) => start.args.includes("-p"));
    expect(sessions.length, output).toBeGreaterThan(0);
    for (const start of sessions) {
      expect(relative(realLocation(runs), realLocation(start.cwd)).startsWith(".."), start.cwd).toBe(false);
    }
    expect(existsSync(checkout) ? readdirSync(checkout, { recursive: true }).map(String).sort() : []).toEqual(before);
  }, 150_000);
});
