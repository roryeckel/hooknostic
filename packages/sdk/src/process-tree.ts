import { spawn } from "node:child_process";

/** Also part of the native deadline for a wave of portable commands (ADR-0055). */
export const TREE_KILL_TIMEOUT_MS = 5_000;

/**
 * Kill a child and everything it started, and say whether that is known to
 * have worked.
 *
 * Resolves `undefined` once the tree is gone, or a reason when it may not be.
 * In that case the direct child has still been terminated, as a fallback, so
 * at worst a grandchild survives -- and the caller is told so rather than told
 * the call was cleanly stopped. taskkill can refuse (access denied under a
 * restricted token or a job object), and a process group can be out of reach.
 */
export function killTree(child: ReturnType<typeof spawn>): Promise<string | undefined> {
  const pid = child.pid;
  if (pid === undefined) return Promise.resolve(undefined);
  const fallback = (reason: string) => {
    try {
      child.kill("SIGKILL");
    } catch {
      // Already gone.
    }
    return `${reason}; only the direct child was terminated, so a process it started may still be running`;
  };
  if (process.platform !== "win32") {
    try {
      // The child leads its own process group (spawned detached), so this
      // reaches whatever it started as well.
      process.kill(-pid, "SIGKILL");
      return Promise.resolve(undefined);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return Promise.resolve(undefined);
      return Promise.resolve(fallback(`the process group could not be killed (${(error as Error).message})`));
    }
  }
  // A descendant can keep a pipe open after the parent exits. Never ask
  // taskkill to walk from a Windows pid we already know has been released.
  if (child.exitCode !== null || child.signalCode !== null)
    return Promise.resolve("the child had exited before taskkill could walk its tree");
  return new Promise((resolveKill) => {
    let settled = false;
    const done = (reason: string | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveKill(reason === undefined ? undefined : fallback(reason));
    };
    // A stuck taskkill must not keep a command shim's event loop alive.
    let killer: ReturnType<typeof spawn>;
    const timer = setTimeout(() => {
      killer.stderr?.destroy();
      killer.kill("SIGKILL");
      killer.unref();
      done("taskkill did not finish");
    }, TREE_KILL_TIMEOUT_MS);
    try {
      killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
        stdio: ["ignore", "ignore", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      done(`taskkill could not start (${(error as Error).message})`);
      return;
    }
    const output: Buffer[] = [];
    killer.stderr?.on("error", () => {});
    killer.stderr?.on("data", (chunk: Buffer) => output.push(chunk));
    killer.on("error", (error) => done(`taskkill could not start (${error.message})`));
    killer.on("close", (code) => {
      if (code === 0) return done(undefined);
      // 128: the child had already exited, and a tree cannot be walked from a
      // root that is gone -- so whatever it started is unaccounted for.
      if (code === 128) return done("the child had exited before taskkill could walk its tree");
      const said = Buffer.concat(output).toString("utf8").trim().split(/\r?\n/).at(-1);
      done(`taskkill failed (${said || `exit code ${code}`})`);
    });
  });
}
