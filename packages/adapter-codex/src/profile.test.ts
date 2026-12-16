import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";

import type { CapabilityProfile, ValidationRecord } from "@hooknostic/core";
import { rangeCoversVersion } from "@hooknostic/core";

import {
  CODEX_LEGACY_RANGE,
  CODEX_MODEL_REQUEST_NO_TOOL_CWD_RANGE,
  CODEX_TOOL_CWD_RANGE,
  codexCapabilityProfiles,
  coversVersion,
  placeRollingRecord,
} from "./profile.js";

describe("loading the profile as the playback recorder does", () => {
  // scripts/record-playback-validation.mjs imports this module under Node's
  // type stripping, in a checkout where the harness-watch job has built only
  // @hooknostic/agent-plugin. A run-time import of another workspace package
  // would load its unbuilt dist and fail there.
  it("loads with every run-time @hooknostic import refused", () => {
    const refuse = `export async function resolve(specifier, context, next) {
      if (specifier.startsWith("@hooknostic/")) throw new Error("run-time import of " + specifier);
      return next(specifier, context);
    }`;
    const hook = pathToFileURL(fileURLToPath(new URL("../../../scripts/ts-resolve-hook.mjs", import.meta.url))).href;
    const profile = new URL("./profile.ts", import.meta.url).href;
    const code = [
      `import { register } from "node:module";`,
      `register("data:text/javascript," + encodeURIComponent(${JSON.stringify(refuse)}));`,
      `register(${JSON.stringify(hook)});`,
      `const module = await import(${JSON.stringify(profile)});`,
      `console.log(JSON.stringify(module.codexCapabilityProfiles.map((p) => p.range)));`,
    ].join("\n");
    const run = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", code], {
      encoding: "utf8",
    });
    expect(run.stderr.includes("run-time import of"), run.stderr).toBe(false);
    expect(run.status, run.stderr).toBe(0);
    expect(JSON.parse(run.stdout.trim().split("\n").at(-1)!)).toEqual(codexCapabilityProfiles.map((p) => p.range));
  });

  it("decides coverage as core's rangeCoversVersion does, on every Codex profile range", () => {
    const versions = [
      "0.139.9",
      "0.140.0-alpha.1",
      "0.140.0",
      "0.148.0",
      "0.170.9",
      "0.171.0-alpha.3",
      "0.171.0",
      "0.174.0",
      "0.175.0-alpha.28",
      "0.175.0-alpha.28.1",
      "0.175.0",
      "0.175.0+build.1",
      "0.175.1-beta.1",
      "0.175.1",
      "0.176.0",
      "0.177.4-alpha.1",
      "0.177.4",
      "0.177.5",
      "0.999.0",
      "1.0.0-0",
      "1.0.0-alpha",
      "1.0.0",
    ];
    for (const { range } of codexCapabilityProfiles)
      for (const version of versions)
        expect(coversVersion(range, version), `${version} in ${range}`).toBe(rangeCoversVersion(range, version));
  });
});

const rolling = (version: string): ValidationRecord => ({
  version,
  date: "2026-12-13",
  method: "live-probe",
  artifact: ".capture/harness-playback",
  what: "scheduled model-free playback vs a newer build",
});
const captured: ValidationRecord = {
  version: "0.174.0",
  date: "2026-12-08",
  method: "captured",
  artifact: "fixtures/codex/0.148",
  what: "a capture",
};
const profile = (range: string, validatedOn: ValidationRecord[]): CapabilityProfile => ({
  range,
  source: { date: "2026-12-13", validatedOn },
  matrix: {},
});

describe("the rolling playback record (ADR-0009)", () => {
  // Its marker region sits in the profile for every model-request build but
  // 0.175.0, where scripts/record-playback-validation.mjs rewrites it; a watch
  // pinned to 0.175.0 records that build, and inspect for 0.175.0 must show it.
  it("lands in the profile covering the build it records", () => {
    const holder = (version: string) =>
      placeRollingRecord([
        profile(CODEX_MODEL_REQUEST_NO_TOOL_CWD_RANGE, [captured, rolling(version)]),
        profile(CODEX_TOOL_CWD_RANGE, []),
      ]).map((placed) => placed.source.validatedOn.map((record) => record.version));
    expect(holder("0.175.0")).toEqual([["0.174.0"], ["0.175.0"]]);
    expect(holder("0.177.4")).toEqual([["0.174.0"], ["0.177.4"]]);
    expect(holder("0.176.0")).toEqual([["0.174.0", "0.176.0"], []]);
    expect(holder("0.174.0")).toEqual([["0.174.0", "0.174.0"], []]);
    // A record no profile covers stays where it is; the recorder refuses one.
    expect(holder("1.2.0")).toEqual([["0.174.0", "1.2.0"], []]);
  });

  it("moves only the rolling record, not a cited playback-artifact record", () => {
    const cited = { ...rolling("0.175.0"), id: "a-cited-record" };
    const placed = placeRollingRecord([
      profile(CODEX_MODEL_REQUEST_NO_TOOL_CWD_RANGE, [cited]),
      profile(CODEX_TOOL_CWD_RANGE, []),
    ]);
    expect(placed[0]!.source.validatedOn).toEqual([cited]);
    expect(placed[1]!.source.validatedOn).toEqual([]);
  });

  it("is in the profile covering its build in the shipped profiles", () => {
    const rollingRecords = codexCapabilityProfiles.flatMap((candidate) =>
      candidate.source.validatedOn
        .filter((record) => record.artifact === ".capture/harness-playback" && record.id === undefined)
        .map((record) => ({ record, range: candidate.range })),
    );
    expect(rollingRecords).toHaveLength(1);
    const [{ record, range }] = rollingRecords as [{ record: ValidationRecord; range: string }];
    expect(rangeCoversVersion(range, record.version), `${record.version} in ${range}`).toBe(true);
  });
});

describe("the legacy profile's PreCompact control record", () => {
  // Review finding: the 0.148.0 record says the PreCompact control "answered
  // {}", but the committed runs show the control gave PreCompact no answer,
  // and the capture README says so. Records are append-only (ADR-0043), so it
  // stays as written, and a later record names the words it supersedes.
  const legacy = codexCapabilityProfiles.find((candidate) => candidate.range === CODEX_LEGACY_RANGE)!;
  const records = legacy.source.validatedOn;
  const early = () =>
    records.filter(
      (record) =>
        record.artifact === ".capture/codex-model-request" && record.what.includes("answered {}, the compaction ran"),
    );
  const observations = ".capture/codex-model-request/observations.json";
  interface Run {
    scenario: string;
    codex: string;
    answers: Record<string, unknown>;
    fired: { label: string }[];
    rollout: { compacted: number };
  }
  const runs = JSON.parse(readFileSync(new URL(`../../../${observations}`, import.meta.url), "utf8")) as Run[];

  it("keeps the record as written", () => {
    expect(early()).toHaveLength(1);
    expect(early()[0]).toMatchObject({ version: "0.148.0", method: "live-probe" });
  });

  it("names its words as superseded in a later record, as the committed runs show", () => {
    const [record] = early();
    const later = records.filter(
      (candidate) => candidate.artifact === observations && candidate.what.startsWith('Supersedes "answered {}"'),
    );
    expect(later).toHaveLength(1);
    expect(records.indexOf(later[0]!)).toBeGreaterThan(records.indexOf(record!));
    expect(later[0]!.version).toBe(record!.version);
    // Every build the early record names: its own, and "The same on ...".
    const builds = [record!.version, ...record!.what.match(/The same on (.+)\.$/)![1]!.split(/, | and /)];
    expect(later[0]!.what).toContain(`The same on ${record!.what.match(/The same on (.+)\.$/)![1]}.`);
    for (const build of builds) {
      const controls = runs.filter((run) => run.scenario === "compact" && run.codex === build);
      expect(controls.length, build).toBeGreaterThan(0);
      for (const run of controls) {
        expect(run.answers["PreCompact"], build).toBeUndefined();
        expect(run.rollout.compacted, build).toBeGreaterThan(0);
        expect(
          run.fired.map((hook) => hook.label),
          build,
        ).toContain("PostCompact");
      }
    }
  });
});

describe("0.177.4's tool.cwd records", () => {
  // Review finding: the first 0.177.4 record says tool.cwd "stays unrated
  // here", written before ADR-0045's 2026-12-15 amendment qualified the build,
  // and it sits in the profile that rates it, so the generated support page
  // printed it beside the rating. Records are append-only (ADR-0043), so it
  // stays as written, and the later record that carries the rating names the
  // claim it supersedes; the page prints both.
  const rated = codexCapabilityProfiles.find((candidate) => candidate.range === CODEX_TOOL_CWD_RANGE)!;
  const records = rated.source.validatedOn;
  const unrated = "tool.cwd stays unrated here: ADR-0045's exception names 0.175.0 alone (README, 2026-12-14 section).";
  /** The record whose last sentence is the superseded claim. */
  const early = () => records.filter((record) => record.what.endsWith(unrated));
  /** The captured record that states the build's tool.cwd decode; the model record beside it has an id. */
  const rating = (version: string) =>
    records.filter(
      (record) =>
        record.version === version &&
        record.method === "captured" &&
        record.id === undefined &&
        record.what.includes("tool.cwd is each payload's cwd"),
    );
  const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  it("keeps the record written before the build qualified, as written", () => {
    expect(early()).toHaveLength(1);
    const [record] = early();
    expect(record!.method).toBe("live-probe");
    expect(record!.artifact).toBe(".capture/codex-tool-cwd/observations.json");
    expect(coversVersion(CODEX_TOOL_CWD_RANGE, record!.version)).toBe(true);
    expect(rated.fields?.["tool.before.tool.cwd"]?.level).toBe("exact");
  });

  it("names that claim as superseded in the later record that rates the build", () => {
    const [record] = early();
    const later = rating(record!.version);
    expect(later).toHaveLength(1);
    expect(records.indexOf(later[0]!)).toBeGreaterThan(records.indexOf(record!));
    expect(later[0]!.what).toMatch(
      new RegExp(
        `^Supersedes the last sentence of the first ${escape(record!.version)} record ` +
          `\\(${escape(record!.artifact!)}\\), "tool\\.cwd stays unrated here", `,
      ),
    );
    expect(later[0]!.what).toContain("ADR-0045's 2026-12-15 amendment");
  });
});
