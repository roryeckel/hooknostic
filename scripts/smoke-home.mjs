// The scratch home each opt-in smoke test runs its real harness in
// (HOOKNOSTIC_SMOKE, packages/adapter-*/src/smoke.test.ts; docs/testing.md,
// "Live smoke tests"). A smoke test spends real model credits with the
// account's own login, so it needs that login, and nothing else from the
// account:
//
// - Every smoke home is made in a private root, verified private before any
//   login is copied (privateRoot: mode 0700 and the user's own on Linux and
//   macOS; on Windows owned by the user, inheritance cut, and one rule, the
//   user's), and the stale-home sweep looks only there.
// - The harness runs in a launch built by scripts/isolated-launch.mjs
//   (caseLaunch): its own home, application data, temp, git config, XDG
//   folders and harness state folder. Its environment is an allowlist: the
//   system names a program needs to run (SYSTEM_NAMES), the launch's own
//   values, and the settings each harness needs by name. Nothing else
//   inherited reaches it.
// - The one thing read from the real home is the harness's credential file,
//   from where the harness's own documentation or source says it keeps it
//   (SMOKE_HARNESSES). The scratch home gets only an access-only login taken
//   from it (an API key), never a login that refreshes (LOGIN_POLICY); a
//   harness without one is skipped with the reason. The program itself is
//   found on PATH.
// - Every process runs contained: on Windows in a Job Object from its
//   creation (.capture/copilot/job-launch.mjs), elsewhere in a process group
//   of its own. A run ends, by itself or on its timeout, only once its whole
//   tree is confirmed gone, and the login is removed only after every process
//   of the home is; a tree not confirmed gone fails the login's scope.
// - What a process prints is kept in memory for marker checks and never put
//   in an error or a result's summary (check), so a credential a harness or
//   provider echoes never reaches the test output.
// - The scratch folder is removed when the test ends (dispose), when the
//   process exits, on SIGINT, SIGTERM and SIGHUP (each ending the home's
//   processes first), and, for a run killed outright, by the next smoke run
//   (sweepStaleSmokeHomes).
//
// Plain JavaScript with no side effects at import, so the tests in
// scripts/smoke-home.test.mjs load it without a build step.
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, posix, win32 } from "node:path";
import { clearTimeout, setTimeout } from "node:timers";

import { runInJob } from "../.capture/copilot/job-launch.mjs";
import { resolveExecutable } from "./harness-launch.mjs";
import {
  assertCaseLaunch,
  assertInside,
  canonicalPath,
  caseEnvironment,
  caseLaunch,
  makeFolderInside,
  readSetting,
  reportProfileLimit,
  toolEnvironment,
  toolFolder,
  writeFileInside,
} from "./isolated-launch.mjs";
import { removeHeldFolderSync } from "./remove-held-folder.mjs";

/** The prefix of every smoke home folder, in the private root. */
export const SMOKE_PREFIX = "hkn-smoke-home-";

/** The file in a smoke home naming the process that owns it, for the sweep. */
export const OWNER_FILE = "owner.json";

/**
 * The inherited names a smoke child keeps, besides what toolEnvironment()
 * keeps (PATH, PATHEXT and the Windows system folders): locale, terminal and
 * time zone, the account's name, and Windows' machine-wide folders and
 * processor facts. None locates a home, a configuration or a credential.
 */
export const SYSTEM_NAMES = Object.freeze([
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "TZ",
  "USER",
  "LOGNAME",
  "USERNAME",
  "USERDOMAIN",
  "COMPUTERNAME",
  "OS",
  "PROCESSOR_ARCHITECTURE",
  "PROCESSOR_IDENTIFIER",
  "NUMBER_OF_PROCESSORS",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "PROGRAMW6432",
  "COMMONPROGRAMFILES",
  "COMMONPROGRAMFILES(X86)",
  "COMMONPROGRAMW6432",
  "PROGRAMDATA",
  "ALLUSERSPROFILE",
]);

/** The provider of the OpenCode smoke test's model (ollama-cloud/deepseek-v4.1-flash, a models.dev catalog provider). */
export const OPENCODE_PROVIDER = "ollama-cloud";

/**
 * The login policy (the owner's decision, 2026-12-13): a disposable run never
 * gets a personal login that refreshes. A refreshed token lands in the scratch
 * copy, which is thrown away, and where the refresh token is single-use the
 * real login is spent with it. So each harness's `select` takes only an
 * access-only form of its login (an API key), or skips with the reason and
 * what would enable it. There is no switch that hands a run a refreshing
 * login.
 */
export const LOGIN_POLICY = "no-refreshing-login";

/**
 * What each smoke test's harness needs, and where its login lives. Each
 * credential location and form cites its source; none is guessed.
 *
 * - `own`: the harness's state folder, made in the case (caseLaunch).
 * - `keep`: inherited names passed by name (never a credential).
 * - `extra(values)`: settings every process of the home gets, from the
 *   launch's values.
 * - `credential.source(env, platform, home)`: the real file, or `{ skip }`.
 * - `credential.select(text)`: from that file's text, `{ contents }`, the
 *   access-only login the scratch home gets (LOGIN_POLICY), or `{ skip }`.
 *   The skip reason never holds any of the text.
 * - `credential.target`: where it goes, as [launch value name, ...path].
 * - `seed`: settings the session needs, written into the scratch home.
 * - `limit`: the profileReadLimit harness name, printed before a session.
 */
export const SMOKE_HARNESSES = Object.freeze({
  claude: {
    own: { CLAUDE_CONFIG_DIR: "claude-config" },
    // Locates Git Bash on Windows: the host's shell, not a session's state.
    keep: ["CLAUDE_CODE_GIT_BASH_PATH"],
    // Claude Code's own updater would otherwise update the global install.
    extra: () => ({ DISABLE_AUTOUPDATER: "1" }),
    credential: {
      // Claude Code's authentication docs, "Credential management" (fetched
      // 2026-12-13, https://code.claude.com/docs/en/authentication): the
      // claude.ai login /login stores is in `~/.claude/.credentials.json` on
      // Linux and Windows (under CLAUDE_CONFIG_DIR when that is set), and in
      // the Keychain on macOS. It is an OAuth login that Claude Code refreshes,
      // and its env-vars reference says of a claude.ai refresh token: "A
      // refresh token works once, because the exchange replaces it"
      // (https://code.claude.com/docs/en/env-vars, CLAUDE_CODE_OAUTH_REFRESH_TOKEN).
      // A disposable copy that refreshed would use up the real login's token.
      // No access-only form of that file is documented, so none is taken.
      describe: "~/.claude/.credentials.json (or $CLAUDE_CONFIG_DIR/.credentials.json)",
      source(_env, platform) {
        return {
          skip:
            "Claude Code's stored login is a claude.ai OAuth login that it refreshes, and a claude.ai refresh token " +
            '"works once, because the exchange replaces it" (https://code.claude.com/docs/en/env-vars, ' +
            "CLAUDE_CODE_OAUTH_REFRESH_TOKEN): a disposable copy could use up the real login's token, and no " +
            "access-only form of ~/.claude/.credentials.json is documented, so the smoke test gives it no login" +
            (platform === "darwin" ? " (on macOS that login is in the Keychain besides)" : "") +
            ". It would run with an access-only (API-key) credential file, once one is established for the " +
            "installed Claude Code; none is documented today",
        };
      },
      missing: "",
      target: ["CLAUDE_CONFIG_DIR", ".credentials.json"],
    },
  },
  codex: {
    own: { CODEX_HOME: "codex-home" },
    keep: [],
    extra: () => ({}),
    limit: "codex",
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
      // Only an API-key login. Codex 0.148.0 (rust-v0.148.0,
      // codex-rs/login/src/auth/storage.rs AuthDotJson, manager.rs
      // resolved_mode): auth.json's mode is `auth_mode`, else
      // personalAccessToken, bedrockApiKey or apikey by which field is set,
      // else chatgpt. A ChatGPT login is refreshed during use, a 401 included,
      // and a reused refresh token is refused (refresh_token_reused needs a new
      // sign-in), so a disposable copy could end the real login. The scratch
      // auth.json holds the API key alone, which resolves to apikey.
      select(text) {
        let auth;
        try {
          auth = JSON.parse(text);
        } catch {
          return { skip: "~/.codex/auth.json is not JSON" };
        }
        const mode =
          auth?.auth_mode ??
          (auth?.personal_access_token != null
            ? "personalAccessToken"
            : auth?.bedrock_api_key != null
              ? "bedrockApiKey"
              : auth?.OPENAI_API_KEY != null
                ? "apikey"
                : "chatgpt");
        const key = auth?.OPENAI_API_KEY;
        if (mode !== "apikey" || typeof key !== "string" || key === "") {
          return {
            skip:
              `the Codex login in ~/.codex/auth.json is a ${mode === "chatgpt" ? "ChatGPT" : "non-API-key"} login, which ` +
              "Codex refreshes during use (a 401 included), and a reused refresh token is refused until a new sign-in " +
              "(rust-v0.148.0 codex-rs/login/src/auth/manager.rs, refresh_token_reused): a disposable copy could end the " +
              "real login, so only an API-key login is used. Sign Codex in with an API key " +
              "(https://developers.openai.com/codex/auth, Sign in with an API key) to run it",
          };
        }
        return { contents: `${JSON.stringify({ OPENAI_API_KEY: key })}\n` };
      },
      missing:
        'Codex keeps its login there only with cli_auth_credentials_store = "file" (or "auto" where no OS credential ' +
        "store is available); otherwise the login is in the OS credential store, which cannot be copied as a file " +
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
    extra: () => ({ COPILOT_OFFLINE: "true" }),
    credential: {
      // GitHub's Copilot CLI authentication docs, "How Copilot CLI stores
      // credentials" (fetched 2026-12-13,
      // https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/authenticate-copilot-cli):
      // the OAuth token is in the OS keychain (Keychain Access, Credential
      // Manager, Secret Service); only where no keychain is available is it
      // stored as plaintext in ~/.copilot/config.json, a file that also holds
      // the CLI's settings. BYOK provider variables need no GitHub login.
      describe: "the OS keychain",
      source() {
        return {
          skip:
            "Copilot CLI keeps its GitHub login in the OS keychain (Credential Manager, Keychain Access or Secret " +
            "Service), which cannot be copied as a file; only without a keychain does it store the token in " +
            "~/.copilot/config.json, which also holds the CLI's settings, and the smoke test copies a credential file " +
            "only. To run it, set Copilot's own BYOK variables (COPILOT_PROVIDER_BASE_URL and COPILOT_MODEL, with " +
            "COPILOT_PROVIDER_API_KEY if the provider needs one); the session then uses that provider and no GitHub login",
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
    // OpenCode 1.x's Global.Path.home is OPENCODE_TEST_HOME, else
    // os.homedir() (packages/core/src/global.ts, v1.18.18): pinned to the
    // scratch home, so the `~/.opencode` its config discovery reads
    // (opencodeV1Discovery) is the scratch one whatever the OS reports.
    extra: (values) => ({ OPENCODE_TEST_HOME: values.HOME }),
    limit: "opencode-v1",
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
      // `opencode auth login [url]` takes a well-known URL as its positional
      // argument and the provider id in --provider
      // (packages/opencode/src/cli/cmd/providers.ts, v1.18.18).
      missing: `connect the provider with \`opencode auth login --provider ${OPENCODE_PROVIDER}\`, which writes it`,
      // Only the smoke model's provider's API-key entry. auth.json is a map
      // from provider to login (Auth.Info in packages/opencode/src/auth/index.ts,
      // v1.18.18: `api` {key}, `oauth` {refresh, access, expires} or
      // `wellknown`); other providers' entries, OAuth logins that rotate among
      // them, are never written. The scratch auth.json holds that one entry.
      select(text) {
        let auth;
        try {
          auth = JSON.parse(text);
        } catch {
          return { skip: "~/.local/share/opencode/auth.json is not JSON" };
        }
        const entry = auth?.[OPENCODE_PROVIDER];
        if (entry?.type !== "api" || typeof entry.key !== "string" || entry.key === "") {
          return {
            skip:
              `OpenCode's auth.json holds no API-key login for ${OPENCODE_PROVIDER}, the smoke model's provider; only ` +
              "that entry is used, never another provider's or an OAuth login. Connect it with " +
              `\`opencode auth login --provider ${OPENCODE_PROVIDER}\` and an API key`,
          };
        }
        return { contents: `${JSON.stringify({ [OPENCODE_PROVIDER]: { type: "api", key: entry.key } })}\n` };
      },
      target: ["XDG_DATA_HOME", "opencode", "auth.json"],
    },
  },
});

/** `env`'s values for `names`, as a child on `platform` reads them: any spelling on Windows (passed in upper case), exact elsewhere. */
function pick(env, matches, platform) {
  const picked = {};
  for (const [name, value] of Object.entries(env)) {
    const read = platform === "win32" ? name.toUpperCase() : name;
    if (value !== undefined && value !== "" && matches(read)) picked[read] = value;
  }
  return picked;
}

/**
 * Whether `harness`'s smoke test can run here, without touching anything:
 * `{ run: true, source, pass }` with the credential file to copy (or none,
 * for Copilot's BYOK) and the settings passed by name, or `{ run: false,
 * reason }`, saying why and what would enable it. The reason names the
 * credential's documented location, never a resolved path.
 *
 * @param {keyof typeof SMOKE_HARNESSES} harness
 * @param {{ env?: Record<string, string | undefined>, platform?: string, home?: string,
 *   readFile?: typeof readFileSync }} [options] `readFile` is for tests.
 */
export function smokeAvailability(
  harness,
  { env = process.env, platform = process.platform, home = homedir(), readFile = readFileSync } = {},
) {
  const plan = SMOKE_HARNESSES[harness];
  if (plan === undefined) throw new Error(`no smoke plan for ${harness}`);
  if (plan.byok !== undefined && readSetting(env, "COPILOT_PROVIDER_BASE_URL", platform)) {
    return {
      run: true,
      source: undefined,
      pass: pick(env, (name) => plan.byok.some((pattern) => pattern.test(name)), platform),
    };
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
  // The text is read only to decide; what the scratch home gets is derived
  // again when it is written (withCredential). A file that cannot be read, or
  // is gone by now, is a skip: only its documented location and the error's
  // code are said, never the resolved path Node's message holds.
  let text;
  try {
    text = readFile(source, "utf8");
  } catch (error) {
    return {
      run: false,
      reason: `could not read the login file at ${plan.credential.describe} (${error?.code ?? "error"})`,
    };
  }
  const selected = plan.credential.select(text);
  if (selected.skip !== undefined) return { run: false, reason: selected.skip };
  return { run: true, source, pass: {} };
}

/** Windows PowerShell, from the system folder. */
function powershell() {
  const root = readSetting(process.env, "SystemRoot", "win32") ?? "C:\\Windows";
  return join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

/** The access control of `path` on Windows, read (and with `set`, first made private) by smoke-home-acl.ps1. */
export function windowsAcl(path, { set = false } = {}) {
  const script = join(import.meta.dirname, "smoke-home-acl.ps1");
  const result = spawnSync(
    powershell(),
    [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      script,
      "-Path",
      path,
      ...(set ? ["-Set"] : []),
    ],
    {
      cwd: toolFolder(),
      env: { ...toolEnvironment(), TEMP: toolFolder(), TMP: toolFolder() },
      encoding: "utf8",
      windowsHide: true,
    },
  );
  if (result.status !== 0) throw new Error(`could not read the access control of ${path} (exit ${result.status})`);
  return JSON.parse(result.stdout.trim());
}

/** FileSystemRights.FullControl. */
const FULL_CONTROL = 0x1f01ff;
/** InheritanceFlags.ContainerInherit | ObjectInherit. */
const INHERITED_BY_ALL = 0x1 | 0x2;

/**
 * Why `acl` (windowsAcl) is not private to its user, or undefined. Private:
 * owned by the user, nothing inherited from the parent, every rule an allow
 * rule for the user, and one of them full control inherited by every folder
 * and file made inside it (ContainerInherit and ObjectInherit, no propagation
 * flag), so a smoke home and the credential in it get exactly that rule.
 */
export function aclProblem(acl) {
  if (acl.owner !== acl.user) return `it is owned by ${acl.owner}, not by ${acl.user}`;
  if (acl.protected !== true) return "it inherits access rules from its parent";
  const other = acl.rules.find((rule) => rule.sid !== acl.user || rule.type !== "Allow");
  if (other !== undefined) return `it has a ${other.type} rule for ${other.sid}`;
  const inheritable = acl.rules.some(
    (rule) =>
      (rule.rights & FULL_CONTROL) === FULL_CONTROL &&
      (rule.inheritance & INHERITED_BY_ALL) === INHERITED_BY_ALL &&
      rule.propagation === 0,
  );
  if (!inheritable) return "it has no full-control rule for its user that everything made inside inherits";
  return undefined;
}

/**
 * The private folder every smoke home is made in: `hkn-smoke-homes-<user>` in
 * `base` (the system temporary folder), verified before it is used. When it
 * is absent it is made under a name of its own, made private and checked, and
 * only then renamed into place, so a process using it at the same time never
 * sees it unprivate. Refused when it is a link or junction, or not private:
 * on Linux and macOS not this user's or not mode 0700 (one this run makes is
 * made 0700); on Windows not owned by the user, inheriting its parent's
 * rules, with a rule for anyone else, or without the user's full-control rule
 * that everything inside inherits (aclProblem; one this run makes is given
 * exactly that, smoke-home-acl.ps1). Nothing is written into a folder that
 * fails.
 *
 * @param {{ base?: string, platform?: string, acl?: typeof windowsAcl }} [options]
 */
export function privateRoot({ base = tmpdir(), platform = process.platform, acl = windowsAcl } = {}) {
  const account = userInfo();
  const who = platform === "win32" ? account.username : `${account.username}-${account.uid}`;
  const root = join(base, `hkn-smoke-homes-${who.replace(/[^\w.-]/g, "_")}`);
  const check = (folder) => {
    if (platform === "win32") {
      const problem = aclProblem(acl(folder));
      if (problem !== undefined) throw new Error(`refusing the smoke root ${root}: it is not private (${problem})`);
      return;
    }
    const now = statSync(folder);
    if (now.uid !== process.getuid?.()) throw new Error(`refusing the smoke root ${root}: it is not this user's`);
    if ((now.mode & 0o077) !== 0) {
      throw new Error(`refusing the smoke root ${root}: its mode ${(now.mode & 0o777).toString(8)} is not 700`);
    }
  };
  if (!existsSync(root)) {
    // Made under a name of its own, made private and checked, then renamed
    // into place in one step: another process using the root at the same
    // time never sees it before it is private.
    const fresh = mkdtempSync(`${root}.new-`);
    try {
      if (platform === "win32") acl(fresh, { set: true });
      else chmodSync(fresh, 0o700);
      check(fresh);
      renameSync(fresh, root);
    } catch (error) {
      rmSync(fresh, { recursive: true, force: true });
      // Another process put its own root in place first: that one is checked below.
      if (!["EEXIST", "ENOTEMPTY", "EPERM", "EACCES"].includes(error.code)) throw error;
    }
  }
  const stat = lstatSync(root);
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    canonicalPath(root) !== join(canonicalPath(base), basename(root))
  ) {
    throw new Error(`refusing the smoke root ${root}: it is a link, a junction or not a folder`);
  }
  check(root);
  return root;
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
 * Removes smoke homes in `root` (the private root) left by a run that was
 * killed before it could remove its own, so a credential copy does not outlive
 * it: a folder named with {@link SMOKE_PREFIX} whose {@link OWNER_FILE} names
 * a process that is no longer alive. A folder without a readable owner file,
 * or whose owner is alive or this process, is left. Returns the folders
 * removed.
 *
 * @param {string} root
 * @param {{ alive?: (pid: number) => boolean }} [options]
 */
export function sweepStaleSmokeHomes(root, { alive = pidAlive } = {}) {
  const removed = [];
  let names = [];
  try {
    names = readdirSync(root);
  } catch {
    return removed;
  }
  for (const name of names) {
    if (!name.startsWith(SMOKE_PREFIX)) continue;
    const folder = join(root, name);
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

/**
 * The file and leading arguments that start `command`, found on the child's
 * PATH (resolveExecutable) or given as a path. A `.js`/`.mjs`/`.cjs` file runs
 * with this Node. A Windows npm `.cmd` shim (cmd-shim's form, which ends with
 * `"%dp0%\<target>" %*`) is replaced by its target, so no cmd.exe stands
 * between the run and its Job Object, and the arguments reach the program
 * unparsed by a shell; a `.cmd` of any other form is refused.
 */
export function resolveCommand(command, { env, cwd, platform = process.platform }) {
  const file = resolveExecutable(command, { env, cwd, platform });
  if (file === undefined) throw new Error(`${command} is not on the smoke home's PATH`);
  return programFor(file, platform);
}

function programFor(file, platform) {
  if (/\.[cm]?js$/i.test(file)) return { file: process.execPath, prefix: [file] };
  if (platform === "win32" && /\.(?:cmd|bat)$/i.test(file)) {
    const shim = readFileSync(file, "utf8");
    const target = /"%~?dp0%?\\([^"]+)"\s+%\*/.exec(shim)?.[1];
    if (target === undefined) throw new Error(`${file} is not an npm command shim; put the program it starts on PATH`);
    return programFor(join(dirname(file), target), platform);
  }
  return { file, prefix: [] };
}

/** The most output a run keeps, for its marker checks. */
const OUTPUT_LIMIT = 16 * 1024 * 1024;

/** Sleeps synchronously, for the teardown on the way out of a process. */
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** A state that cannot run again: a zombie (Z) or a dead task (X). */
const ENDED = /^[ZX]/;

/** Read errors that mean the process or thread went while it was read: passed over. Any other counts as unknown. */
const GONE = new Set(["ENOENT", "ESRCH"]);

/** The fields of a /proc stat line after the command, which is in parentheses and may hold spaces or parentheses itself. */
function statFields(stat) {
  return stat.slice(stat.lastIndexOf(")") + 2).split(" ");
}

/**
 * The states of the members of process group `pgid`, from Linux's /proc:
 * each /proc/<pid>/stat whose pgrp (field 5) is `pgid` gives its state (field
 * 3), read after the command's last `)`.
 *
 * - That state is the thread-group leader's. A leader whose thread has exited
 *   shows Z while another thread of the process still runs (seen under WSL:
 *   stat Z, tasks Z and S, the group signal still delivered). So a member in
 *   Z or X counts as ended only when every task in /proc/<pid>/task is Z or X;
 *   otherwise a live task's state is given for it.
 * - A process or task that goes while it is read (ENOENT, ESRCH) is passed
 *   over. Any other read error, or a task list that cannot be read or is
 *   empty, gives "?": unknown, which counts as live.
 * - Undefined when /proc cannot be listed, so the caller fails closed.
 *
 * @param {number} pgid
 * @param {{ list?: (path: string) => string[], read?: (path: string) => string }} [io] for tests: paths under /proc
 * @returns {string[] | undefined}
 */
export function procGroupStates(
  pgid,
  { list = (path) => readdirSync(`/proc/${path}`), read = (path) => readFileSync(`/proc/${path}`, "utf8") } = {},
) {
  let names;
  try {
    names = list("");
  } catch {
    return undefined;
  }
  const states = [];
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    let fields;
    try {
      fields = statFields(read(`${name}/stat`));
    } catch (error) {
      // Not known to have gone: whether it is in the group is not known either.
      if (!GONE.has(error?.code)) states.push("?");
      continue;
    }
    // After the command: state, ppid, pgrp.
    if (Number(fields[2]) !== pgid) continue;
    states.push(ENDED.test(fields[0]) ? taskState(name, { list, read }) : fields[0]);
  }
  return states;
}

/** num_threads, field 20 of /proc/<pid>/stat: index 17 after the command (statFields). */
const NUM_THREADS = 17;

/**
 * For a process whose leader is Z or X: the first live task's state, or "?"
 * when the tasks cannot be read, or "Z" when the leader is known to be the
 * process's last thread.
 *
 * The task list is read once, so a worker can start a replacement and exit
 * between that listing and its own stat read: its ENOENT is passed over and
 * the replacement was never listed. So no live task listed is not enough. A
 * final read of the leader's stat must still show Z or X with num_threads 1
 * (a zombie shows 1, a process with a live worker 2, seen under WSL);
 * anything else is "?", and the caller looks again. A leader whose stat is
 * gone by then went with its process.
 */
function taskState(pid, { list, read }) {
  let tasks;
  try {
    tasks = list(`${pid}/task`).filter((tid) => /^\d+$/.test(tid));
  } catch (error) {
    return GONE.has(error?.code) ? "Z" : "?";
  }
  if (tasks.length === 0) return "?";
  for (const tid of tasks) {
    let state;
    try {
      state = statFields(read(`${pid}/task/${tid}/stat`))[0];
    } catch (error) {
      if (GONE.has(error?.code)) continue;
      return "?";
    }
    if (!ENDED.test(state)) return state;
  }
  let leader;
  try {
    leader = statFields(read(`${pid}/stat`));
  } catch (error) {
    return GONE.has(error?.code) ? "Z" : "?";
  }
  return ENDED.test(leader[0]) && Number(leader[NUM_THREADS]) === 1 ? "Z" : "?";
}

/**
 * Whether process `pid` can still run, for a check that a teardown ended it:
 * false once it is gone or a zombie (on Linux one whose every thread has
 * ended, by the same reading as procGroupStates; on macOS from ps), true while
 * it runs, and undefined when that cannot be told (a state that cannot be
 * read, a ps that fails or says nothing of a process the signal still
 * reaches). Elsewhere existence is all there is.
 *
 * @param {number} pid
 * @param {{ platform?: string, signal?: (pid: number) => void, list?: (path: string) => string[],
 *   read?: (path: string) => string, ps?: (pid: number) => { status: number | null, stdout: string } }} [io] for tests
 * @returns {boolean | undefined}
 */
export function processRuns(
  pid,
  {
    platform = process.platform,
    signal = (target) => process.kill(target, 0),
    list = (path) => readdirSync(`/proc/${path}`),
    read = (path) => readFileSync(`/proc/${path}`, "utf8"),
    ps = (target) =>
      spawnSync("/bin/ps", ["-o", "stat=", "-p", String(target)], {
        cwd: toolFolder(),
        env: toolEnvironment(),
        encoding: "utf8",
      }),
  } = {},
) {
  try {
    signal(pid);
  } catch (error) {
    if (error.code === "ESRCH") return false;
    if (error.code !== "EPERM") return undefined;
  }
  if (platform === "linux") {
    let state;
    try {
      state = statFields(read(`${pid}/stat`))[0];
    } catch (error) {
      return GONE.has(error?.code) ? false : undefined;
    }
    if (!ENDED.test(state)) return true;
    const tasks = taskState(String(pid), { list, read });
    return tasks === "?" ? undefined : !ENDED.test(tasks);
  }
  if (platform === "darwin") {
    const listed = ps(pid);
    const state = listed.status === 0 ? listed.stdout.trim() : "";
    if (state !== "") return !state.startsWith("Z");
    // ps said nothing of it: it may have been reaped since the signal reached
    // it. Gone now is an end; still reachable is an error, not an end.
    try {
      signal(pid);
    } catch (error) {
      if (error.code === "ESRCH") return false;
    }
    return undefined;
  }
  return true;
}

/**
 * The states of the members of process group `pgid`, from `ps -A -o
 * stat=,pgid=` (macOS and other BSDs), started from toolFolder() with
 * toolEnvironment(). Undefined when ps fails.
 *
 * @param {number} pgid
 * @param {{ ps?: () => string | undefined }} [io] for tests
 * @returns {string[] | undefined}
 */
export function psGroupStates(
  pgid,
  {
    ps = () => {
      const listed = spawnSync("/bin/ps", ["-A", "-o", "stat=,pgid="], {
        cwd: toolFolder(),
        env: toolEnvironment(),
        encoding: "utf8",
      });
      return listed.status === 0 ? listed.stdout : undefined;
    },
  } = {},
) {
  const listed = ps();
  if (listed === undefined) return undefined;
  return listed
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter((fields) => fields.length === 2 && Number(fields[1]) === pgid)
    .map((fields) => fields[0]);
}

/**
 * Whether the states of a group's members (`procGroupStates`,
 * `psGroupStates`) show a live member: any state but a zombie's (`Z`). A
 * zombie keeps its group membership until it is reaped, which an orphan may
 * never be where PID 1 does not reap (a container's init), so a group of
 * zombies only is gone. Unknown states, and a group the signal reaches but
 * the listing does not show, count as live: never gone on a guess.
 *
 * @param {string[] | undefined} states
 */
export function liveMembers(states) {
  if (states === undefined || states.length === 0) return true;
  return states.some((state) => !state.startsWith("Z"));
}

/** The states of the members of process group `pgid` on this platform, or undefined where they cannot be listed. */
function memberStates(pgid) {
  if (process.platform === "linux") return procGroupStates(pgid);
  if (process.platform === "darwin") return psGroupStates(pgid);
  return undefined;
}

/**
 * What is left of POSIX process group `pgid`:
 *
 * - "gone": the group signal reaches no process (ESRCH);
 * - "zombies": it reaches one, and a scan of the members (liveMembers) shows
 *   zombies only;
 * - "live": anything else, an unknown state or another signal error included.
 *
 * "zombies" is not "gone". A scan reads the members one after another, so a
 * member can fork a child in the group and exit after the listing: its read
 * says it went, the child was never listed, and the zombies left make the
 * scan look ended. Only once SIGKILL has reached the group can nothing in it
 * still run to fork, so endProcessGroup trusts "zombies" only after it.
 *
 * On macOS the probe itself tells (noLiveTarget): a group of zombies only
 * answers it with EPERM, and one with a live member it may signal with
 * success. So there "zombies" needs an EPERM probe and then a scan of
 * zombies only, and a probe that succeeds is "live" whatever the scan says:
 * the kernel found a live member the scan may have missed.
 *
 * @param {number} pgid
 * @param {{ signal?: () => void, states?: () => string[] | undefined, platform?: string }} [io] for tests
 * @returns {"gone" | "zombies" | "live"}
 */
export function groupState(
  pgid,
  { signal = () => process.kill(-pgid, 0), states = () => memberStates(pgid), platform = process.platform } = {},
) {
  let reached = true;
  try {
    signal();
  } catch (error) {
    if (error?.code === "ESRCH") return "gone";
    if (!noLiveTarget(error, platform)) return "live";
    reached = false;
  }
  if (reached && platform === "darwin") return "live";
  return liveMembers(states()) ? "live" : "zombies";
}

/**
 * Whether a group signal's error says, on macOS, that the group exists but
 * held no live member the signal could be sent to. XNU's killpg1 passes over
 * zombies and counts only live members cansignal() allows; with none it
 * returns EPERM (ESRCH only when the group itself is gone). Seen on
 * macos-latest (Darwin 25): kill(-pgid, 0 | SIGTERM | SIGKILL) on a group of
 * zombies only gives EPERM, on a group with a live member of ours success.
 *
 * EPERM also comes when every live member is one this process may not signal
 * (another user's, as after sudo, or a MAC policy's). So it is never taken for
 * "gone" alone: after it the members are scanned, and such a member shows as
 * live. A SIGKILL that gets EPERM was delivered to no one: it is kept apart
 * from one that was (endProcessGroup's "unreached"). It confirms only when a
 * later probe is EPERM too and the scan shows zombies only; a later probe that
 * succeeds found a live member the SIGKILL never reached, which gets SIGKILL
 * again. On Linux a zombie-only group answers with success, so EPERM there
 * stays a refusal.
 *
 * @param {unknown} error
 * @param {string} platform
 */
function noLiveTarget(error, platform) {
  return platform === "darwin" && error?.code === "EPERM";
}

const wait = (ms) => new Promise((done) => setTimeout(done, ms));

/**
 * Ends POSIX process group `pgid`: SIGTERM, up to `termMs` for it to go,
 * then SIGKILL, up to `killMs`. "confirmed" once the group is gone, or once a
 * scan after SIGKILL shows zombies only. A scan of zombies only before SIGKILL
 * sends SIGKILL at once and looks again: it could have missed a member's
 * replacement (groupState), and a zombie-only group need not wait out SIGTERM.
 *
 * On macOS a SIGKILL answered with EPERM (noLiveTarget) reached no live
 * member, and is kept as "unreached", not as delivered. A "zombies" state
 * after it (on macOS an EPERM probe and a scan of zombies only) confirms. A
 * "live" state after it means the kernel found a live member that SIGKILL
 * never reached, so SIGKILL is sent again after the pause, within the
 * deadline: never at once, so it cannot spin.
 *
 * @param {number} pgid
 * @param {{ send?: (signal: string) => void, state?: () => "gone" | "zombies" | "live",
 *   pause?: (ms: number) => Promise<void>, termMs?: number, killMs?: number, platform?: string }} [io] for tests
 * @returns {Promise<"confirmed" | "unconfirmed">}
 */
export async function endProcessGroup(
  pgid,
  {
    send = (signal) => process.kill(-pgid, signal),
    state = () => groupState(pgid),
    pause = wait,
    termMs = 5_000,
    killMs = 10_000,
    platform = process.platform,
  } = {},
) {
  // How the last SIGKILL went: false (none, or refused), "delivered", or, on
  // macOS, "unreached" (EPERM: no live member it could reach). A refused
  // SIGKILL never makes a zombie-only state trustworthy.
  let killed = false;
  // Whether the immediate SIGKILL on a zombie-only scan has failed: it is not
  // tried again at once, only at the SIGKILL phase, so a denial cannot spin.
  let denied = false;
  /** Sends `name` to the group: "sent", "unreached" (SIGKILL on macOS), "gone" (ESRCH) or "failed". */
  const signal = (name) => {
    try {
      send(name);
    } catch (error) {
      if (error?.code === "ESRCH") return "gone";
      if (name === "SIGKILL" && noLiveTarget(error, platform)) {
        killed = "unreached";
        return "unreached";
      }
      if (name === "SIGKILL") killed = false;
      return "failed";
    }
    if (name === "SIGKILL") killed = "delivered";
    return "sent";
  };
  if (signal("SIGTERM") === "gone") return "confirmed";
  for (const [phase, ms] of [
    ["SIGTERM", termMs],
    ["SIGKILL", killMs],
  ]) {
    if (phase === "SIGKILL" && !killed && signal("SIGKILL") === "gone") return "confirmed";
    const deadline = Date.now() + ms;
    for (;;) {
      const left = state();
      if (left === "gone") return "confirmed";
      // A live member found after a SIGKILL that reached none: it gets SIGKILL after the pause.
      const again = left === "live" && killed === "unreached";
      if (left === "zombies") {
        if (killed) return "confirmed";
        if (!denied) {
          const sent = signal("SIGKILL");
          if (sent === "gone") return "confirmed";
          if (sent !== "failed") continue;
          denied = true;
        }
        // SIGKILL was refused: only the group seen gone confirms; this scan counts as live.
      }
      if (Date.now() >= deadline) break;
      await pause(50);
      if (again && signal("SIGKILL") === "gone") return "confirmed";
    }
  }
  return "unconfirmed";
}

/**
 * Ends POSIX process group `pgid` synchronously, on the way out of the
 * process (stopSync): SIGKILL, then up to `waitMs` for it to go. The rule is
 * endProcessGroup's: "confirmed" once the group is gone (ESRCH), or once a
 * scan after a SIGKILL that was sent shows zombies only. A SIGKILL that
 * failed for another reason (EPERM) confirms only a group seen gone, and
 * otherwise gives "unconfirmed" at once: nothing it could wait for would end.
 * On macOS EPERM is "unreached", as in endProcessGroup (noLiveTarget): a
 * "zombies" state after it (an EPERM probe and a scan of zombies only)
 * confirms, and a "live" one gets SIGKILL again after each sleep, within
 * `waitMs`.
 *
 * @param {number} pgid
 * @param {{ send?: (signal: string) => void, state?: () => "gone" | "zombies" | "live",
 *   sleep?: (ms: number) => void, waitMs?: number, platform?: string }} [io] for tests
 * @returns {"confirmed" | "unconfirmed"}
 */
export function killProcessGroupSync(
  pgid,
  {
    send = (signal) => process.kill(-pgid, signal),
    state = () => groupState(pgid),
    sleep = sleepSync,
    waitMs = 2_000,
    platform = process.platform,
  } = {},
) {
  /** SIGKILL to the group: "delivered", "unreached" (EPERM on macOS), "gone" (ESRCH) or "failed". */
  const kill = () => {
    try {
      send("SIGKILL");
    } catch (error) {
      if (error?.code === "ESRCH") return "gone";
      return noLiveTarget(error, platform) ? "unreached" : "failed";
    }
    return "delivered";
  };
  let killed = kill();
  for (let waited = 0; ; waited += 50) {
    if (killed === "gone") return "confirmed";
    // Refused: only the group seen gone confirms, and nothing is waited for.
    if (killed === "failed") return state() === "gone" ? "confirmed" : "unconfirmed";
    const left = state();
    if (left !== "live") return "confirmed";
    if (waited >= waitMs) return "unconfirmed";
    sleep(50);
    // A live member found after a SIGKILL that reached none gets SIGKILL now, after the sleep.
    if (killed === "unreached") killed = kill();
  }
}

/**
 * Starts `file prefix args` contained, and returns its handle at once:
 * `{ output(), exited, stop(), stopSync() }`. `exited` resolves, never
 * rejects, to `{ code, signal, timedOut, stopped, teardown }`, where
 * `teardown` is `"confirmed"` only once the whole tree is known to be gone:
 *
 * - Windows: the process is created in a kill-on-close Job Object (runInJob),
 *   whose one handle its launcher holds. The launcher ends the job when the
 *   process exits and exits itself only once the job is empty; it reports a
 *   job it could not empty with its exit code 3, which therefore counts as
 *   unconfirmed whatever printed it (an inner exit code 3 too: it fails
 *   closed). On the timeout or stop() the launcher is ended, which closes the
 *   job's handle and ends the tree; that counts as confirmed only once the
 *   launcher is seen to exit, within `goneMs`. Nothing is read from the
 *   child's output to decide.
 * - Elsewhere: it leads a process group of its own. When the leader exits
 *   (not when its streams close, which a descendant holding them would put
 *   off), on the timeout or on stop(), the group gets SIGTERM, then SIGKILL,
 *   and must be empty. The streams are then waited for, at most `streamsMs`.
 *
 * `job` and `jobOptions` (more runInJob options, such as a held teardown)
 * are for tests, and so is `timeoutFrom`: a promise after which the timeout
 * is armed, instead of at once. A test whose stand-in must have printed before
 * its run times out arms it from that, not from the start: on a loaded
 * Windows runner the job launcher alone can take longer than the timeout
 * before the stand-in exists (windows-latest). `timers` (setTimeout and
 * clearTimeout for that timeout only) is for tests on a virtual clock.
 */
export function startContained({
  file,
  prefix,
  args,
  cwd,
  env,
  timeoutMs,
  platform,
  goneMs = 10_000,
  streamsMs = 5_000,
  job = runInJob,
  jobOptions = {},
  timeoutFrom,
  timers = { setTimeout, clearTimeout },
}) {
  // The run's timeout: armed at once, or once `timeoutFrom` settles; never after it is disarmed.
  let timer;
  let disarmed = false;
  const arm = (fire) => {
    const start = () => {
      if (!disarmed) timer = timers.setTimeout(fire, timeoutMs);
    };
    if (timeoutFrom === undefined) start();
    else void Promise.resolve(timeoutFrom).then(start, start);
  };
  const disarm = () => {
    disarmed = true;
    timers.clearTimeout(timer);
  };
  let output = "";
  const keep = (chunk) => {
    if (output.length < OUTPUT_LIMIT) output += chunk;
  };
  let timedOut = false;
  let stopped = false;
  const result = (code, signal, teardown) => ({
    code: timedOut || stopped ? null : code,
    signal: timedOut || stopped ? null : signal,
    timedOut,
    stopped,
    teardown,
  });
  if (platform === "win32") {
    let launcher;
    let launcherGone = false;
    let jobSettled = false;
    let ending;
    // Whether the launcher has said the process itself exited, before it
    // empties the job (job-launch.ps1 -Notify): on the launcher's own stdout,
    // which no process in the job holds a handle to, apart from the run's
    // output, which reaches `keep` through the launcher's stderr.
    let notified = false;
    let notes = "";
    let markStreamsClosed;
    const streamsClosed = new Promise((done) => (markStreamsClosed = done));
    const notice = (chunk) => {
      notes += chunk;
      if (/^exited -?\d+\r?$/m.test(notes)) notified = true;
    };
    // Ends the launcher, and with its handle the job, and waits to see it go.
    const endJob = () =>
      (ending ??= (async () => {
        if (launcherGone) return "confirmed";
        launcher?.kill();
        const deadline = Date.now() + goneMs;
        while (!launcherGone && Date.now() < deadline) await wait(50);
        return launcherGone ? "confirmed" : "unconfirmed";
      })());
    let settle;
    const exited = new Promise((done) => {
      settle = done;
      const running = job({
        file,
        args: [...prefix, ...args],
        env,
        cwd,
        // This module keeps the time; the launcher's own bound is only a backstop.
        timeoutMs: timeoutMs + goneMs + 60_000,
        onLauncher: (spawned) => {
          launcher = spawned;
          spawned.once("exit", () => (launcherGone = true));
          // `close`: every stream of the launcher has ended, so all the run's
          // output has reached `keep`. Its `exit` can come before that.
          spawned.once("close", () => markStreamsClosed());
        },
        onOutput: keep,
        // The launcher's own notes are never printed.
        log: () => {},
        onNotify: notice,
        ...jobOptions,
      });
      arm(() => {
        timedOut = true;
        void endJob().then((teardown) => done(result(null, null, teardown)));
      });
      // runInJob also settles on a launcher error or its own watchdog, without
      // the launcher having exited: only the launcher's `exit` event (seen in
      // onLauncher) says it is gone and the job's handle with it.
      void running.then(async (code) => {
        disarm();
        jobSettled = true;
        if (ending !== undefined) done(result(code, null, await ending));
        else done(result(code, null, launcherGone && code !== 3 ? "confirmed" : "unconfirmed"));
      });
    });
    // Output still in the launcher's pipes when it exits arrives after its
    // `exit`: wait for its streams to close, at most `streamsMs` after the run
    // settles, before the output is read. Teardown stays the launcher's exit.
    const drain = exited.then(() => Promise.race([streamsClosed, wait(streamsMs)]));
    return {
      output: () => output,
      exited,
      drained: () => drain,
      // The process's own exit, as the launcher writes it, not the end of the
      // job's teardown; or the launcher being gone or settled.
      running: () => !launcherGone && !jobSettled && !notified,
      // Settles the run with what ending the launcher showed, whether or not
      // the launcher's own promise ever settles.
      stop: async () => {
        // Already over: the run keeps its own result. A process that has
        // exited while its launcher still empties the job is left to that
        // teardown, which the launcher bounds (teardownMs) and reports.
        if (launcherGone || (!jobSettled && notified)) return exited;
        disarm();
        // A job settled without its launcher's exit is ended all the same.
        if (!jobSettled) stopped = true;
        settle(result(null, null, await endJob()));
        return exited;
      },
      // On the way out of the process: the job's members end with its handle;
      // a moment for Windows to let go of their files before the folder goes.
      stopSync: () => {
        if (!launcherGone && launcher?.kill()) sleepSync(1_000);
      },
    };
  }
  const child = spawn(file, [...prefix, ...args], {
    cwd,
    env,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.setEncoding("utf8").on("data", keep);
  child.stderr.setEncoding("utf8").on("data", keep);
  const pgid = child.pid;
  let ending;
  const endGroup = () => (ending ??= (async () => (pgid === undefined ? "confirmed" : endProcessGroup(pgid)))());
  const streamsClosed = new Promise((done) => child.once("close", done));
  // Whether the leader itself is still running, apart from its group's
  // cleanup and its streams: a descendant can delay both well past its exit.
  let leaderGone = false;
  child.once("exit", () => (leaderGone = true));
  child.once("error", () => (leaderGone = true));
  const exited = new Promise((done) => {
    arm(() => {
      timedOut = true;
      void endGroup();
    });
    child.once("error", () => {
      disarm();
      done(result(null, null, "confirmed"));
    });
    child.once("exit", async (code, signal) => {
      disarm();
      // The leader is gone; whatever it left in its group goes now, whether
      // or not it still holds the streams.
      const teardown = await endGroup();
      const closed = await Promise.race([streamsClosed.then(() => true), wait(streamsMs).then(() => false)]);
      if (!closed) {
        child.stdout.destroy();
        child.stderr.destroy();
      }
      done(result(code, signal, teardown));
    });
  });
  return {
    output: () => output,
    exited,
    running: () => !leaderGone,
    // The exit handler already waits for the streams, bounded, before it settles.
    drained: () => exited,
    stop: async () => {
      // A leader that has already exited keeps its own exit status.
      if (!leaderGone) stopped = true;
      await endGroup();
      return exited;
    },
    stopSync: () => {
      if (pgid !== undefined) killProcessGroupSync(pgid);
    },
  };
}

/** A run's status in words, from its result alone: never its output. */
function statusOf(result) {
  const status = result.timedOut
    ? "timed out"
    : result.stopped
      ? "stopped"
      : result.signal
        ? `ended by ${result.signal}`
        : result.code === null
          ? "did not start"
          : `exit ${result.code}`;
  return result.teardown === "confirmed" ? status : `${status}, teardown unconfirmed`;
}

/**
 * The version OpenCode reports in `versionOutput` (`opencode --version`), if it
 * is a 1.x build; throws otherwise. The smoke test's adapter targets OpenCode
 * 1 (recommendedRange), and its credential is OpenCode 1's auth.json.
 */
export function opencodeV1Version(versionOutput) {
  const version = /\b(\d+)\.(\d+)\.(\d+)\b/.exec(versionOutput);
  if (version === null) throw new Error("opencode --version reported no version: refusing to give it the login");
  if (version[1] !== "1") {
    throw new Error(`the opencode on PATH reports ${version[0]}, not OpenCode 1.x: refusing to give it the login`);
  }
  return version[0];
}

/**
 * Every folder OpenCode 1.x reads configuration from, or installs into, for a
 * session in `project` whose worktree root is `worktree`
 * (ConfigPaths.directories, packages/opencode/src/config/paths.ts, v1.18.18):
 * Global.Path.config (XDG_CONFIG_HOME/opencode), each `.opencode` from the
 * project up to the worktree root, `.opencode` in Global.Path.home
 * (OPENCODE_TEST_HOME, else the OS home), and OPENCODE_CONFIG_DIR; with its
 * data, cache and state folders (packages/core/src/global.ts).
 */
export function opencodeV1Discovery({ env, project, worktree, platform = process.platform }) {
  const { dirname, join } = platform === "win32" ? win32 : posix;
  const read = (name) => readSetting(env, name, platform);
  const home = read("OPENCODE_TEST_HOME") ?? (platform === "win32" ? read("USERPROFILE") : read("HOME"));
  const walked = [];
  for (let dir = project; ; dir = dirname(dir)) {
    walked.push(join(dir, ".opencode"));
    if (dir === worktree || dirname(dir) === dir) break;
  }
  return [
    join(read("XDG_CONFIG_HOME"), "opencode"),
    join(read("XDG_DATA_HOME"), "opencode"),
    join(read("XDG_CACHE_HOME"), "opencode"),
    join(read("XDG_STATE_HOME"), "opencode"),
    ...walked,
    join(home, ".opencode"),
    ...(read("OPENCODE_CONFIG_DIR") ? [read("OPENCODE_CONFIG_DIR")] : []),
  ];
}

/** The live smoke homes of this process. */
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

/** Ends every live home's processes and removes the homes when the process exits or is interrupted. */
function arm() {
  if (armed) return;
  armed = true;
  // First of all exit listeners: the home's job launchers work in the tool
  // folder, so they must be ended before releaseToolFolderAtExit removes it,
  // and an earlier listener that throws would skip every later one.
  process.prependOnceListener("exit", disposeAll);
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
 * A smoke home for `harness`: a folder in the private root (privateRoot), a
 * launch in it (caseLaunch), a project folder, and the harness's settings
 * written there. Throws when {@link smokeAvailability} says it cannot run.
 *
 * - `environment(cwd, extra)`: the allowlisted child environment, checked
 *   (assertCaseLaunch).
 * - `run(command, args, { cwd, timeoutMs, extra })`: runs a program contained
 *   and resolves to `{ code, signal, timedOut, teardown, output }` once its
 *   tree is confirmed gone; `output` is for check() only.
 * - `start(command, args, { cwd, ready, readyMs, extra })`: starts a server
 *   and resolves once its output matches `ready`, with `{ match, stop }`; it
 *   is stopped, and the start refused, if it exits or times out first.
 * - `check(result, markers)`: `{ status, markers }`, whether each marker
 *   string is in the output, and the status in words; nothing of the output.
 * - `initRepository()`: `git init` in the project, refused unless git says
 *   the project is its worktree root.
 * - `withCredential(fn)`: writes the access-only login `select` takes from
 *   the account's file (0600 where the OS has modes), runs `fn`, then ends
 *   every process of the home and only then removes it, whatever `fn` does;
 *   throws when a process of the scope was not confirmed gone.
 * - `dispose()`: ends every process of the home and removes the folder.
 *
 * @param {keyof typeof SMOKE_HARNESSES} harness
 * @param {{ env?: Record<string, string | undefined>, platform?: string, home?: string, base?: string,
 *   print?: (line: string) => void }} [options]
 */
export function smokeHome(
  harness,
  {
    env = process.env,
    platform = process.platform,
    home = homedir(),
    base = tmpdir(),
    print = (line) => process.stderr.write(`${line}\n`),
    startProcess = startContained,
  } = {},
) {
  const available = smokeAvailability(harness, { env, platform, home });
  if (!available.run) throw new Error(`the ${harness} smoke test cannot run: ${available.reason}`);
  const plan = SMOKE_HARNESSES[harness];
  arm();
  const root = privateRoot({ base, platform });
  sweepStaleSmokeHomes(root);
  const scratch = mkdtempSync(join(root, `${SMOKE_PREFIX}${harness}-`));
  const running = new Set();
  const unconfirmed = [];
  const programs = new Map();
  let disposed = false;
  const smoke = {
    harness,
    root,
    scratch,
    project: join(scratch, "project"),
    launch: undefined,
    credentialTarget: undefined,
    environment,
    run,
    start,
    check,
    initRepository,
    prepareOpenCodeV1,
    withCredential,
    dispose,
  };
  live.add(smoke);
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
    if (plan.limit !== undefined) reportProfileLimit(plan.limit, smoke.project, print);
  } catch (error) {
    dispose();
    throw error;
  }
  return smoke;

  /**
   * The environment a child of this smoke home starts with in `cwd`: only
   * SYSTEM_NAMES and toolEnvironment()'s names from `env`, the names `keep`
   * passes, the launch's values, the harness's settings, Copilot's BYOK names
   * and `extra`; checked against the launch.
   */
  function environment(cwd = smoke.project, extra = {}) {
    const allowed = new Set([...SYSTEM_NAMES, ...plan.keep]);
    const base = { ...toolEnvironment(env), ...pick(env, (name) => allowed.has(name.toUpperCase()), platform) };
    const { env: child, expected } = caseEnvironment(
      smoke.launch,
      { ...plan.extra(smoke.launch.values), ...available.pass, ...extra },
      base,
    );
    assertCaseLaunch(smoke.launch, cwd, child, expected);
    return child;
  }

  function program(command, childEnv, cwd) {
    if (!programs.has(command)) programs.set(command, resolveCommand(command, { env: childEnv, cwd, platform }));
    return programs.get(command);
  }

  function contained(command, args, { cwd = smoke.project, timeoutMs, extra = {} }) {
    if (disposed) throw new Error("this smoke home was removed");
    const childEnv = environment(cwd, extra);
    const { file, prefix } = program(command, childEnv, cwd);
    const handle = startProcess({ file, prefix, args, cwd, env: childEnv, timeoutMs, platform });
    running.add(handle);
    void handle.exited.then((result) => {
      running.delete(handle);
      // A tree not known to be gone is kept against the credential's scope.
      if (result.teardown !== "confirmed") unconfirmed.push(handle);
    });
    return handle;
  }

  async function run(command, args, { cwd, timeoutMs = 280_000, extra } = {}) {
    const handle = contained(command, args, { cwd, timeoutMs, extra });
    const result = await handle.exited;
    // The last of the output can arrive after the run has settled: read it
    // once the streams have closed (bounded), never at the settle itself.
    await handle.drained?.();
    return { ...result, output: handle.output() };
  }

  /**
   * `ready` is matched against complete lines only (output up to its last
   * newline), so a line still being written, such as a port cut between two
   * writes, never matches. A child that has exited is refused before its
   * output is looked at, and one that reports ready must still be running
   * `settleMs` later. Whether it is running is the program's own exit
   * (`handle.running()`), not the end of its teardown, which a descendant
   * can delay past the settle.
   */
  async function start(
    command,
    args,
    { cwd, ready, readyMs = 60_000, settleMs = 1_500, timeoutMs = 30 * 60_000, extra } = {},
  ) {
    const handle = contained(command, args, { cwd, timeoutMs, extra });
    const deadline = Date.now() + readyMs;
    const refuse = async (why) => {
      const result = await handle.stop();
      throw new Error(`${command} ${why(result)}`);
    };
    for (;;) {
      if (!handle.running()) return refuse((result) => `exited (${statusOf(result)}) before it reported ready`);
      const output = handle.output();
      const match = ready.exec(output.slice(0, output.lastIndexOf("\n") + 1));
      if (match !== null) {
        await wait(settleMs);
        if (!handle.running()) {
          return refuse((result) => `exited (${statusOf(result)}) just after it reported ready`);
        }
        return { match, stop: () => handle.stop() };
      }
      if (Date.now() > deadline) return refuse(() => `was not ready within ${readyMs} ms`);
      await wait(100);
    }
  }

  function check(result, markers) {
    const output = result.output ?? "";
    return {
      status: statusOf(result),
      markers: Object.fromEntries(Object.entries(markers).map(([name, text]) => [name, output.includes(text)])),
    };
  }

  async function initRepository({ git = "git" } = {}) {
    const init = await run(git, ["init", "-q"], { timeoutMs: 60_000 });
    if (init.code !== 0 || init.teardown !== "confirmed") throw new Error(`git init failed (${statusOf(init)})`);
    if (!existsSync(join(smoke.project, ".git"))) throw new Error("git init made no .git in the smoke project");
    const top = await run(git, ["rev-parse", "--show-toplevel"], { timeoutMs: 60_000 });
    const reported = top.output.trim().split(/\r?\n/).pop() ?? "";
    let same = false;
    try {
      same = isAbsolute(reported) && canonicalPath(reported) === canonicalPath(smoke.project);
    } catch {
      same = false;
    }
    // A fixed reason and the status: what git printed is never put in an error.
    if (top.code !== 0 || top.teardown !== "confirmed" || !same) {
      throw new Error(`git does not report the smoke project as its worktree root (${statusOf(top)})`);
    }
  }

  /**
   * Before OpenCode 1.x gets the login: the project is its own verified Git
   * worktree root, so the `.opencode` walk stops there; every folder OpenCode
   * 1.x reads configuration from or installs into (opencodeV1Discovery) is in
   * the scratch home; and the `opencode` that will run (the same resolved
   * file every later run uses) reports a 1.x version.
   */
  async function prepareOpenCodeV1({ opencode = "opencode", git = "git" } = {}) {
    await initRepository({ git });
    const outside = opencodeV1Discovery({
      env: environment(),
      project: smoke.project,
      worktree: smoke.project,
      platform,
    }).filter((path) => {
      try {
        assertInside(path, scratch);
        return false;
      } catch {
        return true;
      }
    });
    if (outside.length > 0) {
      throw new Error(`OpenCode 1.x would read or install outside the smoke home: ${outside.join(", ")}`);
    }
    const version = await run(opencode, ["--version"], { timeoutMs: 120_000 });
    if (version.code !== 0 || version.teardown !== "confirmed") {
      throw new Error(`opencode --version failed (${statusOf(version)}): refusing to give it the login`);
    }
    return opencodeV1Version(version.output);
  }

  /** Ends every running process of the home; true when each tree is confirmed gone. */
  async function stopAll() {
    const results = await Promise.all([...running].map((handle) => handle.stop()));
    return results.every((result) => result.teardown === "confirmed");
  }

  /**
   * Writes the login `select` takes from the account's file (never the file
   * itself) where the harness reads it, runs `fn`, then ends every process
   * of the home and only then removes it. Throws, after removing it, when any
   * process started in this scope, finished or not, was not confirmed gone.
   */
  async function withCredential(fn) {
    if (disposed) throw new Error("this smoke home was removed");
    const target = smoke.credentialTarget;
    if (target !== undefined) {
      makeFolderInside(dirname(target), scratch);
      let selected;
      try {
        selected = plan.credential.select(readFileSync(available.source, "utf8"));
      } catch (error) {
        // The code only: the paths name the account's files.
        throw new Error(`could not read ${plan.credential.describe} (${error.code ?? "error"})`);
      }
      if (selected.skip !== undefined) throw new Error(`the ${harness} smoke test cannot run: ${selected.skip}`);
      try {
        writeFileSync(target, selected.contents, { flag: "wx", mode: 0o600 });
        if (platform !== "win32") chmodSync(target, 0o600);
      } catch (error) {
        throw new Error(`could not write the login into the smoke home (${error.code ?? "error"})`);
      }
    }
    const before = unconfirmed.length;
    try {
      return await fn();
    } finally {
      // Every process of the home ends, confirmed, before the login goes.
      const confirmed = (await stopAll()) && unconfirmed.length === before;
      if (target !== undefined) rmSync(target, { force: true, maxRetries: 5, retryDelay: 200 });
      if (!confirmed) {
        // eslint-disable-next-line no-unsafe-finally
        throw new Error("a smoke process outlived its run: its tree could not be confirmed gone");
      }
    }
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const handle of running) handle.stopSync();
    // Windows refuses to remove a file an ending process still holds.
    removeHeldFolderSync(scratch);
    live.delete(smoke);
  }
}
