// Why node-pty cannot start a terminal, for pty-host.mjs to report before it
// tries and after it fails. Reports paths, modes and existence only: never an
// environment value. The same check as the pi capture runner's
// .capture/pi/pty-helper.mjs (a sibling branch); see docs/testing.md,
// "node-pty on macOS".
//
// On macOS, node-pty 1.1.0 does not start the terminal's process itself. It
// posix_spawn()s its `spawn-helper` binary on an absolute path
// (src/unix/pty.cc, pty_posix_spawn: `posix_spawn(pid, argv[0], ...)`,
// argv[0] = the helper), and the helper then chdir()s to the working folder
// and execvp()s the command (src/unix/spawn-helper.cc), exiting 1 if either
// fails. So "posix_spawnp failed." is about the helper alone, not the command,
// its folder or PATH. pty.cc throws it without the errno.
//
// node-pty 1.1.0 publishes prebuilds/darwin-{arm64,x64}/spawn-helper with tar
// mode 0644 (1.2.0-beta.19 packs 0755), and its install script
// (scripts/prebuild.js) only checks the prebuild folder exists before
// skipping `node-gyp rebuild`. pnpm keeps the tarball's mode, so a fresh
// install has a helper posix_spawn refuses (EACCES).
import { accessSync, constants, existsSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { release as osRelease } from "node:os";
import { dirname, isAbsolute, resolve } from "node:path";

const requireFromCli = createRequire(new URL("../packages/cli/package.json", import.meta.url));

/** The node-pty package folder, as the repository loads it (from packages/cli). */
export function nodePtyRoot() {
  return dirname(requireFromCli.resolve("node-pty/package.json"));
}

/**
 * The spawn-helper node-pty runs, found the way node-pty 1.1.0 finds it:
 * lib/unixTerminal.js resolves `native.dir + "/spawn-helper"` against lib/,
 * where `native.dir` is the folder lib/utils.js loadNativeModule("pty") loaded
 * pty.node from (build/Release, build/Debug, then prebuilds/<platform>-<arch>).
 */
export function spawnHelperPath(root = nodePtyRoot()) {
  const { loadNativeModule } = createRequire(resolve(root, "package.json"))("./lib/utils.js");
  return resolve(root, "lib", loadNativeModule("pty").dir, "spawn-helper");
}

const octal = (mode) => `0${(mode & 0o7777).toString(8)}`;

/**
 * Why a spawn-helper with stat `mode` (undefined: missing) cannot be started,
 * or undefined. Only the mode: whether this user may run it is
 * {@link spawnHelperCheck}'s.
 */
export function spawnHelperProblem(path, mode) {
  if (mode === undefined) return `node-pty's spawn-helper is missing: ${path}`;
  if ((mode & 0o111) === 0) {
    return (
      `node-pty's spawn-helper is not executable (mode ${octal(mode)}): ${path}. ` +
      "node-pty 1.1.0 publishes its macOS prebuilds' spawn-helper as 0644 and its install script does not " +
      'set a mode, so posix_spawn refuses it and node-pty reports "posix_spawnp failed.". ' +
      `Make it executable (chmod +x "${path}") or install a node-pty that ships it executable (1.2.0-beta packs 0755).`
    );
  }
  return undefined;
}

/**
 * Why node-pty cannot start its spawn-helper here, or undefined. Only macOS
 * runs one: Linux uses forkpty and Windows ConPTY. `platform` and `root` are
 * for tests that simulate a Mac.
 */
export function spawnHelperCheck({ platform = process.platform, root } = {}) {
  if (platform !== "darwin") return undefined;
  let path;
  try {
    path = spawnHelperPath(root);
  } catch (error) {
    return `node-pty's native module did not load, so its spawn-helper cannot be located: ${error.message}`;
  }
  const problem = spawnHelperProblem(path, existsSync(path) ? statSync(path).mode : undefined);
  if (problem !== undefined) return problem;
  try {
    accessSync(path, constants.X_OK);
  } catch (error) {
    return `node-pty's spawn-helper is not executable by this user (mode ${octal(statSync(path).mode)}, ${error.code}): ${path}`;
  }
  return undefined;
}

/** A path's state, for a report: exists, and what it is. */
function describePath(path) {
  if (!existsSync(path)) return "does not exist";
  const stat = statSync(path);
  return `exists, ${stat.isDirectory() ? "a folder" : "a file"}, mode ${octal(stat.mode)}`;
}

/**
 * What a failed pty.spawn had to work with: the command, the working folder,
 * and on macOS the helper. Paths and modes only, no environment value.
 */
export function spawnFailureDetails({ command, cwd, platform = process.platform, root }) {
  const lines = [
    `file: ${command} (${isAbsolute(command) ? describePath(command) : "not absolute: looked up on the PTY's PATH"})`,
    `working folder: ${cwd ?? `${process.cwd()} (the host's own)`} (${describePath(cwd ?? process.cwd())})`,
  ];
  if (platform === "darwin") {
    try {
      const helper = spawnHelperPath(root);
      lines.push(`spawn-helper: ${helper} (${describePath(helper)})`);
    } catch (error) {
      lines.push(`spawn-helper: not located (${error.message})`);
    }
    lines.push("errno: not reported (node-pty 1.1.0 throws without posix_spawn's return value)");
  }
  return lines.join("\n");
}

/**
 * Whether node-pty's kill lists the console's processes through the
 * program's own pid: Windows with ConPTY, which node-pty 1.1.0 uses, when a
 * spawn gives no `useConpty` or `useConptyDll` (pty-host.mjs gives neither),
 * from Windows build 18309 on (lib/windowsPtyAgent.js, `_getWindowsBuildNumber`,
 * read from os.release() the same way). There a kill forks the console-list
 * agent for the program's pid. Under winpty (older builds) the kill lists the
 * console through winpty's own agent pid, so it can still reach processes
 * after the program has gone; on Linux and macOS the kill is a signal to the
 * program's pid.
 *
 * @param {{ platform?: string, release?: string }} [options]
 */
export function killListsConsoleByProgramPid({ platform = process.platform, release = osRelease() } = {}) {
  if (platform !== "win32") return false;
  const version = /(\d+)\.(\d+)\.(\d+)/.exec(release);
  return version !== null && Number.parseInt(version[3], 10) >= 18309;
}

/**
 * Whether process `pid` is confirmed gone: only a probe that fails with ESRCH
 * says so. Success, EPERM or any other error is no proof. `kill` is for
 * tests.
 *
 * @param {number} pid
 * @param {(pid: number, signal: number) => unknown} [kill]
 */
export function confirmedGone(pid, kill = (target, signal) => process.kill(target, signal)) {
  try {
    kill(pid, 0);
    return false;
  } catch (error) {
    return error?.code === "ESRCH";
  }
}

/**
 * On Windows, makes `childProcess.fork` (the module object,
 * `require("node:child_process")`) default `windowsHide` to true, and returns
 * it. Elsewhere it returns the module unchanged.
 *
 * Why: on Windows the pty host is started detached (pty-process.mjs), which
 * libuv does with DETACHED_PROCESS, so the host has no console. node-pty
 * (1.1.0, lib/windowsPtyAgent.js, _getConsoleProcessList) forks its
 * console-list agent from the host with no options when a terminal is killed.
 * A console program started by a process without a console is given a new
 * console; with Windows Terminal as the default terminal, that was a visible
 * window on every kill. Hidden (SW_HIDE), no window shows. Installed before
 * node-pty loads; node-pty reads `fork` from this same module object at each
 * call. Should node-pty stop starting the agent with `fork`, this no longer
 * applies, and the windows need counting again (docs/testing.md, "What a
 * detached host changes on a desktop").
 *
 * The arguments reach Node's own `fork` as given, so Node validates them as it
 * always does, except that an options object (or the missing options of a
 * valid call, `undefined` or `null`) without `windowsHide` gets
 * `windowsHide: true`.
 *
 * @template {{ fork: Function }} ChildProcess
 * @param {ChildProcess} childProcess
 * @param {{ platform?: string }} [options]
 * @returns {ChildProcess}
 */
export function hideForkedConsoles(childProcess, { platform = process.platform } = {}) {
  if (platform !== "win32") return childProcess;
  const fork = childProcess.fork;
  childProcess.fork = function forkHidden(...given) {
    // fork(modulePath[, args][, options]), as Node reads it: options second
    // when the second argument is a non-array object, else third.
    const second = given[1];
    const isOptions = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
    const at = isOptions(second) ? 1 : second === undefined || second === null || Array.isArray(second) ? 2 : -1;
    // Anything else (a string where args go, say) is Node's to refuse.
    if (at !== -1) {
      const options = given[at];
      // No options: undefined, or null, which Node also reads as none.
      if (options === undefined || options === null) given[at] = { windowsHide: true };
      else if (isOptions(options) && !("windowsHide" in options)) given[at] = { ...options, windowsHide: true };
    }
    return fork.apply(this, given);
  };
  return childProcess;
}
