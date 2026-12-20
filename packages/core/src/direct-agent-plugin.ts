import { type AgentPluginFile, type AgentPluginPackageV1_1, serializeAgentPlugin } from "@hooknostic/agent-plugin";
import { hookAppliesToTarget, type HooknosticConfig } from "@hooknostic/sdk";

import type { DirectAgentPluginProfile, GeneratedArtifact, HarnessAdapter, TargetSpec } from "./adapter.js";
import { diagnosticsFromAgentPluginIssues } from "./agent-plugin.js";
import type { AgentPluginTargetReport } from "./build.js";
import type { Diagnostic } from "./diagnostics.js";
import { hasFatal } from "./diagnostics.js";
import type { PluginIR } from "./ir.js";
import {
  authoredCommands,
  directProblems,
  packageEvidence,
  resolveDirectAgentPlugin,
  type StandardPlan,
} from "./standard.js";

export interface DirectPackageReport {
  specVersion: "1.1.0";
  route: StandardPlan["clients"][number]["route"];
  scope?: string;
  evidence?: DirectAgentPluginProfile["validatedOn"];
  nativeEvidence?: DirectAgentPluginProfile["validatedOn"];
  authored: StandardPlan["authored"];
  native: { hookId: string; event: PluginIR["hooks"][number]["event"] }[];
}

/** One plan per named package. Authored commands are never folded into the
 * native dispatcher; native hooks never acquire a second registration. */
export function planDirectPackage(
  source: AgentPluginPackageV1_1,
  entry: PluginIR | undefined,
  adapter: HarnessAdapter,
  target: TargetSpec,
  components: NonNullable<HooknosticConfig["components"]>,
  deferredRoots: readonly string[],
) {
  const route = resolveDirectAgentPlugin(adapter, target.version);
  const native = (entry?.hooks ?? [])
    .filter((hook) => hookAppliesToTarget(hook, target.id))
    .map(({ id, event }) => ({ hookId: id, event }));
  const direct: DirectPackageReport = {
    specVersion: source.specVersion,
    route: "unavailable",
    authored: authoredCommands(source),
    native,
    ...(route ? { scope: route.profile.scope, evidence: route.evidence } : {}),
  };
  const report: AgentPluginTargetReport = { status: "failed", components: {}, omissions: [], direct };
  const diagnostics: Diagnostic[] = [];
  const reject = (message: string) =>
    diagnostics.push({ target: target.id, severity: "error", code: "HN205", message });
  if (!route) {
    reject(`No verified direct Agent Plugins ${source.specVersion} route for "${target.id}" over ${target.version}.`);
    return { diagnostics, report };
  }
  if (components.runtimePackage || Object.keys(components.mcpEnvironment ?? {}).length)
    reject("Direct Agent Plugins delivery cannot install runtimePackage or forward mcpEnvironment.");
  const companion = route.profile.nativeCompanion;
  const runtime = adapter.hookRuntimePath?.("package");
  if (native.length) {
    const evidence = companion && packageEvidence(companion.validatedOn, target.version);
    if (!evidence || !runtime) reject(`No verified native dispatcher alongside portable hooks over ${target.version}.`);
    else direct.nativeEvidence = evidence;
    for (const { hookId, event } of native) {
      if (!companion?.events.includes(event))
        reject(
          `No verified native ${event} dispatcher beside Agent Plugins ${source.specVersion} handlers for hook "${hookId}".`,
        );
    }
  }
  // Before invoking a provider, check the same inventory with the native
  // paths reserved. Only a script in a provider's destination can be missing.
  if (deferredRoots.length && !hasFatal(diagnostics)) {
    const nativeFiles = new Set<string>();
    if (native.length && companion && runtime) {
      nativeFiles.add(companion.registration);
      nativeFiles.add(runtime);
    }
    const draft = serializeAgentPlugin({
      source,
      ...(entry ? { entry } : {}),
      append: [],
      deferredCommandRoots: deferredRoots,
      additionalFiles: [...nativeFiles].map((path) => ({ path, contents: Buffer.alloc(0), mode: 0o644 })),
    });
    diagnostics.push(...diagnosticsFromAgentPluginIssues(draft.issues, target.id));
    if (draft.package)
      for (const problem of directProblems(route.profile, draft.package, { nativeFiles, deferredRoots }))
        reject(problem);
  }
  if (!hasFatal(diagnostics)) report.status = "success";
  return { diagnostics, report };
}

/** The adapter's package command compiler owns the native hook document and
 * its runtime. The 1.1 writer owns the one manifest and the portable file. */
export function emitDirectPackage(
  source: AgentPluginPackageV1_1,
  entry: PluginIR | undefined,
  adapter: HarnessAdapter,
  target: TargetSpec,
  report: AgentPluginTargetReport,
  compiled: readonly GeneratedArtifact[],
  materialized: AgentPluginFile[],
  deferredRoots: readonly string[],
) {
  const direct = report.direct!;
  const profile = adapter.directAgentPlugin!;
  const nativeFiles = new Set<string>();
  const additionalFiles = [...materialized];
  if (direct.native.length) {
    const registration = profile.nativeCompanion!.registration;
    const runtime = adapter.hookRuntimePath?.("package");
    // Never bless an authored file just because it used the same path as
    // a registration that should have been emitted by the compiler.
    if (
      !runtime ||
      compiled.length !== 3 ||
      ![registration, runtime, "plugin.json"].every((path) => compiled.some((file) => file.path === path))
    )
      throw new Error("Expected the native manifest, hook registration and runtime for direct delivery.");
    for (const file of compiled) {
      if (file.path === "plugin.json") continue;
      nativeFiles.add(file.path);
      additionalFiles.push({
        path: file.path,
        contents: typeof file.contents === "string" ? Buffer.from(file.contents) : file.contents,
        mode: file.mode ?? (file.executable ? 0o755 : 0o644),
      });
    }
  }
  const output = serializeAgentPlugin({
    source,
    ...(entry ? { entry } : {}),
    append: [],
    additionalFiles,
    deferredCommandRoots: deferredRoots,
    materializedPaths: new Set(materialized.map((file) => file.path)),
  });
  const diagnostics = diagnosticsFromAgentPluginIssues(output.issues, target.id);
  if (output.package) {
    for (const problem of directProblems(profile, output.package, { nativeFiles, deferredRoots }))
      diagnostics.push({ target: target.id, severity: "error", code: "HN205", message: problem });
  } else if (!hasFatal(diagnostics)) throw new Error("Missing validated Agent Plugins package.");
  if (!hasFatal(diagnostics)) {
    direct.route = deferredRoots.length ? "deferred" : "direct";
    const one = { support: "exact", discovered: 1, emitted: 1, skipped: 0 } as const;
    report.components["agent-plugin.manifest"] = one;
    for (const { event } of direct.authored) {
      const key = `agent-plugin.hooks.${event}` as const;
      const count = (report.components[key]?.discovered ?? 0) + 1;
      report.components[key] = { ...one, discovered: count, emitted: count };
    }
  }
  const emitted = new Set(output.files);
  const copied = source.files.filter((file) => emitted.has(file)).map((file) => file.path);
  return { ...output, diagnostics, copied };
}
