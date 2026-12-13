import type { AgentPluginProjectionProfile } from "@hooknostic/agent-plugin";
import type { ProjectComponents } from "@hooknostic/agent-plugin";
import { contentsText, SKILL_REFERENCE_UNEXPANDED, skillInvocationPolicyProfiles } from "@hooknostic/agent-plugin";
import type {
  GeneratedArtifact,
  HookProjectIntegration,
  ProjectComponentOptions,
  ProjectEntry,
  ProjectIntegration,
} from "@hooknostic/core";
import { projectMcpLauncher, projectSkillFiles, sharedMcpServerKey } from "@hooknostic/core";

import { claudeHarness } from "./harness.js";
import {
  claudeExpandedReferences,
  declaresEnvironmentExpansion,
  ENVIRONMENT_EXPANSION_DEVIATION,
  environmentExpansionReason,
} from "./mcp-expansion.js";
import {
  CLAUDE_SKILL_POLICY_RATIONALE,
  claudeNewerSkillPolicyValidation,
  claudeProjectSkillPolicyValidation,
} from "./skill-policy.js";
import { CLAUDE_PROJECT_SKILL_TEXT } from "./skill-text.js";

/**
 * Keeps GitHub Copilot CLI from running Claude's project hooks.
 *
 * Copilot also reads `.claude/settings.json` hooks, and it runs a `command` as
 * a shell command while ignoring `args`, so the generated entry ran as a bare
 * `node` there: it exited 1, which Copilot treats as a deny on preToolUse, so
 * every shell call in a project with Claude hooks was refused. Copilot
 * validates a settings file's inline hooks strictly and drops the whole
 * `hooks` field for one entry it rejects, and it rejects a non-numeric
 * `timeoutSec` (1.0.101, again on 1.0.123), while Claude Code ignores the key
 * and still runs the entry with the rest of the file applied (2.1.238 and
 * 2.1.306). Captured in `.capture/copilot/README.md`; the Copilot playback lane
 * checks it on every build it runs. Copilot runs Hooknostic's own Copilot
 * target from `.github/hooks` instead.
 */
export const COPILOT_EXCLUSION = "hooknostic: Claude Code only; GitHub Copilot CLI must not run this entry";

export function projectIntegration(artifacts: readonly GeneratedArtifact[], output: string): HookProjectIntegration {
  const manifest = artifacts.find((a) => a.path === "hooks/hooks.json");
  const entries: ProjectEntry[] = [];
  if (manifest) {
    const document = JSON.parse(contentsText(manifest.contents)) as {
      hooks: Record<string, { hooks: { command: string; args?: string[]; timeout: number; timeoutSec?: string }[] }[]>;
    };
    for (const [event, groups] of Object.entries(document.hooks)) {
      for (const group of groups)
        for (const command of group.hooks) {
          command.command = "node";
          command.args = [`${"${CLAUDE_PROJECT_DIR}"}/${output}/runtime/hooknostic.mjs`];
          command.timeoutSec = COPILOT_EXCLUSION;
        }
      if (groups.length !== 1) throw new Error("expected one compiled dispatcher group per event");
      entries.push({ path: ".claude/settings.json", key: ["hooks", event], kind: "array", value: groups[0] });
    }
  }
  return {
    files: [],
    entries,
    // A root MCP file also hides Copilot's fallback, even without a Copilot
    // target (.capture/copilot/README.md, foreign-components-probe.sh).
    discoveryFallbacks: [{ path: ".mcp.json", fallback: ".github/mcp.json", key: ["mcpServers"] }],
    guidance: [
      "Restart Claude Code after synchronization; project hook execution has not been observed by this command.",
    ],
  };
}

export async function projectComponents(
  source: ProjectComponents,
  root: string,
  output: string,
  _config?: string,
  options: ProjectComponentOptions = {},
): Promise<ProjectIntegration> {
  const result = projectSkillFiles(source, root, ".claude/skills", {
    target: {
      ...CLAUDE_PROJECT_SKILL_TEXT,
      skillReferences: new Map(source.skills.map(({ name }) => [name, `/${name}`])),
    },
    harness: "Claude Code",
  });
  if (source.mcp) {
    const launcher = await projectMcpLauncher(source, root, output);
    result.files.push(...launcher.files);
    if (launcher.launcherServers) result.launcherServers = launcher.launcherServers;
    let index = 0;
    for (const [name, server] of Object.entries(source.mcp.config.mcpServers)) {
      const component = `agent-plugin.mcp.${server.type}` as const;
      // Only a package's text is governed by the specification: a direct
      // source's `${NAME}` is a request Claude is meant to resolve. Stdio
      // servers launch from the opaque document, which Claude never expands, so
      // only a remote declaration shows Claude package text. The document is
      // forced, not chosen: a project .mcp.json has no variable naming a package
      // root (`.capture/claude-project-mcp-environment`).
      if (source.origin === "package" && server.type !== "stdio") {
        const references = claudeExpandedReferences(server);
        if (references.length > 0 && declaresEnvironmentExpansion(options.support?.[component])) {
          (result.deviations ??= []).push({
            id: ENVIRONMENT_EXPANSION_DEVIATION,
            component,
            name,
            path: `mcp.json#${name}`,
            reason: environmentExpansionReason(name, references),
          });
        }
      }
      // GitHub Copilot CLI reads this root file too, and only it when it exists,
      // so the entry is shared (ADR-0033). cwd "." keeps the relative launcher
      // on the project when Copilot would start it in GITHUB_WORKSPACE; Claude
      // accepts the key and runs the server in the project either way
      // (claude-mcp-fence-probe.mjs, 2.1.238 and 2.1.306).
      const value =
        server.type === "stdio"
          ? { command: "node", args: [`./${output}/mcp-launcher.mjs`, String(index++)], cwd: "." }
          : {
              type: server.type === "streamable-http" ? "http" : "sse",
              url: server.url,
              ...(server.headers === undefined ? {} : { headers: server.headers }),
            };
      result.entries.push({
        path: ".mcp.json",
        key: ["mcpServers", name],
        kind: "property",
        value,
        share: sharedMcpServerKey(server),
      });
    }
    result.guidance.push(
      "Launch Claude Code from the project root for project MCP commands; approve servers through the harness.",
    );
  }
  return result;
}

const nativeProjectComponentProfiles: readonly AgentPluginProjectionProfile[] = [
  {
    range: claudeHarness.recommendedRange,
    components: {
      "agent-plugin.skills": {
        level: "exact",
        rationale:
          "Copied into .claude/skills as authored, except that ${SKILL_DIR} in a SKILL.md body becomes ${CLAUDE_SKILL_DIR}, which Claude expands to the skill's absolute directory in a project skill too (ADR-0028). A skill already at its destination is discovered in place and not rewritten. Owned skill bodies also project ${HARNESS} and available sibling ${SKILL_REF:name} references at build time (ADR-0037).",
        degradations: [
          {
            id: SKILL_REFERENCE_UNEXPANDED,
            summary:
              "A project skill that holds ${CLAUDE_PLUGIN_ROOT}, ${CLAUDE_PLUGIN_DATA}, ${PLUGIN_ROOT} or ${PLUGIN_DATA} anywhere, ${SKILL_DIR} or a CLAUDE_ variable in its frontmatter, or ${SKILL_DIR} at all when discovered in place, reaches the model with that text as written: outside a plugin Claude expands only ${CLAUDE_SKILL_DIR} and ${CLAUDE_SESSION_ID}, and only in a skill's body. Portable context tokens in frontmatter or in-place skills, and unresolved sibling references, also remain unexpanded (ADR-0037).",
            evidence: ".capture/skill-directory",
          },
        ],
      },
      "agent-plugin.mcp.stdio": {
        level: "emulated",
        rationale:
          "A project .mcp.json has no variable naming the project or a package root, so a generated launcher resolves the package's paths, working directory and plugin variables from its own location, and Claude sees only the launcher. A package's other text therefore reaches the server literally, as Agent Plugins 1.0 requires, where package delivery lets Claude expand it; a direct source's references are resolved from Claude's environment by Claude's own rules, except that an unset one with no default stops the server. Dependencies are supplied by the project.",
      },
      "agent-plugin.mcp.streamable-http": {
        level: "exact",
        deviations: [
          {
            id: ENVIRONMENT_EXPANSION_DEVIATION,
            summary:
              "Claude substitutes set environment variables into project remote urls and headers, where Agent Plugins 1.0 forbids all expansion in a package's declaration.",
            evidence: ".capture/claude-project-mcp-environment",
          },
        ],
      },
      "agent-plugin.mcp.sse": {
        level: "exact",
        deviations: [
          {
            id: ENVIRONMENT_EXPANSION_DEVIATION,
            summary:
              "Claude substitutes set environment variables into project remote urls and headers, where Agent Plugins 1.0 forbids all expansion in a package's declaration.",
            evidence: ".capture/claude-project-mcp-environment",
          },
        ],
      },
      // Declared rather than left absent. An absent cell still raises HN205,
      // but behind core's rationale-free fallback, which tells the author
      // nothing they can act on. Claims about this projection's own reach, so
      // they rest on what project integration writes rather than on a capture.
      "agent-plugin.client-extension.files": {
        level: "unsupported",
        rationale:
          "Project integration writes .mcp.json, a skills tree and settings Claude reads from the project. The com.anthropic.claude-code namespace is an overlay on an installed plugin's root, and project delivery installs nothing, so there is no surface at project scope that would read it. Deliver the package to reach it.",
      },
      "agent-plugin.runtime-package": {
        level: "unsupported",
        rationale:
          "The locked install this component depends on is Claude's own, run in its plugin cache against an installed marketplace copy (ADR-0012). Project delivery installs nothing, so a manifest and lockfile written beside the projected files would be read by nothing and no node_modules would appear. Bundle a Node component's dependencies, or deliver the package, where Claude supports this exactly.",
      },
    },
    source: {
      date: "2026-09-12",
      validatedOn: [
        {
          version: "2.1.345",
          date: "2026-12-13",
          method: "live-probe",
          artifact: ".capture/mcp-header-auth",
          what: "claude mcp list with isolated state, no model: a user-level http server whose declared Authorization header a loopback peer rejected with 401 was reported Failed to connect, with Claude Code's own note that OAuth fallback is disabled when headers.Authorization is set, and it made no OAuth request, with or without an issuer behind the peer. A server declaring an x-api-key header, or none, got OAuth metadata requests instead, and a client-registration request where the peer had no issuer.",
        },
        {
          version: "2.1.312",
          date: "2026-10-29",
          method: "live-probe",
          artifact: ".capture/claude-skill-listing-budget",
          what: "On Windows with isolated state and a loopback model, a .claude/skills project skill stayed listed but lost its description once the skill listing passed Claude's budget, while bundled skills kept theirs. Claude's own entries exceed the 6000-character default for the playback model id from 2.1.311; SLASH_COMMAND_TOOL_CHAR_BUDGET restored the description on 2.1.311 and 2.1.312, and a tight one collapsed it on 2.1.238 and 2.1.310.",
        },
        {
          version: "2.1.286",
          date: "2026-10-04",
          method: "live-probe",
          artifact: ".capture/skill-invocation",
          what: "On Windows with isolated state and a loopback model, a project skill with disable-model-invocation: true was absent from the ordinary listing but its body reached the model after /gate-claude. The ungated control and a skill carrying only the Codex policy remained listed. No portable invocation policy is implemented.",
        },
        {
          version: "2.1.285",
          date: "2026-09-30",
          method: "live-probe",
          artifact: ".capture/skill-directory",
          what: "A project skill under .claude/skills, loaded through the Skill tool, reached the model with ${CLAUDE_SKILL_DIR} (the skill's absolute directory, forward slashes) and ${CLAUDE_SESSION_ID} expanded, and ${CLAUDE_PLUGIN_ROOT}, ${CLAUDE_PLUGIN_DATA}, ${SKILL_DIR}, ${PLUGIN_ROOT}, ${PLUGIN_DATA} and ${HOME} as written.",
        },
        {
          version: "2.1.278",
          date: "2026-09-22",
          method: "live-probe",
          artifact: ".capture/claude-project-mcp-environment",
          what: "Direct source: in its own declaration Claude resolved ${NAME:-default} to a defined variable's value, even an empty one, and otherwise to the default; a direct stdio server received the same values through the launcher, and one with an unset ${NAME} and no default did not start.",
        },
        {
          version: "2.1.278",
          date: "2026-09-21",
          method: "live-probe",
          artifact: ".capture/claude-project-mcp-environment",
          what: "Project stdio: a synchronized package server received its ${NAME} and ${NAME:-default} args and env values literally through the generated launcher, while Claude expanded the same text in a native declaration; Claude did not expand ${CLAUDE_PROJECT_DIR} in .mcp.json, though it set that variable for the child.",
        },
        {
          version: "2.1.278",
          date: "2026-09-21",
          method: "live-probe",
          artifact: ".capture/claude-project-mcp-environment",
          what: "Re-run with ${NAME:-default} added: project MCP expanded set references and substituted the default for unset ones in remote urls and headers; plain unset references remained literal, and no tested escape preserved a literal.",
        },
        {
          version: "2.1.268",
          date: "2026-09-11",
          method: "live-probe",
          artifact: ".capture/project-integration",
          what: "Repository-local hook and skill playback plus loopback MCP transports; activation boundaries are recorded in the capture notes.",
        },
        {
          version: "2.1.268",
          date: "2026-09-12",
          method: "live-probe",
          artifact: ".capture/claude-project-mcp-environment",
          what: "Project MCP expanded set environment references in remote URLs and headers; unset references remained literal, and tested escaping forms did not preserve exact literals in both fields.",
        },
      ],
    },
  },
];
const exclusionBaseProfiles = skillInvocationPolicyProfiles(
  nativeProjectComponentProfiles,
  claudeProjectSkillPolicyValidation,
  CLAUDE_SKILL_POLICY_RATIONALE,
  "exact",
  [claudeNewerSkillPolicyValidation],
);

import { projectExclusionProfiles } from "@hooknostic/agent-plugin";
export const projectComponentProfiles = projectExclusionProfiles(exclusionBaseProfiles, ".capture/skill-invocation");
