import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import Module from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, posix, sep, win32 } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { classifyStdioCwd, expandStdioServer } from "@hooknostic/agent-plugin";

import {
  batchFileCases,
  CROSS_SPAWN_CMD_LINE,
  describeCase,
  quotingCaseCount,
  quotingSeed,
} from "../../testkit/src/batch-file-cases.js";
import {
  bundleMcpLauncher,
  directMcpSourceLocation,
  launcherEnvironmentDiagnostics,
  launcherEnvironmentReferences,
  launcherUndeliverableEnvKeys,
  MCP_SERVERS_FILE,
  type McpLauncherServer,
} from "./mcp-launcher.js";

// Node resolves homedir() from USERPROFILE on Windows and HOME elsewhere, so
// stubbing both keeps every case out of the real ~/.hooknostic.
const home = (path: string) => ({ USERPROFILE: path, HOME: path });

const PROBE = [
  "const fs = require('node:fs');",
  "let wrote = null;",
  "try {",
  "  fs.writeFileSync(require('node:path').join(process.env.PLUGIN_DATA, 'probe.txt'), 'ok');",
  "  wrote = 'ok';",
  "} catch (error) { wrote = error.code; }",
  "console.log(JSON.stringify({",
  "  cwd: process.cwd(),",
  "  pluginRoot: process.env.PLUGIN_ROOT,",
  "  pluginData: process.env.PLUGIN_DATA,",
  "  declared: process.env.DECLARED,",
  // Read through the descriptor: `process.env.__proto__` on an ordinary
  // object would answer with the prototype rather than the variable.
  "  proto: (Object.getOwnPropertyDescriptor(process.env, '__proto__') || {}).value ?? null,",
  // With -e there is no script path, so the first declared argument is argv[1].
  "  args: process.argv.slice(1),",
  "  wrote,",
  "}));",
].join("\n");

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

interface Layout {
  root: string;
  launcher: string;
  homeDir: string;
}

/**
 * A plugin tree shaped the way an installed Codex plugin is: a version-scoped
 * root with the launcher one level down, so `rootOffset` has to climb.
 */
async function layout(
  servers: McpLauncherServer[],
  options: {
    pluginName?: string;
    version?: string;
    document?: string;
    environmentReferences?: boolean;
    dataOffset?: string;
  } = {},
): Promise<Layout> {
  const dir = await mkdtemp(join(tmpdir(), "hooknostic-launcher-"));
  dirs.push(dir);
  const root = join(dir, "cache", "pkg", options.version ?? "1.0.0");
  const runtime = join(root, "runtime");
  await mkdir(runtime, { recursive: true });
  const homeDir = join(dir, "home");
  await mkdir(homeDir);
  const launcher = join(runtime, "mcp-launcher.mjs");
  await writeFile(
    launcher,
    await bundleMcpLauncher({
      frontEnd: "self-resolving",
      rootOffset: "..",
      ...(options.dataOffset === undefined ? {} : { dataOffset: options.dataOffset }),
      pluginName: options.pluginName ?? "portable-tools",
      ...(options.environmentReferences === undefined ? {} : { environmentReferences: options.environmentReferences }),
    }),
  );
  await writeFile(
    join(runtime, MCP_SERVERS_FILE),
    options.document ?? JSON.stringify({ plugin: options.pluginName ?? "portable-tools", servers }),
  );
  return { root, launcher, homeDir };
}

/** `env` overrides the launcher's environment; an undefined value omits that name. */
function launch(
  { launcher, homeDir }: Layout,
  index: string | number,
  env: Record<string, string | undefined> = {},
  nodeOptions: string[] = [],
) {
  return spawnSync(process.execPath, [...nodeOptions, launcher, String(index)], {
    // A directory that is neither the plugin root nor any declared cwd, so a
    // launcher that simply inherited its own would be visible.
    cwd: tmpdir(),
    env: { ...process.env, ...home(homeDir), PLUGIN_ROOT: "", PLUGIN_DATA: "", ...env },
    encoding: "utf8",
    timeout: 30_000,
  });
}

const probeServer = (extra: Partial<McpLauncherServer> = {}): McpLauncherServer => ({
  name: "probe",
  command: process.execPath,
  args: ["-e", PROBE],
  ...extra,
});

describe("generated MCP launcher", () => {
  it("anchors every accepted spelling of the root independently of the invocation directory", async () => {
    for (const cwd of [undefined, ".", "./"]) {
      const tree = await layout([probeServer(cwd === undefined ? {} : { cwd })]);
      const result = launch(tree, 0);
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout).cwd, `cwd ${JSON.stringify(cwd)}`).toBe(tree.root);
    }
  });

  it("binds both variables absolutely and anchors the root above itself", async () => {
    const tree = await layout([probeServer()]);
    const result = launch(tree, 0);
    expect(result.status, result.stderr).toBe(0);
    const observed = JSON.parse(result.stdout);
    expect(observed.pluginRoot).toBe(tree.root);
    expect(observed.pluginData).toBe(join(tree.homeDir, ".hooknostic", "plugin-data", "portable-tools"));
    // An omitted cwd means the plugin root, which the specification states
    // rather than leaving to the client.
    expect(observed.cwd).toBe(tree.root);
  });

  it("creates PLUGIN_DATA before the server starts and leaves it writable", async () => {
    const tree = await layout([probeServer()]);
    const result = launch(tree, 0);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).wrote).toBe("ok");
  });

  it("creates explicit project PLUGIN_DATA when matching plugin variables are inherited", async () => {
    const tree = await layout([probeServer()], { dataOffset: "../project-data" });
    const inheritedData = join(tree.homeDir, "inherited-data");
    await mkdir(inheritedData);
    const result = launch(tree, 0, { PLUGIN_ROOT: tree.root, PLUGIN_DATA: inheritedData });
    expect(result.status, result.stderr).toBe(0);
    const observed = JSON.parse(result.stdout);
    expect(observed.pluginData).toBe(join(tree.root, "project-data"));
    expect(observed.wrote).toBe("ok");
  });

  it("keeps PLUGIN_DATA stable across a version-scoped reinstall", async () => {
    const first = await layout([probeServer()], { version: "1.0.0" });
    const second = await layout([probeServer()], { version: "1.0.1" });
    const shared = home(first.homeDir);
    const one = launch(first, 0, shared);
    const two = launch({ ...second, homeDir: first.homeDir }, 0, shared);
    expect(one.status, one.stderr).toBe(0);
    expect(two.status, two.stderr).toBe(0);
    expect(JSON.parse(one.stdout).pluginRoot).not.toBe(JSON.parse(two.stdout).pluginRoot);
    // The install root carries a version segment, so anything derived from it
    // would be discarded by an upgrade.
    expect(JSON.parse(one.stdout).pluginData).toBe(JSON.parse(two.stdout).pluginData);
  });

  it("names the data directory after the plugin, under one home location", async () => {
    const tree = await layout([probeServer()], { pluginName: "other-plugin" });
    const result = launch(tree, 0);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).pluginData).toBe(join(tree.homeDir, ".hooknostic", "plugin-data", "other-plugin"));
  });

  it("resolves a plugin-relative command against the root, not against cwd", async () => {
    // The specification resolves a plugin-relative command "against the plugin
    // root". Resolving it against cwd instead looks under <root>/worker/bin,
    // where nothing is installed, so this only runs if the root won.
    const windows = process.platform === "win32";
    const executable = windows ? "serve.cmd" : "serve";
    const tree = await layout([{ name: "probe", command: `./bin/${executable}`, cwd: "${PLUGIN_ROOT}/worker" }]);
    await mkdir(join(tree.root, "worker"), { recursive: true });
    await mkdir(join(tree.root, "bin"), { recursive: true });
    await writeFile(join(tree.root, "bin", executable), windows ? "@echo off\r\necho %CD%\r\n" : "#!/bin/sh\npwd\n", {
      mode: 0o755,
    });
    const result = launch(tree, 0);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe(join(tree.root, "worker"));
  });

  it.runIf(process.platform === "win32")(
    "starts a batch file's cmd.exe with /d /q /e:on /v:off /s /c, whatever the registry sets as its defaults",
    async () => {
      // %CMDCMDLINE% is the command line cmd.exe was started with, read with
      // delayed expansion so that nothing in it is parsed again.
      const tree = await layout([{ name: "probe", command: "./bin/cmdline.cmd", args: ["x"] }]);
      await mkdir(join(tree.root, "bin"), { recursive: true });
      await writeFile(
        join(tree.root, "bin", "cmdline.cmd"),
        "@setlocal EnableDelayedExpansion\r\n@echo(!CMDCMDLINE!\r\n",
      );
      const result = launch(tree, 0);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toMatch(/cmd\.exe"? \/d \/q \/e:on \/v:off \/s \/c ""/i);
    },
  );

  it.runIf(process.platform === "win32")(
    "reports in its own words a line break it cannot pass to a batch file, and starts nothing",
    async () => {
      // cross-spawn 7.1+ throws while parsing such an argument, 7.0.x would
      // pass it to cmd.exe; either way the launcher says what is wrong.
      const tree = await layout([{ name: "probe", command: "./bin/mark.cmd", args: ["before", "a\nb"] }]);
      await mkdir(join(tree.root, "bin"), { recursive: true });
      await writeFile(join(tree.root, "bin", "mark.cmd"), '@echo ran>"%~dp0ran"\r\n');
      const result = launch(tree, 0);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("hooknostic mcp-launcher: cmd.exe, which runs");
      expect(result.stderr).toContain("cannot pass an argument holding a line break");
      expect(result.stderr).not.toContain("TypeError");
      expect(existsSync(join(tree.root, "bin", "ran"))).toBe(false);
    },
  );

  it("creates a working directory inside PLUGIN_DATA and nowhere else", async () => {
    const tree = await layout([probeServer({ cwd: "${PLUGIN_DATA}/state" })]);
    const result = launch(tree, 0);
    expect(result.status, result.stderr).toBe(0);
    const observed = JSON.parse(result.stdout);
    expect(observed.cwd).toBe(join(observed.pluginData, "state"));

    // A package-relative cwd is never created: doing so would mask a directory
    // the package failed to ship.
    const missing = await layout([probeServer({ cwd: "./absent" })]);
    const failed = launch(missing, 0);
    expect(failed.status).not.toBe(0);
    expect(existsSync(join(missing.root, "absent"))).toBe(false);
  });

  it("expands exactly the fields the specification expands", async () => {
    const tree = await layout([
      probeServer({
        args: [
          "-e",
          PROBE,
          "${PLUGIN_ROOT}/a",
          "x${PLUGIN_ROOT}y${PLUGIN_ROOT}z",
          "${PLUGIN_DATA}/d",
          "${TOKEN}",
          "${PLUGIN_ROOT",
        ],
        env: { DECLARED: "${PLUGIN_ROOT}/env", "${PLUGIN_ROOT}": "key-is-literal" },
      }),
    ]);
    const result = launch(tree, 0);
    expect(result.status, result.stderr).toBe(0);
    const observed = JSON.parse(result.stdout);
    const data = join(tree.homeDir, ".hooknostic", "plugin-data", "portable-tools");
    expect(observed.args).toEqual([
      // Substitution is textual, so the separator the package wrote survives.
      `${tree.root}/a`,
      `x${tree.root}y${tree.root}z`,
      `${data}/d`,
      // Unrecognized placeholder-like text MUST remain literal, and an
      // unterminated one is not a placeholder at all.
      "${TOKEN}",
      "${PLUGIN_ROOT",
    ]);
    expect(observed.declared).toBe(`${tree.root}/env`);
  });

  it("resolves direct project environment references only when requested", async () => {
    const direct = await layout(
      [
        probeServer({
          args: ["-e", PROBE, "prefix-${HOOKNOSTIC_PROJECT_TOKEN}"],
          env: { DECLARED: "${HOOKNOSTIC_PROJECT_TOKEN}" },
        }),
      ],
      { environmentReferences: true },
    );
    const resolved = launch(direct, 0, { HOOKNOSTIC_PROJECT_TOKEN: "runtime-value" });
    expect(resolved.status, resolved.stderr).toBe(0);
    expect(JSON.parse(resolved.stdout)).toMatchObject({ declared: "runtime-value", args: ["prefix-runtime-value"] });

    const missing = launch(direct, 0);
    expect(missing.status).not.toBe(0);
    expect(missing.stderr).toContain("environment variable HOOKNOSTIC_PROJECT_TOKEN is required");

    const packaged = await layout([probeServer({ env: { DECLARED: "${HOOKNOSTIC_PROJECT_TOKEN}" } })]);
    const literal = launch(packaged, 0, { HOOKNOSTIC_PROJECT_TOKEN: "must-not-expand" });
    expect(literal.status, literal.stderr).toBe(0);
    expect(JSON.parse(literal.stdout).declared).toBe("${HOOKNOSTIC_PROJECT_TOKEN}");
  });

  // The rules Claude applies to the same text natively
  // (`.capture/claude-project-mcp-environment`): a defined variable wins even
  // when empty, and only an undefined one takes the default.
  it("resolves a direct project `${NAME:-default}` as Claude does", async () => {
    const references = [
      "set=${HOOKNOSTIC_DEFAULT_SET:-fallback}",
      "unset=${HOOKNOSTIC_DEFAULT_UNSET:-fallback}",
      "empty=${HOOKNOSTIC_DEFAULT_EMPTY:-fallback}",
      "blank=${HOOKNOSTIC_DEFAULT_UNSET:-}",
    ];
    const server = probeServer({
      args: ["-e", PROBE, ...references],
      env: { DECLARED: "${HOOKNOSTIC_DEFAULT_UNSET:-env-fallback}" },
    });
    const variables = { HOOKNOSTIC_DEFAULT_SET: "runtime-value", HOOKNOSTIC_DEFAULT_EMPTY: "" };
    expect(process.env["HOOKNOSTIC_DEFAULT_UNSET"]).toBeUndefined();

    const direct = launch(await layout([server], { environmentReferences: true }), 0, variables);
    expect(direct.status, direct.stderr).toBe(0);
    expect(JSON.parse(direct.stdout)).toMatchObject({
      declared: "env-fallback",
      args: ["set=runtime-value", "unset=fallback", "empty=", "blank="],
    });

    const packaged = launch(await layout([server]), 0, variables);
    expect(packaged.status, packaged.stderr).toBe(0);
    expect(JSON.parse(packaged.stdout)).toMatchObject({
      declared: "${HOOKNOSTIC_DEFAULT_UNSET:-env-fallback}",
      args: references,
    });
  });

  it("agrees with the TypeScript placeholder oracle", async () => {
    const cases: { cwd?: string; args: string[] }[] = [
      { args: ["${PLUGIN_ROOT}/a", "x${PLUGIN_ROOT}y${PLUGIN_ROOT}z", "${TOKEN}"] },
      { cwd: "./worker/./", args: ["${PLUGIN_ROOT}/a"] },
      { cwd: "${PLUGIN_ROOT}/worker/..", args: [] },
      { cwd: "${PLUGIN_ROOT}", args: [] },
    ];
    for (const item of cases) {
      const tree = await layout([
        probeServer({ args: ["-e", PROBE, ...item.args], ...(item.cwd === undefined ? {} : { cwd: item.cwd }) }),
      ]);
      for (const segment of ["worker"]) await mkdir(join(tree.root, segment), { recursive: true });
      const result = launch(tree, 0);
      expect(result.status, result.stderr).toBe(0);
      const observed = JSON.parse(result.stdout);

      const oracle = expandStdioServer({ type: "stdio", command: "node", args: item.args }, tree.root);
      expect(observed.args).toEqual(oracle.args ?? []);
      const classified = classifyStdioCwd(item.cwd)!;
      expect(observed.cwd).toBe(classified.relative === "." ? tree.root : join(tree.root, classified.relative));
    }
  });

  // The schema puts no pattern on an env key, and JSON.parse gives `__proto__`
  // as an own property -- but assigning it into an ordinary object reaches the
  // inherited setter, and the variable would vanish with no diagnostic.
  it("passes through an environment variable named __proto__", async () => {
    // Built by JSON.parse, because an object literal's `__proto__:` sets the
    // prototype and never creates the key -- the same trap on the way in.
    const env = JSON.parse('{"__proto__":"survived","DECLARED":"also-survived"}') as Record<string, string>;
    const tree = await layout([probeServer({ env })]);
    const result = launch(tree, 0);
    expect(result.status, result.stderr).toBe(0);
    const observed = JSON.parse(result.stdout);
    expect(observed.proto).toBe("survived");
    expect(observed.declared).toBe("also-survived");
  });

  // Windows names are case-insensitive, and Node hands a child one spelling of
  // each: the first in sort order, which is the all-uppercase one. A declared
  // key the launcher wrote beside a host's other spelling lost to the host.
  it("gives a declared key precedence over the host's other spellings of it", async () => {
    const spellings = [
      "console.log(JSON.stringify(Object.entries(process.env)",
      "  .filter(([key]) => /^(api_token|plugin_root)$/i.test(key))",
      "  .sort(([a], [b]) => (a < b ? -1 : 1))));",
    ].join("\n");
    const tree = await layout([
      probeServer({ args: ["-e", spellings], env: { Api_Token: "declared-value", Plugin_Root: "declared-root" } }),
    ]);
    const result = launch(tree, 0, { API_TOKEN: "host-value" });
    expect(result.status, result.stderr).toBe(0);
    const observed = JSON.parse(result.stdout) as [string, string][];
    if (process.platform === "win32") {
      // One variable each: the declared value under the declared spelling,
      // and the launcher's own PLUGIN_ROOT over the declared spelling of it.
      expect(observed).toEqual([
        ["Api_Token", "declared-value"],
        ["PLUGIN_ROOT", tree.root],
      ]);
    } else {
      // Elsewhere these are distinct names, and every one is kept exactly.
      expect(observed).toEqual([
        ["API_TOKEN", "host-value"],
        ["Api_Token", "declared-value"],
        ["PLUGIN_ROOT", tree.root],
        ["Plugin_Root", "declared-root"],
      ]);
    }
  });

  /** A server that prints the variables whose names `pattern` matches, sorted. */
  const spellingsServer = (pattern: RegExp, env: Record<string, string>) =>
    probeServer({
      args: [
        "-e",
        `console.log(JSON.stringify(Object.entries(process.env).filter(([key]) => ${pattern}.test(key)).sort(([a], [b]) => (a < b ? -1 : 1))))`,
      ],
      env,
    });

  // A declared spelling is the author's, and a program that compares names
  // exactly reads it as written; only a competing spelling may change it.
  it("passes an unopposed declared spelling as written", async () => {
    const tree = await layout([spellingsServer(/^(exact_name|dotless_)/i, { Exact_Name: "kept", Dotless_ı: "kept" })]);
    const result = launch(tree, 0);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([
      ["Dotless_ı", "kept"],
      ["Exact_Name", "kept"],
    ]);
  });

  // Node's spawn copies NODE_V8_COVERAGE from the launching process unless
  // the child's environment holds that exact key, and Windows names are
  // case-insensitive: a declared Node_V8_Coverage was dropped for the
  // launcher's own value.
  it("gives a declared key precedence over a NODE_V8_COVERAGE Node's spawn copies itself", async () => {
    const tree = await layout([]);
    const ambient = join(tree.homeDir, "coverage-ambient");
    const declared = join(tree.homeDir, "coverage-declared");
    await writeFile(
      join(tree.root, "runtime", MCP_SERVERS_FILE),
      JSON.stringify({
        plugin: "portable-tools",
        servers: [spellingsServer(/^node_v8_coverage$/i, { Node_V8_Coverage: declared })],
      }),
    );
    const competing = launch(tree, 0, { NODE_V8_COVERAGE: ambient });
    expect(competing.status, competing.stderr).toBe(0);
    expect(JSON.parse(competing.stdout)).toEqual(
      process.platform === "win32"
        ? // Written as the exact key Node's check looks for.
          [["NODE_V8_COVERAGE", declared]]
        : [
            ["NODE_V8_COVERAGE", ambient],
            ["Node_V8_Coverage", declared],
          ],
    );
    // Nothing for Node to copy, so nothing competes: the spelling stays.
    const alone = launch(tree, 0, { NODE_V8_COVERAGE: undefined });
    expect(alone.status, alone.stderr).toBe(0);
    expect(JSON.parse(alone.stdout)).toEqual([["Node_V8_Coverage", declared]]);
  });

  // Under the permission model Node's spawn writes its flags to the exact key
  // NODE_OPTIONS, which then beat a declared Node_Options on Windows.
  it("gives a declared key precedence over the NODE_OPTIONS the permission model writes", async () => {
    const tree = await layout([spellingsServer(/^node_options$/i, { Node_Options: "--no-deprecation" })]);
    const permission = ["--permission", "--allow-fs-read=*", "--allow-fs-write=*", "--allow-child-process"];
    const result = launch(tree, 0, { NODE_OPTIONS: undefined }, permission);
    expect(result.status, result.stderr).toBe(0);
    const observed = JSON.parse(result.stdout) as [string, string][];
    if (process.platform === "win32") {
      // One variable: the declared value, with Node's flags appended to it.
      expect(observed.map(([key]) => key)).toEqual(["NODE_OPTIONS"]);
      expect(observed[0]![1]).toMatch(/^--no-deprecation --permission /);
    } else {
      expect(observed.map(([key]) => key)).toEqual(["NODE_OPTIONS", "Node_Options"]);
      expect(observed[1]![1]).toBe("--no-deprecation");
    }
  });

  // Node merges spellings by toUpperCase(), Windows by ASCII case only, so
  // PLUGıN_ROOT is another variable to Windows that Node cannot pass beside
  // the launcher's PLUGIN_ROOT. The build reports it (HN105).
  it("cannot pass a declared key Node merges with PLUGIN_ROOT, which the build reports", async () => {
    const env = { PLUGıN_ROOT: "declared" };
    const tree = await layout([spellingsServer(/^plug.n_root$/i, env)]);
    const result = launch(tree, 0);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(
      process.platform === "win32"
        ? [["PLUGIN_ROOT", tree.root]]
        : [
            ["PLUGIN_ROOT", tree.root],
            ["PLUGıN_ROOT", "declared"],
          ],
    );
    expect(launcherUndeliverableEnvKeys(env)).toEqual([{ key: "PLUGıN_ROOT", displacedBy: "PLUGIN_ROOT" }]);
  });

  it("defers to a client that already implements the contract", async () => {
    const tree = await layout([probeServer()]);
    const clientData = join(tree.homeDir, "client-managed");
    await mkdir(clientData, { recursive: true });
    const result = launch(tree, 0, { PLUGIN_ROOT: tree.root, PLUGIN_DATA: clientData });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).pluginData).toBe(clientData);
    // Nothing is re-derived, so the harness's own directory is untouched.
    expect(existsSync(join(tree.homeDir, ".hooknostic"))).toBe(false);
  });

  it.each([
    ["an unrelated PLUGIN_ROOT", () => ({ PLUGIN_ROOT: tmpdir(), PLUGIN_DATA: join(tmpdir(), "elsewhere") })],
    ["PLUGIN_DATA with no PLUGIN_ROOT", () => ({ PLUGIN_ROOT: "", PLUGIN_DATA: join(tmpdir(), "elsewhere") })],
    ["an empty PLUGIN_DATA", (root: string) => ({ PLUGIN_ROOT: root, PLUGIN_DATA: "" })],
    ["a relative PLUGIN_DATA", (root: string) => ({ PLUGIN_ROOT: root, PLUGIN_DATA: "relative/state" })],
  ])("does not defer on %s", async (_label, env) => {
    const tree = await layout([probeServer()]);
    const result = launch(tree, 0, env(tree.root));
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).pluginData).toBe(
      join(tree.homeDir, ".hooknostic", "plugin-data", "portable-tools"),
    );
  });

  it.each([
    ["absent", { document: "" }, "could not read"],
    ["not JSON", { document: "{" }, "could not read"],
    ["without a servers array", { document: '{"plugin":"p"}' }, "declares no servers array"],
  ])("reports a %s servers document", async (_label, options, message) => {
    const tree = await layout([probeServer()], options);
    if (options.document === "") await rm(join(tree.root, "runtime", MCP_SERVERS_FILE));
    const result = launch(tree, 0);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(message);
  });

  it.each([
    ["out of range", 4, "no server at index"],
    ["not a number", "x", "no server at index"],
  ])("reports an index %s", async (_label, index, message) => {
    const tree = await layout([probeServer()]);
    const result = launch(tree, index);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(message);
  });

  it("reports an entry declaring no command", async () => {
    const tree = await layout([], {
      document: JSON.stringify({ plugin: "p", servers: [{ name: "broken" }] }),
    });
    const result = launch(tree, 0);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("declares no command");
  });
});

describe.runIf(process.platform === "win32")("generated MCP launcher with generated batch-file servers", () => {
  // The launcher starts a server with cross-spawn's public spawn, whole: its
  // lookup (the generator gives it no quoted, partly quoted or relative PATH
  // entries; a partly quoted one is a documented difference from runProcess),
  // its batch-file detection, its quoting and its cmd.exe
  // switches. Each argument must reach the server exactly as given, or the
  // launcher must refuse and start nothing.
  const seed = quotingSeed();
  const namings = ["absolute", "slashes", "plugin-relative", "path-named", "path-bare"] as const;
  const cases = batchFileCases(seed, quotingCaseCount(30), namings);

  it(`passes every argument through a real shim exactly, or refuses and starts nothing (seed ${seed}, ${cases.length} cases)`, async () => {
    const tree = await layout([]);
    const servers: McpLauncherServer[] = [];
    const marks: { own: string; decoy: string }[] = [];
    for (const item of cases) {
      const dir = join(tree.root, item.directory);
      const decoy = join(tree.root, `decoy${item.index}`);
      await mkdir(dir);
      await mkdir(decoy);
      const base = `hn${item.index}`;
      const file = base + item.extension;
      for (const [where, id] of [
        [dir, `case-${item.index}`],
        [decoy, `decoy-${item.index}`],
      ] as const) {
        await writeFile(
          join(where, "echo.mjs"),
          'import { writeFileSync } from "node:fs";\n' +
            'writeFileSync(new URL("./ran", import.meta.url), "");\n' +
            `console.log(JSON.stringify({ id: ${JSON.stringify(id)}, args: process.argv.slice(2) }));\n`,
        );
        await writeFile(
          join(where, file),
          `@"${process.execPath}" "%~dp0echo.mjs" %*\r\n@setlocal EnableDelayedExpansion\r\n@echo(!CMDCMDLINE!\r\n`,
        );
      }
      let command = {
        absolute: join(dir, file),
        slashes: join(dir, file).replaceAll("\\", "/"),
        "plugin-relative": `./${item.directory}/${file}`,
        "path-named": file,
        "path-bare": base,
      }[item.naming as (typeof namings)[number]];
      let args = item.args;
      if (item.kind === "native") {
        command = process.execPath;
        args = ["-e", "console.log(JSON.stringify({ id: 'native', args: process.argv.slice(1) }))", "--", ...item.args];
      }
      if (item.kind === "quote-in-path") {
        const span = command.length - item.extension.length - tree.root.length - 1;
        const at = tree.root.length + 1 + Math.floor((item.quoteAt ?? 0) * span);
        command = `${command.slice(0, at)}"${command.slice(at)}`;
      }
      const onPath = item.naming === "path-named" || item.naming === "path-bare";
      servers.push({
        name: `case-${item.index}`,
        command,
        args,
        ...(onPath ? { env: { PATH: [dir, decoy, process.env["PATH"] ?? ""].join(";") } } : {}),
      });
      marks.push({ own: join(dir, "ran"), decoy: join(decoy, "ran") });
    }
    await writeFile(
      join(tree.root, "runtime", MCP_SERVERS_FILE),
      JSON.stringify({ plugin: "portable-tools", servers }),
    );

    for (const item of cases) {
      const result = launch(tree, item.index);
      const mark = marks[item.index]!;
      const context = `${describeCase(seed, item)}\nstatus ${result.status}\nstdout ${result.stdout}\nstderr ${result.stderr}`;
      if (item.kind === "native") {
        expect(result.status, context).toBe(0);
        expect(JSON.parse(result.stdout), context).toEqual({ id: "native", args: item.args });
        continue;
      }
      // cross-spawn 8 refuses a command path holding a double quote, ^ or %
      // before it looks at the arguments; the launcher says so in its own words.
      if (item.kind === "quote-in-path" || /[\^%]/.test(item.directory)) {
        expect(result.status, context).toBe(1);
        expect(result.stderr, context).toContain(
          "hooknostic mcp-launcher: cross-spawn will not run the server's command",
        );
        expect(result.stderr, context).toContain("declare the command as the plain path of the program");
        expect(result.stderr, context).not.toMatch(/^\s+at /m);
        expect(existsSync(mark.own) || existsSync(mark.decoy), context).toBe(false);
        continue;
      }
      if (item.kind === "line-break") {
        expect(result.status, context).toBe(1);
        expect(result.stderr, context).toContain("hooknostic mcp-launcher: cmd.exe, which runs");
        expect(result.stderr, context).toContain("cannot pass an argument holding a line break");
        expect(existsSync(mark.own) || existsSync(mark.decoy), context).toBe(false);
        continue;
      }
      expect(result.status, context).toBe(0);
      const [reply, commandLine] = result.stdout.split(/\r?\n/);
      expect(JSON.parse(reply ?? ""), context).toEqual({ id: `case-${item.index}`, args: item.args });
      expect(commandLine, context).toMatch(CROSS_SPAWN_CMD_LINE);
      expect(existsSync(mark.decoy), context).toBe(false);
    }
  }, 180_000);
});

/** Where {@link splitDependencies} put the stand-ins. */
interface SplitDependencies {
  dir: string;
  crossSpawn: string;
  which: string;
}

/**
 * A stand-in for cross-spawn and one of its dependencies, each under its own
 * root with no `node_modules` walk between them, as Yarn's global cache holds
 * each package in its own archive, and each with the licence the notices
 * plugin requires.
 */
async function splitDependencies(
  crossSpawnVersion = "8.0.0",
  crossSpawnSource = 'const which = require("which");\nmodule.exports = { spawn: (command) => which(command) };\n',
): Promise<SplitDependencies> {
  const dir = await mkdtemp(join(tmpdir(), "hooknostic-launcher-deps-"));
  dirs.push(dir);
  const crossSpawn = join(dir, "a", "node_modules", "cross-spawn");
  const which = join(dir, "b", "node_modules", "which");
  await mkdir(crossSpawn, { recursive: true });
  await mkdir(which, { recursive: true });
  const manifest = (name: string, version = "1.0.0") => JSON.stringify({ name, version, main: "index.js" });
  await writeFile(join(crossSpawn, "package.json"), manifest("cross-spawn", crossSpawnVersion));
  await writeFile(join(crossSpawn, "LICENSE"), "cross-spawn stand-in licence");
  await writeFile(join(crossSpawn, "index.js"), crossSpawnSource);
  await writeFile(join(which, "package.json"), manifest("which"));
  await writeFile(join(which, "LICENSE"), "which stand-in licence");
  await writeFile(join(which, "index.js"), 'module.exports = (command) => "split-which-marker:" + command;\n');
  return { dir, crossSpawn, which };
}

/**
 * Where the runtime serving the CLI resolves a request: cross-spawn from
 * anywhere, and `which` from inside cross-spawn when `linkWhich` is set;
 * anything else is left to Node's own resolver.
 */
function standIn(
  { crossSpawn, which }: SplitDependencies,
  linkWhich: boolean,
  request: string,
  issuer: string | undefined,
): string | undefined {
  if (request === "cross-spawn") return join(crossSpawn, "index.js");
  if (request.startsWith("cross-spawn/")) return join(crossSpawn, ...request.split("/").slice(1));
  if (linkWhich && request === "which" && issuer?.startsWith(crossSpawn + sep)) return join(which, "index.js");
  return undefined;
}

/** Node's resolver, answering `resolve`'s paths first, for `body`'s duration. */
async function withNodeResolver<T>(
  resolve: (request: string, issuer: string | undefined) => string | undefined,
  body: () => Promise<T>,
): Promise<T> {
  type Resolve = (request: string, parent: { filename?: string } | undefined, ...rest: unknown[]) => string;
  const loader = Module as unknown as { _resolveFilename: Resolve };
  const original = loader._resolveFilename;
  loader._resolveFilename = function (request, parent, ...rest) {
    return resolve(request, parent?.filename) ?? original.call(this, request, parent, ...rest);
  };
  try {
    return await body();
  } finally {
    loader._resolveFilename = original;
  }
}

/**
 * Node's resolver, patched to answer as the runtime that loaded the CLI would
 * ({@link standIn}), and with a thrown "Cannot find module" carrying Node's
 * require stack for `which` otherwise, so neither case depends on the ambient
 * resolver (`pnpm exec`'s NODE_PATH reaches this workspace's `which`). No Yarn
 * manifest is involved: this pins the mechanism, resolving the launcher's
 * bare imports as the CLI's install does rather than by esbuild's own lookup;
 * the opt-in Yarn suite pins the defect itself (#224).
 */
async function withSplitDependencies<T>(
  linkWhich: boolean,
  body: (crossSpawnEntry: string) => Promise<T>,
  crossSpawnVersion?: string,
  crossSpawnSource?: string,
): Promise<T> {
  const split = await splitDependencies(crossSpawnVersion, crossSpawnSource);
  const { crossSpawn } = split;
  return withNodeResolver(
    (request, issuer) => {
      const resolved = standIn(split, linkWhich, request, issuer);
      if (resolved === undefined && request === "which" && issuer?.startsWith(crossSpawn + sep))
        throw Object.assign(new Error(`Cannot find module 'which'\nRequire stack:\n- ${issuer}`), {
          code: "MODULE_NOT_FOUND",
        });
      return resolved;
    },
    () => body(join(crossSpawn, "index.js")),
  );
}

/** What a test's simulated Yarn runtime offers: Yarn 2 has no `findPnpApi`. */
interface PnpRuntime {
  findPnpApi?: (location: string) => unknown;
}

/**
 * Run `body` under a simulated Yarn runtime (`process.versions.pnp` set, and
 * `module.findPnpApi` as given), or under none when `runtime` is undefined.
 * Whatever the process had before -- Yarn's own, when the suite runs through
 * Yarn -- is put back afterwards.
 */
async function withPnpRuntime<T>(runtime: PnpRuntime | undefined, body: () => Promise<T>): Promise<T> {
  const versions = process.versions as Record<string, string | undefined>;
  const nodeModule = Module as { findPnpApi?: (location: string) => unknown };
  const saved = {
    pnp: Object.getOwnPropertyDescriptor(versions, "pnp"),
    findPnpApi: Object.getOwnPropertyDescriptor(nodeModule, "findPnpApi"),
  };
  const restore = (target: object, key: string, descriptor: PropertyDescriptor | undefined) => {
    if (descriptor === undefined) Reflect.deleteProperty(target, key);
    else Object.defineProperty(target, key, descriptor);
  };
  try {
    if (runtime === undefined) Reflect.deleteProperty(versions, "pnp");
    else versions["pnp"] = "3";
    if (runtime?.findPnpApi === undefined) Reflect.deleteProperty(nodeModule, "findPnpApi");
    else nodeModule.findPnpApi = runtime.findPnpApi;
    return await body();
  } finally {
    restore(versions, "pnp", saved.pnp);
    restore(nodeModule, "findPnpApi", saved.findPnpApi);
  }
}

describe("bundleMcpLauncher's dependency resolution", () => {
  it("bundles cross-spawn's dependencies from where the CLI's runtime resolves them (#224)", async () => {
    // Yarn 2's runtime: no findPnpApi, so Node's resolver, which is Yarn's.
    const launcher = await withPnpRuntime({}, () =>
      withSplitDependencies(true, () => bundleMcpLauncher({ frontEnd: "client-expanded" })),
    );
    expect(launcher).toContain("split-which-marker:");
    // Both stand-ins were found, so both carry their notices.
    expect(launcher).toContain("cross-spawn stand-in licence");
    expect(launcher).toContain("which stand-in licence");
  });

  it("names the specifier and its importer, on one line, when a dependency does not resolve", async () => {
    const error = await withPnpRuntime({}, () =>
      withSplitDependencies(false, (crossSpawn) =>
        bundleMcpLauncher({ frontEnd: "client-expanded" }).then(
          () => undefined,
          (thrown: unknown) => ({ thrown, crossSpawn }),
        ),
      ),
    );
    expect(error).toBeDefined();
    const message = String((error!.thrown as Error).message);
    expect(message).toContain(`could not resolve "which" from ${error!.crossSpawn}: Cannot find module 'which'`);
    expect(message).not.toContain("Require stack");
  });

  it("asks only the PnP API serving a CLI in a Yarn install, never the archive's (#224)", async () => {
    // Under yarn dlx the project's API is loaded beside dlx's, both list
    // cross-spawn's archive, and Yarn refuses to choose for a path inside it.
    // This pins that only the CLI's own directory is asked about; the refusal
    // itself is pinned by the opt-in Yarn suite.
    const split = await splitDependencies();
    const cli = join(split.dir, "cache", "hooknostic-npm-1.0.0.zip", "node_modules", "hooknostic", "dist", "index.js");
    const asked: string[] = [];
    const resolved: { request: string; issuer: string | null }[] = [];
    const api = {
      findPackageLocator: () => null,
      resolveRequest: (request: string, issuer: string | null) => {
        resolved.push({ request, issuer });
        return standIn(split, true, request, issuer ?? undefined) ?? null;
      },
    };
    const findPnpApi = (location: string) => {
      asked.push(location);
      if (location === dirname(cli)) return api;
      throw new Error(`Unable to locate pnpapi, the module '${location}' is controlled by multiple pnpapi instances.`);
    };
    const launcher = await withPnpRuntime({ findPnpApi }, () =>
      bundleMcpLauncher({ frontEnd: "client-expanded" }, cli),
    );
    expect(launcher).toContain("split-which-marker:");
    expect(launcher).toContain("which stand-in licence");
    expect(asked).toEqual([dirname(cli)]);
    expect(resolved).toContainEqual({ request: "which", issuer: join(split.crossSpawn, "index.js") });
  });

  it("falls back to Node's resolver when two loaded PnP APIs control the CLI, and names what it cannot resolve (#292)", async () => {
    // Simulate two loaded PnP APIs that both list the CLI archive, so Yarn
    // cannot say which serves it.
    const split = await splitDependencies();
    const crossSpawn = join(split.crossSpawn, "index.js");
    const cli = join(split.dir, "cache", "hooknostic-npm-1.0.0.zip", "node_modules", "hooknostic", "dist", "index.js");
    const ownDirectory = dirname(cli);
    const asked: string[] = [];
    const nodeRequests: { request: string; issuer: string | undefined }[] = [];
    const findPnpApi = (location: string) => {
      asked.push(location);
      throw new Error(`Unable to locate pnpapi, the module '${location}' is controlled by multiple pnpapi instances.`);
    };
    const outcome = await withPnpRuntime({ findPnpApi }, () =>
      withNodeResolver(
        (request, issuer) => {
          nodeRequests.push({ request, issuer });
          if (request === "which" && issuer?.startsWith(split.crossSpawn + sep))
            throw new Error(
              `Unable to locate pnpapi, the module '${issuer}' is controlled by multiple pnpapi instances.`,
            );
          return standIn(split, false, request, issuer);
        },
        () =>
          bundleMcpLauncher({ frontEnd: "client-expanded" }, cli).then(
            () => undefined,
            (thrown: unknown) => ({ thrown }),
          ),
      ),
    );
    expect(asked).toEqual([ownDirectory]);
    expect(nodeRequests).toContainEqual({ request: "which", issuer: crossSpawn });
    expect(outcome).toBeDefined();
    expect(outcome!.thrown).toBeInstanceOf(Error);
    const message = (outcome!.thrown as Error).message;
    // The CLI's own directory was refused, but that refusal is why the
    // fallback exists; what surfaces is the dependency that still cannot
    // resolve through it.
    expect(message).not.toContain(`'${ownDirectory}' is controlled by multiple pnpapi instances`);
    expect(message).toContain(
      `could not resolve "which" from ${crossSpawn}: ` +
        `Unable to locate pnpapi, the module '${crossSpawn}' is controlled by multiple pnpapi instances.`,
    );
  });

  it("uses Node's resolver, not a PnP API, for a CLI outside every Yarn install", async () => {
    // `node -r .pnp.cjs` with a CLI installed by npm: its imports resolve as
    // the CLI's own do, through Node's resolver, which is Yarn's runtime.
    const asked: string[] = [];
    const findPnpApi = (location: string) => {
      asked.push(location);
      return {
        findPackageLocator: () => null,
        resolveRequest: () => {
          throw new Error("an API was asked to resolve");
        },
      };
    };
    const launcher = await withPnpRuntime({ findPnpApi }, () =>
      withSplitDependencies(true, () => bundleMcpLauncher({ frontEnd: "client-expanded" })),
    );
    expect(asked).toEqual([]);
    expect(launcher).toContain("split-which-marker:");
  });

  /** Bundle a launcher on a stand-in cross-spawn of `version`, and what it threw, if it did. */
  const bundleOn = (version: string) =>
    withPnpRuntime({}, () =>
      withSplitDependencies(
        true,
        (crossSpawn) =>
          bundleMcpLauncher({ frontEnd: "client-expanded" }).then(
            () => ({ thrown: undefined as unknown, crossSpawn }),
            (thrown: unknown) => ({ thrown, crossSpawn }),
          ),
        version,
      ),
    );

  it("refuses to build a launcher on a cross-spawn older than 8.0.0, naming the one it resolved", async () => {
    // The launcher was reviewed against 8: 7.x runs a batch path holding ^ or %
    // and a missing command through cmd.exe, and 7.0.x splits or merges
    // arguments around a quote (CVE-2026-137198).
    for (const version of ["7.0.6", "7.1.2", "7.99.0", "8.0.0-rc.1", "not-a-version"]) {
      const outcome = await bundleOn(version);
      expect(outcome.thrown, version).toBeInstanceOf(Error);
      const message = (outcome.thrown as Error).message;
      expect(message).toContain("the MCP launcher needs cross-spawn 8.0.0 or a later release below 9.0.0");
      expect(message).toContain(`${dirname(outcome.crossSpawn)} is cross-spawn ${version}`);
    }
    for (const version of ["8.0.0", "8.0.1", "8.99.0", "8.1.0-beta.1"]) {
      const launcher = await withPnpRuntime({}, () =>
        withSplitDependencies(true, () => bundleMcpLauncher({ frontEnd: "client-expanded" }), version),
      );
      expect(launcher, version).toContain("split-which-marker:");
    }
  });

  it("refuses to build a launcher on cross-spawn 9 or later, naming the one it resolved", async () => {
    // Nobody has reviewed the launcher against a later major.
    for (const version of ["9.0.0-0", "9.0.0-rc.1", "9.0.0", "9.1.0", "10.0.0"]) {
      const outcome = await bundleOn(version);
      expect(outcome.thrown, version).toBeInstanceOf(Error);
      const message = (outcome.thrown as Error).message;
      expect(message).toContain("the MCP launcher has been reviewed against no cross-spawn from 9.0.0 on");
      expect(message).toContain(`${dirname(outcome.crossSpawn)} is cross-spawn ${version}`);
      expect(message).toContain(
        "make your Hooknostic install resolve cross-spawn 8.0.0 or a later release below 9.0.0",
      );
    }
  });

  /** Run a launcher whose stand-in cross-spawn throws `thrown` from spawn, as the real one throws. */
  const launchThrowing = async (thrown: { type: "Error" | "TypeError"; message: string; props: object }) => {
    const source =
      `const thrown = ${JSON.stringify(thrown)};\n` +
      "module.exports = { spawn: () => { throw Object.assign(new (thrown.type === 'TypeError' ? TypeError : Error)(thrown.message), thrown.props); } };\n";
    const launcher = await withPnpRuntime({}, () =>
      withSplitDependencies(true, () => bundleMcpLauncher({ frontEnd: "client-expanded" }), "8.0.0", source),
    );
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-launcher-throws-"));
    dirs.push(dir);
    await writeFile(join(dir, "mcp-launcher.mjs"), launcher);
    return spawnSync(process.execPath, [join(dir, "mcp-launcher.mjs"), dir, "python3", "server.py"], {
      encoding: "utf8",
      timeout: 30_000,
    });
  };

  it.runIf(process.platform === "win32")(
    "says, without a stack, what to do when cross-spawn refuses a command or its lookup cannot read one",
    async () => {
      // cross-spawn 8.0.0's own refusals, by its reviewed wording, and its
      // lookup's EACCES from stat for a Windows App Execution Alias such as
      // python3 (cross-spawn pull request #217).
      for (const [thrown, said] of [
        [
          {
            type: "Error",
            message:
              "EACCES: permission denied, stat 'C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps\\python3.EXE'",
            props: { code: "EACCES", syscall: "stat" },
          },
          [
            'hooknostic mcp-launcher: could not look up the server\'s command "python3": EACCES',
            "cross-spawn cannot read a Windows App Execution Alias",
            "Declare the command as the path of the real program instead",
          ],
        ],
        [
          {
            type: "TypeError",
            message: "The command and the file it resolves to cannot contain ^ or % on Windows",
            props: { code: "ERR_INVALID_ARG_VALUE" },
          },
          [
            'hooknostic mcp-launcher: cross-spawn will not run the server\'s command "python3" on Windows: The command',
            "declare the command as the plain path of the program",
          ],
        ],
        [
          {
            type: "TypeError",
            message: "Arguments cannot contain line breaks when executed through cmd.exe",
            props: { code: "ERR_INVALID_ARG_VALUE" },
          },
          ["hooknostic mcp-launcher: cmd.exe, which runs python3, cannot pass an argument holding a line break"],
        ],
      ] as const) {
        const run = await launchThrowing(thrown);
        expect(run.status, run.stderr).toBe(1);
        for (const text of said) expect(run.stderr, thrown.message).toContain(text);
        expect(run.stderr, thrown.message).not.toMatch(/^\s+at /m);
      }
    },
  );

  it.runIf(process.platform === "win32")(
    "leaves an error with the same code but another cause as it is, rather than misdescribe it",
    async () => {
      // EACCES from starting the program, not from the lookup's stat, and
      // Node's own refusal of a value, which shares cross-spawn's code.
      for (const thrown of [
        { type: "Error", message: "spawn EACCES", props: { code: "EACCES", syscall: "spawn python3" } },
        {
          type: "TypeError",
          message: "The argument 'args[0]' must be a string without null bytes. Received 'a\\x00b'",
          props: { code: "ERR_INVALID_ARG_VALUE" },
        },
      ] as const) {
        const run = await launchThrowing(thrown);
        expect(run.status, run.stderr).not.toBe(0);
        expect(run.stderr, thrown.message).toContain(thrown.message);
        // Node prints the throwing source line, which holds the launcher's strings.
        expect(run.stderr, thrown.message).not.toMatch(/^hooknostic mcp-launcher:/m);
      }
    },
  );
  it("leaves resolution to esbuild outside Yarn's runtime, whatever Node's resolver says", async () => {
    // NODE_PATH, NODE_PRESERVE_SYMLINKS and --conditions change what Node
    // resolves, never what esbuild does, so they must not change the bytes.
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-launcher-node-"));
    dirs.push(dir);
    // cross-spawn's own dependency: the launcher's entry is located through
    // Node's resolver on purpose, so a bare import below it is what must not be.
    const elsewhere = join(dir, "node_modules", "which");
    await mkdir(elsewhere, { recursive: true });
    await writeFile(join(elsewhere, "package.json"), JSON.stringify({ name: "which", version: "0.0.0" }));
    await writeFile(join(elsewhere, "LICENSE"), "elsewhere licence");
    await writeFile(join(elsewhere, "index.js"), 'module.exports = (command) => "node-resolver-marker:" + command;\n');
    const expected = await withPnpRuntime(undefined, () => bundleMcpLauncher({ frontEnd: "client-expanded" }));
    const launcher = await withPnpRuntime(undefined, () =>
      withNodeResolver(
        (request) => (request === "which" ? join(elsewhere, "index.js") : undefined),
        () => bundleMcpLauncher({ frontEnd: "client-expanded" }),
      ),
    );
    expect(launcher).not.toContain("node-resolver-marker:");
    expect(launcher).toBe(expected);
  });
});

describe("launcherUndeliverableEnvKeys", () => {
  it("names a key Node merges with one the launcher passes later, where Windows keeps the two apart", () => {
    expect(
      launcherUndeliverableEnvKeys({
        PLUGıN_DATA: "lost",
        TOKEN_ı: "lost",
        TOKEN_I: "kept",
        Exact_Name: "kept",
      }),
    ).toEqual([
      { key: "PLUGıN_DATA", displacedBy: "PLUGIN_DATA" },
      { key: "TOKEN_ı", displacedBy: "TOKEN_I" },
    ]);
  });

  it("names the long ſ, which Windows also keeps apart from S", () => {
    expect(launcherUndeliverableEnvKeys({ TOKEN_ſ: "lost", TOKEN_S: "kept" })).toEqual([
      { key: "TOKEN_ſ", displacedBy: "TOKEN_S" },
    ]);
  });

  it("leaves out a spelling Windows treats as the same variable, which is replaced as it should be", () => {
    expect(launcherUndeliverableEnvKeys({ Api_Token: "a", API_TOKEN: "b", plugin_root: "c" })).toEqual([]);
    expect(launcherUndeliverableEnvKeys(undefined)).toEqual([]);
  });

  // Windows folds é with É (.capture/claude-mcp-env-spelling/windows-folding.json),
  // so Node's merge of these two joins what Windows already treats as one
  // variable. ASCII folding would keep them apart and report them falsely.
  it("leaves out é and É, which Windows folds together", () => {
    expect(launcherUndeliverableEnvKeys({ TOKEN_é: "a", TOKEN_É: "b" })).toEqual([]);
  });

  // A pair Node merges but the capture does not cover, such as ß with SS, is
  // not claimed either way.
  it("leaves out a pair the folding capture does not cover", () => {
    expect(launcherUndeliverableEnvKeys({ STRAßE: "a", STRASSE: "b" })).toEqual([]);
  });
});

describe("launcherEnvironmentDiagnostics", () => {
  it("reports each undeliverable key of the servers a generated launcher starts", () => {
    const servers = [{ name: "tools", env: { PLUGıN_ROOT: "lost", TOKEN_é: "a", TOKEN_É: "b" } }, { name: "plain" }];
    expect(launcherEnvironmentDiagnostics("codex", servers)).toEqual([
      expect.objectContaining({
        code: "HN105",
        severity: "warn",
        target: "codex",
        location: { file: "mcp.json#/mcpServers/tools" },
        message: expect.stringContaining('declares env key "PLUGıN_ROOT"'),
      }),
    ]);
    expect(launcherEnvironmentDiagnostics("copilot", [])).toEqual([]);
  });

  // RFC 6901: "~" becomes "~0" before "/" becomes "~1", or "~1" in a name
  // would read back as "/".
  it.each([
    ["tools/build", "tools~1build"],
    ["a~b", "a~0b"],
    ["a~/b", "a~0~1b"],
  ])("escapes the server name %s as one JSON Pointer token", (name, token) => {
    const [diagnostic] = launcherEnvironmentDiagnostics("codex", [{ name, env: { "PLUG\u0131N_ROOT": "lost" } }]);
    expect(diagnostic?.location).toEqual({ file: `mcp.json#/mcpServers/${token}` });
  });
});

describe("directMcpSourceLocation", () => {
  // Resolved by the build host's rules, as the direct source itself is loaded.
  it("keeps a UNC root under Windows rules", () => {
    expect(directMcpSourceLocation("C:\\project", "\\\\host\\share\\services.json", win32)).toBe(
      "\\\\host\\share\\services.json",
    );
  });

  it("keeps a backslash in a POSIX filename, where it is an ordinary character", () => {
    expect(directMcpSourceLocation("/project", "./odd\\name.json", posix)).toBe("/project/odd\\name.json");
  });
});

describe("launcherEnvironmentReferences", () => {
  it("collects every reference the launcher will expand, sorted and deduplicated", () => {
    expect(
      launcherEnvironmentReferences({
        name: "srv",
        command: "node",
        args: ["${SECOND}/a", "${FIRST}"],
        env: { A: "${SECOND}", B: "literal" },
        cwd: "${THIRD}/work",
      }),
    ).toEqual(["FIRST", "SECOND", "THIRD"]);
  });

  it("omits the two the launcher binds from its own location", () => {
    // Forwarding these would ask the harness for variables that exist nowhere
    // in its environment; the launcher resolves them from where it was installed.
    expect(
      launcherEnvironmentReferences({
        name: "srv",
        command: "node",
        args: ["${PLUGIN_ROOT}/server.mjs"],
        env: { STATE: "${PLUGIN_DATA}/state" },
        cwd: "${PLUGIN_ROOT}",
      }),
    ).toEqual([]);
  });

  // Unlisted, a value set in Codex's environment would never reach the
  // launcher, and the default would win even when the name is set.
  it("names the variable of a defaulted reference", () => {
    expect(
      launcherEnvironmentReferences({
        name: "srv",
        command: "node",
        args: ["${WITH_DEFAULT:-fallback}"],
        env: { A: "${BLANK_DEFAULT:-}" },
      }),
    ).toEqual(["BLANK_DEFAULT", "WITH_DEFAULT"]);
  });

  it("ignores a `./` cwd, which is anchored rather than expanded", () => {
    expect(launcherEnvironmentReferences({ name: "srv", command: "node", cwd: "./nested" })).toEqual([]);
  });

  it("returns nothing for a declaration with no references at all", () => {
    expect(
      launcherEnvironmentReferences({ name: "srv", command: "node", args: ["plain"], env: { A: "literal" } }),
    ).toEqual([]);
  });
});
