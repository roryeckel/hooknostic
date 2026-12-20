// Production CLI → moved export → native marketplace. Only the package
// crosses the boundary between the author and the second compiler.
import assert from "node:assert/strict";
import { cpSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

import { writeCompanion } from "./codex-mixed.mjs";
import { delegatedRequest, delegation, task, verifyDelegation } from "./codex-sessions.mjs";
import { build, installSdk, read } from "./session-package.mjs";
import { commands, stopPackage, verifyStopGroup } from "./stop-package.mjs";

const keys = ["a", "b"];
const initialRelease = "1.0.0";

export async function driveStopBridge({ run, project, capture, json, install, turn }, version, mixed) {
  const control = join(run, "mode");
  async function add(key, release) {
    const market = `stop-${key}`;
    const work = join(run, market);
    const hasStart = key === "b" || release !== initialRelease;
    const consumer = stopPackage({ work, json, capture, control, key, name: "state", release, hasStart });
    if (mixed) installSdk(consumer);
    const result = build(consumer, {
      ...(mixed && writeCompanion(consumer, key, release, capture)),
      components: { root: "input" },
      targets: { editor: { adapter: "codex", version, delivery: "package", output: "native", hookBridge: {} } },
    });
    const bridge = result.targets.editor.projection.bridge;
    assert.equal(bridge.route, "translated");
    assert.equal(bridge.maxConsecutiveContinuations, 1);
    const pkg = join(work, "native");
    cpSync(join(consumer, "native"), pkg, { recursive: true });
    const portable = read(join(pkg, "portable/hooks.json"));
    assert.deepEqual(portable, read(join(consumer, "input/hooks.json")));
    assert.equal(portable.hooks.Stop.length, commands.length + 1);
    if (release === initialRelease) {
      json(join(work, ".agents/plugins/marketplace.json"), {
        name: market,
        interface: { displayName: market },
        plugins: [{ name: "state", source: { source: "local", path: "./native" } }],
      });
      await install(["marketplace", "add", work]);
    }
    await install(["add", `state@${market}`]);
  }
  for (const key of keys) await add(key, initialRelease);
  const answer = (text) => ({ kind: "text", text });
  const drive = (mode, session, script = [answer(""), answer("done")]) => {
    writeFileSync(control, mode);
    return turn(mode, {}, session, script);
  };
  const first = await drive("new");
  const session = first.rows.find((r) => r.input)?.input.session_id;
  assert(session, first.result.stderr);
  const resume = await drive("resume", session);
  const failed = await drive("failed");
  await add("a", "1.0.1");
  const updated = await drive("updated", undefined, [answer("initial"), ...delegation()]);
  const denied = mixed ? await drive("deny-a") : undefined;
  verifyStopBridge({ first, resume, failed, updated, denied }, project, mixed);
}

export function verifyStopBridge({ first, resume, failed, updated, denied }, project, mixed) {
  const original = first.rows.find((r) => r.input).input.session_id;
  for (const step of [first, resume, failed, updated, ...(mixed ? [denied] : [])]) {
    const { rows, requests, errors, result, prompt } = step;
    assert.deepEqual(errors, []);
    assert.equal(result.code, 0, result.stderr);
    const follow = step !== failed && step !== denied;
    assert.equal(requests.length, step === updated ? 5 : step === denied ? 0 : follow ? 2 : 1);
    const child = step === updated ? verifyDelegation(requests) : undefined;
    const session = rows.find((r) => r.input).input.session_id;
    assert(session && (session === original) === (step === first || step === resume));
    const inputs = requests.map((r) => JSON.stringify(r.input));
    const next = requests[1]?.input
      .at(-1)
      .content.map((p) => p.text)
      .join("\n");
    if (follow) assert.equal(next.split("[\n \n\u0085 \n]").length - 1, step === resume ? 1 : 2);
    assert(rows.every((r) => keys.includes(r.key) && (r.input || r.kind === "native")));
    assert.equal(new Set(rows.map((row) => row.token)).size, rows.length);
    for (const key of keys) {
      const afterUpdate = key === "a" && (step === updated || step === denied);
      const release = afterUpdate ? "1.0.1" : initialRelease;
      const group = rows.filter((r) => r.key === key);
      const initial = first.rows.find((r) => r.key === key && r.input);
      const portable = group.filter((r) => r.input);
      const start = step !== resume && (key === "b" || afterUpdate);
      for (const { root, data } of portable) {
        assert.equal(root, portable[0].root);
        assert.equal(root !== initial.root, afterUpdate);
        assert(isAbsolute(data));
        assert.equal(data, initial.data);
        assert.notEqual(data, first.rows.find((r) => r.key !== key && r.input).data);
      }
      verifyStopGroup(portable, {
        project,
        session,
        mode: prompt.split(" ")[0],
        release,
        start,
        messages: inputs,
        next: 1,
        reasons: next,
      });
      const native = group.filter((r) => r.kind === "native");
      const hasPrompt = key === "b" || afterUpdate;
      const events = mixed
        ? [
            ...(key === "a" ? ["session.start"] : []),
            ...(hasPrompt ? ["prompt.before"] : []),
            ...(child ? ["prompt.before"] : []),
          ]
        : [];
      assert.deepEqual(native.map((r) => r.e.event).sort(), events.sort());
      for (const { e, token, root, client, release: observed } of native) {
        assert.equal(client, "codex");
        assert.equal(observed, release);
        assert.equal(e.session.cwd, project);
        assert.equal(root, portable[0].root);
        assert.equal(e.session.id, session);
        const nested = !!e.correlation.agentId;
        if (nested) assert.equal(e.correlation.agentId, child);
        if (e.event === "prompt.before") assert.equal(e.prompt, nested ? task : prompt);
        else assert.equal(e.how, step === resume ? "resume" : "startup");
        if (step !== denied) {
          const request = nested ? delegatedRequest(requests) : requests[0];
          assert(JSON.stringify(request.input).includes(token));
          if (nested) assert(!requests.some((r) => r !== request && JSON.stringify(r.input).includes(token)));
        }
      }
    }
  }
}
