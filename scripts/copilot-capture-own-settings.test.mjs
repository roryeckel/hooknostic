// Two Copilot capture runners build their environment with further filters
// of their own: the interrupt probe (.capture/interrupt/copilot-env.mjs) and
// the reply-surrogates drive (.capture/reply-surrogates/copilot-env.mjs). A
// Copilot launch removes every inherited credential-shaped name
// (scripts/isolated-launch.mjs, CREDENTIALS), so a runner's own loopback
// settings, a provider key and its token limits among them, go in after that
// filter: each must reach the harness, and an inherited npm auth value must
// not. Nothing starts.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it, vi } from "vitest";

import { copilotInterruptEnvironment, interruptLaunch } from "../.capture/interrupt/copilot-env.mjs";
import { copilotSurrogateEnvironment } from "../.capture/reply-surrogates/copilot-env.mjs";

const made = [];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});
const scratch = (prefix) => {
  const root = mkdtempSync(join(tmpdir(), prefix));
  made.push(root);
  return root;
};
const read = (env, name) => Object.entries(env).find(([key]) => key.toUpperCase() === name.toUpperCase())?.[1];

describe("a Copilot capture runner's own settings over its base", () => {
  it.each([
    [
      "interrupt",
      "hooknostic-playback",
      () => {
        const root = scratch("hkn-interrupt-env-");
        const where = {
          root,
          home: join(root, "copilot-home"),
          captureDir: join(root, "captured"),
          project: join(root, "project"),
        };
        mkdirSync(where.project, { recursive: true });
        return copilotInterruptEnvironment({ ...where, launch: interruptLaunch(where) }, "http://127.0.0.1:9");
      },
    ],
    [
      "reply-surrogates",
      "hkn-surrogate",
      () => {
        const root = scratch("hkn-surrogate-env-");
        mkdirSync(join(root, "project"));
        return copilotSurrogateEnvironment({
          root,
          home: join(root, "copilot-home"),
          project: join(root, "project"),
          baseUrl: "http://127.0.0.1:9",
        });
      },
    ],
  ])("%s keeps its provider key and token limits, and drops an inherited npm auth value", (_, key, build) => {
    vi.stubEnv("npm_config__auth", "inherited-auth");
    try {
      const env = build();
      expect(read(env, "COPILOT_PROVIDER_API_KEY")).toBe(key);
      expect(read(env, "COPILOT_PROVIDER_MAX_PROMPT_TOKENS")).toBe("128000");
      expect(read(env, "COPILOT_PROVIDER_MAX_OUTPUT_TOKENS")).toBe("8192");
      expect(read(env, "npm_config__auth")).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
