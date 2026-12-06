/**
 * The SignalR message handlers: feed messages in, OpenF1-shaped state out.
 *
 * One processor per consumer. The live client owns one and a replay of a
 * recorded session owns another, so the same code applies a message whether it
 * just arrived or was recorded weeks ago — and the replay's SessionInfo never
 * leaks into the live client's idea of what is on air.
 *
 * Log tag: [signalr]
 */

import zlib from "zlib";
import {
  ensureTimingEntry,
  queueLocationFix,
  pruneStaleRadios,
  toUtcISO,
} from "./state-utils.js";
import { enrichRadios } from "./radio-transcriber.js";

// ── Helpers ─────────────────────────────────────────────────────────────────

/**
 * DriverList.PublicIdRight is a Cloudinary public id on media.formula1.com
 * ("common/f1/2026/haasf1team/rafcam01/2026haasf1teamrafcam01right").
 * c_thumb + g_face crops the portrait to a square around the face, which is
 * what the map avatar circle needs.
 */
function headshotFromPublicId(publicId) {
  if (typeof publicId !== "string" || !publicId.trim()) return null;
  return `https://media.formula1.com/image/upload/c_thumb,g_face,w_240,h_240/q_auto/${publicId.trim()}.png`;
}

/**
 * Parse an F1 lap/sector time string ("1:23.456" or "23.456") to seconds.
 * Returns null if the string is empty, zero, or unparseable.
 */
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

/**
 * Parse an F1 gap/interval string ("+1.151", "LAPPED", "+1 LAP", "") into the
 * shape the frontend's formatGap expects: null for the leader (empty diff),
 * a number of seconds for a numeric gap, or the raw string for lapped cars.
 */
function parseTimeDiff(value) {
  if (value == null) return null;
  const s = String(value).trim();
  if (!s) return null; // leader: TimeDiffToFastest is empty
  // Race: the leader's GapToLeader AND IntervalToPositionAhead both carry the
  // lap counter ("LAP 13"), not a gap. Verified on Las Vegas 2026 (P1 sends
  // gap="LAP 13", int="LAP 13"). Without this the leader's gap column showed
  // the lap number.
  if (/^lap\s*\d+$/i.test(s)) return null;
  // Lapped cars: the race feed writes "1 L" / "2 L"; normalise to the "+N LAP"
  // shape the frontend already parses (formatGap passes strings through and the
  // race sort keys off "LAP"). Quali sends "+1 LAP" / "LAPPED" already.
  const lapsDown = s.match(/^(\d+)\s*L$/i);
  if (lapsDown) {
    const n = parseInt(lapsDown[1], 10);
    return `+${n} LAP${n > 1 ? "S" : ""}`;
  }
  if (/lap/i.test(s)) return s; // "+1 LAP" / "LAPPED" — keep as string
  const num = parseFloat(s.replace(/^\+/, ""));
  return Number.isFinite(num) && num > 0 ? num : null;
}

/** TrackStatus.Status codes. The chequered flag is not one of them. */
const STATUS_TO_FLAG = {
  1: "GREEN",
  2: "YELLOW",
  4: "SC",
  5: "RED",
  6: "VSC",
  7: "VSC ENDING", // delta still active until AllClear
};

// ── Is a session actually on air? ────────────────────────────────────────────
// SessionData.StatusSeries carries the session's own status; SessionInfo
// carries the scheduled window in circuit-local time plus the offset to UTC.
// (OpenF1 can't answer this: its REST returns 401 while a session is live.)

// "Aborted" is a red flag — suspended, but very much on air.
const FEED_STATUS_LIVE = new Set(["Started", "Aborted", "Suspended"]);
// Deliberately NOT "Finished" or "Inactive": verified against Las Vegas
// Qualifying 2026, where the status goes Started → Finished → Inactive →
// Started again at every segment break. Only "Finalised" (and ArchiveStatus
// "Complete") mean the session itself is done.
const FEED_STATUS_OVER = new Set(["Finalised"]);
// The feed publishes the upcoming session before its scheduled start; being
// connected a few minutes early is what makes lights-out look instant.
const FEED_PRE_SESSION_MS = 5 * 60_000;
const FEED_POST_SESSION_MS = 30 * 60_000;
// A session whose own status still says it is running counts as live this long
// past its scheduled end: rain or red flags can push a session well beyond its
// slot (a race may run up to 3 h of total time). Past that, a "Started" is a
// status that never got closed, not a session.
const FEED_MAX_OVERRUN_MS = 3 * 60 * 60_000;
// The chequered flag: "Finished" marks the session (or, in Qualifying, a
// segment) as finished, so the newest one is when the session really ended.
// Not "Finalised" (results confirmed, ~6 min later) nor "Ends" (the feed
// closing the session, ~25 min later) — verified at Lusail FP3 2026:
// Finished 15:30:00, Finalised 15:36:37, Ends 15:55:00. Counting the grace
// from "Ends" held the finished session on screen until 16:25.
const FEED_STATUS_FINISHED = new Set(["Finished"]);

/** "-08:00:00" → -28_800_000. Returns 0 for anything unparseable. */
function offsetToMs(offset) {
  const m = typeof offset === "string" && offset.match(/^(-)?(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (!m) return 0;
  const magnitude = (+m[2] * 3600 + +m[3] * 60 + (+m[4] || 0)) * 1000;
  return m[1] ? -magnitude : magnitude;
}

/** SessionInfo dates are circuit-local and zone-less: UTC = local - GmtOffset. */
function feedDateToMs(naive, offsetMs) {
  if (!naive) return null;
  const ms = Date.parse(/[Z+]|-\d\d:\d\d$/.test(naive) ? naive : `${naive}Z`);
  return Number.isFinite(ms) ? ms - offsetMs : null;
}

/**
 * Newest SessionStatus in a SessionData payload. Snapshots deliver
 * StatusSeries as an array; deltas as an object keyed by index.
 */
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

/**
 * When the newest "Finished" in a SessionData payload happened
 * (UTC ms), or null. This is the session's *real* end, which is what the post-
 * session grace counts from: a session stretched 40 min by rain ends 40 min
 * after its scheduled EndDate. In Qualifying every segment break is a
 * "Finished" too, so the newest one is the end of Q3.
 */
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

/**
 * Tri-state: true / false / null when the feed did not say enough to tell.
 *
 * Order matters. "Finalised"/archived is the only unambiguous end-of-session
 * marker, and the feed keeps serving the last session's SessionInfo for hours
 * after it, so it wins outright. Otherwise the scheduled window decides — a
 * stale "Started" from a session that ended hours ago must not read as live —
 * and inside the window the status is what knows about a session that went
 * green early or is sitting under a red flag.
 */
function decideFeedLiveness(info, seriesStatus = "", finishedMs = null) {
  if (!info) return { live: null, over: false, reason: "no SessionInfo from the feed" };

  const offsetMs = offsetToMs(info.GmtOffset);
  const startMs = feedDateToMs(info.StartDate, offsetMs);
  const endMs = feedDateToMs(info.EndDate, offsetMs);
  const now = Date.now();
  const name = info.Name || info.Type || "session";
  // SessionInfo.SessionStatus is session-level; StatusSeries also tracks
  // segment boundaries, so it is only ever trusted to say "live".
  const status = info.SessionStatus || "";

  // `over` is the only *authoritative* end marker: F1 finalises a session when
  // it is really done, so it is safe to act on immediately. A session merely
  // outside its scheduled window is not — a red flag can push a race well past
  // its planned end, and it is still on air.
  const archived = info.ArchiveStatus?.Status === "Complete";
  if (FEED_STATUS_OVER.has(status) || archived) {
    return {
      live: false,
      over: true,
      // When the session really ended (newest "Finished" in SessionData),
      // falling back to the scheduled end. The idle supervisor keeps a
      // just-finished session (final classification, last radios) on screen
      // for a while counted from here.
      endMs: finishedMs ?? endMs,
      reason: `${name} is over (${archived ? "archived" : `status=${status}`})`,
    };
  }

  const inWindow =
    startMs !== null && endMs !== null
      ? now >= startMs - FEED_PRE_SESSION_MS && now <= endMs + FEED_POST_SESSION_MS
      : null;

  // A session still running past its slot (rain, red flags) says so itself.
  // Before the window check, or an overrun would read as "nothing on air".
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


/**
 * @param {object}   opts
 * @param {object}   opts.state      shared state, mutated in place
 * @param {Function} [opts.broadcast] broadcastSSE(event, data); null = silent
 * @param {number}   [opts.clockOffsetMs] added to every absolute instant the
 *   feed carries. A replay passes (now - recorded time) so the recording
 *   happens "now": the session clock, GPS playback and isLive all compare
 *   those instants against the present.
 * @param {boolean}  [opts.immediatePositions] apply each Position.z frame at
 *   once instead of spreading the batch over its own timestamps (seek).
 * @param {boolean}  [opts.verbose] log first-delivery / progress lines.
 */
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

  /** toUtcISO, shifted by clockOffsetMs. */
  const feedIso = (value) => {
    const iso = toUtcISO(value);
    if (!clockOffsetMs || typeof iso !== "string") return iso;
    const ms = Date.parse(iso);
    return Number.isFinite(ms) ? new Date(ms + clockOffsetMs).toISOString() : iso;
  };

  // ── Message handlers ─────────────────────────────────────────────────────────

  /**
   * Qualifying segment from a SessionPart value — 1=Q1/SQ1, 2=Q2/SQ2, 3=Q3/SQ3.
   *
   * Fed from two topics. TimingData used to carry SessionPart at its top level,
   * but in 2026 it doesn't (Lusail Qualifying: not in the snapshot nor in any
   * delta); TopThree does. Without it the header showed only "Qualifying" and
   * the elimination zone (which needs the part) never turned red.
   *
   * Returns true when the state changed.
   */
  function applySessionPart(rawPart) {
    if (rawPart == null || !currentStateRef?.session) return false;
    const part = parseInt(rawPart, 10);
    if (isNaN(part) || part < 1) return false;
    const prevPart = currentStateRef.session.qualifying_part ?? 0;
    if (part === prevPart) return false;
    currentStateRef.session.qualifying_part = part;
    // SessionPart only arrives in Qualifying/Sprint Qualifying. If the stored
    // session name is from a prior session (e.g. "Practice 3"), correct it now
    // so the frontend doesn't show "Practice 3 · Q2".
    const storedType = (currentStateRef.session.session_type ?? "").toLowerCase();
    if (!storedType.includes("qualifying")) {
      const oldName = currentStateRef.session.session_name;
      currentStateRef.session.session_type = "Qualifying";
      currentStateRef.session.session_name = "Qualifying";
      console.log(
        `[signalr] SessionPart received but session was "${oldName}" — corrected to Qualifying`,
      );
    }
    // When advancing to a new qualifying segment, wipe all per-lap timing so
    // stale Q1/Q2 times don't bleed into the new segment's leaderboard. Not on
    // the first part we learn of (prevPart 0): connecting mid-segment, TopThree's
    // snapshot can land after TimingData's and would erase the current times.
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
      // Also clear the CHEQUERED flag — the end-of-segment flag must not
      // persist into the next segment while waiting for SignalR's GREEN update.
      currentStateRef.track_status = { flag: "GREEN" };
      console.log(
        `[signalr] Qualifying part advanced to Q${part} — timing data and track status cleared`,
      );
    }
    return true;
  }

  /**
   * Apply a TimingData message. Deltas carry only the fields that changed, so
   * every value is merged into the existing entry, never replaced wholesale.
   *
   * @param {boolean} isSnapshot  true for the Subscribe snapshot. Snapshots are
   *   authoritative: an absent InPit there means the car is NOT in the pit lane.
   */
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

      // Gap to leader and interval to the car ahead. The feed uses DIFFERENT
      // field names per session type (verified live at Las Vegas 2026):
      //   Practice/Quali: TimeDiffToFastest / TimeDiffToPositionAhead (strings)
      //   Race/Sprint:    GapToLeader (string) / IntervalToPositionAhead
      //                   ({ Value, Catching } — deltas may carry only Catching)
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
      // Only Value carries the gap; an incremental { Catching: true } must not
      // wipe the interval.
      if (driverData.IntervalToPositionAhead?.Value !== undefined) {
        entry.interval = parseTimeDiff(driverData.IntervalToPositionAhead.Value);
        changed = true;
      }

      // Current lap number. NOTE: `Line` is NOT the pit-stop count — in TimingData
      // it holds the driver's position in the timing tower (equals `Position`),
      // so it must not be written to pit_count (that showed "PIT <position>").
      if (driverData.NumberOfLaps != null) {
        const laps = parseInt(String(driverData.NumberOfLaps), 10);
        if (!isNaN(laps)) {
          // The out lap ends when the lap counter moves past the lap the car
          // left the pits on. Nothing in the feed says "out lap over" (PitOut
          // goes false ~30 s after the exit, mid-lap), and InPit only clears it on
          // the next stop — so without this the OUT badge stayed lit through
          // every flying lap after a stop. A stale flag with no recorded start
          // (reconnect snapshot) also ends on the next lap.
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

      // InPit / PitOut. In a delta an absent InPit means "no change"; in the
      // snapshot it means "not in the pit" — otherwise an InPit:false missed
      // during a disconnect would leave the car in the pit lane for good.
      if (driverData.InPit === true) {
        entry.in_pit = true;
        entry.is_pit_out_lap = false; // entering pit again cancels any prior pit-out state
        changed = true;
      } else if (driverData.InPit === false || driverData.PitOut === true) {
        entry.in_pit = false;
        if (driverData.PitOut === true) {
          // Driver just exited the pit — show OUT badge immediately, until the
          // lap counter moves on (see NumberOfLaps above).
          entry.is_pit_out_lap = true;
          entry.pit_out_from_lap = entry.lap_number ?? 0;
        }
        changed = true;
      } else if (isSnapshot && entry.in_pit) {
        // Snapshot is authoritative: car not shown as InPit:true → must be on track.
        entry.in_pit = false;
        changed = true;
      }

      // BestLapTime / LastLapTime — authoritative source for qualifying best/last laps.
      // SignalR resets these between Q1/Q2/Q3, so the snapshot correctly reflects
      // the current part's state.
      if (driverData.BestLapTime !== undefined) {
        const seconds = parseF1Time(driverData.BestLapTime?.Value);
        entry.best_lap = seconds; // null when Value is "" (no time set this part)
        changed = true;
      }
      if (driverData.LastLapTime !== undefined) {
        const seconds = parseF1Time(driverData.LastLapTime?.Value);
        // Reject values >=150s — SignalR sometimes sends elapsed session time
        // (e.g. "21:56.685" or "9:24.xxx") instead of a real lap time for drivers
        // who haven't completed a lap in the current qualifying part yet. A real
        // F1 lap never exceeds ~2:30 (150s), and replay.js uses the same bound to
        // decide what counts as a timed lap.
        if (seconds != null && seconds < 150) {
          entry.last_lap = seconds;
        } else {
          entry.last_lap = null;
        }
        changed = true;
      }

      // KnockedOut — driver eliminated from qualifying (Q1/Q2 cutoff).
      // SignalR sets this to true once the segment ends and the driver didn't advance.
      if (driverData.KnockedOut === true) {
        entry.knocked_out = true;
        changed = true;
      } else if (driverData.KnockedOut === false) {
        entry.knocked_out = false;
        changed = true;
      }

      // Retired — driver has stopped/retired from the race.
      // NOTE: `Retired` is the authoritative retirement flag. We do NOT infer
      // retirement from `ShowPosition:false` — F1 sets ShowPosition:false for
      // garage-bound cars in the pre-session snapshot, which would mark the whole
      // grid as retired at session start (dimmed table + cars pulled off the map).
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

        const sIdx = parseInt(sectorIdxStr, 10); // 0, 1, or 2
        if (isNaN(sIdx) || sIdx < 0 || sIdx > 2) continue;

        const segKey = `segments_${sIdx + 1}`; // segments_1 / _2 / _3
        const sectorKey = `sector_${sIdx + 1}`; // sector_1   / _2 / _3

        // Completed sector time (e.g. "25.123") — present when the sector finishes
        if (sectorData.Value !== undefined) {
          const seconds = parseF1Time(sectorData.Value);
          if (seconds != null) {
            entry[sectorKey] = seconds;
            changed = true;
          }
        }

        // Individual segment status updates — sparse, only changed segments present
        const segs = sectorData.Segments;
        if (segs && typeof segs === "object") {
          if (!Array.isArray(entry[segKey])) entry[segKey] = [];

          for (const [segIdxStr, segData] of Object.entries(segs)) {
            const sj = parseInt(segIdxStr, 10);
            if (isNaN(sj)) continue;

            const status = segData?.Status;
            if (status !== undefined) {
              // Grow the array if needed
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

  /**
   * ExtrapolatedClock — session time remaining.
   * Format: { Utc: "2026-05-22T14:23:45Z", Remaining: "0:18:32", Extrapolating: true }
   */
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

  /**
   * TimingStats — personal best sector times per driver.
   * Lines[num].BestSectors[0/1/2].Value contains the driver's best time for that sector.
   */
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
          const sIdx = parseInt(sectorIdxStr, 10); // 0, 1, or 2
          if (isNaN(sIdx) || sIdx < 0 || sIdx > 2) continue;
          const key = `best_sector_${sIdx + 1}`; // best_sector_1/2/3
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

  /**
   * LapCount — current and total laps for Race/Sprint sessions.
   * Format: { CurrentLap: 24, TotalLaps: 68 }
   */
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

  /**
   * DriverList — driver info keyed by racing number.
   * Format: { "1": { Tla, FullName, TeamName, TeamColour, ... }, "_kf": true }
   * Updates can be sparse (only changed fields present), so merge field-by-field
   * and never overwrite an existing value with an absent one. TeamColour is a
   * hex string without "#", same format as OpenF1's team_colour.
   */
  function processDriverList(data) {
    if (!currentStateRef || !data || typeof data !== "object") return;

    if (!currentStateRef.drivers) currentStateRef.drivers = {};
    let changed = false;

    for (const [driverNum, info] of Object.entries(data)) {
      if (!info || typeof info !== "object") continue; // skips "_kf" flag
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
        // Official headshot on the F1 media CDN: the map falls back to it when
        // there is no local /drivers/<TLA>.png (rookies, reserve drivers).
        // PublicIdRight first: HeadshotUrl is missing for some drivers (CAM,
        // Lusail 2026) and, when present, only resolves to a silhouette for them.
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

  /**
   * SessionInfo — session + meeting metadata, mapped onto the OpenF1Session
   * shape the frontend consumes.
   *
   * Format: { Key, Type, Number, Name, StartDate, EndDate, GmtOffset, Path,
   *           Meeting: { Key, Name, Location, Country: {Key, Code, Name},
   *                      Circuit: { Key, ShortName } }, SessionStatus, ... }
   */
  let f1SessionPath = "";

  // What the feed itself says is on air, kept raw so the liveness check below can
  // reason about it. `currentState.session` is not enough: it deliberately hides
  // `date_end` until 30 min after the session, which is exactly the signal needed
  // here. SessionInfo deltas are partial, so they get merged, not replaced.
  let lastSessionInfo = null;
  let lastSessionStatus = "";
  // UTC ms of the newest "Finished" (chequered flag) in SessionData — see latestFinishedMs().
  let lastFinishedMs = null;

  function processSessionInfo(data) {
    if (data) lastSessionInfo = { ...(lastSessionInfo || {}), ...data };
    if (!currentStateRef || !data) return;
    // Deltas can be partial: read every field from the merged copy.
    const info = lastSessionInfo;
    const meeting = info.Meeting || {};
    const circuit = meeting.Circuit || {};
    const country = meeting.Country || {};

    // StartDate/EndDate are circuit-local and zone-less ("2026-11-27T20:00:00"
    // is 20:00 in Lusail = 17:00Z); read raw they'd be taken as the machine's
    // local time. The offset can come in an earlier partial SessionInfo, hence
    // the merged copy.
    const offsetMs = offsetToMs(lastSessionInfo?.GmtOffset);
    const toIso = (naive) => {
      const ms = feedDateToMs(naive, offsetMs);
      return ms == null ? null : new Date(ms + clockOffsetMs).toISOString();
    };
    const startIso = toIso(lastSessionInfo?.StartDate);
    const endIso = toIso(lastSessionInfo?.EndDate);
    const endDate = endIso ? new Date(endIso) : null;
    // Only expose date_end once the session is >30 min past it: a premature
    // EndDate would flip isLive to false mid-session and dump every car to the
    // pit lane.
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
      // SessionPart comes from TimingData/TopThree, not from here: a
      // SessionInfo delta (one per status change) must not wipe it.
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

  /**
   * WeatherData — live weather. Maps F1 field names onto the OpenF1 weather shape.
   * Values arrive as strings ("24.5", "0"), so coerce to numbers.
   */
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

  /**
   * TeamRadio — live team radio clip metadata. Builds the full static media URL
   * from the session Path + clip Path, matching the "full URL" the frontend
   * expects from OpenF1's recording_url.
   */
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
      // Attaches any cached transcript right away and queues the new clips;
      // the text lands on a later frame when the model answers.
      enrichRadios(currentStateRef, broadcastFn);
      if (broadcastFn) broadcastFn("update", currentStateRef);
    }
  }

  /**
   * TimingAppData — real-time tyre compound + stint info. F1 sends
   * Lines[num].Stints[stintNum] = { Compound, TotalLaps, StartLaps, New }.
   * Same shape as OpenF1 v1/stints: compound, tyre age (TotalLaps), stint number.
   */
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
            // Stint keys are 0-indexed, so the highest stint index equals the
            // number of completed pit stops (stint 0 = fresh tyres, stint 4 = 4
            // stops). OpenF1 reports stint_number 1-indexed, so shift by one.
            entry.stint_number = stintNum + 1;
            entry.pit_count = stintNum;
            changed = true;
          }
        }
      }
    }
    if (changed && broadcastFn) broadcastFn("update", currentStateRef);
  }

  /**
   * PitStopSeries — the stop itself: stationary time (`PitStopTime`, the 2–3 s
   * the crew takes) plus the whole pit lane transit (`PitLaneTime`). Race/Sprint
   * only — it never arrived in Practice (Lusail FP3 2026).
   *
   * Shape (FastF1 / undercutf1; NOT yet verified against /signalrcore, so the
   * parsing is defensive): `PitTimes[num]` is a list of stops — an array in the
   * snapshot, an object keyed by stop index in deltas — each
   * `{ Timestamp, PitStop: { RacingNumber, PitStopTime, PitLaneTime, Lap } }`.
   *
   * Only the newest stop per driver is kept, in `pit_stop`. The client shows it
   * for a few seconds when it *changes*, so a reconnect snapshot that resends
   * the same stop must not look like a new one.
   *
   * PitLaneTimeCollection is still recorded but not used: it is the lane transit
   * only (20–30 s, minutes for a garage stay in Practice), not the stop.
   */
  // Merged PitStopSeries per driver: num → stop index → { PitStopTime, PitLaneTime, Lap }.
  // Deltas may carry only the fields that changed (a stop can land without its
  // time and get it a message later), so stops are merged, never replaced.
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

  /**
   * RaceControlMessages — real-time flags/penalties. Maps onto the OpenF1
   * race_control_messages shape (date, message, flag, category, scope, sector,
   * driver_number, lap_number).
   */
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

  /**
   * CarData.z — compressed car telemetry (~4 Hz per car). Payload is a
   * base64-encoded, raw-deflate-compressed JSON string. Decoded format:
   *   { Entries: [ { Utc, Cars: { "<num>": { Channels: {
   *       "0": rpm, "2": speed, "3": gear, "4": throttle, "5": brake, "45": drs
   *   } } } } ] }
   * 2026 cars publish no channel "45" (DRS was replaced by Active Aero), so drs
   * defaults to 0.
   */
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

  /**
   * Position.z — compressed car x/y positions (~4 Hz for all cars).
   * Payload is a base64-encoded, raw-deflate-compressed JSON string.
   * Decoded format: { Position: [{ Timestamp: "...", Entries: { "1": { X, Y, Z }, ... } }] }
   * Requires F1 TV Pro entitlement; with Access the server returns completion but 0 messages.
   */
  let positionMsgCount = 0;
  function processPosition(data) {
    if (!currentStateRef) return;

    let payload;
    try {
      // Data arrives as a base64 string (compressed); objects are also possible in snapshots.
      const raw = typeof data === "string" ? data : JSON.stringify(data);
      const buf = Buffer.from(raw, "base64");
      const inflated = zlib.inflateRawSync(buf);
      payload = JSON.parse(inflated.toString("utf8"));
    } catch {
      // Not all frames are compressed — some are plain JSON objects (snapshot).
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

    // Each message packs ~1s of samples (3-5 frames, ~250ms apart). Applying
    // them at once collapses to the last frame and cars sprint-and-stall on the
    // map, so each frame is applied at its own timestamp offset (~4 Hz, <1s of
    // extra latency).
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
    // The frame's own timestamp travels with the fix so the client can play it
    // back on the data's clock instead of guessing from arrival time.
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
      // Only SessionPart: the podium lines duplicate TimingData. Ignored in a
      // Race/Sprint, where a part would mislabel the session as Qualifying.
      const type = currentStateRef?.session?.session_type ?? "";
      if (!/^(race|sprint)$/i.test(type) &&
          applySessionPart(data?.SessionPart) && broadcastFn)
        broadcastFn("update", currentStateRef);
    }
    // SessionData stays out of the SSE state (the frontend derives liveness from
    // session.date_end, which SessionInfo covers), but its status series is what
    // getFeedLiveness() reads to tell a quiet live session from a dead feed.
    else if (topic === "SessionData")     processSessionData(data);
  }


  /** Apply a whole Subscribe snapshot (topic → data), as the live client does. */
  function handleSnapshot(result) {
    if (!result || typeof result !== "object") return;
    // SessionInfo first: TeamRadio needs its Path, and DriverList/TimingData
    // read the session type.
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
    /** What this processor's SessionInfo/SessionData say is on air. */
    liveness: () =>
      decideFeedLiveness(lastSessionInfo, lastSessionStatus, lastFinishedMs),
    setBroadcast(fn) {
      broadcastFn = fn;
    },
    setImmediatePositions(value) {
      immediatePositions = value;
    },
    /** Cancel pending GPS frames; nothing applies after this. */
    stop() {
      stopped = true;
      clearPendingPositionFrames();
    },
  };
}

/** Empty containers a fresh session starts from (no-ops when present). */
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
