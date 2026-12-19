import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, copyFile, writeFile, readdir, realpath } from "node:fs/promises";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { assertNoOutwardLinks } from "./outward-links.mjs";

register(new URL("../../scripts/ts-resolve-hook.mjs", import.meta.url));
const { checkHarnessLaunch, launchHarness } = await import("../../scripts/harness-launch.mjs");
const effect = process.argv[2] ?? "observe";
// An override is a file to start: checked as every harness launch is
// (scripts/harness-launch.mjs) before anything is written or started.
const checkedOverride = process.env.HKN_OPENCODE_BINARY
  ? checkHarnessLaunch("opencode", process.env.HKN_OPENCODE_BINARY)
  : undefined;
const artifactDir = process.env.HKN_CAPTURE_ROOT ?? process.env.HKN_PLAYBACK_ARTIFACT_DIR ?? tmpdir();
await mkdir(artifactDir, { recursive: true });
// A fresh run folder under the caller's root, every time: nothing an earlier run left is read, packed or installed, and nothing the caller placed is touched.
const root = await mkdtemp(join(await realpath(artifactDir), "hooknostic-v2-"));
await mkdir(root, { recursive: true });
// A root may hold links anyone left, or a file with a second name outside it:
// refused before anything is written, and again before each phase that starts
// a child (outward-links.mjs). A fresh root starts with none; this also
// catches one made while the run goes on.
assertNoOutwardLinks(root);
// A case root is single-use: one that already holds any name this run would
// create is refused, and nothing in it is deleted or changed (run-files.mjs).
// What a caller placed at other names is left as it is.
const { appendOutput, CAPTURE_DIR, OUTPUT_PHASES, SINKS, startRun, writeOutput, writeOwned } = await import("./run-files.mjs");
const { ownFolder } = startRun(root, effect);
// The modes added for plugin routes (approval, prompt-context and each route-*
// mode) also check every child they start against the launch, with what that
// one start adds (launch, below).
const routeMode = effect === "approval" || effect === "prompt-context" || effect.startsWith("route-");
console.log(JSON.stringify({ root, effect }));
const { createPlaybackDiagnostics } = await import("../../packages/cli/test/playback-diagnostics.ts");
const diagnostics = createPlaybackDiagnostics(root, effect, {
  write: (name, data) => writeOutput(root, name, data),
  append: (name, data) => appendOutput(root, name, data),
});
process.on("uncaughtExceptionMonitor", error => diagnostics.fail(error));
const {
  startModelPlayback,
  buildPlaybackArtifact,
  runProcess,
  resolveNativeExecutable,
  playbackQuiet,
  playbackLaunch,
  launchEnvironment,
  assertPlaybackLaunch,
  profileReadLimit,
  packageToolLaunch,
  packageToolSettings,
} = await diagnostics.run(
  "load-playback-helpers", () => import("../../packages/cli/test/harness-playback.ts"),
);
async function runCaptureProcess(phase, command, args, options, { harness = false } = {}) {
  // Its output log is one the fresh-root check knows (run-files.mjs).
  if (!OUTPUT_PHASES.includes(phase)) throw new Error(`${phase} is not one of run-files.mjs's OUTPUT_PHASES`);
  assertNoOutwardLinks(root);
  return diagnostics.run(phase, async () => {
    // A harness launch is decided here, after the walk above and the phase
    // record, immediately before the spawn (scripts/harness-launch.mjs).
    const launch = harness ? launchHarness(command, args) : { command, args };
    const result = await runProcess(launch.command, launch.args, {
      ...options,
      onOutput: (stream, chunk) => diagnostics.output(phase, stream, chunk),
    });
    if (result.code !== 0) throw new Error(`${command} exited ${result.code}\n${result.stdout}${result.stderr}`);
    return result;
  }, { command, args, cwd: options.cwd });
}
// A package step's environment (npm, pnpm): a checked launch beside the project
// with npm's and pnpm's inherited settings dropped and only what the step needs
// set back (packageToolSettings: npm's cache for npm, nothing for pnpm).
function packageStepEnv(tool, cwd) {
  const launch = packageToolLaunch(project, tool, [root]);
  const { env, expected } = launchEnvironment(launch, packageToolSettings(tool));
  assertPlaybackLaunch(launch, cwd, env, expected, root);
  return env;
}
// The native tool set can depend on the model id (a GPT-like id swaps edit/write
// for apply_patch on v1), so a capture may ask for a different one.
const modelId = process.env.HKN_MODEL_ID ?? "hooknostic-playback";
// Every folder the run creates in the root is claimed as it is created
// (run-files.mjs, ownFolder): one that appeared after the check is refused.
const project = ownFolder("project");
diagnostics.start("prepare-project");
// HKN_REMOTE_MCP_ERA=modern makes the remote peer a 2026-07-28 server (remote-mcp.mjs).
const remote = effect.endsWith("-oauth") ? await (await import("./oauth-mcp.mjs")).startOAuthMcp() : effect.includes("remote") ? await (await import("./remote-mcp.mjs")).startRemoteMcp({ era: process.env.HKN_REMOTE_MCP_ERA ?? "legacy" }) : undefined;
const remoteServers = remote ? Object.fromEntries(["http"].map(type => [type, {
  type: type === "http" ? "streamable-http" : "sse",
  url: remote.url + "/" + ((effect === "project-remote" || effect === "project-oauth") ? "${HKN_REMOTE_PATH:-http}" : type),
  headers: { "x-hooknostic": (effect === "project-remote" || effect === "project-oauth") ? "${HKN_REMOTE_HEADER:-remote-default}" : "${HKN_REMOTE_HEADER}" },
}])) : undefined;
await mkdir(join(project, ".opencode/plugins"), { recursive: true });
await copyFile(new URL("capture.js", import.meta.url), join(project, ".opencode/plugins/capture.js"));
// ../opencode-v2-routes: a probe plugin for the newer plugin routes, steered by
// a control file. The `run` variants (with and without --auto) get theirs here.
const route = effect.startsWith("route-");
const routeRun = effect === "route-assert-run" || effect === "route-assert-run-manual";
if (route) {
  await copyFile(new URL("../opencode-v2-routes/routes-probe.js", import.meta.url), join(project, ".opencode/plugins/routes-probe.js"));
  writeOutput(root, "route-control.json", JSON.stringify(routeRun ? { assert: {}, forceAsk: true } : {}));
}
const serverProbe = Buffer.concat([
  Buffer.from(
    'import { writeFileSync as recordStartup } from "node:fs";\nrecordStartup(new URL("./startup.json", import.meta.url), JSON.stringify({ cwd: process.cwd(), marker: process.env.HKN_MCP_ENV, root: process.env.HKN_MCP_ROOT }));\n',
  ),
  Buffer.from(
    (await readFile(new URL("../../packages/cli/test/mcp-fixture-server.mjs", import.meta.url), "utf8")).replace(
      /^#!.*\n/,
      "",
    ),
  ),
]);
// The two projected-server modes need a second witness file, so the two probes
// are told apart by which record exists rather than by which port answered.
const otherProbe = Buffer.from(
  serverProbe
    .toString("utf8")
    .replace('new URL("./startup.json", import.meta.url)', 'new URL("./startup-other.json", import.meta.url)'),
);
const twoServers = effect === "project-components-host-disabled" || effect === "project-components-host-enabled";
// README, "bash and cwd repair": a model call to `bash`, and a shell call with
// `cwd`, through project wiring (`alias`), a `kind: "shell"` matcher
// (`alias-match`) and a packed hooks-only package (`package-hooks-alias`);
// `alias-plugin-bash` adds a plugin's own `bash` tool, which the repair leaves.
const alias = ["alias", "alias-match", "package-hooks-alias", "alias-plugin-bash"].includes(effect);
// README, "Shell timeouts and background commands".
const shellBackground = effect === "shell-background";
const hooksOnlyPackage = effect === "package-hooks" || effect === "package-hooks-alias";
let packagePath, registry;
diagnostics.complete("prepare-project");
if (effect === "notifications") {
  diagnostics.start("prepare-notification-package");
  packagePath = join(project, "notification-probe");
  await mkdir(packagePath);
  await writeFile(join(packagePath, "package.json"), JSON.stringify({ name: "hooknostic-notification-probe", type: "module", exports: { ".": "./index.js", "./tui": "./tui.js" } }));
  await copyFile(new URL("notification-server.js", import.meta.url), join(packagePath, "index.js"));
  await copyFile(new URL("notification-rpc.js", import.meta.url), join(packagePath, "rpc.js"));
  await copyFile(new URL("notification-tui.js", import.meta.url), join(packagePath, "tui.js"));
  diagnostics.complete("prepare-notification-package");
}
if (
  effect === "artifact" ||
  alias ||
  shellBackground ||
  effect === "results" ||
  effect.startsWith("subagent") ||
  effect === "tools" ||
  effect.startsWith("mcp-") ||
  effect === "lifecycle" ||
  effect.startsWith("provider-") ||
  effect.startsWith("sessions") ||
  effect.startsWith("decline") ||
  effect === "codemode-ask" ||
  effect === "approval" ||
  effect === "prompt-context" ||
  effect === "stop" ||
  effect === "project-components" ||
  effect === "project-components-host-disabled" ||
  effect === "project-components-host-enabled" ||
  (effect === "project-remote" || effect === "project-oauth") ||
  effect.startsWith("package")
) {
  diagnostics.start("resolve-adapter");
  const { opencodeAdapter, opencodeV2Harness } = await import("../../packages/adapter-opencode/src/index.ts");
  const { resolveTargetAdapter, resolveAgentPluginProjection } = await import("../../packages/core/src/index.ts");
  const target = {
    id: "opencode",
    // A cell first claimed above the reference build (approval: 2.0.29) is
    // built for the build under test; HKN_TARGET_VERSION names it.
    version: process.env.HKN_TARGET_VERSION ?? opencodeV2Harness.referenceVersion,
    delivery: effect.startsWith("package") ? "package" : "project",
    output: ".",
    npmName: "@hooknostic-probe/v2",
  };
  const adapter = resolveTargetAdapter(opencodeAdapter(), target).adapter;
  const output = effect.startsWith("package") ? ownFolder("package-source") : project;
  diagnostics.complete("resolve-adapter");
  let components;
  if (effect === "project-components" || twoServers || (effect === "project-remote" || effect === "project-oauth")) {
    diagnostics.start("load-project-components");
    const { loadProjectComponents } = await import("../../packages/agent-plugin/src/index.ts");
    await mkdir(join(project, "portable/skills/greet"), { recursive: true });
    await writeFile(
      join(project, "portable/skills/greet/SKILL.md"),
      "---\nname: greet\ndescription: Generated skill probe\n---\nGreet the user.\n",
    );
    await writeFile(join(project, "portable/server.mjs"), serverProbe);
    if (twoServers) await writeFile(join(project, "portable/server-other.mjs"), otherProbe);
    await writeFile(
      join(project, "portable/mcp.json"),
      JSON.stringify({
        $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
        mcpServers: {
          ...(remoteServers ?? {
          greeter: {
            type: "stdio",
            command: "node",
            args: ["${PLUGIN_ROOT}/server.mjs"],
            env: { HKN_MCP_ENV: "${HKN_MISSING_PROBE_ENV:-project-marker}", HKN_MCP_ROOT: "${PLUGIN_ROOT}" },
            cwd: "${PLUGIN_ROOT}",
          },
          ...(twoServers ? {
            other: {
              type: "stdio",
              command: "node",
              args: ["${PLUGIN_ROOT}/server-other.mjs"],
              env: { HKN_MCP_ENV: "${HKN_MISSING_PROBE_ENV:-project-marker}", HKN_MCP_ROOT: "${PLUGIN_ROOT}" },
              cwd: "${PLUGIN_ROOT}",
            },
          } : {}),
          }),
          ...(remote ? { missing: { type: "streamable-http", url: remote.url + "/missing", headers: { "x-missing": "${HKN_MISSING_REMOTE_HEADER}" } } } : {}),
        },
      }),
    );
    const loaded = await loadProjectComponents({
      skills: [join(project, "portable/skills")],
      mcp: join(project, "portable/mcp.json"),
    });
    if (loaded.issues.length) throw new Error(JSON.stringify(loaded.issues));
    components = loaded.source;
    diagnostics.complete("load-project-components");
  }
  await diagnostics.run("build-artifact", () => buildPlaybackArtifact(adapter, output, {
    delivery: target.delivery,
    ...(process.env.HKN_TARGET_VERSION ? { version: process.env.HKN_TARGET_VERSION } : {}),
    ...(components ? { project: true, components, componentOptions: { mcpStartupTimeoutMs: { greeter: 10000 } } } : {}),
    ...(effect === "alias-match" ? { shellMatch: true } : {}),
  }));
  if (effect.startsWith("mcp-")) await diagnostics.run("build-mcp-guard", async () => (await import("../opencode-v2-mcp/build-guard.mjs")).buildGuard(adapter, output));
  if (effect === "results") await diagnostics.run("build-results", async () => (await import("./build-results.mjs")).buildResults(adapter, output));
  if (effect.startsWith("package") && !hooksOnlyPackage) {
    diagnostics.start("load-agent-plugin");
    const { loadAgentPlugin } = await import("../../packages/agent-plugin/src/index.ts");
    const source = await loadAgentPlugin({
      root: fileURLToPath(new URL("../../examples/agent-plugin", import.meta.url)),
      exclude: [".claude-plugin/**", ".agents/plugins/**", "build/**", "runtime/**"],
    });
    diagnostics.complete("load-agent-plugin");
    diagnostics.start("project-package");
    const serverFile = source.package.files.find((file) => file.path === "src/greet-mcp.mjs");
    serverFile.contents = new Uint8Array(serverProbe);
    // The example bundles MCP at build time; this capture substitutes its own
    // dependency-free server, so redirect the declaration with the file.
    source.package.mcp.mcpServers.greeter.args = ["${PLUGIN_ROOT}/src/greet-mcp.mjs"];
    source.package.mcp.mcpServers.greeter.env = { HKN_MCP_ENV: "package-marker", HKN_MCP_ROOT: "${PLUGIN_ROOT}" };
    source.package.mcp.mcpServers.greeter.cwd = "${PLUGIN_ROOT}/src";
    if (remote) source.package.mcp.mcpServers = remoteServers;
    const hookArtifacts =
      effect === "package-components"
        ? []
        : await Promise.all(
            ["hooknostic.js", "index.js", "package.json"].map(async (path) => ({
              path,
              contents: await readFile(join(output, path), "utf8"),
            })),
          );
    const plan = await adapter.agentPluginProjector.project(source.package, {
      target,
      hookArtifacts,
      onUnsupported: "error",
      support: resolveAgentPluginProjection(target, adapter.agentPluginProjector).matrix,
    });
    for (const file of plan.files) {
      await mkdir(join(output, file.path, ".."), { recursive: true });
      await writeFile(join(output, file.path), file.contents);
    }
    diagnostics.complete("project-package");
  }
  if (effect.startsWith("package")) {
    // Into a folder this run creates, so the archive is the one it packed,
    // never another in the root.
    // Short: the run folder is already a level below the caller's root, and
    // pnpm cannot write a tarball whose path passes Windows' MAX_PATH.
    const packed = ownFolder(`packed-${randomUUID().replaceAll("-", "").slice(0, 12)}`);
    await runCaptureProcess("pnpm-pack", "pnpm", ["pack", "--pack-destination", packed], { cwd: output, env: packageStepEnv("pnpm", output) });
    const archives = (await readdir(packed)).filter((name) => name.endsWith(".tgz"));
    if (archives.length !== 1) throw new Error(`pnpm pack left ${archives.length} archives in ${packed}, not one`);
    const tarball = join(packed, archives[0]);
    const manifest = JSON.parse(await readFile(join(output, "package.json"), "utf8"));
    if (effect === "package-registry") {
      registry = await (await import("./registry.mjs")).startRegistry(manifest, await readFile(tarball));
      packagePath = `${manifest.name}@${manifest.version}`;
    } else {
      const installed = ownFolder("relocated");
      await writeFile(join(installed, "package.json"), JSON.stringify({ private: true }));
      await runCaptureProcess(
        "npm-install",
        "npm",
        ["install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund", tarball],
        { cwd: installed, env: packageStepEnv("npm", installed) },
      );
      packagePath = join(installed, "node_modules", manifest.name);
    }
  }
}
diagnostics.start("prepare-native-config");
// The patch probe updates a file that must already exist.
if (effect === "tools-patch") await writeFile(join(project, "probe.txt"), "hooknostic-before-edit\n");
if (alias) await mkdir(join(project, "working directory"), { recursive: true });
// README, "Code Mode call ids and permission prompts": the MCP fixture and the
// custom tool beside it, as the mcp- drives have them, with the calls logged.
const codemode = effect === "codemode-ask";
if (effect === "components" || effect === "tools" || effect.startsWith("mcp-") || codemode) {
  await mkdir(join(project, "working directory"), { recursive: true });
  for (const dir of [".agents/skills/native", "injected"]) {
    await mkdir(join(project, dir), { recursive: true });
    await writeFile(
      join(project, dir, "SKILL.md"),
      "---\nname: hooknostic-native\ndescription: Native probe\n---\nProbe content.\n",
    );
  }
  await copyFile(
    new URL("../../packages/cli/test/mcp-fixture-server.mjs", import.meta.url),
    join(project, "server.mjs"),
  );
  if (effect.startsWith("mcp-") || codemode) {
    const server = await readFile(join(project, "server.mjs"), "utf8");
    await writeFile(join(project, "server.mjs"), server
      .replace('import { createInterface }', 'import { appendFileSync } from "node:fs";\nimport { createInterface }')
      .replace('case "tools/call":', 'case "tools/call":\n      appendFileSync(process.env.HKN_MCP_CALLS, JSON.stringify(request) + "\\n");'));
  }
}
const model = effect.startsWith("sessions") || effect.startsWith("decline") || effect === "approval" || effect === "prompt-context" || route || effect === "stop" || effect === "nested" ? await (await import("./session-model.mjs")).startSessionModel() : effect === "tools" || effect === "tools-patch" || effect.startsWith("mcp-") || remote || effect.startsWith("results") || effect.startsWith("subagent") || alias || codemode || shellBackground
  ? await (await import("./tool-model.mjs")).startToolModel(project, effect.startsWith("mcp-"), remote ? effect : false, alias ? "alias" : codemode ? "codemode" : shellBackground ? "shell-background" : effect.startsWith("subagent") ? effect : effect === "tools-patch" ? "patch" : effect.startsWith("results"), join(root, "captured"))
  : await startModelPlayback(effect === "provider-anthropic" ? "anthropic-messages" : effect === "provider-responses" ? "openai-responses" : "openai-chat", effect === "fail" ? "fail" : "rewrite", effect === "lifecycle" || effect.startsWith("provider-") ? [
      { kind: "tool", disposition: "rewrite" },
      { kind: "text", text: "## Objective\n- Exercise offline hooks.\n## Requirements\n- Use the loopback model.\n## Decisions\n- Keep the probe isolated.\n## Work State\n### Completed\n- Ran the shell probe.\n### Active\n- None.\n### Blocked\n- None.\n## Next Move\n1. Finish the probe.\n## Relevant Files\n- hooknostic-tool.txt\n## Important Context\n- hooknostic-valid-compaction-summary" },
    ] : undefined);
await writeFile(
  join(project, "opencode.json"),
  JSON.stringify({
    ...(packagePath ? { plugins: [packagePath] } : {}),
    model: `playback/${modelId}`,
    providers: {
      playback: {
        name: "Playback",
        env: ["HKN_PLAYBACK_KEY"],
        package: effect === "provider-anthropic" ? "@opencode/ai/providers/anthropic" : effect === "provider-responses" ? "@opencode/ai/providers/openai" : "@opencode/ai/providers/openai-compatible",
        settings: { baseURL: model.baseUrl + "/v1", ...(effect === "provider-responses" ? { transport: "http" } : {}) },
        models: { [modelId]: { name: "Playback", limit: { context: 128000, output: 4096 } } },
      },
    },
  }),
);
// The drive's settings; its environment is a launch's (scripts/isolated-launch.mjs),
// built from them below.
const settings = {
  PWD: project,
  HKN_NODE_BINARY: process.execPath,
  HKN_CAPTURE_DIR: join(root, CAPTURE_DIR),
  HKN_PROBE_EFFECT: effect,
  HKN_PLAYBACK_KEY: "local-playback",
  // The harness-side sinks, from the table the fresh-root check reads (run-files.mjs).
  ...Object.fromEntries(Object.entries(SINKS).map(([name, file]) => [name, join(root, file)])),
  HKN_MCP_GUARD: effect === "mcp-block" ? "block" : "allow",
  HKN_ROUTE_CONTROL: join(root, "route-control.json"),
  ...(remote ? { HKN_REMOTE_ORIGIN: remote.url, HKN_REMOTE_HEADER: "remote-expanded" } : {}),
};
if (registry) {
  writeOwned(root, ".npmrc", `registry=${registry.baseUrl}/\n`);
  settings.npm_config_registry = registry.baseUrl + "/";
  settings.npm_config_userconfig = join(root, ".npmrc");
  settings.npm_config_cache = ownFolder("npm-cache");
}
// The drive's own OpenCode settings, set after the launch removes the host's:
// no model catalog fetch and no update check (.capture/network-egress).
Object.assign(settings, playbackQuiet.opencodeV2Env);
// A host layer that switches one projected server off (or leaves it on at its
// own address).
if (twoServers) {
  settings.OPENCODE_CONFIG_CONTENT = JSON.stringify({
    $schema: "https://opencode.ai/config.json",
    mcp: {
      greeter: {
        type: "remote",
        url: `http://127.0.0.1:9/${effect === "project-components-host-disabled" ? "host-disabled" : "host-replaced"}`,
        enabled: effect === "project-components-host-enabled",
      },
    },
  });
}
// The launch: HOME and the XDG folders in the root, where the checks below read
// them, and application data, temp and git's global config in the project's
// case folder beside it. Credentials, every harness's and host's settings
// (OPENCODE*, in every spelling a Windows child reads), GIT_*, NODE_*, XDG_* and
// proxies are removed before the settings go in. Every harness process below
// inherits this env: `run` here, `serve --stdio` in lifecycle.mjs and
// nested.mjs, and the TUI in notification-drive.mjs.
const launch = playbackLaunch(project, "opencode", {
  set: {
    HOME: root,
    USERPROFILE: root,
    // Claimed as they are created, and checked at exit (run-files.mjs, ownFolder).
    XDG_DATA_HOME: ownFolder("data"),
    XDG_CONFIG_HOME: ownFolder("config"),
    XDG_CACHE_HOME: ownFolder("cache"),
    XDG_STATE_HOME: ownFolder("state"),
  },
  roots: [root],
  // The route modes also remove an enclosing agent session's AGENT marker and
  // npm's settings, which can locate a user .npmrc: these modes run no npm.
  ...(routeMode ? { drop: ["AGENT", /^npm_/i] } : {}),
});
const { env, expected: launchValues } = launchEnvironment(launch, settings);
assertPlaybackLaunch(launch, project, env, launchValues);
/**
 * In a route mode, throws unless a child may start in `cwd` (inside
 * `workRoot`) with `childEnv`: the launch's values plus `added`, what that one
 * start sets on top, such as the server's password. The other modes rely on
 * the check above, as before.
 */
const checkStart = (cwd, childEnv, added = {}, workRoot = project) => {
  if (routeMode) assertPlaybackLaunch(launch, cwd, childEnv, { ...launchValues, ...added }, workRoot);
};
// What the launch cannot redirect (docs/testing.md), in this run's own output.
const profileLimit = profileReadLimit("opencode-v2", project);
if (profileLimit !== undefined) console.log(`[playback] ${profileLimit}`);
// glob and grep run ripgrep, which the harness otherwise downloads into this
// run's fresh cache every time; that bootstrap flaked on Windows (#264). Seed a
// pinned, verified copy where it looks before downloading, and prove after the
// run that it did not download (README, "ripgrep pre-seed").
const ripgrep =
  effect === "tools"
    ? await diagnostics.run("seed-ripgrep", async () => (await import("./ripgrep.mjs")).seedRipgrep(env.XDG_CACHE_HOME))
    : undefined;
// Without a seed record the post-run check would be skipped and a harness
// download could pass unnoticed: refuse to run the tools drive without one.
if (effect === "tools" && !ripgrep?.seeded)
  await diagnostics.run("seed-ripgrep", async () => {
    throw new Error("ripgrep pre-seed failed: the tools drive produced no seed record");
  });
if (ripgrep) diagnostics.snapshot("ripgrep.json", ripgrep);
diagnostics.complete("prepare-native-config");
// Save loopback observations while the harness runs, before an outer timeout can kill this process.
function snapshotRequests() {
  diagnostics.snapshot("model.json", { requests: model.requests, errors: model.errors });
  if (remote) diagnostics.snapshot("remote.json", remote.requests);
  if (registry) diagnostics.snapshot("registry.json", registry.requests);
}
snapshotRequests();
const snapshotTimer = setInterval(snapshotRequests, 1000);
snapshotTimer.unref();
diagnostics.start("resolve-native-binary");
// The override as resolved and checked above, never read again.
let executable = checkedOverride ?? "opencode";
if (process.platform === "win32" && checkedOverride === undefined) {
  // Run the build the playback test's own `opencode --version` check sees: the
  // native executable behind what runProcess("opencode") launches. The npm
  // global root can hold a different build than an isolated install earlier
  // on PATH (#151); it is only the fallback when PATH has no opencode at all.
  const native = await diagnostics.run("native-lookup", () => resolveNativeExecutable("opencode", env, project));
  // No fallback to npm's global root: inside the launch, npm derives that root
  // from the launch's own APPDATA, so it would name a folder the launch made,
  // and asking it from outside would be a child with the account's settings.
  if (!native) throw new Error("no opencode on PATH: set HKN_OPENCODE_BINARY to the native executable under test");
  executable = native;
}
// The exact file every launch below starts, checked before the first of them
// (scripts/harness-launch.mjs): its --version, and every mode's sessions.
executable = checkedOverride ?? checkHarnessLaunch("opencode", executable, { env, cwd: project });
if (process.env.HOOKNOSTIC_PLAYBACK === "opencode-v2") {
  // Playback assertions are keyed to one build; a different binary must fail
  // here rather than as a misleading behavior assertion (issue #151).
  const { opencodeV2Harness } = await import("../../packages/adapter-opencode/src/index.ts");
  const expected = `opencode v${process.env.HOOKNOSTIC_PLAYBACK_VERSION ?? opencodeV2Harness.referenceVersion}`;
  checkStart(project, env);
  const reported = (await runCaptureProcess("native-version", executable, ["--version"], { cwd: project, env }, { harness: true })).stdout.trim();
  if (reported !== expected) throw new Error(`opencode-v2 playback binary mismatch: ${executable} reports "${reported}", expected "${expected}"; set HKN_OPENCODE_BINARY to the intended build`);
}
diagnostics.complete("resolve-native-binary");
if (effect === "nested") {
  const { opencodeAdapter, opencodeV2Harness } = await import("../../packages/adapter-opencode/src/index.ts");
  const { resolveTargetAdapter } = await import("../../packages/core/src/index.ts");
  const target = { id: "opencode", version: opencodeV2Harness.referenceVersion, delivery: "project", output: "." };
  const adapter = resolveTargetAdapter(opencodeAdapter(), target).adapter;
  const build = (dir, label) => buildPlaybackArtifact(adapter, dir, { delivery: "project", project: true, label });
  assertNoOutwardLinks(root);
  try { await diagnostics.run("native-nested", async () => (await import("./nested.mjs")).driveNested({ executable, root, project, env, build })); }
  finally { clearInterval(snapshotTimer); snapshotRequests(); await model.close(); }
  process.exit(0);
}
if (effect === "route-form-tui" || effect === "route-approval-tui") {
  // ../opencode-v2-routes/tui-probe.mjs: the real TUI. A form created at the
  // prompt hook (with --auto), or the probe's forced approval of the model's
  // shell call (without --auto, which would approve it unasked).
  const form = effect === "route-form-tui";
  const marker = form ? "hooknostic-form-notice" : "hooknostic-approval-reason-marker";
  writeOutput(root, "route-control.json", JSON.stringify(form
    ? { form: { create: "prompt", title: marker, fields: [{ key: "ack", type: "string", title: "Acknowledge", required: false }] } }
    : { assert: { metadata: { reason: marker } }, forceAsk: true }));
  model.setMode(form ? "text" : "tool");
  // The shared PTY host and the TUI it starts run in the project with the launch's environment.
  assertNoOutwardLinks(root);
  checkStart(project, env);
  try {
    const outcome = await diagnostics.run("native-tui", async () => (await import("../opencode-v2-routes/tui-probe.mjs")).driveTui({
      executable, root, project, env,
      args: form ? ["--standalone", "--auto"] : ["--standalone"],
      prompt: form ? "Say anything." : "Run the shell probe, then stop.",
      markers: form ? [marker, "Acknowledge"] : ["hooknostic-approval", marker, "permission-executed.txt"],
      // Escape: dismiss or reject whatever is on screen.
      keys: ["\x1b"],
      // The transcripts, as files this run creates (run-files.mjs).
      write: async (name, data) => writeOutput(root, name, data),
    }));
    writeOutput(root, "tui.json", JSON.stringify({ ...outcome, requests: model.requests }, null, 2));
    console.log(JSON.stringify({ tui: { ...outcome, screens: undefined } }));
  } finally { clearInterval(snapshotTimer); snapshotRequests(); await model.close(); }
  process.exit(0);
}
if (effect === "notifications") {
  assertNoOutwardLinks(root);
  try { await diagnostics.run("native-notifications", async () => (await import("./notification-drive.mjs")).driveNotifications({ executable, root, project, env })); }
  finally { clearInterval(snapshotTimer); snapshotRequests(); await model.close(); }
  if (model.requests.length) throw new Error("Notification probe made a model request");
  process.exit(0);
}
if (effect === "lifecycle" || effect.startsWith("sessions") || effect.startsWith("decline") || codemode || effect === "approval" || effect === "prompt-context" || (route && !routeRun) || effect === "stop" || effect.startsWith("provider-") || effect.endsWith("-oauth") || effect.startsWith("subagent-reload") || effect === "subagent-api-child") {
  const { driveLifecycle } = await import("./lifecycle.mjs");
  assertNoOutwardLinks(root);
  try {
    await diagnostics.run("native-lifecycle", () =>
      driveLifecycle({ executable, root, project, env, model, remote, ...(routeMode ? { launch: checkStart } : {}) }),
    );
  } finally {
    clearInterval(snapshotTimer);
    snapshotRequests();
    await model.close();
    if (remote) writeOutput(root, "remote.json", JSON.stringify({ requests: remote.requests, errors: remote.errors }, null, 2));
    await remote?.close();
  }
  process.exit(0);
}
assertNoOutwardLinks(root);
diagnostics.start("native-run", { command: executable, cwd: project });
checkStart(project, env);
// Checked again and decided immediately before the spawn: a real harness
// starts as given; a registered test stand-in, still the file registered,
// with its prefix (scripts/harness-launch.mjs, launchHarness).
const nativeRun = launchHarness(executable, ["run", "--standalone", ...(effect === "route-assert-run-manual" ? [] : ["--auto"]), "--format", "json", "Use the shell once to create hooknostic-tool.txt, then stop."]);
const child = spawn(
  nativeRun.command,
  nativeRun.args,
  {
    cwd: project,
    env,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  },
);
let stdout = "",
  stderr = "";
child.stdout?.on("data", (chunk) => {
  stdout += chunk;
  diagnostics.output("native-run", "stdout", String(chunk));
});
child.stderr?.on("data", (chunk) => {
  stderr += chunk;
  diagnostics.output("native-run", "stderr", String(chunk));
});
const timeout = setTimeout(() => child.kill(), 90000);
try {
  const code = await new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("exit", resolve);
  });
  diagnostics.complete("native-run", { code });
  diagnostics.start("write-results");
  process.exitCode = code === 0 ? 0 : 1;
  if (effect === "project-components" || ["package", "package-components"].includes(effect)) {
    const startup = packagePath
      ? join(packagePath, "package/src/startup.json")
      : join(project, "portable/startup.json");
    // Written, not copied: into the file the run created, which keeps its id.
    writeOutput(root, "mcp-startup.json", await readFile(startup));
  }
  writeOutput(root, "result.json", JSON.stringify({ code, stdout, stderr, requests: model.requests, errors: model.errors }, null, 2));
  if (registry) writeOutput(root, "registry.json", JSON.stringify(registry.requests, null, 2));
  if (remote) writeOutput(root, "remote.json", JSON.stringify(remote.requests, null, 2));
  const captured = (await readFile(join(root, "captured/events.jsonl"), "utf8").catch(() => ""))
    .trim()
    .split("\n")
    .filter(Boolean)
    .map(JSON.parse);
  if (registry) {
    const skill = captured.find(row => row.hook === "skills")?.event.find(skill => skill.id === "combined-example/greet");
    if (!skill) throw new Error("Registry package skill was not registered");
    writeOutput(root, "mcp-startup.json", await readFile(join(skill.path, "../../../src/startup.json")));
  }
  console.log(
    JSON.stringify({
      code,
      stderr: stderr.slice(-1500),
      requests: model.requests.length,
      errors: model.errors,
      hooks: [...new Set(captured.map((e) => (e.hook === "event" ? e.event.type : e.hook)))],
      original: await readFile(join(project, "hooknostic-tool.txt"), "utf8").catch(() => null),
      rewritten: await readFile(join(project, "hooknostic-rewritten.txt"), "utf8").catch(() => null),
      contextRequests: model.requests.filter((r) => JSON.stringify(r).includes("hooknostic-v2-context-marker")).length,
      replacedOutput: model.requests.some((r) => JSON.stringify(r).includes("hooknostic-v2-replaced-output")),
      ...(shellBackground ? {
        timeoutFinished: await readFile(join(project, "timeout-finished.txt"), "utf8").catch(() => null),
        backgroundFinished: await readFile(join(project, "background-finished.txt"), "utf8").catch(() => null),
      } : {}),
      ...(alias ? {
        blockedRan: await readFile(join(project, "hooknostic-blocked.txt"), "utf8").then(() => true, () => false),
        cwdProbe: {
          project: await readFile(join(project, "cwd-probe.txt"), "utf8").catch(() => null),
          workingDirectory: await readFile(join(project, "working directory", "cwd-probe.txt"), "utf8").catch(() => null),
        },
      } : {}),
    }),
  );
  diagnostics.complete("write-results");
  // A harness that failed is reported as such (exit code, result.json), not as
  // an unverifiable log: only a completed run is checked for a download.
  if (ripgrep && code !== 0) diagnostics.snapshot("ripgrep.json", { ...ripgrep, verified: false, harnessExit: code });
  else if (ripgrep) {
    const searchPath = Object.entries(env).find(([name]) => name.toUpperCase() === "PATH")?.[1];
    const used = await diagnostics.run("verify-ripgrep-seed", async () => {
      const { searchToolsCalledAt, verifyRipgrepSeed } = await import("./ripgrep.mjs");
      return verifyRipgrepSeed(ripgrep, env.XDG_DATA_HOME, searchPath, searchToolsCalledAt(captured));
    });
    diagnostics.snapshot("ripgrep.json", { ...ripgrep, ...used, verified: true });
  }
} catch (error) {
  diagnostics.fail(error);
  throw error;
} finally {
  clearInterval(snapshotTimer);
  snapshotRequests();
  diagnostics.start("cleanup");
  clearTimeout(timeout);
  await model.close();
  await registry?.close();
  await remote?.close();
  diagnostics.complete("cleanup");
}
