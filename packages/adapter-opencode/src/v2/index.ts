import type { HarnessAdapter, ShimEntryOptions } from "@hooknostic/core";
import { detectCommandVersion, modelSourcesOf, resolveCapabilityMatrix } from "@hooknostic/core";
import type { ModelSources } from "@hooknostic/sdk";

import { generateOpenCodeArtifacts, opencodeHookRuntimePath } from "../generate.js";
import { validateOpenCodeDispatchEffect } from "../validate.js";
import { planOpenCodeV2Application } from "./apply.js";
import { decodeOpenCodeV2 } from "./decode.js";
import { opencodeV2Harness } from "./harness.js";
import { opencodeV2CapabilityProfiles } from "./profile.js";
import {
  opencodeV2Projector,
  opencodeV2ProjectProfiles,
  projectOpenCodeV2Components,
  projectOpenCodeV2Integration,
} from "./project.js";
import { opencodeV2SkillPolicy } from "./skill-policy.js";
import {
  classifyOpenCodeV2Tool,
  OPENCODE_V2_FILE_SHAPES,
  OPENCODE_V2_SHELL_SHAPES,
  opencodeV2FileCodec,
  opencodeV2ShellCodec,
  opencodeV2ToolCwd,
} from "./toolmap.js";

/**
 * Whether the decoder sets `tool.cwd` for a target range: where the range's
 * resolved ratings claim it on both tool events, through the same resolution a
 * build uses (ADR-0045). A range reaching a build no capture establishes it on
 * resolves it absent. Without a range (the reference build's classification),
 * no.
 */
function toolCwdFor(range: string | undefined): boolean {
  if (range === undefined) return false;
  const fields = resolveCapabilityMatrix("opencode", opencodeV2CapabilityProfiles, range).fields ?? {};
  return (["tool.before.tool.cwd", "tool.after.tool.cwd"] as const).every((id) => fields[id]?.level === "exact");
}

/**
 * The native sources of each model field a target range rates (ADR-0049),
 * through the same resolution a build uses. Without a range, none.
 */
function modelFor(range: string | undefined): ModelSources | undefined {
  if (range === undefined) return undefined;
  return modelSourcesOf(resolveCapabilityMatrix("opencode", opencodeV2CapabilityProfiles, range).fields);
}

export function opencodeV2ShimEntrySource(options: ShimEntryOptions): string {
  const model = modelFor(options.targetRange);
  return [
    `import plugin from ${JSON.stringify(options.entryImportPath)};`,
    `import { setupOpenCodeV2${options.pluginRootOffset !== undefined ? ", pluginRootFrom" : ""} } from "@hooknostic/adapter-opencode/shim";`,
    `const options = ${JSON.stringify({ targetId: options.targetId, capabilities: options.capabilities, policy: options.policy, minimumCapabilityLevel: options.minimumCapabilityLevel, harnessVersion: options.harnessVersion, ...(toolCwdFor(options.targetRange) ? { toolCwd: true } : {}), ...(model !== undefined && Object.keys(model).length > 0 ? { model } : {}) })};`,
    ...(options.pluginRootOffset !== undefined
      ? [`options.pluginRoot = pluginRootFrom(import.meta.url, ${JSON.stringify(options.pluginRootOffset)});`]
      : []),
    `export const HooknosticPlugin = { id: "hooknostic." + plugin.name + ${JSON.stringify(`.${options.targetId ?? "opencode"}`)}, setup: ctx => setupOpenCodeV2(plugin, options, ctx) };`,
    "export default HooknosticPlugin;",
    "",
  ].join("\n");
}

export function opencodeV2Adapter(
  shimAliases: () => Record<string, string>,
  validateArtifacts: NonNullable<HarnessAdapter["validateArtifacts"]>,
): HarnessAdapter {
  return {
    id: "opencode",
    adapterVersion: "0.14.2",
    harness: opencodeV2Harness,
    projectPaths: [".opencode/plugins", ".agents/skills", "opencode.json", "opencode.jsonc"],
    projectIntegration: projectOpenCodeV2Integration,
    projectComponents: projectOpenCodeV2Components,
    projectComponentProfiles: opencodeV2ProjectProfiles,
    skillInvocationPolicy: {
      destination: ".agents/skills",
      discoveryDirectories: [".claude/skills", ".opencode/skills", ".opencode/skill"],
      projectFiles: opencodeV2SkillPolicy,
    },
    agentPluginProjector: opencodeV2Projector,
    projectMcpOptions: { startupTimeoutMs: true, oauthOptOut: true },
    shimExecution: "module",
    publishesNpmPackage: true,
    hookRuntimePath: opencodeHookRuntimePath,
    shimEntry: opencodeV2ShimEntrySource,
    shimAliases,
    validateArtifacts,
    shellCodec: opencodeV2ShellCodec,
    shellShapes: OPENCODE_V2_SHELL_SHAPES,
    fileCodec: opencodeV2FileCodec,
    fileShapes: OPENCODE_V2_FILE_SHAPES,
    // For the target's range, as its shim decodes (ADR-0045).
    classifyTool: (nativeName, input, reported, range) =>
      classifyOpenCodeV2Tool(nativeName, input, reported, toolCwdFor(range)),
    toolCwd: {
      source: "input",
      fromInput: opencodeV2ToolCwd,
      rationale:
        "The shell tool's workdir, when it is fully qualified in the path convention of the machine OpenCode runs on, " +
        "which the event's directory shows (a drive-letter path on Windows, a root path on POSIX): one was captured, and " +
        "the command ran there. A relative or ambiguous workdir and a call without one get none: which directory OpenCode " +
        "resolves them against in nested checkouts is not established. File tools get none either, and so does a target " +
        "range reaching 2.0.29 to 2.1.x, where no hook input showing the workdir was kept. It follows the input through a " +
        "rewrite.",
      evidence: "fixtures/opencode/2.0",
    },
    shellDialect: {
      source: "statement",
      rationale:
        "From the shell the harness states in its shell tool description before a call (context hook): posix for " +
        "bash and zsh, powershell for powershell and pwsh, cmd for cmd. Absent until a statement is heard for the " +
        "session, for any other shell (the host's shell setting, SHELL and PATH choose it), and on a build that " +
        "words the statement differently.",
      evidence: ".capture/shell-dialects",
    },
    supportedHarnessVersions: () => opencodeV2CapabilityProfiles.map((p) => p.range),
    supportedDeliveries: () => ["project", "package"],
    capabilities: (target) => resolveCapabilityMatrix("opencode", opencodeV2CapabilityProfiles, target.version),
    detect: () => detectCommandVersion("opencode"),
    async compile(plugin, target, bundle) {
      const artifacts = generateOpenCodeArtifacts(plugin, target, bundle);
      const entry = artifacts.find((a) => a.path === "index.js");
      if (entry) entry.contents = 'export { default } from "./hooknostic.js";\n';
      return artifacts;
    },
    runtime: {
      // The shim registers the compaction callback for model.request.before
      // hooks as well as context.compact.before ones, so a caller decoding it as
      // the former names that event, as the shim does with its modelRequest flag.
      decode: async (raw, invocation, registeredFor) => {
        const model = modelFor(invocation.targetRange);
        return decodeOpenCodeV2(
          raw,
          invocation,
          {},
          {
            toolCwd: toolCwdFor(invocation.targetRange),
            ...(model === undefined ? {} : { model }),
            ...(registeredFor === "model.request.before" ? { modelRequest: true } : {}),
          },
        );
      },
      apply: async (result) => ({ body: planOpenCodeV2Application(result) }),
      validateEffect: validateOpenCodeDispatchEffect,
    },
  };
}
