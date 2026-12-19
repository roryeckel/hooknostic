// The launches and environments the skill-directory runners hand a harness,
// kept apart from the runners, which start one as soon as they are imported,
// so a test can build them (scripts/codex-runner-launches.test.mjs,
// scripts/session-markers.test.mjs).
import { constants, copyFileSync, existsSync, lstatSync, unlinkSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";

import { withoutSessionMarkers } from "../../scripts/environment-names.mjs";
import { assertInside, canonicalPath, caseLaunch } from "../../scripts/isolated-launch.mjs";

/**
 * Throws unless `state`, one arm's run folder, is where the comparison put it,
 * judged from `root` alone, never from `state` itself. `root` is the
 * comparison's fresh run folder, given as its canonical path, which the
 * runner took once when it made the folder.
 *
 * - `state` must be `<root>/<name>`, written so.
 * - It must not be a link or junction.
 * - Its canonical location, whatever lies on the way, must be exactly
 *   `<root>/<name>`.
 *
 * So an arm folder redirected elsewhere is refused, even though its own
 * contents would all resolve inside it.
 *
 * @param {string} root
 * @param {string} state
 */
export function assertArm(root, state) {
  if (!isAbsolute(root) || canonicalPath(root) !== root) throw new Error(`the comparison root ${root} is not canonical`);
  if (dirname(state) !== root) throw new Error(`${state} is not an arm folder directly in ${root}`);
  if (existsSync(state) && lstatSync(state).isSymbolicLink())
    throw new Error(`the arm folder ${state} is a link or junction`);
  const real = canonicalPath(state);
  if (real !== join(root, basename(state))) throw new Error(`the arm folder ${state} resolves to ${real}, not into ${root}`);
}

/**
 * compare-codex-paths.mjs's launch for the arm `<root>/<name>`
 * (scripts/isolated-launch.mjs). The arm is first checked against the
 * comparison's root ({@link assertArm}), and the launch is bounded by the arm
 * alone. It has:
 *
 * - a home, application data, temp, git and XDG folders in `<arm>/launch`;
 * - CODEX_HOME = `<arm>/codex-home`;
 * - no inherited credential (by name, shape or selector), OPENAI_*, CODEX_*
 *   setting, or enclosing session's AI_AGENT and TRACEPARENT;
 * - and, as this runner always dropped them, no inherited HKN_* name.
 *
 * A start in another arm's folder, or a CODEX_HOME there, is refused: the
 * paid comparison copies a login into each arm's home. The runner adds its
 * own settings to each start. The result carries `arm`: `{ root, state }`.
 *
 * @param {string} root
 * @param {string} name
 * @param {string} [home]
 */
export function compareLaunch(root, name, home = join(root, name, "codex-home")) {
  const state = join(root, name);
  assertArm(root, state);
  const launch = caseLaunch({
    scratch: state,
    caseRoot: join(state, "launch"),
    set: { CODEX_HOME: home },
    drop: [/^HKN_/i],
  });
  return { ...launch, arm: { root, state } };
}

/**
 * Copies the login `source` to `<home>/auth.json` for the arm of `launch`
 * ({@link compareLaunch}), runs `use()`, and removes that copy, never any
 * other file.
 *
 * - The arm ({@link assertArm}) and the destination (inside the arm) are
 *   checked immediately before the copy, and again immediately before the
 *   removal.
 * - Only a copy this call made is removed. A login already at the destination
 *   is never replaced: the copy is exclusive (COPYFILE_EXCL), and this throws
 *   before `use()` starts. A refused copy removes nothing.
 * - A destination that no longer resolves inside the arm by the removal, or a
 *   home that no longer resolves to the directory it was at the copy (even
 *   another directory inside the arm), is left alone, and this throws: the
 *   file there is not the one this call made.
 *
 * @template T
 * @param {{ arm: { root: string, state: string } }} launch
 * @param {string} source
 * @param {string} home
 * @param {() => Promise<T>} use
 * @returns {Promise<T>}
 */
export async function withTemporaryLogin(launch, source, home, use) {
  const { root, state } = launch.arm;
  const destination = join(home, "auth.json");
  const check = () => {
    assertArm(root, state);
    assertInside(destination, state);
  };
  check();
  // The home as it is now, by its canonical location: the removal must find
  // the same directory, not merely one inside the arm.
  const homeReal = canonicalPath(home);
  // Never over a login already there: that one is not this call's to replace
  // or remove, so the session does not start.
  try {
    copyFileSync(source, destination, constants.COPYFILE_EXCL);
  } catch (error) {
    if (error?.code === "EEXIST")
      throw new Error(`refusing to use ${destination}: a login is already there, and this run did not put it there`);
    throw error;
  }
  try {
    return await use();
  } finally {
    check();
    const now = canonicalPath(home);
    if (now !== homeReal) {
      throw new Error(
        `${home} now resolves to ${now}, not ${homeReal}: the temporary login made at ${join(homeReal, "auth.json")} was left in place, and nothing was removed`,
      );
    }
    if (existsSync(destination)) unlinkSync(destination);
  }
}

/**
 * control-codex-execution.mjs's launch in its run folder `root`: as
 * {@link compareLaunch}, with its folders in `<root>/launch`, and HKN_* names
 * kept, as they always have been there.
 *
 * @param {string} root
 * @param {string} home
 */
export function controlLaunch(root, home) {
  return caseLaunch({ scratch: root, caseRoot: join(root, "launch"), set: { CODEX_HOME: home } });
}

/**
 * drive.mjs's claude mode, which runs Claude Code as the account on purpose,
 * login included: `base` (this process's environment) without an enclosing
 * agent session's AI_AGENT and TRACEPARENT, otherwise as it is.
 *
 * @param {Record<string, string | undefined>} base
 * @param {{ platform?: string }} [options]
 */
export function accountEnvironment(base, { platform = process.platform } = {}) {
  return withoutSessionMarkers(base, { platform });
}
