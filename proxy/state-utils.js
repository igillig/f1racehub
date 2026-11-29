// Shared state helpers for signalr-client.js and replay.js.

/** Ensure a timing entry exists for a driver. Returns the entry. */
export function ensureTimingEntry(state, driverNum) {
  if (!state.timing) state.timing = {};
  if (!state.timing[driverNum]) {
    state.timing[driverNum] = {
      driver_number: parseInt(driverNum, 10) || driverNum,
      position: null,
      gap_to_leader: null,
      interval: null,
      last_lap: null,
      best_lap: null,
      last_lap_is_pb: false,
      lap_number: 0,
      sector_1: null,
      sector_2: null,
      sector_3: null,
      best_sector_1: null,
      best_sector_2: null,
      best_sector_3: null,
      segments_1: [],
      segments_2: [],
      segments_3: [],
      compound: "UNKNOWN",
      tyre_age: 0,
      stint_number: 0,
      in_pit: false,
      pit_count: 0,
      retired: false,
      knocked_out: false,
      is_pit_out_lap: false,
    };
  }
  return state.timing[driverNum];
}

/** Completed non-pit-out laps only. True when it set a personal best. */
export function updateBestLap(entry, lapDuration, isPitOutLap) {
  if (!lapDuration || isPitOutLap) return false;
  if (!entry.best_lap || lapDuration < entry.best_lap) {
    entry.best_lap = lapDuration;
    return true;
  }
  return false;
}

/** Race control flag string to track_status, or null if it maps to neither. */
export function flagToTrackStatus(flag) {
  const f = (flag || "").toUpperCase();
  // CLEAR means a localised yellow was lifted — back to green.
  if (f === "GREEN" || f === "CLEAR") return "GREEN";
  if (f === "YELLOW" || f === "DOUBLE YELLOW") return "YELLOW";
  if (f === "RED") return "RED";
  if (f === "CHEQUERED") return "CHEQUERED";
  return null;
}

/** "SC", "VSC" or null, from a race control message. */
export function detectSafetyCar(message) {
  if (!message) return null;
  if (message.includes("VIRTUAL SAFETY CAR")) {
    if (message.includes("ENDING")) return null;
    return "VSC";
  }
  if (message.includes("SAFETY CAR")) {
    if (message.includes("ENDING")) return null;
    return "SC";
  }
  return null;
}

/**
 * Queue a GPS fix for the next SSE flush. `state.location[num]` keeps only the
 * newest fix, which would drop ~45% of the stream between flushes and leave
 * the map interpolating across holes. server.js drains these after every
 * flush; the cap bounds them when nothing drains.
 */
const LOCATION_QUEUE_MAX = 12; // ~3 s at 3.7 Hz

export function queueLocationFix(state, num, x, y, t) {
  if (!state.location_fixes) state.location_fixes = {};
  let queue = state.location_fixes[num];
  if (!queue) {
    queue = [];
    state.location_fixes[num] = queue;
  }
  queue.push({ x, y, t });
  if (queue.length > LOCATION_QUEUE_MAX) {
    queue.splice(0, queue.length - LOCATION_QUEUE_MAX);
  }
}

/**
 * Merge an OpenF1 minisector array (replay) into state rather than replacing
 * it. OpenF1 sends `null` for the first minisector of sector 1 in most lap
 * rows; a hole means "no news", not "not driven".
 */
export function mergeSegments(existing, incoming) {
  if (!Array.isArray(incoming) || incoming.length === 0) return existing;
  const merged = Array.isArray(existing) ? existing.slice() : [];
  merged.length = incoming.length;
  for (let i = 0; i < incoming.length; i++) {
    const value = incoming[i];
    if (value == null) {
      if (merged[i] == null) merged[i] = 0;
    } else {
      merged[i] = value;
    }
  }
  return merged;
}

/**
 * Drop team radio clips from an earlier session (`currentState.team_radio`
 * survives a session rolling over). 10 minutes of slack before `date_start`
 * for installation-lap and grid chatter.
 */
export function pruneStaleRadios(state) {
  const start = state?.session?.date_start;
  if (!start || !Array.isArray(state.team_radio)) return false;
  const cutoff = new Date(start).getTime() - 10 * 60 * 1000;
  if (!Number.isFinite(cutoff)) return false;

  const before = state.team_radio.length;
  state.team_radio = state.team_radio.filter((radio) => {
    const ts = new Date(radio?.date).getTime();
    // A clip with an unreadable date is kept: better a stray row than a
    // silently emptied list if a source ever changes its date format.
    return !Number.isFinite(ts) || ts >= cutoff;
  });
  return state.team_radio.length !== before;
}

/**
 * Normalise a SignalR timestamp to a real UTC instant. The feed sends some
 * stamps bare ("2026-11-08T17:27:34"), which JS reads as LOCAL time. No-op
 * when the stamp already carries "Z" or an explicit offset.
 */
export function toUtcISO(value) {
  if (typeof value !== "string" || value === "") return value;
  if (/(?:Z|[+-]\d{2}:?\d{2})$/.test(value)) return value;
  return `${value}Z`;
}
