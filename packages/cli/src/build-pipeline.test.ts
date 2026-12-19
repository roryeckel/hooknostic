import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

import type { AdapterRegistry, CapabilityProfile, HarnessAdapter } from "@hooknostic/core";
import { buildProject } from "@hooknostic/core";
import type { FakeAdapterOptions } from "@hooknostic/testkit";
import { makeFakeAdapter } from "@hooknostic/testkit";

import { runBuild } from "./build.js";
import { runCli } from "./cli.js";

// Synthetic profiles need a syntactically valid source; provenance is
// meaningless for a fake harness, so one shared stub keeps the noise down.
const SRC: CapabilityProfile["source"] = {
  date: "2026-01-01",
  validatedOn: [{ version: "1.0.0", date: "2026-01-01", method: "doc-derived", what: "synthetic" }],
};

const SDK_PATH = resolve(fileURLToPath(new URL(".", import.meta.url)), "../../sdk/src/index.ts");
const EVALUATE = { alias: { "@hooknostic/sdk": SDK_PATH } };

const PROFILE: CapabilityProfile = {
  range: ">=1.0 <2",
  source: SRC,
  matrix: { "session.start.observe": { level: "exact" } },
};

/** A fake that reaches emission: an empty shim is enough to bundle and stage. */
function fake(overrides: Partial<FakeAdapterOptions> = {}): HarnessAdapter {
  return makeFakeAdapter({ id: "fake", profiles: [PROFILE], shimEntry: "export {};", ...overrides });
}

function captureIO() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: { stdout: (t: string) => out.push(t), stderr: (t: string) => err.push(t) },
    out: () => out.join("\n"),
    err: () => err.join("\n"),
  };
}

const temp: string[] = [];
afterAll(async () => {
  await Promise.all(temp.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function project(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "hooknostic-pipeline-"));
  temp.push(dir);
  await writeFile(
    join(dir, "hooknostic.config.ts"),
    `export default {
      entry: "./hooks.ts",
      targets: { fake: { version: ">=1.0 <2", delivery: "package", output: "./dist/fake" } },
    };`,
    "utf8",
  );
  await writeFile(
    join(dir, "hooks.ts"),
    `import { definePlugin, hook } from "@hooknostic/sdk";
     export default definePlugin({ name: "p", hooks: [hook("session.start", { id: "s", async run() {} })] });`,
    "utf8",
  );
  return dir;
}

function build(dir: string, adapter: HarnessAdapter) {
  return buildProject({
    configPath: join(dir, "hooknostic.config.ts"),
    registry: { fake: adapter },
    evaluate: EVALUATE,
  });
}

async function stagingLeftovers(dir: string): Promise<string[]> {
  return (await readdir(dir)).filter((entry) => entry.startsWith(".hooknostic-staging-"));
}

/** A shim that actually imports the entry, as every real adapter's does. */
const importsEntry = (options: { entryImportPath: string }) =>
  `import plugin from ${JSON.stringify(options.entryImportPath)};\nexport default plugin;`;

/**
 * Hook source whose CLI main-module guard is dormant where it was written but
 * unconditionally true once bundled, because both sides then name the
 * generated artifact.
 */
const mainGuardSource = `import { pathToFileURL } from "node:url";
   import { definePlugin, hook } from "@hooknostic/sdk";
   if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
     console.log("cli main");
   }
   export default definePlugin({ name: "p", hooks: [hook("session.start", { id: "s", async run() {} })] });`;

describe("event field shortfalls in the build report (ADR-0027)", () => {
  it("records every declared field below exact, accepted or failing", async () => {
    const dir = await project();
    await writeFile(
      join(dir, "hooks.ts"),
      `import { definePlugin, hook } from "@hooknostic/sdk";
       export default definePlugin({ name: "p", hooks: [
         hook("session.start", { id: "s", fields: ["how", "correlation.turnId"], async run() {} }),
       ] });`,
      "utf8",
    );
    const adapter = fake({
      profiles: [{ ...PROFILE, fields: { "session.start.how": { level: "emulated", rationale: "inferred" } } }],
    });
    const failing = await build(dir, adapter);
    expect(failing.ok).toBe(false);
    expect(failing.report.targets["fake"]?.fields).toEqual([
      { id: "fake:session.start.how", hookId: "s", support: "emulated", accepted: false },
      { id: "fake:session.start.correlation.turnId", hookId: "s", support: "unsupported", accepted: false },
    ]);
    expect(failing.report.diagnostics.filter((d) => d.code === "HN108").map((d) => d.severity)).toEqual([
      "info",
      "error",
    ]);

    await writeFile(
      join(dir, "hooknostic.config.ts"),
      `export default {
        entry: "./hooks.ts",
        compatibility: { accept: ["fake:session.start.correlation.turnId"] },
        targets: { fake: { version: ">=1.0 <2", delivery: "package", output: "./dist/fake" } },
      };`,
      "utf8",
    );
    const accepted = await build(dir, adapter);
    expect(accepted.ok).toBe(true);
    expect(accepted.report.targets["fake"]?.fields?.map((f) => f.accepted)).toEqual([false, true]);
  });
});

describe("build pipeline hardening", () => {
  it("keeps target aliases out of staging paths and preserves their report identities", async () => {
    const dir = await project();
    const aliases = ["../source", "nested", "nested/child", "Same", "same", "hooknostic-build.json"];
    await mkdir(join(dir, "source"));
    await writeFile(join(dir, "source/important.txt"), "original source");
    await writeFile(
      join(dir, "hooknostic.config.ts"),
      `export default ${JSON.stringify({
        entry: "./hooks.ts",
        targets: Object.fromEntries(
          aliases.map((id, index) => [
            id,
            {
              adapter: "fake",
              version: ">=1.0 <2",
              delivery: "package",
              output: `./dist/target-${index}`,
            },
          ]),
        ),
      })};`,
    );
    const adapter = fake({ compile: (_plugin, target) => [{ path: "important.txt", contents: target.id }] });
    const dry = await buildProject({
      configPath: join(dir, "hooknostic.config.ts"),
      registry: { fake: adapter },
      evaluate: EVALUATE,
      dryRun: true,
    });
    expect(dry.ok, JSON.stringify(dry.report.diagnostics)).toBe(true);
    expect(existsSync(join(dir, "dist"))).toBe(false);
    expect(await stagingLeftovers(dir)).toEqual([]);
    const result = await build(dir, adapter);
    expect(await readFile(join(dir, "source/important.txt"), "utf8")).toBe("original source");
    expect(result.ok, JSON.stringify(result.report.diagnostics)).toBe(true);
    expect(Object.keys(result.report.targets)).toEqual(aliases);
    for (const [index, id] of aliases.entries()) {
      expect(await readdir(join(dir, `dist/target-${index}`))).toEqual(["important.txt"]);
      expect(await readFile(join(dir, `dist/target-${index}/important.txt`), "utf8")).toBe(id);
    }
    expect(await stagingLeftovers(dir)).toEqual([]);
  });

  it("leaves sources and previous outputs intact when staging fails after a path-like alias", async () => {
    const dir = await project();
    await mkdir(join(dir, "source"));
    await writeFile(join(dir, "source/important.txt"), "original source");
    await mkdir(join(dir, "dist/first"), { recursive: true });
    await writeFile(join(dir, "dist/first/important.txt"), "previous output");
    await writeFile(
      join(dir, "hooknostic.config.ts"),
      `export default {
      entry: "./hooks.ts", targets: {
        "../source": { adapter: "fake", version: ">=1.0 <2", delivery: "package", output: "./dist/first" },
        later: { adapter: "fake", version: ">=1.0 <2", delivery: "package", output: "./dist/later" }
      }
    };`,
    );
    const result = await build(
      dir,
      fake({
        compile: (_plugin, target) => [
          {
            path: target.id === "later" ? `${"n".repeat(300)}.txt` : "important.txt",
            contents: "new output",
          },
        ],
      }),
    );
    expect(result.ok).toBe(false);
    expect(await readFile(join(dir, "source/important.txt"), "utf8")).toBe("original source");
    expect(await readFile(join(dir, "dist/first/important.txt"), "utf8")).toBe("previous output");
    expect(existsSync(join(dir, "dist/later"))).toBe(false);
    expect(existsSync(join(dir, "hooknostic-build.json"))).toBe(false);
    expect(await stagingLeftovers(dir)).toEqual([]);
  });

  it("rejects artifact paths that escape the output directory without writing anything", async () => {
    const dir = await project();
    const result = await build(
      dir,
      fake({
        compile: () => [
          { path: "../../escape.txt", contents: "outside" },
          { path: "ok.txt", contents: "inside" },
        ],
      }),
    );
    expect(result.ok).toBe(false);
    expect(result.report.targets["fake"]?.status).toBe("failed");
    expect(result.report.diagnostics).toEqual([
      expect.objectContaining({
        code: "HN301",
        target: "fake",
        message: expect.stringContaining('"../../escape.txt"'),
      }),
    ]);
    expect(existsSync(join(dir, "escape.txt"))).toBe(false);
    expect(existsSync(join(dir, "dist"))).toBe(false);
    expect(existsSync(join(dir, "hooknostic-build.json"))).toBe(false);
    expect(await stagingLeftovers(dir)).toEqual([]);
  });

  it("reports validator exceptions as HN301 in the JSON report instead of rejecting", async () => {
    const dir = await project();
    const { io, out } = captureIO();
    const code = await runBuild({
      config: join(dir, "hooknostic.config.ts"),
      json: true,
      registry: {
        fake: fake({
          validateArtifacts: () => {
            throw new Error("validator exploded");
          },
        }),
      },
      io,
      evaluate: EVALUATE,
    });
    expect(code).toBe(2);
    const report = JSON.parse(out());
    expect(report.targets.fake.status).toBe("failed");
    expect(report.diagnostics).toEqual([
      expect.objectContaining({
        code: "HN301",
        target: "fake",
        message: "artifact validation failed: validator exploded",
      }),
    ]);
    expect(existsSync(join(dir, "dist"))).toBe(false);
    expect(await stagingLeftovers(dir)).toEqual([]);
  });

  it("reports staging write failures as HN301 instead of rejecting", async () => {
    const dir = await project();
    const result = await build(
      dir,
      fake({
        // Structural validation rejects everything it can see (path
        // conflicts, contents type, mode), so the write itself must be what
        // fails: a single path segment beyond the filesystem's name limit is
        // ENAMETOOLONG on every platform and is not a structural rule.
        compile: () => [{ path: `${"n".repeat(300)}.json`, contents: "file" }],
      }),
    );
    expect(result.ok).toBe(false);
    expect(result.report.diagnostics).toEqual([
      expect.objectContaining({
        code: "HN301",
        target: "fake",
        message: expect.stringContaining("artifact staging failed:"),
      }),
    ]);
    expect(existsSync(join(dir, "dist"))).toBe(false);
    expect(await stagingLeftovers(dir)).toEqual([]);
  });

  it("rejects under a dry run what staging would reject, without writing", async () => {
    const dir = await project();
    const adapter = fake({
      compile: () => [
        { path: "hooks.json", contents: { hooks: [] } as unknown as string },
        { path: "a", contents: "file" },
        { path: "a/b", contents: "nested" },
      ],
    });
    const result = await buildProject({
      configPath: join(dir, "hooknostic.config.ts"),
      registry: { fake: adapter },
      evaluate: EVALUATE,
      dryRun: true,
    });
    expect(result.ok).toBe(false);
    expect(result.report.targets["fake"]?.status).toBe("failed");
    expect(result.report.diagnostics.map((d) => d.message)).toEqual([
      expect.stringContaining('"hooks.json" with non-string, non-binary contents'),
      expect.stringContaining('"a" that is also a directory'),
    ]);
    expect(existsSync(join(dir, "dist"))).toBe(false);
    expect(await stagingLeftovers(dir)).toEqual([]);
  });

  it("rejects under a dry run an existing output of the wrong kind, as the commit would", async () => {
    const dir = await project();
    // A regular file where the target directory goes, and a directory where
    // the build report goes: the commit refuses both, so check must too.
    await mkdir(join(dir, "dist"), { recursive: true });
    await writeFile(join(dir, "dist/fake"), "not a directory");
    await mkdir(join(dir, "hooknostic-build.json"), { recursive: true });
    const result = await buildProject({
      configPath: join(dir, "hooknostic.config.ts"),
      registry: { fake: fake() },
      evaluate: EVALUATE,
      dryRun: true,
    });
    expect(result.ok).toBe(false);
    expect(result.report.targets["fake"]?.status).toBe("failed");
    expect(result.report.diagnostics.map((d) => [d.code, d.target, d.message])).toEqual([
      [
        "HN302",
        "fake",
        expect.stringContaining(`existing output ${join(dir, "dist/fake")} is not a regular directory`),
      ],
      ["HN302", undefined, expect.stringContaining("hooknostic-build.json is not a regular file")],
    ]);
    expect(await readFile(join(dir, "dist/fake"), "utf8")).toBe("not a directory");
    expect(await stagingLeftovers(dir)).toEqual([]);
  });

  it("marks staged targets skipped when another target fails validation", async () => {
    const dir = await project();
    await writeFile(
      join(dir, "hooknostic.config.ts"),
      `export default {
        entry: "./hooks.ts",
        targets: {
          fake: { version: ">=1.0 <2", delivery: "package", output: "./dist/fake" },
          other: { version: ">=1.0 <2", delivery: "package", output: "./dist/other" },
        },
      };`,
      "utf8",
    );
    const result = await buildProject({
      configPath: join(dir, "hooknostic.config.ts"),
      registry: {
        fake: fake({ compile: () => [{ path: "../escape", contents: "outside" }] }),
        other: fake({ id: "other" }),
      },
      evaluate: EVALUATE,
    });
    expect(result.ok).toBe(false);
    expect(result.report.targets.fake?.status).toBe("failed");
    expect(result.report.targets.other?.status).toBe("skipped");
    expect(existsSync(join(dir, "dist/other/fake-plugin.json"))).toBe(false);
    expect(existsSync(join(dir, "hooknostic-build.json"))).toBe(false);
  });

  it.skipIf(process.platform === "win32")("honors the executable flag on staged and committed artifacts", async () => {
    const dir = await project();
    const result = await build(
      dir,
      fake({
        compile: () => [
          { path: "bin/run.sh", contents: "#!/bin/sh\nexit 0\n", executable: true },
          { path: "data.txt", contents: "plain" },
        ],
      }),
    );
    expect(result.ok, JSON.stringify(result.report.diagnostics)).toBe(true);
    const executable = await stat(join(dir, "dist/fake/bin/run.sh"));
    const plain = await stat(join(dir, "dist/fake/data.txt"));
    expect(executable.mode & 0o111).not.toBe(0);
    expect(plain.mode & 0o111).toBe(0);
  });

  it("commits artifacts and the report when the adapter behaves", async () => {
    const dir = await project();
    const result = await build(dir, fake());
    expect(result.ok, JSON.stringify(result.report.diagnostics)).toBe(true);
    expect(existsSync(join(dir, "dist/fake/fake-plugin.json"))).toBe(true);
    expect(existsSync(join(dir, "hooknostic-build.json"))).toBe(true);
    expect(await stagingLeftovers(dir)).toEqual([]);
    expect(result.report.diagnostics.filter((d) => d.code === "HN502")).toEqual([]);
  });

  it("warns once when the bundled hook source carries a CLI main-module guard", async () => {
    const dir = await project();
    // Two targets, to prove the sharp edge is reported once for the shared
    // import graph rather than once per bundle.
    await writeFile(
      join(dir, "hooknostic.config.ts"),
      `export default {
        entry: "./hooks.ts",
        targets: {
          fake: { version: ">=1.0 <2", delivery: "package", output: "./dist/fake" },
          other: { version: ">=1.0 <2", delivery: "package", output: "./dist/other" },
        },
      };`,
      "utf8",
    );
    await writeFile(join(dir, "hooks.ts"), mainGuardSource, "utf8");
    const result = await buildProject({
      configPath: join(dir, "hooknostic.config.ts"),
      registry: {
        fake: fake({ shimEntry: importsEntry, shimExecution: "command" }),
        other: fake({ id: "other", shimEntry: importsEntry, shimExecution: "command" }),
      },
      evaluate: EVALUATE,
    });
    expect(result.ok, JSON.stringify(result.report.diagnostics)).toBe(true);
    const warnings = result.report.diagnostics.filter((d) => d.code === "HN502");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.severity).toBe("warn");
    expect(warnings[0]?.message).toContain("process.argv[1]");
    // Named so the reader knows which artifacts actually execute the guard.
    expect(warnings[0]?.message).toContain("fake, other");
  });

  it("stays silent when the harness imports the artifact instead of running it", async () => {
    const dir = await project();
    await writeFile(join(dir, "hooks.ts"), mainGuardSource, "utf8");
    // An in-process plugin keeps process.argv[1] pointed at the harness's own
    // entry, so the guard never becomes true and there is nothing to warn about.
    const result = await buildProject({
      configPath: join(dir, "hooknostic.config.ts"),
      registry: { fake: fake({ shimEntry: importsEntry, shimExecution: "module" }) },
      evaluate: EVALUATE,
    });
    expect(result.ok, JSON.stringify(result.report.diagnostics)).toBe(true);
    expect(result.report.diagnostics.filter((d) => d.code === "HN502")).toEqual([]);
  });
});

describe("the shim entry's build-time inputs", () => {
  it("hands the shim entry the hooks of the plugin the build compiles", async () => {
    // An adapter whose entry and whose generated artifacts must agree on a
    // decision about the plugin's hooks settles it from these in both places
    // (ShimEntryOptions.hooks): the build must hand them over, beside the range.
    const dir = await project();
    const seen: unknown[] = [];
    const adapter = fake({
      shimEntry: (options) => {
        seen.push({
          range: options.targetRange,
          hooks: options.hooks?.map((each) => ({ id: each.id, event: each.event })),
        });
        return "export {};";
      },
    });
    const result = await build(dir, adapter);
    expect(result.ok, JSON.stringify(result.report.diagnostics)).toBe(true);
    expect(seen).toEqual([{ range: ">=1.0 <2", hooks: [{ id: "s", event: "session.start" }] }]);
  });
});

describe("an entry-less build that selects no component target (#207)", () => {
  async function packageOnly(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-pipeline-207-"));
    temp.push(dir);
    await writeFile(join(dir, "plugin.json"), JSON.stringify({ name: "p" }), "utf8");
    await writeFile(
      join(dir, "hooknostic.config.ts"),
      `export default {
        components: { root: ".", targets: ["fake"] },
        targets: { fake: { version: ">=1.0 <2", delivery: "package", output: "./dist/fake" } },
      };`,
      "utf8",
    );
    return dir;
  }

  it("reports an empty selection through analysis", async () => {
    const dir = await packageOnly();
    const result = await buildProject({
      configPath: join(dir, "hooknostic.config.ts"),
      registry: { fake: fake() },
      targets: [],
      dryRun: true,
    });
    expect(result.ok).toBe(false);
    expect(result.analysis).toBeDefined();
    expect(result.report.diagnostics).toContainEqual(
      expect.objectContaining({ code: "HN501", severity: "error", message: "the selected target set is empty." }),
    );
  });

  it("builds nothing for a configured target the schema would have required components for", async () => {
    // The SDK schema rejects a hookless config whose target is outside
    // components.targets. A caller-supplied configResult skips that schema;
    // analysis then passes, and only the post-analysis guard stops an empty
    // build from reporting success.
    const dir = await packageOnly();
    const result = await buildProject({
      configPath: join(dir, "hooknostic.config.ts"),
      registry: { fake: fake(), other: fake({ id: "other" }) },
      targets: ["other"],
      dryRun: true,
      configResult: {
        config: {
          components: { root: ".", targets: ["fake"] },
          targets: {
            fake: { version: ">=1.0 <2", delivery: "package", output: "./dist/fake" },
            other: { version: ">=1.0 <2", delivery: "package", output: "./dist/other" },
          },
        },
        diagnostics: [],
      },
    });
    expect(result.ok, JSON.stringify(result.report)).toBe(false);
    expect(Object.values(result.report.targets).filter((target) => target.status === "success")).toEqual([]);
  });
});

describe("a configured target selected twice (#207)", () => {
  it("writes its own diagnostics into the build report once", async () => {
    const dir = await project();
    await writeFile(
      join(dir, "hooks.ts"),
      `import { definePlugin, hook } from "@hooknostic/sdk";
       export default definePlugin({ name: "p", hooks: [hook("session.start", { id: "s", fields: ["how"], async run() {} })] });`,
      "utf8",
    );
    const adapter = fake({
      profiles: [{ ...PROFILE, fields: { "session.start.how": { level: "emulated", rationale: "inferred" } } }],
    });
    const capture = captureIO();
    expect(
      await runBuild({
        config: join(dir, "hooknostic.config.ts"),
        targets: ["fake", "fake"],
        json: true,
        registry: { fake: adapter },
        io: capture.io,
        evaluate: EVALUATE,
      }),
      capture.out(),
    ).toBe(0);
    const written = JSON.parse(await readFile(join(dir, "hooknostic-build.json"), "utf8")) as {
      diagnostics: { code: string; target?: string }[];
    };
    expect(written.diagnostics.filter((d) => d.code === "HN108").map((d) => d.target)).toEqual(["fake"]);
  });
});

describe("CLI last-resort error handling", () => {
  it("reports unexpected adapter exceptions on stderr with exit 2 instead of crashing", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-cli-crash-"));
    temp.push(dir);
    await writeFile(
      join(dir, "hooknostic.config.ts"),
      `export default {
        entry: "./hooks.ts",
        targets: { fake: { version: ">=1.0 <2", delivery: "package", output: "./dist/fake" } },
      };`,
      "utf8",
    );
    // A plain plugin object: no SDK import, so no module resolution is needed.
    await writeFile(
      join(dir, "hooks.ts"),
      `export default { name: "p", hooks: [{ event: "session.start", id: "s", capabilities: {}, async run() {} }] };`,
      "utf8",
    );
    const exploding: HarnessAdapter = {
      ...fake(),
      capabilities() {
        throw new Error("capabilities exploded");
      },
    };
    const { io, err } = captureIO();
    const code = await runCli(["check", "--config", join(dir, "hooknostic.config.ts")], {
      registry: { fake: exploding },
      io,
    });
    expect(code).toBe(2);
    expect(err()).toContain("hooknostic: unexpected error");
    expect(err()).toContain("capabilities exploded");
  });

  describe("renders a thrown value it cannot inspect instead of rejecting (#199)", () => {
    const revoked = () => {
      const revocable = Proxy.revocable({}, {});
      revocable.revoke();
      return revocable.proxy;
    };
    const stackThrows = () => {
      const error = new Error("stack getter");
      Object.defineProperty(error, "stack", {
        get() {
          throw new Error("unreadable stack");
        },
      });
      return error;
    };
    /** A registry whose adapter throws `make()` when read, as an in-process caller's may. */
    const throwingRegistry = (make: () => unknown): AdapterRegistry =>
      Object.defineProperty({}, "fake", {
        enumerable: true,
        get() {
          throw make();
        },
      }) as AdapterRegistry;

    it.each([
      ["a null-prototype object", () => Object.create(null), "uninspectable thrown value"],
      ["a revoked Proxy", revoked, "uninspectable thrown value"],
      ["an Error whose stack getter throws", stackThrows, "stack getter"],
    ])("%s", async (_, make, rendered) => {
      const { io, out, err } = captureIO();
      expect(await runCli(["inspect", "fake"], { registry: throwingRegistry(make), io })).toBe(2);
      expect(out()).toBe("");
      expect(err()).toBe(`hooknostic: unexpected error: ${rendered}`);
    });

    it("with --json", async () => {
      const { io, out, err } = captureIO();
      expect(await runCli(["inspect", "fake", "--json"], { registry: throwingRegistry(revoked), io })).toBe(2);
      expect(err()).toBe("");
      expect(JSON.parse(out())).toEqual({
        schemaVersion: 1,
        command: "inspect",
        ok: false,
        errors: ["uninspectable thrown value"],
      });
    });
  });
});
