// Run from the repository root, after pnpm run bundle. The playback lane
// supplies its own pinned binary and scratch folder to this same drive.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { register } from "node:module";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { assertNoCopilotAccount, copilotLogFindings } from "../../scripts/copilot-account-check.mjs";
import { freshRunFolder } from "../../scripts/drive-capture-session-utils.mjs";
import { assertScratchInstall, npmGlobalModules } from "../../scripts/isolated-launch.mjs";
import { answerWithGitCgi } from "../copilot/git-cgi.mjs";
import { COPILOT_DROP, copilotLaunch, runInLaunch, spawnInLaunch } from "../copilot/isolation.mjs";
import { offlineIndicators } from "../copilot/stop-transcript.mjs";
import { probeDelegation } from "./delegation.mjs";
import { probeNames } from "./names.mjs";
import { toolActions, verifyTools } from "./tools.mjs";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const schema = "https://agent-plugins.org/schemas/1.1.0/";
const read = (path) => JSON.parse(readFileSync(path, "utf8"));
function json(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2));
}

function build(helpers, cwd, config, namedVersion, checkAgainst) {
  const portable = { format: "agent-plugins", specVersion: "1.1.0", output: "dist" };
  const editor = { adapter: "copilot", delivery: "package", version: namedVersion ?? checkAgainst, output: "dist" };
  const targets = checkAgainst
    ? { portable: { ...portable, checkAgainst: ["editor"] }, editor: { ...editor, output: "editor" } }
    : namedVersion
      ? { editor }
      : { portable };
  writeFileSync(join(cwd, "hooknostic.config.ts"), `export default ${JSON.stringify({ ...config, targets })};`);
  const args = [join(repo, "packages/cli/bin/hooknostic.mjs"), "build"];
  if (checkAgainst) args.push("--target", "portable");
  runInLaunch(helpers, process.execPath, args, { cwd, encoding: "utf8" });
  if (checkAgainst)
    assert.equal(read(join(cwd, "hooknostic-build.json")).targets.portable.agentCompatibility, "checked");
  return join(cwd, "dist");
}

// Reconsume the exported files with no TypeScript source, SDK, or build
// report. Never run a hand-written approximation of the generated command.
function assemble(
  run,
  market,
  sink,
  markers,
  {
    names,
    namedVersion,
    probeMixedStop,
    probeSiblingStop,
    probeNativeStop,
    stopCompanion,
    withoutPortableStop,
    sharedName,
    delegation,
  },
) {
  const checkAgainst = delegation === "standard" ? namedVersion : undefined;
  const promptIds = delegation === "mixed" || delegation === "native";
  const nativeStop = Boolean(probeNativeStop) || stopCompanion === "stop" || stopCompanion === "both";
  const portableStop = !namedVersion || probeSiblingStop || (stopCompanion && !withoutPortableStop);
  const nativeSteps = withoutPortableStop
    ? ["Describe", "Later", "Updated"]
    : nativeStop
      ? ["Describe", "Abstain"]
      : ["Describe"];
  const intercept = probeSiblingStop || Boolean(probeNativeStop);
  const session = stopCompanion !== "stop" && probeNativeStop !== "pair";
  const helpers = copilotLaunch(run, { home: join(run, "build-home"), caseRoot: join(run, "build-tmp") });
  for (const [i, folder] of names.entries()) {
    const name = sharedName ?? folder;
    const cwd = join(run, folder);
    const dir = join(cwd, "plugin");
    json(join(dir, "plugin.json"), {
      $schema: `${schema}plugin.schema.json`,
      name,
      version: "1.0.0",
      description: "Prompt capture",
    });
    const command = { command: "node", args: ["${PLUGIN_ROOT}/record.mjs", "${PLUGIN_DATA}"] };
    json(join(dir, "hooks.json"), {
      $schema: `${schema}hooks.schema.json`,
      hooks: {
        UserPromptSubmit: [command],
        SessionStart: [command],
        ...(portableStop ? { Stop: [command] } : {}),
        ...(!namedVersion && i === 1 ? { PreToolUse: [command], PostToolUse: [command] } : {}),
      },
    });
    writeFileSync(
      join(dir, "record.mjs"),
      `
      import {writeFileSync,readFileSync,existsSync} from "node:fs";
      import {randomUUID} from "node:crypto";
      import {join} from "node:path";
      const input=JSON.parse(readFileSync(0,"utf8"));
      const {PLUGIN_ROOT,PLUGIN_DATA}=process.env;
      const kind=${JSON.stringify(i ? "b" : "a")};
      const data=join(PLUGIN_DATA,"owner");
      const prior=existsSync(data)?readFileSync(data,"utf8"):null;
      if(!prior)writeFileSync(data,kind);
      const version=JSON.parse(readFileSync("plugin.json","utf8")).version;
      writeFileSync(join(${JSON.stringify(sink)},Date.now()+"-"+randomUUID()+".json"),JSON.stringify({
        kind,input,PLUGIN_ROOT,PLUGIN_DATA,dataArg:process.argv[2],cwd:process.cwd(),prior,version
      }));
      const marks=${JSON.stringify(markers)};
      const verb=input.prompt?.split(" ")[0];
      if(verb==="Fail"&&kind==="b")process.exitCode=1;
      if(verb==="Deny"&&kind==="b")process.exitCode=1;
      if(input.hook_event_name==="PreToolUse"){
        if(input.tool_profile?.name==="shell")process.stdout.write(JSON.stringify({decision:"allow"}));
      }else if(input.hook_event_name==="PostToolUse"){
        if(input.tool_profile?.result?.error)process.exitCode=1;
        process.stdout.write(JSON.stringify({additional_context:process.exitCode?marks.failure:marks.otherTool+input.tool_name}));
      }else if(input.hook_event_name==="Stop"){
        const step=readFileSync(${JSON.stringify(join(run, "step"))},"utf8");
        if(!input.continuation_active && step!=="Abstain"){
          if(step==="Fail" || (step==="Later" && kind==="a"))process.exitCode=1;
          if(step!=="Updated" || kind==="a")
            process.stdout.write(JSON.stringify({decision:"continue",reason:marks["stop"+kind]+step}));
        }
      }else if(verb==="Own"&&kind==="a")process.stdout.write(JSON.stringify({decision:"deny",reason:marks.own}));
      else if(verb==="Sibling"&&kind==="b")process.stdout.write(JSON.stringify({decision:"deny",reason:marks.sibling}));
      else if(verb!=="Abstain"){
        const marker=!verb?marks["start"+kind]:process.exitCode?marks.failure:
          verb==="Deny"||verb==="Sibling"||verb==="Own"?marks.forbidden:marks[kind];
        process.stdout.write(JSON.stringify({additional_context:marker}));
      }
    `,
    );
    if (i === 0) {
      for (const path of ["dist", "LICENSE", "package.json"])
        cpSync(join(repo, "packages/sdk", path), join(cwd, "node_modules/@hooknostic/sdk", path), { recursive: true });
      writeFileSync(
        join(cwd, "entry.ts"),
        `
        import {definePlugin,hook,block,addContext,preventStop} from "@hooknostic/sdk";
        import {writeFileSync,readFileSync} from "node:fs";
        import {randomUUID} from "node:crypto";
        import {join} from "node:path";
        function record(kind,event,ctx){
          writeFileSync(join(${JSON.stringify(sink)},Date.now()+"-"+randomUUID()+".json"),JSON.stringify({
            kind,input:event.raw,root:ctx.plugin.root,cwd:process.cwd(),harness:ctx.harness,active:event.continuationActive,
            tool:event.tool,output:event.output,correlation:event.correlation
          }));
        }
        export default definePlugin({name:"${name}",hooks:[
          ...(${Boolean(namedVersion)} ? [] : [
          hook("tool.before",{id:"guard",fields:["tool.profile"],capabilities:{block:"required"},run(e,ctx){
            record("guard",e,ctx);
            const profile=e.tool.profile;
            if(profile?.name==="shell" && profile.input.command.includes("blocked.txt"))return block("${markers.blocked}");
            if(!profile && e.tool.nativeName==="glob")return block("${markers.unknown}");
          }}),
          hook("tool.after",{id:"review",fields:["tool.profile"],capabilities:{"context.add":"required"},run(e,ctx){
            record("review",e,ctx);
            return addContext("${markers.review}"+e.tool.nativeName);
          }}),
          hook("tool.after",{id:"finish",capabilities:{"context.add":"required"},run(){
            return addContext("${markers.finish}");
          }})]),
          ...(${!namedVersion || nativeStop} ? [
          hook("turn.stop",{
            id:"continue",fields:["continuationActive"],capabilities:{prevent:"required"},run(e,ctx){
              record("stop",e,ctx);
              const step=readFileSync(${JSON.stringify(join(run, "step"))},"utf8");
              if(${Boolean(probeNativeStop)}) {
                if(e.continuationActive===false && ["Describe","Intercept","Updated"].includes(step))
                  return preventStop("${markers.stopb}"+step);
                return;
              }
              if(e.continuationActive===false && ${JSON.stringify(nativeSteps)}.includes(step))
                return preventStop("${markers.stopts}"+step);
            }
          })] : []),
          ...(${Boolean(stopCompanion)} ? [] : [
          hook("prompt.before",{id:"first",fields:${JSON.stringify(promptIds ? ["correlation.agentId", "correlation.parentAgentId"] : [])},capabilities:{"context.add":"required"},run(e,ctx){
            record("ts",e,ctx);
            if(${intercept} && e.prompt==="${markers.stopb}Intercept")return addContext("${markers.forbidden}");
            if(!e.prompt.startsWith("Abstain"))return addContext(/^(Sibling|Own)/.test(e.prompt)?"${markers.forbidden}":"${markers.first}");
          }}),
          hook("prompt.before",{id:"gate",capabilities:{block:"required"},run(e){
            if(${intercept} && e.prompt==="${markers.stopb}Intercept")return block("${markers.reason}");
            if(e.prompt.startsWith("Deny"))return block("${markers.reason}");
          }}),
          hook("prompt.before",{id:"last",capabilities:{"context.add":"required"},run(e){
            if(!e.prompt.startsWith("Abstain"))return addContext("${markers.last}");
          }})]),
          ...(${session} ? [
          hook("session.start",{id:"session",capabilities:{"context.add":"required"},run(e,ctx){
            record("session",e,ctx);return addContext(e.how==="resume"?"${markers.resumed}":"${markers.session}");
          }})] : [])
        ]})
      `,
      );
    }
    if (i === 0 && (delegation === "native" || probeNativeStop === "solo" || probeNativeStop === "overlay")) {
      // Compile the native chain alone, with no portable commands in its source.
      json(join(cwd, "native/plugin.json"), {
        ...read(join(dir, "plugin.json")),
        $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
      });
      const output = build(
        helpers,
        cwd,
        {
          components: { root: "native" },
          entry: "entry.ts",
          compatibility: { minimum: nativeStop ? "approximate" : "emulated" },
        },
        namedVersion,
      );
      if (probeNativeStop === "overlay") {
        // Keep the hand-assembled control independent of the named compiler.
        cpSync(dir, output, { recursive: true });
      }
      mkdirSync(join(market, "plugins"), { recursive: true });
      renameSync(output, join(market, "plugins", folder));
      continue;
    }
    const mixed = namedVersion && !checkAgainst && i === 0;
    const components = { root: "plugin" };
    if (mixed && probeSiblingStop) components.excludeHookEventsFor = { editor: ["Stop"] };
    const direct = build(
      helpers,
      cwd,
      {
        components,
        ...(i === 0 ? { entry: "entry.ts" } : {}),
        ...(mixed && nativeStop ? { compatibility: { minimum: "approximate" } } : {}),
      },
      mixed ? namedVersion : undefined,
      checkAgainst,
    );
    mkdirSync(join(market, "plugins"), { recursive: true });
    if (mixed) {
      // Native hooks deliberately keep their own protocol. Reimporting a
      // package with a pre-existing native registration must be rejected.
      const authored = read(join(direct, "hooks.json")).hooks;
      assert.deepEqual(authored, {
        UserPromptSubmit: [command],
        SessionStart: [command],
        ...(stopCompanion && portableStop && { Stop: [command] }),
      });
      const native = read(join(direct, "com.github.copilot/hooks/hooks.json")).hooks;
      assert.deepEqual(Object.keys(native).sort(), [
        ...(nativeStop ? ["agentStop"] : []),
        ...(session ? ["sessionStart"] : []),
        ...(stopCompanion ? [] : ["userPromptSubmitted"]),
      ]);
      for (const handlers of Object.values(native)) assert.equal(handlers.length, 1);
      renameSync(direct, join(market, "plugins", folder));
      continue;
    }
    const moved = join(run, "relocated", folder);
    mkdirSync(moved, { recursive: true });
    const source = join(moved, "source");
    renameSync(direct, source);
    const second = build(
      helpers,
      moved,
      { components: { root: "source" } },
      checkAgainst ? undefined : namedVersion,
      checkAgainst,
    );
    if (namedVersion && !checkAgainst)
      assert.deepEqual(read(join(second, "hooks.json")).hooks.Stop, portableStop ? [command] : undefined);
    const inventory = (root) =>
      readdirSync(root, { recursive: true, withFileTypes: true })
        .filter((f) => f.isFile())
        .map((f) => relative(root, join(f.parentPath, f.name)))
        .sort();
    assert.deepEqual(inventory(second), inventory(source));
    for (const path of inventory(source))
      assert.deepEqual(readFileSync(join(second, path)), readFileSync(join(source, path)));
    renameSync(second, join(market, "plugins", folder));
  }
  if (sharedName) return; // The name probe builds a separate catalog per plugin.
  if (probeMixedStop) {
    // A separate counterexample, never a supported compiler output. Put
    // the same portable Stop in both packages after the named builds.
    for (const name of names) {
      const path = join(market, "plugins", name, "hooks.json");
      const document = read(path);
      document.hooks.Stop = document.hooks.UserPromptSubmit;
      json(path, document);
    }
  }
  json(join(market, ".github/plugin/marketplace.json"), {
    name: "export-capture",
    owner: { name: "capture" },
    plugins: names.map((name) => ({ name, source: `./plugins/${name}`, version: "1.0.0" })),
  });
}

// A git marketplace is a snapshot. Serve only this run's fixture repository
// over loopback, in a separate launch, as in installed-plugin-probe.mjs.
async function serve(run, market) {
  const launch = copilotLaunch(run);
  const root = join(run, "serve");
  mkdirSync(root);
  const git = (...args) => runInLaunch(launch, "git", args, { cwd: market, encoding: "utf8" });
  const commit = () => {
    git("add", "-A");
    git("-c", "user.email=capture@example.invalid", "-c", "user.name=capture", "commit", "-qm", "fixture");
  };
  git("init", "-q");
  commit();
  const bare = join(root, "market.git");
  git("clone", "-q", "--bare", market, bare);
  const server = createServer((request, response) => {
    const target = new URL(request.url, "http://127.0.0.1");
    if (!/^\/market\.git\/(?:info\/refs|git-upload-pack)$/.test(target.pathname)) {
      response.writeHead(404).end();
      return;
    }
    answerWithGitCgi(request, response, () =>
      spawnInLaunch(launch, "git", ["http-backend"], {
        cwd: root,
        extra: {
          GIT_PROJECT_ROOT: root,
          GIT_HTTP_EXPORT_ALL: "1",
          PATH_INFO: target.pathname,
          QUERY_STRING: target.search.slice(1),
          REQUEST_METHOD: request.method,
          CONTENT_TYPE: request.headers["content-type"] ?? "",
          ...(request.headers["git-protocol"] === undefined ? {} : { GIT_PROTOCOL: request.headers["git-protocol"] }),
        },
      }),
    );
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return {
    url: `http://127.0.0.1:${server.address().port}/market.git`,
    close: () => server.close(),
    update() {
      commit();
      git("push", "-q", bare, "HEAD");
    },
  };
}

// Submit the exact text of a blocked continuation as a real user request.
// The reason comes from either a portable sibling or the guard's own plugin.
export function verifyPromptReentry({ rows, requests, result, markers, prompt }, verb, session, project, source) {
  const reason = markers.stopb + verb;
  const blockedReason = markers.stopb + "Intercept";
  // [native prompts, stop flags, model requests, exit code, denial reason]
  const [prompts, flags, turns, code, denial] = {
    Describe: [[prompt, reason], [false, true], 2, 0],
    Deny: [[prompt], [], 0, 1, markers.reason],
    Own: [[prompt], [], 0, 1, markers.own],
    Sibling: [[prompt], [], 0, 1, markers.sibling],
    Intercept: [[prompt, reason], [false], 1, 1, markers.reason],
    Abstain: [[prompt], [false], 1, 0],
    Repeat: [[blockedReason], [], 0, 1, markers.reason],
    Fail: [[prompt], [false], 1, 0],
    Updated: [[prompt, reason], [false, true], 2, 0],
  }[verb];
  const start = verb === "Describe" || verb === "Updated";
  if (verb === "Repeat") assert.equal(prompt, blockedReason);
  const native = rows.filter((row) => row.kind === "ts");
  assert.deepEqual(native.map((row) => row.input.prompt).sort(), prompts.sort());
  for (const { input, harness } of native) {
    assert.deepEqual(harness, { id: "copilot", nativeEvent: "userPromptSubmitted" });
    assert.equal(typeof input.timestamp, "number");
    assert.deepEqual(input, { sessionId: session, cwd: project, prompt: input.prompt, timestamp: input.timestamp });
  }
  const starts = rows.filter((row) => row.kind === "session");
  assert.equal(starts.length, source === "pair" ? 0 : 1);
  for (const { input, harness } of starts) {
    assert.deepEqual(harness, { id: "copilot", nativeEvent: "sessionStart" });
    assert.equal(input.cwd, project);
    assert.equal(input.source, start ? "new" : "resume");
    assert.equal(input.sessionId, session);
  }
  const stops = rows.filter((row) => row.kind === "stop");
  const nativeFlags = source === "sibling" ? [] : flags;
  assert.deepEqual(
    stops.map((row) => row.active),
    nativeFlags,
  );
  assert.deepEqual(
    stops.map((row) => row.input.stop_hook_active),
    nativeFlags,
  );
  for (const { root, input, harness } of stops) {
    assert.equal(root, native[0].root);
    assert.equal(input.sessionId, session);
    assert.equal(input.cwd, project);
    assert.deepEqual(harness, { id: "copilot", nativeEvent: "agentStop" });
  }
  const portable = rows.filter((row) => row.kind === "a" || row.kind === "b");
  assert.equal(rows.length, native.length + starts.length + stops.length + portable.length);
  const expected =
    source === "solo"
      ? []
      : [
          ...(start ? ["a:SessionStart", "b:SessionStart"] : []),
          "a:UserPromptSubmit",
          "b:UserPromptSubmit",
          ...(source === "sibling" ? flags.map((active) => `b:Stop:${active}`) : []),
        ];
  const observed = portable.map(({ kind, input }) => {
    const { hook_event_name: event } = input;
    assert.equal(input.session_id, session);
    assert.equal(input.cwd, project);
    if (event === "UserPromptSubmit") assert.equal(input.prompt, prompt);
    if (event !== "Stop") return `${kind}:${event}`;
    assert.equal(typeof input.continuation_active, "boolean");
    return `${kind}:${event}:${input.continuation_active}`;
  });
  assert.deepEqual(observed.sort(), expected.sort());
  assert.equal(result.code, code, result.stderr);
  if (denial) assert(result.stderr.includes(denial));
  assert.equal(result.stderr.includes(markers.reason), denial === markers.reason);
  assert.equal(requests.length, turns);
  for (const request of requests) {
    const messages = JSON.stringify(request.messages);
    assert(!messages.includes(blockedReason));
    assert(!messages.includes(markers.forbidden));
    assert(!messages.includes(markers.reason));
    assert(!messages.includes(markers.failure));
    assert.equal(messages.split(prompt).length - 1, 1);
  }
  if (turns === 2) {
    assert(!JSON.stringify(requests[0].messages).includes(reason));
    const next = requests[1].messages.at(-1).content;
    assert.equal(next.split(reason).length - 1, 1);
    assert(next.includes(markers.first + "\n\n" + markers.last));
  }
}

// Count context in the full model history. A denial must also keep the
// context that other handlers returned for that prompt out of later turns.
export function verifyNativePair({ rows, requests, markers, prompt }, verb, mode, denied) {
  const fresh = verb === "Describe" || verb === "Updated";
  const root = rows.find(({ kind }) => kind === "a").PLUGIN_ROOT;
  for (const row of rows.filter((row) => !row.PLUGIN_ROOT)) assert.equal(row.root, root);
  if (!requests.length) denied.push(prompt);
  for (const [index, request] of requests.entries()) {
    const messages = JSON.stringify(request.messages);
    for (const blocked of denied) assert(!messages.includes(blocked));
    for (const key of ["starta", "startb"]) assert.equal(messages.split(markers[key]).length - 1, 1);
    for (const key of ["session", "resumed"])
      assert.equal(messages.split(markers[key]).length - 1, Number(mode === "full" && fresh === (key === "session")));
    const additions = fresh ? 1 : verb === "Fail" ? 3 : 2;
    assert.equal(messages.split(markers.a).length - 1, additions);
    assert.equal(messages.split(markers.b).length - 1, Math.min(additions, 2));
    // The native prompt chain runs once more for the allowed continuation.
    const ordered = markers.first + "\\n\\n" + markers.last;
    assert.equal(messages.split(ordered).length - 1, additions + Number(!fresh) + index);
  }
  if (!requests.length) return;
  const submitted = requests[0].messages.at(-1).content;
  assert.equal(submitted.includes(markers.a), verb !== "Abstain");
  assert.equal(submitted.includes(markers.b), verb !== "Abstain" && verb !== "Fail");
  assert.equal(submitted.includes(markers.first + "\n\n" + markers.last), verb !== "Abstain");
}

// The selected stop handlers share one continuation. Files are sorted by capture time;
// compare order only within one handler, across successive model requests.
export function verifyStopCompanion({ rows, requests, markers }, verb, companion, withoutPortableStop = false) {
  const native = companion !== "session";
  const denied = verb === "Own" || verb === "Sibling";
  const reasons = withoutPortableStop
    ? ["Describe", "Later", "Updated"].includes(verb)
      ? [markers.stopts + verb]
      : []
    : [
        ...(["Describe", "Updated"].includes(verb) ? [markers.stopa + verb] : []),
        ...(["Describe", "Later"].includes(verb) ? [markers.stopb + verb] : []),
        ...(native && ["Describe", "Abstain"].includes(verb) ? [markers.stopts + verb] : []),
      ];
  const flags = denied ? [] : reasons.length ? [false, true] : [false];
  assert.equal(requests.length, flags.length);
  for (const kind of ["a", "b"]) {
    const stops = rows.filter((row) => row.kind === kind && row.input.hook_event_name === "Stop");
    assert.deepEqual(
      stops.map((row) => row.input.continuation_active),
      withoutPortableStop ? [] : flags,
    );
  }
  const stops = rows.filter((row) => row.kind === "stop");
  assert.deepEqual(
    stops.map((row) => row.active),
    native ? flags : [],
  );
  assert.deepEqual(
    stops.map((row) => row.input.stop_hook_active),
    native ? flags : [],
  );
  for (const [i, request] of requests.entries()) {
    const messages = JSON.stringify(request.messages);
    for (const marker of [markers.stopa, markers.stopb, markers.stopts]) {
      const reason = marker + verb;
      const expected = Number(i === 1 && reasons.includes(reason));
      assert.equal(messages.split(reason).length - 1, expected);
      if (expected) assert(request.messages.at(-1).content.includes(reason));
    }
  }
}

export async function drive({
  run,
  exe,
  route,
  playback,
  negative = false,
  namedVersion,
  probeMixedStop = false,
  probeSiblingStop = false,
  probeNativeStop,
  stopCompanion,
  withoutPortableStop = false,
  probePluginNames = false,
  delegation,
}) {
  assert(["dir", "local", "git"].includes(route));
  assert(!(negative && namedVersion));
  const probes = [
    probeMixedStop,
    probeSiblingStop,
    probeNativeStop,
    stopCompanion,
    probePluginNames,
    delegation,
  ].filter(Boolean);
  assert(!probes.length || (namedVersion && probes.length === 1));
  if (probeNativeStop !== undefined) assert(["solo", "overlay", "pair", "full"].includes(probeNativeStop));
  const nativePair = probeNativeStop === "pair" || probeNativeStop === "full";
  const reentry = probeSiblingStop ? "sibling" : probeNativeStop;
  if (stopCompanion !== undefined) assert(["session", "stop", "both"].includes(stopCompanion));
  if (withoutPortableStop) assert(stopCompanion === "stop" || stopCompanion === "both");
  if (delegation !== undefined) assert(["standard", "mixed", "native"].includes(delegation));
  if (delegation === "native") assert.equal(route, "dir");
  const { playbackLaunch, runLaunched, startModelPlayback } = playback;
  const markers = Object.fromEntries(
    [
      "a",
      "b",
      "starta",
      "startb",
      "first",
      "last",
      "reason",
      "sibling",
      "own",
      "session",
      "resumed",
      "forbidden",
      "failure",
      "stopa",
      "stopb",
      "stopts",
      "blocked",
      "unknown",
      "otherTool",
      "review",
      "finish",
    ].map((key) => [key, randomUUID()]),
  );
  const market = join(run, "local market");
  const sink = join(run, "captured");
  const project = join(run, "project");
  mkdirSync(project);
  mkdirSync(sink);
  const sharedName = probePluginNames ? "same-name" : undefined;
  const names =
    delegation === "native" || probeNativeStop === "solo" ? ["mixed-export"] : ["mixed-export", "other-plugin"];
  assemble(run, market, sink, markers, {
    names,
    namedVersion,
    probeMixedStop,
    probeSiblingStop,
    probeNativeStop,
    stopCompanion,
    withoutPortableStop,
    sharedName,
    delegation,
  });
  const launch = playbackLaunch(project, "copilot", { own: { COPILOT_HOME: "copilot-home" }, drop: COPILOT_DROP });
  const invoke = (args, extra) => runLaunched(launch, exe, args, { extra, timeoutMs: 90000 });
  const checked = async (args) => {
    const result = await invoke(args);
    assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`);
    console.log(result.stdout.trim());
  };
  await checked(["--version", "--no-auto-update"]);
  const submit = async (args, server) => {
    const prior = new Set(copilotLogFindings(launch.root).logs);
    const result = await invoke(args, {
      COPILOT_PROVIDER_BASE_URL: `${server.baseUrl}/v1`,
      COPILOT_PROVIDER_TYPE: "openai",
      COPILOT_PROVIDER_WIRE_API: "completions",
      COPILOT_PROVIDER_API_KEY: "hooknostic-playback",
      COPILOT_PROVIDER_MODEL_ID: "gpt-5.4",
      COPILOT_PROVIDER_WIRE_MODEL: "hooknostic-playback",
      COPILOT_PROVIDER_MAX_PROMPT_TOKENS: "128000",
      COPILOT_PROVIDER_MAX_OUTPUT_TOKENS: "8192",
    });
    assertNoCopilotAccount(launch.root, route);
    const logs = copilotLogFindings(launch.root)
      .logs.filter((file) => !prior.has(file))
      .map((file) => readFileSync(join(launch.root, file), "utf8"));
    assert(offlineIndicators(logs).offlineMode, `Missing offline mode confirmation: ${result.stderr}`);
    return result;
  };
  const roots = names.map((name) => join(market, "plugins", name));
  const control = async (label, prompt, { session, dirs = route === "dir" ? roots : [], actions = [] } = {}) => {
    const seen = new Set(readdirSync(sink));
    const server = await startModelPlayback("openai-chat", "rewrite", [...actions, { kind: "text", text: "done" }]);
    try {
      const result = await submit(
        [
          ...(session ? [`--resume=${session}`] : ["--trust-folder"]),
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
      json(join(run, `${label}.json`), capture);
      assert.deepEqual(server.errors, []);
      console.log(`${label}: exit ${result.code}, ${server.requests.length} requests, ${rows.length} invocations`);
      return capture;
    } finally {
      await server.close();
    }
  };
  if (probePluginNames) return probeNames({ run, route, sharedName, checked, control, serve, roots });
  const hosted = route === "git" ? await serve(run, market) : undefined;
  try {
    if (route !== "dir") {
      await checked(["plugin", "marketplace", "add", hosted?.url ?? market]);
      for (const name of names) await checked(["plugin", "install", `${name}@export-capture`]);
    }
    if (delegation) return await probeDelegation(delegation, control, project);
    let session;
    const denied = [];
    const seen = new Set();
    const state = new Map();
    const reentryVerbs = nativePair
      ? ["Describe", "Deny", "Own", "Sibling", "Intercept", "Abstain", "Repeat", "Fail", "Updated"]
      : ["Describe", "Intercept", "Abstain", "Repeat"];
    const verbs = reentry
      ? reentryVerbs
      : negative
        ? ["Deny"]
        : probeMixedStop
          ? ["Describe"]
          : [
              "Describe",
              ...(stopCompanion ? [] : ["Deny"]),
              ...(namedVersion ? ["Own"] : []),
              "Sibling",
              "Later",
              "Fail",
              "Abstain",
              "Updated",
            ];
    for (const verb of verbs) {
      if (verb === "Updated") {
        const manifest = join(market, "plugins", names[0], "plugin.json");
        json(manifest, { ...read(manifest), version: "1.0.1" });
        const catalog = join(market, ".github/plugin/marketplace.json");
        const index = read(catalog);
        index.plugins[0].version = "1.0.1";
        json(catalog, index);
        if (hosted) {
          hosted.update();
          await checked(["plugin", "update", `${names[0]}@export-capture`]);
        }
        session = undefined;
      }
      const prompt = verb === "Repeat" ? markers.stopb + "Intercept" : `${verb} ${randomUUID()}`;
      // Stop has no prompt. Tell the test handlers which reply to send
      // outside the package so copied and live installs see the same step.
      writeFileSync(join(run, "step"), verb);
      const stopped = !namedVersion || probeMixedStop || reentry || Boolean(stopCompanion);
      const more =
        (stopped && ["Describe", "Later", "Updated"].includes(verb)) ||
        (verb === "Abstain" && !withoutPortableStop && (stopCompanion === "stop" || stopCompanion === "both"));
      const actions = namedVersion || negative ? [] : toolActions(verb);
      const server = await startModelPlayback("openai-chat", "rewrite", [
        ...actions,
        { kind: "text", text: "done" },
        ...(more ? [{ kind: "text", text: "continued" }] : []),
      ]);
      try {
        const result = await submit(
          [
            ...(session ? [] : ["--trust-folder"]),
            "--disable-client-telemetry",
            "--no-auto-update",
            ...(route === "dir" ? names.flatMap((name) => ["--plugin-dir", join(market, "plugins", name)]) : []),
            ...(session ? [`--resume=${session}`] : []),
            "-p",
            prompt,
          ],
          server,
        );
        const rows = readdirSync(sink)
          .sort()
          .filter((file) => !seen.has(file))
          .map((file) => {
            seen.add(file);
            return read(join(sink, file));
          });
        const capture = {
          result,
          prompt,
          markers,
          requests: server.requests,
          errors: server.errors,
          rows,
        };
        json(join(run, `${verb}.json`), capture);
        const messages = JSON.stringify(server.requests[0]?.messages ?? []);
        const count = (marker) => messages.split(marker).length - 1;
        console.log(
          `${route} ${verb}: exit ${result.code}, ${server.requests.length} requests, ${rows
            .map((row) => row.kind)
            .sort()
            .join(",")}`,
        );
        assert.deepEqual(server.errors, []);
        if (negative) {
          assert.deepEqual(rows, []);
          assert.equal(result.code, 0);
          assert.equal(count(prompt), 1);
          continue;
        }
        const start = !session;
        session ??= reentry
          ? rows.find((row) => row.kind === "ts")?.input.sessionId
          : rows.find((row) => row.kind === "a")?.input.session_id;
        assert(session);
        let portable = rows.filter((row) => row.input.hook_event_name);
        if (!reentry || nativePair) {
          for (const row of portable) {
            const root = row.PLUGIN_ROOT ?? row.root;
            assert.equal(root, row.cwd);
            const dir = roots[Number(row.kind === "b")];
            if (hosted) assert(root.startsWith(launch.root) && root !== dir);
            else assert.equal(root, dir);
            if (row.kind !== "a" && row.kind !== "b") continue;
            assert(isAbsolute(row.PLUGIN_DATA));
            assert.equal(row.PLUGIN_DATA, row.dataArg);
            if (state.has(row.kind)) assert.equal(state.get(row.kind), row.PLUGIN_DATA);
            state.set(row.kind, row.PLUGIN_DATA);
            if (verb !== "Describe") assert.equal(row.prior, row.kind);
            assert.equal(row.version, verb === "Updated" && row.kind === "a" ? "1.0.1" : "1.0.0");
          }
          assert.notEqual(state.get("a"), state.get("b"));
        }
        if (reentry) {
          verifyPromptReentry(capture, verb, session, project, reentry);
          if (nativePair) verifyNativePair(capture, verb, reentry, denied);
          continue;
        }
        if (namedVersion) {
          const native = rows.filter((row) => !row.input.hook_event_name);
          if (probeMixedStop) {
            const extra = native.findIndex((row) => row.kind === "ts" && row.input.prompt !== prompt);
            assert.notEqual(extra, -1, "Expected native prompt delivery of the combined Stop reasons");
            const [again] = native.splice(extra, 1);
            assert.equal(again.input.sessionId, session);
            assert.deepEqual(
              again.input.prompt.split("\n\n").sort(),
              [markers.stopa + verb, markers.stopb + verb].sort(),
            );
          }
          if (stopCompanion) verifyStopCompanion(capture, verb, stopCompanion, withoutPortableStop);
          assert.deepEqual(
            native
              .filter((row) => !stopCompanion || row.kind !== "stop")
              .map((row) => row.kind)
              .sort(),
            [...(stopCompanion === "stop" ? [] : ["session"]), ...(stopCompanion ? [] : ["ts"])],
          );
          for (const row of native) {
            const isStart = row.kind === "session";
            assert.equal(row.harness.id, "copilot");
            assert.equal(
              row.harness.nativeEvent,
              isStart ? "sessionStart" : row.kind === "stop" ? "agentStop" : "userPromptSubmitted",
            );
            assert.equal(row.input.sessionId, session);
            assert.equal(row.input.cwd, project);
            if (isStart) assert.equal(row.input.source, start ? "new" : "resume");
            else if (row.kind === "ts") assert.equal(row.input.prompt, prompt);
            assert.equal(row.root, portable.find((row) => row.kind === "a").PLUGIN_ROOT);
          }
        } else {
          assert.equal(rows.length, portable.length);
          if (actions.length)
            portable = verifyTools({ verb, rows, project, session, markers, requests: server.requests });
        }
        const prevented = ["Deny", "Own", "Sibling"].includes(verb);
        const stopKinds = withoutPortableStop ? [] : namedVersion ? ["a", "b"] : ["a", "b", "stop"];
        const groups = [
          ["SessionStart", start ? (namedVersion ? ["a", "b"] : ["a", "b", "session"]) : []],
          ["UserPromptSubmit", namedVersion ? ["a", "b"] : ["a", "b", "ts"]],
          ["Stop", stopped && !prevented ? stopKinds : [], false],
          ["Stop", more ? stopKinds : [], true],
        ];
        assert.equal(
          portable.length,
          groups.reduce((sum, [, kinds]) => sum + kinds.length, 0),
        );
        for (const [event, kinds, active] of groups) {
          const group = portable.filter(
            (row) => row.input.hook_event_name === event && row.input.continuation_active === active,
          );
          assert.deepEqual(group.map((row) => row.kind).sort(), kinds);
          for (const row of group) {
            assert.deepEqual(row.input, {
              hook_event_name: event,
              session_id: session,
              cwd: project,
              ...(event === "UserPromptSubmit" ? { prompt } : {}),
              ...(event === "Stop" ? { continuation_active: active } : {}),
            });
            if (row.kind === "stop") assert.equal(row.active, active);
          }
        }
        if (prevented) {
          denied.push(prompt);
          assert.equal(server.requests.length, 0);
          assert.equal(result.code, 1);
          assert(
            result.stderr.includes(verb === "Deny" ? markers.reason : verb === "Own" ? markers.own : markers.sibling),
          );
        } else {
          assert.equal(result.code, 0, result.stderr);
          assert.equal(server.requests.length, actions.length + (more ? 2 : 1));
          if (more && !stopCompanion) {
            const next = server.requests.at(-1).messages.at(-1).content;
            for (const [reason, expected] of [
              [markers.stopa + verb, verb !== "Later"],
              [markers.stopb + verb, verb !== "Updated"],
              [markers.stopts + verb, verb === "Describe" && !namedVersion],
            ]) {
              if (expected) assert.equal(count(reason), 0);
              assert.equal(next.split(reason).length - 1, Number(expected), next);
            }
            if (probeMixedStop) assert(next.includes(markers.first + "\n\n" + markers.last));
          }
          assert.equal(count(prompt), 1);
          for (const marker of [
            ...denied,
            markers.forbidden,
            markers.failure,
            markers.stopa + "Later",
            markers.stopa + "Fail",
            markers.stopb + "Fail",
          ])
            for (const request of server.requests) assert(!JSON.stringify(request.messages).includes(marker));
          for (const key of ["starta", "startb"]) assert.equal(count(markers[key]), 1, key);
          const resumed = namedVersion && !start;
          assert.equal(count(markers.session), !resumed && stopCompanion !== "stop" ? 1 : 0);
          assert.equal(count(markers.resumed), resumed && stopCompanion !== "stop" ? 1 : 0);
          const expected = start ? 1 : verb === "Later" ? 2 : 3;
          assert.equal(
            count(markers.first + (namedVersion ? "\\n\\n" : "\\n") + markers.last),
            stopCompanion ? 0 : expected,
          );
          assert.equal(count(markers.a), expected);
          assert.equal(count(markers.b), Math.min(expected, 2));
        }
      } finally {
        await server.close();
      }
    }
  } finally {
    hosted?.close();
  }
}

if (import.meta.main) {
  const {
    values: {
      prefix,
      scratch,
      route,
      negative,
      "named-version": namedVersion,
      "probe-mixed-stop": probeMixedStop,
      "probe-sibling-stop": probeSiblingStop,
      "probe-native-stop": probeNativeStop,
      "probe-names": probePluginNames,
      "probe-delegation": delegation,
      "stop-companion": stopCompanion,
      "without-portable-stop": withoutPortableStop,
    },
  } = parseArgs({
    options: {
      prefix: { type: "string" },
      scratch: { type: "string" },
      route: { type: "string", default: "dir" },
      negative: { type: "boolean" },
      "named-version": { type: "string" },
      "probe-mixed-stop": { type: "boolean" },
      "probe-sibling-stop": { type: "boolean" },
      "probe-native-stop": { type: "string" },
      "probe-names": { type: "boolean" },
      "probe-delegation": { type: "string" },
      "stop-companion": { type: "string" },
      "without-portable-stop": { type: "boolean" },
    },
  });
  const exe = resolve(
    prefix,
    `node_modules/@github/copilot-${process.platform}-${process.arch}/copilot${process.platform === "win32" ? ".exe" : ""}`,
  );
  assertScratchInstall(exe, resolve(prefix), npmGlobalModules());
  register(new URL("../../scripts/ts-resolve-hook.mjs", import.meta.url));
  const playback = await import("../../packages/cli/test/harness-playback.ts");
  const run = freshRunFolder(resolve(scratch), "compiler");
  console.log(run);
  await drive({
    run,
    exe,
    route,
    playback,
    negative,
    namedVersion,
    probeMixedStop,
    probeSiblingStop,
    probeNativeStop,
    stopCompanion,
    withoutPortableStop,
    probePluginNames,
    delegation,
  });
}
