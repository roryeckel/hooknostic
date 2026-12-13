// What OpenCode does when a remote MCP server rejects its declared header, with
// and without `oauth: false` (issue #374). Model-free: `serve` plus the MCP
// status route; no session, no TUI, no model request.
//
// usage: HKN_OPENCODE_BINARY=<native opencode> node .capture/mcp-header-auth/opencode.mjs [--scratch <dir>] [--out <file>]
//
// One run declares its cases by three routes, each case against a loopback peer
// of its own so its requests are attributable:
// - a host layer (OPENCODE_CONFIG_CONTENT), as a user would write the entry:
//   every combination, the accepted-header controls included;
// - a probe plugin, through the route a generated module uses (the v2 MCP
//   editor, the v1 config hook): a rejected header with and without the switch;
// - the real projection: `hooknostic sync` over a direct MCP source, with and
//   without `components.mcpOverrides.opencode.servers.<name>.oauth: false`.
// Two more cases replace a host entry carrying `oauth: false`, one by each of
// the other routes. A run that did not observe every case writes no record.
// The build's family (1.x or 2.x) is read from `--version`. Run
// `pnpm run bundle` first: the projection is the bundled CLI's.
import { spawnSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  accountProfile,
  assertCaseLaunch,
  caseEnvironment,
  caseLaunch,
  npmCache,
  PACKAGE_TOOL_SETTINGS,
  reportProfileLimit,
} from "../../scripts/isolated-launch.mjs";
import { reap, reapOnExit, spawnOwned } from "../opencode-permission/process-tree.mjs";
import { startOAuthMcp } from "../opencode-v2/oauth-mcp.mjs";
import { startHeaderPeer, summarize, TOKEN, WRONG_TOKEN } from "./peer.mjs";

const args = process.argv.slice(2);
const option = (name) => {
  const index = args.indexOf(name);
  if (index === -1) return undefined;
  if (args[index + 1] === undefined || args[index + 1].startsWith("--")) throw new Error(`${name} needs a path`);
  return resolve(args[index + 1]);
};
const scratch = option("--scratch");
const out = option("--out");
if (out !== undefined && existsSync(out)) throw new Error(`${out} exists; a record is never written over`);
const binary = process.env.HKN_OPENCODE_BINARY;
if (!binary) throw new Error("HKN_OPENCODE_BINARY must name the native opencode executable under test");
const cli = fileURLToPath(new URL("../../packages/cli/bin/hooknostic.mjs", import.meta.url));

if (scratch !== undefined) await mkdir(scratch, { recursive: true });
const root = await mkdtemp(join(await realpath(scratch ?? tmpdir()), "hooknostic-header-auth-"));
const project = join(root, "project");
await mkdir(join(project, ".opencode/plugins"), { recursive: true });
await mkdir(join(project, "portable"), { recursive: true });
console.log(JSON.stringify({ root }));
// However this run ends, the `serve` it started is stopped first, tree and all,
// and then a temporary root is removed. A folder the caller named is the
// caller's and stays for inspection.
reapOnExit();
process.on("exit", () => {
  if (scratch !== undefined) return;
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    // Left for the next cleanup: a harness can still hold a file on Windows.
  }
});

const dirs = Object.fromEntries(["home", "config", "data", "cache", "state"].map((name) => [name, join(root, name)]));
for (const dir of Object.values(dirs)) await mkdir(dir, { recursive: true });
const launch = caseLaunch({
  scratch: root,
  caseRoot: join(root, "launch"),
  set: {
    HOME: dirs.home,
    USERPROFILE: dirs.home,
    XDG_CONFIG_HOME: dirs.config,
    XDG_DATA_HOME: dirs.data,
    XDG_CACHE_HOME: dirs.cache,
    XDG_STATE_HOME: dirs.state,
    // XDG_CONFIG_HOME alone does not redirect OpenCode's own config root (../opencode-npm-publish/README.md).
    OPENCODE_CONFIG_DIR: join(dirs.config, "opencode"),
  },
});
/** A checked launch's environment (scripts/isolated-launch.mjs): the run's homes, no inherited credential or OpenCode setting. */
function environment(extra = {}) {
  const { env, expected } = caseEnvironment(launch, { PWD: project, ...extra });
  assertCaseLaunch(launch, project, env, expected);
  return env;
}

const reported = spawnSync(binary, ["--version"], { cwd: project, encoding: "utf8", timeout: 60000, env: environment() });
const version = /(\d+\.\d+\.\d+\S*)/.exec(`${reported.stdout ?? ""}${reported.stderr ?? ""}`)?.[1];
if (version === undefined) throw new Error(`${binary} --version printed no version`);
const family = version.startsWith("1.") ? "v1" : "v2";

// Every case has a peer of its own. `credential` is what its declared header holds.
const peers = {};
const cases = {};
async function declare(name, { by, peer, credential, oauth }) {
  peers[name] ??= peer === "OAuth issuer" ? await startOAuthMcp() : await startHeaderPeer({ challenge: peer.endsWith("challenge") });
  cases[name] = { declaredBy: by, peer, credential, oauth: oauth === false ? false : "unset" };
  return peers[name].url + (peer === "OAuth issuer" ? "/http" : "/mcp");
}
const native = async (name, description) => ({
  type: "remote",
  url: await declare(name, description),
  headers: { Authorization: `Bearer ${description.credential === "accepted" ? TOKEN : WRONG_TOKEN}` },
  ...(description.oauth === false ? { oauth: false } : {}),
});

const hostServers = {};
for (const [name, description] of Object.entries({
  accepted: { peer: "header-only", credential: "accepted" },
  acceptedOauthOff: { peer: "header-only", credential: "accepted", oauth: false },
  rejected: { peer: "header-only", credential: "rejected" },
  rejectedOauthOff: { peer: "header-only", credential: "rejected", oauth: false },
  rejectedChallenge: { peer: "header-only, challenge", credential: "rejected" },
  issuerRejected: { peer: "OAuth issuer", credential: "rejected" },
  issuerRejectedOauthOff: { peer: "OAuth issuer", credential: "rejected", oauth: false },
})) {
  hostServers[name] = await native(name, { by: "host layer", ...description });
}

const pluginServers = {};
for (const [name, description] of Object.entries({
  pluginRejected: { peer: "header-only", credential: "rejected" },
  pluginRejectedOauthOff: { peer: "header-only", credential: "rejected", oauth: false },
})) {
  pluginServers[name] = await native(name, { by: "probe plugin", ...description });
}
// A host entry carrying `oauth: false`, replaced by a declaration without it:
// once by the probe plugin, once by the generated module.
for (const [name, by] of [
  ["hostOauthOffPluginReplaced", "host layer (oauth: false), replaced by the probe plugin"],
  ["hostOauthOffGeneratedReplaced", "host layer (oauth: false), replaced by the generated module"],
]) {
  hostServers[name] = await native(name, { by, peer: "OAuth issuer", credential: "rejected", oauth: false });
  cases[name].oauth = "false in the host layer, unset in the replacement";
}
pluginServers.hostOauthOffPluginReplaced = { ...hostServers.hostOauthOffPluginReplaced };
delete pluginServers.hostOauthOffPluginReplaced.oauth;

// The direct source the projection reads. Header values are environment
// references, as a project writes them; the generated module resolves them.
const sourceServers = {};
const overrides = {};
for (const [name, description] of Object.entries({
  generatedAcceptedOauthOff: { peer: "header-only", credential: "accepted", oauth: false },
  generatedRejected: { peer: "header-only", credential: "rejected" },
  generatedRejectedOauthOff: { peer: "header-only", credential: "rejected", oauth: false },
  generatedIssuerRejectedOauthOff: { peer: "OAuth issuer", credential: "rejected", oauth: false },
})) {
  sourceServers[name] = {
    type: "streamable-http",
    url: await declare(name, { by: "generated module", ...description }),
    headers: {
      Authorization: `Bearer \${${description.credential === "accepted" ? "HKN_HEADER_AUTH_TOKEN" : "HKN_HEADER_AUTH_WRONG"}}`,
    },
  };
  if (description.oauth === false) overrides[name] = { oauth: false };
}
sourceServers.hostOauthOffGeneratedReplaced = {
  type: "streamable-http",
  url: hostServers.hostOauthOffGeneratedReplaced.url,
  headers: { Authorization: "Bearer ${HKN_HEADER_AUTH_WRONG}" },
};

await writeFile(
  join(project, "portable/mcp.json"),
  JSON.stringify(
    { $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json", mcpServers: sourceServers },
    null,
    2,
  ),
);
const configPath = join(project, "hooknostic.config.ts");
await writeFile(
  configPath,
  `export default ${JSON.stringify(
    {
      project: { root: "." },
      targets: {
        opencode: { adapter: "opencode", version, delivery: "project", output: ".hooknostic/artifacts/opencode" },
      },
      components: { mcp: "./portable/mcp.json", mcpOverrides: { opencode: { servers: overrides } } },
    },
    null,
    2,
  )};\n`,
);

// The tools this runner starts itself (git, the bundled CLI, npm) get a checked
// launch of their own, as the playback lane's package steps do: homes inside the
// run, no inherited credential, and npm's and pnpm's inherited settings dropped.
const toolLaunch = caseLaunch({ scratch: root, caseRoot: join(root, "tools"), drop: [...PACKAGE_TOOL_SETTINGS] });
function tool(command, commandArgs, extra = {}) {
  const { env, expected } = caseEnvironment(toolLaunch, { PWD: project, ...extra });
  assertCaseLaunch(toolLaunch, project, env, expected);
  const result = spawnSync(command, commandArgs, { cwd: project, env, encoding: "utf8", timeout: 180000 });
  if (result.status !== 0) {
    throw new Error(`${command} ${commandArgs.join(" ")} exited ${result.status}\n${result.stdout}${result.stderr}`);
  }
  return result;
}
// A worktree of its own: OpenCode 1.x reads every .opencode folder up to its worktree's root.
tool("git", ["init", "-q"]);
tool(process.execPath, [cli, "sync", "--config", configPath]);
const generated = await readFile(join(project, ".opencode/plugins/hooknostic-components.js"), "utf8");

const trace = join(root, "trace.jsonl");
await writeFile(
  join(project, ".opencode/plugins/header-auth-probe.js"),
  family === "v1"
    ? `import { appendFileSync } from "node:fs";
const servers = ${JSON.stringify(pluginServers)};
export default async () => ({ config(config) {
  config.mcp = { ...(config.mcp ?? {}), ...servers };
  appendFileSync(process.env.HKN_HEADER_AUTH_TRACE, JSON.stringify({ set: Object.keys(servers) }) + "\\n", "utf8");
} });
`
    : `import { appendFileSync } from "node:fs";
const servers = ${JSON.stringify(pluginServers)};
export default { id: "hkn.header-auth-probe", async setup(ctx) {
  await ctx.mcp.transform((editor) => {
    const read = Object.fromEntries(Object.keys(servers).map((name) => [name, editor.get(name) ?? null]));
    for (const [name, server] of Object.entries(servers)) editor.set(name, server);
    const written = Object.fromEntries(Object.keys(servers).map((name) => [name, editor.get(name) ?? null]));
    appendFileSync(process.env.HKN_HEADER_AUTH_TRACE, JSON.stringify({ set: Object.keys(servers), read, written }) + "\\n", "utf8");
  });
} };
`,
);
if (family === "v1") {
  // OpenCode 1.x installs @opencode-ai/plugin into every config folder that holds
  // a plugin before it loads one, and waits on it; the playback lane prepares it
  // the same way (packages/cli/test/harness-playback.ts).
  // npm's own script under this Node, so no shell assembles the command line
  // and a scratch path with a space in it stays one argument.
  const npm = [
    join(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js"),
    join(dirname(process.execPath), "../lib/node_modules/npm/bin/npm-cli.js"),
  ].find((path) => existsSync(path));
  if (npm === undefined) throw new Error(`no npm-cli.js beside ${process.execPath}; OpenCode 1.x needs its plugin dependency installed`);
  for (const dir of [join(project, ".opencode"), join(dirs.config, "opencode")]) {
    await mkdir(dir, { recursive: true });
    tool(
      process.execPath,
      [npm, "install", "--prefix", dir, "--ignore-scripts", "--no-fund", "--no-audit", "--save-exact", `@opencode-ai/plugin@${version}`],
      // Only the cache is set back, where the outer environment names it.
      { npm_config_cache: npmCache(process.env, { home: accountProfile() }) },
    );
  }
}

reportProfileLimit(family === "v1" ? "opencode-v1" : "opencode-v2", project);
const port = 47800 + Math.floor(Math.random() * 180);
const child = spawnOwned(binary, ["serve", "--hostname", "127.0.0.1", "--port", String(port)], {
  cwd: project,
  env: environment({
    HKN_HEADER_AUTH_TRACE: trace,
    HKN_HEADER_AUTH_TOKEN: TOKEN,
    HKN_HEADER_AUTH_WRONG: WRONG_TOKEN,
    OPENCODE_DISABLE_MODELS_FETCH: "1",
    OPENCODE_DISABLE_AUTOUPDATE: "1",
    OPENCODE_CONFIG_CONTENT: JSON.stringify({ $schema: "https://opencode.ai/config.json", mcp: hostServers }),
  }),
  windowsHide: true,
  stdio: ["ignore", "pipe", "pipe"],
});
let output = "";
child.stdout.on("data", (chunk) => (output += String(chunk)));
child.stderr.on("data", (chunk) => (output += String(chunk)));
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
async function until(read, timeoutMs) {
  for (const deadline = Date.now() + timeoutMs; Date.now() < deadline; await sleep(500)) {
    const value = await read();
    if (value) return value;
    if (child.exitCode !== null) return undefined;
  }
  return undefined;
}

let statuses = {};
let integrations = {};
let pluginTrace = [];
try {
  const listening = await until(() => /listening on/.test(output), 90000);
  if (!listening) throw new Error(`serve never listened\n${output.slice(-2000)}`);
  const password = output.match(/server password (\S+)/)?.[1];
  const headers = password ? { authorization: "Basic " + Buffer.from(`opencode:${password}`).toString("base64") } : {};
  const query =
    family === "v1" ? `?directory=${encodeURIComponent(project)}` : `?location[directory]=${encodeURIComponent(project)}`;
  const get = async (path) => {
    try {
      const response = await fetch(`http://127.0.0.1:${port}${path}${query}`, {
        headers,
        signal: AbortSignal.timeout(20000),
      });
      return JSON.parse(await response.text());
    } catch {
      return undefined;
    }
  };
  // Name -> { status, error?, integrationID? }, whichever family answered.
  const read = async () => {
    const body = await get(family === "v1" ? "/mcp" : "/api/mcp");
    if (body === undefined) return undefined;
    return family === "v1"
      ? Object.fromEntries(Object.entries(body).map(([name, status]) => [name, status]))
      : Object.fromEntries(
          (body.data ?? []).map((server) => [
            server.name,
            { ...server.status, ...(server.integrationID ? { integrationID: server.integrationID } : {}) },
          ]),
        );
  };
  // The plugin domain boots after `serve` answers, and a connection settles
  // later still: wait for every case to be listed and none still pending.
  statuses =
    (await until(async () => {
      const now = await read();
      const settled =
        now !== undefined &&
        Object.keys(cases).every((name) => now[name] !== undefined && now[name].status !== "pending");
      return settled ? now : undefined;
    }, 180000)) ??
    (await read()) ??
    {};
  if (family === "v2") {
    for (const [name, status] of Object.entries(statuses)) {
      if (!status.integrationID) continue;
      const integration = (await get(`/api/integration/${encodeURIComponent(status.integrationID)}`))?.data;
      // A lookup that failed is not an integration with no method.
      integrations[name] = Array.isArray(integration?.methods)
        ? integration.methods.map((method) => method.type)
        : "lookup failed";
    }
  }
  pluginTrace = (await readFile(trace, "utf8").catch(() => ""))
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
} finally {
  // The whole tree, before anything else looks at the folder it holds.
  reap(child);
  for (const peer of Object.values(peers)) await peer.close();
}

/** Ports differ by run and say nothing. */
const portless = (text) => String(text).replace(/127\.0\.0\.1:\d+/g, "127.0.0.1:<port>");
const emitted = Object.fromEntries(
  JSON.parse(JSON.parse(/const declarations = JSON\.parse\((".*")\);/.exec(generated)[1])).map(([name, server]) => [
    name,
    { ...server, url: portless(server.url) },
  ]),
);
const record = {
  harness: "opencode",
  version,
  family,
  platform: process.platform,
  cases: Object.fromEntries(
    Object.entries(cases).map(([name, description]) => {
      const status = statuses[name];
      return [
        name,
        {
          ...description,
          status: status?.status ?? "not listed",
          ...(status?.error === undefined ? {} : { error: portless(status.error) }),
          ...(family === "v2" ? { signIn: integrations[name] ?? "none offered" } : {}),
          requests: summarize(peers[name].requests),
        },
      ];
    }),
  ),
  // The servers `hooknostic sync` wrote into the generated module, as it declares them.
  generated: emitted,
  // What the v2 MCP editor reported for each plugin-set name before and after the write.
  ...(family === "v2" && pluginTrace[0] ? { editor: JSON.parse(portless(JSON.stringify(pluginTrace[0]))) } : {}),
};
const text = JSON.stringify(record, null, 2) + "\n";
console.log(text);
// A run is a record only if it observed every case: each one listed and
// settled, every sign-in lookup answered, and the control whose header the
// peer accepts connected. Anything else is a failed run, never a negative
// observation, and writes no record.
const problems = [
  ...Object.entries(record.cases)
    .filter(([, entry]) => entry.status === "not listed" || entry.status === "pending")
    .map(([name, entry]) => `${name} is ${entry.status}`),
  ...Object.entries(record.cases)
    .filter(([, entry]) => entry.signIn === "lookup failed")
    .map(([name]) => `${name}: its integration could not be read`),
  ...Object.entries(record.cases)
    .filter(([, entry]) => entry.credential === "accepted" && entry.status !== "connected")
    .map(([name, entry]) => `${name}, whose header the peer accepts, is ${entry.status}`),
];
if (problems.length > 0) {
  console.error(`no record written: ${problems.join("; ")}\n${output.slice(-2000)}`);
  process.exitCode = 1;
} else if (out !== undefined) {
  await writeFile(out, text, { flag: "wx" });
}
