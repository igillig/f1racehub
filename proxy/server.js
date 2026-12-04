import "dotenv/config";
import http from "http";
import {
  startReplay,
  stopReplay,
  isReplayRunning,
  isReplayUsingDB,
  getReplayStatus,
  seekReplay,
  getReplaySource,
  replayHasNewerSource,
  recordingReplayNote,
} from "./replay.js";
import { backfillRecordingSnapshots } from "./recordings.js";
import { hasF1Credentials, f1AuthStatus } from "./f1-auth.js";
import {
  ensureLatestSessionArchived,
  isArchiveDownloading,
} from "./session-downloader.js";
import {
  listSessions,
  countRadioTranscripts,
  readOpenF1Cache,
  readOpenF1CacheNewestForPath,
  writeOpenF1Cache,
  pruneOpenF1Cache,
  listRecordings,
  pruneRecordings,
  trimRecordingTails,
  flushSignalREvents,
} from "./session-store.js";
import {
  isTranscriptionEnabled,
  resetTranscriptionCache,
} from "./radio-transcriber.js";
import { getCircuitMap } from "./circuit-map.js";
import {
  startSignalR,
  stopSignalR,
  isSignalRRunning,
  isSignalRActive,
  getFeedLiveness,
  probeLiveSession,
  getRawSignalRDebug,
  RECORD_AFTER_FINAL_MS,
} from "./signalr-client.js";
import { createStreamBuffer, MAX_DELAY_MS } from "./stream-buffer.js";

const PORT = process.env.PORT || 4000;

// Mode: "auto" | "signalr" | "replay".
// The official F1 SignalR feed is the only live source. "auto" and "signalr"
// are the same thing: start the feed if there are F1 credentials, and
// let the idle supervisor drop to replay when nothing is on air. OpenF1 is
// only used through its FREE REST tier (replay archive, calendar, standings).
// The old "mqtt" / "openf1" / "live-polling" modes were removed with the paid
// OpenF1 tier; they are read as "auto".
const LEGACY_MODES = new Set(["mqtt", "openf1", "live-polling"]);
const PROXY_MODE = process.env.PROXY_MODE || "auto";

// The one shared state every source mutates in place (OpenF1-shaped).
let currentState = {};
// Map<clientId, Set<res>> — clientId identifies a browser (localStorage), so
// multiple tabs share one id. Each tab gets its own connection in the Set;
// unique viewers = number of clientIds. Never kill an existing connection on
// reconnect: two tabs with the same id would terminate each other in a loop.
let sseClients = new Map();
// Map<clientId, lastSeenMs> — landing page viewers tracked via /health ping
const LANDING_TTL_MS = 35000; // 15s poll + buffer
const landingViewers = new Map();
function pruneLandingViewers() {
  const cutoff = Date.now() - LANDING_TTL_MS;
  for (const [id, ts] of landingViewers) {
    if (ts < cutoff) landingViewers.delete(id);
  }
}

// Read-through cache for the OpenF1 REST passthrough, keyed by path+query.
// Absorbs landing-page polling from many viewers and, more importantly, keeps
// the last good body around to serve when OpenF1 is down. Backed by SQLite
// (openf1_cache) so a proxy restart doesn't start out with nothing to serve.
const openf1Cache = new Map();
const OPENF1_FRESH_MS = 30_000;

// Endpoints whose query is a date range the client re-filters anyway, so the
// newest stored body of the endpoint is a usable fallback even when its query
// string differs. The landing's key rolls over at midnight
// (`date_start>=<yesterday>`), which would otherwise orphan the stored body
// exactly when OpenF1 being down matters most. championship_* is excluded on
// purpose: it is keyed to a meeting, and serving another meeting's standings
// would be wrong rather than merely stale.
const OPENF1_QUERY_AGNOSTIC = new Set(["/api/sessions", "/api/meetings"]);

/** Last good body for a request: memory first, then SQLite. */
function lookupOpenF1Cache(cacheKey, pathname) {
  const hot = openf1Cache.get(cacheKey);
  if (hot) return hot;
  try {
    const row =
      readOpenF1Cache(cacheKey) ||
      (OPENF1_QUERY_AGNOSTIC.has(pathname)
        ? readOpenF1CacheNewestForPath(pathname)
        : null);
    if (row) {
      // Warm the hot map so a restart pays one SQLite read, not one per request.
      openf1Cache.set(cacheKey, { body: row.body, ts: row.ts });
      return { body: row.body, ts: row.ts };
    }
  } catch (err) {
    console.warn(`[proxy] OpenF1 cache read failed: ${err.message}`);
  }
  return null;
}

function storeOpenF1Cache(cacheKey, pathname, body) {
  openf1Cache.set(cacheKey, { body, ts: Date.now() });
  try {
    writeOpenF1Cache(cacheKey, pathname, body);
  } catch (err) {
    // A cache write must never fail the response it came from.
    console.warn(`[proxy] OpenF1 cache write failed: ${err.message}`);
  }
}

// ── SSE delivery ──────────────────────────────────────────────────────────────
//   1. Coalesce. Sources only mark the state dirty; one timer flushes at 10 Hz.
//   2. Deltas. A frame carries only the keys that changed since the last one,
//      and inside `timing` only the drivers that changed. Safe without
//      sequence numbers: SSE runs over TCP, so a client can only fall out of
//      sync through a frame skipped here (`_needsFull` resends everything) or
//      a dropped connection (EventSource reconnects into a fresh `initial`).
//   3. Skip, don't queue. A client whose socket holds MAX_PENDING_BYTES loses
//      the frame and resyncs with the full state on the next one it accepts,
//      instead of drifting further behind for the rest of the session.
// See PERFORMANCE.md for the measurements behind each one.

const BROADCAST_INTERVAL_MS = 100; // 10 Hz
let lastSent = {}; // key -> last serialised value
let lastSentTiming = {}; // driver number -> last serialised timing entry

function resetChangeTracking() {
  lastSent = {};
  lastSentTiming = {};
}

// Skip frames for a client holding more than this much unflushed data. Node's
// default highWaterMark (16 KB) is useless as a signal here — a single frame
// exceeds it, so write() reports congestion even on a healthy connection.
const MAX_PENDING_BYTES = 256 * 1024;
// Past this the socket is not coming back. Drop it and let the browser's
// EventSource reconnect into a fresh snapshot.
const KILL_PENDING_BYTES = 4 * 1024 * 1024;

let updatePending = false;
const delivery = { sent: 0, skipped: 0, dropped: 0, resyncs: 0 };

// When a source last handed us something to send (not keepalives).
let lastBroadcastAt = Date.now();

// Rolling window of everything broadcast, so a viewer can join the stream
// behind live without being shown the present first. See stream-buffer.js.
const streamBuffer = createStreamBuffer();

// Every frame carries the proxy's clock in the SSE `id:` field. A viewer
// running the stream behind live needs it twice: to know when a frame is due,
// and to measure how far their own clock sits from this one.
function sseFrame(event, data, ts = Date.now()) {
  return `id: ${ts}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

// Write one frame honouring backpressure. Returns false if it was not written.
function writeFrame(client, frame) {
  if (client.writableEnded || client.destroyed) return false;
  const pending = client.writableLength;
  if (pending > KILL_PENDING_BYTES) {
    delivery.dropped++;
    console.warn(
      `[proxy-sse] Dropping client — ${(pending / 1048576).toFixed(1)} MB unflushed`,
    );
    client.destroy();
    return false;
  }
  if (pending > MAX_PENDING_BYTES) {
    client._needsFull = true;
    delivery.skipped++;
    return false;
  }
  try {
    client.write(frame);
  } catch (err) {
    return false;
  }
  delivery.sent++;
  return true;
}

function flushUpdate() {
  updatePending = false;
  // No early return when nobody is connected: the delay buffer is a viewer
  // that never disconnects, and it has to be warm before the first real one
  // arrives or that viewer has nothing to join behind.
  const ts = Date.now();

  // Lean frame: only what differs from what we last put on the wire.
  const lean = {};
  for (const [key, value] of Object.entries(currentState)) {
    // `timing` gets per-driver granularity — it is the bulk of the payload and
    // a single driver crossing a sector used to resend all 22.
    if (key === "timing" && value && typeof value === "object") {
      const changed = {};
      for (const [num, entry] of Object.entries(value)) {
        const serialised = JSON.stringify(entry);
        if (lastSentTiming[num] === serialised) continue;
        lastSentTiming[num] = serialised;
        changed[num] = entry;
      }
      if (Object.keys(changed).length > 0) lean.timing = changed;
      continue;
    }

    const serialised = JSON.stringify(value);
    if (lastSent[key] === serialised) continue;
    lastSent[key] = serialised;
    lean[key] = value;
  }

  // Nothing moved since the last frame — say nothing.
  if (Object.keys(lean).length === 0) {
    drainLocationFixes();
    return;
  }

  const leanFrame = sseFrame("update", lean, ts);
  streamBuffer.record(leanFrame, ts);
  let fullFrame = null; // built only if some client fell behind

  for (const [clientId, connections] of sseClients) {
    for (const client of connections) {
      if (client._needsFull) {
        // This client missed at least one frame, so an occasional key we have
        // already marked as sent may never have reached it. Send everything.
        // Stamped with this frame's time like any other, which is what lets a
        // delayed viewer queue the resync instead of jumping to the present.
        if (fullFrame === null)
          fullFrame = sseFrame("update", currentState, ts);
        if (writeFrame(client, fullFrame)) {
          client._needsFull = false;
          delivery.resyncs++;
        }
      } else {
        writeFrame(client, leanFrame);
      }
      if (client.destroyed || client.writableEnded) connections.delete(client);
    }
    if (connections.size === 0) sseClients.delete(clientId);
  }

  drainLocationFixes();

  // Taken after the frame for this timestamp — and after the GPS queue is
  // drained — so the snapshot and the frames replayed on top of it never carry
  // the same data twice.
  if (streamBuffer.snapshotDue(ts)) {
    streamBuffer.recordSnapshot(sseFrame("initial", currentState, ts), ts);
  }
}

// GPS fixes are a delivery queue, not state: once a frame carries them they are
// gone. `location` still holds each driver's newest fix for everything else.
// Nothing drains while no client is connected, which is why queueLocationFix
// caps each queue.
function drainLocationFixes() {
  if (!currentState.location_fixes) return;
  for (const num of Object.keys(currentState.location_fixes)) {
    delete currentState.location_fixes[num];
  }
}

setInterval(() => {
  if (updatePending) flushUpdate();
}, BROADCAST_INTERVAL_MS).unref();

// Worst per-client backlog right now, in KB — surfaced on /health.
function maxPendingKB() {
  let worst = 0;
  for (const connections of sseClients.values()) {
    for (const client of connections) {
      if (client.writableLength > worst) worst = client.writableLength;
    }
  }
  return Math.round(worst / 1024);
}

// Report congestion, but only when there is something new to say.
let lastReported = { skipped: 0, dropped: 0 };
setInterval(() => {
  if (
    delivery.skipped === lastReported.skipped &&
    delivery.dropped === lastReported.dropped
  )
    return;
  console.warn(
    `[proxy-sse] Congestion: ${delivery.skipped - lastReported.skipped} frames skipped, ` +
      `${delivery.dropped - lastReported.dropped} clients dropped in the last 10s ` +
      `(${sseClients.size} viewers, ${delivery.resyncs} resyncs total)`,
  );
  lastReported = { skipped: delivery.skipped, dropped: delivery.dropped };
}, 10_000).unref();

// Broadcast to all SSE clients. "update" is coalesced; control events go out
// immediately and are never skipped — a client that misses a reset would keep
// showing the previous session.
function broadcastSSE(event, data) {
  // Any call here means a source produced something. The idle supervisor reads
  // it to tell a live source that is working from one that is merely connected.
  lastBroadcastAt = Date.now();

  if (event === "update") {
    // The flush reads currentState directly (every source mutates it in place),
    // so the payload passed here is redundant.
    updatePending = true;
    return;
  }

  updatePending = false; // superseded by the frame below
  resetChangeTracking(); // next update must carry everything again

  const ts = Date.now();
  const frame = sseFrame(event, data, ts);
  // Recorded like any other frame, never cleared: a viewer running a minute
  // behind still has the end of the previous session on screen and has to be
  // told about the reset when it reaches them, not when it happens.
  streamBuffer.record(frame, ts);
  for (const [clientId, connections] of sseClients) {
    for (const client of connections) {
      try {
        client.write(frame);
        client._needsFull = false;
      } catch (err) {
        connections.delete(client);
      }
    }
    if (connections.size === 0) sseClients.delete(clientId);
  }
}

// ── Retirement inference ──────────────────────────────────────────────────────
// SignalR's Retired field only comes as a delta, so a proxy restarted mid-race
// never learns about drivers who retired before it. Inferred (Race/Sprint
// only) when BOTH hold: no gap and no interval, and >3 laps behind the leader.
// The lap gap alone fires on drivers whose lap data simply didn't load.
function inferRetiredDrivers() {
  if (!currentState.timing) return;
  const sessionType = currentState.session?.session_type;
  if (sessionType !== "Race" && sessionType !== "Sprint") return;

  const entries = Object.values(currentState.timing);
  if (entries.length === 0) return;

  const leaderLap = Math.max(...entries.map((e) => e.lap_number || 0));
  if (leaderLap < 5) return; // too early to infer

  let changed = false;
  for (const entry of entries) {
    if (entry.retired) continue;
    if (!entry.lap_number) continue;
    const lapsBehind = leaderLap - entry.lap_number;
    const gapGone = entry.gap_to_leader == null && entry.interval == null;
    if (gapGone && lapsBehind > 3 && !entry.in_pit) {
      console.log(
        `[proxy] Inferred retirement: ${entry.driver_number} (lap ${entry.lap_number} vs leader ${leaderLap}, gapGone=${gapGone})`,
      );
      entry.retired = true;
      changed = true;
    }
  }
  if (changed) broadcastSSE("update", currentState);
}

setInterval(inferRetiredDrivers, 30_000).unref();

// ── Session watchdog ──────────────────────────────────────────────────────────
// While in replay, asks the official feed every 60 s whether a session is on
// air, and switches to SignalR as soon as one is.

const WATCHDOG_INTERVAL_MS = 60_000;
let sessionWatchdog = null;

function clearCurrentState() {
  for (const key of Object.keys(currentState)) delete currentState[key];
  // The clip cache is keyed by URL, but the pending queue belongs to the
  // session being torn down — nothing is listening for those transcripts.
  resetTranscriptionCache();
  broadcastSSE("reset", {});
}

// Between sessions the probe answers the same thing every 60 s; log a verdict
// only when it changes.
let lastProbeReason = "";

/**
 * Ask the official feed whether a session is on air, and upgrade if it is.
 *
 * The feed is the only oracle: OpenF1 returns 401 for its entire REST API
 * *while* a session is live, so it cannot tell a session started — asking it
 * first is how the proxy once sat in replay through a whole FP2.
 */
// The watchdog's last answer from the feed, for /health. It only logs when
// the reason changes, so without this a watchdog that stopped asking looks
// exactly like one that keeps hearing "nothing on air".
let lastProbe = null;

async function upgradeViaFeedProbe() {
  const verdict = await probeLiveSession();
  lastProbe = { at: new Date().toISOString(), live: verdict.live, reason: verdict.reason };
  if (verdict.live !== true) {
    if (verdict.reason !== lastProbeReason) {
      console.log(
        `[proxy] Watchdog: F1 feed reports nothing on air — ${verdict.reason}`,
      );
      lastProbeReason = verdict.reason;
    }
    return false;
  }

  lastProbeReason = "";
  console.log(
    `[proxy] Watchdog: F1 feed has a session on air (${verdict.reason}) — stopping replay, starting SignalR`,
  );
  stopReplay();
  clearCurrentState();
  startSignalR(broadcastSSE, currentState);
  stopSessionWatchdog();
  return true;
}

async function tryUpgradeToLive() {
  if (aLiveSourceIsUp()) {
    stopSessionWatchdog();
    return;
  }
  // Without a token there is no live source to upgrade to.
  if (!hasF1Credentials()) return;

  try {
    await upgradeViaFeedProbe();
  } catch (err) {
    console.error("[proxy] Watchdog check error:", err.message);
  }
}

// ── Keeping the demo alive ───────────────────────────────────────────────────
// startReplay() can fail for reasons that pass: OpenF1 unreachable on a cold
// archive, a locked SQLite file. Nothing else in the proxy notices, and a dead
// replay is a dead dashboard — no frames, no banner, nothing to look at — so
// retry with backoff until it takes.

const REPLAY_RETRY_BASE_MS = 30_000;
const REPLAY_RETRY_MAX_MS = 5 * 60_000;
let replayRetryTimer = null;

function aLiveSourceIsUp() {
  return isSignalRActive();
}

async function startReplaySupervised(attempt = 0) {
  if (replayRetryTimer) {
    clearTimeout(replayRetryTimer);
    replayRetryTimer = null;
  }
  // A pending retry outlives the reason it was scheduled: the watchdog may have
  // gone live in the meantime, and starting the demo on top of a live session
  // would broadcast last weekend's race over it.
  if (aLiveSourceIsUp()) return;

  const ok = await startReplay(broadcastSSE, currentState);
  if (ok || aLiveSourceIsUp()) return;

  const delay = Math.min(
    REPLAY_RETRY_BASE_MS * 2 ** attempt,
    REPLAY_RETRY_MAX_MS,
  );
  console.warn(
    `[proxy] Replay failed to start — retrying in ${delay / 1000}s`,
  );
  replayRetryTimer = setTimeout(
    () => startReplaySupervised(attempt + 1),
    delay,
  );
  replayRetryTimer.unref?.();
}

// ── Live-source idle supervisor ──────────────────────────────────────────────
// SignalR can be "running" and deliver nothing (startup connects without
// knowing whether anything is on air). Two exits back to replay: the feed
// saying its session is over (fast), and 5 min of silence (slow — e.g. a
// client retrying forever on an expired token).

const LIVE_IDLE_LIMIT_MS = 5 * 60_000;
const LIVE_IDLE_CHECK_MS = 60_000;
// How long a finished session stays on screen (final classification, last
// radios) before cutting to the demo. Counted from its scheduled end.
const POST_SESSION_GRACE_MS = 30 * 60_000;

async function checkLiveSourceIdle() {
  if (!aLiveSourceIsUp()) return;

  const feed = getFeedLiveness();
  const idleMs = Date.now() - lastBroadcastAt;
  const silent = idleMs >= LIVE_IDLE_LIMIT_MS;
  // Only the feed's own "finished/archived" acts immediately. A session merely
  // past its scheduled end is not over: a long red flag outruns the schedule
  // and is still worth watching.
  if (!feed.over && !silent) return;

  // A session the feed confirms is on air means this is a quiet moment (red
  // flag, a gap between runs in Practice), not a dead source. Asked first: it
  // is in-memory, and it stays right while OpenF1 is locked out with 401.
  if (feed.live === true) return;

  // A session that just finished keeps its final classification on screen
  // instead of cutting to the demo at the chequered flag. Only a session that
  // ended recently: on startup between sessions the feed reports the previous
  // one as over too, hours after its end, and that must not hold anything.
  if (
    feed.over &&
    Number.isFinite(feed.endMs) &&
    Date.now() - feed.endMs < POST_SESSION_GRACE_MS
  )
    return;

  console.warn(
    `[proxy] Falling back to replay — ${
      feed.over ? feed.reason : `live source silent for ${Math.round(idleMs / 1000)}s`
    }, no active session confirmed`,
  );
  stopSignalR();
  clearCurrentState();
  await startReplaySupervised();
  startSessionWatchdog();
}

setInterval(checkLiveSourceIdle, LIVE_IDLE_CHECK_MS).unref();

// ── Session archive maintenance ──────────────────────────────────────────────
// Downloads the latest finished session into SQLite (and backfills topics
// OpenF1 consolidated late), then moves the replay onto it. Every mode.

const ARCHIVE_CHECK_INTERVAL_MS = 10 * 60_000;
const ARCHIVE_FIRST_CHECK_DELAY_MS = 5 * 60_000;

/** Restart the demo, e.g. onto a newer source. */
function restartReplay(reason) {
  console.log(`[proxy] ${reason} — restarting replay`);
  stopReplay();
  clearCurrentState();
  startReplaySupervised();
}

/** A recording that just became usable takes over the demo. */
function switchToNewerRecording() {
  if (replayHasNewerSource()) restartReplay("Newer live-feed recording available");
}

async function maintainSessionArchive() {
  try {
    await ensureLatestSessionArchived({
      onNewSessionReady: (session) => {
        if (!isReplayRunning()) return;
        // A recording of the live feed beats any OpenF1 archive.
        if (getReplaySource() === "signalr-recording") return;
        const alreadyOnIt =
          currentState.session?.session_key === session.session_key &&
          isReplayUsingDB();
        if (alreadyOnIt) return;
        restartReplay(`Session ${session.session_key} archived`);
      },
    });
  } catch (err) {
    console.error("[proxy] Archive maintenance error:", err.message);
  }
  try {
    await backfillRecordingSnapshots();
    const trimmed = trimRecordingTails(RECORD_AFTER_FINAL_MS);
    if (trimmed > 0)
      console.log(`[proxy] Trimmed ${trimmed} row(s) recorded after their session ended`);
    const dropped = pruneRecordings();
    if (dropped > 0) console.log(`[proxy] Pruned ${dropped} old recording(s)`);
    switchToNewerRecording();
  } catch (err) {
    console.warn(`[proxy] Recording maintenance failed: ${err.message}`);
  }
  // Piggybacks on the same timer: the landing's sessions key carries the
  // current date, so without a prune the table grows by one row per day.
  try {
    const dropped = pruneOpenF1Cache();
    if (dropped > 0)
      console.log(`[proxy] Pruned ${dropped} stale OpenF1 cache row(s)`);
  } catch (err) {
    console.warn(`[proxy] OpenF1 cache prune failed: ${err.message}`);
  }
}

// Delayed so it doesn't race startReplay downloading the same session.
setTimeout(() => {
  maintainSessionArchive();
  setInterval(maintainSessionArchive, ARCHIVE_CHECK_INTERVAL_MS);
}, ARCHIVE_FIRST_CHECK_DELAY_MS);

function startSessionWatchdog() {
  if (sessionWatchdog) return;
  console.log(
    `[proxy] Session watchdog started — checking every ${WATCHDOG_INTERVAL_MS / 1000}s for a live session`,
  );
  sessionWatchdog = setInterval(tryUpgradeToLive, WATCHDOG_INTERVAL_MS);
}

function stopSessionWatchdog() {
  if (sessionWatchdog) {
    clearInterval(sessionWatchdog);
    sessionWatchdog = null;
  }
}

// ── /health sections ─────────────────────────────────────────────────────────
// Both read SQLite, which can fail for reasons unrelated to streaming (locked
// or corrupt file, wrong native ABI). They report a degraded section instead
// of failing /health, which every browser polls.
function transcriptionHealth() {
  const base = { enabled: isTranscriptionEnabled() };
  if (!base.enabled) return base;
  try {
    return { ...base, cached: countRadioTranscripts() };
  } catch (err) {
    return { ...base, error: err.message };
  }
}

function archiveHealth() {
  const base = {
    downloading: isArchiveDownloading(),
    replayFromDB: isReplayUsingDB(),
    replaySource: getReplaySource(),
    // Why the newest recording isn't playing, when it isn't.
    recordingNote: recordingReplayNote(),
  };
  try {
    return {
      ...base,
      recordings: listRecordings().map((r) => ({
        key: r.session_key,
        name: `${r.name ?? "?"} ${r.location ?? ""}`.trim(),
        date: r.date_start?.slice(0, 10),
        snapshot: r.has_snapshot === 1,
        finalised: r.finalised_ts != null,
        minutes: r.first_ts && r.last_ts ? Math.round((r.last_ts - r.first_ts) / 60000) : 0,
      })),
      sessions: listSessions().map((s) => ({
        key: s.session_key,
        name: `${s.payload.session_name} ${s.payload.location}`,
        date: s.date_start?.slice(0, 10),
        complete: s.complete === 1,
      })),
    };
  } catch (err) {
    console.error("[proxy] Archive unreadable for /health:", err.message);
    return { ...base, sessions: [], error: err.message };
  }
}

// The SQLite-backed /health sections change on the scale of minutes; cache
// them so /health stays cheap however often it is asked.
const HEALTH_CACHE_MS = 30_000;
let healthCache = { at: 0, archive: null, transcription: null };
function cachedHealthSections() {
  if (Date.now() - healthCache.at > HEALTH_CACHE_MS) {
    healthCache = {
      at: Date.now(),
      archive: archiveHealth(),
      transcription: transcriptionHealth(),
    };
  }
  return healthCache;
}

function proxyMode() {
  if (isSignalRRunning()) return "signalr-live";
  if (isReplayRunning()) return "replay";
  if (sessionWatchdog !== null) return "standby";
  return "unknown";
}

function replaySessionInfo() {
  if (!isReplayRunning() || !currentState.session) return null;
  return {
    meetingName: currentState.session.meeting_name,
    sessionName: currentState.session.session_name,
    circuitName: currentState.session.circuit_short_name,
    location: currentState.session.location,
  };
}

// ── Status on the stream ─────────────────────────────────────────────────────
// What the dashboard needs to know about the proxy (mode, whether the feed is
// connected, how many are watching) travels on the SSE stream itself, sent on
// connect and whenever it changes. Every tab used to ask /health every 15 s
// and /api/viewers every 10 s for it.
const STATUS_CHECK_MS = 5000;
let lastStatusJson = "";

function proxyStatus() {
  return {
    mode: proxyMode(),
    signalrRunning: isSignalRRunning(),
    viewers: sseClients.size,
  };
}

// No `id:` on purpose: the browser takes the id as the proxy's clock, and a
// status frame is not part of the timeline.
function statusFrame(json) {
  return `event: status\ndata: ${json}\n\n`;
}

setInterval(() => {
  const json = JSON.stringify(proxyStatus());
  if (json === lastStatusJson) return;
  lastStatusJson = json;
  const frame = statusFrame(json);
  for (const connections of sseClients.values()) {
    for (const client of connections) writeFrame(client, frame);
  }
}, STATUS_CHECK_MS).unref();

const handleRequest = async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  const reqUrl = new URL(req.url, "http://localhost");

  // Health check
  if (reqUrl.pathname === "/health") {
    const landingClientId = reqUrl.searchParams.get("clientId");
    if (landingClientId) {
      landingViewers.set(landingClientId, Date.now());
      pruneLandingViewers();
    }
    const mode = proxyMode();
    const sections = cachedHealthSections();

    res.writeHead(200, {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
    });
    pruneLandingViewers();
    const health = {
      status: "ok",
      mode,
      clients: sseClients.size + landingViewers.size,
      hasState: Object.keys(currentState).length > 0,
      signalrRunning: isSignalRRunning(),
      locationSource: currentState.locationSource ?? "none",
      watchdogRunning: sessionWatchdog !== null,
      watchdogLastProbe: lastProbe,
      // What the official feed says is on air, and why. This is the answer the
      // watchdog and the idle supervisor act on, so it is the first thing to
      // look at when the proxy is in the wrong mode.
      feedSession: getFeedLiveness(),
      // Seconds since any source last produced a frame. Climbing past 300 in a
      // live mode is what the idle supervisor acts on.
      lastDataAgeSec: Math.round((Date.now() - lastBroadcastAt) / 1000),
      // SSE delivery health — `skipped` climbing means clients cannot keep up
      // with the stream, `maxPendingKB` is the worst socket's current backlog.
      delivery: { ...delivery, maxPendingKB: maxPendingKB() },
      // How deep a viewer can set their broadcast delay, and how much of that
      // window is actually stored right now.
      streamDelay: streamBuffer.stats(),
      archive: sections.archive,
      radioTranscription: sections.transcription,
      // How the feed token is obtained and until when it is good. Never the
      // token itself.
      f1Auth: f1AuthStatus(),
    };
    const replaySession = replaySessionInfo();
    if (replaySession) health.replaySession = replaySession;
    res.end(JSON.stringify(health));
    return;
  }

  // What the browser polls: mode, viewers, the demo's session. Built from
  // memory only — no SQLite — so it costs nothing however many ask.
  if (reqUrl.pathname === "/status") {
    const landingClientId = reqUrl.searchParams.get("clientId");
    if (landingClientId) landingViewers.set(landingClientId, Date.now());
    pruneLandingViewers();
    const replaySession = replaySessionInfo();
    res.writeHead(200, {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    });
    res.end(
      JSON.stringify({
        status: "ok",
        ...proxyStatus(),
        clients: sseClients.size + landingViewers.size,
        ...(replaySession ? { replaySession } : {}),
      }),
    );
    return;
  }

  // SSE endpoint
  if (reqUrl.pathname === "/api/sse") {
    const clientId =
      reqUrl.searchParams.get("clientId") ||
      `anon-${Date.now()}-${Math.random()}`;

    // How far behind live this viewer wants to be, in ms. The waiting happens
    // in their browser; what the delay changes here is only where they start.
    const requested = Number(reqUrl.searchParams.get("delay"));
    const delayMs = Number.isFinite(requested)
      ? Math.min(Math.max(requested, 0), MAX_DELAY_MS)
      : 0;

    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });

    // Nagle would hold small frames back waiting for more bytes; for a stream
    // whose whole point is latency, send them as they are produced.
    res.socket?.setNoDelay(true);

    // The snapshot carries every key, so the first lean update can legitimately
    // omit the occasional ones.
    //
    // A delayed viewer gets a snapshot from before their delay plus every
    // frame since, and sorts out the timing themselves. Nothing can interleave
    // between the backlog and the registration below — there is no await here,
    // so the flush timer cannot run in between and drop a frame on the floor.
    const backlog =
      delayMs > 0 ? streamBuffer.backlogFor(delayMs) : null;
    if (backlog) {
      res.write(backlog.snapshot);
      for (const frame of backlog.frames) res.write(frame);
      console.log(
        `[proxy-sse] Delayed start (${clientId}): -${Math.round(delayMs / 1000)}s ` +
          `→ snapshot ${(backlog.coverageMs / 1000).toFixed(1)}s old + ${backlog.frames.length} frames`,
      );
    } else {
      res.write(sseFrame("initial", currentState));
    }
    res._needsFull = false;

    let connections = sseClients.get(clientId);
    if (!connections) {
      connections = new Set();
      sseClients.set(clientId, connections);
    }
    connections.add(res);
    // After registering, so the count includes this viewer.
    res.write(statusFrame(JSON.stringify(proxyStatus())));
    console.log(
      `[proxy-sse] Client connected (${clientId}, ${connections.size} conn). Unique viewers: ${sseClients.size}`,
    );

    const keepAlive = setInterval(() => {
      try {
        res.write(": keepalive\n\n");
      } catch (_) {
        clearInterval(keepAlive);
      }
    }, 15000);

    req.on("close", () => {
      clearInterval(keepAlive);
      connections.delete(res);
      if (connections.size === 0 && sseClients.get(clientId) === connections) {
        sseClients.delete(clientId);
      }
      console.log(
        `[proxy-sse] Client disconnected (${clientId}, ${connections.size} conn). Unique viewers: ${sseClients.size}`,
      );
    });

    return;
  }

  // Circuit outline fallback for circuits api.multiviewer.app doesn't know
  // (built from a real GPS lap — see circuit-map.js). 404 until buildable.
  const circuitMatch = reqUrl.pathname.match(/^\/api\/circuit\/(\d+)$/);
  if (req.method === "GET" && circuitMatch) {
    const data = await getCircuitMap(circuitMatch[1], currentState.session);
    if (data) {
      // Tiny and served from memory; don't let browsers pin a stale
      // rotation/outline after a deploy.
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Cache-Control": "no-cache",
      });
      res.end(JSON.stringify(data));
    } else {
      res.writeHead(404, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      });
      res.end(JSON.stringify({ error: "Circuit outline not available yet" }));
    }
    return;
  }

  // State endpoint (debugging)
  if (reqUrl.pathname === "/api/state") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(currentState));
    return;
  }

  // Dev replay scrubber — only available outside production
  if (
    (reqUrl.pathname === "/replay/status" ||
      reqUrl.pathname === "/replay/seek") &&
    process.env.NODE_ENV === "production"
  ) {
    res.writeHead(403, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Not available in production" }));
    return;
  }

  // Dev replay scrubber — current position + total duration
  if (req.method === "GET" && reqUrl.pathname === "/replay/status") {
    const status = getReplayStatus();
    res.writeHead(status ? 200 : 404, { "Content-Type": "application/json" });
    res.end(JSON.stringify(status || { error: "Replay not running" }));
    return;
  }

  // Dev replay scrubber — seek to a target offset (ms from session start)
  if (req.method === "POST" && reqUrl.pathname === "/replay/seek") {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", async () => {
      try {
        const { targetMs } = JSON.parse(body);
        if (typeof targetMs !== "number" || !isFinite(targetMs)) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "targetMs must be a finite number" }));
          return;
        }
        const ok = await seekReplay(targetMs);
        res.writeHead(ok ? 200 : 400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok }));
      } catch (err) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  // Raw SignalR debug — last 20 messages per topic (TimingData filtered to key fields)
  // Debug endpoints: development only. Prod would hand anyone 20 raw feed
  // messages per topic.
  if (
    reqUrl.pathname.startsWith("/api/debug/") &&
    process.env.NODE_ENV === "production"
  ) {
    res.writeHead(403, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Not available in production" }));
    return;
  }

  if (reqUrl.pathname === "/api/debug/signalr") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(getRawSignalRDebug(), null, 2));
    return;
  }

  // Retirement debug — current retired state per driver and its source
  if (reqUrl.pathname === "/api/debug/retired") {
    const retired = {};
    if (currentState.timing) {
      for (const [num, entry] of Object.entries(currentState.timing)) {
        retired[num] = {
          driver_number: entry.driver_number,
          retired: entry.retired,
          in_pit: entry.in_pit,
          lap_number: entry.lap_number,
          gap_to_leader: entry.gap_to_leader,
          interval: entry.interval,
          position: entry.position,
        };
      }
    }
    const leaderLap = currentState.timing
      ? Math.max(...Object.values(currentState.timing).map((e) => e.lap_number || 0))
      : 0;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ leaderLap, drivers: retired }, null, 2));
    return;
  }

  // Viewers count endpoint
  if (reqUrl.pathname === "/api/viewers") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ viewers: sseClients.size }));
    return;
  }

  // OpenF1 read-through proxy — forwards whitelisted GET endpoints to OpenF1's
  // FREE REST tier (anonymous). Used by the landing (sessions) and the
  // standings page (championship, etc.).
  //
  // Responses are cached per path+query: fresh for OPENF1_FRESH_MS, and the last
  // good body is served as STALE when OpenF1 answers 5xx or times out. Without
  // it the landing printed "Calendario no disponible" every time api.openf1.org
  // had a wobble, and during a live session it answers 401 for its whole REST
  // API (see the /api/state fallback in useNextF1Session).
  const OPENF1_PASSTHROUGH = [
    "/api/sessions",
    "/api/championship_drivers",
    "/api/championship_teams",
    "/api/drivers",
    "/api/meetings",
  ];
  const passthrough = OPENF1_PASSTHROUGH.find((p) =>
    reqUrl.pathname.startsWith(p),
  );
  if (passthrough) {
    const endpoint = passthrough.slice("/api/".length);
    const queryString = reqUrl.search;
    const upstreamUrl = `https://api.openf1.org/v1/${endpoint}${queryString}`;
    const cacheKey = `${reqUrl.pathname}${queryString}`;
    const sendJSON = (status, body, extra = {}) => {
      res.writeHead(status, {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "*",
        ...extra,
      });
      res.end(body);
    };
    const cached = lookupOpenF1Cache(cacheKey, passthrough);
    if (cached && Date.now() - cached.ts < OPENF1_FRESH_MS) {
      sendJSON(200, cached.body, { "X-Cache": "HIT" });
      return;
    }
    try {
      const headers = { Accept: "application/json" };
      const upstreamRes = await fetch(upstreamUrl, {
        headers,
        signal: AbortSignal.timeout(8000),
      });
      const body = await upstreamRes.text();
      if (upstreamRes.ok) {
        storeOpenF1Cache(cacheKey, passthrough, body);
        sendJSON(200, body, { "X-Cache": "MISS" });
        return;
      }
      console.warn(`[proxy] OpenF1 ${endpoint} responded ${upstreamRes.status}`);
      if (cached) {
        sendJSON(200, cached.body, { "X-Cache": "STALE" });
        return;
      }
      sendJSON(
        upstreamRes.status,
        JSON.stringify({ error: "upstream_error", status: upstreamRes.status }),
      );
    } catch (err) {
      console.warn(`[proxy] OpenF1 ${endpoint} failed: ${err.message}`);
      if (cached) {
        sendJSON(200, cached.body, { "X-Cache": "STALE" });
        return;
      }
      sendJSON(502, JSON.stringify({ error: "upstream_error", detail: err.message }));
    }
    return;
  }

  res.writeHead(404, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: "Not found" }));
};

// `handleRequest` is async, and a raw http server does nothing with the
// promise it returns — an unhandled rejection in any route would terminate the
// whole proxy and drop every SSE client. Catching here keeps one bad request
// from taking the stream down with it.
const server = http.createServer((req, res) => {
  handleRequest(req, res).catch((err) => {
    console.error(`[proxy] Unhandled error on ${req.method} ${req.url}:`, err);
    if (res.headersSent) {
      // Too late to change the status; just stop the dangling response.
      res.end();
      return;
    }
    res.writeHead(500, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "internal_error" }));
  });
});

// Last line of defence. A stray rejection somewhere in the SignalR/replay
// plumbing is not a reason to disconnect every viewer, and the container's
// restart policy would only paper over it — so log loudly and keep serving.
process.on("unhandledRejection", (reason) => {
  console.error("[proxy] Unhandled rejection:", reason);
});

// Graceful shutdown
function shutdown(signal) {
  console.log(`[proxy] ${signal} received — shutting down`);
  stopSessionWatchdog();
  stopSignalR();
  stopReplay();
  flushSignalREvents();
  server.close(() => process.exit(0));
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

// Start server
server.listen(PORT, async () => {
  const env =
    process.env.NODE_ENV === "production" ? "production" : "development";
  console.log(`[proxy] ─────────────────────────────────────`);
  console.log(`[proxy] F1 Proxy running on port ${PORT}`);
  console.log(`[proxy] Environment: ${env}`);
  console.log(`[proxy] Mode: ${PROXY_MODE}`);
  console.log(`[proxy] ─────────────────────────────────────`);

  if (LEGACY_MODES.has(PROXY_MODE)) {
    console.warn(
      `[proxy] PROXY_MODE=${PROXY_MODE} no longer exists (paid OpenF1 tier removed) — running as auto`,
    );
  }

  // Sessions recorded before the snapshot was kept get one, so they can be
  // replayed. In the background: it may ask OpenF1 for a driver list, and the
  // demo switches over by itself once a recording becomes usable.
  backfillRecordingSnapshots()
    .then(switchToNewerRecording)
    .catch((err) => console.warn(`[proxy] Recording backfill failed: ${err.message}`));

  if (PROXY_MODE === "replay") {
    console.log("[proxy] Override: replay...");
    startReplaySupervised();
  } else if (hasF1Credentials()) {
    // Connect without asking whether anything is on air: the feed reports
    // what it is serving, and the idle supervisor drops to replay within a
    // minute when that session is over.
    console.log("[proxy] F1 credentials present — starting SignalR live source");
    startSignalR(broadcastSSE, currentState);
  } else {
    console.warn(
      "[proxy] No F1 credentials (F1_USERNAME/F1_PASSWORD or F1_LIVETIMING_TOKEN) — demo only",
    );
    startReplaySupervised();
  }
});
