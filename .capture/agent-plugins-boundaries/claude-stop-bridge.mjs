import assert from "node:assert/strict";
import { cpSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { blockedTurns, plugins as names, verifyMixed } from "./claude-mixed.mjs";
import { writeCompanion } from "./native-entry.mjs";
import { build, read } from "./session-package.mjs";
import { commands, stopPackage, verifyStopGroup } from "./stop-package.mjs";

const keys = Object.keys(names);
const blocks = (request) => request.messages.flatMap((m) => m.content);
const answer = (text) => ({ kind: "text", text });

export async function driveClaudeStopBridge(probe, version, mixed = false) {
  const { run, project, config, capture, json, plugin, list, turn, turns } = probe;
  const market = join(run, "local market");
  const control = join(run, "mode");
  function compile(key, release) {
    const name = names[key];
    const hasStart = key === "b" || release !== "1.0.0";
    const consumer = stopPackage({ work: join(run, key), json, capture, control, key, name, release, hasStart });
    const editor = {
      adapter: "claude",
      version,
      delivery: "package",
      output: "native",
      hookBridge: { assumeUniquePluginName: true },
    };
    const report = build(consumer, {
      ...(mixed && writeCompanion(consumer, key, release, capture)),
      components: { root: "input" },
      targets: { editor },
    });
    const bridge = report.targets.editor.projection.bridge;
    assert.equal(bridge.route, "translated");
    assert.equal(bridge.maxConsecutiveContinuations, 1);
    assert.equal(bridge.assumeUniquePluginName, true);
    const destination = join(market, name);
    cpSync(join(consumer, "native"), destination, { recursive: true });
    const inner = read(join(destination, "portable/hooks.json"));
    assert.equal(inner.hooks.Stop.length, commands.length + 1);
    assert.deepEqual(inner, read(join(consumer, "input/hooks.json")));
  }
  for (const key of keys) compile(key, "1.0.0");
  json(join(market, ".claude-plugin/marketplace.json"), {
    name: "tests",
    owner: { name: "Hooknostic" },
    plugins: Object.values(names).map((name) => ({ name, source: `./${name}`, description: "Stop probe" })),
  });
  await plugin(["marketplace", "add", market]);
  for (const name of Object.values(names)) await plugin(["install", `${name}@tests`, "--scope", "user"]);
  const before = await list();
  function drive(label, options) {
    writeFileSync(control, label);
    return turn(label, options);
  }
  // A single empty answer produced another request before any Stop.
  const first = await drive("new", { script: [answer(""), answer(""), answer("done")] });
  await drive("resume", { resume: first });
  await drive("failed");
  await drive("fault", { failure: "fault" });
  if (process.platform === "linux") await drive("interrupt", { failure: "interrupt" });
  compile("a", "1.0.1");
  await plugin(["update", `${names.a}@tests`]);
  const after = await list();
  await drive("updated", {
    script: [answer("initial"), { kind: "tool", toolName: "Agent" }, answer("child"), answer("done")],
  });
  if (mixed) await blockedTurns(drive, market, first);
  const records = { version: probe.version, run, project, config, before, after, turns, mixed };
  json(join(run, "stop.json"), records);
  verifyClaudeStopBridge(records);
  assert.equal(readdirSync(capture).length, Object.values(turns).flatMap((step) => step.rows).length);
}

export function verifyClaudeStopBridge(records) {
  const { run, project, config, before, after } = records;
  const turns = records.mixed ? verifyMixed(records, true) : records.turns;
  const ids = new Set();
  const tokens = new Set();
  for (const failure of process.platform === "linux" ? ["fault", "interrupt"] : ["fault"]) {
    const { result, errors, rows, requests, prompt } = turns[failure];
    assert.deepEqual(errors, []);
    const reply = JSON.parse(result.stdout);
    assert.equal(reply.is_error, true);
    assert.equal(result.code, failure === "fault" ? 1 : 0);
    if (failure === "fault") assert.match(reply.result, /400 intentional API failure/);
    else assert.equal(reply.terminal_reason, "aborted_streaming");
    // B's SessionStart is a positive control: the plugin really ran.
    assert.deepEqual(
      rows.map((r) => [r.key, r.kind, r.input.hook_event_name]),
      [["b", "start", "SessionStart"]],
    );
    assert(
      requests.some(
        (r) =>
          r.tools?.length &&
          JSON.stringify(r.messages).includes(prompt) &&
          JSON.stringify(r.messages).includes(rows[0].token),
      ),
    );
  }
  for (const label of ["new", "resume", "failed", "updated"]) {
    const { rows, result, errors, prompt, requests } = turns[label];
    const agents = requests.filter((r) => r.tools?.length);
    const reply = JSON.parse(result.stdout);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(errors, []);
    assert.equal(reply.is_error, false);
    assert.equal(reply.result, "done");
    const id = reply.session_id;
    assert(id);
    assert.equal(ids.has(id), label === "resume");
    ids.add(id);
    assert.equal(agents.length, { new: 3, resume: 2, failed: 1, updated: 4 }[label]);
    const messages = agents.map((r) => JSON.stringify(r.messages));
    assert(messages[0].includes(prompt));
    const follow = label !== "failed";
    // Check the new system message, not previous turns' feedback, previews
    // or the client's independent copy of the reasons in a user message.
    const next = label === "new" ? 2 : 1;
    const feedback = follow && agents[next].messages.findLast((m) => m.role === "system");
    const reasons = feedback
      ? [feedback.content]
          .flat()
          .map((b) => b.text ?? b)
          .join("\n")
      : "";
    if (follow) assert.equal(reasons.split("[\n \n\u0085 \n]").length - 1, label === "resume" ? 1 : 2);
    if (label === "updated") {
      const parts = blocks(agents[3]);
      const call = parts.find((b) => b.type === "tool_use" && b.name === "Agent");
      assert(call?.id && call.input.prompt);
      assert(messages[2].includes(call.input.prompt));
      assert(parts.some((b) => b.type === "tool_result" && b.tool_use_id === call.id && !b.is_error));
    }
    assert(rows.every((row) => keys.includes(row.key)));
    for (const key of keys) {
      const name = names[key];
      const updated = label === "updated" && key === "a";
      const release = updated ? "1.0.1" : "1.0.0";
      const installed = (label === "updated" ? after : before).filter((p) => p.id === `${name}@tests`);
      assert.equal(installed.length, 1);
      assert.equal(installed[0].enabled, true);
      assert.equal(installed[0].scope, "user");
      assert.equal(installed[0].version, release);
      const group = rows.filter((row) => row.key === key);
      const start = label !== "resume" && (key === "b" || updated);
      for (const { token, root, data } of group) {
        assert(token && !tokens.has(token));
        tokens.add(token);
        assert.equal(root, join(run, "local market", name, "portable"));
        assert.equal(data, join(config, "plugins/data", `${name}-tests`));
      }
      verifyStopGroup(group, { project, session: id, mode: label, release, start, messages, next, reasons });
    }
  }
}
