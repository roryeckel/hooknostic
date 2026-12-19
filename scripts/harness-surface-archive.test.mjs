// Tests for how the surface lane fetches and unpacks published artifacts:
// the bounded tar and gzip readers, the SEA asset and embedded-schema
// scanners, kept-file writing, registry coordinates, and fetch retries.
// Archives are built in memory; nothing here touches the network.
import { Buffer } from "node:buffer";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

import { afterAll, describe, expect, it } from "vitest";

import {
  checkPacked,
  checkRegistryLock,
  freshRunDir,
  keepFiles,
  platformPackage,
  safeRelative,
  withRetries,
} from "./harness-surface.mjs";
import {
  ArchiveError,
  collect,
  findSeaAsset,
  isGzip,
  LIMITS,
  parseTar,
  readTarGzip,
  scanEmbeddedSchemas,
  SchemaScanner,
  TarParser,
} from "./harness-surface-lib.mjs";

const SAMPLES = fileURLToPath(new URL("../.capture/harness-surface/samples/", import.meta.url));
const schema = (title) => JSON.parse(readFileSync(join(SAMPLES, "codex", `${title}.schema.json`), "utf8"));

const scratch = mkdtempSync(join(tmpdir(), "hkn-surface-archive-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function tarHeader(name, size, type, prefix = "") {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, "utf8");
  header.write("0000644\0", 100);
  header.write(`${size.toString(8).padStart(11, "0")}\0`, 124);
  header.write(type, 156);
  header.write("ustar\0", 257);
  header.write("00", 263);
  if (prefix !== "") header.write(prefix, 345, 155);
  return sign(header);
}

/** Write the header checksum: the byte sum with the checksum field read as spaces. */
function sign(header) {
  header.fill(0x20, 148, 156);
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "latin1");
  return header;
}

function tar(entries, { end = true } = {}) {
  const parts = [];
  for (const { name, data, type = "0", prefix } of entries) {
    const bytes = Buffer.from(data);
    parts.push(tarHeader(name, bytes.length, type, prefix), bytes, Buffer.alloc((512 - (bytes.length % 512)) % 512));
  }
  if (end) parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}

const u64 = (value) => {
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64LE(BigInt(value));
  return buffer;
};

/** A SEA asset-map entry: (u64 key length, key, u64 value length, value). */
const seaEntry = (key, value) =>
  Buffer.concat([u64(Buffer.byteLength(key)), Buffer.from(key), u64(value.length), value]);

const errorOf = (action) => {
  try {
    action();
  } catch (error) {
    return error;
  }
  return undefined;
};

describe("tar headers and entries", () => {
  it("reads ustar prefixes, GNU long names and pax paths", () => {
    const long = `package/${"x".repeat(120)}.d.ts`;
    const archive = tar([
      { name: "file.d.ts", prefix: "package/nested", data: "a" },
      { name: "././@LongLink", type: "L", data: `${long}\0` },
      { name: "truncated", data: "b" },
      { name: "PaxHeader", type: "x", data: "30 path=package/pax/name.d.ts\n" },
      { name: "short", data: "c" },
      { name: "package/dir/", type: "5", data: "" },
    ]);
    expect(parseTar(archive).map((entry) => [entry.name, entry.type, entry.data.toString()])).toEqual([
      ["package/nested/file.d.ts", "0", "a"],
      [long, "0", "b"],
      ["package/pax/name.d.ts", "0", "c"],
      ["package/dir/", "5", ""],
    ]);
  });

  it("reads the same entries whatever the chunking, headers split included", () => {
    const archive = tar([
      { name: "package/a.d.ts", data: "x".repeat(700) },
      { name: "package/b.d.ts", data: "yz" },
    ]);
    for (const size of [1, 7, 511, 513]) {
      const seen = [];
      const parser = new TarParser({
        onEntry: (header) => {
          const chunks = [];
          seen.push({ name: header.name, chunks });
          return { write: (chunk) => chunks.push(Buffer.from(chunk)), end: () => {} };
        },
      });
      for (let at = 0; at < archive.length; at += size) parser.push(archive.subarray(at, at + size));
      parser.end();
      expect(seen.map((entry) => [entry.name, Buffer.concat(entry.chunks).toString()])).toEqual([
        ["package/a.d.ts", "x".repeat(700)],
        ["package/b.d.ts", "yz"],
      ]);
    }
  });

  it("rejects a header whose checksum does not match", () => {
    const archive = tar([{ name: "package/a.d.ts", data: "a" }]);
    archive[0] = "b".charCodeAt(0);
    expect(errorOf(() => parseTar(archive))?.message).toMatch(/checksum/);
  });

  it("rejects a non-ustar header and a malformed size", () => {
    const notUstar = tar([{ name: "package/a.d.ts", data: "a" }]);
    notUstar.write("xxxxx\0", 257);
    sign(notUstar.subarray(0, 512));
    expect(errorOf(() => parseTar(notUstar))?.message).toMatch(/ustar/);
    const badSize = tar([{ name: "package/a.d.ts", data: "a" }]);
    badSize.write("zzzzzzzzzzz\0", 124, "latin1");
    sign(badSize.subarray(0, 512));
    expect(errorOf(() => parseTar(badSize))?.message).toMatch(/malformed size/);
  });

  it("rejects an archive that ends inside an entry or a header", () => {
    const whole = tar([{ name: "package/a.d.ts", data: "x".repeat(600) }], { end: false });
    expect(errorOf(() => parseTar(whole.subarray(0, 512 + 100)))?.message).toMatch(/truncated/);
    expect(errorOf(() => parseTar(whole.subarray(0, 300)))?.message).toMatch(/truncated/);
    // Ending at an entry boundary without the end blocks is complete.
    expect(parseTar(whole)).toHaveLength(1);
  });

  it("rejects an entry or a metadata record over its limit before reading it", () => {
    const archive = tar([{ name: "package/a.d.ts", data: "x".repeat(2048) }]);
    expect(errorOf(() => parseTar(archive, { ...LIMITS, entryBytes: 1024 }))?.message).toMatch(/entry limit/);
    const pax = tar([{ name: "PaxHeader", type: "x", data: `${"9".repeat(1)} path=x\n`.padEnd(2048, "#") }]);
    expect(errorOf(() => parseTar(pax, { ...LIMITS, metaBytes: 1024 }))?.message).toMatch(/metadata limit/);
  });

  it("rejects a malformed pax record", () => {
    const archive = tar([
      { name: "PaxHeader", type: "x", data: "999 path=x\n" },
      { name: "package/a", data: "a" },
    ]);
    expect(errorOf(() => parseTar(archive))?.message).toMatch(/pax/);
  });
});

describe("gzip streams", () => {
  /** An 8 MiB entry of zeros: a few KiB compressed, megabytes of gunzip output. */
  const ZEROS = { name: "package/zeros", data: Buffer.alloc(8 * 1024 * 1024) };

  it("streams a .tgz file and a gzip held in memory", async () => {
    const archive = gzipSync(tar([{ name: "package/a.d.ts", data: "declare const a: 1;" }]));
    const file = join(scratch, "a.tgz");
    writeFileSync(file, archive);
    for (const source of [file, archive]) {
      const names = [];
      await readTarGzip(source, ({ name }) => {
        names.push(name);
        return undefined;
      });
      expect(names).toEqual(["package/a.d.ts"]);
    }
  });

  it("refuses a tarball file or an in-memory gzip over the compressed limit without reading it", async () => {
    const archive = gzipSync(tar([{ name: "package/a", data: "a" }]));
    const file = join(scratch, "over-limit.tgz");
    writeFileSync(file, archive);
    for (const source of [file, archive]) {
      let entries = 0;
      await expect(
        readTarGzip(source, () => void (entries += 1), { ...LIMITS, tarballBytes: archive.length - 1 }),
      ).rejects.toThrow(/compressed-size limit/);
      expect(entries).toBe(0);
    }
  });

  it("stops a gzip that expands past the expanded limit", async () => {
    // 8 MiB of zeros compresses to a few KiB: the shape of a decompression bomb.
    const bomb = gzipSync(tar([ZEROS]));
    expect(bomb.length).toBeLessThan(64 * 1024);
    const file = join(scratch, "bomb.tgz");
    writeFileSync(file, bomb);
    for (const source of [bomb, file]) {
      await expect(readTarGzip(source, () => undefined, { ...LIMITS, expandedBytes: 1024 * 1024 })).rejects.toThrow(
        /expanded-size limit/,
      );
    }
  });

  it.each([
    [
      "an entry over the entry limit",
      () => tar([{ name: "package/big", data: Buffer.alloc(4096) }, ZEROS]),
      { entryBytes: 2048 },
      /exceeds the entry limit/,
    ],
    [
      "a pax header over the metadata limit",
      () => tar([{ name: "PaxHeader", type: "x", data: Buffer.alloc(2048, 0x20) }, ZEROS]),
      { metaBytes: 1024 },
      /exceeds the metadata limit/,
    ],
    [
      "a header whose checksum does not match",
      () => {
        const archive = tar([{ name: "package/a", data: "a" }, ZEROS]);
        archive.write("777777\0 ", 148, "latin1");
        return archive;
      },
      {},
      /checksum mismatch/,
    ],
    [
      "an entry over its sink's kept-data limit",
      () => tar([{ name: "package/kept", data: Buffer.alloc(4096, 0x61) }, ZEROS]),
      {},
      /limit for kept data/,
      () => collect(16),
    ],
    [
      "an onEntry callback that throws",
      () => tar([{ name: "package/a", data: "a" }, ZEROS]),
      {},
      /onEntry refused package\/a/,
      ({ name }) => {
        throw new Error(`onEntry refused ${name}`);
      },
    ],
  ])(
    "surfaces its own error for %s while the gzip still has output pending",
    async (_what, build, limits, message, onEntry = () => undefined) => {
      // The bad data comes first and megabytes of output follow it, so the
      // error is thrown while gunzip is still producing: the condition under
      // which Node 22's pipeline rejected with an AbortError instead.
      const archive = gzipSync(build());
      const file = join(scratch, `pending-${_what.replace(/\W+/g, "-")}.tgz`);
      writeFileSync(file, archive);
      for (const source of [archive, file]) {
        await expect(readTarGzip(source, onEntry, { ...LIMITS, ...limits })).rejects.toThrow(message);
      }
    },
  );

  it("rejects a truncated gzip stream", async () => {
    const archive = gzipSync(tar([{ name: "package/a", data: "x".repeat(5000) }]));
    await expect(readTarGzip(archive.subarray(0, archive.length - 20), () => undefined)).rejects.toThrow();
  });
});

describe("SEA assets", () => {
  const gzip = gzipSync(Buffer.from("payload"));

  it("finds the asset by its length-prefixed key, not the loader's string literal", () => {
    const blob = Buffer.concat([Buffer.from('getRawAsset("copilot.tgz")'), seaEntry("copilot.tgz", gzip)]);
    expect(findSeaAsset(blob, "copilot.tgz", { accept: isGzip })).toEqual(gzip);
    const literal = Buffer.concat([
      Buffer.from('getRawAsset("'),
      Buffer.from("copilot.tgz"),
      u64(3),
      Buffer.from("abc"),
    ]);
    expect(findSeaAsset(literal, "copilot.tgz")).toBeUndefined();
  });

  it("skips a plausible candidate that fails the check and finds the valid one after it", () => {
    const blob = Buffer.concat([seaEntry("copilot.tgz", Buffer.from("not gzip")), seaEntry("copilot.tgz", gzip)]);
    expect(findSeaAsset(blob, "copilot.tgz", { accept: isGzip })).toEqual(gzip);
  });

  it("requires a unique valid asset", () => {
    const blob = Buffer.concat([seaEntry("copilot.tgz", gzip), seaEntry("copilot.tgz", gzip)]);
    expect(() => findSeaAsset(blob, "copilot.tgz", { accept: isGzip })).toThrow(/expected one/);
  });

  it("ignores a candidate over the asset limit", () => {
    expect(findSeaAsset(seaEntry("copilot.tgz", gzip), "copilot.tgz", { accept: isGzip, maxBytes: 4 })).toBeUndefined();
  });
});

describe("embedded schemas", () => {
  const input = JSON.stringify(schema("pre-tool-use.command.input"), null, 2);

  it("finds schemas by title among other bytes and other schemas", () => {
    const other = JSON.stringify({ $schema: "http://json-schema.org/draft-07/schema#", title: "Config" });
    const nested = '{"type":"object","$schema":"x","title":"stop.command.input"}';
    const buffer = Buffer.concat([
      Buffer.from([0, 1, 2, 0x7b, 0x22]),
      Buffer.from(other),
      Buffer.from("\0\0junk{"),
      Buffer.from(input),
      Buffer.from(nested),
      Buffer.from(input),
    ]);
    const found = scanEmbeddedSchemas(buffer);
    expect([...found.keys()]).toEqual(["pre-tool-use.command.input"]);
    expect(found.get("pre-tool-use.command.input")).toEqual(schema("pre-tool-use.command.input"));
    const conflicting = JSON.stringify({ ...schema("pre-tool-use.command.input"), required: [] });
    expect(() => scanEmbeddedSchemas(Buffer.concat([Buffer.from(input), Buffer.from(conflicting)]))).toThrow(
      /two different/,
    );
  });

  it("finds a schema split across stream chunks at any boundary", () => {
    const output = JSON.stringify(schema("pre-tool-use.command.output"));
    const buffer = Buffer.concat([
      Buffer.alloc(300, 7),
      Buffer.from(input),
      Buffer.alloc(5000, 9),
      Buffer.from(output),
    ]);
    for (const size of [1, 3, 64, 4096]) {
      const scanner = new SchemaScanner();
      for (let at = 0; at < buffer.length; at += size) scanner.write(buffer.subarray(at, at + size));
      scanner.end();
      expect([...scanner.found.keys()].sort(), `chunk ${size}`).toEqual([
        "pre-tool-use.command.input",
        "pre-tool-use.command.output",
      ]);
    }
  });

  it("holds no more than a pending object and a lookback while streaming", () => {
    const scanner = new SchemaScanner();
    for (let i = 0; i < 64; i += 1) scanner.write(Buffer.alloc(64 * 1024, 1));
    expect(scanner.buffer.length).toBeLessThan(1024);
  });
});

describe("kept files", () => {
  it("accepts only relative paths that stay under the root", () => {
    expect(safeRelative("copilot-sdk/types.d.ts")).toBe("copilot-sdk/types.d.ts");
    expect(safeRelative("./a//b.d.ts")).toBe("a/b.d.ts");
    for (const bad of ["../x", "a/../../x", "/etc/x", "C:/x", "a\\..\\x", ""])
      expect(safeRelative(bad), bad).toBeUndefined();
  });

  it("writes each kept file once, under the root, and refuses a duplicate", async () => {
    const root = join(scratch, "kept");
    const archive = gzipSync(
      tar([
        { name: "package/sdk.d.ts", data: "one" },
        { name: "package/../escape.d.ts", data: "no" },
        { name: "package/skip.js", data: "no" },
      ]),
    );
    const files = keepFiles(root, (file) => file.endsWith(".d.ts"));
    await readTarGzip(archive, files.onEntry);
    expect(files.kept).toEqual(["sdk.d.ts"]);
    expect(readdirSync(root)).toEqual(["sdk.d.ts"]);
    expect(existsSync(join(scratch, "escape.d.ts"))).toBe(false);
    const twice = gzipSync(
      tar([
        { name: "package/a.d.ts", data: "1" },
        { name: "package/a.d.ts", data: "2" },
      ]),
    );
    await expect(readTarGzip(twice, keepFiles(join(scratch, "twice"), () => true).onEntry)).rejects.toThrow(/EEXIST/);
  });

  it("unpacks a reused --work into a fresh child, never through a link already there", async () => {
    const work = join(scratch, "work");
    const outside = join(scratch, "outside");
    mkdirSync(work, { recursive: true });
    mkdirSync(outside, { recursive: true });
    // A link left in --work by an earlier run, or by anyone, named like a run's directory.
    symlinkSync(outside, join(work, "claude-agent-sdk"), process.platform === "win32" ? "junction" : "dir");
    const run = freshRunDir(work);
    expect(readdirSync(run)).toEqual([]);
    const files = keepFiles(join(run, "claude-agent-sdk"), () => true);
    await readTarGzip(gzipSync(tar([{ name: "package/sdk.d.ts", data: "x" }])), files.onEntry);
    expect(readdirSync(outside)).toEqual([]);
    expect(readFileSync(join(run, "claude-agent-sdk", "sdk.d.ts"), "utf8")).toBe("x");
  });
});

describe("registry coordinates", () => {
  it("accepts only the exact platform-package coordinate each launcher uses", () => {
    expect(
      platformPackage("codex", "0.174.0", { "@openai/codex-linux-x64": "npm:@openai/codex@0.174.0-linux-x64" }),
    ).toEqual({
      name: "@openai/codex",
      version: "0.174.0-linux-x64",
    });
    expect(platformPackage("copilot", "1.0.122", { "@github/copilot-linux-x64": "1.0.122" })).toEqual({
      name: "@github/copilot-linux-x64",
      version: "1.0.122",
    });
    for (const spec of [
      "^1.0.122",
      "latest",
      "1.0.121",
      "git+https://github.com/x/y.git",
      "file:../x",
      "https://x/y.tgz",
    ]) {
      expect(() => platformPackage("copilot", "1.0.122", { "@github/copilot-linux-x64": spec }), spec).toThrow(
        /expected/,
      );
    }
    expect(() => platformPackage("codex", "0.174.0", {})).toThrow(/expected/);
  });

  it("requires npm pack to report the package and version asked for", () => {
    expect(() => checkPacked({ name: "a", version: "1.0.0", filename: "a-1.0.0.tgz" }, "a", "1.0.0")).not.toThrow();
    expect(() => checkPacked({ name: "a", version: "1.0.1", filename: "a-1.0.1.tgz" }, "a", "1.0.0")).toThrow();
    expect(() => checkPacked({ name: "a", version: "1.0.0", filename: "../a-1.0.0.tgz" }, "a", "1.0.0")).toThrow();
  });

  it("accepts a lockfile only when every package is an integrity-checked registry tarball", () => {
    const registry = "https://registry.npmjs.org/";
    const ok = (path, version) => ({
      version,
      resolved: `https://registry.npmjs.org/${path.replace(/^node_modules\//, "")}/-/x-${version}.tgz`,
      integrity: "sha512-abc",
    });
    const lock = {
      packages: {
        "": { dependencies: { "@opencode/plugin": "2.4.5" } },
        "node_modules/@opencode/plugin": ok("node_modules/@opencode/plugin", "2.4.5"),
        "node_modules/effect": ok("node_modules/effect", "4.1.0"),
        "node_modules/effect/node_modules/bundled": { version: "1.0.0", inBundle: true },
      },
    };
    const options = { registry, name: "@opencode/plugin", version: "2.4.5" };
    expect(checkRegistryLock(lock, options)).toEqual({
      "node_modules/@opencode/plugin": "2.4.5",
      "node_modules/effect": "4.1.0",
    });
    const variants = {
      git: { ...lock.packages["node_modules/effect"], resolved: "git+ssh://git@github.com/x/effect.git#abc" },
      file: { ...lock.packages["node_modules/effect"], resolved: "file:../effect" },
      link: { link: true, resolved: "../effect" },
      otherHost: {
        ...lock.packages["node_modules/effect"],
        resolved: "https://evil.example/effect/-/effect-4.1.0.tgz",
      },
      noIntegrity: { ...lock.packages["node_modules/effect"], integrity: undefined },
      range: { ...lock.packages["node_modules/effect"], version: "^4.1.0" },
    };
    for (const [what, entry] of Object.entries(variants)) {
      const bad = { packages: { ...lock.packages, "node_modules/effect": entry } };
      expect(() => checkRegistryLock(bad, options), what).toThrow();
    }
    expect(() => checkRegistryLock(lock, { ...options, version: "2.4.6" })).toThrow(/expected 2\.4\.6/);
    expect(() => checkRegistryLock(lock, { ...options, registry: "http://registry.npmjs.org/" })).toThrow(/https/);
  });
});

describe("fetch retries", () => {
  it("retries a failing fetch with the given delays and stops at the attempt limit", () => {
    const slept = [];
    let calls = 0;
    const flaky = () => {
      calls += 1;
      if (calls < 3) throw new Error(`transient ${calls}`);
      return "ok";
    };
    const options = { sleep: (ms) => slept.push(ms), log: () => {} };
    expect(withRetries(flaky, options)).toBe("ok");
    expect(slept).toEqual([5_000, 20_000]);
    calls = -10;
    expect(() => withRetries(flaky, options)).toThrow(/transient/);
    expect(calls).toBe(-7);
  });
});

it("keeps ArchiveError distinguishable", () => {
  expect(errorOf(() => parseTar(Buffer.alloc(600, 1)))).toBeInstanceOf(ArchiveError);
});
