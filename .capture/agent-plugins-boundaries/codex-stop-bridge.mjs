// Production CLI → moved export → native marketplace. Only the package
// crosses the boundary between the author and the second compiler.
import assert from "node:assert/strict";
import { copyFileSync, cpSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

import { build, installSdk, schema } from "./codex-bridge.mjs";
import { writeCompanion } from "./codex-mixed.mjs";
import { delegatedRequest, delegation, task, verifyDelegation } from "./codex-sessions.mjs";

const commands = ["good", "good", "exit", "invalid", "overflow", "silent", "space", "late"];
const keys = ["a", "b"];
const initialRelease = "1.0.0";
const read = (path) => JSON.parse(readFileSync(path, "utf8"));

export async function driveStopBridge({ run, project, capture, json, install, turn }, version, mixed) {
  const control = join(run, "mode");
  async function add(key, release) {
    const market = `stop-${key}`;
    const work = join(run, market);
    const source = join(work, "source");
    const plugin = join(source, "plugin");
    const hasStart = key === "b" || release !== initialRelease;
    installSdk(source);
    json(join(plugin, "plugin.json"), { $schema: `${schema}plugin.schema.json`, name: "state", version: release });
    const command = (kind) => ({ command: "node", args: ["${PLUGIN_ROOT}/record.mjs", kind] });
    json(join(plugin, "hooks.json"), {
      $schema: `${schema}hooks.schema.json`,
      hooks: { Stop: commands.map(command), ...(hasStart && { SessionStart: [command("start")] }) },
    });
    copyFileSync(new URL("./codex-stop-command.mjs", import.meta.url), join(plugin, "command.mjs"));
    writeFileSync(join(plugin, "record.mjs"), 'import { main } from "./command.mjs"; main();');
    writeFileSync(
      join(plugin, "probe.mjs"),
      `export const {key,capture,control}=${JSON.stringify({ key, capture, control })};`,
    );
    writeFileSync(
      join(source, "entry.ts"),
      `
      import { definePlugin, hook, preventStop } from "@hooknostic/sdk";
      import { record } from "./plugin/command.mjs";
      export default definePlugin({name:"state", hooks:[
        hook("turn.stop",{id:"again",fields:["continuationActive"],capabilities:{prevent:"required"},
          run:(event,ctx)=>{
            if(event.raw.continuation_active!==event.continuationActive)throw Error("flag");
            const reason=record(event.raw,"typed",ctx.plugin.root,ctx.harness.id);
            if(reason)return preventStop(reason);
          }})
      ]});`,
    );
    build(source, {
      entry: "entry.ts",
      components: { root: "plugin" },
      targets: { portable: { format: "agent-plugins", specVersion: "1.1.0", output: "export" } },
    });
    const consumer = join(work, `consumer-${release}`);
    cpSync(join(source, "export"), join(consumer, "input"), { recursive: true });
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
      const kinds = step === denied ? [] : [...commands, "typed"];
      const expected = [...(start ? ["start"] : []), ...kinds, ...(follow ? kinds : [])];
      assert.deepEqual(portable.map((r) => r.kind).sort(), expected.sort());
      for (const active of follow ? [false, true] : [false]) {
        const stops = portable.filter((r) => r.input.continuation_active === active);
        assert.deepEqual(stops.map((r) => r.kind).sort(), [...kinds].sort());
      }
      for (const row of portable) {
        const { kind, token, input, root, data } = row;
        const isStart = kind === "start";
        assert.deepEqual(input, {
          session_id: session,
          cwd: project,
          hook_event_name: isStart ? "SessionStart" : "Stop",
          ...(!isStart && { continuation_active: input.continuation_active }),
        });
        assert.equal(row.mode, prompt.split(" ")[0]);
        assert.equal(row.release, release);
        assert.equal(root, portable[0].root);
        assert.equal(root !== initial.root, afterUpdate);
        assert.equal(root, row.PLUGIN_ROOT);
        assert.equal(root, row.cwd);
        assert(isAbsolute(data));
        assert.equal(data, initial.data);
        assert.notEqual(data, first.rows.find((r) => r.key !== key && r.input).data);
        if (step !== first || input.continuation_active) assert.equal(row.previous, key);
        if (kind === "typed") {
          assert.equal(row.client, "agent-plugins");
          // Prove the hook really asked again, even when A abstained on
          // the first response. The client's request count proves the cap.
          if (input.continuation_active)
            assert.equal(readFileSync(join(data, row.mode + "-repeated"), "utf8"), token);
        }
        const accepted =
          follow && !input.continuation_active && !(step === resume && key === "a") && ["typed", "good"].includes(kind);
        assert.equal(
          inputs.findIndex((text) => text.includes(token)),
          isStart && step !== denied ? 0 : accepted ? 1 : -1,
        );
        if (accepted) assert.equal(next.split(`[\n  ${token}\n\n]`).length, 2);
      }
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
