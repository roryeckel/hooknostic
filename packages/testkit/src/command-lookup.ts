import { delimiter } from "node:path";

import { vi } from "vitest";

/** Every extension a stand-in may have, whatever the host's PATHEXT leaves out. */
const WINDOWS_PATHEXT = ".COM;.EXE;.BAT;.CMD";

/**
 * The variables that decide where a bare command name resolves, set so that
 * it resolves in `dir` alone: PATH is `dir` and nothing after it, so a name
 * `dir` lacks is not found rather than found on the host. On Windows, PATHEXT
 * lists `.CMD` and `.BAT`, so a script stand-in is found whatever the host's
 * says, and `NoDefaultCurrentDirectoryInExePath` keeps cmd.exe from trying
 * the current directory first. `which`, and so cross-spawn, still tries the
 * current directory first on Windows: a caller that resolves through it also
 * needs a working directory without the name.
 *
 * @throws if `dir` holds the PATH delimiter: as PATH it would be two or more
 * entries, the first of them a directory the host controls, which a temp
 * directory such as `/x/host:tmp` would make happen without anyone noticing.
 */
export function commandLookupIn(dir: string): Record<string, string> {
  if (dir.includes(delimiter)) {
    throw new Error(
      `commandLookupIn: ${JSON.stringify(dir)} holds the PATH delimiter ${JSON.stringify(delimiter)}, so as PATH ` +
        `it would also search ${JSON.stringify(dir.split(delimiter)[0])}; put stand-ins under a directory without it ` +
        `(TMPDIR, or TEMP on Windows)`,
    );
  }
  return process.platform === "win32"
    ? { PATH: dir, PATHEXT: WINDOWS_PATHEXT, NoDefaultCurrentDirectoryInExePath: "1" }
    : { PATH: dir };
}

/**
 * `env`, for a child process, with {@link commandLookupIn}'s variables. On
 * Windows, where names are case-insensitive, every spelling `env` has is
 * dropped first: a second spelling is a second variable, and which one a
 * lookup reads depends on the code doing it.
 */
export function withCommandLookupIn(dir: string, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const lookup = commandLookupIn(dir);
  const replaced = new Set(
    Object.keys(lookup).map((name) => (process.platform === "win32" ? name.toUpperCase() : name)),
  );
  const kept = Object.entries(env).filter(
    ([name]) => !replaced.has(process.platform === "win32" ? name.toUpperCase() : name),
  );
  return { ...Object.fromEntries(kept), ...lookup };
}

/**
 * {@link commandLookupIn} for this process, and every child that inherits
 * its environment, until `vi.unstubAllEnvs()`. Windows matches the names
 * case-insensitively, so each replaces the host's spelling.
 */
export function stubCommandLookupIn(dir: string): void {
  for (const [name, value] of Object.entries(commandLookupIn(dir))) vi.stubEnv(name, value);
}

/**
 * `value` as one word of a POSIX shell script, single-quoted so nothing in it
 * expands. A stand-in runs with its own directory as the whole PATH, so its
 * script names Node and any file by absolute path and otherwise uses shell
 * builtins alone: `dirname` and the like are not there to find.
 */
export function shellWord(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/**
 * `value` as one double-quoted word of a Windows batch file, `%` doubled so
 * nothing in it expands. A Windows path cannot hold a `"`. Only in a
 * {@link batchFile} is a `!` in it literal too.
 */
export function batchWord(value: string): string {
  return `"${value.replaceAll("%", "%%")}"`;
}

/**
 * A Windows batch file of `lines`, one command each, that first turns delayed
 * expansion off. Windows can turn it on for every cmd.exe (the
 * `DelayedExpansion` registry value, or `/v:on`), and then `!name!` expands
 * in every later line: in a {@link batchWord} path, where doubling `%` does
 * not help, and in the arguments `%*` passes on.
 */
export function batchFile(...lines: string[]): string {
  return ["@setlocal DisableDelayedExpansion", ...lines].map((line) => `${line}\r\n`).join("");
}
