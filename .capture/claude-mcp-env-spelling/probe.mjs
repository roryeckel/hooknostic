// What a stdio MCP server receives when Claude Code's own environment and the
// server's declared env hold two spellings of one environment name. See
// README.md.
//
// Model-free: `claude mcp list` health-checks every server, which spawns it,
// and makes no model request. The environment requested for Claude is built
// from an allow list, so it holds no credential and no variable of an enclosing
// session, and every home, state and temporary location in it points into a
// new temporary folder; the servers record where theirs point. Windows may add
// variables to what was requested (see `requestedEnvironment` below).
//
//   node .capture/claude-mcp-env-spelling/probe.mjs [--scratch <dir>]
//
// --scratch names the folder Claude runs in, and the recorder writes to the
// HKN_CAPTURE_DIR this runner sets (.capture/README.md).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, parse, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const captureRoot = dirname(fileURLToPath(import.meta.url));

const E_ACUTE = "é"; // é, which Windows folds with É
const E_ACUTE_UPPER = "É";
const DOTLESS_I = "ı"; // ı, which Windows keeps apart from I; toUpperCase folds it

/** Ambient variables Claude runs with; each case's server declares another spelling. */
const ambient = {
  HKN_CASE_PROBE: "ambient-upper",
  hkn_case_upper: "ambient-lower",
  [`HKN_CASE_${E_ACUTE_UPPER}`]: "ambient-e-acute-upper",
  HKN_CASE_I: "ambient-ascii-i",
};

/**
 * Each server's `env`, in declaration order. `projected` is exactly what the
 * Claude projection wrote for a package declaring `plugin_root`: the declared
 * key, then the two the projection binds (`translateServer`).
 */
const cases = {
  projected: { plugin_root: "declared-lower", PLUGIN_ROOT: "${CLAUDE_PLUGIN_ROOT}", PLUGIN_DATA: "${CLAUDE_PLUGIN_DATA}" },
  reversed: { PLUGIN_ROOT: "${CLAUDE_PLUGIN_ROOT}", PLUGIN_DATA: "${CLAUDE_PLUGIN_DATA}", plugin_root: "declared-lower" },
  ambientMixed: { Hkn_Case_Probe: "declared-mixed" },
  ambientLower: { HKN_CASE_UPPER: "declared-upper" },
  // Windows treats these two spellings as one name (shown by effect: a
  // variable set as é is read back as É).
  ambientAccent: { [`Hkn_Case_${E_ACUTE}`]: "declared-e-acute" },
  // Windows treats these as two names; String.prototype.toUpperCase does not.
  ambientDotless: { [`HKN_CASE_${DOTLESS_I}`]: "declared-dotless-i" },
};

// Names passed through from the capturing shell. Nothing else is requested, so
// the request holds no credential and no home or temporary location of the
// capturing account. Each location is set explicitly below, because on Windows
// libuv restores HOMEDRIVE, HOMEPATH, TEMP and the rest of its required list
// from the parent when the child's environment omits them. LOGONSERVER,
// USERDOMAIN and USERNAME, which name the account but no location, are left to
// that.
const passThrough = new Set([
  "COMSPEC",
  "OS",
  "PATH",
  "PATHEXT",
  "PROCESSOR_ARCHITECTURE",
  "SYSTEMDRIVE",
  "SYSTEMROOT",
  "WINDIR",
]);

function localDate(date = new Date()) {
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, "0"), String(date.getDate()).padStart(2, "0")].join("-");
}

/** `--scratch <dir>`: the folder Claude runs in (.capture/README.md). */
function scratchOption() {
  const at = process.argv.indexOf("--scratch");
  if (at === -1) return undefined;
  const value = process.argv[at + 1];
  assert.ok(value !== undefined && !value.startsWith("--"), "--scratch needs a folder");
  return resolve(value);
}

// Holds the plugin, Claude's state and home, the records and, without
// --scratch, the folder Claude runs in. Normalized to <SCRATCH> in records.
const temporary = mkdtempSync(join(tmpdir(), "hooknostic-env-spelling-"));
try {
  const plugin = join(temporary, "plugin");
  const scratch = scratchOption() ?? join(temporary, "project");
  const home = join(temporary, "home");
  const temp = join(temporary, "temp");
  const configDir = join(temporary, "claude-config");
  const captured = join(temporary, "captured");
  const records = join(captured, "records.jsonl");
  for (const dir of [
    join(plugin, ".claude-plugin"),
    scratch,
    join(home, "AppData", "Roaming"),
    join(home, "AppData", "Local"),
    temp,
    configDir,
  ]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(
    join(plugin, ".claude-plugin", "plugin.json"),
    `${JSON.stringify({ name: "env-spelling-probe", version: "1.0.0", description: "Synthetic env spelling capture" }, null, 2)}\n`,
  );
  // The tee (record.mjs), copied so it runs from inside the plugin.
  copyFileSync(join(captureRoot, "record.mjs"), join(plugin, "record.mjs"));
  writeFileSync(
    join(plugin, ".mcp.json"),
    `${JSON.stringify(
      {
        mcpServers: Object.fromEntries(
          Object.entries(cases).map(([label, env]) => [
            label,
            { type: "stdio", command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/record.mjs", label], env },
          ]),
        ),
      },
      null,
      2,
    )}\n`,
  );
  // Claude health-checks no server in an untrusted folder. Trust is granted
  // to the scratch folder, in the temporary config, under both spellings of
  // its path (as `.capture/claude-project-mcp-environment` does).
  writeFileSync(
    join(configDir, ".claude.json"),
    JSON.stringify({
      hasCompletedOnboarding: true,
      projects: Object.fromEntries(
        [scratch, scratch.replaceAll("\\", "/")].map((key) => [key, { hasTrustDialogAccepted: true }]),
      ),
    }),
  );

  const homeDrive = parse(home).root.replace(/[\\/]$/, "");
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => passThrough.has(key.toUpperCase()))),
    HOME: home,
    USERPROFILE: home,
    HOMEDRIVE: homeDrive,
    HOMEPATH: home.slice(homeDrive.length),
    APPDATA: join(home, "AppData", "Roaming"),
    LOCALAPPDATA: join(home, "AppData", "Local"),
    TEMP: temp,
    TMP: temp,
    TMPDIR: temp,
    CLAUDE_CONFIG_DIR: configDir,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_AUTOUPDATER: "1",
    DISABLE_TELEMETRY: "1",
    // The runner's choice for its tee, never an inherited one; Claude passes
    // its environment on to the servers.
    HKN_CAPTURE_DIR: captured,
    ...ambient,
  };
  const version = spawnSync("claude", ["--version"], { env, encoding: "utf8", timeout: 60_000 });
  assert.equal(version.status, 0, version.stderr);
  const listed = spawnSync("claude", ["--plugin-dir", plugin, "mcp", "list"], {
    cwd: scratch,
    env,
    encoding: "utf8",
    timeout: 120_000,
  });
  assert.equal(listed.status, 0, `claude mcp list failed (${listed.status}):\n${listed.stdout}\n${listed.stderr}`);
  assert.ok(existsSync(records), `no server wrote a record:\n${listed.stdout}\n${listed.stderr}`);

  const root = resolve(plugin);
  // <SCRATCH> stands for the temporary folder, as in the recorded runs.
  const temporaryForms = [temporary, temporary.replaceAll("\\", "/")];
  const unscratch = (text) =>
    temporaryForms.reduce((value, form) => value.replaceAll(form, "<SCRATCH>"), text).replaceAll("\\", "/");
  const normalize = (value) =>
    typeof value !== "string"
      ? value
      : value === root || value === root.replaceAll("\\", "/")
        ? "<PLUGIN_ROOT>"
        : unscratch(value);
  const byLabel = new Map();
  for (const line of readFileSync(records, "utf8").trim().split(/\r?\n/)) {
    const record = JSON.parse(line);
    const { HOMEDRIVE, HOMEPATH, ...paths } = record.locations;
    const homePath = HOMEDRIVE === null && HOMEPATH === null ? null : `${HOMEDRIVE ?? ""}${HOMEPATH ?? ""}`;
    const locations = Object.fromEntries(
      Object.entries({ ...paths, "HOMEDRIVE+HOMEPATH": homePath }).map(([name, value]) => [name, normalize(value)]),
    );
    // Every location the server was given is inside the temporary folder.
    for (const [name, value] of Object.entries(locations)) {
      assert.ok(value === null || value.startsWith("<SCRATCH>/"), `${record.label}: ${name} is outside the temporary folder`);
    }
    const observed = {
      declared: cases[record.label],
      names: record.names,
      values: Object.fromEntries(Object.entries(record.values).map(([name, value]) => [name, normalize(value)])),
      locations,
    };
    // A health check may start a server more than once; every start must agree.
    if (byLabel.has(record.label)) assert.deepEqual(observed, byLabel.get(record.label));
    else byLabel.set(record.label, observed);
  }
  const observation = {
    capturedOn: localDate(),
    platform: process.platform,
    node: process.version,
    harness: version.stdout.trim(),
    command: "claude --plugin-dir <plugin> mcp list",
    // Names only: the environment the probe asked Claude to start with, not
    // the one Claude received. On Windows libuv adds any of its required
    // variables the request omits, from the probe's own environment (here
    // LOGONSERVER, USERDOMAIN and USERNAME), and Windows may add others.
    requestedEnvironment: Object.keys(env).sort(),
    ambient,
    status: listed.stdout
      .split(/\r?\n/)
      .filter((line) => Object.keys(cases).some((label) => line.includes(`:${label}:`)))
      .map(unscratch),
    cases: Object.fromEntries(Object.keys(cases).map((label) => [label, byLabel.get(label) ?? null])),
  };
  // One file per Claude Code version, so a later run never replaces an earlier
  // version's record (validation records are append-only, ADR-0009).
  const harnessVersion = /^\d+\.\d+\.\d+/.exec(observation.harness)?.[0];
  assert.ok(harnessVersion, `unrecognized claude --version output: ${observation.harness}`);
  writeFileSync(join(captureRoot, `observations-${harnessVersion}.json`), `${JSON.stringify(observation, null, 2)}\n`);
  console.log(JSON.stringify(observation, null, 2));
} finally {
  // Only what the probe made: a --scratch folder is the caller's.
  rmSync(temporary, { recursive: true, force: true });
}
