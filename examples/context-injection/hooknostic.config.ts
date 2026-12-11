import { defineConfig } from "@hooknostic/sdk";

export default defineConfig({
  entry: "./src/hooks.ts",

  targets: {
    // session.start.context.add is exact on claude/codex; opencode and pi have no
    // session-start context channel, so this config intentionally narrows
    // the target set instead of degrading.
    claude: { version: ">=2.1.139 <3", delivery: "package", output: "./dist/claude" },
    codex: { version: ">=0.148 <1", delivery: "project", output: "./dist/codex" },
  },
});
