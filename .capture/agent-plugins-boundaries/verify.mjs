import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

// Check each boundary by effect. No assertion depends on whether a or b
// runs first. The model scripts issue one call at a time, even in the child.
export function verify({ step, session, project, result, rows, markers, requests, errors }) {
  assert.deepEqual(errors, []);
  const failed = step === "fault" || step === "interrupt";
  assert.equal(result.code, step === "fault" ? 1 : step === "interrupt" ? 130 : 0, result.stderr);
  if (step === "fault") assert.match(result.stderr, /400 intentional API failure/);
  const messages = (i) => JSON.stringify(requests.at(i).messages ?? requests.at(i).input);
  const written = (...names) =>
    assert.deepEqual(
      readdirSync(project)
        .filter((file) => file.endsWith(".txt"))
        .sort(),
      ["seed.txt", "remove.txt", ...names].sort(),
    );
  const selected = (key, name) => rows.filter((row) => row.key === key && row.event.hook_event_name === name);
  const id = session ?? selected("a", "SessionStart")[0]?.event.session_id;
  assert(id);
  const duplicate = step === "duplicate";
  const pairing = step === "distinctIds" || step === "sharedId";
  const delegated = pairing || step === "subagent" || step === "denyChild";
  const continuations = step === "limit" ? 8 : step === "cross" || step === "resume" ? 1 : 0;
  for (const key of ["a", "b"]) {
    const copies = duplicate && key === "a" ? 2 : 1;
    const starts = selected(key, "SessionStart");
    const prompts = selected(key, "UserPromptSubmit");
    const stops = selected(key, "Stop");
    assert.equal(starts.length, session ? 0 : copies);
    assert.equal(prompts.length, delegated ? 2 : copies);
    assert.deepEqual(
      stops.map(({ event }) => event.continuation_active),
      failed ? [] : [...Array(copies).fill(false), ...Array(continuations).fill(true)],
    );
    for (const { event } of rows.filter((row) => row.key === key)) {
      assert.equal(event.session_id, id);
      assert.equal(event.cwd, project);
    }
    if (duplicate) {
      for (const name of ["SessionStart", "UserPromptSubmit"])
        assert.equal(messages(0).split(`${markers[key]}:${name}`).length - 1, copies);
    }
    for (let i = 0; i < continuations; i++) {
      const next = requests.at(i - continuations).messages.at(-1);
      assert.equal(next.role, "user");
      assert(next.content.includes(stops[i].result.reason));
    }
    if (step === "failedStop") {
      assert.equal(stops[0].result.decision, "continue");
      assert.equal(stops[0].code, 1);
    }
    if (step === "limit") assert.equal(stops.at(-1).result.decision, "continue");
  }
  const before = selected("a", "PreToolUse").map((row) => row.event);
  const after = selected("a", "PostToolUse").map((row) => row.event);
  // Each agent has a separate first request, including the delegated one.
  assert.equal(requests.length, before.length + continuations + (delegated ? 2 : 1));
  for (const [name, events] of [
    ["PreToolUse", before],
    ["PostToolUse", after],
  ]) {
    assert.deepEqual(
      selected("b", name).map((row) => row.event),
      events,
    );
    assert.equal(new Set(events.map((e) => e.tool_use_id)).size, step === "sharedId" ? 1 : events.length);
  }
  if (pairing) {
    verifyPairing(step, before, after, requests, markers);
    return id;
  }
  const call = (name) => before.find((e) => e.tool_use_id === name);
  for (const event of after) {
    const pending = call(event.tool_use_id);
    assert.equal(event.tool_name, pending.tool_name);
    assert.deepEqual(event.tool_input, pending.tool_input);
    assert.deepEqual(event.tool_profile?.input, pending.tool_profile?.input);
    assert(Object.hasOwn(event, "tool_result"));
    for (const key of ["a", "b"]) {
      const marker = `${markers[key]}:${event.tool_use_id}`;
      const request = event.tool_use_id === "readChild" ? 2 : -1;
      assert.equal(messages(request).includes(marker), !(key === "a" && event.tool_use_id === "dropped"), marker);
    }
  }
  const ids = (pre, post) => {
    assert.deepEqual(
      before.map((e) => e.tool_use_id),
      pre,
    );
    assert.deepEqual(
      after.map((e) => e.tool_use_id),
      post,
    );
  };
  switch (step) {
    case "permission":
      ids(["plain", "accepted", "failedAllow"], ["accepted"]);
      assert.equal(selected("a", "PreToolUse")[2].code, 1);
      written("accepted.txt");
      break;
    case "policy":
      ids(["accepted"], []);
      assert.equal(selected("a", "PreToolUse")[0].result.decision, "allow");
      assert.match(messages(-1), /denied.*shell/);
      written();
      break;
    case "rewrite": {
      const calls = ["retarget", "newDenied", "nativeDenied", "dropped"];
      ids(calls, ["retarget", "dropped"]);
      const native = rows.filter((row) => row.key === "native").map((row) => row.event);
      assert.deepEqual(
        native.map((e) => e.toolCallId),
        calls,
      );
      for (const [index, file] of ["target.txt", "blocked.txt"].entries()) {
        assert(native[index].toolArgs.command.includes(`${calls[index]}.txt`));
        const event = before[index];
        assert(event.tool_input.command.includes(`'${file}'`));
        assert.equal(event.tool_profile.input.command, event.tool_input.command);
      }
      assert(messages(-1).includes(markers.nativeDeny));
      assert(messages(-1).includes(markers.deny));
      assert(!messages(-1).includes(markers.failure));
      written("target.txt", "dropped.txt");
      break;
    }
    case "cross":
      ids(["accepted", "blocked"], ["accepted"]);
      assert(messages(2).includes(markers.deny));
      written("accepted.txt");
      break;
    case "patch": {
      assert.equal(before.length, 1);
      assert.equal(after.length, 1);
      const path = (name) => join(project, `${name}.txt`);
      assert.equal(before[0].tool_profile.name, "file.modify");
      assert.deepEqual(before[0].tool_profile.input.operations, [
        { kind: "write", path: path("one") },
        { kind: "edit", path: path("seed") },
        { kind: "move", from: path("seed"), to: path("moved") },
        { kind: "delete", path: path("remove") },
      ]);
      assert.deepEqual(
        readdirSync(project)
          .filter((name) => name.endsWith(".txt"))
          .sort(),
        ["moved.txt", "one.txt"],
      );
      assert.equal(readFileSync(path("moved"), "utf8").trim(), "gamma");
      assert.equal(readFileSync(path("one"), "utf8").trim(), "one");
      break;
    }
    case "read":
      ids(["missing", "search"], ["missing", "search"]);
      assert.equal(after[0].tool_profile.name, "file.read");
      assert(after[0].tool_profile.result.error);
      assert.equal(after[0].tool_result.resultType, "failure");
      assert.equal(call("search").tool_profile, undefined);
      assert.equal(after[1].tool_profile, undefined);
      break;
    case "denyUnknown":
      ids(["search"], []);
      assert.equal(call("search").tool_profile, undefined);
      assert(messages(1).includes(markers.deny));
      break;
    case "denyChild":
    case "subagent":
      ids(["delegate", "readChild"], step === "denyChild" ? ["delegate"] : ["readChild", "delegate"]);
      assert.equal(call("delegate").tool_profile, undefined);
      assert.equal(call("readChild").tool_profile.name, "file.read");
      assert.equal(call("readChild").tool_profile.input.path, join(project, "seed.txt"));
      assert.equal(selected("a", "UserPromptSubmit")[1].event.prompt, call("delegate").tool_input.prompt);
      if (step === "denyChild") {
        assert(messages(2).includes(markers.deny));
        assert(!messages(3).includes(markers.deny));
      }
      break;
    default:
      ids([], []);
  }
  return id;
}

// The root's task is still pending when the child reads. Use the known
// nesting of this script as ground truth, never the ids under test.
function verifyPairing(step, before, after, requests, markers) {
  const parent = "call_parent_1";
  const child = step === "sharedId" ? parent : "call_child_1";
  assert.deepEqual(
    before.map((e) => e.tool_name),
    ["task", "view"],
  );
  assert.deepEqual(
    after.map((e) => e.tool_name),
    ["view", "task"],
  );
  assert.deepEqual(
    before.map((e) => e.tool_use_id),
    [parent, child],
  );
  assert(!JSON.stringify(requests[1].messages).includes(parent));
  for (const [i, event] of after.entries()) {
    const pending = before[1 - i];
    assert.equal(event.tool_use_id, pending.tool_use_id);
    assert.deepEqual(event.tool_input, pending.tool_input);
    assert.deepEqual(event.tool_profile?.input, pending.tool_profile?.input);
    assert(Object.hasOwn(event, "tool_result"));
    const messages = requests[2 + i].messages;
    const calls = messages.flatMap((message) => message.tool_calls ?? []);
    assert.deepEqual(
      calls.map((call) => [call.function.name, call.id]),
      [[event.tool_name, event.tool_use_id]],
    );
    assert.deepEqual(
      messages.filter((message) => message.role === "tool").map((message) => message.tool_call_id),
      [event.tool_use_id],
    );
    for (const key of ["a", "b"]) {
      const context = `${markers[key]}:${event.tool_name}:${event.tool_use_id}`;
      assert(JSON.stringify(messages).includes(context));
      assert(!JSON.stringify(requests[3 - i].messages).includes(context));
    }
  }
}
