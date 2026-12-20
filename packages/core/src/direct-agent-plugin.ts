import { type AgentPluginFile, type AgentPluginPackageV1_1, serializeAgentPlugin } from "@hooknostic/agent-plugin";
import type { HooknosticConfig } from "@hooknostic/sdk";

import type { DirectAgentPluginProfile, GeneratedArtifact, HarnessAdapter, TargetSpec } from "./adapter.js";
import { diagnosticsFromAgentPluginIssues } from "./agent-plugin.js";
import type { AgentPluginTargetReport } from "./build.js";
import type { Diagnostic } from "./diagnostics.js";
import { hasFatal } from "./diagnostics.js";
import type { PluginIR } from "./ir.js";
import { nativeChain, nativeCompanion, type NativeCompanionReport } from "./native-companion.js";
import {
  authoredCommands,
  directAgentPluginCounterexample,
  directProblems,
  resolveDirectAgentPlugin,
  type StandardPlan,
} from "./standard.js";

export interface DirectPackageReport extends NativeCompanionReport {
  specVersion: "1.1.0";
  route: StandardPlan["clients"][number]["route"];
  scope?: string;
  evidence?: DirectAgentPluginProfile["validatedOn"];
  authored: StandardPlan["authored"];
}

function companionFor(
  profile: DirectAgentPluginProfile,
  source: AgentPluginPackageV1_1,
  native: NativeCompanionReport["native"],
) {
  const hooks = source.hooks ?? [];
  const nativeEvents = new Set(native.map(({ event }) => event));
  const candidates = profile.nativeCompanions?.filter(
    (candidate) =>
      (!candidate.requires || hooks.some(({ event }) => event === candidate.requires)) &&
      (!candidate.requiresNative || candidate.requiresNative.every((event) => nativeEvents.has(event))) &&
      hooks.every(({ event }) => candidate.portableEvents.includes(event)),
  );
  // Let nativeCompanion diagnose individual conflicts when there is only
  // one candidate. Otherwise only the complete chain can disambiguate.
  if (!candidates || candidates.length <= 1) return candidates?.[0];
  const matches = candidates.filter(({ events }) => native.every(({ event }) => events.includes(event)));
  return matches.length === 1 ? matches[0] : undefined;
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
  const native = nativeChain(entry, target);
  const companion = route && companionFor(route.profile, source, native);
  const selected = nativeCompanion(native, adapter, target, companion);
  const direct: DirectPackageReport = {
    specVersion: source.specVersion,
    route: "unavailable",
    authored: authoredCommands(source),
    ...selected.report,
    ...(route && {
      scope: [route.profile.scope, selected.report.nativeEvidence && companion?.scope].filter(Boolean).join(". "),
      evidence: route.evidence,
    }),
  };
  const report: AgentPluginTargetReport = { status: "failed", components: {}, omissions: [], direct };
  const diagnostics: Diagnostic[] = [];
  const reject = (message: string, rationale?: string) =>
    diagnostics.push({ target: target.id, severity: "error", code: "HN205", message, ...(rationale && { rationale }) });
  if (!route) {
    const control = directAgentPluginCounterexample(
      adapter,
      target.version,
      direct.authored.map((h) => h.event),
    );
    reject(
      `No verified direct Agent Plugins ${source.specVersion} route for "${target.id}" over ${target.version}.`,
      control?.rationale,
    );
    return { diagnostics, report };
  }
  if (components.runtimePackage || Object.keys(components.mcpEnvironment ?? {}).length)
    reject("Direct Agent Plugins delivery cannot install runtimePackage or forward mcpEnvironment.");
  const context = companion?.requires
    ? direct.authored.find(({ event }) => event === companion.requires)?.pointer
    : [
        ...direct.authored.map(({ pointer }) => pointer),
        ...native.map(({ event, hookId }) => `${event} "${hookId}"`),
      ].join(", ");
  for (const problem of selected.problems) reject(context ? `${context}: ${problem}` : problem);
  // Before invoking a provider, check the same inventory with the native
  // paths reserved. Only a script in a provider's destination can be missing.
  if (deferredRoots.length && !hasFatal(diagnostics)) {
    const nativeFiles = selected.files;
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
  const companion = companionFor(profile, source, direct.native);
  const nativeFiles = new Set<string>();
  const additionalFiles = [...materialized];
  if (direct.native.length) {
    const registration = companion?.registration;
    const runtime = adapter.hookRuntimePath?.("package");
    // Never bless an authored file just because it used the same path as
    // a registration that should have been emitted by the compiler.
    if (
      !runtime ||
      !registration ||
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
    if (direct.native.length && companionFor(profile, output.package, direct.native) !== companion)
      diagnostics.push({
        target: target.id,
        severity: "error",
        code: "HN205",
        message: "Native coexistence changed during direct package generation.",
      });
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
