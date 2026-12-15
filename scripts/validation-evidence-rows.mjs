// The rows of one adapter's "Validation evidence" table in
// docs/harness-support.md (scripts/generate-harness-support.mjs).
//
// The scheduled-playback rolling record (ADR-0009) is printed last, after every
// other record. Its profile depends on the build it records: an adapter may
// move it into the profile that covers that build, so `inspect` for that build
// shows it (Codex's placeRollingRecord). If rows followed profile order, a
// recorder update that crossed into or out of such a profile would move the
// row. merge-harness-watch.mjs's assertValidationOnly accepts only a row
// replaced in place, so such a record PR would be held for no reason. Printing
// the record last keeps the row in place whichever profile holds it.
import { tableCell } from "./markdown-table.mjs";
import { ROLLING_WHAT } from "./record-playback-validation.mjs";

/** The rolling record exactly as scripts/record-playback-validation.mjs writes it. */
export function isRollingPlaybackRecord(record) {
  return (
    record.id === undefined &&
    record.method === "live-probe" &&
    record.artifact === ".capture/harness-playback" &&
    record.what === ROLLING_WHAT
  );
}

/** One table row per record, each record once, the rolling record last. */
export function validationEvidenceRows(profiles) {
  const seen = new Set();
  const records = [];
  // Profiles split at a capability threshold can share one source; a record
  // is printed once however many profiles carry it.
  for (const profile of profiles) {
    for (const record of profile.source.validatedOn) {
      if (seen.has(record)) continue;
      seen.add(record);
      records.push(record);
    }
  }
  const ordered = [
    ...records.filter((record) => !isRollingPlaybackRecord(record)),
    ...records.filter(isRollingPlaybackRecord),
  ];
  return ordered.map(
    (record) =>
      `| ${record.version} | ${record.date} | ${record.method} | ` +
      `${record.artifact ? `\`${tableCell(record.artifact)}\`` : "—"} | ${tableCell(record.what)} |`,
  );
}
