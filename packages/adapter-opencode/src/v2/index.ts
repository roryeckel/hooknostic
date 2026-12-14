import type { HarnessAdapter, ShimEntryOptions } from "@hooknostic/core";
import { detectCommandVersion, resolveCapabilityMatrix } from "@hooknostic/core";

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

export function opencodeV2ShimEntrySource(options: ShimEntryOptions): string {
  return [
    `import plugin from ${JSON.stringify(options.entryImportPath)};`,
    `import { setupOpenCodeV2${options.pluginRootOffset !== undefined ? ", pluginRootFrom" : ""} } from "@hooknostic/adapter-opencode/shim";`,
    `const options = ${JSON.stringify({ targetId: options.targetId, capabilities: options.capabilities, policy: options.policy, minimumCapabilityLevel: options.minimumCapabilityLevel, harnessVersion: options.harnessVersion })};`,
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
    classifyTool: classifyOpenCodeV2Tool,
    toolCwd: {
      source: "input",
      fromInput: opencodeV2ToolCwd,
      rationale:
        "The shell tool's workdir, when it is an absolute path: one was captured, and the command ran there. A relative " +
        "workdir and a call without one get none: which directory OpenCode resolves them against in nested checkouts is " +
        "not established. File tools get none either. It follows the input through a rewrite.",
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
      decode: async (raw, invocation) => decodeOpenCodeV2(raw, invocation),
      apply: async (result) => ({ body: planOpenCodeV2Application(result) }),
      validateEffect: validateOpenCodeDispatchEffect,
    },
  };
}
