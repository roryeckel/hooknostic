import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { decodePi } from "../packages/adapter-pi/src/decode.ts";
import {
  compareCaptures,
  EXPECTED_VARIANTS,
  filterOpenCodeBus,
  OPENCODE_MAPPED_BUS_EVENTS,
  shapeDiff,
  shapeOf,
  variantOf,
} from "./compare-capture-shapes.mjs";
import { harnessFixtureDirs } from "./harness-fixture-dirs.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURE_DIRS = await harnessFixtureDirs();

function readFixtureInputs(fixtureDir) {
  const dir = join(ROOT, fixtureDir);
  return readdirSync(dir)
    .filter((f) => f.endsWith(".input.json"))
    .map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")));
}

const CLAUDE_FIXTURES = readFixtureInputs(FIXTURE_DIRS.claude);
const CODEX_FIXTURES = readFixtureInputs(FIXTURE_DIRS.codex);
const COPILOT_FIXTURES = readFixtureInputs(FIXTURE_DIRS.copilot);
const OPENCODE_FIXTURES = readFixtureInputs(FIXTURE_DIRS.opencode);

describe("harnessFixtureDirs", () => {
  it("names each drift-checked harness's reference fixture directory, from its adapter metadata", () => {
    expect(Object.keys(FIXTURE_DIRS).sort()).toEqual(
      ["claude", "codex", "copilot", "opencode", "opencode-v1", "opencode-v2", "pi"].sort(),
    );
    for (const [harness, dir] of Object.entries(FIXTURE_DIRS)) {
      expect(readFixtureInputs(dir).length, `${harness}: ${dir}`).toBeGreaterThan(0);
    }
  });
});

// ---------------------------------------------------------------------------
// shapeOf
// ---------------------------------------------------------------------------

describe("shapeOf", () => {
  it("keeps scalar types but collapses volatile values", () => {
    const shape = shapeOf({
      session_id: "1d998646-7c2a-4a64-befa-c1b0e23e53cf",
      transcript_path: "C:\\Users\\user\\.claude\\projects\\x.jsonl",
      cwd: "C:\\Users\\user\\source\\repos\\hooknostic",
      count: 3,
      flag: true,
      note: "hello",
    });
    expect(shape.session_id).toBe("<volatile>");
    expect(shape.transcript_path).toBe("<volatile>");
    expect(shape.cwd).toBe("<volatile>");
    expect(shape.count).toBe("number");
    expect(shape.flag).toBe("boolean");
    expect(shape.note).toBe("string");
  });

  it("collapses id-shaped and path-shaped strings anywhere", () => {
    expect(shapeOf("toolu_0151it73t7gtgxu121A1oTdT")).toBe("<volatile>");
    expect(shapeOf("call_Wjhr7Wj4xokTqvqtaQZb4zwE")).toBe("<volatile>");
    expect(shapeOf("ses_8f2a1c")).toBe("<volatile>");
    expect(shapeOf("/usr/local/bin/node")).toBe("<volatile>");
    expect(shapeOf("plain words")).toBe("string");
  });

  it("collapses arrays to their first element's shape", () => {
    expect(shapeOf(["a", "b"])).toEqual(["string"]);
    expect(shapeOf([])).toEqual([]);
    expect(shapeOf([{ x: 1 }, { x: 2 }])).toEqual([{ x: "number" }]);
  });

  it("collapses a nested volatile object value under its key", () => {
    expect(shapeOf({ time: { created: 1755600000000 } })).toEqual({
      time: "<volatile>",
    });
  });
});

// ---------------------------------------------------------------------------
// variantOf
// ---------------------------------------------------------------------------

describe("variantOf", () => {
  it("separates v2 typed tool failures from successful output shapes", () => {
    const fixture = (name) =>
      JSON.parse(readFileSync(join(ROOT, FIXTURE_DIRS["opencode-v2"], `${name}.input.json`), "utf8"));
    expect(variantOf("opencode-v2", fixture("tool-read-error"))).toBe("execute.after+read+error");
    expect(variantOf("opencode-v2", fixture("tool-read-after"))).toBe("execute.after+read");
  });
  it("discriminates claude/codex by event + tool", () => {
    expect(
      variantOf(
        "claude",
        CLAUDE_FIXTURES.find((f) => f.tool_name === "Bash" && f.hook_event_name === "PreToolUse"),
      ),
    ).toBe("PreToolUse+Bash");
    expect(
      variantOf(
        "codex",
        CODEX_FIXTURES.find((f) => f.tool_name === "exec_command"),
      ),
    ).toBe("PreToolUse+exec_command");
    expect(
      variantOf(
        "codex",
        CODEX_FIXTURES.find((f) => f.hook_event_name === "Stop"),
      ),
    ).toBe("Stop");
  });

  it("discriminates opencode tool callbacks by hook + tool", () => {
    // Selected by tool, not by position: file-tool fixtures sort ahead of bash.
    const toolBefore = OPENCODE_FIXTURES.find((f) => f.hook === "tool.execute.before" && f.input.tool === "bash");
    expect(variantOf("opencode", toolBefore)).toBe("tool.execute.before+bash");
    expect(
      variantOf(
        "opencode",
        OPENCODE_FIXTURES.find((f) => f.hook === "tool.execute.before" && f.input.tool === "apply_patch"),
      ),
    ).toBe("tool.execute.before+apply_patch");
    expect(
      variantOf(
        "opencode",
        OPENCODE_FIXTURES.find((f) => f.hook === "chat.message"),
      ),
    ).toBe("chat.message");
  });

  it("discriminates the opencode generic bus by event type", () => {
    expect(
      variantOf(
        "opencode",
        OPENCODE_FIXTURES.find((f) => f.hook === "event" && f.input.event.type === "session.created"),
      ),
    ).toBe("event+session.created");
    expect(
      variantOf(
        "opencode",
        OPENCODE_FIXTURES.find((f) => f.hook === "event" && f.input.event.type === "permission.asked"),
      ),
    ).toBe("event+permission.asked");
    expect(
      variantOf(
        "opencode",
        OPENCODE_FIXTURES.find((f) => f.hook === "event" && f.input.event.type === "session.idle"),
      ),
    ).not.toBe(
      variantOf(
        "opencode",
        OPENCODE_FIXTURES.find((f) => f.hook === "event" && f.input.event.type === "session.created"),
      ),
    );
  });
});

// ---------------------------------------------------------------------------
// OpenCode bus filter
// ---------------------------------------------------------------------------

describe("filterOpenCodeBus", () => {
  it("keeps mapped bus events and moves unmapped ones to the appendix", () => {
    const mapped = OPENCODE_FIXTURES.find((f) => f.hook === "event" && f.input.event.type === "session.created");
    const asked = OPENCODE_FIXTURES.find((f) => f.hook === "event" && f.input.event.type === "permission.asked");
    const unmapped = {
      hook: "event",
      directory: "D:\\tmp",
      input: { event: { type: "session.updated", properties: {} } },
    };
    const unmapped2 = {
      hook: "event",
      directory: "D:\\tmp",
      input: { event: { type: "message.updated", properties: {} } },
    };
    const { compared, appendix } = filterOpenCodeBus([mapped, unmapped, asked, unmapped2]);
    expect(compared).toHaveLength(2);
    expect(appendix.map((p) => p.input.event.type)).toEqual(["session.updated", "message.updated"]);
  });

  it("never filters non-bus callbacks", () => {
    const tool = OPENCODE_FIXTURES.find((f) => f.hook === "tool.execute.before");
    const { compared, appendix } = filterOpenCodeBus([tool]);
    expect(compared).toHaveLength(1);
    expect(appendix).toHaveLength(0);
  });

  it("matches the adapter's mapped event set", () => {
    expect([...OPENCODE_MAPPED_BUS_EVENTS].sort()).toEqual([
      "permission.asked",
      "session.compacted",
      "session.created",
      "session.deleted",
      "session.idle",
    ]);
  });
});

// ---------------------------------------------------------------------------
// compareCaptures
// ---------------------------------------------------------------------------

describe("compareCaptures", () => {
  it("a claude Bash capture in a set with PowerShell/Read PreToolUse fixtures is clean, not cross-variant drift", () => {
    // The captured Bash payload differs from the fixture only in volatile
    // values; other PreToolUse variants exist in the fixture set.
    const captured = [
      {
        ...CLAUDE_FIXTURES.find((f) => f.hook_event_name === "PreToolUse" && f.tool_name === "Bash"),
        session_id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
        tool_use_id: "toolu_zzz",
        cwd: "C:\\some\\other\\dir",
      },
    ];
    const { verdict, report } = compareCaptures({
      harness: "claude",
      captured,
      fixtures: CLAUDE_FIXTURES,
      expectedVariants: [],
    });
    expect(verdict).toBe("clean");
    expect(report).toContain("clean");
  });

  it("a changed key under a matched variant is drift", () => {
    const fixture = CLAUDE_FIXTURES.find((f) => f.hook_event_name === "PreToolUse" && f.tool_name === "Bash");
    const captured = [{ ...fixture, tool_input: { ...fixture.tool_input, timeout: 30 } }];
    const { verdict, report } = compareCaptures({
      harness: "claude",
      captured,
      fixtures: CLAUDE_FIXTURES,
      expectedVariants: [],
    });
    expect(verdict).toBe("drift");
    expect(report).toContain("NEW in capture");
    expect(report).toContain("timeout");
  });

  it("reports drift when one of several captured instances of a variant changes shape", () => {
    const fixture = CLAUDE_FIXTURES.find((f) => f.hook_event_name === "PreToolUse" && f.tool_name === "Bash");
    const captured = [fixture, { ...fixture, tool_input: { ...fixture.tool_input, timeout: 30 } }];
    const { verdict, report } = compareCaptures({
      harness: "claude",
      captured,
      fixtures: CLAUDE_FIXTURES,
      expectedVariants: [],
    });
    expect(verdict).toBe("drift");
    expect(report).toContain("timeout");
  });

  it("a removed fixture key in the capture is drift", () => {
    const fixture = CODEX_FIXTURES.find((f) => f.hook_event_name === "PreToolUse" && f.tool_name === "Bash");
    const withoutToolInput = { ...fixture };
    delete withoutToolInput.tool_input;
    const { verdict, report } = compareCaptures({
      harness: "codex",
      captured: [{ ...withoutToolInput, tool_input: {} }],
      fixtures: CODEX_FIXTURES,
      expectedVariants: [],
    });
    expect(verdict).toBe("drift");
    expect(report).toContain("missing in capture");
  });

  it("a type flip (string -> number) is drift", () => {
    const fixture = CLAUDE_FIXTURES.find((f) => f.hook_event_name === "Stop");
    const captured = [{ ...fixture, stop_hook_active: "false" }];
    const { verdict } = compareCaptures({
      harness: "claude",
      captured,
      fixtures: CLAUDE_FIXTURES,
      expectedVariants: [],
    });
    expect(verdict).toBe("drift");
  });

  it("an unknown discriminator is a new variant, not key-level drift", () => {
    const captured = [
      {
        ...CODEX_FIXTURES.find((f) => f.hook_event_name === "PreToolUse" && f.tool_name === "Bash"),
        tool_name: "brand_new_tool",
      },
    ];
    const { verdict, report } = compareCaptures({
      harness: "codex",
      captured,
      fixtures: CODEX_FIXTURES,
      expectedVariants: [],
    });
    expect(verdict).toBe("drift");
    expect(report).toContain("new variant");
    expect(report).toContain("brand_new_tool");
    expect(report).not.toContain("NEW in capture");
  });

  it("an empty capture is inconclusive", () => {
    const { verdict, report } = compareCaptures({
      harness: "claude",
      captured: [],
      fixtures: CLAUDE_FIXTURES,
      expectedVariants: ["PreToolUse+Bash"],
    });
    expect(verdict).toBe("inconclusive");
    expect(report).toContain("empty");
  });

  it("the whole tool exchange absent is inconclusive, not clean or drift", () => {
    // Only lifecycle events fired — no tool capture at all. Expected tool
    // variants are NOT reported drift because their counterpart never fired.
    const captured = [
      CODEX_FIXTURES.find((f) => f.hook_event_name === "SessionStart"),
      CODEX_FIXTURES.find((f) => f.hook_event_name === "Stop"),
    ];
    const { verdict, report } = compareCaptures({
      harness: "codex",
      captured,
      fixtures: CODEX_FIXTURES,
      expectedVariants: ["PreToolUse+Bash", "PostToolUse+Bash", "Stop"],
    });
    expect(verdict).toBe("inconclusive");
    expect(report).toContain("inconclusive");
    expect(report).not.toContain("expected variant PreToolUse+Bash absent");
  });

  it("a missing expected variant WITH its counterpart present is drift (partial capture)", () => {
    const captured = [
      CODEX_FIXTURES.find((f) => f.hook_event_name === "SessionStart"),
      CODEX_FIXTURES.find((f) => f.hook_event_name === "Stop"),
      // PreToolUse fired...
      CODEX_FIXTURES.find((f) => f.hook_event_name === "PreToolUse" && f.tool_name === "Bash"),
      // ...but PostToolUse went missing: a hook stopped being emitted.
    ];
    const { verdict, report } = compareCaptures({
      harness: "codex",
      captured,
      fixtures: CODEX_FIXTURES,
      expectedVariants: ["PreToolUse+Bash", "PostToolUse+Bash", "Stop"],
    });
    expect(verdict).toBe("drift");
    expect(report).toContain("expected variant PostToolUse+Bash absent");
  });

  it("unmapped opencode bus events never affect the verdict and appear in the appendix", () => {
    const sessionCreated = OPENCODE_FIXTURES.find(
      (f) => f.hook === "event" && f.input.event.type === "session.created",
    );
    const toolBefore = OPENCODE_FIXTURES.find((f) => f.hook === "tool.execute.before");
    const noise = [
      { hook: "event", directory: "D:\\t", input: { event: { type: "session.updated", properties: {} } } },
      { hook: "event", directory: "D:\\t", input: { event: { type: "message.updated", properties: {} } } },
      { hook: "event", directory: "D:\\t", input: { event: { type: "session.status", properties: {} } } },
    ];
    const { verdict, report } = compareCaptures({
      harness: "opencode",
      captured: [sessionCreated, toolBefore, ...noise],
      fixtures: OPENCODE_FIXTURES,
      expectedVariants: [],
    });
    expect(verdict).toBe("clean");
    expect(report).toContain("session.updated");
    expect(report).toContain("diagnostics only");
  });

  it("a changed opencode bus event type does NOT read clean against the generic event fixture", () => {
    // If a mapped event type changes, the variant changes — a renamed or
    // replaced mapped event must surface, not collapse into the generic
    // "event" variant. The renamed type is itself unmapped (diagnostics
    // appendix), but the drive's expected variant for the mapped event is
    // then absent while the tool exchange ran — drift via the expected-
    // variant rule, which is exactly how a real renamed event surfaces.
    const sessionCreated = OPENCODE_FIXTURES.find(
      (f) => f.hook === "event" && f.input.event.type === "session.created",
    );
    const toolBefore = OPENCODE_FIXTURES.find((f) => f.hook === "tool.execute.before");
    const renamed = {
      ...sessionCreated,
      input: { event: { type: "session.replaced", properties: { info: { id: "ses_x" } } } },
    };
    const { verdict, report } = compareCaptures({
      harness: "opencode",
      captured: [renamed, toolBefore],
      fixtures: OPENCODE_FIXTURES,
      expectedVariants: ["event+session.created", "tool.execute.before+bash"],
    });
    expect(verdict).toBe("drift");
    expect(report).toContain("expected variant event+session.created absent");
    // The renamed event itself appears in the diagnostics appendix...
    expect(report).toContain("session.replaced");
    // ...and the still-present tool variant stays clean against its fixture.
    expect(report).not.toContain("tool.execute.before+bash: shape differs");
  });

  it("a brand-new non-bus opencode callback is a new variant, not key-level drift", () => {
    const toolBefore = OPENCODE_FIXTURES.find((f) => f.hook === "tool.execute.before");
    const novel = { ...toolBefore, hook: "tool.execute.supercede" };
    const { verdict, report } = compareCaptures({
      harness: "opencode",
      captured: [toolBefore, novel],
      fixtures: OPENCODE_FIXTURES,
      expectedVariants: [],
    });
    expect(verdict).toBe("drift");
    expect(report).toContain("new variant");
    expect(report).toContain("tool.execute.supercede");
    expect(report).not.toContain("NEW in capture");
  });
});

describe("shapeDiff", () => {
  it("reports missing, new, and changed leaves with paths", () => {
    const diff = shapeDiff({ a: "string", c: "x" }, { a: "number", b: "boolean", c: "x" });
    expect(diff.some((l) => l.includes("$.a") && l.includes("captured"))).toBe(true);
    expect(diff.some((l) => l.includes("$.b") && l.includes("missing"))).toBe(true);
  });
  it("returns empty for identical shapes", () => {
    expect(shapeDiff({ a: ["string"] }, { a: ["string"] })).toEqual([]);
  });
});

describe("Pi drift", () => {
  const fixtures = readFixtureInputs(FIXTURE_DIRS.pi);
  const compare = (captured) =>
    compareCaptures({ harness: "pi", fixtures, captured, expectedVariants: EXPECTED_VARIANTS.pi });

  it("distinguishes tool names and result outcomes", () => {
    expect(
      variantOf(
        "pi",
        fixtures.find((row) => row.event.type === "tool_call" && row.event.toolName === "bash"),
      ),
    ).toBe("tool_call+bash");
    expect(
      variantOf(
        "pi",
        fixtures.find((row) => row.event.type === "tool_result" && row.event.isError),
      ),
    ).toBe("tool_result+bash+error");
    expect(
      variantOf(
        "pi",
        fixtures.find((row) => row.event.type === "tool_result" && !row.event.isError && row.event.toolName === "bash"),
      ),
    ).toBe("tool_result+bash");
  });

  it("compares mapped events while retaining unrelated events as diagnostics", () => {
    const result = compare([...fixtures, { event: { type: "message_update" }, ctx: { cwd: "/project" } }]);
    expect(result.verdict).toBe("clean");
    expect(result.report).toContain("message_update");
    expect(result.report).toContain("diagnostics only");
  });

  it.each(["added", "removed", "retyped"])("reports %s tool-input fields", (change) => {
    const captured = JSON.parse(JSON.stringify(fixtures));
    const tool = captured.find((row) => row.event.type === "tool_call" && row.event.toolName === "bash");
    if (change === "added") tool.event.input.extra = true;
    if (change === "removed") delete tool.event.input.command;
    if (change === "retyped") tool.event.input.command = 42;
    expect(compare(captured).verdict).toBe("drift");
  });

  it("reports a missing expected lifecycle event after a tool exchange", () => {
    expect(compare(fixtures.filter((row) => row.event.type !== "agent_settled")).verdict).toBe("drift");
  });

  it("has a committed fixture pair for the Linux drift exchange", () => {
    const linuxBefore = COPILOT_FIXTURES.find(
      (row) => row.toolName === "bash" && row.toolResult === undefined && row.error === undefined,
    );
    const linuxAfter = COPILOT_FIXTURES.find((row) => row.toolName === "bash" && row.toolResult !== undefined);
    expect(linuxBefore).toBeDefined();
    expect(linuxAfter).toBeDefined();
    expect(
      compareCaptures({
        harness: "copilot",
        captured: [linuxBefore, linuxAfter],
        fixtures: COPILOT_FIXTURES,
        expectedVariants: ["preToolUse+*", "postToolUse+*"],
      }).verdict,
    ).toBe("clean");
  });

  it("matches Copilot permission requests across shell tool names", () => {
    const permission = COPILOT_FIXTURES.find((row) => row.hookName === "permissionRequest");
    expect(permission).toBeDefined();
    expect(variantOf("copilot", permission)).toBe("permissionRequest");
    expect(variantOf("copilot", { ...permission, toolName: "bash" })).toBe("permissionRequest");
    const linuxPermission = COPILOT_FIXTURES.map((row) =>
      row.hookName === "permissionRequest" ? { ...row, toolName: "bash" } : row,
    );
    expect(
      compareCaptures({
        harness: "copilot",
        captured: linuxPermission,
        fixtures: COPILOT_FIXTURES,
        expectedVariants: EXPECTED_VARIANTS.copilot,
      }).verdict,
    ).toBe("clean");
  });

  it("keeps Copilot's expected lifecycle and wildcard tool variants honest", () => {
    // A complete Copilot drive is clean against its committed fixtures.
    expect(
      compareCaptures({
        harness: "copilot",
        captured: COPILOT_FIXTURES,
        fixtures: COPILOT_FIXTURES,
        expectedVariants: EXPECTED_VARIANTS.copilot,
      }).verdict,
    ).toBe("clean");

    // Removing a lifecycle hook while the tool exchange still ran is drift,
    // not a clean partial capture.
    const noSessionEnd = COPILOT_FIXTURES.filter((row) => row.reason === undefined);
    const { verdict, report } = compareCaptures({
      harness: "copilot",
      captured: noSessionEnd,
      fixtures: COPILOT_FIXTURES,
      expectedVariants: EXPECTED_VARIANTS.copilot,
    });
    expect(verdict).toBe("drift");
    expect(report).toContain("expected variant sessionEnd absent");

    // Removing one half of the tool exchange is drift because the other fired.
    const noPost = COPILOT_FIXTURES.filter((row) => row.toolResult === undefined && row.tool_result === undefined);
    expect(
      compareCaptures({
        harness: "copilot",
        captured: noPost,
        fixtures: COPILOT_FIXTURES,
        expectedVariants: EXPECTED_VARIANTS.copilot,
      }).verdict,
    ).toBe("drift");

    // With no tool call at all the lane is inconclusive, not a drift claim.
    const noTools = COPILOT_FIXTURES.filter((row) => row.toolName === undefined && row.tool_name === undefined);
    expect(
      compareCaptures({
        harness: "copilot",
        captured: noTools,
        fixtures: COPILOT_FIXTURES,
        expectedVariants: EXPECTED_VARIANTS.copilot,
      }).verdict,
    ).toBe("inconclusive");
  });

  it("reports empty and unexercised tool exchanges as inconclusive", () => {
    expect(compare([]).verdict).toBe("inconclusive");
    expect(compare(fixtures.filter((row) => !row.event.type.startsWith("tool_"))).verdict).toBe("inconclusive");
  });

  it("reports new tool variants", () => {
    const tool = JSON.parse(JSON.stringify(fixtures.find((row) => row.event.type === "tool_call")));
    tool.event.toolName = "unfamiliar";
    expect(compare([...fixtures, tool]).verdict).toBe("drift");
  });

  // pi 1.10.0 adds systemPromptOptions.model to every before_agent_start
  // (harness-watch run 49413878041); fixtures/pi/1.3/*-1.10 record it.
  const readPi = (name) => JSON.parse(readFileSync(join(ROOT, FIXTURE_DIRS.pi, `${name}.input.json`), "utf8"));
  const withModel = (row) => {
    const copy = JSON.parse(JSON.stringify(row));
    copy.event.systemPromptOptions.model = { id: "some-model", name: "Some Model", provider: "some-provider" };
    return copy;
  };
  const others = fixtures.filter((row) => row.event.type !== "before_agent_start");

  it.each(["before-agent-start-isolated", "before-agent-start", "before-agent-start-custom"])(
    "accepts the 1.10.0 systemPromptOptions.model on %s",
    (name) => {
      expect(compare([...others, withModel(readPi(name))]).verdict).toBe("clean");
    },
  );

  const MODEL_LINE =
    '$.event.systemPromptOptions.model: NEW in capture ({"id":"<volatile>","name":"string","provider":"string"})';

  it("opens a drifted capture's report with its closest fixture", () => {
    // Without the 1.10 fixtures, the variant's three 1.3.0 fixtures are a
    // user run, a populated user run, and a custom-message run.
    const older = fixtures.filter(
      (row) => row.event.type !== "before_agent_start" || !("model" in row.event.systemPromptOptions),
    );
    const { verdict, report } = compareCaptures({
      harness: "pi",
      fixtures: older,
      captured: [...others, withModel(readPi("before-agent-start-isolated"))],
      expectedVariants: EXPECTED_VARIANTS.pi,
    });
    expect(verdict).toBe("drift");
    const lines = report.split("\n");
    const start = lines.indexOf("variant before_agent_start: shape differs from every committed fixture");
    expect(lines.slice(start + 1, start + 4)).toEqual([
      "  closest fixture of 3:",
      `  ${MODEL_LINE}`,
      "  every difference against the variant's 3 fixtures:",
    ]);
  });

  it("still reports a difference that the closest fixture hides", () => {
    // A user run whose prompt became the custom run's message, plus one
    // unrelated new field, is closest to the custom-message fixture, which
    // has no prompt either. decodePi rejects it, so the missing prompt must
    // stay in the report.
    const user = readPi("before-agent-start-isolated-1.10");
    const captured = JSON.parse(JSON.stringify(user));
    delete captured.event.prompt;
    captured.event.message = readPi("before-agent-start-custom-1.10").event.message;
    captured.event.brandNew = true;
    expect(captured.event.messageType).toBe("user");
    expect(() => decodePi(captured, { targetId: "pi", harnessVersion: "1.10.0" })).toThrow();
    const { verdict, report } = compare([...others, captured]);
    expect(verdict).toBe("drift");
    expect(report).toContain("$.event.prompt: missing in capture");
    expect(report).toContain("$.event.brandNew: NEW in capture");
  });

  it("returns drift, rather than throwing, for a very large difference set", () => {
    // 150,000 new keys give twice as many report lines (the summary, then
    // every difference): far past the argument count a spread push accepts.
    const KEYS = 150_000;
    const user = readPi("before-agent-start-isolated-1.10");
    const captured = JSON.parse(JSON.stringify(user));
    for (let i = 0; i < KEYS; i += 1) captured.event[`extra${i}`] = i;
    let result;
    expect(() => {
      result = compareCaptures({
        harness: "pi",
        fixtures: [...others, user],
        captured: [...others, captured],
        expectedVariants: EXPECTED_VARIANTS.pi,
      });
    }).not.toThrow();
    expect(result.verdict).toBe("drift");
    expect(result.report).toContain(`$.event.extra${KEYS - 1}: NEW in capture ("number")`);
  });

  it("keeps every distinct line the per-fixture report gave", () => {
    const captured = withModel(readPi("before-agent-start-isolated"));
    captured.event.brandNew = true;
    const { report } = compare([...others, captured]);
    const variantFixtures = fixtures.filter((row) => row.event.type === "before_agent_start");
    for (const fixture of variantFixtures) {
      for (const line of shapeDiff(shapeOf(captured), shapeOf(fixture))) expect(report).toContain(line);
    }
  });
});

describe("Claude drift", () => {
  const fixture = (name) => JSON.parse(readFileSync(join(ROOT, FIXTURE_DIRS.claude, `${name}.input.json`), "utf8"));

  it("needs the 2.1.347 model and context_window variants to compare that session clean", () => {
    // harness-watch run 49413878041 (drift-verdict-claude): the tool and Stop
    // payloads add model and context_window (added in 2.1.345) to the 2.1.238
    // keys; SessionStart, UserPromptSubmit and SessionEnd do not. Built from the
    // older fixtures plus only the two observed fields, so the verdict depends on
    // the reference set, not on reading the new variants back.
    const withObserved = (name) => ({
      ...fixture(name),
      model: "hooknostic-drift",
      context_window: { context_window_size: 1000000 },
    });
    const session = [
      fixture("session-start"),
      fixture("prompt-submit"),
      withObserved("pre-tool-bash"),
      withObserved("post-tool-bash"),
      withObserved("stop"),
      fixture("session-end"),
    ];
    const NEW_VARIANTS = ["pre-tool-bash-model", "post-tool-bash-model", "stop-model"];
    const dir = join(ROOT, FIXTURE_DIRS.claude);
    const older = readdirSync(dir)
      .filter((f) => f.endsWith(".input.json") && !NEW_VARIANTS.includes(f.slice(0, -".input.json".length)))
      .map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")));
    const compare = (fixtures, captured) =>
      compareCaptures({ harness: "claude", fixtures, captured, expectedVariants: EXPECTED_VARIANTS.claude }).verdict;
    expect(compare(older, session)).toBe("drift");
    expect(compare(CLAUDE_FIXTURES, session)).toBe("clean");
    const wrongType = withObserved("stop");
    wrongType.context_window = { context_window_size: "1000000" };
    expect(compare(CLAUDE_FIXTURES, [...session, wrongType])).toBe("drift");
  });
});

describe("OpenCode v2 drift", () => {
  it("accepts both captured context options shapes while rejecting unseen options and types", () => {
    const fixtures = readFixtureInputs(FIXTURE_DIRS["opencode-v2"]);
    const legacy = JSON.parse(readFileSync(join(ROOT, FIXTURE_DIRS["opencode-v2"], "context.input.json"), "utf8"));
    // Construct only the observed difference from the reviewed 2.0.22 capture.
    const current = JSON.parse(JSON.stringify(legacy));
    current.event.options.maxTokens = 4096;
    const compare = (captured) => compareCaptures({ harness: "opencode-v2", fixtures, captured }).verdict;
    expect(compare([legacy, current])).toBe("clean");
    const wrongType = JSON.parse(JSON.stringify(current));
    wrongType.event.options.maxTokens = "4096";
    expect(compare([wrongType])).toBe("drift");
    const unseenOption = JSON.parse(JSON.stringify(current));
    unseenOption.event.options.unseenOption = true;
    expect(compare([unseenOption])).toBe("drift");
  });

  it("reports an unobserved first session start without declaring drift", () => {
    const fixtures = readFixtureInputs(FIXTURE_DIRS["opencode-v2"]);
    const captured = fixtures.filter((row) => row.event.type !== "session.created");
    const { verdict, report } = compareCaptures({
      harness: "opencode-v2",
      fixtures,
      captured,
      expectedVariants: EXPECTED_VARIANTS["opencode-v2"],
    });
    expect(verdict).toBe("clean");
    expect(report).toContain("Fixture variants not exercised");
    expect(report).toContain("event+session.created");
  });

  it.each([
    "generate",
    "compaction",
    "evaluate",
    "session.execution.failed",
    "session.execution.interrupted",
    "session.compaction.ended",
  ])("compares newly supported session route %s", (name) => {
    const fixtures = readFixtureInputs(FIXTURE_DIRS["opencode-v2"]);
    const source = fixtures.find((row) => row.hook === name || row.event.type === name);
    expect(source).toBeDefined();
    const changed = JSON.parse(JSON.stringify(source));
    changed.event.unexpected = true;
    expect(compareCaptures({ harness: "opencode-v2", fixtures, captured: [...fixtures, changed] }).verdict).toBe(
      "drift",
    );
  });
  it("compares the v2 envelope and reports an unfamiliar tool variant", () => {
    const fixtures = readFixtureInputs(FIXTURE_DIRS["opencode-v2"]);
    expect(compareCaptures({ harness: "opencode-v2", fixtures, captured: fixtures }).verdict).toBe("clean");
    const tool = JSON.parse(JSON.stringify(fixtures.find((row) => row.hook === "execute.before")));
    tool.event.tool = "unfamiliar";
    expect(compareCaptures({ harness: "opencode-v2", fixtures, captured: [...fixtures, tool] }).verdict).toBe("drift");
  });

  it("needs the 2.6.6 shell result variant to compare that session clean", () => {
    // tool-after-watch-linux-266: harness-watch run 50933090359 captured the
    // shell execute.after result shape 2.6.6 reports; the 2.4.1 fixture lacks
    // result.output.truncated and carries the older content text.
    const fixtures = readFixtureInputs(FIXTURE_DIRS["opencode-v2"]);
    const dir = join(ROOT, FIXTURE_DIRS["opencode-v2"]);
    const current = JSON.parse(readFileSync(join(dir, "tool-after-watch-linux-266.input.json"), "utf8"));
    const previous = JSON.parse(readFileSync(join(dir, "tool-after-watch-linux.input.json"), "utf8"));
    const compare = (fixtureSet) =>
      compareCaptures({ harness: "opencode-v2", fixtures: fixtureSet, captured: [current] }).verdict;
    expect(compare(fixtures)).toBe("clean");
    expect(compare([previous])).toBe("drift");
  });

  it("needs the 2.6.7 context tool-schema variant to compare that session clean", () => {
    // context-watch-linux-267: harness-watch run 52316105847 captured the
    // context callback 2.6.7 reports; the 2.4.6 fixture has limit minimum: 0
    // where the capture has exclusiveMinimum: 0. Built from the older fixture
    // plus only the two observed fields, so the verdict depends on the
    // reference set, not on reading the new variant back.
    const fixtures = readFixtureInputs(FIXTURE_DIRS["opencode-v2"]);
    const dir = join(ROOT, FIXTURE_DIRS["opencode-v2"]);
    const previous = JSON.parse(readFileSync(join(dir, "context-watch-linux-246.input.json"), "utf8"));
    const current = JSON.parse(JSON.stringify(previous));
    const limit = current.event.tools.read.input.properties.limit;
    delete limit.minimum;
    limit.exclusiveMinimum = 0;
    const compare = (fixtureSet) =>
      compareCaptures({ harness: "opencode-v2", fixtures: fixtureSet, captured: [current] });
    expect(compare(fixtures).verdict).toBe("clean");
    const promoted = JSON.parse(readFileSync(join(dir, "context-watch-linux-267.input.json"), "utf8"));
    expect(promoted.event.tools.read.input.properties.limit).toEqual(limit);
    const old = compare([previous]);
    expect(old.verdict).toBe("drift");
    expect(old.report).toContain("$.event.tools.read.input.properties.limit.exclusiveMinimum: NEW in capture");
    expect(old.report).toContain("$.event.tools.read.input.properties.limit.minimum: missing in capture");
  });
});
