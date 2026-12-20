import { block, definePlugin, hook } from "@hooknostic/sdk";

export default definePlugin({
  name: "release-review",
  hooks: [
    hook("prompt.before", {
      id: "review-first",
      capabilities: { block: "required" },
      run({ prompt }) {
        // A demonstration trigger. Prompt text cannot establish who approved a release.
        if (prompt === "Release now") return block("Request a review first.");
      },
    }),
  ],
});
