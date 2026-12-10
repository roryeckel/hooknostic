// Drive a pseudo-terminal from a separate process (scripts/pty-host.mjs), so
// that the process owning it, and whatever node-pty starts from that process
// (on Windows, conpty_console_list_agent when a terminal is killed), runs in
// the environment and working folder the caller chose, never the caller's
// own. Not specific to any harness: a capture runner checks the environment
// and folder, then calls startPtyHost.
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

/** The host script startPtyHost starts. */
export const PTY_HOST = fileURLToPath(new URL("./pty-host.mjs", import.meta.url));

/** The node-pty the repository's CLI package depends on. */
const nodePty = () => createRequire(new URL("../packages/cli/package.json", import.meta.url)).resolve("node-pty");

/**
 * Start `file` with `args` in a pseudo-terminal owned by a new host process.
 * The host starts in `env` and `cwd`, and the terminal's program gets both.
 * A `.cmd` or `.bat` file on Windows goes through the command interpreter.
 * Returns what callers use of a node-pty terminal: `onData`, `onExit` (with
 * `{ exitCode, signal }`), `write`, `resize` and `kill`. `kill` stops the
 * terminal in the host, which then finishes node-pty's own cleanup and exits.
 *
 * @param {string} file
 * @param {readonly string[]} args
 * `privateEnv` (optional) holds values only the terminal's program may get,
 * such as a credential: they go to the host over its IPC channel when it asks
 * for them, and the host merges them into the program's environment alone
 * (pty-host.mjs). They are never in the host's environment or on its command
 * line. Without it, nothing changes: the host starts the terminal at once.
 * The values are sent once, on the host's first request, and the client keeps
 * no copy after that (`privateEnvHeld`); the caller's own `options` object is
 * the caller's to drop.
 *
 * @param {{ env: Record<string, string | undefined>, privateEnv?: Record<string, string>, cwd: string, cols?: number, rows?: number, name?: string, platform?: string, module?: string, startProcess?: typeof spawn }} options
 */
export function startPtyHost(file, args, options) {
  const {
    env,
    cwd,
    cols = 110,
    rows = 34,
    name = "xterm-256color",
    platform = process.platform,
    startProcess = spawn,
    // Where the host's refusals and spawn failures go: stderr unless the caller collects them.
    onError = (message) => process.stderr.write(`${message}\n`),
  } = options ?? {};
  if (env === null || typeof env !== "object")
    throw new Error("the pty host needs an environment: without one it would inherit its caller's");
  if (typeof cwd !== "string" || cwd === "")
    throw new Error("the pty host needs a working folder: without one it would inherit its caller's");
  const privateEnv = options.privateEnv;
  if (privateEnv !== undefined) {
    if (
      privateEnv === null ||
      typeof privateEnv !== "object" ||
      Object.values(privateEnv).some((value) => typeof value !== "string")
    ) {
      throw new Error("privateEnv must map names to string values");
    }
    // A private value also present in the host's environment would reach every
    // process the host starts, which is what privateEnv exists to prevent.
    const fold = (name) => (platform === "win32" ? name.toUpperCase() : name);
    const shared = Object.keys(privateEnv).filter((name) => Object.keys(env).some((key) => fold(key) === fold(name)));
    if (shared.length > 0)
      throw new Error(`privateEnv names ${shared.join(", ")}, which the host's environment also sets`);
  }
  const viaShell = platform === "win32" && /\.(?:cmd|bat)$/i.test(file);
  const spec = {
    file: viaShell ? (env.ComSpec ?? env.COMSPEC ?? "cmd.exe") : file,
    args: viaShell ? ["/d", "/c", file, ...args] : [...args],
    cols,
    rows,
    name,
    module: options.module ?? nodePty(),
    // The platform node-pty's spawn-helper is checked for: this one, unless a test simulates a Mac.
    platform: options.checkPlatform ?? process.platform,
    // A flag only: the values travel over IPC (pty-host.mjs).
    ...(privateEnv === undefined ? {} : { privateEnv: true }),
  };
  const host = startProcess(process.execPath, [PTY_HOST, JSON.stringify(spec)], {
    env,
    cwd,
    stdio: ["ignore", "ignore", "inherit", "ipc"],
    windowsHide: true,
  });

  const dataListeners = new Set();
  const exitListeners = new Set();
  let exit;
  let pid;
  const exited = (value) => {
    if (exit !== undefined) return;
    exit = value;
    for (const listener of exitListeners) listener(exit);
  };
  // The private environment, delivered once: this function holds the only
  // copy, answers the first request, and is then dropped, values and all. A
  // second request, or one from a host given none, gets nothing and is
  // reported through onError, never with the values. A send the closing
  // channel refuses is reported the same way, never thrown.
  let answerPrivateRequest =
    privateEnv === undefined
      ? undefined
      : ((values) => () => {
          answerPrivateRequest = undefined;
          // Cleared here so no callback below keeps the values alive.
          const message = { type: "private-env", env: values };
          values = undefined;
          const undelivered = (error) =>
            onError(`pty host: the private environment was not delivered (${error?.code ?? "the channel had closed"})`);
          if (!host.connected) return undelivered();
          try {
            host.send(message, (error) => {
              if (error) undelivered(error);
            });
          } catch (error) {
            undelivered(error);
          }
        })({ ...privateEnv });
  let privateAnswered = false;
  host.on("message", (message) => {
    if (message?.type === "private-env-request") {
      if (answerPrivateRequest !== undefined) {
        privateAnswered = true;
        answerPrivateRequest();
      } else {
        onError(
          privateAnswered
            ? "pty host: asked for the private environment again; nothing sent"
            : "pty host: asked for a private environment it was not given; nothing sent",
        );
      }
    } else if (message?.type === "ready") pid = message.pid;
    else if (message?.type === "data") for (const listener of dataListeners) listener(message.data);
    else if (message?.type === "exit") {
      exited({ exitCode: message.exitCode, signal: message.signal });
      // The host ends by itself now; the caller need not wait for it.
      host.unref?.();
    } else if (message?.type === "error") onError(`pty host: ${message.message}`);
  });
  // A host that ends before its terminal reports an exit (it failed to start
  // the terminal, or crashed) ends the terminal as far as the caller can tell.
  host.on("exit", (code) => exited({ exitCode: code ?? -1, signal: undefined }));
  const send = (message, then) => {
    if (host.connected) host.send(message, then);
    else then?.();
  };

  return {
    /** The terminal program's pid, once the host has started it. */
    get pid() {
      return pid;
    },
    /** The host process's pid. */
    hostPid: host.pid,
    /** Whether this client still holds the private environment: true until the host's first request. */
    get privateEnvHeld() {
      return answerPrivateRequest !== undefined;
    },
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
    resize(columns, lines) {
      send({ type: "resize", cols: columns, rows: lines });
    },
    kill() {
      send({ type: "kill" }, () => {
        if (host.connected) host.disconnect();
        host.unref?.();
      });
    },
  };
}
