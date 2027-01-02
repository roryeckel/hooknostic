# Dependencies and maintained versions

This is the inventory of version ownership. The initial catalog migration
preserves dependency requirements and installed resolutions; dependency upgrades
belong in subsequent reviewed PRs. Contribution scope remains in
[CONTRIBUTING](../CONTRIBUTING.md).

| Category | Authoritative location | Update mechanism | Verification |
| --- | --- | --- | --- |
| External workspace requirements | `pnpm-workspace.yaml`: `catalog`, `catalogs` | Renovate npm manager; package manifests reference `catalog:` | `pnpm check:dependencies`; `pnpm install --frozen-lockfile`; lint, build, test |
| Standalone example runtime | `examples/agent-plugin/runtime/package.json` and its sibling `package-lock.json` | Renovate npm manager; exact pins and a native npm lockfile, outside the pnpm workspace | Extraction comparison; `pnpm check:dependencies`; `pnpm build:examples` validates the runtime lock graph |
| pnpm | Root `package.json#packageManager` | Renovate npm manager; `pnpm/action-setup` reads the pin | `pnpm --version`; frozen install; local pack checks below |
| Supported Node floor | Root `package.json#engines.node` | Manual compatibility decision; all package declarations must agree | `pnpm check:dependencies`; normal gates and playback |
| General CI Node | `.github/node/ci/.node-version` | Renovate nodenv manager | CI matrix; `pnpm check:dependencies` checks workflow references |
| Playback Node | `.github/node/playback/.node-version` | Renovate nodenv manager; also supplies `node:<version>-bookworm` in harness-watch | All three model-free playback lanes; workflow tests |
| Node 22 compatibility | `.github/node/compatibility/.node-version` | Manual mirror of the root engine minimum, checked by `pnpm check:dependencies` | Dedicated CI build, tests and package-consumer checks exercise the declared minimum while general CI/playback use Node 24 |
| Publishing Node | `.github/node/publishing/.node-version` | Renovate nodenv manager | Release workflow tests and packing; see [release gates](releases.md) |
| GitHub Actions | `uses:` references in `.github/workflows/*.yml` | Renovate github-actions manager | Workflow tests and CI; extraction comparison |
| Renovate validation runtime | `dependency-policy.container.image` in `.github/workflows/ci.yml` | Renovate github-actions manager (container image) | Strict config validation and extraction comparison in that job |
| LiteLLM proxy | `.github/requirements/litellm.txt` | Renovate pip_requirements manager; pipx consumes the single requirement | Extraction comparison; workflow tests; optional owner-requested sidecar validation |
| Harness reference/compatibility versions | Adapter `harness` metadata and profile `validatedOn` records | Existing [harness-watch](harness-watch.md) and evidence review | `node scripts/generate-harness-support.mjs`; `node scripts/check-version-literals.mjs`; [playback](testing.md) |
| Hooknostic release versions | Workspace manifests, managed by `scripts/set-versions.mjs` | Existing human-reviewed [release flow](releases.md) | `node scripts/set-versions.mjs --check <release-version>`; release workflow tests |
| Locked resolutions | Root `pnpm-lock.yaml` and the standalone runtime's npm lockfile | Package managers after requirement changes; monthly Renovate maintenance | `pnpm dedupe --check` (root pnpm lockfile only); frozen install; lint, build, test; pack and example drift checks |
| Generated dependency manifests and bundled versions | Build outputs, including both committed example `dist` directories | Compiler regeneration, never direct bot edits | `pnpm build:examples`; existing CI artifact drift gate |
| Third-party code built into the SDK (cross-spawn's batch quoting) | The default catalog's `cross-spawn`, as the SDK's devDependency, and `REVIEWED` in `packages/sdk/scripts/inline-vendored.mjs` | Renovate npm manager, in a pull request of its own; then the [review below](#reviewing-a-cross-spawn-release), which updates `REVIEWED` | The SDK build refuses an unreviewed release; Windows batch-file tests ([ADR-0050](decisions/0050-third-party-code.md)) |
| Third-party code built into agent-plugin (arborist's `dep-valid`) | The `@npmcli/arborist` bundled in the default catalog's `npm-12` alias, as agent-plugin's devDependency, and `REVIEWED` in `packages/agent-plugin/scripts/inline-vendored.mjs` | Renovate npm manager updates `npm-12` in a pull request of its own; then the [review below](#reviewing-an-arborist-release), which updates `REVIEWED` | agent-plugin's build refuses an unreviewed bundled arborist; the runtime package check against the arborist in npm 10, 11 and 12 ([ADR-0050](decisions/0050-third-party-code.md)) |
| Upstream arborist release tracking | The default catalog's `@npmcli/arborist` pin (no manifest references it, so its tree is not installed or covered by Dependabot alerts or `pnpm audit`) | Renovate npm manager, in a pull request of its own; the [review below](#reviewing-an-arborist-release) keeps it with `REVIEWED` | agent-plugin's build refuses a pin the bundled arborist does not satisfy; check advisories directly |
| npm releases the runtime package check is tested against (and `npm-12` supplies the built-in arborist) | The default catalog's aliases `npm-10`, `npm-11`, `npm-12` (agent-plugin devDependencies) | Renovate npm manager, each held to its major line | `packages/agent-plugin/src/runtime-package.npm.test.ts` |
| Code translated from other projects (Codex's patch paths and worktree trust, OpenCode's `Wildcard.match`) | `scripts/translated-origins.json` (each origin's reviewed release, Codex's commit, and the SHA-256 of each upstream file mirrored), and one marker in each translation's provenance comment | Renovate custom regex managers, one grouped weekly pull request; then the [review below](#reviewing-a-translated-origin), which updates the hashes | `check-translated-origins.mjs`: markers offline in `pnpm test`, upstream files (`--fetch`) in the `dependency-policy` job; extraction comparison |
| Captures, fixtures, historical observations | `.capture/`, `fixtures/`, dated docs and provenance records | Historical evidence; new captures record new observations | Existing fixture replay and provenance checks; never dependency-bot upgrades |

## Catalogs and lockfiles

The default catalog holds shared external requirements. `zod4` serves core, the
MCP example and the SDK's development dependency. The SDK exports native Zod 4
Classic schemas from `zod/v4` at its `@hooknostic/sdk/schemas` subpath, with
`zod` as a required peer from the separate `zod-peer` catalog; the root entry
loads no Zod, so only consumers of the subpath need it
([ADR-0040](decisions/0040-sdk-schemas-subpath.md)). The peer stays required
because an optional one sends npm into an endless loop when a project replaces
its Zod (#240). Renovate bumps `zod4` like
any other range but replaces `zod-peer` only when a release falls outside it:
the published peer floor is a compatibility decision raised deliberately, such
as for a security fix, not on every Zod release. The published CLI also takes
`zod` from `zod-peer`, as a regular dependency. The CLI's own code, the SDK
and its Zod included, is inlined into its bundle, so that dependency exists for
generated artifacts. A shim's SDK schemas take Zod from the CLI's install when
the SDK reaches no Zod in the project, silently, or reaches one outside the
SDK's peer range. A project that installs the CLI beside the SDK normally
reaches the CLI's Zod. Reaching none happens when the project's tree provides
no Zod for the SDK to reach, as an SDK-only project can when its package
manager does not install the peer, and as Yarn's Plug'n'Play does when the
project declares no Zod, since its peers come from the project.
Reaching a Zod outside the range, including any Zod 3.24 or older, which has
no `zod/v4`, reports HN109.
Sharing the catalog keeps that dependency equal to the peer range, so the copy
it supplies always satisfies it. When the project's
Zod satisfies the range, the SDK and the project's own code share that one
installed copy. This follows the [upstream peer dependency guidance](https://zod.dev/library-authors#how-to-configure-peer-dependencies)
and lets schema types resolve against the consumer's instance. Zod 3 peers and
V3 schema composition are no longer supported. See the
[Zod 4 upgrading guide](upgrading/zod-4.md) for this breaking change.
`semver-runtime` preserves the library
and CLI requirement, while `semver-tooling` preserves the root tooling's higher
minimum. Their names encode intentional differences, even when a lockfile
resolves the two semver requirements to the same package. Renovate retains each
named catalog's major line. Moving consumers between catalogs or changing those
lines is a separate manual migration.

Renovate also keeps `@types/node` on 22.x, the oldest supported Node major, so
type checking rejects APIs unavailable on that runtime. Updates within 22.x
retain the normal npm update schedule; moving to another declaration major
requires a manual compatibility decision.

Type checking and declaration emission use TypeScript 7 through the
`@typescript/native` npm alias. Tools that consume the compiler API, including
typescript-eslint, resolve `typescript` to Microsoft's `@typescript/typescript6`
compatibility package. Its transitive `@typescript/old` alias is constrained by a
workspace override to TypeScript 6.0, the supported linter API line; Renovate
retains that line. Both catalog aliases and the override are compared against
Renovate's extracted target package and version range.

Since typescript-eslint 8.73.0, `@typescript-eslint/typescript-estree` declares
`@typescript/native` as an optional peer, so pnpm links the workspace's
`@typescript/native` alias (TypeScript 7.0.2) into it alongside the TS 6.0 API.
The link is dormant: typescript-estree loads it only when
`projectService.EXPERIMENTAL_backend: 'tsgo'` is configured, which this
repository does not do. Configuring it would throw, because that backend
requires TypeScript 7.1 or later (the peer range starts at a 7.1 prerelease).
The same range makes `pnpm install` warn about peer issues; `pnpm peers check`
lists it as an unmet `@typescript/native` peer, which is expected until the
catalog reaches TypeScript 7.1.

An override may instead reference a catalog (`catalog:` or `catalog:<name>`), as
the lint tooling's `minimatch` overrides did until 2026-11-23 (see the dated
record below). It then follows the catalog entry Renovate maintains. Renovate
extracts such an override as a versionless `catalog:` reference and skips it,
as it does for manifest
catalog references, so `pnpm check:dependencies` does not expect it in the
extraction. Instead, the check fails unless the override's target package has an
entry in the named catalog.

The standalone runtime pair formerly named `runtime.package.json` and
`runtime.package-lock.json` now lives under `examples/agent-plugin/runtime/`
using npm's standard filenames, so Renovate can update both requirements and
their lockfile. Its exact pins are preserved during migration. This installable
package uses native npm requirements, independently of the example's pnpm
development dependencies; it cannot ship `catalog:` references. Its Zod major
line is also retained. These are maintained source inputs, distinct from the
generated manifests under `dist/`, which remain excluded from direct bot edits.

`catalog:` and `workspace:` are authoring references. `pnpm pack` rewrites both
to distributable requirements. Never use `npm pack` here. A lockfile records
resolved versions, peer combinations, and integrity hashes; moving a requirement
into a catalog changes importer specifiers and adds catalog records without
requiring a new resolution. Compare every old requirement after dereferencing
catalogs, every importer resolution, and the entire `packages` and `snapshots`
maps when reviewing a migration. Do not delete the lockfile during that step.

A lockfile can also keep a resolution that a wider range already satisfies,
leaving a second version of one package. Duplicates are not cosmetic here: the
example bundles inline every reachable copy, so a grouped catalog bump that
widens a requirement can add a complete extra copy, and a notices entry, to the
committed artifacts without changing any manifest. The `dependency-policy` job
therefore runs `pnpm dedupe --check --lockfile-only` after the frozen install.
Renovate runs `pnpm dedupe` itself when it regenerates `pnpm-lock.yaml`
(`postUpdateOptions: ["pnpmDedupe"]`), so its PRs should arrive deduplicated.
`ERR_PNPM_DEDUPE_CHECK_ISSUES` means pnpm's own dedupe would rewrite the
lockfile: on a human branch, run `pnpm dedupe --lockfile-only`, commit the
result, and regenerate the examples. On a `renovate/` branch, investigate why
Renovate's dedupe did not produce a clean lockfile instead of pushing there. Any other nonzero status is operational — registry access,
configuration, or the release-age policy — and is not a dedupe finding. The
check compares the lockfile pnpm's dedupe would produce, so it applies to the
root pnpm lockfile only and says nothing about the standalone runtime's npm
lockfile. Intentional duplicates — the TypeScript compiler and its API line,
or packages whose ranges do not overlap —
are not reported.

### Zod security migration: 2026-11-12

[Dependabot alert #31](https://github.com/roryeckel/hooknostic/security/dependabot/31)
flags the complete Zod 3.25.76 package, which also ships an affected V4 entry point.
The [upstream fix](https://github.com/colinhacks/zod/commit/a0ebf970f2d752e5f58527cd2942ff48be4f46bd)
rejects oversized V4 collections before parsing their elements. All workspace
users now share the patched `^4.6.7` catalog, removing the old package from the
repository lockfile. Exported SDK schemas migrate to native V4 as an explicit
SDK breaking change; no V3 compatibility entry point remains in runtime code.
This does not add collection limits to Hooknostic's inputs.

Regression tests check native V4 composition and errors, and exercise the patched
array bounds. The old dependency visits all eight invalid elements before
reporting the bound; the patched dependency visits none. The Node compatibility
CI job runs `node scripts/check-sdk-zod-peers.mjs` after building: it packs the
SDK and installs an isolated consumer at the V4 peer floor, then checks TypeScript
composition and runtime error identity. It also packs the CLI and builds an npm
project, installed with `legacy-peer-deps`, that inherits a hoisted `zod@3.25.76`
from another dependency. The artifact must carry the CLI's in-range Zod, and
`check` and `build` must warn HN109. Next it installs the packed CLI and SDK
together with npm and adds `zod@3.23.8`, which npm must refuse with a clean
`ERESOLVE` rather than loop (#240). It then installs a pnpm project that
declares `zod@3.24.4`, which pnpm links as the SDK's peer although that
release has no `zod/v4`, and requires the same of it, with HN109 naming the
linked Zod's store path. Its pnpm consumers carry the repository's
`packageManager`, so they install with the pinned pnpm rather than a global one.
The version derives from `zod-peer`; this check needs registry access and
disables dependency install scripts.

### Minimatch lint-tooling override: 2026-11-13

[Dependabot alert #33](https://github.com/roryeckel/hooknostic/security/dependabot/33)
([GHSA-g3hv-75wg-m249](https://github.com/advisories/GHSA-g3hv-75wg-m249),
globparts amplification DoS) affects minimatch `>=7.0.0 <11.0.1`. The product
packages already used `minimatch` 11 through the default catalog. The lockfile
still kept `minimatch@10.2.6`, used only by development lint tooling:
`eslint@10.14.0` (`^10.2.6`), `@eslint/config-array@0.23.5` (`^10.2.4`) and
`@typescript-eslint/typescript-estree@8.72.2` (`^10.2.2`). Those were the latest
releases of each, and the 10.x line has no patched release.

Three scoped overrides in `pnpm-workspace.yaml` (`eslint>minimatch`,
`@eslint/config-array>minimatch` and
`@typescript-eslint/typescript-estree>minimatch`) set each package's
minimatch requirement to `catalog:`. Only these three parents move; nothing else
requests minimatch 10. Through the catalog, the lint tooling shares the product's
patched `minimatch` resolution, so the lockfile keeps one copy and the dedupe
check stays clean. A future catalog bump moves both together, and the lint gate
validates the result. No generated example changes, because lint tooling is not
bundled.

Compatibility evidence:

- The [11.0 changelog](https://github.com/isaacs/minimatch/blob/main/changelog.md)
  removes `makeRe()`, `Minimatch#regexp`, `AST`, `debug`, `matchOne()`,
  `slashSplit()`, `levelTwoFileOptimize()` and `maxExtglobRecursion`. The installed
  consumers use none of them. ESLint and config-array construct `Minimatch` with
  `dot` (config-array also with `flipNegate`), and then call `match(path)`,
  `match(path, true)` (partial) and read `pattern`. typescript-estree calls
  `minimatch(path, pattern, { dot: true })` for `allowDefaultProject`. All of
  these remain in 11.x, which still ships CommonJS and ESM entry points.
- minimatch 11 requires Node `20 || >=22`, which covers the supported
  `^22.22.2 || ^24.15.0 || >=26.0.0` range.
- Under the override, ESLint still reports a deliberate violation in a linted
  file. It still ignores a file matched by `fixtures/**`, both when named
  directly and during a full-tree run. A `files` glob (`scripts/**/*.mjs`) still
  applies its globals: the same `process` reference outside that glob reports
  `no-undef`. This repository does not configure `projectService`, so lint does
  not reach typescript-estree's call. A direct call through its resolution
  matched the expected paths, including dot directories.
- Renovate 44.235.1's local extraction reports each override with
  `currentValue: "catalog:"` and `skipReason: "unspecified-version"`. Before
  `check-dependencies.mjs` learned catalog overrides, that real extraction failed
  the comparison with `Missing extracted dependency`.

Regression tests check that catalog overrides resolve through the catalog, that
the captured extraction passes, and that an unresolvable catalog override fails.
A separate test fails if the lockfile resolves any minimatch below 11.0.1.

Removal, 2026-11-23: all three parents now declare a patched minimatch 11
requirement themselves: `eslint@10.15.0` (`^11.0.5`),
`@eslint/config-array@0.23.6` (`^11.0.5`) and
`@typescript-eslint/typescript-estree@8.73.0` (`^11.0.1`). The overrides were
removed together. The lockfile lost only its three override records: every
consumer still resolves the catalog's `minimatch@11.0.9`, `pnpm why minimatch -r`
reports one version, and `pnpm dedupe --check --lockfile-only` and
`pnpm check:dependencies` pass. The lockfile test that rejects any minimatch
below 11.0.1 stays. The catalog-override support in `check-dependencies.mjs`
also stays, its tests now injecting a synthetic override, since no workspace
override references a catalog any more.

Monthly lockfile maintenance intentionally refreshes transitive resolutions
within the declared ranges in both lockfiles. The example plugin's generated `package-lock.json`
belongs to its generated native output, and must be reviewed as part of the
artifact diff. Bundled license notices and manifests are generated too.
Historical version strings describe what was observed at the time; updating
them would falsify the evidence. Renovate excludes captures, fixtures, docs,
all `dist` directories, and generated `examples/*/com.*` trees. Its enabled
managers do not edit adapter TypeScript metadata or release-version fields.

### Minimatch security floor and CLI notices: 2027-01-01

[Security PR #515](https://github.com/roryeckel/hooknostic/pull/515) (`0f446172`)
resolved 11.0.25 and [lockfile maintenance #516](https://github.com/roryeckel/hooknostic/pull/516)
(`8971dd4e`) resolved 11.0.31. Both passed `pnpm audit` at review time, but
upstream [GHSA-58cg-cf7x-xrp8](https://github.com/isaacs/minimatch/security/advisories/GHSA-58cg-cf7x-xrp8)
lists both as affected and 11.0.33 as patched. The catalog now requires
`^11.0.33` so `pnpm pack` carries the patched minimum into
`@hooknostic/agent-plugin`, whose consumers resolve their own dependencies.
The dependency test checks both that minimum and every minimatch resolution
in the workspace lockfile.

Both proposed versions prebundle the matcher's dependencies in their default
entry. On each PR the built CLI lost the notices for
`@isaacs/nonrecursive-glob-match`, `brace-expansion` and `balanced-match`.
The plugin loader and core now import the public `minimatch/raw` entry so
esbuild sees the installed dependencies and the [notice collector](decisions/0050-third-party-code.md)
can attribute their code. The CLI package test checks the resulting notices.

## Reviewed update policy

Use the free [Mend-hosted Renovate GitHub app](https://docs.renovatebot.com/mend-hosted/).
`renovate.json` permits routine updates Mondays, 06:00–11:59 America/Chicago.
The app's own run timing determines when it visits that window. Non-major npm
updates share one PR, except cross-spawn, the `@npmcli/arborist` tracking pin
and `npm-12`, which each get a PR of their own for the review gates described
below; non-major Node, pnpm, Actions, validator image, and LiteLLM updates
share a CI/tooling PR. Major upgrades get individual PRs only after
Dependency Dashboard approval. Named catalog major lines and the Node engine
floor remain manual. Automerge is disabled, including for security fixes.

Lockfile maintenance runs monthly on day 1, 06:00–11:59 in the same timezone.
Vulnerability-fix PRs can bypass the routine window and dashboard approval;
enable GitHub dependency graph and vulnerability alerts for this integration.
See Renovate's [security update behavior](https://docs.renovatebot.com/configuration-options/#vulnerabilityalerts).
Humans review and merge every update, after all required checks pass.

Any change that adds or replaces a dependency — including a devDependency or
one used only at build time — is held to the same floor before commit: the
resulting lockfiles must report no open advisory — `pnpm audit` over
`pnpm-lock.yaml`, and `npm audit` in `examples/agent-plugin/runtime` when its
npm lockfile changes — transitive packages included, and
`pnpm why <package> -r` shows what pulls a package in. When a parent's
declared range cannot reach a patched release, do not force an incompatible
major into it; prefer a different dependency or an existing pinned source
that provides the reviewed code without resolving the affected tree, or scope
a catalog-backed override only after reviewing every consumer's use of the
patched major and record the evidence in a dated section below (see the
2026-11-13 minimatch and 2026-12-19 tar records). The `dependency-upgrades`
skill carries the checklist.

The CI `dependency-policy` job validates the configuration and performs a real
Renovate extraction dry run. `scripts/check-dependencies.mjs` compares that
extraction with every catalog, standalone runtime requirement, pnpm pin, Node
file, Action/container reference, LiteLLM requirement, and translated-code
origin marker. Missing or unexpectedly extracted dependencies fail
the check. Embedded Node, pnpm, or LiteLLM pins and disconnected tooling files
also fail the ownership check. The job then compares the upstream files the
translated code mirrors with their reviewed hashes
([reviewing a translated origin](#reviewing-a-translated-origin)).

The hosted app upgrades independently of the CI image. Enable the dashboard with
the built-in [`:dependencyDashboard` preset](https://docs.renovatebot.com/presets-default/#dependencydashboard), which each runtime resolves using its
own supported schema. A direct boolean needs migration in newer validators; a
direct `{ "enabled": true }` object is rejected by older hosted runtimes
([#169](https://github.com/roryeckel/hooknostic/issues/169)).
The `renovate-compatibility` CI job runs strict validation against a fixed older
schema baseline, alongside the maintained current validator in `dependency-policy`.
Its image is deliberately excluded from Renovate updates; it is not a claim about
the hosted app's exact version. After a configuration change lands, confirm that
the hosted app processes the default branch and clears any configuration issue;
local validation alone does not establish that hosted processing succeeded.

To reproduce using the Renovate CLI version from CI (install it in a scratch
directory, with its supported Node runtime; it is not a workspace dependency):

```bash
renovate-config-validator --strict renovate.json
LOG_LEVEL=warn LOG_FILE_LEVEL=debug LOG_FILE=/tmp/renovate-extraction.ndjson \
  renovate --platform=local --dry-run=extract --require-config=required --onboarding=false
node scripts/check-dependencies.mjs /tmp/renovate-extraction.ndjson
```

Use a fresh log file. Run from the repository root after installation, with new
dependency files added to Git so they appear in Renovate's file inventory. The
token-free local extraction discovers Action references but reports that GitHub
lookups require a token; it neither looks up upgrades nor opens PRs. The hosted
app supplies that token. See [Renovate local dry runs](https://docs.renovatebot.com/modules/platform/local/).

### Reviewing a cross-spawn release

cross-spawn is built into the SDK, where `runProcess` quotes a batch file's
path and arguments with its `src/util/escape.js` and refuses what its
`src/util/validate.js` refuses, and it starts every server a generated MCP
launcher runs ([ADR-0050](decisions/0050-third-party-code.md)). When
cross-spawn publishes a security advisory or a new version, someone reviews
**all of `runProcess` and the launcher** against it, not only the quoting.
An earlier fix reached the quoting and left a copy behind, and a flaw in any
step alters what reaches the program as surely as one in the quoting:

1. Read the advisory and every release note since the reviewed version, and
   diff the package: `src/index.js`, `src/parse.js`, `src/util/escape.js`,
   `src/util/validate.js`, `src/util/command.js` (the lookup) and
   `src/util/shebang.js`. These download tarballs; never run them.
2. For each change, decide whether `runProcess` has the same exposure in its
   own code: program lookup (`resolveWindowsCommand`), batch-file
   recognition, how cmd.exe is started (`commandInterpreter`, the switches,
   the outer quotes, `windowsVerbatimArguments`), the refusals, and the
   quoting. Its lookup, switches and own refusals differ from cross-spawn's on
   purpose ("Windows batch-file quoting", below); a change there may still
   need the same fix in a different form.
3. For the launcher, which uses cross-spawn whole, decide whether
   `LAUNCHER_CROSS_SPAWN_FLOOR` (8.0.0) must rise so that no launcher is built
   on the flawed release, and whether the launcher's own words for what
   cross-spawn refuses or cannot look up still match what it throws.
   `LAUNCHER_CROSS_SPAWN_CEILING` (9.0.0) rises only with such a review of the
   launcher against the new major.
4. Update `REVIEWED` in `packages/sdk/scripts/inline-vendored.mjs` to the new
   version and the SHA-256 of each file it lists; the SDK build refuses the
   release until then. If the build's vectors then fail, cross-spawn changed
   what `runProcess` relies on: work out why before changing a vector. If
   cross-spawn moved what the SDK takes to another file, list that file.
5. Run the Windows batch-file tests with a few seeds and more cases
   (`HOOKNOSTIC_QUOTING_SEED`, `HOOKNOSTIC_QUOTING_CASES`; see
   `packages/testkit/src/batch-file-cases.ts`), and record the review in a
   dated section below.

Renovate keeps cross-spawn out of the grouped non-major pull request and puts
the rule above in the body of its own, so that the review does not hold the
other updates; releases that arrive between its runs can share one pull
request. That pull request fails CI until `REVIEWED` changes, and its branch
cannot take a commit (Renovate discards one; see the dependency-upgrades
skill). So the review lands as one pull request to `master` that carries both
the bump (the catalog entry and `pnpm-lock.yaml`, deduplicated with
`pnpm dedupe --lockfile-only` as a human branch must be) and the new `REVIEWED`,
with any fix the review calls for. Renovate then finds the update already on
`master` and closes its own pull request. A major also needs Dependency
Dashboard approval and a decision on how to build it in, as 8.0.0 did (the
dated record "cross-spawn 8 built in", below).

### Reviewing an arborist release

agent-plugin builds in arborist's `lib/dep-valid.js` and the `lib/from-path.js`
it requires, and the runtime package check (`validateNpmRuntimePackage`,
ADR-0012) takes every verdict on whether a lock entry satisfies its spec from
them. The bundle hands them agent-plugin's own `semver` and `npm-package-arg`,
so a consumer installs no arborist. The source is the `@npmcli/arborist` copy
bundled inside the `npm-12` devDependency (10.0.5 in npm 12.2.3), not a
separate `@npmcli/arborist` dependency: that package's `pacote` tree resolved a
vulnerable tar 7.x (2026-12-19 record). The default catalog keeps an
`@npmcli/arborist` pin that no manifest references, so Renovate still tracks
upstream arborist releases without installing its tree; the build refuses a
bundled arborist whose version does not satisfy that pin. The pin is not
resolved in either lockfile, so GitHub Dependabot alerts and `pnpm audit` do
not cover arborist itself: check `@npmcli/arborist` security advisories
directly when this source or `npm-12` changes, and treat an advisory as a
release review. When `@npmcli/arborist` publishes a release or advisory, or
`npm-12` bundles a different arborist release:

1. Diff the two files, and arborist's declared `semver` and
   `npm-package-arg` ranges, against the reviewed version (`npm diff
   --diff=@npmcli/arborist@<reviewed> --diff=@npmcli/arborist@<new>`, or against
   the copy bundled in a candidate `npm-12` tarball; never run the tarballs).
2. For each change, decide whether the check's own code around it still
   holds: the requestor and lock entry it builds (`arboristAccepts`, including
   how `npm ci` normalizes an entry with `optionalDependencies`), the wording
   of each refusal (`rejectionReason`), the spec policy and the graph walk.
3. Update `REVIEWED` in `packages/agent-plugin/scripts/inline-vendored.mjs`
   to the new version and each file's SHA-256; the build refuses the release
   until then. If the build's vectors fail, arborist changed a verdict the
   check relies on: work out why before changing a vector.
4. Run `packages/agent-plugin/src/runtime-package.npm.test.ts`, which loads
   each case with the arborist inside npm 10, 11 and 12, and record the review
   in a dated section below.

As with cross-spawn, Renovate opens the `@npmcli/arborist` catalog-pin pull
request and `npm-12`'s pull request on their own, each with its review note in
the body. A pin update fails until `npm-12` bundles a release that satisfies
it, and a new bundled arborist fails until `REVIEWED` changes; neither branch
can take a commit (see the dependency-upgrades skill). The default is one
reviewed pull request to `master` carrying the catalog pin (when it changed),
the `npm-12` bump, the deduplicated lockfile and the new `REVIEWED`; Renovate
then closes its own pull requests. When the existing catalog pin already
accepts the new bundled release (a minor or patch within its range), landing
the `npm-12` bump and `REVIEWED` first is also valid; the pin's pull request
then needs no second `REVIEWED` update. When the new bundled release lies
outside the existing pin range (a new major), the pin, host bump and `REVIEWED`
must land together or the pin gate refuses the bundled version. Record the
review in a dated section below. The `npm-10` and `npm-11` releases the check
is tested against ride the grouped non-major pull request: if a new npm's
arborist decides a case differently, `runtime-package.npm.test.ts` fails
there, and the check needs the same review before the bump lands.

### Reviewing a translated origin

Codex's patch-path parser (`parsePatchPaths`) and worktree trust
(`linkedWorktree`) are translated from Rust, and OpenCode's `Wildcard.match`
is copied into generated plugins, because neither project publishes a package
they could come from (ADR-0050 point 3). `scripts/translated-origins.json`
records, for each origin, the release it was last reviewed at (and for Codex
the commit its tag names), and the SHA-256 of every upstream file the
translation mirrors at that release. Each translation's provenance comment
carries the same release once, as its marker. This is a fact about the
source, not about which harness builds work: those stay in the adapters'
`validatedOn` records (ADR-0008).

Renovate's custom regex managers update the record and the markers together,
in one weekly pull request: Codex through its plain `rust-vX.Y.Z` tags with
the full commit (prereleases and other tag families are not offered), and
OpenCode through the `opencode-ai` npm package, held below 2 because the copy
serves the 1.x adapter family. The `dependency-policy` job then runs
`node scripts/check-translated-origins.mjs --fetch`, which reads each listed
file at the new release:

- if none changed, it passes, and merging the pull request records that the
  translations still mirror their origins at that release;
- if any changed, it fails, naming each file and where to read it. Review the
  translation against the new file: change it if the behaviour it mirrors
  changed, or record why it still matches; then record the file's new SHA-256
  in `scripts/translated-origins.json`, and land that with the bump, as one
  pull request to `master` (a `renovate/` branch cannot take the commit), with
  a dated section below. If the translation now depends on another upstream
  file, add it to the record.

The offline half of the check, in `pnpm test`, fails when a translation's
marker disagrees with the record or when a translation names a second release
of its origin, which Renovate's bump would miss.

## Artifact refresh

pnpm installs enforce a 24-hour minimum release age (`minimumReleaseAge: 1440`).
Renovate's npm datasource uses the same one-day wait, requires release timestamps,
and filters pending releases before routine branch creation. Its PyPI datasource
(the LiteLLM requirement) has the same rule, although no install guard backs it.
Renovate adds its default 30-minute `minimumReleaseAgeBuffer` to both, so a
release becomes eligible 24.5 hours after its timestamp. The install guard
still applies to transitive dependencies and lockfile maintenance; Renovate's
direct-update check does not replace it. A companion dependency published later
can therefore still delay a frozen install.

Requesting an update through a Dependency Dashboard checkbox can override
Renovate's wait. If CI reports `ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION`, leave the
install guard intact and retry after the newest rejected package is 24 hours old.
Rerun both the failed CI prerequisite and artifact-generation workflow at the
unchanged PR head; if the writer pushes a successor, let its new CI run finish.
Do not interpret this install failure as proof of the dirty-artifact path.
See [Renovate's release-age behavior](https://docs.renovatebot.com/key-concepts/minimum-release-age/).

Run `pnpm build:examples` at the repository root. The command builds the workspace
and invokes both example builds **from the repository root**. It first removes
each output directory so outputs that are no longer emitted become deletions.
It moves each generated build report to `dist/hooknostic-build.json`, keeping
the complete committed result inside the same two output directories. Direct
CLI builds still write their report at the usual config-root location.
The regular CI drift gate uses this same command and still checks new files,
modified files, and deletions.

`renovate-artifacts.yml` runs only for same-repository PRs authored by
`renovate[bot]` on `renovate/` branches. It checks out the exact PR head without
persisted credentials, installs dependencies, generates the examples with a
read-only workflow token, and uploads one JSON manifest containing the PR number,
originating SHA, and complete file contents, including hidden files.

`renovate-artifacts-apply.yml` runs from the default branch on successful
generation. It checks the workflow ID and path, event, repository, successful
generation job, associated PR, bot author, branch, and current head. It reads
one bounded JSON member from the downloaded ZIP without extracting paths or
executing downloaded content. It never checks out or installs code from the PR.

The writer permits only regular files beneath `examples/rewrite-shell/dist/`
and `examples/agent-plugin/dist/`. It rejects traversal, absolute paths,
backslashes, control characters, duplicate/conflicting paths, symlinks, and
gitlinks. A complete snapshot permits additions and deletions. Git blob hashes
avoid commits when bytes match. GitHub's atomic `expectedHeadOid` check prevents
overwriting a newer push; stale heads, closed PRs, and superseded attempts are
skipped. A newer run regenerates from the new head.

The dedicated token makes the resulting commit trigger normal PR checks. That
commit must pass the existing artifact drift gate before human merging. The
next generation run should be a no-op, ending the refresh cycle.

CI first runs a five-minute-bounded artifact readiness job for these same-repository
Renovate PRs. It rebuilds the examples on the PR merge checkout before starting
the full validation matrix. Changed, deleted, or new generated files fail
readiness, so the intermediate commit never starts the full matrix. The existing
artifact writer pushes a refresh; that successor goes through readiness and the
full matrix. An already reproducible update proceeds without waiting for the
writer's no-op run. Build, install, and Git errors fail closed.

`examples/local-project` is outside both the writer and readiness, which compare
only the two `dist` directories. It also commits the bundled runtimes, so an
update that changes them passes readiness (after the writer's refresh) and then
fails each **lint + typecheck + test** job at **Committed example artifacts are
reproducible**, which lists the changed `examples/local-project` files. Do not
push the regenerated files onto the `renovate/` branch: a commit by the author
in `gitIgnoredAuthors` is discarded at Renovate's next rebase, and a commit by
anyone else stops Renovate from updating the branch. Do not reproduce the bump
on a human branch either. Hold the bot PR, and land a separately reviewed
prerequisite on `master` that lets automation produce those files: extend
generation and the writer's narrowly scoped allowlist (and readiness) to
`examples/local-project`. Then request Renovate's rebase, and let the writer
refresh the new head.

An initial red readiness check is expected when artifacts need refreshing. If
no successor arrives, inspect **Renovate artifacts** and **Apply Renovate artifacts**
for failures or stale-head skips. A merge-base change can also cause reproducibility
failure; rebase the PR and regenerate rather than accepting skipped matrix jobs.
Require **Renovate artifact readiness** alongside the matrix checks in branch
protection: skipped jobs alone are not evidence of validation.

Human PRs (including forks and human-authored `renovate/` branches) and pushes to
`master` skip readiness and retain the full matrix. Release drafting still waits
for CI on its exact target commit. This change reduces artifact-refresh fan-out;
it does not deduplicate merges, separate Renovate updates, or later rebases.
Plan their runner costs before merging. No write token is used by the readiness
job, and the credentialed artifact writer remains unchanged.

## Verification and rollout

Run `pnpm lint`, `pnpm format:check`, `pnpm build`, and `pnpm test`, recording each exit code
separately. Run all three `HOOKNOSTIC_PLAYBACK=<harness>` lanes as described in
[testing.md](testing.md), regenerate the harness-support page, check version
literals, and run `pnpm build:examples`. No paid smoke tests or local publishing
are part of dependency-update validation. Regression tests cover engine drift,
extraction omissions, changed/no-op/deleted outputs, stale heads, foreign PRs,
and disallowed paths; demonstrate failure against a corresponding mutant when
adding or changing these tests.

After building, inspect all three local distributable tarballs:

```bash
mkdir -p /tmp/hooknostic-packs
pnpm --filter @hooknostic/agent-plugin exec pnpm pack --pack-destination /tmp/hooknostic-packs
pnpm --filter @hooknostic/sdk exec pnpm pack --pack-destination /tmp/hooknostic-packs
pnpm --filter hooknostic exec pnpm pack --pack-destination /tmp/hooknostic-packs
```

Read each `package/package.json` inside those tarballs and verify no dependency
section retains a `catalog:` or `workspace:` reference. See
[packaging](publishing.md) for local consumer installation checks.

The hosted rollout requires these owner actions and checks; the dated records below track completion:

1. Merge the migration and workflow configuration without dependency upgrades.
2. Create `RENOVATE_ARTIFACTS_PAT`: a dedicated fine-grained PAT restricted to
   this repository, with **Contents: read/write** and **Pull requests: read/write**.
   Store it as a repository Actions secret; use an expiry and rotation owner.
   No Actions-write or workflow-write permission is needed. The ordinary
   read-only `GITHUB_TOKEN` reads run metadata and artifacts.
3. Set `gitIgnoredAuthors` in `renovate.json` to the exact Git author email of
   that credential's account (prefer a dedicated automation account). GitHub
   attributes GraphQL commits to the token owner. This lets Renovate rebase
   after a refresh; otherwise it treats that commit as a human modification.
   See [Renovate's author setting](https://docs.renovatebot.com/configuration-options/#gitignoredauthors).
4. Install/activate the hosted Renovate app for **this repository only**, after
   the configuration is merged. Enable the dashboard and vulnerability alerts;
   retain branch protection and human merging. No app installation or secret
   creation is performed by adding these files.
5. Review the first dashboard: confirm every maintained category appears,
   evidence and release versions are absent, majors await approval, and named
   catalog lines remain distinct. Review the first grouped PRs and monthly
   maintenance PR when available. Confirm a generated artifact commit triggers
   normal checks, passes the drift gate, and is followed by a no-op refresh.
   Exercise a rebase and verify stale results are skipped. Only then mark the
   hosted rollout complete.

### Hosted audit: 2026-10-03

At this audit, the hosted workflows were operational. Rollout remained **pending** on the
owner settings below; successful runs do not establish that those settings are
enforced.

Verified against the dashboard, PR history, and individual job logs:

- [Dependency Dashboard #18](https://github.com/roryeckel/hooknostic/issues/18)
  lists the workspace catalogs, standalone runtime, pnpm, all three Node files,
  Actions and the validator container, and LiteLLM. Majors await approval, and
  the Zod and semver catalog entries remain distinct. The grouped
  [npm PR #27](https://github.com/roryeckel/hooknostic/pull/27),
  [CI/tooling PR #46](https://github.com/roryeckel/hooknostic/pull/46), and
  [monthly maintenance PR #57](https://github.com/roryeckel/hooknostic/pull/57)
  have been reviewed and merged.
- For #57, the [writer run](https://github.com/roryeckel/hooknostic/actions/runs/36890629447)
  logged `committed example artifacts`. The resulting commit triggered
  [CI](https://github.com/roryeckel/hooknostic/actions/runs/36890668345): readiness,
  the full matrix, dependency extraction, and the example drift gates all passed.
  The [follow-up writer](https://github.com/roryeckel/hooknostic/actions/runs/36890784737)
  logged `no changes`.
- [Maintenance PR #19](https://github.com/roryeckel/hooknostic/pull/19) records a
  Renovate force-push at 2026-09-24 03:13:41 UTC, replacing the artifact-refresh
  head `393c1b9` with rebased bot commit `a069714`. The
  [new writer](https://github.com/roryeckel/hooknostic/actions/runs/35950644695)
  committed refreshed artifacts, and its
  [follow-up](https://github.com/roryeckel/hooknostic/actions/runs/35950735936)
  logged `no changes`. This verifies that the configured ignored author permits
  Renovate to rebase after a refresh.
- An earlier [queued writer](https://github.com/roryeckel/hooknostic/actions/runs/35943844404)
  logged `stale head or closed PR` at 2026-09-24 01:49:11 UTC. The
  lock-maintenance branch had advanced and #19 remained open until 03:53:17 UTC.
  The hosted skip path has therefore been observed; the existing regression
  tests cover the additional stale-attempt and atomic-write race cases.
- The dependency graph is available, vulnerability alerts are enabled, and the
  `RENOVATE_ARTIFACTS_PAT` repository secret exists. The generated commit's author
  email matches `gitIgnoredAuthors`.

Remaining owner checks at that audit:

1. Protect `master` with required checks, including **Renovate artifact
   readiness** alongside the existing matrix. At audit time, the branch
   protection API reported `Branch not protected`, and the applicable branch
   rules API returned no rules. Human merging remains the configured policy,
   but required-check enforcement is not yet installed.
2. Confirm that the dedicated PAT has only the repository and permissions
   specified above, with a recorded expiry and rotation owner. Secret metadata
   and successful writer runs cannot establish its full permission scope or
   lifecycle.
3. Confirm that the hosted app's installation is restricted to the intended
   repository. Dashboard and PR activity prove activation here, but do not prove
   the installation's access to other repositories.

### Hosted rollout completion: 2026-10-04

Rollout is **complete with an owner-approved no-expiry exception**.

- `master` now requires all 13 checks from the CI workflow, including
  **Renovate artifact readiness**, with GitHub Actions as their required source.
  Protection applies to administrators, requires the branch to be current, and
  disallows force pushes and deletion. PRs require no additional approving
  reviewer, so the single-maintainer review flow remains usable.
- The Renovate installation settings show **Only select repositories**, with
  this repository as the sole selection.
- The owner confirmed that `HARNESS_WATCH_PAT` and `RENOVATE_ARTIFACTS_PAT`
  contain the same fine-grained credential. Its settings grant only this
  repository, metadata read access, and Contents/Pull requests read/write;
  there are no user, Actions-write, or workflow-write permissions.
- The credential has no expiration. The owner explicitly accepted that
  exception on this date and owns rotation. Any future rotation must replace
  both repository secrets together before either automation runs again.

The preceding audit remains the historical record of the missing settings.
Repository protection and token settings can change independently of these
files; recheck them during later operational audits.

### Routine update validation: 2026-10-04

The first routine updates after protection was enabled exercised both artifact
paths against the required CI matrix:

- [CI/tooling PR #64](https://github.com/roryeckel/hooknostic/pull/64) passed
  generation and readiness without changing generated bytes. The successful
  [writer run](https://github.com/roryeckel/hooknostic/actions/runs/37181129143)
  returned `no changes`; all 13 required checks passed before merge.
- [npm PR #65](https://github.com/roryeckel/hooknostic/pull/65) changed the MCP
  example dependency. Its initial readiness run rejected stale generated files
  and skipped the remaining validation jobs. The
  [writer run](https://github.com/roryeckel/hooknostic/actions/runs/37181471351)
  committed regenerated examples in `22fe70a`; the successor head passed
  readiness and the full required matrix. The
  [next writer run](https://github.com/roryeckel/hooknostic/actions/runs/37181529998)
  returned `no changes`, confirming that regeneration stopped after one commit.

- [Lockfile-maintenance PR #67](https://github.com/roryeckel/hooknostic/pull/67)
  refreshed three transitive tooling dependencies without changing requirements
  or generated examples. All 13 required checks passed before merge.

All three PRs were merged at their validated heads. These runs used the hosted
Renovate app and the configured shared PAT; credential values were not read.

### Compatibility trials: 2026-10-04

The owner retained the declared `>=22.13.0` Node support range. These isolated
Windows probes distinguish direct upgrades from compatibility work:

| Candidate | Observed result | Decision |
| --- | --- | --- |
| TypeScript 7.0.2 with typescript-eslint 8.71.0 | Install succeeded with a peer warning; `pnpm lint` exited 2 because typescript-eslint rejects the missing TS 7 compiler API. `pnpm build` exited 1 because the CLI bundler resolves `typescript/bin/tsc`, which TS 7 no longer exports. | The direct bump was rejected. The subsequent side-by-side setup uses the native TS 7 compiler and the TS 6.0 API for linting, following Microsoft's migration guidance above. |
| @types/node 26.6.4 with TypeScript 6.0.3 | The repository build and lint passed. A separate import of `convertProcessSignalToExitCode` from `node:util` compiled, but failed at runtime on Node 22.13.0 with a missing-export error. The same source correctly failed compilation with @types/node 22.20.5. | Retain Node 22 declarations so this newer API is rejected at compile time. Passing the current build alone does not establish compatibility for newly admitted APIs. |
| npm-package-arg 14.0.0 | An isolated `npm install --engine-strict --ignore-scripts` under Node 22.13.0 exited 1 with `EBADENGINE`. | Retain 13.x while the current Node support range is promised. |
| validate-npm-package-name 8.0.0 | The same isolated engine-strict installation under Node 22.13.0 exited 1 with `EBADENGINE`. | Retain 7.x while the current Node support range is promised. |

Both npm utility majors declare `^22.22.2 || ^24.15.0 || >=26.0.0` as their Node
engine range. The runtime probe used the official Node 22.13.0 Windows archive
verified against its published SHA-256 checksum. No unsupported package was
installed by bypassing engine enforcement, and no public engine declaration was
changed. The initial compiler and type probes used temporary worktrees, not product
source changes.

References: [TypeScript's side-by-side compiler guidance](https://devblogs.microsoft.com/typescript/announcing-typescript-7-0/#running-side-by-side-with-typescript-6.0),
[typescript-eslint's supported versions](https://typescript-eslint.io/users/dependency-versions/),
[npm-package-arg 14 release](https://github.com/npm/npm-package-arg/releases/tag/v14.0.0),
[validate-npm-package-name 8 release](https://github.com/npm/validate-npm-package-name/releases/tag/v8.0.0).

### Node minimum and npm utility majors: 2026-10-17

The supported Node range is now `^22.22.2 || ^24.15.0 || >=26.0.0`, matching
the engines of `npm-package-arg` 14 and `validate-npm-package-name` 8. Node 22
remains supported from 22.22.2; the compatibility lane tests that exact minimum.
Older Node 22 releases, Node 24 before 24.15.0, and the intervening odd major
lines are outside this range. All workspace engine declarations use the same
range. The earlier compatibility trials above remain historical observations.

The workspace now uses those two npm utility majors. `@types/node` remains on
22.x so compilation continues to reject APIs unavailable on the oldest supported
Node major. This is a manual support-range change; Renovate still does not
manage the engine range or compatibility pin.

Validated on the official, SHA-256-verified Node 22.22.2 Windows runtime:
the frozen engine-strict install, workspace/example build, and all 2,041 tests
(including the actual packed-consumer install) passed. The normal lint, format,
build, and test gates also passed on Node 24.20.0. Rebuilding the committed
examples on Node 24 reproduced the Node 22 output byte for byte. The lockfile
refresh also consolidated the MCP dependency tree onto the existing Zod 4.6.6
resolution; the regenerated example bundles and notices reflect that deduplication.

### Lockfile maintenance and bundled Zod dedupe: 2026-11-01

[Lockfile-maintenance PR #136](https://github.com/roryeckel/hooknostic/pull/136)
refreshed 36 resolved versions within their declared ranges and removed the
duplicate `zod@4.6.6` resolution. No manifest or importer specifier changed, no
`engines` range moved, and no package was added.

The duplicate arrived with
[npm PR #130](https://github.com/roryeckel/hooknostic/pull/130), which raised
`@modelcontextprotocol/server` to 2.4.0 and `catalog:zod4` to `^4.6.7` in one
grouped update. The MCP subtree kept its existing 4.6.6 resolution while the
example's direct requirement moved to 4.6.7, so each bundled `greet-mcp.mjs`
inlined two complete copies of Zod and the notices listed both. Git blob sizes
for `dist/claude/bundled/greet-mcp.mjs` were 819,719 bytes before #130, 1,018,523
after it, and 846,850 after #136: #130 added 198,804 bytes per bundle, #136
removed 171,673, and the residual 27,131 bytes are MCP server 2.4.0, not Zod.

Zod 4.6.6 and 4.6.7 differ only in `package.json`/`jsr.json` version strings and
the `patch` value in `core/versions.ts`. The range contains no runtime source
change, so the surviving bundled code differs only by that constant.
`THIRD_PARTY_NOTICES.txt` now carries one Zod entry, and
`dist/hooknostic-build.json` changed only its per-projection content digests.

The `dependency-policy` job now requires `pnpm dedupe --check --lockfile-only`,
so a grouped catalog bump that leaves a stale resolution fails the pull request
instead of only surfacing at the next monthly refresh. The check runs after
generation, so it prevents the merge rather than the artifact commit.

### cross-spawn 7.1 batch escaping: 2026-11-30

Renovate's npm group (#314) raised `cross-spawn` to 7.1.2 and exposed a
compatibility bug in the MCP launcher. cross-spawn 7.1.2 detects every `.cmd`
and `.bat`, escapes its arguments itself through `batchArgument`, neutralizes
`%`, and runs cmd.exe with `/e:on /v:off`. (The 7.1.0 and 7.1.1 releases had
detection gaps; the lockfile pins 7.1.2.) The generated launcher still replaced
cross-spawn's batch quoting with `escape.argument(arg, true)`, which in 7.1.x
escapes only once, so cmd.exe's second parse of a `%*` shim's line exposed
metacharacters: the Windows launcher test exited 255 instead of 7 and reported
`'b' is not recognized`.

The launcher and the playback test helper then applied that manual pass only
when the cross-spawn they resolved had no `batchArgument`, meaning 7.0.x. The
lockfile refreshed the in-range resolution from 7.0.6 to 7.1.2 without moving
the catalog range, so the second 7.0.6 resolution #314 carries disappears when
it rebases; the example artifacts were regenerated. The existing Windows
launcher test fails against 7.1.2 without the gate and passes with it, which
clears the Windows and dedupe failures on #314. CI exercises 7.1.2 only.

Correction (2026-12-15): this record called the 7.0.x path working, with only
its `%`/`!` and delayed-expansion limits. It was not. That manual pass was
7.0.x's own quoting, which miscounts backslashes before a quote or at the end
of an argument, and so splits or merges the arguments a `%*` shim forwards
(CVE-2026-137198). It also let `%NAME:a=b%` expand. `packages/sdk/src/process.ts`
carried its own copy of the same quoting, so `runProcess` had the flaw on every
Windows install, whatever cross-spawn resolved. The next record replaces all
three copies.

### Windows batch-file quoting, CVE-2026-137198: 2026-12-15

cross-spawn 7.0.x quotes an argument with a regular expression that doubles only
the last backslash of a run before a quote or before the closing quote, then
caret-escapes the result. A shim that forwards `%*` hands the program `x\\`
and `--evil` for the one argument `x\\" --evil`. Two trailing backslashes merge
an argument with the next one, and three lose a backslash. Carets do not stop
`%NAME:a=b%` from expanding, and cmd.exe cut a caret-escaped command path at an
`=` and looked for a program by the part before it. On a Windows 11 host, the
SDK's real-shim round trip showed each of these against the old code.

`runProcess` now quotes a batch file's path and arguments as cross-spawn 7.1.2
does. The path is quoted. Each argument is quoted whole, with an embedded quote
doubled and a run of backslashes doubled only before a quote or the end. Every
`%` becomes `%%cd:~,%`, and cmd.exe runs under `/d /e:on /v:off /s /c`. For a
shim found on `PATH`, the line matched cross-spawn 7.1.2's own, byte for byte,
for 2,000 random argument lists. cross-spawn also normalizes a path's slashes,
while `runProcess` passes the path as given. cmd.exe runs a quoted path with
either slash; the old caret-escaped one it read as `sub` and a switch for
`sub/x.cmd`. It differs from cross-spawn where cross-spawn would alter or
throw:

- A line break in an argument is refused as a `spawn` failure before anything
  starts, because `runProcess` never throws. cross-spawn throws a `TypeError`.
  cmd.exe ends the command at a line feed, dropping every later argument, and
  deletes a carriage return, so neither can be carried.
- A batch path holding a double quote is refused, where cross-spawn strips it.
  No Windows file name holds one, and stripping would run a different path from
  the one given.
- Only a file ending in `.cmd` or `.bat` goes through cmd.exe, as before. A name
  with trailing dots or spaces (`x.cmd.`), which cross-spawn also treats as a
  batch file, still reaches Node's `spawn`. Every Node in the engines range
  refuses that with `EINVAL`, so it fails closed. A name found nowhere reaches
  cmd.exe only when it ends in `.cmd` or `.bat`, where cross-spawn hands cmd.exe
  any name it cannot resolve. Shebangs are not read.
- The lookup reads each `PATH` entry as cmd.exe does: with all its quotes
  removed, where cross-spawn's `which` removes only a pair around the whole
  entry, and with a relative entry taken from the child's working directory.
  For a quoted bare name it finds on `PATH` itself, cmd.exe sets `%~dp0` to the
  working directory rather than the shim's folder. Until the lookup read
  entries this way, a shim named with its extension in a quoted, partly quoted
  or relative entry reached cmd.exe as such a name. That broke pnpm, Yarn and
  `az` shims, which read `%~dp0` directly, where 0.14.2's unquoted name ran
  them. A name the lookup still misses reaches cmd.exe only to be found in the
  working directory, where `%~dp0` is right, or not found at all: cmd.exe finds
  no shim through an entry with a trailing space or an unexpanded `%NAME%`
  either.

The generated MCP launcher now quotes a resolved `.cmd` or `.bat` itself with
the same algorithm, whichever cross-spawn the CLI's install resolves, instead
of deferring to 7.1+ and falling back to 7.0.x's quoting. On 7.1.2 its line is
the one cross-spawn builds, and a consumer that pins 7.0.x gets the same. An
argument holding a line break exits 1 with the launcher's own message and
never reaches cmd.exe; 7.1.2's `TypeError` while parsing is caught and
reported that way. Its detection strips trailing dots and spaces as 7.1.2's
does. Tests of the SDK and the launcher pin the cmd.exe switches by reading
`%CMDCMDLINE%` in a real shim, since the registry defaults the switches
override cannot be changed in a test. The playback test helper
(`packages/cli/test/harness-playback.ts`) dropped its 7.0.x copy and refuses a
batch file when cross-spawn has no `batchArgument`, since the lockfile never
resolves one without it.

Each fix was shown against its defect. The SDK's extended round trip and its
new tests fail against the old `process.ts`. The launcher's and the helper's
Windows shim tests fail with their batch path mutated back to 7.0.x's quoting.
The launcher's path was also checked against a real cross-spawn 7.0.6 outside
the workspace: unpatched 7.0.6 and the old fallback altered arguments, and the
new quoting did not.

Correction (2026-12-17): this record and the correction above it say carets do
not stop `%` expansion, but not what that allowed. In the 0.14.2 SDK, and in a
0.14.2 launcher bundling 7.0.6 for a batch file it recognizes, one controlled
argument could make cmd.exe run a command under default Windows settings, with
no attacker-controlled environment variable. On a Windows 11 host, 10 such
cases ran a marker command against the old SDK and 5 against that launcher.
Across about 28,000 runs of the new quoting, in the SDK and in the launcher
with 7.0.6 and 7.1.2, no marker command ran. Apart from overlong command lines
and an npm shim whose installation path fails without any arguments, arguments
arrived intact or were refused. Each `%` takes 8 characters on the encoded
command line, which count toward cmd.exe's 8,191.

Correction (2026-12-18): the correction above miscounts. Against the old SDK,
10 such cases injected: 8 ran a marker command, and 2 redirected output into a
new file instead. Against that launcher, 5 did: 4 ran a marker command and 1
wrote a file. The new quoting ran 22,773 times, not about 28,000, a figure
that also counted the old builds' runs. Shims that parse their arguments again
also altered arguments, as `docs/writing-hooks-safely.md` warns. None of the
22,773 runs recorded an injection.

Superseded (2026-12-16): neither copy remains. The record "cross-spawn's
quoting built in" below builds cross-spawn's own quoting into the SDK and has
the launcher use cross-spawn whole.

### Renovate dedupes its own lockfile: 2026-12-16

[npm PR #393](https://github.com/roryeckel/hooknostic/pull/393) raised the
`minimatch` catalog to `^11.0.13`. The importers moved to 11.0.13, but ESLint,
`@eslint/config-array` and `@typescript-eslint/typescript-estree`, whose own
`^11` ranges 11.0.13 also satisfies, kept their 11.0.10 resolution, and the
dedupe check failed the bot's PR. The check was doing its job; the gap was
that nothing on Renovate's side ran the dedupe it requires, and a commit pushed
onto a `renovate/` branch is discarded at the next rebase (this checkout's
author is in `gitIgnoredAuthors`).

`renovate.json` now sets `postUpdateOptions: ["pnpmDedupe"]`, so Renovate runs
`pnpm dedupe` after writing `pnpm-lock.yaml`. On #393's head,
`pnpm dedupe --lockfile-only` removes only `minimatch@11.0.10` and repoints those
three lint-tooling snapshots; no bundled package moves, so the examples do not
change, and `pnpm dedupe --check --lockfile-only` then passes. A test fails
unless the option is set while CI requires the check. The option does not touch
the standalone runtime's npm lockfile, which the check does not cover either.

### LiteLLM 1.114.x held: 2026-12-16

[CI/tooling PR #392](https://github.com/roryeckel/hooknostic/pull/392) raised
`litellm[proxy]` from 1.112.2 to 1.114.0, and the sidecar probe failed with
`Proxy exited before becoming healthy`. The proxy dies while loading any config
file, before it applies any of our settings: 1.114.0's `_load_yaml_settings_stores` newly imports
`litellm.a2a_protocol.providers.bedrock_agentcore.caller_token` with no gate,
and `a2a_protocol/card_resolver.py` then subclasses `_SdkCardResolver`, which is
`None` when `a2a-sdk` is not installed (`TypeError: NoneType takes no
arguments`). `card_resolver.py` is byte-identical in 1.112.2, and `a2a-sdk` is
only in the `extra-proxy` extra, not `proxy`, in both versions; the new import
exposed the old fallback bug. This is an upstream defect
([BerriAI/litellm#59330](https://github.com/BerriAI/litellm/issues/59330)),
not a feature we use. The fix,
[BerriAI/litellm#57905](https://github.com/BerriAI/litellm/pull/57905),
replaces the `None` with a placeholder class; it is in 1.115.0rc1, not in
1.114.0.

A `renovate.json` rule excludes `1.114.*` for the pip manager, so the CI/tooling
group proposes the newest other stable release, which the probe then validates.
Installing `a2a-sdk` as well was rejected: it adds a dependency only to work
around the defect, and `harness-watch.yml` installs the requirements file's one
line through pipx. Remove the rule once a release that contains the fix is the
newest stable one.

### cross-spawn's quoting built in: 2026-12-16

[ADR-0050](decisions/0050-third-party-code.md) replaces both hand copies of
cross-spawn 7.1.2's batch quoting with cross-spawn's own code.

**SDK.** `runProcess` loads `batchCommand` and `batchArgument` from
`dist/vendor/cross-spawn/escape.js`, which the SDK's build bundles from
`cross-spawn/lib/util/escape.js`, the default catalog's `cross-spawn` taken
as a devDependency (`packages/sdk/scripts/inline-vendored.mjs`). The
published SDK still has no `dependencies`. The build:

- refuses any cross-spawn but the reviewed one: 7.1.2, with `escape.js`
  SHA-256 `7009f31c…49f7` ([reviewing a release](#reviewing-a-cross-spawn-release));
- fails if the file has moved, imports anything, or no longer gives fixed
  vectors their 7.1.2 output, or no longer throws for a line break;
- marks esbuild's CommonJS wrapper pure, and writes cross-spawn's LICENSE and
  a manifest naming `cross-spawn@7.1.2` beside the file, so that a consumer's
  build carries the code and its MIT notice into exactly the hooks that call
  `runProcess`;
- names neither the staging directory nor the install layout in the output,
  so two builds give the same bytes.

`scripts/build-package-dist.mjs` now fails a build whose staged output
imports, in the forms tsc emits (`from "x"`, `import "x"`, `import("x")`,
`require("x")`), a package the manifest does not declare as a dependency or
peer, so an SDK built without the inlining step cannot publish. It is a text
scan, not a parser: it does not see an import built at runtime.

`runProcess`'s lookup, recognition of `.cmd`/`.bat`, cmd.exe switches and
refusals are unchanged, and still come before the quoting: an argument or
path the quoting would throw for never reaches it. It copies its arguments
and options, and resolves its working directory, before loading the module,
so a caller changing them, or the process's own directory, afterwards
changes nothing. Loading or calling the module, if it ever failed, is a
`spawn` refusal with nothing started, and any other throw from the call is a
`spawn` failure too: `runProcess` still never rejects. The CLI's own bundle
drops the chunk esbuild made of the module, which the CLI never loads.

**Launcher.** The generated MCP launcher starts a server with cross-spawn's
public `spawn` alone; `spawn._parse` and the copied quoting are gone.
`_parse` was needed only to overwrite its arguments with the copy, and the
public `spawn` throws the same line-break `TypeError`, which the launcher
still reports in its own words (only that error, and only when an argument
holds a line break). Two differences come with the public call: cross-spawn
turns a Windows exit code 1 from a command it could not resolve into a spawn
`ENOENT` error, which the launcher prints before exiting 1, and the launcher
now names the command as declared rather than as resolved in its line-break
message. `bundleMcpLauncher` reads the version of the cross-spawn the
template's import actually resolved to (esbuild's metafile, then the nearest
`cross-spawn` manifest) and fails below 7.1.2 (a 7.1.2 prerelease included), or
at 8.0.0 or later (an 8.0.0 prerelease included), with a
message naming that directory and version, which a build reports as HN301. Launchers shrank by
754 bytes (25,213 to 24,459 for the Claude example's).

**Tests.** `packages/testkit/src/batch-file-cases.ts` generates argument
lists, program directories, namings (absolute, forward slashes, bare with and
without extension, quoted, partly quoted and relative PATH entries, the
launcher's `./`-relative command), environments (inherited, no ComSpec and no
System32, a stale or directory ComSpec) and refusal cases. Each runs through
a real npm-style shim that finds its program by `%~dp0` and reports
`%CMDCMDLINE%`, with a same-named decoy later on PATH: 42 `runProcess` cases
and 30 launcher cases by default (the launcher's in the inherited environment
only; its generator exercises no quoted, partly quoted or relative PATH entry) (about 4 s and 2 s on Windows 11), seed
20261216, every message naming the seed and the case. Seeds 1 to 3, 5 to 8,
99 and 4242, at 120 cases each, passed too. Deterministic cases pin what a generated
one cannot tell apart: PATH order before PATHEXT order, an omitted PATHEXT
extension, the exact interpreter started, refusals before any quoting, a line
break reaching a native program, trailing dots failing closed, and arguments
changed after the call, a working directory the process changes after the
call, options a class's getters supply, and, on POSIX, a working directory
whose `..` follows a symlink. Forty-seven mutants of lookup, recognition, how
cmd.exe is started, the refusals, the working directory, the options, the
never-throw boundaries, the quoting, the launcher, the build step and how it
is started, the notices, the CLI bundle and the Pi evidence check each fail a
test; the generated round trip alone kills 21 of the 29 `runProcess`
mutants.

The generator found one limit, which predates this change and is not a
quoting fault: on Windows 11 (26300) cmd.exe cannot run a batch file through
a quoted path whose directory holds two consecutive semicolons (`a;;b`). It
prints "The system cannot find the path specified." and exits 1, with nothing
run. cross-spawn 7.1.2 builds the same line as `runProcess`, and fails the
same way. The generator leaves `;;` out; whether `runProcess` should refuse
such a path is open. The 2026-12-17 correction above also met an npm shim
whose installation path fails without any arguments; whether that is this
limit is not established.

**Sizes**, from a real `hooknostic build` of a Claude package with packed
tarballs installed by npm in a scratch project:

| Hook | 0.15.0 base | runProcess change | With the NOTICE below |
| --- | --- | --- | --- |
| Does not call `runProcess` | 306,934 | 306,934 (byte-identical) | 307,308 (+374) |
| Calls `runProcess` | 315,418 | 321,119 (+5,701) | 321,493 (+6,075) |

The 5,701 bytes are cross-spawn's file, esbuild's CommonJS interop,
cross-spawn's MIT notice and `runProcess`'s new code (the failure boundary,
the copies of its arguments and options), less the copy they replace. The SDK ships them
unminified, as the rest of its `dist/`.

**Translated code.** The arborist, Codex and OpenCode code stays translated
(ADR-0050 point 3) and now records its origin, version and licence where it
is. The SDK and `@hooknostic/agent-plugin` ship a `NOTICE`; `@hooknostic/core`
and `@hooknostic/adapter-opencode` have one that the CLI's
`THIRD_PARTY_NOTICES.txt` carries. `licenseNoticesPlugin` keeps a Hooknostic
package's NOTICE as an entry of its own, so packages sharing the Apache
licence still share one copy of it, and carries a NOTICE that a private
package's manifest scopes to some files (`hooknostic.notice`) only where those
files have bytes. The SDK's NOTICE, which names the Codex code in every
artifact, accounts for the 374 bytes above. A generated OpenCode module that
holds the copied matcher carries OpenCode's full MIT notice beside it.
`.capture/pi`'s evidence check, which compares the SDK's `dist/` with a fresh
compile, now runs the package's `--after` step on that compile too, and counts
`packages/*/scripts/*.mjs` among its sources.

Superseded in part (2026-12-17): before this record merged, the owner chose
to build in cross-spawn 8.0.0 instead (the next record). What it says of the
SDK build's checks, the CLI bundle, the generated tests and the translated
code still holds; the file names, version, hashes and launcher range changed.

### cross-spawn 8 built in: 2026-12-17

cross-spawn 8.0.0 is ES modules only, with named `spawn` and `spawnSync`, an
`exports` map that closes its internal files, and no `_parse`, `.sync` or
ENOENT emulation. Its argument quoting is the same as 7.1.2's: the two gave the
same output for 200,000 generated arguments. What changed is what it refuses
and how it looks a command up. On Windows it refuses a command, or the file it
resolves to, holding a double quote, `^`, `%` or a line break, or ending in a
dot or whitespace, and an argument holding a line break for cmd.exe, each with
a `TypeError` whose code is `ERR_INVALID_ARG_VALUE`. It adds `/q` to cmd.exe's
switches, and runs a command it cannot find without cmd.exe,
so Node reports `ENOENT`. Its lookup reads each candidate with `statSync`. On
Windows 11 that throws `EACCES` for an App Execution Alias, a reparse point in
`WindowsApps` such as `python3` or `winget`, which 7.1.2 started
([cross-spawn pull request #217](https://github.com/moxystudio/node-cross-spawn/pull/217),
open, without comments or reviews, on 2026-12-17). No advisory affects 7.1.2,
and the `7x` dist-tag still gets fixes; the owner chose 8 all the same.

**SDK.** The build takes `src/util/escape.js` and `src/util/validate.js` by
their path in `node_modules`, since 8's `exports` map closes both.
`REVIEWED` is 8.0.0 with each file's SHA-256 (`escape.js` `e6968e0e…21fc`,
`validate.js` `5ae0147e…7505`). 8's `escape.js` no longer validates, so
`batchCommand` and `batchArgument` validate first, as 8's `parse.js` does. The
build also fails if the bundle has a CommonJS wrapper, and its vectors pin
each refusal: `^`, `%` and a line break in a path, and a line break in an
argument. `runProcess` keeps its lookup, its switches (without `/q`, which
`runProcess` does not need) and its own refusals, and they still come first.
8 then refuses a batch file whose path holds `^` or `%`, which 7.1.2 ran: a
batch file that reads its own path, as through `%~dp0`, would have cmd.exe
expand a `%` and drop a `^` in it. The path checked is the one cmd.exe runs
the file from: a relative path, or a bare name found only in the working
directory, is taken from that directory, which the batch file reads as its
own. That is a `spawn` failure with nothing started, whose message says so
and says to move or rename the file. Any other
refusal of the path or the arguments names cmd.exe and cross-spawn's own
words. The bundled module, its header included, is 2,495 bytes, the same on
Windows and Linux.

**Launcher.** `LAUNCHER_CROSS_SPAWN_FLOOR` is 8.0.0 and the ceiling 9.0.0: a
launcher is built on any 8.x release from 8.0.0, an 8.x prerelease after it
included, and HN301 names the folder and version otherwise. On Windows, what
8 refuses and what its lookup cannot read are reported in the launcher's own
words, without a stack, and it exits 1 having started nothing:

- an argument holding a line break, as before;
- a command 8 refuses, with 8's reason and the advice to declare the plain
  path of the program, with no quotes, `^` or `%` in it and no dot or space at
  its end;
- `EACCES`, `EPERM` or `UNKNOWN` from the lookup's `stat`, with the error, the
  likely cause (an App Execution Alias, #217, or a file or `PATH` entry the
  user may not read) and the remedy: declare the path of the real program, or
  check that the user may read the file named.

Each is recognised by cross-spawn's reviewed wording or by the `stat`
syscall, not by the code alone: Node throws `ERR_INVALID_ARG_VALUE` itself for
a value it refuses, such as one holding a NUL, and `EACCES` can come from
starting the program. Any other throw is left as it was. On this Windows 11 machine, with Python
3.13 from the Microsoft Store, a rebuilt launcher given `python3` printed that
message and exited 1. Given the `Scripts\python.exe` of a virtual environment
made from it, or the real executable under `C:\Program Files\WindowsApps\`, it
started the server, and `"a b"` arrived as one argument. The real executable's
path names the Python build and changes when the Store updates it, so the
virtual environment's path, or a python.org install's, is the one to give.

A fallback for #217 was considered and not built: when the lookup throws
`EACCES` or `UNKNOWN` for a bare name, try Node's own `spawn` with the name as
given, which `CreateProcess` resolves through the alias. It is small, but the
launcher would then run a file cross-spawn never examined: if the alias
resolved to a batch file, cmd.exe would run it with Node's quoting, not
cross-spawn's. It would also turn an unreadable `PATH` entry, the other cause
of `EACCES`, into a lookup that skips that entry silently. Either is a
decision for the owner, and #217 may make it moot.

**Elsewhere.** The compiler's materializer starts a provider's command with
8's `spawn`; a throw from it is a build problem, "could not start command",
with 8's error, so an alias names `EACCES` there without the launcher's
advice. The playback helper and two capture probes start harness CLIs, which
are npm `.cmd` shims or native executables, not aliases; the helper looks a
harness up as `runProcess` does, since 8 has no `_parse`. Nothing the suite
starts through cross-spawn is named through an alias: it passes on a Windows
machine where `python3` and `winget` are aliases, as CI's runners may have.

**Proof.** On Windows 11 (26300): lint, format check, build and the full suite
(7,056 passed, 201 skipped); the SDK's and the launcher's generated round
trips at seed 20261216 and at seeds 1 to 3, 5 to 8, 99 and 4242 with 120
cases each; 19 mutants of the changed code. Three first survived: two in the
build step, dropping the caret vector and allowing CommonJS, which new cases
now catch; and a lookup in the working directory before `PATH` in the playback
helper, a step `runProcess` does not take, which was removed. The rest each
failed a test. A review of the change then found a relative batch path in a
working directory holding `%` passing the new refusal, explanations matched by
error code alone, relative imports the staged-output check ignored, and a
playback lookup reading the first spelling of `PATH` where `runProcess` reads
the last. Each is fixed with a test that fails against the code before it.
Claude Code 2.1.347 playback passed (132 passed, 26 skipped). On Linux (WSL
Ubuntu, Node 24.20.0), the suite passed except one test that fails on master
too. The Yarn Plug'n'Play suite passed (9 tests). Packed tarballs installed by
npm and by pnpm in scratch projects built hooks and a launcher bundling 8.0.0;
`runProcess` and the launcher passed arguments through a real shim intact and
refused a batch file in a folder named `100%dir`, and the launcher explained
`python3`.

Codex 0.177.4 playback on this machine timed out in 3 to 7 of its tests per
run, each time after Codex had exited: a `git fetch` of `openai/plugins` that
Codex starts to sync its curated plugins outlived it and held the drive's
output open. #418's earlier head, on cross-spawn 7.1.2, did the same in one of
two runs, and every Codex test passed in at least one run on 8. CI runs that
lane offline, where the fetch fails at once. This is a likely cause of the
local hang described in `docs/testing.md`; it is not addressed here.

**Sizes**, from a real `hooknostic build` of a Claude package with packed
tarballs installed by npm in a scratch project, against 0.15.0 from the
registry with the same sources:

| Artifact | 0.15.0 | cross-spawn 8 built in |
| --- | --- | --- |
| Hook that does not call `runProcess` | 306,744 | 307,118 (+374, the SDK's NOTICE) |
| Hook that calls `runProcess` | 315,277 | 321,042 (+5,765) |
| Project MCP launcher | 27,099 | 24,594 (-2,505) |

The example plugin's Claude launcher went from 24,459 bytes on 7.1.2 to
22,434.

### PyPI release age: 2026-12-17

After the 1.114.x hold, Renovate offered [#392](https://github.com/roryeckel/hooknostic/pull/392)
`litellm[proxy]` 1.113.6 about two hours after its upload. The one-day wait
applied only to npm, and no install guard backs the LiteLLM requirement, which
the sidecar installs with pip and harness-watch with pipx. `renovate.json` now
gives the `pypi` datasource the npm rule's three settings: `minimumReleaseAge:
"1 day"`, `minimumReleaseAgeBehaviour: "timestamp-required"` and
`internalChecksFilter: "strict"`. A test fails unless they match the npm rule
and no rule that reaches LiteLLM sets another age.

Checked in the source of both validated Renovate versions, 44.264.1 and
44.206.2:

- The PyPI datasource declares release timestamp support and takes a version's
  timestamp from the earliest `upload_time` of its files, through the JSON API
  at `https://pypi.org/pypi/` that it uses by default. A local lookup with each
  version returned every LiteLLM release with a timestamp.
- Under `timestamp-required`, a version without a timestamp counts as pending.
  For routine updates Renovate walks the candidates from the newest down and
  takes the first one past the wait; when every candidate is pending, `strict`
  creates no branch. A Dependency Dashboard checkbox can still request a pending
  update, as for npm.
- Both versions add a default `minimumReleaseAgeBuffer` of 30 minutes, so a
  release becomes eligible 24.5 hours after its timestamp, for npm as for PyPI.
- Security updates keep bypassing the wait, as for npm. Renovate appends rules
  for vulnerability alerts, per affected dependency, after ours, and they force
  the `vulnerabilityAlerts` settings, whose default `minimumReleaseAge` is
  `null`; our `vulnerabilityAlerts` block does not set it.

The wait does not replace the 1.114.x hold: 1.114.0 passed a day's age on
2026-12-17, and only the hold's `allowedVersions` keeps it out. That filter
applies before the age check, and to security updates too, which force only the
`vulnerabilityAlerts` settings, so a security fix that exists only in 1.114.x
would need the hold lifted first. Once the hold is removed, a fixed release
still waits for routine updates; a security update does not.

Effect on #392: with the releases published so far, a routine lookup selects
1.113.5 until 2026-12-18 05:02:51 UTC, then 1.113.6. Before this change
landed, the hosted app's lookup of `litellm` failed once with `no-result`
(a Dependency Dashboard warning), and Renovate dropped LiteLLM from #392's head
`7adc2d4d`; a local lookup at the same versions succeeded. The PR carries
whichever version the next successful lookup offers, and its sidecar probe
validates that version.

### Translated code tracked, arborist built in: 2026-12-18

[ADR-0050](decisions/0050-third-party-code.md) (amended 2026-12-18) replaces
the last port with the package it came from and puts the two remaining
translations under Renovate.

**arborist.** `validateNpmRuntimePackage` (ADR-0012) took its verdict on
whether a lock entry satisfies its spec from a port of arborist's
`dep-valid`. The port's provenance comment said it followed
`@npmcli/arborist` 10.0.2 and left out the `lockedGitCommittish` check
"arborist added after that release". That was wrong: 10.0.2's `dep-valid.js`
has it (from arborist 9.8.0), and is byte-identical to 10.0.5's. The npm
that Node 22 ships, 10.9.x, bundles arborist 8.0.6, without it; npm 11.21.3
(Node 24) bundles 9.9.4, and npm 12.2.3 bundles 10.0.5, whose `dep-valid.js`
is the same file as 9.9.4's. Loaded into the virtual tree `npm ci` starts
from (`loadVirtual`, offline), npm 11 and 12 find a git edge whose ref the
lockfile recorded differently invalid, where npm 10 accepts it.

agent-plugin now builds in arborist 10.0.5's `lib/dep-valid.js` and
`lib/from-path.js` (`packages/agent-plugin/scripts/inline-vendored.mjs`,
`src/vendor/arborist/dep-valid.ts`), from a devDependency, as the SDK builds
in cross-spawn:

- the build refuses any arborist but the reviewed one (10.0.5, and the
  SHA-256 of each file), fails if a file moved or requires a module other
  than `semver`, `npm-package-arg` and `node:path` (or one named only at run
  time), and checks nineteen fixed vectors, the recorded-ref refusal and an
  `acceptDependencies` range among them;
- arborist is CommonJS and agent-plugin ES modules: a bridge module answers
  the files' `require` of those three with agent-plugin's own imports, so
  `dist/vendor/arborist/dep-valid.js` imports only them, and the build fails
  unless agent-plugin's `semver` and `npm-package-arg` satisfy the ranges
  arborist declares (`^7.3.7`, `^14.0.0`);
- arborist's `LICENSE.md` and a manifest naming `@npmcli/arborist@10.0.5`
  sit beside the bytes, so the CLI's `THIRD_PARTY_NOTICES.txt` attributes
  them (agent-plugin's `NOTICE`, which held only the port's notice, is gone).

The published agent-plugin and the CLI install nothing new. The check keeps
its own spec policy, graph walk, overrides, install-script rule and wording;
arborist decides each edge. The check hands `dep-valid` what npm's own tree
holds for that edge once loaded: the requestor's lock entry, with a name
under `optionalDependencies` no longer under `dependencies`, and the
requestor's `acceptDependencies` range.

`packages/agent-plugin/src/runtime-package.npm.test.ts` loads 39 cases with
the arborist inside the `npm-10`, `npm-11` and `npm-12` devDependencies
(catalog aliases of `npm@^10.9.11`, `^11.21.3` and `^12.2.3`, which Renovate
holds to their lines) and requires the check to accept a pair exactly when
every edge of that npm's tree is free of errors, a missing optional one
aside. That is the tree's verdict, edge by edge; `npm ci` goes on to build
the ideal tree and compare the two, which the test does not. A review of
this change, and the test, found where the check had not decided as npm
does, most of it from before the port was replaced. Each now does:

- a name a locked package lists under both `dependencies` and
  `peerDependencies` is one edge, the dependency (arborist builds peers
  first and a later section replaces them); the check judged the peer's spec
  too, and refused a lock npm accepts;
- a required peer locked inside the package that needs it is refused, as npm
  refuses it (`PEER LOCAL`); the check accepted it;
- a `*` override, or an empty one, which arborist reads as `*`, leaves each
  edge its own spec and so conflicts with no direct dependency, as arborist
  does; the check replaced the spec with `*` and accepted any version, and
  refused a `*` override of a direct dependency;
- a version in an `acceptDependencies` range is accepted, as npm accepts it;
  the check refused it. A value there that is not a string is refused, as
  npm refuses to load such a tree.

Two rules are the check's own, stricter than npm and kept: the lockfile's
root must declare exactly the manifest's dependencies, so the one case
where npm 10's arborist and the later ones disagree (a git ref the root
recorded differently) never reaches arborist; and a git spec must resolve
to a git URL, with the commit it pins when its repository is not a hosted
one, which arborist compares by URL alone. The port had the first half of
the second rule; the built-in arborist alone would have dropped it.

`@npmcli/arborist` 10.0.5 asks for `minimatch` `^10.0.3`, which resolved to
10.2.6, inside GHSA-g3hv-75wg-m249's range; a scoped `catalog:` override
gives it the catalog's 11.0.13, as the 2026-11-13 record did for the lint
tooling. Only `release-age-exclude.js` and `query-selector-all.js` use it,
and the build loads neither. The three npm packages carry their own
minimatch inside them (9.0.9 in npm 10.9.11, 10.2.5 in the others), also in
that range; they are bundled dependencies, not lockfile entries, and run
only in this test, on lockfiles it writes.

**Codex and OpenCode.** `parsePatchPaths`, `linkedWorktree` and the copied
`Wildcard.match` stay translated. `scripts/translated-origins.json` records
the release each was reviewed at and the SHA-256 of each upstream file
mirrored; each provenance comment carries the same release once. Two custom
regex managers in `renovate.json` update both: Codex through `git-tags`
(`extractVersion` `^rust-v(\d+\.\d+\.\d+)$`, which drops its prereleases and
its other tag families) with the full commit as the digest, and OpenCode
through the `opencode-ai` npm package, held below 2: GitHub's latest tag was
already v2.6.3, a separate adapter family, while npm's `latest` was 1.19.6.
Both go in one weekly pull request, "translated code origins". The NOTICE
files and the notice emitted with the matcher no longer name a release, so a
bump touches no generated artifact; removing it from the SDK's NOTICE
changed the committed examples by that line alone.

Validated with both Renovate versions CI uses, 44.264.1 and 44.206.2:
`renovate-config-validator --strict` passes; a local extraction of this
branch finds exactly five markers (Codex in the record, `tools.ts` and
`git-worktree.ts`; OpenCode in the record and `skill-policy.ts`), which
`check-dependencies.mjs` now expects; and a lookup of a copy with the markers
set back to rust-v0.156.1 and v1.18.18 proposes one branch,
`renovate/translated-code-origins`: Codex 0.179.0 with commit `def35dcf`,
the commit `rust-v0.179.0^{}` names, and OpenCode 1.19.6, with no 2.x.

The `dependency-policy` job runs `check-translated-origins.mjs --fetch`. On
the record as landed it passes. On that record with the hashes reviewed at
0.156.1 it fails, naming `codex-rs/apply-patch/src/parser.rs` and
`codex-rs/git-utils/src/trust.rs` with links to each at `def35dcf`; with
0.156.1's commit beside the 0.179.0 tag it fails before reading any Codex
file.
Its unit tests run offline against fixtures, a stubbed `fetch` and a
stubbed `git ls-remote`; only the job reaches GitHub.

**The review, rust-v0.156.1 to 0.179.0.**

- `codex-rs/apply-patch/src/parser.rs` changed (+14, -24): a crate-private
  `Hunk::paths()` now backs `resolve_path()` and `path()`, with the same
  results (a move still reports its destination), and `ApplyPatchArgs` lost
  its `workdir` field. No line of the header handling `parsePatchPaths`
  mirrors changed. `streaming_parser.rs` is byte-identical.
- `codex-rs/git-utils/src/trust.rs` changed (+109, -45). The public
  `resolve_root_git_project_for_trust` now calls a private `resolve_root`
  with `TrustPath::Native(cwd)` and returns only a native result, and a new
  `resolve_root_git_project_uri_for_trust` calls it with a URI. For the
  native path every step is the old call with the same argument: each
  `PathUri::from_abs_path(x)` became `Native(x).uri()`, each native `join`
  still always succeeds, and ancestry still goes through
  `find_nearest_native_ancestor_with_markers`, whose
  `codex-rs/file-system/src/find_up.rs` is byte-identical. Codex's config
  loader and app server call the native function; at 0.179.0 only tests call
  the URI variant. `linkedWorktree` is unchanged, and so is its recorded
  divergence for a drive-shaped POSIX path; the new test of that spelling in
  Codex covers a main checkout, where neither redirects.
- OpenCode 1.18.18 to 1.19.6: `packages/core/src/util/wildcard.ts` and
  `packages/opencode/src/permission/index.ts`, which applies it with
  `findLast`, are byte-identical. In 2.x, `match` takes an `ignoreCase`
  parameter whose default is the 1.x behaviour; the 2.x family does not use
  the copy.

Superseded in part: the 2026-12-16 record's "Translated code" paragraph,
for arborist and for agent-plugin's `NOTICE`.

### Tar advisories from arborist's tree, sourced from npm-12: 2026-12-19

[Dependabot alerts #36–#57](https://github.com/roryeckel/hooknostic/security/dependabot/36)
(22 open alerts, 21 high and one moderate) all flagged `tar@7.5.24` in
`pnpm-lock.yaml`. `pnpm audit` counted the same 22 advisories, whose patched
ranges are `>=8.0.0` for 21 of them and `>=8.0.2` for
[GHSA-7c32-79xj-j3jp](https://github.com/advisories/GHSA-7c32-79xj-j3jp); the
7.x line has no patched release.

The arborist build-in (#421, commit `53214b9a`, merged 2026-12-19 UTC) added
`@npmcli/arborist@10.0.5` as agent-plugin's devDependency. That is arborist's
latest release, but its `pacote@22.0.2` requires `tar ^7.4.3`, so the lockfile
resolved `tar@7.5.24` (latest 7.x, published 2026-11-26) under both
`@npmcli/arborist > pacote` and
`@npmcli/arborist > @npmcli/metavuln-calculator > pacote`; `node-gyp@13.2.0`
in the same tree resolved `tar@8.1.9`. The PR added a scoped minimatch override for
GHSA-g3hv-75wg-m249 but did not audit the new dependency's resolved tree.
tar 8.0.0 (2026-11-28) is an API rewrite: it removes Node streams, callbacks
and the `sync` option, while pacote 22.0.2 extracts with the stream returned
by `tar.x()` and packs with `tar.c()`. No newer pacote or arborist release
exists, so forcing `tar` 8 under pacote would break it; no override was added.

Instead, agent-plugin takes the same arborist files from the copy already
bundled inside the `npm-12` devDependency: npm 12.2.3 bundles
`@npmcli/arborist@10.0.5`, whose `lib/dep-valid.js` and `lib/from-path.js`
SHA-256 values match `REVIEWED` byte for byte. The separate
`@npmcli/arborist` devDependency and the minimatch override that existed only
for its dependency tree are gone; the default catalog keeps an
`@npmcli/arborist` tracking pin that no manifest references, so Renovate still
tracks upstream arborist releases without installing its tree, and the build
refuses a pin the bundled copy does not satisfy. The unreferenced pin is not
resolved in either lockfile, so Dependabot alerts and `pnpm audit` do not
cover arborist itself; its security advisories are checked directly when the
source or `npm-12` changes. Renovate gives both the tracking pin and `npm-12`
PRs of their own because of the review gates.
`packages/agent-plugin/scripts/inline-vendored.mjs` and
`src/vendor/arborist/dep-valid.ts` read the nested copy; the built-in bytes,
hashes, licence and manifest are unchanged, and the published packages still
install no arborist. The lockfile lost 101 packages, including both tar
resolutions; `pnpm audit` reports no advisories and
`pnpm dedupe --check --lockfile-only` passes. A regression test rejects any
lockfile `tar` below 8.0.2, with synthetic positive controls, and failed on
`tar@7.5.24` before this change.

The npm tarballs still carry their own bundled tar and minimatch copies, as
they did before (npm 12.2.3 bundles tar 7.5.22, affected by the same
advisories); those are inside the npm package, not lockfile entries. The
published package excludes them and the build reads only the bundled
arborist's `dep-valid.js` and `from-path.js`. Importing the bundled arborist
in `runtime-package.npm.test.ts` loads its bundled `tar` and `minimatch`
modules into the test process, but the suite calls only `loadVirtual` on
synthetic offline lockfiles and does not exercise their affected extraction
or matching operations. Other tests install and extract tarballs through the
system `tar`, unrelated to these copies. The three npm aliases stay held to
their major lines.

Instruction tuning: `AGENTS.md` and the `dependency-upgrades` skill now
require `pnpm audit` over the full resolved tree whenever a dependency is
added or replaced, including devDependencies and build-only packages (and
`npm audit` for the standalone example runtime lockfile), and say to prefer
another source or a reviewed scoped override over forcing an incompatible
major.

### Codex translated origins, 0.179.0 to 0.180.0: 2027-01-01

The origin check on [#507](https://github.com/roryeckel/hooknostic/pull/507)
flagged only [`trust.rs`](https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/git-utils/src/trust.rs).
Both patch parsers and `find_up.rs` are byte-identical. The Codex
[config loader](https://github.com/openai/codex/pull/68969) now calls
`discover_git_checkout` once for both the checkout and its optional trust
root. It shares `find_checkout` and `validate_checkout` with the previous
entry point, `resolve_root_git_project_for_trust`.

If a candidate's `.git` metadata lookup fails after the ancestor search,
`find_checkout` now continues at the parent. `linkedWorktree` already
continues on a failed `stat` and skips `.git` directories without `HEAD`.
A readable `.git` file ends the search even if its pointer is broken:
validation then yields no trust root. The validation rules are unchanged.
The new test puts both cases inside a real linked worktree and checks that
a broken pointer prevents a warning about the outer worktree. No change to
the translation's behaviour was needed.
