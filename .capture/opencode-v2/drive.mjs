import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, copyFile, writeFile, readdir, realpath } from "node:fs/promises";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { deleteNames } from "../../scripts/environment-names.mjs";
import { canonicalPath, makeFolderInside } from "../codex-model-request/runner.mjs";
import { assertNoOutwardLinks, checkLaunch, isIsolatedMode, openCodeCase, openCodeEnvironment } from "./isolation.mjs";

register(new URL("../../scripts/ts-resolve-hook.mjs", import.meta.url));
const effect = process.argv[2] ?? "observe";
const artifactDir = process.env.HKN_PLAYBACK_ARTIFACT_DIR ?? tmpdir();
await mkdir(artifactDir, { recursive: true });
const root = process.env.HKN_CAPTURE_ROOT ?? (await mkdtemp(join(await realpath(artifactDir), "hooknostic-v2-")));
// The modes this capture added for plugin routes (approval, prompt-context and
// each route-* mode) run with scratch folders and a scrubbed environment
// (isolation.mjs): the root is refused unless absolute and free of .., and every
// folder is checked inside it by real location before any is created.
const isolated = isIsolatedMode(effect);
if (isolated) canonicalPath(root);
await mkdir(root, { recursive: true });
const project = join(root, "project");
// A reused root may hold links an earlier run or anyone left, such as
// project/.opencode/plugins or captured planted to lead elsewhere: refused before
// anything is written, and again before each child starts (launch, below).
if (isolated) assertNoOutwardLinks(root);
const caseFolders = isolated ? openCodeCase(root, project) : undefined;
console.log(JSON.stringify({ root, effect }));
const { createPlaybackDiagnostics } = await import("../../packages/cli/test/playback-diagnostics.ts");
const diagnostics = createPlaybackDiagnostics(root, effect);
process.on("uncaughtExceptionMonitor", error => diagnostics.fail(error));
const { startModelPlayback, buildPlaybackArtifact, runProcess, resolveNativeExecutable, playbackQuiet } = await diagnostics.run(
  "load-playback-helpers", () => import("../../packages/cli/test/harness-playback.ts"),
);
async function runCaptureProcess(phase, command, args, options) {
  return diagnostics.run(phase, async () => {
    const result = await runProcess(command, args, {
      ...options,
      onOutput: (stream, chunk) => diagnostics.output(phase, stream, chunk),
    });
    if (result.code !== 0) throw new Error(`${command} exited ${result.code}\n${result.stdout}${result.stderr}`);
    return result;
  }, { command, args, cwd: options.cwd });
}
// The native tool set can depend on the model id (a GPT-like id swaps edit/write
// for apply_patch on v1), so a capture may ask for a different one.
const modelId = process.env.HKN_MODEL_ID ?? "hooknostic-playback";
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
  await writeFile(join(root, "route-control.json"), JSON.stringify(routeRun ? { assert: {}, forceAsk: true } : {}));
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
  const output = effect.startsWith("package") ? join(root, "package-source") : project;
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
    await runCaptureProcess("pnpm-pack", "pnpm", ["pack", "--pack-destination", root], { cwd: output, env: process.env });
    const tarball = (await readdir(root)).find((name) => name.endsWith(".tgz"));
    const manifest = JSON.parse(await readFile(join(output, "package.json"), "utf8"));
    if (effect === "package-registry") {
      registry = await (await import("./registry.mjs")).startRegistry(manifest, await readFile(join(root, tarball)));
      packagePath = `${manifest.name}@${manifest.version}`;
    } else {
      const installed = join(root, "relocated");
      await mkdir(installed);
      await writeFile(join(installed, "package.json"), JSON.stringify({ private: true }));
      await runCaptureProcess(
        "npm-install",
        "npm",
        ["install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund", join(root, tarball)],
        { cwd: installed, env: process.env },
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
// The drive's own settings, which every mode's harness gets.
const driveSettings = {
  PWD: project,
  HKN_NODE_BINARY: process.execPath,
  HKN_CAPTURE_DIR: join(root, "captured"),
  HKN_PROBE_EFFECT: effect,
  HOOKNOSTIC_PLAYBACK_TRACE: join(root, "trace.jsonl"),
  HKN_PLAYBACK_KEY: "local-playback",
  HKN_MCP_CALLS: join(root, "mcp-calls.jsonl"),
  HKN_RESULTS_TRACE: join(root, "results.jsonl"),
  HKN_NOTIFICATION_TRACE: join(root, "notifications.jsonl"),
  HKN_MCP_GUARD_TRACE: join(root, "guard.jsonl"),
  HKN_MCP_GUARD: effect === "mcp-block" ? "block" : "allow",
  HKN_ROUTE_CONTROL: join(root, "route-control.json"),
  ...(remote ? { HKN_REMOTE_ORIGIN: remote.url, HKN_REMOTE_HEADER: "remote-expanded" } : {}),
};
// An isolated mode's values: its scratch folders, the drive's settings, and no
// model catalog fetch or update check (.capture/network-egress). Every child it
// starts must carry exactly these (checkLaunch, below).
const caseValues = isolated ? { ...caseFolders, ...driveSettings, ...playbackQuiet.opencodeV2Env } : undefined;
const env = isolated ? openCodeEnvironment(process.env, caseValues) : {
  ...process.env,
  HOME: root,
  USERPROFILE: root,
  ...driveSettings,
  XDG_DATA_HOME: join(root, "data"),
  XDG_CONFIG_HOME: join(root, "config"),
  XDG_CACHE_HOME: join(root, "cache"),
  XDG_STATE_HOME: join(root, "state"),
};
/**
 * In an isolated mode, throws unless a child may start in `cwd` with
 * `childEnv`: `added` names what that one launch sets beyond the case's values.
 * The other modes start children as they always have.
 */
const launch = (cwd, childEnv, added = {}) => {
  if (!isolated) return;
  assertNoOutwardLinks(root);
  checkLaunch({ cwd, env: childEnv, root, values: caseValues, added });
};
if (registry) {
  await writeFile(join(root, ".npmrc"), `registry=${registry.baseUrl}/\n`);
  env.npm_config_registry = registry.baseUrl + "/";
  env.NPM_CONFIG_REGISTRY = registry.baseUrl + "/";
  env.npm_config_userconfig = join(root, ".npmrc");
  env.npm_config_cache = join(root, "npm-cache");
}
if (!isolated) {
  // Every spelling on Windows, where a child reads `Openai_Api_Key` as OPENAI_API_KEY.
  deleteNames(env, [/API_KEY|AUTH_TOKEN|SECRET|TOKEN|OPENCODE/], { except: ["HKN_PLAYBACK_KEY"] });
  // The drive's own settings, after the strip that removes the host's: no model
  // catalog fetch and no update check (.capture/network-egress). Every harness
  // process below inherits this env: `run` here, `serve --stdio` in lifecycle.mjs
  // and nested.mjs, and the TUI in notification-drive.mjs.
  Object.assign(env, playbackQuiet.opencodeV2Env);
}
// Applied after the strip, which removes every OPENCODE* name: a host layer that
// switches one projected server off (or leaves it on at its own address).
if (twoServers) {
  env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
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
let executable = process.env.HKN_OPENCODE_BINARY ?? "opencode";
if (process.platform === "win32" && !process.env.HKN_OPENCODE_BINARY) {
  // Run the build the playback test's own `opencode --version` check sees: the
  // native executable behind what runProcess("opencode") launches. The npm
  // global root can hold a different build than an isolated install earlier
  // on PATH (#151); it is only the fallback when PATH has no opencode at all.
  const native = await diagnostics.run("native-lookup", () => resolveNativeExecutable("opencode", env, project));
  if (native) executable = native;
  else {
    // An isolated mode's npm reads no user configuration (its home is scratch)
    // and is told only where global packages live: the host's npm_config_prefix,
    // or npm's Windows default under the host's APPDATA, which the scratch
    // APPDATA would otherwise replace. A location, not a credential.
    const hostPrefix =
      Object.entries(process.env).find(([name]) => name.toLowerCase() === "npm_config_prefix")?.[1] ??
      (process.env.APPDATA ? join(process.env.APPDATA, "npm") : undefined);
    const prefix = isolated && hostPrefix ? { npm_config_prefix: hostPrefix } : {};
    const npmEnv = { ...env, ...prefix };
    launch(project, npmEnv, prefix);
    const npmRoot = await runCaptureProcess("npm-root", "npm", ["root", "--global"], { cwd: project, env: npmEnv });
    executable = join(npmRoot.stdout.trim(), "@opencode/cli/bin/opencode.exe");
  }
}
if (process.env.HOOKNOSTIC_PLAYBACK === "opencode-v2") {
  // Playback assertions are keyed to one build; a different binary must fail
  // here rather than as a misleading behavior assertion (issue #151).
  const { opencodeV2Harness } = await import("../../packages/adapter-opencode/src/index.ts");
  const expected = `opencode v${process.env.HOOKNOSTIC_PLAYBACK_VERSION ?? opencodeV2Harness.referenceVersion}`;
  launch(project, env);
  const reported = (await runCaptureProcess("native-version", executable, ["--version"], { cwd: project, env })).stdout.trim();
  if (reported !== expected) throw new Error(`opencode-v2 playback binary mismatch: ${executable} reports "${reported}", expected "${expected}"; set HKN_OPENCODE_BINARY to the intended build`);
}
diagnostics.complete("resolve-native-binary");
if (effect === "nested") {
  const { opencodeAdapter, opencodeV2Harness } = await import("../../packages/adapter-opencode/src/index.ts");
  const { resolveTargetAdapter } = await import("../../packages/core/src/index.ts");
  const target = { id: "opencode", version: opencodeV2Harness.referenceVersion, delivery: "project", output: "." };
  const adapter = resolveTargetAdapter(opencodeAdapter(), target).adapter;
  const build = (dir, label) => buildPlaybackArtifact(adapter, dir, { delivery: "project", project: true, label });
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
  await writeFile(join(root, "route-control.json"), JSON.stringify(form
    ? { form: { create: "prompt", title: marker, fields: [{ key: "ack", type: "string", title: "Acknowledge", required: false }] } }
    : { assert: { metadata: { reason: marker } }, forceAsk: true }));
  model.setMode(form ? "text" : "tool");
  // The PTY host's own working folder, checked inside the case before it is
  // made; the host and the TUI start with the case's environment.
  const hostCwd = join(root, "pty-host");
  makeFolderInside(hostCwd, root);
  launch(hostCwd, env);
  launch(project, env);
  try {
    const outcome = await diagnostics.run("native-tui", async () => (await import("../opencode-v2-routes/tui-probe.mjs")).driveTui({
      executable, root, project, env, hostCwd,
      args: form ? ["--standalone", "--auto"] : ["--standalone"],
      prompt: form ? "Say anything." : "Run the shell probe, then stop.",
      markers: form ? [marker, "Acknowledge"] : ["hooknostic-approval", marker, "permission-executed.txt"],
      // Escape: dismiss or reject whatever is on screen.
      keys: ["\x1b"],
    }));
    await writeFile(join(root, "tui.json"), JSON.stringify({ ...outcome, requests: model.requests }, null, 2));
    console.log(JSON.stringify({ tui: { ...outcome, screens: undefined } }));
  } finally { clearInterval(snapshotTimer); snapshotRequests(); await model.close(); }
  process.exit(0);
}
if (effect === "notifications") {
  try { await diagnostics.run("native-notifications", async () => (await import("./notification-drive.mjs")).driveNotifications({ executable, root, project, env })); }
  finally { clearInterval(snapshotTimer); snapshotRequests(); await model.close(); }
  if (model.requests.length) throw new Error("Notification probe made a model request");
  process.exit(0);
}
if (effect === "lifecycle" || effect.startsWith("sessions") || effect.startsWith("decline") || codemode || effect === "approval" || effect === "prompt-context" || (route && !routeRun) || effect === "stop" || effect.startsWith("provider-") || effect.endsWith("-oauth") || effect.startsWith("subagent-reload") || effect === "subagent-api-child") {
  const { driveLifecycle } = await import("./lifecycle.mjs");
  try {
    await diagnostics.run("native-lifecycle", () =>
      driveLifecycle({ executable, root, project, env, model, remote, ...(isolated ? { launch } : {}) }),
    );
  } finally {
    clearInterval(snapshotTimer);
    snapshotRequests();
    await model.close();
    if (remote) await writeFile(join(root, "remote.json"), JSON.stringify({ requests: remote.requests, errors: remote.errors }, null, 2));
    await remote?.close();
  }
  process.exit(0);
}
diagnostics.start("native-run", { command: executable, cwd: project });
launch(project, env);
const child = spawn(
  executable,
  ["run", "--standalone", ...(effect === "route-assert-run-manual" ? [] : ["--auto"]), "--format", "json", "Use the shell once to create hooknostic-tool.txt, then stop."],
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
    await copyFile(startup, join(root, "mcp-startup.json"));
  }
  await writeFile(
    join(root, "result.json"),
    JSON.stringify({ code, stdout, stderr, requests: model.requests, errors: model.errors }, null, 2),
  );
  if (registry) await writeFile(join(root, "registry.json"), JSON.stringify(registry.requests, null, 2));
  if (remote) await writeFile(join(root, "remote.json"), JSON.stringify(remote.requests, null, 2));
  const captured = (await readFile(join(root, "captured/events.jsonl"), "utf8").catch(() => ""))
    .trim()
    .split("\n")
    .filter(Boolean)
    .map(JSON.parse);
  if (registry) {
    const skill = captured.find(row => row.hook === "skills")?.event.find(skill => skill.id === "combined-example/greet");
    if (!skill) throw new Error("Registry package skill was not registered");
    await copyFile(join(skill.path, "../../../src/startup.json"), join(root, "mcp-startup.json"));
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
