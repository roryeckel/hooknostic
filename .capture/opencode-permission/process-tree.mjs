// The process trees a capture runner starts and owns, stopped whenever the
// runner ends: normally, through process.exit, on an uncaught error or
// rejected promise, or on SIGINT, SIGTERM or SIGHUP. Without this an
// `opencode serve` the runner started outlived it, holding its port and the
// scratch folder, whenever anything failed between its start and the
// runner's own teardown, and on Linux and macOS always.
//
// On Windows a tree is stopped with `taskkill /T /F` on the child's pid (a
// `shell: true` child is cmd.exe, whose tree holds the harness). Elsewhere the
// child leads a process group of its own (`detached`), and the group is
// killed. Plain JavaScript; taskkill gets only what it needs to run, from a
// scratch folder (scripts/isolated-launch.mjs).
import { spawn, spawnSync } from "node:child_process";

import { releaseToolFolder, toolEnvironment, toolFolder } from "../../scripts/isolated-launch.mjs";

const owned = new Set();

/** `spawn`, with the child's tree owned: reapAll() and reapOnExit() stop it. */
export function spawnOwned(command, args, options = {}) {
  const child = spawn(command, args, { ...options, detached: process.platform !== "win32" });
  owned.add(child);
  return child;
}

/** Stops `child`'s whole tree, synchronously; a tree already gone is fine. */
export function reap(child) {
  owned.delete(child);
  if (child.pid === undefined) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { cwd: toolFolder(), env: toolEnvironment(), stdio: "ignore", windowsHide: true });
  } else {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      // The group is already gone.
    }
  }
}

/** Stops every tree spawnOwned() started that is still owned. */
export function reapAll() {
  for (const child of [...owned]) reap(child);
}

const SIGNALS = { SIGHUP: 1, SIGINT: 2, SIGTERM: 15 };
let installed = false;

/**
 * Reaps every owned tree when this process ends. The `exit` event also follows
 * an uncaught error and, by Node's default, an unhandled rejection; a signal
 * ends the process without it, so each one reaps and exits as the signal would.
 *
 * On Windows the reaping runs taskkill from this process's tool folder, which
 * it may make only now, during the `exit` event: the removal toolFolder()
 * registers for that event then never runs (a listener added while an event
 * is emitted is not called for it), so the folder is removed here.
 */
export function reapOnExit() {
  if (installed) return;
  installed = true;
  process.on("exit", () => {
    reapAll();
    try {
      releaseToolFolder();
    } catch {
      // Still held after the retries (Windows can, briefly): it stays.
    }
  });
  for (const [signal, number] of Object.entries(SIGNALS)) {
    process.on(signal, () => {
      reapAll();
      process.exit(128 + number);
    });
  }
}
