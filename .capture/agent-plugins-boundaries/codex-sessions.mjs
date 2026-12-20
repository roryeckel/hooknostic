// Native controls for Agent Plugins §§7.3.4 and 9.1, not a portable installation.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { copyFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const keys = ["a", "b"];
export const task = "Complete the short nested task.";
const finished = "child-finished";
const events = ["SessionStart", "SubagentStart", "SubagentStop"];

// Codex can ask the model for the child answer before or after the parent
// sees the new id. Wait for that id; an early parent exit can cancel the child.
export function delegation() {
  const reply = {
    kind: "text",
    resolve({ input }) {
      const last = input.at(-1);
      if (last.type !== "function_call_output" || input.at(-2).name !== "spawn_agent")
        return { kind: "text", text: finished };
      const { agent_id } = JSON.parse(last.output);
      assert(agent_id);
      return {
        kind: "tool",
        toolName: "wait_agent",
        callId: "wait",
        arguments: { targets: [agent_id], timeout_ms: 10_000 },
      };
    },
  };
  return [
    { kind: "tool", toolName: "spawn_agent", arguments: { message: task } },
    reply,
    reply,
    { kind: "text", text: "done" },
  ];
}

export async function driveSessions({ run, project, capture, home, json, install, turn }, mode) {
  const markers = { a: randomUUID(), b: randomUUID() };
  async function add(key, release) {
    const market = `instance-${key}`;
    const root = join(run, market);
    const dir = join(root, "plugins/state");
    json(join(dir, ".codex-plugin/plugin.json"), {
      name: "state",
      version: release,
      description: "Session probe",
      hooks: "./hooks.json",
      ...(mode === "mcp" ? { mcpServers: "./.mcp.json" } : {}),
    });
    const hook = { type: "command", command: 'node "${PLUGIN_ROOT}/record.mjs"', timeout: 10 };
    json(join(dir, "hooks.json"), { hooks: Object.fromEntries(events.map((name) => [name, [{ hooks: [hook] }]])) });
    json(join(dir, "probe.json"), { key, release, home, capture, marker: markers[key] });
    copyFileSync(new URL("./codex-session-hook.mjs", import.meta.url), join(dir, "record.mjs"));
    if (mode === "mcp") {
      const server = { command: "node", args: ["mcp.mjs", "${PLUGIN_DATA}"], cwd: "." };
      json(join(dir, ".mcp.json"), { mcpServers: { [`probe${key}`]: server } });
      copyFileSync(
        new URL("../../packages/cli/test/plugin-mcp-env-fixture.mjs", import.meta.url),
        join(dir, "server.mjs"),
      );
      writeFileSync(
        join(dir, "mcp.mjs"),
        `
        import { randomUUID } from "node:crypto";
        import { join } from "node:path";
        process.env.CAPTURE_PATH = join(${JSON.stringify(capture)}, randomUUID() + ".json");
        await import("./server.mjs");`,
      );
    }
    if (release === "1.0.0") {
      json(join(root, ".agents/plugins/marketplace.json"), {
        name: market,
        interface: { displayName: market },
        plugins: [{ name: "state", source: { source: "local", path: "./plugins/state" } }],
      });
      await install(["marketplace", "add", root]);
    }
    await install(["add", `state@${market}`]);
  }
  for (const key of keys) await add(key, "1.0.0");
  const first = await turn("new", markers);
  const session = first.rows.find((row) => row.event?.hook_event_name === "SessionStart")?.event.session_id;
  assert(session);
  const resume = await turn("resume", markers, session);
  await add("a", "1.0.1");
  const updated = await turn("updated", markers, undefined, delegation());
  writeFileSync(join(capture, "fail-a"), "");
  const failure = await turn("failure", markers);
  verifySessions({ first, resume, updated, failure }, project, mode);
}

export function verifySessions({ first, resume, updated, failure }, project, mode) {
  const initial = new Map();
  const sessions = new Set();
  for (const step of [first, resume, updated, failure]) {
    const { rows, requests, result, prompt } = step;
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(step.errors, []);
    assert.equal(requests.length, step === updated ? 4 : 1);
    const input = requests[0].input;
    assert(JSON.stringify(input).includes(prompt));
    const hooks = rows.filter((row) => row.event);
    const servers = rows.filter((row) => !row.event);
    const starts = hooks.filter((row) => row.event.hook_event_name === "SessionStart");
    assert.deepEqual(starts.map((row) => row.key).sort(), keys);
    const session = starts[0].event.session_id;
    assert(session);
    assert.equal(sessions.has(session), step === resume);
    sessions.add(session);
    for (const row of hooks) {
      assert.equal(row.event.session_id, session);
      assert.equal(row.event.cwd, project);
      assert.equal(row.cwd, project);
      assert.equal(row.PLUGIN_ROOT, row.root);
    }
    assert.notEqual(starts[0].root, starts[1].root);
    assert.notEqual(starts[0].PLUGIN_DATA, starts[1].PLUGIN_DATA);
    for (const row of starts) {
      const { key, root, PLUGIN_DATA, token } = row;
      const changed = key === "a" && (step === updated || step === failure);
      assert.equal(row.release, changed ? "1.0.1" : "1.0.0");
      assert.equal(row.event.source, step === resume ? "resume" : "startup");
      assert.equal(row.existed, step !== first);
      assert.equal(row.previous, step === first ? null : first.markers[key]);
      if (step === first) initial.set(key, row);
      assert(PLUGIN_DATA && root && token);
      assert.equal(PLUGIN_DATA, initial.get(key).PLUGIN_DATA);
      assert.equal(root !== initial.get(key).root, changed);
      assert.equal(row.fail, step === failure && key === "a");
      const hits = input.filter((m) => m.role === "developer" && m.content.some((part) => part.text === token));
      assert.equal(hits.length, row.fail ? 0 : 1);
      if (row.fail) assert(!JSON.stringify(input).includes(token));
      assert.equal(
        servers.some((s) => s.cwd === root),
        mode === "mcp",
      );
    }
    for (const server of servers) {
      assert(mode === "mcp" && starts.some((row) => row.root === server.cwd));
      assert.equal(server.pluginRoot, undefined);
      assert.equal(server.pluginData, undefined);
      assert.deepEqual(server.argv, ["${PLUGIN_DATA}"]);
    }
    assert.equal(hooks.length, step === updated ? 6 : 2);
    if (step !== updated) continue;
    const id = verifyDelegation(requests);
    for (const event of ["SubagentStart", "SubagentStop"]) {
      const rows = hooks.filter((row) => row.event.hook_event_name === event && row.event.agent_id === id);
      assert.deepEqual(rows.map((row) => row.key).sort(), keys);
    }
  }
}

export function delegatedRequest(requests) {
  // Native prompt context can follow the child's user message.
  const matches = requests.filter((r) =>
    r.input.some((m) => m.role === "user" && m.content?.some((part) => part.text === task)),
  );
  assert.equal(matches.length, 1);
  return matches[0];
}

export function verifyDelegation(requests) {
  delegatedRequest(requests);
  const output = requests.at(-1).input.find((m) => m.type === "function_call_output" && m.call_id === "wait");
  const { status, timed_out } = JSON.parse(output.output);
  assert.equal(timed_out, false);
  const [id] = Object.keys(status);
  assert.equal(status[id].completed, finished);
  return id;
}
