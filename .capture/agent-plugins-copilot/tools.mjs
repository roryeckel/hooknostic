import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Only the model and verifier use call ids. Neither plugin needs to pair
// calls. The second plugin supplies an independent permission and context.
export function toolActions(verb) {
  const shell = (callId) => ({ kind: "tool", callId, marker: `${callId}.txt` });
  const search = { kind: "tool", toolName: "glob", arguments: { pattern: "*.txt" } };
  const read = (callId, path) => ({ kind: "tool", toolName: "view", callId, arguments: { path } });
  switch (verb) {
    case "Describe":
      return [shell("blocked"), shell("accepted")];
    case "Later":
      return [{ ...search, callId: "search" }, read("missing", "missing.txt")];
    case "Updated":
      return [
        { kind: "tool", toolName: "task", callId: "delegate" },
        { ...search, callId: "childSearch" },
        read("childRead", "accepted.txt"),
        { kind: "text", text: "child complete" },
      ];
    default:
      return [];
  }
}

export function verifyTools({ verb, rows, project, session, markers, requests }) {
  const tools = rows.filter((row) => ["PreToolUse", "PostToolUse"].includes(row.input.hook_event_name));
  const messages = (i) => JSON.stringify(requests[i].messages);
  const delegated = verb === "Updated";
  const first = delegated ? 2 : 1;
  const [denied, completed] =
    verb === "Describe" ? ["blocked", "accepted"] : delegated ? ["childSearch", "childRead"] : ["search", "missing"];
  // Result delivery order, not call order: the child finishes first.
  const expected = [denied, completed, ...(delegated ? ["delegate"] : [])];
  assert.equal(tools.length, 2 * (expected.length * 2 - 1));
  function pair(event, id) {
    const group = tools.filter(({ input }) => input.hook_event_name === event && input.tool_use_id === id);
    const sdk = event === "PreToolUse" ? "guard" : "review";
    assert.deepEqual(group.map((row) => row.kind).sort(), ["b", sdk]);
    const row = group.find((entry) => entry.kind === sdk);
    const sibling = group.find((entry) => entry.kind === "b");
    const { input, tool } = row;
    assert.deepEqual(input, sibling.input);
    assert.equal(input.session_id, session);
    assert.equal(input.cwd, project);
    assert.equal(row.root, rows.find((entry) => entry.kind === "a").PLUGIN_ROOT);
    assert.equal(row.cwd, row.root);
    assert.equal(sibling.PLUGIN_ROOT, rows.find((entry) => entry.kind === "b").PLUGIN_ROOT);
    assert.equal(sibling.cwd, sibling.PLUGIN_ROOT);
    assert.equal(tool.nativeName, input.tool_name);
    assert.deepEqual(tool.input, input.tool_input);
    assert.deepEqual(tool.profile, input.tool_profile);
    assert.deepEqual(row.output, input.tool_result);
    return input;
  }
  for (const [i, id] of expected.entries()) {
    const pre = pair("PreToolUse", id);
    if (verb === "Describe") {
      assert.equal(pre.tool_profile.name, "shell");
      assert(pre.tool_profile.input.command.includes(`${id}.txt`));
    }
    if (id === denied) {
      if (id !== "blocked") assert.equal(pre.tool_profile, undefined);
      const reason = id === "blocked" ? markers.blocked : markers.unknown;
      assert(messages(first).includes(reason));
      if (delegated) assert(!messages(4).includes(reason));
      continue;
    }
    const post = pair("PostToolUse", id);
    assert.deepEqual(post.tool_input, pre.tool_input);
    assert.equal(post.tool_name, pre.tool_name);
    assert(Object.hasOwn(post, "tool_result"));
    if (id === "missing") {
      assert(post.tool_profile.result.error);
      assert.equal(post.tool_result.resultType, "failure");
    }
    if (id === "childRead") {
      assert.equal(post.tool_profile.input.path, join(project, "accepted.txt"));
      assert.equal(post.tool_result.textResultForLlm, "hooknostic-original");
    }
    const next = messages(first + i);
    const context = markers.review + post.tool_name + "\\n" + markers.finish;
    const other = markers.otherTool + post.tool_name;
    assert.equal(next.split(context).length - 1, 1);
    assert.equal(next.split(other).length - 1, Number(id !== "missing"));
    if (delegated) {
      const opposite = messages(id === "delegate" ? 3 : 4);
      assert(!opposite.includes(context) && !opposite.includes(other));
    }
  }
  assert.deepEqual(
    readdirSync(project).filter((name) => name.endsWith(".txt")),
    ["accepted.txt"],
  );
  assert.equal(readFileSync(join(project, "accepted.txt"), "utf8"), "hooknostic-original");
  // The client also submits the delegation prompt. Keep the outer prompt
  // checks strict and account for each extra command independently.
  const extra = delegated
    ? rows.filter(
        (row) =>
          row.input.hook_event_name === "UserPromptSubmit" &&
          row.input.prompt === tools.find((t) => t.input.tool_name === "task").input.tool_input.prompt,
      )
    : [];
  if (delegated) assert.deepEqual(extra.map((row) => row.kind).sort(), ["a", "b", "ts"]);
  return rows.filter((row) => !tools.includes(row) && !extra.includes(row));
}
