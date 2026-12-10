import type { HarnessMetadata } from "@hooknostic/core";

/**
 * OpenCode version metadata -- the single source the repository's version
 * literals derive from. Profiles record what was validated; this records what
 * is recommended and what the tests exercise. Contract-audited: see
 * `describeAdapterContract` obligations in `@hooknostic/testkit`.
 */
export const opencodeHarness: HarnessMetadata = {
  displayName: "OpenCode",
  recommendedRange: ">=1.18 <2",
  fixtureDir: "1.18",
  referenceVersion: "1.18.18",
  family: {
    // Upstream names the families by major version: "OpenCode 1" and its
    // "1.x release line" (https://opencode.ai/docs/migrate-v1,
    // https://opencode.ai/changelog/v1.19.3). Identity only; the validated
    // profiles start at 1.10.
    builds: ">=1 <2",
    artifactDoesNotRunOn: [
      {
        family: "OpenCode v2",
        statement: "OpenCode's migration guide says V1 plugin implementations do not run in V2",
        hooks: "This target's compiled hook plugin is one.",
        // Package delivery registers components through hooknostic-agent-plugin.js
        // (project-agent-plugin.ts); project delivery copies skills as files and
        // generates .opencode/plugins/hooknostic-components.js only for MCP
        // servers or skill invocation policies (project.ts).
        components:
          "A plugin that registers this target's components is one as well: package delivery always generates one (HooknosticComponents), and project delivery generates one for MCP servers or skill invocation policies; skills that project delivery copies to .agents/skills are files, not a plugin.",
        method: "doc-derived",
        evidence: "https://opencode.ai/docs/migrate-v1",
      },
    ],
  },
};
