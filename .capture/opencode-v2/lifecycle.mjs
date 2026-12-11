import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { launchHarness } from "../../scripts/harness-launch.mjs";

import { writeOutput } from "./run-files.mjs";
import { setTimeout as delay } from "node:timers/promises";

export async function readEventRecords(path) {
  const contents = await readFile(path, "utf8").catch(() => "");
  // The capture writer may still be appending the final record. Retry it on the next poll.
  return contents.slice(0, contents.lastIndexOf("\n") + 1)
    .split("\n")
    .filter(Boolean)
    .map(JSON.parse);
}

// `launch`, when given (drive.mjs's isolated modes), checks the server's working
// folder and environment before it starts, with what this file adds to it.
export async function driveLifecycle({ executable, root, project, env, model, remote, launch }) {
  let server, done;
  let stdout = "",
    stderr = "";
  const added = { OPENCODE_SERVER_PASSWORD: "hooknostic-local", HOOKNOSTIC_PLAYBACK_EFFECTS: env.HKN_PROBE_EFFECT === "sessions-deny" ? "permission-deny" : env.HKN_PROBE_EFFECT === "approval" ? "request-approval" : env.HKN_PROBE_EFFECT === "decline" ? "permission-deny,prevent-stop-once,notify" : env.HKN_PROBE_EFFECT === "decline-reply" ? "prevent-stop-once,notify" : env.HKN_PROBE_EFFECT === "stop" || env.HKN_PROBE_EFFECT === "subagent-reload-stop" || env.HKN_PROBE_EFFECT === "subagent-reload-running-stop" || env.HKN_PROBE_EFFECT === "subagent-reload-restart-stop" || env.HKN_PROBE_EFFECT === "subagent-reload-running-steer" ? "prevent-stop-once,notify" : "context-add" };
  // Started again, with the same state, by a drive that restarts the server (#236).
  const start = () => {
    launch?.(project, { ...env, ...added }, added);
    const serverStart = launchHarness(executable, ["serve", "--stdio", "--hostname", "127.0.0.1", "--port", "0"]);
    server = spawn(serverStart.command, serverStart.args, {
      cwd: project,
      env: { ...env, ...added },
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    stdout = "";
    stderr = "";
    server.stdout.on("data", (chunk) => (stdout += chunk));
    server.stderr.on("data", (chunk) => (stderr += chunk));
    done = new Promise((resolve) => server.on("exit", resolve));
  };
  start();
  const records = () => readEventRecords(join(root, "captured/events.jsonl"));
  const wait = async (predicate) => {
    for (let i = 0; i < 200; i++) {
      const value = await predicate();
      if (value) return value;
      await delay(100);
    }
    throw new Error("lifecycle probe timed out\n" + stdout + stderr);
  };
  try {
    let url = await wait(() => /http:\/\/127\.0\.0\.1:\d+/.exec(stdout + stderr)?.[0]);
    const restart = async () => {
      server.kill();
      await done;
      start();
      url = await wait(() => /http:\/\/127\.0\.0\.1:\d+/.exec(stdout + stderr)?.[0]);
    };
    const api = async (path, body) => {
      const result = await fetch(url + "/api" + path, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Basic " + Buffer.from("opencode:hooknostic-local").toString("base64"),
          "x-opencode-directory": encodeURIComponent(project),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        // A loaded machine can take longer to set plugins up at the first
        // prompt; HKN_API_TIMEOUT_MS raises the bound for a local capture.
        signal: AbortSignal.timeout(Number(process.env.HKN_API_TIMEOUT_MS ?? 15000)),
      }).catch((error) => {
        // Name the route and keep the server's own output: a bare
        // TimeoutError says neither which call stalled nor why.
        throw new Error(`${body === undefined ? "GET" : "POST"} /api${path}: ${error}\n${(stdout + stderr).slice(-3000)}`);
      });
      if (!result.ok) throw new Error(path + " " + result.status + " " + (await result.text()));
      return result.status === 204 ? undefined : result.json();
    };
    if (env.HKN_PROBE_EFFECT.startsWith("sessions")) {
      const { auditSessions } = await import("./session-audit.mjs");
      const outcomes = await auditSessions({ api, wait, records, model, project, denied: env.HKN_PROBE_EFFECT !== "sessions" });
      writeOutput(root, "sessions.json", JSON.stringify({ outcomes, requests: model.requests, errors: model.errors }, null, 2));
      return;
    }
    if (env.HKN_PROBE_EFFECT === "codemode-ask") {
      const audit = await (await import("./codemode-audit.mjs")).auditCodeMode({ api, wait, records, model, project, root });
      writeOutput(root, "codemode.json", JSON.stringify({ ...audit, requests: model.requests, errors: model.errors }, null, 2));
      return;
    }
    if (env.HKN_PROBE_EFFECT === "decline" || env.HKN_PROBE_EFFECT === "decline-reply") {
      const outcomes = await (await import("./decline-audit.mjs")).auditDecline({
        api, wait, records, model, project, root, reply: env.HKN_PROBE_EFFECT === "decline-reply",
      });
      writeOutput(root, "decline.json", JSON.stringify({ outcomes, requests: model.requests, errors: model.errors }, null, 2));
      return;
    }
    if (env.HKN_PROBE_EFFECT === "prompt-context") {
      const audit = await (await import("./prompt-context-audit.mjs")).auditPromptContext({ api, wait, records, model, project });
      writeOutput(root, "prompt-context.json", JSON.stringify({ ...audit, requests: model.requests, errors: model.errors }, null, 2));
      return;
    }
    if (env.HKN_PROBE_EFFECT === "approval") {
      const outcomes = await (await import("./approval-audit.mjs")).auditApproval({ api, wait, records, model, project });
      writeOutput(root, "approval.json", JSON.stringify({ outcomes, requests: model.requests, errors: model.errors }, null, 2));
      return;
    }
    if (env.HKN_PROBE_EFFECT.startsWith("route-")) {
      const outcomes = await (await import("../opencode-v2-routes/routes-audit.mjs")).auditRoutes({
        api, wait, records, model, project, effect: env.HKN_PROBE_EFFECT,
        // The file drive.mjs created as route-control.json (HKN_ROUTE_CONTROL), through the run's writer.
        writeControl: (data) => writeOutput(root, "route-control.json", data),
      });
      writeOutput(root, "routes.json", JSON.stringify({ outcomes, requests: model.requests, errors: model.errors }, null, 2));
      return;
    }
    if (env.HKN_PROBE_EFFECT === "stop") {
      const audit = await (await import("./stop-audit.mjs")).auditStops({ api, wait, records, model, project });
      writeOutput(root, "stops.json", JSON.stringify({ ...audit, records: await records(), requests: model.requests, errors: model.errors }, null, 2));
      return;
    }
    if (env.HKN_PROBE_EFFECT.startsWith("subagent-reload") || env.HKN_PROBE_EFFECT === "subagent-api-child") {
      const audit = await (await import("./reload-audit.mjs")).auditReload({ api, wait, records, model, project, restart, mode: env.HKN_PROBE_EFFECT });
      writeOutput(root, "reload.json", JSON.stringify({ ...audit, records: await records(), requests: model.requests, errors: model.errors }, null, 2));
      return;
    }
    if (env.HKN_PROBE_EFFECT.endsWith("-oauth")) {
      await (await import("./oauth-audit.mjs")).auditOAuth({ api, wait, records, model, remote, project, root });
      return;
    }
    const sessions = [];
    for (let index = 0; index < 2; index++) {
      if (index) await api("/location/reload", {});
      const response = await api("/session", {
        location: { directory: project },
        model: { id: "hooknostic-playback", providerID: "playback" },
        permissions: [{ action: "*", resource: "*", effect: "allow" }],
      });
      const id = response.data.id;
      sessions.push(id);
      await api(`/session/${id}/prompt`, { text: "Use the shell, then stop." });
      await wait(async () =>
        (await records()).some(
          (row) =>
            row.hook === "event" && row.event.type === "session.execution.succeeded" && row.event.data.sessionID === id,
        ),
      );
    }
    const audits = {};
    for (const kind of ["generate", "compact"]) {
      const before = model.requests.length;
      try {
        const response = await api(
          `/session/${sessions[1]}/${kind}`,
          kind === "generate" ? { prompt: "Summarize the session." } : {},
        );
        if (kind === "compact") await wait(async () => (await records()).some((row) =>
          row.hook === "event" && ["session.compaction.ended", "session.compaction.failed"].includes(row.event.type)));
        audits[kind] = {
          response,
          requests: model.requests.length - before,
          contextRequests: model.requests
            .slice(before)
            .filter((request) => JSON.stringify(request).includes("hooknostic-context [model.request.before]")).length,
          compactContextRequests: model.requests.slice(before)
            .filter(request => JSON.stringify(request).includes("hooknostic-context [context.compact.before]")).length,
        };
      } catch (error) {
        audits[kind] = { error: String(error), requests: model.requests.length - before };
      }
    }
    writeOutput(root, "lifecycle.json",
      JSON.stringify({ sessions, audits, records: await records(), requests: model.requests, urls: model.urls, errors: model.errors, stdout, stderr }, null, 2),
    );
    console.log(JSON.stringify({ lifecycle: "complete", sessions }));
  } finally {
    server.kill();
    await done;
  }
}
