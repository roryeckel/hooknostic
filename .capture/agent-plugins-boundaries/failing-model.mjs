import { createServer } from "node:http";

// Abort only after the client has submitted a real model request. An API
// error and a user interruption are distinct from a normal end of turn.
export async function failingModel(interrupt) {
  const requests = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    if (request.url.split("?")[0].endsWith("/models")) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({ object: "list", data: [{ id: "hooknostic-playback", object: "model", owned_by: "local" }] }),
      );
      return;
    }
    requests.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    if (interrupt && requests.length === 1 && interrupt()) return;
    response.writeHead(400, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: { message: "intentional API failure", type: "invalid_request_error" } }));
  });
  await new Promise((done, fail) => server.once("error", fail).listen(0, "127.0.0.1", done));
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    requests,
    errors: [],
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
}
