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
  no resource metadata.
- **OAuth issuer** (`../opencode-v2/oauth-mcp.mjs`): the protected resource the
  OAuth audits use, which serves metadata, registration and token endpoints.
  Here its declaration carries a wrong header, so a client that has a switch
  shows it even where a sign-in would be possible.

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
  run uses a temporary folder and removes it. `--out` writes the record and
  never over an existing file.
- Each harness starts in a checked launch (`scripts/isolated-launch.mjs`) with
  homes of its own.
- **Where the scratch folder is matters for OpenCode.** OpenCode 2.x reads
  `.claude`, `.agents`, `.opencode` and `opencode.json(c)` from every folder
  above the project, and 1.x reads `.opencode` up to its worktree's root. The
  runner reports that limit before it starts, and initialises the project as a
  git worktree. The committed records were made under a scratch folder with no
  such folder above it.
- **OpenCode 1.x needs a prepared plugin dependency.** It installs
  `@opencode-ai/plugin` into every configuration folder that holds a plugin
  before it loads one, and waits on it. The runner installs it first, as the
  playback lane does, which needs the npm registry.
- `pi` needs `HKN_PI_SCRATCH_ROOT` and `HKN_PI_BINARY`
  ([scratch installs](../pi/README.md#scratch-installs)). `copilot` takes
  `COPILOT_BINARY`: a native binary starts its own build only when
  `LOCALAPPDATA` holds no newer one, which a checked launch guarantees.
- A runner must start the harness asynchronously. The peers answer from the
  runner's own event loop, so a synchronous start leaves every connection
  unanswered until the harness times out. The first draft of these probes did
  exactly that, and its results were discarded.

## OpenCode

`opencode.mjs` runs `serve` and reads the MCP status route (`/api/mcp` on 2.x,
`/mcp` on 1.x). One run declares every case three ways:

- a **host layer** (`OPENCODE_CONFIG_CONTENT`), as a user writes the entry;
- a **probe plugin**, through the route a generated module uses: the v2 MCP
  editor, or the v1 `config` hook;
- the **generated module**: `hooknostic sync` over a direct source whose headers
  are `Bearer ${NAME}` references, with and without
  `components.mcpOverrides.opencode.servers.<name>.oauth: false`.

Records: `observations/opencode-1.18.18.json`, `opencode-2.0.17.json`,
`opencode-2.5.1.json`. The three routes agreed on every build, so the table has
one row per declaration.

| Declared header, peer | `oauth` | 1.18.18 | 2.0.17 | 2.5.1 |
| --- | --- | --- | --- | --- |
| accepted, header-only | unset | connected | connected, sign-in offered | connected, sign-in offered |
| accepted, header-only | `false` | connected | connected, none offered | connected, none offered |
| rejected, header-only | unset | `needs_auth`; 4 OAuth metadata requests and `POST /register` | `needs_auth` ("requires a login before it can register a client"); 4 metadata requests; sign-in offered | `needs_auth` ("Unauthorized"); no metadata request; sign-in offered |
| rejected, header-only | `false` | `failed` ("SSE error: Non-200 status code (401)"); no OAuth request | `failed` ("Error POSTing to endpoint"); one request; none offered | `needs_auth` ("Version negotiation failed: the server requires authorization (HTTP 401)"); one request; none offered |
| rejected, OAuth issuer | unset | `needs_auth`; metadata requests and `POST /register` | `needs_auth`; metadata requests; sign-in offered | `needs_auth`; no metadata request; sign-in offered |
| rejected, OAuth issuer | `false` | `failed`; no OAuth request | `failed`; one request; none offered | `needs_auth`, error names the 401; none offered |

"Sign-in offered" is the v2 status entry's `integrationID`, whose integration
lists an `oauth` method. 1.x has no such field.

- **The switch exists and works on all three builds**, in a host layer, through
  the v2 MCP editor, through the v1 `config` hook, and as the generated module
  writes it. `editor.set` kept `oauth: false`, and `editor.get` reported it for
  a host entry.
- **Without it, a rejected header never ends `failed`.** The reporter's concern
  holds across the adapter's ranges. 1.18.18 and 2.0.17 also ask a server with
  no issuer for OAuth metadata at connect, and 1.18.18 goes on to
  `POST /register`, issuer or not. 2.5.1 asks for nothing at connect and offers
  the sign-in.
- **On 2.5.1 the switch no longer turns `needs_auth` into `failed`.** It removes
  the sign-in and changes the error to one that names the 401. Which build
  between 2.0.17 and 2.5.1 changed this is not established.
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

`clients.mjs` declares the cases in the harness's own user-level file, in the
shape the project projection writes, and reads what the harness reports.

Records: `observations/claude.json`, `codex.json`, `pi.json`,
`copilot-1.0.102.json`, `copilot-1.0.123.json`.

| Harness, build | Rejected `Authorization` header | Rejected `x-api-key` header, or no header |
| --- | --- | --- |
| Claude Code 2.1.345 (`claude mcp list`) | "Failed to connect — Server rejected the configured Authorization header (HTTP 401) … OAuth fallback is disabled when headers.Authorization is set."; no OAuth request, with or without an issuer | OAuth metadata requests and `POST /register`; "Failed to connect — Dynamic Client Registration rejected (HTTP 404)" without an issuer, "Needs authentication" with one |
| Codex 0.177.3 (`codex mcp list --json`) | `auth_status: bearer_token`; no request at all, for `http_headers` and for `bearer_token_env_var` | OAuth metadata requests; `unsupported` without an issuer, `not_logged_in` with one |
| Codex 0.177.3 (`codex exec`, loopback model answering 503) | one `initialize`, `401`, no OAuth request; "MCP server unavailable" | the same: one `initialize`, no OAuth request |
| pi 1.3.0 (`pi mcp list`) | "failed: MCP server requires authentication"; one request | "needs sign-in"; one request |
| GitHub Copilot CLI 1.0.102 and 1.0.123 (print-mode session, loopback model) | requests for OAuth protected-resource metadata, the header sent along; the server's tool not offered to the model | the same |

- **Claude Code, Codex and pi already do what the reporter asks, for an
  `Authorization` header.** Each treats a declared `Authorization` header as the
  server's whole credential. For any other header name they look for a sign-in.
- **Copilot looks for a sign-in either way**, on both builds.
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
  - pi: "OAuth applies to HTTP servers without an `Authorization` header"
    (`docs/mcp.md` in the installed 1.3.0 package).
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
- **An OpenCode session.** These runs read the status route. What a model
  session shows the user for `needs_auth` was not observed.
- **The OpenCode builds between the three run**, and which one stopped asking
  for metadata at connect and stopped reporting `failed`.
- **Package delivery.** The override is direct-source-only; a packaged remote
  server was not run here.
- **pi through an extension.** `pi mcp list` loads no extension, so a server
  registered with `pi.registerMcpServer`, the projection's own route, was not
  run. The observation is for the same client reading `mcp.json`.
- **Copilot's status.** Print mode shows none. The record is the requests and
  whether the model was offered the tool. Whether an interactive session lists
  the server as `needs-auth` or failed was not observed.
- **Codex's and Copilot's project files.** The declarations were user-level;
  `.codex/config.toml` and a workspace `.mcp.json` need trust and were not used.
- **A switch nobody documents.** The absence of a per-server switch on the four
  other harnesses is read from documentation, not from their binaries.
