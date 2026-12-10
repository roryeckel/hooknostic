// Credential-free native discovery controls for the generated v1 policy callback.
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { reportProfileLimit } from "../../scripts/isolated-launch.mjs";
register(new URL("../../scripts/ts-resolve-hook.mjs", import.meta.url));
const {
  openCodeLaunch,
  playbackLaunch,
  runLaunched,
  startModelPlayback,
  prepareOpenCodePluginDependency,
  openCodePlaybackConfigHome,
} = await import("../../packages/cli/test/harness-playback.ts");
const { writeOpencodeConfig } = await import("../../scripts/drive-capture-session.mjs");
const { skillPermissionSource, opencodeProjectSkillPolicyValidation } =
  await import("../../packages/adapter-opencode/src/skill-policy.ts");
const binary = process.env.HKN_SKILL_HARNESS_BINARY;
if (!binary) throw new Error("Set HKN_SKILL_HARNESS_BINARY to the reference v1 executable");
// In a checked launch and a project folder of its own (scripts/isolated-launch.mjs):
// `--version` alone makes OpenCode's folders in whatever homes it is given.
const versionHome = mkdtempSync(join(tmpdir(), "hkn-skill-preservation-version-"));
mkdirSync(join(versionHome, "project"));
const versionResult = await runLaunched(openCodeLaunch(join(versionHome, "project")), binary, ["--version"], {
  timeoutMs: 30000,
});
rmSync(versionHome, { recursive: true, force: true });
const version = versionResult.stdout.trim();
if (versionResult.code !== 0 || version !== opencodeProjectSkillPolicyValidation.version)
  throw new Error("Reference binary mismatch");
const numeric = process.argv.includes("--numeric");
const probe = numeric ? "permission-numeric" : "permission-preservation";
// `--out <dir>`: this run's records and its evidence file both go there.
// Without it, the records go to the git-ignored captured/ and the evidence
// replaces the committed evidence/opencode-v1-<probe>.json, as a capture that
// promotes does.
const outIndex = process.argv.indexOf("--out");
if (outIndex !== -1 && !process.argv[outIndex + 1]) throw new Error("--out needs a folder");
const outRoot = outIndex === -1 ? undefined : pathToFileURL(`${resolve(process.argv[outIndex + 1])}/`);
const out = new URL(`${outRoot ? "" : "captured/"}${probe}-${Date.now()}/`, outRoot ?? import.meta.url);
const evidenceFile = new URL(`${outRoot ? "" : "evidence/"}opencode-v1-${probe}.json`, outRoot ?? import.meta.url);
mkdirSync(out, { recursive: true });
const cases = [];
const inputs = numeric ? [
  { name: "numeric-deny", skill: "123", permission: { "*": "allow" }, control: true },
  { name: "numeric-allow", skill: "123", permission: { "*": "deny", read: "allow" }, control: false },
  { name: "numeric-control", controlName: "123", permission: { "*": "deny", skill: { "123": "allow" }, read: "allow" }, control: true, baseline: false },
] : [
  { name: "global-deny", permission: { skill: { control: "allow", review: "ask" }, "*": "deny", read: "allow" }, control: false },
  { name: "global-allow", permission: { skill: "deny", "*": "allow" }, control: true },
  { name: "pattern-map", permission: { skill: { "*": "deny", control: "allow" }, "sk?l*": { control: "deny", "*": "allow" }, "edit*": "deny" }, control: true },
  { name: "optional-tail", permission: { skill: "allow", "skill *": "deny", read: "allow" }, control: false },
];
for (const input of inputs) {
  const skill = input.skill ?? "review";
  const control = input.controlName ?? "control";
  for (const allowed of [undefined, false, true]) {
    const label = `${input.name}-${allowed ?? "baseline"}`;
    const root = mkdtempSync(join(tmpdir(), "hkn-skill-preservation-"));
    const project = join(root, "project");
    mkdirSync(project);
    for (const name of [skill, control]) {
      const dir = join(project, ".agents/skills", name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "SKILL.md"), `---\nname: "${name}"\ndescription: PRESERVE_DESCRIPTION_${name} capture control.\n---\nPRESERVE_BODY_${name}\n`);
    }
    // git and OpenCode in one checked launch, the homes in the root as before;
    // it removes ANTHROPIC_BASE_URL and OPENAI_BASE_URL with every other
    // harness's setting (scripts/isolated-launch.mjs).
    const launch = playbackLaunch(project, "opencode", {
      set: { HOME: root, USERPROFILE: root, XDG_CONFIG_HOME: openCodePlaybackConfigHome(project),
        XDG_DATA_HOME: join(root, "data"), XDG_STATE_HOME: join(root, "state"), XDG_CACHE_HOME: join(root, "cache") },
      roots: [root],
    });
    const git = await runLaunched(launch, "git", ["init"], { cwd: project, timeoutMs: 30000 });
    if (git.code !== 0) throw new Error("Could not initialize isolated project");
    reportProfileLimit("opencode-v1", project);
    await prepareOpenCodePluginDependency(project, version);
    const server = await startModelPlayback("openai-chat", "rewrite", [{ kind: "text", text: "capture complete" }]);
    let result;
    try {
      writeOpencodeConfig(project, server.baseUrl, "local-playback", "hooknostic-playback");
      const path = join(project, "opencode.json");
      const config = JSON.parse(readFileSync(path, "utf8"));
      config.permission = input.permission;
      writeFileSync(path, JSON.stringify(config, null, 2));
      if (allowed !== undefined) {
        const plugins = join(project, ".opencode/plugins");
        mkdirSync(plugins, { recursive: true });
        const generated = `export default async () => ({ config(config) { ${skillPermissionSource({ [skill]: allowed })} } });\n`;
        writeFileSync(join(plugins, "policy.js"), generated);
        writeFileSync(new URL(`${label}.plugin.js`, out), generated);
      }
      result = await runLaunched(launch, binary, ["run", "Reply with done.", "--model", "drift/hooknostic-playback"], { cwd: project, timeoutMs: 120000, extra: { PWD: project } });
    } finally {
      await server.close();
    }
    const raw = JSON.stringify(server.requests, null, 2);
    writeFileSync(new URL(`${label}.requests.json`, out), raw);
    writeFileSync(new URL(`${label}.stdout.txt`, out), result.stdout);
    writeFileSync(new URL(`${label}.stderr.txt`, out), result.stderr);
    const first = JSON.stringify(server.requests.find(request => request.tools?.length));
    const visible = [skill, control].filter(name => first?.includes(`PRESERVE_DESCRIPTION_${name}`));
    const summary = { label, inputPermission: input.permission,
      ...(allowed === undefined ? {} : { allowImplicitInvocation: allowed }),
      capturedAt: new Date().toISOString(), exit: result.code, errors: server.errors,
      requestCount: server.requests.length, descriptionMarkersInInitialRequest: visible,
      rawRequestsSha256: createHash("sha256").update(raw).digest("hex") };
    console.log(JSON.stringify(summary));
    cases.push(summary);
    writeFileSync(new URL("summary.json", out), JSON.stringify(cases, null, 2) + "\n");
    if (result.code !== 0 || server.errors.length || !first) throw new Error(`Inconclusive native run: ${label}`);
    if (visible.includes(control) !== input.control || visible.includes(skill) !== (allowed ?? input.baseline ?? input.control))
      throw new Error(`Unexpected discovery: ${label}`);
  }
}
writeFileSync(evidenceFile, JSON.stringify({
  provenance: "live-probe", harness: "opencode-v1", version, platform: process.platform,
  scope: "Isolated project discovery through the generated callback; credential-free loopback with no model tool calls. No installed-package, forced-loading or command-menu behavior is inferred.",
  extraction: `Description marker presence summarizes the first recorded model request carrying tools. Raw requests and emitted callbacks remain in ignored captured/${probe}-*; hashes identify complete requests. Inputs and summaries contain no account paths.`,
  cases,
}, null, 2) + "\n");
