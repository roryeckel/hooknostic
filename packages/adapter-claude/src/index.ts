import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

import { contentsText, isJsonObject } from "@hooknostic/agent-plugin";
import type {
  DetectionResult,
  GeneratedArtifact,
  HarnessAdapter,
  PluginIR,
  RuntimeBundle,
  TargetSpec,
} from "@hooknostic/core";
import { detectCommandVersion, isRangeFullyCovered, modelSourcesOf, resolveCapabilityMatrix } from "@hooknostic/core";
import type { CapabilityLevels } from "@hooknostic/runtime";
import type { ModelSources, RuntimePolicy, SupportLevel } from "@hooknostic/sdk";

import { applyClaude } from "./apply.js";
import { sessionBridge } from "./bridge.js";
import { decodeClaude } from "./decode.js";
import { claudeHookRuntimePath, generateClaudeArtifacts } from "./generate.js";
import { claudeHarness } from "./harness.js";
import { CLAUDE_EXEC_FORM_FLOOR, claudeCapabilityProfiles, installationControls } from "./profile.js";
import { projectComponentProfiles, projectComponents, projectIntegration } from "./project.js";
import { claudeAgentPluginProjector } from "./project-agent-plugin.js";
import { claudeSkillPolicy } from "./skill-policy.js";
import { claudeNativeStandIn } from "./standin.js";
import {
  classifyClaudeTool,
  CLAUDE_FILE_SHAPES,
  CLAUDE_SHELL_SHAPES,
  claudeFileCodec,
  claudeShellCodec,
} from "./toolmap.js";
import { validateClaudeEffect } from "./validate.js";
export { claudeHarness } from "./harness.js";
export { COPILOT_EXCLUSION } from "./project.js";

export { applyClaude } from "./apply.js";
export { ClaudeDecodeError, decodeClaude } from "./decode.js";
export {
  CLAUDE_NATIVE_EVENT,
  CLAUDE_PLUGIN_SESSION_END_BUDGET_MS,
  claudeSessionEndBudgetBuilds,
  generateClaudeArtifacts,
} from "./generate.js";
export { CLAUDE_EXEC_FORM_FLOOR, CLAUDE_MODEL_FLOOR, CLAUDE_MODEL_RANGE, claudeCapabilityProfiles } from "./profile.js";

/**
 * What HN203 adds for a Claude target range that reaches below the exec-form
 * floor: why such a range is refused, what a user changes, and where the
 * migration is documented. Nothing for any other uncovered range, such as one
 * reaching past 3.
 */
export function claudeRangeRemediation(requestedRange: string): string | undefined {
  if (isRangeFullyCovered(requestedRange, [`>=${CLAUDE_EXEC_FORM_FLOOR}`])) return undefined;
  return (
    `Claude Code before ${CLAUDE_EXEC_FORM_FLOOR} drops an exec-form hook entry's args, the only form Hooknostic ` +
    `generates, so hooks built for those builds never ran there. Set this target's version to ` +
    `"${claudeHarness.recommendedRange}" or a narrower range inside it, upgrade any older Claude Code, rebuild and ` +
    `redeploy the package (or rerun hooknostic sync for project delivery), and run hooknostic doctor to check each ` +
    // A link, because an installed CLI has no docs/ folder.
    `installed build: https://github.com/roryeckel/hooknostic/blob/master/docs/getting-started.md` +
    `#claude-code-before-${CLAUDE_EXEC_FORM_FLOOR.replaceAll(".", "")}.`
  );
}
export { claudeAgentPluginProjector, projectAgentPluginToClaude } from "./project-agent-plugin.js";
export { runClaudeCommandShim } from "./shim.js";
export type { ClaudeShimOptions } from "./shim.js";
export {
  classifyClaudeTool,
  claudeFileCodec,
  claudeShellCodec,
  CLAUDE_FILE_SHAPES,
  CLAUDE_SHELL_SHAPES,
} from "./toolmap.js";

function resolveShimPath(): string {
  try {
    return createRequire(import.meta.url).resolve("@hooknostic/adapter-claude/shim");
  } catch {
    // Unbundled fallback: the shim lives next to this module.
    return fileURLToPath(new URL("./shim.ts", import.meta.url));
  }
}

/**
 * Source for the generated per-target shim entry module. The build pipeline
 * bundles this (with the user's entry) into the self-contained
 * runtime/hooknostic.mjs artifact.
 */
export function claudeShimEntrySource(options: {
  targetId?: string;
  entryImportPath: string;
  capabilities: CapabilityLevels;
  policy: RuntimePolicy;
  minimumCapabilityLevel?: SupportLevel;
  harnessVersion?: string;
  pluginRootOffset?: string;
  model?: ModelSources;
}): string {
  return [
    // The /shim subpath keeps compile-time-only machinery (core, esbuild)
    // out of the generated runtime bundle.
    `import { runClaudeCommandShim${options.pluginRootOffset !== undefined ? ", pluginRootFrom" : ""} } from "@hooknostic/adapter-claude/shim";`,
    // Loaded lazily so the shim claims stdout before plugin modules evaluate.
    `await runClaudeCommandShim(() => import(${JSON.stringify(options.entryImportPath)}), {`,
    `  targetId: ${JSON.stringify(options.targetId ?? "claude")},`,
    `  capabilities: ${JSON.stringify(options.capabilities)},`,
    ...(options.minimumCapabilityLevel !== undefined
      ? [`  minimumCapabilityLevel: ${JSON.stringify(options.minimumCapabilityLevel)},`]
      : []),
    `  policy: ${JSON.stringify(options.policy)},`,
    ...(options.harnessVersion !== undefined ? [`  harnessVersion: ${JSON.stringify(options.harnessVersion)},`] : []),
    // Resolved from the artifact's own location (ADR-0020): the offset is fixed
    // by where this adapter places the runtime relative to the package root.
    ...(options.pluginRootOffset !== undefined
      ? [`  pluginRoot: pluginRootFrom(import.meta.url, ${JSON.stringify(options.pluginRootOffset)}),`]
      : []),
    ...(options.model !== undefined && Object.keys(options.model).length > 0
      ? [`  model: ${JSON.stringify(options.model)},`]
      : []),
    `});`,
    "",
  ].join("\n");
}

/**
 * The native sources of each model field a target range rates (ADR-0049),
 * through the same resolution a build uses. Without a range, none.
 */
function modelFor(range: string | undefined): ModelSources | undefined {
  if (range === undefined) return undefined;
  return modelSourcesOf(resolveCapabilityMatrix("claude", claudeCapabilityProfiles, range).fields);
}

export function claudeAdapter(): HarnessAdapter {
  return {
    id: "claude",
    adapterVersion: "0.16.0", // kept equal to package.json by versions.test.ts
    harness: claudeHarness,
    projectPaths: [".claude/settings.json", ".claude/skills", ".mcp.json"],
    // disabledMcpjsonServers in .claude/settings.json keeps a named root
    // .mcp.json server from starting, and GitHub Copilot CLI ignores the key
    // although it reads the file (2.1.238 and 2.1.306,
    // claude-mcp-fence-probe.mjs; Copilot 1.0.101, foreign-components-probe.sh).
    sharedProjectMcp: {
      file: ".mcp.json",
      disable: { path: ".claude/settings.json", key: ["disabledMcpjsonServers"] },
    },
    projectIntegration,
    projectComponents,
    projectComponentProfiles,
    skillInvocationPolicy: { destination: ".claude/skills", projectFiles: claudeSkillPolicy },
    agentPluginProjector: claudeAgentPluginProjector,
    directAgentPluginControl: {
      specVersion: "1.1.0",
      scope: ["SessionStart", "UserPromptSubmit", "Stop"],
      rationale:
        "On Windows and Linux x64, Claude Code -p with --plugin-dir or a local marketplace ran none of the standard package's SessionStart, UserPromptSubmit or Stop commands, even when installed alone.",
      validatedOn: installationControls,
    },
    sessionBridge,
    // Claude spawns `node <artifact>` per hook event.
    shimExecution: "command",

    hookRuntimePath() {
      return claudeHookRuntimePath();
    },

    shellCodec: claudeShellCodec,
    shellShapes: CLAUDE_SHELL_SHAPES,
    fileCodec: claudeFileCodec,
    fileShapes: CLAUDE_FILE_SHAPES,
    classifyTool: classifyClaudeTool,
    toolCwd: {
      source: "none",
      rationale:
        "Bash takes no directory, and the payload's cwd follows Claude, moving after a cd or into a worktree (vendor " +
        "documentation). That a call runs in it is inferred, not captured, so no tool event carries tool.cwd; read " +
        "session.cwd, the directory the harness reports for the event.",
      evidence: "fixtures/claude/2.1",
    },
    shellDialect: {
      source: "tool",
      rationale:
        "Bash is posix and PowerShell is powershell. Each tool ran only shells of its " +
        "family in every captured host configuration, so the tool name establishes it; the family, not the " +
        "interpreter (Bash ran bash and zsh, PowerShell both editions). A Windows host without Git for Windows " +
        "produced no Bash call: where Claude Code started, PowerShell was its only shell tool. A Monitor " +
        "command's shell view carries no dialect: no capture has established which interpreter runs it.",
      evidence: ".capture/shell-dialects",
    },

    supportedHarnessVersions() {
      return claudeCapabilityProfiles.map((p) => p.range);
    },

    supportedDeliveries() {
      return ["package", "project"] as const;
    },

    shimEntry(options) {
      const model = modelFor(options.targetRange);
      return claudeShimEntrySource({ ...options, ...(model === undefined ? {} : { model }) });
    },

    shimAliases() {
      // User projects depend only on the SDK; resolve our shim through the
      // package graph so the path survives CLI bundling.
      return { "@hooknostic/adapter-claude/shim": resolveShimPath() };
    },

    capabilities(target: TargetSpec) {
      return resolveCapabilityMatrix("claude", claudeCapabilityProfiles, target.version, {
        rangeRemediation: claudeRangeRemediation,
      });
    },

    async detect(): Promise<DetectionResult> {
      return detectCommandVersion("claude", {
        notFoundDetail: "claude CLI not found on PATH",
      });
    },

    async compile(plugin: PluginIR, target: TargetSpec, bundle: RuntimeBundle, options): Promise<GeneratedArtifact[]> {
      return generateClaudeArtifacts(plugin, target, bundle, options);
    },

    async validateArtifacts(artifacts, _target) {
      const diagnostics = [];
      const hooksJson = artifacts.find((a) => a.path === "hooks/hooks.json");
      if (hooksJson) {
        try {
          const parsed = JSON.parse(contentsText(hooksJson.contents)) as unknown;
          if (!isJsonObject(parsed) || !isJsonObject(parsed["hooks"])) {
            throw new Error("document and hooks field must be objects");
          }
          for (const [eventName, entries] of Object.entries(parsed["hooks"])) {
            if (!Array.isArray(entries)) {
              throw new Error(`hooks.${eventName} must be an array`);
            }
          }
        } catch (error) {
          diagnostics.push({
            code: "HN301" as const,
            severity: "error" as const,
            target: "claude",
            message: `generated hooks.json is invalid: ${error instanceof Error ? error.message : String(error)}`,
          });
        }
      }
      return diagnostics;
    },

    runtime: {
      async decode(nativeEvent, invocation) {
        const model = modelFor(invocation.targetRange);
        return decodeClaude(nativeEvent, invocation, model === undefined ? {} : { model });
      },
      apply: applyClaude,
      validateEffect: validateClaudeEffect,
      nativeStandIn: claudeNativeStandIn,
    },
  };
}
