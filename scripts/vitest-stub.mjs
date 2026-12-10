// Local stand-in for the real vitest module, used only when a plain-Node script
// imports workspace sources that import vitest: scripts/drive-capture-session.mjs
// imports packages/cli/test/harness-playback.ts, and
// scripts/audit-capability-evidence.mjs imports the scenario registry
// (packages/testkit/src/scenarios.ts), whose describeScenarioCoverage it never
// calls. The playback module references `expect` only in its fixture-replay
// helpers (replayCommandFixtures/replayOpenCodeFixtures), which the drift lane
// never calls. If either reaches one of these, it throws loudly instead of
// asserting nothing.
const outside = (name) => () => {
  throw new Error(`vitest-stub: ${name}() reached outside the vitest runtime`);
};
export const expect = (value, message) => {
  throw new Error(
    `vitest-stub: expect() reached outside the vitest runtime${message === undefined ? "" : `: ${message}`}`,
  );
};
export const describe = outside("describe");
export const it = outside("it");
export default { expect, describe, it };
