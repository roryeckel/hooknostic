// Answers one smart-HTTP git request through `git http-backend` as CGI, for
// installed-plugin-probe.mjs's local marketplace server. Plain JavaScript with
// no side effects on import, so a test can drive it with a stand-in CGI.

/**
 * Pipes `request` to the CGI `startCgi()` starts, and answers `response` with
 * what it prints: its CGI headers (a `Status` line among them) and its body.
 * A CGI that cannot start answers 502 with the reason.
 *
 * @param {import("node:http").IncomingMessage} request
 * @param {import("node:http").ServerResponse} response
 * @param {() => import("node:child_process").ChildProcess} startCgi
 */
export function answerWithGitCgi(request, response, startCgi) {
  const cgi = startCgi();
  // One answer per request. A failed spawn emits "error" and then "close":
  // the first answers 502 with the reason, and the second must not answer again.
  let answered = false;
  cgi.on("error", (error) => {
    if (answered) return;
    answered = true;
    if (!response.headersSent) response.writeHead(502, { "content-type": "text/plain" });
    response.end(`git http-backend did not start: ${error.message}\n`);
  });
  request.pipe(cgi.stdin);
  const chunks = [];
  cgi.stdout.on("data", (chunk) => chunks.push(chunk));
  cgi.on("close", () => {
    if (answered) return;
    answered = true;
    const output = Buffer.concat(chunks);
    const split = output.indexOf("\r\n\r\n");
    const head = output.subarray(0, split).toString("utf8").split("\r\n");
    let status = 200;
    const headers = {};
    for (const line of head) {
      const [name, ...rest] = line.split(":");
      const value = rest.join(":").trim();
      if (name.toLowerCase() === "status") status = Number.parseInt(value, 10);
      else headers[name] = value;
    }
    response.writeHead(status, headers).end(output.subarray(split + 4));
  });
}
