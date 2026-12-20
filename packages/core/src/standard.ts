import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

import semver from "semver";

import {
  type AgentPluginFile,
  type AgentPluginHookEvent,
  type AgentPluginPackage,
  type AgentPluginPackageV1_1,
  serializeAgentPlugin,
} from "@hooknostic/agent-plugin";
import { standardCapabilities, standardEvents } from "@hooknostic/runtime";
import type { AgentPluginsTargetConfig, CapabilityId, HooknosticConfig, SupportLevel } from "@hooknostic/sdk";
import { hookAppliesToTarget, observeCapability } from "@hooknostic/sdk";

import {
  type AdapterRegistry,
  type DirectAgentPluginProfile,
  registeredAdapter,
  resolveTargetAdapter,
  targetSpecFromConfig,
} from "./adapter.js";
import type { CapabilityResolution, TargetAnalysis } from "./analysis.js";
import { type Diagnostic, hasFatal } from "./diagnostics.js";
import type { PluginIR } from "./ir.js";
import { dispatcherRuntimePolicy, effectiveCompatibility, effectiveRuntime } from "./policy.js";
import { covers, reaches, readingOf, targetSpans } from "./version-spans.js";

export const STANDARD_RUNTIME = "runtime/hooknostic.mjs";

/** A format target describes wire encodings, never an installed client or adapter. */
export interface StandardIdentity {
  format: "agent-plugins";
  specVersion: "1.1.0";
  adapter?: never;
  requestedVersion?: never;
}

export interface StandardPlan {
  groups: { event: AgentPluginHookEvent; hookIds: string[]; pointer: string }[];
  authored: { event: AgentPluginHookEvent; pointer: string; command: string }[];
  requirements: CapabilityResolution[];
  clients: {
    target: string;
    adapter: string;
    requestedVersion: string;
    route: "unavailable" | "direct";
    scope?: string;
    evidence?: DirectAgentPluginProfile["validatedOn"];
    problems?: string[];
  }[];
  contentDigest?: string;
  externalCommands: string[];
  node?: string;
}

export function standardPlan(
  ir: PluginIR,
  config: HooknosticConfig,
  analysis: TargetAnalysis,
  source?: AgentPluginPackage,
): StandardPlan {
  const id = analysis.target;
  const byEvent = new Map<AgentPluginHookEvent, string[]>();
  for (const hook of ir.hooks) {
    if (!hookAppliesToTarget(hook, id) || !Object.hasOwn(standardEvents, hook.event)) continue;
    const event = standardEvents[hook.event as keyof typeof standardEvents];
    const ids = byEvent.get(event) ?? [];
    ids.push(hook.id);
    byEvent.set(event, ids);
  }
  const authored = (source?.specVersion === "1.1.0" ? (source.hooks ?? []) : []).map(({ event, index, handler }) => ({
    event,
    pointer: `hooks.json#/hooks/${event}/${index}`,
    command: handler.command,
  }));
  const external = new Set(authored.map((h) => h.command).filter((command) => !command.startsWith("./")));
  if (byEvent.size) external.add("node");
  return {
    groups: [...byEvent].map(([event, hookIds]) => ({
      event,
      hookIds,
      pointer: `hooks.json#/hooks/${event}/${authored.filter((row) => row.event === event).length}`,
    })),
    authored,
    requirements: analysis.resolutions,
    clients: (config.targets[id]!.checkAgainst ?? []).flatMap((target) => {
      const client = Object.hasOwn(config.targets, target) ? config.targets[target] : undefined;
      return client?.delivery === "package"
        ? [
            {
              target,
              adapter: client.adapter ?? target,
              requestedVersion: client.version,
              route: "unavailable" as const,
            },
          ]
        : [];
    }),
    externalCommands: [...external],
    ...(byEvent.size ? { node: "^22.22.2 || ^24.15.0 || >=26.0.0" } : {}),
  };
}

// Resolve only the implementation for the referenced package. Never compile
// that target or borrow its native version range, matrix or hook selection.
function directRoute(config: HooknosticConfig, name: string, adapters: AdapterRegistry) {
  const target = config.targets[name]!;
  if (target.delivery !== "package" || !semver.validRange(target.version)) return;
  const registered = registeredAdapter(adapters, target.adapter ?? name);
  if (!registered) return;
  const selected = resolveTargetAdapter(registered, targetSpecFromConfig(name, target));
  const profile = selected.adapter?.directAgentPlugin;
  if (hasFatal(selected.diagnostics) || profile?.specVersion !== "1.1.0") return;
  const reading = readingOf(target.version);
  const requested = targetSpans(target.version, reading);
  const evidence = profile.validatedOn.filter(
    (record) => semver.valid(record.version) && reaches(requested, targetSpans(record.version, reading)),
  );
  if (
    !evidence.length ||
    !covers(
      requested,
      evidence.flatMap((record) => targetSpans(record.version, reading)),
    )
  )
    return;
  return { profile, evidence };
}

export function checkStandardClients(
  plan: StandardPlan,
  source: AgentPluginPackageV1_1,
  config: HooknosticConfig,
  target: string,
  adapters: AdapterRegistry,
): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  for (const client of plan.clients) {
    // Analysis has already required a route over the entire range.
    const { profile, evidence } = directRoute(config, client.target, adapters)!;
    client.scope = profile.scope;
    client.evidence = evidence;
    const problems = (source.hooks ?? []).flatMap(({ event, index }) =>
      profile.events.includes(event)
        ? []
        : [`hooks.json#/hooks/${event}/${index}: no verified direct ${event} execution and result handling.`],
    );
    problems.push(...profile.problems(source));
    if (!problems.length) client.route = "direct";
    else client.problems = problems;
    for (const problem of problems)
      diagnostics.push({
        code: "HN205",
        severity: "error",
        target,
        message: `Agent Plugins ${source.specVersion} on "${client.target}" (${client.adapter} ${client.requestedVersion}): ${problem}`,
      });
  }
  return diagnostics;
}

/** No compatibility floor or field acceptance can create a missing channel. */
export function analyzeStandard(
  target: string,
  format: AgentPluginsTargetConfig,
  ir: PluginIR,
  config: HooknosticConfig,
  adapters: AdapterRegistry,
): TargetAnalysis {
  const diagnostics: Diagnostic[] = [];
  const resolutions: CapabilityResolution[] = [];
  const counts: Record<SupportLevel, number> = { exact: 0, emulated: 0, approximate: 0, unsupported: 0 };
  const fields: TargetAnalysis["fields"] = [];
  const { optionalUnavailable } = effectiveCompatibility(config, target);
  for (const hook of ir.hooks) {
    if (!hookAppliesToTarget(hook, target)) continue;
    const at = { hookId: hook.id, event: hook.event, target };
    const record = (capability: CapabilityId, requested: CapabilityResolution["requested"]) => {
      const support = standardCapabilities[capability] ?? "unsupported";
      counts[support]++;
      resolutions.push({ hookId: hook.id, capability, requested, support });
      if (support !== "unsupported" || (requested === "optional" && optionalUnavailable === "silent")) return;
      diagnostics.push({
        ...at,
        capability,
        support,
        ...(requested === "observe" ? {} : { requested }),
        code: requested === "observe" ? "HN202" : requested === "required" ? "HN201" : "HN102",
        severity: requested === "optional" && optionalUnavailable !== "silent" ? optionalUnavailable : "error",
        message: `Cannot export "${capability}" for hook "${hook.id}" to Agent Plugins ${format.specVersion}.`,
        remediation:
          requested === "optional"
            ? "Feature-detect with ctx.capabilities.has()."
            : "Scope the hook to a target that can represent it.",
      });
    };
    record(observeCapability(hook.event), "observe");
    for (const [capability, requested] of Object.entries(hook.capabilities))
      record(capability as CapabilityId, requested);
    for (const field of hook.fields ?? []) {
      fields.push({ id: `agent-plugins:${field}`, hookId: hook.id, field, support: "unsupported", accepted: false });
      diagnostics.push({
        ...at,
        field,
        code: "HN108",
        severity: "error",
        support: "unsupported",
        message: `Agent Plugins ${format.specVersion} cannot supply "${field}" to "${hook.id}".`,
      });
    }
  }
  const receivesPackage =
    config.components?.root !== undefined && (config.components.targets?.includes(target) ?? true);
  if (
    receivesPackage &&
    (config.components?.runtimePackage || Object.keys(config.components?.mcpEnvironment ?? {}).length)
  )
    diagnostics.push({
      target,
      code: "HN205",
      severity: "error",
      message:
        "A standard package cannot install runtimePackage or forward native mcpEnvironment settings. Use components.materialize for bundled dependencies.",
    });
  if (!receivesPackage && !resolutions.length)
    diagnostics.push({
      target,
      code: "HN501",
      severity: "error",
      message: `"${target}" has no applicable hooks or source package to export.`,
    });
  for (const name of format.checkAgainst ?? []) {
    const client = Object.hasOwn(config.targets, name) ? config.targets[name] : undefined;
    if (client?.delivery !== "package") {
      diagnostics.push({
        target,
        code: "HN501",
        severity: "error",
        message: `checkAgainst "${name}" must name a configured native package target.`,
      });
    } else if (!directRoute(config, name, adapters)) {
      diagnostics.push({
        target,
        code: "HN205",
        severity: "error",
        message: `No verified direct Agent Plugins ${format.specVersion} route for "${name}" over ${client.version}.`,
        remediation:
          "Select a package client and range with direct evidence for every build. Native compatibility applies only to the native output.",
      });
    }
  }
  return {
    target,
    format: format.format,
    specVersion: format.specVersion,
    ok: !hasFatal(diagnostics),
    diagnostics,
    resolutions,
    counts,
    fields,
  };
}

export function standardArtifacts(
  plan: StandardPlan,
  source: AgentPluginPackage | undefined,
  entry: PluginIR | undefined,
  runtime: string | undefined,
  materialized: AgentPluginFile[],
  deferredCommandRoots: readonly string[] = [],
) {
  const additionalFiles = [...materialized];
  if (runtime !== undefined)
    additionalFiles.push({ path: STANDARD_RUNTIME, contents: Buffer.from(runtime), mode: 0o644 });
  return serializeAgentPlugin({
    ...(entry ? { entry } : {}),
    ...(source ? { source } : {}),
    additionalFiles,
    materializedPaths: new Set(materialized.map((file) => file.path)),
    deferredCommandRoots,
    append: plan.groups.map(({ event }) => ({
      event,
      handler: { command: "node", args: [`\${PLUGIN_ROOT}/${STANDARD_RUNTIME}`, event] },
    })),
  });
}

/** The CLI prebundles the shim beside its chunks. The workspace uses the runtime source. */
export function standardEntry(config: HooknosticConfig, id: string, entry: string) {
  const shipped = fileURLToPath(new URL("./shims/agent-plugins.mjs", import.meta.url));
  const shim = existsSync(shipped)
    ? shipped
    : fileURLToPath(new URL("../../runtime/src/agent-plugins.ts", import.meta.url));
  const specifier = (path: string) => JSON.stringify(path.replaceAll("\\", "/"));
  const policy = dispatcherRuntimePolicy(effectiveRuntime(config));
  return `import { pluginRootFrom, runStandardCommand } from ${specifier(shim)};
await runStandardCommand(() => import(${specifier(entry)}), {
  targetId: ${JSON.stringify(id)},
  policy: ${JSON.stringify(policy)},
  pluginRoot: pluginRootFrom(import.meta.url, "..")
});`;
}
