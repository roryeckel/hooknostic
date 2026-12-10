/**
 * How the repository's legacy (MCP 2025-11-25 or earlier) Streamable HTTP
 * peers treat protocol versions: the projection playback peer and the
 * capture projects' HTTP servers all use this module.
 *
 * The 2025-11-25 Streamable HTTP binding ("Protocol Version Header"): a
 * request with an invalid or unsupported `MCP-Protocol-Version` MUST get
 * 400 Bad Request, and one without the header SHOULD be read as 2025-03-26.
 * A 2026-07-28 client's first request -- its `server/discover` probe, say --
 * carries `MCP-Protocol-Version: 2026-07-28`, which no legacy server
 * supports, so a legacy peer answers it a plain 400 with no body. That is
 * the answer the 2026-07-28 binding ("Backward Compatibility") falls back to
 * `initialize` on: a 400 whose body is empty or not a recognized modern
 * error. An ordinary unserved method at a supported version, or with no
 * header, is still 200 and JSON-RPC error -32601.
 */

/** The published MCP versions before 2026-07-28, oldest first. */
export const LEGACY_PROTOCOL_VERSIONS = Object.freeze(["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"]);

/** Whether a legacy peer serves a request with these (Node, lower-cased) headers. */
export function acceptsProtocolVersion(headers) {
  const version = headers["mcp-protocol-version"];
  return version === undefined || LEGACY_PROTOCOL_VERSIONS.includes(version);
}

/**
 * The version a legacy peer answers `initialize` with: the one asked for if
 * it supports it, else its latest (2025-11-25 lifecycle, "Version
 * Negotiation"). A client is never handed a version its next request would
 * be refused for.
 */
export function negotiateProtocolVersion(requested) {
  return LEGACY_PROTOCOL_VERSIONS.includes(requested) ? requested : LEGACY_PROTOCOL_VERSIONS.at(-1);
}
