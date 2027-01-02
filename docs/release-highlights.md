# Security update for plugin file matching

Hooknostic 0.16.1 updates `minimatch` to 11.0.33 in the CLI and raises the
minimum version in `@hooknostic/agent-plugin` to 11.0.33. This addresses
[GHSA-58cg-cf7x-xrp8](https://github.com/isaacs/minimatch/security/advisories/GHSA-58cg-cf7x-xrp8):
compiling a malformed glob pattern can stall the Node.js process. Hooknostic
uses the matcher to decide which files to exclude when loading a plugin.

## Upgrading from 0.16.0

Upgrade the CLI and SDK together. The CLI bundles its own copy of `minimatch`,
so updating your project's lockfile alone cannot patch an existing CLI.

```sh
npm install --save-dev hooknostic@0.16.1 @hooknostic/sdk@0.16.1
```

If you depend directly on `@hooknostic/agent-plugin`, upgrade it to 0.16.1
and commit the updated lockfile. No hook or configuration changes are required.

## Compatibility and notices

Playback checks passed on newer versions of Claude Code, Codex, GitHub Copilot
CLI, OpenCode v2 and Pi. The [validation records](harness-support.md) describe
what each check covered. This patch adds no new hook capabilities.

The CLI's `THIRD_PARTY_NOTICES.txt` continues to credit the libraries used by
the updated matcher. See the [dependency notes](dependencies.md#minimatch-security-floor-and-cli-notices-2027-01-01)
for details and the [README](../README.md) for installation instructions.
