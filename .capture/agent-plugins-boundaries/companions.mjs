// All three translated packages, each with its own native dispatcher.
// Bound the requests by the scripted answer, independently of the flag
// whose behavior is under test.
import assert from "node:assert/strict";
import { cpSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { build, installSdk, schema } from "./session-package.mjs";

const names = ["starts", "stops", "both"];
const cases = {
  portable: ["first", "done"],
  together: ["ask", "done"],
  again: ["ask", "again", "done"],
  native: ["ask", "done"],
  reset: ["first", "done"],
  failed: ["error"],
};

function compile({ run, capture, json }, client, version, name, control) {
  const work = join(run, name);
  installSdk(work);
  json(join(work, "input/plugin.json"), { $schema: `${schema}plugin.schema.json`, name, version: "1.0.0" });
  const command = { command: "node", args: ["${PLUGIN_ROOT}/probe.mjs"] };
  json(join(work, "input/hooks.json"), {
    $schema: `${schema}hooks.schema.json`,
    hooks: {
      ...(name !== "stops" && { SessionStart: [command] }),
      ...(name !== "starts" && { Stop: [command] }),
    },
  });
  const recorder = `
    import { randomUUID } from "node:crypto";
    import { existsSync, readFileSync, writeFileSync } from "node:fs";
    import { join } from "node:path";
    const { name, capture, control } = ${JSON.stringify({ name, capture, control })};
    function record(e, root) {
      const mode = readFileSync(control, "utf8");
      const token = randomUUID();
      writeFileSync(join(capture, token + ".json"), JSON.stringify({ name, mode, token, e, root }));
      return token;
    }`;
  writeFileSync(
    join(work, "input/probe.mjs"),
    `${recorder}
    const e = JSON.parse(readFileSync(0, "utf8"));
    const mode = readFileSync(control, "utf8");
    const token = record(e, process.env.PLUGIN_ROOT);
    if (e.hook_event_name === "SessionStart") {
      process.stdout.write(JSON.stringify({ additional_context: token }));
    } else if (mode === "failed") {
      process.exitCode = 1;
    } else if (mode !== "native" || e.continuation_active) {
      // Bound a defective bridge too. Even on "again" we expect at most
      // two active responses. Keep proof of the attempts outside the client.
      if (e.continuation_active) {
        const marker = join(process.env.PLUGIN_DATA, mode);
        writeFileSync(existsSync(marker) ? marker + "-2" : marker, token, {flag:"wx"});
      }
      process.stdout.write(JSON.stringify({ decision: "continue", reason: token }));
    }`,
  );
  writeFileSync(
    join(work, "entry.ts"),
    `${recorder}
    import { addContext, definePlugin, hook, preventStop } from "@hooknostic/sdk";
    const context = (e, ctx) => addContext(record(e, ctx.plugin.root));
    export default definePlugin({name, hooks: [
      hook("session.start", {id:"start", capabilities:{"context.add":"required"}, run:context}),
      hook("prompt.before", {id:"prompt", capabilities:{"context.add":"required"}, run:context}),
      hook("turn.stop", {id:"stop", fields:["lastMessage","continuationActive"], capabilities:{prevent:"required"},
        run(e, ctx) {
          const token = record(e, ctx.plugin.root);
          if (e.lastMessage === "error") throw Error("intentional stop failure");
          if (e.lastMessage === "ask" || e.lastMessage === "again") return preventStop(token);
        }})
    ]});`,
  );
  const editor = {
    adapter: client,
    version,
    delivery: "package",
    output: "native",
    hookBridge: client === "claude" ? { assumeUniquePluginName: true } : {},
  };
  const report = build(work, {
    entry: "entry.ts",
    components: { root: "input" },
    runtime: { onHookError: "block" },
    targets: { editor },
  });
  const bridge = report.targets.editor.projection.bridge;
  assert.equal(bridge.route, "translated");
  assert.deepEqual(
    bridge.native.map((r) => r.event),
    ["session.start", "prompt.before", "turn.stop"],
  );
  assert.equal(bridge.maxConsecutiveContinuations, name === "starts" ? undefined : 1);
  cpSync(join(work, "native"), join(run, "market", name), { recursive: true });
}

export async function driveCompanions(probe, version, client) {
  const { run, project, capture, json, plugin, install, turn } = probe;
  const control = join(run, "mode");
  const market = join(run, "market");
  const claude = client === "claude";
  for (const name of names) compile(probe, client, version, name, control);
  const plugins = names.map((name) => ({
    name,
    description: "Companion probe",
    source: claude ? `./${name}` : { source: "local", path: `./${name}` },
  }));
  if (claude) {
    json(join(market, ".claude-plugin/marketplace.json"), { name: "tests", owner: { name: "Tests" }, plugins });
    await plugin(["marketplace", "add", market]);
    for (const name of names) await plugin(["install", `${name}@tests`, "--scope", "user"]);
  } else {
    json(join(market, ".agents/plugins/marketplace.json"), {
      name: "tests",
      interface: { displayName: "Tests" },
      plugins,
    });
    await install(["marketplace", "add", market]);
    for (const name of names) await install(["add", `${name}@tests`]);
  }
  const turns = {};
  for (const [mode, answers] of Object.entries(cases)) {
    writeFileSync(control, mode);
    const script = answers.map((text) => ({ kind: "text", text }));
    const resume =
      mode === "reset" ? turns.native.rows.find((r) => r.e.event === "session.start").e.session.id : undefined;
    if (claude) {
      await turn(mode, { script, resume });
      turns[mode] = probe.turns[mode];
    } else turns[mode] = await turn(mode, {}, resume, script);
    verifyTurn(turns[mode], {
      client,
      project,
      mode,
      resume,
      initial: turns.portable.rows,
      home: claude ? probe.config : probe.home,
    });
  }
  assert.equal(readdirSync(capture).length, Object.values(turns).flatMap((t) => t.rows).length);
}

export function verifyTurn(
  { rows, requests, errors, result, prompt },
  { client, project, mode, resume, initial, home },
) {
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(errors, []);
  const answers = cases[mode];
  const claude = client === "claude";
  const inputs = requests.filter((r) => !claude || r.tools?.length).map((r) => (claude ? r.messages : r.input));
  const messages = inputs.map((input) => JSON.stringify(input));
  // Claude also repeats the feedback in a user message. Check just the
  // latest feedback, separately from both that copy and earlier rounds.
  const feedback = inputs
    .slice(1)
    .map((input) => JSON.stringify(claude ? input.findLast((m) => m.role === "system") : input.at(-1)));
  assert.equal(messages.length, answers.length);
  assert(messages[0].includes(prompt));
  const id = rows.find((r) => r.e.event === "session.start")?.e.session.id;
  assert(id && (!resume || id === resume));
  assert.equal(new Set(rows.map((r) => r.token)).size, rows.length);
  assert(rows.every((r) => names.includes(r.name) && r.mode === mode && r.token));
  for (const name of names) {
    const group = rows.filter((r) => r.name === name);
    const start = name !== "stops" && !resume;
    const stops = name !== "starts";
    const expected = [
      "session.start",
      "prompt.before",
      ...answers.map(() => "turn.stop"),
      ...(start ? ["SessionStart"] : []),
      ...(stops ? answers.map(() => "Stop") : []),
    ];
    assert.deepEqual(group.map(({ e }) => e.event ?? e.hook_event_name).sort(), expected.sort());
    const root = initial.find((r) => r.name === name && r.e.hook_event_name)?.root;
    assert(root);
    const seen = [];
    const active = [];
    for (const { e, token, root: installed } of group) {
      assert.equal(installed, root);
      let request = 0;
      if (e.event) {
        assert.equal(e.session.id, id);
        assert.equal(e.session.cwd, project);
        assert.equal(e.harness.id, client);
        assert.equal(e.correlation.agentId, undefined);
        if (e.event === "session.start") assert.equal(e.how, resume ? "resume" : "startup");
        if (e.event === "prompt.before") assert.equal(e.prompt, prompt);
        if (e.event === "turn.stop") {
          const i = answers.indexOf(e.lastMessage);
          assert(i >= 0);
          seen.push(e.lastMessage);
          assert.equal(e.raw.stop_hook_active, i > 0);
          assert.equal(e.continuationActive, i > 0);
          request = ["ask", "again"].includes(e.lastMessage) ? i + 1 : -1;
        }
      } else {
        const stop = e.hook_event_name === "Stop";
        assert.deepEqual(e, {
          hook_event_name: stop ? "Stop" : "SessionStart",
          session_id: id,
          cwd: project,
          ...(stop && { continuation_active: Boolean(e.continuation_active) }),
        });
        if (stop) {
          if (e.continuation_active) active.push(token);
          request = !e.continuation_active && mode !== "native" && mode !== "failed" ? 1 : -1;
        }
      }
      assert.equal(
        messages.findIndex((text) => text.includes(token)),
        request,
        `${mode} ${name} ${e.event ?? e.hook_event_name}`,
      );
      if (request !== 0)
        feedback.forEach((text, i) => assert.equal(text.split(token).length - 1, request === i + 1 ? 1 : 0));
    }
    assert.deepEqual(seen.sort(), [...answers].sort());
    assert.equal(active.length, stops ? answers.length - 1 : 0);
    const marker = join(home, "plugins/data", `${name}-tests`, mode);
    const attempted = active.map((_, i) => readFileSync(i === 0 ? marker : `${marker}-2`, "utf8"));
    assert.deepEqual(attempted.sort(), active.sort());
  }
}
