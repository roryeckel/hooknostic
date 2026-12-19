// Claude Code's half of a root .mcp.json shared with GitHub Copilot CLI.
//
// usage: node .capture/copilot/claude-mcp-fence-probe.mjs [claude-binary]
//
// Copilot reads only the root .mcp.json when one exists, so a project that
// targets both harnesses shares that file. This asks what Claude does with the
// entry shape and fences a shared file needs:
//   - an entry carrying cwd (Copilot needs cwd "." under GITHUB_WORKSPACE);
//   - .claude/settings.json disabledMcpjsonServers, to keep a Copilot-only
//     server from Claude;
//   - .github/copilot/settings.json disabledMcpServers, Copilot's fence, which
//     Claude should ignore.
// Each stdio server appends its label and cwd to a log when Claude launches it.
// The API endpoint is unreachable on purpose, so no credential or spend is
// involved; servers start before the first model request.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { launchedEnvironment } from "../../scripts/isolated-launch.mjs";
import { ANTHROPIC_FAMILY, claudeLaunch, claudeQuery } from "../claude-launch.mjs";

const CLAUDE = process.argv[2] ?? (process.platform === "win32" ? "claude.exe" : "claude");
// A new folder for each run, left for inspection: two runs never share or clear one.
const ROOT = mkdtempSync(join(tmpdir(), "hooknostic-claude-mcp-fence-"));
// Claude runs in a launch of ROOT (claudeLaunch): its own home, application
// data, temp, git and XDG folders and CLAUDE_CONFIG_DIR, none of the host's
// credentials or an enclosing session's variables (the Git Bash locator kept),
// and its config prepared as the loopback runners' are. Until 2026-12 it ran
// with the account's own Claude config. As the probe always did, every
// inherited name starting ANTHROPIC goes, with or without an underscore
// (ANTHROPIC_FAMILY), from the session and the version read alike.
const CONFIG_DIR = join(ROOT, "claude-config");
const LAUNCH = claudeLaunch(ROOT, CONFIG_DIR, { drop: [ANTHROPIC_FAMILY] });
mkdirSync(CONFIG_DIR, { recursive: true });
writeFileSync(
  join(CONFIG_DIR, ".claude.json"),
  JSON.stringify({ hasCompletedOnboarding: true, customApiKeyResponses: { approved: ["hooknostic-capture"], rejected: [] } }),
);
/** The unreachable endpoint and a placeholder key: no credential, no spend. */
const UNREACHABLE = { ANTHROPIC_BASE_URL: "http://127.0.0.1:9", ANTHROPIC_API_KEY: "hooknostic-capture" };
/** Claude's --version, in a run folder and launch of its own, or undefined if it cannot be read. */
const readVersion = () => {
  try {
    return claudeQuery(CLAUDE, ["--version"], { parent: ROOT, prefix: "version-", drop: [ANTHROPIC_FAMILY] }).trim();
  } catch {
    return undefined;
  }
};
const PROJECT = join(ROOT, "project");
mkdirSync(join(PROJECT, "sub"), { recursive: true });
mkdirSync(join(PROJECT, ".claude"), { recursive: true });
mkdirSync(join(PROJECT, ".github", "copilot"), { recursive: true });
const LOG = join(ROOT, "launched.jsonl");
const SERVER = join(ROOT, "server.mjs");
writeFileSync(
  SERVER,
  `import { appendFileSync } from "node:fs";
appendFileSync(process.argv[2], JSON.stringify({ label: process.argv[3], cwd: process.cwd() }) + "\\n");
setTimeout(() => process.exit(0), 20000);
`,
);
const server = (label, extra = {}) => ({ command: "node", args: [SERVER, LOG, label], ...extra });
writeFileSync(
  join(PROJECT, ".mcp.json"),
  `${JSON.stringify(
    {
      mcpServers: {
        plain: server("plain"),
        "with-cwd": server("with-cwd", { cwd: "sub" }),
        "with-cwd-dot": server("with-cwd-dot", { cwd: "." }),
        "claude-fenced": server("claude-fenced"),
        "copilot-fenced": server("copilot-fenced"),
      },
    },
    null,
    2,
  )}\n`,
);
writeFileSync(
  join(PROJECT, ".claude", "settings.json"),
  `${JSON.stringify({ enableAllProjectMcpServers: true, disabledMcpjsonServers: ["claude-fenced"] }, null, 2)}\n`,
);
writeFileSync(
  join(PROJECT, ".github", "copilot", "settings.json"),
  `${JSON.stringify({ disabledMcpServers: ["copilot-fenced"] }, null, 2)}\n`,
);
spawnSync("git", ["init", "-q"], { cwd: PROJECT, env: launchedEnvironment(LAUNCH, PROJECT) });

const run = spawnSync(CLAUDE, ["-p", "Reply OK.", "--max-turns", "1"], {
  cwd: PROJECT,
  encoding: "utf8",
  timeout: 90_000,
  env: launchedEnvironment(LAUNCH, PROJECT, UNREACHABLE),
});
const launched = existsSync(LOG) ? readFileSync(LOG, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse) : [];
const version = readVersion();
console.log(
  JSON.stringify(
    {
      version,
      launched: launched.map(({ label, cwd }) => ({ label, cwd: cwd.replace(PROJECT, "<project>") })),
      output: `${run.stdout ?? ""}${run.stderr ?? ""}`.trim().slice(0, 300),
    },
    null,
    2,
  ),
);
