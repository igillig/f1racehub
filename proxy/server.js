import "dotenv/config";
import http from "http";
import zlib from "zlib";
import {
  startReplay,
  stopReplay,
  isReplayRunning,
  getReplayStatus,
  seekReplay,
  replayHasNewerSource,
  replayNote,
  listReplayable,
  pinReplay,
} from "./replay.js";
import { hasF1Credentials, f1AuthStatus } from "./f1-auth.js";
import {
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
import { syncStaticArchive, archiveSyncStatus } from "./static-archive.js";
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

const LEGACY_MODES = new Set(["mqtt", "openf1", "live-polling"]);
const PROXY_MODE = process.env.PROXY_MODE || "auto";

let currentState = {};
// clientId identifies a browser, shared by its tabs. Never kill an existing connection on reconnect:
// two tabs with the same id would terminate each other in a loop.
let sseClients = new Map();
const LANDING_TTL_MS = 35000;
const landingViewers = new Map();
const LANDING_MAX = 50_000;
// A UUID from the dashboard or "landing-<base36>" from the landing. Anything else is not counted as a browser.
const CLIENT_ID_RE = /^[A-Za-z0-9-]{8,64}$/;
function validClientId(id) {
  return typeof id === "string" && CLIENT_ID_RE.test(id) ? id : null;
}
function touchLandingViewer(id) {
  if (!validClientId(id)) return;
  if (!landingViewers.has(id) && landingViewers.size >= LANDING_MAX) return;
  landingViewers.set(id, Date.now());
}
function pruneLandingViewers() {
  const cutoff = Date.now() - LANDING_TTL_MS;
  for (const [id, ts] of landingViewers) {
    if (ts < cutoff) landingViewers.delete(id);
  }
}

const openf1Cache = new Map();
const OPENF1_FRESH_MS = 30_000;

// Query-agnostic fallback: the landing's date filter rotates its key at midnight. championship_* is
// excluded: another meeting's standings would be wrong, not just stale.
const OPENF1_QUERY_AGNOSTIC = new Set(["/api/sessions", "/api/meetings"]);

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
      openf1Cache.set(cacheKey, { body: row.body, ts: row.ts });
      return { body: row.body, ts: row.ts };
    }
  } catch (err) {
    console.warn(`[proxy] OpenF1 cache read failed: ${err.message}`);
  }
  return null;
}

// One upstream request per key: on a cold cache, a crowd arriving together would each hit OpenF1.
const openf1InFlight = new Map();

function fetchOpenF1Once(cacheKey, pathname, upstreamUrl) {
  let pending = openf1InFlight.get(cacheKey);
  if (!pending) {
    pending = fetch(upstreamUrl, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(8000),
    })
      .then(async (r) => {
        const body = await r.text();
        if (r.ok) storeOpenF1Cache(cacheKey, pathname, body);
        return { ok: r.ok, status: r.status, body };
      })
      .finally(() => openf1InFlight.delete(cacheKey));
    openf1InFlight.set(cacheKey, pending);
  }
  return pending;
}

function storeOpenF1Cache(cacheKey, pathname, body) {
  openf1Cache.set(cacheKey, { body, ts: Date.now() });
  try {
    writeOpenF1Cache(cacheKey, pathname, body);
  } catch (err) {
    console.warn(`[proxy] OpenF1 cache write failed: ${err.message}`);
  }
}

// Updates are coalesced at 10 Hz and sent as deltas (per driver inside `timing`). A client that falls
// behind skips frames and resyncs with the full state instead of queueing.
const BROADCAST_INTERVAL_MS = 100;
let lastSent = {};
let lastSentTiming = {};

function resetChangeTracking() {
  lastSent = {};
  lastSentTiming = {};
}

// Node's highWaterMark is useless here: a single frame exceeds it.
const MAX_PENDING_BYTES = 256 * 1024;
const KILL_PENDING_BYTES = 4 * 1024 * 1024;

let updatePending = false;
const delivery = { sent: 0, skipped: 0, dropped: 0, resyncs: 0 };

let lastBroadcastAt = Date.now();

const streamBuffer = createStreamBuffer();

function sseFrame(event, data, ts = Date.now()) {
  return `id: ${ts}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

const SSE_GZIP = process.env.SSE_GZIP !== "false";

// Gzip with a sync flush per frame: ~7x smaller, and the home uplink is the ceiling on viewers.
// The sink quacks like the response, so the fan-out and the backpressure don't care which one it is.
function openSseSink(req, res) {
  const gzip = SSE_GZIP && /\bgzip\b/.test(req.headers["accept-encoding"] || "");
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
    ...(gzip ? { "Content-Encoding": "gzip", Vary: "Accept-Encoding" } : {}),
  });
  // Disable Nagle: small frames go out as they are produced.
  res.socket?.setNoDelay(true);
  if (!gzip) return res;

  const z = zlib.createGzip({ level: 6 });
  z.on("error", () => res.destroy());
  z.pipe(res);
  res.on("close", () => z.destroy());
  return {
    _needsFull: false,
    write(chunk) {
      if (z.destroyed) return false;
      z.write(chunk);
      z.flush(zlib.constants.Z_SYNC_FLUSH);
      return true;
    },
    get writableLength() {
      return res.writableLength + z.writableLength + z.readableLength;
    },
    get destroyed() {
      return res.destroyed || z.destroyed;
    },
    get writableEnded() {
      return res.writableEnded;
    },
    destroy() {
      z.destroy();
      res.destroy();
    },
  };
}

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
  // No early return without clients: the delay buffer must be warm before the first viewer arrives.
  const ts = Date.now();

  const lean = {};
  for (const [key, value] of Object.entries(currentState)) {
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

  // `location` is the last fix of each queue in `location_fixes`; the snapshot still carries it.
  if (lean.location_fixes) delete lean.location;

  if (Object.keys(lean).length === 0) {
    drainLocationFixes();
    return;
  }

  const leanFrame = sseFrame("update", lean, ts);
  streamBuffer.record(leanFrame, ts);
  let fullFrame = null;

  for (const [clientId, connections] of sseClients) {
    for (const client of connections) {
      if (client._needsFull) {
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

  // After the frame and the GPS drain, so snapshot and replayed frames never overlap.
  if (streamBuffer.snapshotDue(ts)) {
    streamBuffer.recordSnapshot(sseFrame("initial", currentState, ts), ts);
  }
}

function drainLocationFixes() {
  if (!currentState.location_fixes) return;
  for (const num of Object.keys(currentState.location_fixes)) {
    delete currentState.location_fixes[num];
  }
}

setInterval(() => {
  if (updatePending) flushUpdate();
}, BROADCAST_INTERVAL_MS).unref();

function maxPendingKB() {
  let worst = 0;
  for (const connections of sseClients.values()) {
    for (const client of connections) {
      if (client.writableLength > worst) worst = client.writableLength;
    }
  }
  return Math.round(worst / 1024);
}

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

// A reset always goes out (a missed one leaves the old session on screen, and it is tiny). An initial is the
// whole state: a backed-up client gets it as its next full frame instead of piling it up.
function broadcastSSE(event, data) {
  lastBroadcastAt = Date.now();

  if (event === "update") {
    updatePending = true;
    return;
  }

  updatePending = false;
  resetChangeTracking();

  const ts = Date.now();
  const frame = sseFrame(event, data, ts);
  // Recorded, not cleared: a delayed viewer must get the reset when they reach it.
  streamBuffer.record(frame, ts);
  for (const [clientId, connections] of sseClients) {
    for (const client of connections) {
      if (event === "reset") {
        try {
          client.write(frame);
        } catch (err) {
          connections.delete(client);
        }
      } else if (writeFrame(client, frame)) {
        client._needsFull = false;
      }
      if (client.destroyed || client.writableEnded) connections.delete(client);
    }
    if (connections.size === 0) sseClients.delete(clientId);
  }
}

// Retired only comes as a delta, so a proxy restarted mid-race infers it: no gap, no interval and
// more than 3 laps down.
function inferRetiredDrivers() {
  if (!currentState.timing) return;
  const sessionType = currentState.session?.session_type;
  if (sessionType !== "Race" && sessionType !== "Sprint") return;

  const entries = Object.values(currentState.timing);
  if (entries.length === 0) return;

  const leaderLap = Math.max(...entries.map((e) => e.lap_number || 0));
  if (leaderLap < 5) return;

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

const WATCHDOG_INTERVAL_MS = 60_000;
let sessionWatchdog = null;

function clearCurrentState() {
  for (const key of Object.keys(currentState)) delete currentState[key];
  resetTranscriptionCache();
  broadcastSSE("reset", {});
}

let lastProbeReason = "";

let lastProbe = null;

// The feed is the only oracle: OpenF1 answers 401 for its whole REST while a session is live.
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
  if (!hasF1Credentials()) return;

  try {
    await upgradeViaFeedProbe();
  } catch (err) {
    console.error("[proxy] Watchdog check error:", err.message);
  }
}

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
  // Starting the demo on top of a live session would broadcast last weekend's race over it.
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

// Back to replay when the feed says its session is over (fast) or after 5 min of silence (slow).
const LIVE_IDLE_LIMIT_MS = 5 * 60_000;
const LIVE_IDLE_CHECK_MS = 60_000;
const POST_SESSION_GRACE_MS = 30 * 60_000;

async function checkLiveSourceIdle() {
  if (!aLiveSourceIsUp()) return;

  const feed = getFeedLiveness();
  const idleMs = Date.now() - lastBroadcastAt;
  const silent = idleMs >= LIVE_IDLE_LIMIT_MS;
  if (!feed.over && !silent) return;

  // A confirmed live session means a quiet moment (red flag, gap between runs), not a dead source.
  if (feed.live === true) return;

  // Keep a just-finished session on screen, but only a recent one: between sessions the feed reports
  // the previous one as over for hours.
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

const MAINTENANCE_INTERVAL_MS = 10 * 60_000;
const MAINTENANCE_FIRST_DELAY_MS = 5 * 60_000;
// A year of sessions plus a margin, so last year's edition of a GP stays until this year's is in.
const RECORDING_RETENTION_MS =
  (Number(process.env.RECORDING_RETENTION_DAYS) || 395) * 24 * 60 * 60_000;
const ARCHIVE_SYNC = process.env.ARCHIVE_SYNC !== "false";

function restartReplay(reason) {
  console.log(`[proxy] ${reason} — restarting replay`);
  stopReplay();
  clearCurrentState();
  startReplaySupervised();
}

function switchToNewerRecording() {
  if (replayHasNewerSource()) restartReplay("Newer live-feed recording available");
}

function maintainStore() {
  try {
    const trimmed = trimRecordingTails(RECORD_AFTER_FINAL_MS);
    if (trimmed > 0)
      console.log(`[proxy] Trimmed ${trimmed} row(s) recorded after their session ended`);
    const dropped = pruneRecordings(RECORDING_RETENTION_MS);
    if (dropped > 0) console.log(`[proxy] Pruned ${dropped} old recording(s)`);
    switchToNewerRecording();
  } catch (err) {
    console.warn(`[proxy] Recording maintenance failed: ${err.message}`);
  }
  if (ARCHIVE_SYNC && hasF1Credentials() && !aLiveSourceIsUp()) {
    syncStaticArchive({
      retentionMs: RECORDING_RETENTION_MS,
      shouldStop: aLiveSourceIsUp,
      onImported: (key) => {
        if (aLiveSourceIsUp()) return;
        // An empty store had the replay waiting on its retry backoff: start it now.
        if (!isReplayRunning()) startReplaySupervised();
        else if (getReplayStatus()?.sessionKey === key)
          restartReplay(`Recording ${key} replaced by F1's archive`);
        else switchToNewerRecording();
      },
    });
  }
  try {
    const dropped = pruneOpenF1Cache();
    if (dropped > 0)
      console.log(`[proxy] Pruned ${dropped} stale OpenF1 cache row(s)`);
  } catch (err) {
    console.warn(`[proxy] OpenF1 cache prune failed: ${err.message}`);
  }
}

setTimeout(() => {
  maintainStore();
  setInterval(maintainStore, MAINTENANCE_INTERVAL_MS);
}, MAINTENANCE_FIRST_DELAY_MS);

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

// SQLite failures degrade a /health section instead of failing it.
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
    replaying: getReplayStatus()?.sessionKey ?? null,
    recordingNote: replayNote(),
    sync: ARCHIVE_SYNC ? archiveSyncStatus() : "disabled",
    retentionDays: Math.round(RECORDING_RETENTION_MS / 86_400_000),
  };
  try {
    return {
      ...base,
      recordings: listRecordings().map((r) => ({
        key: r.session_key,
        name: `${r.name ?? "?"} ${r.location ?? ""}`.trim(),
        date: r.date_start?.slice(0, 10),
        source: r.source,
        snapshot: r.has_snapshot === 1,
        finalised: r.finalised_ts != null,
        minutes: r.first_ts && r.last_ts ? Math.round((r.last_ts - r.first_ts) / 60000) : 0,
      })),
    };
  } catch (err) {
    console.error("[proxy] Archive unreadable for /health:", err.message);
    return { ...base, recordings: [], error: err.message };
  }
}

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

const STATUS_CHECK_MS = 5000;
let lastStatusJson = "";

function proxyStatus() {
  return {
    mode: proxyMode(),
    signalrRunning: isSignalRRunning(),
    viewers: sseClients.size,
  };
}

// No `id:`: the browser reads the id as the proxy's clock, and status is not part of the timeline.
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

  if (reqUrl.pathname === "/health") {
    touchLandingViewer(reqUrl.searchParams.get("clientId"));
    pruneLandingViewers();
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
      feedSession: getFeedLiveness(),
      lastDataAgeSec: Math.round((Date.now() - lastBroadcastAt) / 1000),
      delivery: { ...delivery, maxPendingKB: maxPendingKB() },
      streamDelay: streamBuffer.stats(),
      archive: sections.archive,
      radioTranscription: sections.transcription,
      f1Auth: f1AuthStatus(),
    };
    const replaySession = replaySessionInfo();
    if (replaySession) health.replaySession = replaySession;
    res.end(JSON.stringify(health));
    return;
  }

  if (reqUrl.pathname === "/status") {
    touchLandingViewer(reqUrl.searchParams.get("clientId"));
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

  if (reqUrl.pathname === "/api/sse") {
    const clientId =
      validClientId(reqUrl.searchParams.get("clientId")) ||
      `anon-${Date.now()}-${Math.random()}`;

    const requested = Number(reqUrl.searchParams.get("delay"));
    const delayMs = Number.isFinite(requested)
      ? Math.min(Math.max(requested, 0), MAX_DELAY_MS)
      : 0;

    const sink = openSseSink(req, res);

    // No await between the backlog and the registration, so the flush timer can't drop a frame in between.
    const backlog =
      delayMs > 0 ? streamBuffer.backlogFor(delayMs) : null;
    if (backlog) {
      sink.write(backlog.snapshot);
      for (const frame of backlog.frames) sink.write(frame);
      console.log(
        `[proxy-sse] Delayed start (${clientId}): -${Math.round(delayMs / 1000)}s ` +
          `→ snapshot ${(backlog.coverageMs / 1000).toFixed(1)}s old + ${backlog.frames.length} frames`,
      );
    } else {
      sink.write(sseFrame("initial", currentState));
    }
    sink._needsFull = false;

    let connections = sseClients.get(clientId);
    if (!connections) {
      connections = new Set();
      sseClients.set(clientId, connections);
    }
    connections.add(sink);
    sink.write(statusFrame(JSON.stringify(proxyStatus())));
    console.log(
      `[proxy-sse] Client connected (${clientId}, ${connections.size} conn). Unique viewers: ${sseClients.size}`,
    );

    const keepAlive = setInterval(() => {
      try {
        sink.write(": keepalive\n\n");
      } catch (_) {
        clearInterval(keepAlive);
      }
    }, 15000);

    req.on("close", () => {
      clearInterval(keepAlive);
      connections.delete(sink);
      if (connections.size === 0 && sseClients.get(clientId) === connections) {
        sseClients.delete(clientId);
      }
      console.log(
        `[proxy-sse] Client disconnected (${clientId}, ${connections.size} conn). Unique viewers: ${sseClients.size}`,
      );
    });

    return;
  }

  const circuitMatch = reqUrl.pathname.match(/^\/api\/circuit\/(\d+)$/);
  if (req.method === "GET" && circuitMatch) {
    const data = await getCircuitMap(circuitMatch[1], currentState.session);
    if (data) {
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

  if (reqUrl.pathname === "/api/state") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(currentState));
    return;
  }

  // Dev only: seeking or switching the replay moves it for every viewer.
  if (reqUrl.pathname.startsWith("/replay/") && process.env.NODE_ENV === "production") {
    res.writeHead(403, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Not available in production" }));
    return;
  }

  if (req.method === "GET" && reqUrl.pathname === "/replay/status") {
    const status = getReplayStatus();
    res.writeHead(status ? 200 : 404, { "Content-Type": "application/json" });
    res.end(JSON.stringify(status || { error: "Replay not running" }));
    return;
  }

  if (req.method === "GET" && reqUrl.pathname === "/replay/recordings") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(listReplayable()));
    return;
  }

  if (req.method === "POST" && reqUrl.pathname === "/replay/select") {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      try {
        const { sessionKey } = JSON.parse(body);
        if (!listReplayable().some((r) => r.sessionKey === sessionKey)) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: `no playable recording ${sessionKey}` }));
          return;
        }
        pinReplay(sessionKey);
        if (isReplayRunning()) restartReplay(`Replay switched to ${sessionKey}`);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      } catch (err) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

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

  if (reqUrl.pathname === "/api/viewers") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ viewers: sseClients.size }));
    return;
  }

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
      const upstreamRes = await fetchOpenF1Once(cacheKey, passthrough, upstreamUrl);
      const body = upstreamRes.body;
      if (upstreamRes.ok) {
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

// An unhandled rejection in any route would terminate the proxy and drop every SSE client.
const server = http.createServer((req, res) => {
  handleRequest(req, res).catch((err) => {
    console.error(`[proxy] Unhandled error on ${req.method} ${req.url}:`, err);
    if (res.headersSent) {
      res.end();
      return;
    }
    res.writeHead(500, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "internal_error" }));
  });
});

process.on("unhandledRejection", (reason) => {
  console.error("[proxy] Unhandled rejection:", reason);
});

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

  if (PROXY_MODE === "replay") {
    console.log("[proxy] Override: replay...");
    startReplaySupervised();
  } else if (hasF1Credentials()) {
    // Connect without asking: the feed reports what it serves, and the idle supervisor drops to replay
    // within a minute if that session is over.
    console.log("[proxy] F1 credentials present — starting SignalR live source");
    startSignalR(broadcastSSE, currentState);
  } else {
    console.warn(
      "[proxy] No F1 credentials (F1_USERNAME/F1_PASSWORD or F1_LIVETIMING_TOKEN) — demo only",
    );
    startReplaySupervised();
  }
});
