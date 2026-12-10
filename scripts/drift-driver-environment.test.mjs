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
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterAll, beforeAll, expect, it } from "vitest";

import {
  codexSkillDocuments,
  codexWindowsAccountRefusal,
  runProcess,
  startModelPlayback,
} from "../packages/cli/test/harness-playback.js";
import { registerStandIns, shadowHarnesses } from "./harness-stand-ins.mjs";
import { standInTemp } from "./stand-in-run.mjs";

const driver = fileURLToPath(new URL("./drive-capture-session.mjs", import.meta.url));
// Inside the live run's folder, where the stand-ins written here are registered.
const root = standInTemp("drift-env-");
const bin = join(root, "bin");
// The developer's account home, as the driver inherits it.
const account = join(root, "account");

// Settings a developer's or a runner's shell may hold, spelled in mixed case
// where a harness on Windows reads them regardless of case.
const inherited = {
  CLAUDE_CONFIG_DIR: join(root, "inherited-claude-config"),
  Claude_Code_Shell_Prefix: "inherited-prefix",
  ANTHROPIC_MODEL: "inherited-model",
  Harness_Llm_Proxy_Key: "inherited-proxy-key",
  OPENAI_BASE_URL: "https://inherited.invalid/v1",
  Opencode_Config_Content: '{"mcp":{"inherited":{"type":"local","command":["inherited"]}}}',
  Openchamber_Runtime: "inherited-runtime",
  // The account's home and harness directories, which a drive must replace
  // with scratch ones rather than pass on.
  HOME: account,
  USERPROFILE: account,
  CODEX_HOME: join(account, ".codex"),
  XDG_DATA_HOME: join(account, ".local", "share"),
  XDG_CACHE_HOME: join(account, ".cache"),
  XDG_STATE_HOME: join(account, ".local", "state"),
  // Windows' per-user application data, and a Codex state directory, ahead of CODEX_HOME.
  LOCALAPPDATA: join(account, "AppData", "Local"),
  Codex_Sqlite_Home: join(account, ".codex-sqlite"),
};

let restorePath;
beforeAll(() => {
  mkdirSync(bin);
  mkdirSync(account);
  // A stand-in harness that records the environment and arguments it was started with.
  writeFileSync(
    join(bin, "record-env.mjs"),
    'import { writeFileSync } from "node:fs"; writeFileSync(process.env.HKN_ENV_RECORD, JSON.stringify({ env: process.env, argv: process.argv.slice(2) }));\n',
  );
  // Every harness the driver can start, first on this process's PATH, which
  // every drive here inherits: no installed harness is ever found
  // (scripts/harness-stand-ins.mjs).
  restorePath = shadowHarnesses(bin, join(bin, "record-env.mjs"));
});

afterAll(() => {
  restorePath?.();
  rmSync(root, { recursive: true, force: true });
});

/**
 * Runs the driver against the stand-in, and returns what the harness received,
 * names upper-cased. `extra` is the caller's own setting: it replaces any
 * inherited spelling of the same name, as one variable does on Windows.
 */
async function drive(harness, args, extra = {}) {
  const scratch = join(root, `${harness}-${args.join("-") || "playback"}-scratch`);
  return recordDrive(harness, args, extra, scratch, [driver, harness, "--scratch", scratch, ...args]);
}

/**
 * Calls the driver's OpenCode drive alone: the driver's own run first installs
 * the plugin dependency from npm, which this stand-in does not need.
 */
async function driveOpencode() {
  const scratch = join(root, "opencode-scratch");
  mkdirSync(scratch, { recursive: true });
  const call = join(root, "drive-opencode.mjs");
  writeFileSync(
    call,
    'const { driveOpencode } = await import(process.argv[2]); const result = await driveOpencode(process.argv[3], "hooknostic-drift"); process.stdout.write(result.stdout); process.stderr.write(result.stderr);\n',
  );
  return recordDrive("opencode", [], {}, scratch, [call, pathToFileURL(driver).href, scratch]);
}

/** The `[[skills.config]]` rules in a Codex drive's CODEX_HOME/config.toml, by path. */
function skillRules(env) {
  const config = join(env.get("CODEX_HOME"), "config.toml");
  if (!existsSync(config)) return [];
  return [
    ...readFileSync(config, "utf8").matchAll(/\[\[skills\.config\]\]\npath = ("(?:[^"\\]|\\.)*")\nenabled = false/g),
  ].map((match) => JSON.parse(match[1]));
}

async function recordDrive(harness, args, extra, scratch, argv) {
  const record = join(root, `${harness}-${args.join("-") || "playback"}.json`);
  const own = new Set(Object.keys(extra).map((name) => name.toUpperCase()));
  const shell = Object.fromEntries(Object.entries(inherited).filter(([name]) => !own.has(name.toUpperCase())));
  const result = await runProcess(process.execPath, ["--experimental-strip-types", ...argv], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    timeoutMs: 90_000,
    env: {
      ...process.env,
      ...shell,
      ...extra,
      PATH: `${bin}${process.platform === "win32" ? ";" : ":"}${process.env.PATH ?? ""}`,
      HKN_ENV_RECORD: record,
    },
  });
  expect(existsSync(record), `the stand-in ${harness} never ran: ${result.stdout}\n${result.stderr}`).toBe(true);
  const received = JSON.parse(readFileSync(record, "utf8"));
  return {
    scratch,
    argv: received.argv,
    env: new Map(Object.entries(received.env).map(([name, value]) => [name.toUpperCase(), value])),
  };
}

// What an explicit --scratch authorizes: that folder alone. Each drive's homes
// go inside it, and nothing is created beside it, in its parent.
const ownHomes = {
  claude: ["CLAUDE_CONFIG_DIR"],
  copilot: ["HOME", "USERPROFILE", "COPILOT_HOME"],
  codex: ["HOME", "USERPROFILE", "CODEX_HOME"],
};
it.for(Object.keys(ownHomes))(
  "keeps every home a %s drive makes inside the --scratch folder it was given",
  async (harness, ctx) => {
    if (harness === "codex" && codexRefused)
      ctx.skip("Codex starts only as CI's lane account here (codexWindowsAccountRefusal)");
    const parent = mkdtempSync(join(root, `requested-parent-${harness}-`));
    const requested = join(parent, "requested");
    expect(readdirSync(parent)).toEqual([]);
    const { env } = await recordDrive(harness, ["requested"], {}, requested, [driver, harness, "--scratch", requested]);
    expect(readdirSync(parent), "created beside the requested folder").toEqual(["requested"]);
    const fold = (path) => (process.platform === "win32" ? path.toLowerCase() : path);
    for (const name of ownHomes[harness]) {
      const value = env.get(name);
      expect(value, name).toBeTypeOf("string");
      expect(
        fold(value).startsWith(fold(requested + (process.platform === "win32" ? "\\" : "/"))),
        `${name}=${value}`,
      ).toBe(true);
    }
  },
  120_000,
);

it("keeps the OpenCode drive's homes inside the home root it is given", async () => {
  const parent = mkdtempSync(join(root, "opencode-home-root-parent-"));
  const homeRoot = join(parent, "homes");
  mkdirSync(homeRoot);
  const scratch = join(parent, "project");
  mkdirSync(scratch);
  const call = join(root, "drive-opencode-home-root.mjs");
  writeFileSync(
    call,
    'const { driveOpencode } = await import(process.argv[2]); const result = await driveOpencode(process.argv[3], "hooknostic-drift", undefined, { homeRoot: process.argv[4] }); process.stdout.write(result.stdout); process.stderr.write(result.stderr);\n',
  );
  const { env } = await recordDrive("opencode", ["home-root"], {}, scratch, [
    call,
    pathToFileURL(driver).href,
    scratch,
    homeRoot,
  ]);
  for (const name of ["HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME"]) {
    expect(env.get(name)?.startsWith(homeRoot), `${name}=${env.get(name)}`).toBe(true);
  }
  // Nothing beside the project but the home root it was given.
  expect(readdirSync(parent).sort()).toEqual(["homes", "project"]);
}, 120_000);

it("refuses a drive's hook, tee and config files when one is a symbolic link out of its scratch folder", async (ctx) => {
  const outsideFolder = mkdtempSync(join(root, "outside-"));
  const cases = [
    ["copilot", [".github", "hooks", "drift.json"]],
    ["copilot", ["capture-tee.mjs"]],
    ["claude", [".claude", "settings.json"]],
    ["opencode", ["opencode.json"]],
  ];
  const call = join(root, "prepare-scratch.mjs");
  writeFileSync(
    call,
    "const [driver, repo, harness, scratch] = process.argv.slice(2); const { prepareScratch, writeOpencodeConfig } = await import(driver); " +
      'if (harness === "opencode") writeOpencodeConfig(scratch, "http://127.0.0.1:9", "key", "label"); else prepareScratch(repo, harness, scratch, { root: scratch });\n',
  );
  for (const [index, [harness, at]] of cases.entries()) {
    const scratch = join(root, `linked-destination-${index}`);
    const target = join(outsideFolder, `target-${index}.txt`);
    writeFileSync(target, "outside\n");
    mkdirSync(join(scratch, ...at.slice(0, -1)), { recursive: true });
    try {
      symlinkSync(target, join(scratch, ...at), "file");
    } catch (error) {
      ctx.skip(
        `this host cannot create a file symbolic link (${error.code}); on Windows that takes Developer Mode or an administrator`,
      );
    }
    const result = await runProcess(
      process.execPath,
      [
        "--experimental-strip-types",
        call,
        pathToFileURL(driver).href,
        fileURLToPath(new URL("..", import.meta.url)),
        harness,
        scratch,
      ],
      { cwd: root, env: process.env, timeoutMs: 60_000 },
    );
    expect(result.code, `${harness} ${at.join("/")}: ${result.stdout}${result.stderr}`).not.toBe(0);
    expect(result.stderr, at.join("/")).toMatch(/symbolic link/);
    expect(readFileSync(target, "utf8"), at.join("/")).toBe("outside\n");
  }
}, 120_000);

/**
 * A folder outside every scratch folder, holding a previous run's records, and
 * its listing (with each file's contents) to compare after a drive.
 */
function outsideFolder(name) {
  const folder = mkdtempSync(join(root, `outside-${name}-`));
  mkdirSync(join(folder, "captured"));
  writeFileSync(join(folder, "keep.txt"), "outside\n");
  writeFileSync(join(folder, "captured", "Stop.jsonl"), "previous\n");
  const listing = () =>
    readdirSync(folder, { recursive: true })
      .map(String)
      .sort()
      .map((entry) => {
        const file = join(folder, entry);
        return existsSync(file) && !statSync(file).isDirectory() ? `${entry}=${readFileSync(file, "utf8")}` : entry;
      });
  return { folder, listing };
}

/** `at` as a junction (a directory link elsewhere) to `target`, or the test skips where this host cannot make one. */
function junction(ctx, target, at) {
  mkdirSync(dirname(at), { recursive: true });
  try {
    symlinkSync(target, at, "junction");
  } catch (error) {
    ctx.skip(`this host cannot create a directory link (${error.code})`);
  }
}

it.for([
  ["copilot", ["project"]],
  ["claude", ["project"]],
  ["claude", ["project", ".hkn-drift"]],
  ["pi", ["project", "pi-home"]],
])(
  "refuses a %s drive whose reused --scratch folder holds a link out of it at %j, and changes nothing outside",
  async ([harness, at], ctx) => {
    const outside = outsideFolder(`${harness}-${at.join("-")}`);
    const before = outside.listing();
    const requested = join(root, `linked-${harness}-${at.join("-")}`);
    if (at.length > 1) mkdirSync(join(requested, ...at.slice(0, -1)), { recursive: true });
    junction(ctx, outside.folder, join(requested, ...at));
    const record = join(root, `linked-${harness}-${at.join("-")}.json`);
    const result = await runProcess(
      process.execPath,
      ["--experimental-strip-types", driver, harness, "--scratch", requested],
      {
        cwd: fileURLToPath(new URL("..", import.meta.url)),
        timeoutMs: 90_000,
        env: {
          ...process.env,
          PATH: `${bin}${process.platform === "win32" ? ";" : ":"}${process.env.PATH ?? ""}`,
          HKN_ENV_RECORD: record,
        },
      },
    );
    expect(result.code, result.stdout + result.stderr).not.toBe(0);
    // The link check's refusal, not another one (a launch check, a missing stand-in).
    expect(result.stdout + result.stderr).toMatch(/Refusing to use .*(symbolic link or junction|lies outside)/);
    expect(existsSync(record), `a stand-in ${harness} was started`).toBe(false);
    expect(outside.listing()).toEqual(before);
  },
  120_000,
);

it("refuses OpenCode v1's reused record folder when it is a link out of the scratch folder, and changes nothing outside", async (ctx) => {
  const outside = outsideFolder("opencode-sink");
  const before = outside.listing();
  const requested = join(root, "linked-opencode-sink");
  const project = join(requested, "project");
  junction(ctx, outside.folder, join(project, ".opencode", "plugins", "captured"));
  const call = join(root, "prepare-opencode.mjs");
  writeFileSync(
    call,
    'const [driver, repo, scratch, root] = process.argv.slice(2); const { prepareScratch } = await import(driver); prepareScratch(repo, "opencode", scratch, { root });\n',
  );
  const result = await runProcess(
    process.execPath,
    [
      "--experimental-strip-types",
      call,
      pathToFileURL(driver).href,
      fileURLToPath(new URL("..", import.meta.url)),
      project,
      requested,
    ],
    { cwd: root, env: process.env, timeoutMs: 60_000 },
  );
  expect(result.code, result.stdout + result.stderr).not.toBe(0);
  expect(result.stderr).toMatch(/Refusing to use .*(symbolic link or junction|lies outside)/);
  expect(outside.listing()).toEqual(before);
}, 120_000);

it("resets OpenCode v1's record folder on a reused scratch folder", async () => {
  const requested = join(root, "reused-opencode-sink");
  const project = join(requested, "project");
  const sink = join(project, ".opencode", "plugins", "captured");
  mkdirSync(sink, { recursive: true });
  writeFileSync(join(sink, "chat.message.jsonl"), "previous\n");
  const call = join(root, "prepare-opencode-reuse.mjs");
  writeFileSync(
    call,
    'const [driver, repo, scratch, root] = process.argv.slice(2); const { prepareScratch } = await import(driver); prepareScratch(repo, "opencode", scratch, { root });\n',
  );
  const result = await runProcess(
    process.execPath,
    [
      "--experimental-strip-types",
      call,
      pathToFileURL(driver).href,
      fileURLToPath(new URL("..", import.meta.url)),
      project,
      requested,
    ],
    { cwd: root, env: process.env, timeoutMs: 60_000 },
  );
  expect(result.code, result.stdout + result.stderr).toBe(0);
  expect(readdirSync(sink)).toEqual([]);
}, 120_000);

it("gives the Claude drive its own config directory, never the inherited one or the account's", async () => {
  const { scratch, env } = await drive("claude", []);
  const configDir = env.get("CLAUDE_CONFIG_DIR");
  expect(configDir).toBeTypeOf("string");
  expect(configDir).not.toBe(inherited.CLAUDE_CONFIG_DIR);
  expect(configDir.startsWith(scratch)).toBe(true);
  expect(JSON.parse(readFileSync(join(configDir, ".claude.json"), "utf8"))).toMatchObject({
    hasCompletedOnboarding: true,
  });
  expect(env.has("CLAUDE_CODE_SHELL_PREFIX")).toBe(false);
  expect(env.get("ANTHROPIC_MODEL")).toBeUndefined();
  expect(env.has("HARNESS_LLM_PROXY_KEY")).toBe(false);
}, 120_000);

// On Windows a Codex drive starts only as CI's disposable lane account
// (scripts/without-network.ps1), which this test does not run as: there the
// drive refuses, which the test below checks instead.
// What every drive starts from (driveEnvironment), under each platform's name
// rules, whichever host runs it: the drives above run under this host's only.
// A mixed-case twin of a stripped name goes on POSIX as well as on Windows.
it.for(["win32", "linux", "darwin"])(
  "starts every drive without any spelling of an inherited setting or credential, under %s name rules",
  (platform) => {
    const script = `const { driveEnvironment } = await import(process.argv[1]);
const base = JSON.parse(process.argv[2]);
process.stdout.write(JSON.stringify(Object.keys(driveEnvironment({ base, platform: process.argv[3] }))));
`;
    const base = { ...inherited, PATH: process.env.PATH ?? "", Hkn_Capture_Dir: "inherited-capture" };
    const result = spawnSync(
      process.execPath,
      [
        "--experimental-strip-types",
        "--input-type=module",
        "-e",
        script,
        pathToFileURL(driver).href,
        JSON.stringify(base),
        platform,
      ],
      { encoding: "utf8", timeout: 60_000 },
    );
    expect(result.status, result.stderr).toBe(0);
    const kept = new Set(JSON.parse(result.stdout).map((name) => name.toUpperCase()));
    for (const name of [
      "CLAUDE_CODE_SHELL_PREFIX",
      "HARNESS_LLM_PROXY_KEY",
      "OPENCODE_CONFIG_CONTENT",
      "OPENCHAMBER_RUNTIME",
      "CODEX_SQLITE_HOME",
      "ANTHROPIC_MODEL",
      "OPENAI_BASE_URL",
      "HKN_CAPTURE_DIR",
    ]) {
      expect(kept.has(name), name).toBe(false);
    }
  },
);

it.skipIf(process.platform === "win32")(
  "keeps the drift proxy credential from a Codex drive that does not use the proxy",
  async () => {
    const { env } = await drive("codex", []);
    expect(env.has("HARNESS_LLM_PROXY_KEY")).toBe(false);
    expect(env.has("OPENAI_BASE_URL")).toBe(false);
  },
  120_000,
);

it.skipIf(process.platform === "win32")(
  "restores the drift proxy credential for the Codex llm drive's provider alone",
  async () => {
    const proxy = await startModelPlayback("openai-responses", "rewrite");
    try {
      // The canonical name, as the drift workflow sets it: the driver reads
      // exactly HARNESS_LLM_PROXY_KEY. An inherited spelling of it goes in the
      // strip, on every platform, before the drive sets this one.
      const { env } = await drive("codex", ["--transport", "llm"], {
        HARNESS_LLM_MODEL: "hooknostic-drift-test",
        HARNESS_LLM_PROXY_URL: proxy.baseUrl,
        HARNESS_LLM_PROXY_KEY: "drift-proxy-key",
      });
      expect(env.get("HARNESS_LLM_PROXY_KEY")).toBe("drift-proxy-key");
    } finally {
      await proxy.close();
    }
  },
  120_000,
);

/** The drive's account home is a scratch one: HOME and USERPROFILE agree, and on Windows HOMEDRIVE and HOMEPATH. */
function expectScratchHome(env) {
  const home = env.get("HOME");
  expect(home).toBeTypeOf("string");
  expect(home).not.toBe(account);
  expect(home.startsWith(account)).toBe(false);
  expect(env.get("USERPROFILE")).toBe(home);
  if (process.platform === "win32") expect(`${env.get("HOMEDRIVE")}${env.get("HOMEPATH")}`).toBe(home);
  expect(existsSync(home)).toBe(true);
  return home;
}

it.skipIf(process.platform === "win32")(
  "gives the Codex drive its own CODEX_HOME and home, never the inherited ones",
  async () => {
    const { env, argv } = await drive("codex", []);
    // On Windows Codex finds the profile's ~/.agents skills whatever HOME says;
    // the drive's config disables each one (none elsewhere, or with none there).
    expect(skillRules(env).sort()).toEqual(
      process.platform === "win32" ? codexSkillDocuments(join(userInfo().homedir, ".agents", "skills")) : [],
    );
    expect(argv.some((arg) => arg.startsWith("skills.config"))).toBe(false);
    expectScratchHome(env);
    const codexHome = env.get("CODEX_HOME");
    expect(codexHome).toBeTypeOf("string");
    expect(codexHome.startsWith(account)).toBe(false);
    expect(existsSync(codexHome)).toBe(true);
    expect(env.has("OPENCHAMBER_RUNTIME")).toBe(false);
    expect(env.has("CODEX_SQLITE_HOME")).toBe(false);
  },
  120_000,
);

it("gives the OpenCode drive its own home and XDG directories, and none of the host's OPENCODE or OPENCHAMBER settings", async () => {
  const { scratch, env } = await driveOpencode();
  const home = expectScratchHome(env);
  expect(env.get("PWD")).toBe(scratch);
  expect(env.get("XDG_CONFIG_HOME")?.startsWith(scratch)).toBe(true);
  for (const name of ["XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME"]) {
    // Outside the project, which OpenCode snapshots into its data directory.
    expect(env.get(name)?.startsWith(home), name).toBe(true);
  }
  expect(env.has("OPENCODE_CONFIG_CONTENT")).toBe(false);
  expect(env.has("OPENCHAMBER_RUNTIME")).toBe(false);
}, 120_000);

it("gives the Copilot drive a scratch home beside its COPILOT_HOME", async () => {
  const { scratch, env } = await drive("copilot", []);
  const home = expectScratchHome(env);
  expect(env.get("COPILOT_HOME")?.startsWith(scratch)).toBe(true);
  if (process.platform === "win32") {
    // Copilot keeps caches there whatever COPILOT_HOME says.
    expect(env.get("LOCALAPPDATA")?.startsWith(home)).toBe(true);
    expect(existsSync(env.get("LOCALAPPDATA"))).toBe(true);
  }
}, 120_000);

/**
 * Calls the driver's Claude drive alone with a case's own settings, as
 * .capture/shell-dialects/drive.mjs does: `null` unsets a variable.
 */
async function driveClaudeWithSettings(settings) {
  const scratch = join(root, "claude-settings-scratch");
  mkdirSync(scratch, { recursive: true });
  const call = join(root, "drive-claude-settings.mjs");
  writeFileSync(
    call,
    "const { driveClaude } = await import(process.argv[2]); " +
      'const result = await driveClaude(process.argv[3], { url: "http://127.0.0.1:9" }, "Reply.", { settings: JSON.parse(process.argv[4]) }); process.stdout.write(result.stdout); process.stderr.write(result.stderr);\n',
  );
  return recordDrive("claude", ["settings"], { SHELL: "/bin/inherited-shell" }, scratch, [
    call,
    pathToFileURL(driver).href,
    scratch,
    JSON.stringify(settings),
  ]);
}

it("applies a case's own Claude settings after the strip, and unsets what it names as null", async () => {
  const { env } = await driveClaudeWithSettings({
    CLAUDE_CODE_SHELL: "/usr/bin/zsh",
    CLAUDE_CODE_USE_POWERSHELL_TOOL: "1",
    SHELL: null,
  });
  // The case's settings, which the strip's /^CLAUDE/ rule would otherwise remove.
  expect(env.get("CLAUDE_CODE_SHELL")).toBe("/usr/bin/zsh");
  expect(env.get("CLAUDE_CODE_USE_POWERSHELL_TOOL")).toBe("1");
  // Unset by the case, though the shell held one.
  expect(env.has("SHELL")).toBe(false);
  // The strip still applies to everything the case does not name.
  expect(env.has("CLAUDE_CODE_SHELL_PREFIX")).toBe(false);
  expect(env.get("CLAUDE_CONFIG_DIR")).not.toBe(inherited.CLAUDE_CONFIG_DIR);
}, 120_000);

it("asks Copilot for its version in a checked environment and a scratch folder, not the checkout", async () => {
  // A stand-in Copilot that appends each start: its folder, homes and arguments.
  const standIn = join(root, "dialect-copilot-bin");
  mkdirSync(standIn, { recursive: true });
  writeFileSync(
    join(standIn, "record-copilot.mjs"),
    'import { appendFileSync } from "node:fs"; appendFileSync(process.env.HKN_ENV_RECORD, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), home: process.env.HOME ?? null, gitDir: process.env.GIT_DIR ?? null, autoUpdate: process.env.COPILOT_AUTO_UPDATE ?? null }) + "\\n"); if (process.argv.includes("--version")) process.stdout.write("GitHub Copilot CLI 1.0.123.\\n");\n',
  );
  if (process.platform === "win32") {
    writeFileSync(join(standIn, "copilot.cmd"), '@node "%~dp0\\record-copilot.mjs" %*\r\n');
  } else {
    writeFileSync(join(standIn, "copilot"), '#!/bin/sh\nexec node "$(dirname "$0")/record-copilot.mjs" "$@"\n');
    chmodSync(join(standIn, "copilot"), 0o755);
  }
  // The launcher written above, registered as a stand-in.
  registerStandIns(join(standIn, process.platform === "win32" ? "copilot.cmd" : "copilot"));
  const record = join(root, "dialect-copilot-starts.jsonl");
  const temp = join(root, "dialect-copilot-temp");
  mkdirSync(temp, { recursive: true });
  const repo = fileURLToPath(new URL("..", import.meta.url));
  await runProcess(
    process.execPath,
    [
      "--experimental-strip-types",
      fileURLToPath(new URL("../.capture/shell-dialects/drive.mjs", import.meta.url)),
      "copilot",
    ],
    {
      cwd: repo,
      timeoutMs: 120_000,
      env: {
        ...process.env,
        PATH: `${standIn}${process.platform === "win32" ? ";" : ":"}${process.env.PATH ?? ""}`,
        HKN_ENV_RECORD: record,
        HKN_CAPTURE_ROOT: join(root, "dialect-copilot-captured"),
        GIT_DIR: join(root, "account.git"),
        TEMP: temp,
        TMP: temp,
        TMPDIR: temp,
      },
    },
  );
  // The run stops once discovery finds no tool; the version call is the one under test.
  const version = readFileSync(record, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .find((start) => start.args.includes("--version"));
  expect(version, "no --version start recorded").toBeDefined();
  const fold = (path) => (process.platform === "win32" ? path.toLowerCase() : path);
  const scratch = fold(realpathSync.native(temp));
  expect(fold(realpathSync.native(version.cwd)).startsWith(scratch), version.cwd).toBe(true);
  expect(fold(version.home ?? "").startsWith(scratch), version.home).toBe(true);
  expect(version.gitDir).toBeNull();
  // Without auto-update: a bare --version can download and report a newer build.
  expect(version.args).toContain("--no-auto-update");
  expect(version.autoUpdate).toBe("false");
}, 150_000);

it.runIf(process.platform === "win32")(
  "runs the shell-dialect discovery under the configuration it records",
  async () => {
    // A stand-in Claude Code that reports a version and records each start.
    const standIn = join(root, "dialect-bin");
    mkdirSync(standIn, { recursive: true });
    writeFileSync(
      join(standIn, "record-claude.mjs"),
      'import { writeFileSync } from "node:fs"; if (process.argv.includes("--version")) { process.stdout.write("2.1.337 (Claude Code)\\n"); } else { writeFileSync(process.env.HKN_ENV_RECORD, JSON.stringify({ env: process.env, argv: process.argv.slice(2) })); }\n',
    );
    writeFileSync(join(standIn, "claude.cmd"), '@node "%~dp0\\record-claude.mjs" %*\r\n');
    // The launcher written above, registered as a stand-in.
    registerStandIns(join(standIn, "claude.cmd"));
    const record = join(root, "dialect-discovery.json");
    const temp = join(root, "dialect-temp");
    mkdirSync(temp, { recursive: true });
    const result = await runProcess(
      process.execPath,
      [
        "--experimental-strip-types",
        fileURLToPath(new URL("../.capture/shell-dialects/drive.mjs", import.meta.url)),
        "claude",
        "configured",
      ],
      {
        cwd: fileURLToPath(new URL("..", import.meta.url)),
        timeoutMs: 120_000,
        env: {
          ...process.env,
          // An inherited choice the configured discovery must not keep.
          CLAUDE_CODE_USE_POWERSHELL_TOOL: "0",
          PATH: `${standIn};${process.env.PATH ?? ""}`,
          HKN_ENV_RECORD: record,
          HKN_CAPTURE_ROOT: join(root, "dialect-captured"),
          TEMP: temp,
          TMP: temp,
        },
      },
    );
    // The stand-in advertises no tools, so the run stops after discovery; the
    // discovery session is the one under test.
    expect(existsSync(record), `discovery never started Claude: ${result.stdout}\n${result.stderr}`).toBe(true);
    const env = new Map(
      Object.entries(JSON.parse(readFileSync(record, "utf8")).env).map(([name, value]) => [name.toUpperCase(), value]),
    );
    expect(env.get("CLAUDE_CODE_USE_POWERSHELL_TOOL")).toBe("1");
    expect(env.has("SHELL")).toBe(false);
  },
  150_000,
);

// Where this process may not start Codex: Windows, outside CI's lane account.
const codexRefused = codexWindowsAccountRefusal() !== undefined;

it.runIf(codexRefused)(
  "refuses a Codex drive on Windows outside CI's disposable lane account, starts no Codex, and clears nothing",
  async () => {
    const scratch = join(root, "codex-refused-scratch");
    const record = join(root, "codex-refused.json");
    // A previous drive's records and hooks, which a refused drive must leave as they are.
    const project = join(scratch, "project");
    mkdirSync(join(project, "captured"), { recursive: true });
    mkdirSync(join(project, ".codex"), { recursive: true });
    writeFileSync(join(project, "captured", "Stop.jsonl"), "previous\n");
    writeFileSync(join(project, ".codex", "hooks.json"), "previous\n");
    const result = await runProcess(
      process.execPath,
      ["--experimental-strip-types", driver, "codex", "--scratch", scratch],
      {
        cwd: fileURLToPath(new URL("..", import.meta.url)),
        timeoutMs: 90_000,
        env: {
          ...process.env,
          PATH: `${bin};${process.env.PATH ?? ""}`,
          HKN_ENV_RECORD: record,
        },
      },
    );
    expect(result.code).not.toBe(0);
    expect(result.stdout + result.stderr).toMatch(/Refusing to start Codex on Windows/);
    expect(existsSync(record), "a stand-in Codex was started").toBe(false);
    expect(readFileSync(join(project, "captured", "Stop.jsonl"), "utf8")).toBe("previous\n");
    expect(readFileSync(join(project, ".codex", "hooks.json"), "utf8")).toBe("previous\n");
  },
  120_000,
);

it.runIf(codexRefused)(
  "refuses shell-dialects' Codex capture before its version check, and keeps the previous capture",
  async () => {
    const captureRoot = join(root, "dialect-codex-captured");
    const previous = join(captureRoot, "codex");
    mkdirSync(previous, { recursive: true });
    const metadata = JSON.stringify({
      harness: "codex",
      platform: process.platform,
      capturedAt: "2026-01-01T00:00:00Z",
    });
    writeFileSync(join(previous, "metadata.json"), metadata);
    const record = join(root, "dialect-codex-started.json");
    const result = await runProcess(
      process.execPath,
      [
        "--experimental-strip-types",
        fileURLToPath(new URL("../.capture/shell-dialects/drive.mjs", import.meta.url)),
        "codex",
      ],
      {
        cwd: fileURLToPath(new URL("..", import.meta.url)),
        timeoutMs: 90_000,
        env: {
          ...process.env,
          PATH: `${bin};${process.env.PATH ?? ""}`,
          HKN_ENV_RECORD: record,
          HKN_CAPTURE_ROOT: captureRoot,
        },
      },
    );
    expect(result.code).not.toBe(0);
    expect(result.stdout + result.stderr).toMatch(/Refusing to start Codex on Windows/);
    expect(existsSync(record), "a stand-in Codex was started, --version included").toBe(false);
    expect(readFileSync(join(previous, "metadata.json"), "utf8")).toBe(metadata);
  },
  120_000,
);

/**
 * Calls the driver's Codex drive alone, the project in a scratch root, with the
 * options `options` builds from that root and a folder outside it. Reports
 * whether the stand-in Codex started and what the drive left in the project and
 * outside.
 */
async function driveCodexPaths(name, options) {
  const caseRoot = join(root, name);
  const scratchRoot = join(caseRoot, "scratch-root");
  const scratch = join(scratchRoot, "project");
  const outside = join(caseRoot, "outside");
  mkdirSync(scratch, { recursive: true });
  mkdirSync(outside);
  const record = join(caseRoot, "codex-started.json");
  const call = join(caseRoot, "drive-codex-paths.mjs");
  writeFileSync(
    call,
    "const { driveCodex } = await import(process.argv[2]); " +
      'await driveCodex(process.argv[3], { baseUrl: "http://127.0.0.1:9/v1", name: "hooknostic-drift" }, "Reply.", JSON.parse(process.argv[4]));\n',
  );
  const result = await runProcess(
    process.execPath,
    [
      "--experimental-strip-types",
      call,
      pathToFileURL(driver).href,
      scratch,
      JSON.stringify(options({ scratchRoot, outside })),
    ],
    {
      cwd: caseRoot,
      timeoutMs: 90_000,
      env: {
        ...process.env,
        PATH: `${bin}${process.platform === "win32" ? ";" : ":"}${process.env.PATH ?? ""}`,
        HKN_ENV_RECORD: record,
      },
    },
  );
  return {
    output: result.stdout + result.stderr,
    code: result.code,
    started: existsSync(record),
    outside: readdirSync(outside, { recursive: true }),
    project: readdirSync(scratch, { recursive: true }),
    scratchRoot: readdirSync(scratchRoot),
  };
}

/** Refused before anything was written: no Codex, nothing outside, nothing in the project or beside it. */
function expectRefusedBeforeWriting(drive, reason) {
  expect(drive.code, drive.output).not.toBe(0);
  expect(drive.output).toMatch(reason);
  expect(drive.started, "a stand-in Codex was started").toBe(false);
  expect(drive.outside, "created outside the scratch root").toEqual([]);
  expect(drive.project, "written into the project").toEqual([]);
  expect(drive.scratchRoot, "created in the scratch root").toEqual(["project"]);
}

it("refuses a Codex drive whose CODEX_HOME lies outside the caller's scratch root, before writing anything", async () => {
  const drive = await driveCodexPaths("codex-home-outside", ({ scratchRoot, outside }) => ({
    scratchRoot,
    codexHome: join(outside, "codex-home"),
  }));
  expectRefusedBeforeWriting(drive, /outside its scratch folder[^\n]*CODEX_HOME=/);
}, 120_000);

it.each(["CODEX_HOME", "HOME"])(
  "refuses a Codex drive whose settings would move %s outside the caller's scratch root, before writing anything",
  async (name) => {
    const drive = await driveCodexPaths(`codex-settings-${name.toLowerCase()}`, ({ scratchRoot, outside }) => ({
      scratchRoot,
      settings: { [name]: join(outside, "moved") },
    }));
    expectRefusedBeforeWriting(drive, new RegExp(`outside its scratch folder[^\\n]*${name}=`));
  },
  120_000,
);

it("refuses a Codex drive whose caller names no scratch root", async () => {
  const drive = await driveCodexPaths("codex-no-root", () => ({}));
  expectRefusedBeforeWriting(drive, /scratchRoot/);
}, 120_000);

it("keeps the account's skills off a Codex drive's command line, however many there are", async () => {
  // A simulated profile with 100 skills. As command-line rules they ran past
  // what a Windows .cmd launcher accepts ("The command line is too long"), so
  // the stand-in never started. Windows is where that limit holds, and where a
  // Codex drive refuses outside CI's lane account. So the drive is built by the
  // driver's own steps (planCodexDrive, applyCodexDrivePlan), and the command
  // line it builds goes to this test's recording stand-in, started by its
  // absolute path. driveCodex and any `codex` on PATH are never involved.
  const profile = join(root, "many-skills");
  for (let index = 0; index < 100; index += 1) {
    const dir = join(profile, ".agents", "skills", `skill-${String(index).padStart(3, "0")}-${"x".repeat(40)}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), `---\nname: skill-${index}\n---\n`);
  }
  const scratchRoot = join(root, "many-skills-root");
  const scratch = join(scratchRoot, "project");
  mkdirSync(scratch, { recursive: true });
  const call = join(root, "codex-command-line.mjs");
  writeFileSync(
    call,
    `const [driverUrl, playbackUrl, scratch, scratchRoot, profile, standIn] = process.argv.slice(2);
const { applyCodexDrivePlan, planCodexDrive } = await import(driverUrl);
const { runProcess } = await import(playbackUrl);
const plan = planCodexDrive(scratch, { baseUrl: "http://127.0.0.1:9/v1", name: "hooknostic-drift" }, { scratchRoot });
await applyCodexDrivePlan(plan, { accountProfile: profile });
const result = await runProcess(standIn, plan.args, { cwd: scratch, input: "Reply.", timeoutMs: 60000, env: plan.env });
process.stdout.write(result.stdout);
process.stderr.write(result.stderr);
`,
  );
  const { env, argv } = await recordDrive("codex", ["command-line"], {}, scratch, [
    call,
    pathToFileURL(driver).href,
    new URL("../packages/cli/test/harness-playback.ts", import.meta.url).href,
    scratch,
    scratchRoot,
    profile,
    join(bin, process.platform === "win32" ? "codex.cmd" : "codex"),
  ]);
  expect(argv[0]).toBe("exec");
  expect(argv.some((arg) => arg.startsWith("skills.config"))).toBe(false);
  // The rules went into the drive's CODEX_HOME/config.toml instead, on Windows.
  expect(skillRules(env)).toHaveLength(process.platform === "win32" ? 100 : 0);
}, 120_000);
