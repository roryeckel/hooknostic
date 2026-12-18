/**
 * Validation for the npm runtime package a projector may materialize beside a
 * projected plugin: a `package.json` manifest and its `package-lock.json`.
 *
 * The pair is emitted verbatim and installed by the harness with a locked,
 * script-free `npm ci`-style install, so anything `npm ci` would reject must
 * be rejected here, at build time, rather than on the consumer's machine —
 * plus the one thing that install would *accept* and then silently under-do,
 * a package whose lifecycle scripts are skipped (ADR-0012). The rest of the
 * rules are npm's own, taken from its own packages rather than reimplemented:
 * `validate-npm-package-name` for names, `npm-package-arg` (with
 * `hosted-git-info`) to classify every dependency spec, and arborist's own
 * `dep-valid`, built into this package (`./vendor/arborist`, ADR-0050), for
 * whether a lock entry satisfies its spec. The walk of the locked graph, the
 * flat overrides, the refused protocols and the install-script rule are this
 * package's own.
 */

import npa from "npm-package-arg";
import semver from "semver";
import validatePackageName from "validate-npm-package-name";

import { contentsText, isJsonObject as object, parseJsonObject } from "./json.js";
import { depValid, type DepValidChild, type DepValidRequestor } from "./vendor/arborist/dep-valid.js";

export interface NpmRuntimeManifest {
  dependencies: Record<string, string>;
  [key: string]: unknown;
}

export interface NpmRuntimeLockfile {
  lockfileVersion: 2 | 3;
  packages: Record<string, Record<string, unknown>>;
  [key: string]: unknown;
}

export type NpmRuntimePackageValidation =
  { ok: true; manifest: NpmRuntimeManifest; lockfile: NpmRuntimeLockfile } | { ok: false; error: string };

function parseJson(input: string | Uint8Array, label: string): unknown {
  try {
    return JSON.parse(contentsText(input)) as unknown;
  } catch (error) {
    throw new Error(`${label}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function stringRecord(value: unknown): value is Record<string, string> {
  return object(value) && Object.values(value).every((item) => typeof item === "string");
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Why npm would refuse `name` as a dependency or override name, or `undefined`
 * when npm can install it. Existing published packages may use names that npm
 * no longer permits for new publication.
 */
export function packageNameProblem(name: string): string | undefined {
  const result = validatePackageName(name);
  return result.validForOldPackages ? undefined : (result.errors ?? ["invalid package name"]).join("; ");
}

/**
 * What a publication-only problem costs, shared by the name and version
 * reports so the two tiers read the same wherever they surface.
 */
export const UNPUBLISHABLE_STILL_LOADS = "The result loads from a local path but cannot be published.";

/**
 * Whether `path` is one of the npm manifests a package root carries.
 *
 * A source package root commonly holds the project's own development manifest
 * and lockfile, which describe how to build the package rather than anything a
 * harness should install. Copying them into a projection hands the consumer a
 * manifest that was never validated for that purpose -- `private: true` and
 * workspace protocol ranges included. Projectors that materialize a manifest of
 * their own must also keep the source's from overwriting it.
 *
 * The comparison case-folds because a package is inventoried on one filesystem
 * and installed on others: a `Package.json` that Linux distinguishes is npm's
 * input to a Windows or macOS consumer. npm prefers shrinkwrap over
 * package-lock, so both lock spellings count.
 */
export function isRootNpmManifestPath(path: string): boolean {
  const name = path.toLowerCase();
  return name === "package.json" || name === "package-lock.json" || name === "npm-shrinkwrap.json";
}

/** Why npm would refuse `name` for a newly published package. */
export function publishablePackageNameProblem(name: string): string | undefined {
  const result = validatePackageName(name);
  if (result.validForNewPackages) return undefined;
  return [...(result.errors ?? []), ...(result.warnings ?? [])].join("; ") || "invalid package name";
}

/**
 * Why npm would refuse `version` in a manifest it publishes, or `undefined`
 * when it is acceptable.
 *
 * An Agent Plugins manifest accepts any string here, so a projector that emits
 * an npm package cannot infer publishability from the field's presence: npm
 * wants one exact semantic version, not a range and not a dist-tag. `semver`
 * normalises a leading `v`, which npm also accepts.
 */
export function packageVersionProblem(version: string): string | undefined {
  if (semver.valid(version) !== null) return undefined;
  return version.trim().length === 0 ? "empty" : "not a semantic version";
}

/** A finding about the coordinate a package delivery would publish under. */
export interface NpmPublicationProblem {
  /**
   * `error` when npm would refuse to install the result at all, or when an
   * explicit coordinate is defeated; `warn` when only publication is lost.
   */
  severity: "warn" | "error";
  message: string;
}

/**
 * What npm would say about publishing a package under `name` at `version`.
 *
 * Two tiers, because npm has two. A name it will not install at all produces a
 * directory that cannot be packed, which fails the build. A name it still
 * installs but will no longer publish costs only publication -- the position
 * the version check takes, with the same consequence -- so it warns. An
 * explicit `npmName` is the exception: it exists for no purpose other than
 * publishing, so a coordinate that cannot be published is a defeated
 * declaration rather than a survivable one.
 *
 * Both callers -- a projector composing a manifest and a validator reading an
 * emitted one -- go through here so the tiers and their wording cannot drift
 * apart. The name finding, when there is one, comes before the version's.
 */
export function npmPublicationProblems(input: {
  /** The name npm will see. A non-string means the manifest declares none. */
  name: unknown;
  /** The version npm will see. A non-string means the manifest declares none. */
  version: unknown;
  /** Whether `name` came from an explicit target `npmName` rather than the manifest. */
  npmNameDeclared: boolean;
}): NpmPublicationProblem[] {
  const { name, version, npmNameDeclared } = input;
  const problems: NpmPublicationProblem[] = [];
  if (typeof name !== "string") {
    problems.push({
      severity: "error",
      message:
        "package delivery emits an npm package, and the manifest declares no name, so npm cannot pack or publish it.",
    });
  } else {
    const problem = publishablePackageNameProblem(name);
    if (problem !== undefined) {
      const publicationOnly = packageNameProblem(name) === undefined && !npmNameDeclared;
      problems.push({
        severity: publicationOnly ? "warn" : "error",
        // Which of the two declarations supplied it, because naming the
        // generated manifest would send the author to the wrong file.
        message:
          `package delivery emits an npm package, and ${npmNameDeclared ? "npmName" : "manifest name"} ` +
          `${JSON.stringify(name)} is not a valid npm package name: ${problem}.` +
          (publicationOnly ? ` ${UNPUBLISHABLE_STILL_LOADS}` : ""),
      });
    }
  }
  let versionClause: string | undefined;
  if (typeof version !== "string") {
    versionClause = "the manifest declares no version";
  } else {
    const problem = packageVersionProblem(version);
    if (problem !== undefined) versionClause = `the manifest version ${JSON.stringify(version)} is ${problem}`;
  }
  if (versionClause !== undefined) {
    // An Agent Plugins manifest leaves the version optional and unconstrained,
    // and the package still loads from a local path either way -- hence a
    // warning -- but npm does not object until `npm publish`, long after the
    // build.
    problems.push({
      severity: "warn",
      message: `package delivery emits an npm package and ${versionClause}. ${UNPUBLISHABLE_STILL_LOADS}`,
    });
  }
  return problems;
}

export type NpmManifestCoordinate = { ok: true; name: unknown; version: unknown } | { ok: false; error: string };

/**
 * The `name` and `version` an emitted npm manifest declares, or why the file
 * is not a manifest at all. Either field is `undefined` when the manifest omits
 * it. One reading for both consumers of the emitted manifest -- core confirming
 * an explicit `npmName` against it, and the hooks-only validator handing the
 * pair to `npmPublicationProblems` -- so they cannot disagree about what the
 * file says.
 *
 * The failure is carried rather than flattened into two absent fields. Read as
 * a pair of `undefined`s, a manifest npm cannot read at all was reported as
 * declaring no name and no version, sending the author to look for missing
 * fields in a file that never parsed -- and, in core, inside a diagnostic whose
 * remediation asks them to report a defect against the adapter. `error` is
 * `parseJsonObject`'s clause, so a caller spells it after the file's name.
 */
export function npmManifestCoordinate(contents: string | Uint8Array): NpmManifestCoordinate {
  const parsed = parseJsonObject(contents);
  if (!parsed.ok) return { ok: false, error: parsed.error };
  return { ok: true, name: parsed.value["name"], version: parsed.value["version"] };
}

/** Package-manager-specific protocols npm rejects; named here for a clearer message than npa's. */
const FOREIGN_PROTOCOLS = new Set(["workspace", "link", "portal", "patch", "catalog", "jsr"]);

/** Manifest sections other than `dependencies`; a runtime manifest carries production dependencies only (ADR-0012). */
const OTHER_DEPENDENCY_SECTIONS = [
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
  "bundleDependencies",
  "bundledDependencies",
] as const;

const OUTSIDE_PACKAGE = "resolve outside the projected package and cannot be installed from the harness's cached copy";

/** `hosted-git-info` methods the bundled type definitions omit. */
interface Hosted {
  ssh(options?: { noCommittish?: boolean }): string | null;
}

/**
 * Parse a dependency spec with `npm-package-arg`, the way arborist builds
 * every edge, then apply the projected package's own policy: local paths
 * (`file:`, directories, `git+file:`) cannot resolve from the harness's
 * cached copy, and package-manager protocols npm rejects get a clearer
 * message than npa's `Unsupported URL Type`.
 */
function parseSpec(name: string, spec: string): { ok: true; parsed: npa.Result } | { ok: false; reason: string } {
  const protocol = /^([a-z][a-z0-9+.-]*):/i.exec(spec)?.[1]?.toLowerCase();
  if (protocol !== undefined && FOREIGN_PROTOCOLS.has(protocol)) {
    return { ok: false, reason: `${protocol}: is a package-manager protocol npm does not understand` };
  }
  let parsed: npa.Result;
  try {
    parsed = npa.resolve(name, spec, "/");
  } catch (error) {
    return { ok: false, reason: message(error) };
  }
  const reason = policyProblem(parsed);
  return reason === undefined ? { ok: true, parsed } : { ok: false, reason };
}

function policyProblem(parsed: npa.Result): string | undefined {
  switch (parsed.type) {
    case "file":
    case "directory":
      return `local paths ${OUTSIDE_PACKAGE}`;
    case "git":
      return /^(?:git\+)?file:/i.test(parsed.fetchSpec ?? "") ? `git+file: paths ${OUTSIDE_PACKAGE}` : undefined;
    case "alias":
      return policyProblem((parsed as npa.AliasResult).subSpec);
    default:
      return undefined;
  }
}

/** `semver.satisfies` as arborist calls it: loose parsing and no prereleases. */
function satisfies(version: string, range: string): boolean {
  return semver.satisfies(version, range, { loose: true });
}

/** Where an edge starts: its key in the lockfile's `packages` map, and that map. */
interface EdgeSource {
  packages: Record<string, unknown>;
  location: string;
  /** The requestor's `acceptDependencies`: a second range npm accepts for an edge. */
  accept: Record<string, unknown> | undefined;
}

/** A manifest's or lock entry's `acceptDependencies` ranges, when it has any. */
function acceptDependencies(entry: Record<string, unknown>): Record<string, unknown> | undefined {
  const accept = entry["acceptDependencies"];
  return object(accept) ? accept : undefined;
}

/**
 * Why arborist's `dep-valid` refused the lock entry for the spec `requested`,
 * in the terms of the spec's kind. The verdict is arborist's (`edgeProblem`);
 * this only words it. What it cannot place gets a general sentence.
 */
function rejectionReason(requested: npa.Result, entry: Record<string, unknown>, locked: string): string {
  const general = `is locked at ${locked}, which npm's arborist does not accept for the spec`;
  const resolved = typeof entry["resolved"] === "string" ? entry["resolved"] : undefined;
  const parseResolved = (): npa.Result | undefined => {
    try {
      return npa(resolved ?? "");
    } catch {
      return undefined;
    }
  };
  switch (requested.type) {
    case "range":
    case "version":
      return satisfies(locked, requested.fetchSpec ?? "")
        ? general
        : `is locked at ${locked}, which does not satisfy the spec`;
    case "alias":
      return rejectionReason((requested as npa.AliasResult).subSpec, entry, locked);
    case "tag":
      return "has no registry tarball resolution in the lockfile (a dist-tag must have been resolved through a registry)";
    case "remote":
      return `resolves in the lockfile to ${JSON.stringify(resolved)} instead of the manifest URL`;
    case "git": {
      const range = requested.gitRange;
      if (range !== undefined && semver.validRange(range, { loose: true }) === null) {
        return `has a #semver: range ${JSON.stringify(range)} that is not a valid semver range`;
      }
      // Same repository: hosted specs by hosted-git-info identity, others by
      // exact fetch spec; a spec pinning a full commit must match it too.
      const resolvedRepo = parseResolved();
      if (resolvedRepo === undefined || resolvedRepo.type !== "git") return "has no git resolution in the lockfile";
      const requestedHost = requested.hosted as Hosted | undefined;
      const resolvedHost = resolvedRepo.hosted as Hosted | undefined;
      const pinned = /^[a-fA-F0-9]{40,64}$/.test(requested.gitCommittish ?? "");
      const identity = { noCommittish: !pinned };
      const wanted = requestedHost === undefined ? requested.fetchSpec : requestedHost.ssh(identity);
      const actual = resolvedHost === undefined ? resolvedRepo.fetchSpec : resolvedHost.ssh(identity);
      if ((requestedHost === undefined) !== (resolvedHost === undefined) || wanted !== actual) {
        return `resolves in the lockfile to repository ${String(actual)} instead of ${String(wanted)}`;
      }
      if (range !== undefined && !satisfies(locked, range)) {
        return `is locked at ${locked}, which does not satisfy the range ${range}`;
      }
      return general;
    }
    default:
      return `uses a ${requested.type} spec the validator does not model`;
  }
}

/**
 * The lock entry of the package at `source` as `npm ci` holds it once loaded:
 * a name under `optionalDependencies` is no longer under `dependencies`
 * (`npm ci` on npm 11.21.3 and 12.2.3 loads such an entry without it).
 */
function loadedEntry(source: EdgeSource): Record<string, unknown> | undefined {
  const entry = source.packages[source.location];
  if (!object(entry)) return undefined;
  const optional = entry["optionalDependencies"];
  const dependencies = entry["dependencies"];
  if (!object(optional) || !object(dependencies)) return entry;
  const rest = Object.fromEntries(Object.entries(dependencies).filter(([name]) => !Object.hasOwn(optional, name)));
  return { ...entry, dependencies: rest };
}

/**
 * Whether npm's own arborist holds the lock entry for `name` to satisfy
 * `spec`, the edge from the package at `source`: its `dep-valid`, built into
 * this package from the reviewed @npmcli/arborist (`./vendor/arborist`,
 * ADR-0050), given the lock entry, the requestor's lock entry and the
 * `acceptDependencies` range for the edge, as npm's own tree holds them once
 * it has loaded the lockfile. npm 10 bundles arborist 8, which accepts a git
 * edge whose ref the lockfile's root recorded differently, where npm 11 and
 * 12 refuse it; the check requires the root to declare exactly the manifest's
 * dependencies, its own rule, so that case never reaches arborist
 * (runtime-package.npm.test.ts).
 */
function arboristAccepts(
  name: string,
  spec: string,
  entry: Record<string, unknown>,
  locked: string,
  source: EdgeSource,
): boolean {
  // A non-string range was refused before this (`edgeProblem`).
  const range = source.accept?.[name];
  const accept = typeof range === "string" ? range : undefined;
  const child: DepValidChild = {
    name,
    version: locked,
    resolved: typeof entry["resolved"] === "string" ? entry["resolved"] : undefined,
    package: { version: locked },
    isLink: false,
    realpath: `/${source.location === "" ? "" : `${source.location}/`}node_modules/${name}`,
  };
  const realpath = `/${source.location}`;
  // arborist reads only the requestor's own entry from the lockfile: the spec
  // a git edge was locked from (`lockedGitCommittish`).
  const requestorEntry = loadedEntry(source);
  const requestor: DepValidRequestor = {
    location: source.location,
    realpath,
    root: {
      realpath: "/",
      meta: { data: { packages: requestorEntry === undefined ? {} : { [source.location]: requestorEntry } } },
    },
    edgesOut: new Map([[name, { name }]]),
    installLinks: false,
    errors: [],
  };
  return depValid(child, spec, accept, requestor);
}

/**
 * Why a git spec's lock entry is not a resolution of it, by this package's
 * own rule, or `undefined`: npm writes a git dependency's `resolved` as a git
 * URL with the commit it checked out, so anything else was not written for
 * this spec. arborist compares a non-hosted repository by its URL alone, so
 * a pinned commit is compared here too.
 */
function gitResolutionProblem(requested: npa.Result, entry: Record<string, unknown>): string | undefined {
  if (requested.type !== "git") return undefined;
  let resolved: npa.Result | undefined;
  try {
    resolved = typeof entry["resolved"] === "string" ? npa(entry["resolved"]) : undefined;
  } catch {
    resolved = undefined;
  }
  if (resolved?.type !== "git") return "has no git resolution in the lockfile";
  const pinned = requested.gitCommittish ?? "";
  if (requested.hosted === undefined && /^[a-fA-F0-9]{40,64}$/.test(pinned)) {
    const actual = resolved.gitCommittish ?? "";
    if (actual.toLowerCase() !== pinned.toLowerCase()) {
      return `resolves in the lockfile to commit ${JSON.stringify(actual)} instead of the pinned ${pinned}`;
    }
  }
  return undefined;
}

/**
 * Why the lock entry for one dependency edge does not satisfy its spec — the
 * spec is uninstallable, an `npm:` alias resolved to another package, or npm's
 * arborist refuses the resolution — or `undefined` when it does. The same rule
 * applies to every edge, from the root and between locked packages.
 */
function edgeProblem(
  name: string,
  spec: string,
  entry: Record<string, unknown>,
  locked: string,
  source: EdgeSource,
): string | undefined {
  const result = parseSpec(name, spec);
  if (!result.ok) {
    return `uses spec ${JSON.stringify(spec)}, which npm cannot install (${result.reason}); use a registry version range`;
  }
  // arborist throws for such an edge before it reads the lockfile further.
  const accepted = source.accept?.[name];
  if (accepted !== undefined && typeof accepted !== "string") {
    return `has the acceptDependencies value ${JSON.stringify(accepted)}, which npm refuses (it must be a string)`;
  }
  const { parsed } = result;
  if (parsed.type === "alias") {
    const target = (parsed as npa.AliasResult).subSpec.name;
    if (typeof entry["name"] === "string" && entry["name"] !== target) {
      return `resolves in the lockfile to package ${JSON.stringify(entry["name"])} instead of alias target ${JSON.stringify(target)}`;
    }
  }
  const gitProblem = gitResolutionProblem(parsed, entry);
  if (gitProblem !== undefined) return gitProblem;
  if (arboristAccepts(name, spec, entry, locked, source)) return undefined;
  return rejectionReason(parsed, entry, locked);
}

/**
 * Flat npm `overrides` (`{ name: range }`) as arborist applies them: every
 * edge to `name` anywhere in the graph takes the override spec in place of
 * its own, so a lock generated with the override is valid and one generated
 * without it is not. Nested (`{ a: { b: … } }`), selector (`a@1`), and `$ref`
 * forms are not modelled and are rejected rather than silently ignored.
 */
function parseOverrides(
  manifest: Record<string, unknown>,
  dependencies: Record<string, string>,
): { ok: true; overrides: Record<string, string> } | { ok: false; error: string } {
  const raw = manifest["overrides"];
  if (raw === undefined) return { ok: true, overrides: {} };
  if (!object(raw)) return { ok: false, error: "runtime package manifest overrides must be an object" };
  const overrides: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    const unsupported = (reason: string) => ({
      ok: false as const,
      error: `runtime package manifest override ${JSON.stringify(key)} is not supported (${reason}); use a flat { name: range } override or regenerate without it`,
    });
    if (key === "." || key.includes("@", 1)) return unsupported("selectors are not modelled");
    const problem = packageNameProblem(key);
    if (problem !== undefined) return unsupported(problem);
    if (typeof value !== "string") return unsupported("nested overrides are not modelled");
    if (value.startsWith("$")) return unsupported("$reference values are not modelled");
    if (semver.validRange(value, { loose: true }) === null)
      return unsupported("only semver range overrides are modelled");
    // arborist reads an empty override as `*`, and a `*` override changes no
    // edge's spec, so it conflicts with nothing.
    const range = value === "" ? "*" : value;
    // npm's own rule: a direct dependency may only be overridden to its own spec.
    const direct = dependencies[key];
    if (direct !== undefined && range !== "*" && direct !== range) {
      return {
        ok: false,
        error: `runtime package manifest override ${JSON.stringify(key)} (${JSON.stringify(value)}) conflicts with the direct dependency spec ${JSON.stringify(direct)}; npm requires them to match`,
      };
    }
    overrides[key] = range;
  }
  return { ok: true, overrides };
}

/**
 * The lock entry `name` resolves to from the package at `location`, walking
 * up through nested `node_modules` the way Node and npm resolve it.
 */
function locate(
  packages: Record<string, unknown>,
  location: string,
  name: string,
): Record<string, unknown> | undefined {
  let base = location;
  for (;;) {
    const entry = packages[base === "" ? `node_modules/${name}` : `${base}/node_modules/${name}`];
    if (object(entry)) return entry;
    if (base === "") return undefined;
    const cut = base.lastIndexOf("/node_modules/");
    base = cut === -1 ? "" : base.slice(0, cut);
  }
}

const LOCKED_SECTIONS = ["dependencies", "optionalDependencies", "peerDependencies"] as const;

/**
 * Why the locked graph below the root is incomplete or inconsistent — what
 * `npm ci` reports as `Missing: … from lock file` or `Invalid: lock file's …
 * does not satisfy …` — or `undefined` when every locked package's own
 * dependencies are locked somewhere they resolve, at a satisfying version.
 */
function lockedGraphProblem(packages: Record<string, unknown>, overrides: Record<string, string>): string | undefined {
  for (const [location, entry] of Object.entries(packages)) {
    if (location === "") continue;
    if (!object(entry)) return `lockfile entry ${JSON.stringify(location)} is not an object`;
    if (entry["link"] === true) {
      return `lockfile entry ${JSON.stringify(location)} is a link to ${JSON.stringify(entry["resolved"])}; a projected runtime package cannot contain links`;
    }
    if (typeof entry["version"] !== "string") return `lockfile entry ${JSON.stringify(location)} has no version`;
    const meta = object(entry["peerDependenciesMeta"]) ? entry["peerDependenciesMeta"] : {};
    // arborist builds peer edges, then `dependencies`, then
    // `optionalDependencies`, each replacing an edge of the same name: a name
    // in two sections is one edge, with the spec of the later one.
    const namesIn = (section: string) =>
      object(entry[section]) ? new Set(Object.keys(entry[section])) : new Set<string>();
    const optionalNames = namesIn("optionalDependencies");
    const dependencyNames = namesIn("dependencies");
    for (const section of LOCKED_SECTIONS) {
      const declared = entry[section];
      if (declared === undefined) continue;
      if (!stringRecord(declared)) return `lockfile entry ${JSON.stringify(location)} has a malformed ${section} map`;
      for (const [name, declaredSpec] of Object.entries(declared)) {
        if (section === "dependencies" && optionalNames.has(name)) continue;
        if (section === "peerDependencies" && (dependencyNames.has(name) || optionalNames.has(name))) continue;
        // An overridden edge is judged by the override, never by its own spec;
        // arborist leaves an edge to its own spec under a `*` override.
        const override = overrides[name];
        const spec = override !== undefined && override !== "*" ? override : declaredSpec;
        const peerMeta = meta[name];
        const optional =
          section === "optionalDependencies" ||
          (section === "peerDependencies" && object(peerMeta) && peerMeta["optional"] === true);
        // arborist refuses this while building the edge, locked or not.
        const accepted = acceptDependencies(entry)?.[name];
        if (accepted !== undefined && typeof accepted !== "string") {
          return `lockfile entry ${JSON.stringify(location)} dependency ${JSON.stringify(name)} has the acceptDependencies value ${JSON.stringify(accepted)}, which npm refuses (it must be a string)`;
        }
        const dependency = locate(packages, location, name);
        if (dependency === undefined) {
          if (optional) continue;
          return `lockfile entry ${JSON.stringify(location)} depends on ${JSON.stringify(name)} (${JSON.stringify(spec)}), which is not locked anywhere it resolves`;
        }
        // npm refuses a peer locked inside the package that needs it
        // (arborist's PEER LOCAL): a peer is the parent's to provide.
        if (section === "peerDependencies" && dependency === packages[`${location}/node_modules/${name}`]) {
          return `lockfile entry ${JSON.stringify(location)} peer dependency ${JSON.stringify(name)} is locked inside it, at ${JSON.stringify(`${location}/node_modules/${name}`)}, where npm does not accept a peer; lock it beside ${JSON.stringify(location)}`;
        }
        const version = dependency["version"];
        if (typeof version !== "string")
          return `lockfile entry for ${JSON.stringify(name)} under ${JSON.stringify(location)} has no version`;
        const problem = edgeProblem(name, spec, dependency, version, {
          packages,
          location,
          accept: acceptDependencies(entry),
        });
        if (problem !== undefined)
          return `lockfile entry ${JSON.stringify(location)} dependency ${JSON.stringify(name)} ${problem}`;
      }
    }
  }
  return undefined;
}

/** The installed package name a lock entry location addresses. */
function lockedName(location: string): string {
  const cut = location.lastIndexOf("node_modules/");
  return cut === -1 ? location : location.slice(cut + "node_modules/".length);
}

/**
 * Why a locked package needs setup the harness install will not run, or
 * `undefined` when none does. This is the one rule not taken from npm: an
 * install with lifecycle scripts disabled does not *reject* a package with
 * `preinstall`/`install`/`postinstall`, it installs it with its own setup
 * skipped — the failure surfaces at import time in the installed plugin
 * instead. A runtime package is pure JavaScript (ADR-0012), so the rejection
 * happens here, unless the author has named the package in
 * `allowInstallScripts` to say they have verified it runs without its script.
 *
 * `hasInstallScript` is npm-emitted lockfile metadata, written only when true.
 * It is the signal npm itself uses, not a guarantee: a hand-written lock may
 * omit it, and a package shipping a prebuilt binary with no install script is
 * not caught by it at all.
 */
function installScriptProblem(packages: Record<string, unknown>, allowed: ReadonlySet<string>): string | undefined {
  for (const [location, entry] of Object.entries(packages)) {
    if (location === "" || !object(entry) || entry["hasInstallScript"] !== true) continue;
    const name = lockedName(location);
    if (allowed.has(name)) continue;
    return `lockfile entry ${JSON.stringify(location)} needs an npm lifecycle install script, which the harness install does not run (\`npm ci --ignore-scripts\`); the package would be installed unbuilt and fail when the plugin imports it. Use a dependency that ships ready-to-run JavaScript, or add ${JSON.stringify(name)} to components.runtimePackage.allowInstallScripts once you have verified it works without its script`;
  }
  return undefined;
}

function sameDependencies(a: Record<string, string>, b: Record<string, string>): boolean {
  const keys = Object.keys(a).sort();
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((key) => Object.hasOwn(b, key) && a[key] === b[key]);
}

/**
 * Validate a runtime manifest and lockfile pair. Rules:
 *
 * - the manifest is a JSON object with a string-valued `dependencies` object
 *   and no other dependency section (`devDependencies`, `peerDependencies`,
 *   `optionalDependencies`, bundled dependencies): a runtime package is
 *   production dependencies only, and `npm ci` checks every section for sync;
 * - every dependency name is one npm accepts (`validate-npm-package-name`);
 * - the lockfile is an npm `package-lock.json` with `lockfileVersion` 2 or 3
 *   (pnpm and yarn lockfiles are not npm lockfiles and are rejected by name);
 * - the lockfile's root entry (`packages[""]`) declares exactly the manifest's
 *   dependencies, so the manifest and lockfile were generated together (this
 *   package's own rule, stricter than npm's);
 * - every manifest dependency has a `node_modules/<name>` entry with a
 *   `version` that satisfies its spec, or the manifest's `acceptDependencies`
 *   range, as arborist's own `dep-valid` decides, with the spec classified by
 *   `npm-package-arg`: a semver range or version (bare or in an `npm:` alias)
 *   under npm's loose, prerelease-excluding semantics; a dist-tag with a
 *   registry tarball `resolved`; a tarball URL whose `resolved` is exactly
 *   that URL; a git URL or hosted shorthand (`hosted-git-info` forms,
 *   `https://github.com/o/r.git` and GitLab subgroups included) whose
 *   `resolved` is a git URL of the same repository, at the same commit when
 *   the spec pins one (for a repository that is not hosted, this package's
 *   own rule), with a satisfying version for `#semver:`;
 * - every locked package's own edges (a peer replaced by a dependency of the
 *   same name, and an optional peer, aside) are locked where they resolve,
 *   a peer outside the package that needs it, and satisfy their specs under
 *   the same rules, so the lock is a complete graph and `npm ci` has nothing
 *   to re-resolve; `link:` entries are rejected;
 * - local paths, `file:`, `git+file:`, and package-manager protocols
 *   (`workspace:`, `link:`, …) are rejected outright, on any edge;
 * - no locked package declares `hasInstallScript`, unless its name is listed
 *   in `options.allowInstallScripts`. This rule is not npm's: the harness
 *   install skips lifecycle scripts rather than refusing them, so without it
 *   a package that needs setup passes `check` and fails at import time in
 *   the installed plugin.
 *
 * Flat `overrides` (`{ name: range }`) are applied to every edge the way
 * arborist applies them, a `*` override leaving each edge its own spec;
 * nested, selector, and `$ref` overrides are rejected as unmodelled, and an
 * override of a direct dependency must equal its spec (npm's rule).
 */
export function validateNpmRuntimePackage(
  manifestInput: string | Uint8Array,
  lockfileInput: string | Uint8Array,
  options: { allowInstallScripts?: readonly string[] } = {},
): NpmRuntimePackageValidation {
  try {
    const manifest = parseJson(manifestInput, "runtime package manifest is not valid JSON");
    if (!object(manifest) || !stringRecord(manifest["dependencies"])) {
      return { ok: false, error: "runtime package manifest must contain a string-valued dependencies object" };
    }
    const dependencies = manifest["dependencies"];
    for (const section of OTHER_DEPENDENCY_SECTIONS) {
      if (manifest[section] !== undefined) {
        return {
          ok: false,
          error: `runtime package manifest must declare only dependencies; remove ${section} (a projected runtime package carries production dependencies only)`,
        };
      }
    }
    const parsedOverrides = parseOverrides(manifest, dependencies);
    if (!parsedOverrides.ok) return parsedOverrides;
    for (const name of Object.keys(dependencies)) {
      const problem = packageNameProblem(name);
      if (problem !== undefined) {
        return {
          ok: false,
          error: `runtime package manifest dependency name ${JSON.stringify(name)} is not a valid npm package name: ${problem}`,
        };
      }
    }

    const lockfile = parseJson(
      lockfileInput,
      "runtime package lockfile must be an npm package-lock.json (lockfileVersion 2 or 3); pnpm and yarn lockfiles are not supported",
    );
    if (!object(lockfile)) {
      return { ok: false, error: "runtime package lockfile must contain a JSON object" };
    }
    const version = lockfile["lockfileVersion"];
    if (version !== 2 && version !== 3) {
      return {
        ok: false,
        error: `runtime package lockfile must have lockfileVersion 2 or 3 (found ${JSON.stringify(version)}); regenerate it with a current npm`,
      };
    }
    const packages = lockfile["packages"];
    if (!object(packages) || !object(packages[""])) {
      return { ok: false, error: 'runtime package lockfile must contain a packages map with a root "" entry' };
    }
    const root = packages[""];
    const rootDependencies = root["dependencies"] ?? {};
    if (!stringRecord(rootDependencies) || !sameDependencies(dependencies, rootDependencies)) {
      return {
        ok: false,
        error:
          "runtime package lockfile root dependencies do not match the manifest dependencies; regenerate the lockfile from the manifest",
      };
    }
    for (const [name, spec] of Object.entries(dependencies)) {
      const entry = packages[`node_modules/${name}`];
      const locked = object(entry) ? entry["version"] : undefined;
      if (!object(entry) || typeof locked !== "string") {
        return {
          ok: false,
          error: `runtime package lockfile does not lock dependency ${JSON.stringify(name)}; regenerate the lockfile from the manifest`,
        };
      }
      // `npm ci` refuses a lock entry that no longer satisfies the manifest
      // spec, as arborist's `dep-valid` decides.
      const problem = edgeProblem(name, spec, entry, locked, {
        packages,
        location: "",
        accept: acceptDependencies(manifest),
      });
      if (problem !== undefined) {
        return {
          ok: false,
          error: `runtime package dependency ${JSON.stringify(name)} (${JSON.stringify(spec)}) ${problem}; regenerate the lockfile from the manifest`,
        };
      }
    }
    const graphProblem = lockedGraphProblem(packages, parsedOverrides.overrides);
    if (graphProblem !== undefined) {
      return { ok: false, error: `runtime package ${graphProblem}; regenerate the lockfile from the manifest` };
    }
    // Kept out of `lockedGraphProblem`: its findings all end in "regenerate
    // the lockfile", which would be wrong advice for a package that needs a
    // script no regeneration can supply.
    const scriptProblem = installScriptProblem(packages, new Set(options.allowInstallScripts ?? []));
    if (scriptProblem !== undefined) {
      return { ok: false, error: `runtime package ${scriptProblem}` };
    }
    return {
      ok: true,
      manifest: manifest as NpmRuntimeManifest,
      lockfile: { ...lockfile, lockfileVersion: version, packages } as NpmRuntimeLockfile,
    };
  } catch (error) {
    return { ok: false, error: message(error) };
  }
}
