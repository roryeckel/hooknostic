// A module loader hook for probe-sessions.mjs: reports every module URL this
// process resolves, on the port the runner passes in `initialize`, so
// `--evidence` can check that every file the runner loaded is one its clean
// check covers (probe-sessions-runner.mjs, uncoveredLoads).
let port;

export function initialize(data) {
  port = data.port;
}

export async function resolve(specifier, context, next) {
  const result = await next(specifier, context);
  port?.postMessage(result.url);
  return result;
}
