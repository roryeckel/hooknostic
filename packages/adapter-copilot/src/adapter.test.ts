import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { buildPluginIR, rangeCoversVersion } from "@hooknostic/core";
import type { HookResult } from "@hooknostic/sdk";
import { definePlugin, hook } from "@hooknostic/sdk";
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
import { STOP_TRANSCRIPT_PARSE_BUDGET } from "./transcript.js";
import {
  STOP_TRANSCRIPT_NATIVE_EVENT,
  STOP_TRANSCRIPT_POLL_MS,
  STOP_TRANSCRIPT_READ_CAP_BYTES,
  STOP_TRANSCRIPT_WAIT_MS,
} from "./transcript-read.js";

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

describe("Copilot turn.stop.lastMessage", () => {
  const FIELD = "turn.stop.lastMessage";
  const adapter = copilotAdapter();
  const fieldsAt = (version: string) =>
    adapter.capabilities({ id: "copilot", version, delivery: "package", output: "dist" }).fields ?? {};
  const cited = (profile: (typeof copilotCapabilityProfiles)[number]) =>
    (profile.fields?.[FIELD]?.evidence ?? []).map((item) =>
      "record" in item ? item.record : `scenario:${item.scenario}`,
    );

  // No stop payload carries the turn's text: the shim reads it from the session
  // event log the payload names, so the field is emulated, on every build. A
  // field rated in only some profiles would resolve absent on a range that
  // spans them, the recommended range among them.
  it("is rated emulated in every profile, and on every range a target can name", () => {
    expect(copilotCapabilityProfiles.length).toBe(3);
    for (const profile of copilotCapabilityProfiles) {
      expect(profile.fields?.[FIELD]?.level, profile.range).toBe("emulated");
      expect(fieldsAt(profile.range)[FIELD]?.level, profile.range).toBe("emulated");
      for (const record of profile.source.validatedOn) {
        expect(fieldsAt(record.version)[FIELD]?.level, record.version).toBe("emulated");
      }
    }
    for (const range of [
      copilotHarness.recommendedRange,
      copilotHarness.referenceVersion,
      COPILOT_LEGACY_RANGE,
      COPILOT_TOOL_CALL_ID_RANGE,
    ]) {
      expect(fieldsAt(range)[FIELD]?.level, range).toBe("emulated");
    }
  });

  it("cites, in each profile, the stop-transcript probes on that profile's own builds", () => {
    const all = copilotCapabilityProfiles.flatMap((profile) => cited(profile));
    // One probe per platform and build, each cited once, by the profile whose range holds its build.
    expect(new Set(all).size).toBe(all.length);
    expect(all.length).toBeGreaterThanOrEqual(copilotCapabilityProfiles.length * 4);
    for (const profile of copilotCapabilityProfiles) {
      const ids = cited(profile);
      const every = profile.source.validatedOn.filter((record) => record.id?.startsWith("copilot-stop-transcript-"));
      // Every probe the profile records is cited, and nothing else.
      expect(ids, profile.range).toEqual(every.map((record) => record.id));
      // The loopback probes, on Windows and then on Linux, on the same builds;
      // then the probes against a real model, pinned below.
      const realModel = every.filter((record) => record.id!.startsWith("copilot-stop-transcript-provider-"));
      const probes = every.filter((record) => !realModel.includes(record));
      const windows = probes.filter((record) => record.id === `copilot-stop-transcript-${record.version}`);
      const linux = probes.filter((record) => record.id === `copilot-stop-transcript-linux-${record.version}`);
      expect(windows.length, profile.range).toBeGreaterThanOrEqual(2);
      expect([...windows, ...linux], profile.range).toEqual(probes);
      expect([...probes, ...realModel], profile.range).toEqual(every);
      expect(realModel.length, profile.range).toBeGreaterThanOrEqual(1);
      expect(
        linux.map((record) => record.version),
        profile.range,
      ).toEqual(windows.map((record) => record.version));
      for (const record of probes) {
        expect(rangeCoversVersion(profile.range, record.version), `${record.id} in ${profile.range}`).toBe(true);
        expect(record.method).toBe("live-probe");
        expect(record.artifact).toBe(".capture/copilot/README.md");
        // The probe's own findings: the lag, the stop's own hook.start, and the offline run.
        expect(record.what).toMatch(/written about 100 ms behind/);
        // The count, then "stops", then what the rest of them found: both ranges are those stops'.
        expect(record.what).toMatch(
          /With the model answering after 1\.5 s, a hook that read it at once, \d+ to \d+ ms after the payload's timestamp, found it without the turn's final assistant\.message in \d+ of \d+ stops(?: \(the other[^)]* held it\))?, and in those stops the stop's own hook\.start/,
        );
        expect(record.what).toMatch(/COPILOT_OFFLINE=true[\s\S]*no Copilot model credit was spent\.$/);
        // What the adapter's reader rests on: the session, the links and the hook.end, on this build.
        expect(record.what).toMatch(
          /hook\.start's data\.input stated the payload's sessionId, its parentId was the id of an assistant\.turn_end of the same agent, and that event's parentId was the id of that agent's final assistant\.message/,
        );
        expect(record.what).toMatch(
          /one hook\.end, of the same data\.hookInvocationId[\s\S]*no read a hook made held its own stop's/,
        );
      }
      for (const record of windows) {
        expect(record.what).toMatch(/^Stop transcript over the loopback model \(stop-transcript-probe\.mjs, Windows;/);
        expect(record.what).toMatch(/hook\.start \(hookType agentStop, data\.input\.timestamp the payload's\)/);
      }
      for (const record of linux) {
        expect(record.what).toMatch(/^Stop transcript on Linux over the loopback model/);
        expect(record.what).toMatch(/container under --network none/);
        expect(record.what).toMatch(/event shapes and payload keys matched the Windows runs of this build/);
        // A Windows-only finding: on Linux, from some builds on, a first read with no latency held the events.
        expect(record.what).not.toMatch(/12 of 12/);
      }
      // The floor of each profile's range is among the builds probed, on both platforms.
      const floor = /^>=(\d+\.\d+\.\d+)/.exec(profile.range)![1];
      expect(ids, profile.range).toContain(`copilot-stop-transcript-${floor}`);
      expect(ids, profile.range).toContain(`copilot-stop-transcript-linux-${floor}`);
    }
  });

  it("cites, in each profile, the probe against a real model on one of that profile's builds", () => {
    const records = copilotCapabilityProfiles.flatMap((profile) =>
      profile.source.validatedOn
        .filter((record) => record.id?.startsWith("copilot-stop-transcript-provider-"))
        .map((record) => ({ profile, record })),
    );
    expect(records.map(({ record }) => record.id)).toEqual([
      "copilot-stop-transcript-provider-1.0.101",
      "copilot-stop-transcript-provider-1.0.110",
      "copilot-stop-transcript-provider-1.0.129",
      "copilot-stop-transcript-provider-linux-1.0.129",
    ]);
    for (const { profile, record } of records) {
      expect(rangeCoversVersion(profile.range, record.version), `${record.id} in ${profile.range}`).toBe(true);
      expect(cited(profile), record.id).toContain(record.id);
      expect(record.method).toBe("live-probe");
      expect(record.artifact).toBe(".capture/copilot/README.md");
      const linux = record.id!.includes("-linux-");
      expect(record.what, record.id).toMatch(
        linux
          ? /^Stop transcript against a real model \(stop-transcript-provider-probe\.mjs, Linux, in a node:24\.24\.0-bookworm container with the network on;/
          : /^Stop transcript against a real model \(stop-transcript-provider-probe\.mjs, Windows;/,
      );
      expect(record.what).toMatch(
        /halogen-qwen3\.8-flash-next through an OpenAI-compatible endpoint, on the completions wire, streaming; headless -p;/,
      );
      // Streaming changed nothing about what a read finds, and every immediate read was early.
      expect(record.what).toMatch(/streamed for \d+ to \d+ s; the file did not change while a step streamed/);
      // What a runner that samples every 20 ms can say: seen whole, not written once.
      expect(record.what).toMatch(
        /first seen whole, after its stream ended, by a runner that read the file every 20 ms \(which shows no read found a message in part, not that it was one write\)/,
      );
      expect(record.what).not.toMatch(/written once/);
      const early = /assistant\.message in (\d+) of (\d+) stops; the stop's own hook\.start/.exec(record.what);
      expect(early, record.id).not.toBeNull();
      expect(early![1], record.id).toBe(early![2]);
      expect(record.what).toMatch(/readable at \d+(?: to \d+)? ms, and nothing was appended after it/);
      expect(record.what).toMatch(
        /the message the hook\.start's parentId leads to through an assistant\.turn_end, in every stop/,
      );
      expect(record.what).toMatch(/reasoning was in reasoningText, with content a string/);
      // Its own closing: no playback model answered here, and nothing of GitHub's was used.
      expect(record.what).toMatch(/COPILOT_OFFLINE=true[\s\S]*No GitHub account or Copilot model was used\.$/);
      expect(record.what).not.toMatch(/local playback model|no Copilot model credit was spent|loopback model \(/);
      // The endpoint is not named: no address, port, URL or path of it.
      expect(record.what).not.toMatch(/\d+\.\d+\.\d+\.\d+|https?:|localhost|:\d{4,5}\b|\.json\b|[A-Za-z]:\\/);
    }
    // 32 stops in all, as the capture counts them.
    const stops = records.map(({ record }) => Number(/in \d+ of (\d+) stops/.exec(record.what)![1]));
    expect(stops).toEqual([6, 6, 18, 2]);
  });

  it("says where the text comes from, when it is absent and what is not established", () => {
    const rationales = new Set(copilotCapabilityProfiles.map((profile) => profile.fields?.[FIELD]?.rationale));
    // One rationale: the behaviour is the adapter's, the same on every build.
    expect(rationales.size).toBe(1);
    const [rationale] = [...rationales];
    for (const part of [
      /session event log the payload names \(transcriptPath, or transcript_path/,
      /format no document states/,
      /about 100 ms behind the hook, on Windows and on Linux, with the loopback model and with a real model whose reply streamed/,
      // Not categorical: some first reads held the message, and the records count them.
      /read as the hook starts, it usually ends before the turn's final message, or does not exist yet/,
      /The few first reads that already held it were made 102 ms or more after the payload's timestamp; the records give each build's counts/,
      /On Linux the hook starts sooner, so a read made at once is earlier still/,
      /since its first read, until it holds the hook\.start event that records this very stop/,
      /hookType agentStop, its input's timestamp and sessionId the payload's, and its agent id the payload's agentId \(none for the top-level agent\)/,
      /A hook\.start whose hook has already ended, a later hook\.end of the same invocation, is an earlier stop's and is not taken/,
      // The links are the rule, and nothing else is read.
      /The message is the one that hook\.start links to, and nothing else in the file/,
      /its parentId names an assistant\.turn_end of the same agent, and that event's parentId names an assistant\.message of the same agent, whose content is the message/,
      /subagent's agentStop yields the subagent's own reply, read from its parent session's file/,
      /absent where that message has no text, even when an earlier step of the turn had text/,
      /where a link is missing or leads to another kind of event or to another agent's/,
      /file is missing, cannot be read or is not UTF-8/,
      /does not hold the stop in that time/,
      /where a linked event lies before the last \d+ MiB of the file, the most one read takes/,
      /only when a turn\.stop hook that applies to the target declares the field/,
      // The wait is budgeted, and the bound is on the waits.
      /The build budgets the wait: where such a hook declares the field, the agentStop entry's timeoutSec adds that 1 s to the hooks' budgets and runtime\.processAllowanceMs/,
      // As transcript-read.ts has it: a look that ran past the bound is the last when it read the file.
      /bounds the waits, not the hook: a look under way when it passes is finished, and is the last if it read the file; one that found the file unchanged and read nothing is followed by one last look, which reads it\. A late timer is not cut short, and a stalled filesystem call is not bounded/,
      // The rule as it stands: what follows the marker, the turn ids, nothing newer between, the cost, the build's gate.
      /Every line after that hook\.start is parsed to tell, and the read is not taken either while one of them is not a whole JSON object or the file ends inside a line/,
      /The two linked events must state one turnId, and from that message to the hook\.start nothing newer of the agent may lie \(a user\.message, an assistant\.turn_start, another assistant\.message or assistant\.turn_end\)/,
      /where the linked events do not state one turnId, or something newer of the agent lies between them and the hook\.start/,
      /or changed under the read \(cut shorter, or rewritten at the same size\)/,
      /The build decides it, from the hooks it compiles: its shim waits only where the build saw such a hook, and then only under the agentStop entry and for a loaded plugin that declares the field too/,
      /What Copilot does to an agentStop hook that outlives its timeoutSec is not captured/,
      /Measured through the generated hook on a quiet host, it held the stop on its first to third look on Windows and its fourth or fifth on Linux, after at most 82 ms/,
      // What a format change costs, without promising it fails safe.
      /one without that hook\.start costs each stop of a declaring plugin the wait and the field/,
      /one whose links do not match is declined, the field absent/,
      /one that keeps the links and changes what they mean could go undetected/,
      /The scheduled playback asserts one ordinary final reply against the real binary in its lifecycle drive, so it would catch the first two there, and not in every case above/,
      /Not established: macOS, the captures being on Windows and Linux; a model on GitHub's own provider[\s\S]*a host under load; an interrupted turn/,
      /which a real model on an OpenAI-compatible endpoint did not reproduce on that build \(18 of 18 immediate reads were early\)/,
      /a real model on the Responses wire, in the TUI, with a subagent or after a blocked stop, and any other model or endpoint/,
      // What the capture names as not driven, each of them.
      /parallel or background subagents; a custom agent; a stop after compaction; a session longer than two prompts/,
      /and builds after \d+\.\d+\.\d+, beyond what the scheduled playback verifies\.$/,
    ]) {
      expect(rationale, String(part)).toMatch(part);
    }
    // The numbers it states are the reader's own. The profile spells them out
    // because harness-watch loads it on its own, without the reader beside it.
    expect(rationale).toContain(
      `reads it again every ${STOP_TRANSCRIPT_POLL_MS} ms, and starts no wait once ${STOP_TRANSCRIPT_WAIT_MS / 1_000} s has passed since its first read`,
    );
    expect(rationale).toContain(`timeoutSec adds that ${STOP_TRANSCRIPT_WAIT_MS / 1_000} s to the hooks' budgets`);
    expect(rationale).toContain(`before the last ${STOP_TRANSCRIPT_READ_CAP_BYTES / 1_048_576} MiB of the file`);
    expect(rationale).toContain(
      `would take more than ${STOP_TRANSCRIPT_PARSE_BUDGET.toLocaleString("en-US")} parsed lines`,
    );
    expect(rationale).toContain(`under the ${STOP_TRANSCRIPT_NATIVE_EVENT} entry`);
    // What it no longer says: the scan it replaced, a wait taken from the
    // allowance, a categorical early read, and a promise that any format
    // change fails safe.
    for (const stale of [
      /last finished model step/,
      /spent from runtime\.processAllowanceMs/,
      /for at most 1 s from its first read/,
      /If a build changes the file's format, the field goes absent/,
      /a model that streams its reply over seconds/,
      /so a later build may change it/,
    ]) {
      expect(rationale, String(stale)).not.toMatch(stale);
    } // Linux is captured: it is not among what is not established.
    expect(rationale).not.toMatch(/Not established:[^.]*Linux and macOS/);
    // A plain entry: not a model field, so it names no sources and no range of its own.
    for (const profile of copilotCapabilityProfiles) {
      expect(profile.fields?.[FIELD]).not.toHaveProperty("sources");
      expect(profile.fields?.[FIELD]).not.toHaveProperty("range");
    }
  });

  // The gate itself, against a profile set where one range does not rate the
  // field, is pinned in stop-transcript-rating.test.ts: here every profile
  // rates it, so only the flag's presence and the missing range can show.
  //
  // The flag is the build's own decision to wait (generate.test.ts pins it
  // against the deadline): it needs the build's hooks as well as the range.
  it("builds a shim that may read the file for every range the profiles cover, for hooks that declare the field", () => {
    const declared = buildPluginIR(
      definePlugin({
        name: "stop",
        hooks: [hook("turn.stop", { id: "stop", fields: ["lastMessage"], async run() {} })],
      }),
    ).ir!.hooks;
    const plain = buildPluginIR(
      definePlugin({ name: "stop", hooks: [hook("turn.stop", { id: "stop", async run() {} })] }),
    ).ir!.hooks;
    const entry = (targetRange?: string, hooks: typeof declared | "none" = declared) =>
      adapter.shimEntry!({
        entryImportPath: "./hooks.ts",
        capabilities: {},
        minimumCapabilityLevel: "exact",
        policy: { onHookError: "continue", timeoutMs: 10_000, contextCharLimit: 10_000, notifyCharLimit: 1_000 },
        ...(targetRange === undefined ? {} : { targetRange }),
        ...(hooks === "none" ? {} : { hooks }),
      });
    for (const range of [
      ...copilotCapabilityProfiles.map((profile) => profile.range),
      copilotHarness.recommendedRange,
      copilotHarness.referenceVersion,
    ]) {
      expect(entry(range), range).toMatch(/^ {2}stopTranscript: true,$/m);
      // Not for hooks that do not declare it, and not for a shim bundled without the build's hooks.
      expect(entry(range, plain), range).not.toContain("stopTranscript");
      expect(entry(range, "none"), range).not.toContain("stopTranscript");
    }
    // Without a range nothing says the target's builds are ones the field is rated on.
    expect(entry()).not.toContain("stopTranscript");
  });
});

describe("Copilot stop prevention", () => {
  const reentryControls = (profile: (typeof copilotCapabilityProfiles)[number]) =>
    profile.source.validatedOn.filter((record) => record.id?.startsWith("copilot-native-reentry-"));

  it.each(copilotCapabilityProfiles)(
    "accounts for a prompt guard blocking its own continuation on $range",
    (profile) => {
      const prompt = profile.matrix["prompt.before.observe"]!;
      expect(profile.matrix["turn.stop.prevent"]?.rationale).toMatch(/userPromptSubmitted.*block/);
      expect(prompt.rationale).toMatch(/preventStop.*user submission/);
      // A sibling's portable Stop cannot establish what happens in a native plugin alone.
      const controls = reentryControls(profile);
      expect(controls.length).toBeGreaterThan(0);
      for (const { id, method } of controls) {
        expect(method).toBe("live-probe");
        for (const cell of [prompt, profile.matrix["prompt.before.block"]!])
          expect(cell.evidence).toContainEqual({ record: id });
      }
    },
  );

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
      ).toEqual(["scenario:stop-prevent", ...reentryControls(profile).map(({ id }) => id), ...want.records]);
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
