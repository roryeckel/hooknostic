import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { detectCommandVersion } from "@hooknostic/core";

import { batchFile, batchWord, shellWord, stubCommandLookupIn, withCommandLookupIn } from "./command-lookup.js";

const windows = process.platform === "win32";
/** The name every directory below answers to, each with its own version. */
const PROBE = "hooknostic-lookup-probe";
/** A name only the host's later PATH entry has. */
const ELSEWHERE = "hooknostic-lookup-elsewhere";

/** A command `name` in `dir` that prints `version`: as `.cmd`, `.bat` or a shell script. */
async function command(dir: string, name: string, version: string, extension: ".cmd" | ".bat" = ".cmd") {
  if (windows) await writeFile(join(dir, `${name}${extension}`), batchFile(`@echo ${name} ${version}`));
  else await writeFile(join(dir, name), `#!/bin/sh\necho ${name} ${version}\n`, { mode: 0o755 });
}

let root: string;
let only: string;
let later: string;
let cwd: string;
/**
 * What a host could have: PATH reaching `later`, and on Windows a PATHEXT
 * without `.CMD` and cmd.exe's default of trying the current directory first.
 */
let host: NodeJS.ProcessEnv;
const NO_CWD = "NODEFAULTCURRENTDIRECTORYINEXEPATH";
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "hooknostic-command-lookup-"));
  [only, later, cwd] = [join(root, "only"), join(root, "later"), join(root, "cwd")];
  await Promise.all([only, later, cwd].map((dir) => mkdir(dir)));
  await command(only, PROBE, "1.0.0");
  // `.bat`: what a host PATHEXT without `.CMD` still finds after skipping `only`'s stand-in.
  await command(later, PROBE, "2.0.0", ".bat");
  await command(later, ELSEWHERE, "2.0.0", ".bat");
  // What cmd.exe would run first by default, from its working directory.
  await command(cwd, PROBE, "3.0.0");
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !/^(path|pathext|nodefaultcurrentdirectoryinexepath)$/i.test(name)),
  );
  host = windows
    ? { ...inherited, PATH: `${only}${delimiter}${later}`, PATHEXT: ".EXE;.BAT" }
    : { ...inherited, PATH: `${only}${delimiter}${later}` };
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

/** What a child running `name` from `cwd` with `env` prints, as doctor's probe runs it; undefined when not found. */
function childRuns(name: string, env: NodeJS.ProcessEnv): string | undefined {
  try {
    return execFileSync(name, [], { cwd, env, shell: windows, encoding: "utf8", stdio: "pipe" }).trim();
  } catch {
    return undefined;
  }
}

describe("withCommandLookupIn", () => {
  it("resolves a child's bare name in the directory alone", () => {
    const env = withCommandLookupIn(only, host);
    expect(childRuns(PROBE, env)).toBe(`${PROBE} 1.0.0`);
    // Not found, rather than found later on the host's PATH.
    expect(childRuns(ELSEWHERE, env)).toBeUndefined();
  });

  it.runIf(windows)("keeps one spelling of each variable it sets", () => {
    const env = withCommandLookupIn(only, { ...host, Path: later, PathExt: ".EXE;.BAT" });
    for (const name of ["PATH", "PATHEXT", "NODEFAULTCURRENTDIRECTORYINEXEPATH"]) {
      expect(Object.keys(env).filter((key) => key.toUpperCase() === name)).toHaveLength(1);
    }
  });
});

describe("a directory whose name holds the PATH delimiter", () => {
  it("is refused, so no lookup reaches the directory its name begins with", async () => {
    // As PATH, <root>/host<delimiter>tmp is two entries: <root>/host, then tmp.
    const before = join(root, "host");
    const named = `${before}${delimiter}tmp`;
    await mkdir(before);
    await mkdir(named);
    await command(named, PROBE, "1.0.0");
    const marker = join(root, "sentinel-ran");
    if (windows)
      await writeFile(join(before, `${PROBE}.cmd`), batchFile(`@>>${batchWord(marker)} echo ran`, "@echo 9.9.9"));
    else
      await writeFile(join(before, PROBE), `#!/bin/sh\necho ran >> ${shellWord(marker)}\necho 9.9.9\n`, {
        mode: 0o755,
      });

    const refused: string[] = [];
    try {
      childRuns(PROBE, withCommandLookupIn(named, host));
    } catch (error) {
      refused.push(String(error));
    }
    try {
      stubCommandLookupIn(named);
      await detectCommandVersion(PROBE);
    } catch (error) {
      refused.push(String(error));
    }
    expect(existsSync(marker), "the sentinel ran").toBe(false);
    expect(refused).toEqual([expect.stringContaining("PATH delimiter"), expect.stringContaining("PATH delimiter")]);
  });
});

describe("words for a stand-in's script", () => {
  // What a temp directory or a Node install path could hold.
  const awkward = `it's $HOME "q" \`x\` \\n %PATH% !x!`;

  it.runIf(!windows)("keep a value literal in a POSIX shell script", () => {
    const printed = execFileSync("/bin/sh", ["-c", `printf '%s' ${shellWord(awkward)}`], { encoding: "utf8" });
    expect(printed).toBe(awkward);
  });

  it.runIf(windows)("keep a path literal in a batch file", async () => {
    const target = join(root, "a%PATH%b.txt");
    const script = join(root, "write.cmd");
    await writeFile(script, batchFile(`@>>${batchWord(target)} echo written`));
    execFileSync(process.env["ComSpec"] ?? "cmd.exe", ["/d", "/c", script], { cwd, stdio: "pipe" });
    expect(existsSync(target)).toBe(true);
  });

  it.runIf(windows)("keep a path literal in a batch file when cmd.exe expands !variables!", async () => {
    // Windows can turn delayed expansion on for every cmd.exe (the
    // DelayedExpansion registry value); /v:on does it here.
    const named = join(root, "host!HKN_TEST_SUFFIX!");
    const expanded = join(root, "host-expanded");
    await mkdir(named);
    await mkdir(expanded);
    const script = join(root, "write.cmd");
    await writeFile(script, batchFile(`@>>${batchWord(join(named, "probes.log"))} echo written`));
    execFileSync(process.env["ComSpec"] ?? "cmd.exe", ["/d", "/v:on", "/c", script], {
      cwd,
      env: { ...process.env, HKN_TEST_SUFFIX: "-expanded" },
      stdio: "pipe",
    });
    expect({
      literal: existsSync(join(named, "probes.log")),
      expanded: existsSync(join(expanded, "probes.log")),
    }).toEqual({ literal: true, expanded: false });
  });
});

describe("stubCommandLookupIn", () => {
  it("resolves this process's probes in the directory alone", async () => {
    for (const [name, value] of Object.entries(host)) if (/^path(ext)?$/i.test(name)) vi.stubEnv(name, value);
    for (const name of Object.keys(process.env)) if (name.toUpperCase() === NO_CWD) vi.stubEnv(name, undefined);
    const previous = process.cwd();
    process.chdir(cwd);
    try {
      stubCommandLookupIn(only);
      expect(await detectCommandVersion(PROBE)).toMatchObject({ installed: true, version: "1.0.0" });
      expect(await detectCommandVersion(ELSEWHERE)).toMatchObject({ installed: false });
    } finally {
      process.chdir(previous);
    }
  });
});
