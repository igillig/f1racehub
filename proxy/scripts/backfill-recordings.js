// Add a synthetic starting snapshot to recordings made before the snapshot was
// kept. The proxy does this on startup too; this is for running it by hand.
//
//   node scripts/backfill-recordings.js          (from proxy/, uses DB_PATH)
import "dotenv/config";
import { backfillRecordingSnapshots } from "../recordings.js";
import { listRecordings, flushSignalREvents } from "../session-store.js";

const repaired = await backfillRecordingSnapshots();
flushSignalREvents();
console.log(`Repaired ${repaired} recording(s).`);
console.table(
  listRecordings().map((r) => ({
    key: r.session_key,
    name: `${r.name ?? "?"} ${r.location ?? ""}`,
    start: r.date_start,
    snapshot: r.has_snapshot,
    finalised: r.finalised_ts ? new Date(r.finalised_ts).toISOString() : null,
    minutes: r.first_ts && r.last_ts ? Math.round((r.last_ts - r.first_ts) / 60000) : 0,
  })),
);
process.exit(0);
