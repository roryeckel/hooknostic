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
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [name, ...args] = process.argv.slice(2);
const VERSIONS = { claude: "2.1.278 (Claude Code)", opencode: "1.18.18", codex: "codex-cli 0.153.0" };
if (args[0] === "--version") {
  console.log(VERSIONS[name]);
  process.exit(0);
}

// cross-spawn (the repository's), so a .cmd server and its arguments are
// quoted whatever the paths hold; CROSS_SPAWN_FROM is set by the test above this.
const { spawn: crossSpawn } = createRequire(CROSS_SPAWN_FROM)("cross-spawn");

/** A stdio MCP server, started and disconnected at once, as a client listing servers does. */
function start(command, commandArgs, { cwd, env }) {
  return new Promise((done, fail) => {
    const child = crossSpawn(command, commandArgs, { cwd, env, stdio: ["pipe", "ignore", "inherit"] });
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
    // The installed plugin's .mcp.json, then the model's 503, as Codex reports
    // it. A stand-in told HKN_STAND_IN_NO_SERVERS reaches its 503 without
    // starting any server: a binary that never ran the recorder.
    const market = readFileSync(remembered, "utf8");
    const plugins = process.env.HKN_STAND_IN_NO_SERVERS ? [] : readdirSync(join(market, "plugins"));
    for (const entry of plugins) {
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

/** A stand-in launcher for `name` in `dir`, running `script`, with `set` in its own environment; its path. */
function launcher(dir, name, script, set = {}) {
  if (process.platform === "win32") {
    const path = join(dir, `${name}.cmd`);
    const sets = Object.entries(set).map(([key, value]) => `@set ${key}=${value}\r\n`);
    writeFileSync(path, batchFile(`${sets.join("")}@${batchWord(process.execPath)} ${batchWord(script)} ${name} %*`));
    return path;
  }
  const path = join(dir, name);
  const sets = Object.entries(set).map(([key, value]) => `${key}=${shellWord(value)} `);
  writeFileSync(
    path,
    `#!/bin/sh\n${sets.join("")}exec ${shellWord(process.execPath)} ${shellWord(script)} ${name} "$@"\n`,
  );
  chmodSync(path, 0o755);
  return path;
}

/**
 * `bin` holding claude, opencode and codex stand-ins, and an environment that
 * finds them first; `other` a second codex stand-in, by absolute path, that
 * reports the same version and starts no server.
 */
function standIns(root) {
  const bin = join(root, "bin");
  mkdirSync(bin);
  const script = join(bin, "stand-in.mjs");
  writeFileSync(
    script,
    `const CROSS_SPAWN_FROM = ${JSON.stringify(join(repo, "packages", "core", "package.json"))};\n${STAND_IN}`,
  );
  for (const name of ["claude", "opencode", "codex"]) launcher(bin, name, script);
  const otherBin = join(root, "other-codex");
  mkdirSync(otherBin);
  const other = launcher(otherBin, "codex", script, { HKN_STAND_IN_NO_SERVERS: "1" });
  const pathName = Object.keys(process.env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
  return {
    env: {
      ...withoutNames(process.env, [
        "HOOKNOSTIC_PLAYBACK",
        "HKN_OPENCODE_BINARY",
        "NODE_OPTIONS",
        "HKN_STAND_IN_NO_SERVERS",
      ]),
      [pathName]: bin + delimiter + (process.env[pathName] ?? ""),
    },
    other,
  };
}

/**
 * The probe at `.capture/<probe>`, run whole with the stand-ins and `--out` a
 * folder of the test's own; `withOtherCodex` adds the second codex stand-in
 * (`--codex <path>`).
 */
function runProbe(probe, { withOtherCodex = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), "hooknostic-mcp-probe-run-"));
  made.push(root);
  const { env, other } = standIns(root);
  return spawnSync(
    process.execPath,
    [
      "--experimental-strip-types",
      join(repo, ".capture", probe, "probe.mjs"),
      "--out",
      join(root, "out"),
      ...(withOtherCodex ? ["--codex", other] : []),
    ],
    { cwd: root, env, encoding: "utf8", timeout: 240_000 },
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
    "codex 1 codex-cli 0.153.0 undeclared",
    "codex 1 codex-cli 0.153.0 declared",
  ]);
  for (const entry of read)
    expect(entry.from).toMatch(/hooknostic-mcp-environment-[^\\/]+[\\/][^\\/]+[\\/]records[\\/]path-recorder\.jsonl$/);
  // Then the probe's own check: Codex passes no undeclared variable to an MCP
  // child; the stand-in passes everything.
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("codex codex-cli 0.153.0 undeclared marker mismatch");
}, 300_000);

it("mcp-child-path never credits a second codex binary of the same version with the first one's record", () => {
  // The second binary reports the first's version and reaches its 503 without
  // starting the recorder: its first case must find no record of its own.
  const result = runProbe("mcp-child-path", { withOtherCodex: true });
  const read = recordsRead(result.stderr, "mcp-child-path").map((entry) => entry.label);
  expect(read, result.stderr.slice(-2000)).toEqual([
    "claude undeclared",
    "claude declared",
    "opencode undeclared",
    "opencode declared",
    "codex 1 codex-cli 0.153.0 undeclared",
    "codex 1 codex-cli 0.153.0 declared",
  ]);
  expect(result.status).not.toBe(0);
  // The diagnostic, then the path's end: nothing is assumed about the
  // characters before the run's folder (a temporary folder can hold spaces).
  const missing = /MCP child wrote no record to (.+)$/m.exec(result.stderr)?.[1]?.trim();
  expect(missing, result.stderr.slice(-2000)).toBeDefined();
  expect(missing).toMatch(
    /[\\/]hooknostic-mcp-environment-[^\\/]+[\\/]codex-2-codex-cli-0\.153\.0-undeclared[\\/]records[\\/]path-recorder\.jsonl$/,
  );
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
