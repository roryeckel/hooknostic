// The git CGI handler of installed-plugin-probe.mjs (.capture/copilot/git-cgi.mjs):
// one response per request, whatever the CGI does.
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { setTimeout } from "node:timers";

import { describe, expect, it } from "vitest";

import { answerWithGitCgi } from "../.capture/copilot/git-cgi.mjs";

/** A response that records each call, and refuses a second head as Node's does. */
function recordingResponse() {
  const calls = [];
  const response = {
    headersSent: false,
    writableEnded: false,
    writeHead(status, _headers) {
      calls.push(["writeHead", status]);
      if (this.headersSent)
        throw Object.assign(new Error("Cannot write headers after they are sent to the client"), {
          code: "ERR_HTTP_HEADERS_SENT",
        });
      this.headersSent = true;
      return this;
    },
    end(body) {
      calls.push(["end", String(body ?? "")]);
      this.headersSent = true;
      this.writableEnded = true;
      return this;
    },
  };
  return { response, calls };
}

/** A CGI that fails to start, as a failed spawn does: "error", then "close". */
function failingCgi() {
  const cgi = new EventEmitter();
  cgi.stdin = new PassThrough();
  cgi.stdout = new PassThrough();
  process.nextTick(() => {
    cgi.emit("error", Object.assign(new Error("spawn git ENOENT"), { code: "ENOENT" }));
    cgi.emit("close", -2, null);
  });
  return cgi;
}

describe("the git CGI handler", () => {
  it("answers a CGI that cannot start once: 502 with the reason, no second head, nothing unhandled", async () => {
    const request = new PassThrough();
    request.end();
    const { response, calls } = recordingResponse();
    const thrown = [];
    const onUncaught = (error) => thrown.push(error);
    process.on("uncaughtException", onUncaught);
    try {
      answerWithGitCgi(request, response, failingCgi);
      await new Promise((done) => setTimeout(done, 20));
    } finally {
      process.off("uncaughtException", onUncaught);
    }
    expect(thrown.map((error) => error.message)).toEqual([]);
    expect(calls.filter(([name]) => name === "writeHead")).toEqual([["writeHead", 502]]);
    expect(calls.filter(([name]) => name === "end")).toHaveLength(1);
    expect(calls.find(([name]) => name === "end")[1]).toMatch(/git http-backend did not start: spawn git ENOENT/);
  });

  it("answers a CGI that runs with its own status, headers and body", async () => {
    const request = new PassThrough();
    request.end();
    const { response, calls } = recordingResponse();
    const cgi = new EventEmitter();
    cgi.stdin = new PassThrough();
    cgi.stdout = new PassThrough();
    answerWithGitCgi(request, response, () => cgi);
    cgi.stdout.write("Status: 200 OK\r\nContent-Type: application/x-git-upload-pack-advertisement\r\n\r\nbody");
    cgi.stdout.end();
    await new Promise((done) => setTimeout(done, 10));
    cgi.emit("close", 0, null);
    expect(calls).toEqual([
      ["writeHead", 200],
      ["end", "body"],
    ]);
  });
});
