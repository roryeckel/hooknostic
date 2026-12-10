// Reviewed, explicit promotion. OAuth credentials belong only to the local issuer.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { register } from "node:module";
import { userInfo } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promoteFiles } from "./promote-files.mjs";
register(new URL("../../scripts/ts-resolve-hook.mjs", import.meta.url));
const { decodeOpenCodeV2 } = await import("../../packages/adapter-opencode/src/v2/decode.ts");
const { opencodeV2Harness } = await import("../../packages/adapter-opencode/src/v2/harness.ts");
const destination = new URL("../../fixtures/opencode/2.0/", import.meta.url);
const redact = text => text.replaceAll(`Users\\\\${userInfo().username}\\\\`, "Users\\\\user\\\\").replaceAll(`Users/${userInfo().username}/`, "Users/user/");
const read = async (root, name) => JSON.parse(await readFile(join(root, name), "utf8"));
const write = (name, data) => writeFile(new URL(name, destination), redact(JSON.stringify(data, null, 2)) + "\n");
// All of one promotion's files or none, under a lock, never replacing another
// record (promote-files.mjs). The approval and prompt-context modes use it.
const promote = files =>
  promoteFiles(fileURLToPath(destination), files.map(([name, data]) => [name, redact(JSON.stringify(data, null, 2)) + "\n"]));
const events = async root => (await readFile(join(root, "captured/events.jsonl"), "utf8")).trim().split("\n").map(JSON.parse);
// `promote-audits.mjs subagent-background <subagent-root>`: only the 2.3.0
// background launch and the child's inbox item from one `subagent` drive. The
// reference-build audit files above are left as they are.
if (process.argv[2] === "subagent-background") {
  const rows = await events(process.argv[3]);
  const input = JSON.parse(redact(JSON.stringify(rows.find(row => row.hook === "execute.after" && row.event.tool === "subagent"))));
  if (input.event.result?.output?.status !== "running") throw new Error("not a background subagent launch");
  const { raw, ...canonical } = decodeOpenCodeV2(input, { targetId: "opencode", harnessVersion: opencodeV2Harness.referenceVersion });
  await write("tool-subagent-background-after.input.json", input);
  await write("tool-subagent-background-after.canonical.json", canonical);
  // An unmapped bus event, so not a *.input.json decode case (as turn-fields/).
  const inbox = rows.find(row => row.hook === "event" && row.event.type === "session.inbox.enqueued" &&
    row.event.data?.item?.payload?.metadata?.source === "subagent");
  if (inbox?.event.data.item.payload.metadata.childID !== input.event.result.output.sessionID) throw new Error("no inbox item for the child");
  await mkdir(new URL("subagent-background/", destination), { recursive: true });
  await write("subagent-background/inbox-subagent-completed.json", inbox);
  process.exit(0);
}
// `promote-audits.mjs background-result <subagent-root>`: only the child's
// inbox item from one `subagent` drive on a build that wraps the child's result
// as `<background-result kind="subagent">` (2.4.0 and later). The 2.3.0 files
// above are left as they are.
if (process.argv[2] === "background-result") {
  const rows = await events(process.argv[3]);
  const launch = rows.find(row => row.hook === "execute.after" && row.event.tool === "subagent");
  if (launch?.event.result?.output?.status !== "running") throw new Error("not a background subagent launch");
  const inbox = rows.find(row => row.hook === "event" && row.event.type === "session.inbox.enqueued" &&
    row.event.data?.item?.payload?.metadata?.source === "subagent");
  if (inbox?.event.data.item.payload.metadata.childID !== launch.event.result.output.sessionID) throw new Error("no inbox item for the child");
  if (!inbox.event.data.item.payload.text.startsWith('<background-result kind="subagent" ')) throw new Error("not a background-result message");
  await mkdir(new URL("subagent-background/", destination), { recursive: true });
  await write("subagent-background/inbox-background-result.json", inbox);
  process.exit(0);
}
// `promote-audits.mjs watch-variants <events.jsonl> <suffix>`: a harness-watch
// drift capture (the `drift-verdict-opencode-v2` artifact's
// `captured-opencode-v2/events.jsonl`). For each of the context, shell
// execute.before and shell execute.after variants, the first snapshot whose
// shape no committed fixture of that variant has becomes
// `<base>-<suffix>.input.json`, with its canonical form. Nothing is projected
// or deleted; a variant whose every snapshot already matches is skipped.
if (process.argv[2] === "watch-variants") {
  const { shapeOf, variantOf } = await import("../../scripts/compare-capture-shapes.mjs");
  const suffix = process.argv[4];
  if (!/^[a-z0-9-]+$/.test(suffix ?? "")) throw new Error("give a lowercase suffix");
  const rows = (await readFile(process.argv[3], "utf8")).trim().split("\n").map(JSON.parse);
  const { readdir } = await import("node:fs/promises");
  const committed = await Promise.all((await readdir(destination)).filter(name => name.endsWith(".input.json"))
    .map(async name => JSON.parse(await readFile(new URL(name, destination), "utf8"))));
  const known = variant => committed.filter(fixture => variantOf("opencode-v2", fixture) === variant)
    .map(fixture => JSON.stringify(shapeOf(fixture)));
  for (const [variant, base] of [["context", "context"], ["execute.before+shell", "tool-before"], ["execute.after+shell", "tool-after"]]) {
    const shapes = known(variant);
    const row = rows.find(candidate => variantOf("opencode-v2", candidate) === variant && !shapes.includes(JSON.stringify(shapeOf(candidate))));
    if (row === undefined) continue;
    const input = JSON.parse(redact(JSON.stringify(row)));
    const { raw, ...canonical } = decodeOpenCodeV2(input, { targetId: "opencode", harnessVersion: opencodeV2Harness.referenceVersion });
    await write(`${base}-${suffix}.input.json`, input);
    await write(`${base}-${suffix}.canonical.json`, canonical);
  }
  process.exit(0);
}
// `promote-audits.mjs alias <version>=<alias-root> ...`: `alias` drives
// (README, "bash and cwd repair"), each named by the build it ran. Every
// drive's tool hooks and the bus events that say what the model sent become
// `alias/events-<version>.jsonl`. The decode cases come from the first drive
// that shows each boundary: the hook seeing `bash` itself, the repaired call's
// completion with the harness's note, and the `cwd` call dropped and renamed.
if (process.argv[2] === "alias") {
  await mkdir(new URL("alias/", destination), { recursive: true });
  const cases = {};
  const tools = ["session.tool.input.started", "session.tool.called", "session.tool.failed", "session.tool.success"];
  for (const argument of process.argv.slice(3)) {
    const [version, root] = [argument.slice(0, argument.indexOf("=")), argument.slice(argument.indexOf("=") + 1)];
    if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`${argument}: name each drive as <version>=<root>`);
    const rows = JSON.parse(redact(JSON.stringify(await events(root))));
    const sequence = rows.filter(row => row.hook === "execute.before" || row.hook === "execute.after" ||
      (row.hook === "event" && tools.includes(row.event.type)));
    await writeFile(new URL(`alias/events-${version}.jsonl`, destination), sequence.map(row => JSON.stringify(row)).join("\n") + "\n");
    const hook = (name, id) => rows.find(row => row.hook === name && row.event.id === id);
    const bash = hook("execute.before", "call_probe_1");
    const ran = hook("execute.after", "call_probe_1");
    const cwd = hook("execute.before", "call_probe_3")?.event.input;
    if (bash?.event.tool === "bash") cases["tool-bash-before"] ??= bash;
    if (ran?.event.tool === "shell" && JSON.stringify(ran.event.result?.content).includes('There is no \\"bash\\" tool'))
      cases["tool-bash-repaired-after"] ??= ran;
    if (cwd !== undefined && !("cwd" in cwd)) {
      const shell = hook("execute.before", "call_probe_3");
      if ("workdir" in cwd) cases["tool-shell-cwd-renamed-before"] ??= shell;
      else cases["tool-shell-cwd-dropped-before"] ??= shell;
    }
  }
  for (const name of ["tool-bash-before", "tool-bash-repaired-after", "tool-shell-cwd-dropped-before", "tool-shell-cwd-renamed-before"]) {
    const input = cases[name];
    if (input === undefined) throw new Error(`no drive shows ${name}`);
    const { raw, ...canonical } = decodeOpenCodeV2(input, { targetId: "opencode", harnessVersion: opencodeV2Harness.referenceVersion });
    await write(`${name}.input.json`, input);
    await write(`${name}.canonical.json`, canonical);
  }
  process.exit(0);
}
// `promote-audits.mjs shell-background <version>=<root> ...`: `shell-background`
// drives (README, "Shell timeouts and background commands"), named by build
// and given oldest first. The decode cases: the first build's completion of
// the command that outlived its timeout when it was killed, and when it was
// moved to the background. Each build's synthetic inbox item carrying a
// background command's result becomes `shell-background/inbox-<version>.json`.
if (process.argv[2] === "shell-background") {
  await mkdir(new URL("shell-background/", destination), { recursive: true });
  const cases = {};
  for (const argument of process.argv.slice(3)) {
    const [version, root] = [argument.slice(0, argument.indexOf("=")), argument.slice(argument.indexOf("=") + 1)];
    if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`${argument}: name each drive as <version>=<root>`);
    const rows = JSON.parse(redact(JSON.stringify(await events(root))));
    const timedOut = rows.find((row) => row.hook === "execute.after" && row.event.id === "call_probe_1");
    const text = JSON.stringify(timedOut?.event.result?.content ?? "");
    if (text.includes("was moved to the background")) cases["tool-shell-timeout-background-after"] ??= timedOut;
    else if (text.includes("timed out")) cases["tool-shell-timeout-after"] ??= timedOut;
    const inbox = rows.find((row) => row.hook === "event" && row.event.type === "session.inbox.enqueued" &&
      row.event.data?.item?.type === "synthetic" && /^<(shell|background-result kind="shell")/.test(row.event.data.item.payload?.text ?? ""));
    if (!inbox) throw new Error(`${root}: no background shell result reached the inbox`);
    await write(`shell-background/inbox-${version}.json`, inbox);
  }
  for (const name of ["tool-shell-timeout-after", "tool-shell-timeout-background-after"]) {
    const input = cases[name];
    if (input === undefined) throw new Error(`no drive shows ${name}`);
    const { raw, ...canonical } = decodeOpenCodeV2(input, { targetId: "opencode", harnessVersion: opencodeV2Harness.referenceVersion });
    await write(`${name}.input.json`, input);
    await write(`${name}.canonical.json`, canonical);
  }
  process.exit(0);
}
// `promote-audits.mjs codemode <version>=<root> ...`: `codemode-ask` drives
// (README, "Code Mode call ids and permission prompts"), named by build and
// given oldest first. Each becomes `codemode/codemode-<version>.json`: what
// codemode-audit.mjs recorded, without its raw rows. The decode cases come
// from the first build whose inner calls have ids of their own: the inner
// MCP call's execute.before, and the permission evaluation it raised.
if (process.argv[2] === "codemode") {
  await mkdir(new URL("codemode/", destination), { recursive: true });
  const cases = {};
  for (const argument of process.argv.slice(3)) {
    const [version, root] = [argument.slice(0, argument.indexOf("=")), argument.slice(argument.indexOf("=") + 1)];
    if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`${argument}: name each drive as <version>=<root>`);
    const { records, pending, mcpCalls, requests, ...audit } = JSON.parse(redact(await readFile(join(root, "codemode.json"), "utf8")));
    await write(`codemode/codemode-${version}.json`, {
      ...audit,
      pending: pending.map((p) => ({ id: p.id, action: p.action, resources: p.resources, source: p.source })),
    });
    const outer = records.find((r) => r.hook === "execute.before" && r.event.tool === "execute");
    const inner = records.find((r) => r.hook === "execute.before" && r.event.tool === "hooknostic_hooknostic_echo");
    const evaluation = records.find((r) => r.hook === "evaluate" && r.event.effect === "ask");
    if (outer && inner && evaluation && inner.event.id !== outer.event.id && cases["permission-ask-codemode"] === undefined) {
      if (evaluation.event.source?.id !== outer.event.id) throw new Error(`${root}: the prompt does not carry the program's id`);
      cases["permission-ask-codemode"] = evaluation;
      cases["tool-mcp-inner-own-id-before"] = inner;
    }
  }
  for (const name of ["permission-ask-codemode", "tool-mcp-inner-own-id-before"]) {
    const input = cases[name];
    if (input === undefined) throw new Error(`no drive shows ${name}`);
    const { raw, ...canonical } = decodeOpenCodeV2(input, { targetId: "opencode", harnessVersion: opencodeV2Harness.referenceVersion });
    await write(`${name}.input.json`, input);
    await write(`${name}.canonical.json`, canonical);
  }
  process.exit(0);
}
// `promote-audits.mjs decline <version>=<root> ...`: `decline` and
// `decline-reply` drives (README, "Permission decline and siblings"), named
// by build and given oldest first. Each becomes `decline/<effect>-<version>.json`:
// what decline-audit.mjs recorded per scenario, without its raw rows. The
// decode cases: the first build's declined execution that ends with reason
// `user`, and the newest build's call the hook's deny failed.
if (process.argv[2] === "decline") {
  await mkdir(new URL("decline/", destination), { recursive: true });
  const cases = {};
  for (const argument of process.argv.slice(3)) {
    const [version, root] = [argument.slice(0, argument.indexOf("=")), argument.slice(argument.indexOf("=") + 1)];
    if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`${argument}: name each drive as <version>=<root>`);
    const { outcomes } = JSON.parse(redact(await readFile(join(root, "decline.json"), "utf8")));
    const reply = outcomes[0].reply;
    // Reduced to what the claims read: bus events keep their type, call id,
    // error and inbox text; terminals, evaluations and tool hooks stay whole.
    const reduce = ({ records, pending, toolEvents, inbox, ...rest }) => ({
      ...rest,
      ...(pending ? { pending: { id: pending.id, action: pending.action, source: pending.source } } : {}),
      toolEvents: toolEvents.map((e) => ({ type: e.type, id: e.data.id, ...(e.data.error ? { error: e.data.error } : {}) })),
      inbox: inbox.map((e) => ({ type: e.type, ...(e.data?.item ? { item: { type: e.data.item.type, text: e.data.item.payload?.text } } : {}) })),
    });
    await write(`decline/${reply ? "decline-reply" : "decline"}-${version}.json`, outcomes.map(reduce));
    const single = outcomes.find((outcome) => outcome.scenario === "single");
    const row = (predicate) => single.records.find(predicate);
    if (reply) {
      const stop = row((r) => r.hook === "event" && r.event.type === "session.execution.interrupted");
      if (stop?.event.data.reason === "user") cases["execution-interrupted-decline"] ??= stop;
    } else {
      const denied = row((r) => r.hook === "execute.after" && r.event.status === "error");
      if (denied) cases["tool-shell-denied-after"] = denied;
    }
  }
  for (const name of ["execution-interrupted-decline", "tool-shell-denied-after"]) {
    const input = cases[name];
    if (input === undefined) throw new Error(`no drive shows ${name}`);
    const { raw, ...canonical } = decodeOpenCodeV2(input, { targetId: "opencode", harnessVersion: opencodeV2Harness.referenceVersion });
    await write(`${name}.input.json`, input);
    await write(`${name}.canonical.json`, canonical);
  }
  process.exit(0);
}
// `promote-audits.mjs approval <approval-root> <version>`: from one
// `drive.mjs approval` run, the evaluation the host hands a permission hook for
// the shim's own approval request (before the shim's hook turns its allow into
// ask) and the permission.asked event the request raised. Not decode cases:
// the shim reads them, and decodes neither.
if (process.argv[2] === "approval") {
  const rows = JSON.parse(redact(JSON.stringify(await events(process.argv[3]))));
  const version = process.argv[4];
  if (!/^\d+\.\d+\.\d+$/.test(version ?? "")) throw new Error("give the build's version");
  const evaluation = rows.find(row => row.hook === "evaluate" && row.event.action === "hooknostic-approval");
  if (evaluation?.event.metadata?.hooknostic !== "approval" || evaluation.event.effect !== "allow")
    throw new Error("no allowed evaluation of the shim's approval request");
  const asked = rows.find(row => row.hook === "event" && row.event.type === "permission.asked" &&
    row.event.data?.action === "hooknostic-approval" && row.event.data.sessionID === evaluation.event.sessionID);
  if (asked === undefined) throw new Error("the approval request raised no permission.asked");
  await promote([[`approval/evaluate-${version}.json`, evaluation], [`approval/asked-${version}.json`, asked]]);
  process.exit(0);
}
// `promote-audits.mjs prompt-context <prompt-context-root> <version>`: from one
// `drive.mjs prompt-context` run, the session.instructions.updated event the
// second prompt's context entry raised (its key and rendered text), and, per
// turn, where the context fragments sat in that turn's first agent request.
// The extraction keeps each message's role and its <context> and
// <system-update> fragments, not the system prompt, which holds local paths.
if (process.argv[2] === "prompt-context") {
  const root = process.argv[3];
  const version = process.argv[4];
  if (!/^\d+\.\d+\.\d+$/.test(version ?? "")) throw new Error("give the build's version");
  const capture = JSON.parse(redact(await readFile(join(root, "prompt-context.json"), "utf8")));
  const second = capture.turns[1];
  const updated = second?.instructionEvents.find(event => Object.keys(event.data?.delta ?? {}).some(key => key.startsWith("api/hooknostic-prompt-")));
  if (updated === undefined) throw new Error("the second prompt's entry raised no session.instructions.updated");
  const fragments = text => [...text.matchAll(/<context key=[^]*?<\/context>|<system-update>[^]*?<\/system-update>/g)].map(match => match[0]);
  const turns = capture.turns.map(turn => ({
    text: turn.text,
    messageID: turn.messageID,
    firstAgentRequest: capture.requests.slice(turn.requestsFrom, turn.requestsTo).find(request => request.tools?.length)?.messages.map((message, at) => ({
      at,
      role: message.role,
      fragments: fragments(typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? "")),
    })),
  }));
  await promote([
    [`instructions/updated-${version}.json`, { hook: "event", event: updated }],
    // And the prompts posted while an execution ran (steered, queued), as the
    // drive extracted them: their timeline and every agent request's fragments.
    [`instructions/prompt-context-${version}.json`, { sessionID: capture.sessionID, turns, concurrent: capture.concurrent }],
  ]);
  process.exit(0);
}
// `promote-audits.mjs subagent-stop <foreground-root> <background-root>`: two
// `subagent` drives, the first on a build that runs the child in the
// foreground (the reference build), the second on one that runs it in the
// background (2.3.0 or later). The foreground child's completion becomes the
// `subagent-stop` decode case, with the shim's enrichment beside it; each
// drive's prompts and session events, in capture order, become a replay
// sequence named for the build.
if (process.argv[2] === "subagent-stop") {
  await mkdir(new URL("subagent-stop/", destination), { recursive: true });
  for (const [root, expected] of [[process.argv[3], "completed"], [process.argv[4], "running"]]) {
    const rows = JSON.parse(redact(JSON.stringify(await events(root))));
    const launch = rows.find(row => row.hook === "execute.after" && row.event.tool === "subagent");
    if (launch?.event.result?.output?.status !== expected) throw new Error(`${root}: subagent launch is not ${expected}`);
    const created = rows.find(row => row.hook === "event" && row.event.type === "session.created" && row.event.data?.parentID);
    const child = created?.event.data.sessionID;
    if (child !== launch.event.result.output.sessionID) throw new Error(`${root}: no session.created for the child`);
    const sequence = rows.filter(row => row.hook === "prompt" || (row.hook === "event" && String(row.event.type).startsWith("session.")));
    await writeFile(new URL(`subagent-stop/events-${created.event.data.version}.jsonl`, destination), sequence.map(row => JSON.stringify(row)).join("\n") + "\n");
    if (expected !== "completed") continue;
    const input = rows.find(row => row.hook === "event" && row.event.type === "session.execution.succeeded" && row.event.data?.sessionID === child);
    const text = rows.filter(row => row.hook === "event" && row.event.type === "session.text.ended" && row.event.data?.sessionID === child)
      .map(row => ({ assistantMessageID: row.event.data.assistantMessageID, ordinal: row.event.data.ordinal, text: row.event.data.text }));
    // What the shim hands the decoder: the child's parent and agent from its
    // session.created, and its buffered text.
    const enrichment = { child: { parentID: created.event.data.parentID, agent: created.event.data.agent }, execution: { text } };
    const { raw, ...canonical } = decodeOpenCodeV2(input, { targetId: "opencode", harnessVersion: opencodeV2Harness.referenceVersion }, enrichment);
    if (canonical.event !== "agent.stop") throw new Error(`${root}: the child's completion did not decode as agent.stop`);
    await write("subagent-stop.input.json", input);
    await write("subagent-stop.enrichment.json", enrichment);
    await write("subagent-stop.canonical.json", canonical);
    // From the same drive (#232): the child's session.created as agent.start,
    // and the same completion as the child's own turn.stop with its agent ids.
    // The enrichment is what the shim hands the decoder for each.
    const start = { child: enrichment.child };
    const started = decodeOpenCodeV2(created, { targetId: "opencode", harnessVersion: opencodeV2Harness.referenceVersion }, start);
    if (started.event !== "agent.start") throw new Error(`${root}: the child's session.created did not decode as agent.start`);
    await write("subagent-start.input.json", created);
    await write("subagent-start.enrichment.json", start);
    await write("subagent-start.canonical.json", (({ raw, ...rest }) => rest)(started));
    const own = { subagent: enrichment.child, execution: enrichment.execution };
    const stopped = decodeOpenCodeV2(input, { targetId: "opencode", harnessVersion: opencodeV2Harness.referenceVersion }, own);
    if (stopped.event !== "turn.stop" || stopped.correlation.agentId !== child) throw new Error(`${root}: the child's turn.stop carries no agent id`);
    await write("turn-stop-subagent.input.json", input);
    await write("turn-stop-subagent.enrichment.json", own);
    await write("turn-stop-subagent.canonical.json", (({ raw, ...rest }) => rest)(stopped));
  }
  process.exit(0);
}
const [anthropic, responses, subagent, projectOAuth, packageOAuth, notifications] = process.argv.slice(2);
await mkdir(new URL("audits/", destination), { recursive: true });
const providers = [];
for (const [name, root] of [["anthropic-messages", anthropic], ["openai-responses-http", responses]]) {
  const capture = await read(root, "lifecycle.json");
  providers.push({ name, version: opencodeV2Harness.referenceVersion, date: "2026-09-26", requestCount: capture.requests.length,
    urls: capture.urls, errors: capture.errors,
    hooks: [...new Set(capture.records.map(row => row.hook))],
    allRequestsHaveContext: capture.requests.every(request => JSON.stringify(request).includes("hooknostic-context [model.request.before]")),
    compactionEvents: capture.records.filter(row => ["session.compaction.ended", "session.compaction.failed"].includes(row.event.type)),
    audits: capture.audits });
}
await write("audits/providers.json", providers);
const rows = (await readFile(join(subagent, "captured/events.jsonl"), "utf8")).trim().split("\n").map(JSON.parse);
const input = JSON.parse(redact(JSON.stringify(rows.find(row => row.hook === "execute.after" && row.event.tool === "subagent"))));
const { raw, ...canonical } = decodeOpenCodeV2(input, { targetId: "opencode", harnessVersion: opencodeV2Harness.referenceVersion });
await write("tool-subagent-after.input.json", input);
await write("tool-subagent-after.canonical.json", canonical);
for (const [mode, root] of [["project", projectOAuth], ["package", packageOAuth]]) {
  const capture = await read(root, "oauth.json");
  await write(`audits/oauth-${mode}.json`, { version: opencodeV2Harness.referenceVersion, date: "2026-09-26",
    remote: await read(root, "remote.json"), server: capture.server, status: capture.status,
    modelReceivedOutput: JSON.stringify(capture.requests).includes("hooknostic-oauth-output") });
}
await write("audits/notifications.json", (await readFile(join(notifications, "notifications.jsonl"), "utf8")).trim().split("\n").map(JSON.parse));
