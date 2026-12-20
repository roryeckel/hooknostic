import { type AgentPluginFile, type AgentPluginPackageV1_1, serializeAgentPlugin } from "@hooknostic/agent-plugin";
import { STANDARD_COMMAND_CONCURRENCY, standardCommandBudgetMs, type StandardSessionPlan } from "@hooknostic/runtime";
import type { HooknosticConfig } from "@hooknostic/sdk";

import type { AgentPluginSessionBridge, GeneratedArtifact, HarnessAdapter, TargetSpec } from "./adapter.js";
import { diagnosticsFromAgentPluginIssues } from "./agent-plugin.js";
import type { AgentPluginTargetReport } from "./build.js";
import { type Diagnostic, hasFatal } from "./diagnostics.js";
import type { PluginIR } from "./ir.js";
import { nativeCompanion, type NativeCompanionReport } from "./native-companion.js";
import { effectiveCompatibility, effectiveRuntime } from "./policy.js";
import { authoredCommands, packageEvidence, STANDARD_NODE, type StandardPlan } from "./standard.js";

export interface SessionBridgeReport extends NativeCompanionReport {
  specVersion: "1.1.0";
  route: "unavailable" | "deferred" | "translated";
  authored: StandardPlan["authored"];
  timeoutMs: number;
  maxOutputBytes: number;
  concurrency: number;
  nativeTimeoutSeconds: number;
  node: string;
  scope?: string;
  evidence?: AgentPluginSessionBridge["validatedOn"];
  packageRoot?: string;
}

export function resolveSessionBridge(adapter: HarnessAdapter, version: string) {
  const profile = adapter.sessionBridge;
  if (profile?.specVersion !== "1.1.0") return;
  const evidence = packageEvidence(profile.validatedOn, version);
  if (evidence) {
    const companion = profile.nativeCompanion;
    const nativeEvidence = companion && packageEvidence(companion.validatedOn, version);
    return { profile, evidence, nativeEvidence };
  }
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
  const plan: StandardSessionPlan = {
    commands: (output.package?.hooks ?? []).map(({ handler }) => handler.args ?? []),
    timeoutMs: limits.timeoutMs,
    maxOutputBytes: limits.maxOutputBytes,
  };
  if (output.package) {
    for (const message of profile.problems(output.package, plan, deferredRoots))
      diagnostics.push({ target: target.id, severity: "error", code: "HN205", message });
  }
  return { output, plan, diagnostics };
}

export function planSessionBridge(
  source: AgentPluginPackageV1_1,
  entry: PluginIR | undefined,
  adapter: HarnessAdapter,
  target: TargetSpec,
  config: HooknosticConfig,
  deferredRoots: readonly string[],
) {
  const route = resolveSessionBridge(adapter, target.version);
  const { timeoutMs = 5_000, maxOutputBytes = 1024 * 1024 } = config.targets[target.id]!.hookBridge!;
  const authored = authoredCommands(source);
  const selected = nativeCompanion(entry, adapter, target, route?.profile.nativeCompanion);
  const budget = standardCommandBudgetMs(authored.length, timeoutMs);
  const bridge: SessionBridgeReport = {
    specVersion: source.specVersion,
    route: "unavailable",
    authored,
    ...selected.report,
    timeoutMs,
    maxOutputBytes,
    concurrency: STANDARD_COMMAND_CONCURRENCY,
    nativeTimeoutSeconds: Math.ceil((budget + effectiveRuntime(config).processAllowanceMs) / 1000),
    node: STANDARD_NODE,
    ...(route ? { scope: route.profile.scope, evidence: route.evidence, packageRoot: route.profile.packageRoot } : {}),
  };
  const report: AgentPluginTargetReport = { status: "failed", components: {}, omissions: [], bridge };
  const diagnostics: Diagnostic[] = [];
  const reject = (message: string) =>
    diagnostics.push({ target: target.id, severity: "error", code: "HN205", message });
  if (!route) {
    reject(`No verified Agent Plugins ${source.specVersion} hookBridge for "${target.id}" over ${target.version}.`);
    return { report, diagnostics };
  }
  if (config.components?.runtimePackage || Object.keys(config.components?.mcpEnvironment ?? {}).length)
    reject("hookBridge cannot install runtimePackage or forward mcpEnvironment.");
  for (const problem of selected.problems) reject(problem);
  if (!authored.length) reject("hookBridge requires at least one selected SessionStart command.");
  for (const { pointer, event, command } of authored)
    if (event !== "SessionStart" || command !== "node")
      reject(`${pointer}: hookBridge covers only SessionStart commands using node.`);
  const policy = effectiveCompatibility(config, target.id);
  if (policy.minimum === "exact")
    diagnostics.push({
      target: target.id,
      code: "HN206",
      severity: policy.onBelowMinimum,
      support: "emulated",
      message: "Agent Plugins SessionStart translation is emulated, below exact.",
    });
  if (!hasFatal(diagnostics))
    diagnostics.push(...inventory(source, entry, route.profile, target, bridge, [], deferredRoots).diagnostics);
  if (!hasFatal(diagnostics)) report.status = "success";
  return { report, diagnostics };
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
  const { output, plan, diagnostics } = inventory(source, entry, profile, target, bridge, materialized, deferredRoots);
  if (!output.package || hasFatal(diagnostics)) return { diagnostics };
  const prefix = (path: string) => `${profile.packageRoot}/${path}`;
  const emitted = new Set(output.files);
  const count = plan.commands.length;
  return {
    diagnostics,
    entry: profile.entry(plan),
    emit(bundle: Parameters<AgentPluginSessionBridge["compile"]>[2]) {
      const wrapper = profile.compile(
        output.package!.manifest,
        bridge.nativeTimeoutSeconds,
        bundle,
        bridge.native.length ? compiled : undefined,
      );
      const files = output.files.map((file) => ({ ...file, path: prefix(file.path) }));
      bridge.route = deferredRoots.length ? "deferred" : "translated";
      report.components["agent-plugin.manifest"] = { support: "emulated", discovered: 1, emitted: 1, skipped: 0 };
      report.components["agent-plugin.hooks.SessionStart"] = {
        support: "emulated",
        discovered: count,
        emitted: count,
        skipped: 0,
      };
      return {
        files: [...wrapper, ...files],
        directories: [profile.packageRoot, ...output.directories.map(prefix)],
        copied: source.files.filter((file) => emitted.has(file)).map((file) => prefix(file.path)),
      };
    },
  };
}
