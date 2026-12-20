// Shared by the installation controls, the translated package and playback.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { loopbackSettings } from "../claude-launch.mjs";
import { failingModel } from "./failing-model.mjs";
import { read } from "./session-package.mjs";

function json(file, value) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value, null, 2));
}

export async function claudeProbe({ run, launch, exe, runLaunched, startModelPlayback }) {
  const project = launch.project;
  const capture = join(run, "captured");
  mkdirSync(capture);
  const config = launch.values.CLAUDE_CONFIG_DIR;
  const model = "hooknostic-playback";
  json(join(config, ".claude.json"), {
    hasCompletedOnboarding: true,
    customApiKeyResponses: { approved: [model], rejected: [] },
  });
  const invoke = (args, url = "http://127.0.0.1:1", onSpawn) =>
    runLaunched(launch, exe, args, { extra: loopbackSettings(url, model), timeoutMs: 60_000, onSpawn });
  const info = await invoke(["--version"]);
  assert.equal(info.code, 0, info.stderr);
  const version = info.stdout.trim();
  console.log(version);
  const operations = [];
  async function plugin(args, check = true) {
    const result = await invoke(["plugin", ...args]);
    operations.push({ args, result });
    json(join(run, "operations.json"), operations);
    if (check) assert.equal(result.code, 0, result.stderr);
    return result;
  }
  const list = async () => JSON.parse((await plugin(["list", "--json"])).stdout);
  const turns = {};
  async function turn(
    label,
    { args = [], resume, script = [{ kind: "text", text: "done" }], failure, prefix = "Read this statement" } = {},
  ) {
    const prior = new Set(readdirSync(capture));
    const prompt = `${prefix} ${randomUUID()}`;
    let child;
    const interrupt = () => child?.exitCode === null && child.signalCode === null && child.kill("SIGINT");
    const server = failure
      ? await failingModel(failure === "interrupt" ? interrupt : undefined)
      : await startModelPlayback("anthropic-messages", "rewrite", script);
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
          ...args,
          ...(resume ? ["--resume", resume] : []),
        ],
        server.baseUrl,
        (_, handle) => {
          child = handle;
        },
      );
      const rows = readdirSync(capture)
        .filter((name) => !prior.has(name))
        .map((name) => read(join(capture, name)));
      const record = { prompt, result, rows, requests: server.requests, errors: server.errors };
      json(join(run, `${label}.json`), record);
      console.log(`${label}: exit ${result.code}, ${rows.length} records, ${server.requests.length} requests`);
      turns[label] = record;
      assert.equal(result.code, failure === "fault" ? 1 : 0, result.stderr);
      assert.deepEqual(server.errors, []);
      return JSON.parse(result.stdout).session_id;
    } finally {
      await server.close();
    }
  }
  return { run, project, capture, config, version, json, plugin, list, turn, turns };
}
