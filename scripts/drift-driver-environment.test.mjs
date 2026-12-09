import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterAll, beforeAll, expect, it } from "vitest";

import { codexAccountSkillArgs, runProcess, startModelPlayback } from "../packages/cli/test/harness-playback.js";

const driver = fileURLToPath(new URL("./drive-capture-session.mjs", import.meta.url));
const root = mkdtempSync(join(tmpdir(), "hooknostic-drift-env-"));
const bin = join(root, "bin");
// The developer's account home, as the driver inherits it.
const account = join(root, "account");

// Settings a developer's or a runner's shell may hold, spelled in mixed case
// where a harness on Windows reads them regardless of case.
const inherited = {
  CLAUDE_CONFIG_DIR: join(root, "inherited-claude-config"),
  Claude_Code_Shell_Prefix: "inherited-prefix",
  ANTHROPIC_MODEL: "inherited-model",
  Harness_Llm_Proxy_Key: "inherited-proxy-key",
  OPENAI_BASE_URL: "https://inherited.invalid/v1",
  Opencode_Config_Content: '{"mcp":{"inherited":{"type":"local","command":["inherited"]}}}',
  Openchamber_Runtime: "inherited-runtime",
  // The account's home and harness directories, which a drive must replace
  // with scratch ones rather than pass on.
  HOME: account,
  USERPROFILE: account,
  CODEX_HOME: join(account, ".codex"),
  XDG_DATA_HOME: join(account, ".local", "share"),
  XDG_CACHE_HOME: join(account, ".cache"),
  XDG_STATE_HOME: join(account, ".local", "state"),
};

beforeAll(() => {
  mkdirSync(bin);
  mkdirSync(account);
  // A stand-in harness that records the environment and arguments it was started with.
  writeFileSync(
    join(bin, "record-env.mjs"),
    'import { writeFileSync } from "node:fs"; writeFileSync(process.env.HKN_ENV_RECORD, JSON.stringify({ env: process.env, argv: process.argv.slice(2) }));\n',
  );
  for (const harness of ["claude", "codex", "copilot", "opencode"]) {
    if (process.platform === "win32") {
      writeFileSync(join(bin, `${harness}.cmd`), '@node "%~dp0\\record-env.mjs" %*\r\n');
    } else {
      const launcher = join(bin, harness);
      writeFileSync(launcher, '#!/bin/sh\nexec node "$(dirname "$0")/record-env.mjs" "$@"\n');
      chmodSync(launcher, 0o755);
    }
  }
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

/**
 * Runs the driver against the stand-in, and returns what the harness received,
 * names upper-cased. `extra` is the caller's own setting: it replaces any
 * inherited spelling of the same name, as one variable does on Windows.
 */
async function drive(harness, args, extra = {}) {
  const scratch = join(root, `${harness}-${args.join("-") || "playback"}-scratch`);
  return recordDrive(harness, args, extra, scratch, [driver, harness, "--scratch", scratch, ...args]);
}

/**
 * Calls the driver's OpenCode drive alone: the driver's own run first installs
 * the plugin dependency from npm, which this stand-in does not need.
 */
async function driveOpencode() {
  const scratch = join(root, "opencode-scratch");
  mkdirSync(scratch, { recursive: true });
  const call = join(root, "drive-opencode.mjs");
  writeFileSync(
    call,
    'const { driveOpencode } = await import(process.argv[2]); await driveOpencode(process.argv[3], "hooknostic-drift");\n',
  );
  return recordDrive("opencode", [], {}, scratch, [call, pathToFileURL(driver).href, scratch]);
}

async function recordDrive(harness, args, extra, scratch, argv) {
  const record = join(root, `${harness}-${args.join("-") || "playback"}.json`);
  const own = new Set(Object.keys(extra).map((name) => name.toUpperCase()));
  const shell = Object.fromEntries(Object.entries(inherited).filter(([name]) => !own.has(name.toUpperCase())));
  const result = await runProcess(process.execPath, ["--experimental-strip-types", ...argv], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    timeoutMs: 90_000,
    env: {
      ...process.env,
      ...shell,
      ...extra,
      PATH: `${bin}${process.platform === "win32" ? ";" : ":"}${process.env.PATH ?? ""}`,
      HKN_ENV_RECORD: record,
    },
  });
  expect(existsSync(record), `the stand-in ${harness} never ran: ${result.stdout}\n${result.stderr}`).toBe(true);
  const received = JSON.parse(readFileSync(record, "utf8"));
  return {
    scratch,
    argv: received.argv,
    env: new Map(Object.entries(received.env).map(([name, value]) => [name.toUpperCase(), value])),
  };
}

it("gives the Claude drive its own config directory, never the inherited one or the account's", async () => {
  const { scratch, env } = await drive("claude", []);
  const configDir = env.get("CLAUDE_CONFIG_DIR");
  expect(configDir).toBeTypeOf("string");
  expect(configDir).not.toBe(inherited.CLAUDE_CONFIG_DIR);
  expect(configDir.startsWith(scratch)).toBe(true);
  expect(JSON.parse(readFileSync(join(configDir, ".claude.json"), "utf8"))).toMatchObject({
    hasCompletedOnboarding: true,
  });
  expect(env.has("CLAUDE_CODE_SHELL_PREFIX")).toBe(false);
  expect(env.get("ANTHROPIC_MODEL")).toBeUndefined();
  expect(env.has("HARNESS_LLM_PROXY_KEY")).toBe(false);
}, 120_000);

it("keeps the drift proxy credential from a Codex drive that does not use the proxy", async () => {
  const { env } = await drive("codex", []);
  expect(env.has("HARNESS_LLM_PROXY_KEY")).toBe(false);
  expect(env.has("OPENAI_BASE_URL")).toBe(false);
}, 120_000);

it("restores the drift proxy credential for the Codex llm drive's provider alone", async () => {
  const proxy = await startModelPlayback("openai-responses", "rewrite");
  try {
    // The canonical name, as the drift workflow sets it: the driver reads
    // exactly HARNESS_LLM_PROXY_KEY, and on POSIX a differently cased name is
    // another variable. The stripping tests above keep the mixed-case spelling.
    const { env } = await drive("codex", ["--transport", "llm"], {
      HARNESS_LLM_MODEL: "hooknostic-drift-test",
      HARNESS_LLM_PROXY_URL: proxy.baseUrl,
      HARNESS_LLM_PROXY_KEY: "drift-proxy-key",
    });
    expect(env.get("HARNESS_LLM_PROXY_KEY")).toBe("drift-proxy-key");
  } finally {
    await proxy.close();
  }
}, 120_000);

/** The drive's account home is a scratch one: HOME and USERPROFILE agree, and on Windows HOMEDRIVE and HOMEPATH. */
function expectScratchHome(env) {
  const home = env.get("HOME");
  expect(home).toBeTypeOf("string");
  expect(home).not.toBe(account);
  expect(home.startsWith(account)).toBe(false);
  expect(env.get("USERPROFILE")).toBe(home);
  if (process.platform === "win32") expect(`${env.get("HOMEDRIVE")}${env.get("HOMEPATH")}`).toBe(home);
  expect(existsSync(home)).toBe(true);
  return home;
}

it("gives the Codex drive its own CODEX_HOME and home, never the inherited ones", async () => {
  const { env, argv } = await drive("codex", []);
  // On Windows Codex finds the profile's ~/.agents skills whatever HOME says;
  // the drive disables each one (empty elsewhere, or with none there).
  const rules = codexAccountSkillArgs();
  expect(argv.filter((arg, index) => arg.startsWith("skills.config=") && argv[index - 1] === "-c")).toEqual(
    rules.slice(1),
  );
  expectScratchHome(env);
  const codexHome = env.get("CODEX_HOME");
  expect(codexHome).toBeTypeOf("string");
  expect(codexHome.startsWith(account)).toBe(false);
  expect(existsSync(codexHome)).toBe(true);
  expect(env.has("OPENCHAMBER_RUNTIME")).toBe(false);
}, 120_000);

it("gives the OpenCode drive its own home and XDG directories, and none of the host's OPENCODE or OPENCHAMBER settings", async () => {
  const { scratch, env } = await driveOpencode();
  const home = expectScratchHome(env);
  expect(env.get("PWD")).toBe(scratch);
  expect(env.get("XDG_CONFIG_HOME")?.startsWith(scratch)).toBe(true);
  for (const name of ["XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME"]) {
    // Outside the project, which OpenCode snapshots into its data directory.
    expect(env.get(name)?.startsWith(home), name).toBe(true);
  }
  expect(env.has("OPENCODE_CONFIG_CONTENT")).toBe(false);
  expect(env.has("OPENCHAMBER_RUNTIME")).toBe(false);
}, 120_000);

it("gives the Copilot drive a scratch home beside its COPILOT_HOME", async () => {
  const { scratch, env } = await drive("copilot", []);
  expectScratchHome(env);
  expect(env.get("COPILOT_HOME")?.startsWith(scratch)).toBe(true);
}, 120_000);
