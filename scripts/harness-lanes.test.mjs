import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { expect, it } from "vitest";

import { rollingPlaybackVersion } from "./check-harness-releases.mjs";
import { withoutNames } from "./environment-names.mjs";
import { harnessLaneId, harnessLanes, isKnownLane } from "./harness-lanes.mjs";

it.each(["opencode-v2", "pi", "copilot"])(
  "advances only the %s rolling baseline through the watch command-line tools",
  (laneId) => {
    const repo = fileURLToPath(new URL("../", import.meta.url));
    const root = mkdtempSync(join(tmpdir(), "hooknostic-watch-rehearsal-"));
    try {
      const files = [
        "package.json",
        ...[
          "harness-lanes",
          "is-main-module",
          "check-harness-releases",
          "record-playback-validation",
          "harness-playback-version",
          "ts-resolve-hook",
        ].map((name) => `scripts/${name}.mjs`),
      ];
      for (const id of ["opencode-v1", laneId]) {
        const path = harnessLanes[id].module.slice(3);
        files.push(path, path.replace("profile.ts", "harness.ts"));
      }
      for (const file of files) {
        mkdirSync(dirname(join(root, file)), { recursive: true });
        cpSync(join(repo, file), join(root, file));
      }
      if (laneId === "copilot") {
        // Exercise the real profile's runtime imports, including agent-plugin
        // built by pretest (and by the recorder job before it loads profiles).
        const adapter = "packages/adapter-copilot";
        cpSync(join(repo, adapter, "src/skill-policy.ts"), join(root, adapter, "src/skill-policy.ts"));
        mkdirSync(join(root, "node_modules/@hooknostic"), { recursive: true });
        symlinkSync(
          join(repo, "packages/agent-plugin"),
          join(root, "node_modules/@hooknostic/agent-plugin"),
          process.platform === "win32" ? "junction" : "dir",
        );
      }
      const require = createRequire(import.meta.url);
      cpSync(dirname(require.resolve("semver/package.json")), join(root, "node_modules/semver"), { recursive: true });
      const run = (script, ...args) =>
        spawnSync(process.execPath, ["--experimental-strip-types", join(root, `scripts/${script}.mjs`), ...args], {
          encoding: "utf8",
        });
      const reference = run("harness-playback-version", laneId).stdout.trim();
      const untouchedPath = join(root, harnessLanes["opencode-v1"].module.slice(3));
      const profilePath = join(root, harnessLanes[laneId].module.slice(3));
      const untouchedBefore = readFileSync(untouchedPath, "utf8");
      const profileBefore = readFileSync(profilePath, "utf8");
      const baseline = rollingPlaybackVersion(profileBefore) ?? reference;
      const parts = baseline.split(".").map(Number);
      const newer = `${parts[0]}.${parts[1]}.${parts[2] + 1}`;
      const detect = () => {
        const result = run("check-harness-releases", laneId, "--version", newer, "--matrix");
        expect(result.status, result.stderr).toBe(0);
        return JSON.parse(result.stdout).include;
      };
      expect(detect()).toMatchObject([
        {
          harness: laneId,
          pkg: harnessLanes[laneId].pkg,
          bootstrap: harnessLanes[laneId].bootstrap ?? "",
          referenceVersion: reference,
          newerAvailable: true,
        },
      ]);
      const record = run("record-playback-validation", laneId, newer, "--date", "2026-09-26");
      expect(record.status, record.stderr).toBe(0);
      expect(record.stdout).toContain("outcome=wrote");
      expect(rollingPlaybackVersion(readFileSync(profilePath, "utf8"))).toBe(newer);
      expect(readFileSync(untouchedPath, "utf8")).toBe(untouchedBefore);
      expect(detect()).toMatchObject([{ referenceVersion: reference, playbackBaseline: newer, newerAvailable: false }]);
      const again = run("record-playback-validation", laneId, newer);
      expect(again.status, again.stderr).toBe(0);
      expect(again.stdout).toContain("outcome=noop");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

it("keeps the OpenCode families on independent metadata and installation lanes", () => {
  const v1 = harnessLanes["opencode-v1"],
    v2 = harnessLanes["opencode-v2"];
  expect(v1.pkg).toBe("opencode-ai");
  expect(v2.pkg).toBe("@opencode/cli");
  expect(v1.module).not.toBe(v2.module);
  expect(harnessLaneId("opencode")).toBe("opencode-v1");
  for (const [id, lane] of Object.entries(harnessLanes)) {
    const probe = `const module = await import(${JSON.stringify(new URL(lane.module.replace("profile.ts", "harness.ts"), import.meta.url).href)}); process.stdout.write(module[${JSON.stringify(lane.harnessExport)}].referenceVersion);`;
    const expected = execFileSync(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", probe],
      { encoding: "utf8" },
    );
    const actual = execFileSync(
      process.execPath,
      ["--experimental-strip-types", fileURLToPath(new URL("harness-playback-version.mjs", import.meta.url)), id],
      { encoding: "utf8" },
    ).trim();
    expect(actual).toBe(expected);
  }
});

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

it("knows every playback lane and the historical opencode alias", () => {
  for (const lane of Object.keys(harnessLanes)) expect(isKnownLane(lane), lane).toBe(true);
  expect(isKnownLane("opencode")).toBe(true);
});

it.each([[""], ["codexx"], ["opencode-v3"], ["CLAUDE"], ["toString"], ["__proto__"], [undefined]])(
  "selects nothing for %j, which offline must fail rather than skip",
  (id) => {
    expect(isKnownLane(id)).toBe(false);
  },
);

// The guard in harness-playback.test.ts runs only without network, which no
// ordinary gate sets. Run just that test the way the namespaced lane would,
// with no lane selected: it must fail, so deleting the guard fails here.
// The run has a temporary folder of its own, which it must leave as it found
// it: a filtered run collects every describe block of the file but runs the
// hooks of none it filtered out, so a folder made at collection stayed.
it("fails, rather than skips, an offline playback run that selects no lane, and leaves no temporary folder", () => {
  const temp = mkdtempSync(join(tmpdir(), "hooknostic-filtered-run-"));
  // The build lock's machine identity (scripts/dist-output.mjs) is the one
  // file a run keeps in the temporary folder, by design: the nested run gets
  // this machine's, so it judges a lock held here as this run does.
  const identity = join(tmpdir(), "hooknostic-dist-lock-machine");
  if (existsSync(identity)) cpSync(identity, join(temp, "hooknostic-dist-lock-machine"));
  const before = readdirSync(temp);
  const env = withoutNames(process.env, [
    /^VITEST/,
    // Nor may it depend on how this run was invoked.
    "HOOKNOSTIC_PLAYBACK",
    "HOOKNOSTIC_PLAYBACK_VERSION",
    "HOOKNOSTIC_SMOKE",
    "HOOKNOSTIC_PACK",
    // In CI the nested run would add the github-actions reporter, turning its
    // expected failure into an error annotation on this job, and would colour
    // its summary. Neither belongs to the run under test.
    "GITHUB_ACTIONS",
    "FORCE_COLOR",
    // Replaced by the run's own temporary folder, in one spelling each.
    "TEMP",
    "TMP",
    "TMPDIR",
  ]);
  env["NO_COLOR"] = "1";
  try {
    const result = spawnSync(
      process.execPath,
      [
        fileURLToPath(new URL("../node_modules/vitest/vitest.mjs", import.meta.url)),
        "run",
        "packages/cli/test/harness-playback.test.ts",
        "-t",
        "selects a known playback lane when run without network",
      ],
      {
        cwd: repoRoot,
        encoding: "utf8",
        env: { ...env, HOOKNOSTIC_PLAYBACK_NETWORK: "none", TEMP: temp, TMP: temp, TMPDIR: temp },
      },
    );
    // eslint-disable-next-line no-control-regex -- strips ANSI colour codes
    const output = `${result.stdout}${result.stderr}`.replace(/\x1b\[[0-9;]*m/g, "");
    expect(output).not.toContain("::error");
    expect(result.status, output).not.toBe(0);
    expect(output).toContain("HOOKNOSTIC_PLAYBACK names no known lane");
    expect(output).toMatch(/Tests\s+\S*1 failed/);
    expect(readdirSync(temp).filter((name) => !before.includes(name))).toEqual([]);
  } finally {
    rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}, 120_000);
