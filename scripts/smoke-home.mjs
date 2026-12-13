// The scratch home each opt-in smoke test runs its real harness in
// (HOOKNOSTIC_SMOKE, packages/adapter-*/src/smoke.test.ts; docs/testing.md,
// "Live smoke tests"). A smoke test spends real model credits with the
// account's own login, so it needs that login, and nothing else from the
// account:
//
// - The harness runs in a launch built by scripts/isolated-launch.mjs
//   (caseLaunch): its own home, application data, temp, git config, XDG
//   folders and harness state folder, all in a private folder made for this
//   run, and none of the inherited credentials, harness or host settings.
// - The one thing taken from the real home is a copy of the harness's
//   credential file, read from where the harness's own documentation or
//   source says it keeps it (SMOKE_HARNESSES). The copy is made just before
//   the harness starts and removed as soon as it exits.
// - The settings the session needs (Codex's project trust, ...) are written
//   into the scratch home. Nothing is ever written to the real home.
// - A harness whose login is not a file (an OS keychain or credential store)
//   is skipped, with the reason and what would enable it (smokeAvailability).
// - The scratch folder is removed when the run ends: by the test (dispose),
//   when the process exits, on SIGINT, SIGTERM and SIGHUP, and, for a run that
//   was killed outright, by the next smoke run (sweepStaleSmokeHomes).
//
// Plain JavaScript with no side effects at import, so the tests in
// scripts/smoke-home.test.mjs load it without a build step.
import { chmodSync, constants, copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  assertCaseLaunch,
  assertInside,
  caseEnvironment,
  caseLaunch,
  makeFolderInside,
  readSetting,
  writeFileInside,
} from "./isolated-launch.mjs";

/** The prefix of every smoke home folder, under the system temporary folder. */
export const SMOKE_PREFIX = "hkn-smoke-home-";

/** The file in a smoke home naming the process that owns it, for the sweep. */
export const OWNER_FILE = "owner.json";

/**
 * What each smoke test's harness needs, and where its login lives. Each
 * credential location cites its source; none is guessed.
 *
 * - `own`: the harness's state folder, made in the case (caseLaunch).
 * - `keep`: inherited names the launch keeps (never a credential).
 * - `extra`: settings every session of the harness gets.
 * - `credential.source(env, platform, home)`: the real file, or `{ skip }`
 *   where the login is not a file on that platform.
 * - `credential.target`: where the copy goes, as [launch value name, ...path].
 * - `seed`: settings the session needs, written into the scratch home.
 */
export const SMOKE_HARNESSES = Object.freeze({
  claude: {
    own: { CLAUDE_CONFIG_DIR: "claude-config" },
    // Locates Git Bash on Windows: the host's shell, not a session's state.
    keep: ["CLAUDE_CODE_GIT_BASH_PATH"],
    // Claude Code's own updater would otherwise update the global install.
    extra: { DISABLE_AUTOUPDATER: "1" },
    credential: {
      // Claude Code's authentication docs, "Credential management" (fetched
      // 2026-12-13, https://code.claude.com/docs/en/authentication): on Linux
      // `~/.claude/.credentials.json` (mode 0600), on Windows
      // `%USERPROFILE%\.claude\.credentials.json`, and under CLAUDE_CONFIG_DIR
      // instead when that is set; on macOS the encrypted Keychain, keyed to
      // the config dir, with the file only as a fallback when the Keychain
      // rejects the write.
      describe: "~/.claude/.credentials.json (or $CLAUDE_CONFIG_DIR/.credentials.json)",
      source(env, platform, home) {
        if (platform === "darwin") {
          return {
            skip:
              "Claude Code keeps its login in the macOS Keychain, keyed to its config dir, so it cannot be copied as a file " +
              "(https://code.claude.com/docs/en/authentication, Credential management). To run it on macOS, the smoke test " +
              "would have to hand the session Claude Code's own CLAUDE_CODE_OAUTH_TOKEN (from `claude setup-token`); it does not today.",
          };
        }
        return join(readSetting(env, "CLAUDE_CONFIG_DIR", platform) || join(home, ".claude"), ".credentials.json");
      },
      missing: "log in with `claude auth login`, which writes it",
      target: ["CLAUDE_CONFIG_DIR", ".credentials.json"],
    },
  },
  codex: {
    own: { CODEX_HOME: "codex-home" },
    keep: [],
    extra: {},
    credential: {
      // Codex's authentication docs, "Login caching" and "Credential storage"
      // (fetched 2026-12-13, https://developers.openai.com/codex/auth):
      // `cli_auth_credentials_store = "file"` keeps the login in `auth.json`
      // under CODEX_HOME (default ~/.codex); `keyring` keeps it in the OS
      // credential store; `auto` uses the store when there is one. A copied
      // auth.json in a fresh CODEX_HOME was captured working in
      // .capture/skill-directory/compare-codex-paths.mjs's paid runs.
      describe: "~/.codex/auth.json (or $CODEX_HOME/auth.json)",
      source(env, platform, home) {
        return join(readSetting(env, "CODEX_HOME", platform) || join(home, ".codex"), "auth.json");
      },
      missing:
        'Codex keeps its login there only with cli_auth_credentials_store = "file" (or "auto" where no OS credential store ' +
        "is available); otherwise the login is in the OS credential store, which cannot be copied as a file " +
        '(https://developers.openai.com/codex/auth, Credential storage). Set cli_auth_credentials_store = "file" in ' +
        "~/.codex/config.toml and run `codex login` again",
      target: ["CODEX_HOME", "auth.json"],
    },
    seed({ launch, project, platform, scratch }) {
      // A TOML literal string cannot hold a quote; the scratch path never does.
      if (project.includes("'"))
        throw new Error("the smoke project's path holds a quote, which Codex's config cannot name");
      const lines = [
        "# Written by the hooknostic smoke test into its scratch CODEX_HOME (scripts/smoke-home.mjs).",
        // Read the copied auth.json, never the OS credential store.
        'cli_auth_credentials_store = "file"',
        "",
        // Repository hooks load only in a trusted project (Codex config
        // reference, projects.<path>.trust_level; .agents/skills/harness-capture).
        `[projects.'${project}']`,
        'trust_level = "trusted"',
      ];
      // On Windows every spawn is policy-rejected without it
      // (.agents/skills/harness-capture, Codex).
      if (platform === "win32") lines.push("", "[windows]", 'sandbox = "unelevated"');
      writeFileInside(join(launch.values.CODEX_HOME, "config.toml"), `${lines.join("\n")}\n`, scratch);
    },
  },
  copilot: {
    own: { COPILOT_HOME: "copilot-home" },
    keep: [],
    // No GitHub authentication is attempted, so a login stored outside the
    // home (Windows Credential Manager, docs/testing.md "Known limit") is not
    // used. GitHub's Copilot CLI authentication docs, "Offline mode" (fetched
    // 2026-12-13): doc-derived, not captured.
    extra: { COPILOT_OFFLINE: "true" },
    credential: {
      // GitHub's Copilot CLI authentication docs, "How Copilot CLI stores
      // credentials" (fetched 2026-12-13,
      // https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/authenticate-copilot-cli):
      // the OAuth token is in the OS keychain (Keychain Access, Credential
      // Manager, Secret Service); only where no keychain is available is it
      // stored in ~/.copilot/config.json, which also holds settings. BYOK
      // provider variables need no GitHub login at all.
      describe: "the OS keychain",
      source() {
        return {
          skip:
            "Copilot CLI keeps its GitHub login in the OS keychain (Credential Manager, Keychain Access or Secret Service), " +
            "which cannot be copied as a file. To run it, set Copilot's own BYOK variables (COPILOT_PROVIDER_BASE_URL and " +
            "COPILOT_MODEL, with COPILOT_PROVIDER_API_KEY if the provider needs one); the session then uses that provider " +
            "and no GitHub login",
        };
      },
      missing: "",
      target: [],
    },
    /** Copilot's BYOK settings, passed by name when COPILOT_PROVIDER_BASE_URL is set. */
    byok: [/^COPILOT_PROVIDER_/, /^COPILOT_MODEL$/],
  },
  opencode: {
    own: {},
    keep: [],
    extra: {},
    credential: {
      // OpenCode 1.x source (v1.18.18): packages/opencode/src/auth/index.ts
      // keeps saved logins in `path.join(Global.Path.data, "auth.json")`, and
      // packages/core/src/global.ts sets Global.Path.data to
      // `path.join(xdgData, "opencode")`, where xdg-basedir's xdgData is
      // XDG_DATA_HOME or ~/.local/share on every platform. OpenCode 2.x keeps
      // logins in its SQLite database instead (opencode.ai/docs/cli/providers,
      // "Storage"), which this smoke test does not cover.
      describe: "~/.local/share/opencode/auth.json (or $XDG_DATA_HOME/opencode/auth.json)",
      source(env, platform, home) {
        return join(
          readSetting(env, "XDG_DATA_HOME", platform) || join(home, ".local", "share"),
          "opencode",
          "auth.json",
        );
      },
      missing: "connect the provider with `opencode auth login`, which writes it",
      target: ["XDG_DATA_HOME", "opencode", "auth.json"],
    },
  },
});

/**
 * The names in `env` that `patterns` match, as a child on `platform` reads
 * them: in any spelling on Windows (passed in upper case), exactly elsewhere.
 */
function passedNames(env, patterns, platform) {
  const passed = {};
  for (const [name, value] of Object.entries(env)) {
    const read = platform === "win32" ? name.toUpperCase() : name;
    if (value !== undefined && value !== "" && patterns.some((pattern) => pattern.test(read))) passed[read] = value;
  }
  return passed;
}

/**
 * Whether `harness`'s smoke test can run here, without touching anything:
 * `{ run: true, source, pass }` with the credential file to copy (or none,
 * for Copilot's BYOK) and the settings passed by name, or `{ run: false,
 * reason }`, saying why and what would enable it. The reason names the
 * credential's documented location, never a resolved path.
 *
 * @param {keyof typeof SMOKE_HARNESSES} harness
 * @param {{ env?: Record<string, string | undefined>, platform?: string, home?: string }} [options]
 */
export function smokeAvailability(harness, { env = process.env, platform = process.platform, home = homedir() } = {}) {
  const plan = SMOKE_HARNESSES[harness];
  if (plan === undefined) throw new Error(`no smoke plan for ${harness}`);
  if (plan.byok !== undefined && readSetting(env, "COPILOT_PROVIDER_BASE_URL", platform)) {
    return { run: true, source: undefined, pass: passedNames(env, plan.byok, platform) };
  }
  const source = plan.credential.source(env, platform, home);
  if (typeof source !== "string") return { run: false, reason: source.skip };
  let file = false;
  try {
    file = statSync(source).isFile();
  } catch {
    file = false;
  }
  if (!file) {
    return { run: false, reason: `no login file at ${plan.credential.describe}: ${plan.credential.missing}` };
  }
  return { run: true, source, pass: {} };
}

/** Whether a process with `pid` is alive (EPERM: alive, someone else's). */
function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

/**
 * Removes smoke homes in `base` left by a run that was killed before it could
 * remove its own, so a credential copy does not outlive it: a folder named
 * with {@link SMOKE_PREFIX} whose {@link OWNER_FILE} names a process that is
 * no longer alive. A folder without a readable owner file, or whose owner is
 * alive or this process, is left. Returns the folders removed.
 *
 * @param {string} base
 * @param {{ alive?: (pid: number) => boolean }} [options]
 */
export function sweepStaleSmokeHomes(base, { alive = pidAlive } = {}) {
  const removed = [];
  let names = [];
  try {
    names = readdirSync(base);
  } catch {
    return removed;
  }
  for (const name of names) {
    if (!name.startsWith(SMOKE_PREFIX)) continue;
    const folder = join(base, name);
    let owner;
    try {
      owner = JSON.parse(readFileSync(join(folder, OWNER_FILE), "utf8"));
    } catch {
      continue;
    }
    if (!Number.isInteger(owner?.pid) || owner.pid === process.pid || alive(owner.pid)) continue;
    rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    removed.push(folder);
  }
  return removed;
}

/** The smoke homes this process has made and not yet removed. */
const live = new Set();
let armed = false;

function disposeAll() {
  for (const home of [...live]) {
    try {
      home.dispose();
    } catch {
      // Best effort on the way out; the next run's sweep removes what is left.
    }
  }
}

/** Removes every live smoke home when the process exits or is interrupted. */
function arm() {
  if (armed) return;
  armed = true;
  process.once("exit", disposeAll);
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.once(signal, () => {
      disposeAll();
      // Then the signal's own effect, unless someone else handles it. Windows
      // cannot raise every signal at a process; it then ends the process.
      if (process.listenerCount(signal) > 0) return;
      try {
        process.kill(process.pid, signal);
      } catch {
        process.exit(1);
      }
    });
  }
}

/**
 * A smoke home for `harness`: a private folder under `base` (made 0700 where
 * the OS has modes; on Windows it inherits the temporary folder's ACL, private
 * to the account), a launch in it (caseLaunch: home, application data, temp,
 * git config, XDG folders and the harness's state folder), a project folder,
 * and the harness's settings written there. Throws when
 * {@link smokeAvailability} says it cannot run.
 *
 * - `environment(cwd, extra)`: the child environment, checked (assertCaseLaunch).
 * - `withCredential(fn)`: copies the credential into the place the harness
 *   reads it in the scratch home (0600 where the OS has modes), runs `fn`,
 *   and removes the copy, whatever `fn` does.
 * - `dispose()`: removes the whole folder.
 *
 * @param {keyof typeof SMOKE_HARNESSES} harness
 * @param {{ env?: Record<string, string | undefined>, platform?: string, home?: string, base?: string }} [options]
 */
export function smokeHome(
  harness,
  { env = process.env, platform = process.platform, home = homedir(), base = tmpdir() } = {},
) {
  const available = smokeAvailability(harness, { env, platform, home });
  if (!available.run) throw new Error(`the ${harness} smoke test cannot run: ${available.reason}`);
  const plan = SMOKE_HARNESSES[harness];
  sweepStaleSmokeHomes(base);
  const scratch = mkdtempSync(join(base, `${SMOKE_PREFIX}${harness}-`));
  let disposed = false;
  const smoke = {
    harness,
    scratch,
    project: join(scratch, "project"),
    launch: undefined,
    credentialTarget: undefined,
    environment,
    withCredential,
    dispose,
  };
  live.add(smoke);
  arm();
  try {
    if (platform !== "win32") chmodSync(scratch, 0o700);
    writeFileInside(join(scratch, OWNER_FILE), JSON.stringify({ pid: process.pid }), scratch);
    smoke.launch = caseLaunch({ scratch, caseRoot: join(scratch, "case"), own: plan.own, keep: plan.keep, platform });
    makeFolderInside(smoke.project, scratch);
    if (available.source !== undefined) {
      const [name, ...rest] = plan.credential.target;
      smoke.credentialTarget = join(smoke.launch.values[name], ...rest);
      assertInside(smoke.credentialTarget, scratch);
    }
    plan.seed?.({ launch: smoke.launch, project: smoke.project, platform, scratch });
  } catch (error) {
    dispose();
    throw error;
  }
  return smoke;

  /**
   * The environment a child of this smoke home starts with in `cwd`: the
   * launch's, with the harness's settings, Copilot's BYOK names and `extra`.
   */
  function environment(cwd = smoke.project, extra = {}) {
    const { env: child, expected } = caseEnvironment(smoke.launch, { ...plan.extra, ...available.pass, ...extra }, env);
    assertCaseLaunch(smoke.launch, cwd, child, expected);
    return child;
  }

  async function withCredential(fn) {
    if (disposed) throw new Error("this smoke home was removed");
    const target = smoke.credentialTarget;
    if (target !== undefined) {
      makeFolderInside(dirname(target), scratch);
      try {
        copyFileSync(available.source, target, constants.COPYFILE_EXCL);
        if (platform !== "win32") chmodSync(target, 0o600);
      } catch (error) {
        rmSync(target, { force: true });
        // The code only: the paths name the account's files.
        throw new Error(`could not copy ${plan.credential.describe} into the smoke home (${error.code ?? "error"})`);
      }
    }
    try {
      return await fn();
    } finally {
      if (target !== undefined) rmSync(target, { force: true, maxRetries: 5, retryDelay: 200 });
    }
  }

  function dispose() {
    if (disposed) return;
    rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    disposed = true;
    live.delete(smoke);
  }
}
