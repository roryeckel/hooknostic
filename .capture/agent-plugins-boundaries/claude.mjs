// Are portable hooks discovered? Which enabled native installations actually
// run, and which can see one another's state? See README.md.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { freshRunFolder } from "../../scripts/drive-capture-session-utils.mjs";
import { assertScratchInstall, npmGlobalModules, reportProfileLimit } from "../../scripts/isolated-launch.mjs";
import { ANTHROPIC_FAMILY, loopbackSettings } from "../claude-launch.mjs";
import { verifyInstallations } from "./claude-verify.mjs";

const {
  values: { prefix, scratch },
} = parseArgs({ options: { prefix: { type: "string" }, scratch: { type: "string" } } });
assert(prefix && scratch, "Usage: claude.mjs --prefix <npm prefix> --scratch <dir>");
const exe = resolve(
  prefix,
  `node_modules/@anthropic-ai/claude-code-${process.platform}-${process.arch}/claude${process.platform === "win32" ? ".exe" : ""}`,
);
assertScratchInstall(exe, resolve(prefix), npmGlobalModules());
register(new URL("../../scripts/ts-resolve-hook.mjs", import.meta.url));
const { playbackLaunch, runLaunched, startModelPlayback } = await import("../../packages/cli/test/harness-playback.ts");
const run = freshRunFolder(resolve(scratch), "claude-installations");
console.log(run);
const project = join(run, "project");
const capture = join(run, "captured");
const builder = join(run, "builder");
for (const dir of [project, capture, builder]) mkdirSync(dir);
const launch = playbackLaunch(project, "claude", {
  own: { CLAUDE_CONFIG_DIR: "claude-config" },
  keep: ["CLAUDE_CODE_GIT_BASH_PATH"],
  drop: ["PLUGIN_ROOT", "PLUGIN_DATA", ANTHROPIC_FAMILY],
});
reportProfileLimit("claude", project);
const config = launch.values.CLAUDE_CONFIG_DIR;
function json(file, value) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value, null, 2));
}
const model = "hooknostic-playback";
json(join(config, ".claude.json"), {
  hasCompletedOnboarding: true,
  customApiKeyResponses: { approved: [model], rejected: [] },
});
const invoke = (args, url = "http://127.0.0.1:1") =>
  runLaunched(launch, exe, args, { extra: loopbackSettings(url, model), timeoutMs: 60_000 });
const info = await invoke(["--version"]);
assert.equal(info.code, 0, info.stderr);
const version = info.stdout.trim();
console.log(version);

const entries = {
  portable: ["portable", "tests"],
  control: ["control", "tests"],
  first: ["harbor", "tests"],
  second: ["harbor", "lab-tests"],
  overlap: ["harbor-lab", "tests"],
};
const id = (key) => entries[key].join("@");
const root = (key) => join(run, entries[key][1], entries[key][0]);
const events = ["SessionStart", "UserPromptSubmit", "Stop"];
const hooks = (handlers) => Object.fromEntries(events.map((event) => [event, handlers]));
function tee(dir, key, release) {
  const file = `${key}.mjs`;
  copyFileSync(new URL("./claude-hook.mjs", import.meta.url), join(dir, file));
  writeFileSync(
    join(dir, "case.mjs"),
    `export const { capture, config, key, release } = ${JSON.stringify({ capture, config, key, release })};`,
  );
  return file;
}
function native(key, release = "1.0.0") {
  const dir = root(key);
  json(join(dir, ".claude-plugin/plugin.json"), {
    name: entries[key][0],
    version: release,
    description: "Native control",
  });
  const file = tee(dir, key, release);
  const hook = {
    type: "command",
    command: "node",
    args: [`\${CLAUDE_PLUGIN_ROOT}/${file}`, "${CLAUDE_PLUGIN_ROOT}", "${CLAUDE_PLUGIN_DATA}"],
    timeout: 10,
  };
  json(join(dir, "hooks/hooks.json"), { hooks: hooks([{ hooks: [hook] }]) });
}
for (const key of ["first", "second", "control", "overlap"]) native(key);

// Relocate a real standalone export. Run its command once independently to
// distinguish an unusable recorder from absence of a record on Claude.
const source = join(builder, "input");
const schema = "https://agent-plugins.org/schemas/1.1.0/";
json(join(source, "plugin.json"), { $schema: `${schema}plugin.schema.json`, name: "portable", version: "1.0.0" });
const file = tee(source, "portable", "1.0.0");
json(join(source, "hooks.json"), {
  $schema: `${schema}hooks.schema.json`,
  hooks: hooks([{ command: "node", args: [`\${PLUGIN_ROOT}/${file}`] }]),
});
writeFileSync(
  join(builder, "hooknostic.config.ts"),
  `export default {
  components: { root: "input" },
  targets: { portable: { format: "agent-plugins", specVersion: "1.1.0", output: "dist" } }
};`,
);
const cli = resolve(import.meta.dirname, "../../packages/cli/bin/hooknostic.mjs");
const built = await runLaunched(playbackLaunch(builder, "build"), process.execPath, [cli, "build"]);
assert.equal(built.code, 0, built.stderr);
const portable = root("portable");
renameSync(join(builder, "dist"), portable);
const declarations = JSON.parse(readFileSync(join(portable, "hooks.json"))).hooks;
assert.deepEqual(declarations, hooks([{ command: "node", args: ["${PLUGIN_ROOT}/portable.mjs"] }]));
const input = { hook_event_name: "SessionStart", session_id: randomUUID(), cwd: project };
const self = await runLaunched(playbackLaunch(portable, "recorder"), process.execPath, [join(portable, file)], {
  input: JSON.stringify(input),
});
assert.equal(self.code, 0, self.stderr);
const read = (name) => JSON.parse(readFileSync(join(capture, name)));
const initial = readdirSync(capture).map(read);
assert.equal(initial.length, 1);
assert.equal(initial[0].key, "portable");
assert.deepEqual(initial[0].event, input);

const turns = {};
async function turn(label, directories = [], resume) {
  const prior = new Set(readdirSync(capture));
  const prompt = `Read this statement ${randomUUID()}`;
  const server = await startModelPlayback("anthropic-messages", "rewrite", [{ kind: "text", text: "done" }]);
  try {
    const result = await invoke(
      [
        "-p",
        prompt,
        "--model",
        model,
        "--output-format",
        "json",
        "--max-turns",
        "4",
        ...directories.flatMap((key) => ["--plugin-dir", root(key)]),
        ...(resume ? ["--resume", resume] : []),
      ],
      server.baseUrl,
    );
    const rows = readdirSync(capture)
      .filter((name) => !prior.has(name))
      .map(read);
    const record = { prompt, result, rows, requests: server.requests, errors: server.errors };
    json(join(run, `${label}.json`), record);
    console.log(`${label}: exit ${result.code}, ${rows.length} records, ${server.requests.length} requests`);
    turns[label] = record;
    assert.equal(result.code, 0, result.stderr);
    return JSON.parse(result.stdout).session_id;
  } finally {
    await server.close();
  }
}
const operations = [];
async function plugin(args, check = true) {
  const result = await invoke(["plugin", ...args]);
  operations.push({ args, result });
  json(join(run, "operations.json"), operations);
  if (check) assert.equal(result.code, 0, result.stderr);
  return result;
}
const list = async () => JSON.parse((await plugin(["list", "--json"])).stdout);
const install = (key) => ["install", id(key), "--scope", "user"];
await turn("inlinePortable", ["portable"]);
await turn("inlineFirst", ["portable", "first"]);
await turn("inlineSecond", ["portable", "second"]);
for (const market of ["tests", "lab-tests"]) {
  const dir = join(run, market);
  const plugins = Object.values(entries)
    .filter(([, m]) => m === market)
    .map(([name]) => ({ name, source: `./${name}`, description: "Installation probe" }));
  json(join(dir, ".claude-plugin/marketplace.json"), { name: market, owner: { name: "Hooknostic" }, plugins });
  await plugin(["marketplace", "add", dir]);
}
await plugin(install("portable"));
const alone = await list();
await turn("installedPortable");
for (const key of ["control", "first", "second"]) await plugin(install(key));
const enabled = await list();
const session = await turn("enabled");
await turn("resume", [], session);
await plugin(["disable", id("first"), "--scope", "user"]);
const disabled = await list();
await turn("disabled");
native("second", "1.1.0");
await plugin(["update", id("second")]);
await turn("updated");
const attempt = await plugin(install("overlap"), false);
const final = await list();
await turn("overlap");
const records = { version, project, config, alone, enabled, disabled, final, attempt, turns };
json(join(run, "installations.json"), records);
const observation = verifyInstallations(records);
// Include the standalone self-check. A late or out-of-turn invocation
// between snapshots must not disappear into the next turn's baseline.
assert.equal(readdirSync(capture).length, 1 + observation.nativeInvocations);
console.log(observation);
