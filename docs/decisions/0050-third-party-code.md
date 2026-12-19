# ADR-0050: Import a package, build it in, or copy it, by where the code runs

## Status

Accepted, 2026-12-16. The owner chose to stop hand-copying cross-spawn and to
build its own quoting file into Hooknostic's packages instead, and set the rule
below for all third-party code. This record states that rule, applies it to
every copy the repository had, and records the option the owner did not take.
Amended before it merged, 2026-12-17: the owner chose to build in cross-spawn
8.0.0 rather than 7.1.2 (Applied, below). Amended 2026-12-18: the owner chose
to build in arborist's own `dep-valid` instead of the port, and to have
Renovate track the origin of every remaining copy, with a check that fails
until a changed origin is reviewed (point 3 and "Applied, 2026-12-18",
below). Amended 2026-12-19: arborist's files are taken from the copy bundled
in the `npm-12` devDependency rather than a separate `@npmcli/arborist`
devDependency, whose `pacote` tree resolved a vulnerable tar 7.x ("Amended,
2026-12-19", below).

Builds on ADR-0006 (a generated artifact is dependency-free), ADR-0040 (the
SDK's root needs nothing installed beside it) and ADR-0041 (Yarn
Plug'n'Play builds).

## Context

`runProcess` (`packages/sdk/src/process.ts`) runs a Windows batch file
through cmd.exe, quoting each argument so that a shim forwarding `%*` hands
it on intact. Its quoting was a hand copy of cross-spawn's. The first copy
was cross-spawn 7.0.x's. It miscounted backslashes before a quote, which
split or merged arguments (CVE-2026-137198), and under default Windows
settings `%` expansion could bypass its caret escaping, so that one argument
holding text someone else controlled could make cmd.exe run a command
(closed by the `%` protection in cross-spawn's fix for CVE-2026-137199; see
the 2026-12-17 correction in `docs/dependencies.md`). The fixes to
cross-spawn reached the package, but not the copy: nothing tied the copy to
its origin, so neither Renovate nor an advisory pointed at it. The fix then copied 7.1.2's quoting, by hand, into
`runProcess` and a second time into the generated MCP launcher
(`packages/core/src/mcp-launcher.ts`). The 2026-12-15 record in
`docs/dependencies.md` describes both.

An inventory at the time found four more pieces of code translated from
another project, none carrying its origin's licence notice and only one (the
Codex worktree check) naming the version it followed:

- `packages/agent-plugin/src/runtime-package.ts`: npm arborist's `dep-valid`
  (ISC), ported for the runtime-dependency lockfile check (ADR-0012).
- `packages/sdk/src/tools.ts`: the paths Codex's `apply-patch` parser reads
  (Apache-2.0), for `tool.file.paths` (ADR-0026). It ships in every artifact.
- `packages/core/src/git-worktree.ts`: Codex's worktree trust resolution
  (`trust.rs`, Apache-2.0), for HN107.
- `packages/adapter-opencode/src/skill-policy.ts`: OpenCode's
  `Wildcard.match` (MIT), emitted into generated OpenCode plugins. Its
  origin was named only in `.capture/skill-invocation/README.md`.

Three constraints shape any answer:

- **Artifacts are dependency-free** (ADR-0006). Whatever a hook uses is
  bundled at the consumer's build, so a runtime dependency of the SDK is
  inlined there, not installed beside the hook.
- **The SDK installs nothing for authoring** (ADR-0040). It has no
  `dependencies`; Zod is a peer needed only by its `/schemas` subpath.
- **Notices follow bytes.** `licenseNoticesPlugin`
  (`packages/core/src/bundle-support.mjs`) attributes each bundled input to
  its nearest `package.json` and carries that package's licence and notice
  files into the output, only when the input has bytes in it. A hand copy has
  no package, so it gets no notice.

## Decision

1. **Where code runs in Hooknostic's own processes, import the package.** The
   CLI, the compiler, build scripts and tests take the real package as a
   dependency, with Renovate and advisories on it: core's `materialize.ts`
   imports cross-spawn, the launcher bundler imports esbuild.

2. **Where code ships in the published SDK or in generated artifacts, build
   the real package in.** The bytes that ship are the package's own, taken at
   Hooknostic's build from a devDependency (for the SDK) or from the CLI's own
   dependency (for an artifact the CLI generates). Consumers install nothing
   for it. Building it in requires:
   - the version pinned by the lockfile and tracked by Renovate; where the
     code's behaviour is load-bearing, an explicit reviewed version and file
     hash that the build checks, so that a new release stops the build until
     someone has reviewed it;
   - a check that fails the build loudly if the package moves the file, adds
     a dependency to it, or renames or changes what Hooknostic uses;
   - the origin's licence notice carried with exactly the bytes that use it;
   - tests of the result, not of the copied part alone: what reaches the
     user, through every step of Hooknostic's own code around it.

3. **Copy or translate only where no package fits**: the source is not
   published as a usable package (Codex is Rust; OpenCode's matcher is
   internal to its app). A copy records, where the code is: its origin
   (project, file and function), the release or commit it was reviewed at,
   why no package fits, and its licence with the notice the licence asks for.
   Its origin's release is tracked like a dependency's (amended 2026-12-18):
   recorded once in `scripts/translated-origins.json` with the SHA-256 of each
   upstream file the copy mirrors, and once as a marker in the copy's
   provenance comment, both updated by Renovate; a check fails until every
   upstream file that changed in a new release has been reviewed against the
   copy and its hash recorded (`docs/dependencies.md`, "Reviewing a
   translated origin"). That release is a fact about the source, not about
   which harness builds work, which stays in the adapters' `validatedOn`
   records (ADR-0008).

4. **A release or advisory of built-in code means reviewing everything around
   it.** For cross-spawn that is all of `runProcess` and the MCP launcher,
   not only the quoting: lookup, batch-file recognition, how cmd.exe is
   started, the refusals and the quoting (`docs/dependencies.md`, "Reviewing
   a cross-spawn release"). The flaws above were in the quoting, but a flaw in
   any of those steps alters what reaches the program just as surely.

### Applied

The owner chose, before this record merged, to build in cross-spawn 8.0.0
rather than 7.1.2 (2026-12-17). It is ES modules, with an `exports` map that
exports neither of the files below; they are taken by their path in the
installed package.

- **SDK.** `runProcess` loads `batchCommand` and `batchArgument` from
  `dist/vendor/cross-spawn/`, which the SDK's build
  (`packages/sdk/scripts/inline-vendored.mjs`) bundles from cross-spawn's
  `src/util/escape.js` and `src/util/validate.js`, with cross-spawn's LICENSE
  and a manifest naming it. 8's quoting relies on its validation having run,
  so each function validates, then quotes. The build refuses any cross-spawn
  but the reviewed one (8.0.0 and the SHA-256 of each file it takes), checks
  fixed vectors, refusals included, and fails if a file moved or anything
  imports a file it does not list. `runProcess`'s lookup, its cmd.exe switches
  and its own refusals stay its own and come first, as documented:
  cross-spawn's `parse.js` would undo three recorded fixes. Then 8's rules
  refuse a batch file whose path holds `^` or `%`, which a batch file reading
  its own path (as through `%~dp0`) would have cmd.exe expand or drop; that is
  a `spawn` failure that says so, with nothing started. `runProcess` loads the
  module only on the batch-file path, so a hook that never calls it carries
  none of it, notice included, and turns any failure of the module into a
  refusal: it still never throws.
- **MCP launcher.** It starts every server with cross-spawn's public `spawn`,
  whole, from the cross-spawn the CLI's install resolves: 8's lookup, its
  refusals, its quoting and its switches, `/q` among them. What 8 refuses, and
  a command its lookup cannot read (on Windows, an App Execution Alias such as
  `python3`; cross-spawn pull request #217), are reported in the launcher's
  own words, with what to do, and nothing starts. A launcher is not built on a
  cross-spawn older than 8.0.0, nor on 9.0.0 or later (a prerelease of 8.0.0
  or of 9.0.0 included): the build fails with HN301 naming the folder and
  version found. A consumer takes an 8.x fix by updating cross-spawn and
  rebuilding, without a Hooknostic release.
- **Elsewhere.** The compiler's materializer, the playback test helper and two
  capture probes use 8's public `spawn` and `spawnSync`. The playback helper
  looks a harness up by its own reading of PATH, since 8 has no lookup to
  offer.
- **Translations.** The arborist, Codex and OpenCode code stays translated,
  for the reasons in point 3, and now records its origin, version and licence
  where it is, with notices in `NOTICE` files that the packages ship.
  (Superseded for arborist, and for how the others are tracked, below.)

### Applied, 2026-12-18

- **arborist.** The port of `dep-valid` assumed that matching the consumer's
  npm ruled out a package. It did not: the port pinned a behaviour too (npm
  10's, it turned out, not that of the 10.0.2 it named), and the runtime
  package check runs in Hooknostic's own build, on the author's lockfile, not
  in an artifact. agent-plugin now builds in `@npmcli/arborist`'s own
  `lib/dep-valid.js` and `lib/from-path.js` (point 2), from a devDependency,
  as the SDK does cross-spawn's files: a reviewed version and SHA-256 per
  file, fixed vectors, the files' `require` of `semver`, `npm-package-arg`
  and `node:path` answered with agent-plugin's own imports (whose versions
  must satisfy arborist's ranges), and arborist's `LICENSE.md` beside the
  bytes. The published agent-plugin and the CLI install no arborist. The
  check's spec policy, graph walk, overrides and install-script rule stay its
  own. A test loads each case into the virtual tree of the arborist inside
  npm 10, 11 and 12 (devDependencies, one major line each) and requires the
  check to decide each edge as they do, apart from two rules of its own that
  are stricter on purpose.
- **Codex and OpenCode.** Still translated (point 3), now tracked: Renovate
  offers Codex's plain `rust-vX.Y.Z` tags, with the commit each names, and
  OpenCode 1.x releases of `opencode-ai`, in one weekly pull request; the
  `dependency-policy` job fails it until the upstream files that changed are
  reviewed. The NOTICE files, and the notice emitted with the OpenCode
  matcher, name the origin without a release, so a bump changes no generated
  artifact.

### Amended, 2026-12-19

- **arborist source.** The reviewed `lib/dep-valid.js` and `lib/from-path.js`
  now come from the `@npmcli/arborist` 10.0.5 bundled inside the `npm-12`
  devDependency, not a separate `@npmcli/arborist` devDependency. The latter
  resolved `pacote` 22.0.2's `tar` 7.5.24, under 22 advisories patched only in
  tar 8, whose API is incompatible with pacote's stream use; removing the
  separate dependency clears the lockfile and leaves the built-in bytes,
  hashes and licence unchanged. A catalog tracking pin no manifest references
  keeps Renovate tracking upstream arborist releases without installing its
  tree, and the build refuses a pin the bundled copy does not satisfy;
  because the pin is not resolved in a lockfile, arborist advisories require
  direct review rather than Dependabot alerts. Renovate gives the pin and
  `npm-12` their own pull requests for the review gates
  (`docs/dependencies.md`, 2026-12-19).

## Consequences

- A cross-spawn fix reaches `runProcess` only with a Hooknostic release; one
  that changes a file the SDK takes also needs the review in point 4 before
  the SDK builds. A cross-spawn release, even a patch, fails the SDK build
  until then, so Renovate keeps it out of the grouped pull request, and the
  bump lands together with the reviewed version in one pull request to
  `master`.
- A hook that calls `runProcess` carries cross-spawn's two files and its MIT
  notice; one that does not grows by nothing from this. The SDK's NOTICE for
  the translated Codex code adds 374 bytes to every artifact, measured on a
  real `hooknostic build` in `docs/dependencies.md`; 15 fewer since it names
  no Codex release (2026-12-18).
- `src/util/escape.js` and `src/util/validate.js` are internal files: semver
  does not protect them, and 8's `exports` map says so. The SDK's source
  imports them by their path in `node_modules`, which works wherever the
  repository's install puts cross-spawn beside the SDK; a published SDK
  carries them bundled and resolves nothing.
- On Windows, until cross-spawn fixes its lookup (pull request #217), an MCP
  server named through an App Execution Alias (`python3`, `winget`) does not
  start through the launcher; naming the real program, such as a virtual
  environment's `Scripts\python.exe`, does.
- The CLI's code-splitting bundle drops chunks nothing imports, because
  esbuild makes one of every `import()` target, `runProcess`'s included.
- A new arborist version bundled by the resolved `npm-12`, even a patch,
  fails agent-plugin's build until the check is reviewed against it, as
  cross-spawn's fail the SDK's; an upstream arborist release fails the
  catalog-pin check until `npm-12` bundles a version that satisfies it, even
  though the release's own tree is not installed. arborist's `dep-valid` takes
  arborist's own node objects, which semver does not protect: the check builds
  the fields it reads, and the npm 10/11/12 test is what shows they are still
  the ones `npm ci` hands it.
- A Codex or OpenCode release that changes a mirrored file fails the weekly
  pull request's `dependency-policy` job until someone reviews it; one that
  does not passes, and merging it is the record that the copy still matches.
  Codex ships stable releases several times a week, so most weeks bring that
  pull request. The check reads only the files listed: a change elsewhere
  that alters what a copy should do (a caller, a config schema) is caught by
  the captures and playback (ADR-0008), not here.

## Strongest argument against

Building in from a file the package does not export couples the SDK to
cross-spawn's private layout, and the coupling has already been broken:
8.0.0 closed the path the same day 7.1.2 shipped the fix. On the day a fix
exists only in 8.x, the built-in path fails, and the choices are to reach
around the `exports` map to bundle a private file, or to copy again, under
time pressure, which is exactly when a copy goes wrong. Meanwhile no consumer
can take a cross-spawn fix for `runProcess` without waiting for Hooknostic.

The answer recorded with the decision: the failure is loud and at
Hooknostic's build, never silent at a user's; the 7.x line still carries the
fix; a private file can still be bundled by its path, the bytes and the
contract check unchanged; and the alternative below hits the same `exports`
map, at the consumer's build or at runtime instead of at Hooknostic's.

That day came before this record merged: on adopting 8.0.0 the build reaches
around the `exports` map by path, and the reviewed hashes cover both files it
takes.


## Option not chosen: a runtime dependency

The SDK could depend on cross-spawn at runtime and load `escape.js` lazily.
A consumer could then take a fix with `npm update` and a rebuild, without a
Hooknostic release, and `npm audit` would show cross-spawn's advisories to
consumers directly. Not chosen, because:

- every author would install cross-spawn's tree for authoring: six packages
  (54 KB) for 7.1.2, four (38 KB unpacked) for 8.0.0, including
  the many who never call `runProcess`, against ADR-0040's position;
- the import would still reach an unexported file, so a consumer resolving
  a release that moved it would break `runProcess` at their build or at
  runtime, not at Hooknostic's;
- Yarn Plug'n'Play would read one more package through Yarn's install at
  every consumer build;
- an artifact already built needs rebuilding to take any fix either way.
