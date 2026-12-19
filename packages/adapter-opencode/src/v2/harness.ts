import type { HarnessMetadata } from "@hooknostic/core";

export const opencodeV2Harness: HarnessMetadata = {
  displayName: "OpenCode v2",
  recommendedRange: ">=2.0.17 <3",
  fixtureDir: "2.0",
  referenceVersion: "2.0.17",
  family: {
    // "OpenCode 2", every 2.x build, validated or not
    // (https://opencode.ai/docs/migrate-v1). Identity only; the validated
    // profiles start at 2.0.17. Nothing is established about a v2 plugin on
    // a 1.x build, so no incompatibility is declared.
    builds: ">=2 <3",
  },
};
