// Feed messages in, OpenF1-shaped state out. One processor per consumer (live client, replay),
// so a replay's SessionInfo never leaks into the live client's idea of what is on air.
import zlib from "zlib";
import {
  ensureTimingEntry,
  queueLocationFix,
  pruneStaleRadios,
  toUtcISO,
} from "./state-utils.js";
import { enrichRadios } from "./radio-transcriber.js";

function headshotFromPublicId(publicId) {
  if (typeof publicId !== "string" || !publicId.trim()) return null;
  return `https://media.formula1.com/image/upload/c_thumb,g_face,w_240,h_240/q_auto/${publicId.trim()}.png`;
}

function parseF1Time(value) {
  if (!value || typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const colon = trimmed.indexOf(":");
  if (colon !== -1) {
    const mins = parseInt(trimmed.slice(0, colon), 10);
    const secs = parseFloat(trimmed.slice(colon + 1));
    if (isNaN(mins) || isNaN(secs)) return null;
    const total = mins * 60 + secs;
    return total > 0 ? total : null;
  }
  const v = parseFloat(trimmed);
  return isNaN(v) || v <= 0 ? null : v;
}

function parseTimeDiff(value) {
  if (value == null) return null;
  const s = String(value).trim();
  if (!s) return null;
  // The leader gets the lap counter ("LAP 13") instead of a gap; lapped cars get "1 L".
  if (/^lap\s*\d+$/i.test(s)) return null;
  const lapsDown = s.match(/^(\d+)\s*L$/i);
  if (lapsDown) {
    const n = parseInt(lapsDown[1], 10);
    return `+${n} LAP${n > 1 ? "S" : ""}`;
  }
  if (/lap/i.test(s)) return s;
  const num = parseFloat(s.replace(/^\+/, ""));
  return Number.isFinite(num) && num > 0 ? num : null;
}

const STATUS_TO_FLAG = {
  1: "GREEN",
  2: "YELLOW",
  4: "SC",
  5: "RED",
  6: "VSC",
  7: "VSC ENDING",
};

// Aborted = red flag: suspended, still on air.
const FEED_STATUS_LIVE = new Set(["Started", "Aborted", "Suspended"]);
// "Finished" is not the end: in qualifying it fires after every segment.
const FEED_STATUS_OVER = new Set(["Finalised"]);
const FEED_PRE_SESSION_MS = 5 * 60_000;
const FEED_POST_SESSION_MS = 30 * 60_000;
// Rain or red flags can run a session well past its slot.
const FEED_MAX_OVERRUN_MS = 3 * 60 * 60_000;
// Real end = newest "Finished" (the chequered flag; in qualifying, Q3's). Not "Finalised" (~6 min later)
// nor "Ends" (~25 min later).
const FEED_STATUS_FINISHED = new Set(["Finished"]);

function offsetToMs(offset) {
  const m = typeof offset === "string" && offset.match(/^(-)?(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (!m) return 0;
  const magnitude = (+m[2] * 3600 + +m[3] * 60 + (+m[4] || 0)) * 1000;
  return m[1] ? -magnitude : magnitude;
}

function feedDateToMs(naive, offsetMs) {
  if (!naive) return null;
  const ms = Date.parse(/[Z+]|-\d\d:\d\d$/.test(naive) ? naive : `${naive}Z`);
  return Number.isFinite(ms) ? ms - offsetMs : null;
}

function latestSessionStatus(data) {
  const series = data?.StatusSeries;
  if (!series) return "";
  const entries = Array.isArray(series) ? series : Object.values(series);
  for (let i = entries.length - 1; i >= 0; i--) {
    const status = entries[i]?.SessionStatus;
    if (status) return status;
  }
  return "";
}

function latestFinishedMs(data) {
  const series = data?.StatusSeries;
  if (!series) return null;
  let newest = null;
  for (const entry of Array.isArray(series) ? series : Object.values(series)) {
    if (!FEED_STATUS_FINISHED.has(entry?.SessionStatus)) continue;
    const ms = Date.parse(toUtcISO(entry.Utc) ?? "");
    if (Number.isFinite(ms) && ms > (newest ?? 0)) newest = ms;
  }
  return newest;
}

function decideFeedLiveness(info, seriesStatus = "", finishedMs = null) {
  if (!info) return { live: null, over: false, reason: "no SessionInfo from the feed" };

  // StartDate/EndDate are circuit-local time with no zone.
  const offsetMs = offsetToMs(info.GmtOffset);
  const startMs = feedDateToMs(info.StartDate, offsetMs);
  const endMs = feedDateToMs(info.EndDate, offsetMs);
  const now = Date.now();
  const name = info.Name || info.Type || "session";
  const status = info.SessionStatus || "";

  // Only Finalised/archived is an authoritative end; outside the scheduled window is not.
  const archived = info.ArchiveStatus?.Status === "Complete";
  if (FEED_STATUS_OVER.has(status) || archived) {
    return {
      live: false,
      over: true,
      endMs: finishedMs ?? endMs,
      reason: `${name} is over (${archived ? "archived" : `status=${status}`})`,
    };
  }

  const inWindow =
    startMs !== null && endMs !== null
      ? now >= startMs - FEED_PRE_SESSION_MS && now <= endMs + FEED_POST_SESSION_MS
      : null;

  // Checked before the window, or an overrun would read as "nothing on air".
  const liveStatus = FEED_STATUS_LIVE.has(status)
    ? status
    : FEED_STATUS_LIVE.has(seriesStatus)
      ? seriesStatus
      : "";
  const overrunOk =
    endMs === null ||
    (now <= endMs + FEED_MAX_OVERRUN_MS &&
      (startMs === null || now >= startMs - FEED_PRE_SESSION_MS));
  if (liveStatus && overrunOk)
    return { live: true, over: false, reason: `${name} status=${liveStatus}` };

  if (inWindow === false)
    return { live: false, over: false, reason: `${name} outside its scheduled window` };
  if (inWindow === true)
    return { live: true, over: false, reason: `${name} inside its scheduled window` };
  return { live: null, over: false, reason: `${name} has no usable window or status` };
}

// clockOffsetMs shifts every feed instant; a replay passes (now - recorded time) so it happens "now".
export function createFeedProcessor({
  state,
  broadcast = null,
  clockOffsetMs = 0,
  immediatePositions = false,
  verbose = true,
} = {}) {
  const currentStateRef = state;
  let broadcastFn = broadcast;
  let stopped = false;

  const feedIso = (value) => {
    const iso = toUtcISO(value);
    if (!clockOffsetMs || typeof iso !== "string") return iso;
    const ms = Date.parse(iso);
    return Number.isFinite(ms) ? new Date(ms + clockOffsetMs).toISOString() : iso;
  };

  // Q1/Q2/Q3 from SessionPart. In 2026 TimingData no longer carries it; TopThree does.
  function applySessionPart(rawPart) {
    if (rawPart == null || !currentStateRef?.session) return false;
    const part = parseInt(rawPart, 10);
    if (isNaN(part) || part < 1) return false;
    const prevPart = currentStateRef.session.qualifying_part ?? 0;
    if (part === prevPart) return false;
    currentStateRef.session.qualifying_part = part;
    const storedType = (currentStateRef.session.session_type ?? "").toLowerCase();
    if (!storedType.includes("qualifying")) {
      const oldName = currentStateRef.session.session_name;
      currentStateRef.session.session_type = "Qualifying";
      currentStateRef.session.session_name = "Qualifying";
      console.log(
        `[signalr] SessionPart received but session was "${oldName}" — corrected to Qualifying`,
      );
    }
    // Wipe lap times on a new segment, but not on the first part learned: connecting mid-segment,
    // TopThree's snapshot can land after TimingData's.
    if (prevPart > 0 && part > prevPart && currentStateRef.timing) {
      for (const entry of Object.values(currentStateRef.timing)) {
        entry.best_lap = null;
        entry.last_lap = null;
        entry.last_lap_is_pb = false;
        entry.sector_1 = null;
        entry.sector_2 = null;
        entry.sector_3 = null;
        entry.best_sector_1 = null;
        entry.best_sector_2 = null;
        entry.best_sector_3 = null;
        entry.segments_1 = [];
        entry.segments_2 = [];
        entry.segments_3 = [];
        entry.gap_to_leader = null;
        entry.interval = null;
      }
      currentStateRef.track_status = { flag: "GREEN" };
      console.log(
        `[signalr] Qualifying part advanced to Q${part} — timing data and track status cleared`,
      );
    }
    return true;
  }

  function processTimingData(data, isSnapshot = false) {
    if (!currentStateRef || !data?.Lines) return;

    let changed = false;

    if (applySessionPart(data.SessionPart)) changed = true;

    for (const [driverNum, driverData] of Object.entries(data.Lines)) {
      if (!driverData || typeof driverData !== "object") continue;

      const num = String(driverNum);
      const entry = ensureTimingEntry(currentStateRef, num);

      if (driverData.Position != null) {
        const pos = parseInt(String(driverData.Position), 10);
        if (!isNaN(pos) && pos > 0) {
          entry.position = pos;
          changed = true;
        }
      }

      // Practice/Qualifying send TimeDiffTo*; Race/Sprint send GapToLeader/IntervalToPositionAhead.
      if (driverData.TimeDiffToFastest !== undefined) {
        entry.gap_to_leader = parseTimeDiff(driverData.TimeDiffToFastest);
        changed = true;
      }
      if (driverData.TimeDiffToPositionAhead !== undefined) {
        entry.interval = parseTimeDiff(driverData.TimeDiffToPositionAhead);
        changed = true;
      }
      if (driverData.GapToLeader !== undefined) {
        entry.gap_to_leader = parseTimeDiff(driverData.GapToLeader);
        changed = true;
      }
      // A delta may carry only { Catching }; it must not wipe the interval.
      if (driverData.IntervalToPositionAhead?.Value !== undefined) {
        entry.interval = parseTimeDiff(driverData.IntervalToPositionAhead.Value);
        changed = true;
      }

      // `Line` is the timing-tower position, not the pit-stop count.
      if (driverData.NumberOfLaps != null) {
        const laps = parseInt(String(driverData.NumberOfLaps), 10);
        if (!isNaN(laps)) {
          // Nothing in the feed ends the out lap (PitOut clears mid-lap): it ends when the lap counter moves on.
          if (
            entry.is_pit_out_lap &&
            laps > (entry.pit_out_from_lap ?? entry.lap_number ?? 0)
          ) {
            entry.is_pit_out_lap = false;
            entry.pit_out_from_lap = null;
          }
          entry.lap_number = laps;
          changed = true;
        }
      }

      // In a delta an absent InPit means "no change"; in the snapshot it means "not in the pit".
      if (driverData.InPit === true) {
        entry.in_pit = true;
        entry.is_pit_out_lap = false;
        changed = true;
      } else if (driverData.InPit === false || driverData.PitOut === true) {
        entry.in_pit = false;
        if (driverData.PitOut === true) {
          entry.is_pit_out_lap = true;
          entry.pit_out_from_lap = entry.lap_number ?? 0;
        }
        changed = true;
      } else if (isSnapshot && entry.in_pit) {
        entry.in_pit = false;
        changed = true;
      }

      if (driverData.BestLapTime !== undefined) {
        const seconds = parseF1Time(driverData.BestLapTime?.Value);
        entry.best_lap = seconds;
        changed = true;
      }
      if (driverData.LastLapTime !== undefined) {
        const seconds = parseF1Time(driverData.LastLapTime?.Value);
        // Values >= 150 s are elapsed session time, sent before a driver sets a lap in the segment.
        if (seconds != null && seconds < 150) {
          entry.last_lap = seconds;
        } else {
          entry.last_lap = null;
        }
        changed = true;
      }

      if (driverData.KnockedOut === true) {
        entry.knocked_out = true;
        changed = true;
      } else if (driverData.KnockedOut === false) {
        entry.knocked_out = false;
        changed = true;
      }

      // Only `Retired` means retired: ShowPosition:false fires for garage-bound cars before the session.
      if (driverData.Retired === true) {
        entry.retired = true;
        changed = true;
      } else if (driverData.Retired === false) {
        entry.retired = false;
        changed = true;
      }

      const sectors = driverData.Sectors;
      if (!sectors || typeof sectors !== "object") continue;

      for (const [sectorIdxStr, sectorData] of Object.entries(sectors)) {
        if (!sectorData || typeof sectorData !== "object") continue;

        const sIdx = parseInt(sectorIdxStr, 10);
        if (isNaN(sIdx) || sIdx < 0 || sIdx > 2) continue;

        const segKey = `segments_${sIdx + 1}`;
        const sectorKey = `sector_${sIdx + 1}`;

        if (sectorData.Value !== undefined) {
          const seconds = parseF1Time(sectorData.Value);
          if (seconds != null) {
            entry[sectorKey] = seconds;
            changed = true;
          }
        }

        const segs = sectorData.Segments;
        if (segs && typeof segs === "object") {
          if (!Array.isArray(entry[segKey])) entry[segKey] = [];

          for (const [segIdxStr, segData] of Object.entries(segs)) {
            const sj = parseInt(segIdxStr, 10);
            if (isNaN(sj)) continue;

            const status = segData?.Status;
            if (status !== undefined) {
              while (entry[segKey].length <= sj) entry[segKey].push(0);
              entry[segKey][sj] = status;
              changed = true;
            }
          }
        }
      }
    }

    if (changed && broadcastFn && currentStateRef) {
      broadcastFn("update", currentStateRef);
    }
  }

  function processTrackStatus(data) {
    if (!currentStateRef || !data) return;
    const flag = STATUS_TO_FLAG[String(data.Status)];
    if (flag) {
      currentStateRef.track_status = { flag };
      if (broadcastFn) broadcastFn("update", currentStateRef);
    }
  }

  function processExtrapolatedClock(data) {
    if (!currentStateRef || !data) return;
    const remaining = data.Remaining ?? data.remaining;
    const utc = feedIso(data.Utc ?? data.utc);
    const extrapolating = data.Extrapolating ?? data.extrapolating ?? true;
    if (remaining && utc) {
      currentStateRef.clock = { remaining, utc, extrapolating };
      if (broadcastFn) broadcastFn("update", currentStateRef);
    }
  }

  function processTimingStats(data) {
    if (!currentStateRef || !data?.Lines) return;

    let changed = false;

    for (const [driverNum, driverData] of Object.entries(data.Lines)) {
      if (!driverData || typeof driverData !== "object") continue;

      const num = String(driverNum);
      const entry = ensureTimingEntry(currentStateRef, num);

      const bestSectors = driverData.BestSectors;
      if (bestSectors && typeof bestSectors === "object") {
        for (const [sectorIdxStr, sectorData] of Object.entries(bestSectors)) {
          if (!sectorData || typeof sectorData !== "object") continue;
          const sIdx = parseInt(sectorIdxStr, 10);
          if (isNaN(sIdx) || sIdx < 0 || sIdx > 2) continue;
          const key = `best_sector_${sIdx + 1}`;
          if (sectorData.Value !== undefined) {
            const seconds = parseF1Time(sectorData.Value);
            if (seconds != null) {
              entry[key] = seconds;
              changed = true;
            }
          }
        }
      }
    }

    if (changed && broadcastFn && currentStateRef) {
      broadcastFn("update", currentStateRef);
    }
  }

  function processLapCount(data) {
    if (!currentStateRef || !data) return;
    const current = data.CurrentLap ?? data.currentLap;
    const total = data.TotalLaps ?? data.totalLaps;
    if (current != null || total != null) {
      if (!currentStateRef.lap_count)
        currentStateRef.lap_count = { current: 0, total: 0 };
      if (current != null) currentStateRef.lap_count.current = current;
      if (total != null) currentStateRef.lap_count.total = total;
      if (broadcastFn) broadcastFn("update", currentStateRef);
    }
  }

  // Deltas are sparse: merge field by field, never overwrite a value with an absent one.
  function processDriverList(data) {
    if (!currentStateRef || !data || typeof data !== "object") return;

    if (!currentStateRef.drivers) currentStateRef.drivers = {};
    let changed = false;

    for (const [driverNum, info] of Object.entries(data)) {
      if (!info || typeof info !== "object") continue;
      const num = String(driverNum);
      const existing = currentStateRef.drivers[num] || {
        driver_number: parseInt(num, 10),
        name_acronym: null,
        full_name: null,
        team_name: null,
        team_colour: null,
        headshot_url: null,
      };

      const merged = {
        ...existing,
        name_acronym: info.Tla ?? existing.name_acronym,
        full_name: info.FullName ?? existing.full_name,
        team_name: info.TeamName ?? existing.team_name,
        team_colour: info.TeamColour ?? existing.team_colour,
        // Fallback avatar for drivers without a local image. PublicIdRight first: HeadshotUrl is missing
        // or a silhouette for some drivers.
        headshot_url:
          headshotFromPublicId(info.PublicIdRight) ??
          info.HeadshotUrl ??
          existing.headshot_url ??
          null,
      };

      if (
        merged.name_acronym !== existing.name_acronym ||
        merged.full_name !== existing.full_name ||
        merged.team_name !== existing.team_name ||
        merged.team_colour !== existing.team_colour ||
        merged.headshot_url !== existing.headshot_url ||
        !currentStateRef.drivers[num]
      ) {
        currentStateRef.drivers[num] = merged;
        changed = true;
      }
    }

    if (changed && broadcastFn) broadcastFn("update", currentStateRef);
  }

  let f1SessionPath = "";

  let lastSessionInfo = null;
  let lastSessionStatus = "";
  let lastFinishedMs = null;

  function processSessionInfo(data) {
    if (data) lastSessionInfo = { ...(lastSessionInfo || {}), ...data };
    if (!currentStateRef || !data) return;
    const info = lastSessionInfo;
    const meeting = info.Meeting || {};
    const circuit = meeting.Circuit || {};
    const country = meeting.Country || {};

    const offsetMs = offsetToMs(lastSessionInfo?.GmtOffset);
    const toIso = (naive) => {
      const ms = feedDateToMs(naive, offsetMs);
      return ms == null ? null : new Date(ms + clockOffsetMs).toISOString();
    };
    const startIso = toIso(lastSessionInfo?.StartDate);
    const endIso = toIso(lastSessionInfo?.EndDate);
    const endDate = endIso ? new Date(endIso) : null;
    // date_end is hidden until 30 min after the end: a premature EndDate would flip isLive mid-session.
    const endIsPast =
      endDate && endDate < new Date(Date.now() - 30 * 60 * 1000);

    const type = info.Type || "Practice";
    const sessionType =
      type === "SprintShootout" || type === "SprintQualifying"
        ? "Sprint Shootout"
        : type;

    const previous = currentStateRef.session;
    currentStateRef.session = {
      session_key: info.Key,
      session_name: info.Name || sessionType,
      session_type: sessionType,
      circuit_key: circuit.Key,
      circuit_short_name: circuit.ShortName || meeting.Location,
      country_name: country.Name,
      country_code: country.Code,
      date_start: startIso,
      date_end: endIsPast ? endIso : null,
      location: meeting.Location,
      meeting_name: meeting.Name || meeting.Location,
      // SessionPart comes from TimingData/TopThree; a SessionInfo delta must not wipe it.
      qualifying_part:
        previous?.session_key === info.Key ? previous?.qualifying_part : undefined,
    };

    if (info.Path) f1SessionPath = info.Path;
    if (broadcastFn) broadcastFn("update", currentStateRef);
  }

  function processSessionData(data) {
    const status = latestSessionStatus(data);
    if (status) lastSessionStatus = status;
    const finished = latestFinishedMs(data);
    if (finished !== null && finished > (lastFinishedMs ?? 0)) lastFinishedMs = finished;
  }

  function processWeatherData(data) {
    if (!currentStateRef || !data) return;
    const num = (v) => {
      const n = parseFloat(v);
      return Number.isFinite(n) ? n : 0;
    };
    currentStateRef.weather = {
      air_temperature: num(data.AirTemp),
      track_temperature: num(data.TrackTemp),
      humidity: num(data.Humidity),
      pressure: num(data.Pressure),
      rainfall: data.Rainfall === "1" || data.Rainfall === 1 || data.Rainfall === true,
      wind_speed: num(data.WindSpeed),
      wind_direction: num(data.WindDirection),
    };
    if (broadcastFn) broadcastFn("update", currentStateRef);
  }

  function processTeamRadio(data) {
    if (!currentStateRef || !data?.Captures) return;
    if (!Array.isArray(currentStateRef.team_radio)) {
      currentStateRef.team_radio = [];
    }
    let added = false;
    for (const capture of Object.values(data.Captures)) {
      if (!capture || !capture.Path) continue;
      const url = `https://livetiming.formula1.com/static/${f1SessionPath}${capture.Path}`;
      if (currentStateRef.team_radio.some((r) => r.recording_url === url)) continue;
      currentStateRef.team_radio.push({
        date: feedIso(capture.Utc),
        driver_number: parseInt(capture.RacingNumber, 10) || null,
        recording_url: url,
      });
      added = true;
    }
    if (added) {
      if (currentStateRef.team_radio.length > 30) {
        currentStateRef.team_radio = currentStateRef.team_radio.slice(-30);
      }
      pruneStaleRadios(currentStateRef);
      enrichRadios(currentStateRef, broadcastFn);
      if (broadcastFn) broadcastFn("update", currentStateRef);
    }
  }

  let tyreCompoundSeen = false;
  function processTimingAppData(data) {
    if (!currentStateRef || !data?.Lines) return;
    let changed = false;
    for (const [driverNum, driverData] of Object.entries(data.Lines)) {
      if (!driverData || typeof driverData !== "object") continue;
      const num = String(driverNum);
      const entry = ensureTimingEntry(currentStateRef, num);

      if (driverData.GridPos !== undefined) {
        const grid = parseInt(driverData.GridPos, 10);
        entry.grid_position = grid > 0 ? grid : null;
        changed = true;
      }

      const stints = driverData.Stints;
      if (stints && typeof stints === "object") {
        for (const [stintIdxStr, stintData] of Object.entries(stints)) {
          if (!stintData || typeof stintData !== "object") continue;
          const stintNum = parseInt(stintIdxStr, 10);
          if (stintData.Compound != null) {
            if (!tyreCompoundSeen && verbose) {
              console.log("[signalr] TimingAppData delivering — tyre compounds active");
              tyreCompoundSeen = true;
            }
            entry.compound = String(stintData.Compound).toUpperCase();
            changed = true;
          }
          if (stintData.TotalLaps != null) {
            entry.tyre_age = parseInt(stintData.TotalLaps, 10) || 0;
            changed = true;
          }
          if (!isNaN(stintNum)) {
            // Stint keys are 0-indexed, so the highest index is the number of stops.
            entry.stint_number = stintNum + 1;
            entry.pit_count = stintNum;
            changed = true;
          }
        }
      }
    }
    if (changed && broadcastFn) broadcastFn("update", currentStateRef);
  }

  // Shape taken from FastF1, not yet seen on /signalrcore, hence the defensive parsing. Stops are merged:
  // a stop can arrive without its time and get it a message later.
  const pitStopSeries = new Map();

  function processPitStopSeries(data) {
    const pitTimes = data?.PitTimes;
    if (!currentStateRef || !pitTimes || typeof pitTimes !== "object") return;
    let changed = false;
    for (const [driverNum, stops] of Object.entries(pitTimes)) {
      if (!stops || typeof stops !== "object" || driverNum.startsWith("_")) continue;
      const num = String(driverNum);
      const merged = pitStopSeries.get(num) ?? {};
      for (const [idx, item] of Object.entries(stops)) {
        const stop = item?.PitStop ?? item;
        if (!stop || typeof stop !== "object" || idx.startsWith("_")) continue;
        merged[idx] = { ...merged[idx], ...stop };
      }
      pitStopSeries.set(num, merged);

      let newest = null;
      for (const stop of Object.values(merged)) {
        const duration = parseFloat(stop.PitStopTime);
        if (!Number.isFinite(duration) || duration <= 0) continue;
        const lap = parseInt(stop.Lap, 10);
        const lane = parseFloat(stop.PitLaneTime);
        const candidate = {
          duration,
          lap: Number.isFinite(lap) ? lap : null,
          lane: Number.isFinite(lane) ? lane : null,
        };
        if (!newest || (candidate.lap ?? -1) >= (newest.lap ?? -1)) newest = candidate;
      }
      if (!newest) continue;
      const entry = ensureTimingEntry(currentStateRef, num);
      const prev = entry.pit_stop;
      if (prev && prev.duration === newest.duration && prev.lap === newest.lap) continue;
      entry.pit_stop = newest;
      changed = true;
    }
    if (changed && broadcastFn) broadcastFn("update", currentStateRef);
  }

  function processDriverRaceInfo(data) {
    const lines = data?.Lines ?? data;
    if (!currentStateRef || !lines || typeof lines !== "object") return;
    const entries = Array.isArray(lines)
      ? lines.map((l) => [l?.RacingNumber, l])
      : Object.entries(lines);
    let changed = false;
    for (const [driverNum, line] of entries) {
      if (driverNum == null || String(driverNum).startsWith("_") || !line || typeof line !== "object") continue;
      const entry = ensureTimingEntry(currentStateRef, String(driverNum));
      if (typeof line.IsOut === "boolean" && entry.retired !== line.IsOut) {
        entry.retired = line.IsOut;
        changed = true;
      }
      if (typeof line.OvertakeState === "number" && entry.overtake_state !== line.OvertakeState) {
        entry.overtake_state = line.OvertakeState;
        changed = true;
      }
    }
    if (changed && broadcastFn) broadcastFn("update", currentStateRef);
  }

  function processRaceControlMessages(data) {
    if (!currentStateRef || !data?.Messages) return;
    if (!Array.isArray(currentStateRef.race_control_messages)) {
      currentStateRef.race_control_messages = [];
    }
    let added = false;
    for (const msg of Object.values(data.Messages)) {
      if (!msg || !msg.Message) continue;
      const mapped = {
        date: feedIso(msg.Utc),
        message: msg.Message,
        flag: msg.Flag || null,
        category: msg.Category || "Other",
        scope: msg.Scope || null,
        sector: msg.Sector != null ? msg.Sector : null,
        driver_number: msg.RacingNumber != null ? parseInt(msg.RacingNumber, 10) : null,
        lap_number: msg.Lap != null ? parseInt(msg.Lap, 10) : null,
      };
      const exists = currentStateRef.race_control_messages.some(
        (m) => m.date === mapped.date && m.message === mapped.message,
      );
      if (exists) continue;
      currentStateRef.race_control_messages.push(mapped);
      added = true;
    }
    if (added) {
      if (currentStateRef.race_control_messages.length > 50) {
        currentStateRef.race_control_messages =
          currentStateRef.race_control_messages.slice(-50);
      }
      if (broadcastFn) broadcastFn("update", currentStateRef);
    }
  }

  // Channels: 0 rpm, 2 speed, 3 gear, 4 throttle, 5 brake, 45 drs (absent on 2026 cars).
  let carDataMsgCount = 0;
  function processCarData(data) {
    if (!currentStateRef) return;

    let payload;
    try {
      const raw = typeof data === "string" ? data : JSON.stringify(data);
      const buf = Buffer.from(raw, "base64");
      const inflated = zlib.inflateRawSync(buf);
      payload = JSON.parse(inflated.toString("utf8"));
    } catch {
      payload = typeof data === "object" ? data : null;
    }
    if (!payload?.Entries) return;

    if (!currentStateRef.car_data) currentStateRef.car_data = {};
    let changed = false;

    if (carDataMsgCount === 0 && verbose) {
      console.log("[signalr] CarData.z delivering — telemetry active");
    }
    carDataMsgCount++;
    if (carDataMsgCount % 100 === 0 && verbose) {
      console.log(`[signalr] CarData.z: ${carDataMsgCount} messages received`);
    }

    for (const frame of payload.Entries) {
      const cars = frame?.Cars;
      if (!cars || typeof cars !== "object") continue;
      const date = feedIso(frame.Utc);
      for (const [num, car] of Object.entries(cars)) {
        const ch = car?.Channels;
        if (!ch || typeof ch !== "object") continue;
        currentStateRef.car_data[String(num)] = {
          rpm: ch["0"] ?? 0,
          speed: ch["2"] ?? 0,
          n_gear: ch["3"] ?? 0,
          throttle: ch["4"] ?? 0,
          brake: ch["5"] ?? 0,
          drs: ch["45"] ?? 0,
          date,
        };
        changed = true;
      }
    }

    if (changed && broadcastFn) broadcastFn("update", currentStateRef);
  }

  let positionMsgCount = 0;
  function processPosition(data) {
    if (!currentStateRef) return;

    let payload;
    try {
      const raw = typeof data === "string" ? data : JSON.stringify(data);
      const buf = Buffer.from(raw, "base64");
      const inflated = zlib.inflateRawSync(buf);
      payload = JSON.parse(inflated.toString("utf8"));
    } catch {
      payload = typeof data === "object" ? data : null;
    }

    if (!payload?.Position) return;

    if (positionMsgCount === 0 && verbose) {
      console.log("[signalr] Position.z delivering — car GPS active");
    }
    positionMsgCount++;
    if (positionMsgCount % 100 === 0 && verbose) {
      console.log(`[signalr] Position.z: ${positionMsgCount} messages received`);
    }

    // A message packs ~1 s of samples; applying them at once makes cars sprint and stall on the map,
    // so each frame is applied at its own timestamp offset.
    const frames = payload.Position.filter((f) => f?.Entries);
    if (!frames.length) return;
    const firstTs = Date.parse(frames[0].Timestamp);
    for (const frame of frames) {
      const ts = Date.parse(frame.Timestamp);
      const offset =
        Number.isFinite(firstTs) && Number.isFinite(ts)
          ? Math.min(Math.max(ts - firstTs, 0), 1500)
          : 0;
      if (offset === 0 || immediatePositions) {
        applyPositionFrame(frame);
      } else {
        const timer = setTimeout(() => {
          pendingPositionFrames.delete(timer);
          applyPositionFrame(frame);
        }, offset);
        pendingPositionFrames.add(timer);
      }
    }
  }

  const pendingPositionFrames = new Set();

  function clearPendingPositionFrames() {
    for (const timer of pendingPositionFrames) clearTimeout(timer);
    pendingPositionFrames.clear();
  }

  function applyPositionFrame(frame) {
    if (!currentStateRef || stopped) return;
    if (!currentStateRef.location) currentStateRef.location = {};
    let changed = false;
    const frameTs = Date.parse(toUtcISO(frame.Timestamp));
    const t = Number.isFinite(frameTs) ? frameTs + clockOffsetMs : Date.now();
    for (const [num, coords] of Object.entries(frame.Entries)) {
      if (coords?.X != null && coords?.Y != null) {
        currentStateRef.location[String(num)] = { x: coords.X, y: coords.Y, t };
        queueLocationFix(currentStateRef, String(num), coords.X, coords.Y, t);
        currentStateRef.locationSource = "signalr";
        changed = true;
      }
    }
    if (changed && broadcastFn) broadcastFn("update", currentStateRef);
  }

  function handleFeedMessage(topic, data, isSnapshot = false) {
    if (topic === "TimingData")           processTimingData(data, isSnapshot);
    else if (topic === "TimingStats")     processTimingStats(data);
    else if (topic === "TrackStatus")     processTrackStatus(data);
    else if (topic === "ExtrapolatedClock") processExtrapolatedClock(data);
    else if (topic === "LapCount")        processLapCount(data);
    else if (topic === "DriverList")      processDriverList(data);
    else if (topic === "SessionInfo")     processSessionInfo(data);
    else if (topic === "WeatherData")     processWeatherData(data);
    else if (topic === "TeamRadio")       processTeamRadio(data);
    else if (topic === "TimingAppData")   processTimingAppData(data);
    else if (topic === "RaceControlMessages") processRaceControlMessages(data);
    else if (topic === "Position.z")      processPosition(data);
    else if (topic === "CarData.z")       processCarData(data);
    else if (topic === "PitStopSeries")   processPitStopSeries(data);
    else if (topic === "DriverRaceInfo")  processDriverRaceInfo(data);
    else if (topic === "TopThree") {
      // Ignored in Race/Sprint, where a part would mislabel the session as Qualifying.
      const type = currentStateRef?.session?.session_type ?? "";
      if (!/^(race|sprint)$/i.test(type) &&
          applySessionPart(data?.SessionPart) && broadcastFn)
        broadcastFn("update", currentStateRef);
    }
    else if (topic === "SessionData")     processSessionData(data);
  }

  function handleSnapshot(result) {
    if (!result || typeof result !== "object") return;
    // SessionInfo first: TeamRadio needs its Path, and DriverList/TimingData read the session type.
    const order = ["SessionInfo", "DriverList"];
    const topics = Object.keys(result)
      .filter((t) => !t.startsWith("_"))
      .sort((a, b) => {
        const ia = order.indexOf(a);
        const ib = order.indexOf(b);
        return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
      });
    for (const topic of topics) {
      const data = result[topic];
      if (data && (typeof data === "object" || typeof data === "string")) {
        handleFeedMessage(topic, data, true);
      }
    }
  }

  return {
    handle: handleFeedMessage,
    handleSnapshot,
    liveness: () =>
      decideFeedLiveness(lastSessionInfo, lastSessionStatus, lastFinishedMs),
    setBroadcast(fn) {
      broadcastFn = fn;
    },
    setImmediatePositions(value) {
      immediatePositions = value;
    },
    stop() {
      stopped = true;
      clearPendingPositionFrames();
    },
  };
}

export function seedState(state) {
  if (!state.session) state.session = null;
  if (!state.drivers) state.drivers = {};
  if (!state.timing) state.timing = {};
  if (!state.location) state.location = {};
  if (!state.car_data) state.car_data = {};
  if (!state.lap_count) state.lap_count = { current: 0, total: 0 };
  if (!state.track_status) state.track_status = { flag: "GREEN" };
  if (!state.weather) state.weather = null;
  if (!state.race_control_messages) state.race_control_messages = [];
  if (!state.team_radio) state.team_radio = [];
}

export { decideFeedLiveness, latestSessionStatus, offsetToMs, feedDateToMs };
