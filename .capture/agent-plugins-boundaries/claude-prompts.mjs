import assert from "node:assert/strict";
import { mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { installControls, names } from "./claude-controls.mjs";
import { read } from "./session-package.mjs";

const modes = ["json", "exit2"];
const session = (step) => JSON.parse(step.result.stdout).session_id;

function cases() {
  const steps = [];
  for (const mode of modes) {
    for (const slow of names) {
      const fast = names.find((n) => n !== slow);
      for (const [kind, deny] of [["allow"], ["fast", fast], ["slow", slow]])
        steps.push({ label: `${mode}-${slow}-${kind}`, mode, slow, deny });
    }
  }
  // One last slow control leaves time for a detached recorder to
  // finish. Read all completion markers only after this turn.
  steps.push({ label: "after", mode: "json", slow: names[0] });
  return steps;
}

export async function driveClaudePrompts(probe) {
  const { run, version, project, json, turn, turns, capture } = probe;
  const finished = join(run, "finished");
  mkdirSync(finished);
  const installed = await installControls(probe, "claude-prompt-hook.mjs", ["UserPromptSubmit"]);
  let resume;
  for (const plan of cases()) {
    json(join(run, "plan.json"), plan);
    const id = await turn(plan.label, { resume });
    resume ??= id;
  }
  const completions = readdirSync(finished).map((file) => read(join(finished, file)));
  const records = { version, project, installed, turns, completions };
  json(join(run, "prompts.json"), records);
  assert.equal(readdirSync(capture).length, cases().length * names.length);
  console.log(verifyClaudePrompts(records));
}

export function verifyClaudePrompts({ project, installed, turns, completions }) {
  for (const name of names) {
    const rows = installed.filter((row) => row.id === `${name}@tests`);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].enabled, true);
    assert.equal(rows[0].scope, "user");
    assert.equal(rows[0].version, "1.0.0");
  }
  const blocked = [];
  const tokens = new Set();
  const pending = new Map(completions.map((row) => [row.token, row]));
  assert.equal(pending.size, completions.length);
  const prompts = new Set();
  const steps = cases();
  const id = session(turns[steps[0].label]);
  assert(id);
  for (const { label, slow, deny } of steps) {
    const step = turns[label];
    assert.equal(session(step), id);
    assert.equal(step.result.code, 0);
    assert.deepEqual(step.errors, []);
    assert(step.prompt && !prompts.has(step.prompt));
    prompts.add(step.prompt);
    assert.deepEqual(step.rows.map((row) => row.key).sort(), [...names].sort());
    const start = step.rows.find((row) => row.key === slow).started;
    for (const row of step.rows) {
      assert.equal(row.label, label);
      assert.equal(row.event.session_id, id);
      assert.equal(row.event.cwd, project);
      assert.equal(row.event.hook_event_name, "UserPromptSubmit");
      assert.equal(row.event.prompt, step.prompt);
      assert(row.token && !tokens.has(row.token));
      tokens.add(row.token);
      const completion = pending.get(row.token);
      if (deny && deny !== slow && row.key === slow) {
        assert.equal(completion, undefined, label);
        continue;
      }
      assert(completion, label);
      pending.delete(row.token);
      const { finished, ...observed } = completion;
      assert.deepEqual(observed, { ...row, decision: deny === row.key ? "block" : "context" });
      assert(finished >= row.started && finished >= start);
      if (row.key === slow) assert(finished - start >= 1900 && finished - start < 10000);
      else assert(finished - start < 1900);
    }
    if (deny) {
      assert.deepEqual(step.requests, []);
      const reason = step.rows.find((row) => row.key === deny).token;
      assert(JSON.parse(step.result.stdout).result.includes(reason));
      blocked.push(step.prompt, ...step.rows.map((row) => row.token));
    } else {
      const requests = step.requests.filter((r) => r.tools?.length);
      assert.equal(requests.length, 1);
      const text = JSON.stringify(requests[0].messages);
      assert(text.includes(step.prompt));
      for (const row of step.rows) assert(text.includes(row.token));
      const all = JSON.stringify(step.requests);
      for (const value of blocked) assert(!all.includes(value));
    }
  }
  assert.equal(pending.size, 0);
  return { entered: tokens.size, completed: completions.length, unfinished: tokens.size - completions.length };
}
