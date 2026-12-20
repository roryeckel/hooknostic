import { readFileSync } from "node:fs";

import semver from "semver";
import { describe, expect, it } from "vitest";

import { baseHookEventSchema } from "@hooknostic/sdk/schemas";
import { loadFixture } from "@hooknostic/testkit";

import { CodexDecodeError, decodeCodex } from "./decode.js";
import { codexHarness } from "./harness.js";
import { codexAdapter } from "./index.js";
import {
  CODEX_MODEL_REQUEST_NO_TOOL_CWD_RANGE,
  CODEX_MODEL_REQUEST_RANGE,
  CODEX_TOOL_CWD_RANGE,
  codexCapabilityProfiles,
} from "./profile.js";
import { classifyCodexTool } from "./toolmap.js";

const INVOCATION = { targetId: "codex", harnessVersion: codexHarness.referenceVersion };

const CASES = [
  "session-start",
  "plugin-session-start",
  "plugin-session-resume",
  "session-end",
  "prompt-submit",
  "pre-tool-bash",
  "post-tool-bash",
  "plugin-post-parent",
  "plugin-pre-child",
  "plugin-post-child",
  "plugin-post-image",
  "pre-tool-apply-patch-add",
  "pre-tool-apply-patch-update-move",
  "pre-tool-apply-patch-delete",
  "pre-tool-apply-patch-multi",
  "post-tool-apply-patch-add",
  "pre-tool-view-image",
  "pre-tool-code-mode",
  "post-tool-code-mode",
  "pre-tool-workdir",
  "post-tool-workdir",
  "pre-tool-apply-patch-intercepted",
  "post-tool-apply-patch-intercepted",
  "permission-request",
  "permission-request-workdir",
  "subagent-start",
  "subagent-stop",
  "plugin-subagent-start",
  "plugin-subagent-stop",
  "pre-compact",
  "pre-compact-auto",
  "post-compact-auto",
  "stop",
  "plugin-stop-empty",
  "plugin-stop-continued",
] as const;

/**
 * Fixtures from the builds of CODEX_MODEL_REQUEST_RANGE (fixtures/codex/0.171):
 * events the 0.148 reference build does not fire, so they stay out of the
 * reference fixture directory the contract and the replay drive read.
 */
const MODEL_REQUEST_CASES = [
  "pre-model-request-sampling",
  "pre-model-request-compaction",
  "pre-model-request-retry",
] as const;

describe("decodeCodex fixtures", () => {
  it("leaves a missing or malformed continuation flag unknown", () => {
    const stop = loadFixture<Record<string, unknown>>("codex", "0.148", "stop.input.json");
    delete stop.stop_hook_active;
    for (const input of [stop, { ...stop, stop_hook_active: "false" }, { ...stop, stop_hook_active: 0 }]) {
      const decoded = decodeCodex(input, INVOCATION);
      expect(decoded).not.toHaveProperty("continuationActive");
      expect(decoded.raw).toBe(input);
    }
  });

  for (const name of CASES) {
    // As the shipped decoder decodes for the recommended range, the one the
    // contract reads this directory against: model on the tool events, which
    // every profile rates (ADR-0049), and nothing forced.
    it(`decodes ${name} to its canonical event for the recommended range`, async () => {
      const input = loadFixture("codex", "0.148", `${name}.input.json`);
      const canonical = loadFixture<Record<string, unknown>>("codex", "0.148", `${name}.canonical.json`);
      const decoded = await codexAdapter().runtime.decode(input, {
        ...INVOCATION,
        targetRange: codexHarness.recommendedRange,
      });
      expect(decoded).toEqual({
        ...canonical,
        harness: { ...(canonical["harness"] as object), version: codexHarness.referenceVersion },
        raw: input,
      });
      expect(baseHookEventSchema.parse(decoded)).toBeTruthy();
    });
  }

  for (const name of MODEL_REQUEST_CASES) {
    it(`decodes ${name} (0.175.0) to its canonical event`, () => {
      const input = loadFixture("codex", "0.171", `${name}.input.json`);
      const canonical = loadFixture<Record<string, unknown>>("codex", "0.171", `${name}.canonical.json`);
      const decoded = decodeCodex(input, INVOCATION);
      expect(decoded).toEqual({
        ...canonical,
        harness: { ...(canonical["harness"] as object), version: codexHarness.referenceVersion },
        raw: input,
      });
      expect(baseHookEventSchema.parse(decoded)).toBeTruthy();
    });
  }

  it("declines PostModelRequest with its reason, rather than mapping a response onto another event", () => {
    const input = loadFixture("codex", "0.171", "post-model-request.input.json");
    expect(() => decodeCodex(input, INVOCATION)).toThrow(CodexDecodeError);
    expect(() => decodeCodex(input, INVOCATION)).toThrow(/PostModelRequest is declined/);
  });

  it("tolerates additive vendor fields and preserves raw", () => {
    const input = loadFixture<Record<string, unknown>>("codex", "0.148", "pre-tool-bash.input.json");
    const decoded = decodeCodex({ ...input, future_field: 42 }, INVOCATION);
    expect(decoded.event).toBe("tool.before");
    expect((decoded.raw as Record<string, unknown>)["future_field"]).toBe(42);
  });

  it("keeps a captured PermissionRequest's extra tool_input key verbatim beside the shell view", () => {
    // Captured live on 0.148.0 (.capture/codex-hook-ask, native control): the
    // payload's tool_input carries the call's justification as `description`,
    // which the schema-derived fixture it replaced never had, and there is no
    // tool_use_id. Normalization is additive: the key stays in `input`.
    const input = loadFixture<{ tool_input: Record<string, unknown> }>(
      "codex",
      "0.148",
      "permission-request.input.json",
    );
    const decoded = decodeCodex(input, INVOCATION) as {
      tool: { input: unknown; shell?: { command: string } };
      correlation: { toolCallId?: string };
    };
    expect(Object.keys(input.tool_input).sort()).toEqual(["command", "description"]);
    expect(decoded.tool.input).toBe(input.tool_input);
    expect(decoded.tool.shell?.command).toBe(input.tool_input["command"]);
    expect(decoded.correlation.toolCallId).toBeUndefined();
  });

  it("handles null last_assistant_message without inventing values", () => {
    const input = loadFixture<Record<string, unknown>>("codex", "0.148", "stop.input.json");
    const decoded = decodeCodex({ ...input, last_assistant_message: null }, INVOCATION);
    expect(decoded.event).toBe("turn.stop");
    expect((decoded as { lastMessage?: string }).lastMessage).toBeUndefined();
  });

  it("throws CodexDecodeError for unmapped events", () => {
    expect(() => decodeCodex({ hook_event_name: "SomethingNew", cwd: "C:/x" }, INVOCATION)).toThrow(CodexDecodeError);
  });
});

describe("shell argument normalization", () => {
  it("reads the command from whichever key the native tool uses", () => {
    // The finding this exists for: `Bash` names it `command`, `exec_command`
    // names it `cmd`. A portable guard matching `kind: "shell"` and reading
    // `input.command` matched every target and silently permitted every Codex
    // exec_command call. Captured on codex-cli 0.151.0 --
    // see .capture/codex-tools/README.md.
    expect(classifyCodexTool("Bash", { command: "echo one" }).shell).toEqual({
      command: "echo one",
      commandKey: "command",
    });
    expect(classifyCodexTool("exec_command", { cmd: "echo two", workdir: "C:/proj" }).shell).toEqual({
      command: "echo two",
      cwd: "C:/proj",
      commandKey: "cmd",
      cwdKey: "workdir",
    });
  });

  it("leaves shell undefined for a shell tool whose shape was never captured", () => {
    // `shell` is classified as a shell tool but was never observed as a tool
    // NAME, so its argument shape is unknown. Undefined tells a hook to fall
    // back to `input`; a guess would tell it nothing and be wrong silently.
    expect(classifyCodexTool("shell", { cmd: "echo three" }).kind).toBe("shell");
    expect(classifyCodexTool("shell", { cmd: "echo three" }).shell).toBeUndefined();
  });

  it("never replaces the verbatim input", () => {
    const input = { cmd: "echo four", workdir: "C:/proj", login: false };
    expect(classifyCodexTool("exec_command", input).input).toBe(input);
  });

  it("passes a tool event's cwd through as reported, without deriving a shell cwd from it", () => {
    // From 0.166.0 a tool event's `cwd` names the call's working directory,
    // not the session's (.capture/codex-tool-cwd). session.cwd keeps it as
    // reported (ADR-0045 step 1), and the envelope is never promoted into
    // `tool.shell`, whose cwd comes from a key; tool.cwd is set only for a
    // range that rates it (below), and the reference build's is not one.
    const input = loadFixture<{ cwd: string }>("codex", "0.148", "pre-tool-workdir.input.json");
    const decoded = decodeCodex(input, INVOCATION);
    expect(input.cwd).toMatch(/\\project\\sub$/);
    expect(decoded.session.cwd).toBe(input.cwd);
    expect((decoded as { tool: { shell?: object; cwd?: string } }).tool.shell).toEqual({
      command: "node -e \"require('node:fs').writeFileSync('hkn-ask-marker.txt', process.cwd())\"",
      commandKey: "command",
    });
    expect((decoded as { tool: { cwd?: string } }).tool.cwd).toBeUndefined();
  });

  it("keeps 0.175.0's intercepted-patch fields in raw only", () => {
    // 0.175.0 adds workspace_cwd (the hook host's directory) and
    // parent_tool_use_id, but only on an apply_patch Codex intercepts from a
    // shell command, whose relative paths resolve against `cwd`, not against
    // workspace_cwd (.capture/codex-tool-cwd). ADR-0045 reads
    // parent_tool_use_id only to recognize such a patch, and gives
    // workspace_cwd no field: both stay in `raw`.
    const input = loadFixture<{ cwd: string; workspace_cwd: string; parent_tool_use_id: string }>(
      "codex",
      "0.148",
      "pre-tool-apply-patch-intercepted.input.json",
    );
    const decoded = decodeCodex(input, INVOCATION);
    expect(input.workspace_cwd).not.toBe(input.cwd);
    expect(decoded.session.cwd).toBe(input.cwd);
    expect(decoded.correlation).toEqual({
      turnId: expect.any(String),
      toolCallId: "01a258ab-3175-7bc3-8048-00cfa72ab57a",
    });
    expect(decoded.raw).toBe(input);
  });
});

// ADR-0045: on 0.175.0, and on each build qualified by its 2026-12-14
// standing rule (0.177.4), tool.cwd is stdin's cwd on an unmarked Bash
// PreToolUse or PostToolUse, and on an intercepted apply_patch marked local.
// The fixtures are fixtures/codex/0.175 and fixtures/codex/0.177 (READMEs
// there for provenance).
const TOOL_CWD_CASES = [
  "pre-tool-bash",
  "post-tool-bash-projected",
  "pre-tool-apply-patch-intercepted",
  "post-tool-apply-patch-intercepted",
] as const;
const TOOL_CWD_CASES_0177 = [
  "pre-tool-bash-workdir",
  "post-tool-bash-workdir",
  "pre-tool-bash",
  "post-tool-bash",
  "post-tool-bash-background",
  "pre-tool-apply-patch-intercepted",
  "post-tool-apply-patch-intercepted",
] as const;
/**
 * Each build CODEX_TOOL_CWD_RANGE rates, with the fixture directory of its
 * captures and the cases there (ADR-0045, 2026-12-14 standing rule).
 */
const TOOL_CWD_BUILDS: Record<string, { dir: string; cases: readonly string[] }> = {
  "0.175.0": { dir: "0.175", cases: TOOL_CWD_CASES },
  "0.177.4": { dir: "0.177", cases: TOOL_CWD_CASES_0177 },
};
const readFixtureReadme = (dir: string) =>
  readFileSync(new URL(`../../../fixtures/codex/${dir}/README.md`, import.meta.url), "utf8");
/** Builds between or beside the rated ones, which the rule rates by no interpolation. */
const UNRATED_NEIGHBOURS = ["0.174.0", "0.175.1", "0.176.0", "0.176.5", "0.177.0", "0.177.3", "0.177.5", "0.178.0"];

describe("tool.cwd (ADR-0045)", () => {
  type Tooled = { event: string; tool: { cwd?: string }; raw: unknown };
  const decodeFor = (input: unknown, targetRange?: string) =>
    codexAdapter().runtime.decode(input, {
      targetId: "codex",
      ...(targetRange !== undefined ? { targetRange } : {}),
    }) as Promise<Tooled>;

  // Each canonical against the shipped decode for a target of its own build,
  // with no flag forced: a canonical can never claim a field that target's
  // decoder does not produce.
  for (const [build, { dir, cases }] of Object.entries(TOOL_CWD_BUILDS)) {
    for (const name of cases) {
      it(`decodes ${name} (${build}) to its canonical event for a ${build} target, tool.cwd included`, async () => {
        const input = loadFixture<{ cwd: string }>("codex", dir, `${name}.input.json`);
        const canonical = loadFixture<Record<string, unknown>>("codex", dir, `${name}.canonical.json`);
        const decoded = await codexAdapter().runtime.decode(input, {
          targetId: "codex",
          harnessVersion: build,
          targetRange: build,
        });
        expect(decoded).toEqual({
          ...canonical,
          harness: { ...(canonical["harness"] as object), version: build },
          raw: input,
        });
        expect((decoded as { tool: { cwd?: string } }).tool.cwd).toBe(input.cwd);
        expect(baseHookEventSchema.parse(decoded)).toBeTruthy();
      });
    }
  }

  it("rates tool.cwd exact on its qualifying builds alone, and backs each rating with a fixture of each build", () => {
    const fieldsAt = (version: string) =>
      codexAdapter().capabilities({ id: "codex", version, delivery: "project", output: "." }).fields ?? {};
    const IDS = ["tool.before.tool.cwd", "tool.after.tool.cwd"] as const;
    const BUILDS = Object.keys(TOOL_CWD_BUILDS);
    for (const range of [CODEX_TOOL_CWD_RANGE, ...BUILDS, BUILDS.join(" || ")])
      for (const id of IDS) expect(fieldsAt(range)[id]?.level, `${id} at ${range}`).toBe("exact");
    // Approvals carry no locality marker, so they never get it.
    expect(fieldsAt(CODEX_TOOL_CWD_RANGE)["permission.request.tool.cwd"]).toBeUndefined();
    // Every other profile, every build between or beside the rated ones, and
    // every range reaching one of them, leaves it absent.
    const records = codexCapabilityProfiles.flatMap((profile) => profile.source.validatedOn.map((r) => r.version));
    const others = [
      ...records.filter((version) => !BUILDS.includes(version)),
      ...UNRATED_NEIGHBOURS,
      CODEX_MODEL_REQUEST_RANGE,
      CODEX_MODEL_REQUEST_NO_TOOL_CWD_RANGE,
      codexHarness.recommendedRange,
      ">=0.175 <0.176",
      ">=0.175.0 <=0.177.4",
      ">=0.177 <0.178",
      "0.176.x",
      // A target naming a prerelease is resolved with prereleases included:
      // neither a later patch's nor a rated build's own is a build the rule names.
      "0.175.1-beta.1",
      "0.175.0-beta.1",
      "0.177.4-alpha.1",
      "0.177.5-alpha.1",
    ];
    for (const version of others)
      for (const id of IDS) expect(fieldsAt(version)[id], `${id} at ${version}`).toBeUndefined();
    // The rationale keeps the exception's provenance: the remote marker is source-read, per build.
    for (const id of IDS) {
      expect(fieldsAt(CODEX_TOOL_CWD_RANGE)[id]?.rationale, id).toMatch(
        /SOURCE-READ at rust-v0\.175\.0 and rust-v0\.177\.4, not captured or live-probed/,
      );
      // And the assumption the owner accepted (ADR-0045, 2026-12-15).
      expect(fieldsAt(CODEX_TOOL_CWD_RANGE)[id]?.rationale, id).toMatch(
        /ASSUMES no codex app-server client registers a dynamic tool whose flattened name is Bash/,
      );
    }
    // On each build, one fixture per mapping and event: Bash and the intercepted patch, before and after.
    for (const [build, { dir, cases }] of Object.entries(TOOL_CWD_BUILDS)) {
      const carried = cases.map((name) => {
        const canonical = loadFixture<{ event: string; tool: { nativeName: string; cwd?: string } }>(
          "codex",
          dir,
          `${name}.canonical.json`,
        );
        return `${canonical.event}.tool.cwd ${canonical.tool.nativeName} ${canonical.tool.cwd !== undefined}`;
      });
      expect([...new Set(carried)].sort(), build).toEqual([
        "tool.after.tool.cwd Bash true",
        "tool.after.tool.cwd apply_patch true",
        "tool.before.tool.cwd Bash true",
        "tool.before.tool.cwd apply_patch true",
      ]);
    }
  });

  it("rates only single builds, each with captured fixtures and a full route re-read (the standing rule)", () => {
    // ADR-0045, 2026-12-14: a build joins the range only after a full route
    // re-read at its tag and a loopback capture matching 0.175.0's, and gets
    // its own captured fixtures; nothing between qualifying builds is rated.
    // The procedure is the record; this holds the range to its traces.
    const sets = new semver.Range(CODEX_TOOL_CWD_RANGE).set;
    const builds = sets.map((comparators) => {
      const [lower, upper] = comparators;
      expect(comparators, `${CODEX_TOOL_CWD_RANGE}: one >= and one <= per build`).toHaveLength(2);
      expect([lower!.operator, upper!.operator]).toEqual([">=", "<="]);
      expect(lower!.semver.version, "a single build, not an interval").toBe(upper!.semver.version);
      return lower!.semver.version;
    });
    expect(builds.sort()).toEqual(Object.keys(TOOL_CWD_BUILDS).sort());
    const profile = codexCapabilityProfiles.find((candidate) => candidate.range === CODEX_TOOL_CWD_RANGE)!;
    for (const build of builds) {
      const { dir } = TOOL_CWD_BUILDS[build]!;
      // The provenance names the build as captured, and the profile records the capture.
      expect(readFixtureReadme(dir), `fixtures/codex/${dir}/README.md`).toMatch(
        new RegExp(`\\*\\*captured\\*\\* ${build.replaceAll(".", "\\.")} `),
      );
      expect(
        profile.source.validatedOn.some(
          (record) =>
            record.version === build && record.method === "captured" && record.artifact === `fixtures/codex/${dir}`,
        ),
        `a captured record of fixtures/codex/${dir} on ${build}`,
      ).toBe(true);
      // The source read of the remote marker at the build's own tag.
      expect(
        profile.source.notes?.some(
          (note) => note.includes(`at rust-v${build}`) && /not captured or live-probed/.test(note),
        ),
        `a source-read note at rust-v${build}`,
      ).toBe(true);
    }
  });

  it("sets tool.cwd only for a target range that rates it, and leaves raw untouched", async () => {
    for (const [build, { dir, cases }] of Object.entries(TOOL_CWD_BUILDS)) {
      for (const name of cases) {
        const input = loadFixture<{ cwd: string }>("codex", dir, `${name}.input.json`);
        const before = JSON.stringify(input);
        for (const range of [CODEX_TOOL_CWD_RANGE, build]) {
          const rated = await decodeFor(input, range);
          expect(rated.tool.cwd, `${build} ${name} for ${range}`).toBe(input.cwd);
          expect(JSON.stringify(rated.raw), name).toBe(before);
        }
        for (const range of [
          undefined,
          codexHarness.recommendedRange,
          CODEX_MODEL_REQUEST_RANGE,
          ...UNRATED_NEIGHBOURS,
          ">=0.175.0 <=0.177.4",
          "0.175.1-beta.1",
          "0.177.4-alpha.1",
        ]) {
          expect((await decodeFor(input, range)).tool.cwd, `${build} ${name} for ${range}`).toBeUndefined();
        }
      }
    }
  });

  it("takes none where the payload does not establish the call's directory", async () => {
    const bash = loadFixture<Record<string, unknown>>("codex", "0.175", "pre-tool-bash.input.json");
    const postBash = loadFixture<Record<string, unknown>>("codex", "0.175", "post-tool-bash-projected.input.json");
    const patch = loadFixture<Record<string, unknown>>("codex", "0.175", "pre-tool-apply-patch-intercepted.input.json");
    const { parent_tool_use_id: _parent, ...direct } = patch;
    const { tool_target_is_remote: _marker, ...unmarkedPatch } = patch;
    const permission = loadFixture<Record<string, unknown>>("codex", "0.148", "permission-request-workdir.input.json");
    const view = loadFixture<Record<string, unknown>>("codex", "0.148", "pre-tool-view-image.input.json");
    const cases: Record<string, unknown> = {
      "a remote Bash call": { ...bash, tool_target_is_remote: true },
      "a remote Bash completion": { ...postBash, tool_target_is_remote: true },
      "a recorded review of a Bash call": { ...bash, review_only: true },
      "a direct apply_patch, marked local": direct,
      "an intercepted patch with no locality marker": unmarkedPatch,
      "an intercepted patch on a remote target": { ...patch, tool_target_is_remote: true },
      "a recorded review of an intercepted patch": { ...patch, review_only: true },
      "an intercepted patch with an empty parent id": { ...patch, parent_tool_use_id: "" },
      "a PermissionRequest": permission,
      "another tool": view,
      "an MCP call": { ...bash, tool_name: "mcp__files__read", tool_input: {} },
      "a Bash call with an empty cwd": { ...bash, cwd: "" },
    };
    for (const [label, input] of Object.entries(cases)) {
      const decoded = await decodeFor(input, CODEX_TOOL_CWD_RANGE);
      expect(decoded.tool.cwd, label).toBeUndefined();
    }
    // The controls, with the same build: an unmarked call, and a patch marked local, get it.
    expect((await decodeFor({ ...bash, review_only: false }, CODEX_TOOL_CWD_RANGE)).tool.cwd).toBe(bash["cwd"]);
    expect((await decodeFor(patch, CODEX_TOOL_CWD_RANGE)).tool.cwd).toBe(patch["cwd"]);
  });

  it("classifies a stated directory onto Bash and apply_patch only, and only where the range rates it", () => {
    const adapter = codexAdapter();
    const stated = { cwd: "C:\\project\\sub" };
    expect(adapter.classifyTool!("Bash", { command: "ls" }, stated, CODEX_TOOL_CWD_RANGE).cwd).toBe(stated.cwd);
    expect(adapter.classifyTool!("apply_patch", { command: "x" }, stated, CODEX_TOOL_CWD_RANGE).cwd).toBe(stated.cwd);
    expect(adapter.classifyTool!("view_image", { path: "a.png" }, stated, CODEX_TOOL_CWD_RANGE).cwd).toBeUndefined();
    expect(adapter.classifyTool!("Bash", { command: "ls" }, stated, codexHarness.recommendedRange).cwd).toBeUndefined();
    expect(adapter.classifyTool!("Bash", { command: "ls" }, stated).cwd).toBeUndefined();
    // An empty directory names nothing, and the decoder never states one.
    expect(adapter.classifyTool!("Bash", { command: "ls" }, { cwd: "" }, CODEX_TOOL_CWD_RANGE).cwd).toBeUndefined();
    // Never from the input, even exec_command's workdir: the hook boundary drops it.
    expect(
      adapter.classifyTool!("exec_command", { cmd: "ls", workdir: "C:\\p" }, undefined, CODEX_TOOL_CWD_RANGE).cwd,
    ).toBeUndefined();
  });

  it("builds a shim that sets tool.cwd only for the range that rates it", () => {
    const entry = (targetRange: string) =>
      codexAdapter().shimEntry!({
        entryImportPath: "./hooks.ts",
        capabilities: {},
        minimumCapabilityLevel: "exact",
        policy: { onHookError: "continue", timeoutMs: 10_000, contextCharLimit: 10_000, notifyCharLimit: 1_000 },
        targetRange,
      });
    expect(entry(CODEX_TOOL_CWD_RANGE)).toContain("toolCwd: true");
    expect(entry("0.177.4")).toContain("toolCwd: true");
    expect(entry(codexHarness.recommendedRange)).not.toContain("toolCwd");
    expect(entry(CODEX_MODEL_REQUEST_RANGE)).not.toContain("toolCwd");
    expect(entry("0.176.0")).not.toContain("toolCwd");
    expect(entry(">=0.175.0 <=0.177.4")).not.toContain("toolCwd");
  });
});

describe("classifyCodexTool", () => {
  it("classifies codex tool paths", () => {
    expect(classifyCodexTool("Bash", {}).kind).toBe("shell");
    expect(classifyCodexTool("exec_command", {}).kind).toBe("shell");
    expect(classifyCodexTool("apply_patch", {}).kind).toBe("file.edit");
    expect(classifyCodexTool("spawn_agent", {}).kind).toBe("agent");
    expect(classifyCodexTool("update_plan", {}).kind).toBe("other");
    expect(classifyCodexTool("web_search", {}).kind).toBe("web.search");
    expect(classifyCodexTool("mcp__filesystem__read_file", {}).mcp).toEqual({
      server: "filesystem",
      tool: "read_file",
    });
  });
});
