// Removing environment variables by name, as the child that inherits the
// environment reads those names. On Windows names are case-insensitive: a child
// reading OPENAI_API_KEY gets an inherited `Openai_Api_Key`, so a variable is
// gone only once every spelling of its name is. Elsewhere another spelling is
// another variable, and names stay exact, unless a caller asks for
// `caseInsensitive` matching: every spelling on every platform. Windows
// always folds, whatever a caller asks, since its child reads every spelling
// as one name.
//
// Plain JavaScript with no dependencies, so the drift driver, the capture
// runners under .capture/ and the tests import it without a build step.

/**
 * A test of whether a variable name is one of `names` as a child on `platform`
 * reads it. A string is one whole name. A RegExp matches as written and, on
 * Windows, ignoring case as well; its `g` and `y` flags are dropped, so one
 * test does not move where the next starts.
 *
 * @param {Iterable<string | RegExp>} names
 * @param {string} platform
 * @param {boolean} [caseInsensitive] ignore case on POSIX too (Windows always does)
 * @returns {(name: string) => boolean}
 */
function nameTest(names, platform, caseInsensitive = false) {
  // Windows names are case-insensitive whatever a caller asks.
  const folded = platform === "win32" || caseInsensitive === true;
  const fold = (name) => (folded ? name.toUpperCase() : name);
  const exact = new Set();
  const patterns = [];
  for (const name of names) {
    if (typeof name === "string") {
      exact.add(fold(name));
    } else {
      const flags = name.flags.replace(/[gy]/g, "");
      patterns.push(new RegExp(name.source, folded && !flags.includes("i") ? `${flags}i` : flags));
    }
  }
  return (name) => exact.has(fold(name)) || patterns.some((pattern) => pattern.test(name));
}

/**
 * Deletes from `env`, in place, every variable `names` matches and `except`
 * does not, and returns `env`. `process.env` itself may be passed.
 *
 * @template {Record<string, string | undefined>} Env
 * @param {Env} env
 * @param {Iterable<string | RegExp>} names exact names, or patterns
 * @param {{ except?: Iterable<string | RegExp>, platform?: string, caseInsensitive?: boolean }} [options]
 *   `except` keeps what it matches even where `names` matches too; `platform`
 *   is whose rules apply, this process's by default; `caseInsensitive` matches
 *   names ignoring case on POSIX as well. Windows always ignores case: false
 *   there still removes every spelling.
 * @returns {Env}
 */
export function deleteNames(env, names, { except = [], platform = process.platform, caseInsensitive } = {}) {
  const removed = nameTest(names, platform, caseInsensitive);
  const kept = nameTest(except, platform, caseInsensitive);
  for (const name of Object.keys(env)) {
    if (removed(name) && !kept(name)) delete env[name];
  }
  return env;
}

/**
 * A copy of `env` without the variables `names` matches, other than those
 * `except` matches: {@link deleteNames} on a copy, so `env` is left as it was.
 * The copy keeps every other variable, spelled and ordered as in `env`.
 *
 * @param {Record<string, string | undefined>} env
 * @param {Iterable<string | RegExp>} names
 * @param {{ except?: Iterable<string | RegExp>, platform?: string, caseInsensitive?: boolean }} [options]
 * @returns {Record<string, string | undefined>}
 */
export function withoutNames(env, names, options) {
  return deleteNames({ ...env }, names, options);
}

/**
 * The model and cloud credentials the drift driver's `withoutCredentials()`
 * removes before it starts a harness (scripts/drive-capture-session.mjs), kept
 * here so a runner that cannot load the driver uses the same list.
 */
export const CREDENTIAL_NAMES = Object.freeze([
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "AZURE_OPENAI_API_KEY",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDE_CODE_USE_VERTEX",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "OPENAI_API_KEY",
  "OPENROUTER_API_KEY",
  "HARNESS_LLM_API_KEY",
  // A personal access token: the disabled-MCP runner removed it by name before
  // the shared list, and it holds a real credential on the owner's machine.
  "AI_PAT",
]);

/**
 * A name shaped like a secret: an API key, a token, a secret, a password, a
 * credential, an auth value (`npm_config__auth`, `..._AUTH_TOKEN`), or a
 * personal access token named as one (`AI_PAT`, `AZURE_DEVOPS_EXT_PAT`,
 * `PAT_...`). `_PAT` only at the end and `PAT_` only at the start: PATH and
 * PATHEXT do not match. A
 * runner whose child needs no secret at all removes every such name as well
 * as {@link CREDENTIAL_NAMES}: harnesses read credentials under names no list
 * keeps up with (pi 0.84.4 reads ANTHROPIC_OAUTH_TOKEN, GEMINI_API_KEY and
 * COPILOT_GITHUB_TOKEN among some forty, pi-ai dist/env-api-keys.js).
 */
export const CREDENTIAL_SHAPE = /KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|_AUTH|_PAT$|^PAT_/i;

/**
 * Names that select or locate credentials without holding one, so a credential
 * chain can reach outside a child's scratch folder through them: a profile, a
 * credentials or config file, a role, a token file, a container or metadata
 * endpoint, a cache or config directory. From pi 0.84.4's provider table
 * (pi-ai dist/env-api-keys.js) and the credential chains it ships, read in the
 * installed packages: @aws-sdk/credential-provider-* and @smithy/shared-ini-
 * file-loader and credential-provider-imds (AWS SDK v3), google-auth-library
 * and gcp-metadata. AWS_DEFAULT_PROFILE and AWS_SDK_LOAD_CONFIG (AWS CLI and
 * SDK v2), and AZURE_CONFIG_DIR (Azure CLI), are for other tools on the same
 * host; pi ships no Azure identity library. Names already matching
 * {@link CREDENTIAL_SHAPE} (AWS_WEB_IDENTITY_TOKEN_FILE,
 * AWS_CONTAINER_CREDENTIALS_*, GOOGLE_APPLICATION_CREDENTIALS, ...) are listed
 * anyway, so this list stands on its own.
 */
export const CREDENTIAL_SELECTORS = Object.freeze([
  // AWS SDK v3 profiles and files (shared-ini-file-loader), and older tools.
  "AWS_PROFILE",
  "AWS_DEFAULT_PROFILE",
  "AWS_CONFIG_FILE",
  "AWS_SHARED_CREDENTIALS_FILE",
  "AWS_SDK_LOAD_CONFIG",
  // Web identity (credential-provider-web-identity).
  "AWS_ROLE_ARN",
  "AWS_ROLE_SESSION_NAME",
  "AWS_WEB_IDENTITY_TOKEN_FILE",
  // Container credentials (credential-provider-http).
  "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
  "AWS_CONTAINER_CREDENTIALS_FULL_URI",
  "AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE",
  // Instance metadata (credential-provider-imds).
  "AWS_EC2_METADATA_SERVICE_ENDPOINT",
  "AWS_EC2_METADATA_SERVICE_ENDPOINT_MODE",
  "AWS_EC2_METADATA_DISABLED",
  "AWS_EC2_METADATA_V1_DISABLED",
  // Login cache (credential-provider-login).
  "AWS_LOGIN_CACHE_DIRECTORY",
  // Google: the credentials file, gcloud's config directory (where application
  // default credentials live), mTLS certificate config, the metadata server and
  // its detection, and the project pi requires before it treats Vertex as set up.
  "GOOGLE_APPLICATION_CREDENTIALS",
  "CLOUDSDK_CONFIG",
  "GOOGLE_API_CERTIFICATE_CONFIG",
  "GCE_METADATA_HOST",
  "GCE_METADATA_IP",
  "METADATA_SERVER_DETECTION",
  "GOOGLE_CLOUD_PROJECT",
  "GCLOUD_PROJECT",
  "GOOGLE_CLOUD_QUOTA_PROJECT",
  // Azure CLI configuration.
  "AZURE_CONFIG_DIR",
]);

/**
 * A copy of `env` for a child that needs no secret: without
 * {@link CREDENTIAL_NAMES}, any {@link CREDENTIAL_SHAPE} name,
 * {@link CREDENTIAL_SELECTORS}, and an enclosing Claude Code session's
 * variables ({@link withoutClaudeSession}), each in every spelling on Windows.
 * The drift driver's `withoutCredentials()` removes CREDENTIAL_NAMES and the
 * playback lane's strip (packages/cli/test/harness-playback.ts).
 *
 * @param {Record<string, string | undefined>} env
 * @param {{ platform?: string }} [options]
 * @returns {Record<string, string | undefined>}
 */
export function withoutSecrets(env, { platform = process.platform } = {}) {
  return withoutClaudeSession(
    withoutNames(env, [...CREDENTIAL_NAMES, CREDENTIAL_SHAPE, ...CREDENTIAL_SELECTORS], { platform }),
    { platform },
  );
}

/**
 * Claude Code's Git Bash locator: where its Windows build finds a shell. It is
 * the host's configuration, which a harness on Windows may need, not a session's.
 */
export const GIT_BASH_LOCATOR = "CLAUDE_CODE_GIT_BASH_PATH";

/**
 * What an enclosing agent session sets in the processes it starts, whatever
 * the harness: AI_AGENT names the agent, and TRACEPARENT carries its trace
 * context (W3C Trace Context). A harness started with either looks like a
 * child of that session. The shared builders of a harness's environment
 * remove both (.capture/README.md); scripts/isolated-launch.mjs removes them
 * too.
 *
 * @type {readonly string[]}
 */
export const SESSION_MARKERS = Object.freeze(["AI_AGENT", "TRACEPARENT"]);

/**
 * A copy of `env` without {@link SESSION_MARKERS}, every spelling on Windows,
 * and otherwise unchanged: what a runner hands a harness when it otherwise
 * passes this process's environment on, such as a `--version` read.
 *
 * @param {Record<string, string | undefined>} env
 * @param {{ platform?: string }} [options]
 * @returns {Record<string, string | undefined>}
 */
export function withoutSessionMarkers(env, { platform = process.platform } = {}) {
  return withoutNames(env, SESSION_MARKERS, { platform });
}

/**
 * A copy of `env` without the variables a Claude Code session hands the
 * processes it starts, so a harness started from inside one does not run as
 * its child: CLAUDECODE, AI_AGENT, TRACEPARENT, and every CLAUDE_* name but
 * the Git Bash locator, which stays on every platform (in any spelling on
 * Windows). `caseInsensitive` removes every spelling on POSIX too, as the
 * playback lane's Claude PTY drives and the Copilot surface probe ask; by
 * default POSIX names are exact, as the standalone capture runners have them.
 *
 * @param {Record<string, string | undefined>} env
 * @param {{ platform?: string, caseInsensitive?: boolean }} [options]
 * @returns {Record<string, string | undefined>}
 */
export function withoutClaudeSession(env, { platform = process.platform, caseInsensitive } = {}) {
  return withoutNames(env, ["CLAUDECODE", ...SESSION_MARKERS, /^CLAUDE_/], {
    except: [GIT_BASH_LOCATOR],
    platform,
    caseInsensitive,
  });
}

/**
 * Deletes from `env`, in place, every variable whose name starts CLAUDE, an
 * enclosing agent session's markers AI_AGENT and TRACEPARENT, and every one
 * `others` matches, and returns `env`: the wider filter some runners apply for
 * an enclosing Claude Code session. It keeps the Git Bash locator on every
 * platform, in any spelling on Windows, as {@link withoutClaudeSession} does.
 * Names are exact on POSIX, or every spelling of each with `caseInsensitive`.
 *
 * @template {Record<string, string | undefined>} Env
 * @param {Env} env
 * @param {Iterable<string | RegExp>} [others]
 * @param {{ platform?: string, caseInsensitive?: boolean }} [options]
 * @returns {Env}
 */
export function deleteClaudeNames(env, others = [], { platform = process.platform, caseInsensitive } = {}) {
  return deleteNames(env, [/^CLAUDE/, ...SESSION_MARKERS, ...others], {
    except: [GIT_BASH_LOCATOR],
    platform,
    caseInsensitive,
  });
}
