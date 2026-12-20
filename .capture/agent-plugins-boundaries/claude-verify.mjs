import assert from "node:assert/strict";
import { dirname, join } from "node:path";

// Require the actual install, executions and marker effects. In particular,
// the exit code of an install says nothing about which hooks ran.
export function verifyInstallations({ project, config, alone, enabled, disabled, final, attempt, turns }) {
  const installed = (list, id, active = true, release = "1.0.0") => {
    const rows = list.filter((p) => p.id === id);
    assert.equal(rows.length, 1, id);
    assert.equal(rows[0].enabled, active, id);
    assert.equal(rows[0].scope, "user");
    assert.equal(rows[0].version, release, id);
  };
  installed(alone, "portable@tests");
  for (const list of [enabled, disabled, final]) {
    installed(list, "portable@tests");
    installed(list, "control@tests");
    installed(list, "harbor@tests", list === enabled);
    installed(list, "harbor@lab-tests", true, list === final ? "1.1.0" : "1.0.0");
  }
  const shared = attempt.code === 0;
  if (shared) installed(final, "harbor-lab@tests");
  else {
    assert.equal(attempt.code, 1);
    assert.match(attempt.stderr, /harbor-lab@tests.*share its saved data with "harbor@lab-tests"/);
    assert(!final.some((p) => p.id === "harbor-lab@tests"));
  }

  const state = new Map();
  const sessions = new Set();
  const tokens = new Set();
  const events = ["SessionStart", "UserPromptSubmit", "Stop"];
  const roots = {
    control: ["tests", "control"],
    first: ["tests", "harbor"],
    second: ["lab-tests", "harbor"],
    overlap: ["tests", "harbor-lab"],
  };
  const check = (label, keys) => {
    const { rows, requests, errors, prompt, result } = turns[label];
    assert.equal(result.code, 0, label);
    assert.deepEqual(errors, []);
    const session = JSON.parse(result.stdout).session_id;
    assert(session);
    if (label === "resume") assert.equal(session, JSON.parse(turns.enabled.result.stdout).session_id);
    else {
      assert(!sessions.has(session));
      sessions.add(session);
    }
    const agent = requests.filter((r) => r.tools?.length);
    assert.equal(agent.length, 1, label);
    const messages = JSON.stringify(agent[0].messages);
    assert(messages.includes(prompt));
    assert.deepEqual(
      rows.map((r) => `${r.key}:${r.event?.hook_event_name}`).sort(),
      keys.flatMap((key) => events.map((event) => `${key}:${event}`)).sort(),
      label,
    );
    const inline = label.startsWith("inline");
    for (const row of rows) {
      const { key, token, release, event, root, here, args, data, cwd } = row;
      assert.equal(release, key === "second" && ["updated", "overlap"].includes(label) ? "1.1.0" : "1.0.0");
      assert.equal(cwd, project);
      assert.equal(event.cwd, project);
      assert.equal(event.session_id, session);
      assert.equal(root, here);
      const [market, name] = roots[key];
      assert.equal(root, join(dirname(project), market, name));
      assert.deepEqual(args, [root, data]);
      const folder = inline ? "harbor-inline" : `${name}-${market}`;
      assert.equal(data, join(config, "plugins/data", folder));
      assert(token && !tokens.has(token));
      tokens.add(token);
      if (event.hook_event_name === "Stop") {
        assert.equal(event.stop_hook_active, false);
        continue;
      }
      assert.equal(messages.split(token).length, 2, `${label}: ${key} ${event.hook_event_name}`);
      if (event.hook_event_name === "UserPromptSubmit") {
        assert.equal(event.prompt, prompt);
        continue;
      }
      assert.equal(event.source, label === "resume" ? "resume" : "startup");
      const instance = inline ? `inline:${key}` : key;
      assert.equal(row.previous, state.get(instance) ?? null);
      if (!state.has(instance)) state.set(instance, token);
      if (key === "second") assert.equal(row.first, inline ? state.get("inline:first") : null);
      if (key === "overlap") assert.equal(row.second, state.get("second"));
    }
  };
  check("inlinePortable", []);
  check("inlineFirst", ["first"]);
  check("inlineSecond", ["second"]);
  check("installedPortable", []);
  check("enabled", ["control", "first"]);
  check("resume", ["control", "first"]);
  check("disabled", ["control", "second"]);
  check("updated", ["control", "second"]);
  check("overlap", shared ? ["control", "second", "overlap"] : ["control", "second"]);
  return { nativeInvocations: tokens.size, overlappingData: shared ? "shared" : "installation refused" };
}
