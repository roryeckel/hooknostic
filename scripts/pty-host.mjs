#!/usr/bin/env node
// A pseudo-terminal owned by a process of its own: the runner forks this file
// as a host, with the environment and working folder the terminal must have,
// and drives the terminal over IPC. Nothing here is specific to one harness.
//
// Why a separate host: node-pty creates the terminal in the calling process,
// and on Windows (node-pty 1.1.0) its kill() forks conpty_console_list_agent
// with no options, so that helper inherits the terminal owner's whole
// environment and working folder. A runner that owned its terminals would hand
// the account's environment and the runner's own folder to that helper. Here
// the owner is the host, started with the checked environment in a scratch
// folder, so everything it starts, the terminal's program and that helper
// included, gets those and nothing else.
//
// The host ends by itself:
// - after the terminal's program exits, once it has reported the exit;
// - after kill(), which is idempotent: a second kill, or one after the exit,
//   does nothing;
// - when the runner disconnects or dies: it kills the terminal and leaves.
// No host and no terminal program is left behind either way.
//
// The runner's side is spawnHostedPty(file, args, options), which takes
// node-pty's spawn options and returns the part of its IPty the runners use:
// onData, onExit, write, resize and kill. `options.cwd` and `options.env` are
// required; they are the host's, and so the terminal's.
//
// A terminal that cannot start rejects `ready` with what it had to work with
// (scripts/pty-helper.mjs): the file, the working folder, whether each exists,
// and on macOS node-pty's spawn-helper and its mode. Never an environment
// value. On macOS the helper is checked first: node-pty 1.1.0 ships it without
// the execute bit, and then every spawn fails with only "posix_spawnp failed."
// (docs/testing.md, "node-pty on macOS").
import { fork } from "node:child_process";
import { createRequire } from "node:module";
import { setTimeout } from "node:timers";
import { fileURLToPath } from "node:url";

import { spawnFailureDetails, spawnHelperCheck } from "./pty-helper.mjs";

const HOST = fileURLToPath(import.meta.url);
/** How long a killed terminal may take to report its exit before the host leaves anyway. */
const KILL_GRACE_MS = 5000;

/**
 * Starts `file args` in a terminal owned by a host process of its own, which
 * runs with `options.env` in `options.cwd`.
 *
 * @param {string} file
 * @param {string[]} args
 * @param {{ cwd: string, env: Record<string, string | undefined>, name?: string, cols?: number, rows?: number, hostExecArgv?: string[] }} options
 *   `hostExecArgv`: Node flags for the host, none by default; a test uses it to
 *   preload a node-pty whose spawn fails.
 */
export function spawnHostedPty(file, args, options) {
  const { cwd, env, hostExecArgv = [], ...terminal } = options ?? {};
  if (typeof cwd !== "string" || cwd === "") throw new Error("A hosted terminal needs a working folder (options.cwd).");
  if (env === undefined || env === null) throw new Error("A hosted terminal needs an environment (options.env).");
  // execArgv empty by default: the host is plain JavaScript and inherits none
  // of the runner's own Node flags.
  const host = fork(HOST, ["--host"], {
    cwd,
    env,
    execArgv: hostExecArgv,
    stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  const dataListeners = new Set();
  const exitListeners = new Set();
  let exit;
  let resolveReady;
  let rejectReady;
  const ready = new Promise((resolveIt, rejectIt) => {
    resolveReady = resolveIt;
    rejectReady = rejectIt;
  });
  ready.catch(() => {});
  const reportExit = (event) => {
    if (exit !== undefined) return;
    exit = event;
    for (const listener of exitListeners) listener(event);
  };
  const hostExited = new Promise((resolveIt) => {
    host.on("exit", (code, signal) => {
      rejectReady(new Error(`the terminal host exited before its terminal started (${code ?? signal})`));
      reportExit({ exitCode: code ?? 1, signal: signal ?? undefined });
      resolveIt({ code, signal });
    });
  });
  host.on("message", (message) => {
    if (message?.type === "ready") resolveReady(message);
    else if (message?.type === "error") rejectReady(new Error(`pty host: ${message.message}`));
    else if (message?.type === "data") for (const listener of dataListeners) listener(message.data);
    else if (message?.type === "exit") reportExit({ exitCode: message.exitCode, signal: message.signal });
  });
  // A runner whose host is gone has nothing to tell it.
  host.on("error", () => {});
  const send = (message) => {
    if (host.connected) host.send(message, () => {});
  };
  send({ type: "spawn", file, args, options: terminal });
  return {
    /** The host's process id. */
    get hostPid() {
      return host.pid;
    },
    /**
     * Resolves with { pid, cwd } once the terminal's program has started, and
     * rejects with the host's report if it cannot start.
     */
    ready,
    /** Resolves when the host process has ended. */
    hostExited,
    onData(listener) {
      dataListeners.add(listener);
      return { dispose: () => dataListeners.delete(listener) };
    },
    onExit(listener) {
      exitListeners.add(listener);
      if (exit !== undefined) listener(exit);
      return { dispose: () => exitListeners.delete(listener) };
    },
    write(data) {
      send({ type: "write", data });
    },
    resize(cols, rows) {
      send({ type: "resize", cols, rows });
    },
    kill(signal) {
      send({ type: "kill", ...(signal === undefined ? {} : { signal }) });
    },
    /**
     * Forks `script` from the host the way node-pty starts its Windows
     * teardown helper, with no options, so a test can see what such a helper
     * inherits.
     */
    forkFromHost(script, scriptArgs = []) {
      send({ type: "fork-like-teardown", script, args: scriptArgs });
    },
  };
}

// ---------------------------------------------------------------- the host

function runHost() {
  const requireFromCli = createRequire(new URL("../packages/cli/package.json", import.meta.url));
  const pty = requireFromCli("node-pty");
  let terminal;
  let killed = false;
  let leaving = false;

  const leave = (code = 0) => {
    if (leaving) return;
    leaving = true;
    const end = () => process.exit(code);
    // Leave even if the runner never takes the last message.
    setTimeout(end, 2000).unref();
    if (process.connected) process.send({ type: "left" }, () => end());
    else end();
  };
  const kill = (signal) => {
    if (killed || terminal === undefined) return;
    killed = true;
    try {
      terminal.kill(signal);
    } catch {
      // Already gone.
    }
    // A terminal that never reports its exit does not keep the host.
    setTimeout(() => leave(0), KILL_GRACE_MS).unref();
  };

  process.on("message", (message) => {
    switch (message?.type) {
      case "spawn": {
        if (terminal !== undefined) return;
        const refuse = (reason) => {
          const report = `${reason}\n${spawnFailureDetails({ command: message.file, cwd: process.cwd() })}`;
          if (process.connected) process.send({ type: "error", message: report }, () => leave(1));
          else leave(1);
        };
        const problem = spawnHelperCheck();
        if (problem !== undefined) {
          refuse(problem);
          return;
        }
        try {
          // The terminal gets exactly the host's environment and folder.
          terminal = pty.spawn(message.file, message.args ?? [], {
            ...message.options,
            cwd: process.cwd(),
            env: process.env,
          });
        } catch (error) {
          refuse(String(error));
          return;
        }
        terminal.onData((data) => {
          if (process.connected) process.send({ type: "data", data }, () => {});
        });
        terminal.onExit(({ exitCode, signal }) => {
          const report = { type: "exit", exitCode, signal };
          if (process.connected) process.send(report, () => leave(0));
          else leave(0);
        });
        process.send({ type: "ready", pid: terminal.pid, cwd: process.cwd() }, () => {});
        return;
      }
      case "write":
        if (!killed) terminal?.write(message.data);
        return;
      case "resize":
        if (!killed) terminal?.resize(message.cols, message.rows);
        return;
      case "kill":
        if (terminal === undefined) leave(0);
        else kill(message.signal);
        return;
      case "fork-like-teardown":
        fork(message.script, message.args ?? []);
        return;
      default:
    }
  });
  // The runner disconnected or died: take the terminal down and leave.
  process.on("disconnect", () => {
    if (terminal === undefined) leave(0);
    else kill();
  });
}

if (
  process.argv[1] !== undefined &&
  fileURLToPath(import.meta.url) === process.argv[1] &&
  process.argv[2] === "--host"
) {
  if (typeof process.send !== "function") {
    console.error("pty-host.mjs --host runs only as a forked host (spawnHostedPty).");
    process.exit(2);
  }
  runHost();
}
