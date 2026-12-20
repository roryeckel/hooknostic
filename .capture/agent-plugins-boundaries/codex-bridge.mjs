// Install two independent translations of actual standalone CLI exports.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { verifyCompanion, writeCompanion } from "./codex-mixed.mjs";
import { delegation, verifyDelegation } from "./codex-sessions.mjs";

const repo = fileURLToPath(new URL("../../", import.meta.url));
export const schema = "https://agent-plugins.org/schemas/1.1.0/";
const kinds = ["good", "good", "noisy", "invalid", "exit", "late", "overflow"];
const literal = 'x & y "quoted" $HOME ${UNSET} 🧪';
const read = (path) => JSON.parse(readFileSync(path, "utf8"));

export function installSdk(source) {
  const sdk = join(source, "node_modules/@hooknostic/sdk");
  mkdirSync(sdk, { recursive: true });
  for (const file of ["dist", "package.json", "LICENSE"])
    cpSync(join(repo, "packages/sdk", file), join(sdk, file), { recursive: true });
}

export function build(cwd, config) {
  writeFileSync(join(cwd, "hooknostic.config.ts"), `export default ${JSON.stringify(config)};`);
  return JSON.parse(
    execFileSync(process.execPath, [join(repo, "packages/cli/bin/hooknostic.mjs"), "build", "--json"], {
      cwd,
      encoding: "utf8",
    }),
  );
}

export async function driveBridge({ run, project, capture, json, install, turn }, targetVersion, mixed = false) {
  const markers = { a: randomUUID(), b: randomUUID() };
  async function add(key, release) {
    const market = `bridge-${key}`;
    const work = join(run, market);
    const source = join(work, "source");
    const plugin = join(source, "plugin");
    installSdk(source);
    json(join(plugin, "plugin.json"), {
      $schema: `${schema}plugin.schema.json`,
      name: "state",
      version: release,
      description: "Session probe",
    });
    const commands = kinds.map((kind) => ({
      command: "node",
      args: ["${PLUGIN_ROOT}/record.mjs", kind, "${PLUGIN_DATA}", "${PLUGIN_ROOT}", literal],
    }));
    json(join(plugin, "hooks.json"), {
      $schema: `${schema}hooks.schema.json`,
      hooks: { SessionStart: commands },
    });
    writeFileSync(
      join(plugin, "record.mjs"),
      `import {randomUUID} from "node:crypto";
       import {existsSync,readFileSync,writeFileSync} from "node:fs";
       import {join} from "node:path";
       const input=JSON.parse(readFileSync(0,"utf8"));
       const {PLUGIN_ROOT:root,PLUGIN_DATA:data}=process.env;
       const [kind,dataArg,rootArg,literal]=process.argv.slice(2);
       const state=join(data,"owner");
       const key=${JSON.stringify(key)}, token=randomUUID();
       const release=JSON.parse(readFileSync("plugin.json","utf8")).version;
       const previous=existsSync(state)?readFileSync(state,"utf8"):null;
       if(kind==="noisy"&&!previous)writeFileSync(state,key,{flag:"wx"});
       writeFileSync(join(${JSON.stringify(capture)},token+".json"),JSON.stringify({
         input,key,kind,token,root,data,rootArg,dataArg,literal,release,previous,cwd:process.cwd(),dir:import.meta.dirname
       }));
       const reply=JSON.stringify({additional_context:token});
       if(kind==="noisy")process.stderr.write("x".repeat(300000));
       if(kind==="overflow")process.stderr.write("x".repeat(1048576));
       process.stdout.write(kind==="invalid"?reply+reply:reply);
       if(kind==="exit")process.exitCode=1;
       if(kind==="late")setTimeout(()=>{},30000);`,
    );
    writeFileSync(
      join(source, "entry.ts"),
      `import {definePlugin,hook,addContext} from "@hooknostic/sdk";
       export default definePlugin({name:"state",hooks:[
         hook("session.start",{id:"first",capabilities:{"context.add":"required"},run:()=>addContext("${markers[key]}:${release}")}),
         hook("session.start",{id:"second",capabilities:{"context.add":"required"},run:()=>addContext("after-${key}")})
       ]});`,
    );
    build(source, {
      entry: "entry.ts",
      components: { root: "plugin" },
      targets: { portable: { format: "agent-plugins", specVersion: "1.1.0", output: "export" } },
    });
    // Only the mixed control also gets a new entry and its own SDK.
    const consumer = join(work, `consumer-${release}`);
    cpSync(join(source, "export"), join(consumer, "input"), { recursive: true });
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
