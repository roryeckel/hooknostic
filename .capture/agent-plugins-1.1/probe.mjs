// Does a root Agent Plugins 1.1 hooks.json actually get a prompt and affect
// the model request? Each case has its own project, homes and loopback model.
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";

import { assertNoCopilotAccount, copilotLogFindings } from "../../scripts/copilot-account-check.mjs";
import { freshRunFolder } from "../../scripts/drive-capture-session-utils.mjs";
import { assertScratchInstall, npmGlobalModules, reportProfileLimit } from "../../scripts/isolated-launch.mjs";
import { COPILOT_DROP } from "../copilot/isolation.mjs";
import { offlineIndicators } from "../copilot/stop-transcript.mjs";

const {
  values: { scratch, prefix, binary },
  positionals,
} = parseArgs({
  options: { scratch: { type: "string" }, prefix: { type: "string" }, binary: { type: "string" } },
  allowPositionals: true,
});
const [client] = positionals;
if (!scratch || !prefix || !binary || positionals.length !== 1 || !["copilot", "codex"].includes(client)) {
  throw new Error("probe.mjs copilot|codex --binary <native executable> --prefix <npm install prefix> --scratch <dir>");
}
const exe = resolve(binary);
assertScratchInstall(exe, resolve(prefix), npmGlobalModules());
register(new URL("../../scripts/ts-resolve-hook.mjs", import.meta.url));
const { playbackLaunch, playbackQuiet, runLaunched, startModelPlayback, writeCodexAccountSkillRules } =
  await import("../../packages/cli/test/harness-playback.ts");
const { bundleRuntime } = await import("../../packages/core/src/bundle.ts");
const run = freshRunFolder(resolve(scratch), `ap11-${client}`);
console.log(`scratch: ${run}`);
const copilot = client === "copilot";
const market = "ap-prompt-check";
const schema = (name, version = "1.1.0") => `https://agent-plugins.org/schemas/${version}/${name}.schema.json`;
const json = (path, data) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(data, null, 2));
};

// The tokens are generated independently of the prompt. Only the handlers
// can give them to the client. Do not pass a host's record path through.
async function makePlugin(root, name, roles, sink, results, version) {
  const dir = join(root, "export", name);
  const identity = { name, version: "1.0.0", description: "Prompt capture" };
  if (roles.length === 0) {
    // Same plugin, no hooks file or handler. Vary only the manifest identifier.
    json(join(dir, "plugin.json"), { ...identity, $schema: schema("plugin", version) });
  } else if (roles[0] === "native" && !copilot) {
    json(join(dir, ".codex-plugin/plugin.json"), { ...identity, hooks: "./hooks.json" });
    json(join(dir, "hooks.json"), {
      hooks: {
        UserPromptSubmit: [{ hooks: [{ type: "command", command: 'node "${PLUGIN_ROOT}/record.mjs" native' }] }],
      },
    });
  } else if (roles[0] === "native") {
    json(join(dir, "plugin.json"), { ...identity, $schema: schema("plugin", "1.0.0") });
    json(join(dir, "com.github.copilot/hooks/hooks.json"), {
      version: 1,
      hooks: {
        userPromptSubmitted: [{ type: "command", exec: "node", args: ["${PLUGIN_ROOT}/record.mjs", "native"] }],
      },
    });
  } else {
    json(join(dir, "plugin.json"), { ...identity, $schema: schema("plugin") });
    json(join(dir, "hooks.json"), {
      $schema: schema("hooks"),
      hooks: {
        UserPromptSubmit: roles.map((role) =>
          role === "ts"
            ? { command: "node", args: ["${PLUGIN_ROOT}/runtime/prompt.mjs", "UserPromptSubmit"] }
            : { command: "node", args: ["${PLUGIN_ROOT}/record.mjs", role, "${PLUGIN_DATA}"] },
        ),
      },
    });
  }
  if (roles.includes("ts")) {
    // A capture fixture, not a compiler target. Only the installed package
    // reaches the client; the TS source and workspace are not copied.
    const { code } = await bundleRuntime({
      resolveDir: resolve(import.meta.dirname, "../../packages/core"),
      source: readFileSync(new URL("prompt.ts", import.meta.url), "utf8"),
    });
    json(join(dir, "runtime/markers.json"), results.ts);
    writeFileSync(join(dir, "runtime/prompt.mjs"), code);
  }
  if (roles.some((role) => role !== "ts"))
    writeFileSync(
      join(dir, "record.mjs"),
      `
    import { randomUUID } from "node:crypto";
    import { existsSync, writeFileSync } from "node:fs";
    import { isAbsolute, join } from "node:path";
    const [role, dataArg] = process.argv.slice(2);
    const { PLUGIN_ROOT, PLUGIN_DATA } = process.env;
    process.stdin.setEncoding("utf8");
    let stdin = "";
    for await (const chunk of process.stdin) stdin += chunk;
    const observation = { role, stdin, cwd: process.cwd(), PLUGIN_ROOT, PLUGIN_DATA,
      dataExpanded: !!PLUGIN_DATA && dataArg === PLUGIN_DATA && isAbsolute(PLUGIN_DATA) && existsSync(PLUGIN_DATA) };
    writeFileSync(join(${JSON.stringify(sink)}, randomUUID() + ".json"), JSON.stringify(observation));
    const reply = ${JSON.stringify({ a: results.a, b: results.b })}[role];
    if (reply) process.stdout.write(JSON.stringify(reply));
  `,
    );
  const installed = join(root, "market/plugins", name);
  mkdirSync(dirname(installed), { recursive: true });
  renameSync(dir, installed);
  return installed;
}

async function drive(label, groups, deny, version = "1.1.0") {
  const root = join(run, label);
  const project = join(root, "project");
  const sink = join(root, "captured");
  mkdirSync(project, { recursive: true });
  mkdirSync(sink);
  const launch = playbackLaunch(
    project,
    client,
    copilot
      ? { own: { COPILOT_HOME: "copilot-home" }, drop: COPILOT_DROP }
      : { own: { CODEX_HOME: "codex-home", CODEX_SQLITE_HOME: "codex-sqlite" } },
  );
  const invoke = (args, extra) => runLaunched(launch, exe, args, { extra, timeoutMs: 60000 });
  const checked = async (args) => {
    const result = await invoke(args);
    if (result.code !== 0) throw new Error(`${args[0]} failed: ${result.stderr}`);
    return result.stdout.trim();
  };
  if (label === "control") console.log(await checked(["--version"]));
  const prompt = `${deny ? "Deny" : "Describe"} ${randomUUID()}`;
  const a = randomUUID(),
    b = randomUUID();
  const ts = { first: randomUUID(), last: randomUUID(), reason: randomUUID() };
  const results = {
    a: { additional_context: a },
    b: deny ? { decision: "deny", reason: b } : { additional_context: b },
    ts,
  };
  const names = groups.map((_, i) => `prompt-check-${i}`);
  const marketRoot = join(root, "market");
  const dirs = await Promise.all(groups.map((roles, i) => makePlugin(root, names[i], roles, sink, results, version)));
  if (!copilot) {
    reportProfileLimit(client, project);
    writeCodexAccountSkillRules({ codexHome: launch.values.CODEX_HOME, projectDir: project, root: launch.root });
    json(join(marketRoot, ".agents/plugins/marketplace.json"), {
      name: market,
      interface: { displayName: "Prompt probe" },
      plugins: names.map((name) => ({ name, source: { source: "local", path: `./plugins/${name}` } })),
    });
    await checked(["plugin", "marketplace", "add", marketRoot, ...playbackQuiet.codexArgs]);
    for (const name of names) {
      const install = await invoke(["plugin", "add", `${name}@${market}`, ...playbackQuiet.codexArgs]);
      json(join(root, `${name}-install.json`), install);
      if (install.code !== 0) return { label, installFailed: name, code: install.code };
    }
  }
  const server = await startModelPlayback(copilot ? "openai-chat" : "openai-responses", "rewrite", [
    { kind: "text", text: "done" },
  ]);
  try {
    const result = copilot
      ? await invoke(
          [
            "--trust-folder",
            "--disable-client-telemetry",
            "--no-auto-update",
            ...dirs.flatMap((dir) => ["--plugin-dir", dir]),
            "-p",
            prompt,
          ],
          {
            COPILOT_PROVIDER_BASE_URL: `${server.baseUrl}/v1`,
            COPILOT_PROVIDER_TYPE: "openai",
            COPILOT_PROVIDER_WIRE_API: "completions",
            COPILOT_PROVIDER_API_KEY: "hooknostic-playback",
            COPILOT_PROVIDER_MODEL_ID: "gpt-5.4",
            COPILOT_PROVIDER_WIRE_MODEL: "hooknostic-playback",
            COPILOT_PROVIDER_MAX_PROMPT_TOKENS: "128000",
            COPILOT_PROVIDER_MAX_OUTPUT_TOKENS: "8192",
          },
        )
      : await invoke([
          "exec",
          "--skip-git-repo-check",
          "--dangerously-bypass-hook-trust",
          ...playbackQuiet.codexArgs,
          "-c",
          'model="hooknostic-playback"',
          "-c",
          'model_provider="hooknostic_playback"',
          "-c",
          'model_providers.hooknostic_playback.name="Hooknostic Playback"',
          "-c",
          `model_providers.hooknostic_playback.base_url="${server.baseUrl}/v1"`,
          "-c",
          'model_providers.hooknostic_playback.wire_api="responses"',
          "-c",
          "model_providers.hooknostic_playback.requires_openai_auth=false",
          "-c",
          `projects={${JSON.stringify(project)}={trust_level="trusted"}}`,
          prompt,
        ]);
    if (copilot) {
      assertNoCopilotAccount(launch.root, label);
      const logs = copilotLogFindings(launch.root).logs.map((file) => readFileSync(join(launch.root, file), "utf8"));
      if (!offlineIndicators(logs).offlineMode) throw new Error("Discard run: missing offline-mode confirmation");
    }
    json(join(root, "session.json"), { result, prompt, results, requests: server.requests, errors: server.errors });
    const records = readdirSync(sink).map((file) => JSON.parse(readFileSync(join(sink, file), "utf8")));
    const inputs = records.map((row) => JSON.parse(row.stdin));
    const messages = JSON.stringify(server.requests.map((request) => (copilot ? request.messages : request.input)));
    return {
      label,
      code: result.code,
      fired: records.map((row) => row.role).sort(),
      requests: server.requests.length,
      promptSent: messages.includes(prompt),
      aSent: messages.includes(a),
      bSent: messages.includes(b),
      reasonOnStderr: deny && result.stderr.includes(groups.flat().includes("ts") ? ts.reason : b),
      tsContexts: messages.split(`${ts.first}|${ts.last}`).length - 1,
      sameInput: inputs.length === 2 && isDeepStrictEqual(inputs[0], inputs[1]),
      portableInputs: inputs.filter(
        (input) =>
          Object.keys(input).sort().join() === "cwd,hook_event_name,prompt,session_id" &&
          input.hook_event_name === "UserPromptSubmit" &&
          input.prompt === prompt &&
          typeof input.session_id === "string" &&
          input.session_id.length > 0 &&
          isAbsolute(input.cwd) &&
          resolve(input.cwd) === resolve(project),
      ).length,
      pluginCwd: records.filter((row) => row.cwd === row.PLUGIN_ROOT && row.cwd !== project).length,
      dataExpanded: records.filter((row) => row.dataExpanded).length,
      errors: server.errors,
    };
  } finally {
    await server.close();
  }
}

const control = await drive("control", [["native"]], false);
console.log(JSON.stringify(control));
if (control.fired?.join() !== "native" || !control.promptSent || control.code !== 0 || control.errors.length)
  throw new Error("Inconclusive: native control or playback failed");
for (const version of ["1.0.0", "1.1.0"]) {
  console.log(JSON.stringify(await drive(`bare-${version}`, [[]], false, version)));
}
for (const [label, groups] of [
  ["single", [["a", "b"]]],
  ["pair", [["a"], ["b"]]],
]) {
  for (const deny of [false, true]) {
    console.log(JSON.stringify(await drive(`${label}-${deny ? "deny" : "context"}`, groups, deny)));
  }
  console.log(
    JSON.stringify(await drive(`${label}-deny-first`, groups.map((roles) => roles.toReversed()).reverse(), true)),
  );
}
for (const [label, roles] of [
  ["bundle", ["ts"]],
  ["mixed", ["a", "ts"]],
]) {
  for (const deny of [false, true]) {
    console.log(JSON.stringify(await drive(`${label}-${deny ? "deny" : "context"}`, [roles], deny)));
  }
}
