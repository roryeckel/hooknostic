import {
  AGENT_PLUGIN_COMPONENT_IDS,
  AGENT_PLUGIN_HOOK_EVENTS,
  type AgentPluginComponentId,
} from "@hooknostic/agent-plugin";
import type { AdapterRegistry, Diagnostic } from "@hooknostic/core";
import {
  directAgentPluginCounterexample,
  formatDiagnostics,
  mcpIdentityApplies,
  profileFieldsFor,
  resolveAgentPluginProjection,
  resolveDirectAgentPlugin,
  resolveSessionBridge,
  resolveTargetAdapter,
  sessionBridgeCounterexample,
} from "@hooknostic/core";
import { standardCapabilities, standardEvents, standardFields } from "@hooknostic/runtime";
import type { AgentPluginsTargetConfig, CapabilityId, EventFieldId } from "@hooknostic/sdk";
import { ALL_CAPABILITY_IDS, ALL_EVENT_FIELD_IDS, isCapabilityId, isEventFieldId } from "@hooknostic/sdk";

import type { CommandIO } from "./check.js";

export interface InspectCommandOptions {
  target: string;
  delivery?: "project" | "package";
  capability?: string;
  component?: string;
  /** An optional event field id (ADR-0027). */
  field?: string;
  /** Harness version range to resolve; defaults to the adapter's first validated range. */
  version?: string;
  json?: boolean;
  registry: AdapterRegistry;
  io: CommandIO;
}

/**
 * Report an `inspect` failure and answer 2. Diagnostics, when given, print
 * through the diagnostics printer as `check` prints them (#208).
 */
export function inspectFailure(
  options: { json?: boolean; io: CommandIO },
  errors: string[],
  diagnostics?: Diagnostic[],
): number {
  if (options.json)
    options.io.stdout(
      JSON.stringify(
        { schemaVersion: 1, command: "inspect", ok: false, errors, ...(diagnostics ? { diagnostics } : {}) },
        null,
        2,
      ),
    );
  else if (diagnostics) options.io.stderr(formatDiagnostics(diagnostics));
  else for (const message of errors) options.io.stderr(message);
  return 2;
}

/** Explain what can be encoded without consulting a harness registry. */
export function inspectStandard(
  target: string,
  config: AgentPluginsTargetConfig,
  flags: Record<string, unknown>,
  options: { json?: boolean; io: CommandIO },
): number {
  if (flags["version"] !== undefined || flags["delivery"] !== undefined || flags["component"] !== undefined)
    return inspectFailure(options, ["--version, --delivery and native --component ratings require a harness target."]);
  const capability = flags["capability"];
  const field = flags["field"];
  if (field !== undefined && capability !== undefined)
    return inspectFailure(options, ["--capability and --field are mutually exclusive."]);
  if (typeof field === "string" && !isEventFieldId(field))
    return inspectFailure(options, [`Unknown field "${field}".`]);
  if (typeof capability === "string" && !isCapabilityId(capability))
    return inspectFailure(options, [`Unknown capability "${capability}".`]);
  const encodings =
    typeof field === "string"
      ? { [field]: standardFields.has(field as EventFieldId) ? "exact" : "unsupported" }
      : Object.fromEntries(
          ALL_CAPABILITY_IDS.filter((id) => capability === undefined || id === capability).map((id) => [
            id,
            standardCapabilities[id] ?? "unsupported",
          ]),
        );
  const mappings = [
    {
      event: "session.start",
      wire: standardEvents["session.start"],
      section: "§7.3.4",
      boundary: "New root session only; additional_context",
    },
    {
      event: "prompt.before",
      wire: standardEvents["prompt.before"],
      section: "§7.3.5",
      boundary: "External user submission; additional_context or deny with reason",
    },
    {
      event: "tool.before",
      wire: standardEvents["tool.before"],
      section: "§7.3.6",
      boundary:
        "Pending call after transformations; deny with reason. Optional tool.profile; guards must be unfiltered",
    },
    {
      event: "tool.after",
      wire: standardEvents["tool.after"],
      section: "§7.3.7",
      boundary:
        "Completed result including reported failure; additional_context. Optional tool.profile; names are client-specific",
    },
    {
      event: "turn.stop",
      wire: standardEvents["turn.stop"],
      section: "§7.3.8",
      boundary:
        "Normal root response; continuationActive tells whether this is already a continuation. Request one more turn with a reason, subject to client limits",
    },
  ];
  const summary = `Agent Plugins ${config.specVersion}: wire encoding only; agent compatibility: not checked`;
  if (options.json)
    options.io.stdout(
      JSON.stringify(
        {
          schemaVersion: 2,
          command: "inspect",
          ok: true,
          target,
          format: config.format,
          specVersion: config.specVersion,
          agentCompatibility: "not checked",
          mappings,
          encodings,
        },
        null,
        2,
      ),
    );
  else {
    options.io.stdout(summary);
    for (const row of mappings) options.io.stdout(`${row.event} → ${row.wire} (${row.section}): ${row.boundary}`);
    for (const [id, support] of Object.entries(encodings)) options.io.stdout(`  ${id}: ${support}`);
  }
  return 0;
}

/**
 * `hooknostic inspect <target>` — why does this adapter map a capability or
 * event the way it does? Renders the adapter-owned capability matrix with
 * rationale and provenance-bearing version ranges.
 */
export async function runInspect(options: InspectCommandOptions): Promise<number> {
  const errors: string[] = [];
  let adapter = Object.hasOwn(options.registry, options.target) ? options.registry[options.target] : undefined;
  if (!adapter) {
    errors.push(`unknown target "${options.target}"; available: ${Object.keys(options.registry).join(", ")}`);
    return inspectFailure(options, errors);
  }
  if (options.capability !== undefined && !isCapabilityId(options.capability)) {
    errors.push(
      `unknown capability "${options.capability}"; run \`hooknostic inspect ${options.target}\` without --capability to list valid capability IDs.`,
    );
    return inspectFailure(options, errors);
  }
  const hookEvent = AGENT_PLUGIN_HOOK_EVENTS.find((event) => options.component === `agent-plugin.hooks.${event}`);
  if (
    options.component !== undefined &&
    !hookEvent &&
    !AGENT_PLUGIN_COMPONENT_IDS.includes(options.component as AgentPluginComponentId)
  ) {
    errors.push(
      `unknown component "${options.component}"; valid Agent Plugin component IDs: ${[...AGENT_PLUGIN_COMPONENT_IDS, ...AGENT_PLUGIN_HOOK_EVENTS.map((event) => `agent-plugin.hooks.${event}`)].join(", ")}.`,
    );
    return inspectFailure(options, errors);
  }
  if (options.field !== undefined && !isEventFieldId(options.field)) {
    errors.push(
      `unknown field "${options.field}"; fields are named <event>.<path>, such as turn.stop.lastMessage or tool.before.correlation.toolCallId.`,
    );
    return inspectFailure(options, errors);
  }
  if ([options.capability, options.component, options.field].filter((value) => value !== undefined).length > 1) {
    errors.push("--capability, --component and --field are mutually exclusive.");
    return inspectFailure(options, errors);
  }

  // Default to the RECOMMENDED range, not the widest validated one: without
  // --version this command should answer for the range users are told to
  // target, which can be deliberately narrower than the validated union.
  const version = options.version ?? adapter.harness.recommendedRange;
  const selected = resolveTargetAdapter(adapter, {
    id: options.target,
    version,
    delivery: options.delivery ?? "project",
    output: ".",
  });
  if (!selected.adapter) {
    errors.push(...selected.diagnostics.map((d) => `${d.code}: ${d.message}`));
    return inspectFailure(options, errors);
  }
  adapter = selected.adapter;
  // A declared statement applies only within the range its evidence covers
  // (ADR-0032), judged on the resolved adapter, whose declaration is printed.
  const mcpIdentityHolds = adapter.mcpIdentity === undefined || mcpIdentityApplies(adapter.mcpIdentity, version);
  const resolved = adapter.capabilities({
    id: adapter.id,
    version,
    delivery: "project",
    output: ".",
  });
  if (!resolved.matrix) {
    for (const diagnostic of resolved.diagnostics) {
      errors.push(`${diagnostic.code}: ${diagnostic.message}`);
    }
    return inspectFailure(options, errors);
  }

  // A range that spans several profiles resolves each cell to the least capable
  // of them, so a capability newer builds support reads as unsupported, with no
  // rationale. Where the profiles disagree, say what each one rates: that names
  // the range to narrow --version to. Only here, in what inspect prints; the
  // resolution itself is unchanged.
  //
  // A field is shown as each profile rates it for this range's builds in it
  // (profileFieldsFor), never as the profile rates its own builds: a rating
  // scoped to part of a profile (ADR-0049) the range leaves is unsupported
  // here, and `ratedOnlyFor` names the stable builds it holds for instead.
  type ProfileLevel = { range: string; level: string; ratedOnlyFor?: { level: string; builds: string } };
  type Profile = (typeof resolved.profilesUsed)[number];
  const byProfile = (
    entryOf: (profile: Profile) => { level: string } | undefined,
    ownOf?: (profile: Profile) => { level: string; range?: string } | undefined,
  ): { byProfile?: ProfileLevel[] } => {
    if (resolved.profilesUsed.length < 2) return {};
    const levels = resolved.profilesUsed.map((profile): ProfileLevel => {
      const level = entryOf(profile)?.level ?? "unsupported";
      const own = ownOf?.(profile);
      return {
        range: profile.range,
        level,
        ...(own !== undefined && own.level !== level
          ? { ratedOnlyFor: { level: own.level, builds: own.range ?? profile.range } }
          : {}),
      };
    });
    return new Set(levels.map((entry) => entry.level)).size > 1 || levels.some((entry) => entry.ratedOnlyFor)
      ? { byProfile: levels }
      : {};
  };
  const profileNote = (row: { byProfile?: ProfileLevel[] }) =>
    row.byProfile === undefined
      ? ""
      : `\n             by profile: ${row.byProfile
          .map(
            (entry) =>
              `${entry.range} ${entry.level}${
                entry.ratedOnlyFor === undefined
                  ? ""
                  : ` (${entry.ratedOnlyFor.level} only for stable builds in ${entry.ratedOnlyFor.builds})`
              }`,
          )
          .join("; ")}`;

  const single = options.capability ?? options.component ?? options.field;
  const ids: CapabilityId[] =
    options.capability !== undefined ? [options.capability] : single !== undefined ? [] : [...ALL_CAPABILITY_IDS];
  const fieldIds: EventFieldId[] =
    options.field !== undefined
      ? [options.field as EventFieldId]
      : single !== undefined
        ? []
        : [...ALL_EVENT_FIELD_IDS];
  const fieldRows = fieldIds.map((id) => {
    const entry = resolved.fields?.[id];
    return {
      field: id,
      level: entry?.level ?? "unsupported",
      ...(entry?.rationale !== undefined ? { rationale: entry.rationale } : {}),
      // The native events whose payload fills a model field (ADR-0049), as
      // emitted in harness.nativeEvent: what dispatch accepts a stated model from.
      ...(entry?.sources !== undefined && entry.level !== "unsupported" ? { sources: [...entry.sources] } : {}),
      // A rating scoped within its profile: the builds it holds for (ADR-0049).
      ...(entry?.range !== undefined && entry.level !== "unsupported" ? { ratedFor: entry.range } : {}),
      ...byProfile(
        (profile) => profileFieldsFor(profile, version)[id],
        (profile) => profile.fields?.[id],
      ),
    };
  });

  const rows = ids.map((id) => {
    const entry = resolved.matrix![id];
    return {
      capability: id,
      level: entry?.level ?? "unsupported",
      ...(entry?.rationale !== undefined ? { rationale: entry.rationale } : {}),
      ...byProfile((profile) => profile.matrix[id]),
    };
  });
  const projector =
    options.delivery === "project"
      ? adapter.projectComponentProfiles
        ? { profiles: adapter.projectComponentProfiles }
        : undefined
      : adapter.agentPluginProjector;
  const projection =
    !hookEvent && options.capability === undefined && options.field === undefined && projector
      ? resolveAgentPluginProjection(
          {
            id: adapter.id,
            version,
            delivery: adapter.supportedDeliveries()[0] ?? "project",
            output: ".",
          },
          projector,
        )
      : undefined;
  if (projection && !projection.matrix) {
    for (const diagnostic of projection.diagnostics) {
      errors.push(`${diagnostic.code}: ${diagnostic.message}`);
    }
    return inspectFailure(options, errors);
  }
  const componentIds: AgentPluginComponentId[] =
    options.component === undefined
      ? single === undefined
        ? [...AGENT_PLUGIN_COMPONENT_IDS]
        : []
      : hookEvent
        ? []
        : [options.component as AgentPluginComponentId];
  const componentRows = componentIds.map((id) => {
    const entry = projection?.matrix?.[id];
    return {
      component: id,
      level: entry?.level ?? "unsupported",
      ...(entry?.rationale === undefined ? {} : { rationale: entry.rationale }),
      ...(entry?.omission === undefined
        ? {}
        : { omission: { ...entry.omission, id: `${adapter.id}:${entry.omission.id}` } }),
      ...(entry?.deviations === undefined
        ? {}
        : { deviations: entry.deviations.map((deviation) => ({ ...deviation, id: `${adapter.id}:${deviation.id}` })) }),
      ...(entry?.degradations === undefined
        ? {}
        : {
            degradations: entry.degradations.map((degradation) => ({
              ...degradation,
              id: `${adapter.id}:${degradation.id}`,
            })),
          }),
    };
  });

  const direct = options.delivery === "project" ? undefined : resolveDirectAgentPlugin(adapter, version);
  const hookRows = (
    hookEvent
      ? [hookEvent]
      : single === undefined &&
          (adapter.directAgentPlugin || adapter.directAgentPluginControl || adapter.sessionBridge) &&
          options.delivery !== "project"
        ? AGENT_PLUGIN_HOOK_EVENTS
        : []
  ).map((event) => {
    const component = `agent-plugin.hooks.${event}`;
    const bridge = options.delivery === "project" ? undefined : resolveSessionBridge(adapter, version, event);
    const discovery =
      options.delivery === "project" || direct ? undefined : directAgentPluginCounterexample(adapter, version, [event]);
    const explain = (rationale: string) =>
      discovery
        ? { rationale: `${rationale} ${discovery.rationale}`, directCounterEvidence: discovery.directCounterEvidence }
        : { rationale };
    if (bridge)
      return {
        component,
        level: "emulated",
        ...explain(
          `Translated Agent Plugins ${bridge.specVersion} with ${bridge.optIn}. ${bridge.scope} ${bridge.profile.scope} Requires a named package build; checkAgainst requires direct consumption. Native entry hooks verified alongside: ${bridge.nativeEvidence ? bridge.profile.nativeCompanion!.events.join(", ") : "none"}.`,
        ),
        ...(bridge.requiresUniquePluginName && { requiresUniquePluginName: true }),
        ...(event === "Stop" && { maxConsecutiveContinuations: 1 }),
        evidence: bridge.evidence,
        ...(bridge.nativeEvidence && { nativeEvidence: bridge.nativeEvidence }),
      };
    if (direct?.profile.events.includes(event)) {
      const nativeCompanions = direct.nativeCompanions.filter((group) => group.portableEvents.includes(event));
      const combinations = nativeCompanions.map(({ events, portableEvents, requires, requiresNative, scope }) => {
        const required = [requires, ...(requiresNative ?? []).map((event) => `native ${event}`)].filter(Boolean);
        const condition = required.length ? ` (${required.join(" and ")} required)` : "";
        return `${events.join(", ")} alongside ${portableEvents.join(", ")}${condition}${scope ? `: ${scope}` : ""}`;
      });
      return {
        component,
        level: "exact",
        rationale: `Direct Agent Plugins ${direct.profile.specVersion} under these conditions: ${direct.profile.scope}. Verified native combinations: ${combinations.join("; ") || "none"}. Run check to verify the package.`,
        evidence: direct.evidence,
        nativeCompanions,
      };
    }
    if (direct?.generatedEvidence && direct.profile.generatedOnly?.events.includes(event))
      return {
        component,
        level: "unsupported",
        rationale: `No verified authored ${event} route. ${direct.profile.scope}. ${direct.profile.generatedOnly.scope}`,
        generatedEvidence: direct.generatedEvidence,
      };
    const control = options.delivery === "project" ? undefined : sessionBridgeCounterexample(adapter, version, event);
    return {
      component,
      level: "unsupported",
      ...explain(
        control?.rationale ??
          `No verified ${adapter.sessionBridge ? "direct or translated" : "direct"} ${event} route for this delivery and version range.`,
      ),
      ...(control && { counterEvidence: control.counterEvidence }),
    };
  });

  if (options.json) {
    options.io.stdout(
      JSON.stringify(
        {
          schemaVersion: 2,
          command: "inspect",
          target: adapter.id,
          delivery: options.delivery ?? "package",
          adapterVersion: adapter.adapterVersion,
          harness: adapter.harness,
          version,
          profiles: resolved.profilesUsed.map((p) => ({
            range: p.range,
            source: p.source,
          })),
          capabilities: rows,
          fields: fieldRows,
          // Not a capability: it varies per call and host (ADR-0029). Null where an adapter declares none.
          shellDialect: adapter.shellDialect ?? null,
          // Likewise per call (ADR-0032). Null where the classifier alone decides;
          // `applies` says whether the requested range is within the declared one.
          mcpIdentity: adapter.mcpIdentity === undefined ? null : { ...adapter.mcpIdentity, applies: mcpIdentityHolds },
          // Where tool.cwd comes from (ADR-0045); whether this range produces it is its field rating.
          toolCwd:
            adapter.toolCwd === undefined
              ? null
              : {
                  source: adapter.toolCwd.source,
                  rationale: adapter.toolCwd.rationale,
                  evidence: adapter.toolCwd.evidence,
                },
          components: [...componentRows, ...hookRows],
          projectionProfiles: projection?.profilesUsed ?? [],
        },
        null,
        2,
      ),
    );
    return 0;
  }

  options.io.stdout(`${adapter.id} (adapter ${adapter.adapterVersion}) — harness range ${version}`);
  for (const profile of resolved.profilesUsed) {
    options.io.stdout(`profile ${profile.range}${profile.source ? ` (validated ${profile.source.date})` : ""}`);
  }
  options.io.stdout("");
  for (const row of rows) {
    options.io.stdout(
      `${row.level.padEnd(12)} ${row.capability}${row.rationale ? `\n             ${row.rationale}` : ""}${profileNote(row)}`,
    );
  }
  // Fields the decoder never sets are the majority, so a full listing names only
  // what is produced; asking for one field answers for it either way.
  const shownFields = options.field !== undefined ? fieldRows : fieldRows.filter((row) => row.level !== "unsupported");
  if (fieldIds.length > 0) {
    options.io.stdout("");
    for (const row of shownFields) {
      options.io.stdout(
        `${row.level.padEnd(12)} ${row.field}${row.rationale ? `\n             ${row.rationale}` : ""}${
          row.sources === undefined ? "" : `\n             from native events: ${row.sources.join(", ") || "none"}`
        }${row.ratedFor === undefined ? "" : `\n             rated for builds ${row.ratedFor}`}${profileNote(row)}`,
      );
    }
    if (options.field === undefined) options.io.stdout("Other optional event fields are never produced (ADR-0027).");
  }
  // Where tool.shell.dialect comes from on this target, and why it can be absent
  // (ADR-0029). It varies per call and host, so it is stated, not rated.
  if (single === undefined && adapter.shellDialect !== undefined) {
    const { source, rationale, evidence } = adapter.shellDialect;
    options.io.stdout("");
    options.io.stdout(`${source.padEnd(12)} tool.shell.dialect source\n             ${rationale} (${evidence})`);
  }
  // Where tool.mcp's split comes from (ADR-0032), where the adapter declares it.
  if (single === undefined && adapter.mcpIdentity !== undefined) {
    const { source, events, range, rationale, evidence } = adapter.mcpIdentity;
    options.io.stdout("");
    if (!mcpIdentityHolds) {
      options.io.stdout(
        `${"none".padEnd(12)} tool.mcp source (outside ${range})\n             The harness states an MCP identity only for ${range}. (${evidence})`,
      );
    } else {
      const where = source === "statement" && events !== undefined ? ` (stated on ${events.join(", ")})` : "";
      options.io.stdout(`${source.padEnd(12)} tool.mcp source${where}\n             ${rationale} (${evidence})`);
    }
  }
  // Where tool.cwd comes from on this target (ADR-0045); its field ratings above
  // say whether this range produces it.
  if (single === undefined && adapter.toolCwd !== undefined) {
    const { source, rationale, evidence } = adapter.toolCwd;
    options.io.stdout("");
    options.io.stdout(`${source.padEnd(12)} tool.cwd source\n             ${rationale} (${evidence})`);
  }
  for (const row of hookRows)
    options.io.stdout(`${row.level.padEnd(12)} ${row.component}\n             ${row.rationale}`);
  if (componentRows.length > 0) {
    options.io.stdout("");
    for (const row of componentRows) {
      options.io.stdout(
        `${row.level.padEnd(12)} ${row.component}${row.rationale ? `\n             ${row.rationale}` : ""}`,
      );
      for (const deviation of row.deviations ?? []) {
        options.io.stdout(`             deviation ${deviation.id}: ${deviation.summary} (${deviation.evidence})`);
      }
      if (row.omission !== undefined)
        options.io.stdout(
          `             omission ${row.omission.id}: ${row.omission.summary} (${row.omission.evidence})`,
        );
      for (const degradation of row.degradations ?? []) {
        options.io.stdout(
          `             degradation ${degradation.id}: ${degradation.summary} (${degradation.evidence})`,
        );
      }
    }
  }
  return 0;
}
