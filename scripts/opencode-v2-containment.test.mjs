// OpenCode v2's drive (.capture/opencode-v2/drive.mjs) in a reused case root:
// a file it writes, in place or by append, that is a link out of the root or
// a hard link to a file outside it is refused before anything is written or
// started, and the records an earlier run appended do not carry into a new one.
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

import { runProcess } from "../packages/cli/test/harness-playback.js";
import { writeStandIns } from "./harness-stand-ins.mjs";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const drive = join(REPO, ".capture/opencode-v2/drive.mjs");
const root = mkdtempSync(join(tmpdir(), "hooknostic-v2-containment-"));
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

  it("does not carry a reused root's records into a new run", async () => {
    const caseRoot = join(root, "case-reused");
    mkdirSync(join(caseRoot, "captured"), { recursive: true });
    writeFileSync(join(caseRoot, "captured", "events.jsonl"), '{"hook":"old-run"}\n');
    writeFileSync(join(caseRoot, "phases.jsonl"), '{"phase":"old-run"}\n');
    writeFileSync(join(caseRoot, "mcp-calls.jsonl"), '{"old-run":true}\n');
    await runDrive("reused", caseRoot);
    for (const file of [join("captured", "events.jsonl"), "phases.jsonl", "mcp-calls.jsonl"]) {
      const path = join(caseRoot, file);
      const text = existsSync(path) ? readFileSync(path, "utf8") : "";
      expect(text, file).not.toContain("old-run");
    }
  }, 200_000);
});
