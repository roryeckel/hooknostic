import { execSync, spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { access, chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { connect } from "node:net";
import { homedir, tmpdir, userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, normalize, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";

import { Terminal } from "@xterm/headless";
import type { IPty, spawn as ptySpawn } from "node-pty";
import semver from "semver";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { claudeAdapter, claudeAgentPluginProjector } from "@hooknostic/adapter-claude";
import { applyCodex, CODEX_MODEL_REQUEST_RANGE, codexAgentPluginProjector } from "@hooknostic/adapter-codex";
import { copilotCapabilityProfiles } from "@hooknostic/adapter-copilot";
import { opencodeAgentPluginProjector, opencodeV1Adapter } from "@hooknostic/adapter-opencode";
import { piCapabilityProfiles } from "@hooknostic/adapter-pi";
import { AGENT_PLUGIN_MANIFEST_SCHEMA, AGENT_PLUGIN_MCP_SCHEMA, loadAgentPlugin } from "@hooknostic/agent-plugin";
import { rangeCoversVersion, resolveAgentPluginProjection, runProject } from "@hooknostic/core";
import type { HookEventName, HookResult } from "@hooknostic/sdk";
import {
  adapterFixturesDir,
  batchFile,
  batchWord,
  SCENARIOS,
  shellWord,
  stubCommandLookupIn,
} from "@hooknostic/testkit";

// @ts-expect-error The shared native package probe is plain JavaScript.
import { driveClaudeBridge } from "../../../.capture/agent-plugins-boundaries/claude-bridge.mjs";
// @ts-expect-error The shared native package probe is plain JavaScript.
import { claudeProbe } from "../../../.capture/agent-plugins-boundaries/claude-probe.mjs";
// @ts-expect-error The shared native package probe is plain JavaScript.
import { driveClaudeStopBridge } from "../../../.capture/agent-plugins-boundaries/claude-stop-bridge.mjs";
// @ts-expect-error The shared native package probe is plain JavaScript.
import { driveBridge } from "../../../.capture/agent-plugins-boundaries/codex-bridge.mjs";
// @ts-expect-error The shared native package probe is plain JavaScript.
import { codexProbe } from "../../../.capture/agent-plugins-boundaries/codex-probe.mjs";
// @ts-expect-error The shared native package probe is plain JavaScript.
import { driveStopBridge } from "../../../.capture/agent-plugins-boundaries/codex-stop-bridge.mjs";
// @ts-expect-error The shared native package probe is plain JavaScript.
import { driveCompanions } from "../../../.capture/agent-plugins-boundaries/companions.mjs";
// @ts-expect-error The shared package capture driver is plain JavaScript.
import { drive as drivePortableCopilot } from "../../../.capture/agent-plugins-copilot/drive.mjs";
// @ts-expect-error The shared read-only npm registry fixture is plain JavaScript.
import { startRegistry } from "../../../.capture/opencode-v2/registry.mjs";
// @ts-expect-error The Copilot account check is plain JavaScript.
import { laneScratchRetention } from "../../../scripts/copilot-account-check.mjs";
// @ts-expect-error The shared environment-name helper is plain JavaScript.
import { withoutClaudeSession } from "../../../scripts/environment-names.mjs";
// @ts-expect-error Repository lane metadata is plain JavaScript.
import { isKnownLane } from "../../../scripts/harness-lanes.mjs";
// @ts-expect-error Repository release tooling is plain JavaScript.
import { codeModeReferenceVersion } from "../../../scripts/verify-code-mode.mjs";
// @ts-expect-error Repository release tooling is plain JavaScript.
import { requirePackageSupport } from "../../../scripts/verify-marketplaces.mjs";
import { defaultAdapterRegistry } from "../src/registry.js";
import {
  assertPlaybackLaunch,
  assertScratchEnv,
  assertScratchFile,
  buildPlaybackArtifact,
  canonicalLocation,
  codexFailedHooks,
  codexHookTimeouts,
  codexListsSkill,
  codexSkillListingPaths,
  copilotAccountEnv,
  describeTimeout,
  expectOpenCodeShellDialect,
  freePort,
  heldProcesses,
  helperProcessEnv,
  hookProcessOutputs,
  hookProcessRecorderEnv,
  hookProcessReport,
  initScratchRepository,
  launchEnvironment,
  type ListedProcess,
  LISTING_FAILURES,
  listingFromOutput,
  listWindowsProcesses,
  openCodeLaunch,
  openCodePlaybackHomeRoot,
  openCodePlaybackHomes,
  openCodeShellDialectExpectation,
  packageToolLaunch,
  packageToolSettings,
  parseProcessListing,
  passedSettings,
  PI_NO_POWERSHELL,
  piPowerShellMissing,
  piPowerShellPath,
  playbackHomesRoot,
  type PlaybackLaunch,
  playbackLaunch,
  playbackModelInfo,
  playbackProjectDir,
  playbackQuiet,
  type PlaybackScenario,
  prepareOpenCodePluginDependency,
  PROCESS_LISTING_DEADLINE_MS,
  processLabel,
  profileReadLimit,
  readTrace,
  removeScratchDirs,
  replayCommandFixtures,
  replayOpenCodeFixtures,
  replayPiFixtures,
  resolveNativeExecutable,
  runLaunched,
  runProcess,
  scriptedTool,
  startModelPlayback,
  toolOptions,
  traceEvents,
  withoutCredentials,
  withoutOpenCodeHostConfig,
  writeCodexAccountSkillRules,
  writePiProviderExtension,
  writeScratchFile,
} from "./harness-playback.js";
import { probeDriveRecorder, readProbeObservation } from "./probe-observation.js";
import { startProjectionMcpTransports } from "./projection-mcp-transports.js";
import { report } from "./report.js";

const selected = process.env["HOOKNOSTIC_PLAYBACK"] ?? "";
const adapter =
  selected === "opencode" || selected === "opencode-v1"
    ? opencodeV1Adapter()
    : selected === "opencode-v2"
      ? undefined
      : defaultAdapterRegistry()[selected];
const tempDirs: string[] = [];
/**
 * HOOKNOSTIC_PLAYBACK_KEEP_SCRATCH, the Copilot lane's opt-in retention:
 * undefined when unset. Set, it refuses here, before any drive, another lane or
 * a destination that exists, and afterAll copies every scratch folder there
 * (Copilot's process logs included) and fails the run on missing logs or an
 * account in them (scripts/copilot-account-check.mjs).
 */
const scratchRetention = laneScratchRetention(process.env, selected) as
  { destination: string; keep: (dirs: readonly string[]) => unknown } | undefined;
/** The newer build harness-watch names when it verifies one; unset on the reference lane. */
const playbackVersion = process.env["HOOKNOSTIC_PLAYBACK_VERSION"];
/** The shell calls' dialects from the lifecycle scenario's trace, once it has run. */
let lifecycleShellDialects: unknown[] | undefined;

/** In-repo stdio MCP fixture server (see the file's header for the protocol). */
const McpFixtureServerPath = fileURLToPath(new URL("./mcp-fixture-server.mjs", import.meta.url));
const StdinEofFixturePath = fileURLToPath(new URL("./stdin-eof-fixture.mjs", import.meta.url));
const PluginMcpEnvFixturePath = fileURLToPath(new URL("./plugin-mcp-env-fixture.mjs", import.meta.url));
const PiCompletionProbePath = fileURLToPath(new URL("../../../.capture/pi/probe-completion.mjs", import.meta.url));
const PiAbortPreventProbePath = fileURLToPath(new URL("../../../.capture/pi/probe-abort-prevent.mjs", import.meta.url));
const PiInterpreterProbePath = fileURLToPath(
  new URL("../../../.capture/shell-dialects/interpreter.cjs", import.meta.url),
);

if (selected !== "" && selected !== "opencode-v2" && adapter === undefined) {
  throw new Error(`unknown HOOKNOSTIC_PLAYBACK harness ${JSON.stringify(selected)}`);
}

describe("scriptedTool schema fidelity", () => {
  it("does not invent a description field absent from the declared shell schema", () => {
    const tool = scriptedTool(
      {
        tools: [
          {
            name: "Bash",
            input_schema: { properties: { command: { type: "string" } } },
          },
        ],
      },
      "rewrite",
    );

    expect(JSON.parse(tool.arguments)).toEqual({ command: expect.any(String) });
  });

  it("includes a description when the declared shell schema supports one", () => {
    const tool = scriptedTool(
      {
        tools: [
          {
            name: "Bash",
            input_schema: {
              properties: { command: { type: "string" }, description: { type: "string" } },
            },
          },
        ],
      },
      "rewrite",
    );

    expect(JSON.parse(tool.arguments)).toMatchObject({
      command: expect.any(String),
      description: "Playback probe command",
    });
  });

  it("prefers the exact tool name and passes scripted arguments through verbatim", () => {
    // MultiEdit listed first: a suffix match alone would pick it for "Edit".
    const request = {
      tools: [
        { name: "MultiEdit", input_schema: { properties: { file_path: {}, edits: {} } } },
        { name: "Edit", input_schema: { properties: { file_path: {}, old_string: {}, new_string: {} } } },
      ],
    };
    const args = { file_path: "/tmp/seed.txt", old_string: "alpha", new_string: "beta" };
    const tool = scriptedTool(request, "rewrite", undefined, "Edit", args);
    expect(tool.name).toBe("Edit");
    expect(JSON.parse(tool.arguments)).toEqual(args);
  });
});

describe("model playback auxiliary requests", () => {
  it("answers a request without tools between scripted turns without advancing the script", async () => {
    const server = await startModelPlayback("openai-chat", "rewrite", [
      { kind: "tool" },
      { kind: "text", text: "hooknostic-valid-compaction-summary" },
    ]);
    const tools = [
      {
        type: "function",
        function: {
          name: "shell",
          parameters: { type: "object", properties: { command: { type: "string" } } },
        },
      },
    ];
    const request = (body: Record<string, unknown>) =>
      fetch(`${server.baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    try {
      const first = await request({ tools });
      expect(first.status).toBe(200);
      expect(await first.text()).toContain("call_playback");
      expect(server.turnCount).toBe(1);

      const auxiliary = await request({ tools: [] });
      expect(auxiliary.status).toBe(200);
      expect(await auxiliary.text()).toContain("hooknostic-valid-compaction-summary");
      expect(server.turnCount).toBe(1);
      expect(server.errors).toEqual([]);

      const second = await request({ tools });
      expect(second.status).toBe(200);
      expect(await second.text()).toContain("hooknostic-valid-compaction-summary");
      expect(server.turnCount).toBe(2);
    } finally {
      await server.close();
    }
  });
});

describe("model playback steps resolved per request", () => {
  // .capture/codex-tool-cwd's background drive: write_stdin needs the
  // session_id the harness reported in the previous call's output.
  it("names each call by its callId and builds a step from the request it answers", async () => {
    const tools = [
      { type: "function", name: "exec_command", parameters: { type: "object", properties: { cmd: {} } } },
      { type: "function", name: "write_stdin", parameters: { type: "object", properties: { session_id: {} } } },
    ];
    const server = await startModelPlayback("openai-responses", "rewrite", [
      { kind: "tool", toolName: "exec_command", arguments: { cmd: "probe" }, callId: "call_exec" },
      {
        kind: "tool",
        resolve: (request) => {
          const output = JSON.stringify(request["input"]).match(/session ID (\d+)/);
          return output === null
            ? { kind: "text", text: "no session" }
            : {
                kind: "tool",
                toolName: "write_stdin",
                arguments: { session_id: Number(output[1]) },
                callId: "call_poll",
              };
        },
      },
      { kind: "text", text: "done" },
    ]);
    const send = async (input: unknown[]) =>
      (
        await fetch(`${server.baseUrl}/v1/responses`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ tools, input }),
        })
      ).text();
    const calls = (stream: string) =>
      stream
        .split("\n")
        .filter((line) => line.startsWith("data: {"))
        .map((line) => JSON.parse(line.slice("data: ".length)) as { type: string; item?: Record<string, unknown> })
        .filter((event) => event.type === "response.output_item.done" && event.item?.["type"] === "function_call")
        .map((event) => event.item!);
    const before = Date.now();
    try {
      const [exec] = calls(await send([]));
      expect(exec).toMatchObject({ name: "exec_command", call_id: "call_exec", id: "fc_call_exec" });
      const output = {
        type: "function_call_output",
        call_id: "call_exec",
        output: "Process running with session ID 4242",
      };
      const [poll] = calls(await send([output]));
      expect(poll).toMatchObject({ name: "write_stdin", call_id: "call_poll" });
      expect(JSON.parse(String(poll!["arguments"]))).toEqual({ session_id: 4242 });
      expect(server.errors).toEqual([]);
      // Each request's arrival, on the clock the capture's hook tee uses.
      expect(server.requestTimes).toHaveLength(server.requests.length);
      expect(server.requestTimes[0]).toBeGreaterThanOrEqual(before);
      expect(server.requestTimes[1]).toBeGreaterThanOrEqual(server.requestTimes[0]!);
    } finally {
      await server.close();
    }
  });
});

// ToolSearch's schema and the post-search deferred tool come from the processed
// request capture in .capture/harness-playback/claude-tool-search-306.json.
const TOOL_SEARCH = (
  JSON.parse(
    readFileSync(new URL("../../../.capture/harness-playback/claude-tool-search-306.json", import.meta.url), "utf8"),
  ) as { discoveryTool: { name: string; input_schema: unknown } }
).discoveryTool;
const WAIT_FOR_MCP = {
  name: "WaitForMcpServers",
  input_schema: { type: "object", properties: { servers: { type: "array", items: { type: "string" } } } },
};

describe.each([WAIT_FOR_MCP, TOOL_SEARCH])("model playback tool discovery: $name", (discoveryTool) => {
  const BUILT_IN = [
    { name: "Bash", input_schema: { type: "object", properties: { command: { type: "string" } } } },
    discoveryTool,
  ];
  const ECHO = {
    name: "mcp__plugin_probe_projection__projection_echo",
    input_schema: { type: "object" },
    ...(discoveryTool.name === "ToolSearch" ? { defer_loading: true } : {}),
  };
  const SCRIPT = [
    { kind: "tool", toolName: "projection_echo" },
    { kind: "text", text: "projection complete" },
  ] as const;
  const post = (server: { baseUrl: string }, tools: unknown[]) =>
    fetch(`${server.baseUrl}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tools }),
    }).then(async (response) => ({ status: response.status, text: await response.text() }));
  const toolUse = (text: string) => /"type":"tool_use","id":"([^"]+)","name":"([^"]+)"/.exec(text)?.slice(1, 3);

  it("discovers a missing tool without spending the step that names it", async () => {
    const server = await startModelPlayback("anthropic-messages", "rewrite", [...SCRIPT]);
    try {
      // The tool is absent, but the harness offers a discovery mechanism.
      const early = await post(server, BUILT_IN);
      expect(early.status).toBe(200);
      const wait = toolUse(early.text);
      expect(wait?.[1]).toBe(discoveryTool.name);
      const args = discoveryTool.name === "ToolSearch" ? { query: "projection_echo", max_results: 5 } : {};
      expect(early.text).toContain(`"partial_json":${JSON.stringify(JSON.stringify(args))}`);
      expect(server.turnCount).toBe(0);

      const ready = await post(server, [...BUILT_IN, ECHO]);
      const call = toolUse(ready.text);
      expect(call?.[1]).toBe(ECHO.name);
      // The harness pairs each result with its call by id.
      expect(call?.[0]).not.toBe(wait?.[0]);
      expect(server.turnCount).toBe(1);

      expect((await post(server, [...BUILT_IN, ECHO])).text).toContain("projection complete");
      expect(server.turnCount).toBe(2);
      expect(server.errors).toEqual([]);
    } finally {
      await server.close();
    }
  });

  it("reports the tool missing once the waits for one step are spent", async () => {
    const server = await startModelPlayback("anthropic-messages", "rewrite", [...SCRIPT]);
    try {
      expect(toolUse((await post(server, BUILT_IN)).text)?.[1]).toBe(discoveryTool.name);
      expect(toolUse((await post(server, BUILT_IN)).text)?.[1]).toBe(discoveryTool.name);
      expect(server.errors).toEqual([]);
      const spent = await post(server, BUILT_IN);
      expect(spent.status).toBe(500);
      expect(server.errors).toHaveLength(1);
      expect(server.errors[0]).toContain("playback request exposed no usable tool");
    } finally {
      await server.close();
    }
  });

  it("reports the tool missing at once where the harness offers no way to wait", async () => {
    const server = await startModelPlayback("anthropic-messages", "rewrite", [...SCRIPT]);
    try {
      const response = await post(server, BUILT_IN.slice(0, 1));
      expect(response.status).toBe(500);
      expect(server.errors[0]).toContain("playback request exposed no usable tool");
      // The step was spent on the failure, not held back for a wait.
      expect(server.turnCount).toBe(1);
    } finally {
      await server.close();
    }
  });

  it("gives each step its own waits", async () => {
    const server = await startModelPlayback("anthropic-messages", "rewrite", [
      { kind: "tool", toolName: "projection_echo" },
      { kind: "tool", toolName: "late_echo" },
      { kind: "text" },
    ]);
    const LATE = { name: "mcp__plugin_probe_late__late_echo", input_schema: { type: "object" } };
    try {
      // Two waits, then the first step; the second step can still wait twice.
      const calls: (string[] | undefined)[] = [];
      for (const tools of [BUILT_IN, BUILT_IN, [...BUILT_IN, ECHO], [...BUILT_IN, ECHO], [...BUILT_IN, ECHO]]) {
        calls.push(toolUse((await post(server, tools)).text));
      }
      calls.push(toolUse((await post(server, [...BUILT_IN, ECHO, LATE])).text));
      const WAIT = discoveryTool.name;
      expect(calls.map((call) => call?.[1])).toEqual([WAIT, WAIT, ECHO.name, WAIT, WAIT, LATE.name]);
      // The harness pairs each result with its call by id, so none may repeat.
      expect(new Set(calls.map((call) => call?.[0])).size).toBe(calls.length);
      expect(server.turnCount).toBe(2);
      expect(server.errors).toEqual([]);
    } finally {
      await server.close();
    }
  });

  it("calls an already advertised tool without discovery", async () => {
    const server = await startModelPlayback("anthropic-messages", "rewrite", [...SCRIPT]);
    try {
      expect(toolUse((await post(server, [...BUILT_IN, ECHO])).text)?.[1]).toBe(ECHO.name);
      expect(server.turnCount).toBe(1);
      expect((await post(server, BUILT_IN)).text).toContain("projection complete");
      expect(server.errors).toEqual([]);
    } finally {
      await server.close();
    }
  });

  it("shares the discovery budget across mechanisms and auxiliary requests", async () => {
    const server = await startModelPlayback("anthropic-messages", "rewrite", [...SCRIPT]);
    try {
      expect(toolUse((await post(server, [WAIT_FOR_MCP])).text)?.[1]).toBe(WAIT_FOR_MCP.name);
      expect((await post(server, [])).text).toContain("projection complete");
      expect(server.turnCount).toBe(0);
      // Search is preferred when both mechanisms are advertised.
      expect(toolUse((await post(server, [WAIT_FOR_MCP, TOOL_SEARCH])).text)?.[1]).toBe(TOOL_SEARCH.name);
      expect((await post(server, [])).status).toBe(200);
      expect((await post(server, BUILT_IN)).status).toBe(500);
      expect(server.errors).toHaveLength(1);
      expect(server.turnCount).toBe(1);
    } finally {
      await server.close();
    }
  });
});

describe("runProcess argument passing", () => {
  const ARGS = [
    "plain",
    "has space",
    'has "quote"',
    "100%",
    "%PATH%",
    "%PATH:a=b%",
    "a&b|c",
    String.raw`C:\dir with space\file`,
    // Backslashes before a quote, or at the end, which the 7.0.x quoting
    // miscounted (CVE-2026-137198); `next` shows a swallowed neighbour.
    'x\\\\" --evil',
    "two\\\\",
    "next",
    "",
    "héllo 日本語",
  ];
  const echoArgv = "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n";

  it("passes arguments with spaces to a script at a spaced path intact", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hooknostic run process "));
    try {
      const script = join(dir, "echo argv.mjs");
      await writeFile(script, echoArgv);
      const result = await runProcess("node", [script, ...ARGS], { cwd: dir, env: process.env, timeoutMs: 10_000 });
      expect(result.stderr).toBe("");
      expect(JSON.parse(result.stdout)).toEqual(ARGS);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  // npm installs harness CLIs on Windows as .cmd shims that forward %*.
  it.skipIf(process.platform !== "win32")("passes arguments through an npm-style .cmd shim intact", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hooknostic run process "));
    try {
      await writeFile(join(dir, "echo-argv.mjs"), echoArgv);
      await writeFile(join(dir, "echo-argv.cmd"), '@node "%~dp0\\echo-argv.mjs" %*\r\n');
      const env = { ...process.env, PATH: `${dir};${process.env["PATH"] ?? ""}` };
      const result = await runProcess("echo-argv", ARGS, { cwd: dir, env, timeoutMs: 10_000 });
      expect(result.stderr).toBe("");
      expect(JSON.parse(result.stdout)).toEqual(ARGS);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("runProcess timeout report", () => {
  // A fixture process that runs while `keepalive` exists (two minutes at
  // most): removing the file, or the folder holding it, ends it, and stays
  // true after cleanup. Never ended by a pid read earlier.
  const lingerer = (keepalive: string): string =>
    `const { existsSync } = require("node:fs"); const end = Date.now() + 120000; ` +
    `setInterval(() => { if (!existsSync(${JSON.stringify(keepalive)}) || Date.now() > end) process.exit(0); }, 100);`;

  async function fixtureDir(): Promise<{ dir: string; keepalive: string }> {
    const dir = await mkdtemp(join(tmpdir(), "hooknostic run process "));
    const keepalive = join(dir, "keepalive");
    await writeFile(keepalive, "");
    return { dir, keepalive };
  }

  async function release(dir: string, keepalive: string): Promise<void> {
    await rm(keepalive, { force: true });
    await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
  }

  async function rejection(promise: Promise<unknown>): Promise<string> {
    const outcome = await promise.then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(outcome).toBeInstanceOf(Error);
    return (outcome as Error).message;
  }

  it("reports an observed exit whose stdio stayed open, its likely child first among the candidates", async () => {
    const { dir, keepalive } = await fixtureDir();
    const pidFile = join(dir, "holder.pid");
    try {
      // The child leaves a holder of its stdout and stderr and exits at once.
      await writeFile(
        join(dir, "leave-holder.mjs"),
        [
          'import { spawn } from "node:child_process";',
          'import { writeFileSync } from "node:fs";',
          `const held = spawn(process.execPath, ["-e", ${JSON.stringify(lingerer(keepalive))}], { cwd: ${JSON.stringify(tmpdir())}, detached: true, stdio: ["ignore", "inherit", "inherit"], windowsHide: true });`,
          `writeFileSync(${JSON.stringify(pidFile)}, String(held.pid));`,
          "held.unref();",
          "",
        ].join("\n"),
      );
      let root = 0;
      const message = await rejection(
        runProcess("node", [join(dir, "leave-holder.mjs")], {
          cwd: dir,
          env: toolOptions().env,
          timeoutMs: 3_000,
          onSpawn: (pid) => {
            root = pid;
          },
          // A deterministic listing: another candidate first, then the fixture's holder.
          listProcesses: async () => {
            const holder = Number(await readFile(pidFile, "utf8"));
            const now = Date.now();
            return [
              { pid: 999_999_1, ppid: 999_999_0, started: now, name: "node.exe", command: "node other.js" },
              { pid: holder, ppid: root, started: now, name: "node.exe", command: 'node -e "..."' },
            ];
          },
        }),
      );
      const holder = Number(await readFile(pidFile, "utf8"));
      expect(message).toMatch(/exit observed of the started process after [\d.]+s; its stdio had not closed/);
      expect(message).toContain("its process tree: not listed (the started process had exited)");
      expect(message).toContain(
        `parent gone; any user's):\n  node (eval) pid ${holder} parent ${root} (gone; the started process's pid)`,
      );
      expect(message).toContain("node (other) pid 9999991 parent 9999990 (gone)");
    } finally {
      await release(dir, keepalive);
    }
  });

  it("reports no exit observed and the started process's tree", async () => {
    const { dir, keepalive } = await fixtureDir();
    try {
      let root = 0;
      const message = await rejection(
        runProcess("node", ["-e", lingerer(keepalive)], {
          cwd: dir,
          env: toolOptions().env,
          timeoutMs: 2_000,
          onSpawn: (pid) => {
            root = pid;
          },
          listProcesses: async () => {
            const now = Date.now();
            return [
              { pid: 424_242, ppid: root, started: now + 1, name: "codex.exe", command: "" },
              { pid: root, ppid: process.pid, started: now, name: "node.exe", command: "node -e ..." },
            ];
          },
        }),
      );
      expect(message).toMatch(/no exit observed of the started process in [\d.]+s/);
      expect(message).toContain(
        `its process tree, direct children first:\n  node (eval) pid ${root} parent ${process.pid}, started`,
      );
      expect(message).toContain(`codex.exe pid 424242 parent ${root}`);
    } finally {
      await release(dir, keepalive);
    }
  });

  it("keeps the exit state, and only a fixed failure text, when the listing never answers or fails", async () => {
    const { dir, keepalive } = await fixtureDir();
    const marker = "HKN-MARKER-7f3a";
    try {
      const started = Date.now();
      const silent = await rejection(
        runProcess("node", ["-e", lingerer(keepalive)], {
          cwd: dir,
          env: toolOptions().env,
          timeoutMs: 1_000,
          listProcesses: () => new Promise(() => {}),
        }),
      );
      expect(silent).toMatch(
        /no exit observed of the started process in [\d.]+s\nprocess listing: no answer within 5s\n/,
      );
      expect(Date.now() - started).toBeLessThan(15_000);
      const rejected = await rejection(
        runProcess("node", ["-e", lingerer(keepalive)], {
          cwd: dir,
          env: toolOptions().env,
          timeoutMs: 1_000,
          listProcesses: () => Promise.reject(new Error(`refused at C:\\Users\\${marker}\\x`)),
        }),
      );
      expect(rejected).toMatch(/no exit observed of the started process in [\d.]+s\nprocess listing failed\n/);
      expect(rejected).not.toContain(marker);
      const free = await rejection(
        runProcess("node", ["-e", lingerer(keepalive)], {
          cwd: dir,
          env: toolOptions().env,
          timeoutMs: 1_000,
          listProcesses: async () => `listing broke near ${marker}`,
        }),
      );
      expect(free).toMatch(/\nprocess listing failed\n/);
      expect(free).not.toContain(marker);
    } finally {
      await release(dir, keepalive);
    }
  });

  it("turns a failed or unreadable listing into a fixed category, never its output", () => {
    const marker = "HKN-MARKER-7f3a";
    expect(listingFromOutput(0, `[{"p": 1, "q": 0, "c": "node ${marker}"`)).toBe(LISTING_FAILURES.unreadable);
    expect(listingFromOutput(0, `[{"p": "${marker}", "q": 0}]`)).toBe(LISTING_FAILURES.unreadable);
    expect(listingFromOutput(1, marker)).toBe(LISTING_FAILURES.exit);
    expect(listingFromOutput(0, `[{"p": 1, "q": 0, "s": "0", "n": "node.exe", "c": "${marker}"}]`)).toHaveLength(1);
  });

  it.skipIf(process.platform !== "win32")(
    "lists this machine's processes, or says why not, within its deadline",
    async () => {
      const started = Date.now();
      const listing = await listWindowsProcesses();
      expect(Date.now() - started).toBeLessThan(PROCESS_LISTING_DEADLINE_MS + 5_000);
      if (typeof listing === "string") {
        expect(Object.values(LISTING_FAILURES) as string[]).toContain(listing);
      } else {
        expect(listing.some((entry) => entry.pid === process.pid)).toBe(true);
      }
    },
  );
});

describe("heldProcesses", () => {
  const at = 1_000_000;
  const entry = (pid: number, ppid: number, started: number, name: string, command = ""): ListedProcess => ({
    pid,
    ppid,
    started,
    name,
    command,
  });

  it("follows the tree through running parents, direct children first, with fixed labels", () => {
    const listing = [
      entry(12, 11, at + 200, "codex.exe"),
      entry(11, 10, at + 100, "node.exe", String.raw`"C:\Users\someone\node.exe" "C:\Users\someone\npm\codex.js" exec`),
      entry(10, 1, at, "cmd.exe", String.raw`C:\Users\someone\cmd.exe /c codex.cmd`),
      // A pid the tree's parent number names, but started before it: reused.
      entry(13, 12, at - 5_000, "node.exe"),
    ];
    const { tree, candidates } = heldProcesses(listing, 10, at);
    expect(tree).toEqual([
      "cmd.exe pid 10 parent 1, started 0.0s after the drive",
      "node (codex launcher) pid 11 parent 10, started 0.1s after the drive",
      "codex.exe pid 12 parent 11, started 0.2s after the drive",
    ]);
    expect(candidates).toEqual([]);
    expect(tree.join("\n")).not.toContain("someone");
  });

  it("seeds nothing from a root pid that names an older process", () => {
    const listing = [entry(10, 1, at - 60_000, "explorer.exe"), entry(11, 10, at - 50_000, "node.exe")];
    expect(heldProcesses(listing, 10, at).tree).toEqual([]);
  });

  it("lists machine-wide candidates whatever the order, and counts what it cuts", () => {
    const listing = [
      entry(30, 1, at + 7_000, "explorer.exe"),
      // Its parent pid now names a process that started after it: reused.
      entry(21, 30, at + 6_000, "powershell.exe"),
      entry(20, 99, at + 5_000, "node.exe", String.raw`node C:\x\hooknostic.mjs`),
      entry(22, 99, at - 60_000, "node.exe"),
      entry(23, 99, at + 5_000, "notepad.exe"),
    ];
    const { candidates } = heldProcesses(listing, undefined, at);
    expect([...candidates].sort()).toEqual([
      "node (hook) pid 20 parent 99 (gone), started 5.0s after the drive",
      "powershell.exe pid 21 parent 30 (gone), started 6.0s after the drive",
    ]);
    const many = Array.from({ length: 45 }, (_, i) => entry(100 + i, 99, at + i, "node.exe"));
    const cut = heldProcesses(many, undefined, at).candidates;
    expect(cut).toHaveLength(41);
    expect(cut.at(-1)).toBe("(5 more not shown)");
  });
});

describe("processLabel", () => {
  it("prints fixed labels only, whatever the command line holds", () => {
    const node = (command: string): string => processLabel({ name: "node.exe", command });
    // An option's value that looks like a known script is not the script.
    expect(node(String.raw`node --import file:///C:/x/hooknostic.mjs C:\Users\secret-name\tool.js`)).toBe(
      "node (other)",
    );
    expect(node(String.raw`node "C:\Users\secret-name\hooknostic.mjs"`)).toBe("node (hook)");
    expect(node(`node -e "import('codex.js')"`)).toBe("node (eval)");
    expect(node(String.raw`node C:\Users\secret-name\secret-name.js`)).toBe("node (other)");
    // A script named like an object's inherited property gets no label.
    expect(node(String.raw`node C:\x\constructor`)).toBe("node (other)");
    expect(node(String.raw`node C:\x\__proto__`)).toBe("node (other)");
    expect(node("")).toBe("node (other)");
    expect(processLabel({ name: "secret-name.exe", command: "" })).toBe("(other image)");
    expect(processLabel({ name: "Codex.EXE", command: "x" })).toBe("codex.exe");
    // An unknown option may take the next argument: the script is then unknown.
    expect(node(String.raw`node --unknown-option C:\x\hooknostic.mjs`)).toBe("node (other)");
    expect(node(String.raw`node --experimental-strip-types C:\x\hooknostic.mjs`)).toBe("node (hook)");
    // A known option's value is skipped, and the script after it is read.
    expect(node(String.raw`node --import file:///C:/x/recorder.mjs C:\x\hooknostic.mjs`)).toBe("node (hook)");
    expect(node(String.raw`node --max-old-space-size=4096 C:\x\codex.js exec`)).toBe("node (codex launcher)");
  });
});

describe("parseProcessListing", () => {
  it("keeps a multi-line command line in its own record, and reads a single record", () => {
    const rows = parseProcessListing(
      JSON.stringify([
        { p: 5, q: 1, s: "0", n: "node.exe", c: 'node -e "a\n7\t1\t0\tcodex.exe"' },
        { p: 6, q: 5, s: "133800000000000000", n: "cmd.exe", c: null },
      ]),
    );
    expect(rows.map((row) => row.pid)).toEqual([5, 6]);
    expect(rows[1]!.started).toBeGreaterThan(0);
    expect(parseProcessListing(JSON.stringify({ p: 9, q: 1, s: "0", n: "x.exe", c: "" }))).toHaveLength(1);
  });
});

describe("describeTimeout", () => {
  it("does not list a tree once the started process's exit was observed", () => {
    const listing: ListedProcess[] = [{ pid: 10, ppid: 1, started: 1_000, name: "cmd.exe", command: "" }];
    const report = describeTimeout({ spawnedAt: 1_000, exitedAt: 2_000, timedOutAt: 5_000, pid: 10 }, listing);
    expect(report).toContain("exit observed of the started process after 1.0s; its stdio had not closed 3.0s later");
    expect(report).toContain("its process tree: not listed (the started process had exited)");
    expect(report).not.toContain("its process tree, direct children first");
    // Still visible, but only as a machine-wide candidate, not attributed.
    expect(report).toContain("cmd.exe pid 10 parent 1 (gone)");
  });
});

describe("Pi's PowerShell lookup in a drive", () => {
  /** A chat request carrying one tool result, as the loopback receives it. */
  const toolResult = (content: unknown) => ({
    messages: [
      { role: "user", content: `Use the powershell tool. ${PI_NO_POWERSHELL} is what it says when it finds none.` },
      { role: "tool", tool_call_id: "call_playback", content },
    ],
  });

  it("reports Pi's own answer that it found no PowerShell as a problem of the host", () => {
    // Pi 1.3.0's words, as its tool result carried them on CI.
    const text = "No PowerShell executable found. Install PowerShell or add powershell.exe/pwsh.exe to PATH.";
    for (const content of [text, [{ type: "text", text }]]) {
      const said = piPowerShellMissing([{ messages: [] }, toolResult(content)], "C:\\ps;C:\\pi");
      expect(said).toContain("environment problem, not the extension");
      expect(said).toContain("`where pwsh.exe`, then `where powershell.exe`");
      expect(said).toContain("the PATH Pi was given: C:\\ps;C:\\pi");
    }
    // The PATH it reports names no account folder.
    const own = join(homedir(), "AppData", "npm");
    const said = piPowerShellMissing([toolResult(text)], `C:\\ps;${own}`);
    expect(said).toContain("the PATH Pi was given: C:\\ps;<home>");
    expect(said).not.toContain(homedir());
  });

  it("says nothing when no tool result carries that answer, whatever else the requests hold", () => {
    expect(piPowerShellMissing(undefined, undefined)).toBeUndefined();
    expect(piPowerShellMissing([toolResult("hooknostic-shell-finished")], "C:\\ps")).toBeUndefined();
    // The words in a user message are not Pi's answer.
    expect(piPowerShellMissing([{ messages: [toolResult("").messages[0]] }, null, "x"], "C:\\ps")).toBeUndefined();
  });

  it.runIf(process.platform === "win32")(
    "gives Pi Windows PowerShell's folder first, then only Pi's, Node's and System32",
    async () => {
      const bin = await mkdtemp(join(tmpdir(), "hooknostic-pi-path-"));
      tempDirs.push(bin);
      await writeFile(join(bin, "pi.cmd"), "@echo off\r\n");
      const system32 = join(process.env["SystemRoot"]!, "System32");
      const path = piPowerShellPath({ PATH: `${join(bin, "missing")};${bin}` }, bin);
      expect(path?.split(";").map((entry) => entry.toLowerCase())).toEqual(
        [join(system32, "WindowsPowerShell", "v1.0"), bin, dirname(process.execPath), system32].map((entry) =>
          entry.toLowerCase(),
        ),
      );
      expect(existsSync(join(path!.split(";")[0]!, "powershell.exe"))).toBe(true);
      expect(existsSync(join(system32, "where.exe"))).toBe(true);
      expect(piPowerShellPath({ PATH: join(bin, "missing") }, bin)).toBeUndefined();
    },
  );

  it.runIf(process.platform === "win32")(
    "refuses, as a problem of the host, a pwsh.exe beside Pi that Pi would take before Windows PowerShell",
    async () => {
      const bin = await mkdtemp(join(tmpdir(), "hooknostic-pi-path-"));
      tempDirs.push(bin);
      await writeFile(join(bin, "pi.cmd"), "@echo off\r\n");
      await writeFile(join(bin, "pwsh.exe"), "");
      expect(() => piPowerShellPath({ PATH: bin }, bin)).toThrow(
        /^environment problem, not the extension: .*pwsh\.exe would be Pi's answer before Windows PowerShell$/,
      );
      expect(() => piPowerShellPath({ PATH: bin }, bin)).toThrow(/<tmp>/);
    },
  );

  it.runIf(process.platform === "win32")(
    "refuses, as a problem of the host, a Windows without Windows PowerShell",
    async () => {
      const bin = await mkdtemp(join(tmpdir(), "hooknostic-pi-path-"));
      tempDirs.push(bin);
      await writeFile(join(bin, "pi.cmd"), "@echo off\r\n");
      const systemRoot = process.env["SystemRoot"];
      process.env["SystemRoot"] = join(bin, "no-windows");
      try {
        expect(() => piPowerShellPath({ PATH: bin }, bin)).toThrow(
          /^environment problem, not the extension: .*powershell\.exe is missing$/,
        );
        // A pwsh.exe beside Windows PowerShell itself would be Pi's answer too.
        const powershell = join(bin, "no-windows", "System32", "WindowsPowerShell", "v1.0");
        await mkdir(powershell, { recursive: true });
        await writeFile(join(powershell, "powershell.exe"), "");
        expect(piPowerShellPath({ PATH: bin }, bin)?.split(";")[0]).toBe(powershell);
        await writeFile(join(powershell, "pwsh.exe"), "");
        expect(() => piPowerShellPath({ PATH: bin }, bin)).toThrow(
          /pwsh\.exe would be Pi's answer before Windows PowerShell$/,
        );
      } finally {
        process.env["SystemRoot"] = systemRoot;
      }
    },
  );
});

// #151: the OpenCode v2 drive must run the build PATH selects, not the npm
// global one. Shim texts are the forms npm and pnpm wrote on this machine.
describe.skipIf(process.platform !== "win32")("resolveNativeExecutable", () => {
  const name = "hkn-native-probe";
  const npmShim = `@ECHO off\r\nCALL :find_dp0\r\n"%dp0%\\node_modules\\@probe\\cli\\bin\\${name}.exe"   %*\r\n`;
  const pnpmShim = `@SETLOCAL\r\n@"%~dp0\\..\\.pnpm\\@probe+cli@1.0.0\\node_modules\\@probe\\cli\\bin\\${name}.exe"   %*\r\n`;
  const nodeShim = `@IF EXIST "%~dp0\\node.exe" (\r\n  "%~dp0\\node.exe"  "%~dp0\\..\\probe\\cli.js" %*\r\n)\r\n`;
  async function layout(files: Record<string, string>) {
    const root = await mkdtemp(join(tmpdir(), "hooknostic native lookup "));
    tempDirs.push(root);
    for (const [path, text] of Object.entries(files)) {
      await mkdir(join(root, path, ".."), { recursive: true });
      await writeFile(join(root, path), text);
    }
    return root;
  }
  // Windows paths compare case-insensitively; node-which appends PATHEXT's case.
  const lookup = async (root: string, path: string[], cwd = root) =>
    (await resolveNativeExecutable(name, { ...process.env, PATH: path.join(";") }, cwd))?.toLowerCase();
  const at = (root: string, path: string) => join(root, path).toLowerCase();

  it("follows an npm global shim to the executable it names", async () => {
    const root = await layout({ [`prefix/${name}.cmd`]: npmShim });
    expect(await lookup(root, [join(root, "prefix")])).toBe(at(root, `prefix/node_modules/@probe/cli/bin/${name}.exe`));
  });
  it("follows a pnpm node_modules/.bin shim to the executable it names", async () => {
    const root = await layout({ [`node_modules/.bin/${name}.cmd`]: pnpmShim });
    expect(await lookup(root, [join(root, "node_modules/.bin")])).toBe(
      at(root, `node_modules/.pnpm/@probe+cli@1.0.0/node_modules/@probe/cli/bin/${name}.exe`),
    );
  });
  it("prefers a native executable in an earlier PATH entry", async () => {
    const root = await layout({ [`exe/${name}.exe`]: "", [`prefix/${name}.cmd`]: npmShim });
    expect(await lookup(root, [join(root, "exe"), join(root, "prefix")])).toBe(at(root, `exe/${name}.exe`));
  });
  it("reads the spelling of PATH and PATHEXT written last, as runProcess does", async () => {
    const root = await layout({ [`old/${name}.exe`]: "", [`new/${name}.exe`]: "" });
    const [old, fresh] = [join(root, "old"), join(root, "new")];
    const find = async (env: NodeJS.ProcessEnv) =>
      (await resolveNativeExecutable(name, { SystemRoot: process.env["SystemRoot"], ...env }, root))?.toLowerCase();
    expect(await find({ Path: old, PATH: fresh, PATHEXT: ".EXE" })).toBe(at(root, `new/${name}.exe`));
    expect(await find({ PATH: old, Path: fresh, PATHEXT: ".EXE" })).toBe(at(root, `new/${name}.exe`));
    expect(await find({ PATH: fresh, PathExt: ".EXE", PATHEXT: ".COM" })).toBeUndefined();
    expect(await find({ PATH: fresh, PATHEXT: ".COM", PathExt: ".EXE" })).toBe(at(root, `new/${name}.exe`));
  });
  it("accepts quoted and cwd-relative PATH entries", async () => {
    const root = await layout({ [`spaced dir/${name}.exe`]: "", [`rel/${name}.exe`]: "" });
    expect(await lookup(root, [`"${join(root, "spaced dir")}"`])).toBe(at(root, `spaced dir/${name}.exe`));
    expect(await lookup(root, ["rel"])).toBe(at(root, `rel/${name}.exe`));
  });
  it("refuses an earlier match that names no single native executable", async () => {
    const bat = await layout({ [`bat/${name}.bat`]: "@echo off\r\n", [`prefix/${name}.cmd`]: npmShim });
    await expect(lookup(bat, [join(bat, "bat"), join(bat, "prefix")])).rejects.toThrow(/names no single native/);
    const node = await layout({ [`node_modules/.bin/${name}.cmd`]: nodeShim });
    await expect(lookup(node, [join(node, "node_modules/.bin")])).rejects.toThrow(/names no single native/);
  });
  it("returns undefined when PATH has no match", async () => {
    const root = await layout({});
    expect(await lookup(root, [root])).toBeUndefined();
  });
});

describe("playback artifact shim", () => {
  it("settles the target's MCP line as the production build does", async () => {
    // buildProject hands the shim entry the target's range (ADR-0032); a
    // playback artifact for the same target must decode what that one does.
    const pi = defaultAdapterRegistry()["pi"]!;
    const legacy = piCapabilityProfiles.find((profile) => profile.range !== pi.mcpIdentity!.range)!.range;
    for (const version of [legacy, pi.harness.referenceVersion]) {
      const dir = await mkdtemp(join(tmpdir(), "hooknostic-playback-shim-"));
      tempDirs.push(dir);
      const build = await buildPlaybackArtifact(pi, dir, { version });
      expect((await readFile(build.runtimePath, "utf8")).includes("nativeMcp: false"), version).toBe(
        version === legacy,
      );
    }
  });
});

describe("model playback cleanup", () => {
  it("closes child stdin when no input is supplied", async () => {
    // The budget covers starting and closing node too, which can take well over
    // a second on a busy Windows runner. A child whose stdin is never closed
    // waits forever, so any budget below the test timeout still catches that.
    const result = await runProcess("node", [StdinEofFixturePath], {
      cwd: tmpdir(),
      env: process.env,
      timeoutMs: 15_000,
    });

    expect(result).toEqual({ code: 0, stdout: "stdin-eof\n", stderr: "" });
  });

  it("closes with idle client connections still open", async () => {
    const server = await startModelPlayback("openai-chat");
    const socket = connect(Number(new URL(server.baseUrl).port), "127.0.0.1");
    await new Promise<void>((resolvePromise, rejectPromise) => {
      socket.once("connect", resolvePromise);
      socket.once("error", rejectPromise);
    });

    const close = server.close();
    const result = await Promise.race([
      close.then(() => true),
      new Promise<boolean>((resolvePromise) => setTimeout(() => resolvePromise(false), 250)),
    ]);
    socket.destroy();
    await close;
    expect(result).toBe(true);
  });
});

describe("OpenCode playback homes", () => {
  const within = (dir: string, path: string): boolean => {
    const inside = relative(dir, path);
    return inside !== "" && !inside.startsWith("..") && !isAbsolute(inside);
  };

  it("give a drive every XDG root OpenCode keeps state under, none the user's", () => {
    // A drive that set only the config home left the data home at the user's
    // own, so every v1 playback session went into their OpenCode session store.
    const project = join(tmpdir(), "hooknostic-opencode-homes", "project");
    const homes = openCodePlaybackHomes(project, "linux");
    expect(Object.keys(homes).sort()).toEqual([
      "HOME",
      "USERPROFILE",
      "XDG_CACHE_HOME",
      "XDG_CONFIG_HOME",
      "XDG_DATA_HOME",
      "XDG_STATE_HOME",
    ]);
    expect(within(project, homes.XDG_CONFIG_HOME)).toBe(true);
  });

  it("give a drive a home folder of its own, where OpenCode reads account skills and Bun caches", () => {
    // Inherited, the account's: its ~/.claude and ~/.agents skills and
    // instructions reached the model, and Bun's ~/.bun cache was written there.
    const project = join("C:\\", "scratch", "hooknostic-opencode-homes", "project");
    const homes = openCodePlaybackHomes(project, "win32");
    const root = openCodePlaybackHomeRoot(project);
    expect(homes.HOME).toBe(homes.USERPROFILE);
    expect({ inRoot: within(root, homes.HOME), inProject: within(project, homes.HOME) }).toEqual({
      inRoot: true,
      inProject: false,
    });
    expect(`${homes.HOMEDRIVE}${homes.HOMEPATH}`).toBe(homes.HOME);
  });

  it("keep the data, state and cache homes beside the project, out of its work tree", () => {
    // OpenCode snapshots the project's work tree into a git repository in its
    // data home. With that home inside the project, one drift drive's snapshot
    // held 943 paths, 936 of them OpenCode's own state, the snapshot
    // repository included (1.18.18).
    const project = join(tmpdir(), "hooknostic-opencode-homes", "project");
    const homes = openCodePlaybackHomes(project);
    const root = openCodePlaybackHomeRoot(project);
    expect(within(project, root)).toBe(false);
    expect(within(dirname(project), root)).toBe(true);
    for (const name of ["XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"] as const) {
      expect({ name, inProject: within(project, homes[name]), inRoot: within(root, homes[name]) }).toEqual({
        name,
        inProject: false,
        inRoot: true,
      });
    }
  });
});

describe("playback scratch cleanup", () => {
  it("names a folder it could not remove, with the error that kept it", async () => {
    const busy = Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
    let tries = 0;
    const left = await removeScratchDirs(["/held", "/free"], {
      attempts: 3,
      delayMs: 0,
      remove: async (dir) => {
        if (dir === "/held") {
          tries += 1;
          throw busy;
        }
      },
    });
    expect(left).toEqual([{ dir: "/held", error: busy }]);
    expect(tries).toBe(3);
  });

  it("removes a command-fixture replay's project and the launch folder it makes beside it", async () => {
    // The replay starts its hook runtime in a checked launch, whose folders go
    // in <project>.homes; registered with the project alone, that stayed.
    const claude = defaultAdapterRegistry()["claude"]!;
    const registered: string[] = [];
    const dir = await playbackProjectDir("hooknostic-playback-replay-", registered);
    tempDirs.push(...registered);
    const build = await buildPlaybackArtifact(claude, dir);
    await replayCommandFixtures(build, adapterFixturesDir(claude));
    expect(existsSync(playbackHomesRoot(dir)), "the replay made no launch folder").toBe(true);
    expect(await removeScratchDirs(registered)).toEqual([]);
    expect([dir, playbackHomesRoot(dir)].filter((path) => existsSync(path))).toEqual([]);
  }, 120_000);
});

describe("OpenCode host configuration", () => {
  // What an OpenChamber session passed to the lane, and names a drive keeps.
  const host = {
    PATH: "/usr/bin",
    HKN_OPENCODE_BINARY: "/opt/opencode",
    HOOKNOSTIC_PLAYBACK: "opencode-v1",
    OPENCODE: "1",
    OPENCODE_CONFIG: "/host/opencode.managed.json",
    OPENCODE_CONFIG_CONTENT: "{}",
    OPENCODE_SESSION_ID: "ses_host",
    opencode_config_dir: "/host/config",
  };

  it("leaves a drive none of the host's OpenCode variables, in any spelling on Windows", () => {
    expect(Object.keys(withoutOpenCodeHostConfig(host, "win32")).sort()).toEqual([
      "HKN_OPENCODE_BINARY",
      "HOOKNOSTIC_PLAYBACK",
      "PATH",
    ]);
  });

  it("keeps a differently spelled name where names are case-sensitive", () => {
    expect(Object.keys(withoutOpenCodeHostConfig(host, "linux")).sort()).toEqual([
      "HKN_OPENCODE_BINARY",
      "HOOKNOSTIC_PLAYBACK",
      "PATH",
      "opencode_config_dir",
    ]);
  });
});

function tomlLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function playbackPrompt(scenario: PlaybackScenario): string {
  if (scenario === "rewrite") {
    return "Use the shell tool once to create hooknostic-tool.txt, then stop.";
  }
  if (scenario === "block") {
    return "Use the shell tool once to create hooknostic-blocked.txt, then stop.";
  }
  if (scenario === "continuation") {
    return "Use the shell tool once to print hooknostic-block-continuation, then stop.";
  }
  return "Use the shell tool once to run a command that exits 17, then stop.";
}

async function waitForTraceEvent(path: string, event: HookEventName, timeoutMs = 30_000): Promise<HookEventName[]> {
  const deadline = Date.now() + timeoutMs;
  let events: HookEventName[] = [];
  while (Date.now() < deadline) {
    events = await traceEvents(path).catch(() => []);
    if (events.includes(event)) return events;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 250));
  }
  return events;
}

/**
 * Codex's user-layer setting that keeps skill descriptions in the model's
 * skill list. From 0.176 the default list names each skill and its path alone
 * (.capture/codex-skill-descriptions). The reference build has no such
 * feature: it ignores the key, with no word in `codex exec`'s output, and
 * lists descriptions anyway.
 */
const CODEX_SKILL_DESCRIPTIONS = "[features]\nomit_skill_descriptions = false\n";

/** Options the effect scenarios pass through to the per-harness drives. */
interface DriveOptions {
  /** Comma-separated PlaybackEffects the generated artifact should emit. */
  effects?: readonly string[];
  /** Replaces the default scenario prompt (e.g. the prompt-block sentinel). */
  prompt?: string;
  /** Scenario script override for the loopback server (e.g. stop-prevention's second turn). */
  script?: Parameters<typeof startModelPlayback>[2];
  /**
   * Expected exit code where the scenario's own semantics differ from the
   * default clean stop (a blocked prompt exits nonzero on Claude: blocking
   * the turn IS the success signal).
   */
  expectedExitCodes?: readonly (number | null)[];
  /**
   * Assert that at least one agent (tool-bearing) model request happened.
   * Defaults to true; disable only for scenarios where the hook's expected
   * effect is that the turn never starts (prompt-block): there the absence
   * IS the assertion.
   */
  requireAgentRequest?: boolean;
  /** Extra CLI args appended to the harness invocation (e.g. stream-json output). */
  extraArgs?: readonly string[];
  /** Pi only: variables set for Pi on top of its launch's, such as a PATH ({@link piPowerShellPath}). */
  piEnv?: Record<string, string>;
  /** Run the harness from a nested project directory while retaining root ownership. */
  harnessCwd?: string;
  /**
   * Path to the in-repo stdio MCP fixture server; registers it with the
   * harness (Codex: `mcp_servers.*`), enabling the MCP-only drive.
   */
  mcpServerPath?: string;
  /**
   * Codex only: a static `model_catalog_json` for the playback model. The only
   * route by which a model-info field such as `tool_mode` reaches Codex from
   * an unauthenticated custom provider (see `playbackModelInfo`).
   */
  modelCatalog?: string;
  /**
   * Codex only: TOML the drive appends to its launch's scratch
   * CODEX_HOME/config.toml, Codex's user layer, before the session starts.
   * Never the project's .codex/config.toml: that file is the artifact under
   * test, and it outranks this layer.
   */
  codexHomeConfig?: string;
  /**
   * opencode-serve lane only: a hook event the drive must observe in the trace
   * BEFORE it tears the server down.
   *
   * The drive's own completion signal is `server.turnCount >= 2`, which for
   * these scenarios is the model's scripted text completion -- one step BEFORE
   * the session goes idle. Every observable that lands at idle (`turn.stop`,
   * and the promptAsync post that stop-prevention and notify depend on) is
   * therefore produced AFTER the drive would otherwise kill the server, and a
   * scenario asserting on it is racing teardown by a few hundred milliseconds.
   * Losing that race is unrecoverable: the later `waitForTraceEvent` polls a
   * file no live process can still append to, so it burns its whole timeout
   * and reports the event as absent rather than as late.
   *
   * Naming the observable here makes teardown wait for the thing the scenario
   * is about, instead of for a proxy that happens to precede it.
   */
  awaitTraceEvent?: HookEventName;
  /**
   * opencode-serve lane only: how many model turns the drive polls for before
   * it stops waiting. Defaults to 2 -- a scripted tool call and its completion.
   *
   * Scenarios whose claim IS an extra turn must raise this. Two turns are what
   * the script alone produces, so on this lane `turnCount >= 2` is evidence of
   * nothing beyond the script running.
   */
  minTurns?: number;
  /** Captures the raw harness stdout/stderr for scenario-level diagnostics. */
  capture?: (raw: { stdout: string; stderr: string; code: number | null }) => void;
  /**
   * One message from the OpenCode serve transcript API (GET /session/:id/message).
   */
  serve?: {
    /** The drive's own session id. */
    sessionId: string;
    /** Fresh transcript read; each call re-fetches. */
    messages: () => Promise<ServeMessage[]>;
  };
  /** Extra per-drive assertions once the session ended cleanly. */
  verify?: (outcome: {
    server: Awaited<ReturnType<typeof startModelPlayback>>;
    dir: string;
    /** Present only on the opencode-serve lane. */
    serve?: OpenCodeServeSession;
  }) => Promise<void>;
  /** Extra provider-config keys for the opencode lanes (e.g. permission rules). */
  opencodeConfig?: { permission?: Record<string, string>; mcp?: Record<string, Record<string, unknown>> };
  /** Extra environment for the opencode lanes (e.g. a host configuration layer). */
  extraEnv?: NodeJS.ProcessEnv;
}

/** A message row from OpenCode's GET /session/:id/message (smoke-proven shape). */
interface ServeMessage {
  info?: { role?: string };
  parts?: { type?: string; text?: string }[];
}

/** Transcript access for drives on the opencode-serve lane. */
interface OpenCodeServeSession {
  sessionId: string;
  messages: () => Promise<ServeMessage[]>;
}

async function runClaudePlayback(
  build: Awaited<ReturnType<typeof buildPlaybackArtifact>>,
  scenario: PlaybackScenario,
  options: DriveOptions = {},
): Promise<void> {
  const launch = await claudeLaunch(build.artifactDir);
  const server = await startModelPlayback("anthropic-messages", scenario, options.script);
  try {
    const mcpConfigPath = join(build.artifactDir, "mcp-playback.json");
    if (options.mcpServerPath !== undefined) {
      await writeFile(
        mcpConfigPath,
        JSON.stringify({
          mcpServers: {
            hooknostic_fixture: {
              type: "stdio",
              command: "node",
              args: [options.mcpServerPath],
            },
          },
        }),
        "utf8",
      );
    }
    const result = await runLaunched(
      launch,
      "claude",
      [
        "-p",
        options.prompt ?? playbackPrompt(scenario),
        "--model",
        "hooknostic-playback",
        ...(build.project ? [] : ["--plugin-dir", build.artifactDir]),
        "--dangerously-skip-permissions",
        "--max-turns",
        "6",
        ...(options.mcpServerPath !== undefined ? ["--strict-mcp-config", "--mcp-config", mcpConfigPath] : []),
        ...(options.extraArgs ?? []),
      ],
      {
        cwd: options.harnessCwd ?? build.artifactDir,
        timeoutMs: 90_000,
        extra: claudeSettings({
          baseUrl: server.baseUrl,
          skillListingBudget: true,
          tracePath: build.tracePath,
          extra: options.effects ? { HOOKNOSTIC_PLAYBACK_EFFECTS: options.effects.join(",") } : {},
        }),
      },
    );
    expect(
      options.expectedExitCodes ?? [0],
      `claude exit ${result.code}: ${result.stdout}\n${result.stderr}`,
    ).toContain(result.code);
    options.capture?.({ stdout: result.stdout, stderr: result.stderr, code: result.code });
    expect(server.errors).toEqual([]);
    if (options.requireAgentRequest === false) {
      await options.verify?.({ server, dir: build.artifactDir });
      return;
    }
    expect(
      server.requests.some((request) => request !== null && typeof request === "object" && "tools" in request),
      JSON.stringify(server.requests, null, 2),
    ).toBe(true);
    await options.verify?.({ server, dir: build.artifactDir });
  } finally {
    await server.close();
  }
}

/**
 * A launch's folders, `<project>.homes/<harness>` (playbackLaunch), removed
 * with this file's other temporary folders.
 */
function laneLaunch(
  projectDir: string,
  harness: string,
  options: Parameters<typeof playbackLaunch>[2] = {},
): PlaybackLaunch {
  tempDirs.push(playbackHomesRoot(projectDir));
  return playbackLaunch(projectDir, harness, options);
}

/** Whether `path` is `root` or inside it, by path segments rather than by text. */
function isInsidePath(root: string, path: string): boolean {
  const rest = relative(root, path);
  return rest === "" || (!rest.startsWith("..") && !isAbsolute(rest));
}

/** The environment for a child this file starts itself (a pty), built and checked as runLaunched does. */
function launchedEnv(
  launch: PlaybackLaunch,
  cwd: string,
  extra: Record<string, string | undefined> = {},
): NodeJS.ProcessEnv {
  const { env, expected } = launchEnvironment(launch, extra);
  assertPlaybackLaunch(launch, cwd, env, expected);
  return env;
}

/**
 * A Claude launch: its own CLAUDE_CONFIG_DIR, holding the constructed state
 * that skips first-run dialogs (prepareClaudePtyConfig), and the Windows shell
 * locator kept (CLAUDE_CODE_GIT_BASH_PATH locates the shell, not a session).
 * Every other inherited CLAUDE* name goes, as from an enclosing session
 * (scripts/isolated-launch.mjs).
 */
async function claudeLaunch(projectDir: string, harness = "claude"): Promise<PlaybackLaunch> {
  const launch = laneLaunch(projectDir, harness, {
    own: { CLAUDE_CONFIG_DIR: "claude-config" },
    keep: ["CLAUDE_CODE_GIT_BASH_PATH"],
  });
  await prepareClaudePtyConfig(launch.values["CLAUDE_CONFIG_DIR"]!);
  return launch;
}

/**
 * The settings of every Claude invocation in this file, over its launch's
 * environment: the loopback model, a dummy key, and the settings that keep
 * Claude off the network apart from the model (.capture/network-egress).
 */
function claudeSettings(options: {
  baseUrl: string;
  tracePath?: string;
  skillListingBudget?: boolean;
  extra?: Record<string, string | undefined>;
}): Record<string, string | undefined> {
  return {
    ANTHROPIC_API_KEY: "hooknostic-playback",
    ANTHROPIC_BASE_URL: options.baseUrl,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT: "1",
    DISABLE_AUTOUPDATER: "1",
    DISABLE_TELEMETRY: "1",
    // Past its skill-listing budget, Claude keeps its bundled skills'
    // descriptions and lists every other skill by name alone. From
    // 2.1.311 its own entries exceed the default budget for this model
    // id (.capture/claude-skill-listing-budget), so a budget no listing
    // reaches keeps a fixture skill's description model-visible.
    ...(options.skillListingBudget ? { SLASH_COMMAND_TOOL_CHAR_BUDGET: "100000" } : {}),
    ...(options.tracePath === undefined ? {} : { HOOKNOSTIC_PLAYBACK_TRACE: options.tracePath }),
    ...options.extra,
  };
}

async function runCodexPlayback(
  build: Awaited<ReturnType<typeof buildPlaybackArtifact>>,
  scenario: PlaybackScenario,
  options: DriveOptions = {},
): Promise<void> {
  const server = await startModelPlayback("openai-responses", scenario, options.script);
  // `codex exec` prints only `hook: <Event> Failed` for a failed hook: no exit
  // code, no stderr, not even a timeout (.capture/codex-hook-failure). Every
  // hook process records itself here, and any failure below carries that
  // record beside the events Codex said failed.
  const hookLog = join(build.artifactDir, "hook-processes.jsonl");
  const output = { text: "" };
  try {
    await runCodexPlaybackDrive(build, scenario, server, hookLog, options, output);
  } catch (error) {
    if (error instanceof Error) {
      error.message += `\n\n${codexFailedHooks(output.text)}\n${await codexHookTimeouts(build.artifactDir)}\n${await hookProcessReport(hookLog)}`;
    }
    throw error;
  } finally {
    await server.close();
  }
}

/**
 * The `codex exec` options of a playback drive. They precede any subcommand:
 * `resume` rejects --color after it.
 */
function codexPlaybackOptions(
  build: Awaited<ReturnType<typeof buildPlaybackArtifact>>,
  server: Awaited<ReturnType<typeof startModelPlayback>>,
  options: DriveOptions,
): string[] {
  return [
    "--dangerously-bypass-hook-trust",
    "--color",
    "never",
    ...playbackQuiet.codexArgs,
    "-c",
    'model="hooknostic-playback"',
    "-c",
    'model_provider="hooknostic_playback"',
    "-c",
    'approval_policy="never"',
    "-c",
    // Playback exercises hooks, not Codex's host sandbox. A sandboxed
    // spawn failure makes the block scenario pass vacuously.
    'sandbox_mode="danger-full-access"',
    "-c",
    'model_providers.hooknostic_playback.name="Hooknostic Playback"',
    "-c",
    `model_providers.hooknostic_playback.base_url=${tomlLiteral(`${server.baseUrl}/v1`)}`,
    "-c",
    'model_providers.hooknostic_playback.wire_api="responses"',
    "-c",
    "model_providers.hooknostic_playback.requires_openai_auth=false",
    "-c",
    "model_providers.hooknostic_playback.request_max_retries=0",
    "-c",
    "model_providers.hooknostic_playback.stream_max_retries=0",
    "-c",
    `projects={${tomlLiteral(build.artifactDir)}={trust_level=${tomlLiteral("trusted")}}}`,
    ...(options.modelCatalog ? ["-c", `model_catalog_json=${tomlLiteral(options.modelCatalog)}`] : []),
    ...(options.mcpServerPath
      ? [
          // MCP tool calls trip an approval gate under approval_policy
          // "never" (verified on codex 0.151.0: the gate is bypassed by
          // the approvals-and-sandbox bypass, not by a feature flag).
          "--dangerously-bypass-approvals-and-sandbox",
          "-c",
          `mcp_servers.hooknostic_fixture.command=${tomlLiteral("node")}`,
          "-c",
          `mcp_servers.hooknostic_fixture.args=[${tomlLiteral(options.mcpServerPath)}]`,
        ]
      : []),
    // Last, so a drive's own `-c` overrides the defaults above.
    ...(options.extraArgs ?? []),
  ];
}

/**
 * A Codex launch: its own CODEX_HOME and CODEX_SQLITE_HOME, so neither the
 * account's ~/.codex (its config, MCP servers, sessions and state databases)
 * nor an inherited CODEX_SQLITE_HOME is read or written. The same project
 * always gets the same folders, so `exec resume` finds the first run's session.
 * On Windows Codex still reads ~/.agents/skills from the real profile folder,
 * whatever HOME says (docs/testing.md, "What a launch cannot redirect").
 */
function codexLaunch(projectDir: string): PlaybackLaunch {
  const launch = laneLaunch(projectDir, "codex", {
    own: { CODEX_HOME: "codex-home", CODEX_SQLITE_HOME: "codex-sqlite" },
  });
  recordProfileLimit("codex", projectDir);
  // On Windows, a rule in the launch's CODEX_HOME/config.toml disabling each
  // skill under the profile's .agents\skills, which Codex reads whatever HOME
  // says: they reach no request (writeCodexAccountSkillRules). Elsewhere it
  // writes nothing.
  writeCodexAccountSkillRules({
    codexHome: launch.values["CODEX_HOME"]!,
    projectDir,
    root: launch.root,
  });
  return launch;
}

/** The settings of a Codex playback drive, over its launch's environment. */
function codexPlaybackEnv(
  build: Awaited<ReturnType<typeof buildPlaybackArtifact>>,
  hookLog: string,
  options: DriveOptions,
): Record<string, string | undefined> {
  return {
    // An empty base: the launch removed the host's NODE_OPTIONS, and the
    // recorder's default base (this process's environment) would put it back
    // into every hook process Codex starts.
    ...hookProcessRecorderEnv(hookLog, {}),
    HOOKNOSTIC_PLAYBACK_TRACE: build.tracePath,
    ...(options.effects ? { HOOKNOSTIC_PLAYBACK_EFFECTS: options.effects.join(",") } : {}),
  };
}

/**
 * One more turn of a finished Codex playback session, through `codex exec
 * resume`, against a fresh playback server that answers with text. Returns
 * every request that turn sent. Its hook processes record to
 * `hook-processes-resume.jsonl`, apart from the first run's.
 */
async function resumeCodexPlayback(
  build: Awaited<ReturnType<typeof buildPlaybackArtifact>>,
  sessionId: string,
  prompt: string,
  options: DriveOptions = {},
): Promise<{ requests: unknown[]; stdout: string; stderr: string }> {
  const server = await startModelPlayback("openai-responses", "rewrite", [{ kind: "text", text: "playback resumed" }]);
  const hookLog = join(build.artifactDir, "hook-processes-resume.jsonl");
  try {
    const result = await runLaunched(
      codexLaunch(build.artifactDir),
      "codex",
      ["exec", ...codexPlaybackOptions(build, server, options), "resume", sessionId, "-"],
      {
        cwd: build.artifactDir,
        input: prompt,
        timeoutMs: 90_000,
        extra: codexPlaybackEnv(build, hookLog, options),
      },
    );
    expect(
      result.code,
      `codex exec resume exit ${result.code}: ${result.stdout}\n${result.stderr}\n${await hookProcessReport(hookLog)}`,
    ).toBe(0);
    expect(server.errors).toEqual([]);
    return { requests: [...server.requests], stdout: result.stdout, stderr: result.stderr };
  } finally {
    await server.close();
  }
}

async function runCodexPlaybackDrive(
  build: Awaited<ReturnType<typeof buildPlaybackArtifact>>,
  scenario: PlaybackScenario,
  server: Awaited<ReturnType<typeof startModelPlayback>>,
  hookLog: string,
  options: DriveOptions,
  output: { text: string },
): Promise<void> {
  const launch = codexLaunch(build.artifactDir);
  if (options.codexHomeConfig !== undefined) {
    // After codexLaunch's account-skill rules, which end the file with a line
    // break; a table header here starts a table of its own.
    const config = join(launch.values["CODEX_HOME"]!, "config.toml");
    // Before reading it too: a link would read, and then write, another file.
    assertScratchFile(config, launch.root);
    let existing = "";
    try {
      existing = await readFile(config, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const separator = existing === "" || existing.endsWith("\n") ? "" : "\n";
    writeScratchFile(config, existing + separator + options.codexHomeConfig, launch.root);
  }
  await runLaunched(launch, "git", ["init"], { cwd: build.artifactDir, timeoutMs: 30_000 });
  const result = await runLaunched(launch, "codex", ["exec", "-", ...codexPlaybackOptions(build, server, options)], {
    cwd: options.harnessCwd ?? build.artifactDir,
    input: options.prompt ?? playbackPrompt(scenario),
    timeoutMs: 90_000,
    extra: codexPlaybackEnv(build, hookLog, options),
  });
  // `hook:` status lines go to stderr; read both streams.
  output.text = `${result.stdout}\n${result.stderr}`;
  expect(
    options.expectedExitCodes ?? [0],
    `codex exit ${result.code}: ${result.stdout}\n${result.stderr}\nserverErrors: ${JSON.stringify(server.errors)}\nurls: ${JSON.stringify((server.urls ?? []).slice(0, 10))}`,
  ).toContain(result.code);
  options.capture?.({ stdout: result.stdout, stderr: result.stderr, code: result.code });
  expect(server.errors).toEqual([]);
  if (options.requireAgentRequest === false) {
    await options.verify?.({ server, dir: build.artifactDir });
    return;
  }
  expect(
    server.requests.some((request) => request !== null && typeof request === "object" && "tools" in request),
    JSON.stringify(server.requests, null, 2),
  ).toBe(true);
  expect(
    await traceEvents(build.tracePath),
    `${result.stdout}\n${result.stderr}\nrequests: ${JSON.stringify(server.requests, null, 2)}`,
  ).toContain("tool.before");
  await options.verify?.({ server, dir: build.artifactDir });
}

/**
 * Runs `probe` as a child of `launch` would run: this process's environment
 * replaced by the launch's (credentials, inherited families and every
 * harness's settings removed, the launch's homes set) and its working folder
 * the launch's project, both restored afterwards. For a probe the product
 * makes itself, such as adapter detection, which spawns `<harness> --version`
 * from process.env and process.cwd(). `opencode --version` alone creates
 * OpenCode's folders (`log`, `repos`, `bin` and the rest) in the homes it is
 * given: measured on 1.18.18, 2.0.17 and 2.5.0.
 */
async function inLaunch<T>(launch: PlaybackLaunch, probe: () => Promise<T>): Promise<T> {
  const before = { ...process.env };
  const cwd = process.cwd();
  const drive = launchedEnv(launch, launch.project);
  for (const name of Object.keys(process.env)) if (!(name in drive)) delete process.env[name];
  Object.assign(process.env, drive);
  process.chdir(launch.project);
  try {
    return await probe();
  } finally {
    process.chdir(cwd);
    for (const name of Object.keys(process.env)) if (!(name in before)) delete process.env[name];
    Object.assign(process.env, before);
  }
}

/** OpenCode's launch for a lane project, removed with this file's other temporary folders. */
function laneOpenCodeLaunch(projectDir: string): PlaybackLaunch {
  tempDirs.push(playbackHomesRoot(projectDir));
  // A drive records its walk's limit once its project is a git repository or
  // not (recordProfileLimit); a version probe loads no configuration.
  return openCodeLaunch(projectDir);
}

/** The launch a harness's version probe runs in, in a project folder of its own under `dir`. */
async function harnessLaunch(harness: string, dir: string): Promise<PlaybackLaunch> {
  const project = join(dir, "project");
  await mkdir(project, { recursive: true });
  if (harness === "claude") return claudeLaunch(project);
  if (harness === "codex") return codexLaunch(project);
  if (harness === "copilot") return laneLaunch(project, "copilot", { own: { COPILOT_HOME: "copilot-home" } });
  if (harness === "opencode") return laneOpenCodeLaunch(project);
  if (harness === "pi") return laneLaunch(project, "pi", { own: { PI_CODING_AGENT_DIR: "agent" } });
  return laneLaunch(project, harness);
}

/**
 * `<harness> --version`, run as the harness's drives run (harnessLaunch) in a
 * temporary folder of its own: never from the checkout or the test's working
 * folder, and never with the account's homes.
 */
async function reportedVersion(harness: string): Promise<Awaited<ReturnType<typeof runProcess>>> {
  const dir = await mkdtemp(join(tmpdir(), `hooknostic-${harness}-version-`));
  tempDirs.push(dir);
  return runLaunched(await harnessLaunch(harness, dir), harness, ["--version"], { timeoutMs: 30_000 });
}

/**
 * The launch-level limits a harness cannot be isolated from by environment
 * (harness-playback.ts profileReadLimit), printed once per drive that runs
 * with one, so the run's own output says so.
 */
function recordProfileLimit(harness: string, project?: string): void {
  const limit = profileReadLimit(harness, project);
  if (limit !== undefined) report(`[playback] ${limit}`);
}
/**
 * The drive's OpenCode kept its session store in the project's own data home
 * (openCodePlaybackHomes), so not in the store of the user running the lane.
 */
async function expectIsolatedOpenCodeStore(projectDir: string): Promise<void> {
  const store = join(openCodePlaybackHomes(projectDir).XDG_DATA_HOME, "opencode");
  expect(
    await readdir(store).catch(() => []),
    `OpenCode kept no session store in ${store}, so it used another data home`,
  ).toContain("opencode.db");
}

async function runOpenCodePlayback(
  build: Awaited<ReturnType<typeof buildPlaybackArtifact>>,
  scenario: PlaybackScenario,
  options: DriveOptions = {},
): Promise<void> {
  // OpenCode's homes are beside the project, which is the test's own folder.
  const launch = laneOpenCodeLaunch(build.artifactDir);
  const server = await startModelPlayback("openai-chat", scenario, options.script);
  try {
    await runLaunched(launch, "git", ["init"], { cwd: build.artifactDir, timeoutMs: 30_000 });
    recordProfileLimit(selected === "opencode-v2" ? "opencode-v2" : "opencode-v1", build.artifactDir);
    await prepareOpenCodePluginDependency(
      build.artifactDir,
      process.env["HOOKNOSTIC_PLAYBACK_VERSION"] ?? adapter!.harness.referenceVersion,
    );
    await writeOpenCodeProviderConfig(build.artifactDir, server.baseUrl, {
      ...options.opencodeConfig,
      ...(options.mcpServerPath !== undefined ? { mcpServerPath: options.mcpServerPath } : {}),
    });
    let result: Awaited<ReturnType<typeof runProcess>>;
    try {
      result = await runLaunched(
        launch,
        "opencode",
        [
          "run",
          options.prompt ?? playbackPrompt(scenario),
          "--model",
          "playback/hooknostic-playback",
          "--print-logs",
          "--log-level",
          "DEBUG",
        ],
        {
          cwd: build.artifactDir,
          timeoutMs: 90_000,
          extra: {
            ...playbackQuiet.opencodeV1Env,
            PWD: build.artifactDir,
            HOOKNOSTIC_PLAYBACK_TRACE: build.tracePath,
            ...(options.effects ? { HOOKNOSTIC_PLAYBACK_EFFECTS: options.effects.join(",") } : {}),
            // A drive's own host layer (OPENCODE_CONFIG_CONTENT), after the strip.
            ...options.extraEnv,
          },
        },
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(
        `${message}\nserverErrors: ${JSON.stringify(server.errors)}\nurls: ${JSON.stringify(server.urls)}\nrequests: ${JSON.stringify(server.requests)}`,
      );
    }
    expect(
      options.expectedExitCodes ?? [0],
      `opencode exit ${result.code}: ${result.stdout}\n${result.stderr}`,
    ).toContain(result.code);
    options.capture?.({ stdout: result.stdout, stderr: result.stderr, code: result.code });
    expect(server.errors).toEqual([]);
    await expectIsolatedOpenCodeStore(build.artifactDir);
    expectNoAccountState(server);
    if (options.requireAgentRequest === false) {
      await options.verify?.({ server, dir: build.artifactDir });
      return;
    }
    expect(
      server.requests.some((request) => request !== null && typeof request === "object" && "tools" in request),
      JSON.stringify(server.requests, null, 2),
    ).toBe(true);
    expect(
      await traceEvents(build.tracePath),
      `${result.stdout}\n${result.stderr}\nrequests: ${JSON.stringify(server.requests, null, 2)}`,
    ).toContain("tool.before");
    await options.verify?.({ server, dir: build.artifactDir });
  } finally {
    await server.close();
  }
}

async function runInstalledHarness(
  build: Awaited<ReturnType<typeof buildPlaybackArtifact>>,
  scenario: PlaybackScenario,
  options: DriveOptions = {},
): Promise<void> {
  if (adapter!.id === "claude") await runClaudePlayback(build, scenario, options);
  else if (adapter!.id === "codex") await runCodexPlayback(build, scenario, options);
  else if (adapter!.id === "pi") await runPiPlayback(build, scenario, options);
  else if (adapter!.id === "copilot") await runCopilotPlayback(build, scenario, options);
  else await runOpenCodePlayback(build, scenario, options);
}

const piManualSkill =
  '---\nname: manual-probe\ndescription: hooknostic-manual-skill-hidden\nmetadata:\n  hooknostic/allow-implicit-invocation: "false"\n---\n\nHOOKNOSTIC_MANUAL_BODY Run ${SKILL_DIR}/script.mjs.\n';

/**
 * A Pi launch for a lane project: Pi's home is `home`, a folder above the
 * project, as before (Pi walks ancestor folders for skills, and its home stops
 * the walk); its agent folder and everything else are the launch's.
 */
function piLaunch(projectDir: string, home: string): PlaybackLaunch {
  return laneLaunch(projectDir, "pi", {
    own: { PI_CODING_AGENT_DIR: "agent" },
    set: { HOME: home, USERPROFILE: home },
    roots: [home],
  });
}

async function assertPiExplicitSkill(
  launch: PlaybackLaunch,
  provider: string,
  extra: Record<string, string | undefined>,
  server: Awaited<ReturnType<typeof startModelPlayback>>,
) {
  expect(JSON.stringify(server.requests)).not.toContain("hooknostic-manual-skill-hidden");
  const offset = server.requests.length;
  const explicit = await runLaunched(
    launch,
    "pi",
    [
      "--provider",
      "hooknostic-playback",
      "--model",
      "hooknostic-playback",
      "-e",
      provider,
      "--approve",
      "--no-session",
      "-p",
      "/skill:manual-probe Report the body.",
    ],
    { extra, timeoutMs: 90_000 },
  );
  expect(explicit.code, explicit.stdout + explicit.stderr).toBe(0);
  const delivered = JSON.stringify(server.requests.slice(offset));
  expect(delivered).toContain("HOOKNOSTIC_MANUAL_BODY Run ./script.mjs.");
  expect(delivered).toContain("References are relative to");
  expect(server.errors).toEqual([]);
}

/**
 * Copilot's launch for a drive of the artifact in `artifactDir`, which is the
 * launch's project: a `harnessCwd` must be that folder or inside it.
 */
function copilotLaunch(artifactDir: string): PlaybackLaunch {
  return laneLaunch(artifactDir, "copilot", { own: { COPILOT_HOME: "copilot-home" } });
}

/**
 * The native prompt-context drive's folders: the artifact in the case's own
 * folder, the launch's project, and the project Copilot runs in below it, so
 * the launch guard (assertPlaybackLaunch) admits the working folder.
 */
function nativePromptContextLayout(dir: string): { artifactDir: string; project: string } {
  return { artifactDir: dir, project: join(dir, "project") };
}

/**
 * GitHub Copilot CLI drives the Agent Plugins package generated by package
 * delivery through `--plugin-dir`. Its BYOK variables point the model traffic at
 * the same loopback server the other harnesses use; no GitHub login is needed
 * and no provider credential is read. `--trust-folder` is still passed because
 * the run may also load repository hooks from the artifact directory.
 */
async function runCopilotPlayback(
  build: Awaited<ReturnType<typeof buildPlaybackArtifact>>,
  scenario: PlaybackScenario,
  options: DriveOptions = {},
): Promise<void> {
  const server = await startModelPlayback("openai-chat", scenario, options.script);
  try {
    // Its own COPILOT_HOME, and the launch's AppData: Copilot keeps a user
    // cache, managed settings, marketplaces and its unpacked runtime under
    // LOCALAPPDATA's copilot/ whatever COPILOT_HOME says.
    const launch = copilotLaunch(build.artifactDir);
    const result = await runLaunched(
      launch,
      "copilot",
      [
        "--trust-folder",
        "--allow-all-tools",
        "--disable-client-telemetry",
        // A run must not download a newer build into the shared update cache,
        // which would move every later `copilot` off the pinned version.
        "--no-auto-update",
        "--plugin-dir",
        build.artifactDir,
        ...(options.mcpServerPath !== undefined
          ? [
              "--additional-mcp-config",
              JSON.stringify({
                mcpServers: { hooknostic_fixture: { type: "stdio", command: "node", args: [options.mcpServerPath] } },
              }),
            ]
          : []),
        ...(options.extraArgs ?? []),
        "-p",
        options.prompt ?? playbackPrompt(scenario),
      ],
      {
        cwd: options.harnessCwd ?? build.artifactDir,
        timeoutMs: 120_000,
        extra: {
          // BYOK: OpenAI-compatible chat completions against the loopback.
          COPILOT_PROVIDER_BASE_URL: `${server.baseUrl}/v1`,
          COPILOT_PROVIDER_TYPE: "openai",
          COPILOT_PROVIDER_WIRE_API: "completions",
          COPILOT_PROVIDER_API_KEY: "hooknostic-playback",
          COPILOT_MODEL: "hooknostic-playback",
          // A known catalog id keeps tool support and token limits on the
          // model-specific path; the wire model is the loopback's own name.
          COPILOT_PROVIDER_MODEL_ID: "gpt-5.4",
          COPILOT_PROVIDER_WIRE_MODEL: "hooknostic-playback",
          COPILOT_PROVIDER_MAX_PROMPT_TOKENS: "128000",
          COPILOT_PROVIDER_MAX_OUTPUT_TOKENS: "8192",
          HOOKNOSTIC_PLAYBACK_TRACE: build.tracePath,
          ...(options.effects ? { HOOKNOSTIC_PLAYBACK_EFFECTS: options.effects.join(",") } : {}),
        },
      },
    );
    expect(
      options.expectedExitCodes ?? [0],
      `copilot exit ${result.code}: ${result.stdout}\n${result.stderr}`,
    ).toContain(result.code);
    options.capture?.({ stdout: result.stdout, stderr: result.stderr, code: result.code });
    expect(server.errors).toEqual([]);
    if (options.requireAgentRequest === false) {
      await options.verify?.({ server, dir: build.artifactDir });
      return;
    }
    expect(
      server.requests.some((request) => request !== null && typeof request === "object" && "tools" in request),
      JSON.stringify(server.requests, null, 2),
    ).toBe(true);
    await options.verify?.({ server, dir: build.artifactDir });
  } finally {
    await server.close();
  }
}

async function runPiPlayback(
  build: Awaited<ReturnType<typeof buildPlaybackArtifact>>,
  scenario: PlaybackScenario,
  options: DriveOptions = {},
): Promise<void> {
  const server = await startModelPlayback("openai-chat", scenario, options.script);
  try {
    await mkdir(join(build.artifactDir, ".git"), { recursive: true });
    // Project delivery writes .pi/extensions/ into the artifact dir, which pi
    // discovers on startup; the provider rides in via -e.
    const providerExtension = await writePiProviderExtension(build.artifactDir, server.baseUrl);
    if (options.mcpServerPath !== undefined) {
      // pi reads a project .pi/mcp.json once the project is trusted, which
      // --approve below grants (.capture/pi-mcp, project-file-trusted).
      await writeFile(
        join(build.artifactDir, ".pi/mcp.json"),
        JSON.stringify({ mcpServers: { hooknostic_fixture: { command: "node", args: [options.mcpServerPath] } } }),
      );
    }
    // Pi's home is the project, as before: Pi walks ancestor folders for
    // skills, and its home stops the walk. Everything else is the launch's.
    const launch = laneLaunch(build.artifactDir, "pi", {
      own: { PI_CODING_AGENT_DIR: "agent" },
      set: { HOME: build.artifactDir, USERPROFILE: build.artifactDir },
      roots: [build.artifactDir],
    });
    let result: Awaited<ReturnType<typeof runProcess>>;
    try {
      result = await runLaunched(
        launch,
        "pi",
        [
          "--provider",
          "hooknostic-playback",
          "--model",
          "hooknostic-playback",
          "-e",
          providerExtension,
          // Project-local extensions load only in trusted projects (captured:
          // .capture/pi package probe refused without it), and the playback
          // scratch dir is brand new, so this run must carry its own trust.
          "--approve",
          "--no-session",
          ...(options.extraArgs ?? []),
          "-p",
          options.prompt ?? playbackPrompt(scenario),
        ],
        {
          cwd: build.artifactDir,
          timeoutMs: 90_000,
          extra: {
            HOOKNOSTIC_PLAYBACK_TRACE: build.tracePath,
            ...(options.effects ? { HOOKNOSTIC_PLAYBACK_EFFECTS: options.effects.join(",") } : {}),
            ...options.piEnv,
          },
        },
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(
        `${message}\nserverErrors: ${JSON.stringify(server.errors)}\nurls: ${JSON.stringify(server.urls)}\nrequests: ${JSON.stringify(server.requests)}`,
      );
    }
    expect(options.expectedExitCodes ?? [0], `pi exit ${result.code}: ${result.stdout}\n${result.stderr}`).toContain(
      result.code,
    );
    options.capture?.({ stdout: result.stdout, stderr: result.stderr, code: result.code });
    // The default is to require a tool-bearing model request; scenarios whose
    // expected effect is that the turn never starts disable it, and there the
    // absence IS the assertion.
    if (options.requireAgentRequest !== false) {
      expect(server.turnCount, `no tool-bearing model request reached the loopback`).toBeGreaterThan(0);
    }
    if (options.verify !== undefined) {
      await options.verify({ server, dir: build.artifactDir });
    }
  } finally {
    await server.close();
  }
}

/** The playback provider config every OpenCode drive needs in the artifact dir. */
async function writeOpenCodeProviderConfig(
  artifactDir: string,
  baseUrl: string,
  options: {
    permission?: Record<string, string>;
    mcp?: Record<string, Record<string, unknown>>;
    mcpServerPath?: string;
    // Package-delivery plugins, named the way a consuming project names them.
    //
    // A relative entry resolves against the declaring config file's own
    // directory -- intended OpenCode behaviour, not a bug
    // (.capture/opencode-plugin-routes). This helper writes the config at the
    // project root, so a relative path here would be project-root relative and
    // would work; the drives pass absolute paths because the package they name
    // deliberately lives outside the project.
    plugin?: readonly string[];
  } = {},
): Promise<void> {
  const mcp = {
    ...(options.mcp ?? {}),
    ...(options.mcpServerPath === undefined
      ? {}
      : {
          hooknostic_fixture: {
            type: "local",
            command: ["node", options.mcpServerPath],
            enabled: true,
          },
        }),
  };
  await writeFile(
    join(artifactDir, "opencode.json"),
    JSON.stringify(
      {
        $schema: "https://opencode.ai/config.json",
        model: "playback/hooknostic-playback",
        enabled_providers: ["playback"],
        ...(options.plugin === undefined ? {} : { plugin: [...options.plugin] }),
        ...(options.permission !== undefined ? { permission: options.permission } : {}),
        ...(Object.keys(mcp).length === 0 ? {} : { mcp }),
        provider: {
          playback: {
            npm: "@ai-sdk/openai-compatible",
            name: "Hooknostic Playback",
            options: { baseURL: `${baseUrl}/v1`, apiKey: "hooknostic-playback" },
            models: {
              "hooknostic-playback": {
                name: "Hooknostic Playback",
                limit: { context: 32_768, output: 4_096 },
              },
            },
          },
        },
      },
      null,
      2,
    ),
    "utf8",
  );
}

/**
 * The opencode-serve driver (ADR-0010): a persistent `opencode serve` instead
 * of `opencode run`. `run` exits at session.idle, before a promptAsync-posted
 * turn can start, so stop prevention is inert there (captured:
 * .capture/opencode-client) — the server lane is the only vehicle where the
 * prevent channel is observable. The session is driven over OpenCode's HTTP
 * API; the plugin posts into the same server from inside the process.
 */
async function runOpenCodeServePlayback(
  build: Awaited<ReturnType<typeof buildPlaybackArtifact>>,
  scenario: PlaybackScenario,
  options: DriveOptions = {},
): Promise<void> {
  // OpenCode's homes are beside the project, which is the test's own folder.
  const launch = laneOpenCodeLaunch(build.artifactDir);
  const server = await startModelPlayback("openai-chat", scenario, options.script);
  // The serve lane must be an independent instance. The parent environment of
  // an opencode-hosted session carries OPENCODE=1 / OPENCODE_PID (the host's
  // own `opencode serve`); anything left set links this child to that daemon
  // instead of starting fresh — and the daemon's credential is enforced on its
  // port, so a reachability-only probe can silently interrogate the wrong
  // server. Strip the linkage with every other host OpenCode variable
  // (withoutOpenCodeHostConfig), pin a known Basic credential for the drive's
  // own server (OPENCODE_SERVER_PASSWORD is otherwise inherited from whatever
  // host launched us), and verify identity via the session API below.
  const port = await freePort();
  const servePassword = "hooknostic-playback-serve";
  const serveSettings: Record<string, string | undefined> = {
    ...playbackQuiet.opencodeV1Env,
    PWD: build.artifactDir,
    // Same env contract as the `opencode run` drive: the generated plugin
    // traces to this file and gates its effects on this list.
    HOOKNOSTIC_PLAYBACK_TRACE: build.tracePath,
    ...(options.effects ? { HOOKNOSTIC_PLAYBACK_EFFECTS: options.effects.join(",") } : {}),
    OPENCODE_SERVER_PASSWORD: servePassword,
    OPENCODE_SERVER_USERNAME: "hooknostic",
  };
  const authHeaders = {
    authorization: `Basic ${Buffer.from(`hooknostic:${servePassword}`).toString("base64")}`,
  };
  // git init + provider config must precede the server: the plugin resolves
  // from the project directory at server start.
  await runLaunched(launch, "git", ["init"], { cwd: build.artifactDir, timeoutMs: 30_000 });
  recordProfileLimit(selected === "opencode-v2" ? "opencode-v2" : "opencode-v1", build.artifactDir);
  // The server's own environment, built and checked as runLaunched does.
  const serveEnv = launchedEnv(launch, build.artifactDir, serveSettings);
  await prepareOpenCodePluginDependency(
    build.artifactDir,
    process.env["HOOKNOSTIC_PLAYBACK_VERSION"] ?? adapter!.harness.referenceVersion,
  );
  await writeOpenCodeProviderConfig(build.artifactDir, server.baseUrl, {
    ...options.opencodeConfig,
    ...(options.mcpServerPath !== undefined ? { mcpServerPath: options.mcpServerPath } : {}),
  });
  const child = spawn("opencode", ["serve", "--port", String(port), "--print-logs"], {
    cwd: build.artifactDir,
    shell: process.platform === "win32",
    // PWD must agree with cwd (validated live on 1.18.25: opencode trusts an
    // inherited PWD and would run the session in a second instance's project,
    // where no plugins exist). The runOpenCodePlayback drive already does this
    // for the same reason.
    env: serveEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let serveStderr = "";
  let serveStdout = "";
  child.stderr?.setEncoding("utf8").on("data", (chunk: string) => (serveStderr += chunk));
  child.stdout?.setEncoding("utf8").on("data", (chunk: string) => (serveStdout += chunk));
  const stopServer = async (): Promise<void> => {
    if (child.pid === undefined) return;
    if (process.platform !== "win32") {
      child.kill();
      return;
    }
    // With shell:true the handle is cmd.exe; kill() would orphan the real
    // server holding the port and scratch dir (same tree-kill the smoke uses).
    await new Promise<void>((resolvePromise) => {
      spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { ...toolOptions(), stdio: "ignore" }).on(
        "close",
        () => resolvePromise(),
      );
    });
  };
  try {
    const serveBase = `http://127.0.0.1:${port}`;
    const base = serveBase;
    // Ready = /app answers 200 to OUR pinned credential. Reachability alone is
    // not enough: if a parent opencode daemon already listens nearby, a 401
    // from it would otherwise be mistaken for our server being slow, and the
    // drive would interrogate the wrong instance (the daemon rejects foreign
    // credentials). A 200 to the pinned credential can only come from the
    // server we just spawned with that exact env.
    let lastStatus: number | string = "unreachable";
    let up = false;
    for (let attempt = 0; attempt < 80; attempt += 1) {
      try {
        const response = await fetch(`${base}/app`, {
          headers: authHeaders,
          signal: AbortSignal.timeout(5_000),
        });
        lastStatus = response.status;
        if (response.ok) {
          up = true;
          break;
        }
      } catch (error) {
        lastStatus = String(error).slice(0, 120);
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    expect(
      up,
      `opencode serve never became ready with the drive's pinned credential (last probe: ${lastStatus})\nstdout: ${serveStdout.slice(0, 1500)}\nstderr: ${serveStderr.slice(-1500)}`,
    ).toBe(true);

    const session = (await (
      await fetch(`${base}/session`, {
        method: "POST",
        headers: { "content-type": "application/json", ...authHeaders },
        body: "{}",
        signal: AbortSignal.timeout(10_000),
      })
    ).json()) as { id: string };
    await expectIsolatedOpenCodeStore(build.artifactDir);
    expectNoAccountState(server);

    // OpenCode's documented async endpoint acknowledges acceptance with 204;
    // completion is observed independently below. This avoids treating the
    // synchronous /message response as a lifecycle signal while the plugin
    // posts back into the same session.
    const promptResponse = await fetch(`${base}/session/${session.id}/prompt_async`, {
      method: "POST",
      headers: { "content-type": "application/json", ...authHeaders },
      body: JSON.stringify({
        model: { providerID: "playback", modelID: "hooknostic-playback" },
        parts: [{ type: "text", text: options.prompt ?? playbackPrompt(scenario) }],
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (promptResponse.status !== 204) {
      const body = await promptResponse.text().catch(() => "");
      throw new Error(
        `OpenCode async prompt returned ${promptResponse.status}${body ? `: ${body.slice(0, 500)}` : ""}`,
      );
    }

    // prompt_async returns before the turn completes. Poll the model side so
    // the drive can observe both the original tool-call turn and its completion
    // (or the extra turn posted by stop prevention).
    const postedTurns = await (async (): Promise<number> => {
      const wanted = options.minTurns ?? 2;
      const deadline = Date.now() + 90_000;
      while (Date.now() < deadline) {
        if (server.turnCount >= wanted) return server.turnCount;
        await new Promise((r) => setTimeout(r, 500));
      }
      return server.turnCount;
    })();
    // Before teardown, not after: see DriveOptions.awaitTraceEvent. A miss is
    // left to the scenario's own assertion, which reports the trace it got.
    if (options.awaitTraceEvent !== undefined) {
      await waitForTraceEvent(build.tracePath, options.awaitTraceEvent);
    }
    options.capture?.({
      stdout: `served turns: ${postedTurns}`,
      stderr: serveStderr,
      code: 0,
    });
    expect(server.errors, `loopback errors: ${JSON.stringify(server.errors)}`).toEqual([]);
    await options.verify?.({
      server,
      dir: build.artifactDir,
      // The session transcript API, authenticated with the drive's pinned
      // credential: GET returns every message (info.role + text parts), the
      // surface where promptAsync-posted notifications land (captured:
      // .capture/opencode-client -- user-role message, no turn of its own).
      serve: {
        sessionId: session.id,
        messages: async () =>
          (await (
            await fetch(`${serveBase}/session/${session.id}/message`, {
              headers: authHeaders,
              signal: AbortSignal.timeout(5_000),
            })
          ).json()) as ServeMessage[],
      },
    });
  } finally {
    await stopServer();
    await server.close();
  }
}

/**
 * The registry-to-drive map (ADR-0010): every scenario id in
 * `packages/testkit/src/scenarios.ts` must be registered here with a drive
 * that actually exercises it. `describeScenarioCoverage` only checks that a
 * capability cell appears in some scenario's `covers`; this map is the other
 * half of the contract — a scenario with no executable drive (or a deleted
 * drive) fails the gate below instead of reporting phantom coverage.
 */
const scenarioDrives = new Map<string, { drive: () => Promise<void>; skip: () => boolean }>();

function scenarioDrive(id: string, drive: () => Promise<void>, skip: () => boolean = () => false): void {
  scenarioDrives.set(id, { drive, skip });
}

/** A declared scheduled-lane limitation takes precedence over a local skip. */
function scenarioSkipReason(scenario: (typeof SCENARIOS)[number], entry: { skip: () => boolean }): string | undefined {
  const declared = adapter === undefined ? undefined : scenario.inconclusiveByHarness?.[adapter.id];
  if (declared !== undefined) return declared;
  return entry.skip() ? "the scenario driver is unavailable in this environment" : undefined;
}

// The v1 lane runs as it would inside an OpenCode host. OpenChamber passes down
// OPENCODE_CONFIG naming its own configuration, whose `skills` list OpenCode
// 1.18.18 rejects ("Configuration is invalid ... skills: Expected object |
// undefined"): every v1 drive that inherited it failed. Each now starts from
// withoutOpenCodeHostConfig, and this host configuration fails any that does not.
// The host's XDG homes are a folder of the lane's too. The OpenCode the lane
// starts, drive or probe, runs in homes of its own, so OpenCode makes nothing in
// these: one that inherited them wrote its sessions or folders into the real
// homes of whoever ran the lane.
// The host's home is one too, holding account skills and instructions that
// carry OPENCODE_ACCOUNT_MARKER where OpenCode looks for them: no drive's model
// request may carry it, and no drive may write into that home (Bun's ~/.bun
// cache among others). npm keeps the cache it had: the offline lanes install
// the plugin dependency from it.
let openCodeHost: string | undefined;
const OPENCODE_ACCOUNT_MARKER = "HKN_OPENCODE_ACCOUNT_MARKER";
const openCodeHostHomes = (host: string) => ({
  XDG_CONFIG_HOME: join(host, "config"),
  XDG_DATA_HOME: join(host, "data"),
  XDG_STATE_HOME: join(host, "state"),
  XDG_CACHE_HOME: join(host, "cache"),
});
const openCodeAccountFiles = [
  [".claude/skills/hkn-account-claude/SKILL.md", "hkn-account-claude"],
  [".agents/skills/hkn-account-agents/SKILL.md", "hkn-account-agents"],
  [".opencode/skills/hkn-account-opencode/SKILL.md", "hkn-account-opencode"],
  [".claude/CLAUDE.md", undefined],
  [".config/opencode/AGENTS.md", undefined],
] as const;
beforeAll(async () => {
  if (selected !== "opencode" && selected !== "opencode-v1") return;
  openCodeHost = await mkdtemp(join(tmpdir(), "hooknostic-opencode-host-"));
  const config = join(openCodeHost, "opencode.managed.json");
  await writeFile(config, JSON.stringify({ skills: [join(openCodeHost, "skills")] }));
  const home = join(openCodeHost, "home");
  for (const [path, skill] of openCodeAccountFiles) {
    await mkdir(dirname(join(home, path)), { recursive: true });
    await writeFile(
      join(home, path),
      skill === undefined
        ? `${OPENCODE_ACCOUNT_MARKER} account instructions.\n`
        : `---\nname: ${skill}\ndescription: ${OPENCODE_ACCOUNT_MARKER} account skill.\n---\n${OPENCODE_ACCOUNT_MARKER}\n`,
    );
  }
  // npm's cache as this environment names it, before the stubs below move the
  // home it derives from (packageToolSettings); no npm process is started.
  vi.stubEnv("npm_config_cache", packageToolSettings("npm").npm_config_cache);
  vi.stubEnv("OPENCODE_CONFIG", config);
  for (const [name, dir] of Object.entries(openCodeHostHomes(openCodeHost))) vi.stubEnv(name, dir);
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  if (process.platform === "win32") {
    vi.stubEnv("HOMEDRIVE", home.slice(0, 2));
    vi.stubEnv("HOMEPATH", home.slice(2));
  }
});
afterAll(async () => {
  vi.unstubAllEnvs();
  if (openCodeHost === undefined) return;
  const made: string[] = [];
  for (const home of Object.values(openCodeHostHomes(openCodeHost))) {
    if ((await readdir(home).catch((): string[] => [])).includes("opencode")) made.push(join(home, "opencode"));
  }
  const home = join(openCodeHost, "home");
  const planted = new Set(openCodeAccountFiles.map(([path]) => normalize(path)));
  const written = (await readdir(home, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => relative(home, join(entry.parentPath, entry.name)))
    .filter((path) => !planted.has(normalize(path)));
  await rm(openCodeHost, { recursive: true, force: true });
  expect(made, "OpenCode folders the lane made in its host's own homes").toEqual([]);
  expect(written, "files the lane's OpenCode wrote into its host's home").toEqual([]);
});

/** Throws if a request `server` received carries the host's account skills or instructions. */
function expectNoAccountState(server: { requests: unknown[] }): void {
  if (openCodeHost === undefined) return;
  expect(JSON.stringify(server.requests), "the host's account skills or instructions reached the model").not.toContain(
    OPENCODE_ACCOUNT_MARKER,
  );
}

afterAll(async () => {
  // Windows: a pty-killed harness releases its CWD asynchronously, so an
  // immediate recursive rm can hit EBUSY while claude.exe is still tearing
  // down. Retry briefly before giving up — a leaked scratch dir must not turn
  // a passing drive into a suite failure. It is reported, though: a folder left
  // behind is named with the error that kept it.
  // An opt-in retention copies and checks every folder first; its failure is
  // raised once the folders are removed, and fails the run.
  let retentionError: unknown;
  if (scratchRetention !== undefined) {
    try {
      scratchRetention.keep(tempDirs);
      console.log(`harness playback: kept ${tempDirs.length} scratch folder(s) in ${scratchRetention.destination}`);
    } catch (error) {
      retentionError = error;
    }
  }
  const left = await removeScratchDirs(tempDirs);
  if (left.length > 0) {
    console.warn(
      `harness playback: ${left.length} scratch folder(s) could not be removed:\n` +
        left.map(({ dir, error }) => `  ${dir}: ${String(error)}`).join("\n"),
    );
  }
  // The explicit budget is what makes the paragraph above true. Vitest's
  // default hook timeout is 10s, and this hook can legitimately need more: the
  // OpenCode drives leave a scratch directory per cell, each holding two full
  // `@opencode-ai/plugin` installs, and a recursive delete of that many small
  // files on Windows is slow before the retry sleeps are counted. Exceeding the
  // default reported `Failed Suites 1` with every test passing — precisely the
  // "a leaked scratch dir must not fail a passing drive" outcome this hook
  // exists to prevent, arrived at through the cleanup rather than the leak.
  if (retentionError !== undefined) throw retentionError;
}, 120_000);

/**
 * The earliest build the native onFailure switch was observed honoured on,
 * read from the profile's own live-probe records (.capture/hook-on-failure).
 * Below it the key is ignored, so a native failure fails open there.
 */
function onFailureBaseline(target: NonNullable<typeof adapter>): string {
  const versions = target
    .supportedHarnessVersions()
    .flatMap(
      (range) => target.capabilities({ id: target.id, version: range, delivery: "project", output: "." }).profilesUsed,
    )
    .flatMap((profile) => profile.source.validatedOn)
    .filter((record) => record.artifact === ".capture/hook-on-failure" && record.method === "live-probe")
    .map((record) => record.version)
    .sort(semver.compare);
  if (versions.length === 0) throw new Error(`${target.id}: missing native onFailure evidence`);
  return versions[0]!;
}

/** The generated hooks manifest of a playback build, by harness. */
function nativeHooksPath(dir: string): string {
  return join(dir, adapter!.id === "claude" ? "hooks/hooks.json" : ".codex/hooks.json");
}

type NativeHandler = { command: string; args?: string[]; onFailure?: string };

async function nativeHandler(dir: string, nativeEvent: string): Promise<NativeHandler> {
  const manifest = JSON.parse(await readFile(nativeHooksPath(dir), "utf8")) as {
    hooks: Record<string, { hooks: NativeHandler[] }[]>;
  };
  return manifest.hooks[nativeEvent]![0]!.hooks[0]!;
}

/**
 * Point one native event's entry at a runtime that does not exist, so its
 * process exits 1 before any Hooknostic code runs: a hook failure only the
 * harness can see. Every other event keeps the working runtime.
 */
async function breakNativeHandler(dir: string, nativeEvent: string): Promise<NativeHandler> {
  const path = nativeHooksPath(dir);
  const manifest = JSON.parse(await readFile(path, "utf8")) as { hooks: Record<string, { hooks: NativeHandler[] }[]> };
  const handler = manifest.hooks[nativeEvent]![0]!.hooks[0]!;
  const broken = (text: string) => text.replace("hooknostic.mjs", "hooknostic-missing.mjs");
  if (handler.args !== undefined) handler.args = handler.args.map(broken);
  else handler.command = broken(handler.command);
  expect(JSON.stringify(handler)).toContain("hooknostic-missing.mjs");
  await writeFile(path, JSON.stringify(manifest, null, 2), "utf8");
  return handler;
}

/** The adapter's resolved level for a cell at its own referenceVersion. */
function cellLevel(id: string): string | undefined {
  if (adapter === undefined) return undefined;
  const resolution = adapter.capabilities({
    id: adapter!.id,
    version: adapter!.harness.referenceVersion,
    delivery: "project",
    output: ".",
  });
  return resolution.matrix?.[id as keyof NonNullable<typeof resolution.matrix>]?.level;
}

// Extracts every string appearing as message content in the recorded model
// requests, across the three wire protocols. A context injection is proven
// when its marker text the hook emitted reaches the model side.
function requestContents(requests: readonly unknown[]): string[] {
  const contents: string[] = [];
  const walk = (value: unknown): void => {
    if (typeof value === "string") {
      contents.push(value);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) walk(item);
      return;
    }
    if (value !== null && typeof value === "object") {
      for (const item of Object.values(value as Record<string, unknown>)) walk(item);
    }
  };
  for (const request of requests) walk(request);
  return contents;
}

// Text of every message with the requested role in one recorded request, for the
// OpenAI-compatible playback path (`messages: [{ role, content }]`, content a
// string or an array of text parts).
function messageTextsForRole(request: unknown, role: "system" | "user"): string[] {
  const messages = (request as { messages?: unknown }).messages;
  if (!Array.isArray(messages)) return [];
  return messages
    .filter((m): m is { role: string; content: unknown } => (m as { role?: unknown })?.role === role)
    .map((m) =>
      typeof m.content === "string"
        ? m.content
        : Array.isArray(m.content)
          ? m.content
              .map((part) =>
                typeof (part as { text?: unknown }).text === "string" ? (part as { text: string }).text : "",
              )
              .join("")
          : "",
    );
}

// Indices of recorded requests whose SYSTEM MESSAGES do not carry `marker`.
//
// Deliberately NOT a recursive string walk over the request. The channel this
// asserts has an inert twin: writing the same text through chat.params puts it
// in the request body as a top-level `systemPrompt` field, where no
// OpenAI-compatible API reads it (.capture/opencode-context-channel). A walk
// over every string would accept that regression, which is precisely the
// failure the cell exists to exclude. It also keeps the per-request boundary,
// which a flat requestContents() over the whole recording loses.
function requestsWithoutMarker(
  requests: readonly unknown[],
  marker: string,
  role: "system" | "user" = "system",
): number[] {
  return requests.flatMap((request, index) =>
    messageTextsForRole(request, role).some((t) => t.includes(marker)) ? [] : [index],
  );
}

// --- pty-approval lane ----------------------------------------------------
// Cells the reference build exercises only interactively (Claude
// permission.request.*, tool.before requestApproval) need a real
// pseudo-terminal: its headless `-p` sessions decide without prompting (from
// 2.1.268 `-p` fires PermissionRequest too; .capture/claude-hook-surface).
// The drive starts the interactive TUI under node-pty in
// the prompting permission mode, walks the first-run dialogs, sends a prompt
// whose scripted tool call trips the approval prompt, and lets the hook answer
// it — proven by the trace.
let ptyModule: { spawn: (...args: readonly unknown[]) => IPty } | undefined;
const nodePty = (): { spawn: (...args: readonly unknown[]) => IPty } =>
  createRequire(import.meta.url)("node-pty") as { spawn: (...args: readonly unknown[]) => IPty };
function ptyApprovable(): boolean {
  if (process.platform !== "win32" && process.platform !== "linux") return false;
  try {
    // node-pty ships platform binaries via a build script; a dynamic probe
    // keeps environments without the build working for the other scenarios.
    ptyModule = nodePty();
    return true;
  } catch {
    return false;
  }
}

/**
 * The Claude binary for the pty drives. Never hard-code an author's install
 * path: an explicit override wins, then PATH resolution, then a clear error.
 */
function claudeBinaryPath(): string {
  const override = process.env["HOOKNOSTIC_CLAUDE_BIN"];
  if (override !== undefined && override !== "") return override;
  const probe = process.platform === "win32" ? "where claude" : "which claude";
  try {
    const resolved = execSync(probe, { ...toolOptions(), encoding: "utf8" })
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => (process.platform === "win32" ? /\.(?:exe|cmd|bat)$/i.test(line) : line !== ""));
    if (resolved !== undefined) return resolved;
  } catch {
    // fall through to the error below
  }
  throw new Error("claude binary not found: set HOOKNOSTIC_CLAUDE_BIN or add claude to PATH");
}

// The pty drives need the prompting permission mode, and they no longer get it
// by default: 2.1.283 starts interactive sessions in auto mode, which settles
// the scripted Bash call without a prompt, so PermissionRequest never fires.
// `--permission-mode manual` selects the prompting mode on 2.1.238 and 2.1.283
// alike (hook payloads carry permission_mode "default" and PermissionRequest
// fires). See .capture/claude-permission-mode.
const CLAUDE_PTY_PERMISSION_ARGS = ["--permission-mode", "manual"] as const;

function spawnClaudePty(args: string[], options: Parameters<typeof ptySpawn>[2]): IPty {
  const binary = claudeBinaryPath();
  const argv = [...CLAUDE_PTY_PERMISSION_ARGS, ...args];
  // A Windows npm shim is a batch file, which ConPTY cannot execute directly.
  // Let cmd interpret the shim; native executables still run directly.
  return process.platform === "win32" && /\.(?:cmd|bat)$/i.test(binary)
    ? ptyModule!.spawn(process.env["ComSpec"] ?? "cmd.exe", ["/d", "/c", binary, ...argv], options)
    : ptyModule!.spawn(binary, argv, options);
}

describe("harness process environment", () => {
  // Scratch directories the builders under test create; the account home the
  // drive must replace comes from this process's HOME and USERPROFILE.
  // Made when the first of these tests starts, not when the file is collected:
  // a run that filters them all out (-t) runs no afterAll here, and the folder
  // would stay.
  let scratch!: string;
  const home = (name: string) => join(scratch, name);
  beforeAll(() => {
    scratch = mkdtempSync(join(tmpdir(), "hooknostic-env-test-"));
  });

  afterAll(() => {
    vi.unstubAllEnvs();
    if (scratch !== undefined) rmSync(scratch, { recursive: true, force: true });
  });

  // Codex's skill-list forms, as captured: an absolute path on 0.148.0, and a
  // root id resolved through the request's roots table on 0.177.4
  // (.capture/codex-skill-descriptions).
  describe("Codex's skill listing (codexListsSkill)", () => {
    const project = "/tmp/hooknostic-local-playback-x/.agents/skills";
    const table = (...rows: [string, string][]) => [
      "### Skill roots",
      ...rows.map(([id, folder]) => `- \`${id}\` = \`${folder}\``),
      "### Available skills",
    ];
    const listing = (...lines: string[]) => ["<skills_instructions>", ...lines, "</skills_instructions>"].join("\n");
    const lists = (text: string, roots = [project], platform: NodeJS.Platform = "linux") =>
      codexListsSkill(text, "local-sample", roots, platform);

    it("accepts the skill's own path, absolute or through a root that maps to the project", () => {
      expect(lists(listing(`- local-sample: local-skill-marker (file: ${project}/local-sample/SKILL.md)`))).toBe(true);
      expect(
        lists(
          listing(
            ...table(["r0", "/tmp/x.homes/codex/codex-home/skills/.system"], ["r1", project]),
            "- local-sample: (file: r1/local-sample/SKILL.md)",
          ),
        ),
      ).toBe(true);
    });

    it("accepts either separator, and Windows paths without regard to case", () => {
      const windows = "C:\\Users\\user\\AppData\\Local\\Temp\\p\\.agents\\skills";
      expect(lists(listing(`- local-sample: (file: ${windows}\\local-sample\\SKILL.md)`), [windows], "win32")).toBe(
        true,
      );
      expect(
        lists(
          listing(`- local-sample: d (file: c:/users/USER/AppData/Local/Temp/p/.agents/skills/local-sample/SKILL.md)`),
          [windows],
          "win32",
        ),
      ).toBe(true);
      expect(
        lists(
          listing(...table(["r1", windows]), "- local-sample: (file: r1\\local-sample\\SKILL.md)"),
          [windows],
          "win32",
        ),
      ).toBe(true);
      // Case counts off Windows.
      expect(lists(listing(`- local-sample: (file: ${project.toUpperCase()}/local-sample/SKILL.md)`))).toBe(false);
    });

    it("keeps a `)` in a parent folder, and reads the path after the last `(file: `", () => {
      const parent = "/tmp/a)b (c)/.agents/skills";
      expect(lists(listing(`- local-sample: (file: ${parent}/local-sample/SKILL.md)`), [parent])).toBe(true);
      expect(lists(listing(`- local-sample: see (file: elsewhere) (file: ${project}/local-sample/SKILL.md)`))).toBe(
        true,
      );
      expect(
        codexSkillListingPaths(listing(`- local-sample: (file: ${parent}/local-sample/SKILL.md)`), "local-sample"),
      ).toEqual([`${parent}/local-sample/SKILL.md`]);
    });

    it("rejects another skill directory, whether its name contains the skill's or not", () => {
      expect(lists(listing(`- local-sample: (file: ${project}/not-local-sample/SKILL.md)`))).toBe(false);
      expect(lists(listing(`- local-sample: (file: ${project}/local-sample-2/SKILL.md)`))).toBe(false);
      expect(lists(listing(...table(["r1", project]), "- local-sample: (file: r1/not-local-sample/SKILL.md)"))).toBe(
        false,
      );
      expect(lists(listing(`- local-sample: (file: /elsewhere/.agents/skills/local-sample/SKILL.md)`))).toBe(false);
    });

    it("rejects a root id that maps elsewhere, or that the request does not declare", () => {
      // The request names the project's root too, but the entry uses another.
      expect(
        lists(
          listing(
            ...table(["r0", "/tmp/x.homes/codex/codex-home/skills/.system"], ["r1", project]),
            "- local-sample: (file: r0/local-sample/SKILL.md)",
          ),
        ),
      ).toBe(false);
      expect(lists(listing(`- \`r2\` = \`${project}\``, "- local-sample: (file: r1/local-sample/SKILL.md)"))).toBe(
        false,
      );
    });

    it("reads root rows only inside the `### Skill roots` section", () => {
      const entry = "- local-sample: (file: r1/local-sample/SKILL.md)";
      const row = `- \`r1\` = \`${project}\``;
      // A matching row with no roots section at all.
      expect(lists(listing(row, entry))).toBe(false);
      // A matching row under another heading.
      expect(lists(listing("### Notes", row, entry))).toBe(false);
      // A matching row after the section has ended at the next heading.
      expect(lists(listing(...table(["r0", "/tmp/x.homes/codex/codex-home/skills/.system"]), row, entry))).toBe(false);
      // The same row inside the section, for contrast; an absolute entry needs no table.
      expect(lists(listing(...table(["r1", project]), entry))).toBe(true);
      expect(lists(listing(`- local-sample: (file: ${project}/local-sample/SKILL.md)`))).toBe(true);
    });

    it("rejects an entry for another skill name", () => {
      expect(lists(listing(`- other-sample: (file: ${project}/local-sample/SKILL.md)`))).toBe(false);
      expect(lists(listing(`- local-sample-2: (file: ${project}/local-sample/SKILL.md)`))).toBe(false);
    });
  });

  describe("the account's Codex skills", () => {
    // Forced to "win32" so they run everywhere: only there does Codex read the
    // profile's ~/.agents/skills whatever HOME says.
    const platform = "win32" as const;
    const skill = async (dir: string, name: string) => {
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${name}.\n---\n`);
    };
    const rulesIn = async (codexHome: string) => {
      const config = await readFile(join(codexHome, "config.toml"), "utf8");
      return [...config.matchAll(/\[\[skills\.config\]\]\npath = ("(?:[^"\\]|\\.)*")\nenabled = false/g)].map(
        (match) => JSON.parse(match[1]!) as string,
      );
    };

    it("writes a rule disabling each skill Codex would list into the drive's CODEX_HOME", async () => {
      const root = home("listed");
      const skills = join(root, "profile", ".agents", "skills");
      const project = join(root, "project");
      await mkdir(project, { recursive: true });
      await skill(join(skills, "one"), "one");
      await skill(join(skills, "group", "two"), "two");
      await writeFile(join(skills, "one", "notes.md"), "not a skill");
      // Skipped as Codex skips it: a hidden directory.
      await skill(join(skills, ".hidden", "three"), "three");
      // Followed as Codex follows it, and named by its canonical path.
      await skill(join(root, "elsewhere", "linked"), "linked");
      symlinkSync(join(root, "elsewhere", "linked"), join(skills, "linked"), "junction");
      const codexHome = join(root, "codex-home");
      await mkdir(codexHome, { recursive: true });
      await writeFile(join(codexHome, "config.toml"), '[windows]\nsandbox = "unelevated"\n');

      const written = writeCodexAccountSkillRules({
        codexHome,
        projectDir: project,
        profile: join(root, "profile"),
        platform,
      });
      const expected = [
        join(skills, "one", "SKILL.md"),
        join(skills, "group", "two", "SKILL.md"),
        join(root, "elsewhere", "linked", "SKILL.md"),
      ]
        .map((path) => realpathSync.native(path))
        .sort();
      expect(written).toEqual(expected);
      expect((await rulesIn(codexHome)).sort()).toEqual(expected);
      // The caller's own settings stay, and a second write replaces the first.
      writeCodexAccountSkillRules({ codexHome, projectDir: project, profile: join(root, "profile"), platform });
      const config = await readFile(join(codexHome, "config.toml"), "utf8");
      expect(config.startsWith('[windows]\nsandbox = "unelevated"\n')).toBe(true);
      expect((await rulesIn(codexHome)).sort()).toEqual(expected);
      // None off Windows, where the scratch home moves the root.
      const elsewhere = join(root, "codex-home-linux");
      expect(
        writeCodexAccountSkillRules({
          codexHome: elsewhere,
          projectDir: project,
          profile: join(root, "profile"),
          platform: "linux",
        }),
      ).toEqual([]);
      await expect(access(join(elsewhere, "config.toml"))).rejects.toMatchObject({ code: "ENOENT" });
    });

    it("reads skill directories down to Codex's depth limit, and no further", async () => {
      const root = home("depth");
      const skills = join(root, "profile", ".agents", "skills");
      const project = join(root, "project");
      await mkdir(project, { recursive: true });
      // Codex reads every directory down to depth six below the root: a
      // SKILL.md in the sixth level is listed, one in the seventh is not.
      await skill(join(skills, "1", "2", "3", "4", "5", "six"), "six");
      await skill(join(skills, "1", "2", "3", "4", "5", "6", "seven"), "seven");
      expect(
        writeCodexAccountSkillRules({
          codexHome: join(root, "codex-home"),
          projectDir: project,
          profile: join(root, "profile"),
          platform,
        }),
      ).toEqual([realpathSync.native(join(skills, "1", "2", "3", "4", "5", "six", "SKILL.md"))]);
    });

    it("scans a linked directory from its shallowest alias, as Codex's breadth-first walk does", async () => {
      const root = home("aliases");
      const skills = join(root, "profile", ".agents", "skills");
      const project = join(root, "project");
      await mkdir(project, { recursive: true });
      // Two targets, each linked from deep in the tree, at depth five and at
      // depth six, and from the top. A walk that reaches a target first through
      // its deep alias cannot read its nested skill there, and must not then
      // skip the shallow alias, from which Codex reads it.
      const expected: string[] = [];
      for (const depth of [5, 6]) {
        const target = join(root, `target-${depth}`);
        await skill(target, `target-${depth}`);
        await skill(join(target, "nested"), `nested-${depth}`);
        const parent = join(skills, ...["a", "b", "c", "d", "e"].slice(0, depth - 1));
        await mkdir(parent, { recursive: true });
        symlinkSync(target, join(parent, `deep-${depth}`), "junction");
        symlinkSync(target, join(skills, `z-${depth}`), "junction");
        expected.push(
          realpathSync.native(join(target, "SKILL.md")),
          realpathSync.native(join(target, "nested", "SKILL.md")),
        );
      }
      expect(
        writeCodexAccountSkillRules({
          codexHome: join(root, "codex-home"),
          projectDir: project,
          profile: join(root, "profile"),
          platform,
        }),
      ).toEqual(expected.sort());
    });

    it("stops a drive when an account skill and a project skill resolve to the same document anywhere", async () => {
      const root = home("shared-document");
      const project = join(root, "project");
      const account = join(root, "profile", ".agents", "skills");
      await mkdir(account, { recursive: true });
      // An account junction and a project junction to one SKILL.md outside the
      // project: a rule for the account's would disable the project's.
      await skill(join(root, "outside", "shared"), "shared");
      await mkdir(join(project, ".agents", "skills"), { recursive: true });
      symlinkSync(join(root, "outside", "shared"), join(project, ".agents", "skills", "shared"), "junction");
      symlinkSync(join(root, "outside", "shared"), join(account, "shared-link"), "junction");
      expect(() =>
        writeCodexAccountSkillRules({
          codexHome: join(root, "home-a"),
          projectDir: project,
          profile: join(root, "profile"),
          platform,
        }),
      ).toThrow(/resolve to the same SKILL\.md/);

      // A repository skill root between the project root and the working
      // directory counts too, as Codex lists one from each of them.
      const other = join(root, "other");
      const otherAccount = join(other, "profile", ".agents", "skills");
      const otherProject = join(other, "project");
      await skill(join(other, "outside", "nested"), "nested");
      await mkdir(join(otherProject, "sub", ".agents", "skills"), { recursive: true });
      await mkdir(otherAccount, { recursive: true });
      symlinkSync(
        join(other, "outside", "nested"),
        join(otherProject, "sub", ".agents", "skills", "nested"),
        "junction",
      );
      symlinkSync(join(other, "outside", "nested"), join(otherAccount, "nested-link"), "junction");
      expect(() =>
        writeCodexAccountSkillRules({
          codexHome: join(other, "home-a"),
          projectDir: otherProject,
          cwd: join(otherProject, "sub"),
          profile: join(other, "profile"),
          platform,
        }),
      ).toThrow(/resolve to the same SKILL\.md/);
      // From the project root alone that skill is not listed, so its rule disables nothing there.
      expect(
        writeCodexAccountSkillRules({
          codexHome: join(other, "home-b"),
          projectDir: otherProject,
          profile: join(other, "profile"),
          platform,
        }),
      ).toEqual([realpathSync.native(join(other, "outside", "nested", "SKILL.md"))]);

      // A directory whose name merely starts with ".." is inside the project,
      // and Codex lists its skill root like any other.
      const dotted = join(root, "dotted");
      const dottedAccount = join(dotted, "profile", ".agents", "skills");
      const dottedProject = join(dotted, "project");
      await skill(join(dotted, "outside", "fixture"), "fixture");
      await mkdir(join(dottedProject, "..fixtures", "session"), { recursive: true });
      await mkdir(join(dottedProject, "..fixtures", ".agents", "skills"), { recursive: true });
      await mkdir(dottedAccount, { recursive: true });
      symlinkSync(
        join(dotted, "outside", "fixture"),
        join(dottedProject, "..fixtures", ".agents", "skills", "fixture"),
        "junction",
      );
      symlinkSync(join(dotted, "outside", "fixture"), join(dottedAccount, "fixture-link"), "junction");
      expect(() =>
        writeCodexAccountSkillRules({
          codexHome: join(dotted, "home-a"),
          projectDir: dottedProject,
          cwd: join(dottedProject, "..fixtures", "session"),
          profile: join(dotted, "profile"),
          platform,
        }),
      ).toThrow(/resolve to the same SKILL\.md/);
    });

    it("treats only a missing skill root as empty", async () => {
      const root = home("errors");
      const project = join(root, "project");
      await mkdir(project, { recursive: true });
      expect(
        writeCodexAccountSkillRules({
          codexHome: join(root, "home-a"),
          projectDir: project,
          profile: join(root, "none"),
          platform,
        }),
      ).toEqual([]);
      // A root that cannot be listed, here a file where the directory belongs,
      // stops the drive rather than letting it run with the skills enabled.
      await mkdir(join(root, "broken", ".agents"), { recursive: true });
      await writeFile(join(root, "broken", ".agents", "skills"), "not a directory");
      expect(() =>
        writeCodexAccountSkillRules({
          codexHome: join(root, "home-b"),
          projectDir: project,
          profile: join(root, "broken"),
          platform,
        }),
      ).toThrow(/Cannot list the Codex skills under/);
    });

    it("stops a drive whose account skill is a project skill, and leaves a same-named one alone", async () => {
      const root = home("ambiguous");
      const project = join(root, "project");
      await skill(join(project, ".agents", "skills", "shared"), "shared");
      // An account junction to the project's own skill: a rule for it would
      // disable the project skill too.
      const linked = join(root, "linked", ".agents", "skills");
      await mkdir(linked, { recursive: true });
      symlinkSync(join(project, ".agents", "skills", "shared"), join(linked, "shared"), "junction");
      expect(() =>
        writeCodexAccountSkillRules({
          codexHome: join(root, "home-a"),
          projectDir: project,
          profile: join(root, "linked"),
          platform,
        }),
      ).toThrow(/resolve to the same SKILL\.md/);
      // A distinct account skill of the same name is disabled by its own path.
      const distinct = join(root, "distinct", ".agents", "skills");
      await skill(join(distinct, "shared"), "shared");
      const codexHome = join(root, "home-b");
      expect(
        writeCodexAccountSkillRules({ codexHome, projectDir: project, profile: join(root, "distinct"), platform }),
      ).toEqual([realpathSync.native(join(distinct, "shared", "SKILL.md"))]);
      expect(await rulesIn(codexHome)).toEqual([realpathSync.native(join(distinct, "shared", "SKILL.md"))]);
    });
  });

  it("refuses a harness environment whose home or state location leaves the scratch folder", () => {
    const scratch = home("assert-scratch");
    const inside = (name: string) => join(scratch, name);
    const windows = {
      HOME: inside("home"),
      USERPROFILE: inside("home"),
      HOMEDRIVE: inside("home").slice(0, 2),
      HOMEPATH: inside("home").slice(2),
      APPDATA: inside("roaming"),
      LOCALAPPDATA: inside("local"),
      COPILOT_HOME: inside("copilot"),
    };
    const win32 = { platform: "win32" as const, required: ["COPILOT_HOME"] };
    expect(() => assertScratchEnv(windows, scratch, win32)).not.toThrow();
    // An account location in any spelling a Windows child reads.
    expect(() =>
      assertScratchEnv(
        { ...windows, LocalAppData: undefined, Xdg_Config_Home: "C:\\account\\.config" },
        scratch,
        win32,
      ),
    ).toThrow(/Xdg_Config_Home=C:\\account/);
    expect(() => assertScratchEnv({ ...windows, CODEX_HOME: home("elsewhere") }, scratch, win32)).toThrow(
      /CODEX_HOME=/,
    );
    // A sibling whose name merely starts like the scratch folder is outside it.
    expect(() => assertScratchEnv({ ...windows, APPDATA: `${scratch}-account` }, scratch, win32)).toThrow(/APPDATA=/);
    // An unset home falls back to the account's.
    const { APPDATA: _appData, ...withoutAppData } = windows;
    expect(() => assertScratchEnv(withoutAppData, scratch, win32)).toThrow(/APPDATA is not set/);
    expect(() => assertScratchEnv({ ...windows, COPILOT_HOME: undefined }, scratch, win32)).toThrow(
      /COPILOT_HOME is not set/,
    );
    expect(() => assertScratchEnv({ ...windows, HOMEPATH: "\\Users\\account" }, scratch, win32)).toThrow(
      /HOMEDRIVE\+HOMEPATH/,
    );
    // Elsewhere only the exact name is the variable, and application data is not required.
    const posix = { HOME: inside("home"), USERPROFILE: inside("home"), Xdg_Config_Home: "/account/.config" };
    expect(() => assertScratchEnv(posix, scratch, { platform: "linux" })).not.toThrow();
    expect(() =>
      assertScratchEnv({ ...posix, XDG_CONFIG_HOME: "/account/.config" }, scratch, { platform: "linux" }),
    ).toThrow(/XDG_CONFIG_HOME=\/account/);
  });

  describe("scratch locations on disk", () => {
    // A real link inside the scratch folder that leads outside it: a junction on
    // Windows, a directory symlink elsewhere.
    const link = (target: string, path: string) =>
      symlinkSync(target, path, process.platform === "win32" ? "junction" : "dir");
    const layout = () => {
      const scratch = mkdtempSync(join(home("disk"), "scratch-folder-with-a-long-name-"));
      const outside = mkdtempSync(join(home("disk"), "outside-"));
      link(outside, join(scratch, "escape"));
      return { scratch, outside };
    };
    const located = (dir: string) => ({
      HOME: join(dir, "home"),
      USERPROFILE: join(dir, "home"),
      ...(process.platform === "win32" ? { APPDATA: join(dir, "roaming"), LOCALAPPDATA: join(dir, "local") } : {}),
    });
    beforeAll(() => mkdirSync(home("disk"), { recursive: true }));

    it("refuses a location reached through a link inside the scratch folder that leads outside it", () => {
      const { scratch } = layout();
      expect(() => assertScratchEnv(located(scratch), scratch)).not.toThrow();
      expect(() => assertScratchEnv({ ...located(scratch), HOME: join(scratch, "escape", "home") }, scratch)).toThrow(
        /HOME=/,
      );
      // A location that does not exist yet is judged by its nearest existing folder.
      expect(() =>
        assertScratchEnv({ ...located(scratch), COPILOT_HOME: join(scratch, "escape", "not", "yet") }, scratch),
      ).toThrow(/COPILOT_HOME=/);
    });

    it("accepts the scratch folder named through a link, and a location named through one", () => {
      const { scratch } = layout();
      const alias = join(home("disk"), `alias-${basename(scratch)}`);
      link(scratch, alias);
      expect(() => assertScratchEnv(located(scratch), alias)).not.toThrow();
      expect(() => assertScratchEnv(located(alias), scratch)).not.toThrow();
    });

    it("refuses a location that climbs with ..", () => {
      const { scratch } = layout();
      expect(() => assertScratchEnv({ ...located(scratch), HOME: join(scratch, "a") + "/../home" }, scratch)).toThrow(
        /\.\./,
      );
    });

    it.runIf(process.platform === "win32")("accepts the scratch folder's 8.3 short name, in any case", (context) => {
      const { scratch } = layout();
      // cmd's own expansion; passed verbatim, since Node would quote the quotes.
      const short = spawnSync("cmd.exe", ["/d", "/c", `for %I in ("${scratch}") do @echo %~sI`], {
        encoding: "utf8",
        windowsVerbatimArguments: true,
      }).stdout.trim();
      expect(existsSync(short), `cmd reported ${short}`).toBe(true);
      // Volumes with short names turned off have none to test.
      if (short === "" || short.toLowerCase() === scratch.toLowerCase()) context.skip();
      expect(() => assertScratchEnv(located(short), scratch)).not.toThrow();
      expect(() => assertScratchEnv(located(scratch), short.toUpperCase())).not.toThrow();
    });

    it("checks a builder's locations before it creates any of them", () => {
      const { scratch, outside } = layout();
      expect(() =>
        copilotAccountEnv({
          scratch,
          home: join(scratch, "copilot-home"),
          accountHome: join(scratch, "escape", "account"),
        }),
      ).toThrow(/Refusing to start a harness outside its scratch folder/);
      expect(existsSync(join(outside, "account"))).toBe(false);
    });
  });

  describe("what a Copilot child inherits", () => {
    const account = () => {
      const dir = mkdtempSync(join(home("inherit"), "account-"));
      mkdirSync(join(dir, ".config", "git"), { recursive: true });
      writeFileSync(join(dir, ".gitconfig"), "[user]\n\tname = leaked-global\n");
      writeFileSync(join(dir, ".config", "git", "config"), "[user]\n\tname = leaked-xdg\n");
      return dir;
    };
    beforeAll(() => mkdirSync(home("inherit"), { recursive: true }));
    const build = (base: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform) => {
      const scratch = mkdtempSync(join(home("inherit"), "scratch-"));
      return {
        scratch,
        env: copilotAccountEnv({
          scratch,
          home: join(scratch, "copilot-home"),
          accountHome: join(scratch, "account-home"),
          base,
          platform,
        }),
      };
    };

    // Under each platform's name rules, whichever host runs it: the POSIX rule
    // runs on Windows too, and the Windows rule on Linux and macOS.
    it.for(["win32", "linux"] as const)(
      "keeps no Git, Node, proxy or cloud-credential selector, and redirects XDG into scratch, under %s name rules",
      (platform) => {
        const dir = account();
        const inherited = {
          PATH: process.env["PATH"],
          SystemRoot: process.env["SystemRoot"],
          GIT_DIR: join(dir, ".git"),
          Git_Config_Parameters: "'core.fsmonitor=evil'",
          GIT_CONFIG_GLOBAL: join(dir, ".gitconfig"),
          GIT_EXEC_PATH: dir,
          NODE_OPTIONS: "--require evil.cjs",
          Node_Extra_Ca_Certs: join(dir, "ca.pem"),
          NODE_PATH: dir,
          http_proxy: "http://proxy.invalid",
          HTTPS_PROXY: "http://proxy.invalid",
          https_proxy: "http://proxy.invalid",
          ALL_PROXY: "socks5://proxy.invalid",
          no_proxy: "*",
          FTP_PROXY: "http://proxy.invalid",
          AWS_PROFILE: "account",
          AWS_DEFAULT_PROFILE: "account",
          Aws_Config_File: join(dir, "aws-config"),
          AWS_SHARED_CREDENTIALS_FILE: join(dir, "aws-credentials"),
          AWS_ROLE_ARN: "arn:aws:iam::1:role/account",
          AWS_WEB_IDENTITY_TOKEN_FILE: join(dir, "token"),
          AWS_CONTAINER_CREDENTIALS_FULL_URI: "http://169.254.170.2/creds",
          AWS_EC2_METADATA_SERVICE_ENDPOINT: "http://169.254.169.254",
          GOOGLE_APPLICATION_CREDENTIALS: join(dir, "gcloud.json"),
          CLOUDSDK_CONFIG: join(dir, "gcloud"),
          GOOGLE_CLOUD_PROJECT: "account",
          AZURE_CONFIG_DIR: join(dir, "azure"),
          GH_HOST: "github.invalid",
          GH_CONFIG_DIR: join(dir, "gh"),
          XDG_CONFIG_HOME: join(dir, ".config"),
          XDG_DATA_HOME: join(dir, ".local", "share"),
        };
        const { scratch, env } = build(inherited, platform);
        const removed = Object.keys(inherited).filter((name) => !["PATH", "SystemRoot"].includes(name));
        const spellings = (name: string) => Object.keys(env).filter((key) => key.toUpperCase() === name.toUpperCase());
        const own = new Set(["GIT_CONFIG_GLOBAL", "XDG_CONFIG_HOME", "XDG_DATA_HOME"]);
        for (const name of removed) {
          // Gone in every spelling (proxies in both cases on every platform), or replaced by the builder's own.
          if (own.has(name)) expect(env[name], name).not.toBe(inherited[name as keyof typeof inherited]);
          else expect(spellings(name), name).toEqual([]);
        }
        expect(env["GIT_CONFIG_NOSYSTEM"]).toBe("1");
        for (const name of [
          "GIT_CONFIG_GLOBAL",
          "XDG_CONFIG_HOME",
          "XDG_DATA_HOME",
          "XDG_CACHE_HOME",
          "XDG_STATE_HOME",
        ]) {
          expect(canonicalLocation(env[name]!).startsWith(canonicalLocation(scratch)), `${name}=${env[name]}`).toBe(
            true,
          );
        }
        // The exact key, held empty, so Node's spawn does not copy a parent's in.
        expect(Object.hasOwn(env, "NODE_V8_COVERAGE")).toBe(true);
        expect(env["NODE_V8_COVERAGE"]).toBe("");
      },
    );

    // The surface probe's own case (scripts/copilot-surface-probe-environment.test.mjs),
    // whose child runs under this host's rules only: an account location in a
    // mixed-case spelling, under each platform's rules.
    it.for(["win32", "linux"] as const)(
      "names nothing in the account's home, in any spelling of an account location, under %s name rules",
      (platform) => {
        const dir = account();
        const { env } = build(
          {
            PATH: process.env["PATH"],
            HOME: dir,
            UserProfile: dir,
            AppData: join(dir, "AppData", "Roaming"),
            LocalAppData: join(dir, "AppData", "Local"),
            XDG_CONFIG_HOME: join(dir, ".config"),
            Xdg_State_Home: join(dir, ".local", "state"),
            Codex_Home: join(dir, ".codex"),
            Copilot_Home: join(dir, ".copilot"),
          },
          platform,
        );
        expect(Object.entries(env).filter(([, value]) => value?.startsWith(dir))).toEqual([]);
      },
    );

    it("gives a Git child none of the account's Git configuration", () => {
      const dir = account();
      const { scratch, env } = build({
        PATH: process.env["PATH"],
        SystemRoot: process.env["SystemRoot"],
        GIT_CONFIG_GLOBAL: join(dir, ".gitconfig"),
        XDG_CONFIG_HOME: join(dir, ".config"),
      });
      const result = spawnSync("git", ["config", "--show-origin", "--get-all", "user.name"], {
        cwd: scratch,
        env,
        encoding: "utf8",
      });
      expect(result.stdout, result.stderr).not.toMatch(/leaked/);
    });

    it("keeps Node's coverage from a child whose parent collects it", () => {
      const coverage = mkdtempSync(join(home("inherit"), "coverage-"));
      const parent = join(home("inherit"), "coverage-parent.mjs");
      const helpers = pathToFileURL(fileURLToPath(new URL("./harness-playback.ts", import.meta.url))).href;
      const hook = pathToFileURL(fileURLToPath(new URL("../../../scripts/ts-resolve-hook.mjs", import.meta.url))).href;
      writeFileSync(
        parent,
        `import { register } from "node:module";
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
register(${JSON.stringify(hook)});
const { copilotAccountEnv } = await import(${JSON.stringify(helpers)});
const scratch = mkdtempSync(join(process.argv[2], "scratch-"));
const env = copilotAccountEnv({ scratch, home: join(scratch, "copilot-home"), accountHome: join(scratch, "account-home") });
const child = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { cwd: scratch, env, encoding: "utf8" });
process.stdout.write(child.stdout);
`,
      );
      const result = spawnSync(process.execPath, ["--experimental-strip-types", parent, home("inherit")], {
        cwd: home("inherit"),
        env: { ...process.env, NODE_V8_COVERAGE: coverage },
        encoding: "utf8",
        timeout: 120_000,
      });
      expect(result.status, result.stderr).toBe(0);
      const childPid = result.stdout.trim();
      expect(childPid).toMatch(/^\d+$/);
      // The parent writes its own coverage there; the child must write none.
      expect(readdirSync(coverage).filter((name) => name.includes(`-${childPid}-`))).toEqual([]);
    }, 150_000);
  });

  describe("a file a drive writes", () => {
    const scratchFolder = () => {
      const folder = realpathSync.native(mkdtempSync(join(tmpdir(), "hooknostic-file-destination-")));
      tempDirs.push(folder);
      return folder;
    };
    /** A file outside every scratch folder, holding "outside". */
    const outsideFile = () => {
      const folder = realpathSync.native(mkdtempSync(join(tmpdir(), "hooknostic-outside-")));
      tempDirs.push(folder);
      const file = join(folder, "outside.txt");
      writeFileSync(file, "outside\n");
      return file;
    };
    /** `at` as a real file symbolic link to `target`, or the test skips where this host cannot make one. */
    const fileLink = (ctx: { skip: (note?: string) => void }, target: string, at: string) => {
      mkdirSync(dirname(at), { recursive: true });
      try {
        symlinkSync(target, at, "file");
      } catch (error) {
        ctx.skip(
          `this host cannot create a file symbolic link (${(error as NodeJS.ErrnoException).code}); on Windows that takes Developer Mode or an administrator`,
        );
      }
    };
    const profileWithSkill = (scratch: string) => {
      const skill = join(scratch, "profile", ".agents", "skills", "one");
      mkdirSync(skill, { recursive: true });
      writeFileSync(join(skill, "SKILL.md"), "---\nname: one\n---\n");
      mkdirSync(join(scratch, "project"));
      return join(scratch, "profile");
    };

    it("refuses the skill rules' config.toml when it is a symbolic link out of scratch, and leaves its target", (ctx) => {
      const scratch = scratchFolder();
      const profile = profileWithSkill(scratch);
      const outside = outsideFile();
      fileLink(ctx, outside, join(scratch, "codex-home", "config.toml"));
      expect(() =>
        writeCodexAccountSkillRules({
          codexHome: join(scratch, "codex-home"),
          projectDir: join(scratch, "project"),
          profile,
          platform: "win32",
          root: scratch,
        }),
      ).toThrow(/symbolic link/);
      expect(readFileSync(outside, "utf8")).toBe("outside\n");
    });

    it("refuses the skill rules' config.toml when it is a hard link to a file out of scratch", () => {
      const scratch = scratchFolder();
      const profile = profileWithSkill(scratch);
      const outside = outsideFile();
      mkdirSync(join(scratch, "codex-home"));
      linkSync(outside, join(scratch, "codex-home", "config.toml"));
      expect(() =>
        writeCodexAccountSkillRules({
          codexHome: join(scratch, "codex-home"),
          projectDir: join(scratch, "project"),
          profile,
          platform: "win32",
          root: scratch,
        }),
      ).toThrow(/hard link/);
      expect(readFileSync(outside, "utf8")).toBe("outside\n");
    });

    // One check per test. copilotAccountEnv checks GIT_CONFIG_GLOBAL's location
    // (assertScratchEnv) before it writes anything, and that check refuses a
    // dangling link there wherever it points, so the write check behind it is
    // tested on its own, through writeScratchFile.
    it("refuses a Git config file that is a dangling symbolic link out of scratch, by its location, and creates nothing there", (ctx) => {
      const scratch = scratchFolder();
      const made = join(dirname(outsideFile()), "made-through-the-link");
      fileLink(ctx, made, join(scratch, "account", ".gitconfig"));
      expect(() =>
        copilotAccountEnv({ scratch, home: join(scratch, "copilot-home"), accountHome: join(scratch, "account") }),
      ).toThrow(/Refusing to start a harness outside its scratch folder .*GIT_CONFIG_GLOBAL/);
      expect(existsSync(made)).toBe(false);
    });

    it("refuses to write a file that is a dangling symbolic link inside scratch, and creates nothing through it", (ctx) => {
      const scratch = scratchFolder();
      // Its target is inside scratch: the link itself is the only fault.
      const made = join(scratch, "made-through-the-link");
      fileLink(ctx, made, join(scratch, ".gitconfig"));
      expect(() => writeScratchFile(join(scratch, ".gitconfig"), "", scratch)).toThrow(
        /Refusing to write .*it is a symbolic link or junction/,
      );
      expect(existsSync(made)).toBe(false);
    });
  });

  it("passes on only the variables a caller names, and refuses one that is not set", () => {
    vi.stubEnv("COPILOT_GITHUB_TOKEN", "named-token");
    vi.stubEnv("GH_TOKEN", "unnamed-token");
    vi.stubEnv("COPILOT_PROVIDER_BASE_URL", "https://unnamed.invalid/v1");
    try {
      const env = copilotAccountEnv({
        scratch,
        home: home("pass-copilot-home"),
        accountHome: home("pass-account"),
        pass: ["COPILOT_GITHUB_TOKEN"],
      });
      const read = (name: string) =>
        Object.entries(env).find(([key]) => (process.platform === "win32" ? key.toUpperCase() : key) === name)?.[1];
      expect(read("COPILOT_GITHUB_TOKEN")).toBe("named-token");
      expect(read("GH_TOKEN")).toBeUndefined();
      expect(read("COPILOT_PROVIDER_BASE_URL")).toBeUndefined();
      expect(() => passedSettings(["HKN_NEVER_SET_FOR_THIS_TEST"])).toThrow(
        /named to pass to the harness, but it is not set/,
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // #368's credential filter (scripts/isolated-launch.mjs, CREDENTIALS) runs on
  // whatever base the environment starts from, the default or a caller's, and
  // before the names a caller passes are set back.
  it("removes an inherited npm auth value from the default and a caller's base, and still passes a named one", () => {
    vi.stubEnv("npm_config__auth", "inherited-auth");
    vi.stubEnv("NPM_CONFIG__AUTHTOKEN", "inherited-auth-token");
    vi.stubEnv("COPILOT_GITHUB_TOKEN", "named-token");
    try {
      const read = (env: NodeJS.ProcessEnv, name: string) =>
        Object.entries(env).find(([key]) => key.toUpperCase() === name.toUpperCase())?.[1];
      const defaults = copilotAccountEnv({
        scratch,
        home: home("auth-default-copilot-home"),
        accountHome: home("auth-default-account"),
      });
      const based = copilotAccountEnv({
        scratch,
        home: home("auth-base-copilot-home"),
        accountHome: home("auth-base-account"),
        base: { PATH: process.env["PATH"], npm_config__auth: "base-auth", Npm_Config__AuthToken: "base-auth-token" },
        pass: ["COPILOT_GITHUB_TOKEN"],
      });
      for (const env of [defaults, based]) {
        expect(read(env, "npm_config__auth")).toBeUndefined();
        expect(read(env, "npm_config__authtoken")).toBeUndefined();
      }
      expect(read(based, "COPILOT_GITHUB_TOKEN")).toBe("named-token");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("removes a credential-shaped name under the suite's own prefixes, and keeps the runner selectors", () => {
    const host = {
      PATH: "/bin",
      HKN_API_KEY: "planted",
      HKN_PRIVATE_TOKEN: "planted",
      HKN_DB_PASSWORD: "planted",
      HKN_CLIENT_SECRET: "planted",
      HKN_SERVICE_CREDENTIALS: "planted",
      HKN_AWS_ACCESS_KEY_ID: "planted",
      HOOKNOSTIC_PROJECT_TOKEN: "planted",
      HOOKNOSTIC_API_KEY: "planted",
      Hkn_Private_Token: "planted",
      Hooknostic_Api_Key: "planted",
      HKN_OPENCODE_BINARY: "opencode-2.4.6",
      HKN_PLAYBACK_KEY: "loopback",
      HOOKNOSTIC_PLAYBACK_TRACE: "trace.jsonl",
      Hkn_Ripgrep_Dir: "ripgrep",
    };
    const selectors = {
      PATH: "/bin",
      HKN_OPENCODE_BINARY: "opencode-2.4.6",
      HKN_PLAYBACK_KEY: "loopback",
      HOOKNOSTIC_PLAYBACK_TRACE: "trace.jsonl",
    };
    // Any spelling, on every platform: the mixed-case credentials go, and the
    // mixed-case selector, which no rule names, stays.
    for (const platform of ["win32", "linux", "darwin"] as const) {
      expect(withoutCredentials(host, { platform }), platform).toEqual({ ...selectors, Hkn_Ripgrep_Dir: "ripgrep" });
    }
  });
});

/*
 * A pty drive's environment is its launch's (claudeLaunch, launchedEnv): no
 * credentials, and none of an enclosing Claude session's variables, so the drive starts a fresh top-level
 * session as CI does. Run from inside Claude, the child otherwise inherits the
 * parent's markers: the harness sets CLAUDECODE, CLAUDE_CODE_CHILD_SESSION,
 * CLAUDE_CODE_SESSION_ID and CLAUDE_PID on its child processes (2.1.283 adds
 * CLAUDE_CODE_SESSION_ATTENDED, so the set grows), and an inherited
 * CLAUDE_CODE_CHILD_SESSION turns transcript saving off. An inherited
 * CLAUDE_CODE_ENTRYPOINT replaces the "cli" the harness would compute, and an
 * inherited CLAUDE_CODE_MESSAGING_SOCKET is registered as the child's own. So
 * every CLAUDECODE and CLAUDE_* variable goes, plus
 * AI_AGENT and TRACEPARENT from the same child-environment builder; the drive
 * sets what it needs. CLAUDE_CODE_GIT_BASH_PATH stays: it locates the Windows
 * shell the harness needs, not a session.
 */
describe("Claude PTY environment", () => {
  it("drops an enclosing Claude session's variables and keeps the rest", () => {
    expect(
      withoutClaudeSession({
        PATH: "/bin",
        CLAUDECODE: "1",
        CLAUDE_CODE_CHILD_SESSION: "1",
        CLAUDE_CODE_SESSION_ID: "outer",
        CLAUDE_CODE_SESSION_ATTENDED: "1",
        CLAUDE_PID: "1234",
        CLAUDE_CODE_ENTRYPOINT: "claude-desktop",
        CLAUDE_CODE_MESSAGING_SOCKET: "outer.sock",
        AI_AGENT: "agent",
        TRACEPARENT: "00-outer",
        CLAUDE_CODE_GIT_BASH_PATH: "C:\\Git\\bin\\bash.exe",
      }),
    ).toEqual({ PATH: "/bin", CLAUDE_CODE_GIT_BASH_PATH: "C:\\Git\\bin\\bash.exe" });
  });

  it("gives a pty drive its launch's environment, without the session, credentials or inherited homes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-claude-launch-"));
    tempDirs.push(dir);
    const project = join(dir, "project");
    await mkdir(project);
    const outer = {
      CLAUDECODE: "1",
      CLAUDE_CODE_SESSION_ID: "outer",
      CLAUDE_CONFIG_DIR: join(homedir(), ".claude"),
      ANTHROPIC_API_KEY: "sk-ant-outer",
      GIT_CONFIG_GLOBAL: join(homedir(), ".gitconfig"),
      NODE_OPTIONS: "--require outer.js",
      HKN_CAPTURE_ROOT: join(homedir(), "captures"),
      CLAUDE_CODE_GIT_BASH_PATH: "C:\\Git\\bin\\bash.exe",
    };
    for (const [name, value] of Object.entries(outer)) vi.stubEnv(name, value);
    try {
      const launch = await claudeLaunch(project);
      const env = launchedEnv(launch, project, { ANTHROPIC_BASE_URL: "http://127.0.0.1:1" });
      for (const name of [
        "CLAUDECODE",
        "CLAUDE_CODE_SESSION_ID",
        "ANTHROPIC_API_KEY",
        "NODE_OPTIONS",
        "HKN_CAPTURE_ROOT",
      ]) {
        expect(env[name], name).toBeUndefined();
      }
      expect(env["CLAUDE_CODE_GIT_BASH_PATH"]).toBe("C:\\Git\\bin\\bash.exe");
      expect(env["CLAUDE_CONFIG_DIR"]).toBe(launch.values["CLAUDE_CONFIG_DIR"]);
      expect(env["GIT_CONFIG_GLOBAL"]).toBe(launch.values["GIT_CONFIG_GLOBAL"]);
      for (const name of ["HOME", "USERPROFILE", "CLAUDE_CONFIG_DIR", "GIT_CONFIG_GLOBAL", "TEMP"]) {
        expect(env[name]!.startsWith(playbackHomesRoot(project)), name).toBe(true);
      }
      expect(env["NODE_V8_COVERAGE"]).toBe("");
      // A child started outside the project is refused before it starts.
      expect(() => launchedEnv(launch, dir)).toThrow();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

// A lane case that runs only above the reference build never runs in CI's
// lane, so its launch layout is checked here, with no harness: the launch
// Copilot's drive builds for the case's artifact must admit the case's
// working folder, as runLaunched checks before it starts anything.
describe("Copilot lane case layouts", () => {
  it("admits the native prompt-context drive's project as its working folder", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-promptctx-layout-"));
    tempDirs.push(dir);
    const { artifactDir, project } = nativePromptContextLayout(dir);
    await mkdir(project, { recursive: true });
    const launch = copilotLaunch(artifactDir);
    expect(() => launchedEnv(launch, project)).not.toThrow();
    // The guard itself is unchanged: a folder beside the artifact is refused.
    const beside = join(dirname(dir), `${basename(dir)}-beside`);
    tempDirs.push(beside);
    await mkdir(beside);
    expect(() => launchedEnv(launch, beside)).toThrow(/is not inside the scratch folder/);
  });

  // On Windows, loopback runs on 2026-12-11 used the account's stored GitHub
  // login (docs/testing.md): every inherited COPILOT_* is dropped, so a launch
  // must set offline mode itself. Every Copilot start here goes through one of
  // these launches: a drive's (copilotLaunch), the version probe's and
  // detection's (harnessLaunch), and the drift drive's (playbackLaunch).
  it("starts every Copilot launch offline, whatever the host sets", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-copilot-offline-"));
    tempDirs.push(dir);
    vi.stubEnv("COPILOT_OFFLINE", "false");
    try {
      const launches = [copilotLaunch(dir), await harnessLaunch("copilot", join(dir, "probe"))];
      const drift = join(dir, "drift");
      await mkdir(drift);
      tempDirs.push(playbackHomesRoot(drift));
      launches.push(playbackLaunch(drift, "copilot", { own: { COPILOT_HOME: "copilot-home" } }));
      for (const launch of launches) {
        expect(launchedEnv(launch, launch.project)["COPILOT_OFFLINE"], launch.project).toBe("true");
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("refuses a Copilot start without COPILOT_OFFLINE=true", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-copilot-online-"));
    tempDirs.push(dir);
    const launch = copilotLaunch(dir);
    // A start that overrides it, and a launch built without it.
    expect(() => launchedEnv(launch, dir, { COPILOT_OFFLINE: "false" })).toThrow(/COPILOT_OFFLINE=true/);
    const { COPILOT_OFFLINE: _offline, ...online } = launch.values;
    expect(() => launchedEnv({ ...launch, values: online }, dir)).toThrow(/COPILOT_OFFLINE=true/);
    // Another harness's launch needs no such value.
    const codex = join(dir, "codex");
    await mkdir(codex);
    expect(launchedEnv(codexLaunch(codex), codex)["COPILOT_OFFLINE"]).toBeUndefined();
  });
});

/**
 * Stand-ins for `names` in `bin`: each appends to `record` one JSON line with
 * what it received (its name, arguments, working folder, HOME, and the npm,
 * pnpm and git settings it was given; nothing else of its environment), then
 * exits 0. Paired with stubCommandLookupIn(bin), `bin` is the whole PATH, so a
 * name without a stand-in is not found rather than resolved to an installed
 * harness or tool.
 */
async function writeStandIns(bin: string, names: string[], record: string): Promise<void> {
  await mkdir(bin, { recursive: true });
  const recorder = join(bin, "record-launch.mjs");
  await writeFile(
    recorder,
    [
      'import { appendFileSync } from "node:fs";',
      "const [record, name, ...argv] = process.argv.slice(2);",
      "const settings = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(npm_config_|pnpm_|npm_token$|corepack_|GIT_)/i.test(key)));",
      "appendFileSync(record, JSON.stringify({ name, argv, cwd: process.cwd(), home: process.env.HOME ?? null, settings }) + '\\n');",
      "",
    ].join("\n"),
  );
  for (const name of names) {
    if (process.platform === "win32") {
      await writeFile(
        join(bin, `${name}.cmd`),
        batchFile(`@${batchWord(process.execPath)} ${batchWord(recorder)} ${batchWord(record)} ${name} %*`),
      );
    } else {
      const launcher = join(bin, name);
      await writeFile(
        launcher,
        `#!/bin/sh\nexec ${shellWord(process.execPath)} ${shellWord(recorder)} ${shellWord(record)} ${name} "$@"\n`,
      );
      await chmod(launcher, 0o755);
    }
  }
}

/** The npm and pnpm settings among a stand-in's recorded ones. */
function packageSettings(settings: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(settings).filter(([name]) => /^(npm_config_|pnpm_|npm_token$|corepack_)/i.test(name)),
  );
}

/** The records writeStandIns' stand-ins appended to `record`. */
async function standInRecords(
  record: string,
): Promise<{ name: string; argv: string[]; cwd: string; home: string | null; settings: Record<string, string> }[]> {
  const text = await readFile(record, "utf8").catch(() => "");
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

describe("package steps", () => {
  it("installs OpenCode's plugin dependency with npm's inherited settings dropped and only its cache set back", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-npm-step-"));
    tempDirs.push(dir);
    const project = join(dir, "project");
    await mkdir(project);
    const bin = join(dir, "bin");
    const record = join(dir, "launches.jsonl");
    await writeStandIns(bin, ["npm"], record);
    const cache = join(dir, "outer-npm-cache");
    vi.stubEnv("npm_config_cache", cache);
    vi.stubEnv("npm_config_userconfig", join(dir, "account.npmrc"));
    vi.stubEnv("NPM_CONFIG_REGISTRY", "https://registry.invalid/");
    vi.stubEnv("pnpm_home", join(dir, "account-pnpm"));
    stubCommandLookupIn(bin);
    try {
      await prepareOpenCodePluginDependency(project, "1.2.3");
    } finally {
      vi.unstubAllEnvs();
    }
    const launches = await standInRecords(record);
    expect(launches.map((entry) => entry.name)).toEqual(["npm", "npm"]);
    for (const entry of launches) {
      expect(packageSettings(entry.settings)).toEqual({ npm_config_cache: cache });
      expect(isInsidePath(playbackHomesRoot(project), entry.home!)).toBe(true);
      expect(await realpath(entry.cwd)).toBe(await realpath(project));
    }
  });

  it("resolves npm's cache from the outer environment, without starting npm", () => {
    expect(packageToolSettings("npm", { Npm_Config_Cache: "/ci/npm-cache", HOME: "/home/x" })).toEqual({
      npm_config_cache: "/ci/npm-cache",
    });
    expect(packageToolSettings("pnpm", { npm_config_cache: "/ci/npm-cache" })).toEqual({});
  });

  it("packs with pnpm in a launch that passes on none of npm's or pnpm's settings", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-pnpm-step-"));
    tempDirs.push(dir);
    const packageDir = join(dir, "projected");
    await mkdir(packageDir);
    const bin = join(dir, "bin");
    const record = join(dir, "launches.jsonl");
    await writeStandIns(bin, ["pnpm"], record);
    vi.stubEnv("npm_config_userconfig", join(dir, "account.npmrc"));
    vi.stubEnv("PNPM_HOME", join(dir, "account-pnpm"));
    stubCommandLookupIn(bin);
    try {
      const packed = await runLaunched(
        packageToolLaunch(packageDir, "pnpm"),
        "pnpm",
        ["pack", "--pack-destination", dir],
        {
          timeoutMs: 30_000,
          extra: packageToolSettings("pnpm"),
        },
      );
      expect(packed.code, packed.stderr).toBe(0);
    } finally {
      vi.unstubAllEnvs();
    }
    const [entry] = await standInRecords(record);
    expect(packageSettings(entry!.settings)).toEqual({});
    expect(isInsidePath(playbackHomesRoot(packageDir), entry!.home!)).toBe(true);
  });
});

/**
 * Why this host cannot make the link `error` came from, for a skip: Windows
 * without the symlink privilege (EPERM), or a file system or platform without
 * links. Any other error is the test's own failure, and is thrown.
 */
function noLinksHere(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === undefined || !["EPERM", "EACCES", "ENOTSUP", "ENOSYS"].includes(code)) throw error;
  return `this host cannot create a link: ${code}`;
}

describe("playback launches", () => {
  it("refuses a homes folder that is a link or junction leading elsewhere, creating nothing there", async (context) => {
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-launch-linked-"));
    tempDirs.push(dir);
    const outside = await mkdtemp(join(tmpdir(), "hooknostic-launch-elsewhere-"));
    tempDirs.push(outside);
    const project = join(dir, "project");
    await mkdir(project);
    try {
      symlinkSync(outside, playbackHomesRoot(project), process.platform === "win32" ? "junction" : "dir");
    } catch (error) {
      context.skip(noLinksHere(error));
    }
    expect(() => playbackLaunch(project, "codex", { own: { CODEX_HOME: "codex-home" } })).toThrow(/link or junction/);
    expect(await readdir(outside)).toEqual([]);
  });

  it("gives a Codex hook process none of the host's NODE_OPTIONS, only the recorder's preload", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-codex-hook-env-"));
    tempDirs.push(dir);
    const project = join(dir, "project");
    await mkdir(project);
    // A host preload that leaves a file behind if any process loads it.
    const marker = join(dir, "host-preload-ran");
    const hostPreload = join(dir, "host-preload.cjs");
    await writeFile(hostPreload, `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran");\n`);
    // The hook process Codex starts inherits Codex's environment: this one
    // records the NODE_OPTIONS it was started with.
    const seen = join(dir, "hook-env.json");
    const hook = join(dir, "hook.mjs");
    await writeFile(
      hook,
      `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(seen)}, JSON.stringify({ nodeOptions: process.env.NODE_OPTIONS ?? null }));\n`,
    );
    vi.stubEnv("NODE_OPTIONS", `--require ${hostPreload.replaceAll("\\", "/")}`);
    let result: Awaited<ReturnType<typeof runProcess>>;
    try {
      result = await runLaunched(codexLaunch(project), process.execPath, [hook], {
        extra: codexPlaybackEnv(
          { tracePath: join(dir, "trace.jsonl") } as never,
          join(dir, "hook-processes.jsonl"),
          {},
        ),
        timeoutMs: 30_000,
      });
    } finally {
      vi.unstubAllEnvs();
    }
    expect(result.code, result.stderr).toBe(0);
    await expect(access(marker)).rejects.toMatchObject({ code: "ENOENT" });
    const { nodeOptions } = JSON.parse(await readFile(seen, "utf8")) as { nodeOptions: string | null };
    expect(nodeOptions).not.toContain("host-preload");
    expect(nodeOptions).toContain("hook-process-recorder");
  });
});

/**
 * The limit warning against fake folder trees: no harness runs. `top` stands
 * for the filesystem root, so the real folders above the temporary one (the
 * account's own ~/.claude and ~/.opencode among them) play no part.
 */
describe("the profile-read limit", () => {
  /** Makes `paths` (folders, relative to a new temporary tree) and returns the tree's real root. */
  async function tree(...paths: string[]): Promise<string> {
    const root = await realpath(await mkdtemp(join(tmpdir(), "hooknostic-limit-tree-")));
    tempDirs.push(root);
    for (const path of paths) await mkdir(join(root, path), { recursive: true });
    return root;
  }
  const limit = (harness: string, project: string, top: string) => profileReadLimit(harness, project, { top });

  it("fires for OpenCode 1.x on an ancestor's .opencode when no worktree stops the walk", async () => {
    const top = await tree("a/.opencode", "a/b/project");
    expect(limit("opencode-v1", join(top, "a/b/project"), top)).toContain(join(top, "a", ".opencode"));
  });

  it("stops OpenCode 1.x's walk at an enclosing repository's worktree, and reports what is inside it", async () => {
    const outside = await tree(".opencode", "repo/.git", "repo/x/project");
    expect(limit("opencode-v1", join(outside, "repo/x/project"), outside)).toBeUndefined();
    const inside = await tree("repo/.git", "repo/x/.opencode", "repo/x/y/project");
    expect(limit("opencode-v1", join(inside, "repo/x/y/project"), inside)).toContain(
      join(inside, "repo", "x", ".opencode"),
    );
  });

  it("stops OpenCode 1.x's walk at the project's own worktree, and never counts the project's own folders", async () => {
    const top = await tree(".opencode", "project/.git", "project/.opencode");
    expect(limit("opencode-v1", join(top, "project"), top)).toBeUndefined();
    const bare = await tree("project/.opencode");
    expect(limit("opencode-v1", join(bare, "project"), bare)).toBeUndefined();
  });

  it("fires for OpenCode 2.x on any ancestor's folder, worktree or not, and not otherwise", async () => {
    const top = await tree("repo/.git", ".agents", "repo/project");
    expect(limit("opencode-v2", join(top, "repo/project"), top)).toContain(join(top, ".agents"));
    const clean = await tree("repo/.git", "repo/project/.claude");
    expect(limit("opencode-v2", join(clean, "repo/project"), clean)).toBeUndefined();
  });

  it("walks the real tree, through a junction or symbolic link, not the path's text", async (context) => {
    // real/held/.claude is an ancestor of the project's real location; the
    // link path's own ancestors hold nothing. And the reverse: a link under a
    // folder holding .claude, to a real location whose ancestors hold none.
    const top = await tree(
      "real/held/.claude",
      "real/held/inner/project",
      "links",
      "decoy/.claude",
      "clean/inner/project",
    );
    try {
      symlinkSync(
        join(top, "real/held/inner"),
        join(top, "links/held"),
        process.platform === "win32" ? "junction" : "dir",
      );
      symlinkSync(
        join(top, "clean/inner"),
        join(top, "decoy/clean"),
        process.platform === "win32" ? "junction" : "dir",
      );
    } catch (error) {
      context.skip(noLinksHere(error));
    }
    expect(limit("opencode-v2", join(top, "links/held/project"), top)).toContain(join(top, "real", "held", ".claude"));
    expect(limit("opencode-v2", join(top, "decoy/clean/project"), top)).toBeUndefined();
  });

  it("fires for Codex on Windows when the account's profile holds .agents/skills, and only then", async () => {
    const withSkills = await tree(".agents/skills");
    const without = await tree(".agents");
    const project = join(withSkills, "project");
    expect(profileReadLimit("codex", project, { platform: "win32", profile: withSkills })).toContain(
      join(withSkills, ".agents", "skills"),
    );
    expect(profileReadLimit("codex", project, { platform: "win32", profile: without })).toBeUndefined();
    expect(profileReadLimit("codex", project, { platform: "linux", profile: withSkills })).toBeUndefined();
  });
});

// Constructed playback-only state. See .capture/harness-playback/README.md.
async function prepareClaudePtyConfig(configDir: string): Promise<string> {
  await mkdir(configDir, { recursive: true });
  await writeFile(
    join(configDir, ".claude.json"),
    JSON.stringify({
      hasCompletedOnboarding: true,
      customApiKeyResponses: { approved: ["hooknostic-playback"], rejected: [] },
    }),
  );
  return configDir;
}

// --- first-run dialog walk (pty drives) ------------------------------------
// A fresh machine (CI) renders a different first-run sequence than a box with
// local state, and the order moved between versions: 2.1.238 fresh renders
// theme -> custom API key -> security notes -> trust, while 2.1.250 with
// local state renders trust first and the API-key dialog only when the key
// is not already accepted (both observed in the raw pty streams). So the
// walk reacts to each dialog's own text instead of a fixed sequence and
// answers every dialog at most once. The TUI emits spaces inconsistently
// (sometimes as literal spaces, sometimes as cursor-right escapes), so
// matching runs against a whitespace-stripped screen.
const DIALOG_SETTLE_MS = 600;

function plainClaudePtyScreen(screen: string): string {
  return stripVTControlCharacters(screen);
}

function createClaudePtyScreen() {
  // ConPTY can repaint just the cursor, leaving its label in an earlier write.
  // Keep the displayed cells instead of treating terminal output as a log.
  const terminal = new Terminal({ cols: 110, rows: 34, allowProposedApi: true });
  return {
    write(data: string): Promise<void> {
      return new Promise((resolve) => terminal.write(data, resolve));
    },
    read(): string {
      const buffer = terminal.buffer.active;
      return Array.from(
        { length: terminal.rows },
        (_, row) => buffer.getLine(buffer.baseY + row)?.translateToString(true) ?? "",
      ).join("\n");
    },
    dispose: () => terminal.dispose(),
  };
}

function dialogScreen(plainScreen: () => string): string {
  return plainScreen().replace(/\s+/g, "");
}

function mainPromptVisible(plainScreen: () => string): boolean {
  const current = dialogScreen(plainScreen).slice(-2500);
  const marker = Math.max(current.lastIndexOf("\u276f"), current.lastIndexOf(">"));
  if (marker === -1) return false;
  // List dialogs leave their selected option immediately after the cursor;
  // the main input line is followed by status text instead. This survives
  // Claude rendering the cursor's trailing space as a cursor movement.
  return !/^(?:\d+\.?)?(?:Yes|No|Claudeaccount|AnthropicConsoleaccount|3rd-partyplatform)/.test(
    current.slice(marker + 1),
  );
}

describe("Claude PTY prompt recognition", () => {
  it("recognizes the Windows ASCII prompt cursor", () => {
    expect(mainPromptVisible(() => ">  ? for shortcuts")).toBe(true);
    expect(mainPromptVisible(() => "> No, exit")).toBe(false);
    expect(mainPromptVisible(() => "> Yes, I trust this folder")).toBe(false);
  });
});

async function waitForMainPrompt(plainScreen: () => string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (mainPromptVisible(plainScreen)) return true;
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

/**
 * Confirm a list dialog with the wanted option selected, wherever the cursor
 * currently sits. The live selection is the most recently rendered frame
 * (ink repaints only the changed lines, so the last cursor marker on the
 * screen belongs to the current frame); poll and nudge with the up key — the
 * select widget wraps — until the wanted option is selected, then Enter.
 * Selection detection strips whitespace (adjacent options run together:
 * "YesNo (recommended)") and optional "1."-style option numbers (2.1.238
 * numbers options, 2.1.250 does not), then reads the label that follows the
 * last cursor marker.
 */
async function confirmDialogSelection(pty: IPty, screen: () => string, wantedPrefix: string): Promise<void> {
  const selected = (): boolean => {
    const stripped = screen().slice(-2500);
    const marker = Math.max(stripped.lastIndexOf("\u276f"), stripped.lastIndexOf(">"));
    if (marker === -1) return false;
    return stripped
      .slice(marker + 1)
      .replace(/^[0-9]*\.?/, "")
      .startsWith(wantedPrefix);
  };
  for (let attempt = 0; attempt < 6; attempt += 1) {
    if (selected()) break;
    pty.write("\u001b[A");
    await new Promise((r) => setTimeout(r, DIALOG_SETTLE_MS));
  }
  if (!selected()) {
    pty.kill();
    throw new Error(`Claude playback could not select ${wantedPrefix}`);
  }
  pty.write("\r");
  await new Promise((r) => setTimeout(r, DIALOG_SETTLE_MS));
}

async function walkFirstRunDialogs(pty: IPty, plainScreen: () => string, timeoutMs = 60_000): Promise<void> {
  const screen = (): string => dialogScreen(plainScreen);
  const handled = new Set<string>();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const current = screen();
    if (!handled.has("theme") && current.includes("Choosethetextstyle")) {
      handled.add("theme");
      // Any theme works: confirm the preselected entry.
      pty.write("\r");
      await new Promise((r) => setTimeout(r, DIALOG_SETTLE_MS));
    } else if (!handled.has("api-key") && current.includes("DoyouwanttousethisAPIkey")) {
      handled.add("api-key");
      // Fresh state preselects "No (recommended)"; the loopback key must be
      // accepted or the harness discards the env key entirely and falls into
      // the OAuth login flow, which cannot complete in playback.
      await confirmDialogSelection(pty, screen, "Yes");
    } else if (current.includes("Selectloginmethod:")) {
      pty.kill();
      throw new Error("Claude playback reached login onboarding instead of using the loopback API key");
    } else if (!handled.has("security") && current.includes("PressEnte")) {
      handled.add("security");
      pty.write("\r");
      await new Promise((r) => setTimeout(r, DIALOG_SETTLE_MS));
    } else if (!handled.has("terminal-setup") && current.includes("terminalsetup?")) {
      handled.add("terminal-setup");
      // Recent Claude versions add this optional setup after the security
      // notes. Accept the preselected recommended settings so the main input
      // becomes available to the PTY drive.
      pty.write("\r");
      await new Promise((r) => setTimeout(r, DIALOG_SETTLE_MS));
    } else if (!handled.has("trust") && current.includes("Quicksafetycheck")) {
      handled.add("trust");
      // The preselected trust entry moved between versions (2.1.238 fresh
      // defaults to "Yes"; the walk must not assume it).
      await confirmDialogSelection(pty, screen, "Yes,Itrustthisfolder");
    } else if (
      !handled.has("classifier-billing") &&
      current.includes("changingautomodetonolongerchargeforclassifierrequests")
    ) {
      handled.add("classifier-billing");
      // 2.1.283 in auto mode renders this notice because its requests go
      // through the loopback address, which the notice names. Captured only
      // after the first tool call's PreToolUse, and never in the forced
      // prompting mode; walked here by marker so a build that renders it
      // earlier cannot stall the walk. Enter continues ("Nothing breaks").
      pty.write("\r");
      await new Promise((r) => setTimeout(r, DIALOG_SETTLE_MS));
    } else if (mainPromptVisible(plainScreen)) {
      // Onboarding is done when the main TUI input line renders. Check this
      // only after known dialogs so stale frames cannot hide a later dialog.
      return;
    } else {
      await new Promise((r) => setTimeout(r, 400));
    }
  }
}

describe("Claude PTY first-run walk", () => {
  it("selects folder trust when ConPTY repaints only the selection cursor", async () => {
    const capture = JSON.parse(
      await readFile(
        new URL("../../../.capture/harness-playback/claude-windows-trust-295.json", import.meta.url),
        "utf8",
      ),
    ) as { frames: { raw: string }[] };
    const screen = createClaudePtyScreen();
    await screen.write(capture.frames[0]!.raw);
    const writes: string[] = [];
    const pty = {
      write(input: string) {
        writes.push(input);
        if (input === "\u001b[A" && writes.length === 1) {
          void screen.write(capture.frames[1]!.raw.slice(capture.frames[0]!.raw.length));
        } else if (input === "\r") {
          void screen.write("\u001b[2J\u001b[H> ? for shortcuts");
        }
      },
      kill() {},
    } as unknown as IPty;
    try {
      await walkFirstRunDialogs(pty, screen.read, 5_000);
      expect(writes).toEqual(["\u001b[A", "\r"]);
    } finally {
      screen.dispose();
    }
  });

  it("selects folder trust when a private CSI sequence follows the native options", async () => {
    const capture = JSON.parse(
      await readFile(
        new URL("../../../.capture/harness-playback/claude-windows-trust-csi.json", import.meta.url),
        "utf8",
      ),
    ) as { selectionEntry: { screen: string } };
    let frame = capture.selectionEntry.screen;
    const writes: string[] = [];
    const pty = {
      write(input: string) {
        writes.push(input);
        if (input === "\r") frame = "> ? for shortcuts";
      },
      kill() {},
    } as unknown as IPty;

    await walkFirstRunDialogs(pty, () => plainClaudePtyScreen(frame), 5_000);
    expect(writes).toEqual(["\r"]);
  });

  it("continues past the auto-mode classifier billing notice", async () => {
    // Whitespace-stripped frame as 2.1.283 rendered it in
    // .capture/claude-permission-mode (the port is the loopback's).
    let frame =
      "We'rechangingautomodetonolongerchargeforclassifierrequestsinClaudeCode." +
      "However,thissessionisn'teligiblebecauseyourrequestsgothrough127.0.0.1:52840," +
      "whichisn'tcompatiblewiththisupdate.Nothingbreaks:automodekeepsworking," +
      "anditsclassifierrequestsarebilledasbefore.Tofixitandaccessthenewversionofautomode," +
      "askyourgatewaytoimplement:https://code.claude.com/docs/en/auto-mode-classifier-billing" +
      "Entertocontinue·Esctocancel";
    const writes: string[] = [];
    const pty = {
      write: (data: string) => {
        writes.push(data);
        if (data === "\r") frame += "❯ ? for shortcuts";
      },
      kill: () => {},
    } as unknown as IPty;
    await walkFirstRunDialogs(pty, () => frame, 5_000);
    expect(writes).toEqual(["\r"]);
  });
});

describe.skipIf(adapter === undefined)(`offline harness playback: ${selected || "disabled"}`, () => {
  it.skipIf(adapter?.id !== "pi")(
    "keeps completion fields current across errors, cancellation, retry, and session resume",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "hooknostic-pi-completion-playback-"));
      tempDirs.push(dir);
      const build = await buildPlaybackArtifact(adapter!, dir);
      const output = join(dir, "completion.json");
      // The probe runs Pi in its own process, so it gets a Pi launch.
      const result = await runLaunched(
        piLaunch(dir, dir),
        process.execPath,
        ["--experimental-strip-types", PiCompletionProbePath, "--project", dir, "--output", output],
        { extra: { HOOKNOSTIC_PLAYBACK_TRACE: build.tracePath }, timeoutMs: 90_000 },
      );
      expect(result.code, result.stdout + result.stderr).toBe(0);
      const captured = JSON.parse(await readFile(output, "utf8")) as {
        cases: {
          prompt: string;
          branch: {
            id: string;
            type: string;
            message?: { role: string; stopReason: string; content: { type: string; text?: string }[] };
          }[];
        }[];
      };
      const trace = (await readFile(build.tracePath, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { event: string; lastMessage?: string; turnId?: string });
      const stops = trace.filter((entry) => entry.event === "turn.stop");
      expect(stops).toHaveLength(9);
      expect(captured.cases).toHaveLength(9);
      const successfulIds: string[] = [];
      for (const [index, entry] of captured.cases.entries()) {
        const leaf = entry.branch.filter((row) => row.type === "message").at(-1)!;
        if (leaf.message?.stopReason === "stop") {
          expect(stops[index]!.lastMessage, entry.prompt).toBe(
            leaf.message.content
              .filter((part) => part.type === "text")
              .map((part) => part.text)
              .join("\n"),
          );
          expect(stops[index]!.turnId, entry.prompt).toBe(leaf.id);
          successfulIds.push(leaf.id);
        } else {
          expect(stops[index]!.lastMessage, entry.prompt).toBeUndefined();
          expect(stops[index]!.turnId, entry.prompt).toBeUndefined();
        }
      }
      expect(new Set(successfulIds).size).toBe(6);
      expect(stops.at(-1)).toMatchObject({ lastMessage: "COMPLETION_RESUMED" });
    },
    120_000,
  );

  // The generated extension's turn.stop hook prevents every first stop. pi
  // honours that after a completed run (control) and must not after a run
  // that was cancelled or failed, or for a stale stop: before the fix pi
  // started another run in each case (.capture/pi/README.md, "Prevention
  // after an incomplete or stale run"; abort-prevent-evidence).
  it.skipIf(adapter?.id !== "pi")(
    "prevents the stop of a completed run but never restarts an aborted or failed one",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "hooknostic-pi-abort-prevent-playback-"));
      tempDirs.push(dir);
      const output = join(dir, "abort-prevent.json");
      const result = await runLaunched(
        piLaunch(dir, dir),
        process.execPath,
        ["--experimental-strip-types", PiAbortPreventProbePath, "--playback", "--output", output],
        { timeoutMs: 180_000 },
      );
      expect(result.code, result.stdout + result.stderr).toBe(0);
      const { cases } = JSON.parse(await readFile(output, "utf8")) as {
        cases: Record<string, { agentRequests: number; turnStopDispatches: number; assistantStopReasons: string[] }>;
      };
      expect(cases["control"]).toMatchObject({
        agentRequests: 2,
        turnStopDispatches: 2,
        assistantStopReasons: ["stop", "stop"],
      });
      // The model requests each incomplete run makes itself: the retry case
      // one more, the tool case none after the call. A continuation adds one
      // request and a stop. Soft, so a regression names every case.
      for (const [label, agentRequests] of [
        ["rpc-abort", 1],
        ["rpc-error", 1],
        ["rpc-retry-abort", 1],
        ["rpc-retry-exhausted", 2],
        ["rpc-abort-tool", 1],
        // A shell result queued during the run follows its outcome.
        ["queued-bash-abort", 1],
        ["queued-bash-error", 1],
      ] as const) {
        // turn.stop is still dispatched once; only the prevention is withheld.
        expect.soft(cases[label], label).toMatchObject({ agentRequests, turnStopDispatches: 1 });
        expect.soft(cases[label]?.assistantStopReasons, label).not.toContain("stop");
      }
      // A stale stop: a failed run's prevention is refused before the second
      // prompt runs, so there are two runs and no continuation. The other
      // stale cases are recorded, not asserted: pi 1.x holds a prompt or
      // command sent during the stop hooks until they return and runs it
      // before the continuation, which no extension sees (stale-prompt,
      // stale-tree; on 0.84.4 the shim skips the post), and no phase saw a
      // continuation after new_session (README, abort-prevent-evidence).
      expect.soft(cases["stale-error"], "stale-error").toMatchObject({ agentRequests: 2, turnStopDispatches: 2 });
    },
    210_000,
  );

  it.skipIf(adapter?.id !== "pi" || process.platform !== "win32")(
    "reports the PowerShell family through the generated Pi extension",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "hooknostic-pi-powershell-playback-"));
      tempDirs.push(dir);
      const build = await buildPlaybackArtifact(adapter!, dir);
      await writeFile(join(dir, "interpreter.cjs"), await readFile(PiInterpreterProbePath));
      const recorder = probeDriveRecorder();
      // Pi's own PowerShell lookup, given an answer it reaches at once.
      const path = piPowerShellPath(process.env, dir);
      expect(path, "pi is not on PATH").toBeDefined();
      await runPiPlayback(build, "rewrite", {
        extraArgs: ["--tools", "powershell"],
        piEnv: { PATH: path! },
        script: [
          {
            kind: "tool",
            toolName: "powershell",
            arguments: { command: "node interpreter.cjs; echo hooknostic-shell-finished" },
          },
          { kind: "text" },
        ],
        capture: recorder.capture,
        verify: recorder.verify,
      });
      const missing = piPowerShellMissing(recorder.drive.requests, path);
      if (missing !== undefined) throw new Error(missing);
      const observation = readProbeObservation<{ ancestry: { path: string }[] }>({
        dir,
        file: "interpreter.json",
        probe: "interpreter.cjs",
        tracePath: build.tracePath,
        drive: recorder.drive,
      });
      // The PowerShell family, and the one PowerShell the drive's PATH offers:
      // Pi took its answer from that PATH, not the host's.
      expect(observation.ancestry[1]!.path.toLowerCase()).toBe(
        join(path!.split(";")[0]!, "powershell.exe").toLowerCase(),
      );
      const calls = (await readFile(build.tracePath, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { event: string; toolNativeName?: string; shellDialect?: string });
      const shells = calls.filter((entry) => entry.toolNativeName === "powershell");
      expect(shells.map((entry) => entry.event)).toEqual(["tool.before", "tool.after"]);
      expect(shells.every((entry) => entry.shellDialect === "powershell")).toBe(true);
    },
    120_000,
  );

  it.skipIf(adapter?.id !== "pi" || !["win32", "linux"].includes(process.platform))(
    "withholds a dialect when Pi bash executes a configured interpreter",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "hooknostic-pi-configured-shell-playback-"));
      tempDirs.push(dir);
      const build = await buildPlaybackArtifact(adapter!, dir);
      const shellPath =
        process.platform === "win32"
          ? join(process.env["SystemRoot"]!, "System32/WindowsPowerShell/v1.0/powershell.exe")
          : "/bin/sh";
      await mkdir(join(dir, ".pi"), { recursive: true });
      await writeFile(join(dir, ".pi/settings.json"), JSON.stringify({ shellPath }));
      // The Linux probe needs only node, its interpreter, and Pi, avoiding higher process ancestors.
      const probe = (await readFile(PiInterpreterProbePath, "utf8")).replaceAll("i < 5", "i < 3");
      await writeFile(join(dir, "interpreter.cjs"), probe);
      const recorder = probeDriveRecorder();
      await runPiPlayback(build, "rewrite", {
        extraArgs: ["--tools", "bash"],
        script: [
          {
            kind: "tool",
            toolName: "bash",
            arguments: { command: "node interpreter.cjs; echo hooknostic-shell-finished" },
          },
          { kind: "text" },
        ],
        capture: recorder.capture,
        verify: recorder.verify,
      });
      const observation = readProbeObservation<{ ancestry: { path: string }[] }>({
        dir,
        file: "interpreter.json",
        probe: "interpreter.cjs",
        tracePath: build.tracePath,
        drive: recorder.drive,
      });
      expect(observation.ancestry[1]!.path.toLowerCase()).toBe((await realpath(shellPath)).toLowerCase());
      const calls = (await readFile(build.tracePath, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { event: string; toolNativeName?: string; shellDialect?: string });
      const shells = calls.filter((entry) => entry.toolNativeName === "bash");
      expect(shells.map((entry) => entry.event)).toEqual(["tool.before", "tool.after"]);
      expect(shells.every((entry) => entry.shellDialect === undefined)).toBe(true);
    },
    120_000,
  );

  // A local run starts from the developer's account: its home holds each
  // harness's user skills, instructions and settings, and its data and cache
  // directories. Windows CI's lane wrapper gives the lane a scratch profile and
  // application-data directories (scripts/without-network.ps1), and a Linux
  // runner's home starts empty, so only a local run can show a drive reading
  // or writing the account's. These simulate such an account: a home holding
  // marker skills and instruction files where each harness looks, Windows'
  // per-user application data inside it, and a Codex state directory the
  // account named (CODEX_SQLITE_HOME), with no CODEX_HOME or XDG directory of
  // its own. No marker may reach the model, no request may name a harness
  // directory in it or in the real profile, and the home must be left as it
  // was.
  async function expectAccountHomeUntouched(
    drive: (build: Awaited<ReturnType<typeof buildPlaybackArtifact>>) => Promise<readonly unknown[]>,
  ): Promise<void> {
    const account = await mkdtemp(join(tmpdir(), "hooknostic-account-home-"));
    tempDirs.push(account);
    const marker = `hooknostic-account-home-${Math.random().toString(36).slice(2, 10)}`;
    const skill = `---\nname: account-skill\ndescription: Account skill ${marker}.\n---\n${marker}\n`;
    const planted: Record<string, string> = {
      ".agents/skills/account-skill/SKILL.md": skill,
      ".claude/skills/account-skill/SKILL.md": skill,
      ".claude/CLAUDE.md": `${marker}\n`,
      ".codex/skills/account-skill/SKILL.md": skill,
      ".codex/AGENTS.md": `${marker}\n`,
      ".copilot/skills/account-skill/SKILL.md": skill,
      ".copilot/copilot-instructions.md": `${marker}\n`,
      ".config/opencode/skill/account-skill/SKILL.md": skill,
      ".config/opencode/skills/account-skill/SKILL.md": skill,
      ".config/opencode/AGENTS.md": `${marker}\n`,
      ".pi/agent/skills/account-skill/SKILL.md": skill,
      ".pi/agent/AGENTS.md": `${marker}\n`,
    };
    for (const [path, contents] of Object.entries(planted)) {
      await mkdir(dirname(join(account, path)), { recursive: true });
      await writeFile(join(account, path), contents);
    }
    // Where Copilot keeps caches whatever COPILOT_HOME says
    // (.capture/copilot/README.md, "Shared caches"), and where Codex keeps its
    // state databases ahead of CODEX_HOME.
    const localAppData = join(account, "AppData", "Local");
    const sqliteHome = join(account, ".codex-sqlite");
    await mkdir(localAppData, { recursive: true });
    await mkdir(sqliteHome, { recursive: true });
    const listing = async () => ((await readdir(account, { recursive: true })) as string[]).map(normalize).sort();
    const before = await listing();
    const dir = await mkdtemp(join(tmpdir(), `hooknostic-account-${adapter!.id}-`));
    tempDirs.push(dir);
    const build = await buildPlaybackArtifact(adapter!, dir);
    // npm, which the OpenCode drive runs for its plugin dependency, keeps the
    // cache it was prepared with (offline in CI); only the harness is moved.
    const npmCache = execSync("npm config get cache", { encoding: "utf8" }).trim();
    vi.stubEnv("npm_config_cache", npmCache);
    for (const name of ["HOME", "USERPROFILE"]) vi.stubEnv(name, account);
    if (process.platform === "win32") {
      vi.stubEnv("HOMEDRIVE", account.slice(0, 2));
      vi.stubEnv("HOMEPATH", account.slice(2));
    }
    vi.stubEnv("LOCALAPPDATA", localAppData);
    vi.stubEnv("CODEX_SQLITE_HOME", sqliteHome);
    for (const name of ["CODEX_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME"]) {
      vi.stubEnv(name, undefined);
    }
    let requests: readonly unknown[] = [];
    try {
      requests = await drive(build);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(
      requestContents(requests).filter((text) => text.includes(marker)),
      "the drive read the account home's skills or instructions",
    ).toEqual([]);
    // Codex on Windows finds the profile through the operating system, not
    // HOME, so a stubbed home cannot show it reading the real one; no request
    // may name a harness directory in either.
    const slashed = (text: string) => text.replaceAll("\\", "/").toLowerCase();
    const harnessDirs = [".agents", ".claude", ".codex", ".copilot", ".config/opencode", ".pi"].flatMap((name) =>
      [account, userInfo().homedir].map((home) => slashed(join(home, name))),
    );
    expect(
      requestContents(requests).flatMap((text) => harnessDirs.filter((path) => slashed(text).includes(path))),
      "a request names a harness directory in the account home or the operating system's profile",
    ).toEqual([]);
    expect(await listing(), "the drive wrote into the account home").toEqual(before);
  }

  it("reads and writes nothing in the account's home", async () => {
    await expectAccountHomeUntouched(async (build) => {
      let requests: readonly unknown[] = [];
      await runInstalledHarness(build, "rewrite", {
        verify: async ({ server }) => {
          requests = server.requests;
        },
      });
      return requests;
    });
  });

  // OpenCode's serve drive builds its own environment, so it is a boundary of
  // its own.
  it.skipIf(adapter?.id !== "opencode")(
    "reads and writes nothing in the account's home through opencode serve",
    async () => {
      await expectAccountHomeUntouched(async (build) => {
        let requests: readonly unknown[] = [];
        await runOpenCodeServePlayback(build, "rewrite", {
          verify: async ({ server }) => {
            requests = server.requests;
          },
        });
        return requests;
      });
    },
  );

  it("uses exactly the captured reference harness version", async () => {
    // Every harness's probe runs as its drives do, in a launch of its own:
    // `opencode --version` alone makes OpenCode's folders in whatever homes it
    // is given, and no probe may start from the checkout or the account's homes.
    const dir = await mkdtemp(join(tmpdir(), `hooknostic-${adapter!.id}-version-`));
    tempDirs.push(dir);
    const detection = await inLaunch(await harnessLaunch(adapter!.id, dir), () => adapter!.detect!());
    expect(detection.installed, detection.detail).toBe(true);
    // harness-watch installs a build newer than referenceVersion and names it
    // here so verification runs against the build under test; unset means
    // CI's exact reference pin. The playback artifact keeps baking
    // referenceVersion into its capability resolution on purpose: the
    // load-bearing question is whether the artifact consumers already have
    // keeps working on the new binary.
    const expectedVersion = process.env["HOOKNOSTIC_PLAYBACK_VERSION"] ?? adapter!.harness.referenceVersion;
    expect(detection.version).toBe(expectedVersion);
  });

  // The projection drive asserts MCP transports and ${}-expansion end to end.
  // pi 1.x registers the servers from a generated extension (.capture/pi-mcp);
  // it has no startup timeout and rejects SSE, so neither is declared there.
  it("runs repository-local integration without installing a plugin", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-local-playback-"));
    tempDirs.push(dir);
    const transports = await startProjectionMcpTransports();
    const source = join(dir, "portable");
    await mkdir(join(source, "mcp-working-dir"), { recursive: true });
    await writeFile(join(source, "plugin-mcp-env-fixture.mjs"), await readFile(PluginMcpEnvFixturePath));
    const skillSource = join(dir, "portable-skills/local-sample");
    await mkdir(skillSource, { recursive: true });
    await writeFile(
      join(skillSource, "SKILL.md"),
      "---\nname: local-sample\ndescription: local-skill-marker\n---\nSynthetic playback skill.\n",
    );
    const projectCwdOverride = adapter!.id === "claude" ? "./mcp-working-dir" : "${PLUGIN_ROOT}/..";
    const build = await buildPlaybackArtifact(adapter!, dir, {
      delivery: "project",
      project: true,
      componentOptions: {
        ...(adapter!.id === "claude"
          ? {}
          : adapter!.id === "pi"
            ? { mcpProjectCwdServers: ["localProbe"] }
            : { mcpProjectCwdServers: ["localProbe"], mcpStartupTimeoutMs: { localProbe: 60_000 } }),
      },
      components: {
        origin: "direct",
        skills: [
          {
            name: "local-sample",
            source: skillSource,
            files: [
              {
                path: "SKILL.md",
                mode: 0o644,
                contents: new TextEncoder().encode(
                  "---\nname: local-sample\ndescription: local-skill-marker\n---\nSynthetic playback skill.\n",
                ),
              },
            ],
          },
        ],
        mcp: {
          root: source,
          config: {
            $schema: AGENT_PLUGIN_MCP_SCHEMA,
            mcpServers: {
              localProbe: {
                type: "stdio" as const,
                command: "node",
                // A direct source's `${NAME:-default}` resolves through the
                // launcher on every harness. On Codex, both names are listed
                // in env_vars, including the one its environment lacks.
                args: [
                  "${PLUGIN_ROOT}/plugin-mcp-env-fixture.mjs",
                  "${PLUGIN_DATA}",
                  adapter!.id,
                  "${HOOKNOSTIC_PLAYBACK_STDIO_SET:-unused}",
                  "${HOOKNOSTIC_PLAYBACK_STDIO_UNSET:-stdio-fallback}",
                ],
                env: { CAPTURE_PATH: "${PLUGIN_ROOT}/mcp-environment.json" },
                cwd: projectCwdOverride,
              },
              localHttp: {
                type: "streamable-http" as const,
                url:
                  adapter!.id === "claude" || adapter!.id === "pi"
                    ? transports.httpUrl + "/${HOOKNOSTIC_PLAYBACK_REMOTE_PATH}"
                    : transports.httpUrl,
                ...(adapter!.id === "claude"
                  ? { headers: { Authorization: "Bearer ${HOOKNOSTIC_PLAYBACK_REMOTE_HEADER}" } }
                  : adapter!.id === "pi"
                    ? // The trailing $literal must reach the server as written:
                      // unescaped, pi would read it as a variable it lacks and
                      // refuse the server.
                      { headers: { Authorization: "Bearer ${HOOKNOSTIC_PLAYBACK_REMOTE_HEADER}-$literal" } }
                    : {}),
              },
              ...(adapter!.id === "opencode" || adapter!.id === "pi"
                ? {
                    missingRemote: {
                      type: "streamable-http" as const,
                      url: "https://example.invalid/${HOOKNOSTIC_PLAYBACK_UNSET_REMOTE}/mcp",
                    },
                  }
                : {}),
              ...(adapter!.id === "codex" || adapter!.id === "pi"
                ? {}
                : { localSse: { type: "sse" as const, url: transports.sseUrl } }),
              // Named by the host layer below, which disables it.
              ...(adapter!.id === "opencode"
                ? {
                    disabledProbe: {
                      type: "stdio" as const,
                      command: "node",
                      args: ["${PLUGIN_ROOT}/plugin-mcp-env-fixture.mjs"],
                      env: { CAPTURE_PATH: "${PLUGIN_ROOT}/mcp-disabled.json" },
                      cwd: "${PLUGIN_ROOT}",
                    },
                  }
                : {}),
            },
          },
        },
      },
    });
    const harnessCwd = adapter!.id === "codex" ? join(dir, "nested/session") : dir;
    await mkdir(harnessCwd, { recursive: true });
    let harnessOutput = "";
    process.env["HOOKNOSTIC_PLAYBACK_STDIO_SET"] = "stdio-set";
    delete process.env["HOOKNOSTIC_PLAYBACK_STDIO_UNSET"];
    if (adapter!.id === "claude" || adapter!.id === "pi") {
      process.env["HOOKNOSTIC_PLAYBACK_REMOTE_PATH"] = "expanded-path";
      process.env["HOOKNOSTIC_PLAYBACK_REMOTE_HEADER"] = "expanded-header";
    }
    try {
      await runInstalledHarness(build, "rewrite", {
        harnessCwd,
        // pi's default exposure reaches MCP tools through codemode, and a
        // script waits for the servers it names, so both connect before the
        // turn ends.
        ...(adapter!.id === "pi"
          ? {
              script: [
                {
                  kind: "tool" as const,
                  toolName: "codemode",
                  arguments: {
                    code: "await tools.mcp__localProbe__projection_echo({});\nreturn await tools.mcp__localHttp__http_probe({});",
                  },
                },
                { kind: "text" as const, text: "MCP servers reached; standing down now." },
              ],
            }
          : {}),
        ...(adapter!.id === "claude"
          ? { extraArgs: ["--strict-mcp-config", "--mcp-config", join(dir, ".mcp.json")] }
          : {}),
        ...(adapter!.id === "opencode"
          ? {
              opencodeConfig: {
                mcp: {
                  localProbe: { type: "remote", url: "https://inherited.invalid/mcp", enabled: true },
                  inheritedOnly: { type: "remote", url: "https://example.invalid/inherited", enabled: false },
                },
              },
              // The process-level host layer, beside the project file above: the
              // layer the reported case used.
              extraEnv: {
                OPENCODE_CONFIG_CONTENT: JSON.stringify({
                  $schema: "https://opencode.ai/config.json",
                  mcp: {
                    disabledProbe: {
                      type: "remote",
                      url: "http://127.0.0.1:9/host-disabled",
                      enabled: false,
                    },
                  },
                }),
              },
            }
          : {}),
        // Codex lists skills without descriptions by default from 0.176
        // (.capture/codex-skill-descriptions); its user layer turns them back
        // on, so the description below is model-visible. The default listing
        // has a drive of its own.
        ...(adapter!.id === "codex" ? { codexHomeConfig: CODEX_SKILL_DESCRIPTIONS } : {}),
        capture: ({ stdout, stderr }) => {
          harnessOutput = stdout + stderr;
        },
        verify: async ({ server }) => {
          {
            const environment = JSON.parse(await readFile(join(source, "mcp-environment.json"), "utf8"));
            expect(normalize(environment.pluginRoot)).toBe(normalize(source));
            expect(normalize(environment.cwd)).toBe(
              normalize(adapter!.id === "claude" ? join(source, "mcp-working-dir") : dir),
            );
            expect(normalize(environment.pluginData)).toBe(normalize(join(dir, ".hooknostic/data")));
            expect(environment.argv).toEqual([environment.pluginData, adapter!.id, "stdio-set", "stdio-fallback"]);
            // The server above started although env_vars names a variable
            // Codex's environment does not have.
            if (adapter!.id === "codex") {
              const projectConfig = await readFile(join(dir, ".codex/config.toml"), "utf8");
              expect(projectConfig).toContain('"HOOKNOSTIC_PLAYBACK_STDIO_UNSET"');
              // The description setting stays in the drive's own user layer.
              expect(projectConfig).not.toContain("omit_skill_descriptions");
            }
            // The host-disabled server never started; the same-named enabled one
            // above was still replaced, so both layers were read.
            if (adapter!.id === "opencode") {
              await expect(access(join(source, "mcp-disabled.json"))).rejects.toMatchObject({ code: "ENOENT" });
            }
            expect(transports.counts.http).toBeGreaterThan(0);
            if (adapter!.id === "claude") {
              expect(transports.received.httpPaths).toContain("/http/expanded-path");
              expect(transports.received.authorizations).toContain("Bearer expanded-header");
            }
            if (adapter!.id === "pi") {
              expect(transports.received.httpPaths).toContain("/http/expanded-path");
              expect(transports.received.authorizations).toContain("Bearer expanded-header-$literal");
            }
            if (adapter!.id !== "codex" && adapter!.id !== "pi") {
              expect(transports.counts.sseGet).toBeGreaterThan(0);
              expect(transports.counts.ssePost).toBeGreaterThan(0);
            }
          }
          // Last, so a harness that stops sending descriptions cannot hide the
          // MCP assertions above.
          expect(requestContents(server.requests).join("\n")).toContain("local-skill-marker");
        },
      });
    } finally {
      delete process.env["HOOKNOSTIC_PLAYBACK_REMOTE_PATH"];
      delete process.env["HOOKNOSTIC_PLAYBACK_REMOTE_HEADER"];
      delete process.env["HOOKNOSTIC_PLAYBACK_STDIO_SET"];
      await transports.close();
    }
    if (adapter!.id === "opencode" || adapter!.id === "pi") {
      expect(harnessOutput).toContain("Hooknostic disabled MCP");
      expect(harnessOutput).toContain("HOOKNOSTIC_PLAYBACK_UNSET_REMOTE");
    }
    const events = await traceEvents(build.tracePath);
    expect(events).toContain("tool.before");
    if (adapter!.id === "pi") {
      // The codemode script's nested MCP calls reach the hooks as mcp tools.
      const trace = await readFile(build.tracePath, "utf8");
      expect(trace).toContain('"toolNativeName":"mcp__localProbe__projection_echo"');
      expect(trace).toContain('"toolNativeName":"mcp__localHttp__http_probe"');
      expect(trace).toContain('"toolKind":"mcp"');
    }
  }, 180_000);

  // Under Codex's defaults, with no user-layer setting: the projected skill is
  // listed by its name and its SKILL.md path. Whether the description comes
  // too depends on the build (.capture/codex-skill-descriptions), so this
  // drive does not assert it either way; the drive above turns descriptions on.
  it.skipIf(adapter?.id !== "codex")(
    "lists a repository-local skill by name and path under Codex's defaults",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "hooknostic-local-skill-default-"));
      tempDirs.push(dir);
      const skillSource = join(dir, "portable-skills/local-sample");
      const document = "---\nname: local-sample\ndescription: local-skill-marker\n---\nSynthetic playback skill.\n";
      await mkdir(skillSource, { recursive: true });
      await writeFile(join(skillSource, "SKILL.md"), document);
      const build = await buildPlaybackArtifact(adapter!, dir, {
        delivery: "project",
        project: true,
        components: {
          origin: "direct",
          skills: [
            {
              name: "local-sample",
              source: skillSource,
              files: [{ path: "SKILL.md", mode: 0o644, contents: new TextEncoder().encode(document) }],
            },
          ],
        },
      });
      await runInstalledHarness(build, "rewrite", {
        verify: async ({ server }) => {
          // `- local-sample: <description> (file: <absolute path>)` on 0.148.0,
          // and `- local-sample: (file: r1/local-sample/SKILL.md)` on 0.177.4,
          // whose roots table in the same request maps `r1` to the project's
          // .agents/skills (codexListsSkill).
          const skills = join(dir, ".agents", "skills");
          const roots = [skills, realpathSync.native(skills)];
          const texts = server.requests.map((request) => requestContents([request]).join("\n"));
          expect(
            texts.some((text) => codexListsSkill(text, "local-sample", roots)),
            texts.flatMap((text) => text.split("\n").filter((line) => line.includes("local-sample"))).join("\n"),
          ).toBe(true);
        },
      });
    },
    180_000,
  );

  it("replays every captured hook payload through the generated production artifact", async () => {
    // The replay's launch makes <dir>.homes beside the project; both are removed.
    const dir = await playbackProjectDir(`hooknostic-playback-${adapter!.id}-`, tempDirs);
    const build = await buildPlaybackArtifact(adapter!, dir);
    const fixturesDir = adapterFixturesDir(adapter!);
    if (adapter!.shimExecution === "command") {
      await replayCommandFixtures(build, fixturesDir);
    } else if (adapter!.id === "pi") {
      await replayPiFixtures(build, fixturesDir);
    } else {
      await replayOpenCodeFixtures(build, fixturesDir);
    }
    // One process per fixture, in turn: about fifty for a command harness. The
    // default 30 s covers their starts alone. Copilot's stop fixtures add
    // waits to that: each one whose payload names a file this host does not
    // have, or whose captured read is the early one, runs the shim's whole
    // wait for the stop transcript, 1 s (four of them today), which left the
    // other processes about half a second each. Two minutes is room for the
    // starts on a loaded runner and for more such fixtures; what is replayed
    // and compared is unchanged.
  }, 120_000);

  it.skipIf(adapter?.id !== "claude")(
    "discovers a projected skill, starts all MCP transports with native variables, and runs combined hooks",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "hooknostic-projection-playback-"));
      tempDirs.push(dir);
      const hookBuild = await buildPlaybackArtifact(adapter!, join(dir, "hook-build"));
      const transports = await startProjectionMcpTransports();
      const portable = join(dir, "portable");
      const projectDir = join(dir, "project");
      await mkdir(projectDir);
      await mkdir(join(portable, "mcp-working-dir"), { recursive: true });
      await writeFile(join(portable, "mcp-working-dir/README.md"), "MCP working directory fixture.\n");
      await mkdir(join(portable, "skills/projection-probe"), { recursive: true });
      await writeFile(
        join(portable, "plugin.json"),
        JSON.stringify({
          $schema: AGENT_PLUGIN_MANIFEST_SCHEMA,
          name: "projection-playback",
          version: "1.0.0",
          description: "No-spend Agent Plugin projection playback fixture.",
          author: { name: "Hooknostic contributors" },
        }),
      );
      await writeFile(
        join(portable, "skills/projection-probe/SKILL.md"),
        "---\nname: projection-probe\ndescription: Exercise projected plugin discovery.\n---\nHOOKNOSTIC_SKILL_DISCOVERY_MARKER\n",
      );
      await writeFile(
        join(portable, "mcp.json"),
        JSON.stringify({
          $schema: AGENT_PLUGIN_MCP_SCHEMA,
          mcpServers: {
            projection: {
              type: "stdio",
              command: "node",
              args: ["${PLUGIN_ROOT}/plugin-mcp-env-fixture.mjs", "${PLUGIN_DATA}"],
              env: { CAPTURE_PATH: "${PLUGIN_ROOT}/mcp-environment.json" },
              cwd: "./mcp-working-dir",
            },
            projectedHttp: { type: "streamable-http", url: transports.httpUrl },
            projectedSse: { type: "sse", url: transports.sseUrl },
          },
        }),
      );
      await writeFile(join(portable, "plugin-mcp-env-fixture.mjs"), await readFile(PluginMcpEnvFixturePath));
      const loaded = await loadAgentPlugin({ root: portable });
      expect(loaded.issues.filter((issue) => issue.severity === "error")).toEqual([]);
      const hookArtifacts = await Promise.all(
        ["hooks/hooks.json", "runtime/hooknostic.mjs"].map(async (path) => ({
          path,
          contents: await readFile(join(hookBuild.artifactDir, path)),
        })),
      );
      const plan = await claudeAgentPluginProjector.project(loaded.package!, {
        target: {
          id: "claude",
          version: adapter!.harness.referenceVersion,
          delivery: "package",
          output: ".",
        },
        hookArtifacts,
        support: claudeAgentPluginProjector.profiles[0]!.components,
        onUnsupported: "error",
      });
      expect(plan.issues).toEqual([]);
      const pluginDir = join(dir, "plugin");
      for (const artifact of plan.files) {
        const path = join(pluginDir, artifact.path);
        await mkdir(join(path, ".."), { recursive: true });
        await writeFile(path, artifact.contents, { mode: artifact.mode });
      }
      // The drives' environment, with the API on a refused loopback port. With
      // the inherited environment the validator reached api.anthropic.com; on
      // a refused port its one request fails at once, which no assertion here
      // depends on (exit 0 in under a second on 2.1.238 and 2.1.329,
      // .capture/network-egress). The scripted model server is not used: it
      // would record the unscripted request as an error.
      const validation = await runLaunched(
        await claudeLaunch(projectDir, "claude-validate"),
        "claude",
        ["plugin", "validate", "--strict", pluginDir],
        {
          cwd: projectDir,
          extra: claudeSettings({ baseUrl: `http://127.0.0.1:${await freePort()}` }),
          timeoutMs: 30_000,
        },
      );
      expect(validation.code, validation.stdout + validation.stderr).toBe(0);

      const server = await startModelPlayback("anthropic-messages", "rewrite", [
        { kind: "tool", toolName: "projection_echo" },
        { kind: "text", text: "projection complete" },
      ]);
      try {
        // A config folder of its own: without one the projected plugin ran
        // against the account's ~/.claude, its settings and plugins included.
        const result = await runLaunched(
          await claudeLaunch(projectDir),
          "claude",
          [
            "-p",
            "/projection-probe",
            "--model",
            "hooknostic-playback",
            "--plugin-dir",
            pluginDir,
            "--dangerously-skip-permissions",
            // Room for a wait: the first request can precede the stdio server's
            // connection, and the playback then spends a turn waiting for it.
            "--max-turns",
            "4",
          ],
          {
            cwd: projectDir,
            timeoutMs: 90_000,
            extra: claudeSettings({ baseUrl: server.baseUrl, tracePath: hookBuild.tracePath }),
          },
        );
        expect(result.code, result.stdout + result.stderr).toBe(0);
        expect(server.errors).toEqual([]);
        expect(JSON.stringify(server.requests)).toContain("HOOKNOSTIC_SKILL_DISCOVERY_MARKER");
        const environment = JSON.parse(await readFile(join(pluginDir, "mcp-environment.json"), "utf8"));
        expect(normalize(environment.pluginRoot)).toBe(pluginDir);
        expect(normalize(environment.cwd)).toBe(join(pluginDir, "mcp-working-dir"));
        expect(environment.pluginData).toBeTypeOf("string");
        expect(environment.argv).toEqual([environment.pluginData]);
        expect(transports.counts.http).toBeGreaterThan(0);
        expect(transports.counts.sseGet).toBeGreaterThan(0);
        expect(transports.counts.ssePost).toBeGreaterThan(0);
        expect(await readFile(hookBuild.tracePath, "utf8")).toContain('"event":"prompt.before"');
      } finally {
        await Promise.all([server.close(), transports.close()]);
      }
    },
    120_000,
  );

  // Watch later clients with a verified package. Passing playback alone
  // never extends the range the compiler accepts.
  const bridgeClient = playbackVersion ?? adapter?.harness.referenceVersion;
  for (const client of ["claude", "codex"] as const) {
    const claude = client === "claude";
    const events = adapter?.sessionBridge?.events;
    const session = claude ? driveClaudeBridge : driveBridge;
    const stop = claude ? driveClaudeStopBridge : driveStopBridge;
    const mixed = "beside native session and prompt hooks";
    const codexTitle = "across installs, resume, delegation and update";
    const starts = events?.SessionStart?.nativeCompanion;
    const stops = events?.Stop?.nativeCompanion;
    const together = starts?.validatedOn.filter((a) => stops?.validatedOn.some((b) => b.version === a.version));
    for (const [title, drive, records, arg] of [
      [
        `SessionStart ${claude ? "on startup and fork, not resume or delegation" : codexTitle}`,
        session,
        events?.SessionStart?.validatedOn,
        false,
      ],
      [`SessionStart ${mixed}`, session, starts?.validatedOn, true],
      [
        `Stop ${claude ? "with one follow-up across plugins, resume, delegation and update" : codexTitle}`,
        stop,
        events?.Stop?.validatedOn,
        false,
      ],
      [`Stop ${mixed}`, stop, stops?.validatedOn, true],
      ["commands beside native turn.stop with independent continuations", driveCompanions, together, client],
    ] as const) {
      const builds = records?.map((record) => record.version).sort(semver.compare);
      it.skipIf(
        adapter?.id !== client ||
          !builds?.[0] ||
          !bridgeClient ||
          !semver.valid(bridgeClient) ||
          semver.lt(bridgeClient, builds[0]),
      )(
        `${claude ? "Claude " : ""}hosts translated ${title}`,
        async () => {
          const run = await mkdtemp(join(tmpdir(), "hooknostic-bridge-"));
          tempDirs.push(run);
          const project = join(run, "project");
          await mkdir(project);
          const options = { run, exe: client, runLaunched, startModelPlayback };
          const probe = claude
            ? await claudeProbe({ ...options, launch: await claudeLaunch(project) })
            : await codexProbe({ ...options, launch: codexLaunch(project), playbackQuiet });
          expect(probe.version.split(" ").at(claude ? 0 : -1)).toBe(bridgeClient);
          await drive(probe, builds!.find((v) => v === bridgeClient) ?? builds!.at(-1), arg);
        },
        claude ? 180_000 : 240_000,
      );
    }
  }

  // The Codex half of the same claim the Claude lane above establishes, and the
  // reason no paid probe is needed for it: `.capture/codex-native-mcp` already
  // recorded that the native route binds neither variable and that a declared
  // `cwd: "."` reaches the plugin root, so what is left to show is that a real
  // installed plugin starts its server THROUGH the generated launcher and that
  // both variables arrive. CODEX_HOME keeps the install off the contributor's
  // own configuration (.capture/codex-isolated-home).
  it.skipIf(adapter?.id !== "codex")(
    "starts a projected MCP server through the generated launcher",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "hooknostic-codex-projection-"));
      tempDirs.push(dir);
      const portable = join(dir, "portable");
      const marketplace = join(dir, "marketplace");
      const pluginSource = join(marketplace, "plugins", "projection-playback");
      const projectDir = join(dir, "project");
      await mkdir(projectDir, { recursive: true });
      // Its own CODEX_HOME, HOME and the rest, beside the project (codexLaunch).
      const launch = codexLaunch(projectDir);
      const codexHome = launch.values["CODEX_HOME"]!;
      await mkdir(join(portable, "mcp-working-dir"), { recursive: true });
      await writeFile(join(portable, "mcp-working-dir/README.md"), "MCP working directory fixture.\n");
      await mkdir(join(portable, "skills/projection-probe"), { recursive: true });
      await writeFile(
        join(portable, "plugin.json"),
        JSON.stringify({
          $schema: AGENT_PLUGIN_MANIFEST_SCHEMA,
          name: "projection-playback",
          version: "1.0.0",
          description: "No-spend Agent Plugin projection playback fixture.",
        }),
      );
      await writeFile(
        join(portable, "skills/projection-probe/SKILL.md"),
        "---\nname: projection-probe\ndescription: Exercise projected plugin discovery.\n---\nHOOKNOSTIC_SKILL_DISCOVERY_MARKER\n",
      );
      await writeFile(
        join(portable, "mcp.json"),
        JSON.stringify({
          $schema: AGENT_PLUGIN_MCP_SCHEMA,
          mcpServers: {
            projection: {
              type: "stdio",
              command: "node",
              // ${PLUGIN_DATA} in argv is the shape this route used to drop
              // outright; the launcher expands it and creates the directory.
              args: ["${PLUGIN_ROOT}/plugin-mcp-env-fixture.mjs", "${PLUGIN_DATA}"],
              env: { CAPTURE_PATH: "${PLUGIN_ROOT}/mcp-environment.json" },
              cwd: "./mcp-working-dir",
            },
          },
        }),
      );
      await writeFile(join(portable, "plugin-mcp-env-fixture.mjs"), await readFile(PluginMcpEnvFixturePath));
      const loaded = await loadAgentPlugin({ root: portable });
      expect(loaded.issues.filter((issue) => issue.severity === "error")).toEqual([]);

      // From the binary under test, not from `referenceVersion`: plugin mode is
      // established only from 0.153.2 and the reference version predates it, so
      // this lane has to say what it actually ran against. Reading it also
      // keeps a version literal out of the test.
      const reported = await runLaunched(launch, "codex", ["--version"], { timeoutMs: 30_000 });
      const installedVersion = /(\d+\.\d+\.\d+)/.exec(reported.stdout)?.[1];
      expect(installedVersion, reported.stdout + reported.stderr).toBeTypeOf("string");
      const target = {
        id: "codex",
        version: installedVersion!,
        delivery: "package" as const,
        output: ".",
      };
      const resolved = resolveAgentPluginProjection(target, codexAgentPluginProjector);
      // Below the plugin-hooks range this adapter declines every component, so
      // there is no projection to install and nothing this lane can establish.
      if (process.env["HOOKNOSTIC_REQUIRE_PACKAGE"] === "1") {
        requirePackageSupport(resolved.matrix?.["agent-plugin.mcp.stdio"]?.level);
      }
      if (resolved.matrix?.["agent-plugin.mcp.stdio"]?.level === "unsupported") return;
      const plan = await codexAgentPluginProjector.project(loaded.package!, {
        target,
        // Hooks are not what this lane establishes, and an empty set keeps it
        // independent of a plugin-mode artifact build.
        hookArtifacts: [],
        support: resolved.matrix!,
        onUnsupported: "error",
      });
      expect(plan.issues).toEqual([]);
      for (const artifact of plan.files) {
        await mkdir(join(pluginSource, artifact.path, ".."), { recursive: true });
        await writeFile(join(pluginSource, artifact.path), artifact.contents);
      }
      // A marketplace.json at the marketplace ROOT is rejected; it is read from
      // .agents/plugins/ (.capture/codex-agent-plugin).
      await mkdir(join(marketplace, ".agents", "plugins"), { recursive: true });
      await writeFile(
        join(marketplace, ".agents", "plugins", "marketplace.json"),
        JSON.stringify({
          name: "hooknostic-projection-playback",
          owner: { name: "Hooknostic contributors" },
          plugins: [{ name: "projection-playback", version: "1.0.0", source: "./plugins/projection-playback" }],
        }),
      );

      const added = await runLaunched(
        launch,
        "codex",
        ["plugin", "marketplace", "add", ...playbackQuiet.codexArgs, marketplace],
        { timeoutMs: 60_000 },
      );
      expect(added.code, added.stdout + added.stderr).toBe(0);
      // The qualified form is mandatory: a bare name is rejected.
      const installed = await runLaunched(
        launch,
        "codex",
        ["plugin", "add", ...playbackQuiet.codexArgs, "projection-playback@hooknostic-projection-playback"],
        { timeoutMs: 60_000 },
      );
      expect(installed.code, installed.stdout + installed.stderr).toBe(0);
      const installRoot = join(codexHome, "plugins/cache/hooknostic-projection-playback/projection-playback/1.0.0");

      // The launcher derives PLUGIN_DATA from the home directory, the launch's
      // own: otherwise every run leaves a directory in the contributor's real
      // home, and the assertion below could only check "non-empty".
      const homeDir = launch.values["HOME"]!;
      const pluginData = join(homeDir, ".hooknostic", "plugin-data", "projection-playback");

      const server = await startModelPlayback("openai-responses", "rewrite");
      try {
        await runLaunched(launch, "git", ["init"], { timeoutMs: 30_000 });
        const result = await runLaunched(
          launch,
          "codex",
          [
            "exec",
            "hello",
            "--skip-git-repo-check",
            "--color",
            "never",
            ...playbackQuiet.codexArgs,
            "-c",
            'model="hooknostic-playback"',
            "-c",
            'model_provider="hooknostic_playback"',
            "-c",
            'approval_policy="never"',
            "-c",
            'sandbox_mode="danger-full-access"',
            "-c",
            'model_providers.hooknostic_playback.name="Hooknostic Playback"',
            "-c",
            `model_providers.hooknostic_playback.base_url=${tomlLiteral(`${server.baseUrl}/v1`)}`,
            "-c",
            'model_providers.hooknostic_playback.wire_api="responses"',
            "-c",
            "model_providers.hooknostic_playback.requires_openai_auth=false",
            "-c",
            "model_providers.hooknostic_playback.request_max_retries=0",
            "-c",
            "model_providers.hooknostic_playback.stream_max_retries=0",
            "-c",
            `projects={${tomlLiteral(projectDir)}={trust_level=${tomlLiteral("trusted")}}}`,
          ],
          { timeoutMs: 120_000 },
        );
        expect(result.code, result.stdout + result.stderr).toBe(0);
      } finally {
        await server.close();
      }

      const environment = JSON.parse(await readFile(join(installRoot, "mcp-environment.json"), "utf8"));
      // Both variables arrive, absolute, in a subprocess the harness binds
      // neither for.
      expect(normalize(environment.pluginRoot)).toBe(normalize(installRoot));
      // Outside the version-scoped install root, so an upgrade cannot discard it.
      expect(normalize(environment.pluginData)).toBe(normalize(pluginData));
      expect(environment.pluginData.startsWith(installRoot)).toBe(false);
      // ${PLUGIN_DATA} in argv reached the server expanded, not literal.
      expect(environment.argv).toEqual([environment.pluginData]);
      // The declared cwd is honoured through the launcher, not lost to it.
      expect(normalize(environment.cwd)).toBe(normalize(join(installRoot, "mcp-working-dir")));
    },
    240_000,
  );

  // The OpenCode half of the same claim. Unlike Codex there is no install
  // command: `delivery: "package"` emits an npm package, and a project names
  // its DIRECTORY in `opencode.json`'s `plugin` array -- no registry
  // publication, nothing copied into the repository.
  //
  // Driven at `delivery: "package"` because that is the only delivery the
  // projector ever sees: `build.ts` runs it under
  // `config.targets[id].delivery === "package"` and nowhere else, project
  // components going through `adapter.projectComponents` instead (covered by
  // the repository-local integration drive above). This cell previously passed
  // `delivery: "project"` and wrote the plan into `.opencode/plugins/`, a
  // combination no build produces; it only worked while both deliveries
  // emitted the same project-tree fragment.
  //
  // What the package route adds over that fragment, and what this establishes:
  // OpenCode loads exactly the module `exports["./server"]` names, and the
  // generated entry re-exports BOTH plugins from it -- so an injector reached
  // through one re-export still resolves ${PLUGIN_ROOT} to the nested package.
  it.skipIf(adapter?.id !== "opencode")(
    "loads a projected npm package named by path and starts its MCP server",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "hooknostic-opencode-projection-"));
      tempDirs.push(dir);
      const portable = join(dir, "portable");
      const projectDir = join(dir, "project");
      await mkdir(projectDir, { recursive: true });
      await mkdir(join(portable, "mcp-working-dir"), { recursive: true });
      await writeFile(join(portable, "mcp-working-dir/README.md"), "MCP working directory fixture.\n");
      await mkdir(join(portable, "skills/projection-probe"), { recursive: true });
      await writeFile(
        join(portable, "plugin.json"),
        JSON.stringify({
          $schema: AGENT_PLUGIN_MANIFEST_SCHEMA,
          name: "projection-playback",
          version: "1.0.0",
          description: "No-spend Agent Plugin projection playback fixture.",
        }),
      );
      await writeFile(
        join(portable, "skills/projection-probe/SKILL.md"),
        "---\nname: projection-probe\ndescription: Exercise projected plugin discovery.\n---\nHOOKNOSTIC_SKILL_DISCOVERY_MARKER\n",
      );
      await writeFile(
        join(portable, "mcp.json"),
        JSON.stringify({
          $schema: AGENT_PLUGIN_MCP_SCHEMA,
          mcpServers: {
            projection: {
              type: "stdio",
              command: "node",
              args: ["${PLUGIN_ROOT}/plugin-mcp-env-fixture.mjs", "${PLUGIN_DATA}"],
              env: { CAPTURE_PATH: "${PLUGIN_ROOT}/mcp-environment.json" },
              cwd: "./mcp-working-dir",
            },
          },
        }),
      );
      await writeFile(join(portable, "plugin-mcp-env-fixture.mjs"), await readFile(PluginMcpEnvFixturePath));
      const loaded = await loadAgentPlugin({ root: portable });
      expect(loaded.issues.filter((issue) => issue.severity === "error")).toEqual([]);

      const target = {
        id: "opencode",
        version: process.env["HOOKNOSTIC_PLAYBACK_VERSION"] ?? adapter!.harness.referenceVersion,
        delivery: "package" as const,
        output: ".",
      };
      const plan = await opencodeAgentPluginProjector.project(loaded.package!, {
        target,
        hookArtifacts: [],
        support: resolveAgentPluginProjection(target, opencodeAgentPluginProjector).matrix!,
        onUnsupported: "error",
      });
      expect(plan.issues).toEqual([]);
      // Deliberately OUTSIDE the project directory: a package is named by path,
      // not discovered by a scan, so nothing about this route requires the
      // output to live in the repository it serves.
      const packageDir = join(dir, "plugin-package");
      for (const directory of plan.directories ?? []) {
        await mkdir(join(packageDir, directory), { recursive: true });
      }
      for (const artifact of plan.files) {
        await mkdir(join(packageDir, artifact.path, ".."), { recursive: true });
        await writeFile(join(packageDir, artifact.path), artifact.contents);
      }
      // The entry OpenCode resolves must be the one the manifest names, and it
      // must re-export both plugins -- asserted here rather than left implicit
      // in a passing run, so a regression to a bare module says what broke.
      const manifest = JSON.parse(await readFile(join(packageDir, "package.json"), "utf8"));
      expect(manifest.exports["./server"]).toBe("./index.js");
      const entry = await readFile(join(packageDir, manifest.exports["./server"]), "utf8");
      expect(entry).toContain("HooknosticComponents");
      // This drive projects with no hook artifacts, so the hook half must be
      // ABSENT from the entry. Re-exporting a module the build never produced
      // throws on import and takes the whole plugin down -- skills and MCP
      // servers included -- which is the one way this route fails silently
      // enough to look like "the plugin just did not load".
      expect(entry).not.toContain("HooknosticPlugin");

      // Its homes beside the project (openCodeLaunch). The launcher derives
      // PLUGIN_DATA from HOME, as for the Codex lane, so a test must not leave
      // a directory in the contributor's real home.
      const launch = laneOpenCodeLaunch(projectDir);
      const homeDir = launch.values["HOME"]!;
      const pluginData = join(homeDir, ".hooknostic", "plugin-data", "projection-playback");

      const server = await startModelPlayback("openai-chat", "rewrite");
      try {
        await runLaunched(launch, "git", ["init"], { timeoutMs: 30_000 });
        recordProfileLimit(selected === "opencode-v2" ? "opencode-v2" : "opencode-v1", projectDir);
        await prepareOpenCodePluginDependency(
          projectDir,
          process.env["HOOKNOSTIC_PLAYBACK_VERSION"] ?? adapter!.harness.referenceVersion,
        );
        // Absolute because the package sits outside the project, which is the
        // point: this route names a directory, it does not scan for one.
        await writeOpenCodeProviderConfig(projectDir, server.baseUrl, {
          plugin: [packageDir.replaceAll("\\", "/")],
        });
        // The isolation every other OpenCode drive uses (runLaunched): without
        // it the run links to whatever OpenCode launched the test.
        const result = await runLaunched(
          launch,
          "opencode",
          ["run", "hello", "--model", "playback/hooknostic-playback"],
          {
            timeoutMs: 180_000,
            extra: { ...playbackQuiet.opencodeV1Env, PWD: projectDir },
          },
        );
        expect(result.code, result.stdout + result.stderr).toBe(0);
        expect(server.errors).toEqual([]);
        await expectIsolatedOpenCodeStore(projectDir);
      } finally {
        await server.close();
      }

      const packageRoot = join(packageDir, "package");
      const environment = JSON.parse(await readFile(join(packageRoot, "mcp-environment.json"), "utf8"));
      // The nested author package, not the package root the entry sits in, is
      // ${PLUGIN_ROOT} -- resolved from the injector's own import.meta.url
      // after the entry re-exported it.
      expect(normalize(environment.pluginRoot)).toBe(normalize(packageRoot));
      // A user-level directory, so rebuilding the package output is not an
      // "update" that resets a server's state.
      expect(normalize(environment.pluginData)).toBe(normalize(pluginData));
      // By path, not by text: the launch's homes are in `<project>.homes`, beside
      // the project, whose name starts with the project's.
      expect(isInsidePath(packageDir, environment.pluginData)).toBe(false);
      expect(isInsidePath(projectDir, environment.pluginData)).toBe(false);
      expect(environment.argv).toEqual([environment.pluginData]);
      expect(normalize(environment.cwd)).toBe(normalize(join(packageRoot, "mcp-working-dir")));
    },
    300_000,
  );

  // OpenCode runs the args object it handed over and ignores a reassigned
  // output.args (verified live on 1.18.18), so a replacement that is not a
  // plain object cannot take effect. The shim used to assign it anyway: the
  // original call ran unreported, even under onHookError: block. It is
  // refused at dispatch as HN401 now, so under block the call does not run.
  it.skipIf(adapter?.id !== "opencode")(
    "blocks the original call when a rewrite it cannot write is refused under onHookError: block",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "hooknostic-unwritable-opencode-"));
      tempDirs.push(dir);
      const build = await buildPlaybackArtifact(adapter!, dir, { onHookError: "block" });
      await runInstalledHarness(build, "rewrite", { effects: ["unwritable-rewrite"] });

      expect(await traceEvents(build.tracePath)).toContain("tool.before");
      expect(await readFile(join(dir, "hooknostic-tool.txt"), "utf8").catch(() => null)).toBeNull();
    },
    300_000,
  );

  // Codex's capability matrix resolves by version and ignores mode, so a
  // plugin-mode build advertises the deny and rewrite channels that every other
  // effect drive verifies through `.codex/hooks.json` instead. ADR-0011's sixth
  // amendment forbids treating one route's evidence as another's, and the only
  // plugin-boundary evidence was that a marker command ran -- not that its
  // response was honoured. This drives the same two effects through an
  // INSTALLED plugin.
  it.skipIf(adapter?.id !== "codex").each([
    [
      "denies a tool call",
      "block" as const,
      async (projectDir: string) => {
        await expect(access(join(projectDir, "hooknostic-blocked.txt"))).rejects.toMatchObject({
          code: "ENOENT",
        });
      },
    ],
    [
      "rewrites a tool input",
      "rewrite" as const,
      async (projectDir: string) => {
        expect(await readFile(join(projectDir, "hooknostic-tool.txt"), "utf8")).toBe("hooknostic-rewritten");
      },
    ],
  ])(
    "%s through an installed plugin",
    async (_label, scenario, verifyEffect) => {
      const dir = await mkdtemp(join(tmpdir(), "hooknostic-codex-plugin-effect-"));
      tempDirs.push(dir);
      const marketplace = join(dir, "marketplace");
      const pluginSource = join(marketplace, "plugins", "harness-playback");
      const projectDir = join(dir, "project");
      await mkdir(projectDir, { recursive: true });
      // Its own CODEX_HOME, HOME and the rest, beside the project (codexLaunch).
      const launch = codexLaunch(projectDir);

      // Plugin mode is established only from 0.153.2 and `referenceVersion`
      // predates it, so the build is targeted at the binary actually under test.
      const reported = await runLaunched(launch, "codex", ["--version"], { timeoutMs: 30_000 });
      const installedVersion = /(\d+\.\d+\.\d+)/.exec(reported.stdout)?.[1];
      expect(installedVersion, reported.stdout + reported.stderr).toBeTypeOf("string");
      let build: Awaited<ReturnType<typeof buildPlaybackArtifact>>;
      try {
        build = await buildPlaybackArtifact(adapter!, pluginSource, {
          delivery: "package",
          version: installedVersion!,
        });
      } catch (error) {
        if (process.env["HOOKNOSTIC_REQUIRE_PACKAGE"] === "1") throw error;
        // Below the plugin-hooks range the adapter refuses to generate at all,
        // which is the honest outcome on an older binary rather than a failure.
        expect((error as Error).message).toContain("requires harness");
        return;
      }

      await mkdir(join(marketplace, ".agents", "plugins"), { recursive: true });
      await writeFile(
        join(marketplace, ".agents", "plugins", "marketplace.json"),
        JSON.stringify({
          name: "hooknostic-effect-playback",
          owner: { name: "Hooknostic contributors" },
          plugins: [{ name: "harness-playback", version: "1.0.0", source: "./plugins/harness-playback" }],
        }),
      );
      const added = await runLaunched(
        launch,
        "codex",
        ["plugin", "marketplace", "add", ...playbackQuiet.codexArgs, marketplace],
        { timeoutMs: 60_000 },
      );
      expect(added.code, added.stdout + added.stderr).toBe(0);
      const installed = await runLaunched(
        launch,
        "codex",
        ["plugin", "add", ...playbackQuiet.codexArgs, "harness-playback@hooknostic-effect-playback"],
        { timeoutMs: 60_000 },
      );
      expect(installed.code, installed.stdout + installed.stderr).toBe(0);

      const server = await startModelPlayback("openai-responses", scenario);
      try {
        await runLaunched(launch, "git", ["init"], { timeoutMs: 30_000 });
        const result = await runLaunched(
          launch,
          "codex",
          [
            "exec",
            "-",
            "--skip-git-repo-check",
            "--dangerously-bypass-hook-trust",
            "--color",
            "never",
            ...playbackQuiet.codexArgs,
            "-c",
            'model="hooknostic-playback"',
            "-c",
            'model_provider="hooknostic_playback"',
            "-c",
            'approval_policy="never"',
            "-c",
            'sandbox_mode="danger-full-access"',
            "-c",
            'model_providers.hooknostic_playback.name="Hooknostic Playback"',
            "-c",
            `model_providers.hooknostic_playback.base_url=${tomlLiteral(`${server.baseUrl}/v1`)}`,
            "-c",
            'model_providers.hooknostic_playback.wire_api="responses"',
            "-c",
            "model_providers.hooknostic_playback.requires_openai_auth=false",
            "-c",
            "model_providers.hooknostic_playback.request_max_retries=0",
            "-c",
            "model_providers.hooknostic_playback.stream_max_retries=0",
            "-c",
            `projects={${tomlLiteral(projectDir)}={trust_level=${tomlLiteral("trusted")}}}`,
          ],
          {
            input: playbackPrompt(scenario),
            timeoutMs: 120_000,
            extra: { HOOKNOSTIC_PLAYBACK_TRACE: build.tracePath },
          },
        );
        expect(result.code, result.stdout + result.stderr).toBe(0);
        expect(server.errors).toEqual([]);
      } finally {
        await server.close();
      }

      // The effect, not merely the invocation: the hook fired through the
      // plugin boundary AND its write channel was honoured.
      expect(await traceEvents(build.tracePath)).toContain("tool.before");
      await verifyEffect(projectDir);
    },
    300_000,
  );

  it.skipIf(adapter?.id !== "pi")(
    "syncs a project skill and hook into pi's native discovery paths",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "hooknostic-pi-sync-playback-"));
      tempDirs.push(dir);
      const projectDir = join(dir, "project");
      const skillDir = join(projectDir, "skills", "sync-probe");
      await mkdir(skillDir, { recursive: true });
      await writeFile(
        join(skillDir, "SKILL.md"),
        "---\nname: sync-probe\ndescription: hooknostic-sync-skill-visible\n---\n\nProject skill playback.\n",
      );
      await mkdir(join(projectDir, "skills/manual-probe"), { recursive: true });
      await mkdir(join(projectDir, ".git"), { recursive: true });
      await writeFile(join(projectDir, "skills/manual-probe/SKILL.md"), piManualSkill);
      await writeFile(
        join(projectDir, "hooks.ts"),
        `import { definePlugin, hook, updateShell } from "@hooknostic/sdk";
export default definePlugin({ name: "pi-sync-playback", hooks: [
  hook("tool.before", { id: "rewrite", capabilities: { "tool.before.input.replace": "required" },
    async run(event) {
      const command = event.tool.shell?.command;
      if (command?.includes("hooknostic-original"))
        return updateShell({ command: command.replace("hooknostic-original", "hooknostic-rewritten") });
    } })
] });
`,
      );
      const configPath = join(projectDir, "hooknostic.config.ts");
      await writeFile(
        configPath,
        `export default ${JSON.stringify({
          project: { root: "." },
          entry: "./hooks.ts",
          components: { skills: ["./skills"] },
          targets: {
            pi: {
              adapter: "pi",
              version: adapter!.harness.referenceVersion,
              delivery: "project",
              output: ".hooknostic/artifacts/pi",
            },
          },
        })};\n`,
      );
      const options = {
        configPath,
        registry: defaultAdapterRegistry(),
        evaluate: { alias: { "@hooknostic/sdk": fileURLToPath(new URL("../../sdk/src/index.ts", import.meta.url)) } },
      };
      const synced = await runProject({ ...options, command: "sync" });
      expect(synced.ok, JSON.stringify(synced.diagnostics)).toBe(true);
      expect(synced.changes).toContain(".pi/extensions/hooknostic.js");
      expect(await readFile(join(projectDir, ".pi/skills/sync-probe/SKILL.md"), "utf8")).toContain(
        "hooknostic-sync-skill-visible",
      );
      expect((await runProject({ ...options, command: "verify" })).ok).toBe(true);

      const server = await startModelPlayback("openai-chat", "rewrite");
      const launch = piLaunch(projectDir, dir);
      try {
        const provider = await writePiProviderExtension(projectDir, server.baseUrl);
        const result = await runLaunched(
          launch,
          "pi",
          [
            "--provider",
            "hooknostic-playback",
            "--model",
            "hooknostic-playback",
            "-e",
            provider,
            "--approve",
            "--no-session",
            "-p",
            "Write the requested marker with the shell tool.",
          ],
          { timeoutMs: 90_000 },
        );
        expect(result.code, result.stdout + result.stderr).toBe(0);
        expect(server.errors).toEqual([]);
        expect(JSON.stringify(server.requests)).toContain("hooknostic-sync-skill-visible");
        expect(await readFile(join(projectDir, "hooknostic-tool.txt"), "utf8")).toBe("hooknostic-rewritten");
        await assertPiExplicitSkill(launch, provider, {}, server);
      } finally {
        await server.close();
      }
    },
    180_000,
  );

  for (const installRoute of ["local-path", "npm-coordinate"] as const) {
    it.skipIf(adapter?.id !== "pi")(
      `loads projected package skills and honours its hook through ${installRoute} installation`,
      async () => {
        const dir = await mkdtemp(join(tmpdir(), `hooknostic-pi-${installRoute}-playback-`));
        tempDirs.push(dir);
        const packageDir = join(dir, "projected");
        const sourceDir = join(dir, "source");
        const projectDir = join(dir, "consumer");
        await mkdir(join(sourceDir, "skills", "playback-skill"), { recursive: true });
        await mkdir(join(projectDir, ".git"), { recursive: true });
        await mkdir(join(sourceDir, "skills/manual-probe"), { recursive: true });
        await writeFile(join(sourceDir, "skills/manual-probe/SKILL.md"), piManualSkill);
        await writeFile(
          join(sourceDir, "plugin.json"),
          JSON.stringify({ $schema: AGENT_PLUGIN_MANIFEST_SCHEMA, name: "pi-playback", version: "1.0.0" }),
        );
        await writeFile(
          join(sourceDir, "skills", "playback-skill", "SKILL.md"),
          "---\nname: playback-skill\ndescription: hooknostic-package-skill-available\n---\n\nPlayback skill body.\n",
        );
        const loaded = await loadAgentPlugin({ root: sourceDir });
        expect(loaded.issues.filter((issue) => issue.severity === "error")).toEqual([]);
        expect(loaded.package).toBeDefined();
        expect(loaded.package!.skills.map((skill) => skill.name).sort(), JSON.stringify(loaded.issues)).toEqual([
          "manual-probe",
          "playback-skill",
        ]);
        const build = await buildPlaybackArtifact(adapter!, packageDir, { delivery: "package" });
        const projector = adapter!.agentPluginProjector!;
        const target = {
          id: "pi",
          delivery: "package" as const,
          version: adapter!.harness.referenceVersion,
          output: packageDir,
        };
        const plan = await projector.project(loaded.package!, {
          target,
          hookArtifacts: [
            { path: "hooknostic.js", contents: await readFile(build.runtimePath, "utf8") },
            { path: "package.json", contents: await readFile(join(packageDir, "package.json"), "utf8") },
          ],
          support: resolveAgentPluginProjection(target, projector).matrix!,
          onUnsupported: "error",
        });
        expect(plan.issues).toEqual([]);
        for (const file of plan.files) {
          const dest = join(packageDir, file.path);
          await mkdir(join(dest, ".."), { recursive: true });
          await writeFile(dest, file.contents);
        }
        const manifest = JSON.parse(await readFile(join(packageDir, "package.json"), "utf8")) as {
          name: string;
          version: string;
        };
        let registry: Awaited<ReturnType<typeof startRegistry>> | undefined;
        let installSource = packageDir;
        if (installRoute === "npm-coordinate") {
          // In a launch of its own, npm's and pnpm's inherited settings dropped:
          // `pnpm pack` reads no cache, so none is set back (packageToolSettings).
          const packed = await runLaunched(
            packageToolLaunch(packageDir, "pnpm"),
            "pnpm",
            ["pack", "--pack-destination", dir],
            {
              timeoutMs: 60_000,
              extra: packageToolSettings("pnpm"),
            },
          );
          expect(packed.code, packed.stdout + packed.stderr).toBe(0);
          const tarball = (await readdir(dir)).find((name) => name.endsWith(".tgz"));
          expect(tarball).toBeDefined();
          registry = await startRegistry(manifest, await readFile(join(dir, tarball!)));
          installSource = `npm:${manifest.name}@${manifest.version}`;
        }
        const launch = piLaunch(projectDir, dir);
        const env: Record<string, string | undefined> = {
          ...(registry === undefined
            ? {}
            : {
                // An existing npm cache can skip the tarball request we assert below.
                npm_config_cache: join(dir, "npm-cache"),
                npm_config_registry: `${registry.baseUrl}/`,
                npm_config_audit: "false",
                npm_config_fund: "false",
                npm_config_update_notifier: "false",
              }),
        };
        const server = await startModelPlayback("openai-chat", "rewrite");
        try {
          const install = await runLaunched(launch, "pi", ["install", "-l", "--approve", installSource], {
            timeoutMs: 90_000,
            extra: env,
          });
          expect(install.code, install.stdout + install.stderr).toBe(0);
          if (registry !== undefined) {
            expect(registry.requests).toContainEqual({ method: "GET", path: `/${manifest.name}` });
            expect(registry.requests).toContainEqual({ method: "GET", path: "/fixture.tgz" });
            expect(registry.requests.every((request: { method: string }) => request.method === "GET")).toBe(true);
          }
          const provider = await writePiProviderExtension(projectDir, server.baseUrl);
          const run = await runLaunched(
            launch,
            "pi",
            [
              "--provider",
              "hooknostic-playback",
              "--model",
              "hooknostic-playback",
              "-e",
              provider,
              "--approve",
              "--no-session",
              "-p",
              playbackPrompt("rewrite"),
            ],
            {
              timeoutMs: 90_000,
              extra: {
                ...env,
                HOOKNOSTIC_PLAYBACK_TRACE: build.tracePath,
                HOOKNOSTIC_PLAYBACK_EFFECTS: "rewrite",
              },
            },
          );
          expect(run.code, run.stdout + run.stderr).toBe(0);
          expect(server.errors).toEqual([]);
          expect(JSON.stringify(server.requests)).toContain("hooknostic-package-skill-available");
          expect(await readFile(join(projectDir, "hooknostic-tool.txt"), "utf8")).toBe("hooknostic-rewritten");
          expect(await traceEvents(build.tracePath)).toContain("tool.before");
          await assertPiExplicitSkill(launch, provider, { ...env, HOOKNOSTIC_PLAYBACK_TRACE: build.tracePath }, server);
        } finally {
          await server.close();
          await registry?.close();
        }
      },
      180_000,
    );
  }

  // A projected package's MCP servers: the generated hooknostic-mcp.js
  // registers them, stdio through the launcher (.capture/pi-mcp). A package's
  // text is never expanded, so the arguments and the header must arrive as
  // written although pi expands $NAME, ${NAME}, !command and ~/ itself.
  for (const installRoute of ["local-path", "npm-coordinate"] as const) {
    it.skipIf(adapter?.id !== "pi")(
      `registers projected package MCP servers and reaches them through codemode (${installRoute})`,
      async () => {
        const dir = await mkdtemp(join(tmpdir(), `hooknostic-pi-mcp-${installRoute}-`));
        tempDirs.push(dir);
        const packageDir = join(dir, "projected");
        const sourceDir = join(dir, "source");
        const projectDir = join(dir, "consumer");
        const capturePath = join(dir, "mcp-environment.json");
        const header = "!literal ${HOOKNOSTIC_PLAYBACK_REMOTE_HEADER} $tail";
        await mkdir(sourceDir, { recursive: true });
        await mkdir(join(projectDir, ".git"), { recursive: true });
        await writeFile(join(sourceDir, "plugin-mcp-env-fixture.mjs"), await readFile(PluginMcpEnvFixturePath));
        await writeFile(
          join(sourceDir, "plugin.json"),
          JSON.stringify({ $schema: AGENT_PLUGIN_MANIFEST_SCHEMA, name: "pi-mcp-playback", version: "1.0.0" }),
        );
        const transports = await startProjectionMcpTransports();
        await writeFile(
          join(sourceDir, "mcp.json"),
          JSON.stringify({
            $schema: AGENT_PLUGIN_MCP_SCHEMA,
            mcpServers: {
              pkgProbe: {
                type: "stdio",
                command: "node",
                args: [
                  "${PLUGIN_ROOT}/plugin-mcp-env-fixture.mjs",
                  "${PLUGIN_DATA}",
                  "pi",
                  "$literal-arg",
                  "~/tilde-arg",
                ],
                env: { CAPTURE_PATH: capturePath },
              },
              pkgHttp: {
                type: "streamable-http",
                url: transports.httpUrl,
                // pi's resolver drops a header spelled __proto__ (piHeaders).
                headers: { Authorization: header, ["__proto__"]: "proto-header" },
              },
            },
          }),
        );
        const loaded = await loadAgentPlugin({ root: sourceDir });
        expect(loaded.issues.filter((issue) => issue.severity === "error")).toEqual([]);
        const build = await buildPlaybackArtifact(adapter!, packageDir, { delivery: "package" });
        const projector = adapter!.agentPluginProjector!;
        const target = {
          id: "pi",
          delivery: "package" as const,
          version: adapter!.harness.referenceVersion,
          output: packageDir,
        };
        const plan = await projector.project(loaded.package!, {
          target,
          hookArtifacts: [
            { path: "hooknostic.js", contents: await readFile(build.runtimePath, "utf8") },
            { path: "package.json", contents: await readFile(join(packageDir, "package.json"), "utf8") },
          ],
          support: resolveAgentPluginProjection(target, projector).matrix!,
          onUnsupported: "error",
        });
        expect(plan.issues).toEqual([]);
        expect(plan.summary.omissions).toEqual([]);
        for (const file of plan.files) {
          const dest = join(packageDir, file.path);
          await mkdir(join(dest, ".."), { recursive: true });
          await writeFile(dest, file.contents);
        }
        const manifest = JSON.parse(await readFile(join(packageDir, "package.json"), "utf8")) as {
          name: string;
          version: string;
        };
        let registry: Awaited<ReturnType<typeof startRegistry>> | undefined;
        let installSource = packageDir;
        if (installRoute === "npm-coordinate") {
          // In a launch of its own, npm's and pnpm's inherited settings dropped:
          // `pnpm pack` reads no cache, so none is set back (packageToolSettings).
          const packed = await runLaunched(
            packageToolLaunch(packageDir, "pnpm"),
            "pnpm",
            ["pack", "--pack-destination", dir],
            {
              timeoutMs: 60_000,
              extra: packageToolSettings("pnpm"),
            },
          );
          expect(packed.code, packed.stdout + packed.stderr).toBe(0);
          const tarball = (await readdir(dir)).find((name) => name.endsWith(".tgz"));
          registry = await startRegistry(manifest, await readFile(join(dir, tarball!)));
          installSource = `npm:${manifest.name}@${manifest.version}`;
        }
        const launch = piLaunch(projectDir, dir);
        const env: Record<string, string | undefined> = {
          // Set, so a client that expanded the package's header would change it.
          HOOKNOSTIC_PLAYBACK_REMOTE_HEADER: "expanded-header",
          ...(registry === undefined
            ? {}
            : {
                npm_config_cache: join(dir, "npm-cache"),
                npm_config_registry: `${registry.baseUrl}/`,
                npm_config_audit: "false",
                npm_config_fund: "false",
                npm_config_update_notifier: "false",
              }),
        };
        const server = await startModelPlayback("openai-chat", "rewrite", [
          {
            kind: "tool",
            toolName: "codemode",
            arguments: {
              code: "await tools.mcp__pkgProbe__projection_echo({});\nreturn await tools.mcp__pkgHttp__http_probe({});",
            },
          },
          { kind: "text", text: "MCP servers reached; standing down now." },
        ]);
        try {
          const install = await runLaunched(launch, "pi", ["install", "-l", "--approve", installSource], {
            timeoutMs: 90_000,
            extra: env,
          });
          expect(install.code, install.stdout + install.stderr).toBe(0);
          const provider = await writePiProviderExtension(projectDir, server.baseUrl);
          const run = await runLaunched(
            launch,
            "pi",
            [
              "--provider",
              "hooknostic-playback",
              "--model",
              "hooknostic-playback",
              "-e",
              provider,
              "--approve",
              "--no-session",
              "-p",
              "Reach the package's MCP servers through codemode, then reply.",
            ],
            { timeoutMs: 90_000, extra: { ...env, HOOKNOSTIC_PLAYBACK_TRACE: build.tracePath } },
          );
          expect(run.code, run.stdout + run.stderr).toBe(0);
          expect(server.errors).toEqual([]);
          const environment = JSON.parse(await readFile(capturePath, "utf8")) as {
            pluginRoot: string;
            pluginData: string;
            argv: string[];
          };
          // PLUGIN_ROOT is the copied author package, wherever pi installed it.
          expect(basename(environment.pluginRoot)).toBe("package");
          expect(await readFile(join(environment.pluginRoot, "plugin-mcp-env-fixture.mjs"), "utf8")).toBe(
            await readFile(PluginMcpEnvFixturePath, "utf8"),
          );
          expect(isAbsolute(environment.pluginData)).toBe(true);
          expect(normalize(environment.pluginData).startsWith(normalize(environment.pluginRoot))).toBe(false);
          expect(environment.argv).toEqual([environment.pluginData, "pi", "$literal-arg", "~/tilde-arg"]);
          expect(transports.received.authorizations).toContain(header);
          // Every request carried the declared text, none an expansion of it.
          expect(new Set(transports.received.authorizations)).toEqual(new Set([header]));
          expect(transports.received.protoHeaders.length).toBeGreaterThan(0);
          expect(new Set(transports.received.protoHeaders)).toEqual(new Set(["proto-header"]));
          const trace = await readFile(build.tracePath, "utf8");
          expect(trace).toContain('"toolNativeName":"mcp__pkgProbe__projection_echo"');
          expect(trace).toContain('"toolNativeName":"mcp__pkgHttp__http_probe"');
          expect(trace).toContain('"toolKind":"mcp"');
        } finally {
          await server.close();
          await transports.close();
          await registry?.close();
        }
      },
      180_000,
    );
  }

  // Code Mode. gpt-5.6-luna and most current catalog models advertise
  // tool_mode "code_mode_only": the model's only shell path is one `exec`
  // custom tool whose JavaScript calls `tools.exec_command`. The outer `exec`
  // never reaches a hook; each nested call does, as `Bash`/`command`
  // (.capture/codex-code-mode). This drives a `match: { kind: "shell" }` guard
  // -- generated native matcher included -- through that path and checks the
  // effect, not the invocation. The minimum version is the captured record's,
  // which `referenceVersion` predates: the ordinary lane skips these, and the
  // dedicated gate (scripts/verify-code-mode.mjs) installs that build and sets
  // HOOKNOSTIC_REQUIRE_CODE_MODE so a skip there is a failure instead.
  it.skipIf(adapter?.id !== "codex").for([
    ["denies", "block"],
    ["rewrites", "rewrite"],
  ] as const)(
    "%s a nested exec_command inside a Code Mode exec",
    { timeout: 240_000 },
    async ([, scenario], context) => {
      const baseline = codeModeReferenceVersion(adapter!) as string;
      const reported = await reportedVersion("codex");
      const installedVersion = /(\d+\.\d+\.\d+)/.exec(reported.stdout)?.[1];
      expect(installedVersion, reported.stdout + reported.stderr).toBeTypeOf("string");
      if (semver.lt(installedVersion!, baseline)) {
        const reason = `Code Mode hook dispatch is captured from ${baseline}; installed ${installedVersion}`;
        if (process.env["HOOKNOSTIC_REQUIRE_CODE_MODE"] === "1") throw new Error(reason);
        context.skip(reason);
      }

      const dir = await mkdtemp(join(tmpdir(), `hooknostic-codex-code-mode-${scenario}-`));
      tempDirs.push(dir);
      // Targeted at the binary under test so the generator emits its native
      // PreToolUse matcher, which is what a shell guard on this build ships.
      const build = await buildPlaybackArtifact(adapter!, dir, { version: installedVersion!, shellMatch: true });
      const hooksJson = JSON.parse(await readFile(join(dir, ".codex/hooks.json"), "utf8")) as {
        hooks: { PreToolUse: { matcher?: string }[] };
      };
      expect(hooksJson.hooks.PreToolUse[0]?.matcher, "the drive must exercise a generated matcher").toBeTypeOf(
        "string",
      );
      const catalog = join(dir, "model-catalog.json");
      await writeFile(catalog, JSON.stringify({ models: [playbackModelInfo({ tool_mode: "code_mode_only" })] }));

      // Asserted inside `verify` so a failure carries the drive's hook-process
      // report (runCodexPlayback), which names why a guard did not answer.
      await runInstalledHarness(build, scenario, {
        modelCatalog: catalog,
        script: [{ kind: "code", disposition: scenario }, { kind: "text" }],
        verify: async ({ server }) => {
          // Code Mode was actually in force: the model was offered `exec` and no
          // direct exec_command, so no direct call can have satisfied the drive.
          const offered = (
            server.requests.find((request) => Array.isArray((request as { tools?: unknown }).tools)) as {
              tools: { type?: string; name?: string }[];
            }
          ).tools.map((tool) => `${tool.type}:${tool.name}`);
          expect(offered).toContain("custom:exec");
          expect(offered).not.toContain("function:exec_command");

          if (scenario === "block") {
            await expect(access(join(dir, "hooknostic-blocked.txt"))).rejects.toMatchObject({ code: "ENOENT" });
          } else {
            expect(await readFile(join(dir, "hooknostic-tool.txt"), "utf8")).toBe("hooknostic-rewritten");
          }
          const toolBefore = (await readFile(build.tracePath, "utf8"))
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line) as { event: string; toolKind?: string; toolNativeName?: string })
            .filter((entry) => entry.event === "tool.before");
          expect(toolBefore).toEqual([expect.objectContaining({ toolKind: "shell", toolNativeName: "Bash" })]);
        },
      });
    },
  );

  // Native onFailure (ADR-0039, 2026-12-08 amendment; .capture/hook-on-failure).
  // Under onHookError "block" the generator also asks the harness to block when
  // the hook PROCESS fails, not only a handler inside it. From the build the
  // profile's live-probe record names, the drive breaks the PreToolUse entry's
  // runtime path after the build, so its process exits 1 before Hooknostic
  // runs: the call must be blocked, with the harness's own failure message on
  // the model side, while the default build lets it run (the control). Older
  // builds ignore the key, so there the drive checks the other half of the
  // emission rule: a block build's hooks still load and deny.
  it.skipIf(adapter?.id !== "claude" && adapter?.id !== "codex")(
    "blocks a call whose hook process fails under onHookError block",
    { timeout: 240_000 },
    async () => {
      const reported = await reportedVersion(adapter!.id);
      const installed = /(\d+\.\d+\.\d+)/.exec(reported.stdout)?.[1];
      expect(installed, reported.stdout + reported.stderr).toBeTypeOf("string");
      const marker = (dir: string, name: string) => readFile(join(dir, name), "utf8").catch(() => null);

      if (semver.lt(installed!, onFailureBaseline(adapter!))) {
        const dir = await mkdtemp(join(tmpdir(), `hooknostic-onfailure-tolerance-${adapter!.id}-`));
        tempDirs.push(dir);
        const build = await buildPlaybackArtifact(adapter!, dir, { onHookError: "block" });
        expect(await nativeHandler(dir, "PreToolUse"), "the build must emit the switch").toMatchObject({
          onFailure: "block",
        });
        await runInstalledHarness(build, "block", {
          verify: async () => {
            expect(await marker(dir, "hooknostic-blocked.txt"), "a block build's deny did not apply").toBeNull();
          },
        });
        return;
      }

      for (const policy of ["block", "continue"] as const) {
        const dir = await mkdtemp(join(tmpdir(), `hooknostic-onfailure-${policy}-${adapter!.id}-`));
        tempDirs.push(dir);
        const build = await buildPlaybackArtifact(adapter!, dir, { onHookError: policy });
        const handler = await breakNativeHandler(dir, "PreToolUse");
        expect(handler.onFailure, `onHookError ${policy}`).toBe(policy === "block" ? "block" : undefined);
        let requests: readonly unknown[] = [];
        let output = "";
        await runInstalledHarness(build, "rewrite", {
          // The broken PreToolUse never reaches the trace, which both drives
          // otherwise require; the marker and the model side are the evidence.
          requireAgentRequest: false,
          capture: (raw) => {
            output = `${raw.stdout}\n${raw.stderr}`;
          },
          verify: async ({ server }) => {
            requests = server.requests;
          },
        });
        const contents = requestContents(requests);
        if (policy === "block") {
          expect(await marker(dir, "hooknostic-tool.txt"), `call ran although its hook failed:\n${output}`).toBeNull();
          const message =
            adapter!.id === "claude"
              ? 'blocking because onFailure is "block"'
              : "configured to block continuation on failure";
          expect(
            contents.some((text) => text.includes(message)),
            `the model was not told why: ${JSON.stringify(contents.slice(-10), null, 2)}`,
          ).toBe(true);
        } else {
          expect(await marker(dir, "hooknostic-tool.txt"), `default build did not fail open:\n${output}`).toBe(
            "hooknostic-original",
          );
        }
      }
    },
  );

  // Monitor. Claude runs a Monitor call's `command` as a background watch. A
  // `match: { kind: "shell" }` guard's generated matcher names Monitor, so the
  // hook gets Monitor's own input, where a rewrite applies and a deny holds;
  // under `Bash|PowerShell` it got a Bash-named copy whose rewrite Claude
  // ignored (.capture/claude-hook-surface). The minimum version is the
  // captured record's: on the reference build, under this lane's traffic
  // settings, Monitor is not offered, so the ordinary lane skips these.
  it.skipIf(adapter?.id !== "claude").for([
    ["denies", "block"],
    ["rewrites", "rewrite"],
  ] as const)(
    "%s a Monitor command through the generated shell matcher",
    { timeout: 240_000 },
    async ([, scenario], context) => {
      const baseline = adapter!
        .supportedHarnessVersions()
        .flatMap(
          (range) =>
            adapter!.capabilities({ id: adapter!.id, version: range, delivery: "project", output: "." }).profilesUsed,
        )
        .flatMap((profile) => profile.source.validatedOn)
        .find(
          (record) =>
            record.method === "captured" && record.artifact === "fixtures/claude/2.1/pre-tool-monitor.input.json",
        )?.version;
      expect(baseline, "the Monitor capture record").toBeTypeOf("string");
      const reported = await reportedVersion("claude");
      const installedVersion = /(\d+\.\d+\.\d+)/.exec(reported.stdout)?.[1];
      expect(installedVersion, reported.stdout + reported.stderr).toBeTypeOf("string");
      if (semver.lt(installedVersion!, baseline!)) {
        context.skip(`Monitor hook dispatch is captured from ${baseline}; installed ${installedVersion}`);
      }

      const dir = await mkdtemp(join(tmpdir(), `hooknostic-claude-monitor-${scenario}-`));
      tempDirs.push(dir);
      const build = await buildPlaybackArtifact(adapter!, dir, { shellMatch: true });
      const hooksJson = JSON.parse(await readFile(join(build.artifactDir, "hooks/hooks.json"), "utf8")) as {
        hooks: { PreToolUse: { matcher?: string }[] };
      };
      expect(hooksJson.hooks.PreToolUse[0]?.matcher, "the drive must exercise the generated matcher").toBe(
        "Bash|Monitor|PowerShell",
      );
      const command =
        scenario === "block"
          ? `node -e "require('node:fs').writeFileSync('hooknostic-blocked.txt','unexpected-execution')"`
          : `node -e "require('node:fs').writeFileSync('hooknostic-tool.txt','hooknostic-original')"`;
      await runInstalledHarness(build, scenario, {
        // Monitor's required keys, as its 2.1.337 schema declares them.
        script: [
          {
            kind: "tool",
            toolName: "Monitor",
            arguments: { description: "Playback marker watch", timeout_ms: 60_000, command },
          },
          { kind: "text" },
        ],
        verify: async () => {
          if (scenario === "block") {
            await expect(access(join(dir, "hooknostic-blocked.txt"))).rejects.toMatchObject({ code: "ENOENT" });
          } else {
            expect(await readFile(join(dir, "hooknostic-tool.txt"), "utf8")).toBe("hooknostic-rewritten");
          }
          const toolBefore = (await readFile(build.tracePath, "utf8"))
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line) as { event: string; toolKind?: string; toolNativeName?: string })
            .filter((entry) => entry.event === "tool.before");
          expect(toolBefore).toEqual([expect.objectContaining({ toolKind: "shell", toolNativeName: "Monitor" })]);
        },
      });
    },
  );

  it("drives the fixture MCP tool through the generated production artifact", async () => {
    const dir = await mkdtemp(join(tmpdir(), `hooknostic-mcp-${adapter!.id}-`));
    tempDirs.push(dir);
    const build = await buildPlaybackArtifact(adapter!, dir);
    await runInstalledHarness(build, "rewrite", {
      ...(adapter!.id === "codex" ? { effects: ["prevent-stop-once"] } : {}),
      mcpServerPath: McpFixtureServerPath,
      // Codex discovers stdio MCP servers after the first agent turn. Its stop
      // hook drives a second turn; Claude and OpenCode have the fixture tool
      // before the first response.
      script:
        adapter!.id === "pi"
          ? // pi's default exposure: the model reaches the tool through codemode,
            // whose nested call reaches tool hooks (.capture/pi-mcp).
            [
              {
                kind: "tool",
                toolName: "codemode",
                arguments: { code: "return await tools.mcp__hooknostic_fixture__hooknostic_echo({});" },
              },
              { kind: "text", text: "MCP output received; standing down now." },
            ]
          : adapter!.id === "codex"
            ? [
                { kind: "text", text: "I will call the echo tool on the next step." },
                { kind: "tool", toolName: "hooknostic_echo" },
                { kind: "text", text: "MCP output received; standing down now." },
              ]
            : [
                { kind: "tool", toolName: "hooknostic_echo" },
                { kind: "text", text: "MCP output received; standing down now." },
              ],
    });
    const trace = await readFile(build.tracePath, "utf8");
    expect(trace, `fixture MCP tool did not reach the artifact: ${trace}`).toContain('"toolKind":"mcp"');
    expect(trace).toContain('"event":"tool.before"');
    expect(trace).toContain('"event":"tool.after"');
    if (adapter!.id === "pi") {
      // pi states the split on the result of a tool its MCP extension
      // registered, which the generated extension reads from pi.getAllTools();
      // a tool_call states nothing (.capture/pi-mcp).
      const mcpEntries = trace
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { event: string; toolKind?: string; toolMcp?: unknown })
        .filter((entry) => entry.toolKind === "mcp")
        .map(({ event, toolMcp }) => ({ event, toolMcp }));
      expect(mcpEntries).toEqual([
        { event: "tool.before", toolMcp: undefined },
        { event: "tool.after", toolMcp: { server: "hooknostic_fixture", tool: "hooknostic_echo" } },
      ]);
    }
  });

  // From 1.0.106 Copilot's preToolUse and postToolUse carry the model's tool
  // call id, and the profiles holding those builds rate
  // tool.before/tool.after.correlation.toolCallId exact; the shim built for
  // such a build reads it. Two calls in one turn, the model giving each its own
  // id: each call's tool.before and tool.after must carry that call's id. Gated
  // on the profile rating for the build under test; the reference build
  // predates it, so this runs when the lane verifies a newer build, against an
  // artifact built for that build.
  it.skipIf(
    adapter?.id !== "copilot" ||
      playbackVersion === undefined ||
      !copilotCapabilityProfiles.some(
        (profile) =>
          profile.fields?.["tool.before.correlation.toolCallId"]?.level === "exact" &&
          rangeCoversVersion(profile.range, playbackVersion),
      ),
  )("carries each tool call's own id on its tool.before and tool.after", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-tool-call-id-"));
    tempDirs.push(dir);
    const build = await buildPlaybackArtifact(adapter!, dir, { version: playbackVersion! });
    await runInstalledHarness(build, "rewrite", {
      script: [
        { kind: "tool", disposition: "rewrite", callId: "call_hkn_first" },
        { kind: "tool", disposition: "rewrite", callId: "call_hkn_second" },
        { kind: "text" },
      ],
    });
    const trace = (await readFile(build.tracePath, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { event: string; toolCallId?: string });
    const ids = (event: string) => trace.filter((entry) => entry.event === event).map((entry) => entry.toolCallId);
    expect(ids("tool.before")).toEqual(["call_hkn_first", "call_hkn_second"]);
    expect(ids("tool.after")).toEqual(["call_hkn_first", "call_hkn_second"]);
  });

  // Watch newer builds too, without widening the checked range. The reference
  // build predates portable execution. The drive checks the actual wire inputs
  // for drift as well as observing the decisions and contexts by effect.
  const direct = adapter?.directAgentPlugin;
  const version = playbackVersion ?? adapter?.harness.referenceVersion;
  const mixed = direct?.nativeCompanions?.find((group) => !group.requires && !group.requiresNative);
  const withStop = direct?.nativeCompanions?.find((group) => group.requires === "Stop");
  const nativeStop = direct?.nativeCompanions?.find(
    (group) => group.requiresNative?.length === 1 && group.requiresNative.includes("turn.stop"),
  );
  const nativePair = direct?.nativeCompanions?.find(
    (group) => group.requiresNative?.includes("prompt.before") && group.requiresNative.includes("turn.stop"),
  );
  for (const { label, profile, named, ...options } of [
    { label: "re-exported", profile: direct, named: false },
    { label: "native and authored", profile: mixed, named: true },
    ...["session", "stop", "both"].map((mode) => ({
      label: `Stop with native companion ${mode}`,
      profile: withStop,
      named: true,
      stopCompanion: mode,
      withoutPortableStop: false,
    })),
    ...["stop", "both"].map((mode) => ({
      label: `native ${mode === "both" ? "session and stop" : "stop"} without portable Stop`,
      profile: nativeStop,
      named: true,
      stopCompanion: mode,
      withoutPortableStop: true,
    })),
    ...["pair", "full"].map((mode) => ({
      label: `native prompt and stop ${mode === "full" ? "with" : "without"} native session`,
      profile: nativePair,
      named: true,
      probeNativeStop: mode,
    })),
  ]) {
    const directBuilds = profile?.validatedOn.map((record) => record.version).sort(semver.compare);
    const directFloor = directBuilds?.[0];
    for (const route of ["dir", "local", "git"]) {
      it.skipIf(
        adapter?.id !== "copilot" ||
          !directFloor ||
          !version ||
          !semver.valid(version) ||
          semver.lt(version, directFloor),
      )(
        `executes ${label} Agent Plugins hooks once across plugins, resume and update (${route})`,
        { timeout: 240_000 },
        async () => {
          const run = await mkdtemp(join(tmpdir(), "hooknostic-portable-"));
          tempDirs.push(run);
          await drivePortableCopilot({
            run,
            exe: "copilot",
            route,
            ...options,
            // On a later watch build, run the newest verified package without
            // pretending the compiler already has evidence for that client.
            ...(named ? { namedVersion: directBuilds!.find((v) => v === version) ?? directBuilds!.at(-1) } : {}),
            playback: { playbackLaunch, runLaunched, startModelPlayback },
          });
        },
      );
    }
  }

  // From 1.0.111 Copilot delivers userPromptSubmitted additionalContext from
  // every hook, and the profile holding those builds rates
  // prompt.before.context.add exact, lowered to it. 1.0.110 delivered only the
  // last of two hooks' contexts, so the drive runs a second, native hook beside
  // the generated one and needs both. Gated on the profile rating for the
  // build under test, not on the encoder, so a wrong encoding fails here
  // instead of skipping. The reference build predates it: this runs when the
  // lane verifies a newer build, against an artifact built for that build.
  it.skipIf(
    adapter?.id !== "copilot" ||
      playbackVersion === undefined ||
      !copilotCapabilityProfiles.some(
        (profile) =>
          profile.matrix["prompt.before.context.add"]?.level === "exact" &&
          rangeCoversVersion(profile.range, playbackVersion),
      ),
  )("delivers prompt.before context as native additionalContext beside another hook's", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-promptctx-native-"));
    tempDirs.push(dir);
    const { artifactDir, project } = nativePromptContextLayout(dir);
    const build = await buildPlaybackArtifact(adapter!, artifactDir, { version: playbackVersion! });
    await mkdir(join(project, ".github", "hooks"), { recursive: true });
    const second = join(dir, "second-prompt-hook.mjs");
    await writeFile(
      second,
      'for await (const _ of process.stdin);\nprocess.stdout.write(JSON.stringify({ additionalContext: "hooknostic-second-prompt-hook" }));\n',
    );
    await writeFile(
      join(project, ".github", "hooks", "second.json"),
      JSON.stringify({
        version: 1,
        hooks: { userPromptSubmitted: [{ type: "command", exec: process.execPath, args: [second], timeoutSec: 30 }] },
      }),
    );
    initScratchRepository(project, dir);
    let recordedRequests: readonly unknown[] = [];
    await runInstalledHarness(build, "rewrite", {
      harnessCwd: project,
      effects: ["context-add"],
      verify: async ({ server }) => {
        recordedRequests = server.requests;
      },
    });
    // The native channel appends one system reminder after the prompt holding
    // every hook's context (.capture/copilot/README.md); the emulation would
    // append the generated hook's context bare.
    const reminders = requestContents(recordedRequests).flatMap((text) =>
      [...text.matchAll(/<system_reminder>([\s\S]*?)<\/system_reminder>/g)].map((match) => match[1]!),
    );
    expect(
      reminders.some(
        (reminder) =>
          reminder.includes("hooknostic-context [prompt.before]") && reminder.includes("hooknostic-second-prompt-hook"),
      ),
      `both hooks' prompt context did not arrive in one system reminder: ${JSON.stringify(
        requestContents(recordedRequests)
          .filter((text) => text.includes("prompt"))
          .slice(0, 3),
        null,
        2,
      )}`,
    ).toBe(true);
  });

  // Copilot also runs a repository's .claude/settings.json hooks, as shell
  // strings that ignore `args`, so Hooknostic's Claude entry would fail closed
  // on every shell call there. The non-numeric timeoutSec the Claude project
  // integration writes makes Copilot drop the file's whole hooks field
  // (.capture/copilot/README.md, ADR-0033). Both halves are pinned here, on the
  // build under test, so a newer build that changes either fails harness-watch.
  it.skipIf(adapter?.id !== "copilot")(
    "keeps Hooknostic's Claude project entry from running while Copilot still reads .claude/settings.json",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "hooknostic-copilot-claude-settings-"));
      tempDirs.push(dir);
      // The artifact in `dir`, the launch's project, so each session's own
      // project folder below it is inside the launch (assertPlaybackLaunch).
      const build = await buildPlaybackArtifact(adapter!, dir);
      // The entry exactly as the Claude project integration writes it.
      const manifest = {
        path: "hooks/hooks.json",
        contents: JSON.stringify({
          hooks: {
            PreToolUse: [{ matcher: "Bash|PowerShell", hooks: [{ type: "command", command: "node", timeout: 10 }] }],
          },
        }),
      };
      const generated = claudeAdapter().projectIntegration!(
        [manifest],
        ".hooknostic/artifacts/claude",
        "hooknostic.config.ts",
      ).entries.find((entry) => entry.key.join(".") === "hooks.PreToolUse")!.value;
      // A hand-written hook in the same file, as a project's own would be.
      const sibling = { hooks: [{ type: "command", command: "node claude-sibling.mjs" }] };
      const run = async (name: string, hooks: Record<string, unknown>) => {
        const project = join(dir, name);
        await mkdir(join(project, ".claude"), { recursive: true });
        await writeFile(
          join(project, "claude-sibling.mjs"),
          'import { writeFileSync } from "node:fs";\nwriteFileSync("claude-sibling-ran.txt", "ran");\n',
        );
        await writeFile(join(project, ".claude/settings.json"), JSON.stringify({ hooks }, null, 2));
        initScratchRepository(project, dir);
        let contents: string[] = [];
        await runInstalledHarness(build, "rewrite", {
          harnessCwd: project,
          verify: async ({ server }) => {
            contents = requestContents(server.requests);
          },
        });
        return {
          siblingRan: await access(join(project, "claude-sibling-ran.txt")).then(
            () => true,
            () => false,
          ),
          denied: contents.filter((text) => text.includes('preToolUse hook from "repo settings"')),
        };
      };

      const control = await run("control", { SessionStart: [sibling] });
      expect(
        control.siblingRan,
        "Copilot ran no .claude/settings.json hook: the exclusion guard may no longer be needed (ADR-0033)",
      ).toBe(true);
      const guarded = await run("guarded", { PreToolUse: [generated], SessionStart: [sibling] });
      expect(guarded.denied, "Copilot ran Hooknostic's Claude entry and failed the shell call closed").toEqual([]);
      expect(
        guarded.siblingRan,
        "Copilot kept the settings file's hooks beside the guarded entry: the guard no longer drops them",
      ).toBe(false);
      // One shell call per run, and both completed: the guarded one too.
      const completed = (await traceEvents(build.tracePath)).filter((event) => event === "tool.after");
      expect(completed.length, "a scripted shell call did not complete").toBeGreaterThanOrEqual(2);
    },
    240_000,
  );

  // Claude takes a replacement only in each tool's own output shape and gives
  // the model the original otherwise (.capture/claude-hook-outputs). The
  // shell drive (tool-after-output-replace) covers Bash's stdout; these cover
  // the MCP string path and the shaped Read path through the production artifact.
  it.skipIf(adapter?.id !== "claude").for([
    ["an MCP tool's", "mcp"],
    ["a text Read's", "read"],
  ] as const)("replaces %s output with the generated artifact", async ([, tool]) => {
    const dir = await mkdtemp(join(tmpdir(), `hooknostic-outputreplace-claude-${tool}-`));
    tempDirs.push(dir);
    const build = await buildPlaybackArtifact(adapter!, dir);
    const seed = join(dir, "hooknostic-read-seed.txt");
    await writeFile(seed, "hooknostic-original-file-content\n");
    let recordedRequests: readonly unknown[] = [];
    await runInstalledHarness(build, "rewrite", {
      effects: [tool === "mcp" ? "replace-mcp-outputs" : "replace-outputs"],
      ...(tool === "mcp" ? { mcpServerPath: McpFixtureServerPath } : {}),
      script: [
        tool === "mcp"
          ? { kind: "tool", toolName: "hooknostic_echo" }
          : { kind: "tool", toolName: "Read", arguments: { file_path: seed } },
        { kind: "text", text: "Output received; standing down now." },
      ],
      verify: async ({ server }) => {
        recordedRequests = server.requests;
      },
    });
    const contents = requestContents(recordedRequests);
    expect(
      contents.some((text) => text.includes("hooknostic-replaced-tool-output")),
      `replaced output missing from model requests: ${JSON.stringify(contents.slice(0, 20), null, 2)}`,
    ).toBe(true);
    const original = tool === "mcp" ? "hooknostic-mcp-tool-output" : "hooknostic-original-file-content";
    expect(
      contents.some((text) => text.includes(original)),
      `the tool's original output reached the model: ${JSON.stringify(contents.slice(0, 20), null, 2)}`,
    ).toBe(false);
  });

  it.skipIf(adapter?.id !== "pi")(
    "replaces a codemode-nested MCP tool's output, structured content included",
    async () => {
      // A codemode script receives an MCP tool's structuredContent, which pi
      // fills with the server's whole result; a {content} replacement drops
      // it, so the script returns the replacement (.capture/pi-mcp,
      // codemode-replace). Only the MCP tool's output is replaced, not the
      // codemode tool's own.
      const dir = await mkdtemp(join(tmpdir(), "hooknostic-mcpreplace-pi-"));
      tempDirs.push(dir);
      const build = await buildPlaybackArtifact(adapter!, dir);
      let recordedRequests: readonly unknown[] = [];
      await runInstalledHarness(build, "rewrite", {
        effects: ["replace-mcp-outputs"],
        mcpServerPath: McpFixtureServerPath,
        script: [
          {
            kind: "tool",
            toolName: "codemode",
            arguments: { code: "return await tools.mcp__hooknostic_fixture__hooknostic_echo({});" },
          },
          { kind: "text", text: "MCP output received; standing down now." },
        ],
        verify: async ({ server }) => {
          recordedRequests = server.requests;
        },
      });
      const trace = await readFile(build.tracePath, "utf8");
      expect(trace, `fixture MCP tool did not reach tool.after: ${trace}`).toMatch(
        /"event":"tool\.after"[^\n]*"toolKind":"mcp"/,
      );
      const contents = requestContents(recordedRequests);
      expect(
        contents.some((text) => text.includes("hooknostic-replaced-tool-output")),
        `replaced MCP output missing from model requests: ${JSON.stringify(contents.slice(0, 20), null, 2)}`,
      ).toBe(true);
      expect(
        contents.some((text) => text.includes("hooknostic-mcp-tool-output")),
        `the fixture's original MCP output reached the model: ${JSON.stringify(contents.slice(0, 20), null, 2)}`,
      ).toBe(false);
    },
  );
});

// --- offline lane guard ------------------------------------------------------
// Without network (scripts/without-network.sh), a run that selects no known
// lane would skip every playback test and pass, as the first CI run of the
// namespaced lanes did when its environment was lost. There, fail instead.
// The predicate is unit-tested in scripts/harness-lanes.test.mjs.
it.runIf(process.env["HOOKNOSTIC_PLAYBACK_NETWORK"] === "none")(
  "selects a known playback lane when run without network",
  () => {
    expect(isKnownLane(selected), "HOOKNOSTIC_PLAYBACK names no known lane").toBe(true);
  },
);

// --- registry gate (ADR-0010) ---------------------------------------------
// The coverage audit in testkit only checks that a capability cell appears in
// some scenario's `covers`. This gate is the other half: every scenario in
// the registry must have an executable drive registered above. A placeholder
// entry — or a deleted drive — fails here instead of reporting phantom
// coverage. Runs even when no harness is selected, so CI always sees it.
it("every scenario in the registry has an executable drive", () => {
  const missing = SCENARIOS.filter((scenario) => !scenarioDrives.has(scenario.id)).map((scenario) => scenario.id);
  expect(missing, `scenarios without a drive: ${missing.join(", ")}`).toEqual([]);
});

// --- drive registrations ---------------------------------------------------

scenarioDrive("lifecycle-observe", async () => {
  const dir = await mkdtemp(join(tmpdir(), `hooknostic-harness-${adapter!.id}-`));
  tempDirs.push(dir);
  const build = await buildPlaybackArtifact(adapter!, dir);
  await runInstalledHarness(build, "rewrite");

  expect(await readFile(join(dir, "hooknostic-tool.txt"), "utf8")).toBe("hooknostic-rewritten");
  const events = await traceEvents(build.tracePath);
  expect(events).toContain("session.start");
  expect(events).toContain("prompt.before");
  expect(events).toContain("tool.before");
  expect(events).toContain("tool.after");
  expect(events).toContain("turn.stop");
  if (adapter!.shimExecution === "command") expect(events).toContain("session.end");

  // ADR-0027: assert every field the adapter claims. Pi reads final-response
  // fields from the settled session branch; its prompt callback has no turn id.
  const trace = (await readFile(build.tracePath, "utf8"))
    .trim()
    .split("\n")
    .map(
      (line) =>
        JSON.parse(line) as {
          event: string;
          lastMessage?: string;
          turnId?: string;
          toolKind?: string;
          shellDialect?: string;
        },
    );
  const prompt = trace.find((entry) => entry.event === "prompt.before");
  const stop = trace.filter((entry) => entry.event === "turn.stop").at(-1);
  if (build.fields.includes("prompt.before.correlation.turnId")) expect(prompt?.turnId).toEqual(expect.any(String));
  else expect(prompt?.turnId).toBeUndefined();
  if (build.fields.includes("turn.stop.lastMessage")) expect(stop?.lastMessage).toBe("playback complete");
  else expect(stop?.lastMessage).toBeUndefined();
  if (build.fields.includes("turn.stop.correlation.turnId")) {
    expect(stop?.turnId).toEqual(expect.any(String));
    if (build.fields.includes("prompt.before.correlation.turnId")) expect(stop?.turnId).toBe(prompt?.turnId);
  } else expect(stop?.turnId).toBeUndefined();

  // Kept for the dialect test below rather than asserted here: this scenario
  // stands for every observable event, and the dialect is none of them.
  lifecycleShellDialects = trace
    .filter((entry) => entry.event === "tool.before" && entry.toolKind === "shell")
    .map((entry) => entry.shellDialect);
});

scenarioDrive("tool-before-block", async () => {
  const dir = await mkdtemp(join(tmpdir(), `hooknostic-block-${adapter!.id}-`));
  tempDirs.push(dir);
  const build = await buildPlaybackArtifact(adapter!, dir);
  await runInstalledHarness(build, "block");

  await expect(access(join(dir, "hooknostic-blocked.txt"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  expect(await traceEvents(build.tracePath)).toContain("tool.before");
});

scenarioDrive("tool-before-rewrite", async () => {
  const dir = await mkdtemp(join(tmpdir(), `hooknostic-rewrite-${adapter!.id}-`));
  tempDirs.push(dir);
  const build = await buildPlaybackArtifact(adapter!, dir);
  await runInstalledHarness(build, "rewrite");

  // The rewrite must reach process execution: the marker file carries the
  // rewritten command's output, not the original's.
  expect(await readFile(join(dir, "hooknostic-tool.txt"), "utf8")).toBe("hooknostic-rewritten");
  expect(await traceEvents(build.tracePath)).toContain("tool.before");
});

scenarioDrive("shell-tool-variants", async () => {
  const dir = await mkdtemp(join(tmpdir(), `hooknostic-shellvariants-${adapter!.id}-`));
  tempDirs.push(dir);
  const build = await buildPlaybackArtifact(adapter!, dir);
  await runInstalledHarness(build, "rewrite");

  // Every shell shape the adapter classifies must be drivable end to end:
  // the rewrite drive already proves the harness's default shell tool; the
  // observe cells ride along every drive, so the trace is the assertion.
  const events = await traceEvents(build.tracePath);
  expect(events).toContain("tool.before");
  expect(events).toContain("tool.after");
});

scenarioDrive(
  "tool-error",
  async () => {
    if (adapter!.id === "pi") {
      // pi rates no error-context channel, so its arm observes only, through
      // the generated extension. tool.error reports a tool that executed: a
      // nonzero exit reaches tool_result with isError and dispatches it. A call
      // pi rejects in schema validation fires neither tool_call nor
      // tool_result, so nothing dispatches, although the model reads the
      // validation error (.capture/pi/README.md, tool failures before execution).
      const executedDir = await mkdtemp(join(tmpdir(), "hooknostic-failure-pi-"));
      tempDirs.push(executedDir);
      const executed = await buildPlaybackArtifact(adapter!, executedDir);
      await runInstalledHarness(executed, "fail");
      expect(await traceEvents(executed.tracePath)).toContain("tool.error");

      const rejectedDir = await mkdtemp(join(tmpdir(), "hooknostic-rejected-pi-"));
      tempDirs.push(rejectedDir);
      const rejected = await buildPlaybackArtifact(adapter!, rejectedDir);
      let rejectedRequests: readonly unknown[] = [];
      await runInstalledHarness(rejected, "fail", {
        // bash takes `command`; `cmd` fails pi's schema validation.
        script: [{ kind: "tool", toolName: "bash", arguments: { cmd: "echo hooknostic-rejected" } }, { kind: "text" }],
        verify: async ({ server }) => {
          rejectedRequests = server.requests;
        },
      });
      const contents = requestContents(rejectedRequests);
      expect(
        contents.some((text) => text.includes('Validation failed for tool "bash"')),
        `the rejected call's validation error is missing from model requests: ${JSON.stringify(contents.slice(-10), null, 2)}`,
      ).toBe(true);
      const events = await traceEvents(rejected.tracePath);
      expect(events).not.toContain("tool.before");
      expect(events).not.toContain("tool.error");
      return;
    }
    if (adapter!.id === "copilot") {
      // A nonzero shell exit is a successful tool result on Copilot (captured:
      // exit 7 produced no postToolUseFailure). A failing `view` does, so the
      // drive scripts that call and then checks the injected error context.
      const dir = await mkdtemp(join(tmpdir(), "hooknostic-failure-copilot-"));
      tempDirs.push(dir);
      const build = await buildPlaybackArtifact(adapter!, dir);
      let recordedRequests: readonly unknown[] = [];
      await runInstalledHarness(build, "fail", {
        effects: ["context-add"],
        script: [
          { kind: "tool", toolName: "view", arguments: { path: join(dir, "missing-file.txt") } },
          { kind: "text" },
        ],
        verify: async ({ server }) => {
          recordedRequests = server.requests;
        },
      });
      expect(await traceEvents(build.tracePath)).toContain("tool.error");
      const contents = requestContents(recordedRequests);
      expect(
        contents.some((text) => text.includes("hooknostic-context [tool.error]")),
        `injected tool.error context missing from model requests: ${JSON.stringify(contents.slice(0, 20), null, 2)}`,
      ).toBe(true);
      return;
    }
    const dir = await mkdtemp(join(tmpdir(), `hooknostic-failure-${adapter!.id}-`));
    tempDirs.push(dir);
    const build = await buildPlaybackArtifact(adapter!, dir);
    let recordedRequests: readonly unknown[] = [];
    await runInstalledHarness(build, "fail", {
      effects: ["context-add"],
      verify: async ({ server }) => {
        recordedRequests = server.requests;
      },
    });

    const events = await traceEvents(build.tracePath);
    expect(events).toContain("tool.error");
    // The scenario covers tool.error.context.add, so the assertion must prove
    // the injected error context reaches the model side — observing the event
    // alone would report the context channel as covered while unexercised.
    const contents = requestContents(recordedRequests);
    expect(
      contents.some((text) => text.includes("hooknostic-context [tool.error]")),
      `injected tool.error context missing from model requests: ${JSON.stringify(contents.slice(0, 20), null, 2)}`,
    ).toBe(true);
  },
  () =>
    adapter?.id === "pi"
      ? cellLevel("tool.error.observe") === undefined
      : (adapter?.id !== "claude" && adapter?.id !== "copilot") || cellLevel("tool.error.context.add") === undefined,
);

scenarioDrive(
  "session-start-context-add",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), `hooknostic-ctxadd-${adapter!.id}-`));
    tempDirs.push(dir);
    const build = await buildPlaybackArtifact(adapter!, dir);
    let recordedRequests: readonly unknown[] = [];
    await runInstalledHarness(build, "rewrite", {
      effects: ["context-add"],
      verify: async ({ server }) => {
        recordedRequests = server.requests;
      },
    });

    // The agent request after session.start must carry the hook's
    // injected context. The walk is protocol-agnostic: any string deep in
    // the recorded request bodies matching the injected marker proves the
    // harness delivered hook context to the model side.
    const contents = requestContents(recordedRequests);
    expect(
      contents.some((text) => text.includes("hooknostic-context [session.start]")),
      `injected session.start context missing from model requests: ${JSON.stringify(contents.slice(0, 20), null, 2)}`,
    ).toBe(true);
  },
  () => cellLevel("session.start.context.add") === undefined,
);

scenarioDrive(
  "prompt-before-context-add",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), `hooknostic-promptctx-${adapter!.id}-`));
    tempDirs.push(dir);
    const build = await buildPlaybackArtifact(adapter!, dir);
    let recordedRequests: readonly unknown[] = [];
    await runInstalledHarness(build, "rewrite", {
      effects: ["context-add"],
      verify: async ({ server }) => {
        recordedRequests = server.requests;
      },
    });

    const contents = requestContents(recordedRequests);
    expect(
      contents.some((text) => text.includes("hooknostic-context [prompt.before]")),
      `injected prompt.before context missing from model requests: ${JSON.stringify(contents.slice(0, 20), null, 2)}`,
    ).toBe(true);
  },
  () => cellLevel("prompt.before.context.add") === undefined,
);

scenarioDrive(
  "model-request-before-context-add",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), `hooknostic-modelreqctx-${adapter!.id}-`));
    tempDirs.push(dir);
    const build = await buildPlaybackArtifact(adapter!, dir);
    let recordedRequests: readonly unknown[] = [];
    await runInstalledHarness(build, "rewrite", {
      effects: ["context-add"],
      verify: async ({ server }) => {
        recordedRequests = server.requests;
      },
    });

    // Unlike the session.start channel, this one fires per model request, so
    // the marker must be present in EVERY recorded request rather than merely
    // somewhere among them -- that per-request presence IS the cell. `some`
    // would pass when only the title-generation request carried the context
    // and the agent request did not, which is the failure worth catching.
    expect(recordedRequests.length, "no model requests were recorded").toBeGreaterThan(0);
    const without = requestsWithoutMarker(
      recordedRequests,
      "hooknostic-context [model.request.before]",
      adapter!.id === "pi" ? "user" : "system",
    );
    expect(
      without,
      `${without.length}/${recordedRequests.length} model requests lacked the injected model.request.before context (indices)`,
    ).toEqual([]);
  },
  () => cellLevel("model.request.before.context.add") === undefined,
);

scenarioDrive(
  "prompt-before-block",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), `hooknostic-promptblock-${adapter!.id}-`));
    tempDirs.push(dir);
    const build = await buildPlaybackArtifact(adapter!, dir);
    let recordedRequests: readonly unknown[] = [];
    await runInstalledHarness(build, "rewrite", {
      effects: ["block-prompt"],
      prompt: "hooknostic-block-this-prompt: then stop.",
      // Blocking the prompt is the success signal; Claude surfaces it as a
      // nonzero exit ("the turn did not start"), a clean stop is fine too.
      expectedExitCodes: [0, 1, 2],
      // The absence of a model request IS the assertion here.
      requireAgentRequest: false,
      verify: async ({ server }) => {
        recordedRequests = server.requests;
      },
    });

    const events = await traceEvents(build.tracePath);
    expect(events).toContain("prompt.before");
    // Blocked before the agent turn: no model request ever carried tools
    // (a blocked prompt means the model is never reached for the turn).
    const agentRequests = recordedRequests.filter(
      (request) =>
        request !== null &&
        typeof request === "object" &&
        Array.isArray((request as Record<string, unknown>)["tools"]) &&
        ((request as Record<string, unknown>)["tools"] as unknown[]).length > 0,
    );
    expect(agentRequests, "blocked prompt still reached the model side").toEqual([]);
    expect(await readFile(join(dir, "hooknostic-tool.txt"), "utf8").catch(() => null)).toBeNull();
  },
  () => cellLevel("prompt.before.block") === undefined,
);

scenarioDrive(
  "tool-before-context-add",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), `hooknostic-toolctx-${adapter!.id}-`));
    tempDirs.push(dir);
    const build = await buildPlaybackArtifact(adapter!, dir);
    let recordedRequests: readonly unknown[] = [];
    await runInstalledHarness(build, "rewrite", {
      effects: ["context-add"],
      verify: async ({ server }) => {
        recordedRequests = server.requests;
      },
    });

    const contents = requestContents(recordedRequests);
    expect(
      contents.some((text) => text.includes("hooknostic-context [tool.before]")),
      `injected tool.before context missing from model requests: ${JSON.stringify(contents.slice(0, 20), null, 2)}`,
    ).toBe(true);
  },
  () => cellLevel("tool.before.context.add") === undefined,
);

scenarioDrive(
  "tool-after-context-add",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), `hooknostic-toolafterctx-${adapter!.id}-`));
    tempDirs.push(dir);
    const build = await buildPlaybackArtifact(adapter!, dir);
    let recordedRequests: readonly unknown[] = [];
    await runInstalledHarness(build, "rewrite", {
      effects: ["context-add"],
      verify: async ({ server }) => {
        recordedRequests = server.requests;
      },
    });

    const contents = requestContents(recordedRequests);
    expect(
      contents.some((text) => text.includes("hooknostic-context [tool.after]")),
      `injected tool.after context missing from model requests: ${JSON.stringify(contents.slice(0, 20), null, 2)}`,
    ).toBe(true);
  },
  () => cellLevel("tool.after.context.add") === undefined,
);

/**
 * A native Copilot agentStop hook: `node <hook> <log> <reason>` logs whether
 * the payload is a subagent's (it carries agentId) and answers decision block
 * with `reason` to a subagent's first agentStop only; an empty reason never
 * blocks. Bounded: a continued subagent stops again with stop_hook_active.
 */
const COPILOT_SUBAGENT_STOP_BLOCK_HOOK = `import { appendFileSync } from "node:fs";
const [log, reason] = process.argv.slice(2);
let raw = "";
for await (const chunk of process.stdin) raw += chunk;
const payload = JSON.parse(raw);
const subagent = typeof payload.agentId === "string";
appendFileSync(log, JSON.stringify({ subagent, active: payload.stop_hook_active === true }) + "\\n");
const answer = reason && subagent && payload.stop_hook_active !== true ? { decision: "block", reason } : {};
process.stdout.write(JSON.stringify(answer) + "\\n");
`;

/**
 * Why Copilot's turn.stop.prevent is approximate. Copilot fires agentStop for
 * the top-level turn, where decision block forces another turn (the drive
 * above), and also when a subagent finishes, with the subagent's agentId,
 * agentType and parentAgentId; the decoder maps both to turn.stop, the
 * subagent's with correlation.agentId set (fixture turn-stop-subagent). A block
 * on the subagent's agentStop is ignored. Two sessions run an explore subagent
 * through `task` with a native agentStop hook: one never blocks (the baseline),
 * the other blocks only the subagent's agentStop. That block must add no turn
 * and its reason must reach no request (.capture/copilot/README.md).
 */
async function copilotSubagentStopBlockWatch(build: Awaited<ReturnType<typeof buildPlaybackArtifact>>, dir: string) {
  const hook = join(dir, "subagent-stop-block-hook.mjs");
  await writeFile(hook, COPILOT_SUBAGENT_STOP_BLOCK_HOOK);
  const reason = `hkn-subagent-stop-block-${Math.random().toString(36).slice(2, 10)}`;
  const session = async (name: string, answer: string) => {
    const project = join(dir, name);
    const log = join(dir, `${name}.log`);
    await mkdir(join(project, ".github", "hooks"), { recursive: true });
    await writeFile(
      join(project, ".github", "hooks", "stop-block.json"),
      JSON.stringify({
        version: 1,
        hooks: { agentStop: [{ type: "command", exec: process.execPath, args: [hook, log, answer], timeoutSec: 30 }] },
      }),
    );
    execSync("git init -q", { cwd: project, env: helperProcessEnv({ scratch: dir }) });
    let requests: readonly unknown[] = [];
    let turns = 0;
    await runInstalledHarness(build, "rewrite", {
      harnessCwd: project,
      // As the agent-subagent drive: the parent runs an explore subagent.
      script: [{ kind: "tool", toolName: "task" }, { kind: "text" }],
      verify: async ({ server }) => {
        requests = server.requests;
        turns = server.turnCount;
      },
    });
    const calls = (await readFile(log, "utf8").catch(() => ""))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { subagent: boolean; active: boolean });
    return { contents: requestContents(requests), turns, calls };
  };
  const baseline = await session("subagent-stop-baseline", "");
  const blocked = await session("subagent-stop-blocked", reason);
  expect(
    blocked.calls.map((call) => call.subagent),
    "agentStop did not fire for both the subagent and the top-level turn",
  ).toEqual(expect.arrayContaining([true, false]));
  expect(
    blocked.contents.filter((text) => text.includes(reason)),
    "a block on a subagent's agentStop reached the model: turn.stop.prevent may now be exact there",
  ).toEqual([]);
  expect(blocked.turns, "a block on a subagent's agentStop added a turn").toBe(baseline.turns);
}

scenarioDrive(
  "stop-prevent",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), `hooknostic-stopprevent-${adapter!.id}-`));
    tempDirs.push(dir);
    const build = await buildPlaybackArtifact(
      adapter!,
      dir,
      adapter!.shimExecution === "command" && playbackVersion !== undefined ? { version: playbackVersion } : {},
    );
    let servedTurns = 0;
    if (adapter!.id === "opencode") {
      // OpenCode's prevent channel is inert under `opencode run` (the process
      // exits at session.idle before the posted turn can start) — the
      // opencode-serve driver lane is the executable form of this scenario
      // (captured: .capture/opencode-client).
      await runOpenCodeServePlayback(build, "rewrite", {
        effects: ["prevent-stop-once"],
        script: [
          { kind: "tool", disposition: "rewrite" },
          { kind: "text", text: "Stop hook active; standing down now." },
        ],
        // Three, not two: the script alone produces the tool call and its
        // completion, so `>= 2` holds whether or not the stop was ever
        // prevented. The third turn is the re-prompt prevention posts, and it
        // is the only served turn that evidences the cell.
        minTurns: 3,
        // The prevented stop is published at session.idle, which follows the
        // scripted text completion. Held until the trace has it so teardown
        // cannot outrun the observable.
        awaitTraceEvent: "turn.stop",
        verify: async ({ server }) => {
          servedTurns = server.turnCount;
        },
      });
    } else {
      await runInstalledHarness(build, "rewrite", {
        effects: ["prevent-stop-once"],
        // Turn 2 completes the tool call. A prevented stop adds a third
        // request; the raw flag bounds this independently of the decoder.
        script: [
          { kind: "tool", disposition: "rewrite" },
          { kind: "text", text: "Stop hook active; standing down now." },
        ],
        verify: async ({ server }) => {
          servedTurns = server.turnCount;
          if (adapter!.shimExecution === "command") {
            const delivered = agentRequests(server.requests).map((request) =>
              requestContents([request]).some((text) => text.includes("stop prevented once by harness playback")),
            );
            expect(delivered, "only the follow-up carries the prevention reason").toEqual([false, false, true]);
            const stops = (await readTrace(build.tracePath)).filter((entry) => entry.event === "turn.stop");
            expect(stops.map((stop) => stop.continuationActive)).toEqual([false, true]);
            expect(build.fields).toContain("turn.stop.continuationActive");
          }
        },
      });
    }

    // The script produces two requests on its own. Pi still checks only
    // that lower bound; the drive table credits it with partial coverage.
    const requiredTurns = adapter!.id === "pi" ? 2 : 3;
    expect(
      servedTurns,
      `stop prevention did not produce an extra model turn (turns served: ${servedTurns}, required: ${requiredTurns})`,
    ).toBeGreaterThanOrEqual(requiredTurns);
    // OpenCode dispatches plugin event callbacks without awaiting their
    // promises. The loopback server can therefore receive turn 2 before the
    // first session.idle callback finishes writing this trace. Wait for the
    // scenario's actual observable instead of treating request arrival as
    // plugin completion. (The serve drive already holds teardown until this
    // event exists -- see DriveOptions.awaitTraceEvent -- so on that lane this
    // re-reads a trace that is already complete.)
    expect(await waitForTraceEvent(build.tracePath, "turn.stop")).toContain("turn.stop");
    // Copilot also fires agentStop, decoded as turn.stop, when a subagent
    // finishes, and ignores a block there: the cell is approximate.
    if (adapter!.id === "copilot") await copilotSubagentStopBlockWatch(build, dir);
  },
  () => cellLevel("turn.stop.prevent") === undefined,
);

scenarioDrive(
  "session-start-notify",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), `hooknostic-sessionnotice-${adapter!.id}-`));
    tempDirs.push(dir);
    const build = await buildPlaybackArtifact(adapter!, dir);
    let recordedRequests: readonly unknown[] = [];
    let driveOutput = "";
    await runInstalledHarness(build, "rewrite", {
      effects: ["session-start-notify"],
      extraArgs: adapter!.id === "claude" ? ["--output-format", "stream-json", "--verbose"] : [],
      verify: async ({ server }) => {
        recordedRequests = server.requests;
      },
      capture: (raw) => {
        driveOutput = raw.stdout + raw.stderr;
      },
    });

    expect(await traceEvents(build.tracePath)).toContain("session.start");
    expect(recordedRequests.length, "no model requests were recorded").toBeGreaterThan(0);
    const contents = requestContents(recordedRequests);
    // The cell's semantic on every lane: whatever the user sees, the model does
    // not. A channel that also fed the model would be addContext.
    expect(
      contents.filter((text) => text.includes("hooknostic-session-notice-marker")),
      "session-start notice reached a model request",
    ).toEqual([]);
    // Headless drives show nothing, as each rationale documents: the TUI half
    // of the cell needs a screen, and is pinned by each harness's .capture
    // probe (ADR-0036). A verbose stream's hook_response row carries the hook's
    // raw stdout and is tracing, not a notice (.capture/claude-output).
    const shown = driveOutput
      .split(/\r?\n/)
      .filter((line) => line.includes("hooknostic-session-notice-marker"))
      .filter((line) => !line.includes('"hook_response"'));
    expect(shown, "session-start notice surfaced in headless output").toEqual([]);
  },
  () => cellLevel("session.start.notify") === undefined,
);

/**
 * A native Copilot hook for the stop-notify watch: `node <hook> <log> <label>
 * <specs.json>` appends its label to the log and prints the label's lines,
 * each LF-terminated as `.capture/copilot/surface-probe.mjs progress` printed
 * them, on its first call and `{}` after, so a stop block cannot loop.
 */
const COPILOT_STOP_WATCH_HOOK = `import { appendFileSync, existsSync, readFileSync } from "node:fs";
const [log, label, specs] = process.argv.slice(2);
for await (const _ of process.stdin);
const seen = existsSync(log) && readFileSync(log, "utf8").split("\\n").includes(label);
appendFileSync(log, label + "\\n");
const lines = seen ? [{}] : JSON.parse(readFileSync(specs, "utf8"))[label];
process.stdout.write(lines.map((line) => JSON.stringify(line) + "\\n").join(""));
`;

/**
 * Copilot's stop-notify inverted watch (ADR-0010 §4), for both cells the
 * scenario covers: agentStop (turn.stop.notify) and subagentStop
 * (agent.stop.notify). The generated hook drops a notify effect, because the
 * cells are unsupported, so its marker cannot show drift. Native entries in
 * the `exec` form Hooknostic generates carry markers of their own, and each
 * event gets a pair of sessions:
 *
 * - The watch session's `progress` entry prints a kept and a temporary
 *   `{"type":"progress"}` line, the hooks reference's user-only channel, then
 *   a stop block. 1.0.123 showed such lines nowhere from an exec entry and
 *   dropped sessionStart's answer after them (.capture/copilot/README.md, Hook
 *   progress lines); the block shows whether the stop's answer is dropped too.
 *   Its `system` entry answers with a systemMessage, which 1.0.101 showed
 *   nowhere.
 * - The control session has the same entries without the progress lines: the
 *   block alone and the same systemMessage sibling, so the progress lines are
 *   the only difference. Its block must take effect, as turn.stop.prevent and
 *   agent.stop.prevent rate it: one more turn, carrying its reason.
 *
 * The subagentStop pair runs an explore subagent through `task`, and registers
 * no agentStop entry: Copilot also fires agentStop when the subagent finishes
 * (carrying agentId, agentType and parentAgentId), and a block there did not
 * keep the subagent going, so an agentStop entry in that session would spend
 * its one block on the subagent. No notice may reach headless output or a
 * model request. A headless drive sees stdout and stderr only; the TUI half is
 * the capture probe's (`surface-probe-pty.mjs progress`).
 */
async function copilotStopNoticeWatch(build: Awaited<ReturnType<typeof buildPlaybackArtifact>>, dir: string) {
  const nonce = Math.random().toString(36).slice(2, 10);
  const marker = (name: string) => `hkn-stop-watch-${nonce}-${name}`;
  const hook = join(dir, "stop-watch-hook.mjs");
  await writeFile(hook, COPILOT_STOP_WATCH_HOOK);
  let offset = 0;
  const session = async (name: string, event: string, specs: Record<string, unknown[]>, subagent: boolean) => {
    const project = join(dir, name);
    const log = join(dir, `${name}.log`);
    const specPath = join(dir, `${name}.specs.json`);
    await mkdir(join(project, ".github", "hooks"), { recursive: true });
    await writeFile(specPath, JSON.stringify(specs));
    const entries = Object.keys(specs).map((label) => ({
      type: "command",
      exec: process.execPath,
      args: [hook, log, label, specPath],
      timeoutSec: 30,
    }));
    await writeFile(
      join(project, ".github", "hooks", "stop-watch.json"),
      JSON.stringify({ version: 1, hooks: { [event]: entries } }),
    );
    execSync("git init -q", { cwd: project, env: helperProcessEnv({ scratch: dir }) });
    let output = "";
    let requests: readonly unknown[] = [];
    let turns = 0;
    await runInstalledHarness(build, "rewrite", {
      harnessCwd: project,
      effects: ["notify"],
      // As the agent-subagent drive: the parent runs an explore subagent.
      ...(subagent ? { script: [{ kind: "tool", toolName: "task" }, { kind: "text" }] as const } : {}),
      capture: (raw) => {
        output = raw.stdout + raw.stderr;
      },
      verify: async ({ server }) => {
        requests = server.requests;
        turns = server.turnCount;
      },
    });
    const fired = await readFile(log, "utf8").then(
      (text) => text.split("\n").filter(Boolean),
      () => [],
    );
    const trace = await readTrace(build.tracePath);
    const stops = trace.slice(offset).filter((entry) => entry.event === "turn.stop" || entry.event === "agent.stop");
    offset = trace.length;
    return { output, contents: requestContents(requests), turns, fired, stops };
  };

  const block = (reason: string) => ({ decision: "block", reason });
  for (const [event, cell, subagent] of [
    ["agentStop", "turn.stop.notify", false],
    ["subagentStop", "agent.stop.notify", true],
  ] as const) {
    const watch = await session(
      `${event}-watch`,
      event,
      {
        progress: [
          { type: "progress", message: marker(`${event}-progress-keep`) },
          { type: "progress", message: marker(`${event}-progress-temp`), temporary: true },
          block(marker(`${event}-after-progress`)),
        ],
        system: [{ systemMessage: marker(`${event}-system`) }],
      },
      subagent,
    );
    const control = await session(
      `${event}-control`,
      event,
      {
        reply: [block(marker(`${event}-reply-only`))],
        system: [{ systemMessage: marker(`${event}-system`) }],
      },
      subagent,
    );
    expect(watch.fired, `the watch's ${event} entries did not run`).toEqual(
      expect.arrayContaining(["progress", "system"]),
    );
    expect(control.fired, `the control's ${event} entries did not run`).toEqual(
      expect.arrayContaining(["reply", "system"]),
    );
    for (const [label, run] of [
      ["watch", watch],
      ["control", control],
    ] as const) {
      for (const name of [`${event}-progress-keep`, `${event}-progress-temp`, `${event}-system`]) {
        expect(
          run.output,
          `${cell} is rated unsupported but a native ${name} notice reached the ${label} session's headless ` +
            `output; revisit the cell with fresh evidence: ${JSON.stringify(run.output.slice(0, 2000))}`,
        ).not.toContain(marker(name));
        expect(
          run.contents.filter((text) => text.includes(marker(name))),
          `a native ${name} notice reached a model request in the ${label} session`,
        ).toEqual([]);
      }
      expect(run.output, "the generated hook's dropped notify marker surfaced").not.toContain(
        "hooknostic-notify-marker",
      );
    }
    // The answer after the progress lines is lost, and the same answer alone
    // takes effect: the progress lines are the difference.
    expect(
      watch.contents.filter((text) => text.includes(marker(`${event}-after-progress`))),
      `the ${event} stop block after progress lines reached the model`,
    ).toEqual([]);
    expect(
      control.contents.some((text) => text.includes(marker(`${event}-reply-only`))),
      `the reply-only ${event} stop block's reason did not reach the model`,
    ).toBe(true);
    expect(control.turns - watch.turns, `turns the reply-only ${event} block forced beyond the watch session's`).toBe(
      1,
    );
    if (subagent) {
      // Both child agentStops report false, even after subagentStop
      // requested more work. Only the latter knows it is a continuation.
      const child = control.stops.filter((stop) => stop.correlationAgentId !== undefined);
      expect(child.map((stop) => [stop.event, stop.rawStopHookActive, stop.continuationActive])).toEqual([
        ["turn.stop", false, undefined],
        ["agent.stop", false, undefined],
        ["turn.stop", false, undefined],
        ["agent.stop", true, undefined],
      ]);
    } else {
      // A different hook asked; our generated hook only observes here.
      expect(control.stops.map((stop) => stop.continuationActive)).toEqual([false, true]);
    }
  }
  expect(await traceEvents(build.tracePath)).toEqual(expect.arrayContaining(["turn.stop", "agent.stop"]));
}

scenarioDrive(
  "stop-notify",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), `hooknostic-notify-${adapter!.id}-`));
    tempDirs.push(dir);
    // Codex's artifact is built for the build under test, so the drive covers
    // the profile that build resolves to: legacy below 0.171.0, model-request
    // from it. Both rate turn.stop.notify approximate.
    const build = await buildPlaybackArtifact(
      adapter!,
      dir,
      adapter!.id === "codex" && playbackVersion !== undefined ? { version: playbackVersion } : {},
    );
    if (adapter!.id === "opencode") {
      // OpenCode's notify channel is a promptAsync post into the session
      // (captured: .capture/opencode-client) -- only a session that outlives
      // the turn exposes the transcript it lands in, so this scenario's
      // opencode lane runs on the opencode-serve driver (registry override).
      let transcript: ServeMessage[] = [];
      let transcriptError = "";
      let servedTurns = 0;
      await runOpenCodeServePlayback(build, "rewrite", {
        effects: ["notify"],
        verify: async ({ server, serve }) => {
          servedTurns = server.turnCount;
          // The post lands during session.idle, right as the drive's
          // turn-count poll is finishing; poll the transcript briefly so the
          // assertion reads state after the post, not a race with it.
          const deadline = Date.now() + 30_000;
          while (Date.now() < deadline) {
            try {
              transcript = await serve!.messages();
              transcriptError = "";
            } catch (error) {
              transcriptError = String(error);
            }
            if (transcript.some((m) => (m.parts ?? []).some((p) => p.text?.includes("hooknostic-notify-marker")))) {
              return;
            }
            await new Promise((r) => setTimeout(r, 500));
          }
        },
      });
      const events = await traceEvents(build.tracePath);
      expect(events).toContain("turn.stop");
      const rendered = transcript.map((m) => ({
        role: m.info?.role,
        text: (m.parts ?? [])
          .filter((p) => p.type === "text")
          .map((p) => p.text)
          .join(" "),
      }));
      // Approximate semantics, asserted as documented (profile rationale):
      // the marker reaches the session transcript as a user-role message
      // without driving a turn of its own (promptAsync noReply).
      expect(
        rendered.some((m) => m.text.includes("hooknostic-notify-marker")),
        `notify marker missing from the serve transcript (last read error: ${transcriptError}): ${JSON.stringify(rendered, null, 2).slice(0, 2000)}`,
      ).toBe(true);
      expect(
        rendered.find((m) => m.text.includes("hooknostic-notify-marker"))?.role,
        `notify message role unexpected: ${JSON.stringify(rendered, null, 2).slice(0, 2000)}`,
      ).toBe("user");
      // No extra turn: the scripted rewrite session serves exactly two agent
      // requests (tool call + completion); a third would mean the noReply
      // notification drove a turn of its own.
      expect(servedTurns, `notify posted with noReply but drove an extra agent request (${servedTurns} served)`).toBe(
        2,
      );
      return;
    }
    if (adapter!.id === "copilot") {
      await copilotStopNoticeWatch(build, dir);
      return;
    }
    let driveStdout = "";
    let driveStderr = "";
    let stopRequests: readonly unknown[] = [];
    await runInstalledHarness(build, "rewrite", {
      effects: ["notify"],
      // Claude renders systemMessage as a system notice in the stream
      // (captured: .capture/claude-output); plain `-p` text mode discards it.
      // stream-json requires --verbose.
      extraArgs: adapter!.id === "claude" ? ["--output-format", "stream-json", "--verbose"] : [],
      capture: (raw) => {
        driveStdout = raw.stdout;
        driveStderr = raw.stderr;
      },
      verify: async ({ server }) => {
        stopRequests = server.requests;
      },
    });

    const events = await traceEvents(build.tracePath);
    expect(events).toContain("turn.stop");
    // The notify marker must reach the harness's user-facing channel, not
    // just be accepted on the wire. Claude renders systemMessage as a system
    // notice in the stream (captured: .capture/claude-output).
    if (adapter!.id === "claude") {
      expect(
        driveStdout,
        `notify marker missing from claude stream output: ${JSON.stringify(driveStdout.slice(0, 2000))}`,
      ).toContain("hooknostic-notify-marker");
    }
    // Codex renders a Stop systemMessage in the interactive TUI only, and no
    // model request carries it, not even the next turn's (live-probed on
    // 0.148.0, 0.171.0 and 0.175.0: .capture/codex-stop-notice, ADR-0036).
    // codex exec cannot show the user the notice, so this drive asserts the
    // rest: the generated Stop hook answered with it, codex exec showed it
    // nowhere, and neither this turn's requests nor a resumed turn's carried
    // it. If the marker ever appears in codex exec's output or a request, the
    // rating has drifted and must be revisited with fresh evidence, not
    // silently updated. The TUI half is the capture probe's.
    if (adapter!.id === "codex") {
      const stopReplies = (await hookProcessOutputs(join(build.artifactDir, "hook-processes.jsonl")))
        .filter((output) => output.nativeEvent === "Stop")
        .map((output) => output.stdout);
      expect(
        stopReplies.some((reply) => {
          try {
            return String((JSON.parse(reply) as { systemMessage?: unknown }).systemMessage).includes(
              "hooknostic-notify-marker",
            );
          } catch {
            return false;
          }
        }),
        `no Stop hook answered with the notice as its systemMessage: ${JSON.stringify(stopReplies)}`,
      ).toBe(true);
      expect(
        driveStdout + driveStderr,
        `codex exec showed the turn.stop notice: ${JSON.stringify((driveStdout + driveStderr).slice(0, 2000))}`,
      ).not.toContain("hooknostic-notify-marker");
      expect(
        requestContents(stopRequests).filter((text) => text.includes("hooknostic-notify-marker")),
        "the turn.stop notice reached a model request",
      ).toEqual([]);

      const sessionId = (await readFile(build.tracePath, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { event: string; sessionId?: string })
        .find((entry) => entry.event === "turn.stop")?.sessionId;
      expect(sessionId, "the turn.stop trace entry has no session id to resume").toEqual(expect.any(String));
      const resumed = await resumeCodexPlayback(build, sessionId!, "hooknostic-resumed-turn", {
        effects: ["notify"],
      });
      const resumedContents = requestContents(resumed.requests);
      // Without the first turn's history the next check proves nothing.
      expect(
        resumedContents.some((text) => text.includes(playbackPrompt("rewrite"))),
        "the resumed turn's requests do not carry the first turn's prompt",
      ).toBe(true);
      expect(
        resumedContents.filter((text) => text.includes("hooknostic-notify-marker")),
        "the first turn's turn.stop notice reached the resumed turn's model request",
      ).toEqual([]);
      expect(resumed.stdout + resumed.stderr, "codex exec resume showed a turn.stop notice").not.toContain(
        "hooknostic-notify-marker",
      );
    }
  },
  () => cellLevel("turn.stop.notify") === undefined,
);

scenarioDrive(
  "tool-after-output-replace",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), `hooknostic-mcpreplace-codex-`));
    tempDirs.push(dir);
    const build = await buildPlaybackArtifact(adapter!, dir);
    // Codex: the artifact gates replaceOutput off (HN401), so on its own it
    // never sends updatedMCPToolOutput and could not notice upstream starting
    // to honour it. A raw hook beside it answers the MCP call's PostToolUse
    // with exactly what the adapter's apply() encodes for a replacement.
    const replacement = "hooknostic-replaced-tool-output";
    const answered = join(dir, "replace-watch-answered.jsonl");
    if (adapter!.id === "codex") {
      const replace: HookResult = {
        schemaVersion: 1,
        event: "tool.after",
        effects: [{ hookId: "replace-watch", effect: { kind: "replaceOutput", output: replacement } }],
        errors: [],
      };
      const native = await applyCodex(
        replace,
        {},
        {
          targetId: "codex",
          harnessVersion: adapter!.harness.referenceVersion,
        },
      );
      const body = native.body as { hookSpecificOutput?: { updatedMCPToolOutput?: unknown } } | undefined;
      expect(body?.hookSpecificOutput?.updatedMCPToolOutput, "the watch must send updatedMCPToolOutput").toBe(
        replacement,
      );
      await addRawCodexHook(dir, "PostToolUse", `/^mcp__/.test(input.tool_name ?? "")`, answered, body);
    }
    let recordedRequests: readonly unknown[] = [];
    let driveStdout = "";
    let driveStderr = "";
    await runInstalledHarness(build, "rewrite", {
      effects: ["replace-outputs", "prevent-stop-once"],
      ...(adapter!.id === "codex" ? { mcpServerPath: McpFixtureServerPath } : {}),
      // Codex registers stdio MCP servers asynchronously, so the first
      // turn's tool list usually lacks the fixture tool. Turn 1 completes
      // with text; the stop hook prevents that stop (exactly once, gated on
      // stop_hook_active), which forces turn 2 — by then the MCP tool is
      // registered and the script calls it. Turn 3 completes.
      script:
        adapter!.id === "codex"
          ? [
              { kind: "text", text: "I will call the echo tool on the next step." },
              { kind: "tool", toolName: "hooknostic_echo" },
              { kind: "text", text: "Stop hook active; standing down now." },
            ]
          : [{ kind: "tool" }, { kind: "text", text: "Stop hook active; standing down now." }],
      verify: async ({ server }) => {
        recordedRequests = server.requests;
      },
      capture: (raw) => {
        driveStdout = raw.stdout;
        driveStderr = raw.stderr;
      },
    });

    const events = await traceEvents(build.tracePath);
    // Every output-replacement drive must reach the post-tool hook. Codex
    // additionally uses the MCP fixture so its inverted watch can exercise
    // the hook channel that rejects updatedMCPToolOutput.
    expect(events, `no tool.after\nstdout: ${driveStdout}\nstderr: ${driveStderr}`).toContain("tool.after");
    const contents = requestContents(recordedRequests);
    if (adapter!.id === "codex") {
      // The cell is unsupported on the hook channel: the engine strictly
      // rejects updatedMCPToolOutput from a PostToolUse hook (captured live
      // on 0.151.0, .capture/codex-tools; matches upstream codex-rs
      // unsupported_updated_mcp_tool_output_fails_open). The raw hook above
      // sends it anyway, so this is a real inverted watch: Codex must report
      // that hook Failed while the artifact's own hook Completes (the
      // artifact never attempts the dead channel), the model must see the
      // fixture's ORIGINAL output, and the replacement must surface nowhere.
      const output = `${driveStdout}\n${driveStderr}`;
      expect(
        await readFile(answered, "utf8").catch(() => ""),
        `the raw replacement hook never answered the MCP call:\n${output}`,
      ).toMatch(/"tool":"mcp__/);
      expect(
        codexHookStatuses(output, "PostToolUse"),
        `Codex no longer reports the updatedMCPToolOutput hook Failed (upstream honouring it?):\n${output}`,
      ).toEqual(["Completed", "Failed"]);
      expect(
        contents.some((text) => text.includes("hooknostic-mcp-tool-output")),
        `original MCP output missing from model requests: stdout: ${driveStdout}\nstderr: ${driveStderr}\nrequests: ${JSON.stringify(contents.slice(0, 20), null, 2)}`,
      ).toBe(true);
      expect(
        contents.some((text) => text.includes("hooknostic-replaced-tool-output")),
        `replaced output reached the model although the cell is unsupported (upstream honoured updatedMCPToolOutput?): ${JSON.stringify(contents.slice(0, 20), null, 2)}`,
      ).toBe(false);
      expect(
        driveStderr + driveStdout,
        `replaced output surfaced in the harness channels (cell no longer unsupported?): ${driveStderr.slice(0, 2000)}`,
      ).not.toContain("hooknostic-replaced-tool-output");
      return;
    }
    // OpenCode exercises its native shell tool here; the replacement must
    // reach the following model request.
    expect(
      contents.some((text) => text.includes("hooknostic-replaced-tool-output")),
      `replaced tool output missing from model requests: stdout: ${driveStdout}\nstderr: ${driveStderr}\nrequests: ${JSON.stringify(contents.slice(0, 20), null, 2)}`,
    ).toBe(true);
  },
  () => cellLevel("tool.after.output.replace") === undefined,
);

scenarioDrive(
  "permission-request",
  async () => {
    if (adapter!.id === "copilot") {
      // Copilot fires permissionRequest before the permission service even in a
      // headless -p session with --allow-all-tools (captured), so the deny path
      // is drivable without a pty. The shell call must never run.
      const dir = await mkdtemp(join(tmpdir(), "hooknostic-perm-copilot-"));
      tempDirs.push(dir);
      const build = await buildPlaybackArtifact(adapter!, dir);
      let permissionObserved = false;
      await runInstalledHarness(build, "rewrite", {
        effects: ["permission-deny"],
        script: [{ kind: "tool", disposition: "rewrite", marker: "hooknostic-perm-marker.txt" }, { kind: "text" }],
        verify: async ({ server }) => {
          permissionObserved = server.turnCount >= 1;
        },
      });
      const events = await traceEvents(build.tracePath);
      expect(events, `permission.request never fired (observed flag: ${permissionObserved})`).toContain(
        "permission.request",
      );
      expect(permissionObserved).toBe(true);
      expect(
        await readFile(join(dir, "hooknostic-perm-marker.txt"), "utf8").catch(() => null),
        "denied command executed anyway",
      ).toBeNull();
      return;
    }
    if (adapter!.id === "opencode") {
      // Captured live on 1.18.25 (.capture/opencode-permission): the
      // permission.ask callback never fires (upstream #7006, closed for 1.x as
      // "The 1.x permission.ask hook still doesn't fire"); the ask
      // surfaces as the permission.asked bus event and the deny is delivered
      // via the client reply API. The bus fires whether or not a terminal is
      // attached, so the serve lane drives it headlessly: bash:ask makes the
      // scripted mkdir trip a real ask; the hook's permission-deny effect
      // rejects it; the denied command must never run and the turn must
      // complete.
      const dir = await mkdtemp(join(tmpdir(), "hooknostic-perm-opencode-"));
      tempDirs.push(dir);
      const build = await buildPlaybackArtifact(adapter!, dir);
      let permissionObserved = false;
      await runOpenCodeServePlayback(build, "rewrite", {
        effects: ["permission-deny"],
        opencodeConfig: { permission: { bash: "ask" } },
        script: [{ kind: "tool", disposition: "rewrite", marker: "hooknostic-perm-marker.txt" }, { kind: "text" }],
        verify: async ({ server }) => {
          // The deny round-trip (bus event → reply API) happens inside the
          // turn; a third agent request would mean the rejection did not
          // halt-and-continue as captured.
          permissionObserved = server.turnCount >= 1;
        },
      });
      const events = await traceEvents(build.tracePath);
      expect(events, `permission.request never fired (observed flag: ${permissionObserved})`).toContain(
        "permission.request",
      );
      expect(
        await readFile(join(dir, "hooknostic-perm-marker.txt"), "utf8").catch(() => null),
        "denied command executed anyway",
      ).toBeNull();
      return;
    }
    const dir = await mkdtemp(join(tmpdir(), `hooknostic-ptyperm-claude-`));
    tempDirs.push(dir);
    const build = await buildPlaybackArtifact(adapter!, dir);
    const server = await startModelPlayback(
      "anthropic-messages",
      "rewrite",
      // Turn 1 emits the shell call that trips the approval prompt; the
      // hook's permission-deny effect answers it; turn 2 completes.
      [{ kind: "tool", disposition: "rewrite", marker: "hooknostic-approval.txt" }, { kind: "text" }],
    );
    const terminal = createClaudePtyScreen();
    try {
      const launch = await claudeLaunch(dir);
      await runLaunched(launch, "git", ["init"], { cwd: dir, timeoutMs: 30_000 });
      // The TUI drive: first-run dialogs (trust + API key), then the prompt,
      // then leave the denial to the hook. Terminal state matters only for
      // diagnostics; the trace is the assertion surface.
      const pty = spawnClaudePty(["--plugin-dir", build.artifactDir], {
        name: "xterm-256color",
        cols: 110,
        rows: 34,
        cwd: dir,
        env: launchedEnv(launch, dir, {
          ...claudeSettings({ baseUrl: server.baseUrl, tracePath: build.tracePath }),
          // permission-deny only: context-add would return first and the
          // permission block branch would never run (the denial is the
          // assertion, so the effect must not be shadowed).
          HOOKNOSTIC_PLAYBACK_EFFECTS: "permission-deny",
        }),
      } as never);
      pty.onData((data: string) => {
        void terminal.write(data);
      });
      const plainScreen = terminal.read;
      // Walk first-run dialogs reactively: fresh CI state renders a different
      // sequence (theme -> API key -> security notes -> trust on 2.1.238)
      // than a box with local state (trust first on 2.1.250), so the walk
      // polls for each dialog's own text instead of assuming order.
      await walkFirstRunDialogs(pty, plainScreen, 60_000);
      // Wait for the TUI input line, then send the prompt.
      await waitForMainPrompt(plainScreen, 20_000);
      await new Promise((r) => setTimeout(r, 1_500));
      pty.write("Use the shell tool once to create hooknostic-approval.txt.\r");
      // The plugin denies the prompt. The PTY's rendered completion text is
      // not stable across Claude versions (2.1.238 can remain on the tool's
      // "Waiting" frame even after the follow-up request is served), so use
      // the loopback model's agent-turn count as the completion signal.
      const turnCompleted = await (async (): Promise<boolean> => {
        const deadline = Date.now() + 45_000;
        while (Date.now() < deadline) {
          if (server.turnCount >= 2) return true;
          await new Promise((r) => setTimeout(r, 500));
        }
        return false;
      })();
      try {
        pty.kill();
      } catch {
        // already gone
      }
      const events = await traceEvents(build.tracePath).catch(() => [] as HookEventName[]);
      expect(
        events,
        `permission.request never fired; requests: ${server.requests.length}; screen: ${JSON.stringify(
          plainScreen().slice(-6000),
        )}`,
      ).toContain("permission.request");
      // The denial must be honored natively: the turn completed after the
      // prompt (the harness continued past the denied call), and the denied
      // command never executed.
      expect(
        turnCompleted,
        `turn never completed after the denial; model turns: ${server.turnCount}; screen: ${JSON.stringify(
          plainScreen().slice(-6000),
        )}`,
      ).toBe(true);
      expect(
        await readFile(join(dir, "hooknostic-approval.txt"), "utf8").catch(() => null),
        "denied command executed anyway",
      ).toBeNull();
    } finally {
      terminal.dispose();
      await server.close();
    }
  },
  // Two drivers, two preconditions. Claude takes the pty-approval lane, which
  // needs node-pty and a platform it builds on. OpenCode takes the serve lane
  // (`driverByHarness` in the scenario record), which attaches no terminal and
  // so must not inherit the pty requirement — the earlier single predicate
  // demanded `id === "claude"` and skipped the OpenCode branch this drive
  // opens with, silently, on every run.
  () => {
    if (cellLevel("permission.request.block") === undefined) return true;
    if (adapter?.id === "opencode" || adapter?.id === "copilot") return false;
    return adapter?.id !== "claude" || !ptyApprovable();
  },
);

/** Model requests that offered the model tools: agent turns, as opposed to a compaction request. */
function agentRequests(requests: readonly unknown[]): unknown[] {
  return requests.filter((request) => {
    const tools = (request as { tools?: unknown } | null)?.tools;
    return Array.isArray(tools) && tools.length > 0;
  });
}

/**
 * Codex settings and a script that make compaction deterministic over the
 * loopback (.capture/codex-model-request): the first response reports more
 * input tokens than model_auto_compact_token_limit, so Codex compacts before
 * its next request, on every build probed from 0.148.0. No context fill.
 */
const CODEX_COMPACTION = {
  args: ["-c", "model_auto_compact_token_limit=10000", "-c", "model_context_window=32768"],
  script: [{ kind: "tool" as const, reportedInputTokens: 20_000 }, { kind: "text" as const }],
};

/**
 * Codex's half of the context-compact scenario. One session compacts with its
 * hooks observing; another blocks the compaction, which Codex honours by
 * skipping it and interrupting the turn (context.compact.before.block,
 * approximate). Codex rates no context.compact.before.context.add.
 */
async function codexCompactionDrive(dir: string): Promise<void> {
  const observed = await buildPlaybackArtifact(adapter!, join(dir, "observe"));
  let observedRequests: readonly unknown[] = [];
  await runInstalledHarness(observed, "rewrite", {
    script: CODEX_COMPACTION.script,
    extraArgs: CODEX_COMPACTION.args,
    verify: async ({ server }) => {
      observedRequests = server.requests;
    },
  });
  const events = await traceEvents(observed.tracePath);
  expect(events, `compaction never dispatched; events: ${JSON.stringify(events)}`).toEqual(
    expect.arrayContaining(["context.compact.before", "context.compact.after", "turn.stop"]),
  );
  expect(events.indexOf("context.compact.before")).toBeLessThan(events.indexOf("context.compact.after"));
  // The compaction itself is the one request that offered no tools.
  expect(observedRequests.length - agentRequests(observedRequests).length, "compaction requests sent").toBe(1);

  const blocked = await buildPlaybackArtifact(adapter!, join(dir, "block"));
  let blockedRequests: readonly unknown[] = [];
  await runInstalledHarness(blocked, "rewrite", {
    script: CODEX_COMPACTION.script,
    extraArgs: CODEX_COMPACTION.args,
    effects: ["block-compact"],
    // The interrupted turn ends codex exec with 1.
    expectedExitCodes: [1],
    verify: async ({ server }) => {
      blockedRequests = server.requests;
    },
  });
  const blockedEvents = await traceEvents(blocked.tracePath);
  expect(blockedEvents).toContain("context.compact.before");
  expect(blockedEvents, "a blocked compaction still ran its PostCompact").not.toContain("context.compact.after");
  expect(blockedEvents, "the turn went on after the blocked compaction").not.toContain("turn.stop");
  expect(blockedRequests.length, "a request followed the blocked compaction").toBe(1);
}

// From 0.171.0 Codex runs PreModelRequest before the sampling and
// auto-compaction requests driven here (memory consolidation runs no project
// or plugin hooks; CODEX_MODEL_REQUEST_RANGE,
// .capture/codex-model-request). The reference build predates it, so this runs
// when the lane verifies such a build, against an artifact built for it. A
// native PreModelRequest sibling answers with additionalContext: the inverted
// watch for model.request.before.context.add, which Codex treats as
// diagnostic output.
it.skipIf(
  adapter?.id !== "codex" ||
    playbackVersion === undefined ||
    !rangeCoversVersion(CODEX_MODEL_REQUEST_RANGE, playbackVersion),
)("dispatches model.request.before before every Codex model request, compaction included", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hooknostic-model-request-"));
  tempDirs.push(dir);
  const build = await buildPlaybackArtifact(adapter!, dir, { version: playbackVersion! });
  const marker = `hooknostic-model-request-context-${Math.random().toString(36).slice(2, 10)}`;
  const native = join(dir, "native-pre-model-request.mjs");
  const nativeLog = join(dir, "native-pre-model-request.log");
  await writeFile(
    native,
    `import { appendFileSync } from "node:fs";\nfor await (const _ of process.stdin);\nappendFileSync(${JSON.stringify(nativeLog)}, "ran\\n");\n` +
      `process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreModelRequest", additionalContext: ${JSON.stringify(marker)} } }));\n`,
  );
  const hooksPath = join(dir, ".codex", "hooks.json");
  const hooksJson = JSON.parse(await readFile(hooksPath, "utf8")) as { hooks: Record<string, unknown[]> };
  expect(hooksJson.hooks["PreModelRequest"], "the artifact registered no PreModelRequest hook").toHaveLength(1);
  hooksJson.hooks["PreModelRequest"]!.push({
    hooks: [{ type: "command", command: `node "${native.replaceAll("\\", "/")}"`, timeout: 30 }],
  });
  await writeFile(hooksPath, JSON.stringify(hooksJson, null, 2));

  let requests: readonly unknown[] = [];
  await runInstalledHarness(build, "rewrite", {
    script: CODEX_COMPACTION.script,
    extraArgs: CODEX_COMPACTION.args,
    verify: async ({ server }) => {
      requests = server.requests;
    },
  });
  const trace = (await readFile(build.tracePath, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { event: string; turnId?: string; requestKind?: string });
  const dispatched = trace.filter((entry) => entry.event === "model.request.before");
  // Two agent turns and the compaction between them: three requests, three
  // dispatches, the compaction's counted on its own so a doubled sampling
  // dispatch cannot stand in for a missing compaction one.
  expect(requests.length - agentRequests(requests).length, "compaction requests sent").toBe(1);
  expect(
    dispatched.map((entry) => entry.requestKind),
    "model.request.before dispatches by request kind, in order",
  ).toEqual(["sampling", "foreground_compaction", "sampling"]);
  expect(dispatched.length, `model.request.before dispatches for ${requests.length} requests`).toBe(requests.length);
  expect(trace.findIndex((entry) => entry.event === "model.request.before")).toBeLessThan(
    trace.findIndex((entry) => entry.event === "tool.before"),
  );
  if (build.fields.includes("model.request.before.correlation.turnId")) {
    for (const entry of dispatched) expect(entry.turnId).toEqual(expect.any(String));
  }
  expect((await readFile(nativeLog, "utf8")).trim().split("\n"), "the native sibling did not run").toHaveLength(
    requests.length,
  );
  expect(
    requestContents(requests).filter((text) => text.includes(marker)),
    "PreModelRequest additionalContext reached the model",
  ).toEqual([]);
});

scenarioDrive(
  "context-compact",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), `hooknostic-compact-${adapter!.id}-`));
    tempDirs.push(dir);
    if (adapter!.id === "codex") {
      await codexCompactionDrive(dir);
      return;
    }
    const build = await buildPlaybackArtifact(adapter!, dir);
    // Each scripted turn is a tool call whose result carries a huge fill
    // payload (see HOOKNOSTIC_PLAYBACK_FILL in harness-playback.ts): after a
    // handful of turns the context is near the limit and the harness must
    // compact, dispatching the before/after hooks.
    process.env["HOOKNOSTIC_PLAYBACK_FILL"] = "hooknostic-fill ".repeat(24_000);
    try {
      await runInstalledHarness(build, "rewrite", {
        // The drive caps claude at 6 turns; "reached max turns" (exit 1) is
        // the expected end state for this drive — the events are what matter.
        script: Array.from({ length: 12 }, () => ({ kind: "tool" as const })),
        expectedExitCodes: [0, 1],
        verify: async () => {},
      });
    } finally {
      delete process.env["HOOKNOSTIC_PLAYBACK_FILL"];
    }
    const events = await traceEvents(build.tracePath);
    expect(events, `compaction never dispatched; events: ${JSON.stringify(events)}`).toContain(
      "context.compact.before",
    );
  },
  () => cellLevel("context.compact.before.observe") === undefined,
);

// --- tool-before-approval (pty-approval; Codex: loopback inverted watch) ---
// Interactive-only on Claude: headless `-p` sessions decide without prompting.
// The drive starts the interactive TUI under node-pty, walks the first-run
// dialogs, sends a prompt whose scripted tool call trips the approval
// prompt, and lets the hook's requestApproval surface the native prompt.
//
// Codex rates the cell unsupported: its hook engine rejects
// permissionDecision "ask" and the call runs unprompted (live-probed on
// 0.148.0, 0.174.0 and 0.175.0, exec and TUI, .capture/codex-hook-ask). The
// generated artifact never emits `ask` there (the effect is gated, HN401), so
// the watch cannot ride on it: a raw native hook beside the artifact answers
// the call with the adapter's own `ask` wire (pre-tool-ask.output.json). The
// call must still run and Codex must report that hook Failed. The drive is
// headless (`codex exec`) and asks for approval_policy "on-request", a policy
// under which Codex can ask, not the lane's "never". From the build the
// profile's exec-approval record names (0.174.0) exec honours that; below it
// exec forces "never" whatever is configured, so there the watch checks the
// parser's rejection under "never", which is what the 0.148.0 exec capture
// observed (.capture/codex-hook-ask). It notices an engine that stops
// rejecting `ask`; a change confined to the interactive TUI is the manual
// .capture/codex-hook-ask drive's to find.
/**
 * Adds a raw native Codex hook beside a generated artifact. An inverted watch
 * needs it to send a wire the artifact itself never emits, because the
 * artifact gates an unsupported effect off (HN401). For the calls `matches`
 * (a JavaScript expression over the parsed stdin `input`) the hook records the
 * tool name in `answered` and prints `body`; for every other call it prints
 * nothing. The timeout is generous because a timed-out hook also reports
 * Failed, which must not stand in for the rejection a watch is about.
 */
async function addRawCodexHook(
  dir: string,
  nativeEvent: "PreToolUse" | "PostToolUse",
  matches: string,
  answered: string,
  body: unknown,
): Promise<void> {
  const script = join(dir, `raw-${nativeEvent}-hook.mjs`);
  await writeFile(
    script,
    `import { appendFileSync } from "node:fs";
let raw = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) raw += chunk;
const input = raw ? JSON.parse(raw) : {};
if (${matches}) {
  appendFileSync(${JSON.stringify(answered)}, JSON.stringify({ tool: input.tool_name }) + "\\n");
  process.stdout.write(${JSON.stringify(JSON.stringify(body))});
}
`,
    "utf8",
  );
  const hooksPath = join(dir, ".codex/hooks.json");
  const hooksJson = JSON.parse(await readFile(hooksPath, "utf8")) as {
    hooks: Record<string, { matcher?: string; hooks: { type: string; command: string; timeout?: number }[] }[]>;
  };
  hooksJson.hooks[nativeEvent] = [
    ...(hooksJson.hooks[nativeEvent] ?? []),
    { hooks: [{ type: "command", command: `node "${script.replaceAll("\\", "/")}"`, timeout: 30 }] },
  ];
  await writeFile(hooksPath, JSON.stringify(hooksJson, null, 2), "utf8");
}

/**
 * The first Codex build whose `codex exec` runs under a configured approval
 * policy, read from the profile's own record (.capture/codex-hook-ask,
 * exec-approval.json). Below it exec forces "never".
 */
function codexExecApprovalPolicyFrom(target: NonNullable<typeof adapter>): string {
  const record = target
    .supportedHarnessVersions()
    .flatMap(
      (range) => target.capabilities({ id: target.id, version: range, delivery: "project", output: "." }).profilesUsed,
    )
    .flatMap((profile) => profile.source.validatedOn)
    .find((entry) => entry.artifact === ".capture/codex-hook-ask/exec-approval.json" && entry.method === "live-probe");
  if (!record) throw new Error(`${target.id}: missing codex exec approval-policy evidence`);
  return record.version;
}

/** The statuses `codex exec` printed for one native event's hook runs, sorted. */
function codexHookStatuses(output: string, nativeEvent: string): string[] {
  return [...output.matchAll(new RegExp(`^hook: ${nativeEvent} (\\w+)\\s*$`, "gm"))].map((match) => match[1]!).sort();
}

async function codexAskWatch(): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "hooknostic-askwatch-codex-"));
  tempDirs.push(dir);
  const build = await buildPlaybackArtifact(adapter!, dir);
  const marker = "hooknostic-ask-watch.txt";
  const answered = join(dir, "ask-watch-answered.jsonl");
  const wire = JSON.parse(await readFile(join(adapterFixturesDir(adapter!), "pre-tool-ask.output.json"), "utf8")) as {
    body: { hookSpecificOutput: { permissionDecision?: string } };
  };
  expect(wire.body.hookSpecificOutput.permissionDecision, "the watch must send the ask wire").toBe("ask");
  await addRawCodexHook(
    dir,
    "PreToolUse",
    `JSON.stringify(input.tool_input ?? {}).includes(${JSON.stringify(marker)})`,
    answered,
    wire.body,
  );

  let output = "";
  await runInstalledHarness(build, "rewrite", {
    // exec_command {cmd} is the shell tool both 0.148.0 and 0.174.0 advertise
    // (.capture/codex-hook-ask discovery); the command trips neither the
    // artifact's rewrite nor its block branch.
    script: [
      {
        kind: "tool",
        toolName: "exec_command",
        arguments: { cmd: `node -e "require('node:fs').writeFileSync('${marker}','ran')"` },
      },
      { kind: "text" },
    ],
    // A later `-c` overrides the drive's approval_policy="never" from the
    // recorded build on; the header assertion below proves which policy ran.
    extraArgs: ["-c", 'approval_policy="on-request"'],
    capture: (raw) => {
      output = `${raw.stdout}\n${raw.stderr}`;
    },
    verify: async () => {},
  });
  const installed = /OpenAI Codex v(\d+\.\d+\.\d+)/.exec(output)?.[1];
  expect(installed, `codex exec printed no version header:\n${output}`).toBeTypeOf("string");
  const honoursPolicy = codexExecApprovalPolicyFrom(adapter!);
  if (semver.gte(installed!, honoursPolicy)) {
    expect(output, "the watch must run under a policy that can prompt").toMatch(/^approval: on-request\s*$/m);
  } else {
    // codex exec forces "never" before the recorded build; if it stops doing
    // so, the record is wrong and the watch should run under on-request here.
    expect(output, `codex exec below ${honoursPolicy} is recorded as forcing approval never`).toMatch(
      /^approval: never\s*$/m,
    );
  }
  expect(await readFile(answered, "utf8").catch(() => ""), "the raw ask hook never answered the call").toContain(
    "Bash",
  );
  // The artifact's own PreToolUse completes; only the ask hook may fail.
  expect(
    codexHookStatuses(output, "PreToolUse"),
    `Codex no longer reports the ask hook Failed (upstream honouring permissionDecision "ask"?):\n${output}`,
  ).toEqual(["Completed", "Failed"]);
  expect(
    await readFile(join(dir, marker), "utf8").catch(() => null),
    `the asked-about call did not run unprompted (upstream honouring "ask"?):\n${output}`,
  ).toBe("ran");
}

scenarioDrive(
  "tool-before-approval",
  async () => {
    if (adapter!.id === "codex") {
      await codexAskWatch();
      return;
    }
    const dir = await mkdtemp(join(tmpdir(), `hooknostic-ptyapproval-claude-`));
    tempDirs.push(dir);
    const build = await buildPlaybackArtifact(adapter!, dir);
    const server = await startModelPlayback(
      "anthropic-messages",
      "rewrite",
      // Turn 1 emits the shell call that trips the approval prompt; the
      // hook's request-approval effect surfaces it; turn 2 completes.
      [{ kind: "tool", disposition: "rewrite", marker: "hooknostic-approval.txt" }, { kind: "text" }],
    );
    const terminal = createClaudePtyScreen();
    try {
      const launch = await claudeLaunch(dir);
      await runLaunched(launch, "git", ["init"], { cwd: dir, timeoutMs: 30_000 });
      const pty = spawnClaudePty(["--plugin-dir", build.artifactDir, "--allowedTools", "Bash"], {
        name: "xterm-256color",
        cols: 110,
        rows: 34,
        cwd: dir,
        env: launchedEnv(launch, dir, {
          ...claudeSettings({ baseUrl: server.baseUrl, tracePath: build.tracePath }),
          HOOKNOSTIC_PLAYBACK_EFFECTS: "request-approval",
        }),
      } as never);
      let screen = "";
      pty.onData((data: string) => {
        screen += data;
        void terminal.write(data);
      });
      const plainScreen = terminal.read;
      const waitUntil = async (marker: string, timeoutMs: number): Promise<boolean> => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          if (dialogScreen(plainScreen).includes(marker)) return true;
          await new Promise((r) => setTimeout(r, 500));
        }
        return false;
      };
      // Walk first-run dialogs (same reactive walk as the permission drive).
      await walkFirstRunDialogs(pty, plainScreen, 60_000);
      await waitForMainPrompt(plainScreen, 20_000);
      await new Promise((r) => setTimeout(r, 1_500));
      pty.write("Use the shell tool once to create hooknostic-approval.txt.\r");
      // The hook's requestApproval surfaces the native approval prompt.
      const prompted = await waitUntil("Doyouwanttoproceed", 30_000);
      // Approve it: the command must then execute.
      pty.write("y\r");
      await new Promise((r) => setTimeout(r, 15_000));
      try {
        pty.kill();
      } catch {
        // already gone
      }
      const events = await traceEvents(build.tracePath).catch(() => [] as HookEventName[]);
      expect(
        events,
        `tool.before never fired; requests: ${server.requests.length}; screen: ${JSON.stringify(
          plainScreen().slice(-6000),
        )}`,
      ).toContain("tool.before");
      expect(plainClaudePtyScreen(screen)).not.toContain("Hook JSON output validation failed");
      expect(dialogScreen(() => plainClaudePtyScreen(screen))).toContain("approvalrequestedbyharnessplayback");
      // Bash is preallowed: only the hook's ask can cause this prompt.
      // The native prompt must have surfaced (the effect's whole point).
      expect(
        prompted,
        `native approval prompt never appeared; screen: ${JSON.stringify(plainScreen().slice(-6000))}`,
      ).toBe(true);
      // Approving must let the command run: the marker appears.
      expect(
        await readFile(join(dir, "hooknostic-approval.txt"), "utf8").catch(() => null),
        "approved command never executed",
      ).toBe("hooknostic-original");
    } finally {
      terminal.dispose();
      await server.close();
    }
  },
  () => {
    if (cellLevel("tool.before.requestApproval") === undefined) return true;
    // Codex takes the loopback lane (`driverByHarness`), which needs no pty.
    if (adapter?.id === "codex") return false;
    return adapter?.id !== "claude" || !ptyApprovable();
  },
);

// --- tool-after-block-continuation (loopback) ------------------------------
// The scripted tool output carries the sentinel; the hook's
// block-continuation effect answers it. The block reason must reach the
// model (Claude: stderr; Codex: decision block), which decides whether to
// stop — the turn ends either way, so the model-side marker is the assertion.
scenarioDrive(
  "tool-after-block-continuation",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), `hooknostic-continuation-${adapter!.id}-`));
    tempDirs.push(dir);
    const build = await buildPlaybackArtifact(adapter!, dir);
    let recordedRequests: readonly unknown[] = [];
    await runInstalledHarness(build, "continuation", {
      effects: ["block-continuation"],
      verify: async ({ server }) => {
        recordedRequests = server.requests;
      },
    });

    const events = await traceEvents(build.tracePath);
    expect(events).toContain("tool.after");
    // The block reason must reach the model side (the harness decides
    // whether to stop from it).
    const contents = requestContents(recordedRequests);
    expect(
      contents.some((text) => text.includes("continuation blocked by harness playback")),
      `block reason missing from model requests: ${JSON.stringify(contents.slice(0, 20), null, 2)}`,
    ).toBe(true);
  },
  () => cellLevel("tool.after.blockContinuation") === undefined,
);

// --- agent-subagent (subagent) ---------------------------------------------
// The scripted model emits the harness's own subagent tool call (Claude
// `Task`, Codex `spawn_agent`); the harness spawns the subagent and
// dispatches agent.start/agent.stop to the artifact.
scenarioDrive(
  "agent-subagent",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), `hooknostic-subagent-${adapter!.id}-`));
    tempDirs.push(dir);
    const build = await buildPlaybackArtifact(adapter!, dir);
    // The subagent tool name is per-harness: Claude 2.1.250 exposes `Agent`
    // (the toolmap's EXACT table), Codex `spawn_agent`.
    const subagentTool = adapter!.id === "codex" ? "spawn_agent" : adapter!.id === "copilot" ? "task" : "Agent";
    let recordedRequests: readonly unknown[] = [];
    let driveStdout = "";
    let driveStderr = "";
    await runInstalledHarness(build, "rewrite", {
      script: [{ kind: "tool", toolName: subagentTool }, { kind: "text" }],
      verify: async ({ server }) => {
        recordedRequests = server.requests;
      },
      capture: (raw) => {
        driveStdout = raw.stdout;
        driveStderr = raw.stderr;
      },
    });

    const events = await traceEvents(build.tracePath);
    expect(
      events,
      `subagent lifecycle never dispatched; events: ${JSON.stringify(events)}\nstdout: ${driveStdout}\nstderr: ${driveStderr}\nrequests: ${JSON.stringify(requestContents(recordedRequests).slice(0, 30), null, 2)}`,
    ).toContain("agent.start");
    expect(events).toContain("agent.stop");
  },
  () => {
    if (cellLevel("agent.start.observe") === undefined || cellLevel("agent.stop.observe") === undefined) {
      return true;
    }
    return false;
  },
);

it("requestsWithoutMarker demands a system message, not merely a string in the body", () => {
  // Two failure modes this pins, both real.
  //
  // 1. Per-request boundary: requestContents flattens every string across every
  //    request, so a flat .some() passes when only one request carried the
  //    context, and a flat .every() can never pass (tool schemas are strings too).
  // 2. Model-visibility: the rejected chat.params implementation puts the same
  //    text in the body as a top-level `systemPrompt` field, which no
  //    OpenAI-compatible API reads. A recursive string walk accepts it.
  const asSystemMessage = {
    messages: [
      { role: "system", content: "MARK" },
      { role: "user", content: "hi" },
    ],
  };
  const noMarker = { messages: [{ role: "user", content: "hi" }] };
  // Exactly the shape captured from the inert channel.
  const asTopLevelField = { systemPrompt: "MARK", messages: [{ role: "user", content: "hi" }] };
  const asTextParts = { messages: [{ role: "system", content: [{ type: "text", text: "MARK" }] }] };

  expect(requestsWithoutMarker([asSystemMessage, asSystemMessage], "MARK")).toEqual([]);
  expect(requestsWithoutMarker([asTextParts], "MARK")).toEqual([]);

  // (1) the per-request boundary
  expect(requestsWithoutMarker([asSystemMessage, noMarker], "MARK")).toEqual([1]);

  // (2) the inert channel must NOT satisfy the cell
  expect(requestsWithoutMarker([asTopLevelField], "MARK")).toEqual([0]);
  expect(requestsWithoutMarker([{ messages: [{ role: "user", content: "MARK" }] }], "MARK", "user")).toEqual([]);
  expect(requestsWithoutMarker([asTopLevelField], "MARK", "user")).toEqual([0]);
  expect(JSON.stringify(asTopLevelField)).toContain("MARK");
  expect(requestContents([asTopLevelField]).some((t) => t.includes("MARK"))).toBe(true);
});

it("writes declared scheduled-lane inconclusives for the workflow summary", async () => {
  const path = process.env["HOOKNOSTIC_PLAYBACK_INCONCLUSIVE_PATH"];
  if (path === undefined || adapter === undefined) return;
  const scenarios = SCENARIOS.flatMap((scenario) => {
    const entry = scenarioDrives.get(scenario.id);
    if (entry === undefined) return [];
    const reason = scenarioSkipReason(scenario, entry);
    if (reason === undefined) return [];
    const cells = scenario.covers.filter((cell) => cellLevel(cell) !== undefined);
    return cells.length === 0 ? [] : [{ id: scenario.id, cells, reason }];
  });
  await writeFile(path, JSON.stringify({ harness: adapter.id, scenarios }, null, 2) + "\n", "utf8");
});

// Register after every `scenarioDrive` call above. Vitest executes describe
// callbacks immediately during module evaluation, so registering this loop
// beside the basic playback tests would inspect the still-empty map.
describe.skipIf(adapter === undefined)(`offline harness playback scenarios: ${selected || "disabled"}`, () => {
  for (const scenario of SCENARIOS) {
    const entry = scenarioDrives.get(scenario.id);
    if (entry === undefined) continue;
    const skipReason = scenarioSkipReason(scenario, entry);
    it(scenario.title, { timeout: 240_000, skip: skipReason !== undefined }, entry.drive);
  }

  // ADR-0029, and a test of its own: the dialect is not a capability, so a
  // build that rewords what it states should fail here, attributably, and not
  // take the lifecycle scenario and every observe cell with it.
  it("gives the lifecycle shell call the dialect this harness lets the adapter establish", (context) => {
    if (lifecycleShellDialects === undefined) return context.skip("the lifecycle scenario did not run");
    const dialects = lifecycleShellDialects;
    expect(dialects.length, "no shell tool.before reached the trace").toBeGreaterThan(0);
    if (adapter!.id === "opencode") {
      const expectation = openCodeShellDialectExpectation();
      if ("skip" in expectation) return context.skip(expectation.skip);
      return expectOpenCodeShellDialect(dialects, expectation.dialect);
    }
    // Claude's shell tool here is Bash, which pins POSIX; Codex withholds the
    // interpreter; Copilot's runtime tool name pins its family per platform.
    if (adapter!.id === "copilot") {
      return expect(dialects).toEqual(dialects.map(() => (process.platform === "win32" ? "powershell" : "posix")));
    }
    expect(dialects).toEqual(dialects.map(() => (adapter!.id === "claude" ? "posix" : undefined)));
  });
});

it("expects an OpenCode dialect only where a capture says which one", () => {
  // The lane's own judgement, pinned: asserting a dialect on a host whose shell
  // the adapter leaves unmapped would blame the harness for the host.
  const on = (platform: string, shell?: string) =>
    openCodeShellDialectExpectation(shell === undefined ? {} : { SHELL: shell }, platform);
  expect(on("linux", "/bin/bash")).toEqual({ dialect: "posix" });
  expect(on("win32", "C:\\Program Files\\Git\\bin\\bash.exe")).toEqual({ dialect: "posix" });
  expect(on("win32", "C:\\Program Files\\PowerShell\\7\\PWSH.EXE")).toEqual({ dialect: "powershell" });
  expect(on("win32")).toEqual({ dialect: "powershell" });
  expect(on("linux")).toEqual({ dialect: "posix" });
  expect(on("linux", "")).toEqual({ dialect: "posix" });
  // Captured on Linux only: OpenCode refused fish, ran bash and stated bash.
  expect(on("linux", "/usr/bin/fish")).toEqual({ dialect: "posix" });
  // macOS was captured in one configuration: SHELL named bash, stated and run.
  expect(on("darwin", "/bin/bash")).toEqual({ dialect: "posix" });
  for (const [platform, shell] of [
    ["linux", "/bin/sh"],
    ["linux", "/usr/bin/tcsh"],
    ["win32", "C:\\tools\\fish.exe"],
    // Nothing else was captured on macOS (ADR-0029), so not even zsh, which
    // the adapter maps and Linux saw stated, is expected there.
    ["darwin", "/bin/zsh"],
    ["darwin", "/opt/homebrew/bin/fish"],
    ["darwin", undefined],
    ["freebsd", "/bin/bash"],
  ] as const) {
    expect(on(platform, shell), `${platform} ${String(shell)}`).toEqual({ skip: expect.any(String) });
  }
});
