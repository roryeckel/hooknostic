import { describe, expect, it } from "vitest";

import { isPlaybackArtifact } from "./playback-records.js";

describe("isPlaybackArtifact", () => {
  it("takes the playback capture and both playback suites, however the path is written", () => {
    for (const artifact of [
      ".capture/harness-playback",
      ".capture/harness-playback/",
      "./.capture/harness-playback",
      ".capture\\harness-playback\\README.md",
      "packages/cli/test/harness-playback.test.ts",
      "packages\\cli\\test\\opencode-v2-playback.test.ts",
    ]) {
      expect(isPlaybackArtifact(artifact), artifact).toBe(true);
    }
  });

  it("takes nothing that merely shares a prefix", () => {
    for (const artifact of [
      ".capture/harness-playback-old",
      ".capture/claude-output",
      "packages/cli/test/harness-playback.ts",
      "packages/cli/test/harness-playback.test.ts.bak",
      "fixtures/pi/1.3",
    ]) {
      expect(isPlaybackArtifact(artifact), artifact).toBe(false);
    }
  });
});
