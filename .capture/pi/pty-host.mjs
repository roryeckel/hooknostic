// Owns one node-pty session for a capture runner (probe-sessions-runner.mjs,
// startPty). The runner starts this script with child_process.fork in a
// scratch folder, with the isolated environment and no execArgv, and it then
// spawns the PTY with that environment. Everything node-pty starts from here
// inherits this process's environment and folder, because it passes neither:
// - under ConPTY, CreatePseudoConsole starts the console host (conhost) from
//   the spawning process;
// - WindowsPtyAgent.kill() forks conpty_console_list_agent with
//   `child_process.fork(path, [pid])` and no options (node-pty 1.1.0,
//   lib/windowsPtyAgent.js).
// So none of them sees the runner's own environment or working folder.
//
// Protocol over IPC. In: {type: "spawn", command, args, cwd, cols?, rows?,
// forwardData?}, {type: "write", data}, {type: "kill"}. Out: {type: "spawned",
// pid, hostCwd}, {type: "data", data} (only with forwardData: the terminal's
// output, for a runner that reads the screen, as the OpenCode v2 TUI probe
// does), {type: "exit", exitCode, signal}, {type: "error", message}.
//
// A terminal that cannot start is reported with what it had to work with
// (pty-helper.mjs): on macOS the spawn-helper is checked first, since a
// non-executable one fails every spawn with only "posix_spawnp failed.".
import { createRequire } from "node:module";

import { spawnFailureDetails, spawnHelperCheck } from "./pty-helper.mjs";

const pty = createRequire(new URL("../../packages/cli/package.json", import.meta.url))("node-pty");

/** How long the host stays after the PTY exits, so node-pty's helper can finish. */
const LINGER_MS = 1500;
let child;
let killed = false;

/** node-pty's kill, once: on Windows each call forks its console-list helper. */
function kill() {
  if (killed || child === undefined) return;
  killed = true;
  child.kill();
}

function send(message) {
  if (process.connected) process.send(message);
}

process.on("message", (message) => {
  try {
    if (message.type === "spawn") {
      const details = () => spawnFailureDetails({ command: message.command, cwd: message.cwd });
      const problem = spawnHelperCheck();
      if (problem !== undefined) {
        send({ type: "error", message: `${problem}\n${details()}` });
        return;
      }
      try {
        child = pty.spawn(message.command, message.args, {
          name: "xterm-256color",
          cols: message.cols ?? 120,
          rows: message.rows ?? 40,
          cwd: message.cwd,
          env: process.env,
        });
      } catch (error) {
        send({ type: "error", message: `${String(error)}\n${details()}` });
        return;
      }
      child.onData(message.forwardData === true ? (data) => send({ type: "data", data }) : () => {});
      child.onExit(({ exitCode, signal }) => {
        send({ type: "exit", exitCode, signal: signal ?? null });
        setTimeout(() => process.exit(0), LINGER_MS);
      });
      send({ type: "spawned", pid: child.pid, hostCwd: process.cwd() });
    } else if (message.type === "write") {
      child?.write(message.data);
    } else if (message.type === "kill") {
      kill();
    }
  } catch (error) {
    send({ type: "error", message: String(error) });
  }
});
process.on("disconnect", () => {
  try {
    kill();
  } catch {}
  setTimeout(() => process.exit(0), LINGER_MS);
});
