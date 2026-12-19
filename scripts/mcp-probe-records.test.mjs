// The two MCP probes' stdio recorders (.capture/mcp-child-path/probe/record.mjs
// and .capture/agent-plugin-mcp-placeholders/record-server.mjs), started the
// way a harness starts them inside the probe's launch: in the launch's
// environment, whose temporary folders are the case's own. Each writes where
// its probe reads, by a destination the probe chose, never by the temporary
// folder; and with no destination, it writes nothing.
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, expect, it } from "vitest";

import { placeRecorder, readRecord } from "../.capture/mcp-child-path/recording.mjs";
import { assertCaseLaunch, caseEnvironment, caseLaunch } from "./isolated-launch.mjs";

const pathRecorder = fileURLToPath(new URL("../.capture/mcp-child-path/probe/record.mjs", import.meta.url));
const placeholderRecorder = fileURLToPath(
  new URL("../.capture/agent-plugin-mcp-placeholders/record-server.mjs", import.meta.url),
);

const made = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/**
 * A case launch in a fresh scratch folder, as both probes' launchIn builds it:
 * over a small allowlist of this process's environment, with the case's own
 * homes and temporary folders. `{ scratch, caseRoot, env, cwd, temp }`.
 */
function probeLaunch() {
  const scratch = mkdtempSync(join(tmpdir(), "hooknostic-mcp-records-"));
  made.push(scratch);
  const caseRoot = join(scratch, "case");
  const launch = caseLaunch({ scratch, caseRoot });
  const cwd = join(caseRoot, "work");
  mkdirSync(cwd, { recursive: true });
  const allowed = new Set(["PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "COMSPEC", "SYSTEMDRIVE"]);
  const base = Object.fromEntries(Object.entries(process.env).filter(([name]) => allowed.has(name.toUpperCase())));
  const { env, expected } = caseEnvironment(launch, { SYNTHETIC_MARKER: "synthetic-marker" }, base);
  assertCaseLaunch(launch, cwd, env, expected);
  return { scratch, caseRoot, env, cwd, temp: launch.values.TEMP ?? launch.values.TMPDIR };
}

/** `node <script> ...args` with stdin closed, as a harness's MCP client that disconnects at once. */
function startAsHarness(script, args, { env, cwd }) {
  return spawnSync(process.execPath, [script, ...args], { env, cwd, input: "", encoding: "utf8", timeout: 15_000 });
}

it("hands the launch a temporary folder of the case's own, as the recorders see it", () => {
  const { caseRoot, env, temp } = probeLaunch();
  expect(temp.startsWith(caseRoot)).toBe(true);
  expect(env.TEMP ?? env.TMPDIR).toBe(temp);
});

it("mcp-child-path: the recorder writes where the probe placed its destination, inside the case", () => {
  const launch = probeLaunch();
  // The case's own copy of the plugin, as probe.mjs makes it (casePlugin).
  const plugin = join(launch.caseRoot, "plugin");
  mkdirSync(plugin);
  copyFileSync(pathRecorder, join(plugin, "record.mjs"));
  const destination = join(launch.caseRoot, "records", "path-recorder.jsonl");
  expect(placeRecorder(plugin, destination)).toBe(1);
  const result = startAsHarness(join(plugin, "record.mjs"), [], launch);
  expect(result.status, result.stderr).toBe(0);
  const record = readRecord(destination);
  expect(record.syntheticMarker).toBe("synthetic-marker");
  // Nothing in the launch's temporary folder: the record is not computed from it.
  expect(readdirSync(launch.temp)).toEqual([]);
});

it("agent-plugin-mcp-placeholders: the recorder writes where its declared env block says, inside the run", () => {
  const launch = probeLaunch();
  const destination = join(launch.scratch, "records", "child.jsonl");
  mkdirSync(join(launch.scratch, "records"));
  // The server's own env block adds PLACEHOLDER_RECORDER_OUT to what the harness passes.
  const result = startAsHarness(placeholderRecorder, ["literal-command", "an-argument"], {
    cwd: launch.cwd,
    env: { ...launch.env, PLACEHOLDER_RECORDER_OUT: destination },
  });
  expect(result.status, result.stderr).toBe(0);
  const record = readRecord(destination);
  expect(record).toMatchObject({ commandLabel: "literal-command", args: ["an-argument"] });
  expect(readdirSync(launch.temp)).toEqual([]);
});

it.each([
  ["mcp-child-path", pathRecorder, "no destination: set PATH_RECORDER_OUT"],
  ["agent-plugin-mcp-placeholders", placeholderRecorder, "PLACEHOLDER_RECORDER_OUT is not set"],
])("%s: the recorder, given no destination, writes nothing anywhere and says so", (_name, recorder, said) => {
  const launch = probeLaunch();
  const plugin = join(launch.caseRoot, "plugin");
  mkdirSync(plugin);
  copyFileSync(recorder, join(plugin, "record.mjs"));
  const result = startAsHarness(join(plugin, "record.mjs"), ["label"], launch);
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain(said);
  expect(readdirSync(launch.temp)).toEqual([]);
  expect(existsSync(join(launch.caseRoot, "records"))).toBe(false);
});
