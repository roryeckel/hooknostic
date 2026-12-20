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
import { detectCommandVersion, modelSourcesOf, resolveCapabilityMatrix } from "@hooknostic/core";
import type { CapabilityLevels } from "@hooknostic/runtime";
import type { ModelSources, RuntimePolicy, SupportLevel } from "@hooknostic/sdk";

import { applyCodex } from "./apply.js";
import { sessionBridge } from "./bridge.js";
import { decodeCodex } from "./decode.js";
import { CODEX_NATIVE_EVENT, codexHookRuntimePath, generateCodexArtifacts } from "./generate.js";
import { codexHarness } from "./harness.js";
import { codexCapabilityProfiles, manifestControls } from "./profile.js";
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
export {
  CODEX_LEGACY_RANGE,
  CODEX_MODEL_REQUEST_NO_TOOL_CWD_RANGE,
  CODEX_MODEL_REQUEST_RANGE,
  CODEX_MODEL_0175_RANGE,
  CODEX_TOOL_CWD_RANGE,
  codexCapabilityProfiles,
} from "./profile.js";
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
  toolCwd?: boolean;
  model?: ModelSources;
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
    ...(options.toolCwd === true ? [`  toolCwd: true,`] : []),
    ...(options.model !== undefined && Object.keys(options.model).length > 0
      ? [`  model: ${JSON.stringify(options.model)},`]
      : []),
    `});`,
    "",
  ].join("\n");
}

/**
 * Whether the decoder sets `tool.cwd` for a target range: where the range's
 * resolved ratings claim it on both tool events, through the same resolution a
 * build uses (ADR-0045). A range reaching any build outside CODEX_TOOL_CWD_RANGE
 * (0.175.0 and 0.177.4) resolves it absent, and a decoder that set it there
 * would hand that target a field its build refuses. Without a range (the
 * reference build), no.
 */
function toolCwdFor(range: string | undefined): boolean {
  if (range === undefined) return false;
  const fields = resolveCapabilityMatrix("codex", codexCapabilityProfiles, range).fields ?? {};
  return (["tool.before.tool.cwd", "tool.after.tool.cwd"] as const).every((id) => fields[id]?.level === "exact");
}

/**
 * The native sources of each model field a target range rates (ADR-0049),
 * through the same resolution a build uses: what the decoder fills `model`
 * from. Without a range, none, as for `tool.cwd`.
 */
function modelFor(range: string | undefined): ModelSources | undefined {
  if (range === undefined) return undefined;
  return modelSourcesOf(resolveCapabilityMatrix("codex", codexCapabilityProfiles, range).fields);
}

export function codexAdapter(): HarnessAdapter {
  return {
    id: "codex",
    adapterVersion: "0.16.0", // kept equal to package.json by versions.test.ts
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
    directAgentPluginControl: {
      specVersion: "1.1.0",
      scope: "manifest",
      rationale:
        'On Windows and Linux x64, Codex plugin add from a local marketplace rejected the bare 1.1.0 manifest with "missing or invalid plugin.json". Changing only its schema to 1.0.0 let it install.',
      validatedOn: manifestControls,
    },
    sessionBridge,
    // Codex spawns `node <artifact>` per hook event.
    shimExecution: "command",

    hookRuntimePath(delivery) {
      return codexHookRuntimePath(delivery);
    },

    shellCodec: codexShellCodec,
    shellShapes: CODEX_SHELL_SHAPES,
    fileCodec: codexFileCodec,
    fileShapes: CODEX_FILE_SHAPES,
    // For the target's range, as its shim decodes: a stated directory applies
    // only where the range rates tool.cwd (ADR-0045).
    classifyTool: (nativeName, input, reported, range) =>
      classifyCodexTool(
        nativeName,
        input,
        reported?.cwd === undefined ? undefined : { cwd: reported.cwd },
        toolCwdFor(range),
      ),
    toolCwd: {
      source: "envelope",
      // Both come from stdin's cwd.
      sameAsSessionCwd: true,
      rationale:
        "On 0.175.0 and 0.177.4 only: stdin's cwd on a Bash (exec_command) PreToolUse or PostToolUse not marked " +
        "tool_target_is_remote or review_only, and on an intercepted apply_patch's marked local (parent_tool_use_id with " +
        "tool_target_is_remote: false). Never on other tools, on PermissionRequest, on other builds (0.176.x and 0.177.0 to " +
        "0.177.3 included), or after an input rewrite. That an unmarked Bash event is local is source-read at each rated " +
        "build's tag, by ADR-0045's exception to ADR-0043 and its 2026-12-14 standing rule; a target gets it only with a " +
        "range within those builds (such as 0.177.4 itself). Assumes no codex app-server client registers a dynamic tool " +
        "whose flattened name is Bash: one would get the hook host's directory as tool.cwd, and the event cannot show it.",
      evidence: ".capture/codex-tool-cwd",
    },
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
      const model = modelFor(options.targetRange);
      return codexShimEntrySource({
        ...options,
        toolCwd: toolCwdFor(options.targetRange),
        ...(model === undefined ? {} : { model }),
      });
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
        const model = modelFor(invocation.targetRange);
        return decodeCodex(nativeEvent, invocation, {
          toolCwd: toolCwdFor(invocation.targetRange),
          ...(model === undefined ? {} : { model }),
        });
      },
      apply: applyCodex,
      validateEffect: validateCodexEffect,
    },
  };
}
