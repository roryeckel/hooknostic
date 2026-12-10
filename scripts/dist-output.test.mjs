import { Buffer } from "node:buffer";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { clearTimeout, setTimeout } from "node:timers";
import { pathToFileURL } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * Filesystem faults for dist-output.mjs's own calls. While `faults.rule` is
 * set, each call of a wrapped function asks it `(operation, path)` and throws
 * the error code it returns, as the real call would. Rules match the paths
 * under test only; this file's own calls pass through. Child processes use
 * the real node:fs.
 */
const faults = vi.hoisted(() => ({ rule: undefined }));
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal();
  const faulty =
    (operation) =>
    (...args) => {
      const path = String(args[0]);
      const code = faults.rule?.(operation, path, args);
      if (code) {
        throw Object.assign(new Error(`${code}: injected fault, ${operation} '${path}'`), { code, path });
      }
      return real[operation](...args);
    };
  return {
    ...real,
    default: real,
    linkSync: faulty("linkSync"),
    readFileSync: faulty("readFileSync"),
    rmSync: faulty("rmSync"),
    writeFileSync: faulty("writeFileSync"),
  };
});
/** A rule's answer for its first `count` matching calls: `code`, then nothing. */
function firstCalls(count, code) {
  let left = count;
  return () => (left-- > 0 ? code : undefined);
}

import {
  acquireLock,
  buildDist,
  distProblems,
  exportProblems,
  lockScope,
  publish,
  transient,
  WAIT_ENV,
  withLock,
} from "./dist-output.mjs";
import { checkBuiltPackages } from "./vitest-dist-check.mjs";

/** A PID no process has: above every platform's PID range. */
const UNUSED_PID = 0x7ffffffc;
/** How long a child may take to reach a step; only a broken build reaches it. */
const CHILD_TIMEOUT_MS = 20_000;

const dirs = [];
const children = [];
afterEach(async () => {
  faults.rule = undefined;
  vi.restoreAllMocks();
  for (const child of children.splice(0)) {
    child.kill();
    await child.exited;
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
/** Silence, and record, what dist-output.mjs reports on stderr. */
const stderr = () => vi.spyOn(console, "error").mockImplementation(() => {});
/**
 * A clock for deadline tests, passed as acquireLock's `now` and `sleep`: its
 * time moves only when the code under test sleeps or a test advances it, so
 * no deadline depends on how fast this machine runs.
 */
function fakeTime() {
  let at = 0;
  const time = {
    now: () => at,
    sleep: (ms) => {
      at += Math.max(0, ms);
    },
    advance: (ms) => {
      at += ms;
    },
  };
  time.options = { now: time.now, sleep: time.sleep };
  return time;
}
function scratch() {
  const dir = mkdtempSync(join(tmpdir(), "hooknostic-dist-output-"));
  dirs.push(dir);
  return dir;
}
const write = (path, text) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
};
/** Write a lock (or `file`) as another process in `holder.scope` would have, last modified `ageMs` ago. */
function plant(root, holder, { ageMs = 0, file = ".dist.lock" } = {}) {
  const path = join(root, file);
  writeFileSync(path, JSON.stringify({ host: hostname(), scope: lockScope(), since: "earlier", ...holder }));
  if (ageMs) {
    const at = new Date(Date.now() - ageMs);
    utimesSync(path, at, at);
  }
}
const holderOf = (root) => JSON.parse(readFileSync(join(root, ".dist.lock"), "utf8"));
/** The message `fn` throws; fails if it returns. */
function thrown(fn) {
  try {
    fn();
  } catch (error) {
    return error.message;
  }
  throw new Error("expected a throw");
}

/** A package whose one declared entry point, dist/index.js, re-exports a value from a module named for its build. */
function makePackage(dir = scratch()) {
  write(join(dir, "package.json"), JSON.stringify({ type: "module", exports: "./dist/index.js" }));
  return dir;
}
const generation = (n) => (staging) => {
  write(join(staging, "index.js"), `export { value } from "./shared-${n}.js";\n`);
  write(join(staging, "shared-" + n + ".js"), `export const value = ${n};\n`);
};
/** The value dist/index.js exports, loaded by a fresh Node process, or its error. */
function loadValue(root) {
  const url = pathToFileURL(join(root, "dist", "index.js")).href;
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `const m = await import(${JSON.stringify(url)}); process.stdout.write(String(m.value));`,
    ],
    { encoding: "utf8" },
  );
  return result.status === 0 ? result.stdout : (result.stderr.match(/ERR_[A-Z_]+/)?.[0] ?? result.stderr);
}
const markerOf = (root) => join(root, ".dist.publishing");
const mixed = (root) => `${join(root, "dist")} mixes two builds: a publish by process`;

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
// A clock that moves only when the code sleeps, so a handshake's pause never runs a deadline down.
const fakeTime = () => {
  let at = 0;
  return { now: () => at, sleep: (ms) => { at += Math.max(0, ms); } };
};
const pause = (name) => {
  say(name);
  const go = join(process.env.HANDSHAKE, name);
  while (!existsSync(go)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
};
`;

/**
 * Run `body` in a child Node process that steps through `pause`/`go`
 * handshakes in `handshake`, with `env` added to this process's environment.
 */
function start(body, handshake, env = {}) {
  const proc = spawn(process.execPath, ["--input-type=module", "-e", PRELUDE + body], {
    env: { ...process.env, ...env, HANDSHAKE: handshake },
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
    pid: proc.pid,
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
  it("moves the entry points last, removes what the new build lacks, and records the build", () => {
    const root = scratch();
    const dist = join(root, "dist");
    write(join(dist, "index.js"), "old index");
    write(join(dist, "chunk-OLD.js"), "old chunk");
    write(join(dist, "types", "gone", "a.d.ts"), "old");
    const staging = join(root, ".dist-staging-1-x");
    write(join(staging, "index.js"), "new index");
    write(join(staging, "main.js"), "new main");
    write(join(staging, "chunk-NEW.js"), "new chunk");
    write(join(staging, "types", "kept", "b.d.ts"), "new");
    const moved = [];
    publish(staging, root, { entries: ["main.js", "index.js"], hooks: { beforeRename: (file) => moved.push(file) } });
    expect(moved).toEqual(["chunk-NEW.js", "types/kept/b.d.ts", "main.js", "index.js"]);
    expect(readdirSync(dist).sort()).toEqual(["chunk-NEW.js", "index.js", "main.js", "types"]);
    expect(readFileSync(join(dist, "index.js"), "utf8")).toBe("new index");
    expect(readdirSync(join(dist, "types"))).toEqual(["kept"]);
    const { files } = JSON.parse(readFileSync(join(root, ".dist.manifest.json"), "utf8"));
    expect(Object.keys(files)).toEqual(["chunk-NEW.js", "index.js", "main.js", "types/kept/b.d.ts"]);
    expect(readdirSync(root).sort()).toEqual([".dist-staging-1-x", ".dist.manifest.json", "dist"]);
    expect(distProblems(root)).toEqual([]);
  });

  it("keeps its mark when dist/ changes under it, as a direct tsc run would", () => {
    const root = scratch();
    const staging = join(root, ".dist-staging-1-x");
    generation(2)(staging);
    const intrude = (_file, index) => {
      if (index === 1) write(join(root, "dist", "shared-2.js"), "export const value = 9;\n");
    };
    expect(() => publish(staging, root, { entries: ["index.js"], hooks: { beforeRename: intrude } })).toThrow(
      `${join(root, "dist")} does not match the build just published:\n${join(root, "dist", "shared-2.js")} differs from the build that published dist/`,
    );
    expect(existsSync(markerOf(root))).toBe(true);
    expect(distProblems(root)).toEqual([expect.stringContaining(mixed(root))]);
  });
});

describe("the build lock", () => {
  const lockOf = (root) => join(root, ".dist.lock");
  const live = (path, holder, seconds) =>
    `${path} is held by process ${holder.pid} on ${holder.host ?? hostname()} since earlier, which may still be running (waited ${seconds} s; set ${WAIT_ENV} to wait longer); remove it if no build is running`;

  it("is created whole, names its owner and scope, and leaves nothing after release", () => {
    const root = scratch();
    const lock = acquireLock(root);
    expect(holderOf(root)).toMatchObject({ pid: process.pid, host: hostname(), scope: lockScope(), token: lock.token });
    expect(lockScope().startsWith(`${hostname()} ${process.platform} machine:`)).toBe(true);
    expect(lockScope()).toMatch(/ machine:[0-9a-f]{32}( |$)/);
    expect(readdirSync(root)).toEqual([".dist.lock"]);
    expect(lock.held()).toBe(true);
    lock.release();
    expect(readdirSync(root)).toEqual([]);
  });

  it("reclaims a lock whose owner has exited in this scope", () => {
    const root = scratch();
    expect(() => process.kill(UNUSED_PID, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
    plant(root, { pid: UNUSED_PID, token: "exited" });
    const lock = acquireLock(root, { waitLimitMs: 5000, ...fakeTime().options });
    expect(holderOf(root).token).toBe(lock.token);
    lock.release();
  });

  it.each([
    ["a running process, however old the lock", { pid: process.pid, token: "live" }, 24 * 60 * 60_000],
    ["a process on another host", { pid: UNUSED_PID, host: "elsewhere", scope: "elsewhere linux", token: "remote" }, 0],
    [
      "a process under another OS that shares this hostname (WSL)",
      { pid: UNUSED_PID, scope: `${hostname()} ${process.platform === "win32" ? "linux" : "win32"}`, token: "wsl" },
      0,
    ],
  ])("counts a lock held by %s as live: waits, then fails closed naming it", (_name, holder, ageMs) => {
    const root = scratch();
    plant(root, holder, { ageMs });
    expect(thrown(() => acquireLock(root, { waitLimitMs: 300, ...fakeTime().options }))).toBe(
      live(lockOf(root), holder, 0.3),
    );
    expect(holderOf(root).token).toBe(holder.token);
  });

  it.each([
    ["empty", ""],
    ["a bare PID", "1234"],
    ["torn JSON", '{"pid":'],
    ["no scope, as an earlier lock", JSON.stringify({ pid: UNUSED_PID, host: hostname(), token: "earlier" })],
  ])("counts a lock it cannot read (%s) as live: waits, then fails closed and leaves it", (_name, content) => {
    const root = scratch();
    writeFileSync(lockOf(root), content);
    expect(thrown(() => acquireLock(root, { waitLimitMs: 300, ...fakeTime().options }))).toBe(
      `${lockOf(root)} cannot be read as a build lock (waited 0.3 s; set ${WAIT_ENV} to wait longer); remove it if no build is running`,
    );
    expect(readFileSync(lockOf(root), "utf8")).toBe(content);
  });

  /** Run `fn` with the wait override set to `value`, then restore it. */
  function withWaitEnv(value, fn) {
    const saved = process.env[WAIT_ENV];
    try {
      process.env[WAIT_ENV] = value;
      return fn();
    } finally {
      if (saved === undefined) delete process.env[WAIT_ENV];
      else process.env[WAIT_ENV] = saved;
    }
  }

  it(`waits as long as ${WAIT_ENV} says, up to a day`, () => {
    const root = scratch();
    plant(root, { pid: process.pid, token: "live" });
    expect(withWaitEnv("0.2", () => thrown(() => acquireLock(root, fakeTime().options)))).toBe(
      live(lockOf(root), { pid: process.pid }, 0.2),
    );
    // A day is allowed; with the lock free, nothing waits.
    const free = scratch();
    withWaitEnv("86400", () => acquireLock(free)).release();
  });

  it.each(["soon", "1e308", "Infinity", "NaN", "0", "-1", "86400.001"])(
    `refuses ${WAIT_ENV}=%s before any wait`,
    (value) => {
      const root = scratch();
      plant(root, { pid: process.pid, token: "live" });
      // A wait that starts fails the test at once, rather than running as long as the value says.
      const began = () => {
        throw new Error("began to wait");
      };
      expect(withWaitEnv(value, () => thrown(() => acquireLock(root, { hooks: { wait: began } })))).toBe(
        `${WAIT_ENV} must be a number of seconds above 0 and at most 86400 (a day), not ${JSON.stringify(value)}`,
      );
    },
  );

  it.each([Infinity, NaN, -1, 86_400_001])("refuses a wait limit of %s milliseconds before any wait", (waitLimitMs) => {
    const root = scratch();
    plant(root, { pid: process.pid, token: "live" });
    const began = () => {
      throw new Error("began to wait");
    };
    expect(thrown(() => acquireLock(root, { waitLimitMs, hooks: { wait: began } }))).toBe(
      `waitLimitMs must be a number of milliseconds from 0 to 86400000 (a day), not ${waitLimitMs}`,
    );
  });

  it("lets only one of two contenders reclaim a dead owner's lock", async () => {
    const root = scratch();
    plant(root, { pid: UNUSED_PID, token: "abandoned" });
    const contender = start(
      `try {
        const lock = lib.acquireLock(${JSON.stringify(root)}, {
          waitLimitMs: 1000, ...fakeTime(),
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
    // The contender has judged the lock dead and stopped before reclaiming
    // it; this process reclaims it first and takes it.
    await contender.said("judged");
    const lock = acquireLock(root, { waitLimitMs: 5000, ...fakeTime().options });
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

  it("fails closed on a dead lock whose reclaimer died holding the break, naming the break", () => {
    const root = scratch();
    plant(root, { pid: UNUSED_PID, token: "dead" });
    plant(root, { pid: UNUSED_PID, token: "reclaimer" }, { file: ".dist.lock.break" });
    const brk = join(root, ".dist.lock.break");
    expect(() => acquireLock(root, { waitLimitMs: 60_000 })).toThrow(
      `${brk} was left by process ${UNUSED_PID}, which exited while it reclaimed ${join(root, ".dist.lock")}; remove it if no build is running`,
    );
    expect(readdirSync(root).sort()).toEqual([".dist.lock", ".dist.lock.break"]);
    rmSync(brk);
    acquireLock(root, { waitLimitMs: 5000, ...fakeTime().options }).release();
    expect(readdirSync(root)).toEqual([]);
  });

  it("never reclaims a lock from another machine that shares this hostname and OS", async () => {
    const root = scratch();
    // Another machine, as a second host sharing this checkout would be: its
    // own temporary directory, so its own machine identity.
    const elsewhere = scratch();
    const owner = start(
      `const lock = lib.acquireLock(${JSON.stringify(root)});
      pause("holding");
      lock.release();`,
      scratch(),
      { TEMP: elsewhere, TMP: elsewhere, TMPDIR: elsewhere },
    );
    await owner.said("holding");
    // Its PID names no process here, as a PID from another machine need not.
    const held = holderOf(root);
    writeFileSync(lockOf(root), JSON.stringify({ ...held, pid: UNUSED_PID }));
    expect(thrown(() => acquireLock(root, { waitLimitMs: 300, ...fakeTime().options }))).toContain(
      `${lockOf(root)} is held by process ${UNUSED_PID} on ${hostname()}`,
    );
    expect(holderOf(root).token).toBe(held.token);
    owner.go("holding");
    await owner.exitsWith(0);
    expect(readdirSync(root)).toEqual([]);
  });

  it("gives the processes of one temporary directory one machine identity, even when they create it together", async () => {
    const machine = scratch();
    const handshake = scratch();
    const onMachine = { TEMP: machine, TMP: machine, TMPDIR: machine };
    const scopeOf = async (child) => (await child.exitsWith(0)).stdout.match(/^scope (.*)$/m)[1];
    const racers = [1, 2, 3, 4].map(() => start(`pause("go"); say("scope " + lib.lockScope());`, handshake, onMachine));
    for (const racer of racers) await racer.said("go");
    // Released together, they race to create the identity.
    racers[0].go("go");
    const scopes = await Promise.all(racers.map(scopeOf));
    expect(new Set(scopes).size).toBe(1);
    const token = readFileSync(join(machine, "hooknostic-dist-lock-machine"), "utf8");
    expect(token).toMatch(/^[0-9a-f]{32}\n$/);
    expect(scopes[0]).toContain(` machine:${token.trim()}`);
    expect(readdirSync(machine).filter((name) => name.startsWith("hooknostic-dist-lock-machine"))).toEqual([
      "hooknostic-dist-lock-machine",
    ]);
    const other = scratch();
    const elsewhere = start(`say("scope " + lib.lockScope());`, scratch(), { TEMP: other, TMP: other, TMPDIR: other });
    expect(await scopeOf(elsewhere)).not.toBe(scopes[0]);
  });

  it("reclaims nothing, and says why, when it cannot establish its machine identity", async () => {
    const machine = scratch();
    const identityFile = join(machine, "hooknostic-dist-lock-machine");
    writeFileSync(identityFile, "not a machine identity\n");
    const dead = scratch();
    plant(dead, { pid: UNUSED_PID, token: "dead" });
    // A lock written by a process with no scope.
    const unscoped = scratch();
    plant(unscoped, { pid: UNUSED_PID, scope: null, token: "unscoped" });
    const blind = start(
      `say("scope " + lib.lockScope());
      for (const root of ${JSON.stringify([dead, unscoped])}) {
        try {
          lib.acquireLock(root, { waitLimitMs: 300, ...fakeTime() });
          say("acquired");
        } catch (error) {
          say(error.message);
        }
      }`,
      scratch(),
      { TEMP: machine, TMP: machine, TMPDIR: machine },
    );
    const { stdout } = await blind.exitsWith(0);
    expect(stdout).toContain("scope null");
    expect(stdout).not.toContain("acquired");
    for (const root of [dead, unscoped]) {
      expect(stdout).toContain(
        `${lockOf(root)} is held by process ${UNUSED_PID} on ${hostname()} since earlier, which may still be running; this process cannot read or create ${identityFile}, so it reclaims no lock (waited 0.3 s;`,
      );
    }
    expect(readFileSync(identityFile, "utf8")).toBe("not a machine identity\n");
    // Nor does a process with a scope reclaim a lock without one.
    expect(thrown(() => acquireLock(unscoped, { waitLimitMs: 300, ...fakeTime().options }))).toBe(
      live(lockOf(unscoped), { pid: UNUSED_PID }, 0.3),
    );
    expect(holderOf(dead).token).toBe("dead");
  });

  it.runIf(process.platform === "linux")("names this boot and PID namespace in the scope on Linux", () => {
    const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    expect(lockScope().endsWith(` boot:${boot} ${readlinkSync("/proc/self/ns/pid")}`)).toBe(true);
  });

  it("takes the lock, rather than failing, when the dead lock it judged is gone by the time it meets a dead break", async () => {
    const root = scratch();
    const handshake = scratch();
    plant(root, { pid: UNUSED_PID, token: "dead" });
    const contender = start(
      `try {
        const lock = lib.acquireLock(${JSON.stringify(root)}, {
          waitLimitMs: 1000, ...fakeTime(),
          hooks: { abandoned: () => pause("judged") },
        });
        say("acquired");
        lock.release();
      } catch (error) {
        say(error.message);
        process.exitCode = 3;
      }`,
      handshake,
    );
    await contender.said("judged");
    // Meanwhile another contender reclaims the dead lock, and is killed
    // before it can remove its break.
    const reclaimer = start(
      `lib.acquireLock(${JSON.stringify(root)}, { hooks: { reclaimed: () => pause("reclaimed") } });`,
      handshake,
    );
    await reclaimer.said("reclaimed");
    reclaimer.kill();
    await reclaimer.ended();
    expect(readdirSync(root)).toEqual([".dist.lock.break"]);
    contender.go("judged");
    const { stdout } = await contender.exitsWith(0);
    expect(stdout).toContain("acquired");
    expect(readdirSync(root)).toEqual([]);
  });

  /** A contender that reports what it got, stopping just before it checks whether a break's owner is alive. */
  const checkingContender = (root, handshake) =>
    start(
      `try {
        const lock = lib.acquireLock(${JSON.stringify(root)}, {
          waitLimitMs: 5000, ...fakeTime(),
          hooks: { checkingBreak: () => pause("checking") },
        });
        say("acquired");
        lock.release();
      } catch (error) {
        say(error.message);
        process.exitCode = 3;
      }`,
      handshake,
    );

  it("takes the lock when the live reclaimer it met removes the dead lock and exits before it is checked", async () => {
    const root = scratch();
    const handshake = scratch();
    plant(root, { pid: UNUSED_PID, token: "dead" });
    // The reclaimer holds the break, stopped before it removes the dead lock.
    const reclaimer = start(
      `const lock = lib.acquireLock(${JSON.stringify(root)}, { hooks: { reclaiming: () => pause("reclaiming") } });
      lock.release();`,
      handshake,
    );
    await reclaimer.said("reclaiming");
    // The contender has met the reclaimer's break while the dead lock was
    // still there, and stopped just before checking the reclaimer.
    const contender = checkingContender(root, handshake);
    await contender.said("checking");
    // Now the reclaimer removes the dead lock, takes and releases the lock,
    // and exits: dead by the time it is checked, with nothing left to reclaim.
    reclaimer.go("reclaiming");
    await reclaimer.exitsWith(0);
    expect(readdirSync(root)).toEqual([]);
    contender.go("checking");
    const { stdout } = await contender.exitsWith(0);
    expect(stdout).toContain("acquired");
    expect(readdirSync(root)).toEqual([]);
  });

  it("takes the lock when the reclaimer it met removes the dead lock and is killed before it is checked, leaving its break", async () => {
    const root = scratch();
    const handshake = scratch();
    plant(root, { pid: UNUSED_PID, token: "dead" });
    const reclaimer = start(
      `lib.acquireLock(${JSON.stringify(root)}, {
        hooks: { reclaiming: () => pause("reclaiming"), reclaimed: () => pause("reclaimed") },
      });`,
      handshake,
    );
    await reclaimer.said("reclaiming");
    const contender = checkingContender(root, handshake);
    await contender.said("checking");
    // The reclaimer removes the dead lock and is killed before it can remove
    // its break: by the time it is checked it is dead and its break unchanged,
    // but the lock it guarded is gone, so a fresh attempt succeeds.
    reclaimer.go("reclaiming");
    await reclaimer.said("reclaimed");
    reclaimer.kill();
    await reclaimer.ended();
    expect(readdirSync(root)).toEqual([".dist.lock.break"]);
    contender.go("checking");
    const { stdout } = await contender.exitsWith(0);
    expect(stdout).toContain("acquired");
    expect(readdirSync(root)).toEqual([]);
  });

  it("reclaims the dead lock when the reclaimer it met let its break go and exited, leaving the lock", async () => {
    const root = scratch();
    const handshake = scratch();
    plant(root, { pid: UNUSED_PID, token: "dead" });
    // A reclaimer that came for an earlier lock: under the break it finds this
    // one is not that lock, lets the break go, and exits.
    const breakFile = join(root, ".dist.lock.break");
    const reclaimer = start(
      `const { rmSync } = await import("node:fs");
      const { hostname } = await import("node:os");
      writeFileSync(${JSON.stringify(breakFile)}, JSON.stringify({
        pid: process.pid, host: hostname(), scope: lib.lockScope(), token: "reclaimer", since: "now",
      }));
      pause("holding");
      rmSync(${JSON.stringify(breakFile)});`,
      handshake,
    );
    await reclaimer.said("holding");
    const contender = checkingContender(root, handshake);
    await contender.said("checking");
    reclaimer.go("holding");
    await reclaimer.exitsWith(0);
    // The reclaimer is dead and the same dead lock is there, but the break is
    // gone: not stuck.
    expect(readdirSync(root)).toEqual([".dist.lock"]);
    contender.go("checking");
    const { stdout } = await contender.exitsWith(0);
    expect(stdout).toContain("acquired");
    expect(readdirSync(root)).toEqual([]);
  });

  it("releases the lock it just took when sweeping a dead break fails, and reports the sweep's error", async () => {
    const root = scratch();
    plant(root, { pid: UNUSED_PID, token: "reclaimer" }, { file: ".dist.lock.break" });
    const owner = start(
      `try {
        lib.acquireLock(${JSON.stringify(root)}, { hooks: { sweeping: () => {
          throw Object.assign(new Error("EBUSY: resource busy or locked, unlink '.dist.lock.break'"), { code: "EBUSY" });
        } } });
        say("acquired");
      } catch (error) {
        say("failed: " + error.code);
      }
      pause("checked");`,
      scratch(),
    );
    await owner.said("failed: EBUSY");
    // The failed process lives on, so a lock it kept would count as live.
    expect(readdirSync(root)).toEqual([".dist.lock.break"]);
    const lock = acquireLock(root, { waitLimitMs: 300, ...fakeTime().options });
    expect(readdirSync(root)).toEqual([".dist.lock"]);
    lock.release();
    owner.go("checked");
    await owner.exitsWith(0);
  });

  it("fails a release that finds another holder's lock, and leaves that lock", () => {
    const root = scratch();
    const lock = acquireLock(root);
    rmSync(lockOf(root));
    plant(root, { pid: process.pid, token: "successor" });
    expect(lock.held()).toBe(false);
    expect(() => lock.release()).toThrow(`${lockOf(root)} was removed or replaced while this process held it`);
    expect(holderOf(root).token).toBe("successor");
  });

  it("fails a synchronous hold whose lock was removed, after running it", () => {
    const root = scratch();
    let ran = false;
    expect(() =>
      withLock(root, () => {
        rmSync(lockOf(root));
        ran = true;
      }),
    ).toThrow(`${lockOf(root)} was removed or replaced while this process held it`);
    expect(ran).toBe(true);
  });

  it("waits for a break held by a running process, backing off, then fails closed naming it", () => {
    const root = scratch();
    plant(root, { pid: UNUSED_PID, token: "dead" });
    plant(root, { pid: process.pid, token: "reclaiming" }, { file: ".dist.lock.break" });
    // Each look at the break: a loop past its deadline fails here rather than
    // spinning on, and the count shows the looks back off.
    let looks = 0;
    const look = () => {
      looks += 1;
      if (looks > 100) throw new Error("spun past its wait limit");
    };
    expect(
      thrown(() => acquireLock(root, { waitLimitMs: 300, ...fakeTime().options, hooks: { checkingBreak: look } })),
    ).toBe(live(join(root, ".dist.lock.break"), { pid: process.pid }, 0.3));
    expect(looks).toBeLessThan(15);
    expect(readdirSync(root).sort()).toEqual([".dist.lock", ".dist.lock.break"]);
  });
});

describe("buildDist", () => {
  it("publishes what the build wrote and leaves no lock, staging or mark", async () => {
    const root = makePackage();
    await buildDist(root, generation(1));
    expect(loadValue(root)).toBe("1");
    expect(readdirSync(root).sort()).toEqual([".dist.manifest.json", "dist", "package.json"]);
    expect(distProblems(root)).toEqual([]);
  });

  it.each([
    ["an empty script", { "index.js": "" }, "index.js is empty"],
    ["a NUL byte", { "index.js": "export {};\0\0" }, "index.js holds a NUL byte at offset 10"],
    [
      "license notices alone",
      { "index.js": "\n/*!\nBundled package notices\n*/\n\n/*!\nBundled package notices\n*/\n" },
      "index.js holds nothing but comments",
    ],
    [
      "a truncated script",
      { "index.js": 'export { value } from "./shared-2.js";\nexport const other = (' },
      "does not parse",
    ],
    ["a missing entry point", { "shared-2.js": "export const value = 2;\n" }, "index.js was not built"],
  ])("refuses to publish %s, and leaves dist/ as it was", async (_name, outputs, problem) => {
    const root = makePackage();
    await buildDist(root, generation(1));
    const build = (staging) => {
      for (const [file, text] of Object.entries(outputs)) write(join(staging, file), text);
    };
    const refused = buildDist(root, build);
    await expect(refused).rejects.toThrow("the build's output is unusable, so dist/ is left as it was:");
    await expect(refused).rejects.toThrow(problem);
    expect(loadValue(root)).toBe("1");
    expect(distProblems(root)).toEqual([]);
    expect(readdirSync(root).sort()).toEqual([".dist.manifest.json", "dist", "package.json"]);
  });

  it("marks a publish that fails partway, keeps the old entry point whole, and the next build repairs it", async () => {
    const repo = scratch();
    const root = makePackage(join(repo, "packages", "sdk"));
    await buildDist(root, generation(1));
    // The second rename fails: shared-2.js is in, the entry point is still build 1's.
    const failSecond = (_file, index) => {
      if (index === 1) throw new Error("injected: rename failed");
    };
    await expect(buildDist(root, generation(2), { hooks: { beforeRename: failSecond } })).rejects.toThrow("injected");
    expect(loadValue(root)).toBe("1");
    const problem = `${mixed(root)} ${process.pid} on ${hostname()} did not finish (${markerOf(root)})`;
    expect(distProblems(root)).toEqual([problem]);
    expect(checkBuiltPackages(repo)).toEqual([problem]);
    await buildDist(root, generation(2));
    expect(loadValue(root)).toBe("2");
    expect(readdirSync(join(root, "dist"))).toEqual(["index.js", "shared-2.js"]);
    expect(checkBuiltPackages(repo)).toEqual([]);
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

  it("makes a second build wait for the first, and marks dist/ while each moves its files in", async () => {
    const root = makePackage();
    const handshake = scratch();
    await buildDist(root, generation(0));
    const builder = (n) =>
      start(
        `await lib.buildDist(${JSON.stringify(root)}, (staging) => {
          writeFileSync(join(staging, "index.js"), 'export { value } from "./shared-${n}.js";\\n');
          writeFileSync(join(staging, "shared-${n}.js"), "export const value = ${n};\\n");
          pause("built ${n}");
        }, { hooks: {
          wait: () => say("waiting ${n}"),
          beforeRename: (_file, index) => index === 1 && pause("moving ${n}"),
        } });`,
        handshake,
      );
    const first = builder(1);
    await first.said("built 1");
    const second = builder(2);
    // The second build waits on the first's lock, its staging not yet made.
    await second.said("waiting 2");
    expect(readdirSync(root).filter((name) => name.startsWith(".dist-staging-"))).toHaveLength(1);
    expect(distProblems(root)).toEqual([]);
    expect(loadValue(root)).toBe("0");
    // The first has moved shared-1.js in, not yet its entry point.
    first.go("built 1");
    await first.said("moving 1");
    expect(distProblems(root)).toEqual([expect.stringContaining(mixed(root))]);
    expect(loadValue(root)).toBe("0");
    first.go("moving 1");
    await first.exitsWith(0);
    await second.said("built 2");
    expect(distProblems(root)).toEqual([]);
    expect(loadValue(root)).toBe("1");
    second.go("built 2");
    await second.said("moving 2");
    second.go("moving 2");
    await second.exitsWith(0);
    expect(distProblems(root)).toEqual([]);
    expect(loadValue(root)).toBe("2");
    expect(readdirSync(join(root, "dist"))).toEqual(["index.js", "shared-2.js"]);
    expect(readdirSync(root).sort()).toEqual([".dist.manifest.json", "dist", "package.json"]);
  });

  it("never reclaims a live publisher's lock, however old the lock looks", async () => {
    const root = makePackage();
    await buildDist(root, generation(0));
    const publisher = start(
      `await lib.buildDist(${JSON.stringify(root)}, (staging) => {
        writeFileSync(join(staging, "index.js"), 'export { value } from "./shared-1.js";\\n');
        writeFileSync(join(staging, "shared-1.js"), "export const value = 1;\\n");
      }, { hooks: { beforeManifest: () => pause("publishing") } });`,
      scratch(),
    );
    // Paused with its files moved in and its manifest not yet written.
    await publisher.said("publishing");
    const { pid } = holderOf(root);
    // A day old, as a suspended process, a stalled heartbeat or a clock jump would leave it.
    const dayAgo = new Date(Date.now() - 24 * 60 * 60_000);
    utimesSync(join(root, ".dist.lock"), dayAgo, dayAgo);
    await expect(buildDist(root, generation(2), { waitLimitMs: 500, ...fakeTime().options })).rejects.toThrow(
      `held by process ${pid}`,
    );
    publisher.go("publishing");
    await publisher.exitsWith(0);
    expect(distProblems(root)).toEqual([]);
    expect(loadValue(root)).toBe("1");
    expect(readdirSync(root).sort()).toEqual([".dist.manifest.json", "dist", "package.json"]);
  });

  it("clears the break of a reclaimer killed after removing a dead lock, and leaves nothing behind", async () => {
    const root = makePackage();
    plant(root, { pid: UNUSED_PID, token: "dead" });
    const reclaimer = start(
      `lib.acquireLock(${JSON.stringify(root)}, { hooks: { reclaimed: () => pause("reclaimed") } });`,
      scratch(),
    );
    await reclaimer.said("reclaimed");
    reclaimer.kill();
    await reclaimer.ended();
    // Killed between removing the dead lock and removing its break.
    expect(readdirSync(root).sort()).toEqual([".dist.lock.break", "package.json"]);
    await buildDist(root, generation(1));
    expect(readdirSync(root).sort()).toEqual([".dist.manifest.json", "dist", "package.json"]);
    // A later build that must reclaim a dead lock is not wedged by it.
    plant(root, { pid: UNUSED_PID, token: "dead again" });
    await buildDist(root, generation(2), { waitLimitMs: 5000, ...fakeTime().options });
    expect(loadValue(root)).toBe("2");
    expect(readdirSync(root).sort()).toEqual([".dist.manifest.json", "dist", "package.json"]);
  });

  it("fails the build when its lock was removed while it ran", async () => {
    const root = makePackage();
    const lock = join(root, ".dist.lock");
    const removeLock = () => rmSync(lock);
    await expect(buildDist(root, generation(1), { hooks: { beforeManifest: removeLock } })).rejects.toThrow(
      `${lock} was removed or replaced while this process held it`,
    );
    expect(readdirSync(root).sort()).toEqual([".dist.manifest.json", "dist", "package.json"]);
  });

  it("reports a failed build's own error when its release fails too", async () => {
    const root = makePackage();
    const failing = () => {
      rmSync(join(root, ".dist.lock"));
      throw new Error("esbuild: the service was stopped");
    };
    await expect(buildDist(root, failing)).rejects.toThrow("esbuild: the service was stopped");
    expect(readdirSync(root)).toEqual(["package.json"]);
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

  it("leaves its lock and staging when killed outright, and the next build reclaims them", async ({ skip }) => {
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
    // Reclaimed because its PID is gone. Should a new process have taken the
    // PID already, the lock rightly counts as live, and there is nothing to test.
    let reused = true;
    try {
      process.kill(builder.pid, 0);
    } catch (error) {
      reused = error.code !== "ESRCH";
    }
    if (reused) skip("the killed builder's PID was reused at once");
    await buildDist(root, (staging) => write(join(staging, "index.js"), "export {};"), {
      waitLimitMs: 5000,
      ...fakeTime().options,
    });
    expect(readdirSync(root).sort()).toEqual([".dist.manifest.json", "dist"]);
    expect(readFileSync(join(root, "dist", "index.js"), "utf8")).toBe("export {};");
  });
});

describe("damaged dist/", () => {
  it("names each file that is missing, changed or added since the build that published dist/", async () => {
    const root = makePackage();
    const dist = join(root, "dist");
    await buildDist(root, generation(1));
    rmSync(join(dist, "index.js"));
    writeFileSync(join(dist, "shared-1.js"), "export const value = 9;\n");
    write(join(dist, "extra.js"), "export {};");
    expect(distProblems(root)).toEqual([
      `${join(dist, "index.js")} is missing`,
      `${join(dist, "shared-1.js")} differs from the build that published dist/`,
      `${join(dist, "extra.js")} is not part of the build that published dist/`,
    ]);
    writeFileSync(join(root, ".dist.manifest.json"), '{"files":');
    expect(distProblems(root)).toEqual([`${join(root, ".dist.manifest.json")} cannot be read`]);
  });

  it("without a published build on record, names the marks of a torn write", () => {
    const root = scratch();
    const dist = join(root, "dist");
    expect(distProblems(root)).toEqual([]);
    write(join(dist, "index.js"), "#!/usr/bin/env node\n/*! notices */\nexport {};");
    write(join(dist, "index.d.ts"), "export {};");
    expect(distProblems(root)).toEqual([]);
    write(join(dist, "chunk-N.js"), "\n/*!\nnotices\n*/\n\n/*!\nnotices\n*/\n");
    write(join(dist, "empty.d.ts"), "");
    write(join(dist, "shims", "torn.mjs"), Buffer.concat([Buffer.from("/*! notices */"), Buffer.alloc(8)]));
    expect(distProblems(root)).toEqual([
      `${join(dist, "chunk-N.js")} holds nothing but comments`,
      `${join(dist, "empty.d.ts")} is empty`,
      `${join(dist, "shims", "torn.mjs")} holds a NUL byte at offset 14`,
    ]);
  });

  it("names the exports esbuild reported that a script no longer declares", () => {
    const path = join(scratch(), "chunk.js");
    write(path, "var a = 1, b = 2;\nexport {\n  a,\n  b as c\n};\n\n/*! notices */\n");
    expect(exportProblems(path, ["a", "c"])).toEqual([]);
    expect(exportProblems(path, ["a", "b", "d"])).toEqual([`${path} does not export b, d`]);
    write(path, "\n/*!\nnotices\n*/\n");
    expect(exportProblems(path, ["a"])).toEqual([`${path} does not export a`]);
  });

  it("checks every package the suite imports before any test runs, each under its lock", async () => {
    const repo = scratch();
    const sdk = makePackage(join(repo, "packages", "sdk"));
    await buildDist(sdk, generation(1));
    write(join(repo, "packages", "cli", "dist", "chunk-X.js"), Buffer.alloc(16));
    const torn = `${join(repo, "packages", "cli", "dist", "chunk-X.js")} holds a NUL byte at offset 0`;
    expect(checkBuiltPackages(repo)).toEqual([torn]);
    expect(existsSync(join(repo, "packages", "agent-plugin"))).toBe(false);
    writeFileSync(join(sdk, "dist", "shared-1.js"), "export const value = 9;\n");
    expect(checkBuiltPackages(repo)).toEqual([
      `${join(sdk, "dist", "shared-1.js")} differs from the build that published dist/`,
      torn,
    ]);
    plant(sdk, { pid: process.pid, token: "building" });
    expect(() => checkBuiltPackages(repo, { waitLimitMs: 300, ...fakeTime().options })).toThrow(
      `held by process ${process.pid}`,
    );
  });
});

describe("filesystem faults", () => {
  const lockOf = (root) => join(root, ".dist.lock");
  const breakOf = (root) => join(root, ".dist.lock.break");
  /** A rule failing `operation` on `path` as `answer` says, per call. */
  const on = (operation, path, answer) => (op, p) => (op === operation && p === path ? answer() : undefined);
  const either =
    (...rules) =>
    (op, p) =>
      rules.map((rule) => rule(op, p)).find(Boolean);
  /** The error `fn` throws; fails if it returns. */
  function caught(fn) {
    try {
      fn();
    } catch (error) {
      return error;
    }
    throw new Error("expected a throw");
  }

  it("releases a lock through brief sharing violations on its read and its removal", () => {
    const root = scratch();
    const lock = acquireLock(root, fakeTime().options);
    faults.rule = either(
      on("readFileSync", lockOf(root), firstCalls(2, "EBUSY")),
      on("rmSync", lockOf(root), firstCalls(2, "EBUSY")),
    );
    lock.release();
    expect(readdirSync(root)).toEqual([]);
  });

  it("reports a release that fails, busy past its bound or otherwise, and lets it be tried again", () => {
    const root = scratch();
    const lock = acquireLock(root, fakeTime().options);
    // Busy throughout: reported as busy, not as a lock someone replaced.
    faults.rule = on("readFileSync", lockOf(root), () => "EBUSY");
    expect(caught(() => lock.release())).toMatchObject({ code: "EBUSY", path: lockOf(root) });
    faults.rule = on("rmSync", lockOf(root), () => "EIO");
    expect(caught(() => lock.release())).toMatchObject({ code: "EIO", path: lockOf(root) });
    expect(holderOf(root).token).toBe(lock.token);
    faults.rule = undefined;
    lock.release();
    expect(readdirSync(root)).toEqual([]);
  });

  it("sweeps a dead break through a brief sharing violation on its read", () => {
    const root = scratch();
    plant(root, { pid: UNUSED_PID, token: "dead" }, { file: ".dist.lock.break" });
    faults.rule = on("readFileSync", breakOf(root), firstCalls(2, "EBUSY"));
    const lock = acquireLock(root, { waitLimitMs: 0, ...fakeTime().options });
    expect(readdirSync(root)).toEqual([".dist.lock"]);
    lock.release();
  });

  it("rolls back through brief sharing violations when a sweep fails, and reports the sweep's error", () => {
    const root = scratch();
    plant(root, { pid: UNUSED_PID, token: "dead" }, { file: ".dist.lock.break" });
    faults.rule = either(
      on("readFileSync", lockOf(root), firstCalls(2, "EBUSY")),
      on("rmSync", lockOf(root), firstCalls(2, "EBUSY")),
    );
    const failing = () => {
      throw Object.assign(new Error("injected: the sweep failed"), { code: "EIO" });
    };
    expect(
      caught(() => acquireLock(root, { waitLimitMs: 0, ...fakeTime().options, hooks: { sweeping: failing } })),
    ).toMatchObject({
      message: "injected: the sweep failed",
    });
    expect(readdirSync(root)).toEqual([".dist.lock.break"]);
  });

  it("removes its break through a brief sharing violation after a reclaim", () => {
    const root = scratch();
    plant(root, { pid: UNUSED_PID, token: "dead" });
    faults.rule = on("rmSync", breakOf(root), firstCalls(2, "EBUSY"));
    const lock = acquireLock(root, { waitLimitMs: 5000, ...fakeTime().options });
    expect(readdirSync(root)).toEqual([".dist.lock"]);
    lock.release();
  });

  it("reports a failed reclaim's own error when its break cannot be removed either", () => {
    const logged = stderr();
    const root = scratch();
    plant(root, { pid: UNUSED_PID, token: "dead" });
    faults.rule = either(
      on("rmSync", lockOf(root), () => "EIO"),
      on("rmSync", breakOf(root), () => "EIO"),
    );
    expect(caught(() => acquireLock(root, { waitLimitMs: 5000, ...fakeTime().options }))).toMatchObject({
      code: "EIO",
      path: lockOf(root),
    });
    expect(logged).toHaveBeenCalledWith(expect.stringContaining(breakOf(root)));
  });

  it("counts EPERM and EACCES as possible sharing violations on Windows only, and EBUSY everywhere", () => {
    const codes = ["EBUSY", "EPERM", "EACCES", "ENOENT", "EIO"];
    const judged = (platform) => codes.filter((code) => transient(code, platform));
    expect(judged("win32")).toEqual(["EBUSY", "EPERM", "EACCES"]);
    expect(judged("linux")).toEqual(["EBUSY"]);
    expect(judged("darwin")).toEqual(["EBUSY"]);
  });

  it("measures its deadline on the clock it is given, not on wall time", () => {
    const root = scratch();
    plant(root, { pid: UNUSED_PID, token: "dead" });
    const time = fakeTime();
    // The machine stalls for 50 ms of wall time just before the reclaim; the
    // given clock has not moved, so the 30 ms limit has not passed.
    const stall = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    const lock = acquireLock(root, { waitLimitMs: 30, ...time.options, hooks: { abandoned: stall } });
    expect(holderOf(root).token).toBe(lock.token);
    lock.release();
    expect(time.now()).toBe(0);
  });

  it("keeps the real code and path when a lock cannot be read, retrying EACCES only where it may be contention", () => {
    const root = scratch();
    plant(root, { pid: process.pid, token: "live" });
    // POSIX: permission denied, at once. Windows: retried as a possible
    // sharing violation until the wait limit, then reported as what it is.
    faults.rule = on("readFileSync", lockOf(root), () => "EACCES");
    const denied = caught(() => acquireLock(root, { waitLimitMs: 100, ...fakeTime().options }));
    expect(denied).toMatchObject({ code: "EACCES", path: lockOf(root) });
    expect(denied.message).toContain("EACCES");
    expect(denied.message).not.toContain("another process");
    // A file that stays busy times out with its code and path too.
    faults.rule = on("readFileSync", lockOf(root), () => "EBUSY");
    const busy = caught(() => acquireLock(root, { waitLimitMs: 100, ...fakeTime().options }));
    expect(busy).toMatchObject({ code: "EBUSY", path: lockOf(root) });
    expect(busy.message).toContain(`${lockOf(root)} could not be read: EBUSY`);
    faults.rule = undefined;
    expect(holderOf(root).token).toBe("live");
  });

  it("holds a reclaim's removal of the dead lock to the wait limit, and still removes its break", () => {
    const root = scratch();
    plant(root, { pid: UNUSED_PID, token: "dead" });
    // The dead lock stays busy; the break is busy briefly, after the limit has passed.
    faults.rule = either(
      on("rmSync", lockOf(root), () => "EBUSY"),
      on("rmSync", breakOf(root), firstCalls(2, "EBUSY")),
    );
    const time = fakeTime();
    const error = caught(() => acquireLock(root, { waitLimitMs: 30, ...time.options }));
    faults.rule = undefined;
    expect(error).toMatchObject({ code: "EBUSY", path: lockOf(root) });
    expect(error.message).toContain(
      `${lockOf(root)} was left by process ${UNUSED_PID}, which has exited, but could not be reclaimed: EBUSY on ${lockOf(root)}`,
    );
    // Well inside the second a busy removal is otherwise retried for: the
    // limit, plus the break's brief retries.
    expect(time.now()).toBeLessThan(100);
    // The break went on its own bound; the dead lock stays for a later reclaim.
    expect(readdirSync(root)).toEqual([".dist.lock"]);
  });

  it("holds every further attempt to the wait limit, even after a reclaim", () => {
    const root = scratch();
    plant(root, { pid: UNUSED_PID, token: "dead 0" });
    let reclaims = 0;
    const time = fakeTime();
    // Another dead lock turns up at once after each reclaim, and the limit passes meanwhile.
    const another = () => {
      reclaims += 1;
      if (reclaims > 25) throw new Error("reclaimed past its wait limit");
      time.advance(35);
      plant(root, { pid: UNUSED_PID, token: `dead ${reclaims}` });
    };
    const error = caught(() => acquireLock(root, { waitLimitMs: 30, ...time.options, hooks: { reclaimed: another } }));
    expect(reclaims).toBe(1);
    expect(error.message).toBe(
      `${lockOf(root)} was left by process ${UNUSED_PID}, which has exited, but could not be reclaimed in time (waited 0.03 s; set ${WAIT_ENV} to wait longer); remove it if no build is running`,
    );
    expect(holderOf(root).token).toBe("dead 1");
  });

  it("gives up at its wait limit while a reclaim keeps finding the dead lock busy", () => {
    const root = scratch();
    plant(root, { pid: UNUSED_PID, token: "dead" });
    // Busy whenever this process holds the break: the reclaim's own read.
    faults.rule = (op, p) =>
      op === "readFileSync" && p === lockOf(root) && existsSync(breakOf(root)) ? "EBUSY" : undefined;
    let attempts = 0;
    const counted = () => {
      attempts += 1;
      if (attempts > 5) throw new Error("spun past its wait limit");
    };
    const time = fakeTime();
    const error = caught(() => acquireLock(root, { waitLimitMs: 30, ...time.options, hooks: { reclaiming: counted } }));
    expect(error.message).toBe(
      `${lockOf(root)} was left by process ${UNUSED_PID}, which has exited, but could not be reclaimed: EBUSY on ${lockOf(root)} (waited 0.03 s; set ${WAIT_ENV} to wait longer); remove it if no build is running`,
    );
    expect(attempts).toBe(1);
    // The reclaim's busy read retried up to the deadline, not for its own second.
    expect(time.now()).toBeLessThan(1000);
    expect(holderOf(root).token).toBe("dead");
  });

  /**
   * The deadline checkpoints, each reached through the hook (or fault) just
   * before it, on a fake clock: the deadline is exactly WAIT, and time moves
   * only when the acquisition sleeps or a hook moves it.
   */
  const WAIT = 100;
  /** Move `time` on to `at`, if it is not there yet. */
  const moveTo = (time, at) => time.advance(Math.max(0, at - time.now()));
  /** The lock and break files left, by token: what an acquisition changed. */
  const records = (root) =>
    Object.fromEntries(
      [".dist.lock", ".dist.lock.break"]
        .filter((name) => existsSync(join(root, name)))
        .map((name) => [name, JSON.parse(readFileSync(join(root, name), "utf8")).token]),
    );
  const deadLock = (root) => plant(root, { pid: UNUSED_PID, token: "dead" });
  const deadLockLiveBreak = (root) => {
    deadLock(root);
    plant(root, { pid: process.pid, token: "live break" }, { file: ".dist.lock.break" });
  };
  const liveLock = (root) => plant(root, { pid: process.pid, token: "live" });
  it.each([
    {
      checkpoint: "before reclaiming, once the lock is judged dead",
      setup: deadLock,
      hook: "abandoned",
      left: { ".dist.lock": "dead" },
    },
    {
      checkpoint: "before a break attempt, after the break loop backs off",
      setup: deadLockLiveBreak,
      hook: "paused",
      where: "break",
      // Meanwhile the break's holder lets it go.
      change: (root) => rmSync(join(root, ".dist.lock.break")),
      left: { ".dist.lock": "dead" },
    },
    {
      checkpoint: "before a break attempt, once the break's owner has been read",
      setup: deadLockLiveBreak,
      hook: "checkingBreak",
      change: (root) => rmSync(join(root, ".dist.lock.break")),
      left: { ".dist.lock": "dead" },
    },
    {
      checkpoint: "before removing the dead lock, holding the break",
      setup: deadLock,
      hook: "reclaiming",
      left: { ".dist.lock": "dead" },
    },
    {
      checkpoint: "before retrying a busy removal of the dead lock",
      setup: deadLock,
      // The first removal fails just before the deadline; a retry would
      // succeed, after it.
      fault: (root, time) => {
        let first = true;
        return (op, p) => {
          if (op !== "rmSync" || p !== join(root, ".dist.lock") || !first) return undefined;
          first = false;
          moveTo(time, WAIT - 2);
          return "EBUSY";
        };
      },
      left: { ".dist.lock": "dead" },
    },
    {
      checkpoint: "before linking the break, once its temporary file is written",
      setup: deadLock,
      // The break's temporary write runs past the deadline.
      fault: (root, time, markPast) => (op, p) => {
        if (op === "writeFileSync" && p.startsWith(`${join(root, ".dist.lock.break")}.`)) {
          moveTo(time, WAIT + 5);
          markPast();
        }
        return undefined;
      },
      left: { ".dist.lock": "dead" },
    },
    {
      checkpoint: "before linking a retried lock, once its temporary file is written",
      setup: liveLock,
      // The first attempt is the exception; the second's temporary write runs
      // past the deadline, while the live lock's holder releases it.
      fault: (root, time, markPast) => {
        let writes = 0;
        return (op, p) => {
          if (op !== "writeFileSync" || !p.startsWith(`${join(root, ".dist.lock")}.`)) return undefined;
          writes += 1;
          if (writes === 2) {
            rmSync(join(root, ".dist.lock"));
            moveTo(time, WAIT + 5);
            markPast();
          }
          return undefined;
        };
      },
      left: {},
    },
    {
      checkpoint: "before a lock attempt, after a reclaim",
      setup: deadLock,
      hook: "reclaimed",
      left: {},
    },
    {
      checkpoint: "before a lock attempt, while waiting on a live lock",
      setup: liveLock,
      hook: "wait",
      // Meanwhile its holder releases it.
      change: (root) => rmSync(join(root, ".dist.lock")),
      left: {},
    },
    {
      checkpoint: "before a lock attempt, after the lock loop backs off",
      setup: liveLock,
      hook: "paused",
      where: "lock",
      change: (root) => rmSync(join(root, ".dist.lock")),
      left: {},
    },
  ])("times out with no further change when paused just past the deadline $checkpoint", (row) => {
    const root = scratch();
    row.setup(root);
    let fired = !row.hook;
    // Once past the deadline: what the acquisition still did to the records.
    // Creating a lock or break is a change, and so is removing the lock;
    // removing its own break is cleanup, which may run late.
    let past = false;
    const changes = [];
    const time = fakeTime();
    const hooks = {};
    if (row.hook) {
      hooks[row.hook] = (argument) => {
        if (fired || (row.where && argument !== row.where)) return;
        fired = true;
        row.change?.(root);
        moveTo(time, WAIT + 5);
        past = true;
      };
    }
    const fault = row.fault?.(root, time, () => {
      fired = true;
      past = true;
    });
    faults.rule = (operation, path, args) => {
      if (past && operation === "linkSync") changes.push(`create ${args[1]}`);
      if (past && operation === "rmSync" && path === join(root, ".dist.lock")) changes.push(`remove ${path}`);
      return fault?.(operation, path, args);
    };
    const error = caught(() => acquireLock(root, { waitLimitMs: WAIT, ...time.options, hooks }));
    faults.rule = undefined;
    expect(fired).toBe(true);
    expect(error.message).toMatch(
      /\(waited 0\.1 s; set HOOKNOSTIC_DIST_LOCK_WAIT_SECONDS to wait longer\); remove it if no build is running$/,
    );
    expect(changes).toEqual([]);
    expect(records(root)).toEqual(row.left);
  });

  it("keeps the failure it recorded through a reclaim, when its last look finds nothing newer", () => {
    const root = scratch();
    plant(root, { pid: UNUSED_PID, token: "dead" });
    const time = fakeTime();
    // The first link is busy; the dead lock is then reclaimed, and the limit
    // passes before the next attempt.
    const firstLink = firstCalls(1, "EBUSY");
    let failedAt;
    faults.rule = (op, p, args) => {
      if (op !== "linkSync" || String(args[1]) !== lockOf(root)) return undefined;
      const code = firstLink();
      if (code) failedAt = p;
      return code;
    };
    const late = () => time.advance(100);
    const error = caught(() => acquireLock(root, { waitLimitMs: 30, ...time.options, hooks: { reclaimed: late } }));
    faults.rule = undefined;
    expect(error).toMatchObject({ code: "EBUSY", path: failedAt });
    expect(error.cause).toMatchObject({ code: "EBUSY", path: failedAt });
    expect(error.message).toContain(`cannot create ${lockOf(root)}: EBUSY on ${failedAt}`);

    // When the last look meets a newer failure, that one is reported.
    const again = scratch();
    plant(again, { pid: UNUSED_PID, token: "dead" });
    const later = fakeTime();
    const busyLink = firstCalls(1, "EBUSY");
    let looking = false;
    faults.rule = (op, p, args) => {
      if (op === "linkSync" && String(args[1]) === lockOf(again)) return busyLink();
      if (looking && op === "readFileSync" && p === lockOf(again)) return "EIO";
      return undefined;
    };
    const lateThenLook = () => {
      later.advance(100);
      looking = true;
    };
    const newer = caught(() =>
      acquireLock(again, { waitLimitMs: 30, ...later.options, hooks: { reclaimed: lateThenLook } }),
    );
    faults.rule = undefined;
    expect(newer).toMatchObject({ code: "EIO", path: lockOf(again) });
    expect(newer.message).toContain(`${lockOf(again)} could not be read: EIO on ${lockOf(again)}`);
  });

  it("always makes its first attempt at the lock, even past its deadline", () => {
    const root = scratch();
    const time = fakeTime();
    // The first attempt's temporary write runs well past a 10 ms limit.
    faults.rule = (op, p) => {
      if (op === "writeFileSync" && p.startsWith(`${lockOf(root)}.`)) time.advance(50);
      return undefined;
    };
    const lock = acquireLock(root, { waitLimitMs: 10, ...time.options });
    faults.rule = undefined;
    expect(holderOf(root).token).toBe(lock.token);
    lock.release();
  });

  /**
   * Every filesystem call an acquisition makes on its records, each reached
   * through a scenario. Two kinds of I/O have no rows, on purpose, because
   * neither can fail an acquisition. Removing a temporary file is best
   * effort: a failure is printed, and the stray file left for a later sweep.
   * Reading or creating the machine identity is best effort too: a failure
   * leaves this process with no scope, so it reclaims nothing (tested above).
   */
  const deadLockDeadBreak = (root) => {
    deadLock(root);
    plant(root, { pid: UNUSED_PID, token: "dead break" }, { file: ".dist.lock.break" });
  };
  const deadBreak = (root) => plant(root, { pid: UNUSED_PID, token: "dead break" }, { file: ".dist.lock.break" });
  const temporary = (record) => (operation, path) =>
    operation === "writeFileSync" && path.startsWith(`${record}.`) && path.endsWith(".tmp");
  const linking = (record) => (operation, _path, args) => operation === "linkSync" && String(args[1]) === record;
  const doing = (op, record) => (operation, path) => operation === op && path === record;
  const sites = [
    { site: "write the lock's temporary file", setup: () => {}, at: (r) => temporary(lockOf(r)) },
    { site: "link the lock into place", setup: () => {}, at: (r) => linking(lockOf(r)) },
    { site: "read the lock", setup: liveLock, at: (r) => doing("readFileSync", lockOf(r)) },
    { site: "write the break's temporary file", setup: deadLock, at: (r) => temporary(breakOf(r)) },
    { site: "link the break into place", setup: deadLock, at: (r) => linking(breakOf(r)) },
    { site: "read the break's owner", setup: deadLockLiveBreak, at: (r) => doing("readFileSync", breakOf(r)) },
    {
      site: "read the lock again, beside a break",
      setup: deadLockLiveBreak,
      armedBy: "checkingBreak",
      at: (r) => doing("readFileSync", lockOf(r)),
    },
    {
      site: "read the break again, its owner dead",
      setup: deadLockDeadBreak,
      armedBy: "checkingBreak",
      at: (r) => doing("readFileSync", breakOf(r)),
    },
    {
      site: "read the lock under the break",
      setup: deadLock,
      armedBy: "reclaiming",
      at: (r) => doing("readFileSync", lockOf(r)),
    },
    { site: "remove the dead lock", setup: deadLock, at: (r) => doing("rmSync", lockOf(r)) },
    { site: "remove the break after a reclaim", setup: deadLock, at: (r) => doing("rmSync", breakOf(r)) },
    { site: "read a dead break, to sweep it", setup: deadBreak, at: (r) => doing("readFileSync", breakOf(r)) },
    { site: "remove a dead break, sweeping it", setup: deadBreak, at: (r) => doing("rmSync", breakOf(r)) },
    {
      // After a reclaim the deadline passes, and the timeout takes one last look.
      site: "read the lock for its last look, after a reclaim",
      setup: deadLock,
      armedBy: "reclaimed",
      late: true,
      at: (r) => doing("readFileSync", lockOf(r)),
    },
    {
      // The sweep fails (EIO removing the dead break), so the new lock is
      // given back; the rollback's own failure is reported, the sweep's stands.
      site: "read the lock, giving it back after a failed sweep",
      setup: deadBreak,
      armedBy: "sweeping",
      rollback: true,
      at: (r) => doing("readFileSync", lockOf(r)),
    },
    {
      site: "remove the lock, giving it back after a failed sweep",
      setup: deadBreak,
      armedBy: "sweeping",
      rollback: true,
      at: (r) => doing("rmSync", lockOf(r)),
    },
  ];
  it.each(sites.flatMap((row) => ["EBUSY", "EPERM", "EACCES", "EIO"].map((code) => ({ ...row, code }))))(
    "keeps $code and the path when it fails to $site",
    (row) => {
      const logged = stderr();
      const root = scratch();
      row.setup(root);
      const matches = row.at(root);
      const time = fakeTime();
      let armed = !row.armedBy;
      let faulted;
      faults.rule = (operation, path, args) => {
        if (row.rollback && operation === "rmSync" && path === breakOf(root)) return "EIO";
        if (!armed || !matches(operation, path, args)) return undefined;
        faulted = path;
        return row.code;
      };
      const arm = () => {
        armed = true;
        if (row.late) time.advance(1000);
      };
      const hooks = row.armedBy ? { [row.armedBy]: arm } : {};
      const error = caught(() => acquireLock(root, { waitLimitMs: 30, transientRetryMs: 20, ...time.options, hooks }));
      faults.rule = undefined;
      expect(faulted).toBeDefined();
      if (row.rollback) {
        expect({ code: error.code, path: error.path }).toEqual({ code: "EIO", path: breakOf(root) });
        const reports = logged.mock.calls.flat().map(String);
        expect(reports.some((report) => report.includes(row.code) && report.includes(faulted))).toBe(true);
      } else {
        expect({ code: error.code, path: error.path }).toEqual({ code: row.code, path: faulted });
      }
      // The last look only informs the timeout: its failure is the cause, not the error.
      if (row.late) {
        expect(error.message).toContain("(waited 0.03 s;");
        expect(error.cause).toMatchObject({ code: row.code, path: faulted });
      }
    },
  );

  const strays = (root) => readdirSync(root).filter((name) => name.endsWith(".tmp"));

  it("keeps a lock and a break it created when their temporary files cannot be removed", () => {
    const logged = stderr();
    faults.rule = (operation, path) => (operation === "rmSync" && path.endsWith(".tmp") ? "EBUSY" : undefined);
    // A plain acquisition: the link made the lock this process's.
    const root = scratch();
    const lock = acquireLock(root, { waitLimitMs: 0, ...fakeTime().options });
    expect(lock.held()).toBe(true);
    expect(strays(root)).toHaveLength(1);
    // A reclaim: the break, too, was this process's once linked, and goes as usual.
    const reclaimed = scratch();
    plant(reclaimed, { pid: UNUSED_PID, token: "dead" });
    const second = acquireLock(reclaimed, { waitLimitMs: 5000, ...fakeTime().options });
    expect(second.held()).toBe(true);
    expect(readdirSync(reclaimed).filter((name) => !name.endsWith(".tmp"))).toEqual([".dist.lock"]);
    // One per attempt: the lock found taken, the break, the lock.
    expect(strays(reclaimed)).toHaveLength(3);
    faults.rule = undefined;
    lock.release();
    second.release();
    expect(readdirSync(root)).toEqual(strays(root));
    expect(readdirSync(reclaimed)).toEqual(strays(reclaimed));
    expect(logged).toHaveBeenCalledWith(
      expect.stringMatching(/^could not remove .*\.tmp \(EBUSY\); a later build removes it$/),
    );
  });
});
