import { Buffer } from "node:buffer";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearInterval, setInterval } from "node:timers";
import { pathToFileURL } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { awaitIdle, buildDist, distProblems, publish } from "./dist-output.mjs";
import { checkBuiltPackages } from "./vitest-dist-check.mjs";

const MODULE = new URL("./dist-output.mjs", import.meta.url).href;
const dirs = [];
afterEach(() => {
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
/** A pid no process has: a child that has already exited. */
async function deadPid() {
  const child = spawn(process.execPath, ["-e", ""]);
  await new Promise((resolve) => child.on("close", resolve));
  return child.pid;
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

  it("takes over a lock and removes staging that a dead build left", async () => {
    const root = scratch();
    const dead = await deadPid();
    writeFileSync(join(root, ".dist.lock"), String(dead));
    write(join(root, `.dist-staging-${dead}-abcd`, "index.js"), "abandoned");
    await buildDist(root, (staging) => write(join(staging, "index.js"), "built"));
    expect(readdirSync(root).sort()).toEqual(["dist"]);
  });

  it("waits for a live build's lock rather than building beside it", async () => {
    const root = scratch();
    writeFileSync(join(root, ".dist.lock"), String(process.pid));
    let built = false;
    await expect(
      buildDist(
        root,
        () => {
          built = true;
        },
        { waitLimitMs: 400 },
      ),
    ).rejects.toThrow(`is being built by process ${process.pid}`);
    expect(built).toBe(false);
    expect(() => awaitIdle(root, { waitLimitMs: 300 })).toThrow("still being built");
    rmSync(join(root, ".dist.lock"));
    expect(() => awaitIdle(root, { waitLimitMs: 300 })).not.toThrow();
  });

  it("never shows a reader a missing or partly written file while two builds race", async () => {
    const root = scratch();
    // A large output, written slowly into staging, as esbuild and the license pass write a chunk.
    const size = 4 * 1024 * 1024;
    const expected = `START${"x".repeat(size)}END`;
    write(join(root, "dist", "chunk.js"), expected);
    const builder = `
      import { appendFileSync, writeFileSync } from "node:fs";
      import { join } from "node:path";
      const { buildDist } = await import(${JSON.stringify(MODULE)});
      await buildDist(${JSON.stringify(root)}, (staging) => {
        const file = join(staging, "chunk.js");
        writeFileSync(file, "START");
        for (let i = 0; i < 16; i += 1) appendFileSync(file, "x".repeat(${size} / 16));
        appendFileSync(file, "END");
      });`;
    const run = () =>
      new Promise((resolve) => {
        const child = spawn(process.execPath, ["--input-type=module", "-e", builder], {
          stdio: ["ignore", "ignore", "pipe"],
        });
        let stderr = "";
        child.stderr.on("data", (chunk) => (stderr += chunk));
        child.on("close", (code) => resolve(code === 0 ? 0 : `exit ${code}: ${stderr}`));
      });
    const seen = { reads: 0, bad: 0 };
    const reader = setInterval(() => {
      seen.reads += 1;
      try {
        if (readFileSync(join(root, "dist", "chunk.js"), "utf8") !== expected) seen.bad += 1;
      } catch {
        seen.bad += 1;
      }
      // Every 5 ms: on Windows a rename cannot replace a file a reader holds
      // open, so a reader that never lets go would starve the build.
    }, 5);
    try {
      for (let round = 0; round < 4; round += 1) expect(await Promise.all([run(), run()])).toEqual([0, 0]);
    } finally {
      clearInterval(reader);
    }
    expect(seen.reads).toBeGreaterThan(20);
    expect(seen.bad).toBe(0);
    expect(readdirSync(root).sort()).toEqual(["dist"]);
  }, 60_000);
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

  it("checks every package the suite imports before any test runs", () => {
    const repo = scratch();
    write(join(repo, "packages", "sdk", "dist", "index.js"), "export {};");
    write(join(repo, "packages", "cli", "dist", "chunk-X.js"), Buffer.alloc(16));
    expect(checkBuiltPackages(repo)).toEqual([
      `${join(repo, "packages", "cli", "dist", "chunk-X.js")} holds a NUL byte at offset 0`,
    ]);
    expect(existsSync(join(repo, "packages", "agent-plugin"))).toBe(false);
  });
});

it("is a module the bundle scripts can import by URL", async () => {
  expect(typeof (await import(pathToFileURL(join(import.meta.dirname, "dist-output.mjs")).href)).buildDist).toBe(
    "function",
  );
});
