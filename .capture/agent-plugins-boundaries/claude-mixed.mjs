import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { kinds } from "./session-package.mjs";

export const plugins = { a: "harbor", b: "control" };

export async function blockedTurns(turn, market, first) {
  await turn("deny-b", { resume: first, prefix: "deny-b" });
  await turn("deny-a", { prefix: "deny-a" });
  // Break only the native dispatcher. The translated start must still
  // run; Claude must honor the native guard's own onFailure policy.
  writeFileSync(join(market, plugins.a, "runtime/hooknostic.mjs"), "process.exitCode = 1;");
  await turn("failure");
}

// Check native delivery independently, then let the ordinary bridge
// verifier check the entire portable stream, including failed commands.
export function verifyMixed({ run, project, turns }, stop) {
  const portable = {};
  const tokens = new Set();
  const initial = JSON.parse((stop ? turns.new : turns.first).result.stdout).session_id;
  for (const label of ["deny-a", "deny-b", "failure"]) assert(turns[label], label);
  for (const [label, step] of Object.entries(turns)) {
    const reply = JSON.parse(step.result.stdout);
    const id = reply.session_id;
    const resume = label === "resume" || label === "deny-b";
    assert(id && (id === initial) === (resume || label === "first" || label === "new"));
    const failed = label === "failure";
    const denied = failed || label.startsWith("deny-");
    const updated = label === "updated" || denied;
    const rows = step.rows.filter((r) => r.kind !== "native");
    const typed = step.rows.filter((r) => r.kind === "native");
    const expected = failed ? [] : ["a:session.start"];
    // A prompt denial can interrupt its native sibling. Require the
    // denying hook and check any sibling that did enter, at most once.
    for (const key of updated && !failed ? ["a", "b"] : ["b"]) {
      if (!denied || label === `deny-${key}` || typed.some((r) => r.key === key && r.e.event === "prompt.before"))
        expected.push(`${key}:prompt.before`);
    }
    assert.deepEqual(typed.map((r) => `${r.key}:${r.e.event}`).sort(), expected.sort(), label);
    for (const { e, token, root, release, client, key } of typed) {
      assert(token && !tokens.has(token));
      tokens.add(token);
      assert.equal(client, "claude");
      assert.equal(root, join(run, "local market", plugins[key], "portable"));
      assert.equal(release, updated && key === "a" ? "1.0.1" : "1.0.0");
      assert.equal(e.session.id, id);
      assert.equal(e.session.cwd, project);
      assert.equal(e.correlation.agentId, undefined);
      const start = e.event === "session.start";
      if (start) assert.equal(e.how, resume ? "resume" : label === "fork" ? "fork" : "startup");
      else assert.equal(e.prompt, step.prompt);
      if (denied) {
        if (!start && label === `deny-${key}`) assert(reply.result.includes(token));
        continue;
      }
      const request = step.requests.find((r) => r.tools?.length);
      const text = request.messages
        .flatMap((m) => [m.content].flat())
        .map((b) => b.text ?? b)
        .join("\n");
      assert.equal(
        text.split(start ? `${token}\nnative-${key}` : `UserPromptSubmit hook additional context: ${token}`).length,
        2,
      );
    }
    if (!denied) {
      portable[label] = { ...step, rows };
      continue;
    }
    assert.equal(step.result.code, 0);
    assert.deepEqual(step.errors, []);
    assert.deepEqual(step.requests, []);
    assert.match(reply.result, /UserPromptSubmit operation blocked/);
    if (failed) assert.match(reply.result, /blocking because onFailure is "block"/);
    for (const key of Object.keys(plugins)) {
      const group = rows.filter((row) => row.key === key);
      assert.deepEqual(group.map((row) => row.kind).sort(), resume ? [] : stop ? ["start"] : [...kinds].sort());
    }
    for (const row of rows) {
      assert(Object.hasOwn(plugins, row.key));
      assert.deepEqual(row.input, { hook_event_name: "SessionStart", session_id: id, cwd: project });
    }
  }
  return portable;
}
