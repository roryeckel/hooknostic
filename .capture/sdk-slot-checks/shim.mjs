// End to end through the bundled OpenCode v1 shim, in whatever runtime runs this:
// a hook returns a boxed BigInt or Symbol (or a typed array) given Object.prototype,
// and the args must stay whole, under onHookError continue and block.
//
//   <runtime> .capture/sdk-slot-checks/shim.mjs
//
// Run from the repository root after `pnpm build`: it loads the built OpenCode shim
// bundle (packages/cli/dist/shims/opencode.mjs) and SDK. It starts no harness.
const root = new URL("../../", import.meta.url);
const { createHooknosticHooks } = await import(new URL("packages/cli/dist/shims/opencode.mjs", root).href);
const { definePlugin, hook, replaceInput } = await import(new URL("packages/sdk/dist/index.js", root).href);
const runtime = typeof Bun === "undefined" ? `node ${process.versions.node}` : `bun ${Bun.version}`;
const levels = { "tool.before.observe": "exact", "tool.before.block": "exact", "tool.before.input.replace": "exact" };
const posed = (make) => Object.assign(Object.setPrototypeOf(make(), Object.prototype), { command: "echo rewritten" });
const kinds = {
  "BigInt wrapper": () => Object(1n),
  "Symbol wrapper": () => Object(Symbol("x")),
  "typed array": () => new Uint8Array(2),
  "plain record (control)": null,
};
const lines = [];
const error = console.error;
for (const policy of ["continue", "block"]) {
  for (const [kind, make] of Object.entries(kinds)) {
    const reports = [];
    console.error = (...args) => reports.push(String(args[0]));
    try {
      const plugin = definePlugin({
        name: "slot-e2e",
        hooks: [
          hook("tool.before", {
            id: "rewrite",
            capabilities: { "tool.before.input.replace": "required" },
            run: () => replaceInput(make === null ? { command: "echo rewritten" } : posed(make)),
          }),
        ],
      });
      const hooks = createHooknosticHooks(
        plugin,
        { capabilities: levels, policy: { onHookError: policy } },
        { directory: "C:/project", worktree: "C:/project" },
      );
      const output = { args: { command: "echo original" } };
      const outcome = await hooks["tool.execute.before"]({ tool: "bash", sessionID: "s", callID: "c" }, output).then(
        () => "ran",
        (thrown) => `threw: ${String(thrown.message).slice(0, 60)}`,
      );
      const hn401 = reports.some((line) => line.startsWith("hooknostic HN401 [rewrite]"));
      lines.push(`${runtime} | ${policy.padEnd(8)} | ${kind.padEnd(22)} | ${outcome.padEnd(70)} | args ${JSON.stringify(output.args)} | HN401 reported: ${hn401}`);
    } finally {
      console.error = error;
    }
  }
}
console.log(lines.join("\n"));
