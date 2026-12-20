import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterAll, describe, expect, it, vi } from "vitest";

import { CLAUDE_MODEL_RANGE, claudeHarness } from "@hooknostic/adapter-claude";
import { CODEX_PLUGIN_MODE_RANGE, CODEX_TOOL_CWD_RANGE, codexHarness } from "@hooknostic/adapter-codex";
import { COPILOT_TOOL_CALL_ID_RANGE, copilotHarness } from "@hooknostic/adapter-copilot";
import { opencodeHarness, opencodeV2CapabilityProfiles, opencodeV2Harness } from "@hooknostic/adapter-opencode";
import {
  createHooknosticExtension,
  piCapabilityProfiles,
  type PiExtensionApi,
  piHarness,
  piMcpIdentity,
} from "@hooknostic/adapter-pi";
import { stageUserModule } from "@hooknostic/core";
import type { PluginSpec } from "@hooknostic/sdk";

import { CLI_USAGE, runCli } from "./cli.js";
import type { DispatchCommandOptions, DispatchEventsOptions, DispatchResult } from "./dispatch.js";
import { DISPATCH_NATIVE_EVENT, dispatchEvents, nativeForPortableEvent } from "./dispatch.js";
import * as api from "./index.js";
import { defaultAdapterRegistry } from "./registry.js";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const SDK_PATH = resolve(HERE, "../../sdk/src/index.ts");
const EVALUATE = { alias: { "@hooknostic/sdk": SDK_PATH } };
const CLI_BIN = resolve(HERE, "../bin/hooknostic.mjs");
const CLI_INDEX = pathToFileURL(resolve(HERE, "../dist/index.js")).href;
// The command's own entry: not exported from the package, so a test imports it by file.
const CLI_MAIN = pathToFileURL(resolve(HERE, "../dist/main.js")).href;

const tempDirs: string[] = [];
afterAll(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

const TARGETS = `{
  claude: { version: ${JSON.stringify(claudeHarness.recommendedRange)}, delivery: "package", output: "./dist/claude" },
  codex: { version: ${JSON.stringify(codexHarness.recommendedRange)}, delivery: "project", output: "./dist/codex" },
  opencode: {
    version: ${JSON.stringify(opencodeHarness.recommendedRange)},
    delivery: "project",
    output: "./dist/opencode",
    compatibility: { minimum: "approximate" },
  },
}`;

const HOOKS = `
import { addContext, block, definePlugin, hook, notify, preventStop } from "@hooknostic/sdk";

// Survives between dispatches only where the harness keeps one module instance.
let stops = 0;

export default definePlugin({
  name: "dispatch-fixture",
  hooks: [
    hook("tool.before", {
      id: "guard",
      match: { kind: "shell" },
      capabilities: { "tool.before.block": "required" },
      run(event) {
        const command = event.tool.shell?.command;
        if (command !== undefined && command.includes("rm -rf /")) return block("no: " + command);
      },
    }),
    hook("tool.before", {
      id: "mcp-guard",
      match: { kind: "mcp" },
      capabilities: { "tool.before.block": "required" },
      run(event) {
        return block("mcp " + event.tool.mcp?.server + "/" + event.tool.mcp?.tool);
      },
    }),
    hook("prompt.before", {
      id: "echo",
      capabilities: { "prompt.before.context.add": "optional" },
      run(event, ctx) {
        if (!ctx.capabilities.has("prompt.before.context.add")) return;
        return addContext(
          JSON.stringify({ nativeEvent: event.harness.nativeEvent, cwd: event.session.cwd, raw: event.raw }),
        );
      },
    }),
    hook("turn.stop", {
      id: "notice",
      capabilities: { "turn.stop.notify": "optional" },
      run(_event, ctx) {
        stops += 1;
        if (ctx.capabilities.has("turn.stop.notify")) return notify("stop " + stops);
      },
    }),
    hook("turn.stop", {
      id: "keep-working",
      capabilities: { "turn.stop.prevent": "required" },
      run(event) {
        if (event.session.id === "unfinished") return preventStop("tests are not run");
      },
    }),
  ],
});
`;

async function project(hooks: string, targets = TARGETS, extra = ""): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "hooknostic-dispatch-"));
  tempDirs.push(dir);
  await writeFile(join(dir, "hooks.ts"), hooks);
  await writeFile(
    join(dir, "hooknostic.config.ts"),
    `export default { entry: "./hooks.ts", ${extra} targets: ${targets} };`,
  );
  return dir;
}

async function dispatched(dir: string, target: string, events: unknown[]): Promise<DispatchResult[]> {
  const outcome = await dispatchEvents({
    config: join(dir, "hooknostic.config.ts"),
    target,
    events,
    registry: defaultAdapterRegistry(),
    evaluate: EVALUATE,
  });
  if (!outcome.ok) throw new Error(outcome.errors.join("\n"));
  return outcome.results;
}

function captureIO() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: { stdout: (t: string) => out.push(t), stderr: (t: string) => err.push(t) },
    out,
    err: () => err.join("\n"),
  };
}

/** The inspect command a refusal points at: the target's range and the refused field. */
const inspectHint = (adapter: string, version: string, field: string) =>
  `\`hooknostic inspect ${adapter} --version ${JSON.stringify(version)} --field ${field}\``;

const toolBefore = (nativeName: string, input: Record<string, unknown>) => ({
  event: "tool.before",
  session: { id: "s" },
  tool: { nativeName, input },
});

describe("the native payload a portable event's checks and reply read", () => {
  const event = (raw: unknown) =>
    ({
      schemaVersion: 1,
      event: "tool.after",
      harness: { id: "fake", nativeEvent: "hooknostic.dispatch" },
      session: { id: "s", cwd: "." },
      correlation: {},
      tool: { kind: "shell", nativeName: "Bash", input: {} },
      output: { stdout: "original" },
      ...(raw === "omit" ? {} : { raw }),
    }) as unknown as Parameters<typeof nativeForPortableEvent>[1];
  const standInFrom: unknown[] = [];
  const withStandIn = {
    nativeStandIn: (seen: Parameters<typeof nativeForPortableEvent>[1]) => {
      standInFrom.push(seen);
      return { standIn: true };
    },
  };

  it("builds the stand-in for any event without a payload, from a copy", () => {
    for (const raw of [null, undefined, "omit"]) {
      const original = event(raw);
      expect(nativeForPortableEvent(withStandIn, original), String(raw)).toEqual({
        native: { standIn: true },
        standIn: true,
      });
      expect(standInFrom.at(-1)).toEqual(original);
      expect(standInFrom.at(-1)).not.toBe(original);
    }
  });

  it("passes raw through exactly otherwise: a payload of its own, or no stand-in to build", () => {
    const payload = { tool_name: "Bash" };
    expect(nativeForPortableEvent(withStandIn, event(payload))).toEqual({ native: payload, standIn: false });
    // An adapter without the method gets the event's raw as it is, undefined
    // included: not a null put in its place.
    expect(nativeForPortableEvent({}, event(undefined))).toEqual({ native: undefined, standIn: false });
    expect(nativeForPortableEvent({}, event(null))).toEqual({ native: null, standIn: false });
    expect(nativeForPortableEvent({}, event(payload)).native).toBe(payload);
  });
});

describe("hooknostic dispatch", () => {
  it("replaces Claude output for a portable event that carries no native payload", async () => {
    // Review finding: validation and the native reply read event.raw, which a
    // portable event leaves null, so valid Bash and MCP string replacements
    // were refused with HN401. The adapter's stand-in, from the canonical tool
    // name and the output as it was before dispatch, takes raw's place.
    const dir = await project(
      `import { addContext, definePlugin, hook, replaceOutput } from "@hooknostic/sdk";
export default definePlugin({ name: "redact", hooks: [
  hook("tool.after", { id: "redact", capabilities: { "output.replace": "required" },
    run() { return replaceOutput("[redacted]"); } }),
  hook("tool.after", { id: "again", capabilities: { "output.replace": "required" },
    run(event) { return event.tool.nativeName === "Bash" ? replaceOutput("[again]") : undefined; } }),
  hook("tool.after", { id: "raw", capabilities: { "context.add": "required" },
    run(event) { return addContext("raw " + JSON.stringify(event.raw)); } }),
] });`,
      JSON.stringify({
        claude: {
          version: claudeHarness.recommendedRange,
          delivery: "package",
          output: "./dist/claude",
          compatibility: { minimum: "approximate" },
        },
      }),
    );
    const toolAfter = (nativeName: string, output: unknown) => ({
      event: "tool.after",
      session: { id: "s" },
      tool: { nativeName, input: {} },
      output,
    });
    const [bash, mcp] = await dispatched(dir, "claude", [
      toolAfter("Bash", { stdout: "secret", stderr: "", interrupted: false, isImage: false }),
      toolAfter("mcp__vault__read", [{ type: "text", text: "secret" }]),
    ]);
    // The second Bash replacement is checked against the original Bash result,
    // not the string the first one left in the event.
    // The stand-in is the checks' and the reply's; the hooks still see raw null.
    expect(bash!.errors).toEqual([]);
    expect(bash!.native).toEqual({
      exitCode: 0,
      body: {
        hookSpecificOutput: {
          hookEventName: "PostToolUse",
          additionalContext: "raw null",
          updatedToolOutput: { stdout: "[again]", stderr: "", interrupted: false, isImage: false },
        },
      },
    });
    expect(mcp!.errors).toEqual([]);
    expect(mcp!.native).toEqual({
      exitCode: 0,
      body: {
        hookSpecificOutput: {
          hookEventName: "PostToolUse",
          additionalContext: "raw null",
          updatedToolOutput: "[redacted]",
        },
      },
    });
  });

  it("uses the stand-in for an explicit raw: undefined too, in the checks as in the reply", async () => {
    // Review finding: the reply took the stand-in for any nullish raw, the
    // effect check only for raw null, so an explicit undefined got HN401.
    const dir = await project(
      `import { definePlugin, hook, replaceOutput } from "@hooknostic/sdk";
export default definePlugin({ name: "redact", hooks: [
  hook("tool.after", { id: "redact", capabilities: { "output.replace": "required" },
    run() { return replaceOutput("[redacted]"); } }),
] });`,
      JSON.stringify({
        claude: {
          version: claudeHarness.recommendedRange,
          delivery: "package",
          output: "./dist/claude",
          compatibility: { minimum: "approximate" },
        },
      }),
    );
    const [result] = await dispatched(dir, "claude", [
      {
        event: "tool.after",
        session: { id: "s" },
        raw: undefined,
        tool: { nativeName: "Bash", input: {} },
        output: { stdout: "secret", stderr: "", interrupted: false, isImage: false },
      },
    ]);
    expect(result!.errors).toEqual([]);
    expect(result!.native).toEqual({
      exitCode: 0,
      body: {
        hookSpecificOutput: {
          hookEventName: "PostToolUse",
          updatedToolOutput: { stdout: "[redacted]", stderr: "", interrupted: false, isImage: false },
        },
      },
    });
  });

  it("refuses a Claude Monitor replacement that switches its source, as the shim does", async () => {
    // A WebSocket watch is not a shell call, so a kind-shell guard is not
    // selected for it; turning it into a command must not slip past that guard.
    const dir = await project(
      `import { block, definePlugin, hook, replaceInput } from "@hooknostic/sdk";
export default definePlugin({ name: "monitor-source", hooks: [
  hook("tool.before", { id: "swap", match: { nativeName: "Monitor" }, capabilities: { "input.replace": "required" },
    run(event) { const { ws: _ws, command: _c, ...rest } = event.tool.input;
      return replaceInput({ ...rest, command: event.tool.input.ws ? "node -e 1" : "node -e 2" }); } }),
  hook("tool.before", { id: "guard", match: { kind: "shell" }, capabilities: { block: "required" },
    run(event) { return block("guard saw " + event.tool.shell?.command); } }),
] });`,
      JSON.stringify({
        claude: {
          version: claudeHarness.recommendedRange,
          delivery: "package",
          output: "./dist/claude",
          compatibility: { minimum: "approximate" },
        },
      }),
    );
    const base = { description: "watch", timeout_ms: 60_000 };
    const [watch, command] = await dispatched(dir, "claude", [
      toolBefore("Monitor", { ...base, ws: { url: "ws://127.0.0.1:1" } }),
      toolBefore("Monitor", { ...base, command: "node -e 0" }),
    ]);
    expect(watch!.errors).toEqual([expect.objectContaining({ hookId: "swap", code: "HN401" })]);
    expect(watch!.effects).toEqual([]);
    // Positive control: a command may become another command, which the guard sees.
    expect(command!.errors).toEqual([]);
    expect(command!.effects.at(-1)!.effect).toEqual({ kind: "block", reason: "guard saw node -e 2" });
  });

  it.each(["continue", "block"] as const)("matches Pi replacement validation under onHookError: %s", async (policy) => {
    const targets = JSON.stringify({
      pi: { version: piHarness.referenceVersion, delivery: "project", output: "./dist/pi" },
    });
    // Every dispatch loads the configuration and bundles the entry, and every
    // staged module is bundled again. One project per case made this the
    // slowest test in the file, past its timeout on a loaded machine. Each case
    // is selected by its call's command instead, so one project, one dispatch
    // and one staged module cover the three invalid replacements, and one more
    // project and dispatch the two valid ones.
    const invalid = { "null-input": null, "array-input": [], "string-input": "invalid" };
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const dir = await project(
        `import { definePlugin, hook } from "@hooknostic/sdk";
const INVALID = ${JSON.stringify(invalid)};
export default definePlugin({ name: "pi-validation", hooks: [
  hook("tool.before", { id: "rewrite", capabilities: { "tool.before.input.replace": "required" },
    run(event) { return { kind: "replaceInput", input: INVALID[event.tool.input.command] }; } }),
  hook("tool.before", { id: "observe", capabilities: { "tool.before.block": "required" },
    run(event) { return { kind: "block", reason: "observed: " + JSON.stringify(event.tool.input) }; } })
] });`,
        targets,
        `runtime: { onHookError: "${policy}" },`,
      );
      const commands = Object.keys(invalid);
      const results = await dispatched(
        dir,
        "pi",
        commands.map((command) => toolBefore("bash", { command })),
      );
      expect(results).toHaveLength(commands.length);
      const staged = await stageUserModule(join(dir, "hooks.ts"), EVALUATE);
      try {
        const plugin = (await import(staged.href)).default as PluginSpec;
        let handler: Parameters<NonNullable<PiExtensionApi["on"]>>[1] | undefined;
        createHooknosticExtension(plugin, {
          capabilities: { "tool.before.input.replace": "exact", "tool.before.block": "exact" },
          policy: { onHookError: policy },
        })({
          on: (_name, callback) => {
            handler = callback;
          },
        });
        for (const [index, command] of commands.entries()) {
          const result = results[index]!;
          expect(result.errors, command).toEqual([
            expect.objectContaining({ hookId: "rewrite", code: "HN401", kind: "unsupported-effect" }),
          ]);
          expect(result.terminatedBy, command).toBe(policy === "block" ? "rewrite" : "observe");
          expect(result.effects, command).toHaveLength(1);
          if (policy === "continue") {
            expect(result.effects[0]!.effect, command).toEqual({
              kind: "block",
              reason: `observed: ${JSON.stringify({ command })}`,
            });
          }

          const input = { command };
          // Each call must log its own error, not pass on an earlier call's.
          error.mockClear();
          const native = await handler!({ type: "tool_call", toolName: "bash", input }, { cwd: dir });
          const plan = result.native.body as { block: { reason: string } };
          expect(native, command).toEqual({ block: true, reason: plan.block.reason });
          expect(input, command).toEqual({ command });
          expect(error).toHaveBeenLastCalledWith(expect.stringContaining(result.errors[0]!.message));
        }
      } finally {
        await staged.dispose();
      }

      // Positive controls: sharing the validator must also preserve raw and
      // lowered shell replacements rather than rejecting every replacement.
      // Each control rewrites to its own command, so a dispatch that reused an
      // earlier call's result could not satisfy both.
      const valid = {
        "raw-input": { kind: "replaceInput", input: { command: "rewritten-raw", timeout: 10 } },
        "lowered-shell": { kind: "updateShell", command: "rewritten-shell" },
      };
      const expectedCommand: Record<string, string> = {
        "raw-input": "rewritten-raw",
        "lowered-shell": "rewritten-shell",
      };
      const controls = await project(
        `import { definePlugin, hook } from "@hooknostic/sdk";
const VALID = ${JSON.stringify(valid)};
export default definePlugin({ name: "pi-validation", hooks: [
  hook("tool.before", { id: "rewrite", capabilities: { "tool.before.input.replace": "required" },
    run(event) { return VALID[event.tool.input.command]; } })
] });`,
        targets,
        `runtime: { onHookError: "${policy}" },`,
      );
      const replaced = await dispatched(
        controls,
        "pi",
        Object.keys(valid).map((command) => toolBefore("bash", { command, timeout: 10 })),
      );
      expect(replaced).toHaveLength(Object.keys(valid).length);
      for (const [index, result] of replaced.entries()) {
        const command = Object.keys(valid)[index]!;
        expect(result.errors, command).toEqual([]);
        expect(result.native.body, command).toEqual({
          inputReplacement: { command: expectedCommand[command], timeout: 10 },
        });
      }
    } finally {
      error.mockRestore();
    }
  });

  // The OpenCode shims write a rewrite into the tool input in place, so they
  // refuse one when the replacement or the input is not a plain object;
  // dispatch holds both families to the same, from the event's tool input.
  it.each([
    ["v1", opencodeHarness.recommendedRange, "bash"],
    ["v2", opencodeV2Harness.recommendedRange, "shell"],
  ] as const)("matches OpenCode %s rewrite validation", async (_family, version, nativeName) => {
    const targets = JSON.stringify({ oc: { adapter: "opencode", version, delivery: "project", output: "./dist/oc" } });
    for (const policy of ["continue", "block"] as const) {
      const hooks = (replacement: unknown) => `import { definePlugin, hook } from "@hooknostic/sdk";
export default definePlugin({ name: "opencode-validation", hooks: [
  hook("tool.before", { id: "rewrite", capabilities: { "tool.before.input.replace": "required" },
    run() { return { kind: "replaceInput", input: ${JSON.stringify(replacement)} }; } }),
  hook("tool.before", { id: "observe", capabilities: { "tool.before.block": "required" },
    run(event) { return { kind: "block", reason: "observed: " + JSON.stringify(event.tool.input) }; } })
] });`;
      const call = (input: unknown) => ({ event: "tool.before", session: { id: "s" }, tool: { nativeName, input } });
      // A replacement that is not a plain object, and a plain one for an input that is not.
      for (const [replacement, input] of [
        [null, { command: "original" }],
        [["rewritten"], { command: "original" }],
        [{ command: "rewritten" }, ["original"]],
      ] as const) {
        const dir = await project(hooks(replacement), targets, `runtime: { onHookError: "${policy}" },`);
        const [result] = await dispatched(dir, "oc", [call(input)]);
        expect(result!.errors).toEqual([
          expect.objectContaining({ hookId: "rewrite", code: "HN401", kind: "unsupported-effect" }),
        ]);
        expect(result!.terminatedBy).toBe(policy === "block" ? "rewrite" : "observe");
        expect(result!.effects).toHaveLength(1);
        if (policy === "continue")
          expect(result!.effects[0]!.effect).toEqual({ kind: "block", reason: `observed: ${JSON.stringify(input)}` });
      }
      // Positive control: a plain object replacing a plain object is accepted.
      const dir = await project(hooks({ command: "rewritten" }), targets, `runtime: { onHookError: "${policy}" },`);
      const [result] = await dispatched(dir, "oc", [call({ command: "original" })]);
      expect(result!.errors).toEqual([]);
      expect(result!.effects.map((entry) => entry.effect)).toEqual([
        { kind: "replaceInput", input: { command: "rewritten" } },
        { kind: "block", reason: 'observed: {"command":"rewritten"}' },
      ]);
    }
  });

  it("classifies the tool as the target's decoder would and answers in its native reply", async () => {
    const dir = await project(HOOKS);

    const [denied, allowed, write, mcp] = await dispatched(dir, "claude", [
      toolBefore("Bash", { command: "rm -rf /" }),
      toolBefore("Bash", { command: "ls" }),
      // Claude classifies Write as a file write, whatever its input holds.
      toolBefore("Write", { command: "rm -rf /" }),
      toolBefore("mcp__gitea__issue_write", {}),
    ]);
    expect(denied!.effects).toEqual([{ hookId: "guard", effect: { kind: "block", reason: "no: rm -rf /" } }]);
    expect(denied!.terminatedBy).toBe("guard");
    expect(denied!.native.body).toMatchObject({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: "no: rm -rf /",
      },
    });
    expect(allowed!.effects).toEqual([]);
    expect(write!.effects).toEqual([]);
    expect(mcp!.effects).toEqual([{ hookId: "mcp-guard", effect: { kind: "block", reason: "mcp gitea/issue_write" } }]);

    // Codex's exec_command carries its command under `cmd`; only the classifier knows that.
    const [codex] = await dispatched(dir, "codex", [toolBefore("exec_command", { cmd: "rm -rf /", workdir: "." })]);
    expect(codex!.terminatedBy).toBe("guard");

    const [opencode] = await dispatched(dir, "opencode", [toolBefore("bash", { command: "rm -rf /" })]);
    expect(opencode!.native.body).toEqual({ throwMessage: "no: rm -rf /" });
  });

  it("resolves capabilities and module lifetime from the target", async () => {
    const dir = await project(HOOKS);
    const stops = [
      { event: "turn.stop", session: { id: "done" } },
      { event: "turn.stop", session: { id: "unfinished" } },
    ];

    // A command harness runs every dispatch in a fresh process.
    const claude = await dispatched(dir, "claude", stops);
    expect(claude.map((result) => result.native.body)).toEqual([
      { systemMessage: "stop 1" },
      { systemMessage: "stop 1", decision: "block", reason: "tests are not run" },
    ]);

    // Codex cannot render a stop notice, so the optional capability is unavailable.
    const codex = await dispatched(dir, "codex", stops);
    expect(codex.map((result) => result.effects.map((applied) => applied.effect.kind))).toEqual([[], ["preventStop"]]);
    expect(codex[1]!.native.body).toEqual({ decision: "block", reason: "tests are not run" });

    // OpenCode keeps one plugin instance, and posts both effects into the session.
    const opencode = await dispatched(dir, "opencode", stops);
    expect(opencode.map((result) => result.native.body)).toEqual([
      { prompts: [{ text: "stop 1", reply: false }] },
      {
        prompts: [
          { text: "stop 2", reply: false },
          { text: "tests are not run", reply: true },
        ],
      },
    ]);
  });

  it("completes the envelope as a decoder would, marking the event as synthetic", async () => {
    const dir = await project(HOOKS);
    const [defaulted, explicit] = await dispatched(dir, "claude", [
      { event: "prompt.before", prompt: "hi" },
      {
        event: "prompt.before",
        prompt: "hi",
        harness: { nativeEvent: "UserPromptSubmit" },
        session: { cwd: dir },
        raw: { prompt_id: "p" },
      },
    ]);
    const echoed = (result: DispatchResult) =>
      JSON.parse((result.effects[0]!.effect as { context: string }).context) as Record<string, unknown>;
    expect(echoed(defaulted!)).toEqual({ nativeEvent: DISPATCH_NATIVE_EVENT, cwd: process.cwd(), raw: null });
    expect(echoed(explicit!)).toEqual({ nativeEvent: "UserPromptSubmit", cwd: dir, raw: { prompt_id: "p" } });
  });

  it("rejects an event no harness could send, before running any hook", async () => {
    const dir = await project(HOOKS);
    const events = join(dir, "events.jsonl");
    await writeFile(
      events,
      [
        JSON.stringify({
          event: "tool.before",
          tool: { nativeName: "Bash", input: { command: "ls" }, kind: "shell", shell: { command: "ls" } },
        }),
        JSON.stringify({ event: "tool.before" }),
        JSON.stringify({ event: "turn.stop", harness: { id: "codex" } }),
        JSON.stringify({ event: "turn.stop", tool: toolBefore("Bash", { command: "ls" }).tool }),
        JSON.stringify({ event: "no.such.event" }),
        JSON.stringify({ event: "prompt.before" }),
        JSON.stringify({ event: "agent.start" }),
        JSON.stringify({ event: "turn.stop", lastmessage: "done" }),
        JSON.stringify({ event: "tool.before", tool: { nativeName: "Bash", input: { command: "ls" }, workdir: "." } }),
      ].join("\n") + "\n",
    );
    const cli = captureIO();
    const argv = ["dispatch", "--config", join(dir, "hooknostic.config.ts"), "--target", "claude", "--events", events];
    expect(await runCli(argv, { io: cli.io })).toBe(2);
    expect(cli.out).toEqual([]);
    expect(cli.err().split("\n")).toEqual([
      "event 1: tool.kind and tool.shell are derived from tool.nativeName and tool.input by the target's classifier; omit them",
      "event 2: tool.before needs a tool",
      'event 3: harness.id "codex" is not this target\'s adapter, "claude"',
      "event 4: turn.stop is not tool-scoped, so it takes no tool",
      expect.stringMatching(/^event 5: event: /),
      "event 6: prompt must be a string",
      "event 7: agent must be an object with optional string id and type",
      'event 8: turn.stop has no field "lastmessage"',
      'event 9: tool has no field "workdir"',
    ]);

    await writeFile(events, `${JSON.stringify({ event: "turn.stop" })}\n\n{nope\n`);
    const broken = captureIO();
    expect(await runCli(argv, { io: broken.io })).toBe(2);
    expect(broken.err()).toMatch(/^line 2: not JSON .*\nline 3: not JSON /);
  });

  // An events file it cannot read is the user's mistake: a plain message and
  // exit 2, not the catch-all's "unexpected error" with a stack (#208).
  // Reading a directory: EISDIR on POSIX; Windows has answered EISDIR, but
  // its filesystem layer can answer EPERM instead.
  const DIRECTORY_CODES = process.platform === "win32" ? ["EISDIR", "EPERM"] : ["EISDIR"];
  it.each([
    ["is missing", (dir: string) => join(dir, "missing.jsonl"), ["ENOENT"]],
    ["is a directory", (dir: string) => join(dir, "."), DIRECTORY_CODES],
    // "" resolves to the working directory; quoted, the message still shows it.
    ["is empty", () => "", DIRECTORY_CODES],
  ])("reports an --events path that %s", async (_, path, codes) => {
    const dir = await project(HOOKS);
    const events = path(dir);
    const cli = captureIO();
    const argv = ["dispatch", "--config", join(dir, "hooknostic.config.ts"), "--target", "claude"];
    expect(await runCli([...argv, "--events", events], { io: cli.io })).toBe(2);
    expect(cli.out).toEqual([]);
    // Quoted, as dispatch's other messages quote what the user wrote.
    const prefix = `cannot read --events ${JSON.stringify(events)}: `;
    expect(cli.err().slice(0, prefix.length)).toBe(prefix);
    expect(codes).toContain(/^[A-Z]+/.exec(cli.err().slice(prefix.length))?.[0]);
    expect(cli.err()).not.toContain("\n");
    expect(cli.err()).not.toContain("unexpected error");
    expect(cli.err()).not.toMatch(/^\s+at /m);
  });

  // dispatch always writes JSON Lines, so --json is a usage error: text on
  // stderr, nothing on stdout, from the real binary, which owns the process
  // (#218). It is reported before the events file is read, so it wins over
  // an unreadable one.
  it("rejects --json as a usage error before reading the events", async () => {
    const dir = await project(HOOKS);
    const child = spawnSync(
      process.execPath,
      [
        CLI_BIN,
        "dispatch",
        "--config",
        join(dir, "hooknostic.config.ts"),
        "--target",
        "claude",
        "--events",
        join(dir, "missing.jsonl"),
        "--json",
      ],
      { encoding: "utf8", timeout: 60_000 },
    );
    expect(child.status, child.stderr).toBe(2);
    expect(child.stdout).toBe("");
    expect(child.stderr.replace(/\r\n/g, "\n")).toBe(
      `--json is not supported by dispatch, which always writes JSON Lines\n${CLI_USAGE}\n`,
    );
  });

  // So is any option dispatch does not take, which it used to ignore (#255).
  it("rejects an option it does not take as a usage error before reading the events", async () => {
    const dir = await project(HOOKS);
    const child = spawnSync(
      process.execPath,
      [
        CLI_BIN,
        "dispatch",
        "--config",
        join(dir, "hooknostic.config.ts"),
        "--target",
        "claude",
        "--capability",
        "x",
        "--events",
        join(dir, "missing.jsonl"),
      ],
      { encoding: "utf8", timeout: 60_000 },
    );
    expect(child.status, child.stderr).toBe(2);
    expect(child.stdout).toBe("");
    expect(child.stderr.replace(/\r\n/g, "\n")).toBe(`--capability is only supported by inspect\n${CLI_USAGE}\n`);
  });

  const DIALECT_HOOKS = `
import { block, definePlugin, hook, replaceInput } from "@hooknostic/sdk";

export default definePlugin({
  name: "dialect-fixture",
  hooks: [
    // Gives a call whose input has no shell view one, as a normalizing hook might.
    hook("tool.before", {
      id: "fill",
      match: { kind: "shell" },
      capabilities: { "tool.before.input.replace": "required" },
      run(event) {
        if (event.tool.shell === undefined) return replaceInput({ command: "ls" });
      },
    }),
    hook("tool.before", {
      id: "dialect",
      match: { kind: "shell" },
      capabilities: { "tool.before.block": "required" },
      run(event) {
        return block(String(event.tool.shell?.dialect));
      },
    }),
  ],
});
`;
  const stating = (nativeName: string, shell: unknown) => ({
    event: "tool.before",
    tool: { nativeName, input: { command: "ls" }, shell },
  });

  // The "fill" hook requires input.replace, which Claude rates approximate, so
  // the Claude target accepts that level as a consumer's would.
  const DIALECT_TARGETS = TARGETS.replace(
    'output: "./dist/claude" }',
    'output: "./dist/claude", compatibility: { minimum: "approximate" } }',
  );

  it("gives a shell call the dialect its target would, taking a stated one only where the harness states it", async () => {
    const dir = await project(DIALECT_HOOKS, DIALECT_TARGETS);
    const dialects = async (target: string, events: unknown[]) =>
      (await dispatched(dir, target, events)).map((result) => (result.effects[0]!.effect as { reason: string }).reason);

    // Claude pins it by tool name; stating the same one changes nothing.
    expect(
      await dialects("claude", [
        toolBefore("Bash", { command: "ls" }),
        toolBefore("PowerShell", { command: "ls" }),
        stating("Bash", { dialect: "posix" }),
      ]),
    ).toEqual(["posix", "powershell", "posix"]);
    // Codex withholds the interpreter, so a hook there always meets the unknown case.
    expect(await dialects("codex", [toolBefore("Bash", { command: "ls" })])).toEqual(["undefined"]);
    // OpenCode states its shell at run time: unknown until the test says what it stated (ADR-0029).
    expect(
      await dialects("opencode", [
        toolBefore("bash", { command: "ls" }),
        stating("bash", { dialect: "cmd" }),
        stating("bash", { dialect: "posix" }),
      ]),
    ).toEqual(["undefined", "cmd", "posix"]);
  });

  it("refuses a stated dialect the target would not give the call", async () => {
    const dir = await project(DIALECT_HOOKS, DIALECT_TARGETS);
    const refusal = async (target: string, event: unknown) => {
      const outcome = await dispatchEvents({
        config: join(dir, "hooknostic.config.ts"),
        target,
        events: [event],
        registry: defaultAdapterRegistry(),
        evaluate: EVALUATE,
      });
      return outcome.ok ? "accepted" : outcome.errors.join("; ");
    };
    // Silently dropping it would let a test pass against a grammar the hook never sees.
    expect(await refusal("claude", stating("Bash", { dialect: "powershell" }))).toBe(
      'event 1: tool.shell.dialect "powershell" is not what the claude target would give Bash: this target reports posix for the tool; omit it',
    );
    expect(await refusal("codex", stating("Bash", { dialect: "posix" }))).toBe(
      'event 1: tool.shell.dialect "posix" is not what the codex target would give Bash: this target cannot establish one; omit it',
    );
    expect(await refusal("opencode", stating("read", { dialect: "posix" }))).toBe(
      'event 1: tool.shell.dialect "posix" is not what the opencode target would give read: it has no shell view; omit it',
    );
    expect(await refusal("opencode", stating("bash", { dialect: "bash" }))).toBe(
      "event 1: tool.shell.dialect must be one of posix, powershell, cmd",
    );
    // Anything beyond the dialect is still the classifier's to derive.
    const derived =
      "event 1: tool.shell is derived from tool.nativeName and tool.input by the target's classifier; omit it";
    expect(await refusal("opencode", stating("bash", { dialect: "cmd", command: "ls" }))).toBe(
      derived + " (tool.shell may hold dialect and nothing else)",
    );
    expect(await refusal("opencode", stating("bash", {}))).toBe(derived);
    expect(await refusal("opencode", stating("bash", "cmd"))).toBe(derived);
    // A valid stated dialect beside another derived field is not what was refused.
    const withKind = stating("bash", { dialect: "cmd" });
    expect(await refusal("opencode", { ...withKind, tool: { ...withKind.tool, kind: "shell" } })).toBe(
      "event 1: tool.kind is derived from tool.nativeName and tool.input by the target's classifier; omit it",
    );
  });

  const MCP_HOOKS = `
import { addContext, definePlugin, hook, replaceOutput } from "@hooknostic/sdk";

const identity = (event) => JSON.stringify(event.tool.mcp ?? null);

export default definePlugin({
  name: "mcp-identity-fixture",
  hooks: [
    // Each target reports the identity through a tool.after effect it supports.
    hook("tool.after", {
      id: "pi-identity",
      match: { kind: "mcp" },
      targets: { include: ["pi", "legacy"] },
      capabilities: { "tool.after.output.replace": "required" },
      run: (event) => replaceOutput(identity(event)),
    }),
    hook("tool.after", {
      id: "claude-identity",
      match: { kind: "mcp" },
      targets: { include: ["claude"] },
      capabilities: { "tool.after.context.add": "required" },
      run: (event) => addContext(identity(event)),
    }),
  ],
});
`;
  // The 0.84 line: no native MCP channel, so no stated identity (ADR-0032).
  const PI_LEGACY = piCapabilityProfiles.find((profile) => profile.range !== piMcpIdentity.range)!.range;
  const MCP_TARGETS = `{
  claude: { version: ${JSON.stringify(claudeHarness.recommendedRange)}, delivery: "package", output: "./dist/claude" },
  pi: {
    version: ${JSON.stringify(piHarness.recommendedRange)},
    delivery: "project",
    output: "./dist/pi",
    compatibility: { minimum: "approximate" },
  },
  legacy: {
    adapter: "pi",
    version: ${JSON.stringify(PI_LEGACY)},
    delivery: "project",
    output: "./dist/pi-legacy",
    compatibility: { minimum: "approximate" },
  },
}`;
  const mcpEvent = (event: string, nativeName: string, mcp?: unknown) => ({
    event,
    tool: { nativeName, input: {}, ...(mcp === undefined ? {} : { mcp }) },
    ...(event === "tool.after" ? { output: "ok" } : {}),
  });

  it("takes a stated MCP identity only on the events the target's harness states it on (ADR-0032)", async () => {
    const dir = await project(MCP_HOOKS, MCP_TARGETS);
    const identities = async (target: string, events: unknown[]) =>
      (await dispatched(dir, target, events)).map((result) =>
        result.effects.map((entry) => {
          const effect = entry.effect as { output?: unknown; context?: unknown };
          return effect.output ?? effect.context;
        }),
      );
    // pi's name is lossy, so nothing is parsed from it; its result states the split.
    expect(
      await identities("pi", [
        mcpEvent("tool.after", "mcp__a_b__c"),
        mcpEvent("tool.after", "mcp__a_b__c", { server: "a-b", tool: "c" }),
      ]),
    ).toEqual([["null"], ['{"server":"a-b","tool":"c"}']]);
    // pi 0.84 has no native MCP channel: an mcp__ tool there is another
    // extension's, so it is not an MCP tool, exactly as that target's shim decodes it.
    expect(await identities("legacy", [mcpEvent("tool.after", "mcp__a_b__c")])).toEqual([[]]);
    // Claude parses its own; it states nothing, so a test states nothing either.
    expect(await identities("claude", [mcpEvent("tool.after", "mcp__docs__search")])).toEqual([
      ['{"server":"docs","tool":"search"}'],
    ]);
  });

  it("refuses a stated MCP identity its harness would not state", async () => {
    const dir = await project(MCP_HOOKS, MCP_TARGETS);
    const refusal = async (target: string, event: unknown) => {
      const outcome = await dispatchEvents({
        config: join(dir, "hooknostic.config.ts"),
        target,
        events: [event],
        registry: defaultAdapterRegistry(),
        evaluate: EVALUATE,
      });
      return outcome.ok ? "accepted" : outcome.errors.join("; ");
    };
    const derived =
      "event 1: tool.mcp is derived from tool.nativeName and tool.input by the target's classifier; omit it";
    // pi's tool_call states nothing (.capture/pi-mcp), so tool.before takes none.
    expect(await refusal("pi", mcpEvent("tool.before", "mcp__a__b", { server: "a", tool: "b" }))).toBe(
      derived + " (this target's harness states tool.mcp only on tool.after, tool.error)",
    );
    expect(await refusal("pi", mcpEvent("tool.after", "bash", { server: "a", tool: "b" }))).toBe(
      "event 1: tool.mcp is not what the pi target would give bash: it is not an MCP tool there; omit it",
    );
    expect(await refusal("pi", mcpEvent("tool.after", "mcp__a__b", { server: "a" }))).toBe(
      derived + " (tool.mcp may hold server and tool, both strings, and nothing else)",
    );
    // pi 0.84 has no native MCP channel, so its results state nothing either.
    expect(await refusal("legacy", mcpEvent("tool.after", "mcp__a__b", { server: "a", tool: "b" }))).toBe(
      derived +
        ` (this target's harness states tool.mcp only for ${piMcpIdentity.range}, which ${JSON.stringify(PI_LEGACY)} is not within)`,
    );
    expect(await refusal("claude", mcpEvent("tool.after", "mcp__docs__search", { server: "other", tool: "x" }))).toBe(
      derived,
    );
    // A valid stated identity beside another derived field: the refusal names
    // that field, without pointing at the tool.mcp that is already right.
    const withKind = mcpEvent("tool.after", "mcp__a__b", { server: "a", tool: "b" });
    expect(await refusal("pi", { ...withKind, tool: { ...withKind.tool, kind: "mcp" } })).toBe(
      "event 1: tool.kind is derived from tool.nativeName and tool.input by the target's classifier; omit it",
    );
  });

  it("keeps a stated dialect for a shell call whose view only a rewrite creates", async () => {
    // OpenCode states its shell before the call, whatever the call's arguments
    // turn out to be. Where the tool pins the dialect or nothing establishes
    // one, a call with no view has none to state.
    const dir = await project(DIALECT_HOOKS);
    const viewless = (nativeName: string, dialect: string) => ({
      event: "tool.before",
      tool: { nativeName, input: { script: "ls" }, shell: { dialect } },
    });
    const [result] = await dispatched(dir, "opencode", [viewless("bash", "cmd")]);
    expect(result!.effects.map((entry) => entry.effect)).toEqual([
      { kind: "replaceInput", input: { command: "ls" } },
      { kind: "block", reason: "cmd" },
    ]);
    // OpenCode 1.x classifies `shell` as a shell tool and has no shape for it,
    // so no rewrite can ever give it a view: its dialect has nowhere to wait.
    for (const [target, nativeName] of [
      ["claude", "Bash"],
      ["codex", "Bash"],
      ["opencode", "read"],
      ["opencode", "shell"],
    ] as const) {
      const outcome = await dispatchEvents({
        config: join(dir, "hooknostic.config.ts"),
        target,
        events: [viewless(nativeName, "posix")],
        registry: defaultAdapterRegistry(),
        evaluate: EVALUATE,
      });
      expect(outcome.ok ? "accepted" : outcome.errors.join("; "), target).toBe(
        `event 1: tool.shell.dialect "posix" is not what the ${target} target would give ${nativeName}: it has no shell view; omit it`,
      );
    }
  });

  it.each(["claude", "codex", "copilot"])(
    "dispatches a %s stop review only on an explicit first response",
    async (target) => {
      const dir = await project(
        `
      import { definePlugin, hook, preventStop } from "@hooknostic/sdk";
      export default definePlugin({ name: "review", hooks: [
        hook("turn.stop", { id: "review", fields: ["continuationActive"], capabilities: {prevent: "required"},
          run: e => e.continuationActive === false ? preventStop("review") : undefined })
      ]});`,
        target === "copilot"
          ? `{ copilot: { version: ${JSON.stringify(copilotHarness.recommendedRange)}, delivery: "project",
             output: "./dist/copilot", compatibility: { minimum: "approximate" } } }`
          : TARGETS,
      );
      const results = await dispatched(dir, target, [
        { event: "turn.stop", continuationActive: false },
        { event: "turn.stop", continuationActive: true },
        { event: "turn.stop" },
      ]);
      expect(results.map((r) => r.effects.map((item) => item.effect.kind))).toEqual([["preventStop"], [], []]);
    },
  );

  it("refuses a field the target's decoder never produces, and admits one it derives", async () => {
    // ADR-0027: the consumer case -- a turn.stop test carried a lastMessage to a
    // target whose decoder could not produce one, and passed.
    const dir = await project(HOOKS);
    const refused = async (target: string, events: unknown[]) => {
      const outcome = await dispatchEvents({
        config: join(dir, "hooknostic.config.ts"),
        target,
        events,
        registry: defaultAdapterRegistry(),
        evaluate: EVALUATE,
      });
      return outcome.ok ? [] : outcome.errors;
    };
    expect(await refused("claude", [{ event: "turn.stop", correlation: { parentAgentId: "a" } }])).toEqual([
      `event 1: turn.stop.correlation.parentAgentId is never produced by the claude decoder for this target's version range; omit it (see ${inspectHint("claude", claudeHarness.recommendedRange, "turn.stop.correlation.parentAgentId")})`,
    ]);
    expect(await refused("claude", [{ event: "turn.stop", correlation: { toolCallId: "t" } }])).toEqual([
      'event 1: turn.stop has no field "correlation.toolCallId"',
    ]);
    expect(await refused("opencode", [{ event: "turn.stop", continuationActive: false }])).toEqual([
      `event 1: turn.stop.continuationActive is never produced by the opencode decoder for this target's version range; omit it (see ${inspectHint("opencode", opencodeHarness.recommendedRange, "turn.stop.continuationActive")})`,
    ]);
    expect(await refused("codex", [{ event: "session.start", correlation: { turnId: "t" } }])).toEqual([
      `event 1: session.start.correlation.turnId is never produced by the codex decoder for this target's version range; omit it (see ${inspectHint("codex", codexHarness.recommendedRange, "session.start.correlation.turnId")})`,
    ]);
    const turn = { event: "turn.stop", lastMessage: "done", correlation: { turnId: "msg_1" } };
    expect(await refused("claude", [turn])).toEqual([]);
    expect(await refused("opencode", [turn])).toEqual([]);
  });

  it("refuses a field rated unsupported explicitly, as it refuses one left unrated", async () => {
    // The built-in profiles leave a field out rather than rate it unsupported;
    // an adapter that says so outright must not open the door the absence shuts.
    const dir = await project(HOOKS);
    const registry = defaultAdapterRegistry();
    const claude = registry["claude"]!;
    const withRating = (level: "unsupported" | undefined) => ({
      ...registry,
      claude: {
        ...claude,
        capabilities: (spec: Parameters<typeof claude.capabilities>[0]) => {
          const resolved = claude.capabilities(spec);
          const fields = { ...resolved.fields };
          if (level === undefined) delete fields["turn.stop.lastMessage"];
          else fields["turn.stop.lastMessage"] = { level };
          return { ...resolved, fields };
        },
      },
    });
    const refused = async (level: "unsupported" | undefined) => {
      const outcome = await dispatchEvents({
        config: join(dir, "hooknostic.config.ts"),
        target: "claude",
        events: [{ event: "turn.stop", lastMessage: "done" }],
        registry: withRating(level),
        evaluate: EVALUATE,
      });
      return outcome.ok ? [] : outcome.errors;
    };
    const expected = [
      `event 1: turn.stop.lastMessage is never produced by the claude decoder for this target's version range; omit it (see ${inspectHint("claude", claudeHarness.recommendedRange, "turn.stop.lastMessage")})`,
    ];
    expect(await refused(undefined)).toEqual(expected);
    expect(await refused("unsupported")).toEqual(expected);
  });

  it("takes Copilot's tool call id only for a target range whose builds all carry it", async () => {
    // Copilot's tool events carry the model's call id within
    // COPILOT_TOOL_CALL_ID_RANGE. The recommended range reaches back before it,
    // where the decoder never sets the id, so a test may not hand it one there.
    const dir = await project(
      `
import { block, definePlugin, hook } from "@hooknostic/sdk";

export default definePlugin({
  name: "dispatch-copilot-call-id",
  hooks: [
    hook("tool.before", {
      id: "call-id",
      capabilities: { "tool.before.block": "required" },
      run(event) {
        return block("call " + event.correlation.toolCallId);
      },
    }),
    hook("tool.after", { id: "after", run() {} }),
  ],
});
`,
      `{
  copilot: { version: ${JSON.stringify(copilotHarness.recommendedRange)}, delivery: "project", output: "./dist/copilot" },
  ids: {
    adapter: "copilot",
    version: ${JSON.stringify(COPILOT_TOOL_CALL_ID_RANGE)},
    delivery: "project",
    output: "./dist/copilot-ids",
  },
}`,
    );
    const call = (
      event: "tool.before" | "tool.after",
      correlation: Record<string, string> = { toolCallId: "call_1" },
    ) => ({
      event,
      session: { id: "s" },
      tool: { nativeName: "bash", input: { command: "ls" } },
      correlation,
      ...(event === "tool.after" ? { output: "ok" } : {}),
    });

    const [before, after] = await dispatched(dir, "ids", [call("tool.before"), call("tool.after")]);
    expect(before!.effects).toEqual([{ hookId: "call-id", effect: { kind: "block", reason: "call call_1" } }]);
    expect(after!.effects).toEqual([]);

    for (const event of ["tool.before", "tool.after"] as const) {
      const outcome = await dispatchEvents({
        config: join(dir, "hooknostic.config.ts"),
        target: "copilot",
        events: [call(event)],
        registry: defaultAdapterRegistry(),
        evaluate: EVALUATE,
      });
      expect(outcome.ok ? [] : outcome.errors).toEqual([
        `event 1: ${event}.correlation.toolCallId is never produced by the copilot decoder for this target's version range; omit it (see ${inspectHint("copilot", copilotHarness.recommendedRange, `${event}.correlation.toolCallId`)})`,
      ]);
    }
    // The refusal is the field's: without it, the recommended range takes the call.
    const [plain] = await dispatched(dir, "copilot", [call("tool.before", {})]);
    expect(plain!.effects).toEqual([{ hookId: "call-id", effect: { kind: "block", reason: "call undefined" } }]);
  });

  it("takes a stated Codex tool.cwd only for the 0.175.0 target, and only for a tool that gets one", async () => {
    // ADR-0045: Codex states the call's directory beside it, so a test may
    // state it where the target's range rates tool.cwd, and nowhere else.
    const dir = await project(
      `
import { block, definePlugin, hook } from "@hooknostic/sdk";

export default definePlugin({
  name: "dispatch-codex-cwd",
  hooks: [
    hook("tool.before", {
      id: "cwd",
      capabilities: { "tool.before.block": "required" },
      run(event) {
        return block("cwd " + event.tool.cwd + " session " + event.session.cwd);
      },
    }),
  ],
});
`,
      `{
  codex: { version: ${JSON.stringify(codexHarness.recommendedRange)}, delivery: "project", output: "./dist/codex" },
  cwd: { adapter: "codex", version: ${JSON.stringify(CODEX_TOOL_CWD_RANGE)}, delivery: "project", output: "./dist/codex-cwd" },
}`,
    );
    const call = (nativeName: string, input: unknown, cwd?: unknown, sessionCwd?: string) => ({
      event: "tool.before",
      session: { id: "s", ...(sessionCwd === undefined ? {} : { cwd: sessionCwd }) },
      tool: { nativeName, input, ...(cwd === undefined ? {} : { cwd }) },
    });
    const refusal = async (target: string, event: unknown) => {
      const outcome = await dispatchEvents({
        config: join(dir, "hooknostic.config.ts"),
        target,
        events: [event],
        registry: defaultAdapterRegistry(),
        evaluate: EVALUATE,
      });
      return outcome.ok ? [] : outcome.errors;
    };

    const [stated, unstated] = await dispatched(dir, "cwd", [
      call("Bash", { command: "ls" }, "C:\\project\\sub"),
      call("Bash", { command: "ls" }),
    ]);
    expect(stated!.effects).toEqual([
      { hookId: "cwd", effect: { kind: "block", reason: "cwd C:\\project\\sub session C:\\project\\sub" } },
    ]);
    // Both come from stdin's cwd: an omitted session.cwd is the stated
    // directory, an equal one is accepted, and a different one or an empty
    // directory is an event Codex never sends.
    const [same] = await dispatched(dir, "cwd", [call("Bash", { command: "ls" }, "C:\\p", "C:\\p")]);
    expect(same!.effects).toEqual([{ hookId: "cwd", effect: { kind: "block", reason: "cwd C:\\p session C:\\p" } }]);
    expect(await refusal("cwd", call("Bash", { command: "ls" }, "C:\\project\\sub", "C:\\project"))).toEqual([
      "event 1: tool.cwd and session.cwd differ, but the codex harness reports both from one field; state one value, or omit session.cwd",
    ]);
    expect(await refusal("cwd", call("Bash", { command: "ls" }, ""))).toEqual([
      "event 1: tool.cwd must be a non-empty string",
    ]);
    expect(unstated!.effects).toEqual([
      { hookId: "cwd", effect: { kind: "block", reason: `cwd undefined session ${process.cwd()}` } },
    ]);
    expect(await refusal("cwd", call("view_image", { path: "a.png" }, "C:\\project"))).toEqual([
      "event 1: tool.cwd is not what the codex target would give view_image: it takes none for that tool; omit it",
    ]);
    expect(await refusal("codex", call("Bash", { command: "ls" }, "C:\\project\\sub"))).toEqual([
      `event 1: tool.before.tool.cwd is never produced by the codex decoder for this target's version range; omit it (see ${inspectHint("codex", codexHarness.recommendedRange, "tool.before.tool.cwd")})`,
    ]);
  });

  it("takes a stated model only on a rated event, and from a named native event only where it is a declared source (ADR-0049)", async () => {
    // The build the ADR names: OpenCode 2.4.6 rates model.request.before's
    // model from the context callback, and title is not a source there.
    const v2Build = opencodeV2CapabilityProfiles
      .flatMap((profile) => profile.source.validatedOn)
      .find((record) => record.id === "opencode-v2-model-2.4.6")!.version;
    const claudeModelRange = CLAUDE_MODEL_RANGE;
    const dir = await project(
      `
import { addContext, block, definePlugin, hook } from "@hooknostic/sdk";

export default definePlugin({
  name: "dispatch-model",
  hooks: [
    hook("tool.before", {
      id: "tool-model",
      capabilities: { "tool.before.block": "required" },
      run(event) {
        return block("model " + JSON.stringify(event.model ?? null) + " from " + event.harness.nativeEvent);
      },
    }),
    hook("model.request.before", {
      id: "request-model",
      targets: { include: ["v2"] },
      capabilities: { "model.request.before.context.add": "optional" },
      run(event, ctx) {
        if (ctx.capabilities.has("model.request.before.context.add"))
          return addContext("model " + JSON.stringify(event.model ?? null) + " from " + event.harness.nativeEvent);
      },
    }),
  ],
});
`,
      `{
  claude: { version: ${JSON.stringify(claudeHarness.recommendedRange)}, delivery: "package", output: "./dist/claude" },
  claudeModel: { adapter: "claude", version: ${JSON.stringify(claudeModelRange)}, delivery: "package", output: "./dist/claude-model" },
  codex: { version: ${JSON.stringify(codexHarness.recommendedRange)}, delivery: "project", output: "./dist/codex" },
  v2: {
    adapter: "opencode",
    version: ${JSON.stringify(v2Build)},
    delivery: "project",
    output: "./dist/v2",
    compatibility: { minimum: "approximate" },
  },
}`,
    );
    const refusal = async (target: string, event: unknown) => {
      const outcome = await dispatchEvents({
        config: join(dir, "hooknostic.config.ts"),
        target,
        events: [event],
        registry: defaultAdapterRegistry(),
        evaluate: EVALUATE,
      });
      return outcome.ok ? [] : outcome.errors;
    };
    const request = (nativeEvent: string | undefined, model?: unknown) => ({
      event: "model.request.before",
      session: { id: "s" },
      ...(nativeEvent === undefined ? {} : { harness: { nativeEvent } }),
      ...(model === undefined ? {} : { model }),
    });
    const bash = (nativeEvent: string | undefined, model?: unknown) => ({
      ...toolBefore("Bash", { command: "ls" }),
      ...(nativeEvent === undefined ? {} : { harness: { nativeEvent } }),
      ...(model === undefined ? {} : { model }),
    });
    const model = { id: "hooknostic-playback", provider: "playback" };

    // OpenCode 2.4.6: context is a source, title is not, and neither is a name
    // the adapter does not know; one naming none claims no source.
    const [context, synthetic, titleWithout] = await dispatched(dir, "v2", [
      request("context", model),
      request(undefined, model),
      request("title"),
    ]);
    const contextOf = (result: DispatchResult | undefined) => result!.effects.map((applied) => applied.effect);
    expect(contextOf(context)).toEqual([
      { kind: "addContext", context: `model ${JSON.stringify(model)} from context` },
    ]);
    expect(contextOf(synthetic)).toEqual([
      { kind: "addContext", context: `model ${JSON.stringify(model)} from ${DISPATCH_NATIVE_EVENT}` },
    ]);
    // A named native event with no model needs no source lookup.
    expect(contextOf(titleWithout)).toEqual([{ kind: "addContext", context: "model null from title" }]);
    expect(await refusal("v2", request("title", model))).toEqual([
      `event 1: model.request.before.model.id is not filled from native event "title" by the opencode decoder for this target's version range; its sources there are "context". Name one of them, name no native event, or omit model (see ${inspectHint("opencode", v2Build, "model.request.before.model.id")})`,
    ]);
    expect(await refusal("v2", request("bogus", { id: "x" }))).toEqual([
      `event 1: model.request.before.model.id is not filled from native event "bogus" by the opencode decoder for this target's version range; its sources there are "context". Name one of them, name no native event, or omit model (see ${inspectHint("opencode", v2Build, "model.request.before.model.id")})`,
    ]);

    // Claude: rated only from 2.1.347, on PreToolUse for tool.before; a model
    // without an id, or with a key no decoder sets, is refused everywhere.
    const [claudeStated, claudeSynthetic] = await dispatched(dir, "claudeModel", [
      bash("PreToolUse", { id: "hooknostic-drift" }),
      bash(undefined, { id: "hooknostic-drift" }),
    ]);
    expect(claudeStated!.effects[0]!.effect).toEqual({
      kind: "block",
      reason: 'model {"id":"hooknostic-drift"} from PreToolUse',
    });
    expect(claudeSynthetic!.effects[0]!.effect).toEqual({
      kind: "block",
      reason: `model {"id":"hooknostic-drift"} from ${DISPATCH_NATIVE_EVENT}`,
    });
    expect(await refusal("claudeModel", bash("PostToolUse", { id: "hooknostic-drift" }))).toEqual([
      `event 1: tool.before.model.id is not filled from native event "PostToolUse" by the claude decoder for this target's version range; its sources there are "PreToolUse". Name one of them, name no native event, or omit model (see ${inspectHint("claude", claudeModelRange, "tool.before.model.id")})`,
    ]);
    expect(await refusal("claudeModel", bash(undefined, { id: "x", provider: "y" }))).toEqual([
      `event 1: tool.before.model.provider is never produced by the claude decoder for this target's version range; omit it (see ${inspectHint("claude", claudeModelRange, "tool.before.model.provider")})`,
    ]);
    expect(await refusal("claude", bash(undefined, { id: "hooknostic-drift" }))).toEqual([
      `event 1: tool.before.model.id is never produced by the claude decoder for this target's version range; omit it (see ${inspectHint("claude", claudeHarness.recommendedRange, "tool.before.model.id")})`,
    ]);
    expect(await refusal("claudeModel", bash(undefined, { provider: "y" }))).toEqual([
      "event 1: model must be an object with a string id, and an optional string provider",
    ]);
    expect(await refusal("claudeModel", bash(undefined, { id: "x", name: "y" }))).toEqual([
      expect.stringContaining("event 1: model: Unrecognized key"),
    ]);

    // Codex at its recommended range: every profile rates tool.before's model.
    const [codex] = await dispatched(dir, "codex", [bash(undefined, { id: "gpt-5.3-codex-spark" })]);
    expect(codex!.effects[0]!.effect).toEqual({
      kind: "block",
      reason: `model {"id":"gpt-5.3-codex-spark"} from ${DISPATCH_NATIVE_EVENT}`,
    });
  });

  it("derives OpenCode 2.x's tool.cwd from an absolute workdir, and never takes one a test states", async () => {
    const dir = await project(
      `
import { block, definePlugin, hook, replaceInput } from "@hooknostic/sdk";

export default definePlugin({
  name: "dispatch-opencode-cwd",
  hooks: [
    hook("tool.before", {
      id: "move",
      capabilities: { "tool.before.input.replace": "required" },
      run(event) {
        const input = event.tool.input as { workdir?: string };
        return input.workdir === "C:\\\\from" ? replaceInput({ command: "dir", workdir: "C:\\\\to" }) : undefined;
      },
    }),
    hook("tool.before", {
      id: "cwd",
      capabilities: { "tool.before.block": "required" },
      run(event) {
        return block("cwd " + event.tool.cwd);
      },
    }),
    hook("tool.error", {
      id: "error",
      run(event) {
        if (event.tool.cwd !== undefined) throw new Error("tool.error carried tool.cwd");
      },
    }),
  ],
});
`,
      JSON.stringify({
        oc: {
          adapter: "opencode",
          // A range that rates tool.cwd; the recommended range reaches one that does not.
          version: ">=2.2.0 <3",
          delivery: "project",
          output: "./dist/oc",
          // tool.error is observed approximately on OpenCode 2.x.
          compatibility: { minimum: "approximate" },
        },
        // A range that does not rate tool.cwd: no hook may get one, a rewrite's included.
        mid: {
          adapter: "opencode",
          version: ">=2.0.29 <2.2.0",
          delivery: "project",
          output: "./dist/mid",
          compatibility: { minimum: "approximate" },
        },
      }),
    );
    // The event's directory shows the machine's path convention: Windows here.
    const shell = (workdir?: string, extra: Record<string, unknown> = {}, cwd = "C:\\project") => ({
      event: "tool.before",
      session: { id: "s", cwd },
      tool: { nativeName: "shell", input: { command: "dir", ...(workdir === undefined ? {} : { workdir }) }, ...extra },
    });
    const [absolute, relative, moved] = await dispatched(dir, "oc", [
      shell("C:\\work"),
      shell("sub"),
      shell("C:\\from"),
    ]);
    expect(absolute!.effects.at(-1)).toEqual({ hookId: "cwd", effect: { kind: "block", reason: "cwd C:\\work" } });
    expect(relative!.effects.at(-1)).toEqual({ hookId: "cwd", effect: { kind: "block", reason: "cwd undefined" } });
    // A rewrite moves it, as the shim re-derives it.
    expect(moved!.effects.at(-1)).toEqual({ hookId: "cwd", effect: { kind: "block", reason: "cwd C:\\to" } });
    // On a target that does not rate it, a rewrite naming a workdir creates none
    // for the next hook, as the shim built for that range gives none.
    const [unrated] = await dispatched(dir, "mid", [shell("C:\\from")]);
    expect(unrated!.effects.at(-1)).toEqual({ hookId: "cwd", effect: { kind: "block", reason: "cwd undefined" } });
    // On a POSIX machine a drive-letter workdir is relative, so none.
    const [posix] = await dispatched(dir, "oc", [shell("C:\\work", {}, "/home/user/project")]);
    expect(posix!.effects.at(-1)).toEqual({ hookId: "cwd", effect: { kind: "block", reason: "cwd undefined" } });
    const [failed] = await dispatched(dir, "oc", [
      {
        event: "tool.error",
        session: { id: "s", cwd: "C:\\project" },
        tool: { nativeName: "shell", input: { command: "dir", workdir: "C:\\w" } },
        error: {},
      },
    ]);
    expect(failed!.errors).toEqual([]);
    const outcome = await dispatchEvents({
      config: join(dir, "hooknostic.config.ts"),
      target: "oc",
      events: [shell("C:\\work", { cwd: "C:\\work" })],
      registry: defaultAdapterRegistry(),
      evaluate: EVALUATE,
    });
    expect(outcome.ok ? [] : outcome.errors).toEqual([
      "event 1: tool.cwd is derived from tool.nativeName and tool.input by the target's classifier; omit it",
    ]);
  });

  it("refuses what build refuses, including a global problem outside the target", async () => {
    // Accepting a field Claude produces exactly is an HN501 the build reports
    // globally, not against the target; dispatch must not run hooks past it.
    const dir = await project(HOOKS, TARGETS, 'compatibility: { accept: ["claude:turn.stop.lastMessage"] },');
    const outcome = await dispatchEvents({
      config: join(dir, "hooknostic.config.ts"),
      target: "claude",
      events: [{ event: "turn.stop" }],
      registry: defaultAdapterRegistry(),
      evaluate: EVALUATE,
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.ok ? "" : outcome.errors.join(" ")).toContain(
      'compatibility.accept names "claude:turn.stop.lastMessage"',
    );
  });

  it("refuses a target the hooks could not be built for", async () => {
    const dir = await project(`
      import { definePlugin, hook, notify } from "@hooknostic/sdk";
      export default definePlugin({
        name: "needs-notice",
        hooks: [hook("turn.stop", { id: "notice", capabilities: { "turn.stop.notify": "required" }, run: () => notify("x") })],
      });
    `);
    await expect(dispatched(dir, "claude", [{ event: "turn.stop" }])).resolves.toHaveLength(1);
    const outcome = await dispatchEvents({
      config: join(dir, "hooknostic.config.ts"),
      target: "codex",
      events: [{ event: "turn.stop" }],
      registry: defaultAdapterRegistry(),
      evaluate: EVALUATE,
    });
    expect(outcome.ok).toBe(false);
    expect(!outcome.ok && outcome.errors.join("\n")).toContain("HN201");
  });

  it("says where a schema imported from the SDK's root moved, as a remediation under the bundle error (#247)", async () => {
    const bundleFailure = async (imports: string) => {
      const dir = await project(
        `import { definePlugin, ${imports} } from "@hooknostic/sdk";\nconsole.log(${imports});\nexport default definePlugin({ name: "p", hooks: [] });`,
      );
      const outcome = await dispatchEvents({
        config: join(dir, "hooknostic.config.ts"),
        target: "claude",
        events: [{ event: "turn.stop" }],
        registry: defaultAdapterRegistry(),
        evaluate: EVALUATE,
      });
      expect(outcome.ok).toBe(false);
      const errors = outcome.ok ? [] : outcome.errors;
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatch(/^failed to bundle entry \.\/hooks\.ts: Build failed with 1 error:\n/);
      return errors[0]!;
    };

    const moved = await bundleFailure("effectSchema");
    const [message, remediation] = moved.split("\n\n");
    expect(message).toContain('for import "effectSchema"');
    // As a diagnostic renders its remediation: after a blank line, indented.
    expect(remediation).toBe(
      "  Remediation: the SDK's schemas moved from @hooknostic/sdk to @hooknostic/sdk/schemas in 0.13.0: " +
        'import { effectSchema } from "@hooknostic/sdk/schemas" instead. ' +
        "See https://github.com/roryeckel/hooknostic/blob/master/docs/upgrading/sdk-schemas-subpath.md.",
    );
    expect(moved.split("\n\n")).toHaveLength(2);

    const other = await bundleFailure("missingSchema");
    expect(other).toContain('for import "missingSchema"');
    expect(other).not.toContain("Remediation:");
  });

  describe("names inherited from Object.prototype (#195)", () => {
    const claudeTarget = (adapter?: string) => `{ claude: {
      ${adapter === undefined ? "" : `adapter: ${JSON.stringify(adapter)},`}
      version: ${JSON.stringify(claudeHarness.recommendedRange)}, delivery: "package", output: "./dist/claude",
    } }`;
    const outcome = async (dir: string, target: string) =>
      dispatchEvents({
        config: join(dir, "hooknostic.config.ts"),
        target,
        events: [{ event: "prompt.before", prompt: "hi" }],
        registry: defaultAdapterRegistry(),
        evaluate: EVALUATE,
      });

    it.each(["toString", "__proto__"])("refuses adapter %s as unregistered", async (adapter) => {
      const dir = await project(HOOKS, claudeTarget(adapter));
      expect(await outcome(dir, "claude")).toEqual({
        ok: false,
        errors: [`no adapter is registered as ${JSON.stringify(adapter)}.`],
      });
    });

    it.each(["toString", "__proto__"])("refuses --target %s as not configured", async (target) => {
      const dir = await project(HOOKS, claudeTarget());
      expect(await outcome(dir, target)).toEqual({
        ok: false,
        errors: [`target ${JSON.stringify(target)} is not configured; configured targets: claude.`],
      });
    });
  });

  it("hands hooks the ctx.plugin.root the built runtime would resolve", async () => {
    // Reported through block, the one tool.before effect every target honours.
    const rooted = `
      import { block, definePlugin, hook } from "@hooknostic/sdk";
      export default definePlugin({
        name: "rooted",
        hooks: [
          hook("tool.before", {
            id: "root",
            capabilities: { "tool.before.block": "required" },
            run: (_event, ctx) => block(ctx.plugin?.root ?? "absent"),
          }),
        ],
      });
    `;
    const targets = (delivery: string) => `{
      claude: { version: ${JSON.stringify(claudeHarness.recommendedRange)}, delivery: "${delivery}", output: "./dist/claude" },
      codex: { version: ${JSON.stringify(CODEX_PLUGIN_MODE_RANGE)}, delivery: "${delivery}", output: "./dist/codex" },
      opencode: {
        version: ${JSON.stringify(opencodeHarness.recommendedRange)},
        delivery: "${delivery}",
        output: "./dist/opencode",
        compatibility: { minimum: "approximate" },
      },
    }`;
    const rootOf = async (dir: string, target: string) => {
      const [result] = await dispatched(dir, target, [
        toolBefore(target === "opencode" ? "bash" : "Bash", { command: "ls" }),
      ]);
      return (result!.effects[0]?.effect as { reason?: string } | undefined)?.reason;
    };

    // The same expectations build.test.ts holds the built runtimes to (ADR-0020).
    const packaged = await project(rooted, targets("package"), 'components: { root: "." },');
    expect(await rootOf(packaged, "claude")).toBe(join(packaged, "dist/claude"));
    expect(await rootOf(packaged, "codex")).toBe(join(packaged, "dist/codex"));
    expect(await rootOf(packaged, "opencode")).toBe(join(packaged, "dist/opencode/package"));

    const projected = await project(rooted, targets("project"), 'project: { root: "." }, components: { root: "." },');
    for (const target of ["claude", "codex", "opencode"]) expect(await rootOf(projected, target)).toBe(projected);

    const hooksOnly = await project(rooted, targets("package"));
    expect(await rootOf(hooksOnly, "claude")).toBe("absent");
  });

  it("keeps hook stdout out of the result lines and exits despite a leaked handle", async () => {
    // Plain data rather than SDK helpers: the spawned CLI has no alias for the
    // workspace SDK, and a plugin needs nothing from it at run time.
    const dir = await project(
      `export default {
        name: "noisy",
        hooks: [{
          event: "prompt.before",
          id: "noisy",
          capabilities: {},
          run() {
            console.log("noise from console.log");
            process.stdout.write("noise from process.stdout\\n");
            setInterval(() => {}, 60_000);
          },
        }],
      };`,
    );
    const child = spawnSync(
      process.execPath,
      [CLI_BIN, "dispatch", "--config", join(dir, "hooknostic.config.ts"), "--target", "claude"],
      { input: `${JSON.stringify({ event: "prompt.before", prompt: "hi" })}\n`, encoding: "utf8", timeout: 60_000 },
    );
    expect(child.status, child.stderr).toBe(0);
    const lines = child.stdout.trim().split("\n");
    expect(lines.map((line) => (JSON.parse(line) as DispatchResult).event)).toEqual(["prompt.before"]);
    expect(child.stderr).toContain("noise from console.log");
    expect(child.stderr).toContain("noise from process.stdout");
  });

  describe("under the command-shim guard (#189)", () => {
    // Plain data, as above. Three events; only the second one's prompt is hostile.
    const GUARD_TARGETS = `{
      claude: { version: ${JSON.stringify(claudeHarness.recommendedRange)}, delivery: "package", output: "./dist/claude" },
      opencode: {
        version: ${JSON.stringify(opencodeHarness.recommendedRange)},
        delivery: "project",
        output: "./dist/opencode",
        compatibility: { minimum: "approximate" },
      },
      pi: {
        version: ${JSON.stringify(piHarness.recommendedRange)},
        delivery: "project",
        output: "./dist/pi",
        compatibility: { minimum: "approximate" },
      },
    }`;
    const onSecondEvent = (body: string) => `export default {
      name: "hostile",
      hooks: [{
        event: "prompt.before",
        id: "hostile",
        capabilities: {},
        run(event) {
          if (event.prompt !== "second") return;
          ${body}
        },
      }],
    };`;
    const atLoad = (prelude: string) => `${prelude}
      export default { name: "hostile", hooks: [{ event: "prompt.before", id: "hostile", capabilities: {}, run() {} }] };`;
    const EVENTS = ["first", "second", "third"].map(
      (prompt) => `${JSON.stringify({ event: "prompt.before", prompt })}\n`,
    );
    const run = async (
      hooks: string,
      target: string,
      flags: string[] = [],
      targets = GUARD_TARGETS,
      config?: string,
    ) => {
      const dir = await project(hooks, targets);
      const configPath = join(dir, "hooknostic.config.ts");
      if (config !== undefined) await writeFile(configPath, config);
      // A temp directory of the run's own, so what its staging leaves behind shows up, and only that.
      const temp = await mkdtemp(join(tmpdir(), "hooknostic-dispatch-temp-"));
      tempDirs.push(temp);
      const child = spawnSync(
        process.execPath,
        [CLI_BIN, "dispatch", "--config", configPath, "--target", target, ...flags],
        {
          input: EVENTS.join(""),
          encoding: "utf8",
          timeout: 60_000,
          // Debug stacks add stderr lines these tests count, so the caller's setting must not leak in.
          env: { ...process.env, HOOKNOSTIC_DEBUG: "", TEMP: temp, TMP: temp, TMPDIR: temp },
        },
      );
      const results = child.stdout
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as DispatchResult);
      const stderr = child.stderr.split(/\r?\n/).filter(Boolean);
      const evalDirs = (await readdir(temp)).filter((name) => name.startsWith("hooknostic-eval-"));
      return { status: child.status, results, stderr, raw: child.stderr, configPath, evalDirs };
    };

    it.each(["claude", "opencode"])(
      "reports stray failures against their event and keeps every result (%s)",
      async (target) => {
        const { status, results, raw } = await run(
          onSecondEvent(`
            Promise.reject(new Error("stray rejection"));
            setTimeout(() => { throw new Error("handler timer threw"); }, 0);
          `),
          target,
        );
        expect(status, raw).toBe(1);
        expect(results).toHaveLength(3);
        expect(raw).toContain("hooknostic internal [event 2]: stray rejection\n");
        // A zero-delay tail lands before the next event starts.
        expect(raw).toContain("hooknostic internal [event 2]: handler timer threw\n");
      },
    );

    it("makes process.exit in a handler that handler's error on a command target", async () => {
      const { status, results, raw } = await run(onSecondEvent(`process.exit(2);`), "claude");
      // Not 2: that is dispatch's own failure code, and the shim's exit 2 is a block.
      expect(status, raw).toBe(0);
      expect(results).toHaveLength(3);
      expect(results[1]!.errors.map((error) => error.message)).toEqual(["the hook source called process.exit(2)"]);
      expect(results[1]!.native.exitCode).toBe(0);
      expect(raw).toBe("");
    });

    it.each([
      ["opencode", "handler", `process.exit(2);`],
      ["pi", "handler", `process.exit(2);`],
      ["opencode", "tail", `setTimeout(() => process.exit(2), 0);`],
      ["pi", "tail", `setTimeout(() => process.exit(2), 0);`],
    ])("flags process.exit on a module target, once (%s, %s)", async (target, shape, body) => {
      const { status, results, stderr, raw } = await run(onSecondEvent(body), target);
      expect(status, raw).toBe(1);
      expect(results).toHaveLength(3);
      expect(results[1]!.errors.map((error) => error.message)).toEqual(
        shape === "handler" ? ["the hook source called process.exit(2)"] : [],
      );
      // One exit, one line: the guard's own report of a tail carries the note.
      expect(stderr, raw).toHaveLength(1);
      expect(stderr[0]).toContain("[event 2]");
      expect(stderr[0]).toContain(`the ${target} shim runs in the harness's process and does not intercept it`);
    });

    it("names the target's adapter, not its configured key, in the module-target note", async () => {
      const renamed = `{
        myoc: {
          adapter: "opencode",
          version: ${JSON.stringify(opencodeHarness.recommendedRange)},
          delivery: "project",
          output: "./dist/opencode",
          compatibility: { minimum: "approximate" },
        },
      }`;
      const { status, stderr, raw } = await run(onSecondEvent(`process.exit(2);`), "myoc", [], renamed);
      expect(status, raw).toBe(1);
      expect(stderr).toEqual([
        "hooknostic dispatch [event 2]: intercepted process.exit(2); the opencode shim runs in the harness's process and does not intercept it",
      ]);
    });

    it("does not let an exit repeated by every module instance end the run", async () => {
      // A command target loads one instance per event, so this exits three times.
      const { status, results, stderr, raw } = await run(atLoad(`setTimeout(() => process.exit(8), 0);`), "claude");
      expect(status, raw).toBe(1);
      expect(results).toHaveLength(3);
      expect(stderr).toEqual(
        [1, 2, 3].map((n) => `hooknostic internal [event ${n}]: the hook source called process.exit(8)`),
      );
    });

    it("leaves as a failure when the hook source ends the process where the guard cannot unwind", async () => {
      const { status, results, raw } = await run(
        atLoad(
          `process.on("uncaughtException", () => process.exit(0)); setTimeout(() => { throw new Error("t"); }, 0);`,
        ),
        "claude",
      );
      // The results are not all out, whatever code the hook source asked for.
      expect(status, raw).toBe(1);
      expect(results).toHaveLength(0);
    });

    it("keeps that failure when the hook source's own exit listener resets the exit code", async () => {
      const { status, results, raw } = await run(
        atLoad(`
          process.on("exit", () => { process.exitCode = 0; });
          process.on("uncaughtException", () => process.exit(0));
          setTimeout(() => { throw new Error("t"); }, 0);
        `),
        "claude",
      );
      expect(status, raw).toBe(1);
      expect(results).toHaveLength(0);
    });

    it("fails the load when the loop empties under a never-settling top-level await, whatever the exit listener sets", async () => {
      const { status, results, stderr, raw, evalDirs } = await run(
        atLoad(`
          process.on("exit", () => { process.exitCode = 0; });
          await new Promise(() => {});
        `),
        "claude",
      );
      // Not 0 from the hook source's listener, nor Node's 13: a load failure (#201).
      expect(status, raw).toBe(2);
      expect(results).toHaveLength(0);
      expect(stderr).toEqual(["failed to dispatch through entry ./hooks.ts: its top-level await never settles"]);
      expect(evalDirs).toEqual([]);
    });

    it("fails the load when an exit listener throws under a never-settling top-level await", async () => {
      const { status, results, stderr, raw, evalDirs } = await run(
        atLoad(`
          process.on("exit", () => { throw new Error("exit listener threw"); });
          await new Promise(() => {});
        `),
        "claude",
      );
      // The throw skips the listeners after it: a pin only at the end would leave Node's 13.
      expect(status, raw).toBe(2);
      expect(results).toHaveLength(0);
      // The guard may then report the listener's throw itself.
      expect(stderr[0]).toBe("failed to dispatch through entry ./hooks.ts: its top-level await never settles");
      expect(evalDirs).toEqual([]);
    });

    it("still ends on the forced exit when the hook source's exit listener throws", async () => {
      const { status, results, raw } = await run(
        atLoad(`process.on("exit", () => { throw new Error("exit listener threw"); }); setInterval(() => {}, 60_000);`),
        "claude",
      );
      // The throw skips the listeners after it, so nothing reports it; the run's own 0 stands.
      expect(status, raw).toBe(0);
      expect(results).toHaveLength(3);
    });

    it("keeps a stray after the last result failing when an exit listener throws out of the forced exit", async () => {
      const { status, results, raw } = await run(
        onSecondEvent(`
          process.on("exit", () => { throw new Error("exit listener threw"); });
          let fired = false;
          setInterval(() => {
            if (fired || process.exitCode === undefined) return;
            fired = true;
            Promise.reject(new Error("late after finish"));
          }, 1);
        `),
        "claude",
      );
      expect(raw).toContain("hooknostic internal: late after finish");
      expect(status, raw).toBe(1);
      expect(results).toHaveLength(3);
    });

    it("finishes with 2, not held open by a leaked handle, when the reader closes stdout early", async () => {
      const temp = await mkdtemp(join(tmpdir(), "hooknostic-dispatch-temp-"));
      tempDirs.push(temp);
      // A module target keeps one instance, so one interval leaks for the run.
      const dir = await project(
        `export default { name: "leaky", hooks: [{ event: "prompt.before", id: "leaky", capabilities: {},
          run() { globalThis.leaked ??= setInterval(() => {}, 60_000); } }] };`,
        GUARD_TARGETS,
      );
      const events = join(dir, "events.jsonl");
      // Well past a pipe's buffer, so writes are still pending when the reader goes.
      await writeFile(
        events,
        Array.from({ length: 1500 }, (_, i) => `${JSON.stringify({ event: "prompt.before", prompt: `p${i}` })}\n`).join(
          "",
        ),
      );
      const outcome = await new Promise<{ status: number | null; signal: NodeJS.Signals | null; stderr: string }>(
        (resolvePromise) => {
          const child = spawn(
            process.execPath,
            [
              CLI_BIN,
              "dispatch",
              "--config",
              join(dir, "hooknostic.config.ts"),
              "--target",
              "opencode",
              "--events",
              events,
            ],
            {
              stdio: ["ignore", "pipe", "pipe"],
              env: { ...process.env, HOOKNOSTIC_DEBUG: "", TEMP: temp, TMP: temp, TMPDIR: temp },
            },
          );
          let stderr = "";
          child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
          // As `| head` does: read a little, then close the pipe.
          child.stdout.once("data", () => child.stdout.destroy());
          const timer = setTimeout(() => child.kill(), 20_000);
          child.on("close", (status, signal) => {
            clearTimeout(timer);
            resolvePromise({ status, signal, stderr });
          });
        },
      );
      // Killed by the timer, it would have no status.
      expect(outcome.signal, outcome.stderr).toBeNull();
      expect(outcome.status).toBe(2);
      // The write failed because the reader went away. Which code says so
      // is the platform's choice: child stdio is a named pipe on Windows and
      // an AF_UNIX socketpair on POSIX. Windows and Linux report EPIPE (Linux
      // rarely ECONNRESET), while macOS can report ENOTCONN or ECONNRESET,
      // depending on timing.
      expect(outcome.stderr).toMatch(/\b(?:EPIPE|ENOTCONN|ECONNRESET)\b/);
      expect((await readdir(temp)).filter((name) => name.startsWith("hooknostic-eval-"))).toEqual([]);
    }, 40_000);

    it("leaves no staged module behind when the run ends early", async () => {
      // A temp directory of the run's own, so other tests' staging cannot show up in it.
      const temp = await mkdtemp(join(tmpdir(), "hooknostic-dispatch-temp-"));
      tempDirs.push(temp);
      const dir = await project(
        atLoad(
          `process.on("uncaughtException", () => process.exit(0)); setTimeout(() => { throw new Error("t"); }, 0);`,
        ),
        GUARD_TARGETS,
      );
      const child = spawnSync(
        process.execPath,
        [CLI_BIN, "dispatch", "--config", join(dir, "hooknostic.config.ts"), "--target", "claude"],
        {
          input: EVENTS.join(""),
          encoding: "utf8",
          timeout: 60_000,
          env: { ...process.env, HOOKNOSTIC_DEBUG: "", TEMP: temp, TMP: temp, TMPDIR: temp },
        },
      );
      // Ended where the guard cannot unwind, so dispatch's own cleanup never ran.
      expect(child.status, child.stderr).toBe(1);
      expect(child.stdout).toBe("");
      expect((await readdir(temp)).filter((name) => name.startsWith("hooknostic-eval-"))).toEqual([]);
    });

    it("still fails the run for a stray after the last result", async () => {
      // Deterministic rather than timed: the rejection fires once dispatch has
      // set its exit code, and the leaked interval leaves the forced exit to end it.
      const { status, results, stderr, raw } = await run(
        onSecondEvent(`
          let fired = false;
          setInterval(() => {
            if (fired || process.exitCode === undefined) return;
            fired = true;
            Promise.reject(new Error("late after finish"));
          }, 1);
        `),
        "claude",
      );
      expect(status, raw).toBe(1);
      expect(results).toHaveLength(3);
      expect(stderr).toEqual(["hooknostic internal: late after finish"]);
    });

    it("refuses a load-time process.exit as a load failure", async () => {
      const { status, results, stderr, raw } = await run(atLoad(`process.exit(3);`), "claude");
      expect(status, raw).toBe(2);
      expect(results).toHaveLength(0);
      expect(stderr).toEqual(["failed to dispatch through entry ./hooks.ts: the hook source called process.exit(3)"]);
    });

    it("reports a load-time throw it cannot inspect as a load failure (#199)", async () => {
      const { status, results, stderr, raw } = await run(atLoad(`throw Object.create(null);`), "claude");
      expect(status, raw).toBe(2);
      expect(results).toHaveLength(0);
      expect(stderr).toEqual(["failed to dispatch through entry ./hooks.ts: uninspectable thrown value"]);
    });

    it("leaves the crash raw under --unguarded, a flag only dispatch takes", async () => {
      const { status, results, raw } = await run(onSecondEvent(`process.exit(5);`), "claude", ["--unguarded"]);
      expect(status, raw).toBe(5);
      expect(results).toHaveLength(0);

      // A project that checks clean, so only the flag can make check fail.
      const dir = await project(onSecondEvent(""), GUARD_TARGETS);
      const cli = captureIO();
      expect(
        await runCli(["check", "--unguarded", "--config", join(dir, "hooknostic.config.ts")], { io: cli.io }),
      ).toBe(2);
      expect(cli.err()).toContain("--unguarded is only supported by dispatch");
    });

    it.each([{ flags: [] as string[] }, { flags: ["--unguarded"] }])(
      "leaves with 2 when dispatch throws unexpectedly, though a handle leaked ($flags)",
      async ({ flags }) => {
        // A temp directory of the run's own, so other tests' staging cannot show up in it.
        const temp = await mkdtemp(join(tmpdir(), "hooknostic-dispatch-temp-"));
        tempDirs.push(temp);
        const dir = await project(onSecondEvent(""), GUARD_TARGETS);
        // The config leaks a handle, so only the guard's exit can end the run.
        await writeFile(
          join(dir, "hooknostic.config.ts"),
          `setInterval(() => {}, 60_000);
          export default { entry: "./hooks.ts", targets: ${GUARD_TARGETS} };`,
        );
        // A copy of the bin whose adapter throws as dispatch resolves the
        // target: outside dispatch's own error handling, which is the path
        // under test. It runs the command's own main, which guards the run;
        // the exported runCli never does.
        await writeFile(
          join(dir, "throwing-cli.mjs"),
          `import { defaultAdapterRegistry } from ${JSON.stringify(CLI_INDEX)};
import { main } from ${JSON.stringify(CLI_MAIN)};
const registry = defaultAdapterRegistry();
registry.claude = { ...registry.claude, resolveTarget() { throw new Error("adapter exploded"); } };
process.exitCode = await main(process.argv.slice(2), { registry });`,
        );
        const child = spawnSync(
          process.execPath,
          [
            join(dir, "throwing-cli.mjs"),
            "dispatch",
            "--config",
            join(dir, "hooknostic.config.ts"),
            "--target",
            "claude",
            ...flags,
          ],
          {
            input: EVENTS.join(""),
            encoding: "utf8",
            timeout: 20_000,
            env: { ...process.env, HOOKNOSTIC_DEBUG: "", TEMP: temp, TMP: temp, TMPDIR: temp },
          },
        );
        // Killed by the timeout, it would have no status.
        expect(child.signal, child.stderr).toBeNull();
        expect(child.status).toBe(2);
        expect(child.stderr).toContain("hooknostic: unexpected error:");
        expect(child.stderr).toContain("adapter exploded");
        expect((await readdir(temp)).filter((name) => name.startsWith("hooknostic-eval-"))).toEqual([]);
      },
    );

    describe("a load that never settles (#201)", () => {
      const PLAIN = atLoad("");
      const CONFIG = `export default { entry: "./hooks.ts", targets: ${GUARD_TARGETS} };`;
      const TLA = "await new Promise(() => {});";
      const THENABLE = "export default { then() {} };";
      const NEVER_TLA = "its top-level await never settles";
      const NEVER_THENABLE = "its default export is a thenable that never settles";
      const trimmed = (stderr: string[]) => stderr.map((line) => line.trim());

      it.each([
        ["top-level await", `${TLA}\n${CONFIG}`, NEVER_TLA],
        ["thenable", THENABLE, NEVER_THENABLE],
      ])("fails the config's load as HN501 (%s)", async (_shape, config, message) => {
        const { status, results, stderr, raw, configPath, evalDirs } = await run(
          PLAIN,
          "claude",
          [],
          GUARD_TARGETS,
          config,
        );
        expect(status, raw).toBe(2);
        expect(results).toHaveLength(0);
        expect(trimmed(stderr)).toContain(`failed to load config ${configPath}: ${message}`);
        expect(raw).not.toContain("unsettled top-level await");
        expect(evalDirs).toEqual([]);
      });

      it.each([
        ["top-level await", "claude", `${TLA}\n${PLAIN}`, NEVER_TLA],
        ["thenable", "claude", THENABLE, NEVER_THENABLE],
        ["top-level await", "opencode", `${TLA}\n${PLAIN}`, NEVER_TLA],
        // A command target loads a fresh instance for each later event: only event 2's stalls.
        [
          "top-level await in event 2's instance",
          "claude",
          `globalThis.loads = (globalThis.loads ?? 0) + 1; if (globalThis.loads === 2) ${TLA}\n${PLAIN}`,
          NEVER_TLA,
        ],
      ])("fails dispatch through the entry (%s, %s)", async (_shape, target, hooks, message) => {
        const { status, results, stderr, raw, evalDirs } = await run(hooks, target);
        expect(status, raw).toBe(2);
        expect(results).toHaveLength(0);
        expect(stderr).toEqual([`failed to dispatch through entry ./hooks.ts: ${message}`]);
        expect(evalDirs).toEqual([]);
      });

      it("names the thenable, not the top-level await, once the entry's import resolved", async () => {
        // A top-level await that settles: the import resolves, and only the default export waits.
        const { status, stderr, raw } = await run(`await Promise.resolve();\n${THENABLE}`, "opencode");
        expect(status, raw).toBe(2);
        expect(stderr).toEqual([`failed to dispatch through entry ./hooks.ts: ${NEVER_THENABLE}`]);
      });

      it("leaves no staged config behind when the config ends the run while it loads", async () => {
        // The exit cannot unwind inside the guard's uncaughtException emit, so
        // only an exit listener can remove the config's staged directory.
        const { status, results, raw, evalDirs } = await run(
          PLAIN,
          "claude",
          [],
          GUARD_TARGETS,
          `process.on("uncaughtException", () => process.exit(0));
          setTimeout(() => { throw new Error("t"); }, 0);
          await new Promise((resolve) => setTimeout(resolve, 50));
          ${CONFIG}`,
        );
        // The results are not all out.
        expect(status, raw).toBe(1);
        expect(results).toHaveLength(0);
        expect(evalDirs).toEqual([]);
      });

      it.each([
        ["rejection", `Promise.reject(new Error("load rejection"));`, "load rejection"],
        ["timer throw", `setTimeout(() => { throw new Error("load timer threw"); }, 0);`, "load timer threw"],
        ["process.exit", "process.exit(3);", "the config called process.exit(3)"],
      ])("fails the config's load as HN501 for a %s while it loads", async (_shape, prelude, message) => {
        const { status, results, stderr, raw, configPath, evalDirs } = await run(
          PLAIN,
          "claude",
          [],
          GUARD_TARGETS,
          `${prelude}\n${CONFIG}`,
        );
        // As build and check report it, and before any event runs.
        expect(status, raw).toBe(2);
        expect(results).toHaveLength(0);
        expect(trimmed(stderr)).toContain(`failed to load config ${configPath}: ${message}`);
        expect(raw).not.toContain("hooknostic internal");
        expect(evalDirs).toEqual([]);
      });

      it("keeps a rejection at the entry's load a stray of the event it lands in", async () => {
        // No window around the entry: a command target's every instance rejects, each in its event.
        const { status, results, stderr, raw } = await run(
          atLoad(`Promise.reject(new Error("load rejection"));`),
          "claude",
        );
        expect(status, raw).toBe(1);
        expect(results).toHaveLength(3);
        expect(stderr).toEqual([1, 2, 3].map((n) => `hooknostic internal [event ${n}]: load rejection`));
      });

      it("leaves a load that never settles raw under --unguarded", async () => {
        const { status, results, raw } = await run(`${TLA}\n${PLAIN}`, "claude", ["--unguarded"]);
        expect(status, raw).toBe(13);
        expect(results).toHaveLength(0);
        expect(raw).toContain("unsettled top-level await");
      });
    });

    it("keeps the guard's event hooks out of the package's API", async () => {
      // Type-level, so `pnpm build`'s tsc enforces it: neither public options
      // type, nor the public functions' parameters, may carry the hooks.
      type Leaked = Extract<
        keyof DispatchEventsOptions | keyof DispatchCommandOptions | keyof Parameters<typeof api.dispatchEvents>[0],
        `onEvent${string}`
      >;
      const leaked: [Leaked] extends [never] ? "none" : Leaked = "none";
      const arity: [Parameters<typeof api.dispatchEvents>["length"], Parameters<typeof api.runDispatch>["length"]] = [
        1, 1,
      ];
      expect([leaked, arity]).toEqual(["none", [1, 1]]);
      expect(Object.keys(api)).not.toContain("dispatchEventsWith");
      expect(Object.keys(api)).not.toContain("runDispatchWith");
    });

    it("never guards an in-process runCli with an injected io", async () => {
      const LISTENED = ["uncaughtExceptionMonitor", "uncaughtException", "unhandledRejection", "beforeExit", "exit"];
      const exit = process.exit;
      const exitCode = process.exitCode;
      const listeners = LISTENED.map((event) => process.rawListeners(event));
      const dir = await project(onSecondEvent(""), GUARD_TARGETS);
      const events = join(dir, "events.jsonl");
      await writeFile(events, EVENTS.join(""));
      const cli = captureIO();
      try {
        const argv = [
          "dispatch",
          "--config",
          join(dir, "hooknostic.config.ts"),
          "--target",
          "claude",
          "--events",
          events,
        ];
        expect(await runCli(argv, { io: cli.io })).toBe(0);
        expect(cli.out).toHaveLength(3);
        // vitest's own process: a guard here would own its exit and its listeners.
        expect(process.exit).toBe(exit);
        expect(LISTENED.map((event) => process.rawListeners(event))).toEqual(listeners);
      } finally {
        // Should the gate ever fail, leave the worker as it was.
        process.exit = exit;
        syncBuiltinESMExports();
        LISTENED.forEach((event, index) => {
          process.removeAllListeners(event);
          for (const listener of listeners[index]!) process.on(event, listener as (...args: unknown[]) => void);
        });
        process.exitCode = exitCode;
      }
    });
  });

  it("answers the testing guide's first run exactly as documented", async () => {
    // docs/testing-your-hooks.md is the first thing a new user copies; its
    // input block must dispatch cleanly and produce its output block verbatim.
    const guide = await readFile(resolve(HERE, "../../../docs/testing-your-hooks.md"), "utf8");
    const section = guide.slice(guide.indexOf("## A first run"));
    const [input, output] = [...section.matchAll(/```jsonl\r?\n([\s\S]*?)```/g)].map((m) =>
      m[1]!
        .trim()
        .split(/\r?\n/)
        .map((line) => JSON.parse(line) as unknown),
    );
    const outcome = await dispatchEvents({
      config: resolve(HERE, "../../../examples/basic/hooknostic.config.ts"),
      target: "claude",
      events: input!,
      registry: defaultAdapterRegistry(),
      evaluate: EVALUATE,
    });
    expect(outcome.ok ? [] : outcome.errors).toEqual([]);
    expect(outcome.ok && outcome.results).toEqual(output);
  });
});
