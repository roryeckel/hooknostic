/**
 * The runtime package check against npm itself: each case is a manifest and
 * lockfile that the arborist inside a real npm loads into its virtual tree
 * (`loadVirtual`, offline, the tree `npm ci` starts from), and the check must
 * accept it exactly when every edge of that tree is free of errors, a missing
 * optional one aside. `npm ci` checks more after loading (it builds the ideal
 * tree and compares the two); this compares what both decide edge by edge.
 *
 * The npms are this package's devDependencies `npm-10`, `npm-11` and `npm-12`
 * (catalog aliases, one major line each), the npm that Node 22, 24 and 26
 * ship or can run; Renovate updates each within its line, so a release whose
 * arborist decides a case differently fails here. The check builds in one
 * arborist, the reviewed one (ADR-0050); npm 10 bundles an older one, and the
 * one case where they differ is pinned below. Where the check is stricter
 * than npm on purpose, by a rule of its own, the case says so.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

import { validateNpmRuntimePackage } from "./runtime-package.js";

const here = createRequire(join(fileURLToPath(new URL("..", import.meta.url)), "package.json"));

interface Edge {
  /** `MISSING`, `INVALID`, `PEER LOCAL`, `DETACHED`, or null when the edge is valid. */
  error: string | null;
  optional: boolean;
  name: string;
  from: { location: string };
}
interface ArboristTree {
  inventory: Map<string, { edgesOut: Map<string, Edge> }>;
}
type ArboristClass = new (options: { path: string }) => { loadVirtual(): Promise<ArboristTree> };

/** The arborist inside each npm, required by its path: npm's `exports` map exports none of it. */
const NPMS = (["npm-10", "npm-11", "npm-12"] as const).map((alias) => {
  const root = dirname(here.resolve(`${alias}/package.json`));
  const version = (here(`${alias}/package.json`) as { version: string }).version;
  const arborist = join(root, "node_modules", "@npmcli", "arborist");
  return {
    alias,
    version,
    arboristVersion: (createRequire(join(arborist, "package.json"))("./package.json") as { version: string }).version,
    Arborist: createRequire(join(arborist, "package.json"))("./lib/index.js") as ArboristClass,
  };
});

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/**
 * What a real npm's arborist finds wrong with the pair: each edge error of
 * its virtual tree, or why it could not load the tree at all; [] when its
 * virtual tree has no edge errors.
 */
async function npmFindings(Arborist: ArboristClass, manifest: object, lockfile: object): Promise<string[]> {
  const dir = mkdtempSync(join(tmpdir(), "hooknostic-npm-"));
  dirs.push(dir);
  writeFileSync(join(dir, "package.json"), JSON.stringify(manifest));
  writeFileSync(join(dir, "package-lock.json"), JSON.stringify(lockfile));
  let tree: ArboristTree;
  try {
    tree = await new Arborist({ path: dir }).loadVirtual();
  } catch (error) {
    return [`load: ${error instanceof Error ? error.message : String(error)}`];
  }
  const findings: string[] = [];
  for (const node of tree.inventory.values()) {
    for (const edge of node.edgesOut.values()) {
      if (edge.error === null || (edge.error === "MISSING" && edge.optional)) continue;
      findings.push(`${edge.from.location || "(root)"} -> ${edge.name} ${edge.error}`);
    }
  }
  return findings;
}

const registry = (name: string, version: string, extra: Record<string, unknown> = {}) => ({
  version,
  resolved: `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz`,
  integrity: "sha512-AAAA",
  ...extra,
});
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const gitEntry = (repo: string, version = "1.0.0", extra: Record<string, unknown> = {}) => ({
  version,
  resolved: `git+ssh://git@github.com/${repo}.git#${COMMIT}`,
  ...extra,
});

/** A pair whose root depends on `dependencies`, with `packages` locked beside the root. */
function pair(
  dependencies: Record<string, string>,
  packages: Record<string, unknown>,
  manifestExtra: Record<string, unknown> = {},
): [object, object] {
  return [
    { name: "runtime", version: "1.0.0", dependencies, ...manifestExtra },
    {
      name: "runtime",
      version: "1.0.0",
      lockfileVersion: 3,
      requires: true,
      packages: { "": { name: "runtime", version: "1.0.0", dependencies, ...manifestExtra }, ...packages },
    },
  ];
}

/**
 * Every case npm and the check must decide alike. `npm10` marks where npm
 * 10's arborist decides otherwise; `stricter` marks a pair every npm accepts
 * that the check refuses by a rule of its own, with the words it refuses in.
 */
const CASES: { name: string; pair: [object, object]; npm10?: "accepts"; stricter?: string }[] = [
  {
    name: "a range a registry version satisfies",
    pair: pair({ x: "^1.0.0" }, { "node_modules/x": registry("x", "1.2.0") }),
  },
  {
    name: "a range a registry version misses",
    pair: pair({ x: "^1.0.0" }, { "node_modules/x": registry("x", "2.0.0") }),
  },
  {
    name: "a prerelease of a later minor",
    pair: pair({ x: "^1.0.0" }, { "node_modules/x": registry("x", "1.1.0-beta.1") }),
  },
  { name: "a loose version", pair: pair({ x: "01.2.3" }, { "node_modules/x": registry("x", "1.2.3") }) },
  {
    name: "the star range and a prerelease",
    pair: pair({ x: "*" }, { "node_modules/x": registry("x", "3.0.0-rc.1") }),
  },
  {
    name: "an alias whose target satisfies it",
    pair: pair({ x: "npm:y@^2" }, { "node_modules/x": registry("y", "2.1.0", { name: "y" }) }),
  },
  {
    name: "an alias whose target misses it",
    pair: pair({ x: "npm:y@^2" }, { "node_modules/x": registry("y", "3.0.0", { name: "y" }) }),
  },
  {
    name: "a dist-tag resolved through a registry",
    pair: pair({ x: "latest" }, { "node_modules/x": registry("x", "9.9.9") }),
  },
  { name: "a dist-tag with no resolution", pair: pair({ x: "latest" }, { "node_modules/x": { version: "9.9.9" } }) },
  {
    name: "a tarball URL resolved to itself",
    pair: pair(
      { x: "https://example.com/x.tgz" },
      { "node_modules/x": { version: "1.0.0", resolved: "https://example.com/x.tgz" } },
    ),
  },
  {
    name: "a tarball URL resolved elsewhere",
    pair: pair(
      { x: "https://example.com/x.tgz" },
      { "node_modules/x": { version: "1.0.0", resolved: "https://example.com/y.tgz" } },
    ),
  },
  { name: "a hosted git ref", pair: pair({ x: "github:o/x#v1" }, { "node_modules/x": gitEntry("o/x") }) },
  {
    name: "a hosted git ref locked to another repository",
    pair: pair({ x: "github:o/x#v1" }, { "node_modules/x": gitEntry("o/y") }),
  },
  { name: "a pinned commit", pair: pair({ x: `github:o/x#${COMMIT}` }, { "node_modules/x": gitEntry("o/x") }) },
  {
    name: "a pinned commit locked to another",
    pair: pair({ x: `github:o/x#${"f".repeat(40)}` }, { "node_modules/x": gitEntry("o/x") }),
  },
  {
    name: "a #semver: range satisfied",
    pair: pair({ x: "github:o/x#semver:^1" }, { "node_modules/x": gitEntry("o/x", "1.4.0") }),
  },
  {
    name: "a #semver: range missed",
    pair: pair({ x: "github:o/x#semver:^2" }, { "node_modules/x": gitEntry("o/x", "1.4.0") }),
  },
  {
    name: "a non-hosted git URL locked under another protocol",
    pair: pair(
      { x: "git+https://example.com/x.git" },
      { "node_modules/x": { version: "1.0.0", resolved: `git+ssh://git@example.com/x.git#${COMMIT}` } },
    ),
  },
  {
    name: "a locked package's dependency, satisfied",
    pair: pair(
      { y: "^1.0.0" },
      {
        "node_modules/y": registry("y", "1.0.0", { dependencies: { x: "^1.0.0" } }),
        "node_modules/x": registry("x", "1.5.0"),
      },
    ),
  },
  {
    name: "a locked package's dependency, nested and missed at the top",
    pair: pair(
      { y: "^1.0.0", x: "^2.0.0" },
      {
        "node_modules/y": registry("y", "1.0.0", { dependencies: { x: "^1.0.0" } }),
        "node_modules/y/node_modules/x": registry("x", "1.5.0"),
        "node_modules/x": registry("x", "2.0.0"),
      },
    ),
  },
  {
    name: "a locked package's dependency, unsatisfied",
    pair: pair(
      { y: "^1.0.0" },
      {
        "node_modules/y": registry("y", "1.0.0", { dependencies: { x: "^1.0.0" } }),
        "node_modules/x": registry("x", "2.0.0"),
      },
    ),
  },
  {
    name: "a locked package's dependency, not locked",
    pair: pair({ y: "^1.0.0" }, { "node_modules/y": registry("y", "1.0.0", { dependencies: { x: "^1.0.0" } }) }),
  },
  {
    name: "an optional peer not locked",
    pair: pair(
      { y: "^1.0.0" },
      {
        "node_modules/y": registry("y", "1.0.0", {
          peerDependencies: { x: "^1.0.0" },
          peerDependenciesMeta: { x: { optional: true } },
        }),
      },
    ),
  },
  {
    name: "an override the lock follows",
    pair: pair(
      { y: "^1.0.0" },
      {
        "node_modules/y": registry("y", "1.0.0", { dependencies: { x: "^1.0.0" } }),
        "node_modules/x": registry("x", "2.0.0"),
      },
      { overrides: { x: "^2.0.0" } },
    ),
  },
  {
    name: "an override the lock ignores",
    pair: pair(
      { y: "^1.0.0" },
      {
        "node_modules/y": registry("y", "1.0.0", { dependencies: { x: "^1.0.0" } }),
        "node_modules/x": registry("x", "1.0.0"),
      },
      { overrides: { x: "^2.0.0" } },
    ),
  },
  {
    // arborist does not put an edge under a `*` override.
    name: "a `*` override over a dependency the lock misses",
    pair: pair(
      { y: "^1.0.0" },
      {
        "node_modules/y": registry("y", "1.0.0", { dependencies: { x: "^1.0.0" } }),
        "node_modules/x": registry("x", "2.0.0"),
      },
      { overrides: { x: "*" } },
    ),
  },
  {
    // An empty override is `*` to arborist.
    name: "an empty override over a dependency the lock misses",
    pair: pair(
      { y: "^1.0.0" },
      {
        "node_modules/y": registry("y", "1.0.0", { dependencies: { x: "^1.0.0" } }),
        "node_modules/x": registry("x", "2.0.0"),
      },
      { overrides: { x: "" } },
    ),
  },
  {
    // A `*` override leaves a direct dependency its own spec: no conflict.
    name: "a `*` override of a direct dependency",
    pair: pair({ x: "^2.0.0" }, { "node_modules/x": registry("x", "2.0.0") }, { overrides: { x: "*" } }),
  },
  {
    // arborist throws while building the edge.
    name: "an acceptDependencies value that is not a string",
    pair: pair(
      { y: "^1.0.0" },
      {
        "node_modules/y": registry("y", "1.0.0", { dependencies: { x: "^2.0.0" }, acceptDependencies: { x: 42 } }),
        "node_modules/x": registry("x", "2.0.0"),
      },
    ),
  },
  {
    name: "an acceptDependencies value that is not a string, for an optional dependency not locked",
    pair: pair(
      { y: "^1.0.0" },
      {
        "node_modules/y": registry("y", "1.0.0", {
          optionalDependencies: { x: "^2.0.0" },
          acceptDependencies: { x: 42 },
        }),
      },
    ),
  },
  {
    name: "a locked package's acceptDependencies range",
    pair: pair(
      { y: "^1.0.0" },
      {
        "node_modules/y": registry("y", "1.0.0", {
          dependencies: { x: "^1.0.0" },
          acceptDependencies: { x: "^2.0.0" },
        }),
        "node_modules/x": registry("x", "2.0.0"),
      },
    ),
  },
  {
    name: "the manifest's acceptDependencies range",
    pair: pair({ x: "^1.0.0" }, { "node_modules/x": registry("x", "2.0.0") }, { acceptDependencies: { x: "^2.0.0" } }),
  },
  {
    // arborist builds peer edges first; a dependency of the same name replaces one.
    name: "a range a locked package names as dependency and peer",
    pair: pair(
      { y: "^1.0.0" },
      {
        "node_modules/y": registry("y", "1.0.0", {
          dependencies: { x: "^1.0.0" },
          peerDependencies: { x: "^2.0.0" },
        }),
        "node_modules/x": registry("x", "1.5.0"),
      },
    ),
  },
  {
    name: "a git ref a locked package names as dependency and peer",
    pair: pair(
      { y: "^1.0.0" },
      {
        "node_modules/y": registry("y", "1.0.0", {
          dependencies: { x: "github:o/x#v1" },
          peerDependencies: { x: "github:o/x#v2" },
        }),
        "node_modules/x": gitEntry("o/x"),
      },
    ),
  },
  {
    name: "a required peer locked inside the package that needs it",
    pair: pair(
      { y: "^1.0.0" },
      {
        "node_modules/y": registry("y", "1.0.0", { peerDependencies: { x: "^1.0.0" } }),
        "node_modules/y/node_modules/x": registry("x", "1.0.0"),
      },
    ),
  },
  {
    name: "a non-hosted git URL locked to a tarball of the same URL",
    pair: pair(
      { x: `git+https://example.com/x.git#${COMMIT}` },
      { "node_modules/x": { version: "1.0.0", resolved: "https://example.com/x.git" } },
    ),
    stricter: "has no git resolution in the lockfile",
  },
  {
    name: "a non-hosted git URL pinned to one commit and locked to another",
    pair: pair(
      { x: `git+https://example.com/x.git#${COMMIT}` },
      { "node_modules/x": { version: "1.0.0", resolved: `git+https://example.com/x.git#${"f".repeat(40)}` } },
    ),
    stricter: `resolves in the lockfile to commit "${"f".repeat(40)}" instead of the pinned ${COMMIT}`,
  },
  {
    // npm drops a name under optionalDependencies from dependencies as it
    // loads the entry, so the edge's ref is the one recorded.
    name: "a git edge a lock entry names as dependency and optional dependency",
    pair: pair(
      { y: "^1.0.0" },
      {
        "node_modules/y": registry("y", "1.0.0", {
          dependencies: { x: "github:o/x#v1" },
          optionalDependencies: { x: "github:o/x#v2" },
        }),
        "node_modules/x": gitEntry("o/x"),
      },
    ),
  },
  {
    // The lockfile's root recorded another git ref than the manifest asks
    // for. arborist 9.8.0 and later (npm 11, 12) refuse the edge; npm 10's
    // arborist 8 accepts it. The check refuses any root that differs from
    // the manifest, a rule of its own, before arborist sees the edge.
    name: "a git edge the lockfile's root recorded with another ref",
    pair: [
      { name: "runtime", version: "1.0.0", dependencies: { x: "github:o/x#v2" } },
      {
        name: "runtime",
        version: "1.0.0",
        lockfileVersion: 3,
        requires: true,
        packages: {
          "": { name: "runtime", version: "1.0.0", dependencies: { x: "github:o/x#v1" } },
          "node_modules/x": gitEntry("o/x"),
        },
      },
    ],
    npm10: "accepts",
  },
];

describe("the runtime package check against npm's own arborist", () => {
  it("covers npm 10, 11 and 12, each with the arborist it bundles", () => {
    expect(NPMS.map((npm) => npm.version.split(".")[0])).toEqual(["10", "11", "12"]);
    expect(NPMS.map((npm) => npm.arboristVersion.split(".")[0])).toEqual(["8", "9", "10"]);
  });

  it("has cases npm accepts and cases it refuses", async () => {
    const npm12 = NPMS[2]!;
    const verdicts = await Promise.all(
      CASES.map(async (testCase) => (await npmFindings(npm12.Arborist, ...testCase.pair)).length === 0),
    );
    expect(verdicts.filter(Boolean).length).toBeGreaterThan(5);
    expect(verdicts.filter((accepted) => !accepted).length).toBeGreaterThan(5);
  });

  for (const testCase of CASES.filter((candidate) => candidate.stricter !== undefined)) {
    it(`refuses ${testCase.name}, which every npm accepts, by its own rule`, async () => {
      const [manifest, lockfile] = testCase.pair;
      for (const npm of NPMS) {
        expect(await npmFindings(npm.Arborist, manifest, lockfile), `npm ${npm.version}`).toEqual([]);
      }
      const result = validateNpmRuntimePackage(JSON.stringify(manifest), JSON.stringify(lockfile));
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain(testCase.stricter);
    });
  }

  for (const testCase of CASES.filter((candidate) => candidate.stricter === undefined)) {
    it(`decides ${testCase.name} as npm 11 and 12 do${testCase.npm10 === undefined ? ", and npm 10" : ""}`, async () => {
      const [manifest, lockfile] = testCase.pair;
      const result = validateNpmRuntimePackage(JSON.stringify(manifest), JSON.stringify(lockfile));
      for (const npm of NPMS) {
        const findings = await npmFindings(npm.Arborist, manifest, lockfile);
        const npmAccepts = findings.length === 0;
        if (npm.alias === "npm-10" && testCase.npm10 === "accepts") {
          expect(findings, `npm ${npm.version} (arborist ${npm.arboristVersion})`).toEqual([]);
          continue;
        }
        expect(
          result.ok,
          `npm ${npm.version} (arborist ${npm.arboristVersion}) finds ${JSON.stringify(findings)}; the check says ${JSON.stringify(result)}`,
        ).toBe(npmAccepts);
      }
    });
  }

  it("refuses, with npm 11 and 12, the git edge npm 10's arborist accepts, as a root that differs from the manifest", () => {
    const testCase = CASES.find((candidate) => candidate.npm10 === "accepts");
    const [manifest, lockfile] = testCase!.pair;
    const result = validateNpmRuntimePackage(JSON.stringify(manifest), JSON.stringify(lockfile));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("lockfile root dependencies do not match the manifest dependencies");
  });
});
