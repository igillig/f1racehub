// Brings sessions from F1's static archive into the recordings store.
//   node scripts/import-archive.js           every archived session inside the retention window
//   node scripts/import-archive.js <key>     one session, whatever its age
import "dotenv/config";
import { syncStaticArchive, importSessionByKey } from "../static-archive.js";
import { flushSignalREvents } from "../session-store.js";

const key = Number(process.argv[2]);
const retentionDays = Number(process.env.RECORDING_RETENTION_DAYS) || 395;

if (key) {
  await importSessionByKey(key);
} else {
  const result = await syncStaticArchive({
    retentionMs: retentionDays * 24 * 60 * 60_000,
    force: true,
  });
  console.log(result);
}
flushSignalREvents();
process.exit(0);
