# OpenCode 2.x `tool.cwd` canonicals

The canonical events of three captured inputs in the parent directory,
decoded for a target range that rates `tool.cwd` (ADR-0045): the profiles
`>=2.0.17 <2.0.29` and `>=2.2.0 <3`. They differ from the parent's canonicals
only by `tool.cwd`. They live apart because the adapter contract reads the
parent against the recommended range, which reaches `>=2.0.29 <2.2.0`, where
the field is not rated, so the decoder leaves it off there.
`packages/adapter-opencode/src/v2/adapter.test.ts` decodes the parent's inputs
with the field on and compares them with these.

| Canonical | Input | Build captured on |
| --- | --- | --- |
| tool-shell-workdir-before | `../tool-shell-workdir-before.input.json` | 2.0.17 (captured; the command printed its working directory) |
| tool-shell-workdir-after | `../tool-shell-workdir-after.input.json` | 2.0.17 (captured; its output is that directory) |
| tool-shell-cwd-renamed-before | `../tool-shell-cwd-renamed-before.input.json` | 2.4.5 (captured; the command ran there) |

Each `workdir` is a Windows drive-letter path, and each event's directory
(`session.cwd`) is one too, so the path convention is Windows'.

## Not established: `>=2.0.29 <2.2.0`

No build of that range was driven with an explicit `workdir`. The capture
that would establish it: on one build of the range (Windows, isolated state,
the loopback model), one `shell` call whose `workdir` is an absolute path
distinct from the project, such as `<project>\working directory`, recording
its `execute.before`, its completed `execute.after`, and the command's printed
working directory. `.capture/opencode-v2/drive.mjs`'s scripted shell call with
a `workdir` (the 2.0.17 drive behind `tool-shell-workdir-before`) is the
procedure, run against that build's binary.
