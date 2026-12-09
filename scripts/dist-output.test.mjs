import { Buffer } from "node:buffer";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { clearTimeout, setTimeout } from "node:timers";

import { afterEach, describe, expect, it } from "vitest";

import { acquireLock, buildDist, distProblems, publish } from "./dist-output.mjs";
import { checkBuiltPackages } from "./vitest-dist-check.mjs";

/** A PID no process has: above every platform's PID range. */
const UNUSED_PID = 0x7ffffffc;
/** How long a child may take to reach a step; only a broken build reaches it. */
const CHILD_TIMEOUT_MS = 20_000;

const dirs = [];
const children = [];
afterEach(async () => {
  for (const child of children.splice(0)) {
    child.kill();
    await child.exited;
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function scratch() {
  const dir = mkdtempSync(join(tmpdir(), "hooknostic-dist-output-"));
  dirs.push(dir);
  return dir;
}
const write = (path, text) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
};
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
/** Write a lock as another process would have, `ageMs` since its last refresh. */
function plant(root, holder, { ageMs = 0 } = {}) {
  const path = join(root, ".dist.lock");
  writeFileSync(path, JSON.stringify({ host: hostname(), since: "earlier", ...holder }));
  if (ageMs) {
    const at = new Date(Date.now() - ageMs);
    utimesSync(path, at, at);
  }
}
const holderOf = (root) => JSON.parse(readFileSync(join(root, ".dist.lock"), "utf8"));

/**
 * The child's module source starts with this. `lib` is dist-output.mjs;
 * `say(line)` writes a line to stdout at once; `pause(name)` says `name`, then
 * blocks until the parent calls `go(name)`.
 */
const PRELUDE = `
import { existsSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
const lib = await import(${JSON.stringify(new URL("./dist-output.mjs", import.meta.url).href)});
const say = (line) => writeSync(1, line + "\\n");
const pause = (name) => {
  say(name);
  const go = join(process.env.HANDSHAKE, name);
  while (!existsSync(go)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
};
`;

/** Run `body` in a child Node process that steps through `pause`/`go` handshakes in `handshake`. */
function start(body, handshake) {
  const proc = spawn(process.execPath, ["--input-type=module", "-e", PRELUDE + body], {
    env: { ...process.env, HANDSHAKE: handshake },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  let status;
  const listeners = new Set();
  const notify = () => {
    for (const listener of [...listeners]) listener();
  };
  proc.stdout.on("data", (chunk) => {
    stdout += chunk;
    notify();
  });
  proc.stderr.on("data", (chunk) => (stderr += chunk));
  const exited = new Promise((resolve) =>
    proc.on("close", (code, signal) => {
      status = { code, signal, stdout, stderr };
      notify();
      resolve(status);
    }),
  );
  const child = {
    exited,
    /** Resolve once the child has said `line`; reject if it exits first or takes too long. */
    said(line) {
      return new Promise((resolve, reject) => {
        const finish = (error) => {
          listeners.delete(check);
          clearTimeout(timer);
          if (error) reject(error);
          else resolve();
        };
        const check = () => {
          if (stdout.split(/\r?\n/).includes(line)) finish();
          else if (status)
            finish(new Error(`the child exited (${status.code ?? status.signal}) before "${line}":\n${stderr}`));
        };
        const timer = setTimeout(
          () =>
            finish(new Error(`the child did not say "${line}" within ${CHILD_TIMEOUT_MS} ms:\n${stdout}\n${stderr}`)),
          CHILD_TIMEOUT_MS,
        );
        listeners.add(check);
        check();
      });
    },
    go: (name) => writeFileSync(join(handshake, name), ""),
    kill() {
      if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
    },
    /** The child's exit status; a child still running after the timeout is killed and fails the test. */
    async ended() {
      let timer;
      const late = new Promise((_resolve, reject) => {
        timer = setTimeout(() => {
          child.kill();
          reject(new Error(`the child was still running after ${CHILD_TIMEOUT_MS} ms:\n${stdout}\n${stderr}`));
        }, CHILD_TIMEOUT_MS);
      });
      try {
        return await Promise.race([exited, late]);
      } finally {
        clearTimeout(timer);
      }
    },
    /** Fail with the child's output unless it exits with `code`. */
    async exitsWith(code) {
      const ended = await child.ended();
      if (ended.code !== code) {
        throw new Error(
          `the child exited ${ended.code ?? ended.signal}, not ${code}:\n${ended.stdout}\n${ended.stderr}`,
        );
      }
      return ended;
    },
  };
  children.push(child);
  return child;
}

describe("publish", () => {
  it("replaces and adds files, and removes what the new build no longer has", () => {
    const root = scratch();
    const dist = join(root, "dist");
    write(join(dist, "index.js"), "old index");
    write(join(dist, "chunk-OLD.js"), "old chunk");
    write(join(dist, "types", "gone", "a.d.ts"), "old");
    const staging = join(root, ".dist-staging-1-x");
    write(join(staging, "index.js"), "new index");
    write(join(staging, "chunk-NEW.js"), "new chunk");
    write(join(staging, "types", "kept", "b.d.ts"), "new");
    publish(staging, dist);
    expect(readdirSync(dist).sort()).toEqual(["chunk-NEW.js", "index.js", "types"]);
    expect(readFileSync(join(dist, "index.js"), "utf8")).toBe("new index");
    expect(readdirSync(join(dist, "types"))).toEqual(["kept"]);
    expect(readdirSync(staging, { recursive: true }).filter((f) => f.endsWith(".js") || f.endsWith(".ts"))).toEqual([]);
  });
});

describe("the build lock", () => {
  it("is created whole, names its holder, and leaves nothing after release", () => {
    const root = scratch();
    const lock = acquireLock(root, { heartbeat: false });
    expect(holderOf(root)).toMatchObject({ pid: process.pid, host: hostname(), token: lock.token });
    expect(readdirSync(root)).toEqual([".dist.lock"]);
    expect(lock.held()).toBe(true);
    lock.release();
    expect(readdirSync(root)).toEqual([]);
  });

  it.each([
    ["empty", ""],
    ["a bare PID", "1234"],
    ["torn JSON", '{"pid":'],
  ])("fails closed on a lock it cannot read (%s), and leaves it", (_name, content) => {
    const root = scratch();
    writeFileSync(join(root, ".dist.lock"), content);
    expect(() => acquireLock(root, { waitLimitMs: 0, heartbeat: false })).toThrow(
      /\.dist\.lock is not a lock a bundle wrote; remove it if no build is running/,
    );
    expect(readFileSync(join(root, ".dist.lock"), "utf8")).toBe(content);
  });

  it("takes over a lock whose process has exited on this host", () => {
    const root = scratch();
    expect(() => process.kill(UNUSED_PID, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
    plant(root, { pid: UNUSED_PID, token: "exited" });
    const lock = acquireLock(root, { waitLimitMs: 0, heartbeat: false });
    expect(holderOf(root).token).toBe(lock.token);
    lock.release();
  });

  it("takes over a lock left unrefreshed, even when a live process has its PID", () => {
    const root = scratch();
    plant(root, { pid: process.pid, token: "reused" }, { ageMs: 2 * 60_000 });
    const lock = acquireLock(root, { waitLimitMs: 0, heartbeat: false });
    expect(holderOf(root).token).toBe(lock.token);
    lock.release();
  });

  it.each([
    ["a live process on this host", { pid: process.pid, token: "live" }],
    ["a process on another host", { pid: UNUSED_PID, host: "elsewhere", token: "remote" }],
  ])("waits for a refreshed lock held by %s, then fails naming it", (_name, holder) => {
    const root = scratch();
    plant(root, holder);
    expect(() => acquireLock(root, { waitLimitMs: 300, heartbeat: false })).toThrow(
      `held by process ${holder.pid} on ${holder.host ?? hostname()} since earlier; remove it if no build is running`,
    );
    expect(holderOf(root).token).toBe(holder.token);
  });

  it("is refreshed by its holder's heartbeat while the holder's main thread is blocked", () => {
    const root = scratch();
    const path = join(root, ".dist.lock");
    const lock = acquireLock(root, { heartbeatMs: 50 });
    try {
      const old = new Date(Date.now() - 10 * 60_000);
      utimesSync(path, old, old);
      // This thread never yields from here on, as during a synchronous tsc run.
      const deadline = Date.now() + CHILD_TIMEOUT_MS;
      while (Date.now() - statSync(path).mtimeMs > 60_000 && Date.now() < deadline) sleepSync(50);
      expect(Date.now() - statSync(path).mtimeMs).toBeLessThan(60_000);
    } finally {
      lock.release();
    }
  });

  it("lets only one of two contenders clear an abandoned lock", async () => {
    const root = scratch();
    plant(root, { pid: UNUSED_PID, token: "abandoned" });
    const contender = start(
      `try {
        const lock = lib.acquireLock(${JSON.stringify(root)}, {
          waitLimitMs: 1000,
          heartbeat: false,
          hooks: { abandoned: () => pause("judged") },
        });
        say("acquired");
        lock.release();
      } catch (error) {
        say(error.message);
        process.exitCode = 3;
      }`,
      scratch(),
    );
    // The contender has judged the lock abandoned and stopped before clearing
    // it; this process clears it first and takes it.
    await contender.said("judged");
    const lock = acquireLock(root, { waitLimitMs: 0, heartbeat: false });
    try {
      contender.go("judged");
      const { code, stdout } = await contender.ended();
      expect(stdout).toContain(`held by process ${process.pid}`);
      expect(code).toBe(3);
      expect(holderOf(root).token).toBe(lock.token);
    } finally {
      lock.release();
    }
  });

  it("never lets a release remove a lock another holder has taken since", () => {
    const root = scratch();
    const lock = acquireLock(root, { heartbeat: false });
    rmSync(join(root, ".dist.lock"));
    plant(root, { pid: process.pid, token: "successor" });
    expect(lock.held()).toBe(false);
    lock.release();
    expect(holderOf(root).token).toBe("successor");
  });

  it("fails closed on a break that a stopped process left, and leaves both files", () => {
    const root = scratch();
    plant(root, { pid: UNUSED_PID, token: "abandoned" });
    const path = join(root, ".dist.lock.break");
    writeFileSync(path, "{}");
    const old = new Date(Date.now() - 60_000);
    utimesSync(path, old, old);
    expect(() => acquireLock(root, { waitLimitMs: 0, heartbeat: false })).toThrow(
      /\.dist\.lock\.break was left by a process that stopped while it cleared or released the build lock; remove it if no build is running/,
    );
    expect(readdirSync(root).sort()).toEqual([".dist.lock", ".dist.lock.break"]);
  });
});

describe("buildDist", () => {
  it("publishes what the build wrote and leaves no lock or staging", async () => {
    const root = scratch();
    await buildDist(root, (staging) => write(join(staging, "index.js"), "built"));
    expect(readFileSync(join(root, "dist", "index.js"), "utf8")).toBe("built");
    expect(readdirSync(root).sort()).toEqual(["dist"]);
  });

  it("leaves dist as it was when the build fails, and still releases the lock", async () => {
    const root = scratch();
    write(join(root, "dist", "index.js"), "previous");
    await expect(
      buildDist(root, (staging) => {
        write(join(staging, "index.js"), "half");
        throw new Error("esbuild: the service was stopped");
      }),
    ).rejects.toThrow("the service was stopped");
    expect(readFileSync(join(root, "dist", "index.js"), "utf8")).toBe("previous");
    expect(readdirSync(root)).toEqual(["dist"]);
  });

  it("makes a second build wait for the first, and each publishes whole", async () => {
    const root = scratch();
    const handshake = scratch();
    const index = join(root, "dist", "index.js");
    write(index, "generation 0");
    const builder = (generation) =>
      start(
        `await lib.buildDist(${JSON.stringify(root)}, (staging) => {
          writeFileSync(join(staging, "index.js"), "generation ${generation}");
          pause("built ${generation}");
        }, { hooks: { wait: () => say("waiting ${generation}") } });`,
        handshake,
      );
    const first = builder(1);
    await first.said("built 1");
    const second = builder(2);
    // The second build waits on the first's lock, its staging not yet made.
    await second.said("waiting 2");
    expect(readdirSync(root).filter((name) => name.startsWith(".dist-staging-"))).toHaveLength(1);
    expect(readFileSync(index, "utf8")).toBe("generation 0");
    first.go("built 1");
    await first.exitsWith(0);
    await second.said("built 2");
    expect(readFileSync(index, "utf8")).toBe("generation 1");
    second.go("built 2");
    await second.exitsWith(0);
    expect(readFileSync(index, "utf8")).toBe("generation 2");
    expect(readdirSync(root)).toEqual(["dist"]);
  });

  it("releases its lock and staging when a signal interrupts the build", async () => {
    const root = scratch();
    write(join(root, "dist", "index.js"), "previous");
    const builder = start(
      `await lib.buildDist(${JSON.stringify(root)}, async (staging) => {
        writeFileSync(join(staging, "index.js"), "half");
        pause("building");
        // POSIX delivers the signal itself; Windows only ever terminates a
        // process outright, so its listener is reached by emitting the event.
        if (process.platform === "win32") process.emit("SIGTERM", "SIGTERM");
        else process.kill(process.pid, "SIGTERM");
        await new Promise(() => setInterval(() => {}, 1000));
      });`,
      scratch(),
    );
    await builder.said("building");
    expect(readdirSync(root).filter((name) => name.startsWith(".dist"))).toHaveLength(2);
    builder.go("building");
    await builder.exitsWith(143);
    expect(readdirSync(root)).toEqual(["dist"]);
    expect(readFileSync(join(root, "dist", "index.js"), "utf8")).toBe("previous");
  });

  it("leaves its lock and staging when killed outright, and the next build takes them over", async () => {
    const root = scratch();
    write(join(root, "dist", "index.js"), "previous");
    const builder = start(
      `await lib.buildDist(${JSON.stringify(root)}, (staging) => {
        writeFileSync(join(staging, "index.js"), "half");
        pause("building");
      });`,
      scratch(),
    );
    await builder.said("building");
    builder.kill();
    await builder.ended();
    expect(readdirSync(root).filter((name) => name.startsWith(".dist"))).toHaveLength(2);
    // Its PID is gone, or, if a new process took it, its heartbeat has stopped.
    await buildDist(root, (staging) => write(join(staging, "index.js"), "built"), { staleMs: 3000 });
    expect(readdirSync(root)).toEqual(["dist"]);
    expect(readFileSync(join(root, "dist", "index.js"), "utf8")).toBe("built");
  });
});

describe("damaged dist/", () => {
  it("names an empty or NUL-holding JavaScript file, and nothing else", () => {
    const root = scratch();
    const dist = join(root, "dist");
    expect(distProblems(dist)).toEqual([]);
    write(join(dist, "index.js"), "export {};");
    write(join(dist, "notes.txt"), "");
    write(join(dist, "map.js.map"), "\0");
    expect(distProblems(dist)).toEqual([]);
    write(join(dist, "empty.js"), "");
    write(join(dist, "shims", "torn.mjs"), Buffer.concat([Buffer.from("/*! notices */"), Buffer.alloc(8)]));
    expect(distProblems(dist).sort()).toEqual([
      `${join(dist, "empty.js")} is empty`,
      `${join(dist, "shims", "torn.mjs")} holds a NUL byte at offset 14`,
    ]);
  });

  it("checks every package the suite imports before any test runs, each under its lock", () => {
    const repo = scratch();
    write(join(repo, "packages", "sdk", "dist", "index.js"), "export {};");
    write(join(repo, "packages", "cli", "dist", "chunk-X.js"), Buffer.alloc(16));
    expect(checkBuiltPackages(repo)).toEqual([
      `${join(repo, "packages", "cli", "dist", "chunk-X.js")} holds a NUL byte at offset 0`,
    ]);
    expect(existsSync(join(repo, "packages", "agent-plugin"))).toBe(false);
    plant(join(repo, "packages", "sdk"), { pid: process.pid, token: "building" });
    expect(() => checkBuiltPackages(repo, { waitLimitMs: 300 })).toThrow(`held by process ${process.pid}`);
  });
});
