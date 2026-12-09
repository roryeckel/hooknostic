#!/usr/bin/env node
// Which account skills does a Codex `exec` list from a scratch CODEX_HOME, and
// what keeps them out? No model spend: the loopback playback model answers.
//
//   node --experimental-strip-types .capture/harness-playback/codex-account-skills.mjs [codex binary]
//
// The binary defaults to `codex` on PATH. Every variant runs in a fresh project
// holding one project skill, with a scratch CODEX_HOME, from this shell's own
// environment minus credentials; it changes only what its name says. The
// account's own ~/.codex is never used: its config.toml can start MCP servers.
// Prints counts and booleans only: no path or skill contents from the account
// leave this process.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { homedir, tmpdir, userInfo } from "node:os";
import { join } from "node:path";

register(new URL("../../scripts/ts-resolve-hook.mjs", import.meta.url));
const { codexAccountSkillArgs, runProcess, startModelPlayback, withoutCredentials } = await import(
  "../../packages/cli/test/harness-playback.ts"
);

const binary = process.argv[2] ?? "codex";
const root = mkdtempSync(join(tmpdir(), "hooknostic-codex-account-skills-"));
const scratchHome = join(root, "home");
mkdirSync(scratchHome);
const variants = {
  "account home": [{}, []],
  "scratch home": [{ HOME: scratchHome, USERPROFILE: scratchHome }, []],
  "scratch home and rules": [{ HOME: scratchHome, USERPROFILE: scratchHome }, codexAccountSkillArgs()],
};
// Where an account's skills live: the profile the operating system reports,
// and the environment's home.
const accountRoots = [...new Set([userInfo().homedir, homedir()])].flatMap((home) =>
  [".agents", ".codex"].map((name) => join(home, name).replaceAll("\\", "/").toLowerCase()),
);
try {
  console.log(`account skill rules: ${(codexAccountSkillArgs()[1]?.match(/enabled=false/g) ?? []).length}`);
  for (const [name, [moved, extraArgs]] of Object.entries(variants)) {
    const project = join(root, name.replaceAll(/\W+/g, "-"));
    const codexHome = join(root, `${name.replaceAll(/\W+/g, "-")}-codex-home`);
    mkdirSync(codexHome);
    mkdirSync(join(project, ".agents", "skills", "project-probe"), { recursive: true });
    writeFileSync(
      join(project, ".agents", "skills", "project-probe", "SKILL.md"),
      "---\nname: project-probe\ndescription: Project probe skill.\n---\nbody\n",
    );
    await runProcess("git", ["init", "-q"], { cwd: project, env: process.env, timeoutMs: 30_000 });
    const server = await startModelPlayback("openai-responses", "rewrite", [{ kind: "text", text: "ready" }]);
    try {
      const result = await runProcess(
        binary,
        [
          "exec", "-", "--skip-git-repo-check", "--color", "never",
          "-c", 'model="hooknostic-playback"', "-c", 'model_provider="p"', "-c", 'approval_policy="never"',
          "-c", 'sandbox_mode="danger-full-access"', "-c", "analytics.enabled=false",
          "-c", `model_providers.p.base_url=${JSON.stringify(`${server.baseUrl}/v1`)}`,
          "-c", 'model_providers.p.name="p"', "-c", 'model_providers.p.wire_api="responses"',
          "-c", "model_providers.p.requires_openai_auth=false",
          "-c", "model_providers.p.request_max_retries=0", "-c", "model_providers.p.stream_max_retries=0",
          "-c", `projects={${JSON.stringify(project)}={trust_level="trusted"}}`,
          ...extraArgs,
        ],
        {
          cwd: project,
          input: "Reply with ready.",
          timeoutMs: 120_000,
          env: { ...withoutCredentials(), CODEX_HOME: codexHome, ...moved },
        },
      );
      const text = JSON.stringify(server.requests).replaceAll("\\\\", "/").toLowerCase();
      const mentions = accountRoots.reduce((count, path) => count + text.split(path).length - 1, 0);
      console.log(
        `${name.padEnd(24)} exit=${result.code} account skill-root mentions=${mentions} project skill listed=${text.includes("project-probe")}`,
      );
    } finally {
      await server.close();
    }
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
