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
// argv[2] is JSON: { file, args, cols, rows, name, module }, where `module` is
// the node-pty to load. The terminal's program runs in this process's working
// folder with this process's environment, less the variables Node adds for
// this process's own IPC channel.
//
// Messages in: { type: "write", data }, { type: "resize", cols, rows },
// { type: "kill" }. Messages out: { type: "ready", pid }, { type: "data", data },
// { type: "exit", exitCode, signal }, { type: "error", message }.
import { createRequire } from "node:module";
import { setTimeout } from "node:timers";

const spec = JSON.parse(process.argv[2] ?? "{}");
const send = (message) => {
  if (process.connected) process.send(message);
};

const env = { ...process.env };
for (const name of Object.keys(env)) if (/^NODE_CHANNEL_/i.test(name)) delete env[name];

let term;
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
  send({ type: "error", message: error instanceof Error ? (error.stack ?? error.message) : String(error) });
  process.exitCode = 1;
  if (process.connected) process.disconnect();
}

if (term !== undefined) {
  let killedAt;
  const kill = () => {
    if (killedAt !== undefined) return;
    killedAt = Date.now();
    try {
      term.kill();
    } catch (error) {
      // A terminal that has already exited may refuse; there is nothing left to stop.
      send({ type: "error", message: `kill: ${error instanceof Error ? error.message : String(error)}` });
    }
  };
  send({ type: "ready", pid: term.pid });
  term.onData((data) => send({ type: "data", data }));
  term.onExit(({ exitCode, signal }) => send({ type: "exit", exitCode, signal }));
  process.on("message", (message) => {
    if (message?.type === "write") term.write(message.data);
    else if (message?.type === "resize") term.resize(message.cols, message.rows);
    else if (message?.type === "kill") kill();
  });
  // The caller is done (or gone). A terminal still running is killed, from
  // here; node-pty finishes a Windows kill after kill() returns, its
  // console-list agent taking up to 5 s, so this process waits that long.
  process.on("disconnect", () => {
    kill();
    setTimeout(() => process.exit(0), Math.max(0, killedAt + 6_000 - Date.now()));
  });
}
