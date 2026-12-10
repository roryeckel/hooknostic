// Recording stand-ins for every harness the drift driver can start, for the
// tests that run the driver or its drives. A test that runs a drive without one
// first on PATH would start whatever harness is installed: a real one, on a real
// account. scripts/harness-stand-ins.test.mjs pins that every such test file
// uses this module, and that its list is the driver's.
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";

import { batchFile, batchWord, shellWord } from "../packages/testkit/src/command-lookup.js";
import { grantRealHarness, isStandIn, STAND_IN_MARK } from "./harness-launch.mjs";

/**
 * Every harness binary scripts/drive-capture-session.mjs can start, its own
 * drives' and OpenCode v2's (.capture/opencode-v2/drive.mjs, `opencode` unless
 * HKN_OPENCODE_BINARY names one).
 */
export const DRIFT_HARNESS_BINARIES = Object.freeze(["claude", "codex", "copilot", "opencode", "pi"]);

/** The mark line a launcher carries, as a comment in its own language (harness-launch.mjs). */
const markLine = (platform) => (platform === "win32" ? `@rem ${STAND_IN_MARK}\r\n` : `# ${STAND_IN_MARK}\n`);

/**
 * Writes into `folder` a launcher for each of `names` (every harness the driver
 * can start, by default) that runs `node <script> [name] <args>`: with
 * `withName`, the launcher's own name comes first. Marks the folder as one of
 * stand-ins, and returns it.
 *
 * @param {string} folder
 * @param {string} script
 * @param {{ names?: readonly string[], withName?: boolean, platform?: string }} [options]
 */
export function writeStandIns(
  folder,
  script,
  { names = DRIFT_HARNESS_BINARIES, withName = false, mark = true, platform = process.platform } = {},
) {
  mkdirSync(folder, { recursive: true });
  for (const name of names) {
    // Quoted as the testkit's command lookup quotes a launcher, so any path works.
    if (platform === "win32") {
      const words = [process.execPath, script, ...(withName ? [name] : [])].map(batchWord).join(" ");
      writeFileSync(
        join(folder, `${name}.cmd`),
        `${batchFile(`@${words} %*`).replace(/\r?\n?$/, "\r\n")}${mark ? markLine(platform) : ""}`,
      );
    } else {
      const words = [process.execPath, script, ...(withName ? [name] : [])].map(shellWord).join(" ");
      const launcher = join(folder, name);
      writeFileSync(launcher, `#!/bin/sh\nexec ${words} "$@"\n${mark ? markLine(platform) : ""}`);
      chmodSync(launcher, 0o755);
    }
  }
  return folder;
}

/** `env`'s PATH, in whichever spelling it holds it. */
function pathOf(env, platform) {
  if (platform !== "win32") return env.PATH ?? "";
  return Object.entries(env).find(([name, value]) => name.toUpperCase() === "PATH" && value !== undefined)?.[1] ?? "";
}

/**
 * Where a command `name` resolves on `env`'s PATH, as a child started with
 * `env` would find it (on Windows each PATHEXT extension in each folder), or
 * undefined.
 */
export function resolveOnPath(name, env, { platform = process.platform } = {}) {
  const extensions =
    platform === "win32"
      ? (Object.entries(env).find(([key]) => key.toUpperCase() === "PATHEXT")?.[1] ?? ".COM;.EXE;.BAT;.CMD")
          .split(";")
          .filter(Boolean)
      : [""];
  const separator = platform === "win32" ? ";" : delimiter;
  for (const folder of pathOf(env, platform).split(separator).filter(Boolean)) {
    for (const extension of extensions) {
      const candidate = join(folder, `${name}${extension.toLowerCase()}`);
      if (existsSync(candidate)) return { folder, file: candidate };
      if (platform === "win32" && existsSync(join(folder, `${name}${extension}`))) {
        return { folder, file: join(folder, `${name}${extension}`) };
      }
    }
  }
  return undefined;
}

/**
 * Throws unless each of `names` (every harness the driver can start, by
 * default) resolves on `env`'s PATH first to a stand-in written by
 * writeStandIns. `except` names a harness a test deliberately runs for real,
 * such as Pi under HOOKNOSTIC_PLAYBACK=pi.
 */
export function assertHarnessesShadowed(
  env,
  { names = DRIFT_HARNESS_BINARIES, except = [], platform = process.platform } = {},
) {
  const problems = [];
  for (const name of names) {
    if (except.includes(name)) continue;
    const found = resolveOnPath(name, env, { platform });
    if (found === undefined) problems.push(`${name} resolves to nothing`);
    else if (!isStandIn(found.file)) problems.push(`${name} resolves to ${found.file}`);
  }
  if (problems.length > 0) {
    throw new Error(
      `A drive here could start a real harness: ${problems.join("; ")}. ` +
        "Put a stand-in for every harness the driver can start first on PATH (scripts/harness-stand-ins.mjs).",
    );
  }
}

/**
 * Stand-ins for every harness the driver can start, in `folder`, running
 * `script` (writeStandIns' options), put first on this process's PATH, which
 * every child inherits, and checked (assertHarnessesShadowed). A harness named
 * in `except`, which the test runs for real, gets none. Returns a function that
 * restores the PATH.
 */
export function shadowHarnesses(folder, script, options = {}) {
  const except = options.except ?? [];
  const names = (options.names ?? DRIFT_HARNESS_BINARIES).filter((name) => !except.includes(name));
  writeStandIns(folder, script, { ...options, names });
  const saved = process.env.PATH;
  process.env.PATH = `${folder}${process.platform === "win32" ? ";" : delimiter}${saved ?? ""}`;
  assertHarnessesShadowed(process.env, options);
  return () => {
    process.env.PATH = saved;
  };
}

/**
 * `env` for a case that asks for the real `harness` by name: every stand-in
 * folder on its PATH replaced by a copy without that harness's launcher, so
 * the installed one resolves, and the grant scripts/harness-launch.mjs honours
 * while HOOKNOSTIC_PLAYBACK selects its lane. Every other harness stays a stand-in.
 */
export function withRealHarness(harness, env = process.env, { platform = process.platform } = {}) {
  const pathName = Object.keys(env).find((name) => name.toUpperCase() === "PATH") ?? "PATH";
  const separator = platform === "win32" ? ";" : delimiter;
  const folders = (env[pathName] ?? "").split(separator).map((folder) => {
    if (folder === "" || !existsSync(folder) || !readdirSync(folder).some((name) => isStandIn(join(folder, name))))
      return folder;
    const without = `${folder}-without-${harness}`;
    mkdirSync(without, { recursive: true });
    for (const name of readdirSync(folder)) {
      if (name === harness || name.toLowerCase().startsWith(`${harness.toLowerCase()}.`)) continue;
      copyFileSync(join(folder, name), join(without, name));
    }
    return without;
  });
  return grantRealHarness(harness, { ...env, [pathName]: folders.join(separator) });
}

/**
 * Marks the launchers a test wrote itself in `folder` (each `.cmd` file on
 * Windows, each file with no extension elsewhere) as stand-ins: the mark goes
 * into each file's own content.
 */
export function markStandIns(folder, { platform = process.platform } = {}) {
  for (const name of readdirSync(folder)) {
    const isLauncher = platform === "win32" ? /\.cmd$/i.test(name) : !name.includes(".");
    if (!isLauncher) continue;
    const file = join(folder, name);
    const text = readFileSync(file, "utf8");
    if (!text.includes(STAND_IN_MARK))
      writeFileSync(file, `${text.replace(/\r?\n?$/, platform === "win32" ? "\r\n" : "\n")}${markLine(platform)}`);
  }
  return folder;
}
