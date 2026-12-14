#!/usr/bin/env node
// Which approval policy does `codex exec` run under, for each way of setting
// one? The ask watch in the playback lane needs `codex exec` to run under a
// policy that can prompt ("on-request"); this checks, per build, whether a
// configured policy reaches exec's session header. Loopback model, isolated
// CODEX_HOME, no model spend.
//
//   node .capture/codex-hook-ask/exec-approval.mjs --bin <codex.exe> [--bin <codex.exe> ...]
//
// Prints one line per build and variant, and writes exec-approval.json beside
// this script with every result (merged with earlier runs, keyed by version).
//
// Every start, the --version read and git init included, runs in a launch of
// its run folder (approvalLaunch, scripts/isolated-launch.mjs), checked by
// launchedEnvironment before it starts.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { launchedEnvironment, reportProfileLimit } from "../../scripts/isolated-launch.mjs";
import { approvalLaunch } from "./approval-environment.mjs";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const REPO = resolve(HERE, "../..");
register(new URL("../../scripts/ts-resolve-hook.mjs", import.meta.url).href);
const { runProcess, startModelPlayback } = await import(pathToFileURL(join(REPO, "packages/cli/test/harness-playback.ts")).href);
const toml = (value) => `'${String(value).replaceAll("'", "''")}'`;

const argv = process.argv.slice(2);
const bins = argv.flatMap((arg, index) => (argv[index - 1] === "--bin" ? [resolve(arg)] : []));
if (bins.length === 0) {
  console.error("usage: exec-approval.mjs --bin <codex.exe> [--bin <codex.exe> ...]");
  process.exit(2);
}

/** How the policy is set: the lane's own order (never, then the watch's on-request) and its variations. */
const VARIANTS = {
  "lane-never-then-on-request": { args: ["-c", 'approval_policy="never"', "-c", 'approval_policy="on-request"'] },
  "on-request-only": { args: ["-c", 'approval_policy="on-request"'] },
  "config-toml-on-request": { args: [], toml: 'approval_policy = "on-request"' },
  unset: { args: [] },
};

const outPath = join(HERE, "exec-approval.json");
const results = existsSync(outPath) ? JSON.parse(readFileSync(outPath, "utf8")) : {};
for (const bin of bins) {
  // In a run folder and launch of its own, like a case.
  const versionRoot = mkdtempSync(join(tmpdir(), "hkn-exec-approval-version-"));
  const versionWork = join(versionRoot, "work");
  mkdirSync(versionWork);
  const versionLaunch = approvalLaunch(versionRoot, join(versionRoot, "home"));
  const version = execFileSync(bin, ["--version"], {
    cwd: versionWork,
    encoding: "utf8",
    env: launchedEnvironment(versionLaunch, versionWork),
  })
    .trim()
    .replace(/^codex-cli\s+/, "");
  results[version] = {};
  for (const [name, variant] of Object.entries(VARIANTS)) {
    const root = mkdtempSync(join(tmpdir(), "hkn-exec-approval-"));
    const project = join(root, "project");
    const home = join(root, "home");
    mkdirSync(project);
    mkdirSync(home);
    const launch = approvalLaunch(root, home);
    execFileSync("git", ["init", "-q"], { cwd: project, env: launchedEnvironment(launch, project) });
    reportProfileLimit("codex", project);
    if (variant.toml) writeFileSync(join(home, "config.toml"), `${variant.toml}\n`);
    const playback = await startModelPlayback("openai-responses", "rewrite", [{ kind: "text", text: "done" }]);
    try {
      const result = await runProcess(
        bin,
        [
          "exec",
          "-",
          "--dangerously-bypass-hook-trust",
          "--color",
          "never",
          "-c",
          'model="hooknostic-playback"',
          "-c",
          'model_provider="hooknostic_playback"',
          "-c",
          'sandbox_mode="danger-full-access"',
          "-c",
          'model_providers.hooknostic_playback.name="Hooknostic Playback"',
          "-c",
          `model_providers.hooknostic_playback.base_url=${toml(`${playback.baseUrl}/v1`)}`,
          "-c",
          'model_providers.hooknostic_playback.wire_api="responses"',
          "-c",
          "model_providers.hooknostic_playback.requires_openai_auth=false",
          "-c",
          `projects={${toml(project)}={trust_level=${toml("trusted")}}}`,
          ...variant.args,
        ],
        {
          cwd: project,
          input: "Reply done.",
          timeoutMs: 60_000,
          env: launchedEnvironment(launch, project),
        },
      );
      const output = `${result.stdout}\n${result.stderr}`;
      const header = /^approval: (.*)$/m.exec(output)?.[1]?.trim() ?? null;
      results[version][name] = { exit: result.code, headerApproval: header };
      console.log(`codex ${version} ${name.padEnd(28)} exit=${result.code} approval: ${header}`);
    } finally {
      await playback.close();
    }
  }
}
const ordered = Object.fromEntries(
  Object.entries(results).sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true })),
);
writeFileSync(outPath, JSON.stringify(ordered, null, 2) + "\n");
