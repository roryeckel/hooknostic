import { defineConfig } from "@hooknostic/sdk";

export default defineConfig({
  entry: "./src/hooks.ts",

  compatibility: {
    minimum: "emulated",
    onBelowMinimum: "error",
    optionalUnavailable: "info",
  },

  runtime: {
    onHookError: "continue",
    timeoutMs: 5_000,
  },

  targets: {
    claude: {
      version: ">=2.1.139 <3",
      delivery: "package",
      output: "./dist/claude",
      // Claude rewrites are approximate: in auto mode Claude Code can refuse
      // rewritten calls, including documented-exempt tools such as Bash (of
      // two paid runs, one refused a Bash rewrite and the other ran it;
      // CLAUDE_CODE_DISABLE_FEATURE_FLAGS was set in the first and unset in
      // the second, but no flag fetch was confirmed, so the cause is not
      // established). A refused call does not run, so the npm-to-pnpm rewrite
      // fails closed, and the example accepts the level to keep
      // `input.replace` available (`inspect claude`).
      compatibility: { minimum: "approximate" },
    },
    codex: { version: ">=0.148 <1", delivery: "project", output: "./dist/codex" },
    pi: { version: ">=1 <2", delivery: "project", output: "./dist/pi" },
    opencode: { version: ">=1.18 <2", delivery: "project", output: "./dist/opencode" },
  },
});
