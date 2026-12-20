// Shared by the scratch capture and the offline harness playback lane.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { writeFileInside } from "../../scripts/isolated-launch.mjs";
import { failingModel } from "./failing-model.mjs";

function json(file, data) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(data, null, 2));
}

export async function codexProbe({
  run,
  launch,
  exe,
  playbackQuiet,
  runLaunched,
  startModelPlayback,
  execOptions = [],
}) {
  const project = launch.project;
  const capture = join(run, "captured");
  mkdirSync(capture);
  // These marketplaces are local. Codex's unrelated catalog fetch can
  // leave git-remote-https holding the playback pipes after Codex exits.
  writeFileInside(launch.values.GIT_CONFIG_GLOBAL, '[protocol "https"]\n\tallow = never\n', launch.root);
  const invoke = (args, options) => runLaunched(launch, exe, args, { timeoutMs: 90_000, ...options });
  async function checked(args) {
    const result = await invoke(args);
    assert.equal(result.code, 0, result.stderr);
    return result.stdout.trim();
  }
  const version = await checked(["--version"]);
  console.log(version);
  const install = (args) => checked(["plugin", ...args, ...playbackQuiet.codexArgs]);
  async function turn(verb, markers, session, script = [{ kind: "text", text: "done" }]) {
    const prior = new Set(readdirSync(capture));
    const prompt = `${verb} ${randomUUID()}`;
    let child;
    const interrupt = () => child?.exitCode === null && child.signalCode === null && child.kill("SIGINT");
    const server =
      verb === "fault" || verb === "interrupt"
        ? await failingModel(verb === "interrupt" ? interrupt : undefined)
        : await startModelPlayback("openai-responses", "rewrite", script);
    try {
      const result = await invoke(
        [
          "exec",
          "--skip-git-repo-check",
          "--dangerously-bypass-hook-trust",
          ...playbackQuiet.codexArgs,
          ...execOptions,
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
        ],
        verb === "interrupt"
          ? {
              timeoutMs: 20_000,
              onSpawn: (_, handle) => {
                child = handle;
              },
            }
          : undefined,
      );
      const rows = readdirSync(capture)
        .filter((file) => !prior.has(file))
        .map((file) => JSON.parse(readFileSync(join(capture, file), "utf8")));
      const record = { version, result, prompt, markers, rows, requests: server.requests, errors: server.errors };
      json(join(run, `${verb}.json`), record);
      console.log(`${verb}: exit ${result.code}, ${rows.length} records, ${server.requests.length} requests`);
      assert.deepEqual(server.errors, []);
      return record;
    } finally {
      await server.close();
    }
  }
  return { run, project, capture, home: launch.values.CODEX_HOME, version, json, install, turn };
}
