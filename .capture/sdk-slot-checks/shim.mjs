// End to end through the bundled OpenCode shims (v1 and v2), in whatever runtime
// runs this: a hook returns, as replaceInput, an object given Object.prototype and
// an enumerable `command`, or a plain record as a control, under onHookError
// continue and block. Prints one line per family, policy and kind: whether the
// call ran, what the tool input became, and whether HN401 was reported.
//
//   <runtime> .capture/sdk-slot-checks/shim.mjs
//
// Run from the repository root after `pnpm build`: it loads the built OpenCode shim
// bundle (packages/cli/dist/shims/opencode.mjs) and SDK. It starts no harness.
const root = new URL("../../", import.meta.url);
const { createHooknosticHooks, setupOpenCodeV2 } = await import(
  new URL("packages/cli/dist/shims/opencode.mjs", root).href
);
const { definePlugin, hook, replaceInput } = await import(new URL("packages/sdk/dist/index.js", root).href);

const runtime = typeof Bun === "undefined" ? `node ${process.versions.node}` : `bun ${Bun.version}`;
const levels = { "tool.before.observe": "exact", "tool.before.block": "exact", "tool.before.input.replace": "exact" };
const posed = (make) => Object.assign(Object.setPrototypeOf(make(), Object.prototype), { command: "echo rewritten" });
const kinds = {
  Blob: () => new Blob(["x"]),
  File: () => new File(["x"], "f.txt"),
  URL: () => new URL("http://example.invalid/"),
  WeakRef: () => new WeakRef({}),
  "BigInt wrapper": () => Object(1n),
  "typed array": () => new Uint8Array(2),
  "plain record (control)": null,
};
const pluginFor = (make) =>
  definePlugin({
    name: "slot-e2e",
    hooks: [
      hook("tool.before", {
        id: "rewrite",
        capabilities: { "tool.before.input.replace": "required" },
        run: () => replaceInput(make === null ? { command: "echo rewritten" } : posed(make)),
      }),
    ],
  });

async function v1(make, policy) {
  const hooks = createHooknosticHooks(
    pluginFor(make),
    { capabilities: levels, policy: { onHookError: policy } },
    { directory: "C:/project", worktree: "C:/project" },
  );
  const output = { args: { command: "echo original" } };
  const outcome = await hooks["tool.execute.before"]({ tool: "bash", sessionID: "s", callID: "c" }, output).then(
    () => "ran",
    () => "blocked",
  );
  return { outcome, input: output.args };
}

async function v2(make, policy) {
  let callback;
  const registration = { dispose: async () => {} };
  const cleanup = await setupOpenCodeV2(
    pluginFor(make),
    { capabilities: levels, policy: { onHookError: policy } },
    {
      location: { directory: "." },
      session: { hook: async () => registration },
      tool: {
        hook: async (_name, fn) => {
          callback = fn;
          return registration;
        },
      },
      event: { async *subscribe() {} },
    },
  );
  try {
    const native = { tool: "shell", sessionID: "session", id: "call", input: { command: "echo original" } };
    const outcome = await callback(native).then(
      () => "ran",
      () => "blocked",
    );
    return { outcome, input: native.input };
  } finally {
    await cleanup?.();
  }
}

const error = console.error;
const lines = [];
for (const [family, drive] of [
  ["v1", v1],
  ["v2", v2],
]) {
  for (const policy of ["continue", "block"]) {
    for (const [kind, make] of Object.entries(kinds)) {
      const reports = [];
      console.error = (...args) => reports.push(String(args[0]));
      try {
        const { outcome, input } = await drive(make, policy);
        const hn401 = reports.some((line) => line.startsWith("hooknostic HN401 [rewrite]"));
        lines.push(
          `${runtime} | ${family} | ${policy.padEnd(8)} | ${kind.padEnd(22)} | ${outcome.padEnd(7)} | input ${JSON.stringify(input)} | HN401 ${hn401}`,
        );
      } finally {
        console.error = error;
      }
    }
  }
}
console.log(lines.join("\n"));
process.exit(0);
