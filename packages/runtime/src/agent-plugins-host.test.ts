import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, it, vi } from "vitest";

import { hostStandardSession, hostStandardStop, type StandardSessionPlan } from "./agent-plugins-host.js";

const scratch: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  // Windows can retain the child's cwd briefly after taskkill returns.
  for (const path of scratch.splice(0)) await rm(path, { recursive: true, force: true, maxRetries: 5 });
});

async function expectExited(path: string) {
  const pid = Number(readFileSync(path, "utf8"));
  expect(pid).toBeGreaterThan(0);
  await expect
    .poll(() => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        return false;
      }
    })
    .toBe(false);
}

function setup(script: string) {
  const root = mkdtempSync(join(tmpdir(), "hooknostic ${PLUGIN_DATA} "));
  const parent = mkdtempSync(join(tmpdir(), "hooknostic ${PLUGIN_ROOT} "));
  scratch.push(parent, root);
  const data = join(parent, "persistent");
  const installation = { root: join(parent, "link"), data };
  symlinkSync(root, installation.root, "junction");
  const session = { id: "opaque 🧪\n", cwd: parent, source: "native" };
  writeFileSync(
    join(root, "test.mjs"),
    `import {readFileSync, writeFileSync, existsSync} from "node:fs";
     import {join} from "node:path";
     const input = JSON.parse(readFileSync(0, "utf8"));
     const args = process.argv.slice(2);
     const reply = (value) => process.stdout.write(JSON.stringify({additional_context: value}));
     ${script}`,
  );
  const run = (args: string[][], limits?: Partial<StandardSessionPlan>, signal = new AbortController().signal) =>
    hostStandardSession(
      {
        commands: args.map((row) => ["${PLUGIN_ROOT}/test.mjs", ...row]),
        timeoutMs: 10_000,
        maxOutputBytes: 1024 * 1024,
        ...limits,
      },
      session,
      installation,
      signal,
    );
  return { root, data, session, installation, run };
}

it("runs each occurrence afresh with identical wire input, resolved cwd, persistent bindings and literal argv", async () => {
  const { run, session, root, data } = setup(`
    const {PLUGIN_ROOT, PLUGIN_DATA} = process.env;
    const file = join(PLUGIN_DATA, "state");
    const previous = existsSync(file) ? readFileSync(file, "utf8") : null;
    if (args[0] === "seed") writeFileSync(file, input.session_id);
    reply(JSON.stringify({pid: process.pid, cwd: process.cwd(), input, PLUGIN_ROOT, PLUGIN_DATA, args, previous}));`);
  vi.stubEnv("PLUGIN_ROOT", "wrong");
  vi.stubEnv("PLUGIN_DATA", "wrong");
  if (process.platform === "win32") vi.stubEnv("Plugin_Data", "wrong too");
  const first = await run([["seed"]]);
  expect(first.failures).toEqual([]);
  const literal = `& "$HOME" \${UNKNOWN} %TEMP% '🧪'\n`;
  const repeated = [literal, "${PLUGIN_ROOT}:${PLUGIN_DATA}:${PLUGIN_ROOT}", ""];
  const result = await run([repeated, repeated]);
  expect(result.failures).toEqual([]);
  const rows = result.contexts.map((context) => JSON.parse(context));
  expect(rows).toHaveLength(2);
  expect(new Set(rows.map(({ pid }) => pid)).size).toBe(2);
  for (const row of rows) {
    expect(row).toEqual({
      pid: expect.any(Number),
      cwd: root,
      input: { hook_event_name: "SessionStart", session_id: session.id, cwd: session.cwd },
      PLUGIN_ROOT: root,
      PLUGIN_DATA: data,
      args: [literal, `${root}:${data}:${root}`, ""],
      previous: session.id,
    });
  }
});

it("combines successful Stop reasons across waves and still runs every command on a continuation", async () => {
  const { data, session, installation } = setup(`
    const [kind] = args;
    writeFileSync(join(process.env.PLUGIN_DATA, kind), JSON.stringify(input));
    if (kind === "wrong") reply("context");
    else if (kind !== "abstain") {
      process.stdout.write(JSON.stringify({decision:"continue", reason:kind==="space"?" \\n":kind}));
      if (kind === "exit") process.exitCode=1;
    }`);
  const kinds = ["first", "exit", "wrong", "abstain", "space", "last"];
  const plan = {
    commands: kinds.map((kind) => ["${PLUGIN_ROOT}/test.mjs", kind]),
    timeoutMs: 10_000,
    maxOutputBytes: 1024,
  };
  const run = (continuationActive: boolean) =>
    hostStandardStop(plan, { ...session, continuationActive }, installation, new AbortController().signal);
  for (const active of [false, true, false]) {
    const result = await run(active);
    expect(result).toEqual({
      reasons: active ? [] : ["first", " \n", "last"],
      limited: active,
      failures: [
        { index: 1, reason: "exit 1" },
        { index: 2, reason: "invalid reply" },
      ],
    });
    for (const kind of kinds) {
      const path = join(data, kind);
      expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
        hook_event_name: "Stop",
        session_id: session.id,
        cwd: session.cwd,
        continuation_active: active,
      });
      rmSync(path);
    }
  }
}, 30_000);

it("requires an explicit Stop flag before launch and counts no failed or abstaining reply against the limit", async () => {
  const { session, installation, data } = setup(`
    if (args[0] === "fail") {
      process.stdout.write('{"decision":"continue","reason":"discard"}');
      process.exitCode = 1;
    } else if (args[0] === "duplicate")
      process.stdout.write('{"decision":"continue","reason":"first","reason":"second"}');`);
  const plan = {
    commands: [["test.mjs"], ["test.mjs", "fail"], ["test.mjs", "duplicate"]],
    timeoutMs: 10_000,
    maxOutputBytes: 1024,
  };
  const signal = new AbortController().signal;
  for (const flag of [undefined, null, 0, "false"])
    await expect(
      hostStandardStop(plan, { ...session, continuationActive: flag as unknown as boolean }, installation, signal),
    ).rejects.toThrow("continuation_active");
  expect(existsSync(data)).toBe(false);
  for (const continuationActive of [false, true])
    expect(await hostStandardStop(plan, { ...session, continuationActive }, installation, signal)).toEqual({
      reasons: [],
      limited: false,
      failures: [
        { index: 1, reason: "exit 1" },
        { index: 2, reason: "invalid reply" },
      ],
    });
});

it("drains both pipes, enforces one byte limit and isolates launch, wire and exit failures across waves", async () => {
  const { run } = setup(`
    switch(args[0]) {
      case "bytes":
        process.stdout.write(Buffer.concat([Buffer.from('{"additional_context":"'),Buffer.of(255),Buffer.from('"}')]));
        break;
      case "bad": reply("hidden"); reply("again"); break;
      case "exit": reply("hidden"); process.exitCode = 1; break;
      case "blank": process.stdout.write(" \\t\\r\\n"); break;
      case "at":
      case "over": {
        const text = JSON.stringify({additional_context: "🧪"});
        process.stderr.write("x".repeat(300000 - Buffer.byteLength(text) + Number(args[0] === "over")));
        process.stdout.write(text);
        break;
      }
      case "large": reply("x".repeat(200000)); break;
    }`);
  const result = await run([["at"], ["bytes"], ["bad"], ["blank"], ["exit"], ["over"], ["\0"], ["large"], ["at"]], {
    maxOutputBytes: 300_000,
  });
  expect(result.failures).toEqual([
    { index: 1, reason: "invalid reply" },
    { index: 2, reason: "invalid reply" },
    { index: 4, reason: "exit 1" },
    { index: 5, reason: expect.stringContaining("output limit exceeded") },
    { index: 6, reason: "launch failed" },
  ]);
  expect(result.contexts).toEqual(["🧪", "x".repeat(200_000), "🧪"]);
});

it("discards a complete reply from a timed-out process without losing a sibling's context", async () => {
  const { run, data } = setup(`
    reply(args[0]);
    if (args[0] === "late") {
      writeFileSync(join(process.env.PLUGIN_DATA,"ready"),String(process.pid));
      setTimeout(() => {}, 15000);
    }`);
  const result = await run([["late"], ["good"]], { timeoutMs: 3000 });
  await expectExited(join(data, "ready"));
  expect(result.contexts).toEqual(["good"]);
  expect(result.failures).toEqual([{ index: 0, reason: expect.stringContaining("timeout") }]);
});

it("cancels running children and never launches queued occurrences", async () => {
  const { run, data } = setup(`
    const key = args[0];
    writeFileSync(join(process.env.PLUGIN_DATA, key),String(process.pid));
    reply(key);
    if (key !== "queued") setTimeout(() => {}, 15000);`);
  const controller = new AbortController();
  const pending = run([["a"], ["b"], ["c"], ["d"], ["queued"]], undefined, controller.signal);
  const live = ["a", "b", "c", "d"].map((key) => join(data, key));
  try {
    await expect.poll(() => live.every(existsSync), { timeout: 7000 }).toBe(true);
  } finally {
    controller.abort();
  }
  const result = await pending;
  expect(result.contexts).toEqual([]);
  expect(result.failures.map(({ reason }) => reason)).toEqual(Array(5).fill(expect.stringContaining("cancelled")));
  expect(existsSync(join(data, "queued"))).toBe(false);
  for (const path of live) await expectExited(path);
});

it("refuses an unbound installation or malformed session before any command starts", async () => {
  const { session, installation, data } = setup(`reply("unexpected")`);
  const plan = { commands: [["test.mjs"]], timeoutMs: 1000, maxOutputBytes: 1024 };
  const signal = new AbortController().signal;
  for (const binding of [
    { ...installation, data: "" },
    { ...installation, root: "." },
  ])
    await expect(hostStandardSession(plan, session, binding, signal)).rejects.toThrow("absolute");
  for (const invalid of [
    { ...session, cwd: "." },
    { ...session, id: "" },
  ])
    await expect(hostStandardSession(plan, invalid, installation, signal)).rejects.toThrow("session");
  expect(existsSync(data)).toBe(false);
  writeFileSync(data, "occupied");
  await expect(hostStandardSession(plan, session, installation, signal)).rejects.toThrow();
  expect(readFileSync(data, "utf8")).toBe("occupied");
});
