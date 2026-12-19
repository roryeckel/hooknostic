#!/usr/bin/env node
// The process that owns one pseudo-terminal, for a capture runner or probe that
// drives a terminal program and must keep it inside a chosen environment. It
// is not specific to any harness: startPtyHost (scripts/pty-process.mjs)
// starts it, with an IPC channel, in the environment and working folder its
// caller chose and checked.
//
// Why a separate process: node-pty does work of its own in the process that
// owns the terminal. On Windows, killing a ConPTY terminal (node-pty 1.1.0,
// lib/windowsPtyAgent.js, kill -> _getConsoleProcessList) runs
// child_process.fork(lib/conpty_console_list_agent.js, [shell pid]) with no
// options (this process makes such a fork hidden, below), so that Node process
// gets the owner's process.env, process.cwd(),
// execPath and execArgv; and Windows creates the ConPTY host on the owner's
// behalf. Owning the terminal here, rather than in the caller, makes all of
// that inherit this process's environment and working folder.
//
// argv[2] is JSON: { file, args, cols, rows, name, module, platform, cwd? },
// where `module` is the node-pty to load and `platform` the one its
// spawn-helper is checked for (this one's, unless a test simulates a Mac). The
// terminal's program runs with this process's environment, less the variables
// Node adds for this process's own IPC channel, in this process's working
// folder, or in `cwd` when the caller named one (startPtyHost's `programCwd`).
//
// A terminal that cannot start is refused or reported with what it had to
// work with (pty-helper.mjs): on macOS node-pty's spawn-helper is checked
// first, since a non-executable one fails every spawn with only "posix_spawnp
// failed." (docs/testing.md, "node-pty on macOS").
//
// Messages in: { type: "write", data }, { type: "resize", cols, rows },
// { type: "kill" }. Messages out: { type: "ready", pid }, { type: "data", data },
// { type: "exit", exitCode, signal }, { type: "error", message }.
//
// A private environment (opt-in, `privateEnv: true` in the spec): values only
// the terminal's program may hold, such as a credential. The host asks for them
// over its IPC channel ({ type: "private-env-request" } out, { type:
// "private-env", env } in) and merges them into the one environment it gives
// node-pty's spawn. They never enter this process's own environment, so a
// process the host starts from that environment (on Windows, the console-list
// agent node-pty forks to kill a terminal) does not inherit them, and they are
// never on a command line. node-pty's spawn path itself receives them: on
// macOS its native spawn-helper gets the program's whole environment before
// it execs the program, and on Linux the forked child sets it before exec.
// The IPC message is plaintext in this process's memory and the caller's, and
// this process's memory can hold the values until it exits. After a kill it
// ends on a cleanup timer (endSoon, below), which is not a deadline on that:
// a wedged host, detached on Windows, can keep them longer. Messages that
// arrive before the terminal starts are kept and handled once it has. Without
// the flag nothing is asked for and the terminal starts at once, as it always
// has.
import childProcess from "node:child_process";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { clearTimeout, setTimeout } from "node:timers";

import {
  confirmedGone,
  hideForkedConsoles,
  killListsConsoleByProgramPid,
  spawnFailureDetails,
  spawnHelperCheck,
} from "./pty-helper.mjs";

// On Windows this process has no console (it is started detached), so a
// console program it forks is given a new console, which Windows Terminal
// showed as a window: node-pty's console-list agent, on every kill. There,
// forks from here default to hidden, set before node-pty loads (pty-helper.mjs,
// hideForkedConsoles); elsewhere nothing changes.
hideForkedConsoles(childProcess);

const spec = JSON.parse(process.argv[2] ?? "{}");
// How long a host with a private environment waits for its caller's answer.
// startPtyHost answers in the same turn it receives the request, so the wait
// is one IPC round trip plus however long the caller's event loop is busy;
// 10 s leaves a loaded test or capture runner ample room, while a caller that
// will never answer does not keep a host (and its console) alive for longer.
const PRIVATE_ENV_WAIT_MS = 10_000;
// A send to a caller that has gone fails asynchronously; the callback takes
// the error, so it is dropped rather than thrown as an unhandled "error".
const send = (message) => {
  if (process.connected) process.send(message, () => {});
};
const refuse = (message) => {
  send({ type: "error", message });
  process.exitCode = 1;
  if (process.connected) process.disconnect();
};

const env = { ...process.env };
for (const name of Object.keys(env)) if (/^NODE_CHANNEL_/i.test(name)) delete env[name];

// node-pty's package folder: `module` is its lib/index.js.
const root = dirname(dirname(spec.module));
const platform = spec.platform ?? process.platform;

let term;
let killedAt;
let ended = false;
// Windows ConPTY only (killListsConsoleByProgramPid): a program that has
// exited, but whose exit node-pty has not reported yet, is not killed. There
// node-pty reports an exit only once the console has been quiet for 1 s
// (lib/windowsPtyAgent.js, FLUSH_DATA_INTERVAL), and a kill in that time forks
// node-pty's console-list agent for a pid that has gone ("AttachConsole
// failed" on stderr) and, 5 s later, kills that pid by number. Nothing is lost
// by skipping it: the agent lists the console through that pid, so it cannot
// list anything, and the pseudo-terminal, with anything still in it, closes
// when this process ends (endSoon), as the kill would have closed it. Under
// winpty, and on Linux and macOS, the kill is made as before.
const skipKillAfterExit = killListsConsoleByProgramPid();
// Once a probe has confirmed the program gone (ESRCH), that holds: a later
// probe could find the number reused by an unrelated process.
let programGone = false;
const kill = () => {
  if (term === undefined || killedAt !== undefined || ended || programGone) return;
  if (skipKillAfterExit && confirmedGone(term.pid)) {
    programGone = true;
    return;
  }
  killedAt = Date.now();
  try {
    term.kill();
  } catch (error) {
    // A terminal that has already exited may refuse; there is nothing left to stop.
    send({ type: "error", message: `kill: ${error instanceof Error ? error.message : String(error)}` });
  }
};
// This process ends once its terminal has: shortly, for output still in
// flight, or, after a kill, once node-pty's own cleanup can have finished
// (on Windows its console-list agent takes up to 5 s). A timer, so it holds
// whether or not node-pty ever reports the program's exit.
const endSoon = () => {
  const wait = killedAt === undefined ? 250 : Math.max(250, killedAt + 6_000 - Date.now());
  setTimeout(() => process.exit(), wait);
};
// The caller is done (or gone) first: a terminal still running is killed,
// from here, and this process ends after node-pty's cleanup. Armed before the
// terminal starts, so a caller gone before `ready` is handled too. On Windows
// this is what runs when the caller dies: startPtyHost starts this process
// detached, outside the kill-on-close job Node gives its other children
// (docs/testing.md, "The shared PTY host").
process.on("disconnect", () => {
  if (!ended) kill();
  endSoon();
});
// Node reads the IPC channel before this module evaluates and does not replay
// a `disconnect` that fired meanwhile, so a caller that died while this
// process was loading is seen only here: nothing is started for it. Keep this
// check ahead of anything that can start a terminal or wait on the caller,
// the private-environment handshake below included.
if (!process.connected) process.exit();

const problem = spawnHelperCheck({ platform, root });
if (problem !== undefined) {
  // Before node-pty runs: it would fail with no more than "posix_spawnp failed.".
  refuse(problem);
} else if (spec.privateEnv === true) {
  // The private values arrive over IPC, never on the command line or in this
  // process's environment; messages that arrive first wait for the terminal.
  // Behind the guard above: a caller that goes before answering is a
  // `disconnect`, whose handler ends this process with no terminal to kill,
  // so nothing is started for it.
  //
  // A caller that sends the values and then dies is a different case: the
  // values can be handled, and the terminal started with them, before this
  // process sees the `disconnect`. That terminal is then killed when the
  // `disconnect` arrives, like any other.
  //
  // A caller that stays connected but never answers is refused after
  // PRIVATE_ENV_WAIT_MS, with nothing started: the refusal reaches the
  // caller's onError, closes the channel, and the `disconnect` handling ends
  // this process.
  const early = [];
  const timeout = setTimeout(() => {
    process.off("message", waiting);
    refuse(`no private environment within ${PRIVATE_ENV_WAIT_MS} ms of asking; nothing started`);
  }, PRIVATE_ENV_WAIT_MS);
  const waiting = (message) => {
    if (message?.type !== "private-env") {
      early.push(message);
      return;
    }
    process.off("message", waiting);
    clearTimeout(timeout);
    if (!process.connected) return;
    const privateEnv = message.env !== null && typeof message.env === "object" ? message.env : {};
    start({ ...env, ...privateEnv });
    if (term !== undefined) for (const queued of early) process.emit("message", queued);
  };
  process.on("message", waiting);
  send({ type: "private-env-request" });
} else {
  start(env);
}

/** Start the terminal's program in `programEnv`, then serve it (once). */
function start(programEnv) {
  // The program's folder: this process's own, unless the caller named another
  // (startPtyHost's `programCwd`, checked there like the host's).
  const programCwd = spec.cwd ?? process.cwd();
  try {
    const pty = createRequire(import.meta.url)(spec.module);
    term = pty.spawn(spec.file, spec.args ?? [], {
      name: spec.name,
      cols: spec.cols,
      rows: spec.rows,
      cwd: programCwd,
      env: programEnv,
    });
  } catch (error) {
    refuse(`${String(error)}\n${spawnFailureDetails({ command: spec.file, cwd: programCwd, platform, root })}`);
  }
  if (term !== undefined) serve();
}

function serve() {
  send({ type: "ready", pid: term.pid });
  term.onData((data) => send({ type: "data", data }));
  // However the terminal ends (its program exited by itself, or was killed),
  // report it, then let the caller go: the channel closes once the report is
  // delivered, so a caller that never kills is not held open.
  term.onExit(({ exitCode, signal }) => {
    ended = true;
    const release = () => {
      if (process.connected) process.disconnect();
      endSoon();
    };
    if (process.connected) process.send({ type: "exit", exitCode, signal }, release);
    else release();
  });
  process.on("message", (message) => {
    if (message?.type === "write") term.write(message.data);
    else if (message?.type === "resize") term.resize(message.cols, message.rows);
    else if (message?.type === "kill") kill();
  });
}
