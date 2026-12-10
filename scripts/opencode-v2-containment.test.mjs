// OpenCode v2's drive (.capture/opencode-v2/drive.mjs) in a reused case root:
// a file it writes, in place or by append, that is a link out of the root or
// a hard link to a file outside it is refused before anything is written or
// started, and the records an earlier run appended do not carry into a new one.
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

import { claimable, MANIFEST, OUTPUT_PHASES, outputFiles } from "../.capture/opencode-v2/run-files.mjs";
import { runProcess } from "../packages/cli/test/harness-playback.js";
import { registerStandIns, writeStandIns } from "./harness-stand-ins.mjs";
import { standInTemp } from "./stand-in-run.mjs";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const drive = join(REPO, ".capture/opencode-v2/drive.mjs");
// Inside the live run's folder, where the stand-in written here is registered.
const root = standInTemp("v2-containment-");
afterAll(() => rmSync(root, { recursive: true, force: true }));

// A stand-in OpenCode that records each start and fails. It is one module
// with two ways in: run as a script (a POSIX launcher runs `node recorder.mjs`),
// or preloaded into the Windows stand-in below. Preloaded, it also loads into
// every other Node process the drive starts (the drive itself, pnpm, npm), and
// does nothing there: it acts only in the process it stands in for.
const recorder = join(root, "recorder.mjs");
writeFileSync(
  recorder,
  [
    'import { appendFileSync, realpathSync } from "node:fs";',
    'import { basename } from "node:path";',
    'import { fileURLToPath } from "node:url";',
    "const real = (file) => { try { return realpathSync(file); } catch { return undefined; } };",
    "const asScript = process.argv[1] !== undefined && real(process.argv[1]) === real(fileURLToPath(import.meta.url));",
    "const asOpenCode = /^opencode(\\.exe)?$/i.test(basename(process.execPath));",
    "if (asScript || asOpenCode) {",
    '  appendFileSync(process.env.HKN_LAUNCH_RECORD, "started\\n");',
    "  process.exit(1);",
    "}",
    "",
  ].join("\n"),
);
// A caller acting during a run: preloaded into the drive's process, its exit
// listener comes before the run's, so it creates oauth.json (an output name
// observe mode never writes) after the run's work and before the run records.
const callerDuringRun = join(root, "caller-during-run.mjs");
writeFileSync(
  callerDuringRun,
  'import { writeFileSync } from "node:fs";\nimport { join } from "node:path";\n' +
    'process.on("exit", () => writeFileSync(join(process.env.HKN_CAPTURE_ROOT, "oauth.json"), "the caller\'s\\n"));\n',
);
// The stand-in the drive starts, directly, as it starts OpenCode. On POSIX a
// launcher script. On Windows a .cmd cannot be spawned without a shell (Node
// refuses it, EINVAL), so the stand-in is native: a copy of this Node,
// registered as opencode.exe, told to run the recorder by a NODE_OPTIONS
// preload in the drive's environment (runDrive), which the drive passes on.
let opencode;
let preloadRecorder = {};
if (process.platform === "win32") {
  const folder = join(root, "native-stand-ins");
  mkdirSync(folder);
  opencode = join(folder, "opencode.exe");
  copyFileSync(process.execPath, opencode);
  registerStandIns(opencode);
  const inherited = process.env.NODE_OPTIONS;
  const preload = `--import=${pathToFileURL(recorder).href}`;
  preloadRecorder = { NODE_OPTIONS: inherited ? `${inherited} ${preload}` : preload };
} else {
  opencode = join(writeStandIns(join(root, "stand-ins"), recorder, { names: ["opencode"] }), "opencode");
}

/**
 * A caller acting during a run, preloaded into the drive's process: it polls
 * the case root, and the first time `when` (relative to the root) exists it
 * runs `act` (a function body given fs, path and the root) once.
 */
function callerWhen(name, when, act) {
  const file = join(root, `caller-${name}.mjs`);
  writeFileSync(
    file,
    [
      'import * as fs from "node:fs";',
      'import * as path from "node:path";',
      "const root = process.env.HKN_CAPTURE_ROOT;",
      "let done = false;",
      "const timer = setInterval(() => {",
      `  if (done || !fs.existsSync(path.join(root, ${JSON.stringify(when)}))) return;`,
      "  done = true;",
      `  ((fs, path, root) => { ${act} })(fs, path, root);`,
      "}, 1);",
      "timer.unref();",
      "",
    ].join("\n"),
  );
  return file;
}
/** A caller's replacement of `target`: a new file of the same name, with the caller's bytes. */
const replaceWith = (target) =>
  `fs.rmSync(path.join(root, ${JSON.stringify(target)})); fs.writeFileSync(path.join(root, ${JSON.stringify(target)}), "the caller's\\n");`;

/** Runs the v2 drive in `caseRoot` against the stand-in. */
async function runDrive(name, caseRoot, effect = "observe", { preload } = {}) {
  const record = join(root, `${name}.record`);
  const imports = preload ? ["--import", pathToFileURL(preload).href] : [];
  const result = await runProcess(process.execPath, ["--experimental-strip-types", ...imports, drive, effect], {
    cwd: REPO,
    timeoutMs: 180_000,
    env: {
      ...process.env,
      HKN_CAPTURE_ROOT: caseRoot,
      HKN_PLAYBACK_ARTIFACT_DIR: join(root, "artifacts"),
      HKN_OPENCODE_BINARY: opencode,
      HKN_LAUNCH_RECORD: record,
      ...preloadRecorder,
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

  // The positive control for every "OpenCode was started" check below: from a
  // clean root the drive reaches the stand-in, on every platform, so a refusal
  // that reports no start is evidence, not a stand-in that could never start.
  it("starts the stand-in from a clean root", async () => {
    const result = await runDrive("clean", join(root, "case-clean"));
    expect(result.started, result.output).toBe(true);
  }, 200_000);

  // This reads the sources for names written as string literals. It cannot
  // see a computed name (a template literal, a variable): those are the pack
  // folder, packed-<uuid>, claimed through ownFolder() at run time, and are covered
  // by behaviour below (package mode in a root holding another archive).
  it("lists every file the drive and its modes write in the root by literal name", () => {
    const folder = join(REPO, ".capture/opencode-v2");
    const sources = [
      "drive.mjs",
      "lifecycle.mjs",
      "nested.mjs",
      "notification-drive.mjs",
      "oauth-audit.mjs",
      "session-model.mjs",
    ].map((name) => [name, readFileSync(join(folder, name), "utf8")]);
    const listed = new Set(outputFiles().map((file) => file.replaceAll("\\", "/")));
    const written = new Set();
    const claimed = new Set();
    const phases = new Set();
    for (const [name, source] of sources) {
      // A file written into the root by name, in place or by append, or as a snapshot.
      for (const match of source.matchAll(/(?:writeFile|appendFile|copyFile)(?:Sync)?\([^)]*?join\(root, "([^"]+)"\)/g))
        written.add(match[1]);
      for (const match of source.matchAll(/diagnostics\.snapshot\("([^"]+)"/g)) written.add(match[1]);
      // An output the run creates as it first writes it, and checks before every later write (run-files.mjs).
      for (const match of source.matchAll(/\b(?:writeOutput|appendOutput)\(root, "([^"]+)"/g)) written.add(match[1]);
      // The permission probe's appends, in the project.
      for (const match of source.matchAll(/appendFileSync\('([^']+)'/g)) written.add(`project/${match[1]}`);
      // What the run claims as it creates it.
      for (const match of source.matchAll(/\bownFolder\("([^"]+)"\)/g)) claimed.add(match[1]);
      for (const match of source.matchAll(/\bwriteOwned\(root, "([^"]+)"/g)) claimed.add(match[1]);
      // Each phase whose output is logged.
      for (const match of source.matchAll(/runCaptureProcess\(\s*"([^"]+)"/g)) phases.add(match[1]);
      for (const match of source.matchAll(/diagnostics\.output\("([^"]+)"/g)) phases.add(match[1]);
      // Each harness-side sink named in the drive's environment.
      if (name === "drive.mjs")
        for (const match of source.matchAll(/^\s+HKN_\w+: join\(root, "([^"]+)"\),/gm)) written.add(match[1]);
    }
    expect([...written].filter((file) => !listed.has(file) && !file.startsWith(".opencode")).sort()).toEqual([]);
    expect([...claimed].filter((entry) => !claimable(entry)).sort()).toEqual([]);
    expect([...phases].sort()).toEqual([...OUTPUT_PHASES].sort());
    // Configuration a caller may place is never an output the run resets.
    expect(listed.has(".npmrc")).toBe(false);
  });

  it("leaves what a caller placed in a reused root, its configuration included", async () => {
    const caseRoot = join(root, "case-placed");
    mkdirSync(join(caseRoot, "captured"), { recursive: true });
    const placed = {
      ".npmrc": "registry=https://registry.example.invalid/\n",
      "aaa-caller.tgz": "a caller's archive\n",
      [join("captured", "notes.txt")]: "caller's notes\n",
      "notes.stdout.log": "caller's log\n",
      "settings.json": '{"caller":true}\n',
    };
    for (const [file, bytes] of Object.entries(placed)) writeFileSync(join(caseRoot, file), bytes);
    await runDrive("placed", caseRoot);
    for (const [file, bytes] of Object.entries(placed)) {
      expect.soft(existsSync(join(caseRoot, file)), `${file} was removed`).toBe(true);
      if (existsSync(join(caseRoot, file))) expect.soft(readFileSync(join(caseRoot, file), "utf8"), file).toBe(bytes);
    }
  }, 200_000);

  it("removes an earlier run's records, as its manifest names them, and reads none of them", async () => {
    const caseRoot = join(root, "case-rerun");
    await runDrive("rerun-first", caseRoot);
    const manifest = JSON.parse(readFileSync(join(caseRoot, MANIFEST), "utf8"));
    expect(manifest.files.map((file) => file.path)).toContain("phases.jsonl");
    expect(manifest.root).toBe(realpathSync.native(caseRoot));
    // An earlier record the next run must not read: the tee's.
    mkdirSync(join(caseRoot, "captured"), { recursive: true });
    await runDrive("rerun-second", caseRoot);
    const phases = readFileSync(join(caseRoot, "phases.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    // One run's phases only: the second's.
    expect(phases.filter((entry) => entry.phase === "prepare-project" && entry.status === "started")).toHaveLength(1);
  }, 400_000);

  it("refuses a file at one of its output names that no run of this drive created, and keeps it", async () => {
    const caseRoot = join(root, "case-unowned");
    mkdirSync(caseRoot, { recursive: true });
    writeFileSync(join(caseRoot, "trace.jsonl"), '{"not":"ours"}\n');
    const result = await runDrive("unowned", caseRoot);
    expect(result.code).not.toBe(0);
    expect(result.output).toMatch(/trace\.jsonl.*no earlier run of this drive/);
    expect(readFileSync(join(caseRoot, "trace.jsonl"), "utf8")).toBe('{"not":"ours"}\n');
    expect(result.started, "OpenCode was started").toBe(false);
  }, 200_000);

  it("packs into a folder of its own and installs that archive, not another in the root", async () => {
    const caseRoot = join(root, "case-package");
    mkdirSync(caseRoot, { recursive: true });
    // Sorts before anything pnpm pack names, so the first *.tgz in the root.
    writeFileSync(join(caseRoot, "aaa-stale.tgz"), "not a package\n");
    await runDrive("package", caseRoot, "package");
    const install = readFileSync(join(caseRoot, "phases.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .find((entry) => entry.phase === "npm-install");
    expect(install, "the package was never installed").toBeDefined();
    const archive = install.args.at(-1);
    expect(archive).not.toMatch(/aaa-stale/);
    expect(archive).toMatch(/packed-[0-9a-f-]{36}[\\/][^\\/]+\.tgz$/);
    expect(readFileSync(join(caseRoot, "aaa-stale.tgz"), "utf8")).toBe("not a package\n");
    // The positive control for the claimed folders: a genuine run establishes
    // each (what its writer reported is what it holds), leaves none, and
    // records their files.
    const manifest = JSON.parse(readFileSync(join(caseRoot, MANIFEST), "utf8"));
    expect(manifest.left).toEqual([]);
    const recorded = manifest.files.map((file) => file.path);
    for (const expected of [
      /^package-source\/package\.json$/,
      /^packed-[0-9a-f-]{36}\/[^/]+\.tgz$/,
      /^relocated\/package-lock\.json$/,
      /^relocated\/node_modules\/@hooknostic-probe\/v2\/package\.json$/,
    ]) {
      expect(
        recorded.some((file) => expected.test(file)),
        String(expected),
      ).toBe(true);
    }
  }, 400_000);

  // A manifest is evidence only of what it recorded, in the root it names, as
  // the files were then. Anything else is ambiguous: the run refuses, and
  // leaves every byte in place.
  const refusedLeavingAll = (result) => {
    expect(result.code, result.output).not.toBe(0);
    expect(result.output).toMatch(/Refusing to reuse the case root .*Nothing was deleted: use a fresh case root/);
    expect(result.started, "OpenCode was started").toBe(false);
  };

  const NPMRC = "registry=https://registry.example.invalid/\n";

  it("refuses a manifest copied in that names a caller's .npmrc, and keeps the file", async () => {
    for (const [label, manifest] of [
      ["list", JSON.stringify([".npmrc"])],
      [
        // Well formed, and every file it records matches by size and digest:
        // its only fault is that it describes another root.
        "other-root",
        JSON.stringify({
          version: 2,
          runId: "copied",
          root: join(root, "somewhere-else"),
          files: [
            {
              path: ".npmrc",
              // ASCII: one byte a character.
              size: NPMRC.length,
              sha256: createHash("sha256").update(NPMRC).digest("hex"),
            },
          ],
          folders: [],
          left: [],
        }),
      ],
    ]) {
      const caseRoot = join(root, `case-copied-${label}`);
      mkdirSync(caseRoot, { recursive: true });
      writeFileSync(join(caseRoot, ".npmrc"), NPMRC);
      writeFileSync(join(caseRoot, MANIFEST), manifest);
      const result = await runDrive(`copied-${label}`, caseRoot);
      refusedLeavingAll(result);
      // Each manifest's one fault: not this drive's format, or another root.
      expect(result.output, label).toMatch(
        label === "other-root" ? /describes another root/ : /is not a manifest this drive writes/,
      );
      expect(readFileSync(join(caseRoot, ".npmrc"), "utf8"), label).toBe(NPMRC);
    }
  }, 400_000);

  it("refuses a recorded file that has changed since, and keeps it", async () => {
    const caseRoot = join(root, "case-changed");
    await runDrive("changed-first", caseRoot);
    const phases = join(caseRoot, "phases.jsonl");
    writeFileSync(phases, `${readFileSync(phases, "utf8")}a caller's line\n`);
    const before = readFileSync(phases, "utf8");
    const result = await runDrive("changed-second", caseRoot);
    refusedLeavingAll(result);
    expect(result.output).toMatch(/phases\.jsonl has changed/);
    expect(readFileSync(phases, "utf8")).toBe(before);
  }, 400_000);

  it("refuses a truncated manifest and one that is not JSON, deleting nothing", async () => {
    for (const [label, manifest] of [
      ["truncated", '{"version":1,"runId":"x","root":'],
      ["not-json", "not a manifest\n"],
    ]) {
      const caseRoot = join(root, `case-${label}`);
      mkdirSync(join(caseRoot, "relocated"), { recursive: true });
      writeFileSync(join(caseRoot, "relocated", "kept.txt"), "kept\n");
      writeFileSync(join(caseRoot, MANIFEST), manifest);
      const result = await runDrive(label, caseRoot);
      refusedLeavingAll(result);
      expect(result.output, label).toMatch(/run-manifest\.json is not readable JSON/);
      expect(readFileSync(join(caseRoot, MANIFEST), "utf8"), label).toBe(manifest);
      expect(readFileSync(join(caseRoot, "relocated", "kept.txt"), "utf8"), label).toBe("kept\n");
    }
  }, 400_000);

  it("keeps a note a caller added under relocated/ after a run, and refuses the package run that needs it empty", async () => {
    const caseRoot = join(root, "case-relocated-note");
    await runDrive("relocated-first", caseRoot, "package");
    expect(existsSync(join(caseRoot, "relocated"))).toBe(true);
    writeFileSync(join(caseRoot, "relocated", "caller-note.txt"), "the caller's\n");
    const result = await runDrive("relocated-second", caseRoot, "package");
    // The recorded files go, the folder stays for the note, and package mode,
    // which installs into relocated/ and needs it new, refuses.
    expect(readFileSync(join(caseRoot, "relocated", "caller-note.txt"), "utf8")).toBe("the caller's\n");
    expect(result.code).not.toBe(0);
    expect(result.output).toMatch(/Refusing to create relocated/);
  }, 400_000);

  it("does not record a file a caller created at an output name during the run, which the next run keeps and refuses", async () => {
    const caseRoot = join(root, "case-caller-during");
    const note = join(caseRoot, "oauth.json");
    await runDrive("caller-during-first", caseRoot, "observe", { preload: callerDuringRun });
    expect(readFileSync(note, "utf8"), "the caller's file, made during the run").toBe("the caller's\n");
    const manifest = JSON.parse(readFileSync(join(caseRoot, MANIFEST), "utf8"));
    expect(manifest.files.map((file) => file.path)).not.toContain("oauth.json");
    expect(manifest.files.map((file) => file.path)).toContain("phases.jsonl");
    const result = await runDrive("caller-during-second", caseRoot);
    refusedLeavingAll(result);
    expect(result.output).toMatch(/oauth\.json is there, and no earlier run of this drive recorded creating it/);
    expect(readFileSync(note, "utf8")).toBe("the caller's\n");
  }, 400_000);

  it("refuses a manifest that records one file twice, deleting nothing", async () => {
    const spellings = [
      ["same path", "phases.jsonl"],
      ["another spelling", "./phases.jsonl"],
    ];
    if (process.platform === "win32") spellings.push(["another case", "PHASES.jsonl"]);
    for (const [label, spelling] of spellings) {
      const caseRoot = join(root, `case-duplicate-${label.replace(" ", "-")}`);
      await runDrive(`duplicate-${label.replace(" ", "-")}-first`, caseRoot);
      const manifest = JSON.parse(readFileSync(join(caseRoot, MANIFEST), "utf8"));
      const recorded = manifest.files.find((file) => file.path === "phases.jsonl");
      manifest.files.push({ ...recorded, path: spelling });
      writeFileSync(join(caseRoot, MANIFEST), JSON.stringify(manifest));
      const before = readdirSync(caseRoot, { recursive: true }).sort();
      const result = await runDrive(`duplicate-${label.replace(" ", "-")}-second`, caseRoot);
      refusedLeavingAll(result);
      expect(result.output, label).toMatch(/records phases\.jsonl more than once/i);
      expect(readdirSync(caseRoot, { recursive: true }).sort(), label).toEqual(before);
    }
  }, 600_000);

  // What these cannot show: each caller acts inside the drive's own process,
  // between two of its steps, where a real caller is another process acting at
  // any instant; and they show the checks the run makes, not that no window is
  // left between a check and the write after it (the identity check is made on
  // the open file, which closes that window for the drive's own writes only).
  it("keeps a note a caller added under relocated/ during installation, and the next run refuses", async () => {
    const caseRoot = join(root, "case-install-note");
    // While npm installs: node_modules exists, so npm has started writing.
    const caller = callerWhen(
      "install-note",
      join("relocated", "node_modules"),
      'fs.writeFileSync(path.join(root, "relocated", "caller-note.txt"), "the caller\'s\\n");',
    );
    await runDrive("install-note-first", caseRoot, "package", { preload: caller });
    const note = join(caseRoot, "relocated", "caller-note.txt");
    expect(readFileSync(note, "utf8"), "the caller's note, written during installation").toBe("the caller's\n");
    const manifest = JSON.parse(readFileSync(join(caseRoot, MANIFEST), "utf8"));
    expect(manifest.files.map((file) => file.path).filter((file) => file.startsWith("relocated/"))).toEqual([]);
    const result = await runDrive("install-note-second", caseRoot, "package");
    refusedLeavingAll(result);
    expect(result.output).toMatch(/relocated was left by the run that created it/);
    expect(readFileSync(note, "utf8")).toBe("the caller's\n");
  }, 600_000);

  it("keeps a caller's replacement of the run's .npmrc, and the next run refuses", async () => {
    const caseRoot = join(root, "case-npmrc-replaced");
    const caller = callerWhen("npmrc", ".npmrc", replaceWith(".npmrc"));
    await runDrive("npmrc-first", caseRoot, "package-registry", { preload: caller });
    const npmrc = join(caseRoot, ".npmrc");
    expect(readFileSync(npmrc, "utf8"), "the caller's replacement").toBe("the caller's\n");
    const result = await runDrive("npmrc-second", caseRoot);
    refusedLeavingAll(result);
    expect(result.output).toMatch(/\.npmrc was left by the run that created it/);
    expect(readFileSync(npmrc, "utf8")).toBe("the caller's\n");
  }, 600_000);

  it("stops rather than overwrite a caller's replacement of model.json between two snapshots", async () => {
    const caseRoot = join(root, "case-model-replaced");
    // After the first snapshot; the drive writes another before it ends.
    const caller = callerWhen("model", "model.json", replaceWith("model.json"));
    const result = await runDrive("model-replaced", caseRoot, "observe", { preload: caller });
    expect(result.code, result.output).not.toBe(0);
    expect(result.output).toMatch(/Refusing to write model\.json .*no longer the file this run created/);
    expect(readFileSync(join(caseRoot, "model.json"), "utf8")).toBe("the caller's\n");
  }, 400_000);
});
