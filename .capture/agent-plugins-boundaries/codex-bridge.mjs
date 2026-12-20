// Install two independent translations of actual standalone CLI exports.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { cpSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";

import { verifyCompanion, writeCompanion } from "./codex-mixed.mjs";
import { delegation, verifyDelegation } from "./codex-sessions.mjs";

import { build, installSdk, kinds, literal, read, schema, sessionPackage } from "./session-package.mjs";

export async function driveBridge({ run, project, capture, json, install, turn }, targetVersion, mixed = false) {
  const markers = { a: randomUUID(), b: randomUUID() };
  async function add(key, release) {
    const market = `bridge-${key}`;
    const work = join(run, market);
    const consumer = sessionPackage({ work, json, capture, name: "state", key, release, markers });
    // Only the mixed control also gets a new entry and its own SDK.
    if (mixed) installSdk(consumer);
    const report = build(consumer, {
      ...(mixed && writeCompanion(consumer, key, release, capture)),
      components: { root: "input" },
      targets: {
        editor: { adapter: "codex", delivery: "package", version: targetVersion, output: "native", hookBridge: {} },
      },
    });
    assert.equal(report.targets.editor.projection.bridge.route, "translated");
    const pkg = join(work, "native");
    cpSync(join(consumer, "native"), pkg, { recursive: true });
    const portable = read(join(pkg, "portable/hooks.json"));
    assert.equal(portable.hooks.SessionStart.length, 8);
    assert.deepEqual(portable, read(join(consumer, "input/hooks.json")));
    // Fail just the native dispatcher in a new scratch release. Its
    // onFailure policy must protect the prompt; the bridge must still run.
    if (release === "1.0.2") writeFileSync(join(pkg, "hooknostic/hooknostic.mjs"), "process.exitCode=1;");
    if (release === "1.0.0") {
      json(join(work, ".agents/plugins/marketplace.json"), {
        name: market,
        interface: { displayName: market },
        plugins: [{ name: "state", source: { source: "local", path: "./native" } }],
      });
      await install(["marketplace", "add", work]);
    }
    await install(["add", `state@${market}`]);
  }
  await add("a", "1.0.0");
  await add("b", "1.0.0");
  const first = await turn("new", markers);
  const session = first.rows.find((row) => row.input)?.input.session_id;
  assert(session, first.result.stderr);
  const resume = await turn("resume", markers, session);
  await add("a", "1.0.1");
  const updated = await turn("updated", markers, undefined, delegation());
  const steps = { first, resume, updated };
  if (!mixed) return verifyBridge(steps, project);
  const denyA = await turn("deny-a", markers);
  const denyB = await turn("deny-b", markers, session);
  await add("a", "1.0.2");
  const failure = await turn("failure", markers);
  verifyBridge(verifyCompanion({ ...steps, denyA, denyB, failure }, project, kinds.length), project);
}

export function verifyBridge({ first, resume, updated }, project) {
  for (const step of [first, resume, updated]) {
    const { result, requests, errors, rows, markers } = step;
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(errors, []);
    assert.equal(requests.length, step === updated ? 4 : 1);
    if (step === updated) verifyDelegation(requests);
    assert.equal(rows.length, step === resume ? 0 : 2 * kinds.length);
    if (step === resume) continue;
    const input = requests[0].input;
    const text = input
      .filter((m) => m.role === "developer")
      .flatMap((m) => m.content.map((p) => p.text))
      .join("\n");
    const session = rows[0].input.session_id;
    assert(session && (session === first.rows[0].input.session_id) === (step === first));
    assert.equal(new Set(rows.map((row) => row.data)).size, 2);
    for (const key of ["a", "b"]) {
      const release = step === updated && key === "a" ? "1.0.1" : "1.0.0";
      const group = rows.filter((r) => r.key === key);
      assert.deepEqual(group.map((r) => r.kind).sort(), [...kinds].sort());
      const initial = first.rows.find((r) => r.key === key);
      assert.equal(text.split(`${markers[key]}:${release}\nafter-${key}`).length, 2);
      for (const row of group) {
        assert.deepEqual(row.input, { session_id: session, cwd: project, hook_event_name: "SessionStart" });
        assert.equal(row.release, release);
        assert.equal(row.root === initial.root, release === "1.0.0");
        assert.equal(row.root, group[0].root);
        assert.equal(row.root, row.rootArg);
        assert.equal(row.root, row.cwd);
        assert.equal(row.root, row.dir);
        assert.equal(row.literal, literal);
        assert(isAbsolute(row.data));
        assert.equal(row.data, initial.data);
        assert.equal(row.data, row.dataArg);
        if (step === updated) assert.equal(row.previous, key);
        if (["good", "noisy"].includes(row.kind)) assert.equal(text.split(row.token).length, 2);
        else assert(!JSON.stringify(input).includes(row.token));
      }
    }
  }
}

// Context limits belong to the client after the successful replies reach
// its normal request preparation. Check the full bytes, not just the preview.
export async function driveBridgeSizes({ run, json, install, turn }, version) {
  const work = join(run, "sizes");
  const plan = join(work, "size.json");
  json(join(work, "input/plugin.json"), { $schema: `${schema}plugin.schema.json`, name: "size" });
  json(join(work, "input/hooks.json"), {
    $schema: `${schema}hooks.schema.json`,
    hooks: { SessionStart: [{ command: "node", args: ["${PLUGIN_ROOT}/size.mjs"] }] },
  });
  writeFileSync(
    join(work, "input/size.mjs"),
    `import {readFileSync} from "node:fs";
     JSON.parse(readFileSync(0,"utf8"));
     const {front,middle,back,n}=JSON.parse(readFileSync(${JSON.stringify(plan)}));
     const additional_context=front+"x".repeat(n/2)+middle+"x".repeat(n/2)+back;
     process.stdout.write(JSON.stringify({additional_context}));`,
  );
  build(work, {
    components: { root: "input" },
    targets: {
      codex: { delivery: "package", version, output: "native", hookBridge: { maxOutputBytes: 17 * 1024 * 1024 } },
    },
  });
  json(join(work, ".agents/plugins/marketplace.json"), {
    name: "sizes",
    interface: { displayName: "sizes" },
    plugins: [{ name: "size", source: { source: "local", path: "./native" } }],
  });
  await install(["marketplace", "add", work]);
  await install(["add", "size@sizes"]);
  for (const n of [4096, 16_384, 1024 * 1024, 8 * 1024 * 1024, 16 * 1024 * 1024]) {
    const markers = { front: randomUUID(), middle: randomUUID(), back: randomUUID(), n };
    json(plan, markers);
    verifySize(await turn(`size${n}`, markers), run);
  }
}

export function verifySize({ result, requests, errors, markers: { front, middle, back, n } }, run) {
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(errors, []);
  assert.equal(requests.length, 1);
  const text = requests[0].input
    .filter((m) => m.role === "developer")
    .flatMap((m) => m.content.map((p) => p.text))
    .find((t) => t?.includes(front));
  const expected = front + "x".repeat(n / 2) + middle + "x".repeat(n / 2) + back;
  if (n === 4096) return assert.equal(text, expected);
  assert(text?.includes(back) && !text.includes(middle));
  const path = text.split("Full hook output saved to: ")[1]?.trim();
  assert(path && isAbsolute(path) && !relative(run, path).startsWith("..") && !isAbsolute(relative(run, path)));
  assert(readFileSync(path, "utf8") === expected, `Incomplete saved context for ${n} bytes`);
}
