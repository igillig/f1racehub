import { API_BASE, fetchJSON } from "./openf1-rest.js";
import { offsetToMs, feedDateToMs } from "./signalr-processor.js";
import * as store from "./session-store.js";

const TAG = "[recordings]";

export function sessionInfoMeta(info) {
  if (!info) return {};
  const offsetMs = offsetToMs(info.GmtOffset);
  const iso = (naive) => {
    const ms = feedDateToMs(naive, offsetMs);
    return ms == null ? null : new Date(ms).toISOString();
  };
  return {
    name: info.Name ?? info.Type ?? null,
    type: info.Type ?? null,
    meeting: info.Meeting?.Name ?? null,
    location: info.Meeting?.Location ?? null,
    date_start: iso(info.StartDate),
    date_end: iso(info.EndDate),
  };
}

function sessionInfoFromOpenF1(s) {
  if (!s) return null;
  return {
    Key: s.session_key,
    Name: s.session_name,
    Type: s.session_type,
    StartDate: s.date_start,
    EndDate: s.date_end,
    GmtOffset: "00:00:00",
    Meeting: {
      Name: s.meeting_name ?? s.location,
      Location: s.location,
      Country: { Name: s.country_name, Code: s.country_code },
      Circuit: { Key: s.circuit_key, ShortName: s.circuit_short_name },
    },
  };
}

function driverListFromOpenF1(rows) {
  const list = {};
  for (const d of rows) {
    if (d?.driver_number == null) continue;
    list[String(d.driver_number)] = {
      RacingNumber: String(d.driver_number),
      Tla: d.name_acronym ?? undefined,
      FullName: d.full_name ?? undefined,
      TeamName: d.team_name ?? undefined,
      TeamColour: d.team_colour ?? undefined,
      HeadshotUrl: d.headshot_url ?? undefined,
    };
  }
  return list;
}

// Deltas only carry changes: without the grid, starting tyres and TotalLaps from the snapshot,
// order, tyres and lap counter stay wrong until something moves.
function startingStateFromOpenF1(key, drivers, sessionType) {
  const out = {};

  const start = new Map();
  for (const row of store.getTopicRows(key, "position")) {
    const num = String(row.driver_number);
    if (!start.has(num) && row.position) start.set(num, row.position);
  }
  const lines = {};
  drivers.forEach((d, i) => {
    const num = String(d.driver_number);
    const position = start.get(num) ?? i + 1;
    lines[num] = { Position: String(position), Line: position };
  });
  out.TimingData = { Lines: lines };

  const firstStint = new Map();
  for (const s of store.getTopicRows(key, "stints")) {
    const num = String(s.driver_number);
    const prev = firstStint.get(num);
    if (s.compound && (!prev || (s.stint_number ?? 1) < (prev.stint_number ?? 1))) {
      firstStint.set(num, s);
    }
  }
  if (firstStint.size > 0) {
    const appLines = {};
    for (const [num, s] of firstStint) {
      appLines[num] = {
        Stints: {
          0: { Compound: s.compound, TotalLaps: s.tyre_age_at_start ?? 0, New: "true" },
        },
      };
    }
    out.TimingAppData = { Lines: appLines };
  }

  if (/^(race|sprint)$/i.test(sessionType ?? "")) {
    const laps = store.getTopicRows(key, "laps");
    const total = laps.reduce((max, l) => Math.max(max, l.lap_number || 0), 0);
    if (total > 0) out.LapCount = { CurrentLap: 1, TotalLaps: total };
  }

  return out;
}

// Recordings without a Subscribe snapshot get a synthetic one: DriverList deltas carry only { Line }.
export async function backfillRecordingSnapshots() {
  let repaired = 0;
  for (const rec of store.recordingsWithoutSnapshot()) {
    const key = rec.session_key;
    try {
      let sessionInfo = recordedSessionInfo(key);
      if (!sessionInfo) {
        const meta =
          store.getSessionMeta(key)?.payload ??
          (await fetchJSON(`${API_BASE}/sessions?session_key=${key}`, 1, TAG, null))?.[0];
        sessionInfo = sessionInfoFromOpenF1(meta);
      }
      if (!sessionInfo) {
        console.warn(`${TAG} ${key}: no SessionInfo recorded and none on OpenF1 — skipped`);
        continue;
      }

      let drivers = store.getTopicRows(key, "drivers");
      if (drivers.length === 0) {
        drivers =
          (await fetchJSON(`${API_BASE}/drivers?session_key=${key}`, 1, TAG, null)) ?? [];
      }
      if (drivers.length === 0) {
        console.warn(`${TAG} ${key}: no driver list available yet — will retry`);
        continue;
      }

      const snapshotTs = rec.first_ts - 1;
      store.insertRecordedRow(key, "__snapshot", snapshotTs, {
        SessionInfo: sessionInfo,
        DriverList: driverListFromOpenF1(drivers),
        ...startingStateFromOpenF1(key, drivers, sessionInfo.Type),
        _synthetic: "openf1",
      });
      store.upsertRecording(key, sessionInfoMeta(sessionInfo));
      store.markRecordingSnapshot(key);
      store.setRecordingBounds(
        key,
        snapshotTs,
        rec.last_ts,
        store.firstStatusTs(key, "Finalised"),
      );
      repaired++;
      console.log(
        `${TAG} ${key} (${sessionInfo.Name ?? "?"} ${sessionInfo.Meeting?.Location ?? ""}): synthetic snapshot added, ${drivers.length} drivers`,
      );
    } catch (err) {
      console.warn(`${TAG} ${key}: backfill failed — ${err.message}`);
    }
  }
  return repaired;
}

// Only this session's messages: a connection that stayed open recorded the next one's SessionInfo too.
function recordedSessionInfo(key) {
  const own = store
    .getRecordedTopic(key, "SessionInfo")
    .map((r) => r.data)
    .filter((d) => d && (d.Key == null || d.Key === key));
  if (own.length === 0) return null;
  const merged = Object.assign({}, ...own);
  delete merged._kf;
  return merged;
}
