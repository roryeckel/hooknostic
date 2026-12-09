import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, expect, it } from "vitest";

import { runProcess, startModelPlayback } from "../packages/cli/test/harness-playback.js";

const driver = fileURLToPath(new URL("./drive-capture-session.mjs", import.meta.url));
const root = mkdtempSync(join(tmpdir(), "hooknostic-drift-env-"));
const bin = join(root, "bin");

// Settings a developer's or a runner's shell may hold, spelled in mixed case
// where a harness on Windows reads them regardless of case.
const inherited = {
  CLAUDE_CONFIG_DIR: join(root, "inherited-claude-config"),
  Claude_Code_Shell_Prefix: "inherited-prefix",
  ANTHROPIC_MODEL: "inherited-model",
  Harness_Llm_Proxy_Key: "inherited-proxy-key",
  OPENAI_BASE_URL: "https://inherited.invalid/v1",
};

beforeAll(() => {
  mkdirSync(bin);
  // A stand-in harness that records the environment it was started with.
  writeFileSync(
    join(bin, "record-env.mjs"),
    'import { writeFileSync } from "node:fs"; writeFileSync(process.env.HKN_ENV_RECORD, JSON.stringify(process.env));\n',
  );
  for (const harness of ["claude", "codex"]) {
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
  const record = join(root, `${harness}-${args.join("-") || "playback"}.json`);
  const own = new Set(Object.keys(extra).map((name) => name.toUpperCase()));
  const shell = Object.fromEntries(Object.entries(inherited).filter(([name]) => !own.has(name.toUpperCase())));
  const result = await runProcess(
    process.execPath,
    ["--experimental-strip-types", driver, harness, "--scratch", scratch, ...args],
    {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      timeoutMs: 90_000,
      env: {
        ...process.env,
        ...shell,
        ...extra,
        PATH: `${bin}${process.platform === "win32" ? ";" : ":"}${process.env.PATH ?? ""}`,
        HKN_ENV_RECORD: record,
      },
    },
  );
  expect(existsSync(record), `the stand-in ${harness} never ran: ${result.stdout}\n${result.stderr}`).toBe(true);
  const received = JSON.parse(readFileSync(record, "utf8"));
  return { scratch, env: new Map(Object.entries(received).map(([name, value]) => [name.toUpperCase(), value])) };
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
