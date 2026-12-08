// The demo when nothing is on air. Sources in order: a recording of the live feed, the OpenF1 archive
// in SQLite, then OpenF1 REST polling.
import { API_BASE, fetchJSON as fetchJSONShared, sleep } from "./openf1-rest.js";
import * as store from "./session-store.js";
import { enrichRadios } from "./radio-transcriber.js";
import {
  startRecordingReplay,
  stopRecordingReplay,
  isRecordingReplayRunning,
  recordingReplayKey,
  bestRecording,
  recordingReplayNote,
  getRecordingReplayStatus,
  seekRecordingReplay,
} from "./signalr-replay.js";
import {
  downloadSessionByKey,
  findLatestFinishedSession,
} from "./session-downloader.js";
import {
  ensureTimingEntry,
  updateBestLap,
  flagToTrackStatus,
  detectSafetyCar,
  mergeSegments,
  pruneStaleRadios,
} from "./state-utils.js";

let SESSION_KEY = 0;
const ENV_SESSION_KEY = parseInt(process.env.REPLAY_SESSION_KEY || "0");
let CIRCUIT_KEY = null;
let TOTAL_LAPS = 0;

const REPLAY_SPEED = 1;

// Free tier allows 30 req/min: 6 requests per cycle, spaced, stays under it.
const FREE_POLL_INTERVAL_MS = 4000;
const FREE_REQUEST_DELAY_MS = 1800;

const DB_POLL_INTERVAL_MS = 1000;

let POLL_INTERVAL_MS = FREE_POLL_INTERVAL_MS;
let REQUEST_DELAY_MS = FREE_REQUEST_DELAY_MS;
let POLL_WINDOW_SECONDS = 8 * REPLAY_SPEED;

let dbMode = false;

let replayEndMs = 0;
const REPLAY_END_BUFFER_MS = 60_000;

// Bumped on every start so a stale poll chain stops scheduling itself.
let replayGeneration = 0;

let replayInterval = null;
let broadcastFn = null;
let currentStateRef = null;
let replayStarted = false;
let sessionData = null;
let driversData = [];
let raceStartTime = null;
let replayStartRealTime = null;
let lastPollTime = null;

const pitData = {};

const stintsData = {};

let startingGridData = {};

function fetchJSON(url, retries = 4) {
  return fetchJSONShared(url, retries, "[Replay]");
}

async function resolveSessionKey() {
  try {
    const latest = await findLatestFinishedSession();
    if (latest) {
      SESSION_KEY = latest.session_key;
      console.log(
        `[Replay] Latest finished session: ${latest.session_name} ${latest.location} (session_key ${SESSION_KEY})`,
      );
      return;
    }
    console.warn(`[Replay] No finished sessions found from OpenF1`);
  } catch (err) {
    console.warn(`[Replay] Could not resolve latest session: ${err.message}`);
  }
  if (ENV_SESSION_KEY > 0) {
    SESSION_KEY = ENV_SESSION_KEY;
    console.log(`[Replay] Using session from env var: ${SESSION_KEY}`);
    return;
  }
  const stored = store.newestCompleteSession();
  if (stored) {
    SESSION_KEY = stored.session_key;
    console.log(
      `[Replay] Using newest archived session: ${stored.payload.session_name} ${stored.payload.location} (${SESSION_KEY})`,
    );
    return;
  }
  SESSION_KEY = 9598;
  console.log(`[Replay] Falling back to default session ${SESSION_KEY}`);
}

async function fetchSessionInfo() {
  let session;
  let drivers;
  if (dbMode) {
    const meta = store.getSessionMeta(SESSION_KEY);
    if (!meta) throw new Error(`Session ${SESSION_KEY} not in local archive`);
    session = meta.payload;
    drivers = store.getTopicRows(SESSION_KEY, "drivers");
  } else {
    console.log(`[Replay] Fetching session ${SESSION_KEY} from OpenF1...`);
    const sessions = await fetchJSON(
      `${API_BASE}/sessions?session_key=${SESSION_KEY}`,
    );
    if (!sessions || sessions.length === 0)
      throw new Error(`Session ${SESSION_KEY} not found in OpenF1`);
    session = sessions[0];
    await sleep(REQUEST_DELAY_MS);
    drivers = await fetchJSON(`${API_BASE}/drivers?session_key=${SESSION_KEY}`);
  }
  CIRCUIT_KEY = session.circuit_key;
  console.log(
    `[Replay] Session: ${session.location} — ${session.session_name} (circuit_key: ${CIRCUIT_KEY}, source: ${dbMode ? "sqlite" : "rest"})`,
  );
  console.log(`[Replay] Drivers: ${drivers.length}`);

  if (dbMode) {
    let maxTs = 0;
    for (const topic of ["laps", "location", "position", "intervals"]) {
      const bounds = store.getTopicTimeBounds(SESSION_KEY, topic);
      if (bounds?.max && bounds.max > maxTs) maxTs = bounds.max;
    }
    replayEndMs = maxTs || (session.date_end ? Date.parse(session.date_end) : 0);
  } else {
    replayEndMs = session.date_end ? Date.parse(session.date_end) : 0;
  }
  if (replayEndMs) {
    console.log(
      `[Replay] Data ends at ${new Date(replayEndMs).toISOString()} — will loop back to start`,
    );
  }

  TOTAL_LAPS = await resolveTotalLaps(session);
  console.log(
    TOTAL_LAPS
      ? `[Replay] Race distance: ${TOTAL_LAPS} laps`
      : `[Replay] No race distance for a ${session.session_type} session — lap counter hidden`,
  );

  return {
    session: {
      session_key: SESSION_KEY,
      meeting_key: session.meeting_key,
      session_name: session.session_name,
      session_type: session.session_type,
      location: session.location,
      circuit_short_name: session.circuit_short_name || session.location,
      circuit_key: CIRCUIT_KEY,
      country_name: session.country_name,
      country_code: session.country_code,
      date_start: session.date_start,
      date_end: null,
      meeting_name: session.meeting_name || session.location,
    },
    drivers,
  };
}

async function resolveTotalLaps(session) {
  if (session.session_type !== "Race") return 0;

  if (dbMode) {
    const laps = store.getTopicRows(SESSION_KEY, "laps");
    return laps.reduce((max, lap) => Math.max(max, lap.lap_number || 0), 0);
  }

  await sleep(REQUEST_DELAY_MS);
  const result = await fetchJSON(
    `${API_BASE}/session_result?session_key=${SESSION_KEY}`,
  );
  return result.reduce((max, r) => Math.max(max, r.number_of_laps || 0), 0);
}

async function fetchStartingGrid() {
  const grid = dbMode
    ? store.getTopicRows(SESSION_KEY, "starting_grid")
    : await fetchJSON(`${API_BASE}/starting_grid?session_key=${SESSION_KEY}`);
  const result = {};
  grid.forEach((g) => {
    if (g.driver_number && g.position)
      result[String(g.driver_number)] = g.position;
  });
  console.log(`[Replay] Starting grid: ${Object.keys(result).length} drivers`);
  return result;
}

async function findRaceStart(sessionDateStart) {
  const laps = dbMode
    ? store
        .getTopicRows(SESSION_KEY, "laps")
        .filter((l) => l.lap_number === 1)
    : await fetchJSON(
        `${API_BASE}/laps?session_key=${SESSION_KEY}&lap_number=1`,
      );
  if (laps && laps.length > 0) {
    const dates = laps
      .map((l) => l.date_start && new Date(l.date_start).getTime())
      .filter(Boolean);
    if (dates.length > 0) {
      const start = new Date(Math.min(...dates));
      console.log(
        `[Replay] Race start (from lap 1 data): ${start.toISOString()}`,
      );
      return start;
    }
  }
  console.log(
    `[Replay] Race start (fallback to session date_start): ${sessionDateStart}`,
  );
  return new Date(sessionDateStart);
}

async function fetchPitData() {
  console.log(`[Replay] Loading pit stop data...`);
  const pits = dbMode
    ? store.getTopicRows(SESSION_KEY, "pit")
    : await fetchJSON(`${API_BASE}/pit?session_key=${SESSION_KEY}`);
  Object.keys(pitData).forEach((k) => delete pitData[k]);
  pits.forEach((p) => {
    if (!p.date || !p.lane_duration) return;
    const num = String(p.driver_number);
    if (!pitData[num]) pitData[num] = [];
    pitData[num].push({
      entryMs: new Date(p.date).getTime(),
      exitMs: new Date(p.date).getTime() + p.lane_duration * 1000,
    });
  });
  console.log(
    `[Replay] Loaded ${pits.length} pit stops across ${Object.keys(pitData).length} drivers`,
  );
}

function isDriverInPit(driverNum, currentTime) {
  const stops = pitData[driverNum] || [];
  const now = currentTime.getTime();
  return stops.some((s) => now >= s.entryMs && now <= s.exitMs);
}

const LAP_GRACE_MS = 20_000;
const MAX_LAP_MS = 3 * 60_000;

const lapActivity = {};

// OpenF1 pit windows are unreliable outside Race/Sprint, so lap activity decides instead.
function isDriverOnTrackByLaps(driverNum, nowMs) {
  const act = lapActivity[driverNum];
  if (!act) return false;
  if (act.lastEndMs && nowMs <= act.lastEndMs + LAP_GRACE_MS) return true;
  if (act.lastStartMs > act.lastEndMs && nowMs >= act.lastStartMs) {
    return nowMs - act.lastStartMs <= MAX_LAP_MS;
  }
  return false;
}

async function fetchStintData() {
  console.log(`[Replay] Loading stint/tire data...`);
  const stints = dbMode
    ? store.getTopicRows(SESSION_KEY, "stints")
    : await fetchJSON(`${API_BASE}/stints?session_key=${SESSION_KEY}`);
  Object.keys(stintsData).forEach((k) => delete stintsData[k]);
  stints.forEach((s) => {
    const num = String(s.driver_number);
    if (!stintsData[num]) stintsData[num] = [];
    stintsData[num].push({
      compound: s.compound ? s.compound.toUpperCase() : "UNKNOWN",
      lap_start: s.lap_start || 1,
      lap_end: s.lap_end || null,
      tyre_age_at_start: s.tyre_age_at_start || 0,
      stint_number: s.stint_number || 1,
    });
  });
  console.log(
    `[Replay] Loaded stints for ${Object.keys(stintsData).length} drivers`,
  );
}

let weatherRecords = [];

async function fetchAllWeather() {
  console.log(`[Replay] Loading weather data...`);
  const records = dbMode
    ? store.getTopicRows(SESSION_KEY, "weather")
    : await fetchJSON(`${API_BASE}/weather?session_key=${SESSION_KEY}`);
  weatherRecords = (records || []).sort(
    (a, b) => new Date(a.date) - new Date(b.date),
  );
  if (weatherRecords.length > 0) {
    const w = weatherRecords[0];
    console.log(
      `[Replay] Weather: ${weatherRecords.length} records. Start: ${w.air_temperature}°C air, ${w.track_temperature}°C track`,
    );
  }
}

function updateWeather(state, currentRaceTime) {
  if (weatherRecords.length === 0) return;
  const now = currentRaceTime.getTime();
  let latest = weatherRecords[0];
  for (const w of weatherRecords) {
    if (new Date(w.date).getTime() <= now) latest = w;
    else break;
  }
  state.weather = {
    air_temperature: latest.air_temperature,
    track_temperature: latest.track_temperature,
    humidity: latest.humidity,
    pressure: latest.pressure,
    rainfall: latest.rainfall,
    wind_speed: latest.wind_speed,
    wind_direction: latest.wind_direction,
  };
}

function updateActiveStints(state) {
  Object.keys(state.timing).forEach((num) => {
    const driverStints = stintsData[num];
    if (!driverStints || driverStints.length === 0) return;
    const currentLap = state.timing[num].lap_number || 1;
    const active = driverStints.find(
      (s) =>
        currentLap >= s.lap_start && (!s.lap_end || currentLap <= s.lap_end),
    );
    if (active) {
      state.timing[num].compound = active.compound;
      state.timing[num].tyre_age =
        Math.max(0, currentLap - active.lap_start) + active.tyre_age_at_start;
    }
  });
}

async function fetchTimeWindow(sessionKey, startTime, endTime) {
  if (dbMode) {
    return {
      positions: store.getTopicWindow(sessionKey, "position", startTime, endTime),
      intervals: store.getTopicWindow(sessionKey, "intervals", startTime, endTime),
      laps: store.getTopicWindow(sessionKey, "laps", startTime, endTime),
      locations: store.getTopicWindow(sessionKey, "location", startTime, endTime),
      raceControl: store.getTopicWindow(sessionKey, "race_control", startTime, endTime),
      teamRadio: store.getTopicWindow(sessionKey, "team_radio", startTime, endTime),
    };
  }

  const s = startTime.toISOString();
  const e = endTime.toISOString();
  const delay = () => sleep(REQUEST_DELAY_MS);

  const positions = await fetchJSON(
    `${API_BASE}/position?session_key=${sessionKey}&date>=${s}&date<${e}`,
  );
  await delay();
  const intervals = await fetchJSON(
    `${API_BASE}/intervals?session_key=${sessionKey}&date>=${s}&date<${e}`,
  );
  await delay();
  const laps = await fetchJSON(
    `${API_BASE}/laps?session_key=${sessionKey}&date_start>=${s}&date_start<${e}`,
  );
  await delay();
  const locations = await fetchJSON(
    `${API_BASE}/location?session_key=${sessionKey}&date>=${s}&date<${e}`,
  );
  await delay();
  const raceControl = await fetchJSON(
    `${API_BASE}/race_control?session_key=${sessionKey}&date>=${s}&date<${e}`,
  );
  await delay();
  const teamRadio = await fetchJSON(
    `${API_BASE}/team_radio?session_key=${sessionKey}&date>=${s}&date<${e}`,
  );

  return { positions, intervals, laps, locations, raceControl, teamRadio };
}

function buildInitialState(session, drivers, startingGrid) {
  const state = {
    session: {
      session_key: SESSION_KEY,
      session_name: session.session_name || session.session_type || "Race",
      session_type: session.session_type || "Race",
      circuit_key: session.circuit_key,
      circuit_short_name: session.circuit_short_name || session.location,
      country_name: session.country_name,
      country_code: session.country_code,
      date_start: session.date_start,
      date_end: null,
      location: session.location,
      meeting_name: session.meeting_name || session.location,
    },
    drivers: {},
    timing: {},
    location: {},
    lap_count: { current: 1, total: TOTAL_LAPS },
    track_status: { flag: "GREEN" },
    weather: null,
    race_control_messages: [],
    team_radio: [],
    clock: { remaining: "0:00:00", utc: new Date().toISOString() },
  };

  drivers.forEach((driver) => {
    const num = String(driver.driver_number);
    state.drivers[num] = {
      driver_number: driver.driver_number,
      name_acronym: driver.name_acronym,
      full_name: driver.full_name,
      team_name: driver.team_name,
      team_colour: driver.team_colour || "FFFFFF",
      headshot_url: driver.headshot_url || null,
    };
    const entry = ensureTimingEntry(state, num);
    entry.position = startingGrid[num] || Object.keys(state.drivers).length;
  });

  return state;
}

function processData(data, state) {
  const { positions, intervals, laps, locations, raceControl, teamRadio } =
    data;

  positions.forEach((pos) => {
    const num = String(pos.driver_number);
    const entry = ensureTimingEntry(state, num);
    entry.position = pos.position;
  });

  intervals.forEach((int) => {
    const num = String(int.driver_number);
    const entry = ensureTimingEntry(state, num);
    const gap = parseFloat(int.gap_to_leader);
    const isLeader = int.gap_to_leader === 0;
    entry.gap_to_leader = (int.gap_to_leader === 0 || int.gap_to_leader == null) ? null : !isNaN(gap) ? gap : null;
    if (isLeader) entry.position = 1;
    const ivl = parseFloat(int.interval);
    entry.interval = !isNaN(ivl) && int.interval !== 0 ? ivl : null;
  });

  laps.forEach((lap) => {
    const num = String(lap.driver_number);
    const entry = ensureTimingEntry(state, num);

    if (lap.date_start) {
      const startMs = Date.parse(lap.date_start);
      if (Number.isFinite(startMs)) {
        const act = (lapActivity[num] ??= { lastStartMs: 0, lastEndMs: 0 });
        if (startMs > act.lastStartMs) act.lastStartMs = startMs;
        if (lap.lap_duration) {
          const endMs = startMs + lap.lap_duration * 1000;
          if (endMs > act.lastEndMs) act.lastEndMs = endMs;
        }
      }
    }

    if (lap.lap_number > entry.lap_number) {
      entry.lap_number = lap.lap_number;
      if (lap.lap_number > state.lap_count.current) {
        state.lap_count.current = lap.lap_number;
      }
    }
    if (lap.lap_duration && lap.lap_duration < 150) {
      entry.last_lap = lap.lap_duration;
      entry.last_lap_is_pb = updateBestLap(
        entry,
        lap.lap_duration,
        lap.is_pit_out_lap,
      );
    }
    if (lap.duration_sector_1) entry.sector_1 = lap.duration_sector_1;
    if (lap.duration_sector_2) entry.sector_2 = lap.duration_sector_2;
    if (lap.duration_sector_3) entry.sector_3 = lap.duration_sector_3;
    entry.segments_1 = mergeSegments(entry.segments_1, lap.segments_sector_1);
    entry.segments_2 = mergeSegments(entry.segments_2, lap.segments_sector_2);
    entry.segments_3 = mergeSegments(entry.segments_3, lap.segments_sector_3);
    entry.is_pit_out_lap = lap.is_pit_out_lap || false;
  });

  const latestLocations = {};
  locations.forEach((loc) => {
    const num = String(loc.driver_number);
    const t = new Date(loc.date).getTime();
    if (!latestLocations[num] || t > latestLocations[num].t) {
      latestLocations[num] = { t, x: loc.x, y: loc.y };
    }
  });
  Object.entries(latestLocations).forEach(([num, loc]) => {
    state.location[num] = { x: loc.x, y: loc.y, t: loc.t };
  });

  if (raceControl && raceControl.length > 0) {
    raceControl.forEach((msg) => {
      const msgId = `${msg.date}_${msg.message}`;
      const exists = state.race_control_messages.some(
        (m) => `${m.date}_${m.message}` === msgId,
      );
      if (!exists) {
        state.race_control_messages.push({
          date: msg.date,
          message: msg.message,
          flag: msg.flag || null,
          category: msg.category || "Other",
          scope: msg.scope || null,
          sector: msg.sector || null,
          driver_number: msg.driver_number || null,
          lap_number: msg.lap_number || null,
        });
        if (state.race_control_messages.length > 50) {
          state.race_control_messages = state.race_control_messages.slice(-50);
        }
        console.log(`[Replay] Race Control: ${msg.message}`);
      }
    });

    const lastFlagMsg = [...raceControl]
      .reverse()
      .find((m) => m.flag && m.scope === "Track");
    if (lastFlagMsg) {
      const flagStatus = flagToTrackStatus(lastFlagMsg.flag);
      if (flagStatus) state.track_status.flag = flagStatus;
    }
    const lastSCMsg = [...raceControl]
      .reverse()
      .find((m) => m.category === "SafetyCar");
    if (lastSCMsg) {
      const sc = detectSafetyCar(lastSCMsg.message);
      if (sc) state.track_status.flag = sc;
    }
  }

  if (teamRadio && teamRadio.length > 0) {
    let radiosAdded = false;
    teamRadio.forEach((radio) => {
      const exists = state.team_radio.some(
        (r) => r.recording_url === radio.recording_url,
      );
      if (!exists) {
        state.team_radio.push({
          date: radio.date,
          driver_number: radio.driver_number,
          recording_url: radio.recording_url,
        });
        if (state.team_radio.length > 30) {
          state.team_radio = state.team_radio.slice(-30);
        }
        const driver = state.drivers[String(radio.driver_number)];
        console.log(
          `[Replay] Team Radio: ${driver?.name_acronym || radio.driver_number}`,
        );
        radiosAdded = true;
      }
    });
    if (radiosAdded) {
      pruneStaleRadios(state);
      enrichRadios(state, broadcastFn);
    }
  }

  return state;
}

export async function startReplay(broadcast, stateRef) {
  if (isReplayRunning()) {
    console.log("[Replay] Already running");
    return true;
  }
  try {
    if (startRecordingReplay(broadcast, stateRef)) return true;
  } catch (err) {
    console.error("[Replay] Recording replay failed to start:", err.message);
    stopRecordingReplay();
  }
  return startOpenF1Replay(broadcast, stateRef);
}

async function startOpenF1Replay(broadcast, stateRef) {
  replayStarted = true;
  broadcastFn = broadcast;
  currentStateRef = stateRef;
  const gen = ++replayGeneration;

  try {
    await resolveSessionKey();

    dbMode = store.isComplete(SESSION_KEY);
    if (!dbMode) {
      const stored = store.newestCompleteSession();
      if (stored) {
        console.log(
          `[Replay] Session ${SESSION_KEY} not archived yet — replaying archived ${stored.payload.session_name} ${stored.payload.location} (${stored.session_key}) meanwhile`,
        );
        SESSION_KEY = stored.session_key;
        dbMode = true;
      } else {
        console.log(
          `[Replay] No archived sessions — downloading session ${SESSION_KEY} to SQLite...`,
        );
        dbMode = await downloadSessionByKey(SESSION_KEY);
        if (!dbMode) {
          console.warn(
            `[Replay] Download failed — falling back to REST streaming`,
          );
        }
      }
    }
    if (!replayStarted) return false;

    if (dbMode) {
      POLL_INTERVAL_MS = DB_POLL_INTERVAL_MS;
      REQUEST_DELAY_MS = 0;
      POLL_WINDOW_SECONDS = (DB_POLL_INTERVAL_MS / 1000) * REPLAY_SPEED;
      console.log(
        `[Replay] Serving from SQLite archive — ${POLL_INTERVAL_MS}ms update cadence`,
      );
    } else {
      POLL_INTERVAL_MS = FREE_POLL_INTERVAL_MS;
      REQUEST_DELAY_MS = FREE_REQUEST_DELAY_MS;
      POLL_WINDOW_SECONDS = (FREE_POLL_INTERVAL_MS / 1000) * REPLAY_SPEED;
      console.log(`[Replay] REST streaming — using ${POLL_INTERVAL_MS}ms interval`);
    }

    const startupDelay = () =>
      dbMode ? Promise.resolve() : sleep(REQUEST_DELAY_MS);
    await startupDelay();

    const sessionInfo = await fetchSessionInfo();
    await startupDelay();
    const startingGrid = await fetchStartingGrid();
    await startupDelay();
    await fetchPitData();
    await startupDelay();
    await fetchStintData();
    await startupDelay();
    await fetchAllWeather();
    await startupDelay();

    const { session, drivers } = sessionInfo;
    sessionData = session;
    driversData = drivers;
    startingGridData = startingGrid;

    raceStartTime = await findRaceStart(session.date_start);

    const initialState = buildInitialState(session, drivers, startingGrid);
    Object.assign(currentStateRef, initialState);

    updateActiveStints(currentStateRef);
    updateWeather(currentStateRef, raceStartTime);

    broadcastFn("initial", currentStateRef);

    replayStartRealTime = Date.now();
    lastPollTime = raceStartTime;

    console.log(`[Replay] Starting at ${REPLAY_SPEED}x speed`);
    console.log(
      `[Replay] Polling every ${POLL_INTERVAL_MS}ms for ${POLL_WINDOW_SECONDS}s windows`,
    );

    await pollAndBroadcast();
    scheduleNextPoll(gen);

    console.log("[Replay] Replay started!");
    return true;
  } catch (error) {
    console.error("[Replay] Error starting replay:", error.message);
    replayStarted = false;
    return false;
  }
}

function scheduleNextPoll(gen) {
  if (!replayStarted || gen !== replayGeneration) return;
  replayInterval = setTimeout(async () => {
    if (!replayStarted || gen !== replayGeneration) return;
    try {
      await pollAndBroadcast();
    } catch (err) {
      // One bad cycle must not end the chain: nothing else restarts it.
      console.error("[Replay] Poll cycle failed:", err.message);
    }
    scheduleNextPoll(gen);
  }, POLL_INTERVAL_MS);
}

function retryStartReplay(broadcast, stateRef, attempt = 0) {
  const delay = Math.min(30_000 * 2 ** attempt, 5 * 60_000);
  console.warn(`[Replay] Restart failed — retrying in ${delay / 1000}s`);
  const timer = setTimeout(async () => {
    if (replayStarted) return;
    const ok = await startReplay(broadcast, stateRef);
    if (!ok) retryStartReplay(broadcast, stateRef, attempt + 1);
  }, delay);
  timer.unref?.();
}

async function pollAndBroadcast() {
  if (!replayStarted) return;

  const realElapsedMs = Date.now() - replayStartRealTime;
  const raceElapsedMs = realElapsedMs * REPLAY_SPEED;
  const currentRaceTime = new Date(raceStartTime.getTime() + raceElapsedMs);

  if (
    replayEndMs &&
    currentRaceTime.getTime() > replayEndMs + REPLAY_END_BUFFER_MS
  ) {
    console.log(
      "[Replay] Reached end of session data — restarting replay from the beginning",
    );
    const broadcast = broadcastFn;
    const stateRef = currentStateRef;
    stopReplay();
    for (const key of Object.keys(stateRef)) delete stateRef[key];
    broadcast("reset", {});
    const restarted = await startReplay(broadcast, stateRef);
    if (!restarted) retryStartReplay(broadcast, stateRef);
    return;
  }

  const windowStart = lastPollTime;
  const windowEnd = currentRaceTime;

  if (windowEnd <= windowStart) return;

  const data = await fetchTimeWindow(SESSION_KEY, windowStart, windowEnd);

  const raceSeconds = Math.floor(raceElapsedMs / 1000);
  const mins = Math.floor(raceSeconds / 60);
  const secs = raceSeconds % 60;
  const dataCount =
    data.positions.length +
    data.intervals.length +
    data.laps.length +
    data.locations.length +
    (data.raceControl?.length || 0) +
    (data.teamRadio?.length || 0);

  if (dataCount > 0) {
    console.log(
      `[Replay] ${mins}:${String(secs).padStart(2, "0")} - Fetched: ${
        data.positions.length
      } pos, ${data.intervals.length} int, ${data.laps.length} laps, ${
        data.locations.length
      } loc, ${data.raceControl?.length || 0} rc, ${
        data.teamRadio?.length || 0
      } radio`,
    );
  }

  processData(data, currentStateRef);

  const sessionType = currentStateRef.session?.session_type;
  const raceLike = sessionType === "Race" || sessionType === "Sprint";
  Object.keys(currentStateRef.timing).forEach((num) => {
    currentStateRef.timing[num].in_pit = raceLike
      ? isDriverInPit(num, currentRaceTime)
      : !isDriverOnTrackByLaps(num, currentRaceTime.getTime());
  });

  updateActiveStints(currentStateRef);

  updateWeather(currentStateRef, currentRaceTime);

  const hours = Math.floor(raceSeconds / 3600);
  const minutes = Math.floor((raceSeconds % 3600) / 60);
  const seconds = raceSeconds % 60;
  currentStateRef.clock = {
    remaining: `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`,
    utc: new Date().toISOString(),
  };

  broadcastFn("update", currentStateRef);

  lastPollTime = windowEnd;
}

export function stopReplay() {
  stopRecordingReplay();
  if (replayInterval) {
    clearTimeout(replayInterval);
    replayInterval = null;
  }
  replayStarted = false;
  dbMode = false;
  replayEndMs = 0;
  TOTAL_LAPS = 0;
  sessionData = null;
  driversData = [];
  startingGridData = {};
  raceStartTime = null;
  replayStartRealTime = null;
  lastPollTime = null;
  Object.keys(pitData).forEach((k) => delete pitData[k]);
  Object.keys(stintsData).forEach((k) => delete stintsData[k]);
  Object.keys(lapActivity).forEach((k) => delete lapActivity[k]);
  weatherRecords = [];
  console.log("[Replay] Replay stopped");
}

export function isReplayRunning() {
  return replayStarted || isRecordingReplayRunning();
}

export function getReplaySource() {
  if (isRecordingReplayRunning()) return "signalr-recording";
  if (replayStarted) return dbMode ? "openf1-archive" : "openf1-rest";
  return null;
}

export function replayHasNewerSource() {
  if (!isReplayRunning()) return false;
  // Same check as startReplay(), or every maintenance pass would restart onto a recording it then skips.
  const best = bestRecording();
  if (!best) return false;
  return recordingReplayKey() !== best.rec.session_key;
}

export { recordingReplayNote };

export function isReplayUsingDB() {
  return isRecordingReplayRunning() || (replayStarted && dbMode);
}

export function getReplayStatus() {
  if (isRecordingReplayRunning()) return getRecordingReplayStatus();
  if (!replayStarted || !raceStartTime || !replayStartRealTime) return null;
  const realElapsedMs = Date.now() - replayStartRealTime;
  const currentOffsetMs = Math.max(0, Math.floor(realElapsedMs * REPLAY_SPEED));
  const totalMs = replayEndMs > 0 ? replayEndMs - raceStartTime.getTime() : 0;
  return {
    sessionKey: SESSION_KEY,
    currentOffsetMs,
    totalMs,
    dbMode,
    speed: REPLAY_SPEED,
  };
}

export async function seekReplay(targetOffsetMs) {
  if (isRecordingReplayRunning()) return seekRecordingReplay(targetOffsetMs);
  if (!replayStarted || !raceStartTime || !dbMode) return false;

  const totalMs = replayEndMs > 0 ? replayEndMs - raceStartTime.getTime() : 0;
  const clampedMs = Math.max(
    0,
    totalMs > 0 ? Math.min(targetOffsetMs, totalMs) : targetOffsetMs,
  );
  const targetTime = new Date(raceStartTime.getTime() + clampedMs);

  if (replayInterval) {
    clearTimeout(replayInterval);
    replayInterval = null;
  }
  const gen = ++replayGeneration;

  try {
    Object.keys(lapActivity).forEach((k) => delete lapActivity[k]);

    const freshState = buildInitialState(sessionData, driversData, startingGridData);
    for (const k of Object.keys(currentStateRef)) delete currentStateRef[k];
    Object.assign(currentStateRef, freshState);

    if (clampedMs > 0) {
      const allData = await fetchTimeWindow(SESSION_KEY, raceStartTime, targetTime);
      processData(allData, currentStateRef);
    }

    updateActiveStints(currentStateRef);
    updateWeather(currentStateRef, targetTime);

    const sessionType = currentStateRef.session?.session_type;
    const raceLike = sessionType === "Race" || sessionType === "Sprint";
    Object.keys(currentStateRef.timing).forEach((num) => {
      currentStateRef.timing[num].in_pit = raceLike
        ? isDriverInPit(num, targetTime)
        : !isDriverOnTrackByLaps(num, targetTime.getTime());
    });

    replayStartRealTime = Date.now() - clampedMs / REPLAY_SPEED;
    lastPollTime = targetTime;

    broadcastFn("reset", {});
    broadcastFn("initial", currentStateRef);

    scheduleNextPoll(gen);

    const mins = Math.floor(clampedMs / 60000);
    const secs = String(Math.floor((clampedMs % 60000) / 1000)).padStart(2, "0");
    console.log(`[Replay] Seeked to ${mins}:${secs} (${targetTime.toISOString()})`);
    return true;
  } catch (err) {
    console.error("[Replay] Seek error:", err.message);
    scheduleNextPoll(gen);
    return false;
  }
}
