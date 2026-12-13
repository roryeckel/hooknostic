/**
 * The repository's hand-written MCP servers and peers, each sent requests on
 * its own transport (stdio, Streamable HTTP, legacy HTTP+SSE) or through its
 * answer function.
 *
 * Every one of them is a legacy server: MCP 2025-11-25 or earlier, which opens
 * with an `initialize` handshake. MCP 2026-07-28 removes that handshake and
 * makes `server/discover` mandatory; a client that speaks both eras probes
 * with `server/discover` and falls back to `initialize` on any error that is
 * not a recognized modern one, or on no answer (basic/versioning,
 * "Backward Compatibility"). A legacy server must therefore answer what it
 * does not serve with an error. A success-shaped answer to `server/discover`
 * is a malformed DiscoverResult, and silence costs the client its timeout.
 *
 * How that error looks depends on the transport, and each rule below is the
 * specification's:
 * - stdio and legacy HTTP+SSE: `server/discover` is an unserved method like
 *   any other, so it gets JSON-RPC error -32601; on stdio a dual-era client
 *   falls back on that.
 * - Streamable HTTP: the probe carries `MCP-Protocol-Version: 2026-07-28`, a
 *   version no legacy server supports, and the 2025-11-25 binding requires
 *   400 Bad Request for that header. The 2026-07-28 binding falls back to
 *   `initialize` on a 400 whose body is empty or not a recognized modern
 *   error, so every legacy Streamable HTTP peer here answers it a plain 400
 *   (mcp-legacy-http.mjs). An unserved method at a version it supports, or
 *   with no header, stays 200 and -32601.
 *
 * The one exception is the OpenCode v2 remote peer's "modern" era, a
 * 2026-07-28 server for the discovery re-probe (.capture/opencode-v2/README.md,
 * "MCP 2026-07-28 discovery").
 */
import { spawn } from "node:child_process";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

// @ts-expect-error Capture-project helpers are plain JavaScript.
import { answer as placeholderAnswer } from "../../../.capture/agent-plugin-mcp-placeholders/mcp-answer.mjs";
// @ts-expect-error Capture-project helpers are plain JavaScript.
import { answer as claudeProbeAnswer } from "../../../.capture/claude-project-mcp-environment/mcp-answer.mjs";
// @ts-expect-error Capture-project helpers are plain JavaScript.
import { answer as codexProbeAnswer } from "../../../.capture/codex-project-mcp/mcp-answer.mjs";
// @ts-expect-error Capture-project helpers are plain JavaScript.
import { startMcpTransports } from "../../../.capture/copilot/mcp-transport-server.mjs";
import {
  startHeaderPeer,
  summarize as summarizeHeaderRequests,
  TOKEN as HEADER_TOKEN,
  WRONG_TOKEN,
  // @ts-expect-error Capture-project helpers are plain JavaScript.
} from "../../../.capture/mcp-header-auth/peer.mjs";
// @ts-expect-error Capture-project helpers are plain JavaScript.
import { startOAuthMcp } from "../../../.capture/opencode-v2/oauth-mcp.mjs";
// @ts-expect-error Capture-project helpers are plain JavaScript.
import { startRemoteMcp } from "../../../.capture/opencode-v2/remote-mcp.mjs";
// @ts-expect-error Capture-project helpers are plain JavaScript.
import { startHttpEndpoint } from "../../../.capture/pi-mcp/http-endpoint.mjs";
// @ts-expect-error The shared environment-name helper is plain JavaScript.
import { withoutNames } from "../../../scripts/environment-names.mjs";
import { startProjectionMcpTransports } from "./projection-mcp-transports.js";

type Message = {
  jsonrpc: "2.0";
  id?: unknown;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
};
/** One JSON-RPC exchange; undefined when nothing came back (a notification). */
type Send = (message: Message) => Promise<Message | undefined>;

const ANSWER_TIMEOUT_MS = 5000;
const METHOD_NOT_FOUND = -32601;
const MODERN_META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "hooknostic-peer-test", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};
/** OpenCode 2.4's probe (fixtures/opencode/2.0/remote/observations-server-discover.json), meta trimmed. */
const DISCOVER: Message = {
  jsonrpc: "2.0",
  id: "server-discover-probe-1",
  method: "server/discover",
  params: { _meta: MODERN_META },
};
/** Methods no legacy peer here serves; each was answered with a success-shaped result before. */
const NOT_SERVED = ["resources/list", "prompts/list", "logging/setLevel", "hooknostic/not-a-method"];
/** The published MCP versions before 2026-07-28: what a legacy Streamable HTTP peer here supports. */
const LEGACY_HTTP_VERSIONS = ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"];

function request(method: string, id: number, tool?: string): Message {
  const params =
    method === "initialize"
      ? {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "hooknostic-peer-test", version: "1.0.0" },
        }
      : method === "tools/call"
        ? { name: tool, arguments: {} }
        : {};
  return { jsonrpc: "2.0", id, method, params };
}

/**
 * The legacy contract: each served method gets a result, a notification gets
 * nothing, and `server/discover` and every other request get -32601.
 */
async function expectLegacyPeer(send: Send, spec: { serves: readonly string[]; tool?: string }): Promise<void> {
  // A notification is never answered; a stray answer would also arrive in
  // place of the next request's on an ordered transport.
  expect(await send({ jsonrpc: "2.0", method: "notifications/initialized" })).toBeUndefined();
  let id = 1;
  for (const method of spec.serves) {
    const reply = await send(request(method, id, spec.tool));
    expect(reply, method).toMatchObject({ jsonrpc: "2.0", id });
    expect(reply?.error, method).toBeUndefined();
    expect(reply?.result, method).toBeTypeOf("object");
    if (method === "initialize") {
      expect(reply?.result).toMatchObject({ protocolVersion: expect.any(String), serverInfo: expect.any(Object) });
    }
    if (method === "ping") expect(reply?.result).toEqual({});
    id += 1;
  }
  const unserved = [DISCOVER, ...NOT_SERVED.map((method) => request(method, (id += 1)))];
  for (const message of unserved) {
    expect(await send(message), message.method).toEqual({
      jsonrpc: "2.0",
      id: message.id,
      error: { code: METHOD_NOT_FOUND, message: expect.any(String) },
    });
  }
}

function withTimeout<T>(promise: Promise<T>, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no answer to ${what}`)), ANSWER_TIMEOUT_MS);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

const tempDirs: string[] = [];
afterAll(async () => {
  for (const dir of tempDirs) await rm(dir, { recursive: true, force: true });
});

/**
 * Variables a peer writes a record to the path of, when set, and which the
 * test leaves unset so a peer writes nothing outside its directory:
 * plugin-mcp-env-fixture.mjs overwrites CAPTURE_PATH at startup, and the pi
 * recording server appends to HKN_MCP_RECORD at startup and to HKN_MCP_CALLS
 * on each tools/call.
 */
const PEER_RECORD_NAMES = ["CAPTURE_PATH", "HKN_MCP_RECORD", "HKN_MCP_CALLS"];

/**
 * The environment a stdio peer runs with: `env` with its temp directories and
 * the path recorder's output pointed into `dir`, and without the record
 * variables above. Every inherited spelling of each name goes: on Windows a
 * child reads an inherited `Tmp` as `TMP`, and which of two spellings it sees
 * is not ours to pick.
 */
function peerEnvironment(
  env: Record<string, string | undefined>,
  dir: string,
  platform: string = process.platform,
): Record<string, string | undefined> {
  const set = {
    TEMP: dir,
    TMP: dir,
    TMPDIR: dir,
    PATH_RECORDER_OUT: join(dir, "path-recorder.jsonl"),
    // agent-plugin-mcp-placeholders' record-server.mjs writes only there.
    PLACEHOLDER_RECORDER_OUT: join(dir, "placeholder-recorder.jsonl"),
    // The capture tee convention (.capture/README.md): claude-mcp-env-spelling's record.mjs writes there.
    HKN_CAPTURE_DIR: join(dir, "captured"),
  };
  return { ...withoutNames(env, [...Object.keys(set), ...PEER_RECORD_NAMES], { platform }), ...set };
}

describe("a stdio peer's environment", () => {
  it("replaces every inherited spelling of the names it sets", () => {
    const outside = {
      Temp: "outside",
      tmp: "outside",
      TmpDir: "outside",
      Path_Recorder_Out: "outside",
      Hkn_Capture_Dir: "outside",
      Path: "p",
    };
    const env = peerEnvironment(outside, "inside", "win32");
    expect(Object.entries(env).filter(([, value]) => value === "outside")).toEqual([]);
    expect(env).toMatchObject({
      TEMP: "inside",
      TMP: "inside",
      TMPDIR: "inside",
      HKN_CAPTURE_DIR: join("inside", "captured"),
      Path: "p",
    });
  });
  it("drops every inherited spelling of the names a peer writes a record to", () => {
    const outside = { Capture_Path: "outside", hkn_mcp_record: "outside", Hkn_Mcp_Calls: "outside", Path: "p" };
    const env = peerEnvironment(outside, "inside", "win32");
    expect(Object.entries(env).filter(([, value]) => value === "outside")).toEqual([]);
    expect(env).toMatchObject({ Path: "p" });
  });
  it("keeps other spellings elsewhere, where they are other variables", () => {
    const env = peerEnvironment({ Temp: "kept" }, "inside", "linux");
    expect(env).toMatchObject({ Temp: "kept", TEMP: "inside" });
  });
});

/**
 * A stdio server started from a copy in a fresh directory, so a recorder that
 * writes beside itself or under the temp directory writes there.
 */
async function stdioPeer(file: string, args: string[] = []): Promise<{ send: Send; close(): void }> {
  const dir = await mkdtemp(join(tmpdir(), "hooknostic-mcp-peer-"));
  tempDirs.push(dir);
  const copy = join(dir, basename(file));
  await copyFile(fileURLToPath(new URL(file, import.meta.url)), copy);
  const child = spawn(process.execPath, [copy, ...args], {
    cwd: dir,
    env: peerEnvironment(process.env, dir),
    stdio: ["pipe", "pipe", "pipe"],
  });
  const lines: string[] = [];
  const waiting: ((line: string) => void)[] = [];
  createInterface({ input: child.stdout }).on("line", (line) => {
    const next = waiting.shift();
    if (next === undefined) lines.push(line);
    else next(line);
  });
  const nextLine = () =>
    new Promise<string>((resolve) => {
      const line = lines.shift();
      if (line === undefined) waiting.push(resolve);
      else resolve(line);
    });
  return {
    async send(message) {
      child.stdin.write(`${JSON.stringify(message)}\n`);
      if (message.id === undefined) return undefined;
      return JSON.parse(await withTimeout(nextLine(), String(message.method))) as Message;
    },
    close: () => child.kill(),
  };
}

/** Streamable HTTP as a legacy server does it: 200 and a JSON body, 202 for a notification. */
function httpPeer(url: string, headers: Record<string, string> = {}): Send {
  return async (message) => {
    const response = await withTimeout(
      fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
        body: JSON.stringify(message),
      }),
      String(message.method),
    );
    const text = await response.text();
    if (message.id === undefined) {
      expect(response.status, "notification").toBe(202);
      return text === "" ? undefined : (JSON.parse(text) as Message);
    }
    expect(response.status, String(message.method)).toBe(200);
    return JSON.parse(text) as Message;
  };
}

/** Legacy HTTP+SSE: answers arrive as `message` events on the stream opened by GET. */
async function ssePeer(streamUrl: string): Promise<{ send: Send; close(): void }> {
  const controller = new AbortController();
  const response = await fetch(streamUrl, { headers: { accept: "text/event-stream" }, signal: controller.signal });
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  const nextEvent = async (): Promise<{ event: string; data: string }> => {
    for (;;) {
      const end = buffer.indexOf("\n\n");
      if (end !== -1) {
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const field = (name: string) =>
          block
            .split("\n")
            .find((line) => line.startsWith(`${name}: `))
            ?.slice(name.length + 2) ?? "";
        return { event: field("event"), data: field("data") };
      }
      const { value, done } = await reader.read();
      if (done) throw new Error("the SSE stream ended");
      buffer += value;
    }
  };
  const endpoint = await withTimeout(nextEvent(), "the SSE endpoint event");
  expect(endpoint.event).toBe("endpoint");
  const postUrl = new URL(endpoint.data, streamUrl).href;
  return {
    async send(message) {
      const post = await fetch(postUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(message),
      });
      expect(post.status, String(message.method)).toBe(202);
      if (message.id === undefined) return undefined;
      const event = await withTimeout(nextEvent(), String(message.method));
      expect(event.event).toBe("message");
      return JSON.parse(event.data) as Message;
    },
    close: () => controller.abort(),
  };
}

/** One Streamable HTTP POST, optionally at an MCP-Protocol-Version, as status and body text. */
type Post = (message: Message, version?: string) => Promise<{ status: number; text: string }>;

/** The request headers a client sends with `message`, lower-cased as a Node server sees them. */
function postHeaders(message: Message, version: string | undefined): Record<string, string> {
  return {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    ...(version === undefined ? {} : { "mcp-protocol-version": version }),
    ...(message.method === undefined ? {} : { "mcp-method": message.method }),
  };
}

function httpPost(url: string, headers: Record<string, string> = {}): Post {
  return async (message, version) => {
    const response = await fetch(url, {
      method: "POST",
      headers: { ...postHeaders(message, version), ...headers },
      body: JSON.stringify(message),
    });
    return { status: response.status, text: await response.text() };
  };
}

/** A capture probe's answer function: the HTTP status, and the JSON-RPC answer when there is one. */
type Answer = (rpc: Message, headers?: Record<string, string>) => { status: number; message?: Message };

/** An answer function as its probe serves it: no header, as before initialize. */
function answerPeer(answer: Answer): Send {
  return async (message) => {
    const { status, message: reply } = answer(JSON.parse(JSON.stringify(message)) as Message, {});
    if (message.id === undefined) {
      expect(status, "notification").toBe(202);
      return reply;
    }
    expect(status, String(message.method)).toBe(200);
    return JSON.parse(JSON.stringify(reply)) as Message;
  };
}

function answerPost(answer: Answer): Post {
  return async (message, version) => {
    const { status, message: reply } = answer(
      JSON.parse(JSON.stringify(message)) as Message,
      postHeaders(message, version),
    );
    return { status, text: reply === undefined ? "" : JSON.stringify(reply) };
  };
}

function initializeAt(id: number, protocolVersion: string): Message {
  const message = request("initialize", id);
  return { ...message, params: { ...(message.params as object), protocolVersion } };
}

/**
 * The legacy Streamable HTTP version rule (2025-11-25 binding, "Protocol
 * Version Header"): a request with an MCP-Protocol-Version the server does
 * not support gets 400 Bad Request, and one without the header is served
 * (read as 2025-03-26). A 2026-07-28 client's discovery probe, sent before
 * any initialize with `MCP-Protocol-Version: 2026-07-28`, therefore gets a
 * plain 400: the response the 2026-07-28 binding falls back to `initialize`
 * on. `initialize` answers with a version the peer supports, so a client
 * never gets a version its next request would be refused for.
 *
 * Callers run this first, on a fresh peer: a real client's probe arrives
 * before any `initialize`, and a peer that refused unsupported versions only
 * once initialized would pass a check made after the handshake.
 */
async function expectLegacyHttpVersions(post: Post): Promise<void> {
  expect(await post(DISCOVER, "2026-07-28"), "the discovery probe").toEqual({ status: 400, text: "" });
  for (const version of ["2026-07-28", "1900-01-01", "not-a-version"]) {
    expect(await post(request("tools/list", 2), version), version).toEqual({ status: 400, text: "" });
    expect(await post({ jsonrpc: "2.0", method: "notifications/initialized" }, version), version).toEqual({
      status: 400,
      text: "",
    });
  }
  const negotiated = (reply: { text: string }) =>
    (JSON.parse(reply.text) as { result: { protocolVersion: string } }).result.protocolVersion;
  const unsupported = await post(initializeAt(3, "2026-07-28"));
  expect(unsupported.status).toBe(200);
  expect(LEGACY_HTTP_VERSIONS).toContain(negotiated(unsupported));
  for (const version of LEGACY_HTTP_VERSIONS) {
    expect(negotiated(await post(initializeAt(4, version))), version).toBe(version);
  }
  for (const version of [...LEGACY_HTTP_VERSIONS, undefined]) {
    const listed = await post(request("tools/list", 5), version);
    expect(listed.status, String(version)).toBe(200);
    expect(JSON.parse(listed.text), String(version)).toMatchObject({ id: 5, result: expect.any(Object) });
    // An ordinary unserved method at a supported version: 200 and -32601.
    const discover = await post(DISCOVER, version);
    expect(discover.status, String(version)).toBe(200);
    expect(JSON.parse(discover.text), String(version)).toMatchObject({ error: { code: METHOD_NOT_FOUND } });
  }
}

describe("hand-written stdio MCP servers are legacy servers", () => {
  it.each([
    ["examples/local-project/sample-server.mjs", "../../../examples/local-project/sample-server.mjs", "sample_message"],
    ["packages/cli/test/mcp-fixture-server.mjs", "./mcp-fixture-server.mjs", "hooknostic_echo"],
    ["packages/cli/test/plugin-mcp-env-fixture.mjs", "./plugin-mcp-env-fixture.mjs", "projection_echo"],
    ["pi-mcp/recording-server.mjs", "../../../.capture/pi-mcp/recording-server.mjs", "probe_echo"],
    ["copilot/probe-mcp-server.mjs", "../../../.capture/copilot/probe-mcp-server.mjs", "probe_echo"],
  ])("%s serves its tool and nothing else", async (_name, file, tool) => {
    const peer = await stdioPeer(file);
    try {
      await expectLegacyPeer(peer.send, { serves: ["initialize", "ping", "tools/list", "tools/call"], tool });
    } finally {
      peer.close();
    }
  });

  it.each([
    ["claude-project-mcp-environment/recorder.mjs", "../../../.capture/claude-project-mcp-environment/recorder.mjs"],
    [
      "agent-plugin-mcp-placeholders/record-server.mjs",
      "../../../.capture/agent-plugin-mcp-placeholders/record-server.mjs",
    ],
    ["mcp-child-path/probe/record.mjs", "../../../.capture/mcp-child-path/probe/record.mjs"],
    ["claude-mcp-env-spelling/record.mjs", "../../../.capture/claude-mcp-env-spelling/record.mjs"],
  ])("%s lists no tools and serves nothing else", async (_name, file) => {
    const peer = await stdioPeer(file, ["label"]);
    try {
      await expectLegacyPeer(peer.send, { serves: ["initialize", "ping", "tools/list"] });
    } finally {
      peer.close();
    }
  });
});

describe("hand-written HTTP MCP peers are legacy servers", () => {
  it("the Agent Plugin projection peer, on Streamable HTTP and legacy SSE", async () => {
    const transports = await startProjectionMcpTransports();
    try {
      await expectLegacyHttpVersions(httpPost(transports.httpUrl));
      await expectLegacyPeer(httpPeer(transports.httpUrl), {
        serves: ["initialize", "ping", "tools/list", "tools/call"],
        tool: "http_probe",
      });
      const sse = await ssePeer(transports.sseUrl);
      try {
        await expectLegacyPeer(sse.send, {
          serves: ["initialize", "ping", "tools/list", "tools/call"],
          tool: "sse_probe",
        });
      } finally {
        sse.close();
      }
    } finally {
      await transports.close();
    }
  });

  it("the Agent Plugin projection peer names a session only when it answers initialize", async () => {
    const transports = await startProjectionMcpTransports();
    try {
      const sessionFor = async (message: Message) =>
        (
          await fetch(transports.httpUrl, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(message),
          })
        ).headers.get("mcp-session-id");
      expect(await sessionFor(DISCOVER)).toBeNull();
      expect(await sessionFor(request("initialize", 1))).toBe("hooknostic-http-session");
      expect(await sessionFor(request("tools/list", 2))).toBeNull();
    } finally {
      await transports.close();
    }
  });

  it("the OpenCode v2 remote peer, on Streamable HTTP and legacy SSE", async () => {
    const peer = await startRemoteMcp();
    try {
      await expectLegacyHttpVersions(httpPost(`${peer.url}/http`));
      await expectLegacyPeer(httpPeer(`${peer.url}/http`), {
        serves: ["initialize", "ping", "tools/list", "tools/call"],
        tool: "hooknostic_echo",
      });
      const sse = await ssePeer(`${peer.url}/sse`);
      try {
        await expectLegacyPeer(sse.send, {
          serves: ["initialize", "ping", "tools/list", "tools/call"],
          tool: "hooknostic_echo",
        });
      } finally {
        sse.close();
      }
    } finally {
      await peer.close();
    }
  });

  it("the OpenCode v2 OAuth-protected peer, once authorized", async () => {
    const peer = await startOAuthMcp();
    try {
      const token = await fetch(`${peer.url}/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "grant_type=refresh_token&refresh_token=hooknostic-local-refresh",
      });
      const { access_token: accessToken } = (await token.json()) as { access_token: string };
      await expectLegacyHttpVersions(httpPost(`${peer.url}/http`, { authorization: `Bearer ${accessToken}` }));
      await expectLegacyPeer(httpPeer(`${peer.url}/http`, { authorization: `Bearer ${accessToken}` }), {
        serves: ["initialize", "ping", "tools/list", "tools/call"],
        tool: "hooknostic_echo",
      });
    } finally {
      await peer.close();
    }
  });

  // .capture/mcp-header-auth: nothing is served until the one credential arrives,
  // in either header, and no path offers a sign-in.
  it("the header-authenticated peer, once its header is accepted", async () => {
    const peer = await startHeaderPeer();
    const challenging = await startHeaderPeer({ challenge: true });
    try {
      const url = `${peer.url}/mcp`;
      const initialize = (headers: Record<string, string>, to = url) =>
        fetch(to, {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body: JSON.stringify(request("initialize", 1)),
        });
      for (const headers of [{}, { authorization: `Bearer ${WRONG_TOKEN}` }, { "x-api-key": WRONG_TOKEN }]) {
        const refused = await initialize(headers);
        expect(refused.status, JSON.stringify(headers)).toBe(401);
        expect(refused.headers.get("www-authenticate")).toBeNull();
        expect(await refused.text()).toBe("");
      }
      expect((await initialize({}, `${challenging.url}/mcp`)).headers.get("www-authenticate")).toBe(
        'Bearer realm="hooknostic"',
      );
      for (const path of [
        "/.well-known/oauth-protected-resource",
        "/.well-known/oauth-protected-resource/mcp",
        "/.well-known/oauth-authorization-server",
        "/register",
      ]) {
        expect((await fetch(`${peer.url}${path}`)).status, path).toBe(404);
      }
      for (const headers of [{ authorization: `Bearer ${HEADER_TOKEN}` }, { "x-api-key": HEADER_TOKEN }]) {
        await expectLegacyHttpVersions(httpPost(url, headers));
        await expectLegacyPeer(httpPeer(url, headers), {
          serves: ["initialize", "ping", "tools/list", "tools/call"],
          tool: "hooknostic_echo",
        });
      }
      expect(summarizeHeaderRequests(peer.requests.slice(0, 3))).toEqual([
        "POST /mcp initialize [no credential]",
        "POST /mcp initialize [Authorization]",
        "POST /mcp initialize [x-api-key]",
      ]);
    } finally {
      await peer.close();
      await challenging.close();
    }
  });

  it("the Copilot capture's Streamable HTTP transport", async () => {
    const transports = await startMcpTransports();
    try {
      await expectLegacyHttpVersions(httpPost(`http://127.0.0.1:${transports.port}/mcp`));
      // It never served ping: an unserved method, like the rest.
      await expectLegacyPeer(httpPeer(`http://127.0.0.1:${transports.port}/mcp`), {
        serves: ["initialize", "tools/list", "tools/call"],
        tool: "probe_echo",
      });
    } finally {
      await transports.close();
    }
  });

  it("the pi MCP capture's Streamable HTTP endpoint", async () => {
    const endpoint = await startHttpEndpoint();
    try {
      await expectLegacyHttpVersions(httpPost(endpoint.url));
      await expectLegacyPeer(httpPeer(endpoint.url), {
        serves: ["initialize", "ping", "tools/list", "tools/call"],
        tool: "http_echo",
      });
    } finally {
      await endpoint.close();
    }
  });

  it.each([
    ["claude-project-mcp-environment", claudeProbeAnswer as Answer],
    [
      "agent-plugin-mcp-placeholders",
      ((rpc, headers) =>
        (placeholderAnswer as (...args: unknown[]) => ReturnType<Answer>)(
          rpc,
          headers,
          "placeholder-remote",
        )) as Answer,
    ],
    ["codex-project-mcp", codexProbeAnswer as Answer],
  ])("the %s probe's Streamable HTTP answers list no tools and serve nothing else", async (_name, answer) => {
    await expectLegacyHttpVersions(answerPost(answer));
    await expectLegacyPeer(answerPeer(answer), { serves: ["initialize", "ping", "tools/list"] });
  });
});

describe("the OpenCode v2 remote peer as a 2026-07-28 server", () => {
  const SERVER_META = { "io.modelcontextprotocol/serverInfo": { name: "hooknostic-remote", version: "1.0.0" } };
  const CALL: Message = {
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "hooknostic_echo", arguments: {}, _meta: MODERN_META },
  };
  /** The standard request headers a 2026-07-28 client sends for `message` (Standard Request Headers). */
  function modernHeaders(message: Message): Record<string, string> {
    const name = (message.params as { name?: string } | undefined)?.name;
    return {
      "mcp-protocol-version": "2026-07-28",
      ...(message.method === undefined ? {} : { "mcp-method": message.method }),
      ...(message.method === "tools/call" && name !== undefined ? { "mcp-name": name } : {}),
    };
  }
  async function post(url: string, message: Message, headers: Record<string, string | undefined>) {
    const sent = Object.fromEntries(
      Object.entries({
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...headers,
      }).filter((entry): entry is [string, string] => entry[1] !== undefined),
    );
    const response = await fetch(url, { method: "POST", headers: sent, body: JSON.stringify(message) });
    const text = await response.text();
    return { status: response.status, body: text === "" ? undefined : (JSON.parse(text) as Message) };
  }
  async function withModernPeer(run: (url: string) => Promise<void>): Promise<void> {
    const peer = await startRemoteMcp({ era: "modern" });
    try {
      await run(`${peer.url}/http`);
    } finally {
      await peer.close();
    }
  }
  const failure = (id: unknown, code: number) => ({ status: 400, body: { jsonrpc: "2.0", id, error: { code } } });

  it("answers discovery and serves its tool without a handshake", async () => {
    await withModernPeer(async (url) => {
      expect(await post(url, DISCOVER, modernHeaders(DISCOVER))).toEqual({
        status: 200,
        body: {
          jsonrpc: "2.0",
          id: DISCOVER.id,
          result: {
            resultType: "complete",
            supportedVersions: ["2026-07-28"],
            capabilities: { tools: {} },
            ttlMs: 0,
            cacheScope: "private",
            _meta: SERVER_META,
          },
        },
      });
      const listRequest: Message = { jsonrpc: "2.0", id: 2, method: "tools/list", params: { _meta: MODERN_META } };
      const list = await post(url, listRequest, modernHeaders(listRequest));
      expect(list).toMatchObject({
        status: 200,
        body: { id: 2, result: { resultType: "complete", ttlMs: 0, cacheScope: "private", _meta: SERVER_META } },
      });
      expect((list.body?.result as { tools: { name: string }[] }).tools.map((tool) => tool.name)).toEqual([
        "hooknostic_echo",
      ]);
      const called = {
        status: 200,
        body: {
          jsonrpc: "2.0",
          id: 3,
          result: {
            resultType: "complete",
            content: [{ type: "text", text: "hooknostic-remote-output" }],
            _meta: SERVER_META,
          },
        },
      };
      expect(await post(url, CALL, modernHeaders(CALL))).toEqual(called);
      // Mcp-Name in its Base64 sentinel form is decoded before it is compared (Value Encoding).
      const encoded = `=?base64?${Buffer.from("hooknostic_echo").toString("base64")}?=`;
      expect(await post(url, CALL, { ...modernHeaders(CALL), "mcp-name": encoded })).toEqual(called);
    });
  });

  it("rejects a missing or mismatched standard header as 400 HeaderMismatch (Server Validation)", async () => {
    await withModernPeer(async (url) => {
      const headers = modernHeaders(CALL);
      for (const name of ["mcp-protocol-version", "mcp-method", "mcp-name"]) {
        const reply = await post(url, CALL, { ...headers, [name]: undefined });
        expect(reply, `without ${name}`).toMatchObject(failure(3, -32020));
        expect(reply.body?.error?.message, `without ${name}`).toMatch(/is missing/);
      }
      for (const [name, value] of [
        ["mcp-name", "other_tool"],
        ["mcp-method", "tools/list"],
        ["mcp-protocol-version", "1900-01-01"],
      ]) {
        const reply = await post(url, CALL, { ...headers, [name!]: value });
        expect(reply, `${name}: ${value}`).toMatchObject(failure(3, -32020));
        expect(reply.body?.error?.message, `${name}: ${value}`).toMatch(/does not match/);
      }
      // A malformed Base64 sentinel is refused, not half-decoded. Node's decoder
      // skips invalid characters, so the first decodes to the right name.
      const sentinel = (payload: string) => `=?base64?${payload}?=`;
      const valid = Buffer.from("hooknostic_echo").toString("base64");
      for (const value of [
        sentinel(`${valid}!`),
        sentinel(`!${valid}`),
        sentinel(valid.slice(0, -1)),
        sentinel(Buffer.from([0xff, 0xfe, 0xfd]).toString("base64")),
        sentinel("!!!!"),
        // Non-zero padding bits: "YR==" decodes to "a", whose canonical form is "YQ==".
        sentinel("YR=="),
      ]) {
        const reply = await post(url, CALL, { ...headers, "mcp-name": value });
        expect(reply, value).toMatchObject(failure(3, -32020));
        expect(reply.body?.error?.message, value).toMatch(/not a valid Base64 sentinel/);
      }
      // A leading U+FEFF is part of the decoded name, not a byte-order mark to
      // strip: it must not match a body naming the tool without it, and must
      // match a body naming the tool with it.
      const bomName = "﻿hooknostic_echo";
      const bomSentinel = sentinel(Buffer.from(bomName, "utf8").toString("base64"));
      const withoutBom = await post(url, CALL, { ...headers, "mcp-name": bomSentinel });
      expect(withoutBom, "BOM-prefixed sentinel against a plain body").toMatchObject(failure(3, -32020));
      expect(withoutBom.body?.error?.message).toMatch(/does not match/);
      const bomCall: Message = { ...CALL, params: { ...(CALL.params as Record<string, unknown>), name: bomName } };
      const withBom = await post(url, bomCall, { ...modernHeaders(bomCall), "mcp-name": bomSentinel });
      expect(withBom.body?.error?.message ?? "", "BOM-prefixed sentinel against a matching body").not.toMatch(
        /does not match|not a valid Base64 sentinel/,
      );
    });
  });

  it("rejects a request without the required _meta fields as 400 Invalid params", async () => {
    await withModernPeer(async (url) => {
      const { "io.modelcontextprotocol/clientCapabilities": _capabilities, ...withoutCapabilities } = MODERN_META;
      const { "io.modelcontextprotocol/protocolVersion": _version, ...withoutVersion } = MODERN_META;
      // ClientCapabilities is an object: an array, null or a string is not one.
      const capabilities = (value: unknown) => ({
        ...MODERN_META,
        "io.modelcontextprotocol/clientCapabilities": value,
      });
      for (const meta of [
        undefined,
        withoutCapabilities,
        withoutVersion,
        capabilities([]),
        capabilities([{ tools: {} }]),
        capabilities(null),
        capabilities("all"),
      ]) {
        const message: Message = { ...DISCOVER, params: meta === undefined ? {} : { _meta: meta } };
        expect(await post(url, message, modernHeaders(message)), JSON.stringify(meta)).toMatchObject(
          failure(DISCOVER.id, -32602),
        );
      }
    });
  });

  it("refuses an unsupported version with 400 UnsupportedProtocolVersion naming the one it supports", async () => {
    await withModernPeer(async (url) => {
      const old: Message = {
        ...DISCOVER,
        params: { _meta: { ...MODERN_META, "io.modelcontextprotocol/protocolVersion": "1900-01-01" } },
      };
      expect(await post(url, old, { ...modernHeaders(old), "mcp-protocol-version": "1900-01-01" })).toEqual({
        status: 400,
        body: {
          jsonrpc: "2.0",
          id: DISCOVER.id,
          error: {
            code: -32022,
            message: "Unsupported protocol version",
            data: { supported: ["2026-07-28"], requested: "1900-01-01" },
          },
        },
      });
    });
  });

  it("refuses a legacy client's headerless initialize as a header-validation failure", async () => {
    await withModernPeer(async (url) => {
      // What OpenCode sends when it falls back: legacy params, no standard headers, no _meta.
      const reply = await post(url, request("initialize", 1), {});
      expect(reply).toMatchObject(failure(1, -32020));
      // A modern-only server names the versions it supports in its answer to initialize.
      expect(reply.body?.error?.message).toContain("2026-07-28");
    });
  });

  it("answers an unimplemented method 404 with -32601", async () => {
    await withModernPeer(async (url) => {
      // ping is gone in 2026-07-28. Method names that are also inherited
      // property names are just unknown methods.
      for (const method of ["ping", "resources/list", "toString", "constructor", "hasOwnProperty", "__proto__"]) {
        const message: Message = { jsonrpc: "2.0", id: 2, method, params: { _meta: MODERN_META } };
        expect(await post(url, message, modernHeaders(message)), method).toEqual({
          status: 404,
          body: { jsonrpc: "2.0", id: 2, error: { code: METHOD_NOT_FOUND, message: "Method not found" } },
        });
      }
      expect((await fetch(url)).status).toBe(405);
    });
  });
});
