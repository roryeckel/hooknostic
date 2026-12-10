// The shared HKN_CAPTURE_DIR convention (.capture/README.md): a tee with no
// runner reads it with its own default, and the drift driver, which owns its
// run, keeps an inherited value away from the tees it starts.
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { readProjectToml } from "../packages/core/src/project-toml.js";
import { batchFile, batchWord, shellWord, withCommandLookupIn } from "../packages/testkit/src/command-lookup.js";
import { withoutNames } from "./environment-names.mjs";

const repo = fileURLToPath(new URL("..", import.meta.url));
const tempDirs = [];
const tempDir = (prefix) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};
/** This environment without HKN_CAPTURE_DIR as a child reads it: any spelling on Windows. */
const withoutCaptureDir = () => withoutNames(process.env, ["HKN_CAPTURE_DIR"]);

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("command-hook tees", () => {
  // Each appends the hook's stdin to <record folder>/Stop.jsonl.
  const run = (tee, env) =>
    spawnSync(process.execPath, [tee, "Stop"], {
      input: JSON.stringify({ hook_event_name: "Stop", stop_hook_active: true }),
      env,
      encoding: "utf8",
      timeout: 10_000,
    });

  it.each([
    ".capture/claude/capture.mjs",
    ".capture/codex-capture/capture.mjs",
    ".capture/claude-output/probe.mjs",
    ".capture/codex-output/probe.mjs",
  ])("%s records into HKN_CAPTURE_DIR, and beside itself when unset", (tee) => {
    // Both runs use a temporary copy, so whatever the tee does, its default
    // folder is never the checkout's.
    const copy = join(tempDir("hooknostic-tee-copy-"), "tee.mjs");
    copyFileSync(join(repo, tee), copy);
    const beside = join(copy, "..", "captured");

    const records = tempDir("hooknostic-tee-records-");
    const chosen = run(copy, { ...withoutCaptureDir(), HKN_CAPTURE_DIR: records });
    expect(chosen.status, chosen.stderr).toBe(0);
    expect(readdirSync(records)).toEqual(["Stop.jsonl"]);
    expect(readFileSync(join(records, "Stop.jsonl"), "utf8")).toContain('"hook_event_name":"Stop"');
    expect(existsSync(beside)).toBe(false);

    const fallback = run(copy, withoutCaptureDir());
    expect(fallback.status, fallback.stderr).toBe(0);
    expect(readdirSync(beside)).toEqual(["Stop.jsonl"]);
  });
});

describe("drift driver sessions", () => {
  // A stand-in harness fires one hook, loading the tee from the scratch folder
  // the way the real harness does, in the environment the driver gave it.
  const STAND_IN = `import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
const name = process.argv[2];
if (name === "opencode") {
  const plugin = await import(pathToFileURL(join(process.cwd(), ".opencode", "plugins", "hooknostic-capture.js")).href);
  const hooks = await plugin.default({ directory: process.cwd() });
  await hooks["chat.message"]({}, {});
} else if (name !== "git") {
  const tee = spawnSync(process.execPath, [join(process.cwd(), "capture.mjs"), "Stop"], { input: "{}" });
  process.exit(tee.status ?? 1);
}
`;
  const DRIVE = `const [driver, repo, harness, scratch] = process.argv.slice(2);
const { driveClaude, driveCodex, driveOpencode, prepareScratch } = await import(driver);
prepareScratch(repo, harness, scratch);
const result =
  harness === "claude"
    ? await driveClaude(scratch, { url: "http://127.0.0.1:9" })
    : harness === "codex"
      ? await driveCodex(scratch, { baseUrl: "http://127.0.0.1:9/v1", name: "stand-in" })
      : await driveOpencode(scratch, "stand-in");
process.exit(result.code ?? 1);
`;

  const harnesses = [
    ["claude", ["captured"], "Stop.jsonl"],
    ["codex", ["captured"], "Stop.jsonl"],
    ["opencode", [".opencode", "plugins", "captured"], "chat.message.jsonl"],
  ];
  // A child on Windows reads any spelling as HKN_CAPTURE_DIR; elsewhere another
  // spelling is another variable, which no tee reads.
  const spellings = process.platform === "win32" ? ["HKN_CAPTURE_DIR", "hkn_capture_dir"] : ["HKN_CAPTURE_DIR"];
  const cases = spellings.flatMap((spelling) => harnesses.map((harness) => [spelling, ...harness]));

  it.each(cases)("keep an inherited %s from moving the %s tee's records", (spelling, harness, folder, record) => {
    const root = tempDir("hooknostic-drift-records-");
    const bin = join(root, "bin");
    const scratch = join(root, "scratch");
    const inherited = join(root, "inherited");
    mkdirSync(bin);
    mkdirSync(inherited);
    const standIn = join(root, "stand-in.mjs");
    writeFileSync(standIn, STAND_IN);
    const drive = join(root, "drive.mjs");
    writeFileSync(drive, DRIVE);
    // `bin` is the whole PATH: the harness and the `git init` before it.
    for (const name of [harness, "git"]) {
      if (process.platform === "win32") {
        writeFileSync(
          join(bin, `${name}.cmd`),
          batchFile(`@${batchWord(process.execPath)} ${batchWord(standIn)} ${name} %*`),
        );
      } else {
        const launcher = join(bin, name);
        writeFileSync(launcher, `#!/bin/sh\nexec ${shellWord(process.execPath)} ${shellWord(standIn)} ${name} "$@"\n`);
        chmodSync(launcher, 0o755);
      }
    }
    const driver = pathToFileURL(join(repo, "scripts/drive-capture-session.mjs")).href;
    const result = spawnSync(process.execPath, ["--experimental-strip-types", drive, driver, repo, harness, scratch], {
      cwd: root,
      encoding: "utf8",
      timeout: 60_000,
      env: withCommandLookupIn(bin, { ...withoutCaptureDir(), [spelling]: inherited }),
    });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    // Where the driver reads them, not where the inherited value pointed.
    expect(readdirSync(join(scratch, ...folder))).toContain(record);
    expect(readdirSync(inherited)).toEqual([]);
  });
});

describe("Codex model-request and Stop-notice runners", () => {
  // Both drives start Codex in probeEnvironment(); runner.mjs has no side
  // effects, so this loads it without starting Codex.
  const runner = () => import(pathToFileURL(join(repo, ".capture/codex-model-request/runner.mjs")).href);

  it.each(["win32", "linux"])("drops credentials and harness settings in any spelling on %s", async (platform) => {
    const { probeEnvironment } = await runner();
    const env = probeEnvironment(
      {
        Gh_Token: "token",
        Openai_Api_Key: "key",
        codex_home: "inherited",
        Claude_Code_Entrypoint: "cli",
        Ai_Agent: "agent",
        Hkn_Probe: "kept",
        PATH: "path",
      },
      { CODEX_HOME: "home" },
      { platform },
    );
    expect(env).toEqual({ Hkn_Probe: "kept", PATH: "path", CODEX_HOME: "home" });
  });

  it.each(["win32", "linux"])("drops a credential under the probe's own prefixes on %s", async (platform) => {
    const { probeEnvironment } = await runner();
    const env = probeEnvironment(
      {
        HKN_API_KEY: "key",
        HOOKNOSTIC_PROJECT_TOKEN: "token",
        Hkn_Secret: "secret",
        hooknostic_password: "password",
        HKN_PROBE: "kept",
        HOOKNOSTIC_CODEX_BIN: "codex",
      },
      {},
      { platform },
    );
    expect(env).toEqual({ HKN_PROBE: "kept", HOOKNOSTIC_CODEX_BIN: "codex" });
  });

  it("keeps an inherited HKN_CAPTURE_DIR away, and passes each name it sets in one spelling", async () => {
    const { probeEnvironment } = await runner();
    const env = probeEnvironment(
      { Hkn_Capture_Dir: "inherited", hkn_tee_answers: "inherited", HKN_OTHER: "kept" },
      { HKN_TEE_ANSWERS: "answers" },
      { platform: "win32" },
    );
    expect(env).toEqual({ HKN_OTHER: "kept", HKN_TEE_ANSWERS: "answers" });
    // The runner's own folder replaces any inherited one.
    expect(
      probeEnvironment({ HKN_CAPTURE_DIR: "inherited" }, { HKN_CAPTURE_DIR: "scratch" }, { platform: "linux" }),
    ).toEqual({ HKN_CAPTURE_DIR: "scratch" });
  });

  it("writes a config.toml that names any scratch path exactly", async () => {
    const { codexConfig, tomlString } = await runner();
    // A --scratch under a folder named O'Brien, as Windows writes it, and a
    // folder name with a double quote, which POSIX allows.
    const project = 'C:\\Users\\O\'Brien\\scratch "one"\\project';
    const text = codexConfig({
      model: "hooknostic-playback",
      baseUrl: "http://127.0.0.1:4000",
      project,
      settings: ["model_auto_compact_token_limit = 10000"],
      provider: ["request_max_retries = 0", "stream_max_retries = 2"],
    });
    const config = readProjectToml(text);
    expect(config).toMatchObject({
      model: "hooknostic-playback",
      model_auto_compact_token_limit: 10000,
      model_providers: {
        hooknostic_playback: { base_url: "http://127.0.0.1:4000/v1", request_max_retries: 0, stream_max_retries: 2 },
      },
      windows: { sandbox: "unelevated" },
    });
    expect(config.projects).toEqual({ [project]: { trust_level: "trusted" } });
    // Control characters too, in the one form a basic string allows.
    const odd = "tab\there\nline\u007fdel";
    expect(readProjectToml(`value = ${tomlString(odd)}`)).toEqual({ value: odd });
  });

  it("splits --scratch off the arguments, resolved against the working folder", async () => {
    const { scratchOption } = await runner();
    const cwd = tempDir("hooknostic-runner-cwd-");
    expect(scratchOption(["--surface", "exec", "--scratch", "runs", "notify"], cwd)).toEqual({
      scratch: join(cwd, "runs"),
      rest: ["--surface", "exec", "notify"],
    });
    expect(scratchOption(["cadence"], cwd)).toEqual({ scratch: undefined, rest: ["cadence"] });
    expect(() => scratchOption(["--scratch"], cwd)).toThrow(/needs a folder/);
    expect(() => scratchOption(["--scratch", "--surface"], cwd)).toThrow(/needs a folder/);
  });
});
