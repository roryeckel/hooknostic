// Identical portable input for each native Stop host. Only the export
// crosses the boundary between the author and the second compiler.
import assert from "node:assert/strict";
import { copyFileSync, cpSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { build, installSdk, schema } from "./session-package.mjs";

export const commands = ["good", "good", "exit", "invalid", "overflow", "silent", "space", "late"];

export function stopPackage({ work, json, capture, control, key, name, release, hasStart }) {
  const source = join(work, "source");
  const plugin = join(source, "plugin");
  installSdk(source);
  json(join(plugin, "plugin.json"), { $schema: `${schema}plugin.schema.json`, name, version: release });
  const command = (kind) => ({ command: "node", args: ["${PLUGIN_ROOT}/record.mjs", kind] });
  json(join(plugin, "hooks.json"), {
    $schema: `${schema}hooks.schema.json`,
    hooks: { Stop: commands.map(command), ...(hasStart && { SessionStart: [command("start")] }) },
  });
  copyFileSync(new URL("./stop-command.mjs", import.meta.url), join(plugin, "command.mjs"));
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
    export default definePlugin({name:${JSON.stringify(name)}, hooks:[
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
  return consumer;
}

// The host-specific verifier identifies the root requests and their new
// feedback. The same commands and portable inputs must work on both hosts.
export function verifyStopGroup(rows, { project, session, mode, release, start, messages, next, reasons }) {
  const denied = mode === "deny-a";
  const follow = !denied && mode !== "failed";
  const kinds = denied ? [] : [...commands, "typed"];
  const expected = [...(start ? ["start"] : []), ...kinds, ...(follow ? kinds : [])];
  assert.deepEqual(rows.map((r) => r.kind).sort(), expected.sort());
  for (const active of follow ? [false, true] : [false]) {
    const stops = rows.filter((r) => r.input.continuation_active === active);
    assert.deepEqual(stops.map((r) => r.kind).sort(), [...kinds].sort());
  }
  for (const row of rows) {
    const { key, kind, token, input, root, data } = row;
    const isStart = kind === "start";
    assert.deepEqual(input, {
      session_id: session,
      cwd: project,
      hook_event_name: isStart ? "SessionStart" : "Stop",
      ...(!isStart && { continuation_active: input.continuation_active }),
    });
    assert.equal(row.mode, mode);
    assert.equal(row.release, release);
    assert.equal(root, row.PLUGIN_ROOT);
    assert.equal(root, row.cwd);
    if (mode !== "new" || input.continuation_active) assert.equal(row.previous, key);
    if (kind === "typed") {
      assert.equal(row.client, "agent-plugins");
      // Prove the hook really asked again, even when A abstained on
      // the first response. The client's request count proves the cap.
      if (input.continuation_active) assert.equal(readFileSync(join(data, mode + "-repeated"), "utf8"), token);
    }
    const accepted =
      follow && !input.continuation_active && !(mode === "resume" && key === "a") && ["typed", "good"].includes(kind);
    assert.equal(
      messages.findIndex((text) => text.includes(token)),
      isStart && !denied ? 0 : accepted ? next : -1,
      `${mode} ${key} ${kind}`,
    );
    if (accepted) assert.equal(reasons.split(`[\n  ${token}\n\n]`).length, 2);
  }
}
