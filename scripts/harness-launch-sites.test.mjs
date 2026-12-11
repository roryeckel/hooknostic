// Every path checkHarnessLaunch (scripts/harness-launch.mjs) returns is started
// only through launchHarness, which re-decides immediately before the spawn and
// hands a registered stand-in its prefix. A source pin: a direct start of a
// checked path, anywhere, fails here.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const REPO = fileURLToPath(new URL("..", import.meta.url));

/** Every non-test source file under `folder`, outside node_modules and build output. */
function sources(folder) {
  return readdirSync(join(REPO, folder), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.(mjs|js|ts)$/.test(entry.name) && !/\.test\./.test(entry.name))
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((path) => !/[\\/](node_modules|dist|bundled)[\\/]/.test(path));
}

const SPAWN = String.raw`\b(?:spawn|spawnSync|spawnIntact|runProcess|execFile|execFileSync|fork)\(\s*`;

/**
 * The names in `source` that hold a path checkHarnessLaunch returned: assigned
 * from it, or from another such name; and, in a launch site that takes the
 * checked executable as a parameter, `executable`.
 */
function checkedNames(source) {
  const names = new Set();
  for (const match of source.matchAll(/(\w+)\s*=\s*[^;]*?\bcheckHarnessLaunch\(/gs)) names.add(match[1]);
  if (/\{\s*executable\b/.test(source) && /\blaunchHarness\(/.test(source)) names.add("executable");
  for (let grew = true; grew;) {
    grew = false;
    for (const name of [...names]) {
      for (const match of source.matchAll(new RegExp(String.raw`(\w+)\s*=\s*(?:\w+\s*\?\?\s*)*${name}\b`, "g"))) {
        if (!names.has(match[1])) {
          names.add(match[1]);
          grew = true;
        }
      }
    }
  }
  return names;
}

/** Where `source` starts a checked name without launchHarness. */
export function directStarts(source) {
  const found = [];
  for (const name of checkedNames(source)) {
    for (const match of source.matchAll(new RegExp(SPAWN + String.raw`${name}\b`, "g"))) found.push(match[0].trim());
    for (const match of source.matchAll(new RegExp(String.raw`runCaptureProcess\(\s*"[^"]+",\s*${name}\b[^;]*`, "g"))) {
      if (!/harness:\s*true/.test(match[0])) found.push(match[0].slice(0, 60));
    }
  }
  return found;
}

/**
 * Every start in `source` by one of `callees`: the call as written, and
 * whether it starts what a launchHarness call for the checked executable
 * returned (`const L = launchHarness(executable, ...)`, started as
 * `L.command, L.args`).
 */
export function harnessStarts(source, callees = ["spawn"]) {
  const launches = new Set(
    [...source.matchAll(/(?:const|let)\s+(\w+)\s*=\s*launchHarness\(\s*executable\b/g)].map((match) => match[1]),
  );
  return [
    ...source.matchAll(new RegExp(String.raw`\b(?:${callees.join("|")})\(\s*([\w.]+)\s*,\s*([^,]+?)\s*,`, "g")),
  ].map(([call, command, args]) => {
    const [binding, field] = command.split(".");
    return { call: call.trim(), launched: launches.has(binding) && field === "command" && args === `${binding}.args` };
  });
}

// Each OpenCode v2 launch site that takes the checked executable and starts
// it itself: how many harness starts it has, and what it starts them with.
// Each one must start the command and arguments launchHarness returned for
// that executable. A site is pinned by name, so one that stops calling
// launchHarness fails here rather than dropping out of the scan above.
const V2_SITES = [
  [".capture/opencode-v2/nested.mjs", 1, ["spawn"]],
  [".capture/opencode-v2/lifecycle.mjs", 1, ["spawn"]],
  [".capture/opencode-v2/notification-drive.mjs", 1, ["spawn"]],
  [".capture/opencode-v2/drive.mjs", 1, ["spawn"]],
  // The route modes' TUI, through the shared PTY host.
  [".capture/opencode-v2-routes/tui-probe.mjs", 1, ["startPtyHost"]],
];

describe("each OpenCode v2 launch site", () => {
  it.each(V2_SITES)("%s starts the harness only as launchHarness returned it", (path, count, callees) => {
    const starts = harnessStarts(readFileSync(join(REPO, path), "utf8"), callees);
    expect(
      starts.map(({ call }) => call),
      "its harness starts",
    ).toHaveLength(count);
    for (const { call, launched } of starts) expect(launched, call).toBe(true);
  });

  it("would catch a site that spawns the binary itself", () => {
    expect(
      harnessStarts("const launch = launchHarness(executable, args);\nspawn(launch.command, launch.args, {});"),
    ).toEqual([{ call: "spawn(launch.command, launch.args,", launched: true }]);
    expect(harnessStarts('spawn(executable, ["serve"], {});')).toEqual([
      { call: 'spawn(executable, ["serve"],', launched: false },
    ]);
  });
});

describe("where a checked harness path is started", () => {
  const files = [...sources("scripts"), ...sources(".capture"), ...sources("packages")]
    .filter((path) => !path.endsWith(join("scripts", "harness-launch.mjs")))
    // A file another suite writes and removes while this one runs (a run's
    // output under .capture/) can vanish between the listing and the read:
    // it is no launch site.
    .map((path) => {
      try {
        return [relative(REPO, path).replaceAll("\\", "/"), readFileSync(path, "utf8")];
      } catch (error) {
        if (error.code === "ENOENT") return [path, ""];
        throw error;
      }
    })
    .filter(([, source]) => /\bcheckHarnessLaunch\(/.test(source) || /\blaunchHarness\(/.test(source));

  it("finds the launch sites", () => {
    expect(files.map(([path]) => path).sort()).toEqual(
      expect.arrayContaining([
        ".capture/opencode-v2/drive.mjs",
        ".capture/shell-dialects/drive.mjs",
        "scripts/drive-capture-session.mjs",
      ]),
    );
  });

  it("starts each checked path only through launchHarness", () => {
    const direct = files.flatMap(([path, source]) => directStarts(source).map((start) => `${path}: ${start}`));
    expect(direct).toEqual([]);
    for (const [path, source] of files.filter(([, source]) => /\bcheckHarnessLaunch\(/.test(source))) {
      expect(source, `${path} never calls launchHarness`).toMatch(/\blaunchHarness\(|harness:\s*true/);
    }
  });

  it("would catch a direct start", () => {
    expect(directStarts('const file = checkHarnessLaunch("x", "x");\nrunProcess(file, args, options);')).toEqual([
      "runProcess(file",
    ]);
    expect(
      directStarts(
        'const file = checkHarnessLaunch("x", "x");\nconst launch = launchHarness(file, args);\nrunProcess(launch.command, launch.args);',
      ),
    ).toEqual([]);
  });
});
