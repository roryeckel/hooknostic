import { existsSync } from "node:fs";
import { win32 } from "node:path";
import { fileURLToPath } from "node:url";

import semver from "semver";

import {
  type AgentPluginFile,
  type AgentPluginHookDeclaration,
  type AgentPluginHookEvent,
  type AgentPluginPackage,
  type AgentPluginPackageV1_1,
  PLUGIN_DATA_PLACEHOLDER,
  PLUGIN_ROOT_PLACEHOLDER,
  serializeAgentPlugin,
} from "@hooknostic/agent-plugin";
import { standardCapabilities, standardDeclarations, standardEvents, standardFields } from "@hooknostic/runtime";
import type { AgentPluginsTargetConfig, CapabilityId, HooknosticConfig, SupportLevel } from "@hooknostic/sdk";
import { capabilityForEffect, hookAppliesToTarget, observeCapability } from "@hooknostic/sdk";

import {
  type AdapterRegistry,
  type DirectAgentPluginProfile,
  type DirectPackageInventory,
  type HarnessAdapter,
  registeredAdapter,
  resolveTargetAdapter,
  targetSpecFromConfig,
} from "./adapter.js";
import type { CapabilityResolution, TargetAnalysis } from "./analysis.js";
import { type Diagnostic, hasFatal } from "./diagnostics.js";
import type { HookIR, PluginIR } from "./ir.js";
import { dispatcherRuntimePolicy, effectiveCompatibility, effectiveRuntime } from "./policy.js";
import { covers, reaches, readingOf, targetSpans } from "./version-spans.js";

export const STANDARD_RUNTIME = "runtime/hooknostic.mjs";
export const STANDARD_NODE = "^22.22.2 || ^24.15.0 || >=26.0.0";

/** A format target describes wire encodings, never an installed client or adapter. */
export interface StandardIdentity {
  format: "agent-plugins";
  specVersion: "1.1.0";
  adapter?: never;
  requestedVersion?: never;
}

export interface StandardPlan {
  groups: { event: AgentPluginHookEvent; hookIds: string[]; pointer: string }[];
  /** This build's generated groups only. An imported command owns its own policy. */
  failurePolicy?: {
    onHookError: "continue" | "block";
    denyOnHandlerError: Partial<Record<AgentPluginHookEvent, CapabilityId>>;
    moduleLoadFailure: "failed-invocation";
    /** Only the client can prevent a prompt or tool call on a failed invocation. */
    processFailure: "client-decides";
  };
  authored: { event: AgentPluginHookEvent; pointer: string; command: string }[];
  requirements: CapabilityResolution[];
  clients: {
    target: string;
    adapter: string;
    requestedVersion: string;
    route: "unavailable" | "direct" | "deferred";
    scope?: string;
    evidence?: DirectAgentPluginProfile["validatedOn"];
    generatedEvidence?: DirectAgentPluginProfile["validatedOn"];
    problems?: string[];
  }[];
  contentDigest?: string;
  externalCommands: string[];
  node?: string;
}

function standardEvent(event: HookIR["event"]) {
  return Object.hasOwn(standardEvents, event) ? standardEvents[event as keyof typeof standardEvents] : undefined;
}

export function standardPlan(
  ir: PluginIR,
  config: HooknosticConfig,
  analysis: Pick<TargetAnalysis, "target" | "resolutions">,
  source?: AgentPluginPackage,
): StandardPlan {
  const id = analysis.target;
  const byEvent = new Map<AgentPluginHookEvent, string[]>();
  const { onHookError } = effectiveRuntime(config);
  const denyOnHandlerError: Partial<Record<AgentPluginHookEvent, CapabilityId>> = {};
  for (const hook of ir.hooks) {
    const event = standardEvent(hook.event);
    if (!event || !hookAppliesToTarget(hook, id)) continue;
    const ids = byEvent.get(event) ?? [];
    ids.push(hook.id);
    byEvent.set(event, ids);
    // Dispatch can deny on a throw or timeout even in an observer (ADR-0039).
    const block = capabilityForEffect(hook.event, "block");
    if (onHookError === "block" && block && standardCapabilities[block] === "exact") denyOnHandlerError[event] = block;
  }
  const authored = source?.specVersion === "1.1.0" ? authoredCommands(source) : [];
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
    ...(byEvent.size > 0 && {
      node: STANDARD_NODE,
      failurePolicy: {
        onHookError,
        denyOnHandlerError,
        moduleLoadFailure: "failed-invocation",
        processFailure: "client-decides",
      },
    }),
  };
}

export function authoredCommands(source: AgentPluginPackageV1_1): StandardPlan["authored"] {
  return (source.hooks ?? []).map(({ event, index, handler }) => ({
    event,
    pointer: `hooks.json#/hooks/${event}/${index}`,
    command: handler.command,
  }));
}

export function packageEvidence(records: DirectAgentPluginProfile["validatedOn"], version: string) {
  if (!semver.validRange(version)) return;
  const reading = readingOf(version);
  const requested = targetSpans(version, reading);
  const evidence = records.filter(
    // Adapter registries can also come from JavaScript. Enforce the same
    // named live-probe contract here as in the type: rolling records lack an id.
    (record) =>
      record.id &&
      record.artifact &&
      record.method === "live-probe" &&
      semver.valid(record.version) &&
      reaches(requested, targetSpans(record.version, reading)),
  );
  if (
    !evidence.length ||
    !covers(
      requested,
      evidence.flatMap((record) => targetSpans(record.version, reading)),
    )
  )
    return;
  return evidence;
}

/** The caller selects the adapter family. Never infer direct consumption from a native matrix. */
export function resolveDirectAgentPlugin(adapter: HarnessAdapter, version: string) {
  const profile = adapter.directAgentPlugin;
  if (profile?.specVersion !== "1.1.0") return;
  const evidence = packageEvidence(profile.validatedOn, version);
  if (!evidence) return;
  const generatedEvidence = profile.generatedOnly && packageEvidence(profile.generatedOnly.validatedOn, version);
  const nativeCompanions = (profile.nativeCompanions ?? []).flatMap(
    ({ events, portableEvents, requires, requiresNative, scope, validatedOn }) => {
      const records = packageEvidence(validatedOn, version);
      if (!records) return [];
      return [
        {
          events,
          portableEvents,
          ...(requires && { requires }),
          ...(requiresNative && { requiresNative }),
          ...(scope && { scope }),
          evidence: records,
        },
      ];
    },
  );
  return { profile, evidence, generatedEvidence, nativeCompanions };
}

/** Explain a missing direct route only for the events the control tested.
 * A rejected manifest stops discovery before the client sees any event. */
export function directAgentPluginCounterexample(
  adapter: HarnessAdapter,
  version: string,
  events: readonly AgentPluginHookEvent[],
) {
  const control = adapter.directAgentPluginControl;
  if (control?.specVersion !== "1.1.0") return;
  if (control.scope !== "manifest" && !control.scope.some((event) => events.includes(event))) return;
  const directCounterEvidence = packageEvidence(control.validatedOn, version);
  if (directCounterEvidence) return { rationale: control.rationale, directCounterEvidence };
}

// Resolve only the implementation for the referenced package. Never compile
// that target or borrow its native version range, matrix or hook selection.
function directClient(config: HooknosticConfig, name: string, adapters: AdapterRegistry) {
  const target = config.targets[name]!;
  if (target.delivery !== "package" || !semver.validRange(target.version)) return;
  const registered = registeredAdapter(adapters, target.adapter ?? name);
  if (!registered) return;
  const selected = resolveTargetAdapter(registered, targetSpecFromConfig(name, target));
  if (hasFatal(selected.diagnostics) || !selected.adapter) return;
  return { adapter: selected.adapter, route: resolveDirectAgentPlugin(selected.adapter, target.version) };
}

interface GeneratedCheck {
  plan: StandardPlan;
  ir: PluginIR;
  verified: boolean;
}

function directHookProblems(
  profile: DirectAgentPluginProfile,
  hooks: readonly { event: AgentPluginHookEvent; label: string; hookIds: readonly string[] | undefined }[],
  generated?: GeneratedCheck,
) {
  const problems: string[] = [];
  const rule = profile.generatedOnly;
  for (const { event, label, hookIds } of hooks) {
    if (profile.events.includes(event)) continue;
    if (!rule?.events.includes(event)) {
      problems.push(`${label}: no verified direct ${event} execution and result handling.`);
      continue;
    }
    if (!hookIds) {
      problems.push(`${label}: cannot verify an authored or re-imported command's dependencies. ${rule.scope}`);
      continue;
    }
    if (!generated?.verified) {
      problems.push(`${label}: no generated ${event} evidence for the entire requested range.`);
      continue;
    }
    const ids = new Set(hookIds);
    for (const hook of generated.ir.hooks) {
      if (!ids.has(hook.id)) continue;
      for (const field of hook.fields ?? [])
        if (!rule.fields.includes(field)) problems.push(`${label}: hook "${hook.id}" requires ${field}. ${rule.scope}`);
    }
    const policyBlock = generated.plan.failurePolicy?.denyOnHandlerError[event];
    let declaredBlock = false;
    for (const { hookId, capability, support } of generated.plan.requirements) {
      if (!ids.has(hookId) || support === "unsupported") continue;
      if (capability === policyBlock) declaredBlock = true;
      if (!rule.capabilities.includes(capability))
        problems.push(`${label}: no verified generated ${capability} for hook "${hookId}".`);
    }
    if (policyBlock && !declaredBlock && !rule.capabilities.includes(policyBlock))
      problems.push(`${label}: no verified generated ${policyBlock} for runtime.onHookError: "block".`);
  }
  return problems;
}

export function directProblems(
  profile: DirectAgentPluginProfile,
  source: AgentPluginPackageV1_1,
  inventory: DirectPackageInventory = {},
  generated?: GeneratedCheck,
) {
  const hooks = (source.hooks ?? []).map(({ event, index }) => {
    // Match this build's append position in the validated output. Neither
    // argv nor an earlier build report establishes ownership (ADR-0054).
    const pointer = `hooks.json#/hooks/${event}/${index}`;
    const group = generated?.plan.groups.find((g) => g.pointer === pointer && g.event === event);
    return { event, label: pointer, hookIds: group?.hookIds };
  });
  return directHookProblems(profile, hooks, generated).concat(profile.problems(source, inventory));
}

export function checkStandardClients(
  plan: StandardPlan,
  ir: PluginIR,
  source: AgentPluginPackageV1_1,
  config: HooknosticConfig,
  target: string,
  adapters: AdapterRegistry,
  deferredRoots: readonly string[] = [],
): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  for (const client of plan.clients) {
    // Analysis has already required a route over the entire range.
    const { profile, evidence, generatedEvidence } = directClient(config, client.target, adapters)!.route!;
    client.scope = profile.scope;
    client.evidence = evidence;
    const rule = profile.generatedOnly;
    if (rule && generatedEvidence && plan.groups.some(({ event }) => rule.events.includes(event))) {
      client.scope += `. ${rule.scope}`;
      client.generatedEvidence = generatedEvidence;
    }
    const problems = directProblems(profile, source, { deferredRoots }, { plan, ir, verified: !!generatedEvidence });
    client.route = problems.length ? "unavailable" : deferredRoots.length ? "deferred" : "direct";
    if (problems.length) client.problems = problems;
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
  packages?: ReadonlyMap<string, AgentPluginPackage>,
): TargetAnalysis {
  const source = packages?.get(target);
  const diagnostics: Diagnostic[] = [];
  const resolutions: CapabilityResolution[] = [];
  const counts: Record<SupportLevel, number> = { exact: 0, emulated: 0, approximate: 0, unsupported: 0 };
  const fields: TargetAnalysis["fields"] = [];
  const { optionalUnavailable } = effectiveCompatibility(config, target);
  const events = source?.specVersion === "1.1.0" ? (source.hooks ?? []).map((hook) => hook.event) : [];
  for (const hook of ir.hooks) {
    if (!hookAppliesToTarget(hook, target)) continue;
    const event = standardEvent(hook.event);
    if (event) events.push(event);
    const at = { hookId: hook.id, event: hook.event, target };
    if (hook.event === "tool.before" || hook.event === "tool.after") {
      // Never filter a guard before it gets to choose how to handle an
      // unclassified call. An optional block still makes this a guard.
      const byKind = hook.match?.kind !== undefined;
      const byName = hook.match?.nativeName !== undefined;
      const observer = Object.keys(hook.capabilities).every(
        (key) => key.endsWith(".observe") || key.endsWith(".context.add"),
      );
      if (byKind || (byName && !observer)) {
        diagnostics.push({
          ...at,
          code: "HN202",
          severity: "error",
          message: byKind
            ? `Cannot export ${hook.event} hook "${hook.id}" with match.kind: tool_profile can be absent and file.modify can mix operations.`
            : `Cannot export ${hook.event} guard "${hook.id}" with match.nativeName: tool names are client-specific.`,
          remediation: "Remove the matcher and handle absent tool.profile in the hook, or scope it to a native target.",
        });
      } else if (byName) {
        diagnostics.push({
          ...at,
          code: "HN101",
          severity: "warn",
          message: `${hook.event} hook "${hook.id}" uses match.nativeName: only exact, client-specific tool names match.`,
        });
      }
    }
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
      if (standardFields.has(field)) continue;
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
  // Dispatch stops at declaration analysis. Check all selected groups here,
  // without claiming a registration offset or inspecting package files.
  // A build instead checks the groups at their actual output positions.
  const plan =
    packages === undefined && format.checkAgainst && !hasFatal(diagnostics)
      ? standardPlan(ir, config, { target, resolutions })
      : undefined;
  for (const name of format.checkAgainst ?? []) {
    const client = Object.hasOwn(config.targets, name) ? config.targets[name] : undefined;
    if (client?.delivery !== "package") {
      diagnostics.push({
        target,
        code: "HN501",
        severity: "error",
        message: `checkAgainst "${name}" must name a configured native package target.`,
      });
      continue;
    }
    const selected = directClient(config, name, adapters);
    if (!selected?.route) {
      const control = selected && directAgentPluginCounterexample(selected.adapter, client.version, events);
      diagnostics.push({
        target,
        code: "HN205",
        severity: "error",
        message: `No verified direct Agent Plugins ${format.specVersion} route for "${name}" over ${client.version}.`,
        ...(control && { rationale: control.rationale }),
        remediation:
          "Select a package client and range with direct evidence for every build. Native compatibility applies only to the native output.",
      });
      continue;
    }
    if (!plan) continue;
    const { profile, generatedEvidence } = selected.route;
    const groups = plan.groups.map(({ event, hookIds }) => ({ event, label: `TypeScript ${event}`, hookIds }));
    for (const problem of directHookProblems(profile, groups, { plan, ir, verified: !!generatedEvidence }))
      diagnostics.push({
        target,
        code: "HN205",
        severity: "error",
        message: `checkAgainst "${name}" (${client.adapter ?? name} ${client.version}): ${problem}`,
        remediation: "To test the hook without checking client support, use a format target without checkAgainst.",
      });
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

// Only step over options with known arity. In particular, neither eval
// source nor arguments after a wrapper's entry point are script paths.
const NODE_FLAGS = new Set([
  "--enable-source-maps",
  "--no-warnings",
  "--trace-warnings",
  "--trace-uncaught",
  "--no-deprecation",
  "--preserve-symlinks",
  "--preserve-symlinks-main",
]);
const NODE_VALUES = new Set(["--title", "--conditions", "-C", "--import", "--require", "-r", "--env-file"]);

/** A client starts the command in the plugin root (§7.3.3). Recognize
 * direct launches there, including Windows aliases when building on Linux. */
function nodeLaunch({ command, args }: AgentPluginHookDeclaration["handler"]) {
  if (!/^node(?:\.exe)?$/i.test(command) || !args) return;
  let index = 0;
  while (args[index]?.startsWith("-")) {
    const option = args[index++]!;
    if (option === "--") break;
    if (NODE_FLAGS.has(option)) continue;
    if (!NODE_VALUES.has(option.split("=", 1)[0]!)) return;
    if (!option.includes("=")) index++;
  }
  const script = args[index];
  // "-" reads stdin. An absolute or drive-qualified path is external;
  // win32.parse also recognizes POSIX roots, regardless of the build host.
  if (!script || script === "-" || win32.parse(script).root) return;
  const relative = script.replace(/^\$\{PLUGIN_ROOT\}(?:[/\\]+|$)/, "");
  // An installation binding can expand to many segments. Never collapse
  // a '..' across a placeholder whose value the compiler does not know.
  if (relative.includes(PLUGIN_DATA_PLACEHOLDER) || relative.includes(PLUGIN_ROOT_PLACEHOLDER)) return;
  const path = win32.normalize(relative).replaceAll("\\", "/").replace(/\/$/, "");
  if (path === ".." || path.startsWith("../")) return;
  return { path, argument: args[index + 1] };
}

function dispatcherConflict(plan: StandardPlan, event: AgentPluginHookEvent, argument: string | undefined) {
  if (argument !== event) return `The generated ${STANDARD_RUNTIME} dispatcher expects ${event} after the script.`;
  if (!plan.groups.some((group) => group.event === event))
    return `The generated ${STANDARD_RUNTIME} dispatcher has no ${event} hooks to run for this command.`;
  return `This command could run the generated ${STANDARD_RUNTIME} dispatcher twice for ${event}.`;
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
  const script = `${PLUGIN_ROOT_PLACEHOLDER}/${STANDARD_RUNTIME}`;
  const output = serializeAgentPlugin({
    ...(entry ? { entry } : {}),
    ...(source ? { source } : {}),
    additionalFiles,
    materializedPaths: new Set(materialized.map((file) => file.path)),
    deferredCommandRoots,
    append: plan.groups.map(({ event }) => ({
      event,
      handler: { command: "node", args: [script, event] },
    })),
  });
  if (source?.specVersion === "1.1.0" && source.hooks?.length) {
    // Checked clients already qualify scripts against their own package
    // profiles. Standalone exports still need the exact file named by a
    // direct package launch, even if Node could find a fallback.
    const files = plan.clients.length ? undefined : new Set(output.files.map((file) => file.path));
    for (const { event, index, handler } of source.hooks) {
      const launch = nodeLaunch(handler);
      if (!launch) continue;
      const { path, argument } = launch;
      let message: string;
      if (runtime !== undefined && path.toLowerCase() === STANDARD_RUNTIME) {
        // A re-import can exclude the old bundle but keep its registration.
        message =
          dispatcherConflict(plan, event, argument) +
          " Use a separate script, remove the old registration or exclude the authored event for this target.";
      } else if (files && !files.has(path) && !deferredCommandRoots.some((root) => path.startsWith(`${root}/`))) {
        message = `Node entry ${JSON.stringify(path)} must name an exact file in the package. Specify the full filename or supply the file with components.materialize.`;
      } else continue;
      output.issues.push({
        scope: "hooks",
        severity: "error",
        path: `hooks.json#/hooks/${event}/${index}`,
        message,
      });
    }
    if (output.issues.length) delete output.package;
  }
  return output;
}

/** The CLI prebundles the shim beside its chunks. The workspace uses the runtime source. */
export function standardEntry(config: HooknosticConfig, id: string, entry: string, hooks: readonly HookIR[]) {
  const shipped = fileURLToPath(new URL("./shims/agent-plugins.mjs", import.meta.url));
  const shim = existsSync(shipped)
    ? shipped
    : fileURLToPath(new URL("../../runtime/src/agent-plugins.ts", import.meta.url));
  const specifier = (path: string) => JSON.stringify(path.replaceAll("\\", "/"));
  const policy = dispatcherRuntimePolicy(effectiveRuntime(config));
  return `import { pluginRootFrom, runStandardCommand } from ${specifier(shim)};
await runStandardCommand(() => import(${specifier(entry)}), {
  targetId: ${JSON.stringify(id)},
  declarations: ${JSON.stringify(standardDeclarations(hooks, id))},
  policy: ${JSON.stringify(policy)},
  pluginRoot: pluginRootFrom(import.meta.url, "..")
});`;
}
