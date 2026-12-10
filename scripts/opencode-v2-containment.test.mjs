// OpenCode v2's drive (.capture/opencode-v2/drive.mjs) in a reused case root:
// a file it writes, in place or by append, that is a link out of the root or
// a hard link to a file outside it is refused before anything is written or
// started, and the records an earlier run appended do not carry into a new one.
import { existsSync, linkSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

import { OUTPUT_PHASES, runFiles } from "../.capture/opencode-v2/run-files.mjs";
import { runProcess } from "../packages/cli/test/harness-playback.js";
import { writeStandIns } from "./harness-stand-ins.mjs";
import { standInTemp } from "./stand-in-run.mjs";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const drive = join(REPO, ".capture/opencode-v2/drive.mjs");
// Inside the live run's folder, where the stand-in written here is registered.
const root = standInTemp("v2-containment-");
afterAll(() => rmSync(root, { recursive: true, force: true }));

// A stand-in OpenCode that records each start and fails.
const recorder = join(root, "recorder.mjs");
writeFileSync(
  recorder,
  'import { appendFileSync } from "node:fs";\nappendFileSync(process.env.HKN_LAUNCH_RECORD, "started\\n");\nprocess.exit(1);\n',
);
const stand = writeStandIns(join(root, "stand-ins"), recorder, { names: ["opencode"] });
const opencode = join(stand, process.platform === "win32" ? "opencode.cmd" : "opencode");

/** Runs the v2 drive in `caseRoot` against the stand-in. */
async function runDrive(name, caseRoot) {
  const record = join(root, `${name}.record`);
  const result = await runProcess(process.execPath, ["--experimental-strip-types", drive, "observe"], {
    cwd: REPO,
    timeoutMs: 180_000,
    env: {
      ...process.env,
      HKN_CAPTURE_ROOT: caseRoot,
      HKN_PLAYBACK_ARTIFACT_DIR: join(root, "artifacts"),
      HKN_OPENCODE_BINARY: opencode,
      HKN_LAUNCH_RECORD: record,
    },
  });
  return { ...result, output: result.stdout + result.stderr, started: existsSync(record) };
}

// The files the drive writes in a case root: the tee it copies, the config it
// writes, and the diagnostics it appends to.
const DESTINATIONS = [
  ["capture.js", ["project", ".opencode", "plugins", "capture.js"]],
  ["opencode.json", ["project", "opencode.json"]],
  ["the diagnostics", ["phases.jsonl"]],
];

describe("OpenCode v2's drive in a reused case root", () => {
  it.for(
    DESTINATIONS.flatMap(([label, at]) => [
      [label, at, "symbolic link"],
      [label, at, "hard link"],
    ]),
  )(
    "refuses %s as a %s to a file outside the root, before writing or starting anything",
    async ([label, at, kind], ctx) => {
      const name = `${label.replace(/\W+/g, "-")}-${kind.replace(" ", "-")}`;
      const caseRoot = join(root, `case-${name}`);
      const outside = join(root, `outside-${name}.txt`);
      writeFileSync(outside, "outside\n");
      const destination = join(caseRoot, ...at);
      mkdirSync(dirname(destination), { recursive: true });
      try {
        if (kind === "symbolic link") symlinkSync(outside, destination, "file");
        else linkSync(outside, destination);
      } catch (error) {
        ctx.skip(`this host cannot create a ${kind} (${error.code})`);
      }
      const result = await runDrive(name, caseRoot);
      expect(result.code, result.output).not.toBe(0);
      expect(result.output).toMatch(kind === "symbolic link" ? /outside the case root/ : /hard links/);
      expect(readFileSync(outside, "utf8"), "the outside file changed").toBe("outside\n");
      expect(result.started, "OpenCode was started").toBe(false);
    },
    200_000,
  );

  it("resets every file the drive and its modes write in the root, as run-files.mjs lists them", () => {
    const folder = join(REPO, ".capture/opencode-v2");
    const sources = [
      "drive.mjs",
      "lifecycle.mjs",
      "nested.mjs",
      "notification-drive.mjs",
      "oauth-audit.mjs",
      "session-model.mjs",
    ].map((name) => [name, readFileSync(join(folder, name), "utf8")]);
    const listed = new Set(runFiles().map((file) => file.replaceAll("\\", "/")));
    const written = new Set();
    const phases = new Set();
    for (const [name, source] of sources) {
      // A file written into the root by name, in place or by append, or as a snapshot.
      for (const match of source.matchAll(/(?:writeFile|appendFile|copyFile)(?:Sync)?\([^)]*?join\(root, "([^"]+)"\)/g))
        written.add(match[1]);
      for (const match of source.matchAll(/diagnostics\.snapshot\("([^"]+)"/g)) written.add(match[1]);
      // The permission probe's appends, in the project.
      for (const match of source.matchAll(/appendFileSync\('([^']+)'/g)) written.add(`project/${match[1]}`);
      // Each phase whose output is logged.
      for (const match of source.matchAll(/runCaptureProcess\(\s*"([^"]+)"/g)) phases.add(match[1]);
      for (const match of source.matchAll(/diagnostics\.output\("([^"]+)"/g)) phases.add(match[1]);
      // Each harness-side sink named in the drive's environment.
      if (name === "drive.mjs")
        for (const match of source.matchAll(/^\s+HKN_\w+: join\(root, "([^"]+)"\),/gm)) written.add(match[1]);
    }
    expect([...written].filter((file) => !listed.has(file) && !file.startsWith(".opencode")).sort()).toEqual([]);
    expect([...phases].sort()).toEqual([...OUTPUT_PHASES].sort());
  });

  it("does not carry a reused root's records into a new run, and leaves what a caller placed there", async () => {
    const caseRoot = join(root, "case-reused");
    mkdirSync(join(caseRoot, "captured"), { recursive: true });
    // An earlier run's records: the tee's, the harness-side sinks', the diagnostics'.
    const stale = [
      join("captured", "events.jsonl"),
      "trace.jsonl",
      "guard.jsonl",
      "results.jsonl",
      "mcp-calls.jsonl",
      "notifications.jsonl",
      "phases.jsonl",
      "failure.json",
      "native-run.stdout.log",
    ];
    for (const file of stale) writeFileSync(join(caseRoot, file), '{"old-run":true}\n');
    // What a caller placed, which the drive does not own.
    const placed = { [join("captured", "notes.txt")]: "caller's notes\n", "notes.stdout.log": "caller's log\n" };
    for (const [file, bytes] of Object.entries(placed)) writeFileSync(join(caseRoot, file), bytes);
    await runDrive("reused", caseRoot);
    for (const file of stale) {
      const path = join(caseRoot, file);
      const text = existsSync(path) ? readFileSync(path, "utf8") : "";
      expect.soft(text, file).not.toContain("old-run");
    }
    for (const [file, bytes] of Object.entries(placed)) {
      expect.soft(existsSync(join(caseRoot, file)), `${file} was removed`).toBe(true);
      if (existsSync(join(caseRoot, file))) expect.soft(readFileSync(join(caseRoot, file), "utf8"), file).toBe(bytes);
    }
  }, 200_000);
});
