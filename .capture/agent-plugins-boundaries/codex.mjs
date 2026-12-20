// Can Codex-native plugin hooks implement the portable prompt or session contract?
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { freshRunFolder } from "../../scripts/drive-capture-session-utils.mjs";
import { assertScratchInstall, npmGlobalModules, reportProfileLimit } from "../../scripts/isolated-launch.mjs";
import { driveSessions } from "./codex-sessions.mjs";

const {
  values: { prefix, binary, scratch, sessions },
} = parseArgs({
  options: {
    prefix: { type: "string" },
    binary: { type: "string" },
    scratch: { type: "string" },
    sessions: { type: "string" },
  },
});
assert(
  prefix && binary && scratch && (!sessions || ["hooks", "mcp"].includes(sessions)),
  "Usage: codex.mjs --prefix <npm prefix> --binary <native executable> --scratch <dir> [--sessions hooks|mcp]",
);
const exe = resolve(binary);
assertScratchInstall(exe, resolve(prefix), npmGlobalModules());
register(new URL("../../scripts/ts-resolve-hook.mjs", import.meta.url));
const { playbackLaunch, playbackQuiet, runLaunched, startModelPlayback, writeCodexAccountSkillRules } =
  await import("../../packages/cli/test/harness-playback.ts");
const run = freshRunFolder(resolve(scratch), sessions ? `codex-session-${sessions}` : "codex-prompt");
console.log(run);
const project = join(run, "project");
const capture = join(run, "captured");
mkdirSync(project);
mkdirSync(capture);
const launch = playbackLaunch(project, "codex", {
  own: { CODEX_HOME: "codex-home", CODEX_SQLITE_HOME: "codex-sqlite" },
  drop: ["PLUGIN_ROOT", "PLUGIN_DATA"],
});
reportProfileLimit("codex", project);
writeCodexAccountSkillRules({ codexHome: launch.values.CODEX_HOME, projectDir: project, root: launch.root });
const invoke = (args) => runLaunched(launch, exe, args, { timeoutMs: 60_000 });
async function checked(args) {
  const result = await invoke(args);
  assert.equal(result.code, 0, result.stderr);
  return result.stdout.trim();
}
const version = await checked(["--version"]);
console.log(version);
function json(file, data) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(data, null, 2));
}

const install = (args) => checked(["plugin", ...args, ...playbackQuiet.codexArgs]);
if (sessions) {
  await driveSessions({ run, project, capture, home: launch.values.CODEX_HOME, json, install, turn }, sessions);
} else {
  await drivePrompts();
}

async function drivePrompts() {
  // The markers do not appear in the prompts. Each denied submission has a
  // distinct marker, emitted by the context plugin on that submission alone.
  const markers = Object.fromEntries(
    ["a", "b", "deny-a", "deny-b", "discard-a", "discard-b"].map((key) => [key, randomUUID()]),
  );
  const market = "boundaries";
  const root = join(run, market);
  const plugins = ["a", "b"].map((key) => {
    const name = `component-${key}`;
    const dir = join(root, "plugins", name);
    json(join(dir, ".codex-plugin/plugin.json"), {
      name,
      version: "1.0.0",
      description: "Prompt probe",
      hooks: "./hooks.json",
    });
    json(join(dir, "hooks.json"), {
      hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: 'node "${PLUGIN_ROOT}/record.mjs"' }] }] },
    });
    writeFileSync(
      join(dir, "record.mjs"),
      `
    import { randomUUID } from "node:crypto";
    import { readFileSync, writeFileSync } from "node:fs";
    import { join } from "node:path";
    const event = JSON.parse(readFileSync(0, "utf8"));
    const key = "${key}", markers = ${JSON.stringify(markers)};
    const verb = event.prompt.split(" ")[0];
    const output = verb === "deny-" + key
      ? { decision: "block", reason: markers[verb] }
      : { hookSpecificOutput: {
          hookEventName: "UserPromptSubmit",
          additionalContext: markers[verb.startsWith("deny-") ? "discard-" + key : key],
        } };
    const { PLUGIN_ROOT, PLUGIN_DATA } = process.env;
    writeFileSync(join(${JSON.stringify(capture)}, randomUUID()+".json"), JSON.stringify({
      key, event, output, PLUGIN_ROOT, PLUGIN_DATA, root: import.meta.dirname, cwd: process.cwd(),
    }));
    process.stdout.write(JSON.stringify(output));`,
    );
    return { name, source: { source: "local", path: `./plugins/${name}` } };
  });
  json(join(root, ".agents/plugins/marketplace.json"), {
    name: market,
    interface: { displayName: "Prompt probe" },
    plugins,
  });
  await install(["marketplace", "add", root]);
  for (const { name } of plugins) await install(["add", `${name}@${market}`]);

  let session;
  const denied = [];
  for (const verb of ["new", "deny-a", "after-a", "deny-b", "after-b"]) {
    const { result, rows, prompt, requests } = await turn(verb, markers, session);
    assert.deepEqual(rows.map((row) => row.key).sort(), ["a", "b"]);
    session ??= rows[0].event.session_id;
    assert(session);
    for (const row of rows) {
      assert.equal(row.event.session_id, session);
      assert.equal(row.event.prompt, prompt);
      assert.equal(row.PLUGIN_ROOT, row.root);
      assert.equal(row.cwd, project);
      assert(row.PLUGIN_DATA);
    }
    assert.notEqual(rows[0].PLUGIN_DATA, rows[1].PLUGIN_DATA);
    if (verb.startsWith("deny-")) {
      assert.equal(requests.length, 0);
      denied.push(prompt);
      continue;
    }
    assert.equal(result.code, 0, result.stderr);
    assert.equal(requests.length, 1);
    const input = requests[0].input;
    const text = JSON.stringify(input);
    assert(text.includes(prompt) && text.includes(markers.a) && text.includes(markers.b));
    for (const blocked of denied) assert(!text.includes(blocked));
    const present = ["a", "b"].filter((key) =>
      input.some(
        (message) =>
          message.role === "developer" && message.content.some((part) => part.text === markers[`discard-${key}`]),
      ),
    );
    console.log(`  context from denied turns in developer messages: ${present.join(", ") || "none"}`);
    // Pin the counterexample. If this changes, inspect the raw request before
    // reconsidering a translation, including all other roles and turns.
    assert.deepEqual(present, verb === "new" ? [] : verb === "after-a" ? ["b"] : ["a", "b"]);
  }
}

async function turn(verb, markers, session, script = [{ kind: "text", text: "done" }]) {
  const prior = new Set(readdirSync(capture));
  const prompt = `${verb} ${randomUUID()}`;
  const server = await startModelPlayback("openai-responses", "rewrite", script);
  try {
    const result = await invoke([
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
      ...(session ? ["resume", session] : []),
      prompt,
    ]);
    const rows = readdirSync(capture)
      .filter((file) => !prior.has(file))
      .map((file) => JSON.parse(readFileSync(join(capture, file), "utf8")));
    const record = {
      version,
      result,
      prompt,
      markers,
      rows,
      requests: server.requests,
      errors: server.errors,
    };
    json(join(run, `${verb}.json`), record);
    console.log(`${verb}: exit ${result.code}, ${rows.length} records, ${server.requests.length} requests`);
    assert.deepEqual(server.errors, []);
    return record;
  } finally {
    await server.close();
  }
}
