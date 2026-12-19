import { Buffer } from "node:buffer";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterAll, expect, it } from "vitest";

import { runCaptureArgs } from "../.capture/pi/run-capture-args.mjs";
import { runProcess, startModelPlayback } from "../packages/cli/test/harness-playback.js";
import { batchFile, batchWord, shellWord, withCommandLookupIn } from "../packages/testkit/src/command-lookup.js";
import { shadowHarnesses, withRealHarness } from "./harness-stand-ins.mjs";
import { standInTemp } from "./stand-in-run.mjs";

// Every harness the driver can start has a stand-in first on this process's
// PATH, which every drive here inherits (scripts/harness-stand-ins.mjs). Pi
// runs for real only in the three playback cases, each of which grants it by
// name (withRealHarness); the launch check allows that while HOOKNOSTIC_PLAYBACK
// selects the pi lane (scripts/harness-launch.mjs).
const standIns = standInTemp("pi-drift-stand-ins-");
writeFileSync(
  join(standIns, "stand-in.mjs"),
  'process.stderr.write("a harness stand-in: no real harness runs here\\n");\nprocess.exit(1);\n',
);
const restorePath = shadowHarnesses(join(standIns, "bin"), join(standIns, "stand-in.mjs"));
afterAll(() => {
  restorePath();
  rmSync(standIns, { recursive: true, force: true });
});
import { withoutNames } from "./environment-names.mjs";

const driver = fileURLToPath(new URL("./drive-capture-session.mjs", import.meta.url));
const captureDriver = fileURLToPath(new URL("../.capture/pi/run-capture.mjs", import.meta.url));
// The supported Node 22 floor needs an explicit opt-in for the drivers' TS imports.
const nodeArgs = ["--experimental-strip-types"];
const run = (env, ...args) =>
  spawnSync(process.execPath, [...nodeArgs, driver, "pi", ...args], { env, encoding: "utf8", timeout: 150_000 });

it.each([
  [[], { probe: "tee", scratch: undefined }],
  [["block-bash"], { probe: "block-bash", scratch: undefined }],
  // Resolved against the folder the runner started in, as isolated-pi.mjs reads it.
  [["block-bash", "--scratch", "dir"], { probe: "block-bash", scratch: resolve("dir") }],
  [["--scratch", "dir", "block-bash"], { probe: "block-bash", scratch: resolve("dir") }],
])("reads the capture runner's probe and --scratch from %j", (argv, expected) => {
  expect(runCaptureArgs(argv)).toEqual(expected);
});

it("refuses a --scratch without its folder", () => {
  expect(() => runCaptureArgs(["tee", "--scratch"])).toThrow("--scratch needs a folder");
});

/**
 * A stand-in `pi` in `<root>/bin`, which records its arguments and working
 * folder in its HKN_CAPTURE_DIR, and the environment that makes the capture
 * runner find it and nothing else.
 */
function piStandIn(root) {
  const bin = join(root, "bin");
  const agentDir = join(root, "pi-home");
  mkdirSync(bin);
  mkdirSync(agentDir);
  writeFileSync(
    join(agentDir, "models.json"),
    JSON.stringify({ providers: { "ollama-localhost": { models: [{ id: "deepseek-v4.1-flash:cloud" }] } } }),
  );
  const stub = join(bin, "record-argv.mjs");
  writeFileSync(
    stub,
    'import { lstatSync, readdirSync, writeFileSync } from "node:fs"; writeFileSync(process.env.HKN_CAPTURE_DIR + "/argv.json", JSON.stringify(process.argv.slice(2))); writeFileSync(process.env.HKN_CAPTURE_DIR + "/cwd.txt", process.cwd()); writeFileSync(process.env.HKN_CAPTURE_DIR + "/env.json", JSON.stringify({ agent: process.env.PI_CODING_AGENT_DIR, home: process.env.HOME, userprofile: process.env.USERPROFILE, modelsLink: lstatSync(process.env.PI_CODING_AGENT_DIR + "/models.json").isSymbolicLink(), agentFiles: readdirSync(process.env.PI_CODING_AGENT_DIR, { recursive: true }).map((name) => name.replaceAll("\\\\", "/")).sort() })); process.exit(Number(process.env.HKN_FAKE_EXIT ?? 0));\n',
  );
  // `bin` is the whole PATH: Node and the recorder by absolute path, and
  // shell builtins only (no `dirname`).
  if (process.platform === "win32") {
    writeFileSync(join(bin, "pi.cmd"), batchFile(`@${batchWord(process.execPath)} ${batchWord(stub)} %*`));
  } else {
    const launcher = join(bin, "pi");
    writeFileSync(launcher, `#!/bin/sh\nexec ${shellWord(process.execPath)} ${shellWord(stub)} "$@"\n`);
    chmodSync(launcher, 0o755);
  }
  // Its stand-in alone: prepended to the host's PATH, a lookup that skips it
  // (a PATHEXT without .CMD) runs the installed Pi instead. The homes stand for
  // the account's, in `<root>/account`, which holds a Pi folder of its own.
  const account = join(root, "account");
  mkdirSync(join(account, ".pi", "agent"), { recursive: true });
  writeFileSync(join(account, ".pi", "agent", "models.json"), readFileSync(join(agentDir, "models.json")));
  return withCommandLookupIn(bin, {
    ...withoutNames(process.env, ["HOME", "USERPROFILE", "PI_CODING_AGENT_DIR", "HKN_PI_CAPTURE_PROFILE"]),
    HOME: account,
    USERPROFILE: account,
    HKN_PI_CAPTURE_PROFILE: agentDir,
  });
}

it("refuses to run Pi without a capture profile, or with the account's own", () => {
  const root = mkdtempSync(join(tmpdir(), "hooknostic-pi-capture-profile-"));
  try {
    const records = join(root, "records");
    const env = { ...piStandIn(root), HKN_CAPTURE_DIR: records };
    const capture = [...nodeArgs, captureDriver, "tee", "--scratch", join(root, "scratch")];
    for (const profile of [undefined, join(root, "account", ".pi", "agent")]) {
      const result = spawnSync(process.execPath, capture, {
        cwd: root,
        encoding: "utf8",
        timeout: 10_000,
        env: {
          ...withoutNames(env, ["HKN_PI_CAPTURE_PROFILE"]),
          ...(profile ? { HKN_PI_CAPTURE_PROFILE: profile } : {}),
        },
      });
      expect(existsSync(join(records, "argv.json")), `Pi ran with profile ${profile}`).toBe(false);
      expect(result.status, result.stdout + result.stderr).not.toBe(0);
      expect(result.stderr).toContain("HKN_PI_CAPTURE_PROFILE");
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("runs Pi on a copy of the capture profile, in a home of its own", () => {
  const root = mkdtempSync(join(tmpdir(), "hooknostic-pi-capture-home-"));
  try {
    const records = join(root, "records");
    const env = { ...piStandIn(root), HKN_CAPTURE_DIR: records };
    const result = spawnSync(
      process.execPath,
      [...nodeArgs, captureDriver, "tee", "--scratch", join(root, "scratch")],
      {
        cwd: root,
        encoding: "utf8",
        timeout: 10_000,
        env,
      },
    );
    expect(result.status, result.stdout + result.stderr).toBe(0);
    const seen = JSON.parse(readFileSync(join(records, "env.json"), "utf8"));
    for (const path of [seen.agent, seen.home, seen.userprofile]) {
      expect(path).toBeTypeOf("string");
      expect([join(root, "pi-home"), join(root, "account")]).not.toContain(path);
      expect(path.startsWith(join(root, "account"))).toBe(false);
    }
    // A copy, gone with the run; the profile itself is as it was.
    expect(existsSync(dirname(seen.agent))).toBe(false);
    expect(readdirSync(join(root, "pi-home"))).toEqual(["models.json"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("never replaces an earlier run's records", () => {
  const root = mkdtempSync(join(tmpdir(), "hooknostic-pi-capture-records-"));
  try {
    const records = join(root, "records");
    mkdirSync(records);
    writeFileSync(join(records, "earlier.jsonl"), "{}\n");
    const result = spawnSync(
      process.execPath,
      [...nodeArgs, captureDriver, "tee", "--scratch", join(root, "scratch")],
      {
        cwd: root,
        encoding: "utf8",
        timeout: 10_000,
        env: { ...piStandIn(root), HKN_CAPTURE_DIR: records },
      },
    );
    expect(existsSync(join(records, "argv.json")), "Pi ran into an earlier run's records").toBe(false);
    expect(result.status, result.stdout + result.stderr).not.toBe(0);
    expect(readFileSync(join(records, "earlier.jsonl"), "utf8")).toBe("{}\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// Profiles reached through links: synthetic ones under the test's own folder,
// never the account's. A junction on Windows, and a folder symlink everywhere
// the host lets this process make one.
const folderLinks = process.platform === "win32" ? ["junction", "dir"] : ["dir"];

// What a host that cannot make a link says: Windows without the symlink
// privilege (EPERM), and a file system or platform without links. Any other
// error is the test's own failure, not a reason to skip.
const NO_LINKS_HERE = new Set(["EPERM", "EACCES", "ENOTSUP", "ENOSYS"]);

/** Links `path` to `target`, or says why this host cannot. */
function link(target, path, type) {
  try {
    symlinkSync(target, path, type);
    return undefined;
  } catch (error) {
    if (!NO_LINKS_HERE.has(error?.code)) throw error;
    return `this host cannot make a ${type} link (${error.code})`;
  }
}

/** Every regular file under `root`, by relative path, with its bytes. */
function contents(root) {
  const files = {};
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) {
      const path = join(entry.parentPath, entry.name);
      files[relative(root, path)] = readFileSync(path).toString("base64");
    }
  }
  return files;
}

/** The capture runner's compaction probe, which rewrites its copy of models.json. */
function compactionRun(root, env) {
  return spawnSync(
    process.execPath,
    [...nodeArgs, captureDriver, "compact-cancel", "--scratch", join(root, "scratch")],
    {
      cwd: root,
      encoding: "utf8",
      timeout: 10_000,
      env,
    },
  );
}

// it.for, not it.each: only it.for hands the test its context, which ctx.skip needs.
it.for(folderLinks)("refuses a profile that is a %s link into the account's Pi folder", (type, ctx) => {
  const root = mkdtempSync(join(tmpdir(), "hooknostic-pi-capture-linked-profile-"));
  try {
    const records = join(root, "records");
    const env = { ...piStandIn(root), HKN_CAPTURE_DIR: records };
    const account = join(root, "account");
    const before = contents(account);
    const profile = join(root, "profile-link");
    const unavailable = link(join(account, ".pi", "agent"), profile, type);
    if (unavailable) ctx.skip(unavailable);
    const result = compactionRun(root, { ...env, HKN_PI_CAPTURE_PROFILE: profile });
    expect(existsSync(join(records, "argv.json")), "Pi ran on the account's own folder").toBe(false);
    expect(result.status, result.stdout + result.stderr).not.toBe(0);
    expect(result.stderr).toContain("overlaps the account's own Pi folder");
    expect(contents(account)).toEqual(before);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it.for(folderLinks)("refuses a profile folder that is a %s link out of the profile", (type, ctx) => {
  const root = mkdtempSync(join(tmpdir(), "hooknostic-pi-capture-escaping-folder-"));
  try {
    const records = join(root, "records");
    const env = { ...piStandIn(root), HKN_CAPTURE_DIR: records };
    const outside = join(root, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "auth.json"), '{"token":"not-the-profile-s"}\n');
    const unavailable = link(outside, join(root, "pi-home", "extensions"), type);
    if (unavailable) ctx.skip(unavailable);
    const result = compactionRun(root, env);
    expect(existsSync(join(records, "argv.json")), "Pi ran on a profile that leads outside it").toBe(false);
    expect(result.status, result.stdout + result.stderr).not.toBe(0);
    expect(result.stderr).toContain("leads outside the profile");
    expect(contents(outside)).toEqual({
      "auth.json": Buffer.from('{"token":"not-the-profile-s"}\n').toString("base64"),
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * A preload for the capture runner that writes each path it lists, reads,
 * stats or copies from to `<dir>/access.log` (fs's own functions, so named
 * imports see them too), and the reader of that log.
 */
function accessRecorder(dir) {
  const log = join(dir, "access.log");
  const preload = join(dir, "record-access.mjs");
  writeFileSync(
    preload,
    `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { resolve } from "node:path";
const fd = fs.openSync(${JSON.stringify(log)}, "a");
for (const name of ["readdirSync", "readFileSync", "copyFileSync", "cpSync", "statSync", "lstatSync", "opendirSync"]) {
  const original = fs[name];
  fs[name] = function (path, ...rest) {
    if (typeof path === "string") fs.writeSync(fd, resolve(path) + "\\n");
    return original.call(this, path, ...rest);
  };
}
syncBuiltinESMExports();
`,
  );
  return {
    preload: pathToFileURL(preload).href,
    read: () => (existsSync(log) ? readFileSync(log, "utf8").split(/\r?\n/).filter(Boolean) : []),
  };
}

const fold = (path) => (process.platform === "win32" ? path.toLowerCase() : path);

// A profile that holds the account's ~/.pi would copy it: refused before the
// profile is walked, so nothing under it is even listed. The home is a
// stand-in's, in the test's own folder.
it.each([
  ["the home folder", (root) => join(root, "account")],
  ["a folder above the home", (root) => root],
])("refuses a profile that holds the account's Pi folder: %s", (_, choose) => {
  const base = mkdtempSync(join(tmpdir(), "hooknostic-pi-capture-holds-account-"));
  try {
    const root = join(base, "fixture");
    const out = join(base, "out");
    const temp = join(out, "temp");
    mkdirSync(root);
    mkdirSync(temp, { recursive: true });
    const records = join(out, "records");
    const env = piStandIn(root);
    const profile = choose(root);
    // A models.json of its own, so a runner that walked it would reach the copy and Pi.
    writeFileSync(join(profile, "models.json"), readFileSync(join(root, "pi-home", "models.json")));
    const recorder = accessRecorder(out);
    const result = spawnSync(
      process.execPath,
      ["--import", recorder.preload, ...nodeArgs, captureDriver, "compact-cancel", "--scratch", join(out, "scratch")],
      {
        cwd: out,
        encoding: "utf8",
        timeout: 10_000,
        env: { ...env, HKN_PI_CAPTURE_PROFILE: profile, HKN_CAPTURE_DIR: records, TMPDIR: temp, TEMP: temp, TMP: temp },
      },
    );
    const ran = existsSync(join(records, "env.json"))
      ? JSON.parse(readFileSync(join(records, "env.json"), "utf8")).agentFiles
      : undefined;
    expect(ran, "Pi ran on a copy of the profile holding these").toBeUndefined();
    expect(result.status, result.stdout + result.stderr).not.toBe(0);
    expect(result.stderr).toContain("overlaps the account's own Pi folder");
    expect(readdirSync(temp), "a run folder was made").toEqual([]);
    const pi = join(root, "account", ".pi");
    const tops = [resolve(pi), realpathSync.native(pi)].map(fold);
    // The folder itself too: listing it is reading it. (Its location is found
    // with existsSync and realpath, which the recorder leaves alone.)
    const touched = recorder
      .read()
      .filter((path) => tops.some((top) => fold(path) === top || fold(path).startsWith(top + sep)));
    expect(touched, "the runner read under the account's Pi folder").toEqual([]);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

it.for(folderLinks)("accepts a profile that is a %s link to a folder apart from the account's", (type, ctx) => {
  const root = mkdtempSync(join(tmpdir(), "hooknostic-pi-capture-disjoint-link-"));
  try {
    const records = join(root, "records");
    const env = piStandIn(root);
    const profile = join(root, "profile-link");
    const unavailable = link(join(root, "pi-home"), profile, type);
    if (unavailable) ctx.skip(unavailable);
    const result = compactionRun(root, { ...env, HKN_CAPTURE_DIR: records, HKN_PI_CAPTURE_PROFILE: profile });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(JSON.parse(readFileSync(join(records, "env.json"), "utf8")).agentFiles).toEqual([
      "models.json",
      "settings.json",
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("refuses a models.json that links outside the profile, and leaves the file it names as it was", (ctx) => {
  const root = mkdtempSync(join(tmpdir(), "hooknostic-pi-capture-escaping-file-"));
  try {
    const records = join(root, "records");
    const env = { ...piStandIn(root), HKN_CAPTURE_DIR: records };
    const outside = join(root, "outside");
    mkdirSync(outside);
    const models = join(root, "pi-home", "models.json");
    writeFileSync(join(outside, "models.json"), readFileSync(models));
    rmSync(models);
    const unavailable = link(join(outside, "models.json"), models, "file");
    if (unavailable) ctx.skip(unavailable);
    const before = contents(outside);
    const result = compactionRun(root, env);
    expect(existsSync(join(records, "argv.json")), "Pi ran on a profile that leads outside it").toBe(false);
    expect(result.status, result.stdout + result.stderr).not.toBe(0);
    expect(result.stderr).toContain("leads outside the profile");
    expect(contents(outside)).toEqual(before);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("copies a models.json linked inside the profile as a regular file, and leaves the original as it was", (ctx) => {
  const root = mkdtempSync(join(tmpdir(), "hooknostic-pi-capture-inner-link-"));
  try {
    const records = join(root, "records");
    const env = { ...piStandIn(root), HKN_CAPTURE_DIR: records };
    const profile = join(root, "pi-home");
    const models = join(profile, "models.json");
    mkdirSync(join(profile, "shared"));
    writeFileSync(join(profile, "shared", "models.json"), readFileSync(models));
    rmSync(models);
    const unavailable = link(join(profile, "shared", "models.json"), models, "file");
    if (unavailable) ctx.skip(unavailable);
    const before = contents(profile);
    const result = compactionRun(root, env);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    // Pi saw its own rewritten copy, a regular file, and the profile kept its bytes.
    expect(JSON.parse(readFileSync(join(records, "env.json"), "utf8")).modelsLink).toBe(false);
    expect(contents(profile)).toEqual(before);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("removes its run folder when a step after making it fails", () => {
  const root = mkdtempSync(join(tmpdir(), "hooknostic-pi-capture-cleanup-"));
  try {
    const temp = join(root, "temp");
    mkdirSync(temp);
    // A --scratch that is a file: making it fails after the run folder exists.
    const scratch = join(root, "scratch");
    writeFileSync(scratch, "");
    const result = spawnSync(process.execPath, [...nodeArgs, captureDriver, "tee", "--scratch", scratch], {
      cwd: root,
      encoding: "utf8",
      timeout: 10_000,
      env: { ...piStandIn(root), HKN_CAPTURE_DIR: join(root, "records"), TMPDIR: temp, TEMP: temp, TMP: temp },
    });
    expect(result.status, result.stdout + result.stderr).not.toBe(0);
    expect(result.stderr).toContain("EEXIST");
    expect(readdirSync(temp)).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("resolves a relative HKN_CAPTURE_DIR where the runner starts, not in --scratch", () => {
  const root = mkdtempSync(join(tmpdir(), "hooknostic-pi-capture-relative-"));
  try {
    const result = spawnSync(process.execPath, [...nodeArgs, captureDriver, "tee", "--scratch", "scratch"], {
      cwd: root,
      encoding: "utf8",
      timeout: 10_000,
      env: { ...piStandIn(root), HKN_CAPTURE_DIR: "records" },
    });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    // Pi ran in the --scratch folder, and its tee wrote where the runner was asked to.
    // By real location: Pi reports its cwd resolved, and on macOS the temp folder is a symlink's target.
    expect(realpathSync.native(readFileSync(join(root, "records", "cwd.txt"), "utf8"))).toBe(
      realpathSync.native(join(root, "scratch")),
    );
    expect(existsSync(join(root, "scratch", "records"))).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("passes a quoted, multiword capture prompt to Pi as one argument", () => {
  const scratch = mkdtempSync(join(tmpdir(), "hooknostic-pi-capture-args-"));
  try {
    const captured = join(scratch, "captured");
    // The runner's --scratch, where Pi runs and so where the runner resolves
    // `pi` from: empty, as Windows tries it before PATH.
    const lookupCwd = join(scratch, "cwd");
    mkdirSync(lookupCwd);
    const env = { ...piStandIn(scratch), HKN_CAPTURE_DIR: captured };
    const capture = [...nodeArgs, captureDriver, "tee", "--scratch", lookupCwd];
    const result = spawnSync(process.execPath, capture, {
      cwd: scratch,
      encoding: "utf8",
      timeout: 10_000,
      env,
    });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    const argv = JSON.parse(readFileSync(join(captured, "argv.json"), "utf8"));
    expect(argv.at(-1)).toBe(
      "Create a file named hello.txt with the content 'hi from pi', then list the current directory using bash.",
    );
    // Resolved and run from the empty directory, never from the checkout.
    expect(realpathSync.native(readFileSync(join(captured, "cwd.txt"), "utf8"))).toBe(realpathSync.native(lookupCwd));
    const failed = spawnSync(process.execPath, capture, {
      cwd: scratch,
      encoding: "utf8",
      timeout: 10_000,
      // A folder of its own: the runner never adds to an earlier run's records.
      env: { ...env, HKN_CAPTURE_DIR: join(scratch, "captured-failing"), HKN_FAKE_EXIT: "7" },
    });
    expect(failed.status, failed.stdout + failed.stderr).toBe(7);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

/** The folder a drift run worked in, from the driver's "[drift] ... scratch=" line. */
function ranIn(stdout) {
  const ran = /\[drift\] harness=\S+ transport=\S+ scratch=(.+)$/m.exec(stdout)?.[1]?.trim();
  if (!ran) throw new Error("the driver printed no scratch folder");
  return ran;
}

it("reports an unavailable Pi proxy path as inconclusive", () => {
  // The driver keeps its scratch for inspection; given none, it makes an
  // hkn-drift-* directory the test could not remove. This one is the test's.
  const root = mkdtempSync(join(tmpdir(), "hooknostic-pi-inconclusive-"));
  try {
    const result = spawnSync(
      process.execPath,
      [...nodeArgs, driver, "pi", "--transport", "llm", "--scratch", join(root, "project")],
      {
        encoding: "utf8",
        timeout: 30_000,
        env: {
          ...process.env,
          HARNESS_LLM_MODEL: "hooknostic-playback",
          HARNESS_LLM_PROXY_URL: "http://127.0.0.1:1",
          HARNESS_LLM_PROXY_KEY: "playback",
        },
      },
    );
    expect(result.status, result.stderr).toBe(5);
    expect(result.stderr).toContain("LLM endpoint probe failed");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it.skipIf(process.env.HOOKNOSTIC_PLAYBACK !== "pi")(
  "drives Pi through the paid-transport wiring against a local proxy fixture",
  async () => {
    const scratch = mkdtempSync(join(tmpdir(), "hooknostic-pi-proxy-test-"));
    const server = await startModelPlayback("openai-chat", "rewrite");
    try {
      const result = await runProcess(
        process.execPath,
        [...nodeArgs, driver, "pi", "--transport", "llm", "--scratch", scratch],
        {
          cwd: fileURLToPath(new URL("..", import.meta.url)),
          // This case asks for the real pi (scripts/harness-launch.mjs).
          env: withRealHarness("pi", {
            ...process.env,
            HARNESS_LLM_MODEL: "hooknostic-drift-test",
            HARNESS_LLM_PROXY_URL: server.baseUrl,
            HARNESS_LLM_PROXY_KEY: "playback",
            HARNESS_LLM_API_KEY: "never-pass-to-pi",
          }),
          timeoutMs: 150_000,
        },
      );
      expect(result.code, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain("Verdict: clean");
      expect(server.urls).toContain("POST /v1/chat/completions");
      expect(server.requests.some((request) => request.model === "hooknostic-drift-test")).toBe(true);
      // The run's own folder under --scratch, as the driver printed it.
      const provider = readFileSync(join(ranIn(result.stdout), "playback-provider.js"), "utf8");
      expect(provider).toContain('pi.registerProvider("hooknostic-drift"');
      expect(provider).not.toContain("never-pass-to-pi");
    } finally {
      await server.close();
      rmSync(scratch, { recursive: true, force: true });
    }
  },
  150_000,
);

it.skipIf(process.env.HOOKNOSTIC_PLAYBACK !== "pi").each(["ancestor", "home"])(
  "captures a clean Pi loopback exchange despite %s skills",
  (source) => {
    const root = mkdtempSync(join(tmpdir(), "hooknostic-pi-drift-test-"));
    const scratch = join(root, "project");
    const home = join(root, "home");
    try {
      mkdirSync(home);
      const skill = join(source === "ancestor" ? root : home, ".agents", "skills", "isolation-probe");
      mkdirSync(skill, { recursive: true });
      writeFileSync(
        join(skill, "SKILL.md"),
        "---\nname: isolation-probe\ndescription: Drift isolation marker\n---\nOnly a harmless marker.\n",
      );
      // This case asks for the real pi (scripts/harness-launch.mjs).
      const result = run(
        withRealHarness("pi", { ...process.env, HOME: home, USERPROFILE: home }),
        "--transport",
        "playback",
        "--scratch",
        scratch,
      );
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain("Verdict: clean");
      // The run's own folder under --scratch, as the driver printed it.
      const ran = ranIn(result.stdout);
      const prompt = JSON.parse(readFileSync(join(ran, "captured/before_agent_start.jsonl"), "utf8").trim());
      expect(prompt.payload.event.systemPromptOptions.skills).toEqual([]);
      const call = JSON.parse(readFileSync(join(ran, "captured/tool_call.jsonl"), "utf8").trim());
      expect(call.payload.event.toolName).toBe("bash");
      expect(call.payload.event.input.command).toContain("hooknostic-original");
      expect(readFileSync(join(ran, "hooknostic-tool.txt"), "utf8")).toBe("hooknostic-original");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  150_000,
);
