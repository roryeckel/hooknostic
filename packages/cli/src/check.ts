import { resolve } from "node:path";

import type {
  AdapterRegistry,
  AgentPluginTargetReport,
  AnalysisResult,
  BuildTargetReport,
  Diagnostic,
  EvaluateOptions,
  McpServerCommand,
  TargetIdentity,
} from "@hooknostic/core";
import { buildProject, formatDiagnostics, hasFatal } from "@hooknostic/core";

import { describeMcpCommands, describePackageHooks, describeProjection } from "./build.js";

export interface CommandIO {
  stdout(text: string): void;
  stderr(text: string): void;
}

export interface CheckOptions {
  /** Path to hooknostic.config.ts; defaults to ./hooknostic.config.ts. */
  config?: string;
  /** Narrow the configured target set; never introduces new targets. */
  targets?: string[];
  json?: boolean;
  registry: AdapterRegistry;
  io: CommandIO;
  /** Module resolution overrides for fixture/self-hosted evaluation. */
  evaluate?: EvaluateOptions;
}

interface CheckReport {
  schemaVersion: 1 | 2;
  command: "check";
  ok: boolean;
  targets: Record<
    string,
    TargetIdentity &
      Pick<AnalysisResult["targets"][string], "ok" | "counts" | "resolutions"> & {
        /** Generation stopped before this target could receive a verdict. */
        skipped?: true;
        standard?: BuildTargetReport["standard"];
        agentCompatibility?: BuildTargetReport["agentCompatibility"];
        /** Paths `build` would generate for this target (no target artifacts are written by `check`). */
        artifacts?: string[];
        projection?: AgentPluginTargetReport;
        project?: BuildTargetReport["project"];
        mcpServers?: McpServerCommand[];
      }
  >;
  /** How each stdio server's declared command is resolved. */
  mcpServers?: McpServerCommand[];
  diagnostics: Diagnostic[];
}

function emitFailure(
  options: CheckOptions,
  diagnostics: Diagnostic[],
  schemaVersion: CheckReport["schemaVersion"],
): number {
  if (options.json) {
    const report: CheckReport = {
      schemaVersion,
      command: "check",
      ok: false,
      targets: {},
      diagnostics,
    };
    options.io.stdout(JSON.stringify(report, null, 2));
  } else {
    options.io.stderr(formatDiagnostics(diagnostics));
  }
  return 2;
}

/**
 * `hooknostic check` — the full build pipeline (analysis, bundling, Agent
 * Plugin projection, artifact validation) without writing target artifacts.
 * Whatever `build` would reject before touching target outputs, `check`
 * rejects; only a target write the filesystem itself refuses is left for
 * `build` to report. Trusted materializers still run and may use the network
 * or persistent caches.
 */
export async function runCheck(options: CheckOptions): Promise<number> {
  const configPath = resolve(options.config ?? "hooknostic.config.ts");
  const result = await buildProject({
    configPath,
    registry: options.registry,
    ...(options.targets === undefined ? {} : { targets: options.targets }),
    ...(options.evaluate === undefined ? {} : { evaluate: options.evaluate }),
    dryRun: true,
  });
  const analysis = result.analysis;
  const schemaVersion = result.report.schemaVersion === 3 ? 2 : 1;
  if (analysis === undefined) return emitFailure(options, result.report.diagnostics, schemaVersion);

  if (options.json) {
    const report: CheckReport = {
      schemaVersion,
      command: "check",
      ok: result.ok,
      targets: Object.fromEntries(
        Object.entries(analysis.targets).map(([id, t]) => {
          const built = result.report.targets[id];
          return [
            id,
            {
              ok: built?.status === "success",
              ...(built?.status === "skipped" && { skipped: true as const }),
              ...(t.format
                ? {
                    format: t.format,
                    specVersion: t.specVersion,
                    standard: built?.standard,
                    agentCompatibility: built?.agentCompatibility,
                  }
                : { adapter: t.adapter, requestedVersion: t.requestedVersion }),
              counts: t.counts,
              resolutions: t.resolutions,
              ...(built?.artifacts === undefined ? {} : { artifacts: built.artifacts }),
              ...(built?.projection === undefined ? {} : { projection: built.projection }),
              ...(built?.project === undefined ? {} : { project: built.project }),
              ...(built?.mcpServers === undefined ? {} : { mcpServers: built.mcpServers }),
            },
          ];
        }),
      ),
      ...(result.report.mcpServers === undefined ? {} : { mcpServers: result.report.mcpServers }),
      diagnostics: result.report.diagnostics,
    };
    options.io.stdout(JSON.stringify(report, null, 2));
    return result.ok ? 0 : 2;
  }

  if (result.report.diagnostics.length > 0) {
    options.io.stdout(formatDiagnostics(result.report.diagnostics));
    options.io.stdout("");
  }
  for (const [id, target] of Object.entries(analysis.targets)) {
    const built = result.report.targets[id];
    const verdict = built?.status === "skipped" ? "SKIP" : built?.status === "success" ? "PASS" : "FAIL";
    const summary = `${target.counts.exact} exact, ${target.counts.emulated} emulated, ${target.counts.approximate} approximate, ${target.counts.unsupported} unsupported`;
    options.io.stdout(
      target.format
        ? `${verdict}  ${id}  (Agent Plugins ${target.specVersion}) — agent compatibility: ${built?.agentCompatibility}`
        : `${verdict}  ${id}  (${target.adapter}, harness ${target.requestedVersion}) — ${summary}`,
    );
    if (built) for (const line of describePackageHooks(built)) options.io.stdout(`      ${line}`);
    const projection = built?.projection;
    if (projection !== undefined) options.io.stdout(`      ${describeProjection(projection)}`);
    const exclusions = result.report.targets[id]?.project?.authorExclusions;
    if (exclusions)
      options.io.stdout(
        `      ${exclusions.matches.filter((match) => match.status === "omitted").length} author exclusions, ${exclusions.matches.filter((match) => match.status === "exposed").length} exposures`,
      );
  }
  const commands = describeMcpCommands(result.report.mcpServers);
  if (commands.length > 0) {
    options.io.stdout("");
    options.io.stdout("MCP commands");
    for (const line of commands) options.io.stdout(line);
  }
  const failed = hasFatal(result.report.diagnostics);
  options.io.stdout(
    failed
      ? "\ncheck failed: fix the errors above or adjust the target set."
      : "\ncheck passed: every selected target generates cleanly; no target artifacts were written (trusted materializers may use network or persistent caches).",
  );
  return failed ? 2 : 0;
}
