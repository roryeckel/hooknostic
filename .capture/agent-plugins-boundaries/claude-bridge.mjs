import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { cpSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";

import { blockedTurns, plugins as names, verifyMixed } from "./claude-mixed.mjs";
import { writeCompanion } from "./native-entry.mjs";
import { build, kinds, literal, read, schema, sessionPackage } from "./session-package.mjs";

const keys = Object.keys(names);
const blocks = (request) => request.messages.flatMap((m) => m.content);
const agents = (turn) => turn.requests.filter((r) => r.tools?.length);
const session = (turn) => JSON.parse(turn.result.stdout).session_id;

export async function driveClaudeBridge(probe, version, mixed = false) {
  const { run, project, config, capture, json, plugin, list, turn, turns } = probe;
  const market = join(run, "local market");
  const markers = { a: randomUUID(), b: randomUUID() };
  const target = {
    adapter: "claude",
    delivery: "package",
    version,
    output: "native",
    hookBridge: { assumeUniquePluginName: true },
  };
  function compile(key, release) {
    const name = names[key];
    const consumer = sessionPackage({ work: join(run, key), json, capture, name, key, release, markers });
    const report = build(consumer, {
      ...(mixed && writeCompanion(consumer, key, release, capture)),
      components: { root: "input" },
      targets: { editor: target },
    });
    const bridge = report.targets.editor.projection.bridge;
    assert.equal(bridge.route, "translated");
    assert.equal(bridge.assumeUniquePluginName, true);
    const destination = join(market, name);
    cpSync(join(consumer, "native"), destination, { recursive: true });
    const inner = read(join(destination, "portable/hooks.json"));
    assert.equal(inner.hooks.SessionStart.length, kinds.length + 1);
    assert.deepEqual(inner, read(join(consumer, "input/hooks.json")));
  }
  for (const key of keys) compile(key, "1.0.0");
  json(join(market, ".claude-plugin/marketplace.json"), {
    name: "tests",
    owner: { name: "Hooknostic" },
    plugins: Object.values(names).map((name) => ({ name, source: `./${name}`, description: "Session probe" })),
  });
  await plugin(["marketplace", "add", market]);
  for (const name of Object.values(names)) await plugin(["install", `${name}@tests`, "--scope", "user"]);
  const before = await list();
  const first = await turn("first");
  await turn("resume", { resume: first });
  await turn("fork", { resume: first, args: ["--fork-session"] });
  compile("a", "1.0.1");
  await plugin(["update", `${names.a}@tests`]);
  const after = await list();
  await turn("updated", {
    script: [
      { kind: "tool", toolName: "Agent" },
      { kind: "text", text: "done" },
    ],
  });
  if (mixed) await blockedTurns(turn, market, first);
  const records = { version: probe.version, run, project, config, markers, before, after, turns, mixed };
  json(join(run, "bridge.json"), records);
  verifyClaudeBridge(records);
  assert.equal(readdirSync(capture).length, Object.values(turns).flatMap((step) => step.rows).length);
}

export function verifyClaudeBridge(records) {
  const { run, project, config, markers, before, after } = records;
  const turns = records.mixed ? verifyMixed(records, false) : records.turns;
  const ids = new Set();
  const tokens = new Set();
  for (const label of ["first", "resume", "fork", "updated"]) {
    const step = turns[label];
    assert.equal(step.result.code, 0, label);
    assert.deepEqual(step.errors, []);
    const requests = agents(step);
    assert.equal(requests.length, label === "updated" ? 3 : 1, label);
    assert(JSON.stringify(requests[0].messages).includes(step.prompt));
    const id = session(step);
    assert(id);
    if (label === "resume") {
      assert.equal(id, session(turns.first));
      assert.deepEqual(step.rows, []);
      continue;
    }
    assert(!ids.has(id));
    ids.add(id);
    if (label === "updated") {
      const parts = blocks(requests[2]);
      const call = parts.find((p) => p.type === "tool_use" && p.name === "Agent");
      assert(call?.id && call.input.prompt);
      assert(JSON.stringify(requests[1].messages).includes(call.input.prompt));
      assert(parts.some((p) => p.type === "tool_result" && p.tool_use_id === call.id && !p.is_error));
    }
    // A fork also contains historical messages. Only the new context can
    // establish delivery of this invocation's TypeScript group.
    const context = blocks(requests[0]).findLast((p) =>
      p.text?.includes("SessionStart hook additional context:"),
    )?.text;
    assert(context, label);
    assert.equal(step.rows.length, keys.length * kinds.length);
    for (const key of keys) {
      const name = names[key];
      const release = key === "a" && label === "updated" ? "1.0.1" : "1.0.0";
      const installed = (label === "updated" ? after : before).filter((p) => p.id === `${name}@tests`);
      assert.equal(installed.length, 1);
      assert.equal(installed[0].enabled, true);
      assert.equal(installed[0].scope, "user");
      assert.equal(installed[0].version, release);
      const group = step.rows.filter((r) => r.key === key);
      assert.deepEqual(group.map((r) => r.kind).sort(), [...kinds].sort());
      assert.equal(context.split(`${markers[key]}:${release}\nafter-${key}`).length, 2);
      for (const row of group) {
        assert.deepEqual(row.input, { session_id: id, cwd: project, hook_event_name: "SessionStart" });
        assert.equal(row.release, release);
        assert.equal(row.root, join(run, "local market", name, "portable"));
        assert.equal(row.root, row.dir);
        assert.equal(row.root, row.cwd);
        assert.equal(row.root, row.rootArg);
        assert.equal(row.data, join(config, "plugins/data", `${name}-tests`));
        assert.equal(row.data, row.dataArg);
        assert.equal(row.literal, literal);
        if (label !== "first") assert.equal(row.previous, key);
        else if (row.kind === "noisy") assert.equal(row.previous, null);
        assert(row.token && !tokens.has(row.token));
        tokens.add(row.token);
        if (["good", "noisy"].includes(row.kind)) assert.equal(context.split(row.token).length, 2);
        else assert(!JSON.stringify(requests).includes(row.token));
      }
    }
  }
}

/** The client may manage large context after it receives the full value. */
export async function driveClaudeSizes({ run, json, plugin, turn, turns }, version) {
  const work = join(run, "sizes");
  const plan = join(work, "size.json");
  json(join(work, "input/plugin.json"), { $schema: `${schema}plugin.schema.json`, name: "size" });
  json(join(work, "input/hooks.json"), {
    $schema: `${schema}hooks.schema.json`,
    hooks: {
      SessionStart: [{ command: "node", args: ["${PLUGIN_ROOT}/size.mjs"] }],
    },
  });
  writeFileSync(
    join(work, "input/size.mjs"),
    `import {readFileSync} from "node:fs";
    JSON.parse(readFileSync(0,"utf8"));
    const {front,n,back}=JSON.parse(readFileSync(${JSON.stringify(plan)}));
    process.stdout.write(JSON.stringify({additional_context:front+"x".repeat(n)+back}));`,
  );
  build(work, {
    components: { root: "input" },
    targets: {
      claude: {
        delivery: "package",
        version,
        output: "native",
        hookBridge: { assumeUniquePluginName: true, maxOutputBytes: 17 * 1024 * 1024 },
      },
    },
  });
  json(join(work, ".claude-plugin/marketplace.json"), {
    name: "sizes",
    owner: { name: "Hooknostic" },
    plugins: [{ name: "size", source: "./native", description: "Size probe" }],
  });
  await plugin(["marketplace", "add", work]);
  await plugin(["install", "size@sizes", "--scope", "user"]);
  for (const n of [4096, 16384, 1024 * 1024, 8 * 1024 * 1024, 16 * 1024 * 1024]) {
    const front = randomUUID(),
      back = randomUUID();
    json(plan, { front, n, back });
    const label = `size${n}`;
    await turn(label);
    const requests = agents(turns[label]);
    assert.equal(requests.length, 1);
    const text = blocks(requests[0]).find((p) => p.text?.includes(front))?.text;
    assert(text, label);
    const expected = front + "x".repeat(n) + back;
    if (n === 4096) assert(text.includes(expected));
    else {
      const file = text.match(/Full output saved to: (.+)/)?.[1];
      assert(file && isAbsolute(file));
      const local = relative(run, realpathSync.native(file));
      assert(!local.startsWith("..") && !isAbsolute(local));
      assert(readFileSync(file, "utf8") === expected, `Incomplete saved context: ${n}`);
    }
  }
}
