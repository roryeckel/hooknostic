// ADR-0049: each rated model field, per adapter, event and native source,
// decoded by the shipped decoder for a target of the rated range (nothing
// forced), against the canonical that backs it; and the same payload decoded
// for a range that does not rate it, which must carry no model.
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { CLAUDE_MODEL_FLOOR, claudeCapabilityProfiles, claudeHarness } from "@hooknostic/adapter-claude";
import {
  CODEX_LEGACY_RANGE,
  CODEX_MODEL_REQUEST_NO_TOOL_CWD_RANGE,
  CODEX_TOOL_CWD_RANGE,
  codexHarness,
} from "@hooknostic/adapter-codex";
import { opencodeHarness, opencodeV2CapabilityProfiles, opencodeV2Harness } from "@hooknostic/adapter-opencode";
import { PI_MODEL_RANGE, piCapabilityProfiles, piHarness } from "@hooknostic/adapter-pi";
import type { HarnessAdapter } from "@hooknostic/core";
import { resolveTargetAdapter } from "@hooknostic/core";
import { isModelField } from "@hooknostic/sdk";

import { defaultAdapterRegistry } from "../src/registry.js";

const FIXTURES = resolve(import.meta.dirname, "../../../fixtures");

function adapterFor(id: string, range: string): HarnessAdapter {
  const registered = defaultAdapterRegistry()[id]!;
  return resolveTargetAdapter(registered, { id, version: range, delivery: "project", output: "." }).adapter!;
}

const json = (path: string) => JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;

async function decode(id: string, range: string, input: unknown, hint?: string) {
  return (await adapterFor(id, range).runtime.decode(input, { targetId: id, targetRange: range }, hint)) as {
    event: string;
    harness: { nativeEvent: string };
    model?: { id: string; provider?: string };
    raw: unknown;
  };
}

const profileFrom = (profiles: readonly { range: string }[], floor: string) =>
  profiles.find((profile) => profile.range.startsWith(`>=${floor} `))!.range;
const CLAUDE_MODEL_RANGE = profileFrom(claudeCapabilityProfiles, CLAUDE_MODEL_FLOOR);
const CLAUDE_BEFORE_MODEL = claudeCapabilityProfiles.find((profile) => profile.range !== CLAUDE_MODEL_RANGE)!.range;
const V2_EARLY = profileFrom(opencodeV2CapabilityProfiles, opencodeV2Harness.referenceVersion);
const V2_MIDDLE = opencodeV2CapabilityProfiles[1]!.range;
const V2_LATE = opencodeV2CapabilityProfiles[2]!.range;
const PI_BEFORE_MODEL = piCapabilityProfiles.find(
  (profile) => profile.range.startsWith(">=1 ") && profile.range !== PI_MODEL_RANGE,
)!.range;

interface Fill {
  adapter: string;
  /** The canonical's directory; its input is there, or in `inputDir`. */
  dir: string;
  inputDir?: string;
  stem: string;
  range: string;
  event: string;
  nativeEvent: string;
  model: { id: string; provider?: string };
  /** Ranges of the same adapter that do not rate this event's model. */
  unrated: readonly string[];
}

const codexTools = (dir: string, range: string, stems: readonly [string, string, string][]): Fill[] =>
  stems.map(([stem, event, nativeEvent]) => ({
    adapter: "codex",
    dir,
    stem,
    range,
    event,
    nativeEvent,
    model: { id: "hooknostic-playback" },
    unrated: [],
  }));

const FILLS: readonly Fill[] = [
  // Claude Code, from 2.1.347: PreToolUse, PostToolUse, Stop.
  ...(
    [
      ["pre-tool-bash-model", "tool.before", "PreToolUse"],
      ["post-tool-bash-model", "tool.after", "PostToolUse"],
      ["stop-model", "turn.stop", "Stop"],
    ] as const
  ).map(([stem, event, nativeEvent]) => ({
    adapter: "claude",
    dir: "claude/2.1/model",
    inputDir: "claude/2.1",
    stem,
    range: CLAUDE_MODEL_RANGE,
    event,
    nativeEvent,
    model: { id: "hooknostic-drift" },
    unrated: [CLAUDE_BEFORE_MODEL, claudeHarness.recommendedRange],
  })),
  // Codex >=0.140 <0.171, retained 0.148.0.
  ...(() => {
    // Where the other profiles leave each event unrated; a range spanning them, like the recommended one, too.
    const keyListsOnly = [codexHarness.recommendedRange, CODEX_MODEL_REQUEST_NO_TOOL_CWD_RANGE];
    const notRetainedFrom0171 = [...keyListsOnly, CODEX_TOOL_CWD_RANGE];
    return (
      [
        ["session-start", "session.start", "SessionStart", "gpt-5.3-codex-spark", keyListsOnly],
        ["prompt-submit", "prompt.before", "UserPromptSubmit", "gpt-5.3-codex-spark", keyListsOnly],
        ["pre-tool-bash", "tool.before", "PreToolUse", "gpt-5.3-codex-spark", []],
        ["post-tool-bash", "tool.after", "PostToolUse", "gpt-5.3-codex-spark", []],
        [
          "permission-request",
          "permission.request",
          "PermissionRequest",
          "hooknostic-playback",
          [codexHarness.recommendedRange, CODEX_TOOL_CWD_RANGE],
        ],
        ["pre-compact-auto", "context.compact.before", "PreCompact", "hooknostic-playback", notRetainedFrom0171],
        ["post-compact-auto", "context.compact.after", "PostCompact", "hooknostic-playback", notRetainedFrom0171],
        ["stop", "turn.stop", "Stop", "gpt-5.3-codex-spark", keyListsOnly],
      ] as const
    ).map(([stem, event, nativeEvent, id, unrated]) => ({
      adapter: "codex",
      dir: "codex/0.148/model-0.148",
      inputDir: "codex/0.148",
      stem,
      range: CODEX_LEGACY_RANGE,
      event,
      nativeEvent,
      model: { id },
      unrated,
    }));
  })(),
  // Codex 0.174.0's profile: tool events and approvals only.
  ...codexTools("codex/0.148/model-0.174", CODEX_MODEL_REQUEST_NO_TOOL_CWD_RANGE, [
    ["pre-tool-workdir", "tool.before", "PreToolUse"],
    ["post-tool-workdir", "tool.after", "PostToolUse"],
  ]).map((fill) => ({ ...fill, inputDir: "codex/0.148" })),
  {
    adapter: "codex",
    dir: "codex/0.148/model-0.174",
    inputDir: "codex/0.148",
    stem: "permission-request-workdir",
    range: CODEX_MODEL_REQUEST_NO_TOOL_CWD_RANGE,
    event: "permission.request",
    nativeEvent: "PermissionRequest",
    model: { id: "hooknostic-playback" },
    // 0.175.0 sent the key on its approval, but no payload was retained.
    unrated: [CODEX_TOOL_CWD_RANGE, codexHarness.recommendedRange],
  },
  // Codex's tool.cwd profile (0.175.0 || 0.177.4).
  ...codexTools("codex/0.175", CODEX_TOOL_CWD_RANGE, [
    ["pre-tool-bash", "tool.before", "PreToolUse"],
    ["post-tool-apply-patch-intercepted", "tool.after", "PostToolUse"],
  ]),
  ...codexTools("codex/0.177", CODEX_TOOL_CWD_RANGE, [
    ["pre-tool-bash", "tool.before", "PreToolUse"],
    ["post-tool-bash", "tool.after", "PostToolUse"],
  ]),
  ...(
    [
      ["session-start", "session.start", "SessionStart", undefined],
      ["prompt-submit", "prompt.before", "UserPromptSubmit", undefined],
      ["stop", "turn.stop", "Stop", undefined],
      ["pre-model-request-sampling", "model.request.before", "PreModelRequest", "codex/0.171"],
    ] as const
  ).map(([stem, event, nativeEvent, inputDir]) => ({
    adapter: "codex",
    dir: "codex/0.175/model",
    ...(inputDir === undefined ? {} : { inputDir }),
    stem,
    range: CODEX_TOOL_CWD_RANGE,
    event,
    nativeEvent,
    model: { id: "hooknostic-playback" },
    // Key lists only on the other model-request builds.
    unrated: [CODEX_MODEL_REQUEST_NO_TOOL_CWD_RANGE, codexHarness.recommendedRange],
  })),
  // OpenCode 1.x: chat.message's input.model (1.18.33 and 1.18.32).
  ...["chat-message", "chat-message-without-message-id"].map((stem) => ({
    adapter: "opencode",
    dir: "opencode/1.18",
    stem,
    range: opencodeHarness.recommendedRange,
    event: "prompt.before",
    nativeEvent: "chat.message",
    model: { id: "hooknostic-playback", provider: "drift" },
    unrated: [],
  })),
  // OpenCode 2.x >=2.0.17 <2.0.29: every request callback, compaction, and the compaction end.
  ...(
    [
      ["context", "model.request.before", "context"],
      ["title", "model.request.before", "title"],
      ["generate", "model.request.before", "generate"],
      ["context-max-tokens", "model.request.before", "context"],
      ["compaction", "context.compact.before", "compaction"],
      ["compaction-ended", "context.compact.after", "event"],
    ] as const
  ).map(([stem, event, nativeEvent]) => ({
    adapter: "opencode",
    dir: "opencode/2.0/model-2.0.17",
    inputDir: "opencode/2.0",
    stem,
    range: V2_EARLY,
    event,
    nativeEvent,
    model: { id: "hooknostic-playback", provider: "playback" },
    // 2.2+ fills model.request.before from context only, and nothing else.
    unrated: nativeEvent === "context" ? [V2_MIDDLE] : [V2_MIDDLE, V2_LATE],
  })),
  // OpenCode 2.x >=2.2.0 <3: context only.
  ...["context-watch-linux", "context-watch-linux-246"].map((stem) => ({
    adapter: "opencode",
    dir: "opencode/2.0/model-2.2",
    inputDir: "opencode/2.0",
    stem,
    range: V2_LATE,
    event: "model.request.before",
    nativeEvent: "context",
    model: { id: "hooknostic-playback", provider: "playback" },
    unrated: [V2_MIDDLE, opencodeV2Harness.recommendedRange],
  })),
  // pi from 1.10.0: before_agent_start's systemPromptOptions.model.
  ...["before-agent-start-1.10", "before-agent-start-isolated-1.10"].map((stem) => ({
    adapter: "pi",
    dir: "pi/1.3/model",
    inputDir: "pi/1.3",
    stem,
    range: PI_MODEL_RANGE,
    event: "prompt.before",
    nativeEvent: "before_agent_start",
    model: { id: "hooknostic-playback", provider: "hooknostic-playback" },
    unrated: [PI_BEFORE_MODEL, piHarness.recommendedRange],
  })),
];

describe("model fill (ADR-0049)", () => {
  for (const fill of FILLS) {
    const label = `${fill.adapter} ${fill.event} from ${fill.nativeEvent} (${fill.dir}/${fill.stem}) for ${fill.range}`;
    it(label, async () => {
      const inputPath = join(FIXTURES, fill.inputDir ?? fill.dir, `${fill.stem}.input.json`);
      const input = json(existsSync(inputPath) ? inputPath : join(FIXTURES, fill.dir, `${fill.stem}.input.json`));
      const before = JSON.stringify(input);
      const canonical = json(join(FIXTURES, fill.dir, `${fill.stem}.canonical.json`));
      const decoded = await decode(fill.adapter, fill.range, input);
      expect(decoded.event).toBe(fill.event);
      expect(decoded.harness.nativeEvent).toBe(fill.nativeEvent);
      expect(decoded.model).toEqual(fill.model);
      expect(canonical["model"]).toEqual(fill.model);
      // raw stays what the harness sent.
      expect(JSON.stringify(decoded.raw)).toBe(before);
      for (const range of fill.unrated) {
        expect((await decode(fill.adapter, range, input)).model, `${fill.stem} for ${range}`).toBeUndefined();
      }
    });
  }

  it("copies the harness's strings verbatim, never trims or joins them, and keeps display names out", async () => {
    // Codex: an id with spaces and a slash stays as sent.
    const codex = json(join(FIXTURES, "codex/0.148/stop.input.json"));
    expect((await decode("codex", CODEX_LEGACY_RANGE, { ...codex, model: "  Vendor/Model ID  " })).model).toEqual({
      id: "  Vendor/Model ID  ",
    });
    // A non-string model is no model.
    expect((await decode("codex", CODEX_LEGACY_RANGE, { ...codex, model: { id: "x" } })).model).toBeUndefined();
    // OpenCode 1.x keeps the provider apart from the id, unjoined.
    const chat = json(join(FIXTURES, "opencode/1.18/chat-message.input.json"));
    expect((await decode("opencode", opencodeHarness.recommendedRange, chat)).model).toEqual({
      id: "hooknostic-playback",
      provider: "drift",
    });
    // A provider without an id sets nothing (decision 2).
    const noId = { ...chat, input: { ...(chat["input"] as object), model: { providerID: "drift" } } };
    expect((await decode("opencode", opencodeHarness.recommendedRange, noId)).model).toBeUndefined();
    // pi: name is a display name and stays in raw.
    const pi = json(join(FIXTURES, "pi/1.3/before-agent-start-1.10.input.json"));
    const event = pi["event"] as { systemPromptOptions: { model: Record<string, string> } };
    const renamed = {
      ...pi,
      event: {
        ...event,
        systemPromptOptions: { ...event.systemPromptOptions, model: { id: "a", name: "A Model", provider: "p" } },
      },
    };
    const decoded = await decode("pi", PI_MODEL_RANGE, renamed);
    expect(decoded.model).toEqual({ id: "a", provider: "p" });
    expect(Object.keys(decoded.model!)).not.toContain("name");
    // OpenCode 2.x: variant stays in raw.
    const generate = json(join(FIXTURES, "opencode/2.0/generate.input.json"));
    expect(JSON.stringify(generate)).toContain('"variant"');
    expect(Object.keys((await decode("opencode", V2_EARLY, generate)).model!)).toEqual(["id", "provider"]);
  });

  it("fills nothing from a payload no source names: OpenCode 1.x's system transform, and without a range", async () => {
    const transform = json(join(FIXTURES, "opencode/1.18/system-transform.input.json"));
    expect(JSON.stringify(transform)).toContain('"model"');
    expect((await decode("opencode", opencodeHarness.recommendedRange, transform)).model).toBeUndefined();
    const stop = json(join(FIXTURES, "codex/0.148/stop.input.json"));
    const unranged = await adapterFor("codex", CODEX_LEGACY_RANGE).runtime.decode(stop, { targetId: "codex" });
    expect((unranged as { model?: unknown }).model).toBeUndefined();
  });

  it("rates no model field on Copilot, whose payloads carry none", () => {
    const copilot = defaultAdapterRegistry()["copilot"]!;
    for (const range of copilot.supportedHarnessVersions()) {
      const fields =
        copilot.capabilities({ id: "copilot", version: range, delivery: "project", output: "." }).fields ?? {};
      expect(Object.keys(fields).filter(isModelField), range).toEqual([]);
    }
  });
});
