// Test the input before dispatch, the result that reaches the agent and
// correlation separately. The model chooses ids independently in each agent.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { installControls, names } from "./claude-controls.mjs";

const rootId = "toolu_probe_1";
const otherId = "toolu_child_1";
const cases = {
  original: {},
  missing: { missing: true },
  deny: { deny: names[0] },
  inputA: { rewrite: names[0] },
  inputB: { rewrite: names[1] },
  outputA: { replace: names[0] },
  outputB: { replace: names[1] },
  distinct: { child: otherId },
  shared: { child: rootId },
  childError: { child: otherId, missing: true },
};

export async function driveClaudeTools(probe) {
  const { run, project, version, json, turn, turns, capture } = probe;
  const installed = await installControls(probe, "claude-tools-hook.mjs", [
    "PreToolUse",
    "PostToolUse",
    "PostToolUseFailure",
    "SubagentStart",
    "SubagentStop",
  ]);
  for (const [label, action] of Object.entries(cases)) {
    const original = join(project, label + "-original.txt");
    const changed = join(project, label + "-changed.txt");
    const plan = { label, original, changed, initial: randomUUID(), second: randomUUID(), replacement: randomUUID() };
    if (!action.missing) writeFileSync(original, plan.initial);
    writeFileSync(changed, plan.second);
    json(join(run, "plan.json"), { ...plan, ...action });
    const read = { kind: "tool", toolName: "Read", arguments: { file_path: original }, callId: action.child ?? rootId };
    const done = { kind: "text", text: "done" };
    const script = action.child
      ? [{ kind: "tool", toolName: "Agent", callId: rootId }, read, { kind: "text", text: "child done" }, done]
      : [read, done];
    await turn(label, { script });
    turns[label].plan = plan;
  }
  const records = { version, project, installed, turns };
  json(join(run, "tools.json"), records);
  const count = verifyClaudeTools(records);
  assert.equal(count, readdirSync(capture).length);
  console.log(`${count} native events verified`);
}

function only(rows, test) {
  const matches = rows.filter(test);
  assert.equal(matches.length, 1);
  return matches[0];
}

function call(request, name, id) {
  const parts = request.messages.flatMap((m) => m.content);
  const tool = only(parts, (b) => b.type === "tool_use");
  const result = only(parts, (b) => b.type === "tool_result");
  assert.equal(tool.name, name);
  assert.equal(tool.id, id);
  assert.equal(result.tool_use_id, id);
  return { input: tool.input, result };
}

export function verifyClaudeTools({ project, installed, turns }) {
  for (const name of names) {
    const row = only(installed, (p) => p.id === `${name}@tests`);
    assert.equal(row.enabled, true);
    assert.equal(row.scope, "user");
    assert.equal(row.version, "1.0.0");
  }
  const tokens = new Set();
  for (const [label, { child, missing, deny, rewrite, replace }] of Object.entries(cases)) {
    const { plan, rows, prompt, result, requests, errors } = turns[label];
    const { original, changed, initial, second, replacement } = plan;
    assert.equal(original, join(project, label + "-original.txt"));
    assert.equal(changed, join(project, label + "-changed.txt"));
    assert.equal(new Set([initial, second, replacement]).size, 3);
    const reply = JSON.parse(result.stdout);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(errors, []);
    assert(reply.session_id && !reply.is_error);
    assert.equal(reply.result, "done");
    const agents = requests.filter((r) => r.tools?.length);
    assert.equal(agents.length, child ? 4 : 2);
    const messages = agents.map((r) => JSON.stringify(r.messages));
    assert(messages[0].includes(prompt));
    const next = child ? 2 : 1;
    const read = call(agents[next], "Read", child ?? rootId);
    assert.deepEqual(read.input, { file_path: original });
    assert.equal(!!read.result.is_error, !!(deny || missing));
    const executed = rewrite ? second : initial;
    const delivered = deny || missing ? undefined : replace ? replacement : executed;
    for (const text of [initial, second, replacement])
      assert.equal(read.result.content.includes(text), text === delivered);

    assert.equal(rows.length, child ? 12 : deny ? 2 : 4);
    const turnId = rows[0].event.prompt_id;
    assert(turnId);
    for (const { key, token, event, out, label: recorded } of rows) {
      assert(names.includes(key));
      assert.equal(recorded, label);
      assert(token && !tokens.has(token));
      tokens.add(token);
      assert.equal(event.cwd, project);
      assert.equal(event.session_id, reply.session_id);
      assert.equal(event.prompt_id, turnId);
      assert.equal(out.hookEventName, event.hook_event_name);
      if (event.hook_event_name.startsWith("PostToolUse")) {
        assert.equal(out.additionalContext, token);
        assert.equal(
          messages.findIndex((text) => text.includes(token)),
          event.tool_name === "Agent" ? 3 : next,
        );
      }
    }

    for (const key of names) {
      const group = rows.filter((r) => r.key === key);
      assert.equal(group.length, rows.length / 2);
      const hook = (name, tool) => only(group, (r) => r.event.hook_event_name === name && r.event.tool_name === tool);
      let agent;
      if (child) {
        const parent = call(agents[3], "Agent", rootId);
        assert(!parent.result.is_error && JSON.stringify(parent.result.content).includes("child done"));
        assert(parent.input.prompt && messages[1].includes(parent.input.prompt));
        assert(!messages[1].includes(rootId));
        agent = hook("SubagentStart").event.agent_id;
        assert(agent && JSON.stringify(parent.result.content).includes(agent));
        assert.equal(hook("SubagentStop").event.agent_id, agent);
        assert.equal(hook("SubagentStop").event.last_assistant_message, "child done");
        for (const name of ["PreToolUse", "PostToolUse"]) {
          const { event } = hook(name, "Agent");
          assert.equal(event.agent_id, undefined);
          assert.equal(event.tool_use_id, rootId);
          assert.deepEqual(event.tool_input, parent.input);
          if (name === "PostToolUse") assert.equal(event.tool_response.agentId, agent);
        }
      }
      const pre = hook("PreToolUse", "Read");
      assert.equal(pre.event.agent_id, agent);
      assert.equal(pre.event.tool_use_id, child ?? rootId);
      assert.deepEqual(pre.event.tool_input, { file_path: original });
      assert.deepEqual(pre.out.updatedInput, key === rewrite ? { file_path: changed } : undefined);
      assert.equal(pre.out.permissionDecision, key === deny ? "deny" : undefined);
      if (deny) {
        if (key === deny) {
          assert.equal(pre.out.permissionDecisionReason, pre.token);
          assert(read.result.content.includes(pre.token));
        }
        continue;
      }
      const post = hook(missing ? "PostToolUseFailure" : "PostToolUse", "Read");
      assert.equal(post.event.agent_id, agent);
      assert.equal(post.event.tool_use_id, pre.event.tool_use_id);
      assert.deepEqual(post.event.tool_input, { file_path: rewrite ? changed : original });
      if (missing) {
        assert.match(post.event.error, /File does not exist/);
        assert.equal(read.result.content, post.event.error);
      } else {
        assert.equal(post.event.tool_response.file.filePath, post.event.tool_input.file_path);
        assert.equal(post.event.tool_response.file.content, executed);
        assert.equal(post.out.updatedToolOutput?.file.content, key === replace ? replacement : undefined);
      }
    }
  }
  return tokens.size;
}
