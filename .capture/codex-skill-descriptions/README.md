# Codex skill descriptions

Question: why did the Codex playback case "runs repository-local integration
without installing a plugin" fail on Codex 0.177.4 (issue #398)? Its first
assertion required the project skill's description, `local-skill-marker`, in
the model's input. Does a user-layer setting restore the description, and how
does the reference build 0.148.0 treat that setting?

## Evidence

| Source | Class | What it shows |
| --- | --- | --- |
| Scheduled harness-watch run 49413878041, job 152096432779, on Linux with Codex 0.177.4 | captured | Under Codex's defaults the skill list held `- local-sample: (file: r1/local-sample/SKILL.md)`: the name and a short path, under a roots table that maps `r1` to the project's `.agents/skills`. No description. The skill was projected and discovered. |
| Local loopback playback on Windows, 2026-12-14, Node 24.20.0, Codex 0.148.0 and 0.177.4 | live-probe | See "Results". |
| `codex-rs/features/src/lib.rs` at `rust-v0.148.0`, `rust-v0.160.0`, `rust-v0.170.0`, `rust-v0.175.0`, `rust-v0.176.0` and `rust-v0.177.4` | source reading | The feature key `omit_skill_descriptions` is absent at 0.148.0 and 0.160.0. It is under development, off by default, at 0.170.0 and 0.175.0, and stable, on by default, at 0.176.0 and 0.177.4. At 0.148.0, a `[features]` key the build does not know reaches `tracing::warn!("unknown feature key in config: …")` and is otherwise ignored. |
| OpenAI, [Skill descriptions in Codex CLI](https://learn.chatgpt.com/docs/build-skills#skill-descriptions-in-codex-cli) | doc-derived | 0.175.0 listed name, location and description; from 0.176.0 the default list has only names and locations; `omit_skill_descriptions = false` under `[features]` in `~/.codex/config.toml` restores descriptions. |

The 0.176.0 boundary rests on the documentation and the source reading. No
build between 0.148.0 and 0.177.4 was run.

## Method

The two playback cases in `packages/cli/test/harness-playback.test.ts` ran
through the repository's own launch (`codexLaunch`): a scratch `CODEX_HOME`,
the loopback model server, no credentials and no model spend. Each build was
installed with `npm install --ignore-scripts` into a prefix of its own, put first
on `PATH` for the run, and checked by the suite's version test.
`HOOKNOSTIC_PLAYBACK_VERSION` named 0.177.4. The global install was not
changed. A temporary instrument wrote each request's `local-sample` lines and
whether Codex's output mentioned an unknown feature key; it was removed before
commit.

- **Default:** the case "lists a repository-local skill by name and path under
  Codex's defaults", with no user-layer setting.
- **Setting on:** the repository-local case, with `[features]
  omit_skill_descriptions = false` appended to the drive's scratch
  `CODEX_HOME/config.toml`, Codex's user layer. The project's
  `.codex/config.toml`, the artifact under test, does not carry the key; the
  case asserts so.

## Results

| Build | Default listing | Setting on | Codex output about the key |
| --- | --- | --- | --- |
| 0.148.0 | `- local-sample: local-skill-marker (file: <absolute path>/.agents/skills/local-sample/SKILL.md)` | the same | none; the session ran and the case passed |
| 0.177.4 | `- local-sample: (file: r1/local-sample/SKILL.md)` | `- local-sample: local-skill-marker (file: r1/local-sample/SKILL.md)` | none; the case passed |

With the setting on, every assertion of the repository-local case passed on
both builds: the MCP server's root, working directory, data directory and
argv, `env_vars` in the project config, the Streamable HTTP server, and the
`tool.before` trace. Before this change, the description assertion came first,
so CI's 0.177.4 run never reached those assertions.

## Consequences

- No hooknostic delivery defect and no change to a capability claim. On both
  builds the projected skill is discovered and listed by name and path. What
  changed is Codex's default for descriptions.
- hooknostic writes no `[features]` key. Whether a description reaches the
  model is the user's Codex setting. The project's own config outranks the user
  layer, so a projected key would override the user's choice.
- The Codex playback lane asserts the default listing by name and path on
  every build, and turns descriptions on only in the drive's scratch user
  layer for the repository-local case. That case now asserts the description
  last.

## Mutants

Each ran on the local playback described above:

- The default case expecting `local-skill-marker` too: passed on 0.148.0,
  failed on 0.177.4.
- The repository-local case without the scratch setting: failed on 0.177.4,
  at its final assertion, the description. Every MCP assertion before it
  passed.

## Limits

- Windows only locally; the 0.177.4 default was captured on Linux by CI. The
  setting-on result on Linux awaits the next harness-watch run.
- No warning about the unknown key appeared in `codex exec` output on 0.148.0.
  Codex's own log files were not read, so the source-read warning was not
  observed.
- Only a project `.agents/skills` skill was probed: no plugin or user skills.
