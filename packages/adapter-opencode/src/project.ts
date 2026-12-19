import { realpath } from "node:fs/promises";

import type { AgentPluginProjectionProfile, SkillTextTarget } from "@hooknostic/agent-plugin";
import type { ProjectComponents } from "@hooknostic/agent-plugin";
import { RELATIVE_SKILL_TEXT, skillInvocationPolicyProfiles } from "@hooknostic/agent-plugin";
import type {
  GeneratedArtifact,
  HookProjectIntegration,
  ProjectComponentOptions,
  ProjectIntegration,
} from "@hooknostic/core";
import { portableRelative, projectMcpLauncher, projectSkillFiles, REMOTE_ENVIRONMENT_SOURCE } from "@hooknostic/core";

import { opencodeHarness } from "./harness.js";
import { RUNTIME_LAUNCHER, RUNTIME_PLUGIN_ROOT, translateMcp } from "./project-agent-plugin.js";
import {
  OPENCODE_SKILL_POLICY_RATIONALE,
  opencodeNewerSkillPolicyValidation,
  opencodeNumericPermissionValidation,
  opencodePermissionOrderValidation,
  opencodePermissionPreservationValidation,
  opencodeProjectSkillPolicyValidation,
  skillPermissionSource,
} from "./skill-policy.js";
import { OPENCODE_SKILL_REFERENCE_DEGRADATION, OPENCODE_SKILL_TEXT_RATIONALE } from "./skill-text.js";
/** Project wiring whose `.opencode/plugins` module is `wrap(importPathOfArtifact)`. */
export function projectIntegrationWith(wrap: (importPath: string) => string) {
  return (artifacts: readonly GeneratedArtifact[], output: string): HookProjectIntegration => {
    const importPath = (path: string): string =>
      path
        .split("/")
        .map((segment) => encodeURIComponent(segment))
        .join("/");
    const files = [
      {
        path: ".opencode/plugins/.gitattributes",
        contents: ".gitattributes -text\nhooknostic.js -text\nhooknostic-components.js -text\n",
      },
      ...artifacts
        .filter((a) => a.path.startsWith(".opencode/plugins/"))
        .map((a) => ({ path: a.path, contents: wrap("../../" + importPath(output + "/" + a.path)) })),
    ];
    return {
      files,
      entries: [],
      guidance: ["Restart OpenCode to reload project modules; execution has not been observed by this command."],
    };
  };
}

export const projectIntegration = projectIntegrationWith(
  (importPath) => `export { default } from ${JSON.stringify(importPath)};\n`,
);

export async function projectComponents(
  source: ProjectComponents,
  root: string,
  output: string,
  _config: string,
  options: ProjectComponentOptions,
  emitMcp?: (body: string) => string,
  skillText: { target: SkillTextTarget; reference: (name: string) => string } = {
    target: { ...RELATIVE_SKILL_TEXT, harness: "opencode" },
    reference: (name) => `/${name}`,
  },
): Promise<ProjectIntegration> {
  // OpenCode discovers .agents/skills natively. Copy the loader's filtered
  // inventory there instead of naming its unfiltered source directory through
  // skills.paths, which would re-expose excluded files and rejected siblings.
  const result = projectSkillFiles(source, root, ".agents/skills", {
    target: {
      ...skillText.target,
      skillReferences: new Map(source.skills.map(({ name }) => [name, skillText.reference(name)])),
    },
    harness: "OpenCode",
  });
  const skillPolicies =
    options.invocationPolicies ??
    Object.fromEntries(
      source.skills.flatMap((skill) =>
        skill.policy?.allowImplicitInvocation === undefined ? [] : [[skill.name, skill.policy.allowImplicitInvocation]],
      ),
    );
  if (source.mcp || (!emitMcp && Object.keys(skillPolicies).length > 0)) {
    // Between real paths, as the launcher's own offsets are: the module runs
    // from its physical location and the loaded source root is canonical, so a
    // project reached through a junction or symlink would otherwise anchor the
    // stdio cwd on a directory that does not exist. Across Windows drives or
    // UNC shares it is absolute, which the module's resolve() accepts as is.
    const projectRoot = await realpath(root);
    const launcher = await projectMcpLauncher(source, projectRoot, output);
    result.files.push(...launcher.files);
    if (launcher.launcherServers) result.launcherServers = launcher.launcherServers;
    const sourceRoot = portableRelative(projectRoot, source.mcp?.root ?? projectRoot);
    const translated = translateMcp(
      source.mcp ? { mcp: source.mcp.config } : {},
      new Set(options.mcpProjectCwdServers),
    );
    if (translated.omitted.length)
      throw new Error(translated.omitted.map((item) => `${item.name}: ${item.reason}`).join("; "));
    const oauthDisabled = new Set(options.mcpOAuthDisabledServers);
    const declarations = Object.entries(translated.servers).map(([name, server]) => {
      // Own keys only: a server named `__proto__` must not read an inherited
      // member (#200).
      const timeout =
        options.mcpStartupTimeoutMs && Object.hasOwn(options.mcpStartupTimeoutMs, name)
          ? options.mcpStartupTimeoutMs[name]
          : undefined;
      return [
        name,
        {
          ...server,
          ...(timeout === undefined ? {} : { timeout }),
          // OpenCode's own switch, written only when the project asked for it:
          // a server may send a header and still sign in with OAuth, so declared
          // headers alone decide nothing (.capture/mcp-header-auth).
          ...(server.type === "remote" && oauthDisabled.has(name) ? { oauth: false } : {}),
        },
      ] as const;
    });
    const directEnvironmentResolution =
      source.origin === "direct"
        ? `
${REMOTE_ENVIRONMENT_SOURCE}
const resolveRemote = (name, server) => {
  const missing = new Set();
  const resolved = { ...server,
    url: expandEnvironment(server.url, missing),
    ...(server.headers === undefined ? {} : { headers: Object.fromEntries(Object.entries(server.headers).map(([header, value]) => [header, expandEnvironment(value, missing)])) }),
  };
  if (missing.size === 0) return resolved;
  warnMissingEnvironment(name, missing);
  return { ...server, enabled: false };
};
`
        : "\nconst resolveRemote = (_name, server) => server;\n";
    const module = `/* global process, console */
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const declarations = JSON.parse(${JSON.stringify(JSON.stringify(declarations))});
${directEnvironmentResolution}
${emitMcp ? "const configure = (config) => {" : "export default async () => ({ config(config) {"}
  const mcp = { ...(config.mcp ?? {}) };
  for (const [name, server] of declarations) {
    // A host that disabled this name owns it; replacing the entry would turn it back on (ADR-0015).
    if (mcp[name]?.enabled === false) continue;
    const value = server.type === "local" ? { ...server,
      command: server.command.map(arg => arg === ${JSON.stringify(RUNTIME_LAUNCHER)} ? resolve(root, ${JSON.stringify(output + "/mcp-launcher.mjs")}) : arg),
      cwd: server.cwd === ${JSON.stringify(RUNTIME_PLUGIN_ROOT)} ? resolve(root, ${JSON.stringify(sourceRoot)}) : server.cwd,
    } : resolveRemote(name, server);
    Object.defineProperty(mcp, name, { value, enumerable: true, configurable: true, writable: true });
  }
  config.mcp = mcp;
${emitMcp ? "" : skillPermissionSource(skillPolicies)}
${emitMcp ? "};" : "} });"}
`;
    result.files.push({
      path: ".opencode/plugins/hooknostic-components.js",
      contents: emitMcp ? emitMcp(module) : module,
    });
    result.absent = declarations.flatMap(([name]) =>
      ["opencode.json", "opencode.jsonc"].map((path) => ({ path, key: ["mcp", name] })),
    );
  }
  return result;
}

const nativeProjectComponentProfiles: readonly AgentPluginProjectionProfile[] = [
  {
    range: opencodeHarness.recommendedRange,
    components: {
      "agent-plugin.skills": {
        level: "exact",
        rationale: `Copied into .agents/skills as authored, except that ${OPENCODE_SKILL_TEXT_RATIONALE} A skill already at its destination is discovered in place and not rewritten.`,
        degradations: [OPENCODE_SKILL_REFERENCE_DEGRADATION],
      },
      "agent-plugin.mcp.stdio": {
        level: "emulated",
        rationale:
          "A project launcher resolves portable paths and variables at runtime; dependencies are supplied by the project.",
      },
      "agent-plugin.mcp.streamable-http": {
        level: "exact",
        rationale:
          "Declared natively as a remote server with its url and headers. OAuth auto-detection stays on for a server that declares headers: when the server rejects its header, OpenCode looks for an OAuth issuer and reports needs_auth instead of failing the server. A direct project source turns it off per server with components.mcpOverrides (oauth: false).",
      },
      "agent-plugin.mcp.sse": { level: "exact" },
      // Declared rather than left absent. An absent cell still raises HN205,
      // but behind core's rationale-free fallback, which tells the author
      // nothing they can act on. Claims about this projection's own reach, so
      // they rest on what project integration writes rather than on a capture.
      "agent-plugin.client-extension.files": {
        level: "unsupported",
        rationale: "OpenCode reads no portable client-extension namespace, at project scope or any other.",
      },
      "agent-plugin.runtime-package": {
        level: "unsupported",
        rationale:
          "Of OpenCode's three measured routes only a registry-installed package resolves a dependency closure, and it does so from its own npm manifest rather than from this component's. A project plugin is read from .opencode/plugins/ with no install step at all, so a manifest and lockfile written beside it would leave no node_modules. Bundle a Node component's dependencies, which works on every route.",
      },
    },
    source: {
      date: "2026-09-11",
      validatedOn: [
        {
          version: opencodeHarness.referenceVersion,
          date: "2026-12-13",
          method: "live-probe",
          artifact: ".capture/mcp-header-auth",
          what: "On Windows with isolated state, serve and the MCP status route, no model: a remote server whose declared Authorization header a loopback Streamable HTTP peer rejected with 401 ended needs_auth after OpenCode requested the peer's OAuth metadata and tried to register a client, with or without an issuer behind the peer. With oauth: false -- in a host layer, set by a config hook, or written by the generated module from components.mcpOverrides -- it ended failed with no OAuth request, and a server whose header was accepted still connected. A host entry's oauth: false did not survive replacement by a same-named declaration without it. A legacy SSE peer was not run.",
        },
        {
          version: opencodeHarness.referenceVersion,
          date: "2026-11-03",
          method: "live-probe",
          artifact: ".capture/opencode-disabled-mcp",
          what: "On Windows with isolated state and a loopback model, the v1 config hook received a process-level host layer's same-named entry as enabled: false in that spelling, and the merged configuration kept it. A project-declared server carrying the disabled name never started, while a same-named inherited server the host left enabled was still replaced and the copied skill and generated hook still worked.",
        },
        {
          version: "1.18.34",
          date: "2026-10-04",
          method: "live-probe",
          artifact: ".capture/skill-invocation",
          what: "On Windows with isolated state and a loopback model, permission.skill deny omitted the named project skill and rejected a forced skill-tool call that succeeded without the rule. A v1 plugin config callback supplied the same effective rule. Claude frontmatter and Codex policy alone did not hide the controls. This is deny behavior, not established user-invoked-only equivalence.",
        },
        {
          version: "1.18.33",
          date: "2026-09-30",
          method: "live-probe",
          artifact: ".capture/skill-directory",
          what: 'Over the loopback model with isolated state, the skill tool loaded a project skill from .agents/skills and handed the model its body with every ${...} as written (${CLAUDE_SKILL_DIR}, ${CLAUDE_PLUGIN_ROOT}, ${CLAUDE_PLUGIN_DATA}, ${CLAUDE_SESSION_ID}, ${SKILL_DIR}, ${PLUGIN_ROOT}, ${PLUGIN_DATA}, ${HOME}), followed by "Base directory for this skill: <absolute path>" and "Relative paths in this skill (e.g., scripts/, reference/) are relative to this base directory."',
        },
        {
          version: "1.18.29",
          date: "2026-09-11",
          method: "live-probe",
          artifact: ".capture/project-integration",
          what: "Repository-local hook and skill playback plus loopback MCP transports; activation boundaries are recorded in the capture notes.",
        },
        {
          version: "1.18.30",
          date: "2026-09-11",
          method: "live-probe",
          artifact: ".capture/project-integration",
          what: "Project declarations replaced a same-named inherited server, an unset remote variable disabled only that server, and unaffected loopback MCP remained available.",
        },
      ],
    },
  },
];
const exclusionBaseProfiles = skillInvocationPolicyProfiles(
  nativeProjectComponentProfiles,
  opencodeProjectSkillPolicyValidation,
  OPENCODE_SKILL_POLICY_RATIONALE,
  "emulated",
  [
    opencodeNewerSkillPolicyValidation,
    opencodePermissionOrderValidation,
    opencodePermissionPreservationValidation,
    opencodeNumericPermissionValidation,
  ],
);

import { projectExclusionProfiles } from "@hooknostic/agent-plugin";
export const projectComponentProfiles = projectExclusionProfiles(exclusionBaseProfiles, ".capture/skill-invocation");
