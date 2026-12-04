/**
 * F1 SignalR Client — the only live source.
 *
 * Owns the connection to the official feed (/signalrcore): auth, handshake,
 * reconnects and the liveness probe. What each message does to the state lives
 * in signalr-processor.js, shared with the replay of recorded sessions.
 *
 * Every message is also recorded (session-store.js), so a finished session
 * can be replayed exactly as it was broadcast.
 *
 * Log tag: [signalr]
 */

import WebSocket from "ws";
import {
  createFeedProcessor,
  seedState,
  decideFeedLiveness,
  latestSessionStatus,
} from "./signalr-processor.js";
import {
  queueSignalREvent,
  flushSignalREvents,
  upsertRecording,
  markRecordingSnapshot,
  markRecordingFinalised,
  getRecording,
} from "./session-store.js";
import { toUtcISO } from "./state-utils.js";
import { sessionInfoMeta } from "./recordings.js";
import { getFeedToken, invalidateFeedToken } from "./f1-auth.js";

const SIGNALR_HOST = "livetiming.formula1.com";
// SignalR Core (modern ASP.NET Core SignalR). Since ~2025 F1 migrated here and
// gated it behind auth — the old /signalr/ classic endpoint now returns 401 for
// everyone. Access requires a JWT obtained from a formula1.com login, passed as
// the `authToken` query param (see proxy/.env.example for how to get it).
const NEGOTIATE_URL = `https://${SIGNALR_HOST}/signalrcore/negotiate?negotiateVersion=1`;
const WS_BASE = `wss://${SIGNALR_HOST}/signalrcore`;

// SignalR Core's JSON protocol delimits each message with the 0x1e record separator.
const RS = "\x1e";

/** Subscribed and recorded, not (or barely) processed. */
const RECORD_ONLY_TOPICS = [
  "PitStopSeries",          // per-stop stationary time (also processed → pit_stop; not delivered so far)
  "PitLaneTimeCollection",  // pit lane transit per driver
  "TyreStintSeries",        // stints in a tidier shape than TimingAppData
  "LapSeries",              // position lap by lap
  "TopThree",               // podium banner data
  "DriverRaceInfo",         // race gaps / overtakes
  "OvertakeSeries",         // overtakes
  "ChampionshipPrediction", // projected standings during the race
  "Heartbeat",              // feed keep-alive
  // Listed by FastF1's client, not used yet.
  "SessionStatus",
  "RcmSeries",
  "AudioStreams",
  "ContentStreams",
  // Named by other clients, unverified. A topic the feed doesn't know is
  // simply absent from the snapshot and never sends a delta — the
  // subscription itself still succeeds (checked 2026-11-30).
  "TlaRcm",
  "CurrentTyres",
  "DriverTracker",
  "WeatherDataSeries",
  "TimingDataF1",
  "PitStop",
];

const SUBSCRIBE_TOPICS = [
  "TimingData",
  "TimingStats",
  "TrackStatus",
  "ExtrapolatedClock",
  "LapCount",
  "DriverList",
  "RaceControlMessages",
  "WeatherData",
  "TimingAppData",       // tyre compound + stint
  "SessionInfo",
  "SessionData",         // status series — feeds getFeedLiveness(), not the SSE state
  "TeamRadio",
  "Position.z",          // compressed GPS — gated (F1 TV Pro)
  "CarData.z",           // compressed telemetry — gated (F1 TV Pro)
  ...RECORD_ONLY_TOPICS,
];

const COMMON_HEADERS = {
  "User-Agent": "BestHTTP",
  "Accept-Encoding": "gzip, identity",
};

let ws = null;
let processor = null;
let isRunning = false;
let reconnectTimeout = null;
let pingInterval = null;

// Last 20 messages per topic, served on /api/debug/signalr.
const RAW_SIGNALR_BUFFER = {};
const RAW_SIGNALR_MAX = 20;

function recordRawSignalR(topic, data) {
  if (!RAW_SIGNALR_BUFFER[topic]) RAW_SIGNALR_BUFFER[topic] = [];
  // For TimingData, extract only the Retired/InPit fields to keep payloads small
  let stored = data;
  if (topic === "TimingData" && data?.Lines) {
    const lines = {};
    for (const [num, d] of Object.entries(data.Lines)) {
      if (!d) continue;
      const relevant = {};
      if (d.Retired !== undefined) relevant.Retired = d.Retired;
      if (d.ShowPosition !== undefined) relevant.ShowPosition = d.ShowPosition;
      if (d.InPit !== undefined) relevant.InPit = d.InPit;
      if (d.PitOut !== undefined) relevant.PitOut = d.PitOut;
      if (d.Position !== undefined) relevant.Position = d.Position;
      if (d.KnockedOut !== undefined) relevant.KnockedOut = d.KnockedOut;
      if (Object.keys(relevant).length > 0) lines[num] = relevant;
    }
    stored = { Lines: lines, SessionPart: data.SessionPart };
  }
  RAW_SIGNALR_BUFFER[topic].push({ ts: new Date().toISOString(), data: stored });
  if (RAW_SIGNALR_BUFFER[topic].length > RAW_SIGNALR_MAX) {
    RAW_SIGNALR_BUFFER[topic].shift();
  }
}

export function getRawSignalRDebug() {
  return {
    connected: isRunning && ws !== null,
    buffer: RAW_SIGNALR_BUFFER,
  };
}

// ── Recording ────────────────────────────────────────────────────────────────
// The key every message is filed under: the session the feed says it is
// serving, taken from SessionInfo itself rather than from currentState.
let recordingKey = null;
// When that session was finalised (UTC ms), if it was.
let recordingFinalisedAt = null;
// A finished session is recorded this much longer, then not at all. The feed
// keeps serving it for hours (until the next one), and every heartbeat and
// reconnect snapshot would land in it — a race once ended up with 24 h of
// rows. Same margin the idle supervisor keeps it on screen for.
export const RECORD_AFTER_FINAL_MS = 30 * 60_000;
let closedLogged = false;

/** Returns true when the feed moved on to a different session. */
function noteSessionInfo(info) {
  const key = info?.Key;
  if (key == null) return false;
  const rolledOver = recordingKey !== null && recordingKey !== key;
  if (recordingKey !== key) {
    recordingKey = key;
    closedLogged = false;
    try {
      recordingFinalisedAt = getRecording(key)?.finalised_ts ?? null;
    } catch {
      recordingFinalisedAt = null;
    }
  }
  if (recordingClosed(Date.now())) return rolledOver;
  try {
    upsertRecording(key, sessionInfoMeta(info));
  } catch (err) {
    console.warn(`[signalr] Failed to register recording ${key}: ${err.message}`);
  }
  return rolledOver;
}

function noteFinalised(ts) {
  if (recordingKey == null || recordingFinalisedAt != null) return;
  recordingFinalisedAt = ts;
  try {
    markRecordingFinalised(recordingKey, ts);
  } catch (err) {
    console.warn(`[signalr] Failed to mark finalised: ${err.message}`);
  }
}

/** When a SessionData status series says the session was finalised, or null. */
function finalisedAtFromSeries(sessionData) {
  const series = sessionData?.StatusSeries;
  if (!series) return null;
  for (const entry of Array.isArray(series) ? series : Object.values(series)) {
    if (entry?.SessionStatus !== "Finalised") continue;
    const ms = Date.parse(toUtcISO(entry.Utc) ?? "");
    if (Number.isFinite(ms)) return ms;
  }
  return null;
}

function recordingClosed(ts) {
  const closed =
    recordingFinalisedAt != null && ts > recordingFinalisedAt + RECORD_AFTER_FINAL_MS;
  if (closed && !closedLogged) {
    closedLogged = true;
    console.log(
      `[signalr] Session ${recordingKey} was finalised over ${RECORD_AFTER_FINAL_MS / 60000} min ago — no longer recording it`,
    );
  }
  return closed;
}

function record(topic, data, ts) {
  if (recordingKey == null || recordingClosed(ts)) return;
  try {
    queueSignalREvent(recordingKey, topic, ts, JSON.stringify(data));
  } catch (err) {
    console.warn(`[signalr] Failed to record ${topic}: ${err.message}`);
  }
}

/**
 * Subscribe completion: the full state of every topic. Recorded whole, on every
 * connect, because it is the only place driver names, teams and colours come
 * from — a replay starts by applying it, exactly as this client does.
 */
function onSnapshot(result) {
  const ts = Date.now();
  noteSessionInfo(result.SessionInfo);
  // Connecting to a session that already ended: learn when, from the feed.
  const finalised = finalisedAtFromSeries(result.SessionData);
  if (finalised != null) noteFinalised(finalised);
  for (const [topic, data] of Object.entries(result)) recordRawSignalR(topic, data);
  record("__snapshot", result, ts);
  if (recordingKey != null && !recordingClosed(ts)) {
    try {
      markRecordingSnapshot(recordingKey);
    } catch (err) {
      console.warn(`[signalr] Failed to mark snapshot: ${err.message}`);
    }
  }
  console.log(`[signalr] Snapshot: ${Object.keys(result).length} topics`);
  processor?.handleSnapshot(result);
}

function onDelta(topic, data) {
  const ts = Date.now();
  recordRawSignalR(topic, data);
  const rolledOver = topic === "SessionInfo" && noteSessionInfo(data);
  record(topic, data, ts);
  if (topic === "SessionData" && latestSessionStatus(data) === "Finalised") {
    noteFinalised(ts);
  }
  processor?.handle(topic, data, false);
  if (rolledOver) {
    // Reconnect so the new session starts from its own snapshot, both on
    // screen and in its recording.
    console.log(`[signalr] Feed moved on to session ${recordingKey} — resubscribing`);
    ws?.close();
  }
}

/** A frame may pack several RS-delimited messages. */
function parseFrames(raw) {
  const messages = [];
  for (const part of raw.toString().split(RS)) {
    if (!part) continue;
    try {
      messages.push(JSON.parse(part));
    } catch {
      /* partial or garbage frame — skip */
    }
  }
  return messages;
}

// ── Connection ───────────────────────────────────────────────────────────────
/**
 * Everything the feed needs to authenticate. The token comes from f1-auth.js:
 * an automatic sign-in with F1_USERNAME/F1_PASSWORD, or the manual
 * F1_LIVETIMING_TOKEN. Returns null when there is neither. Shared by the live
 * client and by the one-shot liveness probe.
 */
async function buildAuthContext({ log = false, forceRenew = false } = {}) {
  const feedToken = await getFeedToken({ forceRenew });
  if (!feedToken) return null;
  const { token, subscriptionToken, source } = feedToken;

  // The nested subscription token unlocks the gated .z topics; present it as
  // a Bearer header. The outer token in the query only covers the public
  // topics. No subscription token = Access/free tier → Position.z and
  // CarData.z get subscribed but deliver 0 messages.
  if (log && subscriptionToken) {
    console.log(
      `[signalr] Token from ${source} — sending Bearer for gated topics (Position.z/CarData.z)`,
    );
  } else if (log) {
    console.warn(
      `[signalr] No subscription token (${source}) — Position.z/CarData.z will deliver 0 messages`,
    );
  }

  return {
    source,
    authQS: `authToken=${encodeURIComponent(token)}`,
    subscriptionToken,
    headers: {
      ...COMMON_HEADERS,
      ...(subscriptionToken
        ? { Authorization: `Bearer ${subscriptionToken}` }
        : {}),
    },
  };
}

/**
 * Step 1 of the handshake: negotiate (POST). Returns a connectionToken AND sets
 * AWSALB sticky cookies. The WebSocket MUST send those cookies back, or the load
 * balancer routes it to a different backend that doesn't know our
 * connectionToken → 404.
 *
 * `{ status: 401 }` means the token is missing/expired; the caller decides
 * whether to back off (live client) or give up (probe).
 */
async function negotiateConnection(auth) {
  // Bounded: a negotiate that never answers would hang the caller for good.
  const negRes = await fetch(`${NEGOTIATE_URL}&${auth.authQS}`, {
    method: "POST",
    headers: auth.headers,
    signal: AbortSignal.timeout(15_000),
  });
  if (negRes.status === 401) return { status: 401 };
  if (!negRes.ok) throw new Error(`Negotiate failed: ${negRes.status}`);

  const neg = await negRes.json();
  const connToken = neg.connectionToken;
  if (!connToken) throw new Error("No connectionToken in negotiate response");

  const setCookies = negRes.headers.getSetCookie
    ? negRes.headers.getSetCookie()
    : [negRes.headers.get("set-cookie")].filter(Boolean);

  return {
    status: 200,
    connToken,
    stickyCookie: setCookies.map((c) => c.split(";")[0]).join("; "),
  };
}

/**
 * Step 2: the WebSocket URL. SignalR's JWT auth for the WebSocket transport
 * reads the token from the `access_token` query param, so the nested
 * subscription token (which unlocks Position.z / CarData.z) goes there too.
 */
function buildWsUrl(auth, connToken) {
  const subQS = auth.subscriptionToken
    ? `&access_token=${encodeURIComponent(auth.subscriptionToken)}`
    : "";
  return `${WS_BASE}?id=${encodeURIComponent(connToken)}&${auth.authQS}${subQS}`;
}

/**
 * Auth + negotiate, signing in again once if the feed rejects a token that
 * came from a sign-in (it may be revoked before its expiry). Returns
 * `{ auth: null }` when there are no credentials at all.
 */
async function authenticateAndNegotiate({ log = false } = {}) {
  let auth = await buildAuthContext({ log });
  if (!auth) return { auth: null };
  let neg = await negotiateConnection(auth);
  if (neg.status === 401 && auth.source.startsWith("sign-in")) {
    console.warn("[signalr] Feed rejected the signed-in token — signing in again");
    invalidateFeedToken();
    auth = await buildAuthContext({ log, forceRenew: true });
    if (!auth) return { auth: null };
    neg = await negotiateConnection(auth);
  }
  return { auth, neg };
}

/** SignalR Core handshake + Subscribe, the first two frames of any connection. */
function sendHandshake(socket, topics) {
  socket.send(JSON.stringify({ protocol: "json", version: 1 }) + RS);
  socket.send(
    JSON.stringify({
      type: 1,
      invocationId: "0",
      target: "Subscribe",
      arguments: [topics],
    }) + RS,
  );
}

async function connect() {
  if (!isRunning) return;

  try {
    const { auth, neg } = await authenticateAndNegotiate({ log: true });
    if (!auth) {
      // No credentials and no token → nothing to connect to. Don't
      // reconnect-spam; the proxy stays on the demo.
      console.warn(
        "[signalr] No F1 credentials (F1_USERNAME/F1_PASSWORD or F1_LIVETIMING_TOKEN) — live timing unavailable. Skipping SignalR.",
      );
      return;
    }
    if (neg.status === 401) {
      // Expired manual token, or a sign-in that keeps failing. Back off long
      // instead of hammering every 5 s.
      console.error(
        `[signalr] Negotiate 401 — token (${auth.source}) rejected. ` +
          (auth.source === "env"
            ? "Refresh F1_LIVETIMING_TOKEN or set F1_USERNAME/F1_PASSWORD. "
            : "") +
          "Backing off 5 min.",
      );
      if (isRunning) scheduleReconnect(300000);
      return;
    }

    ws = new WebSocket(buildWsUrl(auth, neg.connToken), {
      headers: { ...auth.headers, Cookie: neg.stickyCookie },
    });

    ws.on("open", () => {
      // Handshake must be the very first frame, then Subscribe.
      sendHandshake(ws, SUBSCRIBE_TOPICS);

      console.log("[signalr] Connected to F1 live timing (SignalR Core)");

      // Application-level keepalive: SignalR Core drops the connection if the
      // server receives nothing within its client-timeout window (~30s).
      clearInterval(pingInterval);
      pingInterval = setInterval(() => {
        if (ws?.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 6 }) + RS);
        }
      }, 15000);
    });

    ws.on("message", (raw) => {
      for (const msg of parseFrames(raw)) {
        if (msg.type === 1 && Array.isArray(msg.arguments)) {
          // Invocation = live feed. arguments = [topic, data, timestamp].
          onDelta(msg.arguments[0], msg.arguments[1]);
        } else if (
          msg.type === 3 &&
          msg.result &&
          typeof msg.result === "object"
        ) {
          // Completion of our Subscribe: the full snapshot, keyed by topic.
          // Authoritative, so an absent InPit clears stale state.
          onSnapshot(msg.result);
        } else if (msg.type === 7) {
          // Server-initiated close.
          console.log(`[signalr] Server close: ${msg.error || "(no reason)"}`);
        } else if (msg.error && msg.type === undefined) {
          // Handshake response is `{}` on success or `{error}` on failure.
          console.error(`[signalr] Handshake error: ${msg.error}`);
        }
        // type 6 (ping) and the empty handshake ack are ignored.
      }
    });

    ws.on("close", (code) => {
      console.log(`[signalr] Disconnected (${code})`);
      clearInterval(pingInterval);
      ws = null;
      if (isRunning) scheduleReconnect();
    });

    ws.on("error", (err) => {
      console.error("[signalr] WebSocket error:", err.message);
      ws?.close();
    });
  } catch (err) {
    console.error("[signalr] Connection failed:", err.message);
    if (isRunning) scheduleReconnect();
  }
}

function scheduleReconnect(delayMs = 5000) {
  clearTimeout(reconnectTimeout);
  reconnectTimeout = setTimeout(() => {
    if (isRunning) connect();
  }, delayMs);
}

// ── Public API ───────────────────────────────────────────────────────────────

/**
 * Start the SignalR client.
 * Safe to call multiple times — does nothing if already running.
 * @param {Function} broadcast  broadcastSSE(event, data) from server.js
 * @param {Object}   stateRef   the shared currentState object (mutated in place)
 */
export function startSignalR(broadcast, stateRef) {
  if (isRunning) return;
  isRunning = true;
  seedState(stateRef);
  processor = createFeedProcessor({ state: stateRef, broadcast });

  console.log(
    "[signalr] Starting F1 live timing client (segments + sector times)...",
  );
  connect();
}

/**
 * Stop the SignalR client and cancel any pending reconnect.
 */
export function stopSignalR() {
  isRunning = false;
  clearTimeout(reconnectTimeout);
  clearInterval(pingInterval);
  ws?.close();
  ws = null;
  // A stopped client knows nothing: dropping the processor also drops its
  // SessionInfo, which would otherwise vouch for a source no longer there.
  processor?.stop();
  processor = null;
  recordingKey = null;
  recordingFinalisedAt = null;
  flushSignalREvents();
}

/**
 * Returns true if the WebSocket is currently open.
 */
export function isSignalRRunning() {
  return isRunning && ws !== null && ws.readyState === WebSocket.OPEN;
}

/**
 * True while the client is *meant* to be connected — including the gaps where
 * it is retrying with backoff (a dropped socket, an expired token). The idle
 * supervisor gates on this rather than on isSignalRRunning(): a client stuck
 * retrying forever is precisely the case that needs rescuing into replay, and
 * it has no open socket to be seen by.
 */
export function isSignalRActive() {
  return isRunning;
}

/**
 * What the running client last heard about the session on air. Tri-state
 * `live`: the idle supervisor uses it to tell a quiet live session (red flag,
 * a gap between practice runs) from a feed that has gone dead, without opening
 * a second connection.
 */
export function getFeedLiveness() {
  return processor ? processor.liveness() : decideFeedLiveness(null);
}

// Only SessionInfo/SessionData matter for the verdict; the rest are there
// because a session on air keeps pushing them, which is the fallback evidence
// when SessionInfo never arrives.
const PROBE_TOPICS = [
  "SessionInfo",
  "SessionData",
  "TrackStatus",
  "ExtrapolatedClock",
  "TimingData",
];

/**
 * One-shot, read-only question to the official feed: is a session on air right
 * now? Opens its own short-lived connection, reads the subscribe snapshot and
 * closes — it never touches currentState and never broadcasts, so it is safe to
 * call while replay owns the dashboard.
 *
 * This is the only way out of replay: OpenF1's REST answers 401 for its entire
 * API *during* a live session, so it cannot say a session started. Tri-state
 * `live`, same contract as decideFeedLiveness().
 */
export async function probeLiveSession({ timeoutMs = 15_000 } = {}) {
  // The live client already holds a connection; its own state is the better
  // answer and a second socket would be pointless.
  if (isRunning) return { ...getFeedLiveness(), source: "live-client" };

  let auth;
  let neg;
  try {
    ({ auth, neg } = await authenticateAndNegotiate());
  } catch (err) {
    return {
      live: null,
      reason: `negotiate failed (${err.cause?.code ?? err.name ?? ""} ${err.message})`.trim(),
      source: "probe",
    };
  }
  if (!auth) return { live: null, reason: "no F1 credentials", source: "probe" };
  if (neg.status === 401) {
    return {
      live: null,
      reason: `negotiate 401 — token (${auth.source}) rejected`,
      source: "probe",
    };
  }

  return new Promise((resolve) => {
    let socket;
    try {
      socket = new WebSocket(buildWsUrl(auth, neg.connToken), {
        headers: { ...auth.headers, Cookie: neg.stickyCookie },
      });
    } catch (err) {
      resolve({ live: null, reason: `probe socket failed (${err.message})`, source: "probe" });
      return;
    }

    let info = null;
    let status = "";
    let deltas = 0;
    let settled = false;

    const finish = (fallbackReason) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeAllListeners();
      // Closing a socket that is still connecting makes ws emit 'error'; with
      // no listener left that is an uncaught exception and takes the whole
      // proxy down (2026-12-01 07:55).
      socket.on("error", () => {});
      try {
        socket.close();
      } catch {
        /* already gone */
      }
      const verdict = decideFeedLiveness(info, status, null);
      // No SessionInfo at all, yet timing frames keep coming: something is
      // running out there, and standing still in replay would be worse.
      if (verdict.live === null && deltas >= 3) {
        resolve({
          live: true,
          reason: `${deltas} live frames without SessionInfo`,
          deltas,
          source: "probe",
        });
        return;
      }
      resolve({ ...verdict, reason: verdict.reason || fallbackReason, deltas, source: "probe" });
    };

    const timer = setTimeout(() => finish("probe timed out"), timeoutMs);
    timer.unref?.();

    socket.on("open", () => sendHandshake(socket, PROBE_TOPICS));

    socket.on("message", (raw) => {
      for (const msg of parseFrames(raw)) {
        if (msg.type === 3 && msg.result && typeof msg.result === "object") {
          // Subscribe completion = full snapshot of every topic.
          if (msg.result.SessionInfo) info = { ...(info || {}), ...msg.result.SessionInfo };
          status = latestSessionStatus(msg.result.SessionData) || status;
        } else if (msg.type === 1 && Array.isArray(msg.arguments)) {
          const [topic, data] = msg.arguments;
          if (topic === "SessionInfo" && data) info = { ...(info || {}), ...data };
          else if (topic === "SessionData") status = latestSessionStatus(data) || status;
          else deltas++;
        }
      }
      // Answer as soon as the snapshot is conclusive instead of waiting out the
      // timeout — the watchdog is holding a replay the viewer is staring at.
      if (info && decideFeedLiveness(info, status, null).live !== null) finish("");
    });

    socket.on("error", (err) => finish(`probe socket error (${err.message})`));
    socket.on("close", () => finish("feed closed the probe connection"));
  });
}
