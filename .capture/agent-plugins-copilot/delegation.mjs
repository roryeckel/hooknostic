import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

// Replay the identical text externally in the same session. Only the native
// prompt payload has any indication that the first prompt was delegated.
export async function probeDelegation(mode, control, project) {
  for (const verb of mode === "native" ? ["Open", "Deny"] : ["Open", "Own", "Sibling", "Deny"]) {
    const prompt = `${verb} task ${randomUUID()}`;
    const child = await control(verb, `Submit ${randomUUID()}`, {
      actions: [
        {
          kind: "tool",
          toolName: "task",
          callId: "delegate",
          arguments: { description: "Playback subagent probe", prompt, agent_type: "explore", name: "playback-probe" },
        },
        { kind: "text", text: "scripted answer" },
      ],
    });
    const session = child.rows.find((r) => r.kind === "session").input;
    const resume = { session: mode === "standard" ? session.session_id : session.sessionId };
    assert(resume.session);
    const direct = await control(`Direct-${verb}`, prompt, resume);
    const reset = await control(`Reset-${verb}`, `Submit ${randomUUID()}`, resume);
    verifyDelegation({ child, direct, reset }, mode, project);
  }
}

export function verifyDelegation({ child, direct, reset }, mode, project) {
  const { prompt, markers } = direct;
  const [verb] = prompt.split(" ");
  assert(["Open", "Own", "Sibling", "Deny"].includes(verb));
  const reason = { Own: markers.own, Sibling: markers.sibling, Deny: markers.reason }[verb];
  const native = mode !== "standard";
  const kinds = mode === "native" ? ["ts"] : ["a", "b", "ts"];
  const session = direct.rows.find((row) => row.kind === "ts").input;
  const id = native ? session.sessionId : session.session_id;
  assert(id);
  for (const capture of [child, direct, reset]) {
    const { rows, requests, result } = capture;
    const starts = rows.filter(({ input }) => input.prompt === undefined);
    const expected =
      capture === child ? kinds.map((kind) => (kind === "ts" ? "session" : kind)) : native ? ["session"] : [];
    assert.deepEqual(starts.map(({ kind }) => kind).sort(), expected);
    for (const { input, kind } of starts) {
      if (native && kind === "session") {
        assert.equal(input.sessionId, id);
        assert.equal(input.source, capture === child ? "new" : "resume");
      } else assert.deepEqual(input, { hook_event_name: "SessionStart", session_id: id, cwd: project });
    }
    const prompts = capture === child ? [child.prompt, prompt] : [capture.prompt];
    assert.equal(rows.length, starts.length + prompts.length * kinds.length);
    for (const text of prompts) {
      const group = rows.filter(({ input }) => input.prompt === text);
      assert.deepEqual(group.map(({ kind }) => kind).sort(), kinds);
      for (const { input, kind, correlation, harness } of group) {
        if (!native || kind !== "ts") {
          assert.deepEqual(input, { hook_event_name: "UserPromptSubmit", session_id: id, cwd: project, prompt: text });
          if (kind === "ts") assert.deepEqual(correlation, {});
          continue;
        }
        assert.equal(harness.nativeEvent, "userPromptSubmitted");
        assert.equal(input.cwd, project);
        if (capture === child && text === prompt) {
          assert(input.agentId && input.agentId !== id);
          assert.equal(input.sessionId, input.agentId);
          assert.equal(input.agentType, "explore");
          assert.equal(input.parentAgentId, id);
          assert.deepEqual(correlation, { agentId: input.agentId, parentAgentId: id });
        } else {
          assert.equal(input.sessionId, id);
          assert.equal(input.agentId, undefined);
          assert.equal(input.parentAgentId, undefined);
          assert.deepEqual(correlation, {});
        }
      }
    }
    assert.equal(result.code, capture === direct && reason ? 1 : 0, result.stderr);
    if (reason && capture !== reset) assert(result.stderr.includes(reason));
    for (const { messages } of requests) {
      const history = JSON.stringify(messages);
      for (const token of [markers.forbidden, markers.failure, reason]) if (token) assert(!history.includes(token));
    }
  }

  assert.equal(child.requests.length, reason ? 2 : 3);
  assert.equal(direct.requests.length, reason ? 0 : 1);
  assert.equal(reset.requests.length, 1);
  const parent = child.requests.at(-1).messages;
  const call = parent.at(-2).tool_calls[0];
  assert.equal(call.function.name, "task");
  assert.equal(JSON.parse(call.function.arguments).prompt, prompt);
  assert.equal(parent.at(-1).role, "tool");
  assert.equal(parent.at(-1).tool_call_id, call.id);
  if (reason) {
    // The parent already generated this text as a tool argument. It must
    // not reappear as a user message after either denial.
    assert.equal(parent.at(-1).content, "Agent completed but produced no response.");
    for (const history of [parent, reset.requests[0].messages]) {
      // Resume can omit an assistant's null `refusal`. Compare the call
      // itself and require exactly one occurrence in the entire history.
      const matches = history.filter((m) => JSON.stringify(m).includes(prompt));
      assert.equal(matches.length, 1);
      assert.equal(matches[0].role, "assistant");
      assert.deepEqual(matches[0].tool_calls, [call]);
      assert.equal(JSON.stringify(history).split(prompt).length, 2);
    }
  } else {
    for (const request of [child.requests[1], direct.requests[0]]) {
      const user = request.messages.at(-1);
      assert.equal(user.role, "user");
      const ordered = [markers.first, markers.last].join(native ? "\n\n" : "\n");
      for (const token of [prompt, ordered, ...(mode === "native" ? [] : [markers.a, markers.b])])
        assert(user.content.includes(token));
    }
    assert.equal(parent.at(-1).content, "scripted answer");
  }
}
