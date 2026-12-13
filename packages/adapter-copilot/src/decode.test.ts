import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { type CapabilityProfile, rangeCoversVersion } from "@hooknostic/core";
import { loadFixture, loadFixtureFrom } from "@hooknostic/testkit";

import { CopilotDecodeError, decodeCopilot } from "./decode.js";
import { copilotHarness } from "./harness.js";
import { copilotAdapter } from "./index.js";
import { COPILOT_TOOL_CALL_ID_RANGE, copilotCapabilityProfiles } from "./profile.js";

const FIXTURES = resolve(import.meta.dirname, "../../../fixtures/copilot/1.0");
const INVOCATION = { targetId: "copilot", harnessVersion: copilotHarness.referenceVersion };

/** A fixture's enrichment: the hint, and its build when not the reference build's. */
function enrichmentFor(stem: string): { nativeEvent?: string; harnessVersion?: string } {
  const path = resolve(FIXTURES, `${stem}.enrichment.json`);
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as object) : {};
}

function hintFor(stem: string): string | undefined {
  return enrichmentFor(stem).nativeEvent;
}

/** The invocation a fixture was captured under: its stated build, else the reference. */
function invocationFor(stem: string) {
  return { ...INVOCATION, harnessVersion: enrichmentFor(stem).harnessVersion ?? copilotHarness.referenceVersion };
}

describe("decodeCopilot", () => {
  it("decodes every captured input to its canonical fixture", () => {
    const stems = readdirSync(FIXTURES)
      .filter((name) => name.endsWith(".input.json"))
      .map((name) => name.slice(0, -".input.json".length));
    expect(stems.length).toBeGreaterThan(0);
    const declined = JSON.parse(readFileSync(resolve(FIXTURES, "declined.json"), "utf8")) as Record<
      string,
      { error: string }
    >;
    for (const stem of stems) {
      if (Object.hasOwn(declined, stem)) continue;
      const input = loadFixtureFrom(resolve(FIXTURES, `${stem}.input.json`));
      const canonical = loadFixture<Record<string, unknown>>("copilot", "1.0", `${stem}.canonical.json`);
      expect(decodeCopilot(input, invocationFor(stem), hintFor(stem)), stem).toEqual({ ...canonical, raw: input });
    }
  });

  it("decodes a fixture as a build that captured evidence covers", () => {
    // A stated build must be one the adapter's profiles record a capture
    // from, so the version a canonical carries is evidence, not a guess.
    const captured = new Set(
      copilotCapabilityProfiles.flatMap((profile) =>
        profile.source.validatedOn.filter((record) => record.method === "captured").map((record) => record.version),
      ),
    );
    const stated = readdirSync(FIXTURES)
      .filter((name) => name.endsWith(".enrichment.json"))
      .map((name) => [name, enrichmentFor(name.slice(0, -".enrichment.json".length)).harnessVersion] as const)
      .filter(([, version]) => version !== undefined);
    expect(stated.length).toBeGreaterThan(0);
    for (const [name, version] of stated) expect(captured, name).toContain(version);
  });

  it("declines the captured events outside the portable vocabulary", () => {
    const declined = JSON.parse(readFileSync(resolve(FIXTURES, "declined.json"), "utf8")) as Record<
      string,
      { error: string }
    >;
    for (const [stem, entry] of Object.entries(declined)) {
      const input = loadFixtureFrom(resolve(FIXTURES, `${stem}.input.json`));
      expect(() => decodeCopilot(input, INVOCATION, hintFor(stem)), stem).toThrow(entry.error);
    }
  });

  it("requires a hint for a camelCase payload, which names no event", () => {
    const input = loadFixtureFrom(resolve(FIXTURES, "tool-before.input.json"));
    expect(() => decodeCopilot(input, INVOCATION)).toThrow(CopilotDecodeError);
    expect(() => decodeCopilot(input, INVOCATION)).toThrow(/no event hint/);
  });

  it("prefers a payload's stated PascalCase event name over the hint", () => {
    const input = loadFixtureFrom(resolve(FIXTURES, "session-start-pascal.input.json"));
    expect(decodeCopilot(input, INVOCATION, "preToolUse").harness.nativeEvent).toBe("SessionStart");
  });

  it("reads permissionRequest's toolInput, the one camelCase event with that key", () => {
    const input = loadFixtureFrom(resolve(FIXTURES, "permission-request.input.json"));
    const event = decodeCopilot(input, INVOCATION, "permissionRequest");
    expect(event.event).toBe("permission.request");
    if (event.event !== "permission.request") throw new Error("expected permission.request");
    expect(event.tool).toMatchObject({
      kind: "shell",
      nativeName: "powershell",
      input: { command: "echo camel-lifecycle" },
      shell: { command: "echo camel-lifecycle", commandKey: "command", dialect: "powershell" },
    });
  });

  it("reads the hybrid PascalCase SubagentStart payload, whose base fields stay camelCase", () => {
    const input = loadFixtureFrom(resolve(FIXTURES, "agent-start-pascal.input.json"));
    const event = decodeCopilot(input, INVOCATION, "SubagentStart");
    expect(event).toMatchObject({
      event: "agent.start",
      harness: { nativeEvent: "SubagentStart" },
      correlation: {
        agentId: "0273b257-e1cb-421a-8178-05be5c183cf8",
        parentAgentId: "eeae167f-52db-4447-8743-1eea15ded1e7",
      },
      agent: { id: "0273b257-e1cb-421a-8178-05be5c183cf8", type: "explore" },
    });
  });

  it("does not invent a turn or tool-call id no Copilot payload carries", () => {
    for (const stem of ["tool-before", "tool-after", "permission-request", "turn-stop"]) {
      const input = loadFixtureFrom(resolve(FIXTURES, `${stem}.input.json`));
      const event = decodeCopilot(input, INVOCATION, hintFor(stem));
      expect(event.correlation, stem).not.toHaveProperty("turnId");
      expect(event.correlation, stem).not.toHaveProperty("toolCallId");
    }
  });

  // From the first build of COPILOT_TOOL_CALL_ID_RANGE, preToolUse and
  // postToolUse carry the model's tool call id, toolCallId or, in the
  // PascalCase format, tool_use_id; earlier builds do not, and
  // permissionRequest never did (.capture/copilot, "Tool call ids"). The
  // decoder reads it where the target's range rates it, as the shim does, so a
  // target reaching back before that build never sees it. Ranges and builds
  // come from the profiles and their validation records, and each fixture's
  // build from its enrichment.
  it("reads the model's tool call id on tool events where the target's builds all carry it", async () => {
    const adapter = copilotAdapter();
    const decode = (stem: string, targetRange?: string) => {
      const input = loadFixtureFrom(resolve(FIXTURES, `${stem}.input.json`));
      const before = JSON.stringify(input);
      return adapter.runtime
        .decode(input, { targetId: "copilot", ...(targetRange !== undefined ? { targetRange } : {}) }, hintFor(stem))
        .then((event) => {
          // Additive: the raw payload is untouched.
          expect(JSON.stringify(event.raw), stem).toBe(before);
          return event;
        });
    };

    const rated = ["tool.before.correlation.toolCallId", "tool.after.correlation.toolCallId"] as const;
    const ratesId = (profile: CapabilityProfile) => rated.every((id) => profile.fields?.[id]?.level === "exact");
    const withId = copilotCapabilityProfiles.filter(ratesId);
    const withoutId = copilotCapabilityProfiles.filter((profile) => !ratesId(profile));
    expect(withId.length, "a profile rates the id").toBeGreaterThan(0);
    expect(withoutId.length, "a profile leaves it unrated").toBeGreaterThan(0);
    const recorded = (profiles: CapabilityProfile[]) =>
      profiles.flatMap((profile) => profile.source.validatedOn.map((record) => record.version));
    // The exported range spans exactly the recorded builds of the rating profiles.
    for (const version of recorded(withId)) expect(rangeCoversVersion(COPILOT_TOOL_CALL_ID_RANGE, version)).toBe(true);
    for (const version of recorded(withoutId)) {
      expect(rangeCoversVersion(COPILOT_TOOL_CALL_ID_RANGE, version), version).toBe(false);
    }
    const carrying = new Set([
      COPILOT_TOOL_CALL_ID_RANGE,
      ...withId.map((profile) => profile.range),
      ...recorded(withId),
    ]);
    const lacking = new Set<string | undefined>([
      ...withoutId.map((profile) => profile.range),
      ...recorded(withoutId),
      copilotHarness.referenceVersion,
      copilotHarness.recommendedRange,
      undefined,
    ]);

    // Every captured tool event and permission request, at the build it came from.
    const toolEvents = new Set(["preToolUse", "postToolUse", "PreToolUse", "PostToolUse"]);
    const captured = readdirSync(FIXTURES)
      .filter((name) => name.endsWith(".input.json"))
      .map((name) => {
        const stem = name.slice(0, -".input.json".length);
        const input = loadFixtureFrom(resolve(FIXTURES, name)) as Record<string, unknown>;
        const nativeEvent = hintFor(stem) ?? (input["hook_event_name"] as string | undefined);
        const id = (input["toolCallId"] ?? input["tool_use_id"]) as string | undefined;
        return { stem, nativeEvent, id, build: invocationFor(stem).harnessVersion };
      })
      .filter(
        ({ nativeEvent }) => nativeEvent !== undefined && /^(pre|post)tooluse$|^permissionrequest$/i.test(nativeEvent),
      );
    const profileFor = (build: string) =>
      copilotCapabilityProfiles.find((profile) => rangeCoversVersion(profile.range, build));
    for (const { stem, nativeEvent, id, build } of captured) {
      // The captures bear the profiles out: a tool event carries an id exactly
      // when its build's profile rates it, and a permission request never does.
      const expected = toolEvents.has(nativeEvent!) && ratesId(profileFor(build)!);
      expect(id !== undefined, `${stem} (${nativeEvent}, ${build})`).toBe(expected);
      if (id === undefined) {
        expect((await decode(stem, COPILOT_TOOL_CALL_ID_RANGE)).correlation, stem).not.toHaveProperty("toolCallId");
        continue;
      }
      for (const range of carrying) {
        expect((await decode(stem, range)).correlation.toolCallId, `${stem} for ${range}`).toBe(id);
      }
      for (const range of lacking) {
        expect((await decode(stem, range)).correlation, `${stem} for ${range ?? "no range"}`).not.toHaveProperty(
          "toolCallId",
        );
      }
    }
    // Both spellings of both events are among the captures that carry one.
    expect(new Set(captured.filter(({ id }) => id !== undefined).map(({ nativeEvent }) => nativeEvent))).toEqual(
      toolEvents,
    );
  });

  it("fails on a payload that is not an object or has no cwd", () => {
    expect(() => decodeCopilot("nope", INVOCATION, "sessionStart")).toThrow(CopilotDecodeError);
    expect(() => decodeCopilot({ sessionId: "s" }, INVOCATION, "sessionStart")).toThrow(/no cwd/);
  });
});
