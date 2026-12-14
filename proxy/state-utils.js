import zlib from "zlib";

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

// state.location keeps only the newest fix; queue them so the map doesn't interpolate across holes.
const LOCATION_QUEUE_MAX = 12;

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

// team_radio survives a session change; 10 min of slack keeps installation-lap chatter.
export function pruneStaleRadios(state) {
  const start = state?.session?.date_start;
  if (!start || !Array.isArray(state.team_radio)) return false;
  const cutoff = new Date(start).getTime() - 10 * 60 * 1000;
  if (!Number.isFinite(cutoff)) return false;

  const before = state.team_radio.length;
  state.team_radio = state.team_radio.filter((radio) => {
    const ts = new Date(radio?.date).getTime();
    return !Number.isFinite(ts) || ts >= cutoff;
  });
  return state.team_radio.length !== before;
}

// The feed sends UTC timestamps without a zone suffix, which JS would read as local time.
export function toUtcISO(value) {
  if (typeof value !== "string" || value === "") return value;
  if (/(?:Z|[+-]\d{2}:?\d{2})$/.test(value)) return value;
  return `${value}Z`;
}

// Position.z and CarData.z arrive as base64 deflate-raw JSON.
export function decodeFeedPayload(data) {
  try {
    const raw = typeof data === "string" ? data : JSON.stringify(data);
    return JSON.parse(zlib.inflateRawSync(Buffer.from(raw, "base64")).toString("utf8"));
  } catch {
    return typeof data === "object" ? data : null;
  }
}
