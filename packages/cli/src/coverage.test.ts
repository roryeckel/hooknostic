/**
 * Every shipped adapter must pass the same contract.
 *
 * The obligations live in `@hooknostic/testkit` so an adapter published from
 * another repository is held to them too. Registration iterates the default
 * registry itself: there is no per-adapter row to forget, which closes the one
 * gap the previous SUBJECTS array admitted it could not catch. Fixture paths
 * and audit ranges derive from each adapter's own `harness` metadata. The one
 * per-harness row, the handler-error driver, is itself checked against the
 * registry, so a missing one fails rather than skips.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { CODEX_TOOL_CWD_RANGE } from "@hooknostic/adapter-codex";
import { COPILOT_NATIVE_EVENT } from "@hooknostic/adapter-copilot";
import { SHELL_DIALECTS } from "@hooknostic/sdk";
import {
  adapterFixturesDir,
  describeAdapterContract,
  describeHandlerErrorReporting,
  describeScenarioCoverage,
  type HandlerErrorDriver,
  scenarioById,
} from "@hooknostic/testkit";

import { modelCanonicalsFor } from "../test/model-canonicals.js";
import { defaultAdapterRegistry } from "./registry.js";

const adapters = Object.values(defaultAdapterRegistry()).flatMap((adapter) =>
  adapter.harnessFamilies
    ? adapter.harnessFamilies.map(
        (harness) =>
          adapter.resolveTarget!({
            id: adapter.id,
            version: harness.recommendedRange,
            delivery: "project",
            output: ".",
          }).adapter!,
      )
    : [adapter],
);

const REPO_ROOT = resolve(import.meta.dirname, "../../..");

type Callback = (...args: unknown[]) => Promise<unknown>;
const callbackFor = (callbacks: Map<string, Callback>, name: string): Callback => {
  const callback = callbacks.get(name);
  if (callback === undefined) throw new Error(`the shim registered no ${name} callback`);
  return callback;
};

/**
 * How each harness runs its artifact, for the handler-error obligation (#175).
 * The command shims need only a captured input; an in-process shim also needs
 * the host's calling convention, which no adapter field describes. Keyed by
 * display name, which separates harness families of one adapter id; a harness
 * registered without a row fails below.
 */
const HANDLER_ERROR_DRIVERS: Record<string, HandlerErrorDriver> = {
  "Claude Code": { execution: "command", event: "tool.before", input: "pre-tool-bash.input.json" },
  "Codex CLI": { execution: "command", event: "tool.before", input: "pre-tool-bash.input.json" },
  // The camelCase payload names no event; Copilot passes the registered name as
  // argv, which generate.ts takes from this same table.
  "GitHub Copilot CLI": {
    execution: "command",
    event: "tool.before",
    input: "tool-before.input.json",
    args: [COPILOT_NATIVE_EVENT["tool.before"]!],
  },
  // The Plugin function, called with PluginInput; each hook with (input, output).
  OpenCode: {
    execution: "module",
    event: "tool.before",
    input: "tool-before.input.json",
    async deliver(exported, native) {
      const { hook, directory, input, output } = native as Record<string, unknown> & { hook: string };
      const hooks = await (exported as (input: unknown) => Promise<Record<string, Callback | undefined>>)({
        directory,
      });
      try {
        await callbackFor(new Map(Object.entries(hooks) as [string, Callback][]), hook)(input, output);
      } finally {
        await hooks["dispose"]?.();
      }
    },
  },
  // `setup(ctx)`, whose domains register callbacks by name; each called with the event.
  "OpenCode v2": {
    execution: "module",
    event: "tool.before",
    input: "tool-before.input.json",
    async deliver(exported, native) {
      const { hook, directory, event } = native as { hook: string; directory: string; event: unknown };
      // Keyed by domain and name, so two domains registering one name cannot
      // overwrite each other.
      const callbacks = new Map<string, Callback>();
      const domain = (domainName: string) => ({
        async hook(name: string, callback: Callback) {
          const key = `${domainName}:${name}`;
          if (callbacks.has(key)) throw new Error(`the shim registered ${key} twice`);
          callbacks.set(key, callback);
          return { dispose: async () => {} };
        },
      });
      const cleanup = await (exported as { setup(ctx: unknown): Promise<() => Promise<void>> }).setup({
        location: { directory },
        session: domain("session"),
        tool: domain("tool"),
        permission: domain("permission"),
        event: { async *subscribe() {} },
      });
      try {
        // The capture names the callback but not its domain, so exactly one
        // domain may have registered it.
        const keys = [...callbacks.keys()].filter((key) => key.endsWith(`:${hook}`));
        if (keys.length !== 1) throw new Error(`expected one domain to register ${hook}, got [${keys.join(", ")}]`);
        await callbackFor(callbacks, keys[0]!)(event);
      } finally {
        await cleanup();
      }
    },
  },
  // The extension factory, called with the ExtensionAPI; each handler with (event, ctx).
  pi: {
    execution: "module",
    event: "tool.before",
    input: "tool-call-bash.input.json",
    async deliver(exported, native) {
      const { event, ctx } = native as { event: { type: string }; ctx: unknown };
      const handlers = new Map<string, Callback>();
      (exported as (pi: unknown) => void)({ on: (name: string, handler: Callback) => handlers.set(name, handler) });
      await callbackFor(handlers, event.type)(event, ctx);
    },
  },
};

/**
 * Canonicals an adapter keeps for a range that rates tool.cwd (ADR-0045),
 * outside its reference fixture directory. OpenCode 2.x passes its own in its
 * family's suite (v2/adapter.test.ts).
 */
const TOOL_CWD_CANONICALS: Record<string, { dir: string; range: string; harnessVersion: string }[]> = {
  codex: [
    {
      dir: resolve(import.meta.dirname, "../../../fixtures/codex/0.175"),
      range: CODEX_TOOL_CWD_RANGE,
      harnessVersion: "0.175.0",
    },
    {
      dir: resolve(import.meta.dirname, "../../../fixtures/codex/0.177"),
      range: CODEX_TOOL_CWD_RANGE,
      harnessVersion: "0.177.4",
    },
  ],
};

for (const adapter of adapters) {
  describeAdapterContract(adapter, {
    fixturesDir: adapterFixturesDir(adapter),
    ...(Object.hasOwn(TOOL_CWD_CANONICALS, adapter.id) ? { toolCwdCanonicals: TOOL_CWD_CANONICALS[adapter.id] } : {}),
    // Per family, by display name (ADR-0049).
    modelCanonicals: modelCanonicalsFor(adapter.harness.displayName),
  });
  describeScenarioCoverage(adapter);
  const driver = HANDLER_ERROR_DRIVERS[adapter.harness.displayName];
  if (driver !== undefined)
    describeHandlerErrorReporting(adapter, driver, { fixturesDir: adapterFixturesDir(adapter) });
}

describe("handler error reporting coverage", () => {
  // A new harness cannot skip the obligation by having no driver, and a
  // renamed one cannot leave its old row passing for nothing.
  it("drives every registered harness, and only those", () => {
    expect(Object.keys(HANDLER_ERROR_DRIVERS).sort()).toEqual(
      adapters.map((adapter) => adapter.harness.displayName).sort(),
    );
  });
});

describe("scheduled scenario limitations", () => {
  it("declares non-silent limits for the unsupported Codex playback drivers", () => {
    // Codex approval is an inverted watch on the loopback lane, not a skip
    // (.capture/codex-hook-ask): a declared limitation there would silence it.
    expect(scenarioById("tool-before-approval")?.inconclusiveByHarness?.["codex"]).toBeUndefined();
    expect(scenarioById("tool-before-approval")?.driverByHarness?.["codex"]).toBe("loopback");
    expect(scenarioById("permission-request")?.inconclusiveByHarness?.["codex"]).toMatch(
      /interactive permission driver/,
    );
    expect(scenarioById("agent-subagent")?.inconclusiveByHarness?.["codex"]).toMatch(/hook-trust bypass/);
    expect(scenarioById("context-compact")?.inconclusiveByHarness?.["claude"]).toMatch(/cannot deterministically fill/);
  });
});

describe("shell dialect evidence (ADR-0029)", () => {
  it("has a fixture carrying every dialect the vocabulary names", () => {
    // A family joins SHELL_DIALECTS with a captured case behind it, never ahead of one.
    const carried = new Set<string>();
    for (const adapter of adapters) {
      const dir = adapterFixturesDir(adapter);
      for (const name of readdirSync(dir).filter((file) => file.endsWith(".canonical.json"))) {
        const dialect = (
          JSON.parse(readFileSync(resolve(dir, name), "utf8")) as { tool?: { shell?: { dialect?: string } } }
        ).tool?.shell?.dialect;
        if (dialect !== undefined) carried.add(dialect);
      }
    }
    expect([...carried].sort()).toEqual([...SHELL_DIALECTS].sort());
  });
});

/** What git says of a pathspec that matches nothing it tracks. */
const UNMATCHED = /^error: pathspec '(.*)' did not match any file\(s\) known to git$/;

/**
 * Of `paths` (relative to the repository root), those `git ls-files
 * --error-unmatch` matches nothing for, by git's own path matching: a tracked
 * file, or a folder holding one, matches. Each distinct path is asked once, in
 * as few git processes as Windows' command-line limit allows (one, today): one
 * per path, well over a hundred, outran the test's timeout on a loaded Windows
 * runner. Throws if git fails for any other reason. `git` is the command and
 * the arguments before git's own, for a test.
 */
function untrackedPaths(paths: readonly string[], git: readonly string[] = ["git"]): Set<string> {
  const distinct = [...new Set(paths)];
  const untracked = new Set<string>();
  // Well under Windows' 32,767-character command line.
  const LIMIT = 8_000;
  for (let start = 0; start < distinct.length;) {
    const chunk: string[] = [];
    let length = 0;
    while (start < distinct.length && (chunk.length === 0 || length + distinct[start]!.length + 3 < LIMIT)) {
      length += distinct[start]!.length + 3;
      chunk.push(distinct[start++]!);
    }
    const result = spawnSync(git[0]!, [...git.slice(1), "ls-files", "--error-unmatch", "-z", "--", ...chunk], {
      cwd: REPO_ROOT,
      // Git's own words, untranslated: the verdict is read from them.
      env: { ...process.env, LC_ALL: "C", LANGUAGE: "C" },
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    });
    if (result.error !== undefined) throw result.error;
    if (result.status === 0) continue;
    const lines = result.stderr.split(/\r?\n/).filter((line) => line !== "" && !/^Did you forget/.test(line));
    const unmatched = lines.map((line) => UNMATCHED.exec(line)?.[1]);
    if (unmatched.length === 0 || unmatched.some((path) => path === undefined)) {
      throw new Error(`git ls-files failed (exit ${result.status}): ${result.stderr.slice(0, 500)}`);
    }
    for (const path of unmatched) untracked.add(path!);
  }
  return untracked;
}

describe("validation evidence", () => {
  it("counts a tracked file, or a folder holding one, as tracked, and nothing beside them", () => {
    expect(
      untrackedPaths([
        "README.md",
        "docs",
        ".capture/harness-playback/",
        "docs/testing.m",
        "doc",
        "docs/no-such-file.md",
      ]),
    ).toEqual(new Set(["docs/testing.m", "doc", "docs/no-such-file.md"]));
  });

  it("refuses a tracked file named with a trailing slash, even beside the file itself", () => {
    expect(untrackedPaths(["README.md/", "README.md"])).toEqual(new Set(["README.md/"]));
  });

  // On Windows a backslash separates folders in a path git is given; on POSIX
  // it is part of a file name, and names no other path.
  it.runIf(process.platform !== "win32")("credits no backslash in a name to the path it would spell on Windows", () => {
    expect(untrackedPaths(["docs\\testing.md"])).toEqual(new Set(["docs\\testing.md"]));
  });

  it("reads git's verdict whatever language the host's git speaks", () => {
    // A git that answers in German unless it is run in the C locale, as a
    // translated install does: the verdict is read from its English text.
    const folder = mkdtempSync(join(tmpdir(), "hkn-coverage-git-"));
    try {
      const script = join(folder, "git.mjs");
      writeFileSync(
        script,
        [
          'const paths = process.argv.slice(process.argv.indexOf("--") + 1).filter((path) => path !== "README.md");',
          'const english = process.env.LC_ALL === "C" && process.env.LANGUAGE === "C";',
          "for (const path of paths)",
          "  process.stderr.write(english",
          "    ? `error: pathspec '${path}' did not match any file(s) known to git\\n`",
          "    : `Fehler: Pfadspezifikation '${path}' stimmte mit keiner git bekannten Datei überein\\n`);",
          "process.exit(paths.length === 0 ? 0 : 1);",
          "",
        ].join("\n"),
      );
      const german = { LC_ALL: "de_DE.UTF-8", LANGUAGE: "de" };
      const saved = { LC_ALL: process.env["LC_ALL"], LANGUAGE: process.env["LANGUAGE"] };
      Object.assign(process.env, german);
      try {
        expect(untrackedPaths(["README.md", "nope.txt"], [process.execPath, script])).toEqual(new Set(["nope.txt"]));
      } finally {
        for (const [name, value] of Object.entries(saved)) {
          if (value === undefined) delete process.env[name];
          else process.env[name] = value;
        }
      }
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("points every validatedOn artifact at an existing tracked path", () => {
    // Repo-local (a third party's evidence lives in its own tree): this is
    // what stops "fixtures/codex/0.148" from outliving the directory. Git is
    // asked about every artifact at once (untrackedPaths).
    const records = adapters.flatMap((adapter) =>
      adapter
        .capabilities({ id: adapter.id, version: adapter.harness.recommendedRange, delivery: "project", output: "." })
        .profilesUsed.flatMap((profile) =>
          profile.source.validatedOn.flatMap((record) =>
            record.artifact === undefined ? [] : [{ adapter, profile, artifact: record.artifact }],
          ),
        ),
    );
    const untracked = untrackedPaths(records.map(({ artifact }) => artifact));
    for (const { adapter, profile, artifact } of records) {
      expect(
        existsSync(resolve(REPO_ROOT, artifact)),
        `${adapter.id} ${profile.range}: artifact ${artifact} does not exist`,
      ).toBe(true);
      expect(untracked.has(artifact), `${adapter.id} ${profile.range}: artifact ${artifact} is not tracked`).toBe(
        false,
      );
    }
  });
});
