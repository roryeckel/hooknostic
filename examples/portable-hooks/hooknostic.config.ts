import { defineConfig } from "@hooknostic/sdk";

export default defineConfig({
  components: { root: "./plugin" },
  entry: "./src/hooks.ts",
  targets: {
    portable: { format: "agent-plugins", specVersion: "1.1.0", output: "./dist/portable" },
  },
});
