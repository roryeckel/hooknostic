// Interactive approval capture for GitHub Copilot CLI.
//
// usage: node [--experimental-strip-types] .capture/copilot/interactive-approval-probe.mjs allow|deny|no|esc [--loopback] [--pass NAME[,NAME...]] [--no-plan PLAN]
//
// --no-plan (the no mode only) names the keys No is answered with
// (approval-dialog.mjs NO_PLANS; down-enter by default), each in folders of
// its own.
//
// A preToolUse hook returns permissionDecision "ask". The probe drives the
// real TUI under node-pty, answers the native "Hook permission request"
// dialog, and asserts the structured session log: an approved ask runs the
// command, a denied ask does not. `allow` selects Yes; `no` selects No;
// `esc` presses Esc on the dialog; `deny` (the 1.0.101 run) selects No and
// then presses Esc. Each run also records how many model requests followed
// the answer, which shows whether the agent kept going.
//
// Every key goes only once the screen shows the dialog ready for it (the
// cursor ❯ on the choice it answers; approval-dialog.mjs). After No and Enter
// the probe waits for the dialog to close or a reason/feedback input to
// appear, and confirms a close only by the session log's denial of that very
// request; a visible reason input takes precedence. It records the answer in
// evidence.json and after-no.txt the moment it is known, and types no reason.
// On Windows the whole run is created inside a named Job Object, atomically
// (job-launch.mjs), through an entry point that verifies the job before it
// does anything, so Copilot's tree is in it from birth; when the run exits the job is ended and must report no active process within a
// bound. Inside the run, teardown runs on every path, after the evidence
// writes even if one fails: /exit only when the dialog is known resolved,
// then the terminal, bounded. A teardown that times out exits 3, labelled.
// A No that shows a reason input, recorded and left unanswered, exits 4, but
// only with every evidence write done and a clean teardown; a failed write is 1.
// A second Enter for the prompt goes only on positive evidence that it is
// still unsubmitted. The probe's folder is cleared with retries, and a
// folder still held fails with the likely cause.
//
// Without --loopback the session uses the model provider the variables named
// with --pass configure; the 1.0.101 capture, before this isolation, used the
// one the shell configured. Either way the session runs under a scratch account
// (isolation.mjs) and gets nothing else from the shell. With --loopback the model
// is the loopback playback server, which scripts the shell call, every
// inherited COPILOT_* variable is dropped and nothing is spent; it needs
// --experimental-strip-types. COPILOT_BINARY selects the build.
// The terminal is owned by a host process of its own (scripts/pty-host.mjs,
// started by startPtyHost in scripts/pty-process.mjs),
// started with the session's checked environment in its folder, so nothing it
// starts, node-pty's Windows teardown helper included, inherits this runner's.
//
// This file is the command line. On Windows it runs the probe inside a Job
// Object from its creation, through the dedicated entry
// interactive-approval-inner.mjs, which checks the job before anything else;
// off Windows it runs the probe directly (interactive-approval-run.mjs).
import { fileURLToPath } from "node:url";

import { runEntryInJob } from "./job-launch.mjs";

const args = process.argv.slice(2);
if (process.platform === "win32") {
  const entry = fileURLToPath(new URL("./interactive-approval-inner.mjs", import.meta.url));
  process.exit(await runEntryInJob({ entry, args }));
}
const { runApproval } = await import(new URL("./interactive-approval-run.mjs", import.meta.url).href);
process.exit(await runApproval(args));