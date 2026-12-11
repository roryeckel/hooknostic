// Stand-in folders and logs only: no Copilot runs here.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  assertKeepable,
  assertNoCopilotAccount,
  copilotLogFindings,
  KEEP_SCRATCH_SETTING,
  keepCopilotScratch,
  keepScratchDestination,
  laneScratchRetention,
} from "./copilot-account-check.mjs";

const made = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function scratch() {
  const dir = mkdtempSync(join(tmpdir(), "hkn-account-check-"));
  made.push(dir);
  return dir;
}
function put(root, path, text = "") {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

// Lines as the 2026-12-11 Windows runs logged them, the account replaced.
const CLEAN = [
  "2026-12-11T07:24:50.677Z [INFO] [rust:rt_managed_settings_ingest] [managedSettings] server policy fetch skipped: no authenticated GitHub host available",
  "2026-12-11T07:24:53.463Z [INFO] [rust:tool_handlers::api::memory] Memory is not enabled: Copilot token is required.",
].join("\n");
const SIGNED_IN = "2026-12-11T07:24:51.377Z [INFO] Signed in to https://github.com as someone.";
const SELF_FETCH =
  "2026-12-11T07:29:10.114Z [INFO] [rust:native_managed_settings::implementation] [managedSettings] self-fetch complete for https://github.com/someone: bypassDisabled=false";
const POLICY =
  "2026-12-11T07:29:09.750Z [INFO] [rust:rt_managed_settings_ingest] [managedSettings] server policy: none for this account (empty response) from https://github.com";
const DEVICE_FETCH =
  "2026-12-11T07:29:09.912Z [INFO] [rust:native_managed_settings::implementation] [managedSettings] self-fetch complete for (device): bypassDisabled=false";

/** A lane-shaped tree: `<project>.homes/copilot/copilot-home` with a session and a log. */
function laneTree(root, logText = CLEAN, { log = true } = {}) {
  const home = "run.homes/copilot/copilot-home";
  put(root, `${home}/session-state/abc/events.jsonl`, "{}\n");
  if (log) put(root, `${home}/logs/process-1-2.log`, logText);
  put(root, "run.homes/copilot/localappdata/copilot/pkg/win32-x64/1.0.110/runtime.node", "runtime");
  put(root, "run/hook-trace.jsonl", "{}\n");
  return root;
}

describe("copilotLogFindings", () => {
  it("finds no account in a clean log, a device-only fetch included", () => {
    const root = laneTree(scratch(), `${CLEAN}\n${DEVICE_FETCH}`);
    expect(copilotLogFindings(root)).toEqual({
      logs: ["run.homes/copilot/copilot-home/logs/process-1-2.log"],
      hits: [],
      homesWithoutLogs: [],
    });
  });

  it.each([
    ["a sign-in", SIGNED_IN],
    ["an account self-fetch", SELF_FETCH],
    ["an account policy fetch", POLICY],
  ])("reports %s", (_, line) => {
    const root = laneTree(scratch(), `${CLEAN}\n${line}`);
    expect(copilotLogFindings(root).hits.map((hit) => hit.line)).toEqual([line]);
  });

  it("names a Copilot home that kept a session but no process log", () => {
    const root = laneTree(scratch(), CLEAN, { log: false });
    expect(copilotLogFindings(root)).toMatchObject({ logs: [], homesWithoutLogs: ["run.homes/copilot/copilot-home"] });
  });
});

describe("assertNoCopilotAccount", () => {
  it("passes a clean run and counts its logs", () => {
    expect(assertNoCopilotAccount(laneTree(scratch()), "run")).toEqual({ logs: 1 });
  });

  it("refuses a run with no process log, a home without one, or an account line", () => {
    expect(() => assertNoCopilotAccount(scratch(), "empty")).toThrow(/no Copilot process log/);
    const missing = laneTree(scratch(), CLEAN, { log: false });
    put(missing, "other.homes/copilot/copilot-home/logs/process-9.log", CLEAN);
    expect(() => assertNoCopilotAccount(missing, "missing")).toThrow(/kept a session but no process log/);
    expect(() => assertNoCopilotAccount(laneTree(scratch(), SIGNED_IN), "signed")).toThrow(/used an account/);
  });
});

describe(KEEP_SCRATCH_SETTING, () => {
  it("is off unless set to a folder", () => {
    expect(keepScratchDestination({})).toBeUndefined();
    expect(keepScratchDestination({ [KEEP_SCRATCH_SETTING]: "  " })).toBeUndefined();
    const dest = join(scratch(), "kept");
    expect(keepScratchDestination({ [KEEP_SCRATCH_SETTING]: dest })).toBe(dest);
  });

  it("gives the suite nothing to do when off, and refuses before any drive when misused", () => {
    expect(laneScratchRetention({}, "copilot")).toBeUndefined();
    expect(laneScratchRetention({}, "claude")).toBeUndefined();
    const fresh = join(scratch(), "kept");
    expect(laneScratchRetention({ [KEEP_SCRATCH_SETTING]: fresh }, "copilot")?.destination).toBe(fresh);
    expect(() => laneScratchRetention({ [KEEP_SCRATCH_SETTING]: fresh }, "pi")).toThrow(/copilot playback lane only/);
    expect(() => laneScratchRetention({ [KEEP_SCRATCH_SETTING]: scratch() }, "copilot")).toThrow(/already exists/);
  });

  it("applies to the copilot lane only, and to a fresh destination only", () => {
    const fresh = join(scratch(), "kept");
    expect(() => assertKeepable(fresh, "copilot")).not.toThrow();
    expect(() => assertKeepable(fresh, "claude")).toThrow(/copilot playback lane only/);
    expect(() => assertKeepable(fresh, undefined)).toThrow(/copilot playback lane only/);
    expect(() => assertKeepable(scratch(), "copilot")).toThrow(/already exists/);
  });

  it("copies every scratch folder, logs included, without Copilot's unpacked runtime", () => {
    const source = laneTree(scratch());
    const dest = join(scratch(), "kept");
    const result = keepCopilotScratch([source, join(source, "gone")], dest);
    expect(result.logs).toBe(1);
    const copy = join(dest, `0-${source.split(/[\\/]/).at(-1)}`);
    expect(readFileSync(join(copy, "run.homes/copilot/copilot-home/logs/process-1-2.log"), "utf8")).toBe(CLEAN);
    expect(existsSync(join(copy, "run/hook-trace.jsonl"))).toBe(true);
    expect(existsSync(join(copy, "run.homes/copilot/localappdata/copilot/pkg"))).toBe(false);
    const record = JSON.parse(readFileSync(join(dest, "kept.json"), "utf8"));
    expect(record).toMatchObject({ kept: [{ from: source, to: copy }], accountHits: [] });
  });

  it("refuses an existing destination before copying, and stops on missing logs or an account", () => {
    const existing = scratch();
    expect(() => keepCopilotScratch([laneTree(scratch())], existing)).toThrow(/already exists/);
    expect(existsSync(join(existing, "kept.json"))).toBe(false);

    expect(() => keepCopilotScratch([laneTree(scratch(), CLEAN, { log: false })], join(scratch(), "k1"))).toThrow(
      /no Copilot process log/,
    );
    const signed = join(scratch(), "k2");
    expect(() => keepCopilotScratch([laneTree(scratch(), `${CLEAN}\n${SELF_FETCH}`)], signed)).toThrow(
      /used an account/,
    );
    // The copy and its record stay for the owner to read.
    expect(JSON.parse(readFileSync(join(signed, "kept.json"), "utf8")).accountHits).toHaveLength(1);
  });
});
