// OpenCode v2's drive (.capture/opencode-v2/drive.mjs) and its case root. A
// case root is single-use: a root already holding any name the run would
// create is refused before anything is written or started, and nothing in it
// is deleted or changed. A caller's own files at other names are left alone.
// While a run goes, a file it writes that is a link out of the root, or a hard
// link to a file outside it, is refused; and a file another puts at the name
// of one the run created is never overwritten.
import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

import { CAPTURE_DIR, OUTPUT_PHASES, outputFiles, RUN_FOLDERS, SINKS } from "../.capture/opencode-v2/run-files.mjs";
import { runProcess } from "../packages/cli/test/harness-playback.js";
import { writeStandIns } from "./harness-stand-ins.mjs";
import { registerStandIn, standInTemp } from "./stand-in-run.mjs";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const drive = join(REPO, ".capture/opencode-v2/drive.mjs");
// Inside the live run's folder, where the stand-in written here is registered.
const root = standInTemp("v2-containment-");
afterAll(() => rmSync(root, { recursive: true, force: true }));

// A stand-in OpenCode that records each start, with the NODE_OPTIONS it was
// given (none: runDrive strips it). Node runs it as a script: a POSIX launcher
// runs `node recorder.mjs`, and the Windows stand-in below is Node itself,
// registered with recorder.mjs as its argument prefix.
//
// After a package install, it does what the package's MCP server does when
// OpenCode starts it: writes package/src/startup.json in the installed
// package, and exits 0. Otherwise it fails.
const recorder = join(root, "recorder.mjs");
writeFileSync(
  recorder,
  [
    'import { appendFileSync, existsSync, realpathSync, writeFileSync } from "node:fs";',
    'import { dirname, join } from "node:path";',
    'import { fileURLToPath } from "node:url";',
    "const real = (file) => { try { return realpathSync(file); } catch { return undefined; } };",
    "if (process.argv[1] !== undefined && real(process.argv[1]) === real(fileURLToPath(import.meta.url))) {",
    '  const options = Object.entries(process.env).filter(([name]) => name.toUpperCase() === "NODE_OPTIONS");',
    "  appendFileSync(process.env.HKN_LAUNCH_RECORD, `started; NODE_OPTIONS: ${JSON.stringify(options)}\\n`);",
    "  // OpenCode starts in the project, in the case root.",
    '  const server = join(dirname(process.cwd()), "relocated", "node_modules", "@hooknostic-probe", "v2", "package", "src");',
    "  if (existsSync(server)) {",
    '    writeFileSync(join(server, "startup.json"), JSON.stringify({ cwd: server, marker: "package-marker", root: dirname(server) }));',
    "    process.exit(0);",
    "  }",
    "  process.exit(1);",
    "}",
    "",
  ].join("\n"),
);
// The stand-in the drive starts, directly, as it starts OpenCode. On POSIX a
// launcher script. On Windows a .cmd cannot be spawned without a shell (Node
// refuses it, EINVAL), so the stand-in is native: a copy of this Node,
// registered as opencode.exe with an argument prefix, [recorder.mjs], which
// the launch hands the drive (launchHarness), so Node runs the recorder.
function makeStandIn(name) {
  if (process.platform === "win32") {
    const folder = join(root, name);
    mkdirSync(folder);
    const file = join(folder, "opencode.exe");
    copyFileSync(process.execPath, file);
    registerStandIn(file, process.env, { prefix: [recorder] });
    return file;
  }
  return join(writeStandIns(join(root, name), recorder, { names: ["opencode"] }), "opencode");
}
const opencode = makeStandIn("stand-ins");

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

/**
 * A caller who creates folder `name` in the case root, with a note in it, at
 * the last moment: when the run itself creates it, after its absent-outputs
 * check. Preloaded into the drive's process, it wraps fs.mkdirSync before the
 * drive loads, and acts once, just before the run's own call for that folder.
 */
function callerAtCreation(name) {
  const file = join(root, `caller-creates-${name}.mjs`);
  writeFileSync(
    file,
    [
      'import fs from "node:fs";',
      'import { syncBuiltinESMExports } from "node:module";',
      'import path from "node:path";',
      `const target = path.resolve(process.env.HKN_CAPTURE_ROOT, ${JSON.stringify(name)});`,
      "const make = fs.mkdirSync;",
      "let acted = false;",
      "fs.mkdirSync = function (folder, ...rest) {",
      "  if (!acted && path.resolve(String(folder)) === target) {",
      "    acted = true;",
      "    make(target);",
      '    fs.writeFileSync(path.join(target, "caller.txt"), "the caller\'s\\n");',
      "  }",
      "  return make.call(this, folder, ...rest);",
      "};",
      "syncBuiltinESMExports();",
      "",
    ].join("\n"),
  );
  return file;
}

/** Runs the v2 drive in `caseRoot` against the stand-in. */
async function runDrive(
  name,
  caseRoot,
  effect = "observe",
  { preload, artifacts = join(root, "artifacts"), binary = opencode, extra = {} } = {},
) {
  const record = join(root, `${name}.record`);
  const imports = preload ? ["--import", pathToFileURL(preload).href] : [];
  const result = await runProcess(process.execPath, ["--experimental-strip-types", ...imports, drive, effect], {
    cwd: REPO,
    timeoutMs: 180_000,
    env: {
      // No NODE_OPTIONS, in any spelling: nothing reaches the stand-in through it.
      ...Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toUpperCase() !== "NODE_OPTIONS")),
      HKN_CAPTURE_ROOT: caseRoot,
      HKN_PLAYBACK_ARTIFACT_DIR: artifacts,
      HKN_OPENCODE_BINARY: binary,
      HKN_LAUNCH_RECORD: record,
      ...extra,
    },
  });
  return { ...result, output: result.stdout + result.stderr, started: existsSync(record) };
}

/**
 * The environment variables `source` writes a file through, by name: given
 * straight to a write (process.env.X or process.env["X"]), or first held in a
 * constant that a write is then given.
 */
function environmentWrites(source) {
  const variable = String.raw`process\.env(?:\.(\w+)|\[\s*["'](\w+)["']\s*\])`;
  const write = String.raw`(?:appendFile|writeFile)(?:Sync)?\(\s*`;
  const found = new Set();
  for (const match of source.matchAll(new RegExp(write + variable, "g"))) found.add(match[1] ?? match[2]);
  for (const match of source.matchAll(new RegExp(String.raw`const (\w+) = ` + variable, "g"))) {
    if (new RegExp(write + match[1] + String.raw`\b`).test(source)) found.add(match[2] ?? match[3]);
  }
  return found;
}

/** Every file and folder under `folder`, with each file's bytes and each entry's modification time. */
function snapshot(folder) {
  return Object.fromEntries(
    readdirSync(folder, { recursive: true }).map((entry) => {
      const full = join(folder, String(entry));
      const stat = statSync(full);
      return [
        relative(folder, full),
        { bytes: stat.isFile() ? readFileSync(full, "base64") : "<folder>", modified: stat.mtimeMs },
      ];
    }),
  );
}

// The files the drive writes in a case root: the tee it copies, the config it
// writes, and the diagnostics it appends to.
const DESTINATIONS = [
  ["capture.js", ["project", ".opencode", "plugins", "capture.js"]],
  ["opencode.json", ["project", "opencode.json"]],
  ["the diagnostics", ["phases.jsonl"]],
];

// One name of each class the run creates, as a file or a folder (with a note
// in it), and the mode whose run would create it.
const OCCUPIED = [
  ["a sink", "trace.jsonl", "file", "observe"],
  ["the events file", join("captured", "events.jsonl"), "file", "observe"],
  ["a diagnostics file", "phases.jsonl", "file", "observe"],
  ["a phase's output log", "npm-install.stdout.log", "file", "observe"],
  ["a mode's file", "oauth.json", "file", "observe"],
  ["the project folder", "project", "folder", "observe"],
  ["an XDG folder", "data", "folder", "observe"],
  ["the install folder", "relocated", "folder", "package"],
  ["the package source", "package-source", "folder", "package"],
  ["a pack folder", "packed-from-an-earlier-run", "folder", "package"],
  ["the .npmrc registry mode writes", ".npmrc", "file", "package-registry"],
];

describe("OpenCode v2's drive and its case root", () => {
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
  it("starts the stand-in from a clean root, with no NODE_OPTIONS", async () => {
    const result = await runDrive("clean", join(root, "case-clean"));
    expect(result.started, result.output).toBe(true);
    expect(readFileSync(join(root, "clean.record"), "utf8")).toBe("started; NODE_OPTIONS: []\n");
  }, 200_000);

  it.for(OCCUPIED)(
    "refuses a root that already holds %s, and changes nothing in it",
    async ([label, name, kind, effect]) => {
      const caseRoot = join(root, `case-occupied-${label.replace(/\W+/g, "-")}`);
      const at = join(caseRoot, name);
      mkdirSync(kind === "folder" ? at : dirname(at), { recursive: true });
      if (kind === "folder") writeFileSync(join(at, "earlier.txt"), "from before\n");
      else writeFileSync(at, "from before\n");
      // And a caller's own file beside it.
      writeFileSync(join(caseRoot, "notes.txt"), "a caller's notes\n");
      const before = snapshot(caseRoot);
      // The artifact folder inside the refused root: not created either.
      const result = await runDrive(`occupied-${label.replace(/\W+/g, "-")}`, caseRoot, effect, {
        artifacts: join(caseRoot, "artifacts"),
      });
      expect(result.code, result.output).not.toBe(0);
      expect(result.output).toMatch(/Refusing to run in the case root .*: it already holds /);
      expect(result.output).toContain(name.replaceAll("\\", "/"));
      expect(result.output).toMatch(
        /A case root is single-use: nothing in it was deleted or changed\. Use a fresh case root\./,
      );
      expect(snapshot(caseRoot)).toEqual(before);
      expect(result.started, "OpenCode was started").toBe(false);
    },
    200_000,
  );

  // Every folder the run creates, claimed as it is created: one that appears
  // after the absent-outputs check is refused, not used, and nothing is
  // written in it.
  it.for([
    ["project", "observe"],
    ["data", "observe"],
    ["config", "observe"],
    ["cache", "observe"],
    ["state", "observe"],
    ["npm-cache", "package-registry"],
  ])(
    "refuses %s when it appears after the absent-outputs check, and writes nothing in it",
    async ([name, effect]) => {
      const caseRoot = join(root, `case-late-${name}`);
      const result = await runDrive(`late-${name}`, caseRoot, effect, { preload: callerAtCreation(name) });
      expect(result.code, result.output).not.toBe(0);
      expect(result.output).toMatch(new RegExp(`Refusing to create ${name} in .*: something is already there`));
      expect(readdirSync(join(caseRoot, name))).toEqual(["caller.txt"]);
      expect(readFileSync(join(caseRoot, name, "caller.txt"), "utf8")).toBe("the caller's\n");
      expect(result.started, "OpenCode was started").toBe(false);
    },
    400_000,
  );

  // This reads the sources for names written as string literals. It cannot
  // see a computed name (a template literal, a variable): those are the pack
  // folder, packed-<uuid>, claimed through ownFolder() at run time, and are covered
  // by behaviour below (a root holding a pack folder; package mode in a root
  // holding another archive).
  it("lists every name the drive and its modes create in the root by literal name", () => {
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
    const underProject = new Set();
    for (const [name, source] of sources) {
      // A file written into the root by name, in place or by append, or as a snapshot.
      for (const match of source.matchAll(/(?:writeFile|appendFile|copyFile)(?:Sync)?\([^)]*?join\(root, "([^"]+)"\)/g))
        written.add(match[1]);
      for (const match of source.matchAll(/diagnostics\.snapshot\("([^"]+)"/g)) written.add(match[1]);
      // An output the run creates as it first writes it, and checks before every later write (run-files.mjs).
      for (const match of source.matchAll(/\b(?:writeOutput|appendOutput)\(root, "([^"]+)"/g)) written.add(match[1]);
      // The permission probe's appends, in the project.
      for (const match of source.matchAll(/appendFileSync\('([^']+)'/g)) written.add(`project/${match[1]}`);
      // A folder in the root the run creates.
      for (const match of source.matchAll(/\bownFolder\("([^"]+)"\)/g)) claimed.add(match[1]);
      for (const match of source.matchAll(/\bjoin\(root, "([^"/.]+)"\)/g)) claimed.add(match[1]);
      // Each phase whose output is logged.
      for (const match of source.matchAll(/runCaptureProcess\(\s*"([^"]+)"/g)) phases.add(match[1]);
      for (const match of source.matchAll(/diagnostics\.output\("([^"]+)"/g)) phases.add(match[1]);
      // Each harness-side sink named in the drive's environment.
      if (name === "drive.mjs")
        for (const match of source.matchAll(/^\s+HKN_\w+: join\(root, "([^"]+)"\),/gm)) written.add(match[1]);
      // What the drive writes under project/: covered, as computed names are,
      // by claiming the project folder whole (RUN_FOLDERS).
      for (const match of source.matchAll(
        /(?:writeFile|appendFile|copyFile)(?:Sync)?\([^;]*?join\(project, "([^"]+)"\)/g,
      ))
        underProject.add(match[1]);
    }
    expect(underProject.size, "the drive writes its project files under project/").toBeGreaterThan(0);
    expect(underProject).toContain(".opencode/plugins/capture.js");
    expect(RUN_FOLDERS).toContain("project");
    // The harness-side writers, which OpenCode, the tee and the MCP servers
    // run, files copied into the root and code generated as text into it
    // alike: each writes through a variable the drive sets, which must be a
    // sink (SINKS), or, the tee, by literal name in its folder (HKN_CAPTURE_DIR).
    const playback = readFileSync(join(REPO, "packages/cli/test/harness-playback.ts"), "utf8");
    const harnessSide = [
      [".capture/opencode-v2/capture.js", "HKN_CAPTURE_DIR"],
      [".capture/opencode-v2/notification-server.js"],
      [".capture/opencode-v2/notification-tui.js"],
      [".capture/opencode-v2/results.ts"],
      [".capture/opencode-v2-mcp/guard.ts"],
      // The MCP server the drive rewrites, as text, to log its calls (HKN_MCP_CALLS).
      [".capture/opencode-v2/drive.mjs"],
      // The generated playback hooks the drive builds into the project
      // (buildPlaybackArtifact), which write the trace.
      [
        "packages/cli/test/harness-playback.ts: playbackPluginSource",
        undefined,
        playback.slice(
          playback.indexOf("function playbackPluginSource("),
          playback.indexOf("export async function buildPlaybackArtifact("),
        ),
      ],
    ];
    const variables = new Set();
    for (const [file, folderVariable, text] of harnessSide) {
      const source = text ?? readFileSync(join(REPO, file), "utf8");
      const found = environmentWrites(source);
      expect(source.length, file).toBeGreaterThan(0);
      if (folderVariable === undefined) expect(found.size, `${file} writes through no variable`).toBeGreaterThan(0);
      for (const variable of found) variables.add(variable);
      if (folderVariable !== undefined) {
        expect(source, file).toContain(`const root = process.env.${folderVariable};`);
        for (const match of source.matchAll(/(?:appendFile|writeFile)(?:Sync)?\(\s*join\(root, "([^"]+)"\)/g))
          written.add(`${CAPTURE_DIR}/${match[1]}`);
      }
    }
    expect([...variables].filter((variable) => !(variable in SINKS)).sort()).toEqual([]);
    for (const variable of variables) written.add(SINKS[variable]);
    expect(written).toContain(`${CAPTURE_DIR}/events.jsonl`);
    // Written relative to the module that writes it, and so in a claimed
    // folder: the drive's MCP server probe records its startup beside itself
    // (in the project, or the package it installs). Covered by behaviour.
    expect(readFileSync(drive, "utf8")).toContain('recordStartup(new URL("./startup.json", import.meta.url)');
    expect([...written].filter((file) => !listed.has(file) && !file.startsWith(".opencode")).sort()).toEqual([]);
    // Each folder the run creates in the root, but the tee's (captured, a caller
    // may keep notes there; its events file is an output) and the files above.
    const folders = [...claimed].filter((entry) => entry !== "captured" && !listed.has(entry));
    expect(folders.filter((entry) => !RUN_FOLDERS.includes(entry)).sort()).toEqual([]);
    expect([...phases].sort()).toEqual([...OUTPUT_PHASES].sort());
    // Configuration a caller may place is not an output of every mode.
    expect(listed.has(".npmrc")).toBe(false);
  });

  it("runs in a root holding only a caller's own files, and leaves them byte for byte", async () => {
    const caseRoot = join(root, "case-placed");
    mkdirSync(join(caseRoot, "captured"), { recursive: true });
    const placed = {
      // Not registry mode: the drive does not write .npmrc, so a caller's stays theirs.
      ".npmrc": "registry=https://registry.example.invalid/\n",
      "aaa-caller.tgz": "a caller's archive\n",
      [join("captured", "notes.txt")]: "caller's notes\n",
      "notes.stdout.log": "caller's log\n",
      "settings.json": '{"caller":true}\n',
    };
    for (const [file, bytes] of Object.entries(placed)) writeFileSync(join(caseRoot, file), bytes);
    const before = Object.fromEntries(
      Object.keys(placed).map((file) => [file, statSync(join(caseRoot, file)).mtimeMs]),
    );
    const result = await runDrive("placed", caseRoot);
    expect(result.started, result.output).toBe(true);
    for (const [file, bytes] of Object.entries(placed)) {
      expect(readFileSync(join(caseRoot, file), "utf8"), file).toBe(bytes);
      expect(statSync(join(caseRoot, file)).mtimeMs, file).toBe(before[file]);
    }
  }, 200_000);

  // The positive control for package mode: a real pack and install, OpenCode
  // (the stand-in) creating package/src/startup.json in the installed package
  // as the package's MCP server does, and the run ending cleanly.
  it("packs into a folder of its own, installs that archive, not another in the root, and completes", async () => {
    const caseRoot = join(root, "case-package");
    mkdirSync(caseRoot, { recursive: true });
    // Sorts before anything pnpm pack names, so the first *.tgz in the root.
    writeFileSync(join(caseRoot, "aaa-stale.tgz"), "not a package\n");
    const result = await runDrive("package", caseRoot, "package");
    expect(result.code, result.output).toBe(0);
    expect(result.started).toBe(true);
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
    const startup = join(
      caseRoot,
      "relocated",
      "node_modules",
      "@hooknostic-probe",
      "v2",
      "package",
      "src",
      "startup.json",
    );
    expect(existsSync(startup), "package/src/startup.json").toBe(true);
    expect(readFileSync(join(caseRoot, "mcp-startup.json"), "utf8")).toBe(readFileSync(startup, "utf8"));
  }, 400_000);

  // What these cannot show: each caller acts inside the drive's own process,
  // between two of its steps, where a real caller is another process acting at
  // any instant; and they show the checks the run makes, not that no window is
  // left between a check and the write after it (the identity check is made on
  // the open file, which closes that window for the drive's own writes only).
  it("keeps a caller's replacement of the run's .npmrc, which a later run in that root is refused over", async () => {
    const caseRoot = join(root, "case-npmrc-replaced");
    const caller = callerWhen("npmrc", ".npmrc", replaceWith(".npmrc"));
    await runDrive("npmrc-first", caseRoot, "package-registry", { preload: caller });
    const npmrc = join(caseRoot, ".npmrc");
    expect(readFileSync(npmrc, "utf8"), "the caller's replacement").toBe("the caller's\n");
    const result = await runDrive("npmrc-second", caseRoot, "package-registry");
    expect(result.code).not.toBe(0);
    expect(result.output).toMatch(/Refusing to run in the case root .*: it already holds .*\.npmrc/);
    expect(readFileSync(npmrc, "utf8")).toBe("the caller's\n");
    expect(result.started, "OpenCode was started").toBe(false);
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

  // OpenCode appends to the sinks by name, through its own handles, and the
  // drive cannot make it check. It verifies them at the end instead.
  it("fails a run whose sink another replaced while it ran, and keeps the replacement", async () => {
    const caseRoot = join(root, "case-sink-replaced");
    const caller = callerWhen("sink", "trace.jsonl", replaceWith("trace.jsonl"));
    // Package mode: without the caller, the positive control above exits 0.
    const result = await runDrive("sink-replaced", caseRoot, "package", { preload: caller });
    expect(result.code, result.output).not.toBe(0);
    expect(result.output).toMatch(
      /Refusing to accept this run's records: trace\.jsonl is no longer the file this run created/,
    );
    expect(readFileSync(join(caseRoot, "trace.jsonl"), "utf8")).toBe("the caller's\n");
  }, 400_000);

  // A claimed folder's identity is recorded when the run creates it and
  // checked at exit (not before each write into it).
  it("fails a run whose claimed folder another replaced while it ran", async () => {
    const caseRoot = join(root, "case-folder-replaced");
    // data/ (XDG_DATA_HOME): claimed just before OpenCode starts, and not its
    // working folder, so a caller can replace it on any platform. Renamed
    // aside, not removed: the original still exists, so the new folder must
    // have another inode. A removed folder's number may be reused at once,
    // which the exit check cannot see (and the README says so).
    const caller = callerWhen(
      "folder",
      "data",
      'fs.renameSync(path.join(root, "data"), path.join(root, "data-aside")); fs.mkdirSync(path.join(root, "data")); fs.writeFileSync(path.join(root, "data", "caller.txt"), "the caller\'s\\n");',
    );
    const result = await runDrive("folder-replaced", caseRoot, "package", { preload: caller });
    expect(result.code, result.output).not.toBe(0);
    expect(result.output).toMatch(
      /Refusing to accept this run's records: data is no longer the folder this run created/,
    );
    expect(readFileSync(join(caseRoot, "data", "caller.txt"), "utf8")).toBe("the caller's\n");
    expect(existsSync(join(caseRoot, "data-aside")), "the run's own folder, renamed aside").toBe(true);
  }, 400_000);

  // The launch check runs when the drive starts; the start comes later. The
  // stand-in's identity is checked again immediately before each spawn, and a
  // file that changed since is refused, never started (with or without its
  // prefix). The seam: a preload that wraps fs.writeSync and, when the drive
  // records the native run as started (after the launch check, before the
  // spawn), replaces the stand-in with another runnable program.
  /**
   * A preload that replaces `binary` with another runnable program when the
   * drive records `phase` as started: after the launch check, and after
   * whatever the drive does before it records a phase (for a captured phase,
   * the case-root walk); before the spawn. The original is renamed aside, not
   * removed, so the replacement must have another file id.
   */
  function callerReplacesAt(binary, phase) {
    const replacement =
      process.platform === "win32"
        ? `fs.copyFileSync(process.execPath, ${JSON.stringify(binary)});`
        : `fs.writeFileSync(${JSON.stringify(binary)}, "#!/bin/sh\\nexit 0\\n", { mode: 0o755 });`;
    const caller = join(root, `caller-replaces-at-${phase}.mjs`);
    writeFileSync(
      caller,
      [
        'import fs from "node:fs";',
        'import { syncBuiltinESMExports } from "node:module";',
        "const write = fs.writeSync;",
        "let acted = false;",
        "fs.writeSync = function (fd, buffer, ...rest) {",
        `  if (!acted && String(buffer).includes('"phase":"${phase}","status":"started"')) {`,
        "    acted = true;",
        `    fs.renameSync(${JSON.stringify(binary)}, ${JSON.stringify(`${binary}.aside`)});`,
        `    ${replacement}`,
        "  }",
        "  return write.call(this, fd, buffer, ...rest);",
        "};",
        "syncBuiltinESMExports();",
        "",
      ].join("\n"),
    );
    return caller;
  }

  it.for([
    // The native run.
    ["native-run", {}],
    // The version check, which runs under HOOKNOSTIC_PLAYBACK=opencode-v2:
    // decided inside its captured phase, after the walk and the phase record.
    ["native-version", { HOOKNOSTIC_PLAYBACK: "opencode-v2" }],
  ])(
    "refuses a stand-in replaced after the launch check and before the %s spawn, and starts nothing",
    async ([phase, extra]) => {
      const binary = makeStandIn(`replaced-at-${phase}`);
      const caseRoot = join(root, `case-replaced-at-${phase}`);
      const result = await runDrive(`replaced-at-${phase}`, caseRoot, "observe", {
        preload: callerReplacesAt(binary, phase),
        binary,
        extra,
      });
      expect(result.code, result.output).not.toBe(0);
      expect(result.output).toMatch(/it was approved as a stand-in, but it is no longer the file that was approved/);
      const phases = readFileSync(join(caseRoot, "phases.jsonl"), "utf8");
      expect(phases).toContain(`"phase":"${phase}","status":"started"`);
      expect(phases, "the replacement ran").not.toContain(`"phase":"${phase}","status":"completed"`);
      expect(result.started, "the recorder ran").toBe(false);
    },
    400_000,
  );
});
