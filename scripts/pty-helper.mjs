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
