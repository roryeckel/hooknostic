import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { analyzeCapabilities, buildPluginIR, statedMcpEvents } from "@hooknostic/core";
import type { HooknosticConfig } from "@hooknostic/sdk";
import type { HookResult } from "@hooknostic/sdk";
import { definePlugin, hook } from "@hooknostic/sdk";
import { fixturePath, loadFixture, planCanonicalFixtures } from "@hooknostic/testkit";

import { planPiApplication, serializePiOutput } from "./apply.js";
import { decodePi, PiDecodeError, type PiEnrichment, type PiNativeEvent } from "./decode.js";
import { generatePiArtifacts } from "./generate.js";
import { piHarness } from "./harness.js";
import { piAdapter, piNativeMcp } from "./index.js";
import {
  PI_BEFORE_MODEL_RANGE,
  PI_LEGACY_RANGE,
  PI_RANGE,
  piCapabilityProfiles,
  piFeatureValidation,
  piLegacyFeatureValidation,
  piLegacyStopPreventValidation,
} from "./profile.js";
import { classifyPiTool } from "./toolmap.js";

const INVOCATION = { targetId: "pi", harnessVersion: piHarness.referenceVersion };

/**
 * Every shipped line's captured fixture directory, as its profile's captured
 * validatedOn record names it, decoded as that record's build on that
 * profile's MCP line. The 0.84 line still ships, so its captures still replay.
 */
const capturedIn = (profile: (typeof piCapabilityProfiles)[number]) =>
  profile.source.validatedOn.find(
    (record) => record.method === "captured" && record.artifact?.startsWith("fixtures/pi/") === true,
  )!;
/**
 * Once per fixture directory: the 1.x line is split where the model starts
 * (ADR-0049), and both halves' captures are fixtures/pi/1.3, decoded as the
 * earlier half's build. The later half's model canonicals are fixtures/pi/1.3/model.
 */
const LINES = piCapabilityProfiles
  .filter(
    (profile, index, all) =>
      all.findIndex((other) => capturedIn(other).artifact === capturedIn(profile).artifact) === index,
  )
  .map((profile) => {
    const captured = capturedIn(profile);
    return {
      range: profile.range,
      dir: captured.artifact!.slice("fixtures/pi/".length),
      invocation: { targetId: "pi", harnessVersion: captured.version },
      options: { nativeMcp: piNativeMcp(profile.range) },
    };
  });

/**
 * A fixture's enrichment file, split into the build it states (a later-build
 * fixture's `harnessVersion`, as for Copilot's fixtures) and the context pi
 * reads beside the callback.
 */
type FixtureEnrichment = PiEnrichment & { harnessVersion?: string };
function splitEnrichment(
  value: FixtureEnrichment,
  invocation: { targetId: string; harnessVersion: string },
): { invocation: { targetId: string; harnessVersion: string }; enrichment: PiEnrichment } {
  const { harnessVersion, ...enrichment } = value;
  return { invocation: { ...invocation, harnessVersion: harnessVersion ?? invocation.harnessVersion }, enrichment };
}

describe.each(LINES)("decodePi $dir fixtures ($range)", ({ dir, invocation, options }) => {
  const stems = readdirSync(fixturePath("pi", dir, "."))
    .filter((file) => file.endsWith(".canonical.json"))
    .map((file) => file.slice(0, -".canonical.json".length));
  const enrichmentFile = (name: string): FixtureEnrichment =>
    existsSync(fixturePath("pi", dir, `${name}.enrichment.json`))
      ? loadFixture<FixtureEnrichment>("pi", dir, `${name}.enrichment.json`)
      : {};

  it.each(stems)("decodes %s to its canonical event", (name) => {
    const input = loadFixture("pi", dir, `${name}.input.json`);
    const canonical = loadFixture<Record<string, unknown>>("pi", dir, `${name}.canonical.json`);
    const split = splitEnrichment(enrichmentFile(name), invocation);
    expect(decodePi(input, split.invocation, split.enrichment, options)).toEqual({ ...canonical, raw: input });
  });

  it("records a later-build fixture's own build, which a captured record of this line covers", () => {
    // Every profile whose captures are this directory: the line's halves (ADR-0049).
    const captured = piCapabilityProfiles
      .filter((profile) => capturedIn(profile).artifact === `fixtures/pi/${dir}`)
      .flatMap((profile) => profile.source.validatedOn)
      .filter((record) => record.method === "captured")
      .map((record) => record.version);
    const inputs = readdirSync(fixturePath("pi", dir, "."))
      .filter((file) => file.endsWith(".input.json"))
      .map((file) => file.slice(0, -".input.json".length));
    for (const name of inputs) {
      // A `-<major>.<minor>` suffix names a later build (promote-sessions.mjs --later).
      const suffix = /-(\d+\.\d+)$/.exec(name)?.[1];
      const stated = enrichmentFile(name).harnessVersion;
      if (suffix === undefined) {
        expect(stated, name).toBeUndefined();
        continue;
      }
      expect(stated, name).toBeDefined();
      expect(stated!.startsWith(`${suffix}.`), name).toBe(true);
      expect(captured, name).toContain(stated);
      if (stems.includes(name)) {
        const canonical = loadFixture<{ harness: { version?: string } }>("pi", dir, `${name}.canonical.json`);
        expect(canonical.harness.version, name).toBe(stated);
      }
    }
  });

  it("holds a current canonical for every input except the declined ones", () => {
    const fixturesDir = fixturePath("pi", dir, ".");
    const plan = planCanonicalFixtures({
      fixturesDir,
      decode: (input, enrichment) => {
        const split = splitEnrichment(enrichment as FixtureEnrichment, invocation);
        return decodePi(input, split.invocation, split.enrichment, options);
      },
      isDecline: (error) => error instanceof PiDecodeError,
    });
    expect(plan.stale).toEqual([]);
    expect([...plan.writes.keys()]).toContain("before-agent-start.canonical.json");
    expect([...plan.writes.keys()]).not.toContain("before-agent-start-custom.canonical.json");
    for (const [name, canonical] of plan.writes) {
      expect(JSON.parse(readFileSync(join(fixturesDir, name), "utf8")), name).toEqual(
        JSON.parse(JSON.stringify(canonical)),
      );
    }
  });
});

describe("decodePi fixtures", () => {
  it("maps tool_result isError to tool.error and success to tool.after", () => {
    const error = decodePi(loadFixture("pi", piHarness.fixtureDir, "tool-result-error.input.json"), INVOCATION);
    expect(error.event).toBe("tool.error");
    const success = decodePi(loadFixture("pi", piHarness.fixtureDir, "tool-result-bash.input.json"), INVOCATION);
    expect(success.event).toBe("tool.after");
  });

  it("maps both compaction outcomes to context.compact.after", () => {
    const success = decodePi(loadFixture("pi", piHarness.fixtureDir, "session-compact.input.json"), INVOCATION);
    expect(success.event).toBe("context.compact.after");
    const failed = decodePi(loadFixture("pi", piHarness.fixtureDir, "session-compact-failed.input.json"), INVOCATION);
    expect(failed.event).toBe("context.compact.after");
  });

  it("tolerates unknown event fields", () => {
    const input = loadFixture<Record<string, any>>("pi", piHarness.fixtureDir, "tool-call-bash.input.json");
    input["event"]["brandNew"] = true;
    input["event"]["agent"] = "build";
    const decoded = decodePi(input, INVOCATION);
    expect(decoded.event).toBe("tool.before");
  });

  it("snapshots mutable tool input before canonical dispatch", () => {
    const input = { command: "npm install", nested: { keep: true } };
    const decoded = decodePi(
      { event: { type: "tool_call", toolName: "bash", toolCallId: "c1", input }, ctx: { cwd: "C:/project" } },
      INVOCATION,
    );

    if (!("tool" in decoded)) throw new Error("expected tool.before event");
    const toolInput = decoded.tool.input as { command: string; nested: { keep: boolean } };
    expect(toolInput).toEqual(input);
    expect(toolInput).not.toBe(input);
    expect(toolInput.nested).not.toBe(input.nested);

    toolInput.nested.keep = false;
    expect(input.nested.keep).toBe(true);
  });

  it("carries toolCallId into correlation when present", () => {
    const input = loadFixture<{ event: { toolCallId?: string } }>(
      "pi",
      piHarness.fixtureDir,
      "tool-call-bash.input.json",
    );
    const decoded = decodePi(input, INVOCATION);
    expect(decoded.correlation.toolCallId).toBe(input.event.toolCallId);
  });

  // "" is the reference build's capture; "-1.10" is pi 1.10.0's, which adds
  // systemPromptOptions.model and keeps the messageType union.
  it.each(["", "-1.10"])("declines before_agent_start for a captured custom-message run (%s)", (build) => {
    // A sendMessage({triggerTurn: true}) continuation submits no user prompt.
    const input = loadFixture<{ event: Record<string, unknown> }>(
      "pi",
      piHarness.fixtureDir,
      `before-agent-start-custom${build}.input.json`,
    );
    expect(input.event["messageType"]).toBe("custom");
    expect(() => decodePi(input, INVOCATION)).toThrow(/custom-message run/);
    const user = loadFixture<{ event: Record<string, unknown> }>(
      "pi",
      piHarness.fixtureDir,
      `before-agent-start-isolated${build}.input.json`,
    );
    expect(user.event["messageType"]).toBe("user");
    expect(decodePi(user, INVOCATION).event).toBe("prompt.before");
  });

  it("rejects unmapped pi events", () => {
    expect(() => decodePi({ event: { type: "turn_start" }, ctx: { cwd: "C:/x" } }, INVOCATION)).toThrow(PiDecodeError);
    expect(() => decodePi({ event: { type: "message_start" }, ctx: { cwd: "C:/x" } }, INVOCATION)).toThrow(
      PiDecodeError,
    );
  });

  it("rejects malformed envelopes", () => {
    expect(() => decodePi(null, INVOCATION)).toThrow(PiDecodeError);
    expect(() => decodePi({ event: "not-object" }, INVOCATION)).toThrow(PiDecodeError);
    expect(() => decodePi({ event: { type: "tool_call" } }, INVOCATION)).toThrow(PiDecodeError);
  });
});

describe("classifyPiTool", () => {
  it("classifies pi built-in tools", () => {
    expect(classifyPiTool("bash", {}).kind).toBe("shell");
    expect(classifyPiTool("powershell", {}).kind).toBe("shell");
    expect(classifyPiTool("read", {}).kind).toBe("file.read");
    expect(classifyPiTool("write", {}).kind).toBe("file.write");
    expect(classifyPiTool("edit", {}).kind).toBe("file.edit");
    expect(classifyPiTool("grep", {}).kind).toBe("file.read");
  });

  it("classifies unknown tools as other without inventing MCP identity", () => {
    // Only pi's mcp__<server>__<tool> spelling is MCP; another extension tool
    // name is not distinguishable evidence of an MCP tool call.
    expect(classifyPiTool("myserver_dothing", {})).toEqual({
      kind: "other",
      nativeName: "myserver_dothing",
      input: {},
    });
  });

  it.each(["tool-call-mcp", "tool-call-mcp-nested"])(
    "classifies the captured native MCP call in %s as mcp without guessing its split",
    (name) => {
      const input = loadFixture<PiNativeEvent>("pi", piHarness.fixtureDir, `${name}.input.json`);
      const decoded = decodePi(input, INVOCATION);
      if (!("tool" in decoded)) throw new Error("expected a tool event");
      expect(decoded.tool).toEqual({ kind: "mcp", nativeName: "mcp__probe__probe_echo", input: {} });
    },
  );

  it.each(["tool-result-mcp", "tool-result-mcp-nested"])(
    "takes the server and tool of the captured MCP result in %s from the details pi states",
    (name) => {
      const input = loadFixture<PiNativeEvent>("pi", piHarness.fixtureDir, `${name}.input.json`);
      const enrichment = loadFixture<PiEnrichment>("pi", piHarness.fixtureDir, `${name}.enrichment.json`);
      const decoded = decodePi(input, INVOCATION, enrichment);
      if (!("tool" in decoded)) throw new Error("expected a tool event");
      expect(decoded.tool).toEqual({
        kind: "mcp",
        nativeName: "mcp__probe__probe_echo",
        input: {},
        mcp: { server: "probe", tool: "probe_echo" },
      });
      // Without the tool's source, nothing says pi's MCP extension wrote those details.
      expect((decodePi(input, INVOCATION) as { tool: unknown }).tool).toEqual({
        kind: "mcp",
        nativeName: "mcp__probe__probe_echo",
        input: {},
      });
    },
  );

  it.each([
    ["tool-result-mcp-extension", "mcp__fake__echo", { server: "fake", tool: "echo" }],
    ["tool-result-mcp-shadow", "mcp__probe__probe_echo", { server: "shadow", tool: "echo" }],
  ] as const)("takes no split from the details another extension's tool states in %s", (name, nativeName, details) => {
    // Another extension registered the tool, under an MCP-shaped name or the
    // native tool's own; its result states a split that is that extension's.
    const input = loadFixture<PiNativeEvent>("pi", piHarness.fixtureDir, `${name}.input.json`);
    const enrichment = loadFixture<PiEnrichment>("pi", piHarness.fixtureDir, `${name}.enrichment.json`);
    expect(input.event["details"]).toEqual(details);
    const decoded = decodePi(input, INVOCATION, enrichment);
    if (!("tool" in decoded)) throw new Error("expected a tool event");
    expect(decoded.tool).toEqual({ kind: "mcp", nativeName, input: {} });
    // The same details from pi's own MCP extension would state the split.
    const native = loadFixture<PiEnrichment>("pi", piHarness.fixtureDir, "tool-result-mcp.enrichment.json");
    expect((decodePi(input, INVOCATION, native) as { tool: { mcp?: unknown } }).tool.mcp).toEqual(details);
  });

  it("never invents an MCP split from pi's lossy tool name", () => {
    // pi 1.3.0 createMcpToolName: `get__secret` on `probe`, `_hidden` on
    // `probe`, and a long server name that pi truncates and hashes.
    for (const name of ["mcp__probe__get__secret", "mcp__probe___hidden", `mcp__${"s".repeat(50)}__ech_1a2b3c4d`]) {
      expect(classifyPiTool(name, {})).toEqual({ kind: "mcp", nativeName: name, input: {} });
    }
    // A stated identity applies to an MCP tool only, as pi registered it.
    expect(classifyPiTool("mcp__a_b__c", {}, { mcp: { server: "a-b", tool: "c" } }).mcp).toEqual({
      server: "a-b",
      tool: "c",
    });
    expect(classifyPiTool("bash", { command: "ls" }, { mcp: { server: "a", tool: "b" } })).not.toHaveProperty("mcp");
    // details that does not name both parts states nothing.
    const partial = decodePi(
      {
        event: {
          type: "tool_result",
          toolName: "mcp__a_b__c",
          toolCallId: "1",
          input: {},
          content: [],
          details: { server: "a-b" },
        },
        ctx: { cwd: "C:/project" },
      },
      INVOCATION,
      loadFixture<PiEnrichment>("pi", piHarness.fixtureDir, "tool-result-mcp.enrichment.json"),
    );
    expect("tool" in partial && partial.tool.mcp).toBeUndefined();
  });

  it.each([
    ["tool-result-mcp-error", { server: "probe", tool: "probe_fail" }],
    ["tool-result-mcp-rpc-error", undefined],
  ] as const)("decodes the captured failing MCP call in %s with the split only where pi states it", (name, mcp) => {
    const input = loadFixture<PiNativeEvent>("pi", piHarness.fixtureDir, `${name}.input.json`);
    const enrichment = loadFixture<PiEnrichment>("pi", piHarness.fixtureDir, `${name}.enrichment.json`);
    const decoded = decodePi(input, INVOCATION, enrichment);
    expect(decoded.event).toBe("tool.error");
    if (!("tool" in decoded)) throw new Error("expected a tool event");
    expect(decoded.tool.kind).toBe("mcp");
    expect(decoded.tool.mcp).toEqual(mcp);
  });

  it("keeps an mcp__ tool other, with no stated split, outside the 1.x line", () => {
    // pi 0.84 has no native MCP channel; there an mcp__ tool is another
    // extension's, and its details state nothing pi established.
    const result = loadFixture<PiNativeEvent>("pi", piHarness.fixtureDir, "tool-result-mcp.input.json");
    const call = loadFixture<PiNativeEvent>("pi", piHarness.fixtureDir, "tool-call-mcp.input.json");
    const legacy = { nativeMcp: false };
    const other = { kind: "other", nativeName: "mcp__probe__probe_echo", input: {} };
    const source = loadFixture<PiEnrichment>("pi", piHarness.fixtureDir, "tool-result-mcp.enrichment.json");
    expect((decodePi(result, INVOCATION, source, legacy) as { tool: unknown }).tool).toEqual(other);
    expect((decodePi(call, INVOCATION, {}, legacy) as { tool: unknown }).tool).toEqual(other);
    // classifyTool decides for the target's range exactly as the shim does.
    const classify = piAdapter().classifyTool!;
    const stated = { mcp: { server: "probe", tool: "probe_echo" } };
    expect(classify("mcp__probe__probe_echo", {}, stated, PI_LEGACY_RANGE)).toEqual(other);
    // A range spanning both lines is not within 1.x, so it is read conservatively.
    expect(classify("mcp__probe__probe_echo", {}, stated, `${PI_LEGACY_RANGE} || ${PI_RANGE}`)).toEqual(other);
    expect(classify("mcp__probe__probe_echo", {}, stated, PI_RANGE).mcp).toEqual(stated.mcp);
    expect(classify("mcp__probe__probe_echo", {}, stated).mcp).toEqual(stated.mcp);
  });

  it("applies the MCP split exactly where the adapter declares pi states it", () => {
    // The shim and classifyTool decide by piNativeMcp; inspect, dispatch, and
    // the contract suite by statedMcpEvents. One declaration answers both.
    const { mcpIdentity } = piAdapter();
    const probes = [...piCapabilityProfiles.map((profile) => profile.range), piHarness.referenceVersion, "2.0.0"];
    for (const range of probes) {
      expect(piNativeMcp(range), range).toBe(statedMcpEvents(mcpIdentity, range).length > 0);
    }
  });

  it("settles the MCP line in the generated entry from the target range", () => {
    const entry = (targetRange: string) =>
      piAdapter().shimEntry!({
        entryImportPath: "./hooks.ts",
        capabilities: {},
        minimumCapabilityLevel: "exact",
        policy: { onHookError: "continue", timeoutMs: 1000, contextCharLimit: 1000, notifyCharLimit: 1000 },
        targetRange,
      });
    expect(entry(PI_LEGACY_RANGE)).toContain("  nativeMcp: false,");
    expect(entry(PI_RANGE)).not.toContain("nativeMcp");
  });

  it("keeps the captured codemode script tool as other", () => {
    const input = loadFixture<PiNativeEvent>("pi", piHarness.fixtureDir, "tool-call-codemode.input.json");
    const decoded = decodePi(input, INVOCATION);
    if (!("tool" in decoded)) throw new Error("expected a tool event");
    expect(decoded.tool.kind).toBe("other");
    expect(classifyPiTool("list_mcp_resources", {}).kind).toBe("other");
  });

  it("classifies shell tools with the captured shape only", () => {
    const bash = classifyPiTool("bash", { command: "ls" });
    expect(bash.shell).toEqual({ command: "ls", commandKey: "command" });
    // The Windows loopback fixture captures the same command key.
    const powershell = classifyPiTool("powershell", { command: "ls" });
    expect(powershell.shell).toEqual({ command: "ls", commandKey: "command", dialect: "powershell" });
  });

  it("does not resolve prototype members for a tool named constructor", () => {
    expect(classifyPiTool("constructor", {}).kind).toBe("other");
  });
});

function result(partial: Partial<HookResult> & Pick<HookResult, "event">): HookResult {
  return { schemaVersion: 1, effects: [], errors: [], ...partial };
}

describe("planPiApplication", () => {
  it("blocks tool calls by handler result", () => {
    expect(
      planPiApplication(
        result({
          event: "tool.before",
          effects: [
            {
              hookId: "g",
              effect: { kind: "block", reason: "Refusing destructive root deletion" },
            },
          ],
          terminatedBy: "g",
        }),
      ),
    ).toEqual(loadFixture("pi", piHarness.fixtureDir, "tool-before-block.output.json"));
  });

  it("rewrites input via in-place event.input replacement", () => {
    expect(
      planPiApplication(
        result({
          event: "tool.before",
          effects: [{ hookId: "r", effect: { kind: "replaceInput", input: { command: "pnpm install" } } }],
        }),
      ),
    ).toEqual(loadFixture("pi", piHarness.fixtureDir, "tool-before-rewrite.output.json"));
  });

  it("replaces tool output through the handler result, string-coercing non-strings", () => {
    expect(
      planPiApplication(
        result({
          event: "tool.after",
          effects: [{ hookId: "r", effect: { kind: "replaceOutput", output: "[redacted]" } }],
        }),
      ),
    ).toEqual(loadFixture("pi", piHarness.fixtureDir, "tool-after-replace.output.json"));

    expect(
      planPiApplication(
        result({
          event: "tool.after",
          effects: [{ hookId: "r", effect: { kind: "replaceOutput", output: { a: 1 } } }],
        }),
      ),
    ).toEqual({ resultReplacement: { content: [{ type: "text", text: '{"a":1}' }] } });
  });

  it("totally converts unusual output replacement values", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic["self"] = cyclic;
    const hostile = new Proxy(
      {},
      {
        get() {
          throw new Error("no property access");
        },
      },
    );

    expect(serializePiOutput(undefined)).toBe("undefined");
    expect(serializePiOutput(42n)).toBe("42");
    expect(serializePiOutput(cyclic)).toBe("[object Object]");
    expect(serializePiOutput(hostile)).toBe("[hooknostic: unrepresentable output]");
  });

  it("injects prompt context as a before_agent_start message", () => {
    expect(
      planPiApplication(
        result({
          event: "prompt.before",
          effects: [{ hookId: "c", effect: { kind: "addContext", context: "Remember the build layout." } }],
        }),
      ),
    ).toEqual(loadFixture("pi", piHarness.fixtureDir, "prompt-context.output.json"));
  });

  it("appends model-request context as user messages on the context event", () => {
    expect(
      planPiApplication(
        result({
          event: "model.request.before",
          effects: [{ hookId: "c", effect: { kind: "addContext", context: "Architecture: hexagonal." } }],
        }),
      ),
    ).toEqual(loadFixture("pi", piHarness.fixtureDir, "model-request-context.output.json"));
  });

  it("cancels compaction on a block", () => {
    expect(
      planPiApplication(
        result({
          event: "context.compact.before",
          effects: [{ hookId: "g", effect: { kind: "block", reason: "summary would lose state" } }],
          terminatedBy: "g",
        }),
      ),
    ).toEqual(loadFixture("pi", piHarness.fixtureDir, "compact-block.output.json"));
  });

  it("posts a stop-prevention reason as a trigger-turn message", () => {
    expect(
      planPiApplication(
        result({
          event: "turn.stop",
          effects: [
            { hookId: "n", effect: { kind: "notify", message: "Checkpoint created." } },
            { hookId: "p", effect: { kind: "preventStop", reason: "run the tests first" } },
          ],
          terminatedBy: "p",
        }),
      ),
    ).toEqual(loadFixture("pi", piHarness.fixtureDir, "turn-stop-prevent.output.json"));
  });

  it("does not plan an unsupported notification", () => {
    expect(
      planPiApplication(
        result({
          event: "turn.stop",
          effects: [{ hookId: "n", effect: { kind: "notify", message: "Done." } }],
        }),
      ),
    ).toEqual({});
  });

  it("drops an input replacement that follows a block", () => {
    expect(
      planPiApplication(
        result({
          event: "tool.before",
          effects: [
            { hookId: "r", effect: { kind: "replaceInput", input: { command: "x" } } },
            { hookId: "g", effect: { kind: "block", reason: "no" } },
          ],
          terminatedBy: "g",
        }),
      ),
    ).toEqual({ block: { reason: "no" } });
  });

  it("does not emit prompt-context effects for other events", () => {
    expect(
      planPiApplication(
        result({
          event: "session.start",
          effects: [{ hookId: "c", effect: { kind: "addContext", context: "hi" } }],
        }),
      ),
    ).toEqual({});
  });
});

function exampleIR() {
  const { ir } = buildPluginIR(
    definePlugin({
      name: "p",
      hooks: [hook("tool.before", { id: "g", async run() {} })],
    }),
  );
  return ir!;
}

describe("generatePiArtifacts", () => {
  const TARGET = { id: "pi", version: piHarness.recommendedRange, delivery: "project" as const, output: "dist" };

  it("emits the bundled project extension module", () => {
    const artifacts = generatePiArtifacts(exampleIR(), TARGET, {
      code: "const extension = () => ({});\nexport default extension;\n",
    });
    expect(artifacts.map((a) => a.path)).toEqual([".pi/extensions/hooknostic.js"]);
  });

  it("emits a loadable pi package for package delivery with no components", () => {
    // `components.root` is optional; without it the projector never runs, and
    // the bundle alone would be a bare module pi cannot discover.
    const artifacts = generatePiArtifacts(
      exampleIR(),
      { ...TARGET, delivery: "package" },
      { code: "const extension = () => ({});\nexport default extension;\n" },
    );
    expect(artifacts.map((a) => a.path).sort()).toEqual(["hooknostic.js", "package.json"]);

    const manifest = JSON.parse(String(artifacts.find((a) => a.path === "package.json")!.contents)) as Record<
      string,
      unknown
    >;
    expect(manifest["type"]).toBe("module");
    expect((manifest["pi"] as Record<string, unknown>)["extensions"]).toEqual(["./hooknostic.js"]);
  });

  it("names a hooks-only package by the target's npm coordinate", () => {
    const manifestOf = (npmName?: string) =>
      JSON.parse(
        String(
          generatePiArtifacts(
            exampleIR(),
            { ...TARGET, delivery: "package", ...(npmName === undefined ? {} : { npmName }) },
            { code: "const extension = () => ({});\nexport default extension;\n" },
          ).find((artifact) => artifact.path === "package.json")!.contents,
        ),
      ) as Record<string, unknown>;

    expect(manifestOf("@example/example-pi")["name"]).toBe("@example/example-pi");
    expect(manifestOf()["name"]).toBe(exampleIR().name);
  });
});

describe("pi capability evidence (ADR-0043)", () => {
  it("cites the scoped 0.84.4 stop-prevention capture, and the abort-prevent and settle-delivery probes", () => {
    // ADR-0043 gave this cell's rating to a scoped 0.84.4 capture of the
    // continuation (stop-prevent-evidence). The abort-prevent and
    // settle-delivery probes observed the guards and attribution limits the
    // rationale describes, on the same build.
    const legacy = piCapabilityProfiles.find((profile) => profile.range === PI_LEGACY_RANGE)!;
    const version = piLegacyFeatureValidation.version;
    expect(piLegacyStopPreventValidation.version).toBe(version);
    expect(legacy.matrix["turn.stop.prevent"]!.evidence).toEqual([
      { record: piLegacyStopPreventValidation.id },
      { record: `pi-abort-prevent-${version}` },
      { record: `pi-settle-delivery-${version}` },
    ]);
    expect(legacy.source.validatedOn.map((record) => record.id)).toEqual(
      expect.arrayContaining([
        piLegacyStopPreventValidation.id,
        `pi-abort-prevent-${version}`,
        `pi-settle-delivery-${version}`,
      ]),
    );
  });

  it("tells inspect that 0.84 and 1.x stop prevention are approximate, and why", () => {
    const rating = (range: string) =>
      piCapabilityProfiles.find((profile) => profile.range === range)!.matrix["turn.stop.prevent"]!;
    const legacy = rating(PI_LEGACY_RANGE);
    expect(legacy.level).toBe("approximate");
    // The continuation, by surface (stop-prevent-evidence).
    expect(legacy.rationale).toContain("Over RPC and in the interactive TUI, pi then starts another agent run");
    expect(legacy.rationale).toContain("Print mode (-p) does not continue");
    expect(legacy.rationale).toContain(piLegacyStopPreventValidation.artifact);
    // What 0.84.4 cannot attribute, and what the shim refuses (abort-prevent and settle-delivery).
    // Each case is cited for what its record shows (settle-delivery-evidence):
    // held-both delivered the held stop late, after run 2's reply, and still
    // before run 2's; late-settle and held-triggered delivered it after the
    // later run's stop.
    expect(legacy.rationale).toContain("the held stop arrives late: after that run's reply (held-both)");
    expect(legacy.rationale).toContain("after that run's own stop, in reverse order (late-settle)");
    expect(legacy.rationale).toContain("its stop arrives before the held one (held-triggered)");
    expect(legacy.rationale).not.toContain("out of order (held-both)");
    expect(legacy.rationale).toContain("preventStop is refused in dispatch with an HN401");
    expect(legacy.rationale).toContain("as when two runs were open (held-settles)");
    expect(legacy.rationale).toContain(
      "a prompt (stale-prompt), tree navigation (stale-tree) or new_session (stale-session) arrived while the stop hooks ran",
    );
    expect(legacy.rationale).not.toContain("awaits");
    // The 1.x line's first half, which holds the probes' builds (ADR-0049 split it at the model).
    const current = rating(PI_BEFORE_MODEL_RANGE);
    expect(current.level).toBe("approximate");
    expect(current.rationale).toContain(`verified by effect on ${piFeatureValidation.version}`);
    expect(current.rationale).toContain("Approximate because the continuation can run after another run");
    expect(current.evidence).toContainEqual({ record: `pi-abort-prevent-${piFeatureValidation.version}` });
  });
});

describe("pi 0.84 stop prevention (.capture/pi/stop-prevent-evidence)", () => {
  const legacy = () => piCapabilityProfiles.find((profile) => profile.range === PI_LEGACY_RANGE)!;
  const evidencePath = fileURLToPath(
    new URL(
      `../../../${piLegacyStopPreventValidation.artifact}/${piLegacyStopPreventValidation.version}.json`,
      import.meta.url,
    ),
  );
  interface Run {
    modelRequests: number;
    requests: { carriesMarker: boolean; markerRoles: string[] }[];
  }

  it("rests on 0.84.4 runs that continued over RPC and in the TUI, and not in print mode", () => {
    expect(legacy().source.validatedOn).toContainEqual(piLegacyStopPreventValidation);
    const evidence = JSON.parse(readFileSync(evidencePath, "utf8")) as {
      version: string;
      sessions: Record<string, Run[]>;
    };
    expect(evidence.version).toBe(piLegacyStopPreventValidation.version);
    for (const surface of ["stop-prevent-rpc", "stop-prevent-tui"]) {
      const runs = evidence.sessions[surface]!;
      expect(runs.length, surface).toBeGreaterThanOrEqual(3);
      for (const run of runs) {
        // The first request is the prompt's; a later one carries the reason.
        expect(run.requests[0]!.carriesMarker, surface).toBe(false);
        expect(
          run.requests.slice(1).some((request) => request.markerRoles.includes("user")),
          surface,
        ).toBe(true);
      }
    }
    const print = evidence.sessions["stop-prevent-print"]!;
    expect(print.length).toBeGreaterThanOrEqual(3);
    for (const run of print) {
      expect(run.modelRequests).toBe(1);
      expect(run.requests.some((request) => request.carriesMarker)).toBe(false);
    }
  });
});

describe("pi output replacement fidelity", () => {
  it("requires an explicit approximate minimum for a required output replacement", () => {
    const plugin = buildPluginIR(
      definePlugin({
        name: "p",
        hooks: [
          hook("tool.after", {
            id: "replace",
            capabilities: { "tool.after.output.replace": "required" },
            async run() {
              return { kind: "replaceOutput" as const, output: { redacted: true } };
            },
          }),
        ],
      }),
    ).ir!;
    const config: HooknosticConfig = {
      entry: "./hooks.ts",
      targets: {
        pi: { version: piHarness.referenceVersion, delivery: "project", output: "./dist/pi" },
      },
    };
    const adapters = { pi: piAdapter() };
    const strict = analyzeCapabilities(plugin, config, adapters);
    expect(strict.ok).toBe(false);
    expect(strict.targets.pi?.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "HN201",
        severity: "error",
        capability: "tool.after.output.replace",
        support: "approximate",
      }),
    );

    const relaxed = analyzeCapabilities(
      plugin,
      {
        ...config,
        targets: {
          pi: { ...config.targets.pi!, compatibility: { minimum: "approximate" } },
        },
      },
      adapters,
    );
    expect(relaxed.ok).toBe(true);
  });
});

describe("pi stop prevention fidelity", () => {
  const plugin = () =>
    buildPluginIR(
      definePlugin({
        name: "p",
        hooks: [
          hook("turn.stop", {
            id: "keep-going",
            capabilities: { "turn.stop.prevent": "required" },
            async run() {
              return { kind: "preventStop" as const, reason: "keep going" };
            },
          }),
        ],
      }),
    ).ir!;
  const configFor = (version: string, minimum?: "approximate"): HooknosticConfig => ({
    entry: "./hooks.ts",
    targets: {
      pi: {
        version,
        delivery: "project",
        output: "./dist/pi",
        ...(minimum === undefined ? {} : { compatibility: { minimum } }),
      },
    },
  });

  // pi 1.x runs a continuation it held behind a prompt sent during the stop
  // hooks after that prompt's run, and no extension can withdraw it
  // (.capture/pi/README.md, "Settle delivery and held continuations").
  it("requires an explicit approximate minimum for a required preventStop on 1.x", () => {
    const strict = analyzeCapabilities(plugin(), configFor(piHarness.referenceVersion), { pi: piAdapter() });
    expect(strict.ok).toBe(false);
    expect(strict.targets.pi?.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "HN201",
        severity: "error",
        capability: "turn.stop.prevent",
        support: "approximate",
      }),
    );
    expect(
      analyzeCapabilities(plugin(), configFor(piHarness.referenceVersion, "approximate"), { pi: piAdapter() }).ok,
    ).toBe(true);
  });

  // pi 0.84.4 continued over RPC and in the TUI and not in print mode, and
  // cannot always tie a stop to its run (.capture/pi/README.md, "Stop
  // prevention on 0.84.4", held-both, late-settle, held-triggered).
  it("requires an explicit approximate minimum for a required preventStop on 0.84", () => {
    const version = piLegacyStopPreventValidation.version;
    const strict = analyzeCapabilities(plugin(), configFor(version), { pi: piAdapter() });
    expect(strict.ok).toBe(false);
    expect(strict.targets.pi?.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "HN201",
        severity: "error",
        capability: "turn.stop.prevent",
        support: "approximate",
      }),
    );
    expect(analyzeCapabilities(plugin(), configFor(version, "approximate"), { pi: piAdapter() }).ok).toBe(true);
  });
});

describe("validateArtifacts for package delivery", () => {
  const adapter = piAdapter();
  const PKG = { id: "pi", version: piHarness.recommendedRange, delivery: "package" as const, output: "dist" };
  const manifest = { path: "package.json", contents: '{"name":"example-plugin","version":"1.2.3"}\n' };
  const goodExtension = {
    path: "hooknostic.js",
    contents:
      "import { createHooknosticExtension } from 'x';\nconst e = createHooknosticExtension(p, o);\nexport default e;\n",
  };

  it("validates the package-root module rather than the project path", async () => {
    const diagnostics = await adapter.validateArtifacts!(
      [{ path: "hooknostic.js", contents: "export const NotTheExtension = 1;\n" }, manifest],
      PKG,
    );
    expect(diagnostics.map((d) => d.code)).toContain("HN301");
  });

  it("refuses a package with no manifest", async () => {
    const diagnostics = await adapter.validateArtifacts!([{ path: "hooknostic.js", contents: "// x\n" }], PKG);
    expect(diagnostics.some((d) => d.message.includes("package.json"))).toBe(true);
  });

  it.each(["_under", "has space"])("refuses a hooks-only package named %s, which npm cannot pack", async (name) => {
    const diagnostics = await adapter.validateArtifacts!(
      [goodExtension, { path: "package.json", contents: `{"name":${JSON.stringify(name)},"version":"1.2.3"}\n` }],
      PKG,
    );
    const diagnostic = diagnostics.find((d) => d.message.includes("not a valid npm package name"));
    expect(diagnostic?.severity).toBe("error");
  });

  it("accepts a well-formed package", async () => {
    const diagnostics = await adapter.validateArtifacts!([goodExtension, manifest], PKG);
    expect(diagnostics).toEqual([]);
  });

  it("accepts a projected package's manifest without double-reporting", async () => {
    // The Agent Plugin projector reports manifest findings while building its
    // plan; validating them again here would double every finding. The
    // projector-built package carries its component module, which is what
    // marks it as projected.
    const diagnostics = await adapter.validateArtifacts!(
      [
        goodExtension,
        { path: "hooknostic-agent-plugin.js", contents: "export const components = {};\n" },
        { path: "skills/probe/SKILL.md", contents: "---\nname: probe\n---\nbody\n" },
        { path: "package.json", contents: '{"name":"UPPER","version":"next"}\n' },
      ],
      PKG,
    );
    expect(diagnostics).toEqual([]);
  });
});
