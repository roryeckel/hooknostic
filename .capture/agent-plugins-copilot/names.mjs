import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";

const read = (path) => JSON.parse(readFileSync(path, "utf8"));

// A and B deny different prompts. Check the actual winner by effect: the
// other plugin's denial must work when that plugin is loaded on its own.
export function verifyNames({ rows, requests, result, prompt, markers }, loaded, skipped) {
  const portable = rows.filter(({ input }) => input.hook_event_name);
  const kinds = [...loaded].sort();
  const data = new Map();
  for (const event of ["SessionStart", "UserPromptSubmit"]) {
    const group = portable.filter(({ input }) => input.hook_event_name === event);
    assert.deepEqual(group.map((row) => row.kind).sort(), kinds);
    for (const row of group) {
      if (event === "UserPromptSubmit") assert.equal(row.input.prompt, prompt);
      assert.equal(row.PLUGIN_ROOT, row.cwd);
      assert(isAbsolute(row.PLUGIN_DATA));
      assert.equal(row.PLUGIN_DATA, row.dataArg);
      if (data.has(row.kind)) assert.equal(row.PLUGIN_DATA, data.get(row.kind));
      data.set(row.kind, row.PLUGIN_DATA);
    }
  }
  assert.equal(portable.length, kinds.length * 2);
  assert.equal(new Set(data.values()).size, kinds.length);
  const native = rows.filter(({ input }) => !input.hook_event_name);
  assert.deepEqual(native.map((row) => row.kind).sort(), loaded.includes("a") ? ["session", "ts"] : []);
  for (const row of native) assert.equal(row.root, portable.find(({ kind }) => kind === "a").PLUGIN_ROOT);
  assert.equal(result.stderr.includes("already loaded"), skipped);
  const [verb] = prompt.split(" ");
  const reason =
    verb === "Own" && loaded.includes("a")
      ? markers.own
      : verb === "Sibling" && loaded.includes("b")
        ? markers.sibling
        : undefined;
  assert.equal(result.code, reason ? 1 : 0, result.stderr);
  assert.equal(requests.length, reason ? 0 : 1);
  if (reason) assert(result.stderr.includes(reason));
  else assert.equal(JSON.stringify(requests[0].messages).split(prompt).length - 1, 1);
}

export async function probeNames({
  run,
  sink,
  markers,
  route,
  sharedName,
  checked,
  submit,
  startModelPlayback,
  serve,
  roots,
}) {
  for (const root of roots) assert.equal(read(join(root, "plugin.json")).name, sharedName);
  const [a, b] = roots;
  async function check(label, dirs, loaded, skipped = false) {
    for (const verb of ["Own", "Sibling"]) {
      const prompt = `${verb} ${randomUUID()}`;
      const seen = new Set(readdirSync(sink));
      const server = await startModelPlayback("openai-chat", "rewrite", [{ kind: "text", text: "done" }]);
      try {
        const result = await submit(
          [
            "--trust-folder",
            "--disable-client-telemetry",
            "--no-auto-update",
            ...dirs.flatMap((path) => ["--plugin-dir", path]),
            "-p",
            prompt,
          ],
          server,
        );
        const rows = readdirSync(sink)
          .filter((file) => !seen.has(file))
          .map((file) => read(join(sink, file)));
        const capture = { rows, result, prompt, markers, requests: server.requests, errors: server.errors };
        writeFileSync(join(run, `${label}-${verb}.json`), JSON.stringify(capture, null, 2));
        assert.deepEqual(server.errors, []);
        verifyNames(capture, loaded, skipped);
        console.log(`${label} ${verb}: exit ${result.code}, ${server.requests.length} requests, loaded ${loaded}`);
      } finally {
        await server.close();
      }
    }
  }
  if (route === "dir") {
    await check("ab", [a, b], "a", true);
    await check("ba", [b, a], "b", true);
    await check("alone", [b], "b");
    // Keep both paths fixed. Change only the second manifest's name.
    const path = join(b, "plugin.json");
    writeFileSync(path, JSON.stringify({ ...read(path), name: "distinct-name" }, null, 2));
    await check("distinct", [a, b], "ab");
    return;
  }

  const hosted = [];
  try {
    for (const [index, root] of roots.entries()) {
      const owner = `test-market-${index}`;
      const home = join(run, owner);
      const market = join(home, "market");
      cpSync(root, join(market, "plugins", sharedName), { recursive: true });
      const file = join(market, ".github/plugin/marketplace.json");
      const catalog = {
        name: owner,
        owner: { name: "capture" },
        plugins: [{ name: sharedName, source: `./plugins/${sharedName}`, version: "1.0.0" }],
      };
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify(catalog));
      const host = route === "git" ? await serve(home, market) : undefined;
      if (host) hosted.push(host);
      await checked(["plugin", "marketplace", "add", host?.url ?? market]);
      await checked(["plugin", "install", `${sharedName}@${owner}`]);
      if (!index) await check("combined", [b], "ab");
    }
    await checked(["plugin", "list"]);
    await check("installed", [], "ab");
  } finally {
    for (const host of hosted) host.close();
  }
}
