// Removing environment variables by name, as the child that inherits the
// environment reads those names. On Windows names are case-insensitive: a child
// reading OPENAI_API_KEY gets an inherited `Openai_Api_Key`, so a variable is
// gone only once every spelling of its name is. Elsewhere another spelling is
// another variable, and names stay exact.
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
 * @returns {(name: string) => boolean}
 */
function nameTest(names, platform) {
  const folded = platform === "win32";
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
 * @param {{ except?: Iterable<string | RegExp>, platform?: string }} [options]
 *   `except` keeps what it matches even where `names` matches too; `platform`
 *   is whose rules apply, this process's by default.
 * @returns {Env}
 */
export function deleteNames(env, names, { except = [], platform = process.platform } = {}) {
  const removed = nameTest(names, platform);
  const kept = nameTest(except, platform);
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
 * @param {{ except?: Iterable<string | RegExp>, platform?: string }} [options]
 * @returns {Record<string, string | undefined>}
 */
export function withoutNames(env, names, options) {
  return deleteNames({ ...env }, names, options);
}

/**
 * Claude Code's Git Bash locator: where its Windows build finds a shell. It is
 * the host's configuration, which a harness on Windows may need, not a session's.
 */
const GIT_BASH_LOCATOR = "CLAUDE_CODE_GIT_BASH_PATH";

/**
 * A copy of `env` without the variables a Claude Code session hands the
 * processes it starts, so a harness started from inside one does not run as
 * its child: CLAUDECODE, AI_AGENT, TRACEPARENT, and every CLAUDE_* name but
 * the Git Bash locator, which stays on every platform (in any spelling on
 * Windows).
 *
 * @param {Record<string, string | undefined>} env
 * @param {{ platform?: string }} [options]
 * @returns {Record<string, string | undefined>}
 */
export function withoutClaudeSession(env, { platform = process.platform } = {}) {
  return withoutNames(env, ["CLAUDECODE", "AI_AGENT", "TRACEPARENT", /^CLAUDE_/], {
    except: [GIT_BASH_LOCATOR],
    platform,
  });
}

/**
 * Deletes from `env`, in place, every variable whose name starts CLAUDE and
 * every one `others` matches, and returns `env`: the wider filter some runners
 * apply for an enclosing Claude Code session. On Windows it keeps the Git Bash
 * locator, in any spelling. Elsewhere it deletes exactly what `/^CLAUDE/` and
 * `others` match, the locator included.
 *
 * @template {Record<string, string | undefined>} Env
 * @param {Env} env
 * @param {Iterable<string | RegExp>} [others]
 * @param {{ platform?: string }} [options]
 * @returns {Env}
 */
export function deleteClaudeNames(env, others = [], { platform = process.platform } = {}) {
  return deleteNames(env, [/^CLAUDE/, ...others], {
    except: platform === "win32" ? [GIT_BASH_LOCATOR] : [],
    platform,
  });
}
