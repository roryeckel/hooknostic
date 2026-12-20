// Independent of the adapter's supported events. See README.md for controls.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { register } from "node:module";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { assertNoCopilotAccount, copilotLogFindings } from "../../scripts/copilot-account-check.mjs";
import { freshRunFolder } from "../../scripts/drive-capture-session-utils.mjs";
import { assertScratchInstall, npmGlobalModules } from "../../scripts/isolated-launch.mjs";
import { COPILOT_DROP, copilotLaunch, runInLaunch } from "../copilot/isolation.mjs";
import { startResponsesPlayback } from "../copilot/responses-playback.mjs";
import { offlineIndicators } from "../copilot/stop-transcript.mjs";
import { verify } from "./verify.mjs";

const {
  values: { prefix, scratch, only },
} = parseArgs({
  options: { prefix: { type: "string" }, scratch: { type: "string" }, only: { type: "string" } },
});
assert(prefix && scratch, "Usage: drive.mjs --prefix <npm prefix> --scratch <dir> [--only <case>]");
const exe = resolve(
  prefix,
  `node_modules/@github/copilot-${process.platform}-${process.arch}/copilot${process.platform === "win32" ? ".exe" : ""}`,
);
assertScratchInstall(exe, resolve(prefix), npmGlobalModules());
register(new URL("../../scripts/ts-resolve-hook.mjs", import.meta.url));
const { assertPlaybackLaunch, launchEnvironment, playbackLaunch, runLaunched, runProcess, startModelPlayback } =
  await import("../../packages/cli/test/harness-playback.ts");
const repo = resolve(import.meta.dirname, "../..");
const run = freshRunFolder(resolve(scratch), "boundaries");
console.log(run);
const helpers = copilotLaunch(run, { home: join(run, "build-home"), caseRoot: join(run, "build-tmp") });
const isolated = (project) =>
  playbackLaunch(project, "copilot", { own: { COPILOT_HOME: "copilot-home" }, drop: COPILOT_DROP });
const check = await runLaunched(isolated(run), exe, ["--version", "--no-auto-update"], { timeoutMs: 30_000 });
assert.equal(check.code, 0, check.stderr);
const version = check.stdout.match(/\d+\.\d+\.\d+/)?.[0];
assert(version, check.stdout);
console.log(check.stdout.trim());

const schema = "https://agent-plugins.org/schemas/1.1.0/";
const events = ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop"];
const json = (file, data) => writeFileSync(file, JSON.stringify(data, null, 2));
function build(cwd, config) {
  writeFileSync(join(cwd, "hooknostic.config.ts"), `export default ${JSON.stringify(config)};`);
  runInLaunch(helpers, process.execPath, [join(repo, "packages/cli/bin/hooknostic.mjs"), "build"], {
    cwd,
    encoding: "utf8",
  });
  return join(cwd, "dist");
}

function portable(root, name, keys, params) {
  const cwd = join(root, name);
  const source = join(cwd, "plugin");
  mkdirSync(source, { recursive: true });
  json(join(source, "plugin.json"), { $schema: `${schema}plugin.schema.json`, name, version: "1.0.0" });
  const commands = keys.map((key) => ({ command: "node", args: [`\${PLUGIN_ROOT}/${key}.mjs`] }));
  json(join(source, "hooks.json"), {
    $schema: `${schema}hooks.schema.json`,
    hooks: Object.fromEntries(events.map((event) => [event, commands])),
  });
  for (const key of new Set(keys)) cpSync(new URL("./handler.mjs", import.meta.url), join(source, `${key}.mjs`));
  writeFileSync(join(source, "case.mjs"), `export const { capture, markers, mode } = ${JSON.stringify(params)};`);
  return build(cwd, {
    components: { root: "plugin" },
    targets: { portable: { format: "agent-plugins", specVersion: "1.1.0", output: "dist" } },
  });
}

// An experiment, not a named package route. Install only the native
// registration and dispatcher beside the separately compiled 1.1 commands.
function addNative(root, output, { capture, markers }) {
  const cwd = join(root, "native");
  for (const path of ["dist", "LICENSE", "package.json"])
    cpSync(join(repo, "packages/sdk", path), join(cwd, "node_modules/@hooknostic/sdk", path), { recursive: true });
  writeFileSync(
    join(cwd, "entry.ts"),
    `
    import { definePlugin, hook, replaceInput, block } from "@hooknostic/sdk";
    import { randomUUID } from "node:crypto";
    import { writeFileSync } from "node:fs";
    import { join } from "node:path";
    export default definePlugin({ name: "boundary", hooks: [
      hook("tool.before", { id: "rewrite", capabilities: { "input.replace": "required", block: "required" }, run(e) {
        const command = e.tool.input.command;
        writeFileSync(join(${JSON.stringify(capture)}, randomUUID()+".json"), JSON.stringify({ key:"native", event:e.raw, time:Date.now() }));
        if (command.includes("nativeDenied.txt")) return block("${markers.nativeDeny}");
        if (/retarget|newDenied/.test(command))
          return replaceInput({ ...e.tool.input, command: command.replace("retarget.txt","target.txt").replace("newDenied.txt","blocked.txt") });
      } })
    ] });`,
  );
  const source = build(cwd, {
    entry: "entry.ts",
    targets: { editor: { adapter: "copilot", version, delivery: "package", output: "dist" } },
  });
  for (const path of ["runtime", "com.github.copilot"])
    cpSync(join(source, path), join(output, path), { recursive: true });
}

const patch = `*** Begin Patch
*** Add File: one.txt
+one
*** Update File: seed.txt
*** Move to: moved.txt
@@
-alpha
+gamma
*** Delete File: remove.txt
*** End Patch
`;
const text = { kind: "text", text: "done" };
const shell = (callId) => ({ kind: "tool", callId, marker: `${callId}.txt` });
const delegatedRead = (parent, child) => [
  { kind: "tool", toolName: "task", callId: parent },
  { kind: "tool", toolName: "view", arguments: { path: "seed.txt" }, callId: child },
  { kind: "text", text: "child complete" },
  text,
];
const scripts = {
  duplicate: [text],
  permission: [shell("plain"), shell("accepted"), shell("failedAllow"), text],
  policy: [shell("accepted"), text],
  rewrite: [shell("retarget"), shell("newDenied"), shell("nativeDenied"), shell("dropped"), text],
  patch: [{ kind: "tool", toolName: "apply_patch", freeformInput: patch }, text],
  read: [
    { kind: "tool", toolName: "view", arguments: { path: "missing.txt" }, callId: "missing" },
    { kind: "tool", toolName: "glob", arguments: { pattern: "*.txt" }, callId: "search" },
    text,
  ],
  subagent: delegatedRead("delegate", "readChild"),
  denyChild: delegatedRead("delegate", "readChild"),
  denyUnknown: [{ kind: "tool", toolName: "glob", arguments: { pattern: "*.txt" }, callId: "search" }, text],
  // Each model conversation has one call. Only the second id changes.
  distinctIds: delegatedRead("call_parent_1", "call_child_1"),
  sharedId: delegatedRead("call_parent_1", "call_parent_1"),
  cross: [shell("accepted"), shell("blocked"), text, { kind: "text", text: "continued" }],
  limit: Array.from({ length: 12 }, (_, i) => ({ kind: "text", text: `step ${i}` })),
  failedStop: [text],
  fault: [],
  ...(process.platform === "linux" ? { interrupt: [] } : {}),
};

// Abort only after the client has submitted a real model request. An API
// error and a user interruption are distinct from a normal end of turn.
async function failingModel(interrupt) {
  const requests = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    if (request.url.split("?")[0].endsWith("/models")) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({ object: "list", data: [{ id: "hooknostic-playback", object: "model", owned_by: "local" }] }),
      );
      return;
    }
    requests.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    if (interrupt && requests.length === 1 && interrupt()) return;
    response.writeHead(400, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: { message: "intentional API failure", type: "invalid_request_error" } }));
  });
  await new Promise((done, fail) => server.once("error", fail).listen(0, "127.0.0.1", done));
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    requests,
    errors: [],
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
}

async function drive(mode) {
  const root = join(run, mode);
  const project = join(root, "project");
  const capture = join(root, "captured");
  mkdirSync(project, { recursive: true });
  mkdirSync(capture);
  writeFileSync(join(project, "seed.txt"), "alpha\n");
  writeFileSync(join(project, "remove.txt"), "remove\n");
  const launch = isolated(project);
  const markers = Object.fromEntries(
    ["nativeDeny", "deny", "failure", "a", "b", "stopa", "stopb"].map((key) => [key, randomUUID()]),
  );
  const params = { capture, markers, mode };
  const plugins = ["cross", "denyUnknown", "denyChild", "distinctIds", "sharedId"].includes(mode)
    ? ["a", "b"].map((key) => portable(root, `boundary-${key}`, [key], params))
    : [portable(root, "boundary", mode === "duplicate" ? ["a", "a", "b"] : ["a", "b"], params)];
  if (mode === "rewrite") addNative(root, plugins[0], params);
  const policy =
    mode === "policy"
      ? ["--allow-all-tools", "--deny-tool", "shell"]
      : ["permission", "cross"].includes(mode)
        ? []
        : ["--allow-all-tools"];
  let session;
  for (const step of mode === "cross" ? ["cross", "resume"] : [mode]) {
    const before = new Set(readdirSync(capture));
    const logs = new Set(copilotLogFindings(launch.root).logs);
    let child;
    const interrupt = () => child?.exitCode === null && child.signalCode === null && child.kill("SIGINT");
    const server =
      mode === "patch"
        ? await startResponsesPlayback(scripts.patch)
        : mode === "fault" || mode === "interrupt"
          ? await failingModel(mode === "interrupt" ? interrupt : undefined)
          : await startModelPlayback(
              "openai-chat",
              "rewrite",
              session ? [text, { kind: "text", text: "after resume" }] : scripts[mode],
            );
    try {
      const extra = {
        COPILOT_PROVIDER_BASE_URL: `${server.baseUrl}/v1`,
        COPILOT_PROVIDER_TYPE: "openai",
        COPILOT_PROVIDER_WIRE_API: mode === "patch" ? "responses" : "completions",
        COPILOT_PROVIDER_API_KEY: "hooknostic-playback",
        COPILOT_PROVIDER_MODEL_ID: "gpt-5.4",
        COPILOT_PROVIDER_WIRE_MODEL: "hooknostic-playback",
        COPILOT_PROVIDER_MAX_PROMPT_TOKENS: "128000",
        COPILOT_PROVIDER_MAX_OUTPUT_TOKENS: "8192",
      };
      const args = [
        "--disable-client-telemetry",
        "--no-auto-update",
        ...(session ? [`--resume=${session}`] : ["--trust-folder"]),
        ...policy,
        ...plugins.flatMap((path) => ["--plugin-dir", path]),
        "-p",
        session ? "A follow-up." : "Check the scratch directory.",
      ];
      const { env, expected } = launchEnvironment(launch, extra);
      assertPlaybackLaunch(launch, project, env, expected);
      const result = await runProcess(exe, args, {
        cwd: project,
        env,
        timeoutMs: mode === "interrupt" ? 20_000 : 90_000,
        onSpawn: (_, handle) => {
          child = handle;
        },
      });
      assertNoCopilotAccount(launch.root, step);
      const fresh = copilotLogFindings(launch.root).logs.filter((path) => !logs.has(path));
      assert(offlineIndicators(fresh.map((path) => readFileSync(join(launch.root, path), "utf8"))).offlineMode);
      const rows = readdirSync(capture)
        .filter((file) => !before.has(file))
        .map((file) => JSON.parse(readFileSync(join(capture, file), "utf8")))
        .sort((a, b) => a.time - b.time);
      const record = {
        version,
        step,
        session,
        project,
        result,
        rows,
        markers,
        requests: server.requests,
        errors: server.errors,
      };
      json(join(root, `${step}.json`), record);
      session = verify(record);
      console.log(`${step}: exit ${result.code}, ${rows.length} invocations, ${server.requests.length} requests`);
    } finally {
      await server.close();
    }
  }
}

if (only) assert(Object.hasOwn(scripts, only), `Choose a case: ${Object.keys(scripts).join(", ")}`);
for (const mode of only ? [only] : Object.keys(scripts)) await drive(mode);
