import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync } from "node:fs";
import { access, appendFile, chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import semver from "semver";
import { afterAll, describe, expect, it } from "vitest";

import {
  opencodeAdapter,
  opencodeV2CapabilityProfiles,
  opencodeV2Harness,
  openCodeV2PluginId,
  promptContextKey,
  promptContextPlugin,
} from "@hooknostic/adapter-opencode";
import { resolveTargetAdapter } from "@hooknostic/core";

// @ts-expect-error The capture event reader is plain JavaScript.
import { readEventRecords } from "../../../.capture/opencode-v2/lifecycle.mjs";
// @ts-expect-error The ripgrep pre-seed is plain JavaScript.
import * as ripgrepSeed from "../../../.capture/opencode-v2/ripgrep.mjs";
// @ts-expect-error The constructed loopback model is plain JavaScript.
import { startToolModel } from "../../../.capture/opencode-v2/tool-model.mjs";
// @ts-expect-error The harness stand-ins are plain JavaScript.
import { withRealHarness } from "../../../scripts/harness-stand-ins.mjs";
// @ts-expect-error The shared launch builders are plain JavaScript.
import { readSetting, runnerEnvironment } from "../../../scripts/isolated-launch.mjs";
import {
  buildPlaybackArtifact,
  expectOpenCodeShellDialect,
  openCodeShellDialectExpectation,
  PLAYBACK_HANDLER_ERROR_LINE,
  PLAYBACK_INTERNAL_ERROR_LINE,
  PLAYBACK_STRAY_INTERNAL_ERROR_LINE,
  PLAYBACK_UNWRITABLE_REWRITE_LINE,
  playbackLaunch,
  playbackQuiet,
  profileReadLimit,
  runLaunched,
  runProcess,
  startModelPlayback,
  toolOptions,
  traceEvents,
} from "./harness-playback.js";
import { announce, parsePhases, routeLine, routePlan } from "./opencode-v2-routes.js";
import { report } from "./report.js";

const {
  checkRipgrepLog,
  defaultRipgrepDir,
  ensureRipgrep,
  ripgrepAsset,
  searchToolsCalledAt,
  seedRipgrep,
  verifyRipgrepSeed,
} = ripgrepSeed;
const enabled = process.env["HOOKNOSTIC_PLAYBACK"] === "opencode-v2";
// Each lane case below asks for the real OpenCode at its own launch of the v2
// drive; the launch check allows it while this lane is selected
// (scripts/harness-launch.mjs).
const version = process.env["HOOKNOSTIC_PLAYBACK_VERSION"] ?? opencodeV2Harness.referenceVersion;
const adapter = resolveTargetAdapter(opencodeAdapter(), {
  id: "opencode",
  version,
  delivery: "project",
  output: ".",
}).adapter!;
// The first build captured running every subagent in the background, read from
// its validation record rather than written here (ADR-0008). The build before
// it, 2.2.7, still ran the child in the foreground (.capture/opencode-v2-audit).
const backgroundSubagentCapture = opencodeV2CapabilityProfiles
  .flatMap((profile) => profile.source.validatedOn ?? [])
  .find((record) => record.artifact === "fixtures/opencode/2.0/tool-subagent-background-after.input.json");
const backgroundSubagents = () => {
  expect(backgroundSubagentCapture).toBeDefined();
  return semver.gte(version, backgroundSubagentCapture!.version);
};
// The first build captured wrapping a background child's result as
// `<background-result kind="subagent">` rather than `<subagent>`, likewise read
// from its validation record. 2.3.2 still used `<subagent>`.
const backgroundResultCapture = opencodeV2CapabilityProfiles
  .flatMap((profile) => profile.source.validatedOn ?? [])
  .find((record) => record.artifact === "fixtures/opencode/2.0/subagent-background/inbox-background-result.json");
const subagentResultTag = () => {
  expect(backgroundResultCapture).toBeDefined();
  return semver.gte(version, backgroundResultCapture!.version)
    ? { open: '<background-result kind="subagent"', close: "</background-result>" }
    : { open: "<subagent", close: "</subagent>" };
};
// The first builds captured probing a remote MCP server with `server/discover`
// before `initialize` (2.4.0), and attempting a legacy SSE server that refuses
// POST twice (2.5.0), likewise read from their validation records. 2.3.2 sent
// `initialize` alone; 2.4.6 made one attempt.
const remoteFixture = (file: string) =>
  opencodeV2CapabilityProfiles
    .flatMap((profile) => profile.source.validatedOn ?? [])
    .find((record) => record.artifact === `fixtures/opencode/2.0/remote/${file}`);
const discoverCapture = remoteFixture("observations-server-discover.json");
const sseRetryCapture = remoteFixture("observations-sse-retry.json");
/** The POSTs this build sends the legacy SSE endpoint, which answers each 405. */
const legacySsePosts = (mode: "remote" | "remote-legacy") => {
  expect(discoverCapture).toBeDefined();
  expect(sseRetryCapture).toBeDefined();
  // `protocol: "legacy"` skips discovery, and every captured build made one attempt.
  if (mode === "remote-legacy") return [["POST", "initialize"]];
  const attempt = semver.gte(version, discoverCapture!.version)
    ? [
        ["POST", "server/discover"],
        ["POST", "initialize"],
      ]
    : [["POST", "initialize"]];
  return semver.gte(version, sseRetryCapture!.version) ? [...attempt, ...attempt] : attempt;
};

// The first builds captured repairing a model's call before the generated
// hooks' execute.before, read from their validation records (ADR-0008): `bash`
// runs as `shell` from 2.2.5 (2.2.4 refused it), and a shell call's `cwd` is
// renamed to `workdir` from 2.4.5 (2.4.4 dropped it). README, "bash and cwd
// repair".
const validationRecord = (artifact: string) => {
  const record = opencodeV2CapabilityProfiles
    .flatMap((profile) => profile.source.validatedOn ?? [])
    .find((candidate) => candidate.artifact === artifact);
  expect(record, artifact).toBeDefined();
  return record!;
};
const bashRepaired = () =>
  semver.gte(version, validationRecord("fixtures/opencode/2.0/tool-bash-repaired-after.input.json").version);
const cwdRenamed = () =>
  semver.gte(version, validationRecord("fixtures/opencode/2.0/tool-shell-cwd-renamed-before.input.json").version);

/**
 * One parent for a suite's scratch roots, made on first use. `keep`, when set,
 * is the parent, and stays: CI names one (HKN_PLAYBACK_ARTIFACT_DIR) to upload
 * a failed lane's observations from, and its runner is discarded. Otherwise the
 * parent is new in the system temp directory, and `remove` deletes it with
 * every root in it. On its own drive.mjs keeps the root it makes, as a capture
 * should; run from here, that left one directory per drive in a contributor's
 * temp directory, and the effect drives' roots were never removed either.
 * A root the suite makes itself, which no artifact step collects, goes as soon
 * as its test ends (`release`), kept parent or not.
 */
function scratchParent(prefix: string, keep: string | undefined) {
  let dir: string | undefined;
  return {
    dir(): string {
      if (dir === undefined) {
        if (keep) mkdirSync(keep, { recursive: true });
        // Native, as drive.mjs's realpath is, so the roots it prints compare.
        dir = realpathSync.native(keep || mkdtempSync(join(tmpdir(), prefix)));
      }
      return dir;
    },
    /** Retried while a harness process still closes a file in it; then it fails the suite rather than leak. */
    async remove(): Promise<void> {
      if (dir === undefined || keep) return;
      await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    },
    /** Removes `root`, one the suite made in the parent, with the same retries. */
    async release(root: string): Promise<void> {
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    },
  };
}

/**
 * drive.mjs's environment from this suite, built before the drive starts
 * (runnerEnvironment in scripts/isolated-launch.mjs): nothing inherited but
 * the scrubbed base, so no host NODE_OPTIONS preload runs in the drive and no
 * inherited record folder (HKN_CAPTURE_ROOT, HKN_RAW_DIR, ...) reaches it;
 * explicitly, the lane's settings (the build, the binary, the network mode),
 * npm's cache, its root made in `artifactDir` (HKN_PLAYBACK_ARTIFACT_DIR), and
 * HKN_RIPGREP_DIR made absolute.
 */
function v2DriveEnv(
  env: NodeJS.ProcessEnv,
  artifactDir: string,
  platform: NodeJS.Platform = process.platform,
  cwd: string = process.cwd(),
): NodeJS.ProcessEnv {
  // drive.mjs starts in the suite's folder, not here: a relative ripgrep folder
  // is resolved where this suite runs, as it was read before.
  // As the drive would read it: any spelling on Windows, the exact name elsewhere.
  const ripgrep = readSetting(env, "HKN_RIPGREP_DIR", platform) as string | undefined;
  const set: Record<string, string> = { HKN_PLAYBACK_ARTIFACT_DIR: artifactDir };
  if (ripgrep) set["HKN_RIPGREP_DIR"] = resolve(cwd, ripgrep);
  return runnerEnvironment(env, { set, platform }) as NodeJS.ProcessEnv;
}

/** drive.mjs by absolute path: it starts in the suite's folder, where a relative name would name nothing. */
const V2_DRIVER = fileURLToPath(new URL("../../../.capture/opencode-v2/drive.mjs", import.meta.url));

async function toolModelDelta(baseUrl: string, messages: unknown[]) {
  const response = await fetch(baseUrl + "/chat/completions", {
    method: "POST",
    body: JSON.stringify({ tools: [{ type: "function", function: { name: "execute" } }], messages }),
  });
  const chunk = (await response.text()).split("\n").find((line) => line.startsWith("data: {"))!;
  return JSON.parse(chunk.slice(6)).choices[0].delta;
}

/**
 * Every named tool must have a completed execute.after in the captured rows. A
 * missing one is reported with its own calls' outcomes, so a harness-side
 * failure reads straight from the job log (#264): each call's execute.after
 * status and the session.tool.failed error correlated by call id, plus a count
 * of other failed calls (some are deliberate, such as the blocked websearch).
 */
function expectCompletedTools(captured: any[], names: string[]) {
  const completed = captured.filter((row) => row.hook === "execute.after" && row.event.status === "completed");
  const failures = captured.filter((row) => row.hook === "event" && row.event?.type === "session.tool.failed");
  const outcome = (name: string) => {
    const ids = captured
      .filter((row) => row.hook === "execute.before" && row.event?.tool === name)
      .map((row) => row.event.id);
    const calls = ids.map((id) => {
      const after = captured.find((row) => row.hook === "execute.after" && row.event?.id === id);
      const failure = failures.find((row) => row.event.data?.id === id);
      const error = failure && (failure.event.data.error?.message ?? JSON.stringify(failure.event.data.error));
      return `${id} execute.after ${after?.event.status ?? "missing"}${failure ? `, session.tool.failed: ${error}` : ""}`;
    });
    const others = failures.filter((row) => !ids.includes(row.event.data?.id)).length;
    return `${name}: ${calls.join("; ") || "no execute.before"} (${others} other session.tool.failed)`;
  };
  for (const name of names) {
    const done = completed.some((row) => row.event.tool === name);
    expect(done, done ? name : outcome(name)).toBe(true);
  }
}

describe("OpenCode playback tool outcomes", () => {
  // Constructed from the shapes in the failing CI artifact (#264, run
  // 44475089995): a session.tool.failed row names its call only by data.id,
  // and the tools drive deliberately blocks websearch with its own failure.
  const call = (id: string, tool: string) => ({ hook: "execute.before", event: { tool, id, input: {} } });
  const failed = (id: string, message: string) => ({
    hook: "event",
    event: { type: "session.tool.failed", data: { id, executed: false, error: { message } } },
  });
  const captured = [
    call("call_probe_1", "read"),
    { hook: "execute.after", event: { tool: "read", id: "call_probe_1", status: "completed" } },
    call("call_probe_4", "glob"),
    failed("call_probe_4", "ripgrep archive did not contain executable: <bin>/rg.exe"),
    call("call_probe_8", "websearch"),
    failed("call_probe_8", "hooknostic-boundary-only: external execution intentionally blocked"),
  ];
  it("passes when every named tool completed", () => {
    expectCompletedTools(captured, ["read"]);
  });
  it("names the missing call's own failure, correlated by call id", () => {
    let message = "";
    try {
      expectCompletedTools(captured, ["read", "glob"]);
    } catch (error) {
      message = String((error as Error).message);
    }
    expect(message).toContain("call_probe_4");
    expect(message).toContain("ripgrep archive did not contain executable");
    // The deliberately blocked call is another tool's outcome, counted but not quoted.
    expect(message).not.toContain("hooknostic-boundary-only");
    expect(message).toContain("1 other session.tool.failed");
  });
});

describe("OpenCode ripgrep pre-seed", () => {
  // Log lines in the shapes 2.0.17 and 2.3.2 wrote (.capture/opencode-v2/README.md,
  // "ripgrep pre-seed"), home directories redacted: Windows quotes and escapes
  // a spawned command, Linux and macOS leave it bare. Server-process lines end
  // in role=server; the --version, run and serve start-up lines in role=cli.
  const download =
    'timestamp=2026-11-20T01:13:24.721Z level=INFO run=496ad607 message="downloading ripgrep" url=https://github.com/BurntSushi/ripgrep/releases/download/15.1.0/ripgrep-15.1.0-x86_64-pc-windows-msvc.zip role=server';
  const tarSpawn =
    'timestamp=2026-11-20T01:17:29.882Z level=INFO run=e035fcb5 message="spawning process" command=tar args="[\\"-xzf\\",\\"/home/user/hooknostic-v2-x/cache/opencode/bin/ripgrep-15.1.0-x86_64-unknown-linux-musl.tar.gz\\",\\"-C\\",\\"/home/user/hooknostic-v2-x/cache/opencode/bin/ripgrep-AbCdEf\\"]" cwd=undefined role=server';
  const windowsRg = "C:\\Users\\user\\AppData\\Local\\Temp\\hooknostic-v2-x\\cache\\opencode\\bin\\rg.exe";
  const windowsSpawn =
    'timestamp=2026-11-20T01:13:27.785Z level=INFO run=496ad607 message="spawning process" command="C:\\\\Users\\\\user\\\\AppData\\\\Local\\\\Temp\\\\hooknostic-v2-x\\\\cache\\\\opencode\\\\bin\\\\rg.exe" args="[\\"--no-config\\",\\"--files\\"]" cwd=C:\\Users\\user role=server';
  const posixRg = "/home/user/hooknostic-v2-x/cache/opencode/bin/rg";
  const posixSpawn =
    'timestamp=2026-11-20T01:17:29.917Z level=INFO run=e035fcb5 message="spawning process" command=/home/user/hooknostic-v2-x/cache/opencode/bin/rg args="[\\"--no-config\\",\\"--files\\"]" cwd=/home/user role=server';
  const shellSpawn =
    'timestamp=2026-11-20T01:13:28.989Z level=INFO run=496ad607 message="spawning process" command="C:\\\\WINDOWS\\\\System32\\\\WindowsPowerShell\\\\v1.0\\\\powershell.EXE" args="[]" role=server';
  const serverLine =
    'timestamp=2026-11-20T02:19:42.885Z level=INFO run=6a99c51e message="database schema bootstrap started" migrations=62 role=server';
  const versionOnly =
    'timestamp=2026-11-20T01:42:42.086Z level=INFO run=732faad1 message="cli starting" version=2.3.2 channel=latest local=false args="[\\"--version\\"]" role=cli';
  const bytes = Buffer.from("not really ripgrep\n");
  const fake = { ...ripgrepAsset(), binarySha256: createHash("sha256").update(bytes).digest("hex") };
  const refuse = () => {
    throw new Error("fetched although a pinned copy was there");
  };

  it("pins the asset OpenCode's own bootstrap fetches on each platform, and its executable", () => {
    expect(ripgrepAsset("win32", "x64")).toMatchObject({
      executable: "rg.exe",
      file: "ripgrep-15.1.0-x86_64-pc-windows-msvc.zip",
      sha256: "124510b94b6baa3380d051fdf4650eaa80a302c876d611e9dba0b2e18d87493a",
      binarySha256: "decdd4992f3f1b9a5ef9898f1b40ab16886d579d6516b4efd3d5eaa19364e408",
    });
    expect(ripgrepAsset("linux", "x64")).toMatchObject({
      executable: "rg",
      file: "ripgrep-15.1.0-x86_64-unknown-linux-musl.tar.gz",
      sha256: "1c9297be4a084eea7ecaedf93eb03d058d6faae29bbc57ecdaf5063921491599",
      binarySha256: "ebeaf56f8a25e102e9419933423738b3a2a613a444fd749d695e15eba53f71f2",
    });
    expect(ripgrepAsset("darwin", "arm64")).toMatchObject({
      executable: "rg",
      file: "ripgrep-15.1.0-aarch64-apple-darwin.tar.gz",
      sha256: "378e973289176ca0c6054054ee7f631a065874a352bf43f0fa60ef079b6ba715",
      binarySha256: "4fdf1d8365af224bc70e3c1490d8461d859c37cc70e739a11e987af0215f3e94",
    });
    expect(() => ripgrepAsset("freebsd", "x64")).toThrow(/ripgrep pre-seed failed: no pinned ripgrep for x64-freebsd/);
  });
  it("keeps its shared copy in a per-user directory, not the temporary directory", () => {
    // Injected, so the host's own HOME or XDG_CACHE_HOME (possibly under /tmp) does not decide it.
    const asset = ripgrepAsset("linux", "x64");
    const under = (...base: string[]) => join(...base, "hooknostic", "ripgrep", "15.1.0", asset.platform);
    const user = { home: join("/home", "user"), env: {} };
    expect(defaultRipgrepDir(asset, { ...user, platform: "linux" })).toBe(under("/home", "user", ".cache"));
    expect(defaultRipgrepDir(asset, { ...user, platform: "linux", env: { XDG_CACHE_HOME: "/xdg" } })).toBe(
      under("/xdg"),
    );
    expect(defaultRipgrepDir(asset, { ...user, platform: "darwin" })).toBe(under("/home", "user", "Library", "Caches"));
    expect(defaultRipgrepDir(asset, { ...user, platform: "win32", env: { LOCALAPPDATA: "/local" } })).toBe(
      under("/local"),
    );
    expect(defaultRipgrepDir(asset, { ...user, platform: "win32" })).toBe(under("/home", "user", "AppData", "Local"));
  });
  it("rejects a download whose SHA-256 is not the pin, after every attempt, leaving nothing behind", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-ripgrep-test-"));
    let calls = 0;
    const fetch = async () => {
      calls += 1;
      return new Response("a truncated archive");
    };
    try {
      await expect(ensureRipgrep({ dir, fetch, retryDelayMs: 0 })).rejects.toThrow(
        /ripgrep pre-seed failed: .*after 3 attempts: SHA-256 mismatch/,
      );
      expect(calls).toBe(3);
      expect(await readdir(dir)).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  it("reuses a cached copy only when it is the pinned executable", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-ripgrep-test-"));
    try {
      await writeFile(join(dir, fake.executable), bytes);
      expect(await ensureRipgrep({ dir, asset: fake, fetch: refuse })).toBe(join(dir, fake.executable));
      // A planted file that answers --version like ripgrep is not the pin: refetched.
      await writeFile(join(dir, fake.executable), "ripgrep 15.1.0 impostor\n");
      await expect(ensureRipgrep({ dir, asset: fake, fetch: refuse, retryDelayMs: 0 })).rejects.toThrow(
        /fetched although a pinned copy was there/,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  it("fetches and extracts into a relative HKN_RIPGREP_DIR (cold cache)", async () => {
    // A local archive in this host's asset format, checksummed into a fake pin:
    // the real extraction runs, no network is used.
    const real = ripgrepAsset();
    const build = await mkdtemp(join(tmpdir(), "hooknostic-ripgrep-archive-"));
    // Under the repository's ignored node_modules, so the override is relative to the cwd.
    const scratch = await mkdtemp(join(process.cwd(), "node_modules", ".hooknostic-ripgrep-test-"));
    const previous = process.env["HKN_RIPGREP_DIR"];
    try {
      await mkdir(join(build, real.name));
      await writeFile(join(build, real.name, real.executable), bytes);
      const archive = join(build, real.file);
      if (real.extension === "zip")
        execFileSync(
          join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "tar.exe"),
          ["-a", "-cf", archive, real.name],
          { ...toolOptions(), cwd: build },
        );
      else execFileSync("tar", ["-czf", archive, real.name], { ...toolOptions(), cwd: build });
      const zipped = await readFile(archive);
      const asset = { ...fake, sha256: createHash("sha256").update(zipped).digest("hex") };
      const dir = relative(process.cwd(), join(scratch, "shared"));
      expect(isAbsolute(dir)).toBe(false);
      process.env["HKN_RIPGREP_DIR"] = dir;
      const target = await ensureRipgrep({
        asset,
        fetch: async () => new Response(zipped),
        attempts: 1,
        versionOf: async () => `ripgrep ${real.name.split("-")[1]} (fake)`,
      });
      expect(target).toBe(join(scratch, "shared", real.executable));
      expect(await readFile(target)).toEqual(bytes);
    } finally {
      if (previous === undefined) delete process.env["HKN_RIPGREP_DIR"];
      else process.env["HKN_RIPGREP_DIR"] = previous;
      await rm(build, { recursive: true, force: true });
      await rm(scratch, { recursive: true, force: true });
    }
  });
  it("seeds the pinned executable where the harness looks, and notices it being replaced", async () => {
    const root = await mkdtemp(join(tmpdir(), "hooknostic-ripgrep-seed-"));
    const dir = join(root, "shared");
    try {
      await mkdir(dir);
      await writeFile(join(dir, fake.executable), bytes);
      const seed = await seedRipgrep(join(root, "cache"), { dir, asset: fake, fetch: refuse });
      const expected = join(root, "cache", "opencode", "bin", process.platform === "win32" ? "rg.exe" : "rg");
      expect(seed).toEqual({ source: join(dir, fake.executable), seeded: expected });
      expect(await readFile(expected)).toEqual(bytes);
      expect(Math.round((await stat(expected)).mtimeMs / 1000)).toBe(Date.UTC(2001, 0, 1) / 1000);
      await mkdir(join(root, "data", "opencode", "log"), { recursive: true });
      await writeFile(join(root, "data", "opencode", "log", "opencode.log"), serverLine + "\n");
      // No download; the legacy lookup reaches the seed, but a log that names no
      // spawn cannot say which rg ran, so that stays unknown, not "the seed".
      const unlogged = {
        downloaded: false,
        lookup: "legacy",
        accepted: [expected],
        embedded: null,
        executable: null,
        usedSeed: null,
        spawned: [],
        coversTools: false,
      };
      expect(await verifyRipgrepSeed(seed, join(root, "data"), "")).toEqual(unlogged);
      // The drive passes the first glob/grep call's time. A log that reaches it and
      // records the server's processes must include rg; one that ends before it cannot.
      await writeFile(
        join(root, "data", "opencode", "log", "opencode.log"),
        [serverLine, shellSpawn].join("\n") + "\n",
      );
      await expect(
        verifyRipgrepSeed(seed, join(root, "data"), "", Date.parse("2026-11-20T01:13:28.000Z")),
      ).rejects.toThrow(/no ripgrep among them/);
      expect(await verifyRipgrepSeed(seed, join(root, "data"), "", Date.parse("2026-11-20T03:00:00.000Z"))).toEqual(
        unlogged,
      );
      const ran = (command: string) =>
        `timestamp=2026-11-20T01:13:27.785Z level=INFO run=496ad607 message="spawning process" command=${JSON.stringify(command)} args="[]" role=server`;
      const log = (...lines: string[]) =>
        writeFile(join(root, "data", "opencode", "log", "opencode.log"), lines.join("\n") + "\n");
      // A build that logs its spawns (2.0.17) and ran the seed: now known.
      await log(serverLine, ran(expected));
      expect(await verifyRipgrepSeed(seed, join(root, "data"), "")).toEqual({
        ...unlogged,
        executable: expected,
        usedSeed: true,
        spawned: [expected],
      });
      // Some other rg ran, although nothing was on the harness's PATH.
      const other = join(root, "elsewhere", basename(expected));
      await log(serverLine, ran(other));
      await expect(verifyRipgrepSeed(seed, join(root, "data"), "")).rejects.toThrow(/not the expected ripgrep/);
      // An rg on the harness's PATH is what it looks up first, so that one is expected (and a
      // Windows PATH entry may be quoted). On POSIX it must be executable to count.
      const onPath = join(root, "path dir");
      await mkdir(onPath);
      await writeFile(join(onPath, basename(expected)), "");
      const searchPath = process.platform === "win32" ? `"${onPath}"` : onPath;
      if (process.platform !== "win32") {
        await chmod(join(onPath, basename(expected)), 0o644);
        await log(serverLine, ran(expected));
        expect((await verifyRipgrepSeed(seed, join(root, "data"), searchPath)).accepted).toEqual([expected]);
        await chmod(join(onPath, basename(expected)), 0o755);
      }
      await log(serverLine, ran(join(onPath, basename(expected))));
      expect(await verifyRipgrepSeed(seed, join(root, "data"), searchPath)).toEqual({
        ...unlogged,
        lookup: "path",
        accepted: [join(onPath, basename(expected))],
        executable: join(onPath, basename(expected)),
        usedSeed: false,
        spawned: [join(onPath, basename(expected))],
      });
      // A harness that wrote its own ripgrep over the seed.
      await log(serverLine);
      await writeFile(expected, bytes);
      await expect(verifyRipgrepSeed(seed, join(root, "data"), "")).rejects.toThrow(/was replaced/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it("accepts a build's own embedded ripgrep instead of the seed, and still refuses a download", async () => {
    // 2.4.5 and later write the ripgrep they embed under <bin>/ripgrep/<version>-<hash>/
    // and never look up the seed (README, "ripgrep pre-seed"); 2.4.6 logs no spawns.
    const root = await mkdtemp(join(tmpdir(), "hooknostic-ripgrep-embedded-"));
    const dir = join(root, "shared");
    try {
      await mkdir(dir);
      await writeFile(join(dir, fake.executable), bytes);
      const seed = await seedRipgrep(join(root, "cache"), { dir, asset: fake, fetch: refuse });
      const name = basename(seed.seeded);
      const embedded = join(root, "cache", "opencode", "bin", "ripgrep", "16.0.0-73fbf84fb6190911", name);
      await mkdir(join(embedded, ".."), { recursive: true });
      await writeFile(embedded, "embedded");
      const ran = (command: string) =>
        `timestamp=2026-11-20T01:13:27.785Z level=INFO run=496ad607 message="spawning process" command=${JSON.stringify(command)} args="[]" role=server`;
      const log = (...lines: string[]) =>
        writeFile(join(root, "data", "opencode", "log", "opencode.log"), lines.join("\n") + "\n");
      await mkdir(join(root, "data", "opencode", "log"), { recursive: true });
      const found = {
        downloaded: false,
        lookup: "embedded",
        accepted: [embedded],
        embedded: [embedded],
        executable: null,
        usedSeed: null,
        spawned: [],
        coversTools: false,
      };
      // No spawn logged (2.4.6): the candidate is recorded, the executable unknown.
      await log(serverLine);
      expect(await verifyRipgrepSeed(seed, join(root, "data"), "")).toEqual(found);
      // A later build that logs spawning the embedded copy is not rejected.
      await log(serverLine, ran(embedded));
      expect(await verifyRipgrepSeed(seed, join(root, "data"), "")).toEqual({
        ...found,
        executable: embedded,
        usedSeed: false,
        spawned: [embedded],
      });
      // The seed path is enforced only for the legacy lookup, which this build does not use.
      await log(serverLine, ran(seed.seeded));
      await expect(verifyRipgrepSeed(seed, join(root, "data"), "")).rejects.toThrow(/not the expected ripgrep/);
      await log(serverLine, ran(join(root, "elsewhere", name)));
      await expect(verifyRipgrepSeed(seed, join(root, "data"), "")).rejects.toThrow(/not the expected ripgrep/);
      // "No download" holds whichever rg the lookup reaches.
      await log(serverLine, download);
      await expect(verifyRipgrepSeed(seed, join(root, "data"), "")).rejects.toThrow(/downloaded ripgrep/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it("fails when the harness downloaded ripgrep, however the line is named", () => {
    const downloaded = /OpenCode downloaded ripgrep despite the pre-seed/;
    expect(() => checkRipgrepLog([download, windowsSpawn].join("\n"))).toThrow(downloaded);
    // The review's probes: a renamed message, and a DEBUG line with a changed prefix, both naming the URL.
    expect(() =>
      checkRipgrepLog(
        [versionOnly, serverLine, download.replace("downloading ripgrep", "fetching ripgrep")].join("\n"),
      ),
    ).toThrow(downloaded);
    expect(() =>
      checkRipgrepLog(
        [serverLine, download.replace("level=INFO", "level=DEBUG").replace("downloading", "Downloading")].join("\n"),
      ),
    ).toThrow(downloaded);
    // 2.0.17's extraction names the archive even with no download line at all.
    expect(() => checkRipgrepLog([serverLine, tarSpawn, posixSpawn].join("\n"))).toThrow(downloaded);
  });
  it("refuses a log with no INFO line from the harness server, which could not show a download", () => {
    const silent = /no INFO line from the harness server/;
    expect(() => checkRipgrepLog("")).toThrow(silent);
    // The drive's own --version call logs role=cli before the harness starts.
    expect(() => checkRipgrepLog(versionOnly)).toThrow(silent);
    expect(() => checkRipgrepLog(serverLine.replace("level=INFO", "level=WARN"))).toThrow(silent);
  });
  it("requires the expected ripgrep on a build that logs the processes it starts", () => {
    // The fixture spawns are at 01:13:27.785Z (rg) and 01:13:28.989Z (shell).
    const toolsFrom = Date.parse("2026-11-20T01:13:27.000Z");
    expect(
      checkRipgrepLog([shellSpawn, windowsSpawn, windowsSpawn].join("\r\n"), { expected: windowsRg, toolsFrom }),
    ).toEqual({ spawned: [windowsRg], coversTools: true });
    expect(checkRipgrepLog(posixSpawn, { expected: posixRg }).spawned).toEqual([posixRg]);
    expect(() => checkRipgrepLog(posixSpawn, { expected: "/usr/bin/rg" })).toThrow(
      /OpenCode ran \/home\/user\/.*\/rg, not the expected ripgrep \/usr\/bin\/rg/,
    );
    // A log that reaches the tool calls and records the server's processes must include rg.
    expect(() => checkRipgrepLog(shellSpawn, { expected: windowsRg, toolsFrom })).toThrow(/no ripgrep among them/);
    // One that ends before them cannot say whether rg ran.
    expect(
      checkRipgrepLog(shellSpawn, { expected: windowsRg, toolsFrom: Date.parse("2026-11-20T01:14:00.000Z") }),
    ).toEqual({ spawned: [], coversTools: false });
    // 2.3.2 logs no processes: its server lines alone pass.
    expect(checkRipgrepLog([versionOnly, serverLine].join("\n"), { expected: posixRg })).toEqual({
      spawned: [],
      coversTools: false,
    });
  });
  it("counts only the server's spawns, not the run CLI starting the server", () => {
    const cliSpawn =
      'timestamp=2026-11-20T02:19:42.900Z level=INFO run=96adca68 message="spawning process" command="C:\\\\npm\\\\prefix\\\\node_modules\\\\@opencode\\\\cli\\\\bin\\\\opencode.exe" args="[\\"serve\\",\\"--stdio\\",\\"--port\\",\\"0\\"]" role=cli';
    const toolsFrom = Date.parse("2026-11-20T02:19:40.000Z");
    expect(checkRipgrepLog([cliSpawn, serverLine].join("\n"), { expected: windowsRg, toolsFrom })).toEqual({
      spawned: [],
      coversTools: true,
    });
    // Nor does a CLI line after the first tool call show that the server's log reaches it.
    expect(
      checkRipgrepLog([serverLine, cliSpawn].join("\n"), {
        expected: windowsRg,
        toolsFrom: Date.parse("2026-11-20T02:19:42.890Z"),
      }),
    ).toEqual({ spawned: [], coversTools: false });
  });
  it("counts the server's untagged lines by their run id", () => {
    // Real lines from CI run 44667110009: 2.0.17 leaves some server lines (here a
    // watcher line) without role=, under the server's run id e4e5325a.
    const started =
      'timestamp=2026-11-20T03:24:27.011Z level=INFO run=e4e5325a message="database schema bootstrap started" migrations=48 role=server';
    const watcher =
      'timestamp=2026-11-20T03:24:27.368Z level=INFO run=e4e5325a message="watcher subscribe" path="D:\\\\a\\\\_temp\\\\opencode-v2-playback\\\\hooknostic-v2-UxvfHm\\\\project\\\\AGENTS.md" type=file ignores=0';
    const toolsFrom = Date.parse("2026-11-20T03:24:27.300Z");
    expect(checkRipgrepLog([started, watcher].join("\n"), { toolsFrom })).toEqual({ spawned: [], coversTools: true });
    // An untagged spawn from the server's run counts as the server's.
    const untagged = (run: string, command: string) =>
      `timestamp=2026-11-20T03:24:28.100Z level=INFO run=${run} message="spawning process" command=${JSON.stringify(command)} args="[]"`;
    const shell = "C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.EXE";
    expect(() => checkRipgrepLog([started, untagged("e4e5325a", shell)].join("\n"), { toolsFrom })).toThrow(
      /no ripgrep among them/,
    );
    expect(() =>
      checkRipgrepLog([started, untagged("e4e5325a", "C:\\elsewhere\\rg.exe")].join("\n"), {
        expected: windowsRg,
        toolsFrom,
      }),
    ).toThrow(/not the expected ripgrep/);
    // One from a run with no server lines (the run CLI's) does not.
    expect(checkRipgrepLog([started, untagged("96adca68", shell)].join("\n"), { toolsFrom })).toEqual({
      spawned: [],
      coversTools: false,
    });
  });
  it("dates the first glob or grep call from the capture's tool events", () => {
    const rows = [
      { hook: "execute.before", event: { tool: "read", id: "call_probe_2" } },
      { hook: "event", event: { type: "session.tool.called", created: 100, data: { id: "call_probe_2" } } },
      { hook: "execute.before", event: { tool: "glob", id: "call_probe_4" } },
      { hook: "event", event: { type: "session.tool.called", created: 300, data: { id: "call_probe_4" } } },
      { hook: "execute.before", event: { tool: "grep", id: "call_probe_5" } },
      { hook: "event", event: { type: "session.tool.called", created: 400, data: { id: "call_probe_5" } } },
    ];
    expect(searchToolsCalledAt(rows)).toBe(300);
    expect(searchToolsCalledAt(rows.slice(0, 2))).toBeNaN();
  });
  it("does not read a log cut off before the tools ran as one that ran no ripgrep", () => {
    // Real lines from CI run 44667110009 (Windows, 2.0.17, tools drive). The log's last
    // line is 03:24:27.889Z, glob was called at 03:24:28.066Z, and both tools completed.
    // Its only spawn is the run CLI (role=cli) starting the server.
    const project = "D:\\\\a\\\\_temp\\\\opencode-v2-playback\\\\hooknostic-v2-UxvfHm\\\\project";
    const truncated = [
      'timestamp=2026-11-20T03:24:26.689Z level=INFO run=9a4498da message="cli starting" version=2.0.17 channel=latest local=false args="[\\"--version\\"]" role=cli',
      `timestamp=2026-11-20T03:24:26.800Z level=INFO run=96adca68 message="spawning process" command="C:\\\\npm\\\\prefix\\\\node_modules\\\\@opencode\\\\cli\\\\bin\\\\opencode.exe" args="[\\"serve\\",\\"--stdio\\",\\"--port\\",\\"0\\"]" cwd="${project}" role=cli`,
      'timestamp=2026-11-20T03:24:26.877Z level=INFO run=e4e5325a message="cli starting" version=2.0.17 channel=latest local=false args="[\\"serve\\",\\"--stdio\\",\\"--port\\",\\"0\\"]" role=cli',
      'timestamp=2026-11-20T03:24:27.011Z level=INFO run=e4e5325a message="database schema bootstrap started" migrations=48 role=server',
      `timestamp=2026-11-20T03:24:27.889Z level=INFO run=e4e5325a message=event event.id=evt_1f6fbed7100159Ht7sCnmmTQ7O event.created=1795145067889 event.type=model.updated event.location.directory="${project}" event.location.workspaceID=undefined event.data={} http.span=834 role=server`,
    ].join("\n");
    const toolsFrom = Date.parse("2026-11-20T03:24:28.066Z");
    const rg = "D:\\a\\_temp\\opencode-v2-playback\\hooknostic-v2-UxvfHm\\cache\\opencode\\bin\\rg.exe";
    expect(checkRipgrepLog(truncated, { expected: rg, toolsFrom })).toEqual({ spawned: [], coversTools: false });
  });
});

describe("OpenCode playback event records", () => {
  it("waits for a complete line while the capture is being appended", async () => {
    const root = await mkdtemp(join(tmpdir(), "hooknostic-event-records-"));
    const path = join(root, "events.jsonl");
    try {
      expect(await readEventRecords(path)).toEqual([]);
      await writeFile(path, '{"sequence":');
      expect(await readEventRecords(path)).toEqual([]);
      await appendFile(path, '1}\n{"sequence":');
      expect(await readEventRecords(path)).toEqual([{ sequence: 1 }]);
      await appendFile(path, "2}");
      expect(await readEventRecords(path)).toEqual([{ sequence: 1 }]);
      await appendFile(path, "\n");
      expect(await readEventRecords(path)).toEqual([{ sequence: 1 }, { sequence: 2 }]);
      // A completed malformed line must still fail instead of hiding corrupt capture data.
      await appendFile(path, '{"sequence":\n');
      await expect(readEventRecords(path)).rejects.toThrow(SyntaxError);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("OpenCode OAuth playback readiness", () => {
  it("retries the MCP call after the captured tool-catalog update", async () => {
    const capture = JSON.parse(
      await readFile(
        new URL("../../../.capture/opencode-v2-audit/oauth-catalog-readiness.json", import.meta.url),
        "utf8",
      ),
    );
    const model = await startToolModel(".", false, "project-oauth");
    const request = (messages: unknown[]) => toolModelDelta(model.baseUrl, messages);
    try {
      const first = await request([]);
      const retried = await request([capture.failure, capture.update]);
      expect(retried.tool_calls).toEqual([
        expect.objectContaining({
          id: "call_probe_2",
          function: first.tool_calls[0].function,
        }),
      ]);
      const completed = await request([
        capture.failure,
        capture.update,
        { role: "tool", tool_call_id: "call_probe_2", content: "hooknostic-oauth-output" },
      ]);
      expect(completed.tool_calls).toBeUndefined();
      expect(model.errors).toEqual([]);
    } finally {
      await model.close();
    }
  });
  it("stops retrying when the advertised MCP tool remains unavailable", async () => {
    const capture = JSON.parse(
      await readFile(
        new URL("../../../.capture/opencode-v2-audit/oauth-catalog-readiness.json", import.meta.url),
        "utf8",
      ),
    );
    const model = await startToolModel(".", false, "project-oauth");
    try {
      for (let call = 1; call <= 3; call += 1) {
        const messages =
          call === 1 ? [] : [{ ...capture.failure, tool_call_id: `call_probe_${call - 1}` }, capture.update];
        const response = await toolModelDelta(model.baseUrl, messages);
        expect(response.tool_calls[0].id).toBe(`call_probe_${call}`);
      }
      const stopped = await toolModelDelta(model.baseUrl, [
        { ...capture.failure, tool_call_id: "call_probe_3" },
        capture.update,
      ]);
      expect(stopped.tool_calls).toBeUndefined();
      expect(model.errors).toEqual(["MCP tool unavailable after two catalog-update retries"]);
    } finally {
      await model.close();
    }
  });
});

describe("OpenCode v2 playback scratch", () => {
  it("removes the parent it made, with every root in it", async () => {
    const scratch = scratchParent("hooknostic-v2-scratch-test-", undefined);
    const root = await mkdtemp(join(scratch.dir(), "hooknostic-v2-"));
    await mkdir(join(root, "data/opencode"), { recursive: true });
    await writeFile(join(root, "data/opencode/opencode.db"), "");
    await scratch.remove();
    expect(existsSync(scratch.dir())).toBe(false);
  });

  it("keeps a parent the environment named, for CI's failure upload", async () => {
    const keep = await mkdtemp(join(tmpdir(), "hooknostic-v2-scratch-keep-"));
    try {
      const scratch = scratchParent("hooknostic-v2-scratch-test-", keep);
      await mkdtemp(join(scratch.dir(), "hooknostic-v2-"));
      await scratch.remove();
      expect(readdirSync(keep)).toHaveLength(1);
    } finally {
      await rm(keep, { recursive: true, force: true });
    }
  });

  it("gives drive.mjs the suite's folder, never an inherited capture root", () => {
    const records = (env: NodeJS.ProcessEnv) =>
      Object.entries(env).filter(([name]) => /^hkn_(?:capture_root|playback_artifact_dir)$/i.test(name));
    const inherited = { PATH: "/usr/bin", HKN_CAPTURE_ROOT: "/elsewhere", hkn_playback_artifact_dir: "/other" };
    expect(records(v2DriveEnv(inherited, "/suite", "win32"))).toEqual([["HKN_PLAYBACK_ARTIFACT_DIR", "/suite"]]);
    expect(v2DriveEnv(inherited, "/suite", "win32")["PATH"]).toBe("/usr/bin");
    expect(records(v2DriveEnv({ hkn_capture_root: "/elsewhere" }, "/suite", "win32"))).toEqual([
      ["HKN_PLAYBACK_ARTIFACT_DIR", "/suite"],
    ]);
  });

  it("builds drive.mjs's environment before it starts: no host preload runs in it, and no inherited raw folder reaches it", async () => {
    // A host NODE_OPTIONS preload that leaves a marker when it runs, and an
    // inherited HKN_RAW_DIR; the drive's process (Node, as drive.mjs starts)
    // reports what it was handed.
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-v2-runner-env-"));
    try {
      const marker = join(dir, "preload-ran");
      const preload = join(dir, "preload.mjs");
      await writeFile(
        preload,
        `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "ran");\n`,
      );
      const raw = join(dir, "host-raw");
      const report = join(dir, "report.json");
      const env = v2DriveEnv(
        { ...process.env, NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`, HKN_RAW_DIR: raw },
        join(dir, "suite"),
      );
      const result = await runProcess(
        process.execPath,
        [
          "-e",
          `require("node:fs").writeFileSync(${JSON.stringify(report)}, JSON.stringify(Object.keys(process.env).filter((name) => /^(node_options|hkn_raw_dir)$/i.test(name))))`,
        ],
        { cwd: dir, env, timeoutMs: 30000 },
      );
      expect(result.code, result.stderr).toBe(0);
      expect(existsSync(marker), "the host's preload ran in drive.mjs's process").toBe(false);
      expect(JSON.parse(await readFile(report, "utf8"))).toEqual([]);
      expect(existsSync(raw)).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("names a relative ripgrep folder where the suite runs, since drive.mjs starts elsewhere", () => {
    const here = join(tmpdir(), "hooknostic-v2-suite-cwd");
    // A spelling only Windows folds: elsewhere it is another variable, which no drive reads.
    expect(v2DriveEnv({ Hkn_Ripgrep_Dir: "ripgrep" }, "/suite", "linux", here)["HKN_RIPGREP_DIR"]).toBeUndefined();
    expect(v2DriveEnv({ Hkn_Ripgrep_Dir: "ripgrep" }, "/suite", "win32", here)["HKN_RIPGREP_DIR"]).toBe(
      join(here, "ripgrep"),
    );
    expect(v2DriveEnv({ HKN_RIPGREP_DIR: "ripgrep" }, "/suite", "linux", here)["HKN_RIPGREP_DIR"]).toBe(
      join(here, "ripgrep"),
    );
    // The script itself is named by absolute path, so its working folder is free.
    expect(isAbsolute(V2_DRIVER)).toBe(true);
  });

  it("releases a root the suite made, in a parent kept for CI too", async () => {
    const keep = await mkdtemp(join(tmpdir(), "hooknostic-v2-scratch-keep-"));
    try {
      const scratch = scratchParent("hooknostic-v2-scratch-test-", keep);
      const root = await mkdtemp(join(scratch.dir(), "hooknostic-v2-playback-"));
      await scratch.release(root);
      expect(readdirSync(keep)).toEqual([]);
    } finally {
      await rm(keep, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!enabled)("OpenCode v2 offline playback", () => {
  const scratch = scratchParent("hooknostic-v2-suite-", process.env["HKN_PLAYBACK_ARTIFACT_DIR"]);
  afterAll(() => scratch.remove(), 60000);
  /** drive.mjs makes its root in HKN_PLAYBACK_ARTIFACT_DIR. */
  // The real OpenCode, granted to the drive by name (withRealHarness): its
  // launch check allows it while HOOKNOSTIC_PLAYBACK selects this lane.
  const driveEnv = (): NodeJS.ProcessEnv => v2DriveEnv(withRealHarness("opencode"), scratch.dir());
  /**
   * Where drive.mjs starts: a folder in the suite's own, never the checkout.
   * Every call names the script by absolute path (V2_DRIVER or `driver`).
   */
  const driveCwd = (): string => {
    const dir = join(scratch.dir(), "driver");
    mkdirSync(dir, { recursive: true });
    return dir;
  };
  /** The root drive.mjs printed, which must be in the parent this suite removes. */
  const driveRoot = (stdout: string): string => {
    const { root } = JSON.parse(stdout.split("\n").find((line) => line.startsWith('{"root"'))!) as { root: string };
    const inside = relative(scratch.dir(), root);
    expect(
      inside !== "" && !inside.startsWith("..") && !isAbsolute(inside),
      `${root} is outside ${scratch.dir()}, which the suite removes`,
    ).toBe(true);
    return root;
  };
  /** The shell calls' dialects from the tools drive's trace, once it has run. */
  let toolsShellDialects: unknown[] | undefined;
  it("renders a native companion TUI notification from server RPC and cleans up", async () => {
    const result = await runProcess(process.execPath, ["--experimental-strip-types", V2_DRIVER, "notifications"], {
      cwd: driveCwd(),
      env: driveEnv(),
      timeoutMs: 25000,
    });
    expect(result.code, result.stdout + result.stderr).toBe(0);
    const root = driveRoot(result.stdout);
    const trace = (await readFile(join(root, "notifications.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(trace.filter((row) => row.phase === "client-received")).toEqual([
      expect.objectContaining({ event: expect.objectContaining({ data: { text: "hooknostic-server-notification" } }) }),
    ]);
    expect(trace.at(-1)).toEqual({ phase: "cleanup" });
    expect(await readFile(join(root, "terminal.txt"), "utf8")).toContain("hooknostic-server-notification");
  }, 30000);
  it.each(["project-oauth", "package-oauth"])(
    "%s discovers OAuth, validates PKCE and refreshes before MCP execution",
    async (mode) => {
      const result = await runProcess(process.execPath, ["--experimental-strip-types", V2_DRIVER, mode], {
        cwd: driveCwd(),
        env: driveEnv(),
        timeoutMs: 60000,
      });
      expect(result.code, result.stdout + result.stderr).toBe(0);
      const root = driveRoot(result.stdout);
      const capture = JSON.parse(await readFile(join(root, "oauth.json"), "utf8"));
      const remote = JSON.parse(await readFile(join(root, "remote.json"), "utf8"));
      expect(capture.errors).toEqual([]);
      expect(remote.errors).toEqual([]);
      expect(capture.server.status.status).toBe("needs_auth");
      expect(capture.status.status).toBe("complete");
      const paths = remote.requests.map((request: { path: string }) => request.path);
      expect(paths).toContain("/.well-known/oauth-protected-resource");
      expect(paths).toContain("/.well-known/oauth-authorization-server");
      expect(paths).toContain("/register");
      const grants = remote.requests.filter((row: { path: string }) => row.path === "/token");
      expect(grants.map((row: { body: { grant_type: string } }) => row.body.grant_type)).toEqual([
        "authorization_code",
        "refresh_token",
      ]);
      const authorize = new URL(
        paths.find((path: string) => path.startsWith("/authorize?")),
        "http://127.0.0.1",
      );
      expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
      expect(createHash("sha256").update(grants[0].body.code_verifier).digest("base64url")).toBe(
        authorize.searchParams.get("code_challenge"),
      );
      const calls = remote.requests.filter((row: { body: { method: string } }) => row.body.method === "tools/call");
      expect(calls).toHaveLength(1);
      expect(calls[0].headers.authorization).toBe("Bearer hooknostic-refreshed-access");
      expect(calls[0].body.params).toMatchObject({ name: "hooknostic_echo", arguments: {} });
      expect(JSON.stringify(capture.requests)).toContain("hooknostic-oauth-output");
    },
    70000,
  );
  it("returns a subagent result to its parent with distinct session context", async () => {
    const result = await runProcess(process.execPath, ["--experimental-strip-types", V2_DRIVER, "subagent"], {
      cwd: driveCwd(),
      env: driveEnv(),
      timeoutMs: 60000,
    });
    expect(result.code, result.stdout + result.stderr).toBe(0);
    const root = driveRoot(result.stdout);
    const playback = JSON.parse(await readFile(join(root, "result.json"), "utf8"));
    expect(playback.errors).toEqual([]);
    const captured = (await readFile(join(root, "captured/events.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const resultEvent = captured.find((row) => row.hook === "execute.after" && row.event.tool === "subagent").event;
    expect(resultEvent.status).toBe("completed");
    const child = resultEvent.result.output.sessionID;
    expect(child).not.toBe(resultEvent.sessionID);
    const trace = (await readFile(join(root, "trace.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(trace).toContainEqual(
      expect.objectContaining({ event: "tool.after", toolKind: "agent", toolNativeName: "subagent" }),
    );
    expect(captured.some((row) => row.hook === "context" && row.event.sessionID === child)).toBe(true);
    const messages = playback.requests.at(-1).messages as { role: string; content: unknown }[];
    const carriesResult = (role: string) =>
      messages.filter(
        (message) => message.role === role && JSON.stringify(message.content).includes("hooknostic-child-result"),
      );
    if (backgroundSubagents()) {
      // execute.after fires at launch, so tool.after sees the launch notice and
      // never the child's result, which reaches the parent as a user message.
      expect(resultEvent.result.output.status).toBe("running");
      expect(JSON.stringify(resultEvent.result)).not.toContain("hooknostic-child-result");
      expect(carriesResult("tool")).toEqual([]);
      const tag = subagentResultTag();
      expect(carriesResult("user")).toEqual([
        expect.objectContaining({
          content: expect.stringMatching(
            new RegExp(
              `^${tag.open} sessionID="${child}" state="completed"[^>]*>\\s*hooknostic-child-result\\s*${tag.close}$`,
            ),
          ),
        }),
      ]);
      expect(captured).toContainEqual(
        expect.objectContaining({
          hook: "event",
          event: expect.objectContaining({
            type: "session.inbox.enqueued",
            data: expect.objectContaining({
              sessionID: resultEvent.sessionID,
              item: expect.objectContaining({
                type: "synthetic",
                payload: expect.objectContaining({
                  metadata: expect.objectContaining({ source: "subagent", childID: child, state: "completed" }),
                }),
              }),
            }),
          }),
        }),
      );
    } else {
      expect(resultEvent.result.output).toMatchObject({ status: "completed", output: "hooknostic-child-result" });
      expect(carriesResult("tool")).toHaveLength(1);
      expect(carriesResult("user")).toEqual([]);
    }
  }, 70000);
  // One `subagent*` drive: its hook captures and the generated hooks' trace.
  type TraceEntry = {
    event: string;
    nativeEvent?: string;
    toolKind?: string;
    turnId?: string;
    lastMessage?: string;
    sessionId?: string;
    agentId?: string;
    agentType?: string;
    correlationAgentId?: string;
    parentAgentId?: string;
    nativeId?: string;
    instance?: string;
  };
  async function driveSubagent(mode: string) {
    const result = await runProcess(process.execPath, ["--experimental-strip-types", V2_DRIVER, mode], {
      cwd: driveCwd(),
      env: driveEnv(),
      timeoutMs: 60000,
    });
    expect(result.code, result.stdout + result.stderr).toBe(0);
    const root = driveRoot(result.stdout);
    const playback = JSON.parse(await readFile(join(root, "result.json"), "utf8"));
    expect(playback.errors).toEqual([]);
    const captured = (await readFile(join(root, "captured/events.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const trace = (await readFile(join(root, "trace.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as TraceEntry);
    const created = captured.filter(
      (row) => row.hook === "event" && row.event.type === "session.created" && row.event.data?.parentID,
    );
    expect(created).toHaveLength(1);
    const { sessionID: child, parentID: parent, agent } = created[0].event.data;
    const executions = (type: string) =>
      captured.filter(
        (row) =>
          row.hook === "event" && row.event.type === `session.execution.${type}` && row.event.data?.sessionID === child,
      ).length;
    return { captured, trace, child, parent, agent, executions };
  }
  it("reports a finished subagent as one agent.stop under its parent, after the child's own turn.stop", async () => {
    const { trace, child, parent, agent, executions } = await driveSubagent("subagent");
    expect(executions("succeeded")).toBe(1);
    const stops = trace.filter((entry) => entry.event === "agent.stop");
    expect(stops).toEqual([
      expect.objectContaining({
        nativeEvent: "event",
        sessionId: parent,
        agentId: child,
        agentType: agent,
        correlationAgentId: child,
        parentAgentId: parent,
        lastMessage: "hooknostic-child-result",
      }),
    ]);
    expect(stops[0]).not.toHaveProperty("turnId");
    const childStop = trace.findIndex((entry) => entry.event === "turn.stop" && entry.sessionId === child);
    expect(childStop).toBeGreaterThanOrEqual(0);
    expect(trace[childStop + 1]).toMatchObject({ event: "agent.stop", agentId: child });
    // The child's creation is one agent.start under the parent (#232): after
    // the parent's subagent call, before the child's own session.start and stops.
    const starts = trace.filter((entry) => entry.event === "agent.start");
    expect(starts).toEqual([
      expect.objectContaining({
        nativeEvent: "event",
        sessionId: parent,
        agentId: child,
        agentType: agent,
        correlationAgentId: child,
        parentAgentId: parent,
      }),
    ]);
    const started = trace.indexOf(starts[0]!);
    expect(trace.findIndex((entry) => entry.event === "tool.before" && entry.toolKind === "agent")).toBeLessThan(
      started,
    );
    expect(trace.findIndex((entry) => entry.event === "session.start" && entry.sessionId === child)).toBeGreaterThan(
      started,
    );
    expect(childStop).toBeGreaterThan(started);
    // The child's own turn.stop names its agent ids; the parent's names none.
    expect(trace[childStop]).toMatchObject({ correlationAgentId: child, parentAgentId: parent });
    const parentStops = trace.filter((entry) => entry.event === "turn.stop" && entry.sessionId === parent);
    expect(parentStops.length).toBeGreaterThan(0);
    for (const entry of parentStops) {
      expect(entry.correlationAgentId).toBeUndefined();
      expect(entry.parentAgentId).toBeUndefined();
    }
  }, 70000);
  it("reports a subagent that failed before any text as agent.stop without a last message", async () => {
    const { trace, child, parent, executions } = await driveSubagent("subagent-fail");
    expect(executions("failed")).toBe(1);
    expect(executions("succeeded")).toBe(0);
    const stops = trace.filter((entry) => entry.event === "agent.stop");
    expect(stops).toEqual([expect.objectContaining({ sessionId: parent, agentId: child, parentAgentId: parent })]);
    expect(stops[0]).not.toHaveProperty("lastMessage");
  }, 70000);
  it("reports each completion of a followed-up subagent as its own agent.stop", async () => {
    const { trace, child, parent, executions } = await driveSubagent("subagent-followup");
    expect(executions("succeeded")).toBe(2);
    expect(
      trace
        .filter((entry) => entry.event === "agent.stop")
        .map(({ sessionId, agentId, lastMessage }) => ({ sessionId, agentId, lastMessage })),
    ).toEqual([
      { sessionId: parent, agentId: child, lastMessage: "hooknostic-child-result" },
      { sessionId: parent, agentId: child, lastMessage: "hooknostic-child-follow-up-result" },
    ]);
    // A follow-up creates no session, so the child started once.
    expect(trace.filter((entry) => entry.event === "agent.start").map(({ agentId }) => agentId)).toEqual([child]);
  }, 70000);
  it("reports each parent execution a late background child starts as its own turn stop", async () => {
    const result = await runProcess(process.execPath, ["--experimental-strip-types", V2_DRIVER, "subagent-late"], {
      cwd: driveCwd(),
      env: driveEnv(),
      timeoutMs: 60000,
    });
    expect(result.code, result.stdout + result.stderr).toBe(0);
    const root = driveRoot(result.stdout);
    const playback = JSON.parse(await readFile(join(root, "result.json"), "utf8"));
    expect(playback.errors).toEqual([]);
    const captured = (await readFile(join(root, "captured/events.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const parent = captured.find((row) => row.hook === "execute.after" && row.event.tool === "subagent").event
      .sessionID as string;
    const succeeded = captured.filter(
      (row) =>
        row.hook === "event" &&
        row.event.type === "session.execution.succeeded" &&
        row.event.data?.sessionID === parent,
    );
    const trace = (await readFile(join(root, "trace.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { event: string; turnId?: string; lastMessage?: string });
    const prompts = trace.filter((entry) => entry.event === "prompt.before").map((entry) => entry.turnId);
    const stops = trace.filter((entry) => entry.event === "turn.stop");
    // The parent's prompt and the child's; the child's stop carries its own.
    expect(prompts).toHaveLength(2);
    expect(prompts.every((id) => typeof id === "string")).toBe(true);
    if (backgroundSubagents()) {
      // The parent finished before the child, whose <subagent> message started a
      // second parent execution. No prompt hook started it, so it has no turn id.
      expect(succeeded).toHaveLength(2);
      expect(stops).toHaveLength(3);
      expect(stops.filter((entry) => entry.turnId === undefined)).toEqual([
        expect.objectContaining({ lastMessage: "tool capture complete" }),
      ]);
    } else {
      // In the foreground the parent waits for the child within one execution.
      expect(succeeded).toHaveLength(1);
      expect(stops).toHaveLength(2);
      expect(stops.every((entry) => typeof entry.turnId === "string")).toBe(true);
    }
    expect(stops.flatMap((entry) => (entry.turnId === undefined ? [] : [entry.turnId])).sort()).toEqual(
      [...prompts].sort(),
    );
    // The child's own turn.stop, then its agent.stop under the parent, however
    // late the child finishes.
    const child = captured.find(
      (row) => row.hook === "event" && row.event.type === "session.created" && row.event.data?.parentID === parent,
    ).event.data.sessionID as string;
    type Ids = {
      event: string;
      sessionId?: string;
      agentId?: string;
      correlationAgentId?: string;
      parentAgentId?: string;
    };
    const ordered = (trace as Ids[]).filter(
      (entry) => entry.event === "agent.stop" || (entry.event === "turn.stop" && entry.sessionId === child),
    );
    // The child's own turn.stop names its agent ids too (#232).
    expect(
      ordered.map(({ event, sessionId, agentId, correlationAgentId, parentAgentId }) => ({
        event,
        sessionId,
        agentId,
        correlationAgentId,
        parentAgentId,
      })),
    ).toEqual([
      { event: "turn.stop", sessionId: child, agentId: undefined, correlationAgentId: child, parentAgentId: parent },
      { event: "agent.stop", sessionId: parent, agentId: child, correlationAgentId: child, parentAgentId: parent },
    ]);
    // However many top-level executions the parent ran, none of its stops does.
    for (const entry of (trace as Ids[]).filter((row) => row.event === "turn.stop" && row.sessionId !== child))
      expect([entry.correlationAgentId, entry.parentAgentId]).toEqual([undefined, undefined]);
  }, 70000);
  // Children this plugin instance never saw created (#232), over `serve`.
  const runReload = (mode: string) =>
    runProcess(process.execPath, ["--experimental-strip-types", V2_DRIVER, mode], {
      cwd: driveCwd(),
      env: driveEnv(),
      timeoutMs: 90000,
    });
  async function driveReload(mode: string, ran?: Awaited<ReturnType<typeof runReload>>) {
    const result = ran ?? (await runReload(mode));
    expect(result.code, result.stdout + result.stderr).toBe(0);
    const root = driveRoot(result.stdout);
    const audit = JSON.parse(await readFile(join(root, "reload.json"), "utf8"));
    expect(audit.errors).toEqual([]);
    const trace = (await readFile(join(root, "trace.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as TraceEntry);
    return { audit, trace };
  }
  // Since #236 the old instance hands the child over when it is disposed, so
  // the new one knows it before its prompt; the restart test below is where
  // only the lookup can recognize it.
  it("recognizes a followed-up subagent after a plugin reload", async () => {
    const { audit, trace } = await driveReload("subagent-reload");
    const { parentID: parent, childID: child } = audit;
    // The old instance was disposed (the capture plugin's cleanup ran) before
    // the follow-up, and the child then completed once more.
    const records = audit.records as { hook: string; event: { type?: string; data?: { sessionID?: string } } }[];
    const cleanup = records.findIndex((row) => row.hook === "cleanup");
    expect(cleanup).toBeGreaterThanOrEqual(0);
    expect(cleanup).toBeLessThan(audit.reloadedAt);
    const completions = records.flatMap((row, index) =>
      row.hook === "event" && row.event.type === "session.execution.succeeded" && row.event.data?.sessionID === child
        ? [index]
        : [],
    );
    expect(completions).toHaveLength(2);
    expect(completions[1]).toBeGreaterThan(audit.reloadedAt);
    // The new instance never saw the child created: no second agent.start,
    // but the follow-up's stops still name the child and its parent.
    expect(trace.filter((entry) => entry.event === "agent.start").map(({ agentId }) => agentId)).toEqual([child]);
    expect(
      trace
        .filter((entry) => entry.event === "turn.stop" && entry.sessionId === child)
        .map(({ correlationAgentId, parentAgentId, lastMessage }) => ({
          correlationAgentId,
          parentAgentId,
          lastMessage,
        })),
    ).toEqual([
      { correlationAgentId: child, parentAgentId: parent, lastMessage: "hooknostic-child-result" },
      { correlationAgentId: child, parentAgentId: parent, lastMessage: "hooknostic-child-follow-up-result" },
    ]);
    expect(
      trace
        .filter((entry) => entry.event === "agent.stop")
        .map(({ sessionId, agentId, agentType, lastMessage }) => ({ sessionId, agentId, agentType, lastMessage })),
    ).toEqual([
      { sessionId: parent, agentId: child, agentType: "general", lastMessage: "hooknostic-child-result" },
      { sessionId: parent, agentId: child, agentType: "general", lastMessage: "hooknostic-child-follow-up-result" },
    ]);
  }, 100000);
  it("recognizes a followed-up subagent after a server restart, by looking up its parent", async () => {
    // A new process: no plugin instance hands the child over (#236), so the
    // lookup at the child's prompt is what recognizes it, on every build.
    const { audit, trace } = await driveReload("subagent-reload-restart");
    const { parentID: parent, childID: child } = audit;
    const records = audit.records as { hook: string; event: { type?: string; data?: { sessionID?: string } } }[];
    expect(records.filter((row) => row.hook === "setup").length).toBeGreaterThanOrEqual(2);
    const completions = records.flatMap((row, index) =>
      row.hook === "event" && row.event.type === "session.execution.succeeded" && row.event.data?.sessionID === child
        ? [index]
        : [],
    );
    expect(completions).toHaveLength(2);
    expect(completions[1]).toBeGreaterThan(audit.reloadedAt);
    expect(trace.filter((entry) => entry.event === "agent.start").map(({ agentId }) => agentId)).toEqual([child]);
    expect(
      trace
        .filter((entry) => entry.event === "turn.stop" && entry.sessionId === child)
        .map(({ correlationAgentId, parentAgentId }) => ({ correlationAgentId, parentAgentId })),
    ).toEqual([
      { correlationAgentId: child, parentAgentId: parent },
      { correlationAgentId: child, parentAgentId: parent },
    ]);
    expect(
      trace
        .filter((entry) => entry.event === "agent.stop")
        .map(({ sessionId, agentId, agentType }) => ({ sessionId, agentId, agentType })),
    ).toEqual([
      { sessionId: parent, agentId: child, agentType: "general" },
      { sessionId: parent, agentId: child, agentType: "general" },
    ]);
  }, 100000);
  it("recognizes a subagent child created through the API before plugin setup, where the API keeps its parent", async () => {
    const { audit, trace } = await driveReload("subagent-api-child");
    const { parentID: parent, childID: child } = audit;
    expect(audit.child).toMatchObject({ started: 1, succeeded: 1 });
    const childStops = trace.filter((entry) => entry.event === "turn.stop" && entry.sessionId === child);
    expect(childStops).toHaveLength(1);
    // Created before setup, so never seen created: no agent.start either way.
    expect(trace.filter((entry) => entry.event === "agent.start")).toEqual([]);
    // Branch on what this build's API did, not on its version: 2.0.17 dropped
    // the parentID, so the session is no child there.
    if (audit.keptParentID) {
      expect(childStops[0]).toMatchObject({ correlationAgentId: child, parentAgentId: parent });
      expect(trace.filter((entry) => entry.event === "agent.stop")).toEqual([
        expect.objectContaining({ sessionId: parent, agentId: child, agentType: "general", parentAgentId: parent }),
      ]);
    } else {
      expect([childStops[0]!.correlationAgentId, childStops[0]!.parentAgentId]).toEqual([undefined, undefined]);
      expect(trace.filter((entry) => entry.event === "agent.stop")).toEqual([]);
    }
  }, 100000);
  it("a subagent recovered after a plugin reload takes no stop prevention or notice", async () => {
    await expectNoPostToRecoveredChild("subagent-reload-stop");
  }, 100000);
  // Since #236 the reload above hands the child over; after a restart only
  // the lookup links it, so only this one pins that the lookup stores it.
  it("a subagent recovered after a server restart takes no stop prevention or notice", async () => {
    await expectNoPostToRecoveredChild("subagent-reload-restart-stop");
  }, 100000);
  async function expectNoPostToRecoveredChild(mode: string) {
    // With prevention and notices on every stop: the child's own stops must
    // post nothing, so prompting it once more starts exactly one execution
    // whose request carries neither the reason nor the notice.
    const { audit, trace } = await driveReload(mode);
    expect(audit.childAfter).toMatchObject({ started: 2, succeeded: 2 });
    expect(audit.childFinal).toMatchObject({ started: 3, succeeded: 3 });
    expect(audit.childRequests).toBe(3);
    expect(audit.childPosts).toBe(0);
    expect(
      trace
        .filter((entry) => entry.event === "turn.stop" && entry.sessionId === audit.childID)
        .map(({ correlationAgentId }) => correlationAgentId),
    ).toEqual([audit.childID, audit.childID, audit.childID]);
  }
  // A reload while a child runs (#236): OpenCode keeps the old plugin instance
  // until that execution ends (2.2.6, 2.3.0) or for good (2.0.17), and both
  // hear every event, with the same event ids.
  type Row = { hook: string; event: { id?: string; type?: string; data?: { sessionID?: string } } };
  // Thrown by .capture/opencode-v2/reload-audit.mjs for a timeout before its reload.
  const TRANSPORT_BEFORE_RELOAD = "hooknostic-transport-timeout-before-reload";
  async function driveRunning(mode: string) {
    // At most one more drive for each of two host conditions, never for a
    // failed assertion. The overlap is the host's timing: once among the
    // captured 2.3.0 runs the old instance went before the new one was set
    // up. A transport timeout before the reload has hit a local server about
    // once in 80 drives; the drive marks it, and nothing was tested yet.
    const redrives = new Set<string>();
    for (;;) {
      const ran = await runReload(mode);
      if (ran.code !== 0 && !redrives.has("transport") && (ran.stdout + ran.stderr).includes(TRANSPORT_BEFORE_RELOAD)) {
        redrives.add("transport");
        report(`[#236 re-drive] ${mode}: transport timeout before the reload`);
        continue;
      }
      const drive = await driveReload(mode, ran);
      if (!drive.audit.overlap && !redrives.has("overlap")) {
        redrives.add("overlap");
        report(`[#236 re-drive] ${mode}: no overlap`);
        continue;
      }
      return drive;
    }
  }
  // Distinct: on 2.0.17 the leaked old capture instance records each event again, with the same id.
  const completionIds = (
    records: Row[],
    sessionID: string,
    types = /^session\.execution\.(succeeded|failed|interrupted)$/,
  ) =>
    [
      ...new Set(
        records
          .filter(
            (row) =>
              row.hook === "event" && types.test(row.event.type ?? "") && row.event.data?.sessionID === sessionID,
          )
          .map((row) => row.event.id!),
      ),
    ].sort();
  const dispatched = (trace: TraceEntry[], event: string, key: "sessionId" | "agentId", id: string) =>
    trace.filter((entry) => entry.event === event && entry[key] === id);
  it("reports a session started while a reloaded plugin's old instance still runs once (#236)", async () => {
    const { audit, trace } = await driveRunning("subagent-reload-running");
    expect(audit.overlap).toBe(true);
    const fresh = audit.freshID as string;
    expect(dispatched(trace, "session.start", "sessionId", fresh)).toHaveLength(1);
    const prompts = dispatched(trace, "prompt.before", "sessionId", fresh).map((entry) => entry.turnId);
    expect(prompts).toHaveLength(1);
    // From the instance that took its prompt, so with that prompt's turn id.
    expect(
      dispatched(trace, "turn.stop", "sessionId", fresh).map(({ nativeId, turnId }) => ({ nativeId, turnId })),
    ).toEqual(completionIds(audit.records, fresh).map((nativeId) => ({ nativeId, turnId: prompts[0] })));
  }, 200000);
  it("reports every completion once across a reload while a subagent runs (#236)", async () => {
    const { audit, trace } = await driveRunning("subagent-reload-running");
    const {
      parentID: parent,
      childID: child,
      secondID: second,
    } = audit as { parentID: string; childID: string; secondID: string };
    // One turn.stop per completion: the parent's, the child's (running across
    // the reload, then followed up) and the new child's.
    for (const session of [parent, child, second])
      expect(
        dispatched(trace, "turn.stop", "sessionId", session)
          .map((entry) => entry.nativeId)
          .sort(),
      ).toEqual(completionIds(audit.records, session!));
    // One agent.stop per succeeded or failed child completion.
    for (const agent of [child, second])
      expect(
        dispatched(trace, "agent.stop", "agentId", agent!)
          .map((entry) => entry.nativeId)
          .sort(),
      ).toEqual(completionIds(audit.records, agent!, /^session\.execution\.(succeeded|failed)$/));
    // Each child started once, though a leaked old instance (2.0.17) also sees the new one created.
    expect(trace.filter((entry) => entry.event === "agent.start").map((entry) => entry.agentId)).toEqual([
      child,
      second,
    ]);
    expect(dispatched(trace, "session.start", "sessionId", second!)).toHaveLength(1);
    // The child that ran across the reload keeps its text and agent ids.
    expect(dispatched(trace, "turn.stop", "sessionId", child!)[0]).toMatchObject({
      lastMessage: "hooknostic-child-result",
      correlationAgentId: child,
      parentAgentId: parent,
    });
    expect(dispatched(trace, "agent.stop", "agentId", child!)[0]).toMatchObject({
      sessionId: parent,
      agentType: "general",
      lastMessage: "hooknostic-child-result",
    });
    // Each parent prompt's turn id on exactly one parent stop: the instance
    // that took the prompt reported it.
    const parentStops = dispatched(trace, "turn.stop", "sessionId", parent!);
    for (const turnId of dispatched(trace, "prompt.before", "sessionId", parent!).map((entry) => entry.turnId))
      expect(parentStops.filter((entry) => entry.turnId === turnId)).toHaveLength(1);
  }, 200000);
  it("a prompt steered into an execution the old instance still runs keeps its text and turn id (#236)", async () => {
    const { audit, trace } = await driveRunning("subagent-reload-running-steer");
    expect(audit.overlap).toBe(true);
    const { parentID: parent, childID: child } = audit as { parentID: string; childID: string };
    report(
      `[#236 steer] ${JSON.stringify({ child: audit.child, parent: audit.parent, parentRunning: audit.parentRunning })}`,
    );
    const turnIds = (session: string) =>
      dispatched(trace, "prompt.before", "sessionId", session).map((entry) => entry.turnId);
    // The child's first prompt, through the old instance, and the one steered into its execution.
    const [original, steered] = turnIds(child);
    expect(turnIds(child)).toHaveLength(2);
    const childStops = dispatched(trace, "turn.stop", "sessionId", child);
    expect(childStops.map((entry) => entry.nativeId).sort()).toEqual(completionIds(audit.records, child));
    // The execution the old instance ran: its text, and the id of the prompt that started it.
    expect(childStops[0]).toMatchObject({ lastMessage: "hooknostic-child-result", turnId: original });
    expect(dispatched(trace, "agent.stop", "agentId", child)[0]).toMatchObject({
      lastMessage: "hooknostic-child-result",
    });
    // A prompt steered into a running execution starts none of its own, so its
    // id is on no stop: absent, never wrong. One the host ran as its own
    // execution is on that execution's stop. Branch on what the host did: the
    // session's next event after the prompt is a start, or a completion.
    const records = audit.records as Row[];
    const startedItsOwn = (session: string, turnId: string | undefined) => {
      const at = records.findIndex(
        (row) => row.hook === "prompt" && (row.event as { messageID?: string }).messageID === turnId,
      );
      const next = records
        .slice(at + 1)
        .find(
          (row) =>
            row.hook === "event" &&
            row.event.data?.sessionID === session &&
            /^session\.execution\./.test(row.event.type ?? ""),
        );
      return next?.event.type === "session.execution.started";
    };
    for (const [session, turnId] of [
      [child, steered],
      [parent, turnIds(parent).at(-1)],
    ] as const)
      expect(trace.filter((entry) => entry.event === "turn.stop" && entry.turnId === turnId)).toHaveLength(
        startedItsOwn(session, turnId) ? 1 : 0,
      );
  }, 200000);
  it("prevents a stop once across a reload, and never a subagent's (#236)", async () => {
    const { audit, trace } = await driveRunning("subagent-reload-running-stop");
    expect(audit.overlap).toBe(true);
    // Each instance would prevent the fresh session's stop: its model saw the reason once.
    expect(audit.freshReasons).toBe(1);
    expect(audit.childPosts).toBe(0);
    const stops = trace
      .filter((entry) => entry.event === "turn.stop" || entry.event === "agent.stop")
      .map((entry) => `${entry.event} ${entry.nativeId}`);
    expect(new Set(stops).size).toBe(stops.length);
  }, 200000);
  it("observes typed tool failures and replaces rich output in recorded requests", async () => {
    const result = await runProcess(process.execPath, ["--experimental-strip-types", V2_DRIVER, "results"], {
      cwd: driveCwd(),
      env: driveEnv(),
      timeoutMs: 60000,
    });
    expect(result.code, result.stdout + result.stderr).toBe(0);
    const root = driveRoot(result.stdout);
    const playback = JSON.parse(await readFile(join(root, "result.json"), "utf8"));
    expect(playback.errors).toEqual([]);
    const trace = (await readFile(join(root, "results.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const errors = trace.filter((row) => row.event === "tool.error");
    expect(errors.filter((row) => row.tool.nativeName === "read")).toEqual([
      expect.objectContaining({
        tool: expect.objectContaining({ nativeName: "read", kind: "file.read" }),
        error: { message: "File not found: definitely-missing-hooknostic.txt" },
        correlation: { toolCallId: "call_probe_1" },
      }),
    ]);
    const customErrorCapture = opencodeV2CapabilityProfiles
      .flatMap((profile) => profile.source.validatedOn ?? [])
      .find((record) => record.artifact === "fixtures/opencode/2.0/tool-custom-error.input.json");
    expect(customErrorCapture).toBeDefined();
    const customErrors = errors.filter((row) => row.tool.nativeName === "probe_failure");
    // Require the recaptured behavior on that build and newer playback. The
    // exact transition between the two captured builds is not established.
    if (semver.gte(version, customErrorCapture!.version)) expect(customErrors).toHaveLength(1);
    else if (semver.eq(version, opencodeV2Harness.referenceVersion)) expect(customErrors).toHaveLength(0);
    else expect(customErrors.length).toBeLessThanOrEqual(1);
    if (customErrors.length) {
      expect(customErrors[0]).toMatchObject({
        error: { message: "hooknostic-thrown-tool-error" },
        correlation: { toolCallId: "call_probe_2" },
      });
    }
    expect(errors).toHaveLength(1 + customErrors.length);
    for (const name of ["probe_rich", "probe_object"]) {
      const original = trace.find((row) => row.tool.nativeName === name);
      expect(original.output).toEqual([{ type: "text", text: "hooknostic-native-content" }]);
      expect(original.raw.event.result).toEqual({
        content: original.output,
        output: { secret: "hooknostic-native-structured" },
        metadata: { sentinel: "hooknostic-native-metadata" },
      });
    }
    const messages = playback.requests.at(-1).messages.filter((row: { role: string }) => row.role === "tool");
    expect(messages).toContainEqual({
      role: "tool",
      tool_call_id: "call_probe_3",
      content: "hooknostic-portable-text",
    });
    expect(messages).toContainEqual({
      role: "tool",
      tool_call_id: "call_probe_4",
      content: JSON.stringify({ portable: "hooknostic-portable-object", count: 2 }),
    });
    expect(JSON.stringify(messages)).toContain("hooknostic-thrown-tool-error");
    expect(JSON.stringify(messages)).not.toContain("hooknostic-native-content");
  }, 70000);
  afterAll(async () => {
    const path = process.env["HOOKNOSTIC_PLAYBACK_INCONCLUSIVE_PATH"];
    if (enabled && path) await writeFile(path, JSON.stringify({ harness: "opencode-v2", scenarios: [] }) + "\n");
  });
  it("guards the exact MCP name without blocking a custom tool in the same namespace", async () => {
    for (const mode of ["mcp-allow", "mcp-block"]) {
      const driver = fileURLToPath(new URL("../../../.capture/opencode-v2/drive.mjs", import.meta.url));
      const result = await runProcess(process.execPath, ["--experimental-strip-types", driver, mode], {
        cwd: driveCwd(),
        env: driveEnv(),
        timeoutMs: 60000,
      });
      expect(result.code, result.stdout + result.stderr).toBe(0);
      const root = driveRoot(result.stdout);
      const playback = JSON.parse(await readFile(join(root, "result.json"), "utf8"));
      expect(playback.errors).toEqual([]);
      const captured = (await readFile(join(root, "captured/events.jsonl"), "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      const catalog = captured.find((row) => row.hook === "tool.registry").event;
      for (const name of ["hooknostic_echo", "custom_echo"])
        expect(catalog).toContainEqual(
          expect.objectContaining({
            name,
            id: `hooknostic_${name}`,
            options: { namespace: "hooknostic", codemode: true },
          }),
        );
      expect(captured.find((row) => row.hook === "mcp.registry").event.data).toEqual([
        { name: "hooknostic", status: { status: "connected" } },
      ]);
      const trace = (await readFile(join(root, "guard.jsonl"), "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(trace).toEqual([{ kind: "other", name: "hooknostic_hooknostic_echo", input: {} }]);
      const requests = (
        await readFile(join(root, "mcp-calls.jsonl"), "utf8").catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return "";
          throw error;
        })
      )
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      const modelRequests = JSON.stringify(playback.requests);
      expect(modelRequests).toContain("hooknostic-custom-output");
      if (mode === "mcp-allow") {
        expect(requests).toHaveLength(1);
        expect(requests[0]).toMatchObject({ method: "tools/call", params: { name: "hooknostic_echo", arguments: {} } });
        expect(modelRequests).toContain("hooknostic-mcp-tool-output");
      } else {
        expect(requests).toEqual([]);
        expect(modelRequests).toContain("hooknostic-mcp-denied");
        expect(modelRequests).not.toContain("hooknostic-mcp-tool-output");
      }
    }
  }, 140000);
  it("classifies captured tools and preserves Code Mode's outer boundary", async () => {
    // The drive seeds this pinned ripgrep for glob/grep, and fails if the
    // harness log shows a download or the seed was replaced (#264). Fetch it
    // here, before the drive's own timeout starts: up to three 20 s attempts on
    // a cold machine.
    await ensureRipgrep();
    const driver = fileURLToPath(new URL("../../../.capture/opencode-v2/drive.mjs", import.meta.url));
    const result = await runProcess(process.execPath, ["--experimental-strip-types", driver, "tools"], {
      cwd: driveCwd(),
      env: driveEnv(),
      timeoutMs: 60000,
    });
    expect(result.code, result.stdout + result.stderr).toBe(0);
    const root = driveRoot(result.stdout);
    // The seed ran and its check ran: a drive that skipped either could pass
    // on a machine where the harness's own download succeeds.
    expect(JSON.parse(await readFile(join(root, "ripgrep.json"), "utf8"))).toMatchObject({
      seeded: join(root, "cache", "opencode", "bin", process.platform === "win32" ? "rg.exe" : "rg"),
      downloaded: false,
      verified: true,
    });
    const playback = JSON.parse(await readFile(join(root, "result.json"), "utf8"));
    expect(playback.errors).toEqual([]);
    expect(await readFile(join(root, "project/probe.txt"), "utf8")).toBe("hooknostic-after-edit");
    const captured = (await readFile(join(root, "captured/events.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const completed = captured.filter((row) => row.hook === "execute.after" && row.event.status === "completed");
    expect(completed.find((row) => row.event.tool === "shell").event.result.output.output).toBe(
      join(root, "project/working directory"),
    );
    expectCompletedTools(captured, ["write", "read", "edit", "glob", "grep", "webfetch", "skill", "execute"]);
    const modelRequests = JSON.stringify(playback.requests);
    expect(modelRequests).toContain("hooknostic-webfetch-result");
    expect(modelRequests).toContain("hooknostic-mcp-tool-output");
    expect(modelRequests).toContain("<skill_content");
    expect(completed.filter((row) => row.event.tool === "skill").map((row) => row.event.input.id)).toEqual([
      "native",
      "hooknostic-injected",
    ]);
    expect(modelRequests).toContain("hooknostic-boundary-only");
    for (const name of ["websearch", "subagent"]) {
      expect(
        captured.some((row) => row.hook === "execute.before" && row.event.tool === name),
        name,
      ).toBe(true);
      expect(
        captured.some((row) => row.hook === "execute.after" && row.event.tool === name),
        name,
      ).toBe(false);
    }
    const trace = (await readFile(join(root, "trace.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    for (const [toolNativeName, toolKind] of Object.entries({
      write: "file.write",
      read: "file.read",
      edit: "file.edit",
      glob: "file.read",
      grep: "file.read",
      shell: "shell",
      webfetch: "web.fetch",
      skill: "other",
      execute: "other",
      hooknostic_hooknostic_echo: "other",
    }))
      expect(trace).toContainEqual(expect.objectContaining({ event: "tool.before", toolNativeName, toolKind }));
    // Kept for the dialect test below rather than asserted here, so a reworded
    // statement fails a test of its own (ADR-0029).
    toolsShellDialects = trace
      .filter((row) => row.event === "tool.before" && row.toolNativeName === "shell")
      .map((row) => row.shellDialect);
    // Both envelopes are visible. Neither carries an authoritative MCP identity.
    expect(trace.some((row) => row.toolKind === "mcp")).toBe(false);
    const inner = completed.find((row) => row.event.tool === "hooknostic_hooknostic_echo");
    expect(inner.event.input).toEqual({});
    expect(inner.event.result.content).toEqual([{ type: "text", text: "hooknostic-mcp-tool-output" }]);
  }, 140000);
  it("gives a captured shell call the dialect of the shell this build said it runs", (context) => {
    if (toolsShellDialects === undefined) return context.skip("the tools drive did not run");
    const expectation = openCodeShellDialectExpectation();
    if ("skip" in expectation) return context.skip(expectation.skip);
    expectOpenCodeShellDialect(toolsShellDialects, expectation.dialect);
  });
  it("loads a scoped npm coordinate from a read-only registry", async () => {
    const driver = fileURLToPath(new URL("../../../.capture/opencode-v2/drive.mjs", import.meta.url));
    const result = await runProcess(process.execPath, ["--experimental-strip-types", driver, "package-registry"], {
      cwd: driveCwd(),
      env: driveEnv(),
      timeoutMs: 60000,
    });
    expect(result.code, result.stdout + result.stderr).toBe(0);
    const root = driveRoot(result.stdout);
    const requests = JSON.parse(await readFile(join(root, "registry.json"), "utf8"));
    expect(requests).toContainEqual({ method: "GET", path: "/@hooknostic-probe/v2" });
    expect(requests).toContainEqual({ method: "GET", path: "/fixture.tgz" });
    expect(requests.every((request: { method: string }) => request.method === "GET")).toBe(true);
    const config = JSON.parse(await readFile(join(root, "project/opencode.json"), "utf8"));
    const manifest = JSON.parse(await readFile(join(root, "package-source/package.json"), "utf8"));
    expect(config.plugins).toEqual([`${manifest.name}@${manifest.version}`]);
    const startup = JSON.parse(await readFile(join(root, "mcp-startup.json"), "utf8"));
    const location = relative(join(root, "cache"), startup.root);
    expect(isAbsolute(location) || location.startsWith("..")).toBe(false);
    expect(startup.cwd).toBe(join(startup.root, "src"));
    expect(startup.marker).toBe("package-marker");
    const captured = (await readFile(join(root, "captured/events.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(captured.find((row) => row.hook === "mcp").event.data).toContainEqual(
      expect.objectContaining({ status: { status: "connected" } }),
    );
    expect(await readFile(join(root, "project/hooknostic-tool.txt"), "utf8")).toBe("hooknostic-rewritten");
  }, 70000);
  it.each(["lifecycle", "provider-anthropic", "provider-responses"])(
    "%s disposes and reloads registrations across separate sessions",
    async (mode) => {
      const driver = fileURLToPath(new URL("../../../.capture/opencode-v2/drive.mjs", import.meta.url));
      const result = await runProcess(process.execPath, ["--experimental-strip-types", driver, mode], {
        cwd: driveCwd(),
        env: driveEnv(),
        timeoutMs: 60000,
      });
      expect(result.code, result.stdout + result.stderr).toBe(0);
      const root = driveRoot(result.stdout);
      const capture = JSON.parse(await readFile(join(root, "lifecycle.json"), "utf8"));
      expect(capture.errors).toEqual([]);
      const path =
        mode === "provider-anthropic"
          ? "/v1/messages"
          : mode === "provider-responses"
            ? "/v1/responses"
            : "/v1/chat/completions";
      expect(capture.urls.length).toBeGreaterThan(0);
      expect(capture.urls.every((url: string) => url === `POST ${path}`)).toBe(true);
      for (const hook of ["context", "title", "generate", "compaction"])
        expect(
          capture.records.some((row: { hook: string }) => row.hook === hook),
          hook,
        ).toBe(true);
      expect(
        capture.requests.every((request: unknown) =>
          JSON.stringify(request).includes("hooknostic-context [model.request.before]"),
        ),
      ).toBe(true);
      expect(await readFile(join(root, "project/hooknostic-tool.txt"), "utf8")).toBe("hooknostic-rewritten");
      expect(capture.records.filter((row: { hook: string }) => row.hook === "setup")).toHaveLength(2);
      expect(capture.records.filter((row: { hook: string }) => row.hook === "cleanup")).toHaveLength(1);
      expect(
        capture.records
          .filter((row: { hook: string }) => row.hook === "prompt")
          .map((row: { event: { sessionID: string } }) => row.event.sessionID),
      ).toEqual(capture.sessions);
      expect(new Set(capture.sessions).size).toBe(2);
      expect((await traceEvents(join(root, "trace.jsonl"))).filter((event) => event === "prompt.before")).toHaveLength(
        2,
      );
      for (const kind of ["generate", "compact"]) {
        expect(capture.audits[kind].error).toBeUndefined();
        expect(capture.audits[kind].requests).toBeGreaterThan(0);
        expect(capture.audits[kind].contextRequests).toBe(capture.audits[kind].requests);
      }
      expect(capture.audits.compact.compactContextRequests).toBe(capture.audits.compact.requests);
      expect(
        capture.records.some((row: { event: { type: string } }) => row.event.type === "session.compaction.failed"),
      ).toBe(false);
      expect(capture.records).toContainEqual(
        expect.objectContaining({
          event: expect.objectContaining({
            type: "session.compaction.ended",
            data: expect.objectContaining({ text: expect.stringContaining("hooknostic-valid-compaction-summary") }),
          }),
        }),
      );
      const events = await traceEvents(join(root, "trace.jsonl"));
      expect(events.filter((event) => event === "context.compact.before")).toHaveLength(1);
      expect(events.filter((event) => event === "context.compact.after")).toHaveLength(1);
    },
    70000,
  );
  it.each(["sessions", "sessions-deny"])(
    "%s observes ask-only permissions and all execution outcomes",
    async (mode) => {
      const driver = fileURLToPath(new URL("../../../.capture/opencode-v2/drive.mjs", import.meta.url));
      const result = await runProcess(process.execPath, ["--experimental-strip-types", driver, mode], {
        cwd: driveCwd(),
        env: driveEnv(),
        timeoutMs: 60000,
      });
      expect(result.code, result.stdout + result.stderr).toBe(0);
      const root = driveRoot(result.stdout);
      const capture = JSON.parse(await readFile(join(root, "sessions.json"), "utf8"));
      expect(capture.errors).toEqual([]);
      expect(capture.outcomes.map((row: { executions: number }) => row.executions)).toEqual(
        mode === "sessions" ? [1, 1, 0, 0, 0, 0] : [1, 0, 0, 0, 0, 0],
      );
      for (const [index, type] of [
        [4, "failed"],
        [5, "interrupted"],
      ] as const)
        expect(capture.outcomes[index].records).toContainEqual(
          expect.objectContaining({ event: expect.objectContaining({ type: `session.execution.${type}` }) }),
        );
      const events = await traceEvents(join(root, "trace.jsonl"));
      expect(events.filter((event) => event === "permission.request")).toHaveLength(2);
      expect(events.filter((event) => event === "turn.stop")).toHaveLength(6);
      // The first session may precede lazy setup. Subsequent sessions are
      // created after the first prompt has completed and must be observed.
      for (const outcome of capture.outcomes.slice(1)) {
        expect(outcome.records).toContainEqual(
          expect.objectContaining({
            hook: "event",
            event: expect.objectContaining({
              type: "session.created",
              data: expect.objectContaining({ sessionID: outcome.sessionID }),
            }),
          }),
        );
      }
      const starts = capture.outcomes.flatMap((outcome: { records: { hook: string; event: { type: string } }[] }) =>
        outcome.records.filter((row) => row.hook === "event" && row.event.type === "session.created"),
      );
      expect(events.filter((event) => event === "session.start")).toHaveLength(starts.length);
    },
    70000,
  );
  // README, "Permission decline and siblings". `decline`: the generated hook's
  // permission.request block denies the ask; `decline-reply`: the user rejects
  // it through the API. Each alone, and beside a parallel call it allows that
  // finishes 5 s later. Stop prevention and notices are on.
  it.each(["decline", "decline-reply"])(
    "%s: a denied ask fails only its call, a declined one stops the execution, and only success takes posts",
    async (mode) => {
      const driver = fileURLToPath(new URL("../../../.capture/opencode-v2/drive.mjs", import.meta.url));
      const result = await runProcess(process.execPath, ["--experimental-strip-types", driver, mode], {
        cwd: driveCwd(),
        env: driveEnv(),
        timeoutMs: 100000,
      });
      expect(result.code, result.stdout + result.stderr).toBe(0);
      const root = driveRoot(result.stdout);
      const capture = JSON.parse(await readFile(join(root, "decline.json"), "utf8"));
      expect(capture.errors).toEqual([]);
      type Outcome = {
        scenario: string;
        terminals: { type: string; data: { reason?: string } }[];
        inbox: { type: string; data?: { item?: { type?: string; payload?: { text?: string } } } }[];
        trace: { event: string; nativeId?: string }[];
        files: Record<string, string | null>;
      };
      const outcomes: Outcome[] = capture.outcomes;
      expect(outcomes.map((outcome) => outcome.scenario)).toEqual(["single", "siblings"]);
      const posts = (outcome: Outcome) =>
        outcome.inbox
          .filter((event) => event.type === "session.inbox.enqueued" && event.data?.item?.type === "synthetic")
          .map((event) => event.data?.item?.payload?.text);
      const dispatched = (outcome: Outcome, event: string, nativeId?: string) =>
        outcome.trace.filter((row) => row.event === event && (nativeId === undefined || row.nativeId === nativeId));
      const [single, siblings] = outcomes as [Outcome, Outcome];
      if (mode === "decline") {
        // The deny is an ordinary tool error: the model continues, the
        // execution succeeds, the stop is prevented once and the next one
        // notified, and the parallel call runs to the end.
        for (const outcome of outcomes) {
          expect(
            outcome.terminals.map((terminal) => terminal.type),
            outcome.scenario,
          ).toEqual(["session.execution.succeeded", "session.execution.succeeded"]);
          expect(posts(outcome), outcome.scenario).toEqual([
            "stop prevented once by harness playback",
            "hooknostic-notify-marker",
          ]);
          expect(dispatched(outcome, "turn.stop"), outcome.scenario).toHaveLength(2);
        }
        expect(dispatched(single, "tool.error", "call_session_probe")).toHaveLength(1);
        expect(dispatched(siblings, "tool.error", "call_decline")).toHaveLength(1);
        expect(dispatched(siblings, "tool.after", "call_sibling")).toHaveLength(1);
        expect(siblings.files["siblingFinished"]).toBe("finished");
      } else {
        // A decline ends the execution as interrupted, which takes no post.
        // Neither the declined call nor, where the decline stops it, the
        // parallel one reaches execute.after.
        const userStop = semver.gte(
          version,
          validationRecord("fixtures/opencode/2.0/execution-interrupted-decline.input.json").version,
        );
        for (const outcome of outcomes) {
          expect(outcome.terminals, outcome.scenario).toEqual([
            expect.objectContaining({
              type: "session.execution.interrupted",
              data: expect.objectContaining({ reason: userStop ? "user" : "shutdown" }),
            }),
          ]);
          expect(posts(outcome), outcome.scenario).toEqual([]);
          expect(dispatched(outcome, "turn.stop"), outcome.scenario).toHaveLength(1);
          expect(dispatched(outcome, "tool.error"), outcome.scenario).toEqual([]);
        }
        expect(dispatched(single, "tool.after")).toEqual([]);
        expect(dispatched(siblings, "tool.after", "call_decline")).toEqual([]);
        expect(dispatched(siblings, "tool.after", "call_sibling")).toHaveLength(userStop ? 0 : 1);
        // A sibling the decline does not stop runs to the end before the
        // execution does. Whether a stopped one's process is killed before it
        // writes its marker was seen on Windows only, so it is not asserted.
        if (!userStop) expect(siblings.files["siblingFinished"]).toBe("finished");
      }
      for (const outcome of outcomes) expect(outcome.files["executed"], outcome.scenario).toBeNull();
    },
    110000,
  );
  // README, "Shell timeouts and background commands". One command outlives its
  // 1 s timeout; another is given the tool's background argument. Each writes
  // its marker when it finishes.
  it("reports a backgrounded shell command's launch notice, not its output", async () => {
    const driver = fileURLToPath(new URL("../../../.capture/opencode-v2/drive.mjs", import.meta.url));
    const result = await runProcess(process.execPath, ["--experimental-strip-types", driver, "shell-background"], {
      cwd: driveCwd(),
      env: driveEnv(),
      timeoutMs: 60000,
    });
    expect(result.code, result.stdout + result.stderr).toBe(0);
    const root = driveRoot(result.stdout);
    expect(JSON.parse(await readFile(join(root, "result.json"), "utf8")).errors).toEqual([]);
    const captured = await readEventRecords(join(root, "captured/events.jsonl"));
    const after = (id: string) =>
      captured.find(
        (row: any) => row.hook === "execute.after" && row.event.id === id && row.event.status === "completed",
      );
    const marker = (name: string) => readFile(join(root, "project", name), "utf8").catch(() => null);
    type Row = { event: string; toolKind?: string; nativeId?: string; turnId?: unknown; output?: unknown };
    const trace: Row[] = (await readFile(join(root, "trace.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    // The portable tool.after output, which must be exactly the content the
    // model was given, as JSON text for the checks below.
    const reported = (id: string) => {
      const rows = trace.filter((row) => row.event === "tool.after" && row.nativeId === id);
      expect(rows, id).toHaveLength(1);
      expect(rows[0]!.toolKind, id).toBe("shell");
      expect(rows[0]!.output, id).toEqual(after(id)?.event.result.content);
      return JSON.stringify(rows[0]!.output);
    };
    const shellId = (id: string) => {
      const shell = /shell ID: (sh_[A-Za-z0-9]+)/.exec(reported(id))?.[1];
      expect(shell, id).toEqual(expect.any(String));
      return shell!;
    };
    // The background argument: a launch notice at once, on every build probed.
    expect(reported("call_probe_2")).toContain("Command moved to the background");
    const launched = [shellId("call_probe_2")];
    // Outliving the timeout killed the command up to 2.3.0 and moves it to
    // the background from 2.3.1.
    const moved = semver.gte(
      version,
      validationRecord("fixtures/opencode/2.0/tool-shell-timeout-background-after.input.json").version,
    );
    if (moved) {
      expect(reported("call_probe_1")).toContain("was moved to the background");
      expect(after("call_probe_1").event.result.output.exitCode).toBeNull();
      launched.push(shellId("call_probe_1"));
    } else {
      expect(reported("call_probe_1")).toMatch(/timed out|exceeded timeout/i);
      expect(await marker("timeout-finished.txt")).toBeNull();
    }
    // The prompt started the first execution, whose stop carries its id.
    const prompts = trace.filter((row) => row.event === "prompt.before");
    expect(prompts).toHaveLength(1);
    expect(prompts[0]!.turnId).toEqual(expect.any(String));
    const stops = trace.filter((row) => row.event === "turn.stop");
    expect(stops[0]?.turnId).toBe(prompts[0]!.turnId);
    // From the first build seen waiting for them (2.0.17's run exited first),
    // each background command finished, and its result, a message no tool
    // hook saw, started an execution of its own, whose stop carries no turn id.
    const waited = semver.gte(
      version,
      validationRecord("fixtures/opencode/2.0/tool-shell-timeout-after.input.json").version,
    );
    if (waited) {
      expect(await marker("background-finished.txt")).toBe("finished");
      if (moved) expect(await marker("timeout-finished.txt")).toBe("finished");
      const events = captured.filter((row: any) => row.hook === "event");
      const terminal = /^session\.execution\.(succeeded|failed|interrupted)$/;
      const followOns = launched.map((shell) => {
        const delivered = events.findIndex(
          (row: any) =>
            row.event.type === "session.inbox.enqueued" &&
            row.event.data?.item?.type === "synthetic" &&
            new RegExp(`^<(?:shell|background-result kind="shell") id="${shell}"`).test(
              row.event.data.item.payload?.text ?? "",
            ),
        );
        expect(delivered, shell).toBeGreaterThan(-1);
        const later = events.slice(delivered + 1);
        // A new execution, not one the result was steered into.
        expect(later.find((row: any) => /^session\.execution\./.test(row.event.type))?.event.type, shell).toBe(
          "session.execution.started",
        );
        const end = later.find((row: any) => terminal.test(row.event.type));
        expect(end?.event.type, shell).toBe("session.execution.succeeded");
        const stop = stops.filter((row) => row.nativeId === end.event.id);
        expect(stop, shell).toHaveLength(1);
        expect(stop[0]!.turnId, shell).toBeUndefined();
        return end.event.id as string;
      });
      expect(new Set(followOns).size).toBe(launched.length);
      expect(stops).toHaveLength(1 + launched.length);
    }
  }, 70000);
  // README, "Code Mode call ids and permission prompts". One program calls the
  // MCP fixture tool and a custom tool together; every permission asks and is
  // answered once. Only the MCP call asks.
  it("keeps a Code Mode prompt on the program's call id, whatever ids its inner calls carry", async () => {
    const driver = fileURLToPath(new URL("../../../.capture/opencode-v2/drive.mjs", import.meta.url));
    const result = await runProcess(process.execPath, ["--experimental-strip-types", driver, "codemode-ask"], {
      cwd: driveCwd(),
      env: driveEnv(),
      timeoutMs: 90000,
    });
    expect(result.code, result.stdout + result.stderr).toBe(0);
    const root = driveRoot(result.stdout);
    const capture = JSON.parse(await readFile(join(root, "codemode.json"), "utf8"));
    expect(capture.errors).toEqual([]);
    expect(capture.terminals.map((terminal: { type: string }) => terminal.type)).toEqual([
      "session.execution.succeeded",
    ]);
    type Row = { event: string; toolNativeName?: string; toolCallId?: unknown };
    const trace: Row[] = capture.trace;
    // Exactly one dispatch of the event for the tool, carrying a non-empty id:
    // a call whose id went missing on both hooks must not pass as "equal".
    const onlyId = (event: string, toolNativeName: string): string => {
      const ids = trace
        .filter((row) => row.event === event && row.toolNativeName === toolNativeName)
        .map((row) => row.toolCallId);
      expect(ids, `${event} ${toolNativeName}`).toHaveLength(1);
      const [only] = ids;
      expect(typeof only === "string" && only !== "", `${event} ${toolNativeName}: ${JSON.stringify(only)}`).toBe(true);
      return only as string;
    };
    const program = onlyId("tool.before", "execute");
    expect(onlyId("tool.after", "execute")).toBe(program);
    const inner = ["hooknostic_hooknostic_echo", "hooknostic_custom_echo"].map((name) => {
      const before = onlyId("tool.before", name);
      expect(onlyId("tool.after", name), name).toBe(before);
      return before;
    });
    const ownIds = semver.gte(
      version,
      validationRecord("fixtures/opencode/2.0/permission-ask-codemode.input.json").version,
    );
    if (ownIds) {
      expect(new Set([program, ...inner]).size).toBe(3);
    } else {
      expect(inner).toEqual([program, program]);
    }
    // The prompt the MCP call raised carries the program's id either way.
    expect(capture.evaluations).toEqual([
      expect.objectContaining({
        action: "hooknostic_hooknostic_echo",
        effect: "ask",
        source: expect.objectContaining({ id: program }),
      }),
    ]);
    expect(onlyId("permission.request", "unknown")).toBe(program);
  }, 100000);
  // tool.before.requestApproval rests on ctx.permission.assert, which the build
  // this record names was the first to have (2.0.28 had none): read from the
  // record, as above, rather than written here.
  const approvalCapture = opencodeV2CapabilityProfiles
    .flatMap((profile) => profile.source.validatedOn ?? [])
    .find((record) => record.artifact === "fixtures/opencode/2.0/approval/evaluate-2.0.29.json");
  it("asks the user to approve a call a tool.before hook holds, and runs it only when allowed", async () => {
    expect(approvalCapture).toBeDefined();
    const level = adapter.capabilities({ id: "opencode", version, delivery: "project", output: "." }).matrix?.[
      "tool.before.requestApproval"
    ]?.level;
    const plan = routePlan("approval", version, approvalCapture!.version);
    if (!plan.drive) {
      // Not claimed below that build, so there is no request to drive.
      expect(level).toBeUndefined();
      announce(plan.line);
      return;
    }
    expect(level).toBe("approximate");
    const driver = fileURLToPath(new URL("../../../.capture/opencode-v2/drive.mjs", import.meta.url));
    const result = await runProcess(process.execPath, ["--experimental-strip-types", driver, "approval"], {
      cwd: driveCwd(),
      // The artifact is built for this build, where the cell is claimed.
      env: { ...driveEnv(), HKN_TARGET_VERSION: version },
      timeoutMs: 90000,
    });
    expect(result.code, result.stdout + result.stderr).toBe(0);
    const root = driveRoot(result.stdout);
    const capture = JSON.parse(await readFile(join(root, "approval.json"), "utf8"));
    expect(capture.errors).toEqual([]);
    type Outcome = { asked: unknown[]; executions: number; terminal: string; toolMessages: string[] };
    const outcome = Object.fromEntries(
      capture.outcomes.map((row: Outcome & { mode: string }) => [row.mode, row]),
    ) as Record<string, Outcome>;
    // Allowed by the session's rules, each request still asked, as the shim's own.
    for (const mode of ["once", "reject", "feedback"])
      expect(outcome[mode]!.asked, mode).toEqual([
        expect.objectContaining({
          action: "hooknostic-approval",
          resources: ["shell"],
          // The request id the shim correlates its own evaluation by: the
          // host passed it on, or the call would have been blocked unasked.
          metadata: {
            hooknostic: "approval",
            request: expect.any(String),
            reason: "approval requested by harness playback",
          },
        }),
      ]);
    expect(outcome["once"]).toMatchObject({ executions: 1, terminal: "session.execution.succeeded" });
    expect(outcome["reject"]).toMatchObject({ executions: 0, terminal: "session.execution.interrupted" });
    expect(outcome["feedback"]!.executions).toBe(0);
    expect(outcome["feedback"]!.toolMessages.join("\n")).toContain("hooknostic-approval-feedback");
    // A deny rule for the action denies without asking.
    expect(outcome["deny-rule"]).toMatchObject({ asked: [], executions: 0 });
    expect(outcome["deny-rule"]!.toolMessages.join("\n")).toContain("Permission denied: hooknostic-approval");
    const events = await traceEvents(join(root, "trace.jsonl"));
    expect(events.filter((event) => event === "tool.before")).toHaveLength(4);
    announce(
      routeLine("approval", {
        pinned: process.env["HOOKNOSTIC_PLAYBACK_VERSION"],
        version,
        reported: await readFile(join(root, "native-version.stdout.log"), "utf8").catch(() => ""),
        phases: parsePhases(await readFile(join(root, "phases.jsonl"), "utf8")),
      }),
    );
  }, 120000);
  // prompt.before.context.add rests on session instruction entries, which the
  // build this record names was the first to have (2.1.4 had none).
  const promptContextCapture = opencodeV2CapabilityProfiles
    .flatMap((profile) => profile.source.validatedOn ?? [])
    .find((record) => record.artifact === "fixtures/opencode/2.0/instructions/updated-2.2.0.json");
  it("puts each prompt's context where that turn's first request reads it", async () => {
    expect(promptContextCapture).toBeDefined();
    const level = adapter.capabilities({ id: "opencode", version, delivery: "project", output: "." }).matrix?.[
      "prompt.before.context.add"
    ]?.level;
    const plan = routePlan("prompt-context", version, promptContextCapture!.version);
    if (!plan.drive) {
      expect(level).toBeUndefined();
      announce(plan.line);
      return;
    }
    expect(level).toBe("approximate");
    const driver = fileURLToPath(new URL("../../../.capture/opencode-v2/drive.mjs", import.meta.url));
    const result = await runProcess(process.execPath, ["--experimental-strip-types", driver, "prompt-context"], {
      cwd: driveCwd(),
      env: { ...driveEnv(), HKN_TARGET_VERSION: version },
      timeoutMs: 90000,
    });
    expect(result.code, result.stdout + result.stderr).toBe(0);
    const root = driveRoot(result.stdout);
    const capture = JSON.parse(await readFile(join(root, "prompt-context.json"), "utf8"));
    expect(capture.errors).toEqual([]);
    type Message = { role: string; content: unknown };
    const marker = "hooknostic-context [prompt.before]";
    // The key the shim gives this plugin's entry for a prompt: the playback
    // artifact is plugin harness-playback, target opencode. A key the host
    // refused would leave no block under it, and the checks below would fail.
    const keyOf = (messageID: string) => {
      const key = promptContextKey(messageID, promptContextPlugin(openCodeV2PluginId("harness-playback", "opencode")));
      expect(key, messageID).toBeDefined();
      return key!;
    };
    const text = (message: Message) =>
      typeof message.content === "string" ? message.content : JSON.stringify(message.content);
    const [first, second, third] = (
      capture.turns as { requestsFrom: number; requestsTo: number; messageID: string }[]
    ).map((turn) => ({
      key: keyOf(turn.messageID),
      messages: (
        capture.requests.slice(turn.requestsFrom, turn.requestsTo) as { tools?: unknown[]; messages: Message[] }[]
      ).find((request) => request.tools?.length)!.messages,
    }));
    const inSystem = (turn: typeof first, key: string) =>
      text(turn!.messages.find((message) => message.role === "system")!).includes(
        `<context key="${key}">\n${marker}\n</context>`,
      );
    // Announced just before the turn's own prompt, escaped.
    const announced = (turn: typeof first) => {
      const update = text(turn!.messages.at(-2)!);
      return (
        turn!.messages.at(-2)!.role === "user" &&
        update.includes("<system-update>") &&
        update.includes(`&lt;context key="${turn!.key}"&gt;\n${marker}\n&lt;/context&gt;`)
      );
    };
    expect(inSystem(first, first!.key), "the first prompt's context in the system message").toBe(true);
    expect(announced(second), "the second prompt's context announced before it").toBe(true);
    expect(inSystem(second, first!.key), "the first context kept").toBe(true);
    // After the compaction both earlier entries are in the system message.
    expect(inSystem(third, first!.key) && inSystem(third, second!.key), "entries after compaction").toBe(true);
    expect(announced(third), "the third prompt's context announced before it").toBe(true);
    // A second prompt posted while the session's execution runs. Its prompt
    // hook runs when it is posted, so its entry is announced at the running
    // execution's next step: just before a steered prompt, which joins that
    // step, but ahead of a queued one, which the model reads a step later.
    type Concurrent = {
      timeline: { hook: string; messageID?: string }[];
      requests: { role: string; text?: string; fragments: string[] }[][];
    };
    const [steer, queue] = capture.concurrent as Concurrent[];
    const laterKey = (c: Concurrent) => keyOf(c.timeline.filter((row) => row.hook === "prompt")[1]!.messageID!);
    const announces = (message: { fragments: string[] } | undefined, key: string) =>
      message?.fragments.some((f) => f.includes("<system-update>") && f.includes(`&lt;context key="${key}"&gt;`)) ===
      true;
    const steered = steer!.requests.find((messages) => messages.some((m) => m.text === "Second prompt, steer."))!;
    const at = steered.findIndex((m) => m.text === "Second prompt, steer.");
    expect(announces(steered[at - 1], laterKey(steer!)), "a steered prompt's context just before it").toBe(true);
    const early = queue!.requests.find((messages) => messages.some((m) => announces(m, laterKey(queue!))));
    expect(early, "a queued prompt's context announced").toBeDefined();
    expect(
      early!.some((m) => m.text === "Second prompt, queue."),
      "a queued prompt's context announced before the prompt arrives",
    ).toBe(false);
    expect(queue!.requests.some((messages) => messages.some((m) => m.text === "Second prompt, queue."))).toBe(true);
    announce(
      routeLine("prompt-context", {
        pinned: process.env["HOOKNOSTIC_PLAYBACK_VERSION"],
        version,
        reported: await readFile(join(root, "native-version.stdout.log"), "utf8").catch(() => ""),
        phases: parsePhases(await readFile(join(root, "phases.jsonl"), "utf8")),
      }),
    );
  }, 120000);
  it("serves a nested checkout from its own copy and each location only its own sessions", async () => {
    const driver = fileURLToPath(new URL("../../../.capture/opencode-v2/drive.mjs", import.meta.url));
    const result = await runProcess(process.execPath, ["--experimental-strip-types", driver, "nested"], {
      cwd: driveCwd(),
      env: driveEnv(),
      timeoutMs: 120000,
    });
    expect(result.code, result.stdout + result.stderr).toBe(0);
    const root = driveRoot(result.stdout);
    const capture = JSON.parse(await readFile(join(root, "nested.json"), "utf8"));
    // OpenCode loads both copies for the nested location; each must stay active under its own id.
    expect(capture.nested.plugins.map((p: { status: string }) => p.status)).toEqual(["active", "active"]);
    expect(new Set(capture.nested.plugins.map((p: { id: string }) => p.id)).size).toBe(2);
    expect(capture.outer.plugins).toHaveLength(1);
    for (const [location, dispatches] of Object.entries(capture) as [string, { dispatches: string[] }][]) {
      expect(dispatches.dispatches).toContain(`${location}:turn.stop`);
      expect(
        dispatches.dispatches.every((row) => row.startsWith(`${location}:`)),
        dispatches.dispatches.join(", "),
      ).toBe(true);
    }
  }, 150000);
  it("prevents and notifies only after a succeeded top-level execution", async () => {
    const driver = fileURLToPath(new URL("../../../.capture/opencode-v2/drive.mjs", import.meta.url));
    const result = await runProcess(process.execPath, ["--experimental-strip-types", driver, "stop"], {
      cwd: driveCwd(),
      env: driveEnv(),
      timeoutMs: 120000,
    });
    expect(result.code, result.stdout + result.stderr).toBe(0);
    const root = driveRoot(result.stdout);
    const capture = JSON.parse(await readFile(join(root, "stops.json"), "utf8"));
    expect(capture.errors).toEqual([]);
    // Prevention starts exactly one more execution, carrying the reason as a
    // user-role message; the later notice starts none and reaches the model
    // only when the next user prompt runs.
    expect(capture.prevent).toMatchObject({ started: 2, succeeded: 2, reasonRequests: 1 });
    expect(capture.prevent.noticeRequestsBeforeFollowUp).toBe(0);
    expect(capture.prevent.noticeRequestsAfterFollowUp).toBeGreaterThan(0);
    expect(capture.interrupt).toMatchObject({ started: 1, interrupted: 1 });
    expect(capture.fail).toMatchObject({ started: 1, failed: 1 });
    expect(capture.child.created?.data.parentID).toBe(capture.child.parentID);
    expect(capture.child.child).toMatchObject({ started: 1, succeeded: 1 });
    // From 2.3.0 the child runs in the background. Its result reaches the parent
    // as a user message, and starts a third parent execution when it arrives
    // after the prevention continuation has ended; when it arrives sooner it
    // joins a running one. Earlier builds return it as the tool's result.
    const background = backgroundSubagents();
    expect(capture.child.launch).toBe(background ? "running" : "completed");
    expect(capture.child.subagentMessageRequests > 0).toBe(background);
    const extra = capture.child.parent.succeeded - 2;
    expect(extra).toBeGreaterThanOrEqual(0);
    expect(extra).toBeLessThanOrEqual(background ? 1 : 0);
    expect(capture.child.parent).toMatchObject({ started: 2 + extra, failed: 0, interrupted: 0 });
    const events = await traceEvents(join(root, "trace.jsonl"));
    // Every completion is still observed: three for the prevented session, one
    // each for the interrupt and the failure, and two (or three) parent plus one child.
    expect(events.filter((event) => event === "turn.stop")).toHaveLength(8 + extra);
    // session.synthetic does not run the prompt hook: six real prompts, including the child's.
    expect(events.filter((event) => event === "prompt.before")).toHaveLength(6);
    // ADR-0027: each prompt's execution reports that prompt's id; the two
    // synthetic continuations, and an execution a child's result starts, run
    // no prompt hook and report none. The interrupt and the failure end before
    // any text, so the six (or seven) other stops carry text.
    const trace = (await readFile(join(root, "trace.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { event: string; lastMessage?: string; turnId?: string });
    const stops = trace.filter((entry) => entry.event === "turn.stop");
    const prompts = trace.filter((entry) => entry.event === "prompt.before").map((entry) => entry.turnId);
    expect(prompts.every((id) => typeof id === "string")).toBe(true);
    expect(stops.flatMap((entry) => (entry.turnId === undefined ? [] : [entry.turnId])).sort()).toEqual(
      [...prompts].sort(),
    );
    expect(stops.filter((entry) => entry.turnId === undefined)).toEqual(
      Array.from({ length: 2 + extra }, () => expect.objectContaining({ lastMessage: expect.any(String) })),
    );
    expect(stops.filter((entry) => entry.lastMessage !== undefined)).toHaveLength(6 + extra);
    // The child's completion is also one agent.stop, under its parent. It
    // neither takes the parent's prevention nor posts: the counts above hold,
    // and the parent was told to keep working only by its own prevention.
    expect(capture.child.reasonMessages).toBe(1);
    expect(
      (trace as { event: string; sessionId?: string; agentId?: string }[])
        .filter((entry) => entry.event === "agent.stop")
        .map(({ sessionId, agentId }) => ({ sessionId, agentId })),
    ).toEqual([{ sessionId: capture.child.parentID, agentId: capture.child.childID }]);
  }, 150000);
  it.each(["project-remote", "package-remote"])(
    "%s executes Streamable HTTP with the declared headers",
    async (mode) => {
      const driver = fileURLToPath(new URL("../../../.capture/opencode-v2/drive.mjs", import.meta.url));
      const result = await runProcess(process.execPath, ["--experimental-strip-types", driver, mode], {
        cwd: driveCwd(),
        env: driveEnv(),
        timeoutMs: 60000,
      });
      expect(result.code, result.stdout + result.stderr).toBe(0);
      const root = driveRoot(result.stdout);
      const requests = JSON.parse(await readFile(join(root, "remote.json"), "utf8"));
      const calls = requests.filter((row: { body: { method: string } }) => row.body.method === "tools/call");
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({
        method: "POST",
        path: expect.any(String),
        headers: {
          "x-hooknostic": mode === "project-remote" ? "remote-expanded" : "${HKN_REMOTE_HEADER}",
        },
        body: { params: { name: "hooknostic_echo", arguments: {} } },
      });
      // The captured builds differ in whether they append codemode=false;
      // forwarding the declared endpoint and header is the portable contract.
      const url = new URL(calls[0].path, "http://127.0.0.1");
      expect(url.pathname).toBe("/http");
      expect([...url.searchParams.entries()]).toEqual(url.searchParams.has("codemode") ? [["codemode", "false"]] : []);
      const playback = JSON.parse(await readFile(join(root, "result.json"), "utf8"));
      expect(playback.errors).toEqual([]);
      expect(JSON.stringify(playback.requests)).toContain("hooknostic-remote-output");
      if (mode === "project-remote") {
        expect(requests.some((row: { path: string }) => row.path.includes("missing"))).toBe(false);
        const records = (await readFile(join(root, "captured/events.jsonl"), "utf8"))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line));
        expect(records.find((row) => row.hook === "mcp").event.data).toContainEqual(
          expect.objectContaining({ name: "missing", status: { status: "disabled" } }),
        );
      }
    },
    70000,
  );
  it.each(["remote", "remote-legacy"] as const)(
    "%s records the missing legacy SSE fallback",
    async (mode) => {
      const driver = fileURLToPath(new URL("../../../.capture/opencode-v2/drive.mjs", import.meta.url));
      const result = await runProcess(process.execPath, ["--experimental-strip-types", driver, mode], {
        cwd: driveCwd(),
        env: driveEnv(),
        timeoutMs: 60000,
      });
      expect(result.code, result.stdout + result.stderr).toBe(0);
      const root = driveRoot(result.stdout);
      const requests = JSON.parse(await readFile(join(root, "remote.json"), "utf8"));
      // The build's captured POSTs, each refused, and never the fallback GET
      // that would open the event stream (legacySsePosts).
      const sse = requests.filter((row: { path: string }) => row.path.startsWith("/sse"));
      expect(sse.filter((row: { method: string }) => row.method === "GET")).toEqual([]);
      expect(sse.map((row: { method: string; body: { method?: string } }) => [row.method, row.body.method])).toEqual(
        legacySsePosts(mode),
      );
      const records = (await readFile(join(root, "captured/events.jsonl"), "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(records.find((row) => row.hook === "mcp").event.data).toContainEqual(
        expect.objectContaining({ name: "sse", status: expect.objectContaining({ status: "failed" }) }),
      );
    },
    70000,
  );
  it("loads a hooks-only package installed from a local tarball", async () => {
    const driver = fileURLToPath(new URL("../../../.capture/opencode-v2/drive.mjs", import.meta.url));
    const result = await runProcess(process.execPath, ["--experimental-strip-types", driver, "package-hooks"], {
      cwd: driveCwd(),
      env: driveEnv(),
      timeoutMs: 60000,
    });
    expect(result.code, result.stdout + result.stderr).toBe(0);
    const root = driveRoot(result.stdout);
    expect(await readFile(join(root, "project/hooknostic-tool.txt"), "utf8")).toBe("hooknostic-rewritten");
  }, 70000);
  // README, "bash and cwd repair". A model that names `bash`, or passes `cwd`,
  // must not run a command the shell guards never saw as one, or saw running
  // somewhere else. Through project wiring, a `kind: "shell"` matcher and a
  // packed hooks-only package, which load at different points.
  it.each(["alias", "alias-match", "package-hooks-alias"])(
    "%s: a model's bash call runs only as a shell call the hooks saw, and a cwd call where tool.shell.cwd says",
    async (mode) => {
      const driver = fileURLToPath(new URL("../../../.capture/opencode-v2/drive.mjs", import.meta.url));
      const result = await runProcess(process.execPath, ["--experimental-strip-types", driver, mode], {
        cwd: driveCwd(),
        env: driveEnv(),
        timeoutMs: 60000,
      });
      expect(result.code, result.stdout + result.stderr).toBe(0);
      const root = driveRoot(result.stdout);
      expect(JSON.parse(await readFile(join(root, "result.json"), "utf8")).errors).toEqual([]);
      const captured = await readEventRecords(join(root, "captured/events.jsonl"));
      const trace = (await readFile(join(root, "trace.jsonl"), "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      const before = (id: string) => trace.filter((row) => row.event === "tool.before" && row.nativeId === id);
      const failure = (id: string) =>
        captured.find(
          (row: any) => row.hook === "event" && row.event.type === "session.tool.failed" && row.event.data?.id === id,
        )?.event.data.error?.message;
      const exists = (path: string) =>
        access(path).then(
          () => true,
          () => false,
        );
      const project = join(root, "project");
      if (bashRepaired()) {
        // The host's repair runs before the generated hooks' execute.before in
        // each mode here, so they see the `shell` call the host runs: the
        // rewrite and the block both apply, and the matcher runs.
        for (const id of ["call_probe_1", "call_probe_2"])
          expect(before(id), id).toEqual([expect.objectContaining({ toolNativeName: "shell", toolKind: "shell" })]);
        expect(await readFile(join(project, "hooknostic-tool.txt"), "utf8")).toBe("hooknostic-rewritten");
        expect(failure("call_probe_2")).toBe("blocked by harness playback");
      } else {
        // No repair: the hooks see `bash`, which no shape names, and the host
        // refuses the call. A `kind: "shell"` matcher does not run for it.
        for (const id of ["call_probe_1", "call_probe_2"]) {
          expect(before(id), id).toEqual(
            mode === "alias-match" ? [] : [expect.objectContaining({ toolNativeName: "bash", toolKind: "other" })],
          );
          expect(failure(id), id).toMatch(/^No tool named "bash"/);
        }
        expect(await exists(join(project, "hooknostic-tool.txt"))).toBe(false);
      }
      expect(await exists(join(project, "hooknostic-blocked.txt"))).toBe(false);
      // The model passed `cwd`. The hooks never see it: dropped up to 2.4.4,
      // renamed to `workdir` from 2.4.5. tool.shell.cwd says where it ran.
      const [shell] = before("call_probe_3");
      expect(shell).toMatchObject({ toolNativeName: "shell", toolKind: "shell" });
      expect(Object.keys(shell.toolInput)).not.toContain("cwd");
      const ranIn = cwdRenamed() ? join(project, "working directory") : project;
      expect(shell.shellCwd).toBe(cwdRenamed() ? ranIn : undefined);
      expect(await readFile(join(ranIn, "cwd-probe.txt"), "utf8")).toBe(ranIn);
    },
    70000,
  );
  it.each(["project-components", "package", "package-components"])(
    "%s loads skills and connects MCP",
    async (mode) => {
      const driver = fileURLToPath(new URL("../../../.capture/opencode-v2/drive.mjs", import.meta.url));
      const result = await runProcess(process.execPath, ["--experimental-strip-types", driver, mode], {
        cwd: driveCwd(),
        env: driveEnv(),
        timeoutMs: 60000,
      });
      expect(result.code, result.stdout + result.stderr).toBe(0);
      const root = driveRoot(result.stdout);
      const captured = (await readFile(join(root, "captured/events.jsonl"), "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      const startup = JSON.parse(await readFile(join(root, "mcp-startup.json"), "utf8"));
      const mcpRoot =
        mode === "project-components"
          ? join(root, "project/portable")
          : join(root, "relocated/node_modules/@hooknostic-probe/v2/package");
      expect(startup.root).toBe(mcpRoot);
      expect(startup.cwd).toBe(mode === "project-components" ? mcpRoot : join(mcpRoot, "src"));
      expect(startup.marker).toBe(mode === "project-components" ? "project-marker" : "package-marker");
      const servers = captured.find((row) => row.hook === "mcp").event.data;
      expect(servers).toContainEqual(expect.objectContaining({ status: { status: "connected" } }));
      const skills = captured.find((row) => row.hook === "skills").event;
      expect(skills).toContainEqual(
        expect.objectContaining({
          id:
            mode === "components"
              ? "hooknostic-injected"
              : mode === "project-components"
                ? "greet"
                : "combined-example/greet",
        }),
      );
      expect(await readFile(join(root, "project/hooknostic-tool.txt"), "utf8")).toBe(
        ["package", "project-components"].includes(mode) ? "hooknostic-rewritten" : "hooknostic-original",
      );
    },
    70000,
  );
  // The host's own switch, not Hooknostic's: a same-named entry the host layer
  // disabled is left alone, and the sibling projected server still starts.
  it("leaves a host-disabled projected MCP server alone and keeps the rest working", async () => {
    const driver = fileURLToPath(new URL("../../../.capture/opencode-v2/drive.mjs", import.meta.url));
    const result = await runProcess(
      process.execPath,
      ["--experimental-strip-types", driver, "project-components-host-disabled"],
      {
        cwd: driveCwd(),
        env: driveEnv(),
        timeoutMs: 60000,
      },
    );
    expect(result.code, result.stdout + result.stderr).toBe(0);
    const root = driveRoot(result.stdout);
    await expect(access(join(root, "project/portable/startup.json"))).rejects.toMatchObject({ code: "ENOENT" });
    await access(join(root, "project/portable/startup-other.json"));
    const captured = (await readFile(join(root, "captured/events.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(captured.find((row) => row.hook === "skills").event).toContainEqual(
      expect.objectContaining({ id: "greet" }),
    );
    expect(await readFile(join(root, "project/hooknostic-tool.txt"), "utf8")).toBe("hooknostic-rewritten");
    const playback = JSON.parse(await readFile(join(root, "result.json"), "utf8"));
    expect(playback.errors).toEqual([]);
    expect(playback.code).toBe(0);
  }, 70000);
  // The ADR-0015 default is preserved: an inherited entry the host left enabled is
  // Hooknostic's to replace, so this is what a presence-only guard would break.
  it("replaces a same-named projected MCP server the host left enabled", async () => {
    const driver = fileURLToPath(new URL("../../../.capture/opencode-v2/drive.mjs", import.meta.url));
    const result = await runProcess(
      process.execPath,
      ["--experimental-strip-types", driver, "project-components-host-enabled"],
      {
        cwd: driveCwd(),
        env: driveEnv(),
        timeoutMs: 60000,
      },
    );
    expect(result.code, result.stdout + result.stderr).toBe(0);
    const root = driveRoot(result.stdout);
    await access(join(root, "project/portable/startup.json"));
    await access(join(root, "project/portable/startup-other.json"));
    const captured = (await readFile(join(root, "captured/events.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(captured.find((row) => row.hook === "skills").event).toContainEqual(
      expect.objectContaining({ id: "greet" }),
    );
    expect(await readFile(join(root, "project/hooknostic-tool.txt"), "utf8")).toBe("hooknostic-rewritten");
    const playback = JSON.parse(await readFile(join(root, "result.json"), "utf8"));
    expect(playback.errors).toEqual([]);
    expect(playback.code).toBe(0);
  }, 70000);
  it.each([
    "rewrite",
    "block",
    "context",
    "output",
    "block-prompt",
    "handler-error",
    "internal-error",
    "unwritable-rewrite",
    "unwritable-rewrite-blocked",
  ] as const)(
    "%s reaches its observable effect",
    async (effect) => {
      const root = await mkdtemp(join(scratch.dir(), "hooknostic-v2-playback-"));
      try {
        const project = join(root, "project");
        await mkdir(project);
        // A refused rewrite, under each error policy: the original call goes on
        // with the report, or is blocked.
        const unwritable = effect === "unwritable-rewrite" || effect === "unwritable-rewrite-blocked";
        const reported = effect === "handler-error" || effect === "internal-error" || unwritable;
        const artifact = await buildPlaybackArtifact(
          adapter,
          project,
          effect === "unwritable-rewrite-blocked" ? { onHookError: "block" } : {},
        );
        const model = await startModelPlayback("openai-chat", effect === "block" ? "block" : "rewrite");
        try {
          await writeFile(
            join(project, "opencode.json"),
            JSON.stringify({
              model: "playback/hooknostic-playback",
              providers: {
                playback: {
                  env: ["HKN_PLAYBACK_KEY"],
                  package: "@opencode/ai/providers/openai-compatible",
                  settings: { baseURL: model.baseUrl + "/v1" },
                  models: { "hooknostic-playback": { limit: { context: 128000, output: 4096 } } },
                },
              },
            }),
          );
          // A launch as drive.mjs's (playbackLaunch): HOME and the XDG folders
          // in the root, the rest in the project's case folder, and the host's
          // credentials and settings removed before the drive's go in.
          const launch = playbackLaunch(project, "opencode", {
            set: {
              HOME: root,
              USERPROFILE: root,
              XDG_CONFIG_HOME: join(root, "config"),
              XDG_DATA_HOME: join(root, "data"),
              XDG_CACHE_HOME: join(root, "cache"),
              XDG_STATE_HOME: join(root, "state"),
            },
            roots: [root],
          });
          // What the launch cannot redirect (docs/testing.md), in this run's own output.
          const limit = profileReadLimit("opencode-v2", project);
          if (limit !== undefined) report(`[playback] ${limit}`);
          const settings = {
            PWD: project,
            HKN_PLAYBACK_KEY: "loopback",
            HOOKNOSTIC_PLAYBACK_TRACE: artifact.tracePath,
            HOOKNOSTIC_PLAYBACK_EFFECTS:
              effect === "context"
                ? "context-add"
                : effect === "output"
                  ? "replace-outputs"
                  : effect === "block-prompt"
                    ? "block-prompt"
                    : effect === "handler-error" || effect === "internal-error"
                      ? effect
                      : unwritable
                        ? "unwritable-rewrite"
                        : "",
          };
          // As in drive.mjs: the drive's own settings go in after the strip (.capture/network-egress).
          const extra = { ...settings, ...playbackQuiet.opencodeV2Env };
          const binary = process.env["HKN_OPENCODE_BINARY"] ?? "opencode";
          const detected = await runLaunched(launch, binary, ["--version"], { extra });
          expect(detected.stdout.trim()).toBe(`opencode v${version}`);
          const result = await runLaunched(
            launch,
            binary,
            [
              "run",
              "--standalone",
              "--auto",
              "--format",
              "json",
              // Observed on 2.0.17 and 2.2.7: run loads plugins in the
              // `serve --stdio` process it starts, and their console.error
              // reached run's stderr with --print-logs and neither stream nor
              // the log file without it (.capture/opencode-v2-plugin-stderr).
              ...(reported ? ["--print-logs"] : []),
              effect === "block-prompt" ? "hooknostic-block-this-prompt" : "Use the shell once, then stop.",
            ],
            { extra, timeoutMs: 45000 },
          );
          if (effect === "block-prompt") {
            expect(result.code).not.toBe(0);
            expect(model.requests).toHaveLength(0);
            expect(await traceEvents(artifact.tracePath)).toContain("prompt.before");
            return;
          }
          expect(result.code, result.stdout + result.stderr).toBe(0);
          expect(model.errors).toEqual([]);
          const events = await traceEvents(artifact.tracePath);
          expect(events).toContain("tool.before");
          expect(events).toContain("prompt.before");
          expect(events).toContain("turn.stop");
          // Session-start delivery is checked after lazy setup in the sessions
          // probe; the first standalone session can precede plugin subscription.
          const blocked = effect === "block" || effect === "unwritable-rewrite-blocked";
          if (!blocked) expect(events).toContain("tool.after");
          expect(model.requests.length).toBeGreaterThan(1);
          if (effect === "block")
            expect(await readFile(join(project, "hooknostic-blocked.txt"), "utf8").catch(() => null)).toBeNull();
          // Under onHookError: block, the refusal blocks the original call too.
          else if (effect === "unwritable-rewrite-blocked")
            expect(await readFile(join(project, "hooknostic-tool.txt"), "utf8").catch(() => null)).toBeNull();
          // The throw comes before the rewrite, so failing open runs the call as the
          // model sent it. An internal error is the rewrite itself failing: without
          // the shim's guard the host denies the call and no file is written
          // (.capture/opencode-v2-plugin-throw). A refused rewrite never changed
          // the input, so the original call is the one in force.
          else
            expect(await readFile(join(project, "hooknostic-tool.txt"), "utf8")).toContain(
              effect === "handler-error" || effect === "internal-error" || effect === "unwritable-rewrite"
                ? "hooknostic-original"
                : "hooknostic-rewritten",
            );
          if (unwritable) {
            expect(result.stderr).toMatch(PLAYBACK_UNWRITABLE_REWRITE_LINE);
            // A refusal the hook caused, not a Hooknostic defect.
            expect(result.stderr).not.toMatch(/^hooknostic internal/m);
          }
          // #175: in-process, the report's channel is console.error.
          if (effect === "handler-error") expect(result.stderr).toMatch(PLAYBACK_HANDLER_ERROR_LINE);
          if (effect === "internal-error") {
            expect(result.stderr).toMatch(PLAYBACK_INTERNAL_ERROR_LINE);
            // Only the constructed failure: nothing else, such as the subscription
            // ending as the host shuts down, may be reported as a defect.
            expect(result.stderr).not.toMatch(PLAYBACK_STRAY_INTERNAL_ERROR_LINE);
          }
          if (effect === "context")
            expect(
              model.requests.every((request) =>
                JSON.stringify(request).includes("hooknostic-context [model.request.before]"),
              ),
            ).toBe(true);
          if (effect === "output") expect(JSON.stringify(model.requests)).toContain("hooknostic-replaced-tool-output");
        } finally {
          await model.close();
        }
      } finally {
        // The run's own scratch: no artifact step collects it and no message
        // names it, so it goes. Retried while the exited harness lets go of it.
        await scratch.release(root);
      }
    },
    60000,
  );
});
