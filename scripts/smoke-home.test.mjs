// The scratch home the opt-in smoke tests run their real harness in
// (scripts/smoke-home.mjs; docs/testing.md, "Live smoke tests"). No harness
// runs here. A fake "real home" holds fake credential files, and stand-in Node
// scripts, started through the smoke home's own run() as a harness is, play
// the harness: they write into every home their environment names, print a
// sentinel secret, leave a grandchild behind, or hang. The fake real home must
// come out byte-identical, nothing a process prints may reach a result's
// summary or an error, and no process of a run may outlive it.
import { spawn, spawnSync } from "node:child_process";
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
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { clearInterval, setImmediate, setInterval, setTimeout } from "node:timers";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { runInJob } from "../.capture/copilot/job-launch.mjs";
import { resolveExecutable } from "./harness-launch.mjs";
import { canonicalPath, toolEnvironment, toolFolder } from "./isolated-launch.mjs";
import {
  aclProblem,
  endProcessGroup,
  groupState,
  killProcessGroupSync,
  liveMembers,
  opencodeV1Discovery,
  opencodeV1Version,
  OWNER_FILE,
  privateRoot,
  processRuns,
  procGroupStates,
  psGroupStates,
  resolveCommand,
  SMOKE_HARNESSES,
  SMOKE_PREFIX,
  smokeAvailability,
  smokeHome,
  startContained,
  sweepStaleSmokeHomes,
  SYSTEM_NAMES,
  windowsAcl,
} from "./smoke-home.mjs";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const MODULE = pathToFileURL(fileURLToPath(new URL("./smoke-home.mjs", import.meta.url))).href;
const windows = process.platform === "win32";
/** Generous: on Windows every contained run first starts PowerShell and compiles the Job Object helper. */
const SLOW = { timeout: 240_000 };
const SECRET = "hkn-sentinel-secret-7f3a91";

const temps = [];
const homes = [];
afterEach(() => {
  for (const home of homes.splice(0)) home.dispose();
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

function temp(prefix) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  temps.push(dir);
  return dir;
}

/** A Node script in a folder of its own, outside every home; executable, so PATH lookup would take it on POSIX too. */
function script(name, source) {
  const path = join(temp("hkn-smoke-script-"), name);
  writeFileSync(path, source);
  chmodSync(path, 0o755);
  return path;
}

/** Where each harness keeps its login under a real home, as SMOKE_HARNESSES cites it. */
const CREDENTIAL_AT = {
  claude: [".claude", ".credentials.json"],
  codex: [".codex", "auth.json"],
  opencode: [".local", "share", "opencode", "auth.json"],
};

/**
 * The fake logins under the fake real home: Claude's claude.ai OAuth form, an
 * API-key Codex login, and an OpenCode map holding the smoke provider's API
 * key beside another provider's OAuth login.
 */
const FAKE_LOGIN = {
  claude: { claudeAiOauth: { accessToken: "fake-access", refreshToken: "fake-claude-refresh", expiresAt: 1 } },
  codex: { OPENAI_API_KEY: "sk-fake-codex-key" },
  opencode: {
    "ollama-cloud": { type: "api", key: "fake-ollama-key" },
    openai: { type: "oauth", refresh: "fake-openai-refresh", access: "fake-openai-access", expires: 1 },
  },
};

/** What the scratch home gets from each: the access-only login alone. */
const SCRATCH_LOGIN = {
  codex: `${JSON.stringify({ OPENAI_API_KEY: "sk-fake-codex-key" })}\n`,
  opencode: `${JSON.stringify({ "ollama-cloud": { type: "api", key: "fake-ollama-key" } })}\n`,
};

/** Where the harness reads it in the child's environment, by the same sources. */
const READ_AT = {
  claude: (env) => join(env.CLAUDE_CONFIG_DIR, ".credentials.json"),
  codex: (env) => join(env.CODEX_HOME, "auth.json"),
  opencode: (env) => join(env.XDG_DATA_HOME, "opencode", "auth.json"),
};

/** Inherited names no smoke child may get: shell and package-tool settings that reach outside the scratch home. */
const STEERING = {
  BASH_ENV: "/account/.bashrc",
  ENV: "/account/.shrc",
  BUN_INSTALL_CACHE_DIR: "/account/.bun/cache",
  NODE_OPTIONS: "--require /account/preload.js",
  npm_config_prefix: "/account/npm",
  PYTHONSTARTUP: "/account/startup.py",
  SOME_TOOL_HOME: "/account/tool",
};

/**
 * A fake real home with every harness's credential file, and an inherited
 * environment that points every home, state folder and XDG folder at it and
 * carries credentials, shell and package-tool settings, and Copilot's BYOK
 * settings: whatever the smoke home fails to replace or drop reaches the child.
 */
function fakeAccount({ byok = false } = {}) {
  const home = temp("hkn-smoke-real-");
  for (const [harness, parts] of Object.entries(CREDENTIAL_AT)) {
    mkdirSync(join(home, ...parts.slice(0, -1)), { recursive: true });
    writeFileSync(join(home, ...parts), `${JSON.stringify(FAKE_LOGIN[harness])}\n`);
  }
  const env = {
    ...toolEnvironment(process.env),
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, "AppData", "Roaming"),
    LOCALAPPDATA: join(home, "AppData", "Local"),
    TEMP: join(home, "tmp"),
    TMP: join(home, "tmp"),
    TMPDIR: join(home, "tmp"),
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    XDG_CACHE_HOME: join(home, ".cache"),
    XDG_STATE_HOME: join(home, ".local", "state"),
    CLAUDE_CONFIG_DIR: join(home, ".claude"),
    CODEX_HOME: join(home, ".codex"),
    COPILOT_HOME: join(home, ".copilot"),
    OPENCODE_CONFIG_DIR: join(home, ".config", "opencode"),
    GIT_CONFIG_GLOBAL: join(home, ".gitconfig"),
    OPENAI_API_KEY: "inherited-openai-key",
    ANTHROPIC_API_KEY: "inherited-anthropic-key",
    COPILOT_GITHUB_TOKEN: "inherited-github-token",
    GH_TOKEN: "inherited-gh-token",
    LANG: "C.UTF-8",
    ...STEERING,
    ...(byok
      ? {
          COPILOT_PROVIDER_BASE_URL: "http://127.0.0.1:9/v1",
          COPILOT_PROVIDER_API_KEY: "byok-key",
          COPILOT_MODEL: "byok-model",
        }
      : {}),
  };
  return { home, env };
}

/** Every file under `root` with its SHA-256, and every folder. */
function snapshot(root) {
  const entries = {};
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      const key = relative(root, path);
      if (statSync(path).isDirectory()) {
        entries[key] = "dir";
        walk(path);
      } else entries[key] = createHash("sha256").update(readFileSync(path)).digest("hex");
    }
  };
  walk(root);
  return entries;
}

function inside(path, root) {
  const rest = relative(canonicalPath(root), canonicalPath(path));
  return rest !== "" && !rest.startsWith("..") && !isAbsolute(rest);
}

function make(harness, account, options = {}) {
  const base = temp("hkn-smoke-base-");
  const home = smokeHome(harness, { env: account.env, home: account.home, base, print: () => {}, ...options });
  homes.push(home);
  return home;
}

/** Whether a process with `pid` exists, a zombie included: the signal alone. */
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

/**
 * Whether `pid` can still run (processRuns): false once it is gone or a
 * zombie, true while it runs. Where PID 1 does not reap orphans, an ended
 * descendant stays a zombie, so existence alone would say a tree the teardown
 * ended is still there. A state that cannot be told throws: an inspection
 * error never passes for an end.
 */
function executing(pid) {
  const runs = processRuns(pid);
  if (runs === undefined) throw new Error(`cannot tell whether process ${pid} still runs`);
  return runs;
}

async function until(condition, ms, what) {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
}

/** The harnesses whose smoke test can run with an access-only login from a file. */
const FILE_HARNESSES = ["codex", "opencode"];

describe("where each harness's credential is read from", () => {
  it("is the documented file under the real home, or the harness's own folder variable", () => {
    const { home, env } = fakeAccount();
    const bare = toolEnvironment(process.env);
    for (const platform of ["linux", "win32"]) {
      expect(smokeAvailability("codex", { env: bare, home, platform }).source).toBe(join(home, ".codex", "auth.json"));
      expect(smokeAvailability("opencode", { env: bare, home, platform }).source).toBe(
        join(home, ".local", "share", "opencode", "auth.json"),
      );
    }
    const moved = temp("hkn-smoke-moved-");
    for (const [name, harness, parts] of [
      ["CODEX_HOME", "codex", ["auth.json"]],
      ["XDG_DATA_HOME", "opencode", ["opencode", "auth.json"]],
    ]) {
      mkdirSync(join(moved, name, ...parts.slice(0, -1)), { recursive: true });
      writeFileSync(join(moved, name, ...parts), JSON.stringify(FAKE_LOGIN[harness]));
      const available = smokeAvailability(harness, {
        env: { ...env, [name]: join(moved, name) },
        home,
        platform: "linux",
      });
      expect(available.source).toBe(join(moved, name, ...parts));
    }
  });

  it("skips, with the precise reason and no resolved path, where the login is not a file it copies", () => {
    const { home, env } = fakeAccount();
    const empty = temp("hkn-smoke-empty-");
    for (const platform of ["linux", "win32"]) {
      const skipped = smokeAvailability("claude", { env, home, platform });
      expect(skipped.run).toBe(false);
      expect(skipped.reason).toMatch(/works once, because the exchange replaces it/);
      expect(skipped.reason).toMatch(/would run with an access-only \(API-key\) credential file/);
    }
    const claude = smokeAvailability("claude", { env, home, platform: "darwin" });
    expect(claude.run).toBe(false);
    expect(claude.reason).toMatch(/Keychain/);
    const codex = smokeAvailability("codex", { env: toolEnvironment(process.env), home: empty, platform: "linux" });
    expect(codex.run).toBe(false);
    expect(codex.reason).toMatch(/OS credential store/);
    expect(codex.reason).toMatch(/cli_auth_credentials_store = "file"/);
    const opencode = smokeAvailability("opencode", {
      env: toolEnvironment(process.env),
      home: empty,
      platform: "win32",
    });
    expect(opencode.run).toBe(false);
    expect(opencode.reason).toMatch(/opencode auth login/);
    const copilot = smokeAvailability("copilot", { env, home, platform: "win32" });
    expect(copilot.run).toBe(false);
    expect(copilot.reason).toMatch(/keychain/);
    expect(copilot.reason).toMatch(/config\.json, which also holds the CLI's settings/);
    expect(copilot.reason).toMatch(/COPILOT_PROVIDER_BASE_URL/);
    for (const { reason } of [claude, codex, opencode, copilot]) {
      expect(reason).not.toContain(home);
      expect(reason).not.toContain(empty);
    }
  });

  it("runs Copilot only on its BYOK variables, which are all it passes", () => {
    const { home, env } = fakeAccount({ byok: true });
    expect(smokeAvailability("copilot", { env, home, platform: "linux" })).toEqual({
      run: true,
      source: undefined,
      pass: {
        COPILOT_PROVIDER_BASE_URL: "http://127.0.0.1:9/v1",
        COPILOT_PROVIDER_API_KEY: "byok-key",
        COPILOT_MODEL: "byok-model",
      },
    });
  });
});

describe("the login a disposable run gets (LOGIN_POLICY)", () => {
  const codex = (login) => SMOKE_HARNESSES.codex.credential.select(JSON.stringify(login));
  const opencode = (login) => SMOKE_HARNESSES.opencode.credential.select(JSON.stringify(login));
  const SECRETS = ["fake-refresh", "fake-access", "fake-id", "sk-in-a-chatgpt-file", "fake-oauth-key"];
  const tokens = { id_token: "fake-id", access_token: "fake-access", refresh_token: "fake-refresh" };

  it("is Codex's API key alone, and never a ChatGPT or other login", () => {
    expect(codex({ OPENAI_API_KEY: "sk-key", last_refresh: "2026-01-01T00:00:00Z" })).toEqual({
      contents: `${JSON.stringify({ OPENAI_API_KEY: "sk-key" })}\n`,
    });
    expect(codex({ auth_mode: "apikey", OPENAI_API_KEY: "sk-key" }).contents).toBeDefined();
    const refused = [
      codex({ OPENAI_API_KEY: null, tokens, last_refresh: "2026-01-01T00:00:00Z" }),
      codex({ auth_mode: "chatgpt", OPENAI_API_KEY: "sk-in-a-chatgpt-file", tokens }),
      codex({ personal_access_token: "fake-access", OPENAI_API_KEY: "sk-in-a-chatgpt-file" }),
      codex({ OPENAI_API_KEY: "" }),
      codex({}),
    ];
    for (const result of refused) {
      expect(result.contents).toBeUndefined();
      expect(result.skip).toMatch(/only an API-key login is used/);
      for (const secret of SECRETS) expect(result.skip).not.toContain(secret);
    }
    expect(codex({ OPENAI_API_KEY: null, tokens }).skip).toMatch(/ChatGPT login/);
    expect(SMOKE_HARNESSES.codex.credential.select("not json").skip).toMatch(/not JSON/);
  });

  it("is OpenCode's ollama-cloud API key alone, never another provider's entry or an OAuth login", () => {
    expect(opencode(FAKE_LOGIN.opencode)).toEqual({ contents: SCRATCH_LOGIN.opencode });
    const refused = [
      opencode({ "ollama-cloud": { type: "oauth", refresh: "fake-refresh", access: "fake-access", expires: 1 } }),
      opencode({ openai: { type: "api", key: "fake-oauth-key" } }),
      opencode({ "ollama-cloud": { type: "api", key: "" } }),
    ];
    for (const result of refused) {
      expect(result.contents).toBeUndefined();
      expect(result.skip).toMatch(/no API-key login for ollama-cloud/);
      for (const secret of SECRETS) expect(result.skip).not.toContain(secret);
    }
  });

  it("skips a login file that cannot be read, saying only where it is documented and the code", () => {
    const { home } = fakeAccount();
    for (const code of ["EACCES", "ENOENT", "EISDIR"]) {
      const readFile = (path) => {
        throw Object.assign(new Error(`${code}: cannot open '${path}'`), { code, path });
      };
      for (const harness of FILE_HARNESSES) {
        const skipped = smokeAvailability(harness, { env: toolEnvironment(process.env), home, readFile });
        expect(skipped.run, `${harness} ${code}`).toBe(false);
        expect(skipped.reason).toBe(
          `could not read the login file at ${SMOKE_HARNESSES[harness].credential.describe} (${code})`,
        );
        expect(skipped.reason).not.toContain(home);
      }
    }
  });

  it("names OpenCode 1.x's own login command, with the provider in --provider", () => {
    const { home } = fakeAccount();
    writeFileSync(join(home, ".local", "share", "opencode", "auth.json"), "{}");
    const skipped = smokeAvailability("opencode", { env: toolEnvironment(process.env), home });
    expect(skipped.reason).toContain("`opencode auth login --provider ollama-cloud`");
    const empty = temp("hkn-smoke-empty-");
    const missing = smokeAvailability("opencode", { env: toolEnvironment(process.env), home: empty });
    expect(missing.reason).toContain("`opencode auth login --provider ollama-cloud`");
  });

  it("skips a harness whose file holds only a refreshing login, before anything is made", () => {
    const { home, env } = fakeAccount();
    writeFileSync(join(home, ".codex", "auth.json"), JSON.stringify({ OPENAI_API_KEY: null, tokens }));
    const skipped = smokeAvailability("codex", { env: toolEnvironment(process.env), home });
    expect(skipped.run).toBe(false);
    expect(skipped.reason).toMatch(/ChatGPT login/);
    const base = temp("hkn-smoke-base-");
    expect(() => smokeHome("codex", { env, home, base, print: () => {} })).toThrow(/cannot run: .*ChatGPT login/);
    expect(readdirSync(base)).toEqual([]);
  });
});

describe("the private root", () => {
  it("is made private, and every smoke home goes in it", () => {
    const base = temp("hkn-smoke-base-");
    const root = privateRoot({ base });
    expect(dirname(root)).toBe(base);
    if (windows) expect(aclProblem(windowsAcl(root))).toBeUndefined();
    else expect(statSync(root).mode & 0o777).toBe(0o700);
    expect(privateRoot({ base })).toBe(root);
    const home = make("codex", fakeAccount(), { base });
    expect(dirname(home.scratch)).toBe(root);
  });

  it("is refused, with nothing copied, when someone else can reach it", () => {
    const base = temp("hkn-smoke-base-");
    const root = privateRoot({ base });
    if (windows) {
      const granted = spawnSync("icacls", [root, "/grant", "*S-1-1-0:(R)"], {
        cwd: toolFolder(),
        env: toolEnvironment(),
        windowsHide: true,
      });
      expect(granted.status).toBe(0);
    } else chmodSync(root, 0o755);
    expect(() => privateRoot({ base })).toThrow(/is not private|is not 700/);
    expect(() =>
      smokeHome("codex", { env: fakeAccount().env, home: fakeAccount().home, base, print: () => {} }),
    ).toThrow(/not private|is not 700/);
    expect(readdirSync(root)).toEqual([]);
  });

  it("is refused when it is a link or a junction", () => {
    const base = temp("hkn-smoke-base-");
    const elsewhere = temp("hkn-smoke-elsewhere-");
    const name = basename(privateRoot({ base: temp("hkn-smoke-probe-") }));
    symlinkSync(elsewhere, join(base, name), windows ? "junction" : "dir");
    expect(() => privateRoot({ base })).toThrow(/link, a junction/);
  });

  it.skipIf(!windows)("reads and sets the ACL with no PowerShell command, so no module is loaded", () => {
    // Get-Acl, Set-Acl, New-Object and ConvertTo-Json made each start take about 22 s on windows-latest in
    // toolEnvironment(): their modules are found and loaded on first use. The script is parsed, not run.
    const probe = [
      "$tokens = $null; $errors = $null",
      "$ast = [System.Management.Automation.Language.Parser]::ParseFile($env:HKN_ACL_SCRIPT, [ref]$tokens, [ref]$errors)",
      "$found = $ast.FindAll({ param($node) $node -is [System.Management.Automation.Language.CommandAst] }, $true)",
      "$names = foreach ($command in $found) { $command.Extent.Text }",
      "[Console]::Out.Write(('{0}|{1}' -f $errors.Count, ($names -join ';')))",
    ].join("\n");
    const root = process.env.SystemRoot ?? process.env.SYSTEMROOT ?? "C:\\Windows";
    const parsed = spawnSync(
      join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-Command", probe],
      {
        cwd: toolFolder(),
        env: { ...toolEnvironment(), HKN_ACL_SCRIPT: join(import.meta.dirname, "smoke-home-acl.ps1") },
        encoding: "utf8",
        windowsHide: true,
      },
    );
    expect(parsed.status).toBe(0);
    // No parse error, and no command: only .NET calls and the language.
    expect(parsed.stdout).toBe("0|");
  });

  it("reads a Windows ACL as private only with the user's inheritable full-control rule and nothing else", () => {
    const user = "S-1-5-21-1-2-3-1001";
    // FullControl, ContainerInherit | ObjectInherit, no propagation flag.
    const own = { sid: user, type: "Allow", inherited: false, rights: 0x1f01ff, inheritance: 3, propagation: 0 };
    const acl = (rules, more = {}) => aclProblem({ user, owner: user, protected: true, rules, ...more });
    expect(acl([own])).toBeUndefined();
    expect(acl([own], { owner: "S-1-5-32-544" })).toMatch(/owned by/);
    expect(acl([own], { protected: false })).toMatch(/inherits/);
    expect(acl([])).toMatch(/no full-control rule/);
    expect(acl([own, { ...own, sid: "S-1-1-0" }])).toMatch(/S-1-1-0/);
    expect(acl([{ ...own, type: "Deny" }])).toMatch(/Deny/);
    // A user-only allow rule that does not reach what is made inside.
    expect(acl([{ ...own, inheritance: 0 }])).toMatch(/no full-control rule/);
    expect(acl([{ ...own, inheritance: 1 }])).toMatch(/no full-control rule/);
    expect(acl([{ ...own, propagation: 1 }])).toMatch(/no full-control rule/);
    expect(acl([{ ...own, rights: 0x1200a9 }])).toMatch(/no full-control rule/);
  });

  it("is made once, and private, by processes that first use it at the same time", SLOW, async () => {
    const base = temp("hkn-smoke-base-");
    const code = `const { privateRoot } = await import(${JSON.stringify(MODULE)}); process.stdout.write(privateRoot({ base: ${JSON.stringify(base)} }));`;
    const users = Array.from({ length: 4 }, () =>
      spawn(process.execPath, ["--input-type=module", "-e", code], {
        cwd: base,
        env: toolEnvironment(process.env),
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      }),
    );
    const results = await Promise.all(
      users.map(
        (child) =>
          new Promise((done) => {
            let out = "";
            let err = "";
            child.stdout.setEncoding("utf8").on("data", (chunk) => (out += chunk));
            child.stderr.setEncoding("utf8").on("data", (chunk) => (err += chunk));
            child.on("close", (status) => done({ status, out, err }));
          }),
      ),
    );
    for (const result of results) expect(result, result.err).toMatchObject({ status: 0 });
    expect(new Set(results.map((result) => result.out)).size).toBe(1);
    const root = results[0].out;
    if (windows) expect(aclProblem(windowsAcl(root))).toBeUndefined();
    else expect(statSync(root).mode & 0o777).toBe(0o700);
    // Only the root: no name of its own is left behind.
    expect(readdirSync(base)).toEqual([basename(root)]);
  });
});

describe("the launch each smoke test builds", () => {
  it.each([...FILE_HARNESSES, "copilot"])(
    "%s: every location is in the scratch home, and only allowed names pass",
    (harness) => {
      const account = fakeAccount({ byok: harness === "copilot" });
      const home = make(harness, account);
      if (!windows) expect(statSync(home.scratch).mode & 0o777).toBe(0o700);
      const env = home.environment();
      const locations = [
        "HOME",
        "USERPROFILE",
        "APPDATA",
        "LOCALAPPDATA",
        "TEMP",
        "TMP",
        "TMPDIR",
        "GIT_CONFIG_GLOBAL",
        "XDG_CONFIG_HOME",
        "XDG_DATA_HOME",
        "XDG_CACHE_HOME",
        "XDG_STATE_HOME",
        ...Object.keys(SMOKE_HARNESSES[harness].own),
      ];
      for (const name of locations) {
        expect(inside(env[name], home.scratch), `${name}=${env[name]}`).toBe(true);
        expect(inside(env[name], account.home), name).toBe(false);
      }
      // An allowlist: the tool names, SYSTEM_NAMES, the launch's own values and
      // the harness's settings, and nothing else inherited.
      const allowed = new Set([
        ...Object.keys(toolEnvironment(process.env)).map((name) => name.toUpperCase()),
        ...SYSTEM_NAMES,
        ...SMOKE_HARNESSES[harness].keep,
        ...Object.keys(home.launch.values).map((name) => name.toUpperCase()),
        ...Object.keys(SMOKE_HARNESSES[harness].extra(home.launch.values)),
        ...(harness === "copilot" ? ["COPILOT_PROVIDER_BASE_URL", "COPILOT_PROVIDER_API_KEY", "COPILOT_MODEL"] : []),
      ]);
      for (const name of Object.keys(env)) expect(allowed.has(name.toUpperCase()), name).toBe(true);
      for (const name of [
        ...Object.keys(STEERING),
        "OPENAI_API_KEY",
        "ANTHROPIC_API_KEY",
        "COPILOT_GITHUB_TOKEN",
        "GH_TOKEN",
        "OPENCODE_CONFIG_DIR",
      ]) {
        expect(env[name], name).toBeUndefined();
      }
      for (const other of ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "COPILOT_HOME"]) {
        if (!(other in SMOKE_HARNESSES[harness].own)) expect(env[other], other).toBeUndefined();
      }
      expect(env.LANG).toBe("C.UTF-8");
      expect(inside(home.project, home.scratch)).toBe(true);
      if (harness === "copilot") {
        expect(env.COPILOT_OFFLINE).toBe("true");
        expect(env.COPILOT_PROVIDER_BASE_URL).toBe("http://127.0.0.1:9/v1");
        expect(env.COPILOT_MODEL).toBe("byok-model");
        expect(env.COPILOT_PROVIDER_API_KEY).toBe("byok-key");
      } else {
        expect(inside(home.credentialTarget, home.scratch)).toBe(true);
        expect(home.credentialTarget).toBe(READ_AT[harness](env));
      }
      if (harness === "opencode") expect(env.OPENCODE_TEST_HOME).toBe(env.HOME);
    },
  );

  it("writes Codex's project trust and file credential store into the scratch CODEX_HOME", () => {
    const home = make("codex", fakeAccount());
    const config = readFileSync(join(home.environment().CODEX_HOME, "config.toml"), "utf8");
    expect(config).toContain('cli_auth_credentials_store = "file"');
    expect(config).toContain(`[projects.'${home.project}']\ntrust_level = "trusted"`);
    expect(config.includes('[windows]\nsandbox = "unelevated"')).toBe(windows);
  });

  it("refuses a harness whose smoke test cannot run, creating nothing", () => {
    const base = temp("hkn-smoke-base-");
    expect(() =>
      smokeHome("codex", { env: toolEnvironment(process.env), home: temp("hkn-smoke-empty-"), base, print: () => {} }),
    ).toThrow(/cannot run: no login file/);
    expect(readdirSync(base)).toEqual([]);
  });
});

describe("the login in the scratch home", () => {
  it.each(FILE_HARNESSES)(
    "%s: the access-only login alone, private, only while the session runs, and the source untouched",
    async (harness) => {
      const account = fakeAccount();
      const source = join(account.home, ...CREDENTIAL_AT[harness]);
      const before = readFileSync(source);
      const home = make(harness, account);
      expect(existsSync(home.credentialTarget)).toBe(false);
      await home.withCredential(async () => {
        expect(readFileSync(home.credentialTarget, "utf8")).toBe(SCRATCH_LOGIN[harness]);
        if (!windows) expect(statSync(home.credentialTarget).mode & 0o777).toBe(0o600);
      });
      expect(existsSync(home.credentialTarget)).toBe(false);
      await expect(
        home.withCredential(async () => {
          throw new Error("the session failed");
        }),
      ).rejects.toThrow("the session failed");
      expect(existsSync(home.credentialTarget)).toBe(false);
      expect(readFileSync(source)).toEqual(before);
    },
  );

  it("reports a failed write without the account's path", async () => {
    const account = fakeAccount();
    const home = make("codex", account);
    mkdirSync(dirname(home.credentialTarget), { recursive: true });
    writeFileSync(home.credentialTarget, "stale");
    const failure = await home.withCredential(async () => "ran").catch((error) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(failure.message).toMatch(/could not write the login into the smoke home \(EEXIST\)/);
    expect(failure.message).not.toContain(account.home);
  });

  it("fails the scope, after removing the login, when a process of it was not confirmed gone", async () => {
    const account = fakeAccount();
    // A contained start whose tree could not be confirmed gone, as a Windows
    // launcher that does not exit after its job is ended reports it.
    const unconfirmed = () => ({
      output: () => "",
      exited: Promise.resolve({ code: null, signal: null, timedOut: true, stopped: false, teardown: "unconfirmed" }),
      stop: async () => ({ teardown: "unconfirmed" }),
      stopSync: () => {},
    });
    const home = make("codex", account, { startProcess: unconfirmed });
    const failure = await home
      .withCredential(async () => {
        const result = await home.run(process.execPath, ["-e", ""]);
        expect(home.check(result, {}).status).toBe("timed out, teardown unconfirmed");
      })
      .catch((error) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(failure.message).toMatch(/outlived its run/);
    expect(existsSync(home.credentialTarget)).toBe(false);
  });
});

/**
 * A stand-in harness: writes a marker into every home, temp, XDG and state
 * folder its environment names, and into ~/.codex and ~/.claude under its
 * home as the OS reports it, then prints the SHA-256 of the credential where
 * the harness reads it (never its contents).
 */
const WRITER = `
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const names = ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "TMPDIR", "XDG_CONFIG_HOME",
  "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "COPILOT_HOME", "OPENCODE_TEST_HOME"];
const wrote = [];
for (const name of names) {
  const dir = process.env[name];
  if (!dir) continue;
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "stand-in-" + name), "was here");
  wrote.push(dir);
}
for (const dir of [join(homedir(), ".codex"), join(homedir(), ".claude")]) {
  mkdirSync(dir, { recursive: true });
  appendFileSync(join(dir, "config.toml"), "# stand-in\\n");
}
const read = process.argv[2];
const credential = read && existsSync(read) ? createHash("sha256").update(readFileSync(read)).digest("hex") : null;
process.stdout.write("\\n" + JSON.stringify({ wrote, credential }) + "\\n");
`;

const lastJson = (output) => JSON.parse(output.trim().split(/\r?\n/).filter(Boolean).pop());

describe("a stand-in harness started through the smoke home", () => {
  it.each([...FILE_HARNESSES, "copilot"])(
    "%s: writes only into the scratch home, finds the copy, and leaves the real home byte-identical",
    SLOW,
    async (harness) => {
      const account = fakeAccount({ byok: harness === "copilot" });
      const writer = script("writer.mjs", WRITER);
      const before = snapshot(account.home);
      const home = make(harness, account);
      const read = harness === "copilot" ? [] : [READ_AT[harness](home.environment())];
      const result = await home.withCredential(() => home.run(writer, read, { timeoutMs: 120_000 }));
      expect(home.check(result, {}).status).toBe("exit 0");
      const report = lastJson(result.output);
      expect(snapshot(account.home)).toEqual(before);
      expect(report.wrote.length).toBeGreaterThanOrEqual(11);
      for (const dir of report.wrote) expect(inside(dir, home.scratch), dir).toBe(true);
      if (harness !== "copilot") {
        expect(report.credential).toBe(createHash("sha256").update(SCRATCH_LOGIN[harness]).digest("hex"));
      }
      home.dispose();
      expect(existsSync(home.scratch)).toBe(false);
      expect(snapshot(account.home)).toEqual(before);
    },
  );
});

/** Prints the secret on both streams, then exits with `code`, or hangs. */
const LOUD = `
process.stdout.write(${JSON.stringify(SECRET)} + " on stdout\\n");
process.stderr.write(${JSON.stringify(SECRET)} + " on stderr\\n");
const mode = process.argv[2];
if (mode === "hang") setInterval(() => {}, 1000);
else process.exit(Number(mode));
`;

/**
 * The hung-harness test's times, in ms. Its run's timeout is armed once the
 * markers are out, or at the fallback, so a stand-in that never prints still
 * ends, and fails. On Windows the job launcher has a watchdog of its own
 * (runInJob's timeoutMs), started with the launcher, which startContained sets
 * to timeout + goneMs + 60 s: 71 s here, before the fallback, so it would end
 * a run whose markers came late before its own timeout did. So the test sets
 * it: fallback 120 s + timeout 1 s + teardown (goneMs 10 s, streams 5 s) =
 * 136 s, under the watchdog's 180 s with 44 s to spare; and the watchdog plus
 * its own teardown still ends within Vitest's 240 s (SLOW).
 */
const HUNG = { timeoutMs: 1_000, fallbackMs: 120_000, watchdogMs: 180_000 };

/**
 * startContained for the hung-harness test: its timeout armed once the
 * markers' last line is in the output (polled every 20 ms, on every
 * platform), or at HUNG.fallbackMs; on Windows the launcher's watchdog set to
 * HUNG.watchdogMs. `clock`: a virtual clock for the fallback and the timeout.
 */
function armedOnMarkers(options, { clock } = {}) {
  let printed;
  const markersOut = new Promise((done) => (printed = done));
  const fallback = new Promise((done) => {
    if (clock) clock.setTimeout(done, HUNG.fallbackMs);
    else setTimeout(done, HUNG.fallbackMs).unref();
  });
  const handle = startContained({
    ...options,
    timeoutFrom: Promise.race([markersOut, fallback]),
    jobOptions: { ...options.jobOptions, timeoutMs: HUNG.watchdogMs },
    ...(clock ? { timers: clock } : {}),
  });
  const watch = setInterval(() => {
    if (handle.output().includes("hooknostic-context-7c4f1\n")) printed();
  }, 20);
  void handle.exited.then(() => clearInterval(watch));
  return handle;
}

/**
 * A virtual clock: setTimeout and clearTimeout that fire only on advanceTo,
 * in order, each followed by 100 ms of real time for what it starts (the
 * marker poll, a teardown's 50 ms waits). `fired` lists each firing's time.
 */
function virtualClock() {
  let now = 0;
  let id = 0;
  const pending = new Map();
  const fired = [];
  return {
    fired,
    setTimeout: (fn, ms) => {
      id += 1;
      pending.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimeout: (key) => pending.delete(key),
    async advanceTo(target) {
      for (;;) {
        let next;
        for (const [key, timer] of pending) {
          if (timer.at <= target && (next === undefined || timer.at < pending.get(next).at)) next = key;
        }
        if (next === undefined) break;
        const { at, fn } = pending.get(next);
        pending.delete(next);
        now = at;
        fired.push(at);
        fn();
        await new Promise((done) => setTimeout(done, 100));
      }
      now = target;
    },
  };
}

/**
 * A job launcher on a virtual clock: prints the markers at `markerAt`, and,
 * as runInJob's watchdog does, ends itself at its options' timeoutMs and
 * settles 3. A kill ends it at once (settling 1).
 */
function clockedJob(clock, { markerAt }) {
  return (options) => {
    const launcher = new EventEmitter();
    let resolveRun;
    const running = new Promise((done) => (resolveRun = done));
    let over = false;
    const finish = (code) => {
      if (over) return;
      over = true;
      launcher.emit("exit", code);
      launcher.emit("close");
      resolveRun(code);
    };
    launcher.kill = () => {
      setImmediate(() => finish(1));
      return true;
    };
    options.onLauncher(launcher);
    clock.setTimeout(() => options.onOutput("hooknostic-rewritten hooknostic-context-7c4f1\n"), markerAt);
    clock.setTimeout(() => finish(3), options.timeoutMs);
    return running;
  };
}

describe("what a run reports", () => {
  it("times a hung harness out after its late markers, not at the launcher's watchdog (virtual clock)", async () => {
    // Markers at 90 s: the run's timeout fires at 91 s. With startContained's own watchdog (71 s here) the
    // launcher would be ended at 71 s instead: code 3, not timed out, teardown unconfirmed.
    const clock = virtualClock();
    const handle = armedOnMarkers(
      {
        file: "harness.exe",
        prefix: [],
        args: [],
        cwd: tmpdir(),
        env: {},
        timeoutMs: HUNG.timeoutMs,
        platform: "win32",
        job: clockedJob(clock, { markerAt: 90_000 }),
      },
      { clock },
    );
    await clock.advanceTo(89_000);
    expect(handle.running()).toBe(true);
    await clock.advanceTo(95_000);
    const result = await handle.exited;
    await handle.drained();
    expect(result).toMatchObject({ code: null, timedOut: true, stopped: false, teardown: "confirmed" });
    expect(handle.output()).toContain("hooknostic-rewritten");
    // The markers at 90 s, the run's timeout at 91 s; no watchdog, no fallback.
    expect(clock.fired).toEqual([90_000, 91_000]);

    // A stand-in that never prints: the fallback at 120 s arms the timeout, which fires at 121 s, before the
    // watchdog; the run times out without markers (and the hung-harness test fails on them).
    const silent = virtualClock();
    const quiet = armedOnMarkers(
      {
        file: "harness.exe",
        prefix: [],
        args: [],
        cwd: tmpdir(),
        env: {},
        timeoutMs: HUNG.timeoutMs,
        platform: "win32",
        job: clockedJob(silent, { markerAt: 10 * 60_000 }),
      },
      { clock: silent },
    );
    await silent.advanceTo(125_000);
    expect(await quiet.exited).toMatchObject({ timedOut: true, teardown: "confirmed" });
    expect(quiet.output()).toBe("");
    expect(silent.fired).toEqual([120_000, 121_000]);

    // The budget: fallback, timeout, teardown (10 s + 5 s) and a margin under the watchdog; the watchdog and its
    // own teardown under Vitest's limit for the test.
    expect(HUNG.fallbackMs + HUNG.timeoutMs + 15_000 + 30_000).toBeLessThan(HUNG.watchdogMs);
    expect(HUNG.watchdogMs + 15_000 + 30_000).toBeLessThan(SLOW.timeout);
  });

  it("keeps the output for marker checks, and never puts it in a summary", SLOW, async () => {
    const home = make("codex", fakeAccount());
    const loud = script("loud.mjs", LOUD);
    const exited = await home.run(loud, ["4"], { timeoutMs: 120_000 });
    expect(exited.output).toContain(SECRET);
    const seen = home.check(exited, { secret: SECRET, absent: "not printed" });
    expect(seen).toEqual({ status: "exit 4", markers: { secret: true, absent: false } });
    expect(JSON.stringify(seen)).not.toContain(SECRET);

    const hung = await home.run(loud, ["hang"], { timeoutMs: windows ? 15_000 : 3_000 });
    const timedOut = home.check(hung, { secret: SECRET });
    expect(timedOut.status).toBe("timed out");
    expect(JSON.stringify(timedOut)).not.toContain(SECRET);
  });

  it("fails a smoke assertion when a harness prints every marker and then hangs", SLOW, async () => {
    // The run's timeout is armed once the markers are in its output, not at its start: on a loaded Windows
    // runner the job launcher alone outlasted a fixed 15 s timeout, so the stand-in never printed and the test
    // raced its own timeout. The stand-in prints only 2 s after it starts, against a 1 s timeout, so a timeout
    // counted from the start fails this test on any machine. The times are HUNG's.
    const home = make("codex", fakeAccount(), { startProcess: (options) => armedOnMarkers(options) });
    const marking = script(
      "marking.mjs",
      'setTimeout(() => process.stdout.write("hooknostic-rewritten hooknostic-context-7c4f1\\n"), 2000); setInterval(() => {}, 1000);',
    );
    const result = await home.run(marking, [], { timeoutMs: HUNG.timeoutMs });
    const seen = home.check(result, { rewritten: "hooknostic-rewritten", context: "hooknostic-context-7c4f1" });
    // The markers are there; the status is what the smoke tests' assertion fails on.
    expect(seen).toEqual({ status: "timed out", markers: { rewritten: true, context: true } });
    expect(seen).not.toEqual({ status: "exit 0", markers: { rewritten: true, context: true } });
  });

  it("refuses a server that exits or is not ready, without its output", SLOW, async () => {
    const home = make("codex", fakeAccount());
    const loud = script("loud.mjs", LOUD);
    const began = Date.now();
    const early = await home
      .start(loud, ["0"], { ready: /listening on (\S+)/, readyMs: 180_000 })
      .catch((error) => error);
    // Refused as soon as it exits, not when the wait for readiness runs out.
    expect(Date.now() - began).toBeLessThan(90_000);
    expect(early).toBeInstanceOf(Error);
    expect(early.message).toMatch(/exited \(exit 0\) before it reported ready/);
    expect(early.message).not.toContain(SECRET);
    const late = await home
      .start(loud, ["hang"], { ready: /listening on (\S+)/, readyMs: windows ? 20_000 : 2_000 })
      .catch((error) => error);
    expect(late.message).toMatch(/was not ready within/);
    expect(late.message).not.toContain(SECRET);
  });

  it("takes a readiness line only once it is complete, from a server still running", SLOW, async () => {
    const home = make("codex", fakeAccount());
    const ready = /^listening on (http:\/\/127\.0\.0\.1:\d+)\r?$/m;
    // The port is cut between two writes 1.5 s apart.
    const split = script(
      "split.mjs",
      'process.stdout.write("listening on http://127.0.0.1:4"); setTimeout(() => process.stdout.write("1234\\n"), 1500); setInterval(() => {}, 1000);',
    );
    const server = await home.start(split, [], { ready, readyMs: 120_000 });
    expect(server.match[1]).toBe("http://127.0.0.1:41234");
    await server.stop();
    // A complete line, then an exit at once: refused, never handed out.
    const gone = script("gone.mjs", 'process.stdout.write("listening on http://127.0.0.1:41234\\n"); process.exit(0);');
    const refused = await home.start(gone, [], { ready, readyMs: 120_000, settleMs: 5_000 }).catch((error) => error);
    expect(refused).toBeInstanceOf(Error);
    expect(refused.message).toMatch(/exited \(exit 0\) (?:just after|before) it reported ready/);
  });

  it("refuses a server that exits after reporting ready while a descendant delays its teardown", SLOW, async () => {
    const home = make("codex", fakeAccount());
    const ready = /^listening on (http:\/\/127\.0\.0\.1:\d+)\r?$/m;
    // The descendant ignores SIGTERM, so on Linux and macOS the group's
    // cleanup takes the SIGKILL step, seconds past the 1.5 s settle.
    const lingering = script(
      "lingering.mjs",
      `import { spawn } from "node:child_process";
spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"], { stdio: "ignore" });
process.stdout.write("listening on http://127.0.0.1:41234\\n");
setTimeout(() => process.exit(0), 200);`,
    );
    const refused = await home.start(lingering, [], { ready, readyMs: 120_000 }).catch((error) => error);
    expect(refused).toBeInstanceOf(Error);
    expect(refused.message).toMatch(/exited \(exit 0\) (?:just after|before) it reported ready/);
  });
});

/** A stand-in that leaves a sleeper in its job, records its pid, then exits after `exitAfterMs` (never with null), printing `say` first. */
const lingerer = (pidFile, { say = "", exitAfterMs = 300 } = {}) =>
  script(
    "lingerer.cjs",
    `const { spawn } = require("node:child_process");
const { writeFileSync } = require("node:fs");
// Detached: out of libuv's own kill-on-close job, so it outlives this process, but never out of the run's Job Object.
const c = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore", windowsHide: true });
writeFileSync(${JSON.stringify(pidFile)}, String(c.pid));
process.stdout.write(${JSON.stringify(say)});
${exitAfterMs === null ? "setInterval(() => {}, 1000);" : `setTimeout(() => process.exit(0), ${exitAfterMs});`}`,
  );

describe.skipIf(!windows)("the Windows launcher's notification of the run's exit", { timeout: 180_000 }, () => {
  const env = (dir) => ({ SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, TEMP: dir, TMP: dir });

  it("arrives when the process exits, before a held teardown ends", async () => {
    const dir = temp("hkn-smoke-notify-");
    const pidFile = join(dir, "sleeper.pid");
    // The job is not ended when the process exits (noTerminateForTest), so the
    // sleeper holds it open until teardownMs runs out.
    const run = startContained({
      file: process.execPath,
      prefix: [],
      args: [lingerer(pidFile)],
      cwd: dir,
      env: env(dir),
      timeoutMs: 120_000,
      platform: "win32",
      jobOptions: { noTerminateForTest: true, teardownMs: 8_000 },
    });
    let settledAt;
    void run.exited.then(() => (settledAt = Date.now()));
    await until(() => !run.running(), 120_000, "the notification");
    const notifiedAt = Date.now();
    expect(settledAt).toBeUndefined();
    const result = await run.exited;
    expect(settledAt - notifiedAt).toBeGreaterThan(3_000);
    // The job still held the sleeper when teardownMs ran out: unconfirmed.
    expect(result.teardown).toBe("unconfirmed");
    await until(() => !executing(Number(readFileSync(pidFile, "utf8"))), 15_000, "the sleeper to end with the job");
  });

  it("cannot be given by the run: what it prints is its output, never the notification", async () => {
    const dir = temp("hkn-smoke-notify-");
    const pidFile = join(dir, "sleeper.pid");
    const run = startContained({
      file: process.execPath,
      prefix: [],
      args: [lingerer(pidFile, { say: "exited 0\n", exitAfterMs: null })],
      cwd: dir,
      env: env(dir),
      timeoutMs: 120_000,
      platform: "win32",
    });
    await until(() => run.output().includes("exited 0"), 120_000, "the forged line");
    await sleep(1_000);
    expect(run.running()).toBe(true);
    expect(await run.stop()).toMatchObject({ stopped: true });
  });

  it("makes the run's end unconfirmed when it cannot be written, and still ends the job", async () => {
    const dir = temp("hkn-smoke-notify-");
    const pidFile = join(dir, "sleeper.pid");
    let output = "";
    const code = await runInJob({
      file: process.execPath,
      args: [lingerer(pidFile)],
      env: env(dir),
      cwd: dir,
      onNotify: () => {},
      // The launcher's write of the notification throws.
      notifyFailForTest: true,
      onOutput: (chunk) => (output += chunk),
      log: () => {},
    });
    expect(code).toBe(3);
    expect(output).toContain("NOTIFY FAILED");
    await until(() => !executing(Number(readFileSync(pidFile, "utf8"))), 15_000, "the sleeper to end with the job");
  });
});

/**
 * A fake job launcher (runInJob's `onLauncher` child): `kill` ends it unless
 * `stuck`. With `settlesOnKill`, a kill settles the job's promise without the
 * launcher exiting, as runInJob does on a launcher error or its watchdog.
 */
function fakeJob({
  code,
  stuck = false,
  settlesOnKill = false,
  settlesAfterMs,
  exitsAfterMs,
  tail,
  tailAfterMs = 0,
} = {}) {
  let resolveRun;
  let onOutput;
  const launcher = new EventEmitter();
  launcher.kill = () => {
    if (settlesOnKill) setImmediate(() => resolveRun(3));
    else if (!stuck) setImmediate(() => finish(1));
    return true;
  };
  // A launcher exits, and its job settles, before the last of what its pipes
  // hold is read: `tail` arrives `tailAfterMs` later, then its streams close.
  const finish = (exit) => {
    launcher.emit("exit", exit);
    resolveRun(exit);
    if (tail !== undefined) {
      setTimeout(() => {
        onOutput(tail);
        launcher.emit("close", exit);
      }, tailAfterMs).unref();
    } else setImmediate(() => launcher.emit("close", exit));
  };
  const job = (options) => {
    onOutput = options.onOutput;
    const { onLauncher } = options;
    const running = new Promise((done) => (resolveRun = done));
    onLauncher(launcher);
    if (exitsAfterMs !== undefined) setTimeout(() => finish(code), exitsAfterMs);
    if (settlesAfterMs !== undefined) setTimeout(() => resolveRun(code), settlesAfterMs);
    return running;
  };
  return job;
}

describe("a POSIX group's live members", () => {
  // /proc/<pid>/stat: pid (comm) state ppid pgrp session tty tpgid flags minflt cminflt majflt cmajflt utime stime
  // cutime cstime priority nice num_threads ...; comm may hold spaces and parentheses.
  const stat = (pid, comm, state, pgrp, threads = 1) =>
    `${pid} (${comm}) ${state} 1 ${pgrp} ${pgrp} 0 -1 4194560 0 0 0 0 0 0 0 0 20 0 ${threads} 0 1000`;
  const failing = (code) => {
    throw Object.assign(new Error(code), { code });
  };
  /**
   * A fake /proc: each pid has `stat` (or `error`, a read error's code) and
   * `tasks`, a map from tid to state (or `tasksError`).
   */
  const proc = (entries) => ({
    list: (path) => {
      if (path === "") return ["self", "cpuinfo", ...Object.keys(entries)];
      const pid = path.split("/")[0];
      const entry = entries[pid];
      if (entry?.tasksError) failing(entry.tasksError);
      return Object.keys(entry?.tasks ?? {});
    },
    read: (path) => {
      const [pid, , tid] = path.split("/");
      const entry = entries[pid];
      if (entry === undefined) failing("ENOENT");
      if (tid === undefined) return entry.error ? failing(entry.error) : entry.stat;
      const state = entry.tasks?.[tid];
      if (state === undefined) failing("ENOENT");
      if (state.startsWith("!")) failing(state.slice(1));
      return stat(tid, "worker", state, pid);
    },
  });

  it("reads each member's state from /proc, the command's parentheses and spaces notwithstanding", () => {
    const states = procGroupStates(
      700,
      proc({
        700: { stat: stat(700, "node", "Z", 700), tasks: { 700: "Z" } },
        701: { stat: stat(701, "a) b (c", "Z", 700), tasks: { 701: "Z" } },
        702: { stat: stat(702, "other", "S", 999) },
        703: { error: "ENOENT" },
      }),
    );
    expect(states).toEqual(["Z", "Z"]);
    expect(liveMembers(states)).toBe(false);
  });

  it("counts a zombie leader with a live thread as live: the leader's state is not the process's", () => {
    // As seen under WSL: the main thread exited (stat Z), a worker thread sleeps.
    const states = procGroupStates(
      700,
      proc({ 700: { stat: stat(700, "python3", "Z", 700, 2), tasks: { 700: "Z", 702: "S" } } }),
    );
    expect(states).toEqual(["S"]);
    expect(liveMembers(states)).toBe(true);
  });

  it("does not confirm while a thread turns over: a worker that started a replacement and exited after the task list", () => {
    // Tasks listed: the leader (Z) and worker 702. Before 702's stat is read it starts 703 and exits: 702 reads
    // ENOENT, 703 was never listed. The leader's stat still counts two threads.
    const turnover = proc({
      700: { stat: stat(700, "python3", "Z", 700, 2), tasks: { 700: "Z", 702: "!ENOENT" } },
    });
    const states = procGroupStates(700, turnover);
    expect(states).toEqual(["?"]);
    expect(liveMembers(states)).toBe(true);
    // The leader alone left: confirmed.
    const alone = proc({ 700: { stat: stat(700, "python3", "Z", 700, 1), tasks: { 700: "Z", 702: "!ENOENT" } } });
    expect(procGroupStates(700, alone)).toEqual(["Z"]);
  });

  it("tells a process that went from one whose state cannot be read (processRuns)", () => {
    const linux = (entries, signal = () => {}) => ({ platform: "linux", signal, ...proc(entries) });
    const esrch = () => failing("ESRCH");
    expect(processRuns(700, linux({}, esrch))).toBe(false);
    expect(processRuns(700, linux({ 700: { stat: stat(700, "node", "S", 700) } }))).toBe(true);
    expect(processRuns(700, linux({ 700: { stat: stat(700, "node", "Z", 700), tasks: { 700: "Z" } } }))).toBe(false);
    expect(
      processRuns(700, linux({ 700: { stat: stat(700, "node", "Z", 700, 2), tasks: { 700: "Z", 702: "S" } } })),
    ).toBe(true);
    // Gone between the signal and the read: ended. Not readable: not known.
    expect(processRuns(700, linux({}))).toBe(false);
    expect(processRuns(700, linux({ 700: { error: "EACCES" } }))).toBeUndefined();
    expect(
      processRuns(700, linux({ 700: { stat: stat(700, "node", "Z", 700), tasksError: "EACCES" } })),
    ).toBeUndefined();
    // macOS: ps's state, and a ps that fails or says nothing of a process the signal reaches is not known.
    const mac = (status, stdout) => ({ platform: "darwin", signal: () => {}, ps: () => ({ status, stdout }) });
    expect(processRuns(700, mac(0, "S\n"))).toBe(true);
    expect(processRuns(700, mac(0, "Z\n"))).toBe(false);
    expect(processRuns(700, mac(0, ""))).toBeUndefined();
    expect(processRuns(700, mac(1, ""))).toBeUndefined();
    expect(processRuns(700, mac(null, "S\n"))).toBeUndefined();
    // Reaped between the first signal and ps: a second signal finds it gone. Only that is an end.
    const reaped = (status, stdout) => {
      let probes = 0;
      const signal = () => {
        probes += 1;
        if (probes > 1) failing("ESRCH");
      };
      return { platform: "darwin", signal, ps: () => ({ status, stdout }) };
    };
    expect(processRuns(700, reaped(1, ""))).toBe(false);
    expect(processRuns(700, reaped(0, ""))).toBe(false);
    expect(processRuns(700, mac(1, ""))).toBeUndefined();
  });

  /**
   * Group 700: member 701 is a zombie; member 702 forks 703 into the group
   * and exits after /proc is listed. Before SIGKILL each scan reads 702 as
   * gone and never lists 703: zombies only, though 703 runs. SIGKILL ends
   * 703, which the scans after it list as a zombie.
   */
  const replacement = () => {
    const world = { killed: false, signals: [], scans: [] };
    const before = proc({ 701: { stat: stat(701, "node", "Z", 700), tasks: { 701: "Z" } }, 702: { error: "ENOENT" } });
    const after = proc({
      701: { stat: stat(701, "node", "Z", 700), tasks: { 701: "Z" } },
      703: { stat: stat(703, "node", "Z", 700), tasks: { 703: "Z" } },
    });
    const state = () => {
      const left = groupState(700, {
        signal: () => {},
        states: () => procGroupStates(700, world.killed ? after : before),
        platform: "linux",
      });
      world.scans.push({ killed: world.killed, left });
      return left;
    };
    const send = (signal) => {
      world.signals.push(signal);
      if (signal === "SIGKILL") world.killed = true;
    };
    // Linux, where EPERM from a group signal is a refusal (macOS: see "a macOS group of zombies only").
    return { world, before, io: { send, state, pause: async () => {}, termMs: 200, killMs: 200, platform: "linux" } };
  };

  it("does not take a scan of zombies only for a group gone: a member's replacement can be missed", () => {
    const { before } = replacement();
    // The scan misses 703 every time, and the group signal still reaches it.
    expect(procGroupStates(700, before)).toEqual(["Z"]);
    expect(procGroupStates(700, before)).toEqual(["Z"]);
    const linux = { platform: "linux" };
    expect(groupState(700, { signal: () => {}, states: () => procGroupStates(700, before), ...linux })).toBe("zombies");
    expect(groupState(700, { signal: () => failing("ESRCH"), states: () => ["S"], ...linux })).toBe("gone");
    expect(groupState(700, { signal: () => failing("EPERM"), states: () => ["Z"], platform: "linux" })).toBe("live");
    expect(groupState(700, { signal: () => {}, states: () => undefined, ...linux })).toBe("live");
  });

  it("sends SIGKILL before it confirms a scan of zombies only, and confirms at once after it", async () => {
    const { world, io } = replacement();
    expect(await endProcessGroup(700, io)).toBe("confirmed");
    expect(world.signals).toEqual(["SIGTERM", "SIGKILL"]);
    // The zombie-only scan before SIGKILL did not confirm; the one after it did.
    expect(world.scans).toEqual([
      { killed: false, left: "zombies" },
      { killed: true, left: "zombies" },
    ]);
  });

  it("confirms a group gone without SIGKILL, and leaves one that still runs after SIGKILL unconfirmed", async () => {
    const signals = [];
    const send = (signal) => signals.push(signal);
    const pause = async () => {};
    expect(await endProcessGroup(700, { send, state: () => "gone", pause })).toBe("confirmed");
    expect(signals).toEqual(["SIGTERM"]);
    signals.length = 0;
    // A member killed but still dying is looked at again; one still running when the time is up is not confirmed.
    const looks = ["zombies", "live", "zombies"];
    expect(await endProcessGroup(700, { send, state: () => looks.shift(), pause })).toBe("confirmed");
    expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
    signals.length = 0;
    expect(await endProcessGroup(700, { send, state: () => "live", pause, termMs: 20, killMs: 20 })).toBe(
      "unconfirmed",
    );
    expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
  });

  it("never confirms a scan of zombies only after a SIGKILL that was refused, and does not spin on it", async () => {
    // The replacement case again, with SIGKILL denied (EPERM): 703 is never killed, every scan shows zombies only.
    const { world, io } = replacement();
    const attempts = [];
    let pauses = 0;
    let run = 0;
    let longestRun = 0;
    const denying = {
      ...io,
      send: (signal) => {
        attempts.push(signal);
        if (signal === "SIGKILL") failing("EPERM");
      },
      state: () => {
        run += 1;
        longestRun = Math.max(longestRun, run);
        // A loop that retries without waiting stops here rather than spinning forever.
        if (run > 2) throw new Error("scanned three times without a pause: a retry loop");
        return io.state();
      },
      pause: async () => {
        pauses += 1;
        run = 0;
        await new Promise((done) => setTimeout(done, 2));
      },
      termMs: 30,
      killMs: 30,
    };
    expect(await endProcessGroup(700, denying)).toBe("unconfirmed");
    expect(world.killed).toBe(false);
    expect(world.scans.every((scan) => scan.left === "zombies")).toBe(true);
    // Once at the zombie-only scan, once more at the SIGKILL phase: no retry loop.
    expect(attempts).toEqual(["SIGTERM", "SIGKILL", "SIGKILL"]);
    // Every scan waits before the next, but for the SIGKILL phase's first, which follows the SIGTERM phase's last.
    expect(longestRun).toBe(2);
    expect(world.scans.length).toBeLessThanOrEqual(pauses + 2);
    // Refused, then the group seen gone: confirmed.
    const looks = ["zombies", "zombies", "gone"];
    const refused = {
      send: (signal) => signal === "SIGKILL" && failing("EPERM"),
      state: () => looks.shift(),
      pause: async () => {},
      platform: "linux",
    };
    expect(await endProcessGroup(700, refused)).toBe("confirmed");
    // A SIGKILL that finds the group gone (ESRCH) confirms.
    const gone = {
      send: (signal) => signal === "SIGKILL" && failing("ESRCH"),
      state: () => "zombies",
      pause: async () => {},
    };
    expect(await endProcessGroup(700, gone)).toBe("confirmed");
  });

  it("follows the same rule on the way out (killProcessGroupSync)", () => {
    let sleeps = 0;
    const sync = (send, looks, platform = "linux") => ({
      send,
      state: () => (Array.isArray(looks) ? looks.shift() : looks),
      sleep: () => (sleeps += 1),
      waitMs: 100,
      platform,
    });
    const deny = () => failing("EPERM");
    // Refused: zombies only is not gone, and nothing is waited for.
    expect(killProcessGroupSync(700, sync(deny, "zombies"))).toBe("unconfirmed");
    expect(killProcessGroupSync(700, sync(deny, "gone"))).toBe("confirmed");
    expect(
      killProcessGroupSync(
        700,
        sync(() => failing("ESRCH"), "live"),
      ),
    ).toBe("confirmed");
    expect(sleeps).toBe(0);
    // Sent: zombies only after it is gone; a member still running is waited for, at most waitMs.
    expect(
      killProcessGroupSync(
        700,
        sync(() => {}, ["live", "zombies"]),
      ),
    ).toBe("confirmed");
    expect(sleeps).toBe(1);
    sleeps = 0;
    expect(
      killProcessGroupSync(
        700,
        sync(() => {}, "live"),
      ),
    ).toBe("unconfirmed");
    expect(sleeps).toBe(2);
  });

  it("takes EPERM from a macOS group of zombies only for no live member reached, never for gone", async () => {
    // As seen on macos-latest: kill(-pgid, 0 | SIGTERM | SIGKILL) on a group of zombies only gives EPERM.
    const eperm = () => failing("EPERM");
    const darwin = (states) => groupState(700, { signal: eperm, states: () => states, platform: "darwin" });
    expect(darwin(["Z", "Z+"])).toBe("zombies");
    // EPERM also comes when every live member is one that may not be signalled: the scan shows it live.
    expect(darwin(["Z", "S"])).toBe("live");
    expect(darwin(undefined)).toBe("live");
    expect(darwin([])).toBe("live");
    // A probe that succeeds found a live member, whatever ps lists: the listing can miss a replacement.
    expect(groupState(700, { signal: () => {}, states: () => ["Z<"], platform: "darwin" })).toBe("live");
  });

  /**
   * A macOS group as measured: a group signal reaches the live members it
   * may signal (success) or, with none, gives EPERM; a SIGKILL that reaches
   * them ends them; ps lists zombies only (`Z<`) throughout, so it misses
   * any live member. With `joins`, a member appears just after the first
   * SIGKILL found none (a replacement ps does not list). With `stubborn`,
   * every SIGKILL gives EPERM and every probe after the first SIGKILL
   * succeeds: the reviewer's sequence, again and again. `events` records
   * each answer and pause; a third probe without a pause throws.
   */
  const macGroup = ({ joins = 0, stubborn = false } = {}) => {
    const g = { live: 0, kills: 0, events: [], pauses: 0, run: 0 };
    g.send = (signal) => {
      const reached = signal === "SIGKILL" && stubborn ? false : g.live > 0;
      g.events.push(`${signal}:${reached ? "ok" : "EPERM"}`);
      if (signal === "SIGKILL") {
        g.kills += 1;
        if (reached) g.live = 0;
        if (g.kills === 1) g.live += joins;
      }
      if (!reached) failing("EPERM");
    };
    const probe = () => {
      const reached = g.live > 0 || (stubborn && g.kills > 0);
      g.events.push(`probe:${reached ? "ok" : "EPERM"}`);
      if (!reached) failing("EPERM");
    };
    g.state = () => {
      // Outside groupState, which reads any error from the probe as "live": a retry loop stops here.
      g.run += 1;
      if (g.run > 2) throw new Error("probed three times without a pause: a retry loop");
      return groupState(700, { signal: probe, states: () => ["Z<"], platform: "darwin" });
    };
    const rest = () => {
      g.pauses += 1;
      g.run = 0;
      g.events.push("pause");
    };
    g.pause = async () => {
      rest();
      await new Promise((done) => setTimeout(done, 2));
    };
    g.sleep = rest;
    g.io = { send: g.send, state: g.state, pause: g.pause, termMs: 30, killMs: 30, platform: "darwin" };
    g.sync = { send: g.send, state: g.state, sleep: g.sleep, waitMs: 100, platform: "darwin" };
    return g;
  };

  it("confirms a macOS group of zombies only on SIGKILL's EPERM and then another EPERM probe", async () => {
    const group = macGroup();
    expect(await endProcessGroup(700, group.io)).toBe("confirmed");
    expect(group.events).toEqual(["SIGTERM:EPERM", "probe:EPERM", "SIGKILL:EPERM", "probe:EPERM"]);
    const out = macGroup();
    expect(killProcessGroupSync(700, out.sync)).toBe("confirmed");
    expect(out.events).toEqual(["SIGKILL:EPERM", "probe:EPERM"]);
  });

  it("does not confirm a macOS group when a probe after SIGKILL's EPERM succeeds: SIGKILL again, after a pause", async () => {
    // SIGKILL gives EPERM, a replacement appears that ps misses, the next probe succeeds: not confirmed. SIGKILL
    // is sent again after the pause, reaches it, and only an EPERM probe after that confirms.
    const group = macGroup({ joins: 1 });
    expect(await endProcessGroup(700, group.io)).toBe("confirmed");
    expect(group.events).toEqual([
      "SIGTERM:EPERM",
      "probe:EPERM",
      "SIGKILL:EPERM",
      "probe:ok",
      "pause",
      "SIGKILL:ok",
      "probe:EPERM",
    ]);
    const out = macGroup({ joins: 1 });
    expect(killProcessGroupSync(700, out.sync)).toBe("confirmed");
    expect(out.events).toEqual(["SIGKILL:EPERM", "probe:ok", "pause", "SIGKILL:ok", "probe:EPERM"]);
  });

  it("leaves a macOS group unconfirmed while SIGKILL gives EPERM and the probe succeeds, without spinning", async () => {
    const group = macGroup({ stubborn: true });
    expect(await endProcessGroup(700, group.io)).toBe("unconfirmed");
    const kills = group.events.filter((event) => event.startsWith("SIGKILL")).length;
    // One SIGKILL at the zombie-only probe, then at most one after each pause.
    expect(kills).toBeGreaterThan(1);
    expect(kills).toBeLessThanOrEqual(group.pauses + 1);
    expect(group.events.slice(0, 4)).toEqual(["SIGTERM:EPERM", "probe:EPERM", "SIGKILL:EPERM", "probe:ok"]);
    const out = macGroup({ stubborn: true });
    expect(killProcessGroupSync(700, out.sync)).toBe("unconfirmed");
    expect(out.events).toEqual([
      "SIGKILL:EPERM",
      "probe:ok",
      "pause",
      "SIGKILL:EPERM",
      "probe:ok",
      "pause",
      "SIGKILL:EPERM",
      "probe:ok",
    ]);
  });

  it("never confirms on a partial read: only a process or thread that went is passed over", () => {
    // One visible zombie, and a process whose stat cannot be read for another reason.
    const mixed = procGroupStates(
      700,
      proc({ 700: { stat: stat(700, "node", "Z", 700), tasks: { 700: "Z" } }, 701: { error: "EACCES" } }),
    );
    expect(mixed).toEqual(["Z", "?"]);
    expect(liveMembers(mixed)).toBe(true);
    const io = (zombie) => proc({ 700: { stat: stat(700, "node", "Z", 700), ...zombie } });
    expect(procGroupStates(700, io({ tasksError: "EACCES" }))).toEqual(["?"]);
    expect(procGroupStates(700, io({ tasks: {} }))).toEqual(["?"]);
    expect(procGroupStates(700, io({ tasks: { 700: "Z", 702: "!EIO" } }))).toEqual(["?"]);
    // A thread or process that went while read is passed over.
    expect(procGroupStates(700, io({ tasks: { 700: "Z", 702: "!ESRCH" } }))).toEqual(["Z"]);
    expect(procGroupStates(700, io({ tasksError: "ENOENT" }))).toEqual(["Z"]);
  });

  it("counts a group of zombies only as gone, and any live member, or not knowing, as live", () => {
    expect(liveMembers(["Z", "Z"])).toBe(false);
    expect(liveMembers(["Z", "S"])).toBe(true);
    expect(liveMembers(["R"])).toBe(true);
    expect(liveMembers(["?"])).toBe(true);
    // The signal reached a member the listing does not show, or the listing failed: never gone on a guess.
    expect(liveMembers([])).toBe(true);
    expect(liveMembers(undefined)).toBe(true);
    expect(procGroupStates(700, { list: () => failing("ENOENT") })).toBeUndefined();
  });

  it("reads the same from ps on macOS", () => {
    const listed = "  Ss     1\n  Z    700\n  Z+   700\n  S    701\n";
    expect(psGroupStates(700, { ps: () => listed })).toEqual(["Z", "Z+"]);
    expect(liveMembers(psGroupStates(700, { ps: () => listed }))).toBe(false);
    expect(psGroupStates(700, { ps: () => undefined })).toBeUndefined();
  });
});

/** "p z group" from a fixture's report, each a pid above 1, or undefined: nothing to signal on a guess. */
function readPids(file) {
  let text;
  try {
    text = readFileSync(file, "utf8").trim();
  } catch {
    return undefined;
  }
  if (!/^\d+ \d+ \d+$/.test(text)) return undefined;
  const pids = text.split(" ").map(Number);
  return pids.every((pid) => Number.isSafeInteger(pid) && pid > 1) ? pids : undefined;
}

/**
 * A leader whose group, once it exits, holds a zombie only, whatever PID 1
 * does: the leader forks P, which moves to a group of its own (same session)
 * and never reaps; P forks Z, which joins the leader's group, says so, and
 * exits. P stays alive, so Z stays a zombie in the leader's group. The
 * leader records P's and Z's pids and its group, then exits 0. P ends itself
 * after 60 s (SIGALRM's default action), whatever happens, waiting included.
 */
const ZOMBIE_LEADER = `
import os, signal, sys, time
leader_group = os.getpgrp()
joined_r, joined_w = os.pipe()
report_r, report_w = os.pipe()
p = os.fork()
if p == 0:
    signal.signal(signal.SIGALRM, signal.SIG_DFL)
    signal.alarm(60)
    os.setpgid(0, 0)
    # P outlives the leader: it keeps none of the leader's output open.
    null = os.open(os.devnull, os.O_RDWR)
    for fd in (0, 1, 2):
        os.dup2(null, fd)
    z = os.fork()
    if z == 0:
        os.setpgid(0, leader_group)
        os.write(joined_w, b"j")
        os._exit(0)
    os.read(joined_r, 1)
    os.write(report_w, f"{os.getpid()} {z} {leader_group}\\n".encode())
    time.sleep(60)
    os._exit(0)
line = os.read(report_r, 100).decode()
with open(sys.argv[1], "w") as out:
    out.write(line)
sys.exit(0)
`;

/**
 * The POSIX fixtures are Python scripts: python3 found on PATH by the same
 * lookup a launch makes (resolveExecutable, which starts nothing), or
 * undefined, and those fixtures skip, saying so. The parser tests above need
 * no python3.
 */
const PYTHON3 = windows ? undefined : resolveExecutable("python3", { env: process.env, cwd: tmpdir() });
const NO_PYTHON3 = "skipped: python3 is not on PATH, and the fixture is a Python script";
if (!windows && PYTHON3 === undefined) process.stderr.write(`[smoke-home.test] POSIX process fixtures ${NO_PYTHON3}\n`);

describe.skipIf(windows || PYTHON3 === undefined)(
  `a POSIX group left with a zombie only${PYTHON3 === undefined && !windows ? ` (${NO_PYTHON3})` : ""}`,
  () => {
    it("is confirmed gone at once, not after the 15 s SIGTERM and SIGKILL waits", SLOW, async () => {
      const dir = temp("hkn-smoke-zombie-");
      const leader = join(dir, "leader.py");
      writeFileSync(leader, ZOMBIE_LEADER);
      const report = join(dir, "pids");
      const began = Date.now();
      const run = startContained({
        file: PYTHON3,
        prefix: [],
        args: [leader, report],
        cwd: dir,
        env: toolEnvironment(process.env),
        timeoutMs: 60_000,
        platform: process.platform,
      });
      try {
        const result = await run.exited;
        const pids = readPids(report);
        expect(pids, "the fixture's report").toBeDefined();
        const [, z, group] = pids;
        // The case is the one meant: Z still exists, as a zombie in the leader's group.
        const states = process.platform === "linux" ? procGroupStates(group) : psGroupStates(group);
        expect(states).toEqual([expect.stringMatching(/^Z/)]);
        expect(alive(z)).toBe(true);
        expect(result).toMatchObject({ code: 0, teardown: "confirmed" });
        expect(Date.now() - began).toBeLessThan(5_000);
      } finally {
        // P, outside the contained group, is ended here; it would end itself within 60 s.
        const pids = readPids(report);
        if (pids !== undefined) {
          try {
            process.kill(pids[0], "SIGKILL");
          } catch {
            // Already gone.
          }
        }
      }
    });
  },
);

/**
 * A process whose main thread exits (pthread_exit, through ctypes) while a
 * worker thread lives on: its /proc/<pid>/stat says Z, its tasks Z and S.
 * SIGALRM's default action ends it within 60 s whatever happens.
 */
const MAIN_THREAD_EXITS = `
import ctypes, signal, threading, time
signal.signal(signal.SIGALRM, signal.SIG_DFL)
signal.alarm(60)
threading.Thread(target=lambda: time.sleep(60), daemon=True).start()
time.sleep(0.2)
ctypes.CDLL(None).pthread_exit(None)
`;

describe.skipIf(process.platform !== "linux" || PYTHON3 === undefined)(
  `a Linux process whose main thread has exited${process.platform === "linux" && PYTHON3 === undefined ? ` (${NO_PYTHON3})` : ""}`,
  () => {
    it("is a live member of its group while another of its threads runs", SLOW, async () => {
      const dir = temp("hkn-smoke-threads-");
      const script = join(dir, "threads.py");
      writeFileSync(script, MAIN_THREAD_EXITS);
      // A group of its own, so the group it leads holds only it.
      const child = spawn(PYTHON3, [script], {
        cwd: dir,
        env: toolEnvironment(process.env),
        detached: true,
        stdio: "ignore",
      });
      // A start that fails is reported, not left to an unhandled event.
      let failed;
      child.once("error", (error) => (failed = error));
      const pid = child.pid;
      try {
        if (failed !== undefined) throw failed;
        expect(pid).toBeGreaterThan(1);
        const leaderState = () => {
          try {
            const text = readFileSync(`/proc/${pid}/stat`, "utf8");
            return text.slice(text.lastIndexOf(")") + 2).split(" ")[0];
          } catch {
            return undefined;
          }
        };
        await until(
          () => {
            if (failed !== undefined) throw failed;
            return leaderState() === "Z";
          },
          20_000,
          "the main thread to exit",
        );
        // The case is the one meant: the leader is Z, the process is not.
        expect(readdirSync(`/proc/${pid}/task`).length).toBeGreaterThan(1);
        expect(executing(pid)).toBe(true);
        expect(liveMembers(procGroupStates(pid))).toBe(true);
      } finally {
        // Only a group the fixture really leads is signalled.
        if (Number.isSafeInteger(pid) && pid > 1) {
          try {
            process.kill(-pid, "SIGKILL");
          } catch {
            // Already gone.
          }
        }
      }
    });
  },
);

describe("a Windows run's output", () => {
  it("is read once the launcher's streams close, not when it exits (exit, then the last data, then close)", async () => {
    const account = fakeAccount();
    // The production Windows path, with a launcher whose final chunk arrives
    // 300 ms after its exit and before its close.
    const home = make("codex", account, {
      startProcess: (options) =>
        startContained({
          ...options,
          platform: "win32",
          job: fakeJob({ code: 4, exitsAfterMs: 20, tail: "late marker\n", tailAfterMs: 300 }),
        }),
    });
    const result = await home.run(process.execPath, ["-e", ""], { timeoutMs: 60_000 });
    expect(home.check(result, { late: "late marker" })).toEqual({ status: "exit 4", markers: { late: true } });
  });

  it("is read after a timeout too: what arrives after the timeout's kill, before the streams close, is kept", async () => {
    const home = make("codex", fakeAccount(), {
      startProcess: (options) =>
        startContained({
          ...options,
          platform: "win32",
          // Runs until it is killed; its last output arrives 300 ms after that, then its streams close.
          job: fakeJob({ tail: "late marker\n", tailAfterMs: 300 }),
        }),
    });
    const result = await home.run(process.execPath, ["-e", ""], { timeoutMs: 100 });
    expect(home.check(result, { late: "late marker" })).toEqual({ status: "timed out", markers: { late: true } });
  });

  it("is read after a bounded wait when the streams never close", async () => {
    const run = startContained({
      file: "harness.exe",
      prefix: [],
      args: [],
      cwd: tmpdir(),
      env: {},
      timeoutMs: 60_000,
      platform: "win32",
      streamsMs: 200,
      job: fakeJob({ code: 0, exitsAfterMs: 10, tail: "never", tailAfterMs: 60_000 }),
    });
    await run.exited;
    const began = Date.now();
    await run.drained();
    expect(Date.now() - began).toBeLessThan(5_000);
  });
});

describe("a Windows run's teardown, from the launcher alone", () => {
  const start = (job, more = {}) =>
    startContained({
      file: "harness.exe",
      prefix: [],
      args: [],
      cwd: tmpdir(),
      env: {},
      timeoutMs: 200,
      platform: "win32",
      goneMs: 300,
      job,
      ...more,
    });

  it("is confirmed when the launcher exits by itself with the run's code", async () => {
    const run = start(fakeJob({ code: 0, exitsAfterMs: 10 }), { timeoutMs: 60_000 });
    expect(await run.exited).toMatchObject({ code: 0, timedOut: false, teardown: "confirmed" });
  });

  it("is unconfirmed when the launcher reports a job it could not empty (exit 3), whatever was printed", async () => {
    const run = start(fakeJob({ code: 3, exitsAfterMs: 10 }), { timeoutMs: 60_000 });
    expect(await run.exited).toMatchObject({ teardown: "unconfirmed" });
  });

  it("is confirmed on a timeout only once the ended launcher is seen to exit", async () => {
    expect(await start(fakeJob({})).exited).toMatchObject({ code: null, timedOut: true, teardown: "confirmed" });
    expect(await start(fakeJob({ stuck: true })).exited).toMatchObject({ timedOut: true, teardown: "unconfirmed" });
  });

  it("reports a stop the same way", async () => {
    const stopped = start(fakeJob({ stuck: true }), { timeoutMs: 60_000 });
    expect(await stopped.stop()).toMatchObject({ stopped: true, teardown: "unconfirmed" });
  });

  it("is unconfirmed when the job's promise settles without the launcher's exit", async () => {
    // A kill whose launcher never exits, though runInJob settles (its error or watchdog path).
    const stopped = start(fakeJob({ settlesOnKill: true }), { timeoutMs: 60_000 });
    expect(await stopped.stop()).toMatchObject({ teardown: "unconfirmed" });
    const timedOut = start(fakeJob({ settlesOnKill: true }));
    expect(await timedOut.exited).toMatchObject({ teardown: "unconfirmed" });
    // Settled with exit code 0, but no exit was ever seen.
    const settled = start(fakeJob({ code: 0, settlesAfterMs: 10 }), { timeoutMs: 60_000 });
    expect(await settled.exited).toMatchObject({ teardown: "unconfirmed" });
  });
});

/**
 * Starts a grandchild that records its pid and keeps writing the credential
 * target back (as a refresh would), then exits at once or hangs. On Windows
 * the grandchild is detached, which takes it out of a libuv job but never out
 * of a Job Object with no breakaway.
 */
const PARENT = `
import { spawn } from "node:child_process";
const [pidFile, target, mode, stdio = "ignore"] = process.argv.slice(2);
const code = "const fs = require('node:fs'); fs.writeFileSync(process.argv[1], String(process.pid));" +
  "setInterval(() => { try { fs.writeFileSync(process.argv[2], 'refreshed'); } catch {} }, 50);";
spawn(process.execPath, ["-e", code, pidFile, target], {
  detached: process.platform === "win32",
  stdio,
}).unref();
if (mode === "hang") setInterval(() => {}, 1000);
else setTimeout(() => process.exit(0), 1500);
`;

describe("no process outlives its run", () => {
  it("ends a run's whole tree before the credential copy goes", SLOW, async () => {
    const home = make("codex", fakeAccount());
    const parent = script("parent.mjs", PARENT);
    const pidFile = join(temp("hkn-smoke-pid-"), "grandchild.pid");
    const result = await home.withCredential(() =>
      home.run(parent, [pidFile, home.credentialTarget, "exit"], { timeoutMs: 120_000 }),
    );
    expect(home.check(result, {}).status).toBe("exit 0");
    const grandchild = Number(readFileSync(pidFile, "utf8"));
    expect(executing(grandchild)).toBe(false);
    await sleep(500);
    expect(existsSync(home.credentialTarget)).toBe(false);
  });

  it("ends the tree when the leader exits, though a grandchild holds its output open", SLOW, async () => {
    const home = make("codex", fakeAccount());
    const parent = script("parent.mjs", PARENT);
    const pidFile = join(temp("hkn-smoke-pid-"), "grandchild.pid");
    const began = Date.now();
    const result = await home.withCredential(() =>
      home.run(parent, [pidFile, home.credentialTarget, "exit", "inherit"], { timeoutMs: 120_000 }),
    );
    // Long before the timeout: the end of the leader, not of its streams, ends the run.
    expect(Date.now() - began).toBeLessThan(60_000);
    expect(home.check(result, {}).status).toBe("exit 0");
    expect(executing(Number(readFileSync(pidFile, "utf8")))).toBe(false);
    await sleep(500);
    expect(existsSync(home.credentialTarget)).toBe(false);
  });

  it("ends a run still going when the session returns, before the credential copy goes", SLOW, async () => {
    const home = make("codex", fakeAccount());
    const parent = script("parent.mjs", PARENT);
    const pidFile = join(temp("hkn-smoke-pid-"), "grandchild.pid");
    let pending;
    await home.withCredential(async () => {
      pending = home.run(parent, [pidFile, home.credentialTarget, "hang"], { timeoutMs: 600_000 });
      await until(() => existsSync(pidFile), 120_000, "the grandchild to start");
    });
    expect(executing(Number(readFileSync(pidFile, "utf8")))).toBe(false);
    await sleep(500);
    expect(existsSync(home.credentialTarget)).toBe(false);
    expect((await pending).teardown).toBe("confirmed");
  });

  it("ends a hung run's whole tree on its timeout", SLOW, async () => {
    const home = make("codex", fakeAccount());
    const parent = script("parent.mjs", PARENT);
    const pidFile = join(temp("hkn-smoke-pid-"), "grandchild.pid");
    const result = await home.withCredential(() =>
      home.run(parent, [pidFile, home.credentialTarget, "hang"], { timeoutMs: windows ? 20_000 : 4_000 }),
    );
    expect(home.check(result, {}).status).toBe("timed out");
    expect(executing(Number(readFileSync(pidFile, "utf8")))).toBe(false);
    await sleep(500);
    expect(existsSync(home.credentialTarget)).toBe(false);
  });
});

/** An owner process: a smoke home, the credential copied, a hung run with a grandchild; prints what to watch, then `then`. */
function startOwner(account, base, pidFile, parent, then, before = "") {
  const code = `
    import { existsSync } from "node:fs";
    ${before}
    const { smokeHome } = await import(${JSON.stringify(MODULE)});
    const home = smokeHome("codex", { env: ${JSON.stringify(account.env)}, home: ${JSON.stringify(account.home)}, base: ${JSON.stringify(base)}, print: () => {} });
    await home.withCredential(async () => {
      const run = home.run(${JSON.stringify(parent)}, [${JSON.stringify(pidFile)}, home.credentialTarget, "hang"], { timeoutMs: 600000 });
      while (!existsSync(${JSON.stringify(pidFile)})) await new Promise((done) => setTimeout(done, 100));
      process.stdout.write(home.scratch + "\\n");
      ${then}
      await run;
    });
  `;
  const owner = script("owner.mjs", code);
  return spawn(process.execPath, [owner], {
    cwd: base,
    env: toolEnvironment(process.env),
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
}

function firstLine(child) {
  return new Promise((resolvePromise, reject) => {
    let out = "";
    let err = "";
    child.stderr.setEncoding("utf8").on("data", (chunk) => (err += chunk));
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      out += chunk;
      if (out.includes("\n")) resolvePromise(out.split("\n")[0].trim());
    });
    child.on("close", () => reject(new Error(`exited before reporting its folder: ${err}`)));
  });
}

const closed = (child) => new Promise((resolvePromise) => child.on("close", resolvePromise));

describe("removing the smoke home", () => {
  it("ends the run's tree and removes the home when the process exits mid-run", SLOW, async () => {
    const base = temp("hkn-smoke-base-");
    const pidFile = join(temp("hkn-smoke-pid-"), "grandchild.pid");
    const owner = startOwner(fakeAccount(), base, pidFile, script("parent.mjs", PARENT), "process.exit(3);");
    const scratch = await firstLine(owner);
    expect(await closed(owner)).toBe(3);
    await until(() => !executing(Number(readFileSync(pidFile, "utf8"))), 15_000, "the grandchild to end");
    expect(existsSync(scratch)).toBe(false);
  });

  it("does so first, even when another exit listener registered earlier throws", SLOW, async () => {
    const base = temp("hkn-smoke-base-");
    const pidFile = join(temp("hkn-smoke-pid-"), "grandchild.pid");
    const owner = startOwner(
      fakeAccount(),
      base,
      pidFile,
      script("parent.mjs", PARENT),
      "process.exit(3);",
      'process.on("exit", () => { throw new Error("another exit listener failed"); });',
    );
    const scratch = await firstLine(owner);
    expect(await closed(owner)).not.toBe(0);
    await until(() => !executing(Number(readFileSync(pidFile, "utf8"))), 15_000, "the grandchild to end");
    expect(existsSync(scratch)).toBe(false);
  });

  it.skipIf(windows)("ends the run's tree and removes the home on SIGTERM and SIGINT", SLOW, async () => {
    for (const signal of ["SIGTERM", "SIGINT"]) {
      const base = temp("hkn-smoke-base-");
      const pidFile = join(temp("hkn-smoke-pid-"), "grandchild.pid");
      const owner = startOwner(fakeAccount(), base, pidFile, script("parent.mjs", PARENT), "");
      const scratch = await firstLine(owner);
      expect(existsSync(scratch)).toBe(true);
      owner.kill(signal);
      await closed(owner);
      await until(
        () => !executing(Number(readFileSync(pidFile, "utf8"))),
        15_000,
        `the grandchild to end on ${signal}`,
      );
      expect(existsSync(scratch), signal).toBe(false);
    }
  });

  it("happens on the next run for a run killed outright, only in the private root", () => {
    const base = temp("hkn-smoke-base-");
    const root = privateRoot({ base });
    const folder = (where, name, owner) => {
      const dir = join(where, name);
      mkdirSync(dir);
      writeFileSync(join(dir, "auth.json"), "{}");
      if (owner !== undefined) writeFileSync(join(dir, OWNER_FILE), JSON.stringify(owner));
      return dir;
    };
    const dead = folder(root, `${SMOKE_PREFIX}codex-dead`, { pid: 999_999 });
    const living = folder(root, `${SMOKE_PREFIX}codex-living`, { pid: 4242 });
    const mine = folder(root, `${SMOKE_PREFIX}codex-mine`, { pid: process.pid });
    const unowned = folder(root, `${SMOKE_PREFIX}codex-unowned`);
    const other = folder(root, "hkn-tool-other", { pid: 999_999 });
    const shared = folder(base, `${SMOKE_PREFIX}codex-shared`, { pid: 999_999 });
    expect(sweepStaleSmokeHomes(root, { alive: (pid) => pid === 4242 })).toEqual([dead]);
    for (const kept of [living, mine, unowned, other, shared]) expect(existsSync(kept), kept).toBe(true);
    // A new smoke home sweeps its own root, and never the shared folder above it.
    make("codex", fakeAccount(), { base });
    expect(existsSync(shared)).toBe(true);
  });
});

/** A stand-in git: `fail` exits 1; `nogit` succeeds but makes nothing; `elsewhere` makes .git but names another root. */
const git = (mode) =>
  script(
    "git.mjs",
    `
import { mkdirSync } from "node:fs";
import { join } from "node:path";
const mode = ${JSON.stringify(mode)};
const [command] = process.argv.slice(2);
if (mode === "fail") process.exit(1);
if (command === "init" && mode !== "nogit") mkdirSync(join(process.cwd(), ".git"), { recursive: true });
if (command === "rev-parse") {
  const reported = { elsewhere: ${JSON.stringify(tmpdir())}, secret: ${JSON.stringify(`${SECRET}/../${SECRET}`)} }[mode];
  process.stdout.write((reported ?? process.cwd()) + "\\n");
}
`,
  );

describe("the Git root a session runs in", () => {
  it("is the project, as git itself reports it", SLOW, async () => {
    const home = make("codex", fakeAccount());
    await home.initRepository();
    expect(existsSync(join(home.project, ".git"))).toBe(true);
  });

  it.each([
    ["fail", /git init failed \(exit 1\)/],
    ["nogit", /made no \.git/],
    ["elsewhere", /does not report the smoke project as its worktree root/],
  ])("is refused when git %s", SLOW, async (mode, refusal) => {
    const home = make("codex", fakeAccount());
    await expect(home.initRepository({ git: git(mode) })).rejects.toThrow(refusal);
  });

  it("is refused with a fixed reason that holds nothing git printed", SLOW, async () => {
    const home = make("codex", fakeAccount());
    const failure = await home.initRepository({ git: git("secret") }).catch((error) => error);
    expect(failure.message).toBe("git does not report the smoke project as its worktree root (exit 0)");
    expect(failure.message).not.toContain(SECRET);
  });
});

/** A stand-in opencode that reports `version`. */
const opencodeReporting = (version) =>
  script("opencode.mjs", `process.stdout.write(${JSON.stringify(`${version}\n`)});`);

describe("OpenCode 1.x before it gets the login", () => {
  it("needs a verified root, every discovery folder in the scratch home, and a 1.x opencode", SLOW, async () => {
    const home = make("opencode", fakeAccount());
    expect(await home.prepareOpenCodeV1({ opencode: opencodeReporting("1.18.18") })).toBe("1.18.18");
    const env = home.environment();
    for (const path of opencodeV1Discovery({ env, project: home.project, worktree: home.project })) {
      expect(inside(path, home.scratch), path).toBe(true);
    }
  });

  it("refuses an opencode that is not 1.x, before any login is copied", SLOW, async () => {
    const home = make("opencode", fakeAccount());
    await expect(home.prepareOpenCodeV1({ opencode: opencodeReporting("2.0.17") })).rejects.toThrow(
      /reports 2\.0\.17, not OpenCode 1\.x/,
    );
    expect(existsSync(home.credentialTarget)).toBe(false);
    expect(() => opencodeV1Version("no version here")).toThrow(/reported no version/);
  });

  it("walks .opencode up to the worktree root, and reads the home's and the config dir", () => {
    const env = {
      XDG_CONFIG_HOME: "/s/c",
      XDG_DATA_HOME: "/s/d",
      XDG_CACHE_HOME: "/s/k",
      XDG_STATE_HOME: "/s/t",
      HOME: "/os-home",
    };
    const walk = (worktree, extra = {}) =>
      opencodeV1Discovery({ env: { ...env, ...extra }, project: "/s/p/a", worktree, platform: "linux" });
    expect(walk("/s/p/a")).toEqual([
      "/s/c/opencode",
      "/s/d/opencode",
      "/s/k/opencode",
      "/s/t/opencode",
      "/s/p/a/.opencode",
      "/os-home/.opencode",
    ]);
    expect(walk("/s")).toContain("/s/p/.opencode");
    expect(walk("/s/p/a", { OPENCODE_TEST_HOME: "/s/h", OPENCODE_CONFIG_DIR: "/x" })).toEqual(
      expect.arrayContaining(["/s/h/.opencode", "/x"]),
    );
  });
});

describe.skipIf(!windows)("finding a program on Windows", () => {
  it("runs an npm command shim's target, and refuses any other .cmd", () => {
    const dir = temp("hkn-smoke-shim-");
    const target = join(dir, "node_modules", "tool", "bin", "tool.js");
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, "");
    writeFileSync(
      join(dir, "tool.cmd"),
      "@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n" +
        'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\tool\\bin\\tool.js" %*\r\n',
    );
    writeFileSync(join(dir, "other.cmd"), "@echo off\r\nnode something %*\r\n");
    const env = { ...toolEnvironment(process.env), PATH: dir };
    expect(resolveCommand("tool", { env, cwd: toolFolder() })).toEqual({ file: process.execPath, prefix: [target] });
    expect(() => resolveCommand("other", { env, cwd: toolFolder() })).toThrow(/not an npm command shim/);
  });
});

describe("the smoke tests", () => {
  const files = {
    claude: "packages/adapter-claude/src/smoke.test.ts",
    codex: "packages/adapter-codex/src/smoke.test.ts",
    copilot: "packages/adapter-copilot/src/smoke.test.ts",
    opencode: "packages/adapter-opencode/src/smoke.test.ts",
  };

  it.each(Object.entries(files))(
    "%s: starts every process through its smoke home and reports no output",
    (harness, file) => {
      const source = readFileSync(join(REPO, file), "utf8");
      for (const needed of [
        `smokeAvailability("${harness}")`,
        `smokeHome("${harness}")`,
        ".withCredential(",
        ".check(",
        // Markers alone pass a harness that prints them and hangs.
        'status: "exit 0"',
      ]) {
        expect(source.includes(needed), needed).toBe(true);
      }
      for (const forbidden of [
        "node:child_process",
        "homedir",
        "appendFile",
        ".capture",
        "tmpdir",
        "process.env,",
        "...process.env",
        ".output",
        "toContain(",
      ]) {
        expect(source.includes(forbidden), forbidden).toBe(false);
      }
      // A process's streams are never read or destructured; the one stream
      // used is this process's stderr, for the skip reason.
      expect(source).not.toMatch(/(?<!\bprocess)\.std(?:out|err)\b|\{[^}]*\bstd(?:out|err)\b[^}]*\}\s*=/);
      expect(source.match(/process\.stderr\.write\(/g) ?? []).toHaveLength(1);
      expect(source).toContain(`process.stderr.write(\`[smoke] ${harness} skipped: \${availability.reason}\\n\`)`);
      if (harness === "opencode") expect(source).toContain(".prepareOpenCodeV1()");
    },
  );
});
