// Play a whole recording through the live processor, as fast as possible, and
// print what the dashboard would show at a few points and at the end.
//
//   node scripts/verify-replay.js [session_key]   (from proxy/, uses DB_PATH)
import "dotenv/config";
import { createFeedProcessor, seedState } from "../signalr-processor.js";
import * as store from "../session-store.js";

const key = Number(process.argv[2]) || store.newestUsableRecording()?.session_key;
const rec = store.listRecordings().find((r) => r.session_key === key);
if (!rec) {
  console.error(`No recording ${key ?? ""}`);
  process.exit(1);
}

const state = {};
seedState(state);
let broadcasts = 0;
const processor = createFeedProcessor({
  state,
  broadcast: () => broadcasts++,
  clockOffsetMs: Date.now() - rec.first_ts,
  immediatePositions: true,
  verbose: false,
});

const snapshot = store.getRecordingSnapshot(key, rec.first_ts);
if (!snapshot) {
  console.error(`Recording ${key} has no snapshot`);
  process.exit(1);
}
processor.handleSnapshot(snapshot.data);

const fmt = (s) =>
  s == null ? "—" : `${Math.floor(s / 60)}:${(s % 60).toFixed(3).padStart(6, "0")}`;

function report(label) {
  const drivers = Object.values(state.drivers);
  const named = drivers.filter((d) => d.name_acronym && d.team_colour).length;
  const timing = Object.values(state.timing);
  const withGps = Object.keys(state.location ?? {}).length;
  const board = timing
    .filter((t) => t.best_lap)
    .sort((a, b) => a.best_lap - b.best_lap)
    .slice(0, 3)
    .map((t) => `${state.drivers[t.driver_number]?.name_acronym ?? t.driver_number} ${fmt(t.best_lap)}`)
    .join(", ");
  console.log(
    `${label.padEnd(16)} drivers ${named}/${drivers.length} named · timing ${timing.length} · ` +
      `gps ${withGps} · part ${state.session?.qualifying_part ?? "-"} · flag ${state.track_status?.flag} · ` +
      `rc ${state.race_control_messages.length} · radio ${state.team_radio.length} · top: ${board || "—"}`,
  );
}

report("snapshot");
const statusAt = (status) => store.firstStatusTs(key, status);
const marks = [
  ["first Started", statusAt("Started")],
  ["first Finished", statusAt("Finished")],
  ["Finalised", rec.finalised_ts],
].filter(([, ts]) => ts);

let cursor = snapshot.ts;
let rows = 0;
const end = rec.last_ts;
for (const [label, ts] of [...marks, ["end", end]].sort((a, b) => a[1] - b[1])) {
  for (let t = cursor; t < ts; t += 5 * 60_000) {
    const upTo = Math.min(t + 5 * 60_000, ts);
    for (const row of store.getRecordingWindow(key, t, upTo)) {
      if (row.topic === "__snapshot") processor.handleSnapshot(row.data);
      else processor.handle(row.topic, row.data, false);
      rows++;
    }
  }
  cursor = ts;
  report(label);
}

const radio = state.team_radio.at(-1);
console.log(`\n${rows} rows applied, ${broadcasts} broadcasts`);
console.log(`session: ${JSON.stringify(state.session)}`);
console.log(`clock: ${JSON.stringify(state.clock)}`);
console.log(`last radio: ${radio?.recording_url} @ ${radio?.date}`);
processor.stop();
process.exit(0);
