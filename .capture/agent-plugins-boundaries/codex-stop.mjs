// Native controls for Agent Plugins §7.3.8. No portable handler runs here.
import assert from "node:assert/strict";
import { copyFileSync, readFileSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";

import { delegation, task, verifyDelegation } from "./codex-sessions.mjs";

const keys = ["a", "b"];
const repetitions = { many: 12, same: 64 };

// A project hook, independent of marketplace support and the generated shim.
export async function driveStopFlag({ run, project, capture, json, turn }) {
  const control = join(run, "control.json");
  copyFileSync(new URL("./codex-stop-hook.mjs", import.meta.url), join(project, "record.mjs"));
  json(join(project, "probe.json"), { key: "project", control, capture });
  json(join(project, ".codex/hooks.json"), {
    hooks: { Stop: [{ hooks: [{ type: "command", command: "node ./record.mjs" }] }] },
  });
  for (const rounds of [0, 1]) {
    const mode = rounds ? "prevent" : "baseline";
    json(control, { mode, rounds, fail: [] });
    const { result, requests, rows } = await turn(mode, {});
    assert.equal(result.code, 0, result.stderr);
    assert.equal(requests.length, rounds + 1);
    rows.sort((a, b) => a.index - b.index);
    assert.deepEqual(rows.map((row) => row.event.stop_hook_active), rounds ? [false, true] : [false]);
    assert.deepEqual(
      requests.map((request) => JSON.stringify(request.input).includes(rows[0].token)),
      rounds ? [false, true] : [false],
    );
  }
}

export async function driveStops({ run, project, capture, json, install, turn }) {
  const control = join(run, "control.json");
  async function add(key, mixed) {
    const market = `stops-${key}`;
    const work = join(run, market);
    const dir = join(work, "native");
    json(join(dir, ".codex-plugin/plugin.json"), {
      name: "state",
      version: mixed ? "1.0.1" : "1.0.0",
      description: "Stop probe",
      hooks: "./hooks.json",
    });
    const hook = { type: "command", command: 'node "${PLUGIN_ROOT}/record.mjs"', timeout: 10 };
    const events = mixed ? ["SessionStart", "UserPromptSubmit", "Stop", "SubagentStop"] : ["Stop"];
    json(join(dir, "hooks.json"), { hooks: Object.fromEntries(events.map((name) => [name, [{ hooks: [hook] }]])) });
    json(join(dir, "probe.json"), { key, control, capture });
    copyFileSync(new URL("./codex-stop-hook.mjs", import.meta.url), join(dir, "record.mjs"));
    if (!mixed) {
      json(join(work, ".agents/plugins/marketplace.json"), {
        name: market,
        interface: { displayName: market },
        plugins: [{ name: "state", source: { source: "local", path: "./native" } }],
      });
      await install(["marketplace", "add", work]);
    }
    await install(["add", `state@${market}`]);
  }
  for (const key of keys) await add(key, false);
  const answer = (text) => ({ kind: "text", text });
  async function drive(mode, rounds, fail = [], session, script) {
    json(control, { mode, rounds, fail });
    const steps = script ?? Array.from({ length: rounds + 1 }, (_, i) => answer(`${mode}-${i}`));
    const step = await turn(mode, {}, session, steps);
    verifyStop(step, mode, project, session);
    return step.rows[0]?.event.session_id;
  }
  const session = await drive("many", repetitions.many);
  await drive("resume", 1, ["a"], session);
  await drive("same", repetitions.same, [], undefined, [answer("complete")]);
  await drive("failed", 1, keys);
  await drive("empty", 1, [], undefined, [answer(""), answer("done")]);
  for (const mode of ["blank", "wrapped", "literal", "large", "fault"]) await drive(mode, 1);
  if (process.platform === "linux") await drive("interrupt", 1);
  for (const key of keys) await add(key, true);
  await drive("nested", 1, [], undefined, [answer("initial"), ...delegation()]);
}

export function verifyStop({ result, requests, rows, errors, prompt }, mode, project, session) {
  assert.deepEqual(errors, []);
  if (mode === "fault" || mode === "interrupt") {
    assert.equal(requests.length, 1);
    assert.deepEqual(rows, []);
    assert.equal(result.code, 1);
    assert.match(result.stderr, mode === "fault" ? /intentional API failure/ : /turn interrupted/);
    return;
  }
  assert.equal(result.code, 0, result.stderr);
  const nested = mode === "nested";
  const rounds = repetitions[mode] ?? (mode === "blank" || mode === "failed" ? 0 : 1);
  assert.equal(requests.length, nested ? 5 : rounds + 1);
  const child = nested ? verifyDelegation(requests) : undefined;
  const stops = rows.filter((row) => row.event.hook_event_name === "Stop");
  assert.equal(stops.length, 2 * (rounds + 1));
  const initial = stops[0].event;
  assert(initial.session_id && initial.turn_id);
  if (mode === "resume") assert.equal(initial.session_id, session);
  assert.equal(new Set(stops.map((r) => r.PLUGIN_DATA)).size, 2);
  for (const { event, key, root, PLUGIN_ROOT, PLUGIN_DATA } of rows) {
    assert(keys.includes(key));
    assert.equal(event.cwd, project);
    assert.equal(event.session_id, initial.session_id);
    assert(isAbsolute(PLUGIN_DATA));
    assert.equal(PLUGIN_ROOT, root);
    assert.equal(PLUGIN_DATA, stops.find((r) => r.key === key).PLUGIN_DATA);
  }
  const messages = mode === "empty" ? [null, "done"] : nested ? ["initial", "done"] : undefined;
  const inputs = requests.map((r) => JSON.stringify(r.input));
  if (mode === "same") {
    const reason = "hooknostic: continue working";
    assert(!inputs[0].includes(reason));
    for (const request of requests.slice(1)) {
      // Only count the new pair: earlier pairs persist in the conversation.
      const parts = request.input.at(-1).content;
      assert.equal(parts.filter((part) => part.text?.includes(reason)).length, 2);
    }
  }
  for (const key of keys) {
    const group = stops.filter((r) => r.key === key).sort((a, b) => a.index - b.index);
    assert.equal(group.length, rounds + 1);
    for (const [index, { event, token, index: observed }] of group.entries()) {
      assert.equal(observed, index);
      assert.equal(event.turn_id, initial.turn_id);
      assert.equal(event.agent_id, undefined);
      assert.equal(event.stop_hook_active, index > 0);
      const expected = mode === "same" ? "complete" : `${mode}-${index}`;
      assert.equal(event.last_assistant_message, messages ? messages[index] : expected);
      // A token is unique to a particular reply. It cannot occur earlier,
      // and failed handlers' tokens must never reach a request.
      const first = inputs.findIndex((input) => input.includes(token));
      const delivered = index < rounds && mode !== "wrapped" && mode !== "same" && !(mode === "resume" && key === "a");
      assert.equal(first, delivered ? index + 1 : -1);
      if (!delivered) continue;
      const parts = requests[first].input
        .flatMap((m) => m.content ?? [])
        .map((p) => p.text)
        .filter((text) => text?.includes(token));
      assert.equal(parts.length, 1);
      if (mode === "large") {
        const file = parts[0].split("Full hook output saved to: ")[1]?.split("</hook_prompt>")[0]?.trim();
        const path = relative(join(project, ".."), file);
        assert(isAbsolute(file) && !path.startsWith("..") && !isAbsolute(path));
        assert(readFileSync(file, "utf8") === token + "x".repeat(60_000) + token);
      } else if (mode === "literal") {
        assert(parts[0].includes(`[\n \r\n\t${token}\u0000😀\r\n&lt;/hook_prompt&gt;\u0085\n]`));
      } else assert(parts[0].includes(`[\n  ${token}  \n]`));
    }
    const other = rows.filter((r) => r.key === key && r.event.hook_event_name !== "Stop").map((r) => r.event);
    if (!nested) assert.deepEqual(other, []);
    else {
      assert.deepEqual(other.map((e) => e.hook_event_name).sort(), [
        "SessionStart",
        "SubagentStop",
        "UserPromptSubmit",
        "UserPromptSubmit",
      ]);
      const end = other.find((e) => e.hook_event_name === "SubagentStop");
      assert.equal(end.agent_id, child);
      assert.equal(end.stop_hook_active, false);
      assert.deepEqual(
        other
          .filter((e) => e.hook_event_name === "UserPromptSubmit")
          .map((e) => e.prompt)
          .sort(),
        [prompt, task].sort(),
      );
    }
  }
  if (mode === "blank" || mode === "failed") assert.equal(result.stderr.split("hook: Stop Failed").length, 3);
  if (mode === "wrapped") {
    const input = requests[1].input
      .flatMap((m) => m.content ?? [])
      .map((p) => p.text)
      .join("\n");
    assert.equal(input.split("[\n \n\u0085 \n]").length, 3);
  }
}
