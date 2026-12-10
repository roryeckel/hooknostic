// What .capture/pi/probe-sessions.mjs decides before it starts pi
// (.capture/pi/probe-sessions-runner.mjs): `--scratch` and `--runs` operands
// never name a session, every name a child gets is set once in any spelling,
// a home or state location outside the scratch folder is refused, a
// committed record is written whole and never replaced, and a library's
// child sees the isolated environment (.capture/README.md).
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  assertInside,
  childEnvironment,
  parseSessionArguments,
  sessionEnvironment,
  withProcessEnvironment,
  writeNewRecord,
} from "../.capture/pi/probe-sessions-runner.mjs";

const tempDirs = [];
const tempDir = (prefix) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const SESSIONS = {
  basic: {},
  continuation: {},
  "stop-prevent-rpc": { named: true },
  "stop-prevent-tui": { named: true },
};
const labels = (parsed) => parsed.selected.map(([label]) => label);

describe("parseSessionArguments", () => {
  it("takes --scratch and its operand out before reading sessions, in any position", () => {
    // The folder is named like a session: it must not select one.
    const first = parseSessionArguments(["--scratch", "stop-prevent-tui", "stop-prevent-rpc"], SESSIONS);
    expect(first.scratch).toBe(resolve("stop-prevent-tui"));
    expect(labels(first)).toEqual(["stop-prevent-rpc"]);
    const last = parseSessionArguments(["stop-prevent-rpc", "--scratch", "basic"], SESSIONS);
    expect(last.scratch).toBe(resolve("basic"));
    expect(labels(last)).toEqual(["stop-prevent-rpc"]);
  });

  it("takes --runs and its count out, and refuses a count that is not a positive integer", () => {
    const parsed = parseSessionArguments(["--runs", "3", "basic"], SESSIONS);
    expect(parsed.runs).toBe(3);
    expect(labels(parsed)).toEqual(["basic"]);
    for (const bad of [["--runs"], ["--runs", "0"], ["--runs", "2.5"], ["--runs", "basic"]]) {
      expect(() => parseSessionArguments(bad, SESSIONS), bad.join(" ")).toThrow("--runs takes a positive integer");
    }
  });

  it("runs only the unscoped sessions by default, and needs --scratch for a scoped one", () => {
    expect(labels(parseSessionArguments([], SESSIONS))).toEqual(["basic", "continuation"]);
    expect(() => parseSessionArguments(["stop-prevent-rpc"], SESSIONS)).toThrow("needs --scratch");
    expect(() => parseSessionArguments(["stop-prevent-rpc", "stop-prevent-tui"], SESSIONS)).toThrow("need --scratch");
    expect(() => parseSessionArguments(["--evidence", "basic"], SESSIONS)).toThrow("--evidence needs");
  });

  it("refuses an unknown session or option", () => {
    expect(() => parseSessionArguments(["nope"], SESSIONS)).toThrow("Unknown session: nope");
    expect(() => parseSessionArguments(["--scratc", "x", "basic"], SESSIONS)).toThrow("Unknown option: --scratc");
  });
});

describe("sessionEnvironment", () => {
  // Spellings a Windows child reads as the names the runner sets or owns.
  const inherited = {
    PATH: "/bin",
    UserProfile: "/inherited/profile",
    Home: "/inherited/home",
    Hkn_Capture_Dir: "/inherited/captured",
    hkn_pi_probe: "mutate-input",
    HKN_OBSERVE_FILE: "/inherited/observe",
    Hooknostic_Playback_Trace: "/inherited/trace",
    HOOKNOSTIC_PLAYBACK_EFFECTS: "handler-error",
    Pi_Offline: "0",
    Git_Dir: "/inherited/.git",
    GIT_CONFIG_GLOBAL: "/inherited/gitconfig",
  };
  const set = {
    HKN_CAPTURE_DIR: "/scratch/case/captured",
    HKN_PI_PROBE: "tee",
    HOOKNOSTIC_PLAYBACK_TRACE: "/scratch/case/project/hook-trace.jsonl",
  };
  const spellingsOf = (env, name) => Object.keys(env).filter((key) => key.toUpperCase() === name);

  it("sets each name once on Windows, and keeps no inherited HKN_, HOOKNOSTIC_, PI_ or GIT_ name", () => {
    const env = sessionEnvironment(inherited, "/scratch/case", set, { platform: "win32" });
    for (const name of ["HOME", "USERPROFILE", "PI_OFFLINE", ...Object.keys(set)]) {
      expect(spellingsOf(env, name), name).toEqual([name]);
    }
    expect(env).toMatchObject({ ...set, HOME: "/scratch/case", USERPROFILE: "/scratch/case", PI_OFFLINE: "1" });
    const families = Object.keys(env).filter((name) => /^(?:HKN_|HOOKNOSTIC_|PI_|GIT_)/i.test(name));
    expect(families.sort()).toEqual(
      [...Object.keys(set), "PI_CODING_AGENT_DIR", "PI_OFFLINE", "PI_SKIP_VERSION_CHECK"].sort(),
    );
    expect(env.PATH).toBe("/bin");
  });

  it("removes only the exact names elsewhere, where another spelling is another variable", () => {
    const env = sessionEnvironment(inherited, "/scratch/case", set, { platform: "linux" });
    expect(env).toMatchObject({ Home: "/inherited/home", Git_Dir: "/inherited/.git", ...set });
    expect(env.HKN_OBSERVE_FILE).toBeUndefined();
    expect(env.GIT_CONFIG_GLOBAL).toBeUndefined();
    expect(env.HOOKNOSTIC_PLAYBACK_EFFECTS).toBeUndefined();
  });

  it("gives git and taskkill the same isolation, with nothing set", () => {
    const env = childEnvironment(inherited, "/scratch/git", { platform: "win32" });
    expect(env).toMatchObject({ HOME: "/scratch/git", USERPROFILE: "/scratch/git" });
    expect(Object.keys(env).filter((name) => /^(?:HKN_|HOOKNOSTIC_|GIT_)/i.test(name))).toEqual([]);
  });
});

describe("assertInside", () => {
  it("accepts a session whose locations and working folder lie in the boundary", () => {
    const scratch = tempDir("hkn-pi-sessions-test-");
    const root = join(scratch, "case");
    const env = sessionEnvironment({}, root, { HKN_CAPTURE_DIR: join(root, "captured") });
    expect(() => assertInside(scratch, env, [join(root, "project")])).not.toThrow();
  });

  it("refuses a home, a state location or a working folder outside it, a sibling sharing its prefix included", () => {
    const parent = tempDir("hkn-pi-sessions-test-");
    const scratch = join(parent, "scratch");
    mkdirSync(scratch);
    const root = join(scratch, "case");
    const inside = sessionEnvironment({}, root, { HKN_CAPTURE_DIR: join(root, "captured") });
    expect(() => assertInside(scratch, { ...inside, HOME: join(parent, "scratch-other") })).toThrow(/HOME/);
    expect(() => assertInside(scratch, { ...inside, HKN_CAPTURE_DIR: parent })).toThrow(/HKN_CAPTURE_DIR/);
    expect(() => assertInside(scratch, { ...inside, PI_CODING_AGENT_DIR: join(root, "..", "..", "agent") })).toThrow(
      /PI_CODING_AGENT_DIR/,
    );
    expect(() => assertInside(scratch, inside, [parent])).toThrow(/working folder/);
  });

  it("reads a Windows name in any spelling", () => {
    const scratch = tempDir("hkn-pi-sessions-test-");
    expect(() => assertInside(scratch, { UserProfile: tmpdir() }, [], { platform: "win32" })).toThrow(/UserProfile/);
  });
});

describe("writeNewRecord", () => {
  it("writes a record where none is, leaving nothing staged beside it", () => {
    const dir = join(tempDir("hkn-pi-record-test-"), "evidence");
    const path = join(dir, "0.84.4.json");
    writeNewRecord(path, "{}\n");
    expect(readFileSync(path, "utf8")).toBe("{}\n");
    expect(readdirSync(dir)).toEqual(["0.84.4.json"]);
  });

  it("never replaces or touches an existing record", () => {
    const dir = tempDir("hkn-pi-record-test-");
    const path = join(dir, "0.84.4.json");
    writeFileSync(path, "committed\n");
    expect(() => writeNewRecord(path, "new\n")).toThrow("Refusing to replace");
    expect(readFileSync(path, "utf8")).toBe("committed\n");
    expect(readdirSync(dir)).toEqual(["0.84.4.json"]);
  });
});

describe("withProcessEnvironment", () => {
  it("starts a library's child, which inherits process.env, in the given environment, and restores it", async () => {
    const saved = process.env;
    const home = tempDir("hkn-pi-env-test-");
    const env = childEnvironment(process.env, home);
    const seen = await withProcessEnvironment(env, () =>
      spawnSync(
        process.execPath,
        ["-e", "process.stdout.write(String(process.env.HKN_CAPTURE_DIR) + '|' + process.env.USERPROFILE)"],
        {
          encoding: "utf8",
        },
      ),
    );
    expect(seen.stdout).toBe(`undefined|${home}`);
    expect(process.env).toBe(saved);
    await expect(
      withProcessEnvironment(env, () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(process.env).toBe(saved);
    expect(existsSync(home)).toBe(true);
  });
});
