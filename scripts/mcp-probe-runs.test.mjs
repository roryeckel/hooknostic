// The two MCP probes (.capture/mcp-child-path/probe.mjs and
// .capture/agent-plugin-mcp-placeholders/probe.mjs) run whole, with stand-ins
// for claude, opencode and codex first on PATH: each stand-in starts the MCP
// server the plugin declares, the way its harness's configuration names it,
// in the environment the probe's launch gave it. What this proves is that
// every case's record comes back to the probe. What the records say is the
// real harnesses' business: a stand-in passes its whole environment and
// contacts no remote server, so each probe's own content checks, its last
// step, fail here, and the tests require that they are the only failure.
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, expect, it } from "vitest";

import { batchFile, batchWord, shellWord } from "../packages/testkit/src/command-lookup.js";
import { withoutNames } from "./environment-names.mjs";

const repo = fileURLToPath(new URL("..", import.meta.url));
const made = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

// One script for the three harnesses (its first argument names which).
const STAND_IN = String.raw`
import { spawn } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [name, ...args] = process.argv.slice(2);
const VERSIONS = { claude: "2.1.278 (Claude Code)", opencode: "1.18.18", codex: "codex-cli 0.153.0" };
if (args[0] === "--version") {
  console.log(VERSIONS[name]);
  process.exit(0);
}

/** A stdio MCP server, started and disconnected at once, as a client listing servers does. */
function start(command, commandArgs, { cwd, env }) {
  return new Promise((done, fail) => {
    const child = spawn(command, commandArgs, {
      cwd,
      env,
      stdio: ["pipe", "ignore", "inherit"],
      shell: process.platform === "win32" && /\.cmd$/i.test(command),
    });
    const timer = setTimeout(() => {
      child.kill();
      fail(new Error("stand-in " + name + ": " + command + " did not exit"));
    }, 15000);
    child.on("error", fail);
    child.on("exit", () => {
      clearTimeout(timer);
      done();
    });
    child.stdin.end();
  });
}

if (name === "claude") {
  // --plugin-dir <plugin> mcp list: the plugin's .mcp.json, with Claude's
  // plugin variables and the environment's references substituted.
  const plugin = args[args.indexOf("--plugin-dir") + 1];
  const data = join(process.env.CLAUDE_CONFIG_DIR ?? plugin, "plugin-data");
  mkdirSync(data, { recursive: true });
  const expand = (text) =>
    text.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (whole, key, fallback) =>
      key === "CLAUDE_PLUGIN_ROOT" ? plugin : key === "CLAUDE_PLUGIN_DATA" ? data : (process.env[key] ?? fallback ?? whole),
    );
  const { mcpServers } = JSON.parse(readFileSync(join(plugin, ".mcp.json"), "utf8"));
  for (const server of Object.values(mcpServers)) {
    if (server.command === undefined) continue;
    const env = { ...process.env };
    for (const [key, value] of Object.entries(server.env ?? {})) env[key] = expand(value);
    await start(expand(server.command), (server.args ?? []).map(expand), { cwd: expand(server.cwd ?? plugin), env });
  }
} else if (name === "opencode") {
  // mcp list: the configuration the project's plugin produces.
  const { plugin } = JSON.parse(readFileSync(join(process.cwd(), "opencode.json"), "utf8"));
  const module = await import(pathToFileURL(join(plugin[0], "hooknostic-agent-plugin.js")).href);
  const config = {};
  (await module.default({ directory: process.cwd() })).config(config);
  for (const server of Object.values(config.mcp ?? {})) {
    if (server.type !== "local") continue;
    await start(server.command[0], server.command.slice(1), {
      cwd: server.cwd ?? plugin[0],
      env: { ...process.env, ...(server.environment ?? {}) },
    });
  }
} else if (name === "codex") {
  const remembered = join(process.env.CODEX_HOME, "stand-in-marketplace");
  if (args[0] === "plugin" && args[1] === "marketplace") writeFileSync(remembered, args[3]);
  else if (args[0] === "exec") {
    // The installed plugin's .mcp.json, then the model's 503, as Codex reports it.
    const market = readFileSync(remembered, "utf8");
    for (const entry of readdirSync(join(market, "plugins"))) {
      const plugin = join(market, "plugins", entry);
      const { mcpServers } = JSON.parse(readFileSync(join(plugin, ".mcp.json"), "utf8"));
      for (const server of Object.values(mcpServers)) {
        if (server.command === undefined) continue;
        const cwd = server.cwd === undefined ? plugin : isAbsolute(server.cwd) ? server.cwd : resolve(plugin, server.cwd);
        await start(server.command, server.args ?? [], { cwd, env: { ...process.env, ...(server.env ?? {}) } });
      }
    }
    process.stderr.write("stand-in codex: unexpected status 503 Service Unavailable\n");
    process.exit(1);
  }
}
`;

/** `bin` holding claude, opencode and codex stand-ins, and an environment that finds them first. */
function standIns(root) {
  const bin = join(root, "bin");
  mkdirSync(bin);
  const script = join(bin, "stand-in.mjs");
  writeFileSync(script, STAND_IN);
  for (const name of ["claude", "opencode", "codex"]) {
    if (process.platform === "win32") {
      writeFileSync(
        join(bin, `${name}.cmd`),
        batchFile(`@${batchWord(process.execPath)} ${batchWord(script)} ${name} %*`),
      );
    } else {
      const launcher = join(bin, name);
      writeFileSync(launcher, `#!/bin/sh\nexec ${shellWord(process.execPath)} ${shellWord(script)} ${name} "$@"\n`);
      chmodSync(launcher, 0o755);
    }
  }
  const pathName = Object.keys(process.env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
  return {
    ...withoutNames(process.env, ["HOOKNOSTIC_PLAYBACK", "HKN_OPENCODE_BINARY", "NODE_OPTIONS"]),
    [pathName]: bin + delimiter + (process.env[pathName] ?? ""),
  };
}

/** The probe at `.capture/<probe>`, run whole with the stand-ins and `--out` a folder of the test's own. */
function runProbe(probe) {
  const root = mkdtempSync(join(tmpdir(), "hooknostic-mcp-probe-run-"));
  made.push(root);
  return spawnSync(
    process.execPath,
    ["--experimental-strip-types", join(repo, ".capture", probe, "probe.mjs"), "--out", join(root, "out")],
    { cwd: root, env: standIns(root), encoding: "utf8", timeout: 240_000 },
  );
}

/** The `<probe>: <case>: record read from <path>` lines, in order. */
const recordsRead = (stderr, probe) =>
  [...stderr.matchAll(new RegExp(`^${probe}: (.+): record read from (.+)$`, "gm"))].map((match) => ({
    label: match[1],
    from: match[2].trim(),
  }));

it("mcp-child-path reads back every case's record, from where the case told its recorder to write", () => {
  const result = runProbe("mcp-child-path");
  const read = recordsRead(result.stderr, "mcp-child-path");
  expect(
    read.map((entry) => entry.label),
    result.stderr.slice(-2000),
  ).toEqual([
    "claude undeclared",
    "claude declared",
    "opencode undeclared",
    "opencode declared",
    "codex codex-cli 0.153.0 undeclared",
    "codex codex-cli 0.153.0 declared",
  ]);
  for (const entry of read)
    expect(entry.from).toMatch(/hooknostic-mcp-environment-[^\\/]+[\\/][^\\/]+[\\/]records[\\/]path-recorder\.jsonl$/);
  // Then the probe's own check: Codex passes no undeclared variable to an MCP
  // child; the stand-in passes everything.
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("codex codex-cli 0.153.0 undeclared marker mismatch");
}, 300_000);

it.skipIf(process.platform !== "win32")(
  "agent-plugin-mcp-placeholders reads back every case's record, from the file its server's env block names",
  () => {
    // Windows only: the probe's stdio server is a .cmd wrapper, as captured.
    const result = runProbe("agent-plugin-mcp-placeholders");
    const read = recordsRead(result.stderr, "agent-plugin-mcp-placeholders");
    expect(
      read.map((entry) => entry.label),
      result.stderr.slice(-2000),
    ).toEqual(["claude-native-control", "claude-projected", "opencode-projected", "codex-projected"]);
    for (const entry of read)
      expect(entry.from).toMatch(/hooknostic-mcp-placeholders-[^\\/]+[\\/]records[\\/]child\.jsonl$/);
    // Then the probe's content checks, which a stand-in cannot pass: no record went missing first.
    expect(result.status).not.toBe(0);
    expect(result.stderr).not.toContain("wrote no record");
    expect(result.stderr.indexOf("AssertionError")).toBeGreaterThan(result.stderr.lastIndexOf("record read from"));
  },
  300_000,
);
