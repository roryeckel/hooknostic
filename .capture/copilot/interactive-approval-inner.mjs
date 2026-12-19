// The interactive approval probe's inner entry point, started only by
// job-launch.ps1 (through interactive-approval-probe.mjs) inside a named
// Windows Job Object. Before it loads or starts anything else, it checks that
// it really is in that job, kill-on-close with no breakaway, and refuses with
// exit 2 otherwise. Its arguments: --job <name>, then the probe's own.
import { assertInOwnJob, takeJobName } from "./job-launch.mjs";

let rest;
try {
  const taken = takeJobName(process.argv.slice(2));
  rest = taken.rest;
  await assertInOwnJob(taken.jobName);
} catch (error) {
  console.error(error?.message ?? String(error));
  process.exit(2);
}
const { runApproval } = await import(new URL("./interactive-approval-run.mjs", import.meta.url).href);
process.exit(await runApproval(rest));
