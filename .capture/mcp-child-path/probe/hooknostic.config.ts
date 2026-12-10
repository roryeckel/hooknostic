// The Claude target range comes from the adapter's metadata, so a later floor
// (2.1.139: exec-form args, .capture/claude-exec-form) cannot fail this
// reproducer's build with HN203. The captured builds, 2.1.273 and 2.1.278, are
// inside it. The CLI bundles this file, so the relative import resolves.
import { claudeHarness } from "../../../packages/adapter-claude/src/harness.ts";

const declared = process.env["HOOKNOSTIC_CAPTURE_DECLARE_ENVIRONMENT"] === "1";
const variant = declared ? "declared" : "undeclared";

export default {
  targets: {
    claude: { version: claudeHarness.recommendedRange, delivery: "package", output: `./dist/${variant}/claude` },
    codex: { version: ">=0.153 <1", delivery: "package", output: `./dist/${variant}/codex` },
    opencode: { version: ">=1.18 <2", delivery: "package", output: `./dist/${variant}/opencode` },
  },
  components: {
    root: ".",
    targets: ["claude", "codex", "opencode"],
    exclude: ["dist/**"],
    ...(declared ? { mcpEnvironment: { recorder: ["SYNTHETIC_MARKER"] } } : {}),
  },
};
