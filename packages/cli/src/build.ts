import { resolve } from "node:path";

import type {
  AdapterRegistry,
  AgentPluginTargetReport,
  BuildReport,
  BuildTargetReport,
  EvaluateOptions,
} from "@hooknostic/core";
import { buildProject, formatDiagnostics } from "@hooknostic/core";

import type { CommandIO } from "./check.js";

export function describePackageHooks(target: BuildTargetReport): string[] {
  const selection = (target.standard ?? target.projection)?.authorExclusions?.hookEvents;
  const lines = (selection?.omitted ?? []).map(({ pointer }) => `excluded authored command: ${pointer}`);
  const bridge = target.projection?.bridge;
  const hooks = bridge ?? target.projection?.direct;
  if (hooks)
    lines.push(
      `Agent Plugins ${hooks.specVersion}: ${hooks.route}, ${hooks.authored.length} authored commands, ${hooks.native.length} native hooks${hooks.scope ? ` — ${hooks.scope}` : ""}`,
    );
  if (bridge) {
    const deadlines = Object.entries(bridge.nativeTimeoutSecondsByEvent)
      .map(([event, seconds]) => `${event} ${seconds} s`)
      .join(", ");
    lines.push(
      `hookBridge: ${bridge.timeoutMs} ms, ${bridge.maxOutputBytes} combined stdout/stderr bytes per command, ${bridge.concurrency} concurrent${deadlines ? `, native timeout: ${deadlines}` : ""}; Node ${bridge.node}`,
    );
  }
  for (const client of target.standard?.clients ?? [])
    lines.push(
      `${client.target} (${client.adapter} ${client.requestedVersion}): ${client.route}${client.scope ? ` — ${client.scope}` : ""}`,
    );
  const policy = target.standard?.failurePolicy;
  if (policy?.onHookError === "block") {
    const events = Object.keys(policy.denyOnHandlerError);
    lines.push(
      events.length
        ? `onHookError: block — generated hooks deny ${events.join(", ")} when a handler throws or times out. A module load or process failure gives no decision; the client may let the action proceed.`
        : "onHookError: block — none of the generated events supports denial.",
    );
  }
  return lines;
}

/** One-line Agent Plugin projection summary for human output. */
export function describeProjection(projection: AgentPluginTargetReport): string {
  const components = Object.values(projection.components);
  const emitted = components.reduce((sum, component) => sum + (component?.emitted ?? 0), 0);
  const omitted = projection.omissions.length;
  const files = projection.copiedFileCount === undefined ? "" : `, ${projection.copiedFileCount} package files copied`;
  const excluded = new Set(
    projection.authorExclusions?.matches.filter((match) => match.status === "omitted").map((match) => match.path),
  ).size;
  return `Agent Plugin projection ${projection.status}: ${emitted} components emitted, ${omitted} omitted${files}${excluded ? `, ${excluded} author exclusions` : ""}`;
}

/**
 * How each stdio server's declared command is resolved.
 *
 * Hooknostic can report whether the declared command comes from a package,
 * direct project source, or ambient executable lookup. It does not inspect the command for
 * interpreters, libraries, daemons, or other transitive dependencies.
 * `doctor` probes only the PATH portion of ambient lookup and keeps that result advisory.
 *
 * Every projected stdio server additionally needs Node, because the generated
 * launcher is a Node program. That is a property of the projection rather than
 * the package, so the adapters report it and this does not repeat it.
 */
export function describeMcpCommands(mcpServers: BuildReport["mcpServers"]): string[] {
  return (mcpServers ?? []).map((server) =>
    server.resolution === "package"
      ? `  ${server.server}: command ${server.command} is shipped by the package`
      : server.resolution === "project"
        ? `  ${server.server}: command ${server.command} is resolved relative to the project MCP source`
        : `  ${server.server}: command ${server.command} uses ambient executable lookup (Windows launcher cwd before PATH; otherwise PATH)`,
  );
}

export interface BuildCommandOptions {
  config?: string;
  targets?: string[];
  json?: boolean;
  registry: AdapterRegistry;
  io: CommandIO;
  evaluate?: EvaluateOptions;
}

/** `hooknostic build` — check compatibility, bundle, emit target artifacts. */
export async function runBuild(options: BuildCommandOptions): Promise<number> {
  const result = await buildProject({
    configPath: resolve(options.config ?? "hooknostic.config.ts"),
    registry: options.registry,
    ...(options.targets ? { targets: options.targets } : {}),
    ...(options.evaluate ? { evaluate: options.evaluate } : {}),
  });

  if (options.json) {
    options.io.stdout(JSON.stringify(result.report, null, 2));
    return result.ok ? 0 : 2;
  }

  if (result.report.diagnostics.length > 0) {
    options.io.stdout(formatDiagnostics(result.report.diagnostics));
    options.io.stdout("");
  }
  for (const [id, target] of Object.entries(result.report.targets)) {
    const counts = target.capabilities;
    const verdict = target.status === "skipped" ? "SKIP " : target.status === "success" ? "BUILT" : "FAIL ";
    options.io.stdout(
      target.format
        ? `${verdict}  ${id} → ${target.output}  (Agent Plugins ${target.specVersion}) — agent compatibility: ${target.agentCompatibility}`
        : `${verdict}  ${id} → ${target.output}  (${target.adapter}, harness ${target.requestedVersion}) — ${counts.exact} exact, ${counts.emulated} emulated, ${counts.approximate} approximate, ${counts.unsupported} unsupported`,
    );
    for (const line of describePackageHooks(target)) options.io.stdout(`         ${line}`);
    if (target.standard?.externalCommands.length)
      options.io.stdout(
        `         external commands: ${target.standard.externalCommands.join(", ")}${target.standard.node ? ` (generated runtime: Node ${target.standard.node})` : ""}`,
      );
    if (target.projection !== undefined) options.io.stdout(`         ${describeProjection(target.projection)}`);
    if (target.project?.authorExclusions)
      options.io.stdout(
        `         ${target.project.authorExclusions.matches.filter((match) => match.status === "omitted").length} author exclusions, ${target.project.authorExclusions.matches.filter((match) => match.status === "exposed").length} exposures`,
      );
    for (const artifact of target.artifacts ?? []) {
      options.io.stdout(`         ${artifact}`);
    }
  }
  if (result.report.components) {
    options.io.stdout(
      `\nAgent Plugin ${result.report.components.root} → ${result.report.components.targets.join(", ")}`,
    );
  }
  const commands = describeMcpCommands(result.report.mcpServers);
  if (commands.length > 0 && result.report.components === undefined) options.io.stdout("\nMCP commands");
  for (const line of commands) options.io.stdout(line);
  options.io.stdout(
    result.ok
      ? `\nbuild succeeded${result.reportPath ? `; report written to ${result.reportPath}` : ""}`
      : "\nbuild failed: no artifacts were committed.",
  );
  return result.ok ? 0 : 2;
}
