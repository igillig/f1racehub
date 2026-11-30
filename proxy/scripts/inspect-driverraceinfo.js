// What DriverRaceInfo.OvertakeState / Catching do over a recorded race.
// Replays the recorded deltas (merged per driver, as the feed means them) and
// summarises: value distribution, transitions, and how they line up with the
// gap to the car ahead and with race control's OVERTAKE messages.
//
//   node scripts/inspect-driverraceinfo.js [session_key]   (from proxy/)
import "dotenv/config";
import * as store from "../session-store.js";

const key = Number(process.argv[2]) || 11428;
const rows = store.getRecordedTopic(key, "DriverRaceInfo");
const rc = store
  .getRecordedTopic(key, "RaceControlMessages")
  .flatMap((r) => Object.values(r.data?.Messages ?? {}).map((m) => ({ ts: r.ts, m })))
  .filter(({ m }) => /OVERTAKE|DRS/i.test(m?.Message ?? ""));
const timing = store.getRecordedTopic(key, "TimingData");

if (rows.length === 0) {
  console.log(`No DriverRaceInfo recorded for ${key}`);
  process.exit(0);
}
const t0 = rows[0].ts;
const at = (ts) => `+${Math.round((ts - t0) / 1000)}s`;

// Interval to the car ahead, merged from TimingData deltas, by time.
const interval = {};
let ti = 0;
function intervalAt(ts, num) {
  while (ti < timing.length && timing[ti].ts <= ts) {
    for (const [n, line] of Object.entries(timing[ti].data?.Lines ?? {})) {
      const v = line?.IntervalToPositionAhead?.Value;
      if (v !== undefined) interval[n] = v;
    }
    ti++;
  }
  return interval[num];
}

const state = {};
const dist = { OvertakeState: {}, Catching: {} };
const transitions = [];
let deltas = 0;
for (const { ts, data } of rows) {
  for (const [num, d] of Object.entries(data ?? {})) {
    if (num.startsWith("_") || !d || typeof d !== "object") continue;
    deltas++;
    const prev = state[num] ?? {};
    const next = { ...prev, ...d };
    for (const field of ["OvertakeState", "Catching"]) {
      if (d[field] === undefined) continue;
      dist[field][d[field]] = (dist[field][d[field]] ?? 0) + 1;
      if (prev[field] !== undefined && prev[field] !== d[field]) {
        transitions.push({
          ts,
          num,
          field,
          from: prev[field],
          to: d[field],
          pos: next.Position,
          interval: intervalAt(ts, num),
        });
      }
    }
    state[num] = next;
  }
}

console.log(`Session ${key}: ${rows.length} messages, ${deltas} driver deltas, ${Math.round((rows.at(-1).ts - t0) / 60000)} min`);
console.log("Fields seen:", [...new Set(rows.flatMap((r) => Object.values(r.data ?? {}).flatMap((d) => (d && typeof d === "object" ? Object.keys(d) : []))))].join(", "));
console.log("OvertakeState values (count of deltas):", JSON.stringify(dist.OvertakeState));
console.log("Catching values:", JSON.stringify(dist.Catching));

for (const field of ["OvertakeState", "Catching"]) {
  const list = transitions.filter((t) => t.field === field);
  const kinds = {};
  for (const t of list) kinds[`${t.from}→${t.to}`] = (kinds[`${t.from}→${t.to}`] ?? 0) + 1;
  console.log(`\n${field}: ${list.length} transitions ${JSON.stringify(kinds)}`);
  // Interval to the car ahead at the moment of each kind of transition.
  for (const kind of Object.keys(kinds)) {
    const vals = list
      .filter((t) => `${t.from}→${t.to}` === kind)
      .map((t) => parseFloat(String(t.interval ?? "").replace("+", "")))
      .filter(Number.isFinite)
      .sort((a, b) => a - b);
    if (vals.length) {
      const q = (p) => vals[Math.min(vals.length - 1, Math.floor(p * vals.length))].toFixed(3);
      console.log(`  ${kind}: interval ahead p10 ${q(0.1)} · median ${q(0.5)} · p90 ${q(0.9)} (n=${vals.length})`);
    }
  }
  console.log("  first 15:");
  for (const t of list.slice(0, 15)) {
    console.log(`   ${at(t.ts).padStart(7)} #${t.num} P${t.pos} ${t.from}→${t.to} interval=${t.interval ?? "?"}`);
  }
}

console.log(`\nRace control OVERTAKE/DRS messages (${rc.length}):`);
for (const { ts, m } of rc) console.log(`   ${at(ts).padStart(7)} ${m.Message}`);

// How many cars are in each OvertakeState around each race-control message.
console.log("\nSnapshot of OvertakeState per car every 5 min (count per value):");
const byNum = {};
let ri = 0;
for (let t = t0; t <= rows.at(-1).ts; t += 5 * 60_000) {
  while (ri < rows.length && rows[ri].ts <= t) {
    for (const [num, d] of Object.entries(rows[ri].data ?? {})) {
      if (d && typeof d === "object" && d.OvertakeState !== undefined) byNum[num] = d.OvertakeState;
    }
    ri++;
  }
  const counts = {};
  for (const v of Object.values(byNum)) counts[v] = (counts[v] ?? 0) + 1;
  console.log(`   ${at(t).padStart(7)} ${JSON.stringify(counts)}`);
}
process.exit(0);
