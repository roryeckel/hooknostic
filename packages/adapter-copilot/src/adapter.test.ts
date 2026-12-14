import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { rangeCoversVersion } from "@hooknostic/core";
import type { HookResult } from "@hooknostic/sdk";
import {
  batchFile,
  batchWord,
  describeAdapterContract,
  loadFixtureFrom,
  shellWord,
  stubCommandLookupIn,
} from "@hooknostic/testkit";

import { copilotHarness } from "./harness.js";
import {
  COPILOT_LEGACY_RANGE,
  COPILOT_PROMPT_CONTEXT_RANGE,
  COPILOT_TOOL_CALL_ID_RANGE,
  copilotAdapter,
  copilotCapabilityProfiles,
} from "./index.js";
import { COPILOT_LEGACY_TOOL_CALL_ID_RANGE, COPILOT_NO_TOOL_CALL_ID_RANGE, COPILOT_RANGE } from "./profile.js";

describeAdapterContract(copilotAdapter(), {
  fixturesDir: resolve(import.meta.dirname, "../../../fixtures/copilot/1.0"),
  version: copilotHarness.recommendedRange,
});

describe("Copilot tool call ids", () => {
  const FIELDS = ["tool.before.correlation.toolCallId", "tool.after.correlation.toolCallId"] as const;
  const fieldsAt = (version: string) =>
    copilotAdapter().capabilities({ id: "copilot", version, delivery: "package", output: "dist" }).fields ?? {};

  // Rated exact on every build that carries the id, and on no range that
  // reaches a build without it: the recommended range resolves least capable.
  it("rates the tool call id exact only where every build of the range carries it", () => {
    const records = copilotCapabilityProfiles.flatMap((profile) =>
      profile.source.validatedOn.map((record) => record.version),
    );
    const carrying = records.filter((version) => rangeCoversVersion(COPILOT_TOOL_CALL_ID_RANGE, version));
    const without = records.filter((version) => !rangeCoversVersion(COPILOT_TOOL_CALL_ID_RANGE, version));
    expect(carrying.length, "a recorded build that carries the id").toBeGreaterThan(0);
    expect(without, "the reference build is one without it").toContain(copilotHarness.referenceVersion);
    for (const version of [...carrying, COPILOT_TOOL_CALL_ID_RANGE]) {
      for (const id of FIELDS) expect(fieldsAt(version)[id]?.level, `${id} at ${version}`).toBe("exact");
    }
    for (const version of [...without, copilotHarness.recommendedRange]) {
      for (const id of FIELDS) expect(fieldsAt(version)[id], `${id} at ${version}`).toBeUndefined();
    }
    // No permissionRequest payload carried an id.
    expect(fieldsAt(COPILOT_TOOL_CALL_ID_RANGE)["permission.request.correlation.toolCallId"]).toBeUndefined();
    for (const id of FIELDS) {
      expect(fieldsAt(COPILOT_TOOL_CALL_ID_RANGE)[id]?.rationale, id).toMatch(/model's[\s\S]*provider/);
    }
  });

  it("builds a shim that reads the id only for a range every build of which carries it", () => {
    const entry = (targetRange: string) =>
      copilotAdapter().shimEntry!({
        entryImportPath: "./hooks.ts",
        capabilities: {},
        minimumCapabilityLevel: "exact",
        policy: { onHookError: "continue", timeoutMs: 10_000, contextCharLimit: 10_000, notifyCharLimit: 1_000 },
        targetRange,
      });
    expect(entry(COPILOT_TOOL_CALL_ID_RANGE)).toContain("toolCallIds: true");
    expect(entry(copilotHarness.recommendedRange)).not.toContain("toolCallIds");
    expect(entry(copilotHarness.referenceVersion)).not.toContain("toolCallIds");
  });
});

describe("Copilot stop prevention", () => {
  // Copilot fires agentStop for a finished subagent too, and ignores a block
  // there (the stop-prevent playback drive), so turn.stop.prevent cannot be
  // exact: a hook is told to check correlation.agentId, which the decoder sets
  // for exactly that case.
  // Each profile's rating and the records it cites, stated directly. The
  // 1.0.106 to 1.0.110 line cites the stop probe on both builds, and the
  // 1.0.111 line on its floor and newest validated build, 1.0.111 and 1.0.123;
  // each verified the eight-block guard (.capture/copilot/README.md, "Stop
  // prevention").
  it("rates turn.stop.prevent approximate, naming the subagent agentStop a block cannot hold", async () => {
    // `guard`: the top-level guard count, stated only where that profile's own
    // evidence observed it (the 1.0.101 effect probe; the stop probe on 1.0.106
    // and 1.0.110, and on 1.0.111 and 1.0.123), and only for those builds.
    const expected: Record<string, { level: string; records: string[]; guard: RegExp }> = {
      [COPILOT_NO_TOOL_CALL_ID_RANGE]: {
        level: "approximate",
        records: ["copilot-effect-channels-1.0.101"],
        guard: /^(?![\s\S]*1\.0\.1(?:06|10) )[\s\S]*On 1\.0\.101 the harness stopped after eight consecutive blocks/,
      },
      [COPILOT_LEGACY_TOOL_CALL_ID_RANGE]: {
        level: "approximate",
        records: ["copilot-stop-prevent-1.0.106", "copilot-stop-prevent-1.0.110"],
        guard:
          /^(?![\s\S]*On 1\.0\.101 the harness)[\s\S]*On 1\.0\.106 and 1\.0\.110 a run of top-level blocks drew nine blocks and eight continuations/,
      },
      // The builds this profile's guard sentence names are not spelled here
      // (ADR-0008): they are the versions of the records it cites, resolved
      // below. The count is an expectation of its own.
      [COPILOT_RANGE]: {
        level: "approximate",
        records: ["copilot-stop-prevent-1.0.111", "copilot-stop-prevent-1.0.123"],
        guard:
          /^(?![\s\S]*the harness stopped after eight)[\s\S]*a run of top-level blocks drew nine blocks and eight continuations/,
      },
    };
    // The current profile's guard sentence names exactly the builds of the
    // records it cites, each resolved in that profile's own validatedOn.
    const current = copilotCapabilityProfiles.find((profile) => profile.range === COPILOT_RANGE)!;
    const citedVersions = expected[COPILOT_RANGE]!.records.map((id) => {
      const record = current.source.validatedOn.find((item) => item.id === id);
      expect(record, id).toBeDefined();
      return record!.version;
    });
    expect(current.matrix["turn.stop.prevent"]?.rationale).toContain(
      `On ${citedVersions.join(" and ")} a run of top-level blocks drew nine blocks and eight continuations`,
    );
    // ...and no other profile's builds.
    for (const other of copilotCapabilityProfiles.filter((profile) => profile.range !== COPILOT_RANGE)) {
      for (const record of other.source.validatedOn) {
        if (!citedVersions.includes(record.version)) {
          expect(current.matrix["turn.stop.prevent"]?.rationale, record.version).not.toContain(`On ${record.version} `);
        }
      }
    }
    expect(copilotCapabilityProfiles.map((profile) => profile.range).sort()).toEqual(Object.keys(expected).sort());
    for (const profile of copilotCapabilityProfiles) {
      const cell = profile.matrix["turn.stop.prevent"];
      const want = expected[profile.range]!;
      expect(cell?.level, profile.range).toBe(want.level);
      expect(
        (cell?.evidence ?? []).map((item) => ("record" in item ? item.record : `scenario:${item.scenario}`)),
        profile.range,
      ).toEqual(want.records);
      expect(cell?.rationale, profile.range).toMatch(
        want.level === "approximate" ? /subagent finishes[\s\S]*correlation\.agentId[\s\S]*ignored/ : /^Not observed/,
      );
      expect(cell?.rationale, profile.range).toMatch(want.guard);
    }
    const input = loadFixtureFrom(
      resolve(import.meta.dirname, "../../../fixtures/copilot/1.0/turn-stop-subagent.input.json"),
    ) as { agentId: string };
    const event = await copilotAdapter().runtime.decode(input, { targetId: "copilot" }, "agentStop");
    expect(event.event).toBe("turn.stop");
    expect(event.correlation.agentId).toBe(input.agentId);
  });
});

describe("Copilot public runtime", () => {
  it("decodes a camelCase payload when the caller supplies the native event hint", async () => {
    const input = loadFixtureFrom(
      resolve(import.meta.dirname, "../../../fixtures/copilot/1.0/session-start.input.json"),
    );
    const event = await copilotAdapter().runtime.decode(input, { targetId: "copilot" }, "sessionStart");
    expect(event.event).toBe("session.start");
    expect(event.harness.nativeEvent).toBe("sessionStart");
  });

  // The shim, `hooknostic dispatch` and the capability rating must agree on
  // which prompt.before context channel a target range gets: native
  // additionalContext only where every admitted build delivers it (1.0.111+),
  // the modifiedPrompt emulation for any range reaching back before that.
  it("lowers prompt.before context to the channel its target range's profile rates", async () => {
    const adapter = copilotAdapter();
    const context: HookResult = {
      schemaVersion: 1,
      event: "prompt.before",
      effects: [{ hookId: "context", effect: { kind: "addContext", context: "ctx" } }],
      errors: [],
    };
    // Capability resolution admits an explicit prerelease of a build the
    // current profile holds, so the encoding must follow it there too.
    const current = copilotCapabilityProfiles.find((profile) => profile.range === COPILOT_PROMPT_CONTEXT_RANGE)!;
    const prerelease = current.source.validatedOn
      .map((record) => `${record.version}-beta.1`)
      .find((version) => rangeCoversVersion(COPILOT_PROMPT_CONTEXT_RANGE, version));
    expect(prerelease, "a current-profile build to take a prerelease of").toBeDefined();
    for (const [range, channel, level] of [
      [COPILOT_PROMPT_CONTEXT_RANGE, "additionalContext", "exact"],
      [prerelease!, "additionalContext", "exact"],
      [COPILOT_LEGACY_RANGE, "modifiedPrompt", "emulated"],
      [copilotHarness.recommendedRange, "modifiedPrompt", "emulated"],
    ] as const) {
      const resolved = adapter.capabilities({ id: "copilot", version: range, delivery: "package", output: "dist" });
      expect(resolved.matrix?.["prompt.before.context.add"]?.level, range).toBe(level);
      // The levels a build hands the shim entry for this target.
      const entry = adapter.shimEntry!({
        entryImportPath: "./hooks.ts",
        capabilities: Object.fromEntries(Object.entries(resolved.matrix ?? {}).map(([id, cell]) => [id, cell.level])),
        minimumCapabilityLevel: "exact",
        policy: { onHookError: "continue", timeoutMs: 10_000, contextCharLimit: 10_000, notifyCharLimit: 1_000 },
        targetRange: range,
      });
      expect(entry, range).toContain(`promptContext: "${channel}"`);
      const native = await adapter.runtime.apply(
        context,
        { prompt: "deploy" },
        { targetId: "copilot", targetRange: range },
      );
      expect(native.body, range).toEqual(
        channel === "additionalContext" ? { additionalContext: "ctx" } : { modifiedPrompt: "deploy\n\nctx" },
      );
    }
    // Without a range (a caller that has none), the emulation every build honours.
    expect((await adapter.runtime.apply(context, { prompt: "deploy" }, { targetId: "copilot" })).body).toEqual({
      modifiedPrompt: "deploy\n\nctx",
    });
  });
});

describe("Copilot detection", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("reports the installed build without letting --version auto-update it", async () => {
    // Stands in for 1.0.101, whose bare --version downloaded and reported 1.0.102.
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-copilot-detect-"));
    try {
      const script = join(dir, "fake-copilot.mjs");
      await writeFile(
        script,
        'console.log(process.argv.includes("--no-auto-update") ? "GitHub Copilot CLI 1.0.101." : "GitHub Copilot CLI 1.0.102.");\n',
      );
      if (process.platform === "win32") {
        await writeFile(join(dir, "copilot.cmd"), batchFile(`@${batchWord(process.execPath)} ${batchWord(script)} %*`));
      } else {
        await writeFile(
          join(dir, "copilot"),
          `#!/bin/sh\nexec ${shellWord(process.execPath)} ${shellWord(script)} "$@"\n`,
          {
            mode: 0o755,
          },
        );
      }
      // Its stand-in alone: prepended to the host's PATH, a lookup that skips
      // it (a PATHEXT without .CMD, a copilot in the working directory) runs
      // the installed Copilot instead.
      stubCommandLookupIn(dir);
      const detection = await copilotAdapter().detect!();
      expect(detection).toMatchObject({ installed: true, version: "1.0.101" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
