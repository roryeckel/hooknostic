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
// options, so that Node process gets the owner's process.env, process.cwd(),
// execPath and execArgv; and Windows creates the ConPTY host on the owner's
// behalf. Owning the terminal here, rather than in the caller, makes all of
// that inherit this process's environment and working folder.
//
// argv[2] is JSON: { file, args, cols, rows, name, module, platform }, where
// `module` is the node-pty to load and `platform` the one its spawn-helper is
// checked for (this one's, unless a test simulates a Mac). The terminal's
// program runs in this process's working folder with this process's
// environment, less the variables Node adds for this process's own IPC
// channel.
//
// A terminal that cannot start is refused or reported with what it had to
// work with (pty-helper.mjs): on macOS node-pty's spawn-helper is checked
// first, since a non-executable one fails every spawn with only "posix_spawnp
// failed." (docs/testing.md, "node-pty on macOS").
//
// Messages in: { type: "write", data }, { type: "resize", cols, rows },
// { type: "kill" }. Messages out: { type: "ready", pid }, { type: "data", data },
// { type: "exit", exitCode, signal }, { type: "error", message }.
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { setTimeout } from "node:timers";

import { spawnFailureDetails, spawnHelperCheck } from "./pty-helper.mjs";

const spec = JSON.parse(process.argv[2] ?? "{}");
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
const kill = () => {
  if (term === undefined || killedAt !== undefined || ended) return;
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
// including a private-environment handshake with the caller (#364) when that
// sits between this process's start and the spawn.
if (!process.connected) process.exit();

const problem = spawnHelperCheck({ platform, root });
if (problem !== undefined) {
  // Before node-pty runs: it would fail with no more than "posix_spawnp failed.".
  refuse(problem);
} else {
  try {
    const pty = createRequire(import.meta.url)(spec.module);
    term = pty.spawn(spec.file, spec.args ?? [], {
      name: spec.name,
      cols: spec.cols,
      rows: spec.rows,
      cwd: process.cwd(),
      env,
    });
  } catch (error) {
    refuse(`${String(error)}\n${spawnFailureDetails({ command: spec.file, cwd: process.cwd(), platform, root })}`);
  }
}

if (term !== undefined) {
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
