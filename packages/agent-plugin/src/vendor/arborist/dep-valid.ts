/**
 * npm's own check of whether a locked package satisfies the spec that
 * depends on it: `lib/dep-valid.js` of `@npmcli/arborist`, with the
 * `lib/from-path.js` it requires, built into the published package.
 *
 * Origin: `@npmcli/arborist`, ISC, at the version bundled in this package's
 * `npm-12` devDependency (the lockfile pins it). Nothing here is copied: the
 * build (`scripts/inline-vendored.mjs`) bundles the package's own two files
 * over this module's output, writes arborist's LICENSE beside them, checks
 * that the function still decides as the runtime package check relies on,
 * and fails if either file moved, grew a dependency, or changed, or if the
 * release is not the reviewed one (ADR-0050). Consumers install nothing for
 * it: the bundle takes `semver` and `npm-package-arg`, which it requires,
 * from this package's own dependencies.
 *
 * arborist has no `exports` map; its files are imported by their path in
 * node_modules, which tsc, vitest and esbuild all resolve.
 */
// @ts-expect-error arborist ships no types.
import validate from "../../../node_modules/npm-12/node_modules/@npmcli/arborist/lib/dep-valid.js";

/** The fields of an arborist `Node` that `dep-valid` reads of the package an edge resolves to. */
export interface DepValidChild {
  name: string;
  version: string;
  resolved: string | undefined;
  package: { version: string };
  isLink: boolean;
  realpath: string;
}

/** The fields of an arborist `Node` that `dep-valid` reads of the package an edge starts from. */
export interface DepValidRequestor {
  /** The requestor's key in the lockfile's `packages` map (`""` for the root). */
  location: string;
  realpath: string;
  /** The tree's root; `meta.data` is the lockfile, where a git edge's locked spec is read. */
  root: { realpath: string; meta: { data: { packages: Record<string, unknown> } } };
  edgesOut: Map<string, { name: string }>;
  installLinks: boolean;
  errors: Error[];
}

const depValidFunction = validate as (
  child: DepValidChild,
  requested: string,
  accept: string | undefined,
  requestor: DepValidRequestor,
) => unknown;

/**
 * Whether arborist holds `child` to satisfy the dependency spec `requested`
 * of `requestor`, or the range `accept` the requestor's `acceptDependencies`
 * gives the same edge.
 */
export function depValid(
  child: DepValidChild,
  requested: string,
  accept: string | undefined,
  requestor: DepValidRequestor,
): boolean {
  return Boolean(depValidFunction(child, requested, accept, requestor));
}
