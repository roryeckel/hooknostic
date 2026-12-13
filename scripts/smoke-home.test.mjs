// The scratch home the opt-in smoke tests run their real harness in
// (scripts/smoke-home.mjs; docs/testing.md, "Live smoke tests"). No harness
// runs here: a fake "real home" holds fake credential files, and a stand-in
// Node script plays the harness, writing to every home and state folder its
// environment names. The fake real home must come out byte-identical, the
// stand-in must find the credential copy where the harness reads it, and the
// scratch home must be gone afterwards.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { canonicalPath, toolEnvironment } from "./isolated-launch.mjs";
import {
  OWNER_FILE,
  SMOKE_HARNESSES,
  SMOKE_PREFIX,
  smokeAvailability,
  smokeHome,
  sweepStaleSmokeHomes,
} from "./smoke-home.mjs";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const MODULE = pathToFileURL(fileURLToPath(new URL("./smoke-home.mjs", import.meta.url))).href;

const temps = [];
const homes = [];
afterEach(() => {
  for (const home of homes.splice(0)) home.dispose();
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function temp(prefix) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  temps.push(dir);
  return dir;
}

/** Where each harness keeps its login under a real home, as SMOKE_HARNESSES cites it. */
const CREDENTIAL_AT = {
  claude: [".claude", ".credentials.json"],
  codex: [".codex", "auth.json"],
  opencode: [".local", "share", "opencode", "auth.json"],
};

/** Where the harness reads it in the child's environment, by the same sources. */
const READ_AT = {
  claude: (env) => join(env.CLAUDE_CONFIG_DIR, ".credentials.json"),
  codex: (env) => join(env.CODEX_HOME, "auth.json"),
  opencode: (env) => join(env.XDG_DATA_HOME, "opencode", "auth.json"),
};

/**
 * A fake real home with every harness's credential file, and an inherited
 * environment that points every home, state folder and XDG folder at it and
 * carries credentials and Copilot's BYOK settings: whatever a launch fails to
 * replace leads the child into the fake home.
 */
function fakeAccount({ byok = false } = {}) {
  const home = temp("hkn-smoke-real-");
  for (const [harness, parts] of Object.entries(CREDENTIAL_AT)) {
    mkdirSync(join(home, ...parts.slice(0, -1)), { recursive: true });
    writeFileSync(join(home, ...parts), `{"fake":"${harness}-credential"}\n`);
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
    GIT_CONFIG_GLOBAL: join(home, ".gitconfig"),
    OPENAI_API_KEY: "inherited-openai-key",
    ANTHROPIC_API_KEY: "inherited-anthropic-key",
    COPILOT_GITHUB_TOKEN: "inherited-github-token",
    GH_TOKEN: "inherited-gh-token",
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
  const home = smokeHome(harness, { env: account.env, home: account.home, base, ...options });
  homes.push(home);
  return home;
}

/** The harnesses whose smoke test can run on this platform with a copied file. */
const FILE_HARNESSES = Object.keys(CREDENTIAL_AT).filter(
  (harness) => !(harness === "claude" && process.platform === "darwin"),
);

describe("where each harness's credential is read from", () => {
  it("is the documented file under the real home, or the harness's own folder variable", () => {
    const { home, env } = fakeAccount();
    const bare = toolEnvironment(process.env);
    for (const platform of ["linux", "win32"]) {
      expect(smokeAvailability("claude", { env: bare, home, platform }).source).toBe(
        join(home, ".claude", ".credentials.json"),
      );
      expect(smokeAvailability("codex", { env: bare, home, platform }).source).toBe(join(home, ".codex", "auth.json"));
      expect(smokeAvailability("opencode", { env: bare, home, platform }).source).toBe(
        join(home, ".local", "share", "opencode", "auth.json"),
      );
    }
    // The real environment's own locations win, as each harness reads them.
    const moved = temp("hkn-smoke-moved-");
    for (const [name, harness, parts] of [
      ["CLAUDE_CONFIG_DIR", "claude", [".credentials.json"]],
      ["CODEX_HOME", "codex", ["auth.json"]],
      ["XDG_DATA_HOME", "opencode", ["opencode", "auth.json"]],
    ]) {
      mkdirSync(join(moved, name, ...parts.slice(0, -1)), { recursive: true });
      writeFileSync(join(moved, name, ...parts), "{}");
      const available = smokeAvailability(harness, {
        env: { ...env, [name]: join(moved, name) },
        home,
        platform: "linux",
      });
      expect(available.source).toBe(join(moved, name, ...parts));
    }
  });

  it("skips, with the reason and no resolved path, where the login is not a file", () => {
    const { home, env } = fakeAccount();
    const empty = temp("hkn-smoke-empty-");
    const claude = smokeAvailability("claude", { env, home, platform: "darwin" });
    expect(claude.run).toBe(false);
    expect(claude.reason).toMatch(/macOS Keychain/);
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
    expect(copilot.reason).toMatch(/COPILOT_PROVIDER_BASE_URL/);
    for (const { reason } of [claude, codex, opencode, copilot]) {
      expect(reason).not.toContain(home);
      expect(reason).not.toContain(empty);
    }
  });

  it("runs Copilot only on its BYOK variables, which are all it passes", () => {
    const { home, env } = fakeAccount({ byok: true });
    const copilot = smokeAvailability("copilot", { env, home, platform: "linux" });
    expect(copilot).toEqual({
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

describe("the launch each smoke test builds", () => {
  it.each([...FILE_HARNESSES, "copilot"])(
    "%s: every home, temp, XDG and state location is in the private scratch folder",
    (harness) => {
      const account = fakeAccount({ byok: harness === "copilot" });
      const home = make(harness, account);
      if (process.platform !== "win32") expect(statSync(home.scratch).mode & 0o777).toBe(0o700);
      const env = home.environment();
      const names = [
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
      for (const name of names) {
        expect(inside(env[name], home.scratch), `${name}=${env[name]}`).toBe(true);
        expect(inside(env[name], account.home), name).toBe(false);
      }
      // Each other harness's state variable is gone, not left at the real home.
      for (const other of ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "COPILOT_HOME"]) {
        if (!(other in SMOKE_HARNESSES[harness].own)) expect(env[other], other).toBeUndefined();
      }
      for (const name of ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "COPILOT_GITHUB_TOKEN", "GH_TOKEN"]) {
        expect(env[name], name).toBeUndefined();
      }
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
    },
  );

  it("writes Codex's project trust and file credential store into the scratch CODEX_HOME", () => {
    const home = make("codex", fakeAccount());
    const config = readFileSync(join(home.environment().CODEX_HOME, "config.toml"), "utf8");
    expect(config).toContain('cli_auth_credentials_store = "file"');
    expect(config).toContain(`[projects.'${home.project}']\ntrust_level = "trusted"`);
    expect(config.includes('[windows]\nsandbox = "unelevated"')).toBe(process.platform === "win32");
  });

  it("refuses a harness whose smoke test cannot run, creating nothing", () => {
    const base = temp("hkn-smoke-base-");
    expect(() =>
      smokeHome("codex", { env: toolEnvironment(process.env), home: temp("hkn-smoke-empty-"), base }),
    ).toThrow(/cannot run: no login file/);
    expect(readdirSync(base)).toEqual([]);
  });
});

describe("the credential copy", () => {
  it.each(FILE_HARNESSES)(
    "%s: exists, private, only while the session runs, and the source is untouched",
    async (harness) => {
      const account = fakeAccount();
      const source = join(account.home, ...CREDENTIAL_AT[harness]);
      const before = readFileSync(source);
      const home = make(harness, account);
      expect(existsSync(home.credentialTarget)).toBe(false);
      await home.withCredential(async () => {
        expect(readFileSync(home.credentialTarget)).toEqual(before);
        if (process.platform !== "win32") expect(statSync(home.credentialTarget).mode & 0o777).toBe(0o600);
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

  it("reports a failed copy without the account's path", async () => {
    const account = fakeAccount();
    const home = make("codex", account);
    // A copy is never written over: an existing file at the target refuses it.
    mkdirSync(dirname(home.credentialTarget), { recursive: true });
    writeFileSync(home.credentialTarget, "stale");
    const failure = await home.withCredential(async () => "ran").catch((error) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(failure.message).toMatch(/could not copy ~\/\.codex\/auth\.json .*\(EEXIST\)/);
    expect(failure.message).not.toContain(account.home);
  });
});

/**
 * A stand-in harness: writes a marker into every home, temp, XDG and state
 * folder its environment names, and into ~/.codex and ~/.claude under its
 * home as the OS reports it, then reports the SHA-256 of the credential where
 * the harness reads it (never its contents).
 */
const STAND_IN = `
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const names = ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "TMPDIR", "XDG_CONFIG_HOME",
  "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "COPILOT_HOME"];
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
process.stdout.write(JSON.stringify({ wrote, credential }));
`;

function runStandIn(script, env, cwd, read) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [script, ...(read ? [read] : [])], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolvePromise(JSON.parse(stdout)) : reject(new Error(stderr))));
  });
}

describe("a stand-in harness in the smoke home", () => {
  it.each([...FILE_HARNESSES, "copilot"])(
    "%s: writes only into the scratch home, finds the copy, and leaves the real home byte-identical",
    async (harness) => {
      const account = fakeAccount({ byok: harness === "copilot" });
      const script = join(temp("hkn-smoke-stand-in-"), "stand-in.mjs");
      writeFileSync(script, STAND_IN);
      const before = snapshot(account.home);
      const home = make(harness, account);
      const env = home.environment();
      const read = harness === "copilot" ? undefined : READ_AT[harness](env);
      const report = await home.withCredential(() => runStandIn(script, env, home.project, read));
      expect(snapshot(account.home)).toEqual(before);
      expect(report.wrote.length).toBeGreaterThanOrEqual(10);
      for (const dir of report.wrote) expect(inside(dir, home.scratch), dir).toBe(true);
      if (harness !== "copilot") {
        const source = join(account.home, ...CREDENTIAL_AT[harness]);
        expect(report.credential).toBe(createHash("sha256").update(readFileSync(source)).digest("hex"));
      }
      home.dispose();
      expect(existsSync(home.scratch)).toBe(false);
      expect(snapshot(account.home)).toEqual(before);
    },
  );
});

/** Runs a Node process that makes a smoke home for `harness`, copies its credential, prints the folder, then `then`. */
function startOwner(account, base, then) {
  const code = `
    const { smokeHome } = await import(${JSON.stringify(MODULE)});
    const home = smokeHome("codex", { env: ${JSON.stringify(account.env)}, home: ${JSON.stringify(account.home)}, base: ${JSON.stringify(base)} });
    await home.withCredential(async () => {
      process.stdout.write(home.scratch + "\\n");
      ${then}
    });
  `;
  return spawn(process.execPath, ["--input-type=module", "-e", code], {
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
      if (out.includes("\n")) resolvePromise(out.split("\n")[0]);
    });
    child.on("close", () => reject(new Error(`exited before reporting its folder: ${err}`)));
  });
}

const closed = (child) => new Promise((resolvePromise) => child.on("close", resolvePromise));

describe("removing the smoke home", () => {
  it("happens when the process exits with the session still running", async () => {
    const base = temp("hkn-smoke-base-");
    const child = startOwner(fakeAccount(), base, "process.exit(3);");
    const scratch = await firstLine(child).catch(() => undefined);
    expect(await closed(child)).toBe(3);
    expect(scratch).toBeDefined();
    expect(existsSync(scratch)).toBe(false);
    expect(readdirSync(base)).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("happens on SIGTERM and SIGINT", async () => {
    for (const signal of ["SIGTERM", "SIGINT"]) {
      const base = temp("hkn-smoke-base-");
      const child = startOwner(fakeAccount(), base, "await new Promise(() => setInterval(() => {}, 1000));");
      const scratch = await firstLine(child);
      expect(existsSync(scratch)).toBe(true);
      child.kill(signal);
      await closed(child);
      expect(existsSync(scratch), signal).toBe(false);
    }
  });

  it("happens on the next run for a run that was killed outright", () => {
    const base = temp("hkn-smoke-base-");
    const make = (name, owner) => {
      const dir = join(base, name);
      mkdirSync(dir);
      writeFileSync(join(dir, "auth.json"), "{}");
      if (owner !== undefined) writeFileSync(join(dir, OWNER_FILE), JSON.stringify(owner));
      return dir;
    };
    const dead = make(`${SMOKE_PREFIX}codex-dead`, { pid: 999_999 });
    const living = make(`${SMOKE_PREFIX}codex-living`, { pid: 4242 });
    const mine = make(`${SMOKE_PREFIX}codex-mine`, { pid: process.pid });
    const unowned = make(`${SMOKE_PREFIX}codex-unowned`);
    const other = make("hkn-tool-other", { pid: 999_999 });
    const removed = sweepStaleSmokeHomes(base, { alive: (pid) => pid === 4242 });
    expect(removed).toEqual([dead]);
    for (const kept of [living, mine, unowned, other]) expect(existsSync(kept), kept).toBe(true);
  });
});

describe("the smoke tests", () => {
  const files = {
    claude: "packages/adapter-claude/src/smoke.test.ts",
    codex: "packages/adapter-codex/src/smoke.test.ts",
    copilot: "packages/adapter-copilot/src/smoke.test.ts",
    opencode: "packages/adapter-opencode/src/smoke.test.ts",
  };

  /** Each call of `callee` in `source`, from its name to its closing parenthesis, strings skipped. */
  function calls(source, callee) {
    const found = [];
    const pattern = new RegExp(`\\b${callee}\\(`, "g");
    for (let match = pattern.exec(source); match !== null; match = pattern.exec(source)) {
      let depth = 0;
      let quote;
      let end = match.index + match[0].length - 1;
      for (; end < source.length; end += 1) {
        const char = source[end];
        if (quote !== undefined) {
          if (char === "\\") end += 1;
          else if (char === quote) quote = undefined;
        } else if (char === '"' || char === "'" || char === "`") quote = char;
        else if (char === "(") depth += 1;
        else if (char === ")" && --depth === 0) break;
      }
      found.push(source.slice(match.index, end + 1));
    }
    return found;
  }

  it.each(Object.entries(files))(
    "%s: runs every process in its smoke home and never names the real home",
    (harness, file) => {
      const source = readFileSync(join(REPO, file), "utf8");
      expect(source).toContain(`smokeAvailability("${harness}")`);
      expect(source).toContain(`smokeHome("${harness}")`);
      for (const forbidden of ["homedir", "appendFile", ".capture", "tmpdir", "...process.env", "env: process.env"]) {
        expect(source.includes(forbidden), forbidden).toBe(false);
      }
      const starts = ["spawn", "execFile", "execFileSync", "execFileAsync", "execSync", "exec"].flatMap((callee) =>
        calls(source, callee),
      );
      expect(starts.length).toBeGreaterThan(0);
      for (const start of starts) expect(start, start).toMatch(/\benv:/);
    },
  );
});
