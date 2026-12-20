// Native marketplace controls for Agent Plugins §§7.3.6–7.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { task } from "./codex-sessions.mjs";

const keys = ["a", "b"];
const pixel = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const done = { kind: "text", text: "done" };
const shell = (cmd, callId) => ({ kind: "tool", toolName: "exec_command", arguments: { cmd }, callId });
const command = (id, fail = false) => `node marker.cjs ${id} ${fail ? 7 : 0}`;
const shared = "call_parent_1";
const childRequest = ({ input }) => input.some((m) => m.role === "user" && m.content.some((p) => p.text === task));
const decisions = {
  new: {},
  resume: {},
  "rewrite-a": { rewrite: "a" },
  "rewrite-b": { rewrite: "b" },
  deny: { deny: "a" },
  "contest-a": { rewrite: "a", deny: "b" },
  "contest-b": { rewrite: "b", deny: "a" },
  failure: {},
};

// Context messages may separate the original call from its output.
// Answer the parent and child in either request order.
function nested(id) {
  const reply = {
    kind: "text",
    resolve({ input }) {
      const last = input.at(-1);
      if (last.type === "function_call_output") {
        if (input.some((m) => m.type === "function_call" && m.call_id === last.call_id && m.name === "spawn_agent")) {
          const { agent_id } = JSON.parse(last.output);
          assert(agent_id);
          return {
            kind: "tool",
            toolName: "wait_agent",
            callId: "wait",
            arguments: { targets: [agent_id], timeout_ms: 10_000 },
          };
        }
        return { kind: "text", text: "child-finished" };
      }
      assert(childRequest({ input }));
      assert(!JSON.stringify(input).includes(shared));
      return shell("echo child", id);
    },
  };
  return [
    { kind: "tool", toolName: "spawn_agent", callId: shared, arguments: { message: task } },
    reply,
    reply,
    reply,
    done,
  ];
}

// A project control for the native field rating in each profile. It does
// not require marketplace support or establish any package route.
export async function driveChildIds({ run, project, capture, json, turn }) {
  const control = join(run, "control.json");
  json(control, {});
  json(join(run, "probe.json"), { capture, control, key: "project" });
  const recorder = join(run, "record.mjs");
  copyFileSync(new URL("./codex-tools-hook.mjs", import.meta.url), recorder);
  const hook = { type: "command", command: `node "${recorder}"`, timeout: 10 };
  const events = ["PreToolUse", "PostToolUse", "SubagentStart", "SubagentStop"];
  json(join(project, ".codex/hooks.json"), {
    hooks: Object.fromEntries(events.map((e) => [e, [{ hooks: [hook] }]])),
  });
  const { result, rows, requests } = await turn("child", {}, undefined, nested("call_child_1"));
  assert.equal(result.code, 0, result.stderr);
  assert.equal(requests.length, 5);
  assert.equal(rows.length, 8);
  const start = rows.find((r) => r.event.hook_event_name === "SubagentStart").event;
  assert(start.session_id && start.agent_id);
  for (const { event } of rows) assert.equal(event.session_id, start.session_id);
  assert.equal(verifyChild(rows, requests, "distinct"), start.agent_id);
}

export async function driveTools({ run, project, capture, install, json, turn }) {
  const control = join(run, "control.json");
  for (const key of keys) {
    const market = `tools-${key}`;
    const base = join(run, market);
    const dir = join(base, "native");
    json(join(dir, ".codex-plugin/plugin.json"), {
      name: "tools",
      version: "1.0.0",
      description: "Tool probe",
      hooks: "./hooks.json",
    });
    const hook = { type: "command", command: 'node "${PLUGIN_ROOT}/record.mjs"', timeout: 10 };
    const events = ["PreToolUse", "PostToolUse", "SubagentStop"];
    json(join(dir, "hooks.json"), { hooks: Object.fromEntries(events.map((e) => [e, [{ hooks: [hook] }]])) });
    json(join(dir, "probe.json"), { capture, key, control });
    copyFileSync(new URL("./codex-tools-hook.mjs", import.meta.url), join(dir, "record.mjs"));
    json(join(base, ".agents/plugins/marketplace.json"), {
      name: market,
      interface: { displayName: market },
      plugins: [{ name: "tools", source: { source: "local", path: "./native" } }],
    });
    await install(["marketplace", "add", base]);
    await install(["add", `tools@${market}`]);
  }
  writeFileSync(
    join(project, "marker.cjs"),
    `const [id,status]=process.argv.slice(2);
    require("node:fs").writeFileSync(id,id,{flag:"wx"});console.log(id);process.exitCode=Number(status);`,
  );
  writeFileSync(join(project, "present.png"), Buffer.from(pixel, "base64"));
  const drive = async (mode, markers, script, session) => {
    json(control, markers);
    const step = await turn(mode, markers, session, script);
    verifyTools(step, mode, project, session);
    return step.rows[0].event.session_id;
  };
  let first;
  for (const [mode, decision] of Object.entries(decisions)) {
    const original = randomUUID();
    const changed = randomUUID();
    const markers = { original, changed, ...decision, replacement: command(changed) };
    const session = await drive(
      mode,
      markers,
      [shell(command(original, mode === "failure"), "call_1"), done],
      mode === "resume" ? first : undefined,
    );
    if (mode === "new") first = session;
  }
  for (const file of ["present", "absent"]) {
    const path = join(project, file + ".png");
    await drive(file, {}, [{ kind: "tool", toolName: "view_image", callId: "image", arguments: { path } }, done]);
  }
  for (const mode of ["distinct", "shared"]) await drive(mode, {}, nested(mode === "shared" ? shared : "call_child_1"));
}

function output(request, id) {
  const result = request.input.findLast((m) => m.type === "function_call_output" && m.call_id === id);
  assert(result, id);
  return result.output;
}

export function verifyTools({ result, requests, rows, markers, errors }, mode, project, session) {
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(errors, []);
  const nested = mode === "shared" || mode === "distinct";
  const image = mode === "present" || mode === "absent";
  const { original, changed } = markers;
  const { deny, rewrite } = decisions[mode] ?? {};
  assert.equal(requests.length, nested ? 5 : 2);
  const after = !deny && mode !== "absent";
  const root = rows[0].event.session_id;
  assert(root);
  if (mode === "resume") assert.equal(root, session);
  assert.equal(rows.length, nested ? 14 : after ? 4 : 2);
  assert.equal(new Set(rows.map((r) => r.token)).size, rows.length);
  for (const { event, key, token, out } of rows) {
    assert(keys.includes(key));
    assert.equal(event.session_id, root);
    assert.equal(event.cwd, project);
    assert.equal(out.hookEventName, event.hook_event_name);
    if (event.hook_event_name === "PostToolUse") {
      assert.equal(out.additionalContext, token);
      // The first request continuing this call must already have its context.
      // On resume the first request still includes the previous turn's id.
      let delivered = false;
      for (const r of requests) {
        const visible = r.input.some((m) => m.role === "developer" && m.content.some((p) => p.text === token));
        const count = r.input.filter(
          (m) => m.type === "function_call_output" && m.call_id === event.tool_use_id,
        ).length;
        const continued = childRequest(r) === !!event.agent_id && count === (mode === "resume" ? 2 : 1);
        if (!continued || !delivered) assert.equal(visible, continued);
        delivered ||= visible;
      }
      assert(delivered);
    }
  }
  for (const key of keys) {
    const group = rows.filter((r) => r.key === key);
    assert.equal(group.length, rows.length / 2);
    if (nested) {
      verifyChild(group, requests, mode);
      continue;
    }
    const pre = group.find((r) => r.event.hook_event_name === "PreToolUse");
    const post = group.find((r) => r.event.hook_event_name === "PostToolUse")?.event;
    assert.equal(!!post, after);
    const id = image ? "image" : "call_1";
    for (const { event } of group) {
      assert.equal(event.tool_name, image ? "view_image" : "Bash");
      assert.equal(event.tool_use_id, id);
      assert.equal(event.agent_id, undefined);
    }
    const reply = output(requests[1], id);
    if (image) {
      const path = join(project, mode + ".png");
      assert.deepEqual(pre.event.tool_input, { path });
      if (after) {
        assert.deepEqual(post.tool_input, { path });
        assert.equal(post.tool_response[0].image_url, `data:application/octet-stream;base64,${pixel}`);
        assert.equal(reply[0].image_url, `data:image/png;base64,${pixel}`);
      } else assert(reply.includes("unable to locate image") && reply.includes(path));
      continue;
    }
    assert.deepEqual(pre.event.tool_input, { command: command(original, mode === "failure") });
    assert.equal(pre.out.permissionDecision, key === rewrite ? "allow" : key === deny ? "deny" : undefined);
    if (key === rewrite) assert.deepEqual(pre.out.updatedInput, { command: command(changed) });
    const actual = deny ? undefined : rewrite ? changed : original;
    for (const id of [original, changed]) {
      const file = join(project, id);
      if (id === actual) assert.equal(readFileSync(file, "utf8"), id);
      else assert(!existsSync(file));
    }
    if (deny) {
      if (key === deny) {
        assert.equal(pre.out.permissionDecisionReason, pre.token);
        assert(reply.includes(pre.token));
      }
      continue;
    }
    assert.deepEqual(post.tool_input, { command: command(actual, mode === "failure") });
    assert.equal(post.tool_response.trim(), actual);
    assert(reply.includes(actual));
    assert.match(reply, mode === "failure" ? /Process exited with code [1-9]/ : /Process exited with code 0/);
  }
}

function verifyChild(group, requests, mode) {
  const child = group.find((r) => r.event.hook_event_name === "SubagentStop").event.agent_id;
  const { status, timed_out } = JSON.parse(output(requests.at(-1), "wait"));
  assert(child && timed_out === false && status[child].completed === "child-finished");
  const childRequests = requests.filter(childRequest);
  assert.equal(childRequests.length, 2);
  assert(!JSON.stringify(childRequests[0].input).includes(shared));
  const childId = mode === "shared" ? shared : "call_child_1";
  assert(output(childRequests[1], childId).includes("Output:\nchild"));
  for (const name of ["PreToolUse", "PostToolUse"]) {
    const events = group.filter((r) => r.event.hook_event_name === name).map((r) => r.event);
    assert.equal(events.length, 3);
    const spawn = events.find((e) => e.tool_name === "spawn_agent");
    const shell = events.find((e) => e.tool_name === "Bash");
    const wait = events.find((e) => e.tool_use_id === "wait");
    assert.equal(spawn.tool_use_id, shared);
    assert.equal(spawn.agent_id, undefined);
    assert.deepEqual(spawn.tool_input, { message: task });
    assert.equal(shell.agent_id, child);
    assert.equal(shell.tool_use_id, childId);
    assert.deepEqual(shell.tool_input, { command: "echo child" });
    assert.equal(wait.agent_id, undefined);
    assert.deepEqual(wait.tool_input.targets, [child]);
    if (name === "PostToolUse") {
      assert.equal(JSON.parse(spawn.tool_response).agent_id, child);
      assert.equal(shell.tool_response.trim(), "child");
      assert.equal(wait.tool_response, output(requests.at(-1), "wait"));
    }
  }
  return child;
}
