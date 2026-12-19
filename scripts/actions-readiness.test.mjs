import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Script } from "node:vm";

import { describe, expect, it } from "vitest";

it("routes bot updates through readiness while humans, forks, and master pushes keep full CI", () => {
  const ci = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  const gate = ci.split("  renovate-ready:")[1].split(/\r?\n {2}\S/)[0];
  const expression = gate.split("if: >-")[1].split("runs-on:")[0].trim();
  const github = {
    event_name: "pull_request",
    repository: "owner/repo",
    event: {
      pull_request: {
        user: { login: "renovate[bot]", type: "Bot" },
        head: { repo: { full_name: "owner/repo" }, ref: "renovate/update" },
      },
    },
  };
  const evaluate = (context) =>
    new Script(expression).runInNewContext({ github: context, startsWith: (s, prefix) => s.startsWith(prefix) });
  expect(evaluate(github)).toBe(true);
  for (const mutate of [
    (g) => {
      g.event_name = "push";
      g.event = {};
    },
    (g) => {
      g.event.pull_request.user.login = "human";
    },
    (g) => {
      g.event.pull_request.user.type = "User";
    },
    (g) => {
      g.event.pull_request.head.repo.full_name = "fork/repo";
    },
    (g) => {
      g.event.pull_request.head.ref = "feature/update";
    },
  ]) {
    const context = globalThis.structuredClone(github);
    mutate(context);
    expect(evaluate(context)).toBe(false);
  }
  for (const job of ["dependency-policy", "test", "node-compatibility", "harness-playback", "code-mode"]) {
    const body = ci.split(`  ${job}:`)[1].split(/\r?\n {2}\S/)[0];
    // GitHub permits hyphens in property names; JavaScript needs brackets.
    const condition = body
      .match(/if: \$\{\{(.*?)\}\}/)[1]
      .replaceAll("needs.renovate-ready", 'needs["renovate-ready"]');
    for (const result of ["success", "skipped", "failure", "cancelled"]) {
      for (const cancelled of [false, true]) {
        expect(
          new Script(condition).runInNewContext({
            needs: { "renovate-ready": { result } },
            cancelled: () => cancelled,
          }),
        ).toBe(!cancelled && ["success", "skipped"].includes(result));
      }
    }
  }
});

it("makes every full CI lane wait for Renovate artifact readiness", () => {
  const ci = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  for (const job of ["dependency-policy", "test", "node-compatibility", "harness-playback", "code-mode"]) {
    const body = ci.split(`  ${job}:`)[1].split(/\r?\n {2}\S/)[0];
    expect(body).toContain("needs: renovate-ready");
    expect(body).toContain("!cancelled()");
    expect(body).toContain("needs.renovate-ready.result == 'success'");
    expect(body).toContain("needs.renovate-ready.result == 'skipped'");
  }
  const gate = ci.split("  renovate-ready:")[1].split(/\r?\n {2}\S/)[0];
  expect(gate).toContain("github.event_name == 'pull_request'");
  expect(gate).toContain("github.event.pull_request.user.login == 'renovate[bot]'");
  expect(gate).toContain("github.event.pull_request.user.type == 'Bot'");
  expect(gate).toContain("github.event.pull_request.head.repo.full_name == github.repository");
  expect(gate).toContain("startsWith(github.event.pull_request.head.ref, 'renovate/')");
  expect(gate).toContain("persist-credentials: false");
  expect(gate).not.toContain("secrets.");
  expect(ci).toMatch(/push:\s+branches: \[master\]/);
});

it.each([" M example", "?? example", " D example"])(
  "stops Renovate CI before the matrix when generation leaves %s",
  (status) => {
    runWatchStep(
      "Require current generated artifacts",
      {},
      `pnpm() { :; }\ngit() { if [[ "$1" == status ]]; then echo '${status}'; fi; }`,
      "ci",
      1,
    );
  },
);

// examples/local-project commits a generated runtime and manifest too
// (.hooknostic/artifacts, integration.json). A stub git reports a change only
// when its pathspec names that folder, so each check must name it to fail.
const LOCAL_PROJECT_ONLY = `pnpm() { :; }
git() {
  if [[ "$1" == status && " $* " == *" examples/local-project"* ]]; then echo ' M examples/local-project/.hooknostic/integration.json'; fi
}`;

it("fails the reproducibility check when generation changes the committed examples/local-project", () => {
  const result = runWatchStep("Committed example artifacts are reproducible", {}, LOCAL_PROJECT_ONLY, "ci", 1);
  expect(result.stdout).toContain("examples/local-project/.hooknostic/integration.json");
});

// The Renovate-only check is as master has it: it compares only what the
// Renovate artifact writer writes (scripts/renovate-artifacts.mjs). A stale
// examples/local-project is caught by the reproducibility check above.
it("leaves examples/local-project out of the Renovate-only check", () => {
  runWatchStep("Require current generated artifacts", {}, LOCAL_PROJECT_ONLY, "ci", 0);
});

it("fails the reproducibility check when git status fails, rather than reading its empty output as clean", () => {
  // A failing git with no output: under the step's set -e, a status that
  // cannot be read must fail the step, never pass as "no changes".
  runWatchStep("Committed example artifacts are reproducible", {}, "pnpm() { :; }\ngit() { return 25; }", "ci", 25);
});

it("allows the matrix for clean Renovate artifacts but fails closed on build or git errors", () => {
  runWatchStep("Require current generated artifacts", {}, "pnpm() { :; }\ngit() { :; }", "ci");
  runWatchStep("Require current generated artifacts", {}, "pnpm() { return 23; }", "ci", 23);
  runWatchStep("Require current generated artifacts", {}, "pnpm() { :; }\ngit() { return 24; }", "ci", 24);
});

it("authenticates the LiteLLM sidecar, health check, and driver with one masked disposable key", () => {
  const result = runWatchStep(
    "Start LiteLLM sidecar (llm transport only)",
    {},
    `export GITHUB_ENV=environment.txt
    export HARNESS_LLM_API_KEY=sk-upstream-proof
    litellm() {
      if [[ ! "$LITELLM_MASTER_KEY" =~ ^sk-[0-9a-f]{64}$ ]] || [[ "$OPENAI_API_KEY" != "$HARNESS_LLM_API_KEY" ]]; then
        echo 'missing disposable master key or upstream credential' >&2
        return 23
      fi
      printf '%s' "$LITELLM_MASTER_KEY" > proxy-key.txt
      while :; do command sleep 0.01; done
    }
    curl() {
      [[ -s proxy-key.txt ]] || return 1
      [[ "$*" == *"Authorization: Bearer $(cat proxy-key.txt)"* ]]
    }
    sleep() { command sleep 0.02; }
    trap 'code=$?; kill "$SIDECAR_PID" 2>/dev/null || :; if [[ "$code" == 0 ]]; then
      source "$GITHUB_ENV"
      [[ "$HARNESS_LLM_PROXY_KEY" == "$(cat proxy-key.txt)" ]] || exit 24
      echo authenticated-credential-forwarded
    fi' EXIT`,
  );
  expect(result.stdout).toMatch(/::add-mask::sk-[0-9a-f]{64}/);
  expect(result.stdout).toContain("authenticated-credential-forwarded");
});

it("runs the pinned LiteLLM compatibility probe in the required Ubuntu CI lane", () => {
  const ci = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  const test = ci.split("  test:")[1].split(/\r?\n {2}\S/)[0];
  const probe = test.split(/\r?\n {6}- /).find((step) => step.startsWith("name: LiteLLM sidecar compatibility"));
  expect(probe).toBeDefined();
  expect(probe).toContain("if: matrix.os == 'ubuntu-latest'");
  expect(probe).toContain("python -m pip install --disable-pip-version-check -r .github/requirements/litellm.txt");
  expect(probe).toContain("python scripts/probe-litellm-sidecar.py");
  expect(probe).not.toContain("secrets.");
});

// pnpm/action-setup runs `npm ci` with npm from PATH or beside the runner's
// own Node. The Renovate container has no npm, and the runner's tools folder
// it mounts lacked npm on ubuntu-26.04 20261214.36.1 (spawn npm ENOENT). The
// lane must put a Node with npm on PATH itself, before the action.
it("gives pnpm/action-setup an npm of its own in the Renovate container lane", () => {
  const ci = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  const policy = ci.split("  dependency-policy:")[1].split(/\r?\n {2}\S/)[0];
  expect(policy).toMatch(/^ {4}container:\r?$/m);
  const steps = policy.split(/\r?\n {6}- /).slice(1);
  const node = steps.findIndex((step) => /^uses: actions\/setup-node@/.test(step));
  const pnpm = steps.findIndex((step) => /^uses: pnpm\/action-setup@/.test(step));
  expect(node, "a setup-node step").toBeGreaterThanOrEqual(0);
  expect(node, "setup-node before pnpm/action-setup").toBeLessThan(pnpm);
  expect(steps[node]).toMatch(/^ {10}node-version-file: \.github\/node\/ci\/\.node-version\r?$/m);
  expect(steps[node]).not.toMatch(/^ {8}if:/m);
});

it("requires a deduped lockfile in the dependency policy lane", () => {
  const ci = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  const policy = ci.split("  dependency-policy:")[1].split(/\r?\n {2}\S/)[0];
  const steps = policy.split(/\r?\n {6}- /).slice(1);
  const gate = steps.find((step) => /^name: Require a deduped lockfile\r?$/m.test(step));
  expect(gate).toBeDefined();
  // Match the executable field, so a commented-out or failure-swallowing form fails.
  expect(gate.match(/^ {8}run: (.+?)\r?$/m)?.[1]).toBe("pnpm dedupe --check --lockfile-only");
  expect(policy.indexOf("pnpm install --frozen-lockfile")).toBeLessThan(
    policy.indexOf("name: Require a deduped lockfile"),
  );
});

// scripts/without-network.ps1 stops a lane a minute before the budget it is
// told, so it must be told its step's own timeout-minutes, or the runner's
// kill comes first and its message and stop never run. The job must keep at
// least 3 minutes beyond the step: the steps before took up to 2.8 minutes
// on windows-latest, and the always() cleanup runs after.
function expectWindowsLaneBudget(job, body) {
  const stepTimeout = Number(body?.match(/^ {8}timeout-minutes: (\d+)\r?$/m)?.[1]);
  const told = Number(body?.match(/^ {8}run: \.\/scripts\/without-network\.ps1 -StepTimeoutMinutes (\d+) /m)?.[1]);
  const jobTimeout = Number(job.match(/^ {4}timeout-minutes: (\d+)\r?$/m)?.[1]);
  expect(stepTimeout).toBeGreaterThan(2);
  expect(told).toBe(stepTimeout);
  expect(jobTimeout - stepTimeout).toBeGreaterThanOrEqual(3);
}

// The Linux wrapper has no lane-side stop, so the step's own timeout bounds
// it. The slowest observed lane took 214 s (opencode-v1, run 44932275086):
// 8 minutes is 2.24x, and leaves 7 of the 15-minute job for setup and
// diagnostics.
function expectLinuxLaneBudget(job, body) {
  const stepTimeout = Number(body?.match(/^ {8}timeout-minutes: (\d+)\r?$/m)?.[1]);
  const jobTimeout = Number(job.match(/^ {4}timeout-minutes: (\d+)\r?$/m)?.[1]);
  expect(stepTimeout).toBeGreaterThanOrEqual(7);
  expect(jobTimeout - stepTimeout).toBeGreaterThanOrEqual(5);
}

it("runs the Linux and Windows playback lanes without network, after every step that needs it", () => {
  const ci = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  const job = ci.split("  harness-playback:")[1].split(/\r?\n {2}\S/)[0];
  const steps = job.split(/\r?\n {6}- /).slice(1);
  const step = (name) => steps.find((candidate) => candidate.split(/\r?\n/)[0] === `name: ${name}`);
  const field = (body, key) => body?.match(new RegExp(`^ {8}${key}: (.+?)\\r?$`, "m"))?.[1];
  const vitest =
    "pnpm exec vitest run packages/cli/test/harness-playback.test.ts packages/cli/test/opencode-v2-playback.test.ts scripts/pi-drift-driver.test.mjs";
  const offline = step("Run model-free playback without network (Linux)");
  const windows = step("Run model-free playback without network (Windows)");
  const prepare = step("Prepare offline playback prerequisites");
  const cleanup = step("Remove the Windows network block");
  // Matching the executable field, so a commented-out or prefixed form fails.
  expect(field(offline, "if")).toBe("runner.os == 'Linux'");
  expect(field(offline, "timeout-minutes")).toBe("8");
  expectLinuxLaneBudget(job, offline);
  expect(field(offline, "run")).toBe(`scripts/without-network.sh ${vitest}`);
  expect(field(windows, "if")).toBe("runner.os != 'Linux'");
  expect(field(windows, "shell")).toBe("pwsh");
  expect(field(windows, "run")).toBe(
    `./scripts/without-network.ps1 -StepTimeoutMinutes ${field(windows, "timeout-minutes")} -RequireEnv 'HOOKNOSTIC_PLAYBACK,HKN_PLAYBACK_ARTIFACT_DIR,HKN_RIPGREP_DIR' -Run '${vitest}'`,
  );
  expectWindowsLaneBudget(job, windows);
  // The isolation check must also see that the step's variables crossed sudo.
  expect(field(offline, " {2}HKN_NO_NETWORK_REQUIRE_ENV")).toBe(
    "HOOKNOSTIC_PLAYBACK,HKN_PLAYBACK_ARTIFACT_DIR,HKN_RIPGREP_DIR",
  );
  const env = (body) =>
    body
      .split(/\r?\n {8}env:\r?\n/)[1]
      .split(/\r?\n/)
      .filter((line) => /^ {10}\w+:/.test(line));
  expect(env(offline)).toEqual(expect.arrayContaining(env(windows)));
  // The positive control runs on every OS: the probe must see the network here.
  expect(field(prepare, "run")).toBe(
    "node --experimental-strip-types scripts/prepare-offline-playback.mjs '${{ matrix.harness }}' --version '${{ steps.harness.outputs.version }}' --check-online",
  );
  // The block is removed even after a failure or a timeout.
  expect(field(cleanup, "if")).toBe("${{ always() && runner.os != 'Linux' }}");
  expect(field(cleanup, "run")).toBe("./scripts/without-network.ps1 -Cleanup");
  // Everything that needs the network runs before the blocked steps.
  const order = [
    "Install captured harness version",
    "Bundle compiler and dependencies",
    "Cache the OpenCode v2 tools drive's pinned ripgrep",
    "Prepare offline playback prerequisites",
    "Run model-free playback without network (Linux)",
    "Run model-free playback without network (Windows)",
    "Remove the Windows network block",
  ].map((name) => steps.indexOf(step(name)));
  expect(order.every((index) => index >= 0)).toBe(true);
  expect(order).toEqual([...order].sort((a, b) => a - b));
  // Diagnostics survive a failure in any step: prepare, the isolation check, sudo, or the tests.
  expect(field(step("Upload OpenCode v2 failure diagnostics"), "if")).toBe(
    "${{ always() && matrix.harness == 'opencode-v2' && job.status == 'failure' }}",
  );
});

it("runs the Code Mode gate without network, and removes the block afterwards", () => {
  const ci = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  const job = ci.split("  code-mode:")[1].split(/\r?\n {2}\S/)[0];
  const steps = job.split(/\r?\n {6}- /).slice(1);
  const step = (name) => steps.find((candidate) => candidate.split(/\r?\n/)[0] === `name: ${name}`);
  const field = (body, key) => body?.match(new RegExp(`^ {8}${key}: (.+?)\\r?$`, "m"))?.[1];
  const control = step("Prove the network probe works here");
  const gate = step("Verify Code Mode guard dispatch with loopback model, without network");
  const cleanup = step("Remove the network block");
  expect(field(control, "run")).toBe(
    "node --experimental-strip-types scripts/prepare-offline-playback.mjs codex --version '${{ steps.baseline.outputs.version }}' --check-online",
  );
  expect(field(gate, "run")).toBe(
    `./scripts/without-network.ps1 -StepTimeoutMinutes ${field(gate, "timeout-minutes")} -RequireEnv HOOKNOSTIC_PLAYBACK -Run 'node scripts/verify-code-mode.mjs'`,
  );
  expectWindowsLaneBudget(job, gate);
  expect(field(gate, " {2}HOOKNOSTIC_PLAYBACK")).toBe("codex");
  expect(field(cleanup, "if")).toBe("${{ always() }}");
  expect(field(cleanup, "run")).toBe("./scripts/without-network.ps1 -Cleanup");
  const order = [control, gate, cleanup].map((body) => steps.indexOf(body));
  expect(order.every((index) => index >= 0)).toBe(true);
  expect(order).toEqual([...order].sort((a, b) => a - b));
});

it("runs the marketplace gate without network, after the positive control", () => {
  const ci = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  const job = ci.split("  marketplace:")[1].split(/\r?\n {2}\S/)[0];
  const steps = job.split(/\r?\n {6}- /).slice(1);
  const step = (name) => steps.find((candidate) => candidate.split(/\r?\n/)[0] === `name: ${name}`);
  const field = (body, key) => body?.match(new RegExp(`^ {8}${key}: (.+?)\\r?$`, "m"))?.[1];
  const control = step("Prove the network probe works here");
  const gate = step("Verify installed example with loopback model, without network");
  expect(field(control, "run")).toBe(
    "node --experimental-strip-types scripts/prepare-offline-playback.mjs '${{ matrix.harness }}' --version '${{ steps.package.outputs.version }}' --check-online",
  );
  expect(field(gate, "run")).toBe(
    "scripts/without-network.sh node scripts/verify-marketplaces.mjs '${{ matrix.harness }}'",
  );
  // The isolation check runs before verify-marketplaces.mjs sets the lane, so the step names it.
  expect(field(gate, " {2}HOOKNOSTIC_PLAYBACK")).toBe("${{ matrix.harness }}");
  expect(field(gate, " {2}HKN_NO_NETWORK_REQUIRE_ENV")).toBe("HOOKNOSTIC_PLAYBACK");
  expect(steps.indexOf(control)).toBeGreaterThan(steps.indexOf(step("Install captured package baseline")));
  expect(steps.indexOf(gate)).toBeGreaterThan(steps.indexOf(control));
});

function runWatchStep(name, expressions, prelude = "", workflow = "harness-watch", status = 0) {
  const source = readFileSync(new URL(`../.github/workflows/${workflow}.yml`, import.meta.url), "utf8");
  const step = source
    .split(/\r?\n {6}- /)
    .find((step) => step.startsWith(`name: ${name}\n`) || step.startsWith(`name: ${name}\r\n`));
  const body = step
    .split(/\r?\n {8}run: \|\r?\n/)[1]
    .split(/\r?\n(?=\S| {2}\S)/)[0]
    .split(/\r?\n/)
    .map((line) => line.slice(10))
    .join("\n")
    .replace(/\$\{\{\s*(.*?)\s*\}\}/g, (_, key) => {
      if (!(key in expressions)) throw new Error(`Missing expression: ${key}`);
      return expressions[key];
    });
  const directory = mkdtempSync(join(tmpdir(), "hooknostic-actions-"));
  const bash =
    process.platform === "win32" ? join(process.env.ProgramFiles ?? "C:/Program Files", "Git/bin/bash.exe") : "bash";
  try {
    const result = spawnSync(bash, ["--noprofile", "--norc", "-eo", "pipefail"], {
      input: `${prelude}\n${body}`,
      cwd: directory,
      encoding: "utf8",
      env: { ...process.env, GITHUB_OUTPUT: "outputs.txt", RUNNER_TEMP: "." },
      timeout: 60_000,
    });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(status);
    return result;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

it.each(["", "skipped"])("reports an unrun playback step (%s) as an install failure", (outcome) => {
  const result = runWatchStep("Capture outcome", {
    "steps.playback.outcome": outcome,
    "steps.prepare.outcome": outcome,
    "matrix.harness": "claude",
    "matrix.latest": "2.1.250",
  });
  expect(JSON.parse(result.stdout).outcome).toBe("install-failure");
});

it("reports a failed prepare step as a prepare failure, not an install failure", () => {
  const capture = (prepare, playback) =>
    JSON.parse(
      runWatchStep("Capture outcome", {
        "steps.playback.outcome": playback,
        "steps.prepare.outcome": prepare,
        "matrix.harness": "opencode-v1",
        "matrix.latest": "1.19.6",
      }).stdout,
    ).outcome;
  expect(capture("failure", "skipped")).toBe("prepare-failure");
  // A build that needs the network fails in the blocked step: playback-failure.
  expect(capture("success", "failure")).toBe("playback-failure");
  expect(capture("success", "success")).toBe("pass");
});

// The drift step's real body, with docker replaced by a stub that records each
// call and exits with the code given for its network mode. The staging call
// really runs scripts/stage-drift-capture.mjs, with the container's /drift
// mapped to the step's scratch root, as the container user would; the host's
// collect-drift-capture.mjs runs as the step runs it.
const SCRIPTS = fileURLToPath(new URL(".", import.meta.url)).replaceAll("\\", "/");

/** Each harness's capture folder in its run folder, and the record its tee writes. */
const LAYOUT = {
  claude: { label: "claude", sink: "captured", record: "SessionStart.jsonl" },
  "opencode-v1": { label: "opencode", sink: ".opencode/plugins/captured", record: "chat.message.jsonl" },
  "opencode-v2": { label: "hooknostic-v2", sink: "captured", record: "events.jsonl" },
};

/**
 * Runs the drift step. `records` lays out what the drive left, as the driver
 * does: "present" (this run's record, and an earlier run's folder beside it),
 * "empty" (this run's record file, empty; OpenCode v1's plugin-load.jsonl,
 * which is no hook record, beside it), "missing" (the manifest names a capture
 * folder the run never made), "outside" (the manifest names a folder outside
 * the scratch root, which staging refuses), "unreachable" (as present, with the
 * run folders made unreachable once staged, as they are to a host uid that
 * cannot traverse the container user's 0700 folders), or undefined (nothing).
 */
function runDriftStep({
  harness = "claude",
  bridge = 0,
  none = 0,
  forceLlm = "false",
  installed = false,
  stale = false,
  records,
  stageExit,
  oldStage = false,
  takenUpload = false,
  collectorKilled = false,
}) {
  const { label, sink, record } = LAYOUT[harness];
  // OpenCode v1's plugin writes plugin-load.jsonl when it loads, before any hook: no evidence of one.
  const synthetic = harness === "opencode-v1" ? `echo '{}' > "$run/${label}-this/${sink}/plugin-load.jsonl"` : ":";
  const layouts = {
    present: `mkdir -p "$run/${label}-older/${sink}" "$run/${label}-this/${sink}"
          echo '{}' > "$run/${label}-older/${sink}/earlier.jsonl"
          echo '{}' > "$run/${label}-this/${sink}/${record}"
          ${synthetic}`,
    empty: `mkdir -p "$run/${label}-this/${sink}"
          : > "$run/${label}-this/${sink}/${record}"
          ${synthetic}`,
    missing: `mkdir -p "$run/${label}-this"`,
    outside: `mkdir -p "$SCRATCH_ROOT/../elsewhere"
          echo '{}' > "$SCRATCH_ROOT/../elsewhere/${record}"`,
  };
  layouts.unreachable = layouts.present;
  const captured = records === "outside" ? "../elsewhere" : `${harness}/${label}-this/${sink}`;
  const lay =
    records === undefined
      ? ""
      : `run="$SCRATCH_ROOT/${harness}"
          ${layouts[records]}
          printf '{"harness":"${harness}","captured":"${captured}"}\\n' > "$SCRATCH_ROOT/$MANIFEST"`;
  // After staging, the run folders are unreachable: renamed away and, where the
  // file system honours it, mode 000. The host copy must not need them.
  const hide =
    records === "unreachable"
      ? `mv "$SCRATCH_ROOT/${harness}" "$SCRATCH_ROOT/.unreachable" && chmod 000 "$SCRATCH_ROOT/.unreachable"`
      : ":";
  const result = runWatchStep(
    "Run the drift capture-compare",
    {
      "inputs.force_llm": forceLlm,
      "matrix.harness": harness,
      "matrix.pkg": "harness-package",
      "matrix.latest": "1.0.0",
      "matrix.bootstrap": "bootstrap.js",
    },
    `mkdir -p .github/node/playback && echo 24.22.3 > .github/node/playback/.node-version
    ${stale ? "mkdir -p drift && : > drift/installed" : ""}
    ${
      oldStage
        ? `for old in "staged-${harness}" "staged-${harness}-1-1-1"; do mkdir -p "drift/$old" && echo '{}' > "drift/$old/${record}"; done`
        : ""
    }
    # The run id, pinned: the clock fixed and $RANDOM seeded, so this prelude can
    # name the upload folder the step will choose.
    date() { echo 1700000000; }
    RANDOM=11; PINNED_ID="$(date +%s)-$$-$RANDOM"; RANDOM=11
    ${
      takenUpload
        ? `mkdir "captured-${harness}-$PINNED_ID" && echo '{}' > "captured-${harness}-$PINNED_ID/stale-${record}"`
        : ""
    }
    GITHUB_WORKSPACE="$PWD"
    # A collector killed by the runner after its first copy (the preload ends
    # its own process, as a cancelled job or an out-of-memory kill would).
    ${
      collectorKilled
        ? `echo 'import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module"; const copy = fs.copyFileSync; fs.copyFileSync = (...args) => { copy(...args); process.kill(process.pid, "SIGKILL"); }; syncBuiltinESMExports();' > kill-after-copy.mjs`
        : ""
    }
    node() {
      case "$1" in
        ${collectorKilled ? `scripts/collect-drift-capture.mjs) script="$1"; shift; command node --import ./kill-after-copy.mjs "${SCRIPTS}\${script#scripts/}" "$@" ;;` : ""}
        scripts/*) script="$1"; shift; command node "${SCRIPTS}\${script#scripts/}" "$@" ;;
        *) command node "$@" ;;
      esac
    }
    docker() {
      case "$*" in
        *stage-drift-capture*)
          echo "docker: stage" >> calls.txt
          # The container's own script (sh -ec <script> sh <id> <manifest> <staged>),
          # run as it would run there, with /drift this step's scratch root.
          local args=("$@") n=$#
          local script="\${args[n-5]}"
          script="\${script//\\/drift/$SCRATCH_ROOT}"
          script="\${script//exec /}"
          ( set -e; set -- "\${args[n-3]}" "\${args[n-2]}" "\${args[n-1]}"; eval "$script" )
          local code=$?
          ${hide}
          ${stageExit === undefined ? "" : `code=${stageExit}`}
          return $code ;;
        *"--network bridge"*)
          echo "docker: bridge" >> calls.txt
          ${installed ? ': > "$SCRATCH_ROOT/installed";' : ""}
          ${forceLlm === "true" ? lay : ""}
          return ${bridge} ;;
        *"--network none"*)
          echo "docker: none" >> calls.txt
          ${lay}
          return ${none} ;;
      esac
    }
    trap '{ cat calls.txt "$GITHUB_OUTPUT"; } || true; { find . \\( -path "./captured-*" -o -path "./.captured-*" \\) -type f 2>/dev/null | sort; } || true; chmod -R 755 drift 2>/dev/null || true' EXIT`,
  );
  const lines = result.stdout.split(/\r?\n/);
  // The folder the upload step names (steps.drive.outputs.upload), and what is in it.
  const upload = lines.find((line) => line.startsWith("upload="))?.slice("upload=".length);
  const files = lines.filter((line) => line.startsWith("./captured-")).map((line) => line.slice(2));
  return {
    calls: lines.filter((line) => /^(docker: |code=|failed_phase=)/.test(line)),
    errors: lines.filter((line) => line.startsWith("::error::")),
    upload,
    uploaded:
      upload === undefined
        ? []
        : files.filter((file) => file.startsWith(`${upload}/`)).map((file) => file.slice(upload.length + 1)),
    files,
    // A collector's unfinished copy, in its hidden sibling.
    partial: lines.filter((line) => line.startsWith("./.captured-")).map((line) => line.slice(2)),
  };
}

it("records which part of drift's phase 1 failed, as verify's labels do, and runs no drive", () => {
  const calls = (options) => runDriftStep(options).calls;
  expect(calls({ bridge: 1 })).toEqual(["docker: bridge", "docker: stage", "code=1", "failed_phase=install"]);
  // The install and bootstrap left their marker, so the prepare failed.
  expect(calls({ bridge: 1, installed: true })).toEqual([
    "docker: bridge",
    "docker: stage",
    "code=1",
    "failed_phase=prepare",
  ]);
  // A marker left from before the step cannot count: the step removes it first.
  expect(calls({ bridge: 1, stale: true })).toEqual([
    "docker: bridge",
    "docker: stage",
    "code=1",
    "failed_phase=install",
  ]);
  // A drive failure in phase 2 is the drive's, as before.
  expect(calls({ none: 6 })).toEqual(["docker: bridge", "docker: none", "docker: stage", "code=6", "failed_phase="]);
  expect(calls({ none: 4 })).toEqual(["docker: bridge", "docker: none", "docker: stage", "code=4", "failed_phase="]);
  // The llm transport installs and drives in one container, so it names no phase.
  expect(calls({ bridge: 6, forceLlm: "true" })).toEqual([
    "docker: bridge",
    "docker: stage",
    "code=6",
    "failed_phase=",
  ]);
});

// A clean verdict needs this invocation's records: the drive's exit 0 with
// none copied is failed_phase=records, and the exit code stays the drive's.
describe.each(Object.keys(LAYOUT))("the %s drift step's records", (harness) => {
  const { record } = LAYOUT[harness];

  it("uploads this run's records, none of an earlier run's, and lets exit 0 stand", () => {
    const run = runDriftStep({ harness, records: "present" });
    expect(run.calls).toEqual(["docker: bridge", "docker: none", "docker: stage", "code=0", "failed_phase="]);
    expect(run.errors).toEqual([]);
    const expected = [record];
    if (harness === "opencode-v1") expected.push("plugin-load.jsonl");
    expect(run.upload).toMatch(new RegExp(`^captured-${harness}-\\d+-\\d+-\\d+$`));
    expect([...run.uploaded].sort()).toEqual(expected.sort());
  });

  it("copies them from staging though the host cannot reach the run folders", () => {
    const run = runDriftStep({ harness, records: "unreachable" });
    expect(run.calls.slice(-2)).toEqual(["code=0", "failed_phase="]);
    expect(run.uploaded).toContain(record);
  });

  it.each(["missing", "empty", "outside"])(
    "reports records missing when they are %s, keeping exit code 0",
    (records) => {
      const run = runDriftStep({ harness, records });
      expect(run.calls.slice(-2)).toEqual(["code=0", "failed_phase=records"]);
      expect(run.errors).toEqual([`::error::drift ${harness}: the drive exited 0, but no non-empty record was copied`]);
    },
  );

  // A failed or refused stage is no evidence, whatever is on disk, and nothing
  // of an earlier run, or of a folder this run did not make, is uploaded.
  it("reports records missing when staging fails beside an earlier stage holding a record", () => {
    const run = runDriftStep({ harness, records: "missing", oldStage: true });
    expect(run.calls.slice(-2)).toEqual(["code=0", "failed_phase=records"]);
    expect(run.upload).toBeUndefined();
    expect(run.files.some((file) => file.endsWith(record))).toBe(false);
  });

  it("reports records missing when the stage copied part of the records and then failed", () => {
    const run = runDriftStep({ harness, records: "present", stageExit: 137 });
    expect(run.calls.slice(-2)).toEqual(["code=0", "failed_phase=records"]);
    expect(run.upload).toBeUndefined();
    expect(run.files).toEqual([]);
  });

  it("refuses an upload folder that already exists, and uploads none of it", () => {
    const run = runDriftStep({ harness, records: "present", takenUpload: true });
    expect(run.calls.slice(-2)).toEqual(["code=0", "failed_phase=records"]);
    expect(run.upload).toBeUndefined();
    // The stale file is still on disk, and only there; it is not this run's upload.
    expect(run.files).toEqual([expect.stringMatching(new RegExp(`^captured-${harness}-\\d+-\\d+-\\d+/stale-`))]);
  });

  it("publishes no upload when the collector is killed mid-copy, and leaves nothing partial where the upload looks", () => {
    const run = runDriftStep({ harness, records: "present", collectorKilled: true });
    expect(run.calls.slice(-2)).toEqual(["code=0", "failed_phase=records"]);
    expect(run.errors).toEqual([`::error::drift ${harness}: the drive exited 0, but no non-empty record was copied`]);
    expect(run.upload).toBeUndefined();
    expect(run.files).toEqual([]);
    // It was killed after copying one file, which stays in its hidden sibling.
    expect(run.partial).toEqual([expect.stringMatching(new RegExp(`^\\.captured-${harness}-[\\d-]+\\.partial-\\d+/`))]);
  });

  it("keeps a failed drive's own code and phase, with records or without", () => {
    expect(runDriftStep({ harness, none: 4, records: "present" }).calls.slice(-2)).toEqual(["code=4", "failed_phase="]);
    expect(runDriftStep({ harness, none: 6 }).calls.slice(-2)).toEqual(["code=6", "failed_phase="]);
    expect(runDriftStep({ harness, bridge: 1, installed: true }).calls.slice(-2)).toEqual([
      "code=1",
      "failed_phase=prepare",
    ]);
  });
});

/**
 * The upload step's `path:` patterns as upload-artifact reads them
 * (@actions/glob: one pattern a line, trimmed, empty lines and # comments
 * skipped), with its expressions evaluated for `upload` (an unset step output
 * is "").
 */
function uploadPatterns(upload) {
  const source = readFileSync(new URL("../.github/workflows/harness-watch.yml", import.meta.url), "utf8");
  const step = source
    .split(/\r?\n {6}- /)
    .find((body) => /^name: Upload verdict, report, and raw captures\r?$/m.test(body));
  const block = step.split(/\r?\n {10}path: \|\r?\n/)[1].split(/\r?\n(?! {12})/)[0];
  const context = {
    matrix: { harness: "claude" },
    steps: { drive: { outputs: { upload } } },
    format: (template, ...values) => template.replace(/\{(\d+)\}/g, (_, index) => String(values[Number(index)])),
  };
  return block
    .replace(/\$\{\{\s*(.*?)\s*\}\}/g, (_, expression) => String(new Script(expression).runInNewContext(context)))
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));
}

it("names the captures in the upload step only when the drive step published a finished collection", () => {
  expect(uploadPatterns("captured-claude-1700000000-42-7")).toEqual([
    "drift-verdict-claude.json",
    "drift-report-claude.log",
    "captured-claude-1700000000-42-7/**",
  ]);
  // Unset: no capture pattern at all, not one that merely matches nothing today.
  expect(uploadPatterns("")).toEqual(["drift-verdict-claude.json", "drift-report-claude.log"]);
});

it.each([
  ["install", "1", "install-failure"],
  ["install", "4", "install-failure"],
  ["prepare", "1", "prepare-failure"],
  ["prepare", "5", "prepare-failure"],
  ["records", "0", "records-missing"],
  ["", "0", "clean"],
  ["", "4", "drift"],
  ["", "5", "inconclusive"],
  ["", "6", "drive-failure"],
  // The drive exited 0 but its records were missing or empty: never clean.
  ["records", "0", "records-missing"],
])("writes drift's verdict (failed phase %j, code %s) as %s", (phase, code, verdict) => {
  const result = runWatchStep("Write the verdict artifact", {
    "steps.drive.outputs.code": code,
    "steps.drive.outputs.failed_phase": phase,
    "matrix.harness": "claude",
    "matrix.latest": "2.1.330",
    "inputs.force_llm": "false",
  });
  expect(JSON.parse(result.stdout)).toMatchObject({ exitCode: code, verdict });
});

// The surface extraction step's real body, with node stubbed as the extractor:
// each call takes the next token ("<exit>" or "<exit>:nofile"; the last one
// repeats) and, as the extractor does for exits 0, 4 and 6, writes its own
// verdict to the --verdict-out path unless the token says :nofile.
function runSurfaceExtract({ exits, lane = "codex", version = "0.175.0", log = "log line" }) {
  const result = runWatchStep(
    "Extract and compare the hook surface",
    {},
    `export LANE='${lane}' VERSION='${version}'
    TOKENS=(${exits.join(" ")})
    node() {
      echo "node $*" >> calls.txt
      echo '${log}'
      local token="\${TOKENS[0]}"
      if [ "\${#TOKENS[@]}" -gt 1 ]; then TOKENS=("\${TOKENS[@]:1}"); fi
      local code="\${token%%:*}" out="" prev=""
      for arg in "$@"; do if [ "$prev" = "--verdict-out" ]; then out="$arg"; fi; prev="$arg"; done
      if [[ "$token" != *:nofile ]] && { [ "$code" = 0 ] || [ "$code" = 4 ] || [ "$code" = 6 ]; }; then
        printf '{"from":"extractor","exitCode":"%s"}\\n' "$code" > "$out"
      fi
      return "$code"
    }
    sleep() { echo "sleep $*" >> calls.txt; }
    openssl() { echo 0123456789abcdef; }
    trap 'cat calls.txt 2>/dev/null' EXIT`,
  );
  return result.stdout.split(/\r?\n/);
}

const verdictLine = (lines) => JSON.parse(lines.find((line) => line.startsWith('{"')));

it.each([
  [["0"], { from: "extractor", exitCode: "0" }],
  [["4"], { from: "extractor", exitCode: "4" }],
  [["6", "6"], { from: "extractor", exitCode: "6" }],
  // The extractor did not finish (a crash), or broke its contract: the step writes the failure.
  [["1", "1"], { harness: "codex", latest: "0.175.0", exitCode: "1", verdict: "extraction-failure" }],
  [["6:nofile", "6:nofile"], { harness: "codex", latest: "0.175.0", exitCode: "6", verdict: "extraction-failure" }],
])("keeps the extractor's verdict for exits %j, and writes a failure only when it has none", (exits, verdict) => {
  const lines = runSurfaceExtract({ exits });
  expect(verdictLine(lines)).toEqual(verdict);
  expect(lines).toContain(
    "node scripts/harness-surface.mjs codex --version 0.175.0 --out surface-codex.json --compare .capture/harness-surface/codex.json --diff-out surface-diff-codex.md --entries-out surface-entries-codex.json --verdict-out surface-verdict-codex.json",
  );
});

it("never lets an earlier attempt's verdict stand for a later attempt", () => {
  // Attempt 1 fails cleanly (6, with its verdict); attempt 2 crashes before writing one.
  expect(verdictLine(runSurfaceExtract({ exits: ["6", "1"] }))).toEqual({
    harness: "codex",
    latest: "0.175.0",
    exitCode: "1",
    verdict: "extraction-failure",
  });
  // Attempt 2 exits 4 but leaves no verdict: attempt 1's failure must not be
  // reported as its outcome; the step's own verdict records the 4 it saw.
  expect(verdictLine(runSurfaceExtract({ exits: ["6", "4:nofile"] }))).toEqual({
    harness: "codex",
    latest: "0.175.0",
    exitCode: "4",
    verdict: "extraction-failure",
  });
});

it("retries a failed extraction once, a minute later, and never a final verdict", () => {
  const retried = runSurfaceExtract({ exits: ["6", "4"] });
  expect(retried.filter((line) => line.startsWith("node "))).toHaveLength(2);
  expect(retried).toContain("sleep 60");
  expect(verdictLine(retried)).toEqual({ from: "extractor", exitCode: "4" });
  for (const final of ["0", "4", "2"]) {
    const lines = runSurfaceExtract({ exits: [final, "0"] });
    expect(
      lines.filter((line) => line.startsWith("node ")),
      final,
    ).toHaveLength(1);
    expect(lines, final).not.toContain("sleep 60");
  }
});

it("prints package-derived output and the verdict only with workflow commands stopped", () => {
  const lines = runSurfaceExtract({ exits: ["4"], log: "::warning::from a package" });
  const start = lines.indexOf("::stop-commands::0123456789abcdef");
  const resume = lines.indexOf("::0123456789abcdef::");
  const injected = lines.indexOf("::warning::from a package");
  const verdict = lines.findIndex((line) => line.startsWith('{"'));
  expect(start).toBeGreaterThan(-1);
  expect(injected).toBeGreaterThan(start);
  expect(verdict).toBeGreaterThan(start);
  expect(resume).toBeGreaterThan(Math.max(injected, verdict));
});

it("rejects a malformed lane or version before running anything", () => {
  for (const [lane, version] of [
    ["codex;calc", "0.175.0"],
    ["codex", "0.175.0$(calc)"],
    ["../x", "0.175.0"],
  ]) {
    const result = runWatchStep(
      "Extract and compare the hook surface",
      {},
      `export LANE='${lane}' VERSION='${version}'
      node() { echo "NODE_RAN"; }`,
      "harness-watch",
      1,
    );
    expect(result.stdout).not.toContain("NODE_RAN");
    expect(result.stdout).toContain("invalid matrix entry");
  }
});

it("does not suppress validation because a closed PR names the same version", () => {
  const result = runWatchStep(
    "Idempotency — skip if the open PR already names this version",
    {
      "matrix.harness": "claude",
      "matrix.latest": "2.1.250",
    },
    `gh() {
    if [[ "$*" == *"pr view"* ]]; then
      echo 'harness-watch: claude 2.1.250 playback validation'
    elif [[ "$*" != *"--state open"* ]]; then
      return 1
    fi
  }
  trap 'cat "$GITHUB_OUTPUT"' EXIT`,
  );
  expect(result.stdout).toContain("skip=false");
});

it("preserves the downloaded outcome through failure issue creation", () => {
  const workflow = readFileSync(new URL("../.github/workflows/harness-watch.yml", import.meta.url), "utf8");
  const report = workflow.slice(workflow.indexOf("  report-failure:"), workflow.indexOf("  drift:"));
  const download = report.indexOf("uses: actions/download-artifact@");
  const issue = report.indexOf("name: Deduped failure issue");
  expect(download).toBeGreaterThan(0);
  expect(issue).toBeGreaterThan(download);
  // Checkout's default clean removes untracked downloaded artifacts. Reproduce
  // that boundary before running the actual issue-writing shell body.
  const cleansOutcome = report.slice(download, issue).includes("uses: actions/checkout@");
  const result = runWatchStep(
    "Deduped failure issue",
    {
      "matrix.harness": "codex",
      "matrix.latest": "0.0.0-readiness-probe",
      "github.server_url": "https://github.com",
      "github.repository": "owner/project",
      "github.run_id": "123",
    },
    `printf '{"outcome":"install-failure"}' > watch-outcome-codex.json
    ${cleansOutcome ? "rm watch-outcome-codex.json" : ":"}
    jq() { node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).outcome)' "$3"; }
    gh() { if [[ "$1 $2" == "issue create" ]]; then printf '%s\\n' "$@"; fi; }`,
  );
  expect(result.stdout).toContain("Outcome: `install-failure`");
  expect(report).toContain("GH_REPO: ${{ github.repository }}");
});

it.each([401, 403, 500])("release duplicate checks stop on HTTP %s instead of treating it as absence", (status) => {
  runWatchStep(
    "Guard duplicates",
    { "github.repository": "owner/project" },
    `
    VERSION=0.2.0
    gh() { printf 'HTTP/2.0 ${status} Error\\n\\n{}\\n'; return 1; }
  `,
    "release-prepare",
    1,
  );
});

it("release cleanup cannot delete a branch rejected by the duplicate guard", () => {
  const source = readFileSync(new URL("../.github/workflows/release-prepare.yml", import.meta.url), "utf8");
  const cleanup = source.slice(source.indexOf("- name: Cleanup on failure"));
  expect(cleanup).toContain("steps.pr.outputs.branch_created == 'true'");
});

it("release duplicate checks accept confirmed missing refs", () => {
  runWatchStep(
    "Guard duplicates",
    { "github.repository": "owner/project" },
    `
    VERSION=0.2.0
    gh() { printf 'HTTP/2.0 404 Not Found\\n\\n{}\\n'; return 1; }
  `,
    "release-prepare",
  );
});

it.each(["@hooknostic/sdk", "@hooknostic/agent-plugin", "hooknostic (CLI)"])(
  "does not attempt to publish %s when its registry lookup fails authentication",
  (name) => {
    const result = runWatchStep(
      `Publish ${name}`,
      {},
      `
      RELEASE_TAG=v0.2.0
      npm() { printf '{"error":{"code":"E401"}}\\n'; return 1; }
      pnpm() { echo UNEXPECTED_PUBLICATION; }
    `,
      "release-publish",
      1,
    );
    expect(result.stdout).not.toContain("UNEXPECTED_PUBLICATION");
  },
);

it("a confirmed missing prerelease reaches the simulated next-tag publication", () => {
  const result = runWatchStep(
    "Publish @hooknostic/sdk",
    {},
    `
    RELEASE_TAG=v0.2.0-rc.1
    npm() { printf '{"error":{"code":"E404"}}\\n'; return 1; }
    pnpm() { printf 'SIMULATED: %s\\n' "$*"; }
  `,
    "release-publish",
  );
  expect(result.stdout).toContain("SIMULATED: publish --no-git-checks --access public --tag next");
});

it("an already published version never reaches publication", () => {
  const result = runWatchStep(
    "Publish @hooknostic/sdk",
    {},
    `
    RELEASE_TAG=v0.2.0
    npm() { printf '"0.2.0"\\n'; }
    pnpm() { echo UNEXPECTED_PUBLICATION; }
  `,
    "release-publish",
  );
  expect(result.stdout).toContain("already on the registry; skipping");
  expect(result.stdout).not.toContain("UNEXPECTED_PUBLICATION");
});

// download-artifact can extract files before failing its digest check. File
// presence alone must never authorize a record, report, or reconciliation.
it.each([
  ["Gate on pass", "skip=true", "skip=false"],
  ["Resolve verify outcome", "failed=false", "failed=true"],
  ["Gate on drift relevance", "run=false", "run=true"],
  ["Resolve verdict", "publish=false", "publish=true"],
  ["Reconcile failure issues after a passing run", "", ""],
])("%s ignores files left by a failed download and accepts successful downloads", (step, declined, accepted) => {
  for (const outcome of ["failure", "skipped", "", "success"]) {
    const result = runWatchStep(
      step,
      {
        "steps.artifact.outcome": outcome,
        "steps.outcome.outcome": outcome,
        "steps.verdict.outcome": outcome,
        "matrix.harness": "codex",
        "matrix.latest": "0.0.0-readiness-probe",
        "matrix.jump": "patch",
        "inputs.force_llm": "false",
        "inputs.dry_run": "false",
        "github.server_url": "https://github.com",
        "github.repository": "owner/project",
        "github.run_id": "123",
      },
      `printf '{"outcome":"pass"}' > watch-outcome-codex.json
      printf '{"verdict":"drift"}' > drift-verdict-codex.json
      jq() {
        echo ARTIFACT_READ >&2
        # The drift gate reads the playback step's own outcome: one that ran.
        if [[ "$1" == "-r" && "$2" == ".stepOutcome" ]]; then echo failure; elif [[ "$1" == "-r" ]]; then echo install-failure; fi
      }
      gh() { echo EXTERNAL_CALL >&2; }
      trap 'if [[ -f "$GITHUB_OUTPUT" ]]; then cat "$GITHUB_OUTPUT"; fi' EXIT`,
    );
    if (outcome !== "success") {
      expect(result.stderr).not.toContain("ARTIFACT_READ");
      expect(result.stderr).not.toContain("EXTERNAL_CALL");
      if (declined) expect(result.stdout).toContain(declined);
    } else {
      expect(result.stderr).toContain("ARTIFACT_READ");
      if (accepted) expect(result.stdout).toContain(accepted);
    }
  }
});

// verify uploads an outcome for every leg, install and prepare failures
// included, so the drift gate keys on the playback step's own outcome: drift
// runs after a playback that ran, passed or failed, and not after one that
// never started.
it.each([
  ["success", "run=true"],
  ["failure", "run=true"],
  ["skipped", "run=false"],
  ["", "run=false"],
])("Gate on drift relevance runs drift only after a playback step that ran (%j)", (stepOutcome, expected) => {
  const result = runWatchStep(
    "Gate on drift relevance",
    {
      "steps.artifact.outcome": "success",
      "matrix.harness": "codex",
      "inputs.force_llm": "false",
      "inputs.dry_run": "false",
    },
    `printf '{}' > watch-outcome-codex.json
    jq() { [[ "$*" == "-r .stepOutcome watch-outcome-codex.json" ]] && echo "${stepOutcome}"; }
    trap 'cat "$GITHUB_OUTPUT"' EXIT`,
  );
  expect(result.stdout.split("\n")).toContain(expected);
});

// A passing lane can open its record PR and then lose its drift artifact to a
// timeout, a cancellation or an upload failure. The coordinator holds the PR
// without a verdict, so publish-verdict names the hold, but only after this
// run's matching passing playback.
it.each([
  [0, true],
  [1, false],
])(
  "Resolve verdict marks a missing verdict only for this run's matching passing playback (jq -e exits %i)",
  (status, missing) => {
    const result = runWatchStep(
      "Resolve verdict",
      {
        "steps.verdict.outcome": "failure",
        "steps.outcome.outcome": "success",
        "matrix.harness": "codex",
        "matrix.latest": "0.0.0-readiness-probe",
      },
      `printf '{}' > watch-outcome-codex.json
    jq() { echo "JQ $*" >&2; return ${status}; }
    trap 'cat "$GITHUB_OUTPUT"' EXIT`,
    );
    expect(result.stderr).toContain(
      'JQ -e --arg h codex --arg v 0.0.0-readiness-probe .harness == $h and .latest == $v and .outcome == "pass" watch-outcome-codex.json',
    );
    const outputs = result.stdout.split("\n");
    expect(outputs).toContain("publish=false");
    expect(outputs.includes("missing=true")).toBe(missing);
  },
);

it.each([
  ["the open matching record PR", '{"url":"https://github.com/owner/project/pull/7"}', 0, true],
  ["a closed or differently titled PR", '{"url":"https://github.com/owner/project/pull/7"}', 1, false],
  ["no PR", "", 0, false],
])("reports a missing drift verdict in the run summary, and comments it on %s only", (_, view, matches, commented) => {
  const title = "harness-watch: codex 0.0.0-readiness-probe playback validation";
  const result = runWatchStep(
    "Report a missing drift verdict after a matching passing playback",
    {
      "github.server_url": "https://github.com",
      "github.repository": "owner/project",
      "github.run_id": "123",
      "matrix.harness": "codex",
      "matrix.latest": "0.0.0-readiness-probe",
    },
    `export GITHUB_STEP_SUMMARY=summary.md
    gh() {
      # The step silences gh pr view's stderr, so calls go to a log.
      echo "GH $*" >> gh.log
      if [[ "$1 $2" == "pr view" ]]; then [[ -n '${view}' ]] && echo '${view}' || return 1; fi
    }
    jq() {
      echo "JQ $*" >&2
      if [[ "$1" == "-e" ]]; then return ${matches}; fi
      if [[ "$*" == "-r .url" ]]; then echo https://github.com/owner/project/pull/7; fi
    }
    trap 'cat summary.md; cat gh.log >&2' EXIT`,
  );
  expect(result.stdout).toContain("### Harness drift verdict: codex 0.0.0-readiness-probe");
  expect(result.stdout).toContain("**missing drift verdict**");
  expect(result.stderr).toContain("GH pr view harness-watch/codex --json url,title,state");
  if (view !== "") {
    expect(result.stderr).toContain(`JQ -e --arg t ${title} .state == "OPEN" and .title == $t`);
  }
  const comment = result.stderr.split("\n").find((line) => line.startsWith("GH pr comment"));
  if (commented) {
    expect(comment).toContain("GH pr comment https://github.com/owner/project/pull/7 --body");
    expect(comment).toContain("**missing drift verdict**");
    expect(comment).toContain("https://github.com/owner/project/actions/runs/123");
  } else {
    expect(comment).toBeUndefined();
  }
});
