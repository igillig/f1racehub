// Builds a circuit outline from a lap of recorded Position.z when api.multiviewer.app doesn't know the circuit.
// Same shape as multiviewer's response, cached on disk.
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { getRecordedTopic } from "./session-store.js";
import { decodeFeedPayload, toUtcISO } from "./state-utils.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.dirname(
  process.env.DB_PATH || path.join(__dirname, "data", "f1-sessions.db"),
);
const CIRCUITS_DIR = path.join(DATA_DIR, "circuits");

const MIN_POINTS = 150;
const MAX_CLOSURE_RATIO = 0.08;
const MAX_LOOP_MS = 4 * 60 * 1000;
const NEGATIVE_CACHE_MS = 60 * 1000;

// Raw GPS comes out roughly north-up; degrees on top of TrackMap's ROTATION_FIX.
const ROTATION_BY_CIRCUIT = {
  153: 270,
};

const memCache = new Map();
const inFlight = new Map();
const lastFailure = new Map();

function cachePath(circuitKey) {
  return path.join(CIRCUITS_DIR, `${circuitKey}.json`);
}

function loadFromDisk(circuitKey) {
  try {
    const raw = fs.readFileSync(cachePath(circuitKey), "utf8");
    const data = JSON.parse(raw);
    if (Array.isArray(data.x) && data.x.length >= MIN_POINTS) return data;
  } catch {
  }
  return null;
}

function saveToDisk(circuitKey, data) {
  try {
    fs.mkdirSync(CIRCUITS_DIR, { recursive: true });
    fs.writeFileSync(cachePath(circuitKey), JSON.stringify(data));
  } catch (err) {
    console.warn(`[circuit-map] Could not cache circuit ${circuitKey}:`, err.message);
  }
}

// Position.z samples per car, recorded from the feed: { num: [{ t, x, y }] } with parked and
// repeated points dropped.
function loadTracks(sessionKey) {
  const tracks = new Map();
  for (const row of getRecordedTopic(sessionKey, "Position.z")) {
    const payload = decodeFeedPayload(row.data);
    for (const frame of payload?.Position ?? []) {
      const t = Date.parse(toUtcISO(frame.Timestamp));
      for (const [num, e] of Object.entries(frame.Entries ?? {})) {
        if (!Number.isFinite(e?.X) || !Number.isFinite(e?.Y) || (e.X === 0 && e.Y === 0)) continue;
        if (!tracks.has(num)) tracks.set(num, []);
        const pts = tracks.get(num);
        const last = pts[pts.length - 1];
        if (last && last.x === e.X && last.y === e.Y) continue;
        pts.push({ t, x: e.X, y: e.Y });
      }
    }
  }
  for (const pts of tracks.values()) pts.sort((a, b) => a.t - b.t);
  return tracks;
}

function extent(pts) {
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const p of pts) {
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }
  return Math.hypot(maxX - minX, maxY - minY);
}

// The quickest closed loop a car drives is a flying lap: no lap timing needed, and a loop through
// the pit lane is always slower.
function fastestLoop(pts, diag) {
  const closeEnough = diag * 0.02;
  let best = null;
  for (let i = 0; i < pts.length; i += 10) {
    const a = pts[i];
    let away = false;
    for (let j = i + 1; j < pts.length; j++) {
      const b = pts[j];
      const dt = b.t - a.t;
      if (dt > MAX_LOOP_MS || (best && dt >= best.ms)) break;
      const d = Math.hypot(b.x - a.x, b.y - a.y);
      if (!away) {
        away = d > diag * 0.3;
        continue;
      }
      if (d <= closeEnough) {
        const loop = pts.slice(i, j + 1);
        if (loop.length >= MIN_POINTS && extent(loop) >= diag * 0.9) best = { ms: dt, loop };
        break;
      }
    }
  }
  return best;
}

function buildOutline(loop) {
  const x = loop.map((p) => p.x);
  const y = loop.map((p) => p.y);
  const diag = extent(loop);
  if (x.length < MIN_POINTS || diag <= 0) return null;
  const closure = Math.hypot(x[0] - x[x.length - 1], y[0] - y[y.length - 1]);
  if (closure / diag > MAX_CLOSURE_RATIO) return null;
  return { x, y };
}

async function build(circuitKey, session) {
  const sessionKey = session.session_key;
  const tracks = loadTracks(sessionKey);
  const diag = extent([...tracks.values()].flat());

  let best = null;
  for (const [num, pts] of tracks) {
    const found = fastestLoop(pts, diag);
    if (found && (!best || found.ms < best.ms)) best = { ...found, driverNumber: Number(num) };
  }
  const outline = best && buildOutline(best.loop);
  if (!outline) {
    console.log(
      `[circuit-map] Circuit ${circuitKey}: no complete lap recorded yet in session ${sessionKey} (${tracks.size} cars with GPS)`,
    );
    return null;
  }

  console.log(
    `[circuit-map] Circuit ${circuitKey} (${session.circuit_short_name}) built from a ${(best.ms / 1000).toFixed(1)}s lap of #${best.driverNumber}, ${outline.x.length} points`,
  );
  return {
    ...outline,
    rotation: 0,
    corners: [],
    source: "feed-gps",
    circuitKey: Number(circuitKey),
    circuitName: session.circuit_short_name,
    sessionKey,
    driverNumber: best.driverNumber,
    lapMs: best.ms,
    generatedAt: new Date().toISOString(),
  };
}

function withRotation(key, data) {
  const rotation = ROTATION_BY_CIRCUIT[key];
  return rotation === undefined ? data : { ...data, rotation };
}

export async function getCircuitMap(circuitKey, session) {
  const key = String(circuitKey);
  if (memCache.has(key)) return withRotation(key, memCache.get(key));

  const cached = loadFromDisk(key);
  if (cached) {
    memCache.set(key, cached);
    return withRotation(key, cached);
  }

  if (!session?.session_key) return null;
  if (String(session.circuit_key) !== key) return null;

  const failedAt = lastFailure.get(key) || 0;
  if (Date.now() - failedAt < NEGATIVE_CACHE_MS) return null;

  if (inFlight.has(key)) return inFlight.get(key);

  const p = build(key, session)
    .then((data) => {
      if (data) {
        memCache.set(key, data);
        saveToDisk(key, data);
        lastFailure.delete(key);
        return withRotation(key, data);
      }
      lastFailure.set(key, Date.now());
      return null;
    })
    .catch((err) => {
      console.warn(`[circuit-map] Build failed for circuit ${key}:`, err.message);
      lastFailure.set(key, Date.now());
      return null;
    })
    .finally(() => inFlight.delete(key));
  inFlight.set(key, p);
  return p;
}
