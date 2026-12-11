import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

import { contentsText } from "@hooknostic/agent-plugin";
import type {
  DetectionResult,
  GeneratedArtifact,
  HarnessAdapter,
  PluginIR,
  RuntimeBundle,
  TargetSpec,
} from "@hooknostic/core";
import { detectCommandVersion, resolveCapabilityMatrix } from "@hooknostic/core";
import type { CapabilityLevels } from "@hooknostic/runtime";
import type { RuntimePolicy, SupportLevel } from "@hooknostic/sdk";

import { applyCodex } from "./apply.js";
import { decodeCodex } from "./decode.js";
import { CODEX_NATIVE_EVENT, codexHookRuntimePath, generateCodexArtifacts } from "./generate.js";
import { codexHarness } from "./harness.js";
import { codexCapabilityProfiles } from "./profile.js";
import { projectComponentProfiles, projectComponents, projectIntegration } from "./project.js";
import { codexAgentPluginProjector } from "./project-agent-plugin.js";
import { codexSkillPolicy } from "./skill-policy.js";
import {
  classifyCodexTool,
  CODEX_FILE_SHAPES,
  CODEX_SHELL_SHAPES,
  codexFileCodec,
  codexShellCodec,
} from "./toolmap.js";
import { validateCodexEffect } from "./validate.js";
export { codexHarness } from "./harness.js";

export { applyCodex } from "./apply.js";
export { CodexDecodeError, decodeCodex } from "./decode.js";
export {
  CODEX_NATIVE_EVENT,
  CODEX_PLUGIN_HOOKS_PATH,
  CODEX_PLUGIN_MANIFEST_PATH,
  CODEX_PLUGIN_MODE_RANGE,
  CODEX_PLUGIN_RUNTIME_PATH,
  generateCodexArtifacts,
} from "./generate.js";
export { CODEX_LEGACY_RANGE, CODEX_MODEL_REQUEST_RANGE, codexCapabilityProfiles } from "./profile.js";
export { codexAgentPluginProjector } from "./project-agent-plugin.js";
export { runCodexCommandShim } from "./shim.js";
export type { CodexShimOptions } from "./shim.js";
export {
  classifyCodexTool,
  codexFileCodec,
  codexShellCodec,
  CODEX_FILE_SHAPES,
  CODEX_SHELL_SHAPES,
} from "./toolmap.js";

function resolveShimPath(): string {
  try {
    return createRequire(import.meta.url).resolve("@hooknostic/adapter-codex/shim");
  } catch {
    return fileURLToPath(new URL("./shim.ts", import.meta.url));
  }
}

/** Shim entry source for the generated per-target runtime bundle. */
export function codexShimEntrySource(options: {
  targetId?: string;
  entryImportPath: string;
  capabilities: CapabilityLevels;
  policy: RuntimePolicy;
  minimumCapabilityLevel?: SupportLevel;
  harnessVersion?: string;
  pluginRootOffset?: string;
}): string {
  return [
    `import { runCodexCommandShim${options.pluginRootOffset !== undefined ? ", pluginRootFrom" : ""} } from "@hooknostic/adapter-codex/shim";`,
    // Loaded lazily so the shim claims stdout before plugin modules evaluate.
    `await runCodexCommandShim(() => import(${JSON.stringify(options.entryImportPath)}), {`,
    `  targetId: ${JSON.stringify(options.targetId ?? "codex")},`,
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
    `});`,
    "",
  ].join("\n");
}

export function codexAdapter(): HarnessAdapter {
  return {
    id: "codex",
    adapterVersion: "0.14.2", // kept equal to package.json by versions.test.ts
    harness: codexHarness,
    projectPaths: [".codex/hooks.json", ".codex/config.toml", ".agents/skills"],
    // Live-probed on 0.156.1 (.capture/codex-worktree-hooks). config.toml's
    // other keys stay per-worktree in source, so only hooks are declared.
    rootCheckoutProjectPaths: [".codex/hooks.json"],
    projectIntegration,
    projectComponents,
    projectComponentProfiles,
    skillInvocationPolicy: {
      destination: ".agents/skills",
      discoveryDirectories: [".codex/skills"],
      projectFiles: codexSkillPolicy,
    },
    projectMcpOptions: { startupTimeoutMs: true },
    agentPluginProjector: codexAgentPluginProjector,
    // Codex spawns `node <artifact>` per hook event.
    shimExecution: "command",

    hookRuntimePath(delivery) {
      return codexHookRuntimePath(delivery);
    },

    shellCodec: codexShellCodec,
    shellShapes: CODEX_SHELL_SHAPES,
    fileCodec: codexFileCodec,
    fileShapes: CODEX_FILE_SHAPES,
    classifyTool: classifyCodexTool,
    shellDialect: {
      source: "none",
      rationale:
        "The model selects the interpreter per call and no hook input carries the selector: identical " +
        "Bash payloads ran PowerShell and cmd on Windows, and bash, zsh, dash and PowerShell on Linux. A hook " +
        "meets the unknown case on every shell call (upstream openai/codex#44836).",
      evidence: ".capture/shell-dialects",
    },

    supportedHarnessVersions() {
      return codexCapabilityProfiles.map((p) => p.range);
    },

    supportedDeliveries() {
      return ["project", "package"] as const;
    },

    shimEntry(options) {
      return codexShimEntrySource(options);
    },

    shimAliases() {
      return { "@hooknostic/adapter-codex/shim": resolveShimPath() };
    },

    capabilities(target: TargetSpec) {
      return resolveCapabilityMatrix("codex", codexCapabilityProfiles, target.version);
    },

    async detect(): Promise<DetectionResult> {
      return detectCommandVersion("codex", {
        notFoundDetail: "codex CLI not found on PATH",
      });
    },

    async compile(plugin: PluginIR, target: TargetSpec, bundle: RuntimeBundle, options): Promise<GeneratedArtifact[]> {
      return generateCodexArtifacts(plugin, target, bundle, options);
    },

    async validateArtifacts(artifacts, _target) {
      const diagnostics = [];
      const hooksJson = artifacts.find((a) => a.path === ".codex/hooks.json");
      if (hooksJson) {
        try {
          const parsed = JSON.parse(contentsText(hooksJson.contents)) as {
            hooks?: Record<string, unknown>;
          };
          const validNames = new Set(Object.values(CODEX_NATIVE_EVENT));
          for (const eventName of Object.keys(parsed.hooks ?? {})) {
            if (!validNames.has(eventName)) {
              diagnostics.push({
                code: "HN301" as const,
                severity: "error" as const,
                target: "codex",
                message: `generated hooks.json contains unknown native event "${eventName}".`,
              });
            }
          }
        } catch (error) {
          diagnostics.push({
            code: "HN301" as const,
            severity: "error" as const,
            target: "codex",
            message: `generated hooks.json is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
          });
        }
      }
      return diagnostics;
    },

    runtime: {
      async decode(nativeEvent, invocation) {
        return decodeCodex(nativeEvent, invocation);
      },
      apply: applyCodex,
      validateEffect: validateCodexEffect,
    },
  };
}
