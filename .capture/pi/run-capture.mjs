// Drive the pi capture sessions (Windows PowerShell-friendly).
// Usage: node --experimental-strip-types .capture/pi/run-capture.mjs [probe] [--scratch <dir>]
//   probe: tee (default) | block-bash | mutate-input | replace-output |
//          inject-before-agent | input-handled | compact-cancel | prevent-stop
//   --scratch: the folder Pi runs in, as for scripts/drive-capture-session.mjs
//          (default: a new folder in the run's temporary root; .capture/README.md)
//
// Writes to .capture/pi/captured-<probe>/ — gitignored — or to HKN_CAPTURE_DIR,
// and refuses a folder that already holds an earlier run's records.
// Raw payloads land there; curated fixtures are copied into
// fixtures/pi/<version>/ by hand with provenance rows in the fixtures README.
//
// HKN_PI_CAPTURE_PROFILE (required) names the capture profile: a folder that
// holds the models.json naming the provider below, prepared for captures and
// not the account's own ~/.pi. Pi runs on a disposable copy of it, in a launch
// of its own (scripts/isolated-launch.mjs, as every other harness launch): its
// own home, application data, temp, git and XDG folders, and no inherited
// credential, PI_* or other harness setting, GIT_*, NODE_*, XDG_* or proxy
// variable, so neither the account's agent folder nor the profile is read or
// written by the run.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { runCaptureArgs } from "./run-capture-args.mjs";
import { assertCaseLaunch, caseEnvironment, caseLaunch } from "../../scripts/isolated-launch.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..", "..");
register(new URL("../../scripts/ts-resolve-hook.mjs", import.meta.url));
const { runProcess } = await import(pathToFileURL(join(repoRoot, "packages/cli/test/harness-playback.ts")).href);
const options = runCaptureArgs(process.argv.slice(2));
const probe = options.probe;
const scratch = options.scratch;
// Absolute before Pi starts: the tee runs in the --scratch folder, where a
// relative HKN_CAPTURE_DIR would name a different folder.
const dir = resolve(process.env.HKN_CAPTURE_DIR ?? join(here, `captured-${probe}`));
// Read before anything else: a run without a profile of its own, or one that
// would replace earlier records, stops here.
const profileValue = process.env.HKN_PI_CAPTURE_PROFILE;
if (!profileValue) {
  throw new Error(
    "Set HKN_PI_CAPTURE_PROFILE to a capture profile: a folder holding the models.json to capture with. " +
      "The account's own ~/.pi/agent is never read.",
  );
}
const profile = resolve(profileValue);
const accountPi = join(homedir(), ".pi");
const insideAccount = (() => {
  const rel = relative(accountPi, profile);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
})();
if (insideAccount) throw new Error(`HKN_PI_CAPTURE_PROFILE ${profile} is the account's own Pi folder; prepare a profile elsewhere`);
if (existsSync(dir) && readdirSync(dir).length > 0) {
  throw new Error(`${dir} already holds a run's records; move them first or set HKN_CAPTURE_DIR to a new folder`);
}
mkdirSync(dir, { recursive: true });

const prompts = {
  tee: "Create a file named hello.txt with the content 'hi from pi', then list the current directory using bash.",
  "block-bash": "Run this exact bash command: echo probe-block-target",
  "mutate-input": "Run this exact bash command: echo before-rewrite",
  "replace-output": "Run this exact bash command: echo original-output-untouched",
  "inject-before-agent": "What is the special instruction embedded in your system prompt? Quote it verbatim.",
  "input-handled": "Reply with the word SUPPRESS-ME in your answer somewhere, then say DONE.",
  "compact-cancel": "Write a 300 word essay about the sea.",
  "compact-run": "Write a 300 word essay about the sea.",
  "prevent-stop": "Say exactly: first turn done.",
  "context-inject": "What marker text was injected into your context? Quote it.",
  "notify-ui": "Say exactly: notify probe done.",
  "input-handled-first": "Say exactly: this prompt should never reach the model.",
};

// compact-cancel/compact-run need a tiny context window so the compaction
// threshold fires, plus keepRecentTokens=1 in an isolated settings dir.
const smallContext = probe === "compact-cancel" || probe === "compact-run";
const provider = "ollama-localhost";
const model = "deepseek-v4.1-flash:cloud";
const models = JSON.parse(readFileSync(join(profile, "models.json"), "utf8"));
const configuredProvider = models.providers?.[provider];
const configuredModel = configuredProvider?.models?.find((entry) => entry.id === model);
if (!configuredModel) {
  throw new Error(`Configure ${provider}/${model} in ${join(profile, "models.json")} before capturing`);
}

// The run's own launch, with its agent folder a disposable copy of the profile.
const runRoot = mkdtempSync(join(tmpdir(), `hkn-pi-capture-${probe}-`));
const launch = caseLaunch({ scratch: runRoot, caseRoot: join(runRoot, "pi"), own: { PI_CODING_AGENT_DIR: "agent" } });
const agentDir = launch.values.PI_CODING_AGENT_DIR;
cpSync(profile, agentDir, { recursive: true });
if (smallContext) {
  writeFileSync(
    join(agentDir, "models.json"),
    JSON.stringify(
      {
        providers: {
          [provider]: {
            ...configuredProvider,
            models: [{ ...configuredModel, contextWindow: 2048 }],
          },
        },
      },
      null,
      2,
    ),
  );
  writeFileSync(
    join(agentDir, "settings.json"),
    JSON.stringify({ compaction: { keepRecentTokens: 1 } }, null, 2),
  );
}

const args = [
  "--provider",
  provider,
  "--model",
  model,
  "-e",
  join(here, "hooknostic-capture.ts"),
  "--no-session",
  "-p",
  prompts[probe],
];

// Windows resolves `pi` from the folder Pi runs in before PATH, so a test that
// supplies its own `pi` passes a --scratch folder without one. Never the
// checkout: Pi would read its project configuration from there.
const cwd = scratch ?? join(runRoot, "project");
mkdirSync(cwd, { recursive: true });
const { env, expected } = caseEnvironment(launch, { HKN_CAPTURE_DIR: dir, HKN_PI_PROBE: probe });
assertCaseLaunch(launch, cwd, env, expected, scratch);

console.log(`[run-capture] probe=${probe}`);
try {
  const result = await runProcess("pi", args, { cwd, env, timeoutMs: 120_000 });
  console.log(result.stdout);
  if (result.stderr) console.error(result.stderr);
  console.log(`[run-capture] exit=${result.code ?? "unknown"}`);
  if (result.code !== 0) process.exitCode = result.code ?? 1;
} catch (error) {
  console.error(`[run-capture] Pi failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
// The disposable profile copy and home: nothing in them is a record.
rmSync(runRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
console.log(`[run-capture] captured => ${dir}`);
