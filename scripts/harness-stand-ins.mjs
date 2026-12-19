// Recording stand-ins for every harness the drift driver can start, for the
// tests that run the driver or its drives. A stand-in is a launcher this helper
// wrote inside the live run's folder and registered there by its real path
// (scripts/stand-in-run.mjs): the launch check (scripts/harness-launch.mjs)
// accepts nothing else, whatever a file is called or says.
import {
  chmodSync,
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  realpathSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";

import { batchFile, batchWord, shellWord } from "../packages/testkit/src/command-lookup.js";
import { grantRealHarness } from "./harness-launch.mjs";
import {
  fileIdentity,
  inPlace,
  liveStandInRun,
  registeredFolders,
  registeredStandIn,
  registeredStandIns,
  registerStandIn,
  sameIdentity,
  STAND_IN_RUN,
  standInEntry,
} from "./stand-in-run.mjs";

/**
 * Every harness binary scripts/drive-capture-session.mjs can start, its own
 * drives' and OpenCode v2's (.capture/opencode-v2/drive.mjs, `opencode` unless
 * HKN_OPENCODE_BINARY names one).
 */
export const DRIFT_HARNESS_BINARIES = Object.freeze(["claude", "codex", "copilot", "opencode", "pi"]);

const separatorOf = (platform) => (platform === "win32" ? ";" : ":");
const fold = (path, platform) => (platform === "win32" ? path.toLowerCase() : path);

/**
 * Writes into `folder`, which must lie inside the live run's folder
 * (standInTemp makes one), a launcher for each of `names` (every harness the
 * driver can start, by default) that runs `node <script> [name] <args>`: with
 * `withName`, the launcher's own name comes first. Each is registered as a
 * stand-in, unless `register` is false: a test's stand-in for an installed
 * harness. Returns the folder.
 *
 * @param {string} folder
 * @param {string} script
 * @param {{ names?: readonly string[], withName?: boolean, register?: boolean, platform?: string }} [options]
 */
export function writeStandIns(
  folder,
  script,
  { names = DRIFT_HARNESS_BINARIES, withName = false, register = true, platform = process.platform } = {},
) {
  mkdirSync(folder, { recursive: true });
  for (const name of names) {
    // Quoted as the testkit's command lookup quotes a launcher, so any path works.
    let launcher;
    if (platform === "win32") {
      const words = [process.execPath, script, ...(withName ? [name] : [])].map(batchWord).join(" ");
      launcher = join(folder, `${name}.cmd`);
      writeFileSync(launcher, batchFile(`@${words} %*`));
    } else {
      const words = [process.execPath, script, ...(withName ? [name] : [])].map(shellWord).join(" ");
      launcher = join(folder, name);
      writeFileSync(launcher, `#!/bin/sh\nexec ${words} "$@"\n`);
      chmodSync(launcher, 0o755);
    }
    if (register) registerStandIn(launcher);
  }
  return folder;
}

/** Registers launchers a test wrote itself, in the live run's folder, as stand-ins. */
export function registerStandIns(...files) {
  for (const file of files) registerStandIn(file);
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
  for (const folder of pathOf(env, platform).split(separatorOf(platform)).filter(Boolean)) {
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
 * default) resolves on `env`'s PATH first to a registered stand-in. `except`
 * names a harness a test deliberately runs for real.
 */
export function assertHarnessesShadowed(
  env,
  { names = DRIFT_HARNESS_BINARIES, except = [], platform = process.platform } = {},
) {
  // Without a live run nothing is a registered stand-in: say why, rather than
  // name each harness as if its launcher were the fault.
  const { problem } = liveStandInRun();
  if (problem !== undefined) {
    throw new Error(
      `A drive here could start a real harness: no stand-in can be recognised without a live stand-in run ` +
        `(${STAND_IN_RUN}): ${problem}.`,
    );
  }
  const problems = [];
  for (const name of names) {
    if (except.includes(name)) continue;
    const found = resolveOnPath(name, env, { platform });
    if (found === undefined) problems.push(`${name} resolves to nothing`);
    else if (registeredStandIn(found.file) === undefined) problems.push(`${name} resolves to ${found.file}`);
  }
  if (problems.length > 0) {
    throw new Error(
      `A drive here could start a real harness: ${problems.join("; ")}. ` +
        "Put a stand-in for every harness the driver can start first on PATH (scripts/harness-stand-ins.mjs).",
    );
  }
}

/**
 * Stand-ins for every harness the driver can start, in `folder` (inside the
 * live run's folder), running `script` (writeStandIns' options), put first on
 * this process's PATH, which every child inherits, and checked
 * (assertHarnessesShadowed). A harness named in `except` gets none. Returns a
 * function that restores the PATH.
 */
export function shadowHarnesses(folder, script, options = {}) {
  const except = options.except ?? [];
  const names = (options.names ?? DRIFT_HARNESS_BINARIES).filter((name) => !except.includes(name));
  writeStandIns(folder, script, { ...options, names });
  const saved = process.env.PATH;
  process.env.PATH = `${folder}${separatorOf(process.platform)}${saved ?? ""}`;
  assertHarnessesShadowed(process.env, options);
  return () => {
    process.env.PATH = saved;
  };
}

/**
 * `env` for a case that asks for the real `harness` by name: each PATH folder
 * the live run registered stand-ins in is replaced by a copy of those
 * registered launchers without that harness's, so the installed one resolves,
 * and the grant scripts/harness-launch.mjs honours while HOOKNOSTIC_PLAYBACK
 * selects its lane. A folder the run did not register is left as it is, never
 * read or copied. Every other harness stays a stand-in.
 */
export function withRealHarness(harness, env = process.env, { platform = process.platform } = {}) {
  const pathName = Object.keys(env).find((name) => name.toUpperCase() === "PATH") ?? "PATH";
  const ours = new Map(registeredFolders().map((folder) => [fold(folder, platform), folder]));
  const registered = registeredStandIns();
  const folders = (env[pathName] ?? "").split(separatorOf(platform)).map((entry) => {
    // A folder registered under the name given must be that folder, in place:
    // one a link or junction now leads elsewhere is refused, never followed.
    // Only a folder not registered by its given name is resolved (a system
    // link above it, as macOS's /var is).
    const given = entry === "" ? undefined : resolve(entry);
    let folder = given === undefined ? undefined : ours.get(fold(given, platform));
    if (folder !== undefined && !inPlace(folder, platform)) {
      throw new Error(
        `Refusing to copy the stand-ins of ${entry} for a case that asks for the real ${harness}: it is registered as ` +
          "a stand-in folder, but it is not the file that was registered (a link now leads elsewhere).",
      );
    }
    if (folder === undefined && given !== undefined) {
      let real;
      try {
        real = realpathSync.native(given);
      } catch {
        real = undefined;
      }
      folder = real === undefined ? undefined : ours.get(fold(real, platform));
    }
    if (folder === undefined) return entry;
    // A fresh folder for each call: every copy in it is created exclusively,
    // and a copy an earlier call registered is never overwritten.
    const without = mkdtempSync(`${folder}-without-${harness}-`);
    for (const file of registered.filter(
      (path) => fold(join(folder, basename(path)), platform) === fold(path, platform),
    )) {
      const name = basename(file);
      if (name === harness || name.toLowerCase().startsWith(`${harness.toLowerCase()}.`)) continue;
      // Only a stand-in still the file that was registered is copied. The
      // source is read once, through one descriptor: those bytes are checked
      // against its registered identity, and exactly those bytes are written,
      // through the copy's own new descriptor, whose identity (from fstat, and
      // the digest of the bytes written) is what the copy is registered with,
      // with the source's prefix. Nothing is read twice between the check and
      // the copy.
      const refuse = () =>
        new Error(
          `Refusing to copy ${file} for a case that asks for the real ${harness}: it is registered as a stand-in, ` +
            "but it is not the file that was registered.",
        );
      const entry = standInEntry(file);
      if (!entry?.same) throw refuse();
      const source = fileIdentity(entry.real, { bytes: true });
      if (!sameIdentity(entry.identity, source)) throw refuse();
      const copy = join(without, name);
      const fd = openSync(copy, "wx", source.mode);
      let written;
      try {
        let offset = 0;
        while (offset < source.bytes.length)
          offset += writeSync(fd, source.bytes, offset, source.bytes.length - offset);
        written = fstatSync(fd, { bigint: true });
      } finally {
        closeSync(fd);
      }
      if (String(written.size) !== source.size) {
        rmSync(copy, { force: true });
        throw refuse();
      }
      registerStandIn(copy, process.env, {
        prefix: entry.prefix,
        identity: { dev: String(written.dev), ino: String(written.ino), size: source.size, sha256: source.sha256 },
      });
    }
    return without;
  });
  return grantRealHarness(harness, { ...env, [pathName]: folders.join(separatorOf(platform)) });
}
