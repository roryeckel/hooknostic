import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { expect, it } from "vitest";

import { checkEngines, checkExtraction, inventory } from "./check-dependencies.mjs";

const workspaceRequire = createRequire(new URL("../packages/agent-plugin/package.json", import.meta.url));
const { parseAllDocuments } = workspaceRequire("yaml");
const semver = workspaceRequire("semver");

it("aligns Renovate npm release ages with the explicit pnpm install guard", () => {
  const workspace = readFileSync(new URL("../pnpm-workspace.yaml", import.meta.url), "utf8");
  const config = JSON.parse(readFileSync(new URL("../renovate.json", import.meta.url), "utf8"));
  const ageRule = config.packageRules.find((rule) => rule.matchDatasources?.includes("npm") && rule.minimumReleaseAge);
  expect(workspace).toMatch(/^minimumReleaseAge: 1440$/m);
  expect(ageRule?.minimumReleaseAge).toBe("1 day");
  expect(ageRule?.minimumReleaseAgeBehaviour).toBe("timestamp-required");
  expect(ageRule?.internalChecksFilter).toBe("strict");
});

it("makes Renovate wait a day before proposing a PyPI release, as it does for npm", () => {
  // No install guard backs the LiteLLM requirement, so this rule is the only
  // wait (#392 was offered a two-hour-old litellm 1.113.6). Security updates
  // still bypass it through vulnerabilityAlerts' minimumReleaseAge: null.
  const config = JSON.parse(readFileSync(new URL("../renovate.json", import.meta.url), "utf8"));
  const ageFor = (datasource) =>
    config.packageRules.find((rule) => rule.matchDatasources?.includes(datasource) && rule.minimumReleaseAge);
  const npm = ageFor("npm");
  const pypi = ageFor("pypi");
  for (const key of ["minimumReleaseAge", "minimumReleaseAgeBehaviour", "internalChecksFilter"]) {
    expect(pypi?.[key], key).toBe(npm[key]);
  }
  expect(Object.keys(pypi).filter((key) => key.startsWith("match"))).toEqual(["matchDatasources"]);
  // No rule that can reach the LiteLLM requirement may set another age.
  const reachesLitellm = (rule) =>
    rule.matchDatasources?.includes("pypi") ||
    rule.matchManagers?.includes("pip_requirements") ||
    rule.matchPackageNames?.includes("litellm");
  const ages = config.packageRules.filter((rule) => "minimumReleaseAge" in rule && reachesLitellm(rule));
  expect(ages.map((rule) => rule.minimumReleaseAge)).toEqual([npm.minimumReleaseAge]);
  // Security updates bypass the wait through Renovate's default, null.
  expect(config.vulnerabilityAlerts.minimumReleaseAge ?? null).toBeNull();
});

it("has Renovate dedupe the pnpm lockfile it writes, as the dependency-policy job requires", () => {
  // A catalog bump otherwise leaves transitive users on the old resolution,
  // and `pnpm dedupe --check` (pinned in actions-readiness.test.mjs) fails the
  // bot's own PR (#393: minimatch 11.0.10).
  const config = JSON.parse(readFileSync(new URL("../renovate.json", import.meta.url), "utf8"));
  expect(config.postUpdateOptions).toContain("pnpmDedupe");
});

it("requires every package engine declaration to match the authoritative root", () => {
  const root = { engines: { node: ">=99.1.0" } };
  expect(() => checkEngines({ "package.json": root, "packages/example/package.json": root })).not.toThrow();
  for (const pkg of [{ engines: { node: ">=98" } }, {}]) {
    expect(() => checkEngines({ "package.json": root, "packages/example/package.json": pkg })).toThrow(
      "must agree with root",
    );
  }
  expect(() => checkEngines({ "package.json": {} })).toThrow("Root Node engine");
});

it("checks every maintained category against Renovate extraction, including relocated tooling", () => {
  const expected = inventory();
  const packageFiles = {};
  for (const dep of expected) {
    (packageFiles[dep.manager] ??= []).push({ packageFile: dep.packageFile, deps: [dep] });
  }
  expect(checkExtraction(expected, packageFiles).managers.sort()).toEqual([
    "github-actions",
    "nodenv",
    "npm",
    "pip_requirements",
  ]);
  for (const manager of Object.keys(packageFiles)) {
    const broken = { ...packageFiles, [manager]: [] };
    expect(() => checkExtraction(expected, broken)).toThrow("Missing extracted dependency");
  }
  const broken = { ...packageFiles, npm: packageFiles.npm.filter((file) => file.deps[0].depName !== "pnpm") };
  expect(() => checkExtraction(expected, broken)).toThrow("Missing extracted dependency");
  const missingRuntime = {
    ...packageFiles,
    npm: packageFiles.npm.filter((file) => file.packageFile !== "examples/agent-plugin/runtime/package.json"),
  };
  expect(() => checkExtraction(expected, missingRuntime)).toThrow("Missing extracted dependency");
});

it("rejects extracted evidence, generated manifests, release data and skipped maintained pins", () => {
  const dep = {
    manager: "npm",
    packageFile: "package.json",
    depName: "pnpm",
    currentValue: "99.0.0",
    depType: "packageManager",
  };
  for (const path of [
    "fixtures/test/package.json",
    ".capture/test/package.json",
    "docs/baseline/package.json",
    "examples/agent-plugin/dist/claude/package.json",
  ]) {
    expect(() => checkExtraction([dep], { npm: [{ packageFile: path, deps: [dep] }] })).toThrow(
      "Unexpected extracted file",
    );
  }
  expect(() =>
    checkExtraction([dep], {
      npm: [{ packageFile: "package.json", deps: [{ ...dep, depName: "hooknostic", depType: "version" }] }],
    }),
  ).toThrow("Unexpected extracted dependency");
  expect(() =>
    checkExtraction([dep], { npm: [{ packageFile: "package.json", deps: [{ ...dep, skipReason: "invalid-value" }] }] }),
  ).toThrow("Skipped dependency");
});

it("tolerates the versionless setup-node placeholder but not a literal Node pin", () => {
  const dep = {
    manager: "npm",
    packageFile: "package.json",
    depName: "pnpm",
    currentValue: "99.0.0",
    depType: "packageManager",
  };
  const placeholder = {
    depName: "node",
    depType: "uses-with",
    skipReason: "unspecified-version",
    datasource: "github-releases",
  };
  const extract = (node) => ({
    npm: [{ packageFile: "package.json", deps: [dep] }],
    "github-actions": [{ packageFile: "package.json", deps: [node] }],
  });
  expect(() => checkExtraction([dep], extract(placeholder))).not.toThrow();
  expect(() => checkExtraction([dep], extract({ ...placeholder, currentValue: "22" }))).toThrow(
    "Unexpected extracted dependency",
  );
  expect(() => checkExtraction([dep], extract({ ...placeholder, skipReason: undefined }))).toThrow(
    "Unexpected extracted dependency",
  );
});

it("tolerates the versionless pnpm/action-setup placeholder but not a literal pnpm pin", () => {
  // pnpm/action-setup with a `with:` block (dest:) and no `version:`; the pnpm
  // version is owned by package.json's packageManager.
  const dep = {
    manager: "npm",
    packageFile: "package.json",
    depName: "pnpm",
    currentValue: "99.0.0",
    depType: "packageManager",
  };
  const placeholder = {
    depName: "pnpm",
    packageName: "pnpm",
    depType: "uses-with",
    skipReason: "unspecified-version",
    datasource: "npm",
  };
  const extract = (pnpm) => ({
    npm: [{ packageFile: "package.json", deps: [dep] }],
    "github-actions": [{ packageFile: "package.json", deps: [pnpm] }],
  });
  expect(() => checkExtraction([dep], extract(placeholder))).not.toThrow();
  expect(() => checkExtraction([dep], extract({ ...placeholder, currentValue: "12" }))).toThrow(
    "Unexpected extracted dependency",
  );
  expect(() => checkExtraction([dep], extract({ ...placeholder, skipReason: undefined }))).toThrow(
    "Unexpected extracted dependency",
  );
});

it("keeps intentional catalog lines and the manual Node floor outside automatic major migrations", () => {
  const config = JSON.parse(readFileSync(new URL("../renovate.json", import.meta.url), "utf8"));
  const ruleFor = (type) => config.packageRules.find((rule) => rule.matchDepTypes?.includes(type));
  expect(ruleFor("pnpm.catalog.zod4").allowedVersions).toBe(">=4 <5");
  // The published SDK peer floor moves only by decision, never with a routine bump.
  expect(ruleFor("pnpm.catalog.zod-peer")).toMatchObject({ allowedVersions: ">=4 <5", rangeStrategy: "replace" });
  expect(ruleFor("pnpm.catalog.semver-runtime").allowedVersions).toBe(">=7 <8");
  expect(ruleFor("pnpm.catalog.semver-tooling").allowedVersions).toBe(">=7 <8");
  expect(
    config.packageRules.find((rule) => rule.matchFileNames?.includes("examples/agent-plugin/runtime/package.json"))
      .allowedVersions,
  ).toBe(">=4 <5");
  expect(ruleFor("engines").enabled).toBe(false);
  const major = config.packageRules.find((rule) => rule.matchUpdateTypes?.includes("major"));
  expect(major.dependencyDashboardApproval).toBe(true);
  expect(major.groupName).toBeNull();
  expect(config.automerge).toBe(false);
  expect(config.vulnerabilityAlerts.automerge).toBe(false);
});

it("keeps the compatibility runtime at the declared minimum instead of a newer patch", () => {
  const manifests = { "package.json": { engines: { node: ">=99.1.0" } } };
  expect(() => checkEngines(manifests, "99.1.0")).not.toThrow();
  for (const version of ["99.0.0", "99.1.1", "100.0.0"]) {
    expect(() => checkEngines(manifests, version)).toThrow("Compatibility Node must match the declared minimum");
  }
});
it("compares npm alias targets as well as alias names and version ranges", () => {
  const expected = {
    manager: "npm",
    packageFile: "pnpm-workspace.yaml",
    depName: "compiler",
    depType: "pnpm.catalog.default",
    currentValue: "~7.0.2",
    npmPackageAlias: true,
    packageName: "typescript",
  };
  const extract = (dep) => ({ npm: [{ packageFile: expected.packageFile, deps: [dep] }] });
  expect(() => checkExtraction([expected], extract(expected))).not.toThrow();
  for (const changed of [
    { ...expected, packageName: "another-package" },
    { ...expected, packageName: undefined },
    { ...expected, npmPackageAlias: false },
  ]) {
    expect(() => checkExtraction([expected], extract(changed))).toThrow("Unexpected extracted dependency");
  }
});

it("inventories catalog aliases using Renovate's range and target fields", () => {
  const dependencies = inventory();
  expect(dependencies.find((dep) => dep.depName === "@typescript/native")).toMatchObject({
    currentValue: expect.stringMatching(/^~\d+\.\d+\.\d+$/),
    npmPackageAlias: true,
    packageName: "typescript",
  });
  expect(dependencies.find((dep) => dep.depName === "typescript")).toMatchObject({
    currentValue: expect.stringMatching(/^~\d+\.\d+\.\d+$/),
    npmPackageAlias: true,
    packageName: "@typescript/typescript6",
  });
});

it("inventories the compiler API override on the linter-supported minor line", () => {
  expect(inventory().find((dep) => dep.depName === "@typescript/typescript6>@typescript/old")).toMatchObject({
    depType: "pnpm-workspace.overrides",
    currentValue: expect.stringMatching(/^~6\.0\.\d+$/),
    npmPackageAlias: true,
    packageName: "typescript",
  });
});

// Renovate 44.235.1's extraction of this repository's former minimatch catalog
// overrides, as logged by `renovate --platform=local --dry-run=extract` on
// 2026-11-13. Since their 2026-11-23 removal no workspace override references a
// catalog, so these tests inject the same overrides into a workspace copy.
const catalogOverrides = [
  "eslint>minimatch",
  "@eslint/config-array>minimatch",
  "@typescript-eslint/typescript-estree>minimatch",
];
const extractedCatalogOverride = (depName) => ({
  depName,
  packageName: "minimatch",
  depType: "pnpm-workspace.overrides",
  currentValue: "catalog:",
  skipReason: "unspecified-version",
});

/** Runs `check` against a copy of this repository's tooling whose workspace has the catalog overrides. */
function withCatalogOverrides(check) {
  const root = mkdtempSync(join(tmpdir(), "hooknostic-overrides-"));
  try {
    for (const path of [
      ".github",
      "package.json",
      "examples/agent-plugin/runtime/package.json",
      "examples/agent-plugin/runtime/package-lock.json",
    ]) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      cpSync(new URL(`../${path}`, import.meta.url), join(root, path), { recursive: true });
    }
    mkdirSync(join(root, "packages"));
    const { engines } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    writeFileSync(join(root, "examples/agent-plugin/package.json"), JSON.stringify({ engines }));
    const original = readFileSync(new URL("../pnpm-workspace.yaml", import.meta.url), "utf8");
    const lines = catalogOverrides.map((depName) => `  "${depName}": "catalog:"\n`).join("");
    const workspace = original.replace(/^overrides:\n/m, (header) => header + lines);
    expect(workspace).not.toBe(original);
    const write = (source) => writeFileSync(join(root, "pnpm-workspace.yaml"), source);
    write(workspace);
    check({ root, workspace, write });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

it("follows catalog overrides through the catalog entry Renovate maintains", () => {
  withCatalogOverrides(({ root }) => {
    const expected = inventory(root);
    for (const depName of catalogOverrides) expect(expected.find((dep) => dep.depName === depName)).toBeUndefined();
    expect(expected.find((dep) => dep.depName === "minimatch" && dep.depType === "pnpm.catalog.default")).toBeDefined();
    const packageFiles = {};
    for (const dep of expected) (packageFiles[dep.manager] ??= []).push({ packageFile: dep.packageFile, deps: [dep] });
    packageFiles.npm.push({ packageFile: "pnpm-workspace.yaml", deps: catalogOverrides.map(extractedCatalogOverride) });
    expect(() => checkExtraction(expected, packageFiles)).not.toThrow();
  });
});

it("rejects a catalog override that does not resolve to a catalog entry for its target", () => {
  withCatalogOverrides(({ root, workspace, write }) => {
    expect(() => inventory(root)).not.toThrow();
    for (const broken of [
      ['"eslint>minimatch": "catalog:"', '"eslint>minimatch": "catalog:semver-runtime"'],
      ['"eslint>minimatch": "catalog:"', '"eslint>minimatch": "catalog:missing"'],
      ['"eslint>minimatch": "catalog:"', '"eslint>brace-expansion": "catalog:"'],
    ]) {
      expect(workspace).toContain(broken[0]);
      write(workspace.replace(...broken));
      expect(() => inventory(root)).toThrow("must resolve through a workspace catalog");
    }
  });
});

it("resolves no minimatch affected by GHSA-g3hv-75wg-m249", () => {
  // GHSA-g3hv-75wg-m249 is fixed in 11.0.1; the product's catalog range keeps that floor.
  const catalogEntry = inventory().find((dep) => dep.depName === "minimatch" && dep.depType === "pnpm.catalog.default");
  expect(semver.gte(semver.minVersion(catalogEntry.currentValue), "11.0.1")).toBe(true);
  // pnpm writes its own environment lockfile as a leading YAML document.
  const documents = parseAllDocuments(readFileSync(new URL("../pnpm-lock.yaml", import.meta.url), "utf8"));
  const versions = documents
    .flatMap((document) => Object.keys(document.toJS().packages ?? {}))
    .map((key) => /^minimatch@(\d[^(]*)$/.exec(key)?.[1])
    .filter(Boolean);
  expect(versions.length).toBeGreaterThan(0);
  for (const version of versions) expect(semver.gte(version, "11.0.1"), `minimatch@${version}`).toBe(true);
});

it("inventories workspace members, not the scratch copies build tests keep beside the examples", () => {
  // A root of its own: this repository's tooling files around two members that
  // declare nothing but the engine every manifest has to agree on.
  const root = mkdtempSync(join(tmpdir(), "hooknostic-inventory-"));
  try {
    for (const path of [
      ".github",
      "package.json",
      "pnpm-workspace.yaml",
      "examples/agent-plugin/runtime/package.json",
      "examples/agent-plugin/runtime/package-lock.json",
    ]) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      cpSync(new URL(`../${path}`, import.meta.url), join(root, path), { recursive: true });
    }
    const { engines } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    for (const member of ["packages/member", "examples/agent-plugin"]) {
      mkdirSync(join(root, member), { recursive: true });
      writeFileSync(join(root, member, "package.json"), JSON.stringify({ engines }));
    }
    const before = inventory(root);
    // The CLI build tests copy an example to examples/.buildtest-* and remove it
    // again while this file runs; for part of that time it has no manifest.
    mkdirSync(join(root, "examples/.buildtest-agent-plugin"));
    expect(inventory(root)).toEqual(before);
    // Only pnpm's own exclusion is mirrored: a member with no manifest still fails.
    mkdirSync(join(root, "examples/unfinished"));
    expect(() => inventory(root)).toThrow(/ENOENT.*unfinished/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
