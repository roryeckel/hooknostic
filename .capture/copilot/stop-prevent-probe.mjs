// Stop prevention on Copilot by effect, over the loopback model only.
//
// usage (as a Windows user with no stored GitHub login; README, "Account
// isolation" and "Stop prevention (stop-prevent-probe.mjs)"):
//   COPILOT_BINARY=<prefix>/node_modules/@github/copilot/node_modules/@github/copilot-<platform>/copilot[.exe] \
//   node --experimental-strip-types .capture/copilot/stop-prevent-probe.mjs --prefix <prefix> --scratch <dir>
//
// Five headless sessions (stop-prevent.mjs STOP_SESSIONS), each with one
// native agentStop hook that records every payload it receives and the answer
// it emits:
// - top-baseline: no block;
// - top-block-once: the first top-level agentStop blocked; the next model
//   request must carry the reason, and it must be the only extra request;
// - top-guard: every top-level agentStop blocked (up to 40), each reason
//   numbered. The guard is verified only by exactly eight block→continuation
//   pairs, each continuation carrying its block's reason, then the turn's end,
//   with no playback error and stop_hook_active on every later call;
// - sub-baseline / sub-block: an explore subagent through `task`; sub-block
//   blocks only the subagent's agentStop, the hook must have emitted it, and
//   the requests must equal sub-baseline's, none carrying the reason.
//
// Safeguards, each before Copilot starts or before the next session:
// - COPILOT_BINARY must be a native build installed with `npm install
//   --prefix <prefix>`, never the account's global install
//   (assertScratchInstall);
// - the sessions run in a fresh folder under --scratch (freshRunFolder), each
//   with its own COPILOT_HOME and a Copilot launch of its own (home,
//   application data, temp and XDG folders beside the project) through
//   surface-probe.mjs's copilotEnv (isolation.mjs, copilotLaunch), the model
//   being the loopback playback server;
// - after each session, its COPILOT_HOME's process log must exist and show no
//   sign-in or account fetch, whatever Copilot's exit, and then the exit must
//   be 0 (checkSessionRun); otherwise the probe stops there, a failed account
//   check with exit 5 (ACCOUNT_CHECK_EXIT).
//
// Writes <run>/summary.json and each session's requests and hook records, and
// copies them to captured/surface/<build>/stop-prevent/<run>/. Exits 0 only
// when evaluateStopPrevent finds no problem.
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";

import { freshRunFolder } from "../../scripts/drive-capture-session-utils.mjs";
import { assertScratchInstall, npmGlobalModules } from "../../scripts/isolated-launch.mjs";
import {
  ACCOUNT_CHECK_EXIT,
  checkSessionRun,
  evaluateStopPrevent,
  observeSession,
  STOP_HOOK_SOURCE,
  STOP_SESSIONS,
} from "./stop-prevent.mjs";

function take(argv, flag) {
  const at = argv.indexOf(flag);
  if (at === -1 || argv[at + 1] === undefined || argv[at + 1].startsWith("--")) return undefined;
  return resolve(argv[at + 1]);
}

const prefix = take(process.argv, "--prefix");
const scratchArg = take(process.argv, "--scratch");
const binary = process.env.COPILOT_BINARY;
if (prefix === undefined || scratchArg === undefined || binary === undefined) {
  console.error("usage: COPILOT_BINARY=<native build in prefix> stop-prevent-probe.mjs --prefix <npm prefix> --scratch <dir>");
  process.exit(2);
}
// Before Copilot starts for the first time: surface-probe.mjs runs
// `--version` as it loads.
assertScratchInstall(resolve(binary), prefix, npmGlobalModules());
const run = freshRunFolder(scratchArg, "copilot-stop-prevent");
console.log(`run folder: ${run}`);
// surface-probe.mjs makes each case's folder in its --scratch: this run's.
process.argv = [process.argv[0], process.argv[1], "--scratch", run];
const { BUILD, NONCE, OUT_ROOT, SUBAGENT_SCRIPT, headless, prepareProject } = await import(
  new URL("./surface-probe.mjs", import.meta.url).href
);
console.log(`${BUILD} nonce ${NONCE}`);

const TEXT_ONLY = [{ kind: "text", text: "stop probe reply" }];
const observations = {};
for (const session of STOP_SESSIONS) {
  const reason = `HKN-STOP-${NONCE}-${session.name}: continue working, then stop.`;
  let hookLog;
  const paths = prepareProject(`stop-${session.name}`, {
    hooks: ({ root }) => {
      const hook = join(root, "stop-hook.mjs");
      hookLog = join(root, "stop-hook-log.jsonl");
      writeFileSync(hook, STOP_HOOK_SOURCE, "utf8");
      return {
        agentStop: [
          { type: "command", exec: process.execPath, args: [hook, hookLog, session.mode, reason], timeoutSec: 30 },
        ],
      };
    },
  });
  const outcome = await headless(paths, {
    script: session.subagent ? SUBAGENT_SCRIPT : TEXT_ONLY,
    modelId: "claude-sonnet-4.5",
  });
  const observation = observeSession({
    exit: outcome.result.code,
    requests: outcome.requests,
    hookLines: existsSync(hookLog) ? readFileSync(hookLog, "utf8").split("\n") : [],
    reason,
    errors: outcome.errors ?? [],
  });
  observations[session.name] = observation;
  writeFileSync(
    join(run, `${session.name}.json`),
    `${JSON.stringify({ session, reason, folder: paths.root, observation, requests: outcome.requests, errors: outcome.errors, tail: (outcome.result.stdout + outcome.result.stderr).slice(-2000) }, null, 2)}\n`,
  );
  console.log(
    `[${session.name}] exit=${observation.exit} agentRequests=${observation.agentRequests} reasonIn=${JSON.stringify(observation.reasonInAgentRequests)} hookCalls=${observation.records.length} blocks=${observation.records.filter((record) => record.blocked).length}`,
  );
  // Stops the probe here on a failed run, or on any sign of the account. A
  // failed account check (this session's own home kept no process log, or one
  // shows an account) exits ACCOUNT_CHECK_EXIT, which no verdict gives.
  let checked;
  try {
    checked = checkSessionRun({ name: session.name, exit: observation.exit, home: paths.home });
  } catch (error) {
    if (error?.accountCheck !== true) throw error;
    console.error(`ACCOUNT CHECK FAILED: ${error.message}`);
    process.exit(ACCOUNT_CHECK_EXIT);
  }
  console.log(`[${session.name}] account check: ${checked.logs} process log(s), no account`);
}

const verdict = evaluateStopPrevent(observations);
writeFileSync(join(run, "summary.json"), `${JSON.stringify({ build: BUILD, nonce: NONCE, verdict }, null, 2)}\n`);
// The records only; the session folders, Copilot's homes and logs included,
// stay in the run folder.
const kept = join(OUT_ROOT, "stop-prevent", basename(run));
mkdirSync(kept, { recursive: true });
for (const name of [...STOP_SESSIONS.map((session) => `${session.name}.json`), "summary.json"]) {
  cpSync(join(run, name), join(kept, name));
}
console.log(JSON.stringify(verdict, null, 2));
console.log(`-> ${kept}`);
process.exit(verdict.ok ? 0 : 1);
