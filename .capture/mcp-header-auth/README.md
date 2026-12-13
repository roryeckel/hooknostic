# Remote MCP: a rejected header and OAuth

Question (issue #374): a project declares a remote MCP server whose only
credential is a static header, such as `Authorization: Bearer ${TOKEN}`. When
the server rejects that header, does the harness fail the server, or does it go
looking for an OAuth sign-in? Where it looks, is there a switch that stops it,
and can a generated integration write that switch?

Evidence class: **live-probe**, native Windows, 2026-12-13. Every run is
model-free or uses a loopback model; no credential is read and no paid model is
called. What the vendors' documentation says is **doc-derived** and marked so.

## The peers

Each case gets a loopback peer of its own, so its requests are attributable.

- **Header-only** (`peer.mjs`): a legacy Streamable HTTP server at `/mcp` with
  no OAuth issuer. It accepts `Authorization: Bearer <token>` or
  `x-api-key: <token>` and answers anything else `401` with no body. Every other
  path is `404`, the well-known OAuth metadata documents and `/register`
  included. With `challenge`, the `401` carries `WWW-Authenticate: Bearer` and
  no resource metadata. `packages/cli/test/mcp-peers.test.ts` holds it to that.
- **OAuth issuer** (`../opencode-v2/oauth-mcp.mjs`): the protected resource the
  OAuth audits use, which serves metadata, registration and token endpoints.
  Here its declaration carries a wrong header, so a client that has a switch
  shows it even where a sign-in would be possible. Its `401` carries a
  `WWW-Authenticate` challenge naming its resource metadata.

Both tokens are synthetic. A request is recorded by method, path, JSON-RPC
method and which credential header it carried.

## How to reproduce

From the repository root, after `pnpm run bundle` (the OpenCode run drives the
bundled CLI's `sync`):

```powershell
# OpenCode, either family, read from --version
$env:HKN_OPENCODE_BINARY = "<native opencode.exe>"
node .capture/mcp-header-auth/opencode.mjs [--scratch <dir>] [--out <file>]

# The other harnesses
node .capture/mcp-header-auth/clients.mjs claude  [--scratch <dir>] [--out <file>]
node .capture/mcp-header-auth/clients.mjs codex   [--scratch <dir>] [--out <file>]
node .capture/mcp-header-auth/clients.mjs pi      [--scratch <dir>] [--out <file>]
node .capture/mcp-header-auth/clients.mjs copilot [--scratch <dir>] [--out <file>]
```

- `--scratch` names the folder the harness runs in ([conventions](../README.md));
  each run makes a fresh folder under it and leaves it. Without the option the
  run uses a temporary folder and removes it when it ends, however it ends.
  `--out` writes the record and never over an existing file.
- **A run that did not observe its cases writes no record** and exits 1: a case
  not listed or still pending, a start that timed out, a sign-in lookup that
  failed, or a control (the server whose header the peer accepts) that did not
  connect. A failed run is never read as a negative observation.
- Each harness starts in a checked launch (`scripts/isolated-launch.mjs`) with
  homes of its own, and so do the tools the OpenCode runner starts itself (git,
  the bundled CLI, npm), with npm's and pnpm's inherited settings dropped. The
  launch for the other harnesses also drops GitHub host and `gh` settings, as
  the playback lane does for a Copilot child.
- Every harness tree a runner starts is stopped when the runner ends
  (`../opencode-permission/process-tree.mjs`).
- **Where the scratch folder is matters for OpenCode.** OpenCode 2.x reads
  `.claude`, `.agents`, `.opencode` and `opencode.json(c)` from every folder
  above the project, and 1.x reads `.opencode` up to its worktree's root. The
  runner reports that limit before it starts, and initialises the project as a
  git worktree. The committed records were made under a scratch folder with no
  such folder above it.
- **OpenCode 1.x needs a prepared plugin dependency.** It installs
  `@opencode-ai/plugin` into every configuration folder that holds a plugin
  before it loads one, and waits on it. The runner installs it first, which
  needs the npm registry or a filled cache.
- `pi` needs `HKN_PI_SCRATCH_ROOT` and `HKN_PI_BINARY`
  ([scratch installs](../pi/README.md#scratch-installs)). `copilot` takes
  `COPILOT_BINARY`. With auto-update left on, a native Copilot binary starts
  the newest build in `%LOCALAPPDATA%\copilot\pkg`, whatever its own version
  ([Copilot capture](../copilot/README.md)); the runner turns auto-update off
  and its launch has a `LOCALAPPDATA` of its own, and each record holds the
  version the binary reported there.
- A runner must start the harness asynchronously. The peers answer from the
  runner's own event loop, so a synchronous start leaves every connection
  unanswered until the harness times out. The first draft of these probes did
  exactly that, and its results were discarded.

The committed records are the second run of each. The first was made before
the runners gained the launch, cleanup and control checks above. Every status,
error and sign-in entry came out the same; only how many times Copilot, and
OpenCode 2.5.1 in one case, repeated a request differed.

## OpenCode

`opencode.mjs` runs `serve` and reads the MCP status route (`/api/mcp` on 2.x,
`/mcp` on 1.x). One run declares its cases by three routes:

- a **host layer** (`OPENCODE_CONFIG_CONTENT`), as a user writes the entry:
  every row of the table below;
- a **probe plugin**, through the route a generated module uses (the v2 MCP
  editor, or the v1 `config` hook): a rejected header at the header-only peer,
  with and without the switch;
- the **generated module**: `hooknostic sync` over a direct source whose headers
  are `Bearer ${NAME}` references. With
  `components.mcpOverrides.opencode.servers.<name>.oauth: false`: an accepted
  header, a rejected one at each peer. Without it: a rejected one at the
  header-only peer.

Two more cases replace a host entry that carries `oauth: false`, one by the
probe plugin and one by the generated module.

Records: `observations/opencode-1.18.18.json`, `opencode-2.0.17.json`,
`opencode-2.5.1.json`. Where two routes declared the same thing they agreed on
every build, so the table has one row per declaration.

| Declared header, peer | `oauth` | 1.18.18 | 2.0.17 | 2.5.1 |
| --- | --- | --- | --- | --- |
| accepted, header-only | unset | connected | connected; sign-in listed | connected; sign-in listed |
| accepted, header-only | `false` | connected | connected; none listed | connected; none listed |
| rejected, header-only | unset | `needs_auth`; OAuth metadata requests and `POST /register` | `needs_auth` ("requires a login before it can register a client"); OAuth metadata requests; sign-in listed | `needs_auth` ("Unauthorized"); no OAuth request; sign-in listed |
| rejected, header-only | `false` | `failed` ("SSE error: Non-200 status code (401)"); no OAuth request | `failed` ("Error POSTing to endpoint"); no OAuth request; none listed | `needs_auth` ("Version negotiation failed: the server requires authorization (HTTP 401)"); no OAuth request; none listed |
| rejected, OAuth issuer | unset | `needs_auth`; OAuth metadata requests and `POST /register` | `needs_auth`; OAuth metadata requests; sign-in listed | `needs_auth`; no OAuth request; sign-in listed |
| rejected, OAuth issuer | `false` | `failed`; no OAuth request | `failed`; no OAuth request; none listed | `needs_auth`, error names the 401; no OAuth request; none listed |

"Sign-in listed" is a 2.x observation: the status entry carries an
`integrationID`, and that integration lists an `oauth` method. The runner reads
it on 2.x only. Whether 1.x offers a sign-in for a `needs_auth` server was not
read, and no cell above says it does.

- **The switch exists and has an effect on all three builds**, in a host layer,
  through the v2 MCP editor, through the v1 `config` hook, and as the generated
  module writes it. `editor.set` kept `oauth: false`, and `editor.get` reported
  it for a host entry.
- **Without it, a rejected header never ends `failed`.** The reporter's concern
  holds across the adapter's ranges. 1.18.18 and 2.0.17 also ask a server with
  no issuer for OAuth metadata at connect, and 1.18.18 goes on to
  `POST /register`, issuer or not. 2.5.1 requests no OAuth metadata at connect;
  its one request is the `server/discover` probe that was refused.
- **On 2.5.1 the switch no longer turns `needs_auth` into `failed`.** It removes
  the listed sign-in and changes the error to one that names the 401. Which
  build between 2.0.17 and 2.5.1 changed this is not established.
- **A header and the switch do not conflict.** A server whose header was
  accepted connected with `oauth: false` on every build.
- **A host entry's `oauth: false` does not survive replacement.** A same-named
  declaration without it, from the probe plugin or the generated module,
  replaced the host's entry, and the server behaved as with `oauth` unset.

OpenCode's documentation (https://opencode.ai/docs/mcp-servers, fetched
2026-12-13, doc-derived) says the same of the default: "OAuth is enabled for
remote servers unless `oauth` is `false`", and "Use `oauth: false` only when the
server exclusively uses an API key or another header credential".

## The other harnesses

`clients.mjs` declares the cases in each harness's own user-level file, a `url`
and its `headers`, and reads what the harness reports. That is not the route
every project projection takes: pi's registers its servers from an extension,
and the Codex and Copilot projections write project files.

Records: `observations/claude.json`, `codex.json`, `pi.json`,
`copilot-1.0.102.json`, `copilot-1.0.123.json`.

| Harness, build | Rejected `Authorization` header | Rejected `x-api-key` header, or no header |
| --- | --- | --- |
| Claude Code 2.1.345 (`claude mcp list`) | "Failed to connect — Server rejected the configured Authorization header (HTTP 401) … OAuth fallback is disabled when headers.Authorization is set."; no OAuth request, with or without an issuer | OAuth metadata requests. Without an issuer, `POST /register` too, and "Failed to connect — Dynamic Client Registration rejected (HTTP 404)". With one, "Needs authentication" |
| Codex 0.177.3 (`codex mcp list --json`) | `auth_status: bearer_token`; no request at all, for `http_headers` and for `bearer_token_env_var` | OAuth metadata requests; `unsupported` without an issuer, `not_logged_in` with one |
| Codex 0.177.3 (`codex exec`, loopback model answering 503) | one `initialize`, no OAuth request; "MCP server unavailable" | the same |
| pi 1.3.0 (`pi mcp list`) | "failed: MCP server requires authentication"; one request | "needs sign-in"; one request |
| GitHub Copilot CLI 1.0.102 and 1.0.123 (print-mode session, loopback model) | requests for OAuth protected-resource metadata, the header sent along; the server's tool not offered to the model | the same |

- **Claude Code and pi report the server failed, and make no OAuth request, for
  a rejected `Authorization` header.** With `x-api-key`, or no header, both
  looked for a sign-in. `x-api-key` is the only other header name that was run.
- **Codex makes no OAuth request for a declared `Authorization` header**, from
  `mcp list` or from a session. Its difference between the columns is in
  `mcp list` alone: a session requested no OAuth metadata in any case. What a
  session says follows the 401, not the header: "HTTP response error" for a
  bare 401, and "authentication required; sign in to the MCP server" where the
  401 carried a `WWW-Authenticate` challenge, the `Authorization` cases
  included. So Codex does not look for a sign-in there, but it can still tell
  the user to sign in.
- **Copilot requests OAuth metadata either way**, on both builds. It repeated
  the probe and the metadata requests once in some cases and not in others, in
  no pattern across the two runs of each build; the counts are not a finding.
  `copilot mcp list` contacted no server (`list.requests` is 0), which is why a
  session is run. The session printed only the model's reply (`printed`), so no
  MCP status was read: the record is the requests and whether the model was
  offered each server's tool.
- **No per-server switch is documented for any of the four** (doc-derived, each
  fetched 2026-12-13 unless noted):
  - Claude Code: "If you configure an `Authorization` header, Claude Code uses
    it as the server's credential and doesn't fall back to OAuth for that
    server" (https://code.claude.com/docs/en/mcp). Its `oauth` object configures
    a sign-in; nothing turns one off.
  - Codex: the per-server `auth` is "Authentication to try after configured
    bearer tokens and authorization headers", `oauth` by default, and "Run
    `codex mcp login <server-name>` separately to start an MCP OAuth login"
    (https://developers.openai.com/codex/mcp).
  - pi: "OAuth applies to HTTP servers without an `Authorization` header", and
    "Shell commands do not load extensions" (`docs/mcp.md` in the installed
    1.3.0 package).
  - Copilot: the remote fields are `oauthClientId`, `oauthScopes`,
    `oauthPublicClient` and `oauthGrantType`
    (https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference).

## Consequence

- `components.mcpOverrides.<target>.servers.<name>.oauth: false` says a remote
  server authenticates with its declared headers only. OpenCode's generated
  module writes `oauth: false` for it, on both families. Any other target fails
  the build with HN205 instead of dropping the setting. The decision is the
  2026-12-13 amendment to
  [ADR-0015](../../docs/decisions/0015-project-integration.md).
- The setting is never inferred from declared headers: the verified
  `project-oauth` drive declares a header and signs in with OAuth.
- OpenCode's `agent-plugin.mcp.streamable-http` rationale now states the
  default. Its level is unchanged, and no deviation is declared.
- A validation record on each adapter's project profile carries what its
  harness did. No other adapter's level, rationale or output changed.

`mutations.json` records each mutant the new tests were run against.

## Not established

- **Linux and macOS.** Every run here is native Windows.
- **A legacy SSE peer.** OpenCode 1.x serves both remote transports from one
  `remote` entry, so `oauth: false` is written for an `sse` server too. Only a
  Streamable HTTP peer was run.
- **An OpenCode session, and 1.x's sign-in.** These runs read the status route.
  What a model session shows the user for `needs_auth`, and whether 1.x offers
  a sign-in for such a server, were not observed.
- **The OpenCode builds between the three run**, and which one stopped asking
  for metadata at connect and stopped reporting `failed`.
- **Package delivery.** The override is direct-source-only; a packaged remote
  server was not run here.
- **Header names other than `Authorization` and `x-api-key`**, and Codex's
  `env_http_headers`, which the Codex projection writes for a `${NAME}` header.
- **pi through an extension.** The servers were declared in `mcp.json`. One
  registered with `pi.registerMcpServer`, the projection's own route, was not
  run, and that `pi mcp list` would not load one is read from pi's
  documentation.
- **Copilot's status.** Whether an interactive session lists the server as
  `needs-auth` or failed was not observed.
- **Project files.** Every declaration was user-level; `.codex/config.toml`
  and a workspace `.mcp.json` need trust and were not used.
- **A switch nobody documents.** The absence of a per-server switch on the four
  other harnesses is read from documentation, not from their binaries.
- **The runners under a host.** `scripts/opencode-capture-runners.test.mjs`
  does not start these runners, so no suite checks them as an OpenCode host
  would start them, and the launch inventory does not pin them.
