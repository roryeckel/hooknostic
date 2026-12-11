#!/usr/bin/env node
// A redacted, ordered excerpt of one codex-hook-ask drive run, for the record:
//
//   node .capture/codex-tool-cwd/excerpt.mjs <out>/<version>/<run> <file>.json
//
// Writes <file>.json as UTF-8 itself: a shell redirect can re-encode it
// (Windows PowerShell 5 writes UTF-16LE).
//
// One clock (Date.now() in the drive and in each hook process): every hook
// event the tee recorded, every model request with the tool outputs it newly
// carries, Codex's own `exec`/`succeeded`/`hook:` output lines as they arrived,
// and the marker file's write time. Times are milliseconds after the first
// hook event. The run folder is redacted to <run> and its project to
// <project>; the calls the model made (the router arguments) come from the
// last request's input, which echoes them.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [dir, target] = process.argv.slice(2);
if (dir === undefined || target === undefined) {
  console.error("usage: excerpt.mjs <drive output run folder> <excerpt file>");
  process.exit(2);
}
const read = (name) => JSON.parse(readFileSync(join(dir, name), "utf8"));
const summary = read("summary.json");
const log = read("probe-log.json");
const requests = read("requests.json");
const times = read("request-times.json");
const chunks = existsSync(join(dir, "output-chunks.json")) ? read("output-chunks.json") : [];

const run = summary.scratch;
const redact = (value) =>
  JSON.parse(
    JSON.stringify(value)
      .replaceAll(JSON.stringify(join(run, "project")).slice(1, -1), "<project>")
      .replaceAll(JSON.stringify(run).slice(1, -1), "<run>"),
  );
const t0 = log[0].at;
const at = (time) => Math.round(time - t0);
const items = (request) => (Array.isArray(request?.input) ? request.input : []);
const isAgent = (request) => Array.isArray(request?.tools) && request.tools.length > 0;

const timeline = [];
for (const entry of log) {
  const r = entry.received;
  timeline.push({
    t: at(entry.at),
    source: "hook tee",
    event: entry.event,
    ...(r.tool_name !== undefined
      ? {
          tool_name: r.tool_name,
          tool_use_id: r.tool_use_id,
          cwd: r.cwd,
          tool_input: r.tool_input,
          ...("tool_response" in r ? { tool_response: r.tool_response } : {}),
          keys: Object.keys(r),
        }
      : { cwd: r.cwd }),
  });
}
let seen = 0;
requests.forEach((request, index) => {
  if (!isAgent(request)) return;
  const outputs = items(request).filter((item) => item.type === "function_call_output");
  timeline.push({
    t: at(times[index]),
    source: "model request",
    request: index + 1,
    newToolOutputs: outputs.slice(seen).map((item) => ({ call_id: item.call_id, output: item.output })),
  });
  seen = outputs.length;
});
for (const { at: time, stream, chunk } of chunks) {
  const lines = chunk.split(/\r?\n/).filter((line) => /^exec$|succeeded in|exited|^hook: |" in /.test(line.trim()));
  if (lines.length > 0) timeline.push({ t: at(time), source: `codex ${stream}`, lines: lines.map((line) => line.trim()) });
}
const written = summary.markerWrittenAt ?? {};
for (const [where, time] of Object.entries(written)) {
  if (time !== null) timeline.push({ t: at(time), source: "marker file", where, contents: summary.marker[where] });
}
timeline.sort((a, b) => a.t - b.t);

const last = requests.filter(isAgent).at(-1);
const excerpt = {
  codex: summary.codex,
  clock: "ms after the first hook event; one Date.now() clock across the drive and the hook processes",
  modelCalls: items(last)
    .filter((item) => item.type === "function_call")
    .map((item) => ({ call_id: item.call_id, name: item.name, arguments: JSON.parse(item.arguments) })),
  timeline,
};
writeFileSync(target, JSON.stringify(redact(excerpt), null, 2) + "\n", "utf8");
