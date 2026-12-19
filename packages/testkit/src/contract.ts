import { existsSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";

import { describe, expect, it } from "vitest";

import type { HarnessAdapter, McpIdentityEvent, ReportedToolFacts } from "@hooknostic/core";
import {
  buildPluginIR,
  isRangeFullyCovered,
  mcpIdentityApplies,
  modelSourcesOf,
  rangeCoversVersion,
  rangesIntersect,
  statedMcpEvents,
} from "@hooknostic/core";
import type { EventFieldId, HookEvent, HookEventName, ToolInvocation } from "@hooknostic/sdk";
import {
  ALL_CAPABILITY_IDS,
  DEFAULT_RUNTIME,
  definePlugin,
  fieldEvent,
  fieldPath,
  fieldsForEvent,
  hook,
  HOOK_EVENT_NAMES,
  isEventFieldId,
  isModelField,
  readEventField,
  SHELL_DIALECTS,
} from "@hooknostic/sdk";

import { assertCapabilityEvidence } from "./capability-evidence.js";
import { assertComponentShortfalls } from "./component-shortfalls.js";
import { producesField } from "./field-rating.js";
import { loadFixtureFrom } from "./fixtures.js";

export interface AdapterContractOptions {
  /**
   * Absolute path to this adapter's fixture directory — the one holding its
   * `*.canonical.json` files. Taken as a path rather than a (harness, version)
   * pair so an adapter living outside this repository can run the suite.
   */
  fixturesDir: string;
  /** Version range to resolve capabilities at. Defaults to the adapter's
   * `harness.recommendedRange`; pass explicitly to audit another range. */
  version?: string;
  delivery?: "package" | "project";
  /**
   * What the artifact paths of `evidence` references are relative to
   * (ADR-0043). By default, the nearest ancestor of `fixturesDir` holding the
   * artifact.
   */
  repositoryRoot?: string;
  /**
   * Canonicals decoded for a range that rates `tool.cwd` (ADR-0045), kept out
   * of `fixturesDir` because the suite reads that against the recommended
   * range. Each `*.canonical.json` in `dir` is the decode, for `range`, of the
   * input of the same name in `dir` or else `fixturesDir`, minus `raw`;
   * `harnessVersion` is the build the decode passes, and a canonical without
   * `harness.version` leaves it out.
   */
  toolCwdCanonicals?: readonly { dir: string; range: string; harnessVersion?: string }[];
  /**
   * Canonicals decoded for a profile's range that rates a `model` field
   * (ADR-0049), kept out of `fixturesDir` for the same reason. Each
   * `*.canonical.json` in `dir` is the decode, for `range`, of the input of the
   * same name in `dir`, else `inputDir`, else `fixturesDir`, minus `raw`;
   * `harnessVersion` as for `toolCwdCanonicals`. Every profile that rates a
   * model field needs entries for its range (unless the recommended range
   * resolves to that profile alone, whose canonicals are `fixturesDir`'s),
   * carrying each rated field, and each declared source's payload.
   */
  modelCanonicals?: readonly {
    dir: string;
    range: string;
    harnessVersion?: string;
    inputDir?: string;
    /**
     * Canonical stem to input stem, for a canonical decoded from another
     * stem's input: the same captured payload as another portable event, which
     * the canonical's own `<stem>.enrichment.json` names as its hint.
     */
    inputs?: Readonly<Record<string, string>>;
  }[];
}

/**
 * The obligations every harness adapter must meet, as executable tests.
 *
 * These were previously prose: `docs/adding-an-adapter.md` listed them as a
 * checklist, `packages/core/src/adapter.ts` claimed they were "enforced by
 * testkit contract assertions", and the enforcement that did exist was four
 * copy-pasted `it()` blocks covering only the three first-party adapters. A
 * fourth adapter was audited by nothing.
 *
 * Call this from a test file in your adapter package:
 *
 * ```ts
 * describeAdapterContract(myAdapter(), {
 *   fixturesDir: resolve(import.meta.dirname, "../fixtures/2.1"),
 *   version: ">=2.1 <3",
 * });
 * ```
 */
export function describeAdapterContract(adapter: HarnessAdapter, options: AdapterContractOptions): void {
  describe(`adapter contract: ${adapter.id}`, () => {
    const resolved = adapter.capabilities({
      id: adapter.id,
      version: options.version ?? adapter.harness.recommendedRange,
      delivery: options.delivery ?? "project",
      output: ".",
    });
    const matrix = resolved.matrix ?? {};

    const observedEvents = HOOK_EVENT_NAMES.filter(
      (event) => matrix[`${event}.observe` as keyof typeof matrix] !== undefined,
    );
    const fixtureNames = readdirSync(options.fixturesDir).filter((name) => name.endsWith(".canonical.json"));
    // Fixtures are the reference build's, so the statement applies to them only
    // if its declared range covers that build.
    const reference = adapter.harness.referenceVersion;
    const statedEvents: readonly McpIdentityEvent[] = statedMcpEvents(adapter.mcpIdentity, reference);
    const coveredEvents = new Set<HookEventName>(
      fixtureNames.map((name) => loadFixtureFrom<{ event: HookEventName }>(join(options.fixturesDir, name)).event),
    );

    /**
     * What the decoder heard beside a fixture's call, handed back to the
     * classifier as `hooknostic dispatch` hands it: a dialect the harness
     * stated (ADR-0029), an MCP split on an event the harness states one on
     * (ADR-0032), a directory the harness stated for the call on an adapter
     * that takes it from there (ADR-0045), and the directory it reported for
     * the event.
     */
    const reportedFacts = (fixture: {
      event?: string;
      tool: ToolInvocation;
      session?: { cwd?: string };
    }): ReportedToolFacts => {
      const { tool } = fixture;
      const dialect = tool.shell?.dialect;
      const stated =
        tool.mcp?.server !== undefined &&
        tool.mcp.tool !== undefined &&
        statedEvents.includes(fixture.event as (typeof statedEvents)[number])
          ? { server: tool.mcp.server, tool: tool.mcp.tool }
          : undefined;
      const statedCwd = adapter.toolCwd?.source === "envelope" ? tool.cwd : undefined;
      return {
        ...(dialect === undefined ? {} : { shellDialect: dialect }),
        ...(stated === undefined ? {} : { mcp: stated }),
        ...(statedCwd === undefined ? {} : { cwd: statedCwd }),
        ...(fixture.session?.cwd === undefined ? {} : { eventDirectory: fixture.session.cwd }),
      };
    };

    it("declares project integration and independently evidenced component support", () => {
      if (!adapter.supportedDeliveries().includes("project")) return;
      expect(adapter.projectIntegration).toBeTypeOf("function");
      expect(adapter.projectPaths?.length).toBeGreaterThan(0);
      // HN107 matches these against what integration writes, so a path the
      // adapter never writes would silently never warn.
      for (const path of adapter.rootCheckoutProjectPaths ?? []) expect(adapter.projectPaths).toContain(path);
      expect(adapter.projectComponents).toBeTypeOf("function");
      expect(adapter.projectComponentProfiles?.length).toBeGreaterThan(0);
      for (const profile of adapter.projectComponentProfiles ?? []) {
        expect(profile.source.validatedOn.length).toBeGreaterThan(0);
        for (const record of profile.source.validatedOn) expect(record.artifact).toBeTruthy();
        for (const cell of Object.values(profile.components)) {
          if (cell.level !== "exact") expect(cell.rationale).toBeTruthy();
        }
      }
    });

    // A deviation is a harness fact like any level (ADR-0019), so it cites a
    // capture the same profile records as a validation, rather than evidence
    // that exists only in the declaration. A degradation (ADR-0021) cites the
    // capture that makes its translation necessary. Named unsupported omissions
    // cite their established limitation. All share one id space,
    // because `components.accept` names them the same way.
    it("declares each Agent Plugin shortfall with a stable id and validated evidence", () => {
      assertComponentShortfalls(adapter);
    });

    it("has a native input fixture for every advertised observable event", () => {
      const missing = observedEvents.filter((event) => !coveredEvents.has(event));
      expect(missing, `events without fixtures: ${missing.join(", ")}`).toEqual([]);
    });

    it("does not carry fixtures for events the adapter cannot observe", () => {
      const phantom = [...coveredEvents].filter((event) => !observedEvents.includes(event));
      expect(phantom, `fixtures for unadvertised events: ${phantom.join(", ")}`).toEqual([]);
    });

    it("annotates every non-exact capability with a rationale", () => {
      for (const [id, entry] of Object.entries(matrix)) {
        if (entry.level !== "exact") {
          expect(entry.rationale, `capability ${id} needs a rationale`).toBeTruthy();
        }
      }
    });

    it("records provenance on every capability profile", () => {
      for (const profile of resolved.profilesUsed) {
        expect(profile.source.date, `profile ${profile.range} needs source date`).toBeTruthy();
        // Structured records, not prose: at least one validation event, and
        // at least one of them captured -- doc-derived-only support is not
        // validation.
        expect(profile.source.validatedOn.length, `profile ${profile.range} needs validatedOn records`).toBeGreaterThan(
          0,
        );
        expect(
          profile.source.validatedOn.some((record) => record.method === "captured"),
          `profile ${profile.range} needs at least one captured record`,
        ).toBe(true);
      }
    });

    // ADR-0043: a rating that names its evidence names evidence that exists.
    // Until the policy's gate, nothing requires a rating above `unsupported`
    // to name any.
    it("resolves every evidence reference a rating declares", () => {
      assertCapabilityEvidence(adapter, {
        fixturesDir: options.fixturesDir,
        ...(options.repositoryRoot === undefined ? {} : { repositoryRoot: options.repositoryRoot }),
      });
    });

    it("rates only registered capability ids", () => {
      // A typo'd id is not a loud failure: the matrix is Partial and absence
      // means unsupported, so `tool.before.blcok` silently rates nothing while
      // looking like a considered decision in the profile source. Checked on
      // each profile's RAW matrix, not the resolved one: multi-profile
      // resolution reconstructs the matrix by iterating the registry, which
      // drops an unregistered key before this test could see it.
      const registered = new Set<string>(ALL_CAPABILITY_IDS);
      for (const profile of resolved.profilesUsed) {
        const unknown = Object.keys(profile.matrix).filter((id) => !registered.has(id));
        expect(unknown, `profile ${profile.range}: unregistered capability ids: ${unknown.join(", ")}`).toEqual([]);
      }
    });

    // ADR-0027: a field rating is a claim about the decoder, so the fixtures
    // are held to it from both sides -- a decoder that produces a field its
    // profile calls absent would let dispatch refuse a real event, and a rating
    // no fixture carries is a claim nothing checks.
    const fieldMatrix = resolved.fields ?? {};
    const carried = new Map<EventFieldId, string>();
    for (const name of fixtureNames) {
      const fixture = loadFixtureFrom<{ event: HookEventName }>(join(options.fixturesDir, name));
      for (const path of fieldsForEvent(fixture.event)) {
        if (readEventField(fixture, path) !== undefined) carried.set(`${fixture.event}.${path}` as EventFieldId, name);
      }
    }

    it("rates only registered event fields, with a rationale below exact", () => {
      for (const profile of resolved.profilesUsed) {
        const unknown = Object.keys(profile.fields ?? {}).filter((id) => !isEventFieldId(id));
        expect(unknown, `profile ${profile.range}: unregistered field ids: ${unknown.join(", ")}`).toEqual([]);
      }
      for (const [id, entry] of Object.entries(fieldMatrix)) {
        if (entry.level !== "exact") expect(entry.rationale, `field ${id} needs a rationale`).toBeTruthy();
      }
    });

    it("declares the native sources of every rated model field, and of no other field", () => {
      // ADR-0049 decision 7: the decoder, dispatch and inspect all read these.
      for (const range of adapter.supportedHarnessVersions()) {
        for (const profile of adapter.capabilities({ id: adapter.id, version: range, delivery: "project", output: "." })
          .profilesUsed) {
          for (const [id, entry] of Object.entries(profile.fields ?? {})) {
            const label = `${profile.range} ${id}`;
            if (isModelField(id) && entry.level !== "unsupported") {
              expect(entry.sources?.length ?? 0, `${label}: a rated model field names its sources`).toBeGreaterThan(0);
              expect(new Set(entry.sources).size, `${label}: sources are listed once each`).toBe(entry.sources!.length);
              // ADR-0049 decision 6 with ADR-0043 decision 2: an exact model
              // rating rests on a retained payload, cited as a captured record of
              // its own profile; a record of another profile backs nothing here.
              if (entry.level === "exact") {
                const cited = (entry.evidence ?? []).flatMap((reference) =>
                  "record" in reference ? [reference.record] : [],
                );
                expect(
                  profile.source.validatedOn.some(
                    (record) => record.id !== undefined && cited.includes(record.id) && record.method === "captured",
                  ),
                  `${label}: an exact model rating cites a captured record of its own profile`,
                ).toBe(true);
              }
              // A rating's own scope narrows its profile, never reaches past it.
              if (entry.range !== undefined) {
                expect(
                  isRangeFullyCovered(entry.range, [profile.range]),
                  `${label}: its range ${entry.range} lies within the profile`,
                ).toBe(true);
              }
            } else {
              expect(entry.sources, `${label}: only a rated model field has sources`).toBeUndefined();
              expect(entry.range, `${label}: only a rated model field is scoped`).toBeUndefined();
            }
          }
        }
      }
    });

    it("rates every event field a fixture carries", () => {
      const unrated = [...carried]
        .filter(([id]) => fieldMatrix[id] === undefined)
        .map(([id, name]) => `${id} (${name})`);
      expect(unrated, `fields fixtures carry but the profile calls absent: ${unrated.join(", ")}`).toEqual([]);
    });

    it("backs every rated event field with a fixture", () => {
      const uncovered = Object.keys(fieldMatrix).filter((id) => !carried.has(id as EventFieldId));
      expect(uncovered, `rated fields no fixture carries: ${uncovered.join(", ")}`).toEqual([]);
    });

    it("round-trips the shell view of every fixture through its codec", () => {
      // Two-way consistency as an adapter obligation, not a first-party
      // habit: wherever a canonical fixture advertises a normalized shell
      // view, the adapter's codec must (i) exist, (ii) re-derive that view
      // from the fixture's own input, and (iii) encode a command patch that
      // classifies back to the patched command under the same native key. A
      // fourth adapter shipping a one-way toolmap fails here.
      for (const name of fixtureNames) {
        const fixture = loadFixtureFrom<{
          tool?: { nativeName: string; input: unknown; shell?: { command: string; dialect?: string } };
        }>(join(options.fixturesDir, name));
        const tool = fixture.tool;
        if (tool?.shell === undefined) continue;
        expect(adapter.shellCodec, `${name} has tool.shell but adapter has no codec`).toBeDefined();
        const classified = adapter.shellCodec!.classify(tool.nativeName, tool.input);
        // A dialect the codec does not state came from what the harness reported
        // at run time, not from the table (ADR-0029); the rest is the codec's.
        const { dialect: _reported, ...view } = tool.shell;
        // A classifier that echoes what it was told would reproduce any string.
        if (tool.shell.dialect !== undefined) {
          expect(SHELL_DIALECTS as readonly string[], `${name}: unregistered shell dialect`).toContain(
            tool.shell.dialect,
          );
        }
        expect(classified, `${name}: codec does not classify its own fixture`).toEqual(
          classified?.dialect === undefined ? view : tool.shell,
        );
        const encoded = adapter.shellCodec!.encode(tool.nativeName, tool.input, {
          command: "hooknostic-contract-probe",
        });
        expect(
          adapter.shellCodec!.classify(tool.nativeName, encoded)?.command,
          `${name}: encode does not round-trip through classify`,
        ).toBe("hooknostic-contract-probe");
      }
    });

    it("classifies the tool of every fixture exactly as its decoder did", () => {
      // `hooknostic dispatch` builds a test event's whole tool view from
      // classifyTool (ADR-0023), so it must reproduce the decoder's output, not
      // an approximation of it.
      // A fixture's dialect is handed back as what the harness reported: an
      // adapter that pins it by tool must reach it regardless, one that takes
      // it from the harness must apply it, and no adapter may produce one for
      // a fixture that records none (ADR-0029).
      // A fixture's MCP split is handed back the same way, but only on an event
      // the adapter declares its harness states it on (ADR-0032); anywhere else
      // the classifier must reach it from the name or not at all.
      for (const name of fixtureNames) {
        const fixture = loadFixtureFrom<{ event?: string; tool?: ToolInvocation; session?: { cwd?: string } }>(
          join(options.fixturesDir, name),
        );
        const tool = fixture.tool;
        if (tool === undefined) continue;
        expect(adapter.classifyTool, `${name} has a tool but adapter has no classifyTool`).toBeDefined();
        const reported = reportedFacts({ ...fixture, tool });
        // These canonicals are decoded with no target range, so they are
        // classified with none: a range is what turns on a field the decoder
        // sets only where the target rates it (ADR-0045), and the obligation on
        // the declared tool.cwd source below decodes the inputs range by range.
        expect(adapter.classifyTool!(tool.nativeName, tool.input, reported, undefined), name).toEqual(tool);
      }
    });

    it("holds its fixtures to the MCP identity source it declares", () => {
      // ADR-0032: a `statement` source names the events that carry it, and a
      // fixture of one of them must show it; no fixture may carry a split the
      // declared source cannot produce.
      const identity = adapter.mcpIdentity;
      const carrying = fixtureNames
        .map((name) => ({
          name,
          ...loadFixtureFrom<{ event?: string; tool?: ToolInvocation }>(join(options.fixturesDir, name)),
        }))
        .filter((fixture) => fixture.tool?.mcp !== undefined);
      if (identity?.source === "statement") {
        expect(identity.events ?? [], "a statement source names its events").not.toEqual([]);
        if (identity.range !== undefined) {
          expect(
            mcpIdentityApplies(identity, reference),
            "a statement range covers the reference build its fixtures come from",
          ).toBe(true);
        }
        expect(
          carrying.some((fixture) => statedEvents.includes(fixture.event as (typeof statedEvents)[number])),
          "a statement source needs a fixture that carries the stated split",
        ).toBe(true);
      }
      if (identity?.source === "none") expect(carrying.map((fixture) => fixture.name)).toEqual([]);
      if (identity?.source === "statement") {
        for (const fixture of carrying) {
          expect(statedEvents, `${fixture.name}: split on an event its harness states none on`).toContain(
            fixture.event,
          );
        }
      }
    });

    it("holds its tables and classifier to the shell dialect source it declares", () => {
      // ADR-0029: `inspect` and the generated support page print this
      // declaration, so it has to be true of the code. Each shell-bearing
      // fixture is re-classified with every dialect it does not record, to
      // see whether the adapter takes one from what the harness reports. It
      // must take all of them on every shell tool or none on any: an adapter
      // that hears one name, or hears for one tool, matches no declaration.
      const shellTools = fixtureNames
        .map((name) => loadFixtureFrom<{ tool?: ToolInvocation }>(join(options.fixturesDir, name)).tool)
        .filter((tool): tool is ToolInvocation => tool?.shell !== undefined);
      if (shellTools.length === 0 && adapter.shellShapes === undefined) return;
      const declared = adapter.shellDialect;
      expect(declared, "an adapter with shell tools declares where their dialect comes from").toBeDefined();
      expect(declared!.rationale, "shellDialect needs a rationale").toBeTruthy();
      expect(declared!.evidence, "shellDialect needs evidence").toBeTruthy();
      const pins = Object.values(adapter.shellShapes ?? {}).some((shape) => shape.dialect !== undefined);
      const probes = shellTools.flatMap((tool) =>
        SHELL_DIALECTS.filter((dialect) => dialect !== tool.shell!.dialect).map((dialect) => ({ tool, dialect })),
      );
      const heard = probes.filter(
        ({ tool, dialect }) =>
          adapter.classifyTool?.(tool.nativeName, tool.input, { shellDialect: dialect }, reference).shell?.dialect ===
          dialect,
      );
      const hears = heard.length === 0 ? "nothing" : heard.length === probes.length ? "everything" : "some";
      expect({ pins, hears }, `declared source "${declared!.source}"`).toEqual({
        pins: declared!.source === "tool",
        hears: declared!.source === "statement" ? "everything" : "nothing",
      });
    });

    it("holds its decoder, classifier and fixtures to the tool.cwd source it declares", async () => {
      // ADR-0045: `inspect`, the support page and `hooknostic dispatch` act on
      // this declaration. Each tool-bearing fixture is re-classified with a
      // stated directory, and without one, to see where the classifier takes
      // tool.cwd from: only from the input on `input`, only from a statement on
      // `envelope`, and never on `none`. Then every input is decoded for each
      // range the adapter declares, as a shim built for it decodes, and held to
      // the field's rating for the event it decodes to; and the canonicals an
      // adapter keeps for a range that rates the field are held to that decode.
      if (adapter.classifyTool === undefined) return;
      const declared = adapter.toolCwd;
      expect(declared, "an adapter that classifies tools declares where tool.cwd comes from").toBeDefined();
      expect(declared!.rationale, "toolCwd needs a rationale").toBeTruthy();
      expect(declared!.evidence, "toolCwd needs evidence").toBeTruthy();
      expect(declared!.fromInput !== undefined, "fromInput belongs to an input source, and only there").toBe(
        declared!.source === "input",
      );
      const ranges = [reference, ...adapter.supportedHarnessVersions()];
      const fieldsAt = (range: string) =>
        adapter.capabilities({ id: adapter.id, version: range, delivery: "project", output: "." }).fields ?? {};
      // Rated means produced: an absent entry and an explicitly unsupported one alike are not.
      const rates = (range: string, event: HookEventName) =>
        producesField(fieldsAt(range), `${event}.tool.cwd` as EventFieldId);

      const probe = "/hooknostic-contract-probe";
      const tools = fixtureNames
        .map((name) => ({
          name,
          ...loadFixtureFrom<{ tool?: ToolInvocation; session?: { cwd?: string } }>(join(options.fixturesDir, name)),
        }))
        .filter((entry): entry is typeof entry & { tool: ToolInvocation } => entry.tool !== undefined);
      for (const range of ranges) {
        for (const { name, tool, session } of tools) {
          const facts = session?.cwd === undefined ? {} : { eventDirectory: session.cwd };
          const label = `${name} at ${range}`;
          const plain = adapter.classifyTool(tool.nativeName, tool.input, facts, range).cwd;
          const told = adapter.classifyTool(tool.nativeName, tool.input, { ...facts, cwd: probe }, range).cwd;
          if (declared!.source !== "input") expect(plain, `${label}: tool.cwd from the input`).toBeUndefined();
          else expect(told, `${label}: an input source ignores a stated directory`).toBe(plain);
          if (declared!.source === "none") {
            expect(told, `${label}: a none source takes no stated directory`).toBeUndefined();
            expect(tool.cwd, `${name}: a fixture carries tool.cwd on a none source`).toBeUndefined();
          }
        }
      }

      // What a fixture's enrichment says the shim heard beside the payload: the
      // native event a payload does not name, where the adapter needs one.
      const hintFor = (stem: string, dir: string): string | undefined => {
        const path = join(dir, `${stem}.enrichment.json`);
        const hint = existsSync(path) ? loadFixtureFrom<{ nativeEvent?: unknown }>(path).nativeEvent : undefined;
        return typeof hint === "string" ? hint : undefined;
      };
      const decodeFor = async (input: unknown, range: string, hint?: string, harnessVersion?: string) => {
        try {
          return await adapter.runtime.decode(
            input,
            { targetId: adapter.id, targetRange: range, ...(harnessVersion === undefined ? {} : { harnessVersion }) },
            hint,
          );
        } catch {
          return undefined; // a declined payload, or one this sweep cannot hint
        }
      };
      const inputs = readdirSync(options.fixturesDir)
        .filter((name) => name.endsWith(".input.json"))
        .map((name) => name.slice(0, -".input.json".length));
      for (const range of ranges) {
        for (const stem of inputs) {
          const input = loadFixtureFrom(join(options.fixturesDir, `${stem}.input.json`));
          const decoded = await decodeFor(input, range, hintFor(stem, options.fixturesDir));
          if (decoded === undefined || !("tool" in decoded)) continue;
          // An event whose field the range does not rate never carries one,
          // whatever the classifier would give its tool (tool.error, say).
          if (!rates(range, decoded.event)) {
            expect(decoded.tool.cwd, `${stem} decoded for ${range} (${decoded.event})`).toBeUndefined();
          }
        }
      }

      for (const expected of options.toolCwdCanonicals ?? []) {
        expect(
          (["tool.before", "tool.after"] as const).some((event) => rates(expected.range, event)),
          `${expected.range} rates tool.cwd`,
        ).toBe(true);
        const canonicals = readdirSync(expected.dir).filter((name) => name.endsWith(".canonical.json"));
        expect(canonicals.length, `${expected.dir} holds canonicals`).toBeGreaterThan(0);
        for (const name of canonicals) {
          const stem = name.slice(0, -".canonical.json".length);
          const canonical = loadFixtureFrom<{
            event: HookEventName;
            harness: { version?: string };
            tool?: ToolInvocation;
            session: { cwd: string };
          }>(join(expected.dir, name));
          const own = join(expected.dir, `${stem}.input.json`);
          const inputDir = existsSync(own) ? expected.dir : options.fixturesDir;
          const input = loadFixtureFrom(join(inputDir, `${stem}.input.json`));
          const decoded = await decodeFor(input, expected.range, hintFor(stem, inputDir), expected.harnessVersion);
          expect(decoded, `${name} decodes for ${expected.range}`).toBeDefined();
          const { raw: _raw, ...event } = decoded!;
          const compared =
            canonical.harness.version === undefined
              ? { ...event, harness: { ...event.harness, version: undefined } }
              : event;
          expect(JSON.parse(JSON.stringify(compared)), `${name} decoded for ${expected.range}`).toEqual(canonical);
          // And dispatch's classification of the same call, for the same range,
          // handed what the decoder heard beside it.
          const tool = canonical.tool!;
          expect(
            adapter.classifyTool(tool.nativeName, tool.input, reportedFacts({ ...canonical, tool }), expected.range),
            `${name} classified for ${expected.range}`,
          ).toEqual(tool);
          // An input source's rewrite derivation gives what the canonical carries.
          if (declared!.source === "input") {
            expect(
              declared!.fromInput!(tool.nativeName, tool.input, canonical.session.cwd),
              `${name}: fromInput for ${expected.range}`,
            ).toBe(tool.cwd);
          }
        }
      }
    });

    it("holds its decoder and fixtures to the model sources it declares", async () => {
      // ADR-0049: a decoder fills model only from a declared source of a field
      // the target's range rates (dispatch refuses any other); a canonical that
      // carries it is the real decode for its range, never a forced one; and
      // every rated field, and every declared source, is backed by one.
      const fieldsAt = (range: string) =>
        adapter.capabilities({ id: adapter.id, version: range, delivery: "project", output: "." }).fields ?? {};
      const hintFor = (stem: string, dir: string): string | undefined => {
        const path = join(dir, `${stem}.enrichment.json`);
        const hint = existsSync(path) ? loadFixtureFrom<{ nativeEvent?: unknown }>(path).nativeEvent : undefined;
        return typeof hint === "string" ? hint : undefined;
      };
      type Decoded = HookEvent & { model?: { id: string; provider?: string } };
      const decodeFor = async (input: unknown, range: string, hint?: string, harnessVersion?: string) => {
        try {
          return (await adapter.runtime.decode(
            input,
            { targetId: adapter.id, targetRange: range, ...(harnessVersion === undefined ? {} : { harnessVersion }) },
            hint,
          )) as Decoded;
        } catch {
          return undefined; // a declined payload, or one this sweep cannot hint
        }
      };
      const stemsIn = (dir: string, suffix: string) =>
        existsSync(dir)
          ? readdirSync(dir)
              .filter((name) => name.endsWith(suffix))
              .map((name) => name.slice(0, -suffix.length))
          : [];
      const entries = options.modelCanonicals ?? [];
      const inputDirs = [
        ...new Set([
          options.fixturesDir,
          ...entries.flatMap((entry) => [entry.dir, ...(entry.inputDir === undefined ? [] : [entry.inputDir])]),
        ]),
      ];

      // Each model rating's scope: its own range within its profile, else the profile's.
      const scopes = [
        ...new Set(
          adapter.supportedHarnessVersions().flatMap((range) =>
            adapter
              .capabilities({ id: adapter.id, version: range, delivery: "project", output: "." })
              .profilesUsed.flatMap((profile) =>
                Object.entries(profile.fields ?? {})
                  .filter(([id, entry]) => isModelField(id) && entry.level !== "unsupported")
                  .map(([, entry]) => entry.range ?? profile.range),
              ),
          ),
        ),
      ];

      // Every input, decoded for every range the adapter declares and every rating's scope.
      for (const range of [...new Set([reference, ...adapter.supportedHarnessVersions(), ...scopes])]) {
        const fields = fieldsAt(range);
        for (const dir of inputDirs) {
          for (const stem of stemsIn(dir, ".input.json")) {
            const decoded = await decodeFor(
              loadFixtureFrom(join(dir, `${stem}.input.json`)),
              range,
              hintFor(stem, dir),
            );
            if (decoded?.model === undefined) continue;
            const label = `${stem} decoded for ${range} (${decoded.event} from ${decoded.harness.nativeEvent})`;
            expect(typeof decoded.model.id, `${label}: a model has an id`).toBe("string");
            for (const part of ["id", "provider"] as const) {
              if (decoded.model[part] === undefined) continue;
              const id = `${decoded.event}.model.${part}` as EventFieldId;
              expect(producesField(fields, id), `${label}: ${id} where the range does not rate it`).toBe(true);
              expect(fields[id]?.sources ?? [], `${label}: ${id} from an undeclared source`).toContain(
                decoded.harness.nativeEvent,
              );
            }
          }
        }
      }

      // The reference directory's canonicals carry the model the audited range decodes.
      const audited = options.version ?? adapter.harness.recommendedRange;
      const mainCanonicals: Decoded[] = [];
      for (const name of fixtureNames) {
        const stem = name.slice(0, -".canonical.json".length);
        const canonical = loadFixtureFrom<Decoded>(join(options.fixturesDir, name));
        mainCanonicals.push(canonical);
        const input = join(options.fixturesDir, `${stem}.input.json`);
        if (!existsSync(input)) continue;
        const decoded = await decodeFor(
          loadFixtureFrom(input),
          audited,
          hintFor(stem, options.fixturesDir),
          canonical.harness.version,
        );
        if (decoded === undefined) continue;
        expect(decoded.model, `${name}: model as decoded for ${audited}`).toEqual(canonical.model);
      }

      // Each set's canonicals are its range's decode, whole.
      const sets: { range: string; canonicals: Decoded[] }[] = [{ range: audited, canonicals: mainCanonicals }];
      for (const expected of entries) {
        expect(
          Object.keys(modelSourcesOf(fieldsAt(expected.range))).length,
          `${expected.dir}: ${expected.range} rates a model field`,
        ).toBeGreaterThan(0);
        const stems = stemsIn(expected.dir, ".canonical.json");
        expect(stems.length, `${expected.dir} holds canonicals`).toBeGreaterThan(0);
        const canonicals: Decoded[] = [];
        for (const stem of stems) {
          const canonical = loadFixtureFrom<Decoded>(join(expected.dir, `${stem}.canonical.json`));
          // A canonical may decode another stem's input, as the same payload's other portable event.
          const inputStem = expected.inputs?.[stem] ?? stem;
          const inputDir = [expected.dir, expected.inputDir ?? options.fixturesDir, options.fixturesDir].find((dir) =>
            existsSync(join(dir, `${inputStem}.input.json`)),
          );
          expect(inputDir, `${stem}.canonical.json in ${expected.dir} has an input`).toBeDefined();
          const decoded = await decodeFor(
            loadFixtureFrom(join(inputDir!, `${inputStem}.input.json`)),
            expected.range,
            hintFor(stem, expected.dir) ?? hintFor(inputStem, inputDir!),
            expected.harnessVersion ?? canonical.harness.version,
          );
          expect(decoded, `${stem} decodes for ${expected.range}`).toBeDefined();
          const { raw: _raw, ...event } = decoded!;
          const compared =
            canonical.harness.version === undefined
              ? { ...event, harness: { ...event.harness, version: undefined } }
              : event;
          expect(JSON.parse(JSON.stringify(compared)), `${stem} decoded for ${expected.range}`).toEqual(canonical);
          canonicals.push(canonical);
        }
        sets.push({ range: expected.range, canonicals });
      }

      // A fixture for each rated cell (ADR-0027 decision 2) and each of its
      // sources: ONE canonical, of a set whose range reaches the rating's scope
      // and fills the field from that source, carrying the field on that
      // portable event from that native event.
      for (const scope of scopes) {
        const rated = Object.entries(fieldsAt(scope)).filter(
          ([id, entry]) => isModelField(id) && entry.level !== "unsupported",
        );
        for (const [id, entry] of rated) {
          const path = fieldPath(id as EventFieldId);
          const event = fieldEvent(id as EventFieldId);
          for (const source of entry.sources ?? []) {
            const backing = sets
              .filter(
                (set) =>
                  rangesIntersect(set.range, scope) && (modelSourcesOf(fieldsAt(set.range))[id] ?? []).includes(source),
              )
              .flatMap((set) => set.canonicals);
            expect(
              backing.some(
                (canonical) =>
                  canonical.event === event &&
                  canonical.harness.nativeEvent === source &&
                  readEventField(canonical, path) !== undefined,
              ),
              `${scope} rates ${id} from ${source}, but no canonical decoded for a range there carries ${path} on ${event} from ${source}`,
            ).toBe(true);
          }
        }
      }
    });

    it("backs every shell shape table entry with a fixture", () => {
      // Coverage from the TABLE side. The round-trip obligation above iterates
      // fixtures, so a new ShellShapes entry shipped without a shell-bearing
      // fixture was silently uncovered -- exactly the gap the obligation is
      // advertised to close. Case-insensitive name match, because adapters may
      // normalize tool names (OpenCode lowercases) and the testkit does not
      // see the normalizer.
      const shapes = adapter.shellShapes ?? {};
      const shellFixtureNames = new Set(
        fixtureNames
          .map(
            (name) =>
              loadFixtureFrom<{ tool?: { nativeName?: string; shell?: unknown } }>(join(options.fixturesDir, name))
                .tool,
          )
          .filter((tool) => tool?.shell !== undefined)
          .map((tool) => tool!.nativeName!.toLowerCase()),
      );
      const uncovered = Object.keys(shapes).filter((key) => !shellFixtureNames.has(key.toLowerCase()));
      expect(uncovered, `shape entries with no fixture: ${uncovered.join(", ")}`).toEqual([]);
    });

    it("re-derives the file view of every fixture through its codec", () => {
      // ADR-0026: wherever a canonical fixture advertises tool.file, the
      // adapter's file codec must exist and reproduce it from the fixture's own
      // input -- the same obligation the shell view carries, read side only.
      for (const name of fixtureNames) {
        const tool = loadFixtureFrom<{ tool?: { nativeName: string; input: unknown; file?: unknown } }>(
          join(options.fixturesDir, name),
        ).tool;
        if (tool?.file === undefined) continue;
        expect(adapter.fileCodec, `${name} has tool.file but adapter has no file codec`).toBeDefined();
        expect(
          adapter.fileCodec!.classify(tool.nativeName, tool.input),
          `${name}: codec does not classify its own fixture`,
        ).toEqual(tool.file);
      }
    });

    it("backs every file shape table entry with a fixture", () => {
      // Table-side coverage, as for shell shapes: an entry with no fixture
      // carrying the view is a claim nothing checks.
      const covered = new Set(
        fixtureNames
          .map(
            (name) =>
              loadFixtureFrom<{ tool?: { nativeName?: string; file?: unknown } }>(join(options.fixturesDir, name)).tool,
          )
          .filter((tool) => tool?.file !== undefined)
          .map((tool) => tool!.nativeName!.toLowerCase()),
      );
      const uncovered = Object.keys(adapter.fileShapes ?? {}).filter((key) => !covered.has(key.toLowerCase()));
      expect(uncovered, `file shape entries with no fixture: ${uncovered.join(", ")}`).toEqual([]);
    });

    it("keeps its harness metadata consistent with its profiles and fixtures", () => {
      const meta = adapter.harness;
      // fixtureDir pins the one name that was previously derived from nothing.
      expect(basename(options.fixturesDir), "fixturesDir basename must equal harness.fixtureDir").toBe(meta.fixtureDir);
      // recommendedRange must resolve cleanly (i.e. be a subset of profile
      // coverage) -- HN203 here means the recommendation outruns the evidence.
      const atRecommended = adapter.capabilities({
        id: adapter.id,
        version: meta.recommendedRange,
        delivery: options.delivery ?? "project",
        output: ".",
      });
      expect(
        atRecommended.diagnostics.map((d) => d.code),
        `recommendedRange ${meta.recommendedRange} must resolve without diagnostics`,
      ).toEqual([]);
      expect(
        rangeCoversVersion(meta.recommendedRange, meta.referenceVersion),
        `referenceVersion ${meta.referenceVersion} must satisfy recommendedRange`,
      ).toBe(true);
      // The build tests exercise referenceVersion; it must be a captured
      // build, not an inferred one.
      const records = resolved.profilesUsed.flatMap((profile) => profile.source.validatedOn);
      expect(
        records.some((r) => r.version === meta.referenceVersion && r.method === "captured"),
        `referenceVersion ${meta.referenceVersion} needs a captured validatedOn record`,
      ).toBe(true);
    });

    it("claims validation only for versions inside some profile range", () => {
      for (const profile of resolved.profilesUsed) {
        for (const record of profile.source.validatedOn) {
          expect(
            adapter.supportedHarnessVersions().some((range) => rangeCoversVersion(range, record.version)),
            `validatedOn ${record.version} (${record.method}) falls outside every profile range`,
          ).toBe(true);
        }
      }
    });

    // ctx.plugin.root is resolved from where hookRuntimePath says the runtime is
    // (ADR-0020); if compile() put it anywhere else, every hook would be handed
    // a path to some other directory, and nothing else would notice.
    it("places the hook runtime where hookRuntimePath says, on every delivery", async () => {
      if (adapter.hookRuntimePath === undefined) return;
      const event = observedEvents[0];
      if (event === undefined) return;
      const { ir } = buildPluginIR(definePlugin({ name: "contract", hooks: [hook(event, { id: "h", run() {} })] }));
      const bundle = { code: "// contract runtime\n" };
      // A delivery may be established on only part of the adapter's range
      // (Codex plugin hooks start at 0.153), so each is audited at the first
      // range the adapter itself declares that compiles it.
      const ranges = [
        ...new Set([
          options.version ?? adapter.harness.recommendedRange,
          ...(adapter.agentPluginProjector?.profiles ?? []).map((profile) => profile.range),
          ...adapter.supportedHarnessVersions(),
        ]),
      ];
      for (const delivery of adapter.supportedDeliveries()) {
        let artifacts: Awaited<ReturnType<HarnessAdapter["compile"]>> | undefined;
        for (const version of ranges) {
          try {
            const target = { id: adapter.id, version, delivery, output: "." };
            artifacts = await adapter.compile(ir!, target, bundle, { runtime: DEFAULT_RUNTIME });
            break;
          } catch {
            // Not established at this range; try the next.
          }
        }
        expect(artifacts, `${delivery} compiles at no declared range`).toBeDefined();
        const runtimes = artifacts!.filter((artifact) => artifact.contents === bundle.code).map((a) => a.path);
        expect(runtimes, delivery).toEqual([adapter.hookRuntimePath(delivery)]);
      }
    });

    it("declares how its artifact is executed", () => {
      // shimExecution decides whether a bundled CLI main guard is a hazard
      // (HN502) and whether process.execPath is the host rather than Node.
      expect(["command", "module"]).toContain(adapter.shimExecution);
      expect(adapter.supportedDeliveries().length).toBeGreaterThan(0);
    });
  });
}
