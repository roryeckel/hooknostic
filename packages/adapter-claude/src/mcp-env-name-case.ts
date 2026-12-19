import type { AgentPluginComponentSupport, AgentPluginMcpServer } from "@hooknostic/agent-plugin";

/**
 * Claude, starting a plugin's stdio server on Windows, passes it one spelling
 * of a name that Claude's own environment and the server's env block both
 * hold, and in every collision captured that spelling was the all-uppercase
 * one (`.capture/claude-mcp-env-spelling`). Agent Plugins 1.0 has the declared
 * entry replace same-name entries by the platform's rules (9.1), so a declared
 * key that is not all-uppercase can lose its value (ADR-0019).
 */
export const ENVIRONMENT_NAME_CASE_DEVIATION = "mcp-environment-name-case";

/**
 * The declared env keys of a stdio server that Claude may not deliver.
 *
 * Claude merged spellings as toUpperCase() does, a dotless ı with I included,
 * though Windows keeps those two apart, and the declared spelling lost each
 * time it was not the uppercase one. A declared all-uppercase key won. So a key
 * is reported when toUpperCase() changes it. Which ambient names a consumer's
 * Claude will hold cannot be known at build time.
 */
export function claudeShadowedEnvKeys(server: AgentPluginMcpServer): string[] {
  if (server.type !== "stdio") return [];
  return Object.keys(server.env ?? {}).filter((key) => key !== key.toUpperCase());
}

/** Whether the resolved cell declares Claude's environment-name merge for this component. */
export function declaresEnvironmentNameCase(cell: AgentPluginComponentSupport | undefined): boolean {
  return cell?.deviations?.some((deviation) => deviation.id === ENVIRONMENT_NAME_CASE_DEVIATION) ?? false;
}

export function environmentNameCaseReason(name: string, keys: readonly string[]): string {
  const [first] = keys;
  return `MCP server ${JSON.stringify(name)} declares env ${keys.length === 1 ? "key" : "keys"} ${keys.map((key) => JSON.stringify(key)).join(", ")}, which ${keys.length === 1 ? "is" : "are"} not all-uppercase. On Windows, when Claude's own environment holds another spelling of the name, such as ${JSON.stringify(first!.toUpperCase())}, Claude starts the server with that variable and drops the declared one, where Agent Plugins 1.0 requires the server to receive the declared value.`;
}
