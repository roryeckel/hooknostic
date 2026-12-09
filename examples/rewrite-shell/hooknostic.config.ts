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
      version: ">=2.1 <3",
      delivery: "package",
      output: "./dist/claude",
      // Claude rewrites are approximate: in auto mode the server can refuse a
      // rewritten call of a tool outside the documented exemptions. This
      // example rewrites Bash commands, which are exempt, so it accepts that
      // level here to keep `input.replace` available (`inspect claude`).
      compatibility: { minimum: "approximate" },
    },
    codex: { version: ">=0.148 <1", delivery: "project", output: "./dist/codex" },
    pi: { version: ">=1 <2", delivery: "project", output: "./dist/pi" },
    opencode: { version: ">=1.18 <2", delivery: "project", output: "./dist/opencode" },
  },
});
