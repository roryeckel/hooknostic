import {
  type AgentPluginFile,
  type AgentPluginHookEvent,
  type AgentPluginPackageV1_1,
  serializeAgentPlugin,
} from "@hooknostic/agent-plugin";
import { STANDARD_COMMAND_CONCURRENCY, standardCommandBudgetMs } from "@hooknostic/runtime";
import type { HooknosticConfig } from "@hooknostic/sdk";

import {
  type AgentPluginSessionBridge,
  type GeneratedArtifact,
  type HarnessAdapter,
  SESSION_BRIDGE_EVENTS,
  type SessionBridgeEvent,
  type SessionBridgePlans,
  type SessionBridgeProfile,
  type TargetSpec,
} from "./adapter.js";
import { diagnosticsFromAgentPluginIssues } from "./agent-plugin.js";
import type { AgentPluginTargetReport } from "./build.js";
import { type Diagnostic, hasFatal } from "./diagnostics.js";
import type { PluginIR } from "./ir.js";
import { nativeChain, nativeCompanion, type NativeCompanionReport } from "./native-companion.js";
import { effectiveCompatibility, effectiveRuntime } from "./policy.js";
import { authoredCommands, packageEvidence, STANDARD_NODE, type StandardPlan } from "./standard.js";

export interface SessionBridgeReport extends NativeCompanionReport {
  specVersion: "1.1.0";
  route: "unavailable" | "deferred" | "translated";
  authored: StandardPlan["authored"];
  timeoutMs: number;
  maxOutputBytes: number;
  concurrency: number;
  /** Longest registration deadline. Each event uses its own budget. */
  nativeTimeoutSeconds: number;
  nativeTimeoutSecondsByEvent: Partial<Record<SessionBridgeEvent, number>>;
  maxConsecutiveContinuations?: 1;
  assumeUniquePluginName?: true;
  node: string;
  scope?: string;
  evidence?: SessionBridgeProfile["validatedOn"];
  packageRoot?: string;
}

function optIn(bridge: AgentPluginSessionBridge) {
  return bridge.requiresUniquePluginName ? "hookBridge: { assumeUniquePluginName: true }" : "hookBridge: {}";
}

export function resolveSessionBridge(adapter: HarnessAdapter, version: string, requested: AgentPluginHookEvent) {
  const bridge = adapter.sessionBridge;
  const event = SESSION_BRIDGE_EVENTS.find((name) => name === requested);
  if (bridge?.specVersion !== "1.1.0" || !event) return;
  const profile = bridge.events[event];
  if (!profile) return;
  const evidence = packageEvidence(profile.validatedOn, version);
  if (evidence) {
    const companion = profile.nativeCompanion;
    const nativeEvidence = companion && packageEvidence(companion.validatedOn, version);
    return {
      event,
      specVersion: bridge.specVersion,
      scope: bridge.scope,
      profile,
      evidence,
      nativeEvidence,
      optIn: optIn(bridge),
      requiresUniquePluginName: bridge.requiresUniquePluginName,
    };
  }
}

/** Only explain a failed package route by an observation when the controls
 * cover the requested builds. Missing evidence alone says nothing about why. */
export function sessionBridgeCounterexample(adapter: HarnessAdapter, version: string, event: AgentPluginHookEvent) {
  const bridge = adapter.sessionBridge;
  if (bridge?.specVersion !== "1.1.0") return;
  const control = bridge.counterexamples?.[event];
  if (!control) return;
  const counterEvidence = packageEvidence(control.validatedOn, version);
  if (counterEvidence) return { rationale: control.rationale, counterEvidence };
}

/** Only this inventory may supply a child: never use a script from the wrapper. */
function inventory(
  source: AgentPluginPackageV1_1,
  entry: PluginIR | undefined,
  profile: AgentPluginSessionBridge,
  target: TargetSpec,
  limits: SessionBridgeReport,
  materialized: AgentPluginFile[],
  deferredRoots: readonly string[],
) {
  const output = serializeAgentPlugin({
    source,
    ...(entry ? { entry } : {}),
    append: [],
    additionalFiles: materialized,
    deferredCommandRoots: deferredRoots,
    materializedPaths: new Set(materialized.map((file) => file.path)),
  });
  const diagnostics = diagnosticsFromAgentPluginIssues(output.issues, target.id);
  const plans: SessionBridgePlans = {};
  if (output.package) {
    for (const message of profile.problems(output.package, deferredRoots))
      diagnostics.push({ target: target.id, severity: "error", code: "HN205", message });
    for (const event of SESSION_BRIDGE_EVENTS) {
      if (limits.nativeTimeoutSecondsByEvent[event] === undefined) continue;
      const commands = (output.package.hooks ?? [])
        .filter((hook) => hook.event === event)
        .map(({ handler }) => handler.args ?? []);
      plans[event] = { commands, timeoutMs: limits.timeoutMs, maxOutputBytes: limits.maxOutputBytes };
    }
  }
  return { output, plans, diagnostics };
}

/** Also used for the missing opt-in diagnostic. This preflight is entirely
 * in memory; only a target with hookBridge set can proceed to emission. */
export function planSessionBridge(
  source: AgentPluginPackageV1_1,
  entry: PluginIR | undefined,
  adapter: HarnessAdapter,
  target: TargetSpec,
  config: HooknosticConfig,
  deferredRoots: readonly string[],
) {
  const options = config.targets[target.id]!.hookBridge;
  const { timeoutMs = 5_000, maxOutputBytes = 1024 * 1024 } = options ?? {};
  const authored = authoredCommands(source);
  const allowance = effectiveRuntime(config).processAllowanceMs;
  const events = [...new Set(authored.map((command) => command.event))];
  const groups = events.map((event) => ({
    event,
    commands: authored.filter((command) => command.event === event),
    route: resolveSessionBridge(adapter, target.version, event),
  }));
  const selected = nativeCompanion(
    nativeChain(entry, target),
    adapter,
    target,
    ...groups.map(({ route }) => route?.profile.nativeCompanion),
  );
  const bridge: SessionBridgeReport = {
    specVersion: source.specVersion,
    route: "unavailable",
    authored,
    ...selected.report,
    timeoutMs,
    maxOutputBytes,
    concurrency: STANDARD_COMMAND_CONCURRENCY,
    nativeTimeoutSeconds: 0,
    nativeTimeoutSecondsByEvent: {},
    node: STANDARD_NODE,
  };
  const report: AgentPluginTargetReport = { status: "failed", components: {}, omissions: [], bridge };
  const diagnostics: Diagnostic[] = [];
  const reject = (message: string) =>
    diagnostics.push({ target: target.id, severity: "error", code: "HN205", message });
  if (!authored.length) reject("hookBridge requires at least one selected command.");
  const scopes = [];
  const evidence = [];
  for (const { event, commands, route } of groups) {
    if (!route) {
      const control = sessionBridgeCounterexample(adapter, target.version, event);
      diagnostics.push({
        target: target.id,
        severity: "error",
        code: "HN205",
        message: `No verified Agent Plugins ${source.specVersion} hookBridge for "${target.id}" over ${target.version}: ${commands.map((c) => c.pointer).join(", ")}.`,
        ...(control && { rationale: control.rationale }),
      });
      continue;
    }
    const seconds = Math.ceil((standardCommandBudgetMs(commands.length, timeoutMs) + allowance) / 1000);
    bridge.nativeTimeoutSecondsByEvent[route.event] = seconds;
    bridge.nativeTimeoutSeconds = Math.max(bridge.nativeTimeoutSeconds, seconds);
    if (route.event === "Stop") bridge.maxConsecutiveContinuations = 1;
    scopes.push(route.profile.scope);
    evidence.push(...route.evidence);
  }
  if (!adapter.sessionBridge || hasFatal(diagnostics)) return { report, diagnostics };
  bridge.packageRoot = adapter.sessionBridge.packageRoot;
  bridge.scope = [adapter.sessionBridge.scope, ...scopes].join(" ");
  bridge.evidence = evidence;
  if (options?.assumeUniquePluginName) {
    if (adapter.sessionBridge.requiresUniquePluginName) bridge.assumeUniquePluginName = true;
    else reject(`hookBridge.assumeUniquePluginName does not apply to ${adapter.id}.`);
  }
  if (config.components?.runtimePackage || Object.keys(config.components?.mcpEnvironment ?? {}).length)
    reject("hookBridge cannot install runtimePackage or forward mcpEnvironment.");
  for (const problem of selected.problems) reject(problem);
  for (const { pointer, command } of authored)
    if (command !== "node") reject(`${pointer}: hookBridge covers only commands using node.`);
  const policy = effectiveCompatibility(config, target.id);
  if (policy.minimum === "exact")
    diagnostics.push({
      target: target.id,
      code: "HN206",
      severity: policy.onBelowMinimum,
      support: "emulated",
      message: `Agent Plugins ${events.join(", ")} translation is emulated, below exact.`,
    });
  if (!hasFatal(diagnostics))
    diagnostics.push(...inventory(source, entry, adapter.sessionBridge, target, bridge, [], deferredRoots).diagnostics);
  // Absent options are the HN503 advice preflight only. Even there, never
  // propose the assumption for a package the adapter has already rejected.
  if (
    options &&
    adapter.sessionBridge.requiresUniquePluginName &&
    !bridge.assumeUniquePluginName &&
    !hasFatal(diagnostics)
  )
    reject(
      `Set ${optIn(adapter.sessionBridge)} only if the installer keeps "${source.manifest.name}" unique across all enabled plugins. A same-name installation can prevent these hooks from running.`,
    );
  if (!hasFatal(diagnostics)) report.status = "success";
  return { report, diagnostics };
}

/** HN503 is raised before evaluating the entry or running providers. Never
 * prescribe opt-in for commands that the package alone already rules out. */
export function sessionBridgeAdvice(
  source: AgentPluginPackageV1_1,
  adapter: HarnessAdapter,
  target: TargetSpec,
  config: HooknosticConfig,
  deferredRoots: readonly string[],
): Pick<Diagnostic, "rationale" | "remediation"> {
  const { diagnostics } = planSessionBridge(source, undefined, adapter, target, config, deferredRoots);
  const failures = diagnostics.filter((d) => d.severity === "error");
  if (failures.length)
    return {
      rationale: failures.map((d) => [d.message, d.rationale].filter(Boolean).join(" ")).join("\n  "),
      remediation: "Use a format target to export the package or select a client and range that support it.",
    };
  const bridge = adapter.sessionBridge!;
  return {
    ...(bridge.requiresUniquePluginName && { rationale: bridge.scope }),
    remediation: `To request translation, set ${optIn(bridge)} on this target and run check.`,
  };
}

export function prepareSessionBridge(
  source: AgentPluginPackageV1_1,
  entry: PluginIR | undefined,
  profile: AgentPluginSessionBridge,
  target: TargetSpec,
  report: AgentPluginTargetReport,
  compiled: readonly GeneratedArtifact[],
  materialized: AgentPluginFile[],
  deferredRoots: readonly string[],
) {
  const bridge = report.bridge!;
  const { output, plans, diagnostics } = inventory(source, entry, profile, target, bridge, materialized, deferredRoots);
  if (!output.package || hasFatal(diagnostics)) return { diagnostics };
  const prefix = (path: string) => `${profile.packageRoot}/${path}`;
  const emitted = new Set(output.files);
  return {
    diagnostics,
    entry: profile.entry(plans),
    emit(bundle: Parameters<AgentPluginSessionBridge["compile"]>[2]) {
      const wrapper = profile.compile(
        output.package!.manifest,
        bridge.nativeTimeoutSecondsByEvent,
        bundle,
        bridge.native.length ? compiled : undefined,
      );
      const files = output.files.map((file) => ({ ...file, path: prefix(file.path) }));
      bridge.route = deferredRoots.length ? "deferred" : "translated";
      report.components["agent-plugin.manifest"] = { support: "emulated", discovered: 1, emitted: 1, skipped: 0 };
      for (const event of SESSION_BRIDGE_EVENTS) {
        const count = plans[event]?.commands.length;
        if (count)
          report.components[`agent-plugin.hooks.${event}`] = {
            support: "emulated",
            discovered: count,
            emitted: count,
            skipped: 0,
          };
      }
      return {
        files: [...wrapper, ...files],
        directories: [profile.packageRoot, ...output.directories.map(prefix)],
        copied: source.files.filter((file) => emitted.has(file)).map((file) => prefix(file.path)),
      };
    },
  };
}
