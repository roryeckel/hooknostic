// Structural lint over .github/workflows/harness-watch.yml. This file
// previously shipped four bugs that YAML parsing cannot catch (they parse
// fine, then fail or misreport at run time); these tests pin the corrected
// shapes so a refactor that reintroduces them fails here, not on a live
// scheduled run:
//
//   1. detect's step had an invalid self-referencing env mapping
//      (env: COUNT: ${{ steps.detect.outputs.count }} — an expression
//      referencing its own step id).
//   2. record consumed matrix.harness/matrix.latest without a strategy
//      matrix (the leg ran once, not per harness).
//   3. report-failure read watch-outcome-<harness>.json without ever
//      downloading the artifact that carries it.
//   4. verify must classify both skipped and absent playback steps as an
//      installation/toolchain failure; neither exercised the harness.
//
// The YAML is parsed with the `yaml` package if present; otherwise a
// line-based fallback is used. All assertions work on plain text/structure
// either way.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const WORKFLOW = new URL("../.github/workflows/harness-watch.yml", import.meta.url);
const source = readFileSync(fileURLToPath(WORKFLOW), "utf8");

/** Extract a top-level job's raw YAML text by scanning at column 2. */
function jobSource(name) {
  const lines = source.split(/\r?\n/);
  const start = lines.findIndex((l) => l === `  ${name}:`);
  if (start < 0) return "";
  const end = lines.findIndex((l, i) => i > start && /^ {2}\w[\w-]*:$/.test(l));
  return lines.slice(start, end < 0 ? lines.length : end).join("\n");
}

describe("harness-watch workflow structure", () => {
  it("rehearses free drift without running any writer job", () => {
    expect(source).toContain("      dry_run:");
    for (const name of [
      "record",
      "report-failure",
      "report-surface",
      "publish-verdict",
      "automerge",
      "automerge-rerun",
      "automerge-resume",
    ]) {
      const job = jobSource(name);
      expect(job.match(/^ {4}if:.*$/m)?.[0], name).toContain("inputs.dry_run != 'true'");
    }
    const gate = jobSource("drift").split("- name: Gate on drift relevance")[1].split("- uses:")[0];
    expect(gate).toContain('[ "${{ inputs.dry_run }}" = "true" ]');
    expect(jobSource("drift")).toContain(
      'if [ "${{ inputs.force_llm }}" = "true" ]; then TRANSPORT=llm; else TRANSPORT=playback; fi',
    );
  });

  // A patch build can change a native payload as much as any other: Copilot
  // added tool call ids in 1.0.106, a patch release, and the watch, which ran
  // drift only for a failed playback or a non-patch jump, never compared it.
  // Free playback drift now runs for every lane whose playback step ran,
  // passed or failed. A lane whose install or prepare failed never started
  // playback, so it is skipped, though its outcome artifact exists. Only
  // force_llm switches to the paid transport.
  it("runs free playback drift whenever playback ran, patch jumps included", () => {
    const gate = jobSource("drift").split("- name: Gate on drift relevance")[1].split("- uses:")[0];
    expect(gate).not.toContain("matrix.jump");
    // The playback step's own outcome, not the artifact's presence.
    expect(gate).toContain("jq -r .stepOutcome");
    expect(gate).toMatch(
      /elif \[ "\$STEP" = "success" \] \|\| \[ "\$STEP" = "failure" \]; then\n(?:\s*#.*\n)*\s*RUN=true\n/,
    );
    expect(gate).not.toContain('"$OUTCOME" != "none"');
    // verify records that outcome for every leg, install and prepare failures included.
    const capture = jobSource("verify").split("- name: Capture outcome")[1].split("\n      - name:")[0];
    expect(capture).toContain("if: always()");
    expect(capture).toContain('"stepOutcome":"%s"');
    expect(capture).toContain("${{ steps.playback.outcome }}");
    expect(jobSource("drift")).toContain(
      'if [ "${{ inputs.force_llm }}" = "true" ]; then TRANSPORT=llm; else TRANSPORT=playback; fi',
    );
  });

  // A passing lane can open its record PR and then lose its drift artifact to
  // a timeout, a cancellation or an upload failure. The coordinator holds the
  // PR without a verdict, so publish-verdict must say so where a maintainer
  // looks rather than hold it quietly; automerge may be off and leave no
  // summary of its own.
  it("reports a missing drift verdict after a matching passing playback, in the summary and on the open PR", () => {
    const publish = jobSource("publish-verdict");
    const resolve = publish.split("- name: Resolve verdict")[1].split("\n      - name:")[0];
    expect(resolve).toContain('.harness == $h and .latest == $v and .outcome == "pass"');
    expect(resolve).toContain('echo "missing=true" >> "$GITHUB_OUTPUT"');
    const report = publish.split("- name: Report a missing drift verdict")[1]?.split("\n      - name:")[0] ?? "";
    expect(report).toContain("if: steps.resolve.outputs.missing == 'true'");
    expect(report).toContain('>> "$GITHUB_STEP_SUMMARY"');
    expect(report).toContain('.state == "OPEN" and .title == $t');
    expect(report).toContain("gh pr comment");
    expect(report.match(/missing drift verdict/g)?.length).toBe(2);
  });

  it("detect has no self-referencing env on the detect step", () => {
    const detect = jobSource("detect");
    // The bug: an env block under the step setting COUNT from
    // steps.detect.outputs.count. Output wiring must go through
    // GITHUB_OUTPUT only.
    expect(detect).not.toMatch(/env:\s*\n\s*COUNT:\s*\$\{\{ steps\.detect\.outputs\.count \}\}/);
    expect(detect).toContain('echo "count=$COUNT"');
  });

  it("record re-runs the detect matrix with a leading artifact gate", () => {
    const record = jobSource("record");
    expect(record).toMatch(
      /strategy:\s*\n\s*fail-fast: false\s*\n\s*matrix:\s*\n\s*include: \$\{\{ fromJson\(needs\.detect\.outputs\.matrix\)\.include \}\}/,
    );
    // The gate must download the outcome artifact before anything that uses
    // matrix.harness, and skip legs without it.
    expect(record).toContain("watch-outcome-${{ matrix.harness }}");
    expect(record).toContain("steps.gate.outputs.skip");
  });

  it("record still runs its per-harness artifact gates after a verify matrix leg fails", () => {
    const record = jobSource("record");
    expect(record).toMatch(
      /if: \$\{\{ always\(\) && needs\.detect\.result == 'success' && needs\.detect\.outputs\.count != '0' && inputs\.dry_run != 'true' \}\}/,
    );
  });

  it("builds profile runtime dependencies before recording playback validation", () => {
    const record = jobSource("record");
    const build = record.indexOf("pnpm --filter @hooknostic/agent-plugin run bundle");
    expect(build).toBeGreaterThan(-1);
    expect(build).toBeLessThan(
      record.indexOf("node --experimental-strip-types scripts/record-playback-validation.mjs"),
    );
    const step = record.slice(record.lastIndexOf("- name:", build), build);
    expect(step).toContain("if: steps.gate.outputs.skip == 'false' && steps.pr.outputs.skip == 'false'");
  });

  it("never expands a matrix when detect was skipped or failed", () => {
    for (const job of ["record", "report-failure"]) {
      expect(jobSource(job)).toMatch(/needs\.detect\.result == 'success' && needs\.detect\.outputs\.count != '0'/);
    }
  });

  it("keeps credentials and issue permission for record writes", () => {
    const record = jobSource("record");
    expect(record).toMatch(/permissions:\s*\n\s*contents: read\s*\n\s*issues: write/);
    expect(record).toContain("persist-credentials: true");
    const labelStep = record.slice(
      record.indexOf("Ensure harness-watch label exists"),
      record.indexOf("Idempotency — skip if the open PR"),
    );
    expect(labelStep).toContain("GH_TOKEN: ${{ github.token }}");
  });

  it("report-failure downloads the outcome artifact before reading it", () => {
    const report = jobSource("report-failure");
    const dl = report.indexOf("actions/download-artifact");
    const read = report.indexOf("jq -r .outcome");
    expect(dl).toBeGreaterThan(-1);
    expect(read).toBeGreaterThan(dl);
    expect(report).toContain("Ensure harness-watch label exists");
  });

  it("verify classifies install-failure via steps.playback.outcome, not conclusion", () => {
    const verify = jobSource("verify");
    // Only an explicitly failed playback step is a playback failure.
    expect(verify).toContain("steps.playback.outcome");
    expect(verify).not.toContain("steps.playback.conclusion");
    expect(verify).toMatch(/outcome=install-failure/);
  });

  it("publishes declared inconclusive scenarios instead of hiding skipped drivers", () => {
    const verify = jobSource("verify");
    expect(verify).toContain("HOOKNOSTIC_PLAYBACK_INCONCLUSIVE_PATH");
    expect(verify).toContain("Publish inconclusive scenario outcomes");
    expect(verify).toContain("#### Inconclusive scenarios");
    expect(verify).toContain("GITHUB_STEP_SUMMARY");
    expect(verify.indexOf("Publish inconclusive scenario outcomes")).toBeGreaterThan(
      verify.indexOf("Model-free playback against the newer build"),
    );
  });

  it("every matrix-context job declares a strategy matrix", () => {
    const sources = {
      verify: "detect",
      record: "detect",
      "report-failure": "detect",
      drift: "detect",
      "publish-verdict": "detect",
      surface: "surface-detect",
      "report-surface": "surface-detect",
    };
    for (const [job, detector] of Object.entries(sources)) {
      const src = jobSource(job);
      const usesMatrix = /\$\{\{ matrix\./.test(src);
      if (usesMatrix) {
        expect(src, `${job} uses matrix context`).toMatch(/strategy:/);
        expect(src, `${job} matrix source`).toContain(`fromJson(needs.${detector}.outputs.matrix).include`);
      }
    }
  });

  it("drift is read-only and never propagates expected non-clean exits", () => {
    const drift = jobSource("drift");
    // Posts nothing — publish-verdict owns all writes — and it executes
    // third-party harness code, so read-only scopes only.
    expect(drift).toMatch(/permissions:\s*\n\s*contents: read\s*\n/);
    expect(drift).not.toContain("issues: write");
    expect(drift).not.toContain("pull-requests: write");
    // Exits 4/5/6 are reportable outcomes; the step must not fail the job.
    expect(drift).toContain("continue-on-error: true");
    expect(drift).toContain("drift-verdict-${{ matrix.harness }}");
    expect(drift).toContain("drift-report-${{ matrix.harness }}.log");
    const drive = drift.slice(
      drift.indexOf("Run the drift capture-compare"),
      drift.indexOf("Write the verdict artifact"),
    );
    expect(drive).not.toContain("HARNESS_LLM_API_KEY: ${{ secrets.HARNESS_LLM_API_KEY }}");
    expect(drive).toContain("docker run --rm --network bridge");
    expect(drive).toContain("--init --user node");
    expect(drive).toContain("export npm_config_prefix=/tmp/hooknostic-harness");
    expect(drive).toContain('export PATH="$npm_config_prefix/bin:$PATH"');
    expect(drive).toContain("dst=/workspace,readonly");
    expect(drive).toContain("--security-opt no-new-privileges");
    expect(drive).toContain('PLAYBACK_NODE="$(cat .github/node/playback/.node-version)"');
    expect(drive).toContain('"node:${PLAYBACK_NODE}-bookworm"');
    expect(drive).toContain(
      'opencode|opencode-v1|opencode-v2) node "$(npm root --global)/${{ matrix.pkg }}/${{ matrix.bootstrap }}"',
    );
    expect(drive.indexOf("npm install --global --ignore-scripts")).toBeLessThan(
      drive.indexOf("${{ matrix.pkg }}/${{ matrix.bootstrap }}"),
    );
    expect(drive.indexOf("${{ matrix.pkg }}/${{ matrix.bootstrap }}")).toBeLessThan(
      drive.indexOf('HOOKNOSTIC_PLAYBACK_VERSION="$2"'),
    );
    expect(drive).toContain('HOOKNOSTIC_PLAYBACK_VERSION="$2"');
    expect(drive.indexOf('HOOKNOSTIC_PLAYBACK_VERSION="$2"')).toBeLessThan(
      drive.indexOf("exec node --experimental-strip-types"),
    );
    expect(drive.indexOf("${{ matrix.pkg }}/${{ matrix.bootstrap }}")).toBeLessThan(
      drive.indexOf("exec node --experimental-strip-types"),
    );
    const sidecar = drift.slice(
      drift.indexOf("Install LiteLLM sidecar"),
      drift.indexOf("Run the drift capture-compare"),
    );
    expect(sidecar).toContain("Keep the upstream secret out of dependency installation too.");
    expect(sidecar.indexOf("pipx install")).toBeLessThan(
      sidecar.indexOf("HARNESS_LLM_API_KEY: ${{ secrets.HARNESS_LLM_API_KEY }}"),
    );
    expect(sidecar).toContain('OPENAI_API_KEY="$HARNESS_LLM_API_KEY"');
    expect(sidecar).not.toContain('--api_key "$HARNESS_LLM_API_KEY"');
    expect(sidecar).toContain("SIDECAR_PID=$!");
    expect(sidecar).toContain('if [ "$SIDECAR_READY" != true ]; then');
    // The paid llm transport runs only on force_llm.
    expect(drift).toMatch(/inputs\.force_llm == 'true'/);
  });

  it("plans surface checks on their own, against the committed snapshots", () => {
    const plan = jobSource("surface-detect");
    expect(plan).toMatch(/^ {4}if: github\.repository == 'roryeckel\/hooknostic'\r?$/m);
    expect(plan).not.toMatch(/^ {4}needs:/m);
    expect(plan).toContain('node scripts/harness-surface.mjs "${ARGS[@]}"');
    expect(plan).toContain("ARGS=(--matrix)");
    // Dispatch inputs arrive as environment variables, not spliced into the script.
    expect(plan).toContain("HARNESS: ${{ inputs.harness }}");
    expect(plan).toContain("PINNED: ${{ inputs.version }}");
    const run = plan.slice(plan.indexOf("run: |"));
    expect(run).not.toContain("${{");
    expect(jobSource("surface")).toMatch(/^ {4}needs: surface-detect\r?$/m);
    expect(jobSource("surface")).toMatch(/^ {4}if: needs\.surface-detect\.outputs\.count != '0'\r?$/m);
  });

  it("surface is a read-only, secret-free lead that no playback job waits on", () => {
    const surface = jobSource("surface");
    const permissions = surface.match(/^ {4}permissions:\r?\n((?: {6}.*\r?\n)+)/m)?.[1];
    expect(permissions?.split(/\r?\n/).filter((line) => /^ {6}[a-z-]+:/.test(line))).toEqual(["      contents: read"]);
    // It fetches third-party packages: no secret, no job token, no persisted credential.
    expect(surface).not.toContain("secrets.");
    expect(surface).not.toContain("github.token");
    expect(surface).not.toContain("GH_TOKEN");
    expect(surface).toContain("persist-credentials: false");
    const extract = surface.slice(
      surface.indexOf("name: Extract and compare the hook surface"),
      surface.indexOf("name: Publish the surface verdict"),
    );
    // Lane and version reach the script through the environment, checked first.
    expect(extract).toContain("LANE: ${{ matrix.harness }}");
    expect(extract).toContain("VERSION: ${{ matrix.latest }}");
    expect(extract.slice(extract.indexOf("run: |"))).not.toContain("${{");
    expect(extract).toContain('--compare ".capture/harness-surface/$LANE.json"');
    expect(extract).toContain('--entries-out "surface-entries-$LANE.json"');
    // Package-derived output never reaches workflow-command processing unguarded.
    expect(extract).toContain('>> "surface-log-$LANE.txt" 2>&1');
    expect(extract).toContain('echo "::stop-commands::$STOP"');
    // The verdict carries package-derived text: it is never copied into Markdown.
    const publish = surface.slice(surface.indexOf("name: Publish the surface verdict"));
    expect(publish.slice(0, publish.indexOf("- name:", 10))).not.toMatch(/cat "\$VERDICT_FILE"/);
    expect(surface).toContain("surface-entries-${{ matrix.harness }}.json");
    expect(surface).toContain("surface-log-${{ matrix.harness }}.txt");
    // A changed surface or a failed extraction must not hold a record PR or a merge.
    for (const job of ["detect", "verify", "record", "report-failure", "drift", "publish-verdict", "automerge"]) {
      expect(jobSource(job).match(/^ {4}needs: .*$/m)?.[0] ?? "", job).not.toMatch(/surface/);
    }
  });

  it("report-surface hands the job token to the reporting step alone", () => {
    const report = jobSource("report-surface");
    expect(report).toMatch(/^ {4}needs: \[surface-detect, surface\]\r?$/m);
    // A failed or timed-out surface leg is still reported; a cancelled run is not.
    expect(report).toMatch(
      /if: \$\{\{ !cancelled\(\) && needs\.surface-detect\.result == 'success' && needs\.surface-detect\.outputs\.count != '0' && inputs\.dry_run != 'true' \}\}/,
    );
    const permissions = report.match(/^ {4}permissions:\r?\n((?: {6}.*\r?\n)+)/m)?.[1];
    expect(permissions?.split(/\r?\n/).filter((line) => /^ {6}[a-z-]+:/.test(line))).toEqual([
      "      contents: read",
      "      issues: write",
    ]);
    expect(report).not.toMatch(/^ {4}env:/m);
    expect(report.match(/GH_TOKEN: \$\{\{ github\.token \}\}/g)).toHaveLength(1);
    const reporting = report.slice(report.indexOf("name: Report the surface verdict"));
    expect(reporting).toContain("GH_TOKEN: ${{ github.token }}");
    expect(reporting).toContain("run: node scripts/report-harness-surface.mjs surface-evidence");
    expect(report).not.toContain("secrets.");
    // This run's own reporter, and the artifacts beside it rather than over it.
    expect(report).toContain("ref: ${{ github.sha }}");
    expect(report).toContain("persist-credentials: false");
    expect(report.indexOf("actions/checkout")).toBeLessThan(report.indexOf("actions/download-artifact"));
    expect(report).toContain("DOWNLOAD_OUTCOME: ${{ steps.artifacts.outcome }}");
  });

  it("report-surface reads each lane's artifact from that lane's own directory", () => {
    const report = jobSource("report-surface");
    // One leg per lane, from the same plan the surface legs ran.
    expect(report).toContain("include: ${{ fromJson(needs.surface-detect.outputs.matrix).include }}");
    expect(report).toContain("fail-fast: false");
    const download = report.slice(report.indexOf("uses: actions/download-artifact@v8"));
    const input = (key) => download.match(new RegExp(`^ {10}${key}: (.+?)\\r?$`, "m"))?.[1];
    // The exact artifact name, no glob: zero or one match, and v8 extracts a
    // single match directly into `path`, so the layout never depends on how
    // many lanes the run checked.
    expect(input("pattern")).toBe("surface-${{ matrix.harness }}");
    expect(input("pattern").replace("${{ matrix.harness }}", "")).not.toMatch(/[*?[{!]/);
    expect(input("path")).toBe("surface-evidence/surface-${{ matrix.harness }}");
    expect(input("merge-multiple")).toBeUndefined();
    const reporting = report.slice(report.indexOf("name: Report the surface verdict"));
    expect(reporting).toContain("LANE: ${{ matrix.harness }}");
    expect(reporting).toContain("VERSION: ${{ matrix.latest }}");
    expect(report).not.toContain("SURFACE_MATRIX");
  });

  it("verify runs the newer build's playback without network, after preparing what it fetches", () => {
    const verify = jobSource("verify");
    const steps = verify.split(/\r?\n {6}- /).slice(1);
    const step = (name) => steps.find((candidate) => candidate.split(/\r?\n/)[0] === `name: ${name}`);
    const field = (body, key) => body?.match(new RegExp(`^ {8}${key}: (.+?)\\r?$`, "m"))?.[1];
    const prepare = step("Prepare offline playback prerequisites");
    const playback = step("Model-free playback against the newer build");
    expect(field(prepare, "run")).toBe(
      "node --experimental-strip-types scripts/prepare-offline-playback.mjs '${{ matrix.harness }}' --version '${{ matrix.latest }}' --check-online",
    );
    expect(field(playback, "id")).toBe("playback");
    expect(field(playback, "run")).toBe(
      "scripts/without-network.sh pnpm exec vitest run packages/cli/test/harness-playback.test.ts packages/cli/test/opencode-v2-playback.test.ts",
    );
    expect(field(playback, " {2}HKN_NO_NETWORK_REQUIRE_ENV")).toBe(
      "HOOKNOSTIC_PLAYBACK,HOOKNOSTIC_PLAYBACK_VERSION,HKN_RIPGREP_DIR",
    );
    expect(field(playback, " {2}HKN_RIPGREP_DIR")).toBe(field(prepare, " {2}HKN_RIPGREP_DIR"));
    const order = [
      "Install newer harness build",
      "Bundle compiler and dependencies",
      "Cache the OpenCode v2 tools drive's pinned ripgrep",
      "Prepare offline playback prerequisites",
      "Model-free playback against the newer build",
    ].map((name) => steps.indexOf(step(name)));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it("drift's playback drive runs with --network none, with everything phase 1 fetched", () => {
    const drift = jobSource("drift");
    const drive = drift.slice(
      drift.indexOf("Run the drift capture-compare"),
      drift.indexOf("Write the verdict artifact"),
    );
    const playback = drive.slice(drive.indexOf("# The playback transport is offline by intent"));
    const phase1 = playback.slice(0, playback.indexOf("# Phase 2"));
    const phase2 = playback.slice(playback.indexOf("# Phase 2"));
    expect(phase1).toContain('docker run --network bridge "${COMMON[@]}" "${DRIFT_ENVS[@]}"');
    expect(phase1).toContain('scripts/prepare-offline-playback.mjs "$3" --version "$2" --check-online');
    // The marker that tells a failed prepare from a failed install (run in
    // the container, so the executed step tests stub it): after the install,
    // before the prepare.
    const marker = phase1.indexOf(": > /drift/installed");
    expect(marker).toBeGreaterThan(phase1.indexOf('"$INSTALL"'));
    expect(marker).toBeLessThan(phase1.indexOf("scripts/prepare-offline-playback.mjs"));
    // A lookup fails at once, as in scripts/without-network.sh: musl (codex)
    // otherwise waits 5 s a lookup.
    expect(phase2).toContain("docker run --network none --dns-option timeout:0 --dns-option attempts:1 \\");
    expect(phase2).toContain('"${COMMON[@]}" "${DRIFT_ENVS[@]}"');
    // The drive needs phase 1's prefix and ripgrep, or it would fetch them offline.
    expect(playback).toContain(
      "DRIFT_ENVS=(-e npm_config_prefix=/drift/prefix -e npm_config_cache=/drift/npm-cache -e HKN_RIPGREP_DIR=/drift/ripgrep)",
    );
    expect(phase2).toContain('export PATH="$npm_config_prefix/bin:$PATH"');
    // Docker writes a --dns-option unchecked, so the check proves it took effect.
    expect(phase2).toMatch(
      /node scripts\/assert-no-network\.mjs --offline --require-env HOOKNOSTIC_PLAYBACK_VERSION,HKN_RIPGREP_DIR --dns-timeout 0\r?\n/,
    );
    expect(phase2.indexOf("assert-no-network.mjs --offline")).toBeLessThan(phase2.indexOf("drive-capture-session.mjs"));
    expect(phase2).toContain("-e HKN_NO_NETWORK_UID=1000 -e HOOKNOSTIC_PLAYBACK_NETWORK=none");
    expect(phase2).not.toContain("--network bridge");
  });

  it("publish-verdict is the single final writer gated on detect", () => {
    const publish = jobSource("publish-verdict");
    expect(publish).toMatch(/needs: \[detect, record, report-failure, drift\]/);
    expect(publish).toMatch(
      /if: \$\{\{ always\(\) && needs\.detect\.result == 'success' && needs\.detect\.outputs\.count != '0' && inputs\.dry_run != 'true' \}\}/,
    );
    expect(publish).toMatch(/permissions:\s*\n\s*contents: read\s*\n\s*issues: write\s*\n\s*pull-requests: write/);
    // Every verdict gets a durable destination even with no PR/issue.
    const summary = publish.indexOf("GITHUB_STEP_SUMMARY");
    const comment = publish.indexOf("Comment the verdict on the destination");
    expect(summary).toBeGreaterThan(-1);
    expect(comment).toBeGreaterThan(summary);
  });

  it("publish-verdict keeps gh's repository context for reconciliation without a drift verdict", () => {
    const publish = jobSource("publish-verdict");
    expect(publish).toMatch(/permissions:\s*\n\s*contents: read\s*\n\s*issues: write/);
    // Patch-pass runs gate drift off, which also skips checkout. GH_REPO keeps
    // the reconciliation gh calls targeted at this repository in that path.
    expect(publish).toContain("GH_REPO: ${{ github.repository }}");
    expect(publish).toContain("watch-outcome-${{ matrix.harness }}");
    const reconcile = publish.slice(publish.indexOf("Reconcile failure issues after a passing run"));
    expect(reconcile).toContain("if: always()");
    expect(reconcile).not.toContain("steps.resolve.outputs.publish");
    expect(reconcile).toContain("jq -e '.outcome == \"pass\"'");
    expect(reconcile).toContain("EXPECTED_PR_TITLE");
  });

  it("routes verdicts only to a PR for the matrix version", () => {
    const publish = jobSource("publish-verdict");
    const destination = publish.slice(
      publish.indexOf("Locate the conversation destination"),
      publish.indexOf("File a deduped report issue"),
    );
    expect(destination).toContain("EXPECTED_PR_TITLE");
    expect(destination).toContain('[ "$PR_TITLE" = "$EXPECTED_PR_TITLE" ]');
  });

  it("routes drift for an out-of-range build to its open range-extension issue", () => {
    // record files the range-extension issue in the same run (publish-verdict
    // needs record), so a drift verdict without a PR or failure issue must
    // land there instead of opening a second thread for the same version.
    const rangeTitle =
      'TITLE="harness-watch: ${{ matrix.harness }} ${{ matrix.latest }} is outside every profile range"';
    expect(jobSource("record")).toContain(rangeTitle);
    const publish = jobSource("publish-verdict");
    const destination = publish.slice(
      publish.indexOf("Locate the conversation destination"),
      publish.indexOf("File a deduped report issue"),
    );
    expect(destination).toContain(rangeTitle.replace('TITLE="', 'RANGE_TITLE="'));
    // Exact-title match: gh's --search is fuzzy and also matches bodies.
    expect(destination).toContain(`jq -r --arg t "$RANGE_TITLE" 'map(select(.title == $t)) | .[0].number // ""'`);
    const failure = destination.indexOf("failed model-free playback");
    const range = destination.indexOf("RANGE_TITLE=");
    expect(failure).toBeGreaterThan(-1);
    expect(range).toBeGreaterThan(failure);
  });

  it("drift report issue names the verdict's real transport", () => {
    const publish = jobSource("publish-verdict");
    const report = publish.slice(
      publish.indexOf("File a deduped report issue"),
      publish.indexOf("Comment the verdict on the destination"),
    );
    expect(report).not.toContain("'see artifact'");
    expect(report).toContain('TRANSPORT="$(jq -r .transport drift-verdict-${{ matrix.harness }}.json)"');
    expect(report).toContain("(transport: \\`$TRANSPORT\\`");
  });

  it("escapes every backtick inside unquoted heredocs", () => {
    // An unquoted heredoc runs command substitution, so a bare `path` in an
    // issue body executes the path and posts an empty string in its place.
    const lines = source.split(/\r?\n/);
    const bodies = [];
    for (let i = 0; i < lines.length; i++) {
      const open = /<<-?\s*([A-Za-z_]+)\b/.exec(lines[i]);
      if (!open) continue;
      const end = lines.findIndex((l, j) => j > i && l.trim() === open[1]);
      bodies.push({ at: i + 1, text: lines.slice(i + 1, end) });
      i = end;
    }
    expect(bodies.length).toBeGreaterThan(0);
    for (const { at, text } of bodies) {
      for (const line of text)
        expect(line.replace(/\$\([^)]*\)/g, ""), `heredoc at line ${at}`).not.toMatch(/(^|[^\\])`/);
    }
  });

  it("merges in one trusted coordinator after verification and drift publishing", () => {
    expect(jobSource("record")).not.toContain("gh pr merge");
    const merge = jobSource("automerge");
    expect(merge).toContain("needs: [detect, verify, record, drift, publish-verdict]");
    expect(merge).toContain("needs.publish-verdict.result == 'success'");
    expect(merge).toContain("vars.HARNESS_WATCH_AUTOMERGE == 'true'");
    expect(merge).not.toContain("strategy:");
    expect(merge).toContain("ref: ${{ github.sha }}");
    expect(merge).toContain("persist-credentials: false");
    expect(merge).toContain("GH_TOKEN: ${{ secrets.HARNESS_WATCH_PAT }}");
    expect(merge).toContain("pattern: watch-outcome-*");
    expect(merge).toContain("pattern: drift-verdict-*");
    // Every jump now needs clean drift evidence, so no force flag reaches it.
    expect(merge).not.toContain("WATCH_FORCE_DRIFT");
    expect(merge).toContain("node scripts/merge-harness-watch.mjs watch-evidence");
  });

  it("preserves the recorder's independent date for later coordinator retries", () => {
    const record = jobSource("record");
    expect(record).toContain('DATE="$(date -u +%F)"');
    expect(record).toContain('echo "date=$DATE" >> "$GITHUB_OUTPUT"');
    expect(record).toContain('--date "$DATE"');
    const evidence = record.slice(record.indexOf("Save trusted recorder evidence"));
    expect(evidence).toContain("steps.record.outputs.outcome == 'wrote'");
    expect(evidence).toContain('--arg date "${{ steps.record.outputs.date }}"');
    expect(evidence).toContain("name: watch-record-${{ matrix.harness }}-${{ matrix.latest }}");
    expect(evidence).toContain("retention-days: 90");
    const merge = jobSource("automerge");
    expect(merge).toContain("WATCH_JOB_TOKEN: ${{ github.token }}");
  });

  const permissionsOf = (job) =>
    jobSource(job)
      .match(/^ {4}permissions:\r?\n((?: {6}.*\r?\n)+)/m)?.[1]
      ?.split(/\r?\n/)
      .filter((line) => /^ {6}[a-z-]+:/.test(line));

  // The coordinators read jobs and why GitHub cancelled them; only the job
  // that re-runs one may write to Actions (which also lets a token cancel,
  // dispatch and delete runs), and it installs nothing.
  it("confines Actions write to the job that re-runs a required job no runner took", () => {
    for (const job of ["automerge", "automerge-resume"]) {
      expect(permissionsOf(job), job).toEqual(["      contents: read", "      actions: read", "      checks: read"]);
    }
    expect(permissionsOf("automerge-rerun")).toEqual(["      contents: read", "      actions: write"]);
    expect(source.match(/^ +actions: write\r?$/gm)).toHaveLength(1);
    const rerun = jobSource("automerge-rerun");
    expect(rerun).toMatch(/^ {4}needs: \[automerge\]\r?$/m);
    // !cancelled(): automerge itself runs after failed lanes (always()), and
    // a plain success() would skip the re-run for them.
    expect(rerun).toContain("if: ${{ !cancelled() && needs.automerge.result == 'success'");
    expect(rerun).toContain("needs.automerge.outputs.rerun != ''");
    expect(rerun).toContain("failed: ${{ steps.rerun.outputs.failed }}");
    expect(rerun).toMatch(/^ {8}id: rerun\r?$/m);
    expect(rerun).not.toMatch(/pnpm|npm |secrets\.|cache:/);
    expect(rerun).toContain("persist-credentials: false");
    expect(rerun.match(/GH_TOKEN: \$\{\{ github\.token \}\}/g)).toHaveLength(1);
    expect(rerun).toContain("WATCH_RERUN: ${{ needs.automerge.outputs.rerun }}");
    expect(rerun).toContain("run: node scripts/rerun-harness-watch-jobs.mjs");
    expect(jobSource("automerge")).toContain("rerun: ${{ steps.merge.outputs.rerun }}");
    expect(jobSource("automerge")).toMatch(/^ {8}id: merge\r?$/m);
    const resume = jobSource("automerge-resume");
    expect(resume).toMatch(/^ {4}needs: \[detect, automerge, automerge-rerun\]\r?$/m);
    expect(resume).toContain("if: ${{ !cancelled() && needs.automerge-rerun.result == 'success'");
    expect(resume).toContain("WATCH_RESUME: ${{ needs.automerge.outputs.rerun }}");
    expect(resume).toContain("WATCH_RERUN_FAILED: ${{ needs.automerge-rerun.outputs.failed }}");
    expect(resume).toContain("node scripts/merge-harness-watch.mjs watch-evidence");
  });

  // pnpm install and third-party actions run in these jobs; neither the PAT
  // nor the job token may reach them through the job's environment.
  it("hands the coordinators' credentials to their merge step alone", () => {
    const required = {
      automerge: ["GH_TOKEN: ${{ secrets.HARNESS_WATCH_PAT }}", "WATCH_JOB_TOKEN: ${{ github.token }}"],
      "automerge-resume": ["GH_TOKEN: ${{ secrets.HARNESS_WATCH_PAT }}", "WATCH_JOB_TOKEN: ${{ github.token }}"],
      "automerge-rerun": ["GH_TOKEN: ${{ github.token }}"],
    };
    for (const [job, entries] of Object.entries(required)) {
      const text = jobSource(job);
      expect(text, job).not.toMatch(/^ {4}env:/m);
      const step = text.slice(text.lastIndexOf("      - name:"));
      for (const entry of entries) expect(step, `${job} ${entry}`).toContain(entry);
      for (const token of ["secrets.HARNESS_WATCH_PAT", "github.token"]) {
        expect(text.split(token).length, `${job} ${token}`).toBe(step.split(token).length);
      }
    }
  });
});
