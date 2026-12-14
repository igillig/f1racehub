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
// /signalrcore needs a JWT from an F1 account; the classic /signalr endpoint answers 401.
const NEGOTIATE_URL = `https://${SIGNALR_HOST}/signalrcore/negotiate?negotiateVersion=1`;
const WS_BASE = `wss://${SIGNALR_HOST}/signalrcore`;

// SignalR Core's JSON protocol ends every message with the 0x1e record separator.
const RS = "\x1e";

const RECORD_ONLY_TOPICS = [
  "PitStopSeries",
  "PitLaneTimeCollection",
  "TyreStintSeries",
  "LapSeries",
  "TopThree",
  "DriverRaceInfo",
  "OvertakeSeries",
  "ChampionshipPrediction",
  "Heartbeat",
  "SessionStatus",
  "RcmSeries",
  "AudioStreams",
  "ContentStreams",
  "TlaRcm",
  "CurrentTyres",
  "DriverTracker",
  "WeatherDataSeries",
  "PitStop",
];

export const SUBSCRIBE_TOPICS = [
  "TimingData",
  "TimingStats",
  "TrackStatus",
  "ExtrapolatedClock",
  "LapCount",
  "DriverList",
  "RaceControlMessages",
  "WeatherData",
  "TimingAppData",
  "SessionInfo",
  "SessionData",
  "TeamRadio",
  "Position.z",
  "CarData.z",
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

const RAW_SIGNALR_BUFFER = {};
const RAW_SIGNALR_MAX = 20;

function recordRawSignalR(topic, data) {
  if (!RAW_SIGNALR_BUFFER[topic]) RAW_SIGNALR_BUFFER[topic] = [];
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

let recordingKey = null;
let recordingFinalisedAt = null;
// The feed keeps serving a finished session for hours; stop recording it after this grace.
export const RECORD_AFTER_FINAL_MS = 30 * 60_000;
let closedLogged = false;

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

// The Subscribe snapshot is the only source of driver names, teams and colours: record it on every connect.
function onSnapshot(result) {
  const ts = Date.now();
  noteSessionInfo(result.SessionInfo);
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
    // Reconnect so the new session starts from its own snapshot.
    console.log(`[signalr] Feed moved on to session ${recordingKey} — resubscribing`);
    ws?.close();
  }
}

function parseFrames(raw) {
  const messages = [];
  for (const part of raw.toString().split(RS)) {
    if (!part) continue;
    try {
      messages.push(JSON.parse(part));
    } catch {
    }
  }
  return messages;
}

async function buildAuthContext({ log = false, forceRenew = false } = {}) {
  const feedToken = await getFeedToken({ forceRenew });
  if (!feedToken) return null;
  const { token, subscriptionToken, source } = feedToken;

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
      // Position.z and CarData.z are only delivered with the F1 TV subscription token.
      ...(subscriptionToken
        ? { Authorization: `Bearer ${subscriptionToken}` }
        : {}),
    },
  };
}

async function negotiateConnection(auth) {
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

  // The WebSocket must send back negotiate's sticky-session cookie, or it lands on a node with no data.
  const setCookies = negRes.headers.getSetCookie
    ? negRes.headers.getSetCookie()
    : [negRes.headers.get("set-cookie")].filter(Boolean);

  return {
    status: 200,
    connToken,
    stickyCookie: setCookies.map((c) => c.split(";")[0]).join("; "),
  };
}

function buildWsUrl(auth, connToken) {
  const subQS = auth.subscriptionToken
    ? `&access_token=${encodeURIComponent(auth.subscriptionToken)}`
    : "";
  return `${WS_BASE}?id=${encodeURIComponent(connToken)}&${auth.authQS}${subQS}`;
}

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
      console.warn(
        "[signalr] No F1 credentials (F1_USERNAME/F1_PASSWORD or F1_LIVETIMING_TOKEN) — live timing unavailable. Skipping SignalR.",
      );
      return;
    }
    if (neg.status === 401) {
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
      sendHandshake(ws, SUBSCRIBE_TOPICS);

      console.log("[signalr] Connected to F1 live timing (SignalR Core)");

      // SignalR Core drops a client it hears nothing from within ~30 s.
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
          onDelta(msg.arguments[0], msg.arguments[1]);
        } else if (
          msg.type === 3 &&
          msg.result &&
          typeof msg.result === "object"
        ) {
          // Snapshot is authoritative: an absent InPit clears stale state.
          onSnapshot(msg.result);
        } else if (msg.type === 7) {
          console.log(`[signalr] Server close: ${msg.error || "(no reason)"}`);
        } else if (msg.error && msg.type === undefined) {
          console.error(`[signalr] Handshake error: ${msg.error}`);
        }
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

export function stopSignalR() {
  isRunning = false;
  clearTimeout(reconnectTimeout);
  clearInterval(pingInterval);
  ws?.close();
  ws = null;
  processor?.stop();
  processor = null;
  recordingKey = null;
  recordingFinalisedAt = null;
  flushSignalREvents();
}

export function isSignalRRunning() {
  return isRunning && ws !== null && ws.readyState === WebSocket.OPEN;
}

// Intent, not an open socket: a client retrying forever is exactly what the idle supervisor must rescue.
export function isSignalRActive() {
  return isRunning;
}

export function getFeedLiveness() {
  return processor ? processor.liveness() : decideFeedLiveness(null);
}

const PROBE_TOPICS = [
  "SessionInfo",
  "SessionData",
  "TrackStatus",
  "ExtrapolatedClock",
  "TimingData",
];

// Read-only, on its own short connection: safe to call while replay is on air.
// It is the only way out of replay, since OpenF1 answers 401 during live sessions.
export async function probeLiveSession({ timeoutMs = 15_000 } = {}) {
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
      // Closing a connecting socket emits 'error'; unhandled, it crashes the process.
      socket.on("error", () => {});
      try {
        socket.close();
      } catch {
      }
      const verdict = decideFeedLiveness(info, status, null);
      // No SessionInfo, yet timing keeps coming: something is on air.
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
          if (msg.result.SessionInfo) info = { ...(info || {}), ...msg.result.SessionInfo };
          status = latestSessionStatus(msg.result.SessionData) || status;
        } else if (msg.type === 1 && Array.isArray(msg.arguments)) {
          const [topic, data] = msg.arguments;
          if (topic === "SessionInfo" && data) info = { ...(info || {}), ...data };
          else if (topic === "SessionData") status = latestSessionStatus(data) || status;
          else deltas++;
        }
      }
      if (info && decideFeedLiveness(info, status, null).live !== null) finish("");
    });

    socket.on("error", (err) => finish(`probe socket error (${err.message})`));
    socket.on("close", () => finish("feed closed the probe connection"));
  });
}
