import type { HarnessMetadata } from "@hooknostic/core";

/**
 * Claude Code version metadata -- the single source the repository's version
 * literals derive from. Profiles record what was validated; this records what
 * is recommended and what the tests exercise. Contract-audited: see
 * `describeAdapterContract` obligations in `@hooknostic/testkit`.
 *
 * The range starts at 2.1.139, the first build that runs an exec-form hook
 * entry (`command` plus `args`), the only form this adapter generates. Earlier
 * builds drop the `args` and run a bare `node`, so the hooks never run there
 * (.capture/claude-exec-form; the profile's 2.1.139 validation record). Every
 * Claude profile starts at the same build; profile-floor.test.ts holds them to
 * that record.
 */
export const claudeHarness: HarnessMetadata = {
  displayName: "Claude Code",
  recommendedRange: ">=2.1.139 <3",
  fixtureDir: "2.1",
  referenceVersion: "2.1.238",
};
