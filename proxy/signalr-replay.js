// Replays a recorded feed session through the same processor as the live client, at its original pace.
// Downstream it is indistinguishable from live, so it doubles as a test of the live path.
import * as store from "./session-store.js";
import { createFeedProcessor, seedState } from "./signalr-processor.js";

const TICK_MS = 100;
const PRE_START_MS = 2 * 60_000;
const POST_FINAL_MS = 60_000;
const REBUILD_SLICE_MS = 5 * 60_000;

let running = false;
let generation = 0;
let timer = null;
let broadcastFn = null;
let stateRef = null;
let processor = null;
let rec = null;
let windowStart = 0;
let windowEnd = 0;
let realStart = 0;
let cursor = 0;
let lastSkipReason = null;

// Start from the snapshot covering the session start, not the newest one: the live client keeps
// recording snapshots into a session long after it ended.
function playbackWindow(r) {
  const key = r.session_key;
  const end = r.finalised_ts != null ? r.finalised_ts + POST_FINAL_MS : r.last_ts;
  const started = store.firstStatusTs(key, "Started");
  let start = (started ?? r.first_ts) - PRE_START_MS;
  if (!store.getRecordingSnapshot(key, start)) {
    const first = store.getFirstRecordingSnapshotAfter(key, start);
    if (!first) return { reason: `${key}: no snapshot before its end` };
    start = first.ts;
  }
  if (!(end > start)) return { reason: `${key}: empty window` };
  return { start, end };
}

export function bestRecording() {
  const reasons = [];
  for (const candidate of store.usableRecordings()) {
    const window = playbackWindow(candidate);
    if (window.reason) {
      reasons.push(window.reason);
      continue;
    }
    lastSkipReason = reasons.length ? `skipped ${reasons.join("; ")}` : null;
    return { rec: candidate, ...window };
  }
  lastSkipReason = reasons.length
    ? `no playable recording (${reasons.join("; ")})`
    : "no finished recording with a snapshot";
  return null;
}

export function recordingReplayNote() {
  return lastSkipReason;
}

function clearState() {
  for (const key of Object.keys(stateRef)) delete stateRef[key];
}

function rebuildAt(target) {
  processor?.stop();
  clearState();
  seedState(stateRef);
  processor = createFeedProcessor({
    state: stateRef,
    broadcast: null,
    clockOffsetMs: Date.now() - target,
    immediatePositions: true,
    verbose: false,
  });
  const snapshot = store.getRecordingSnapshot(rec.session_key, target);
  const from = snapshot ? snapshot.ts : rec.first_ts - 1;
  if (snapshot) processor.handleSnapshot(snapshot.data);
  for (let t = from; t < target; t += REBUILD_SLICE_MS) {
    const upTo = Math.min(t + REBUILD_SLICE_MS, target);
    for (const row of store.getRecordingWindow(rec.session_key, t, upTo)) apply(row);
  }
  processor.setBroadcast(broadcastFn);
  processor.setImmediatePositions(false);
  realStart = Date.now() - (target - windowStart);
  cursor = target;
}

function apply(row) {
  if (row.topic === "__snapshot") processor.handleSnapshot(row.data);
  else processor.handle(row.topic, row.data, false);
}

function tick(gen) {
  if (!running || gen !== generation) return;
  try {
    const target = windowStart + (Date.now() - realStart);
    if (target > windowEnd) {
      loop();
      return;
    }
    for (const row of store.getRecordingWindow(rec.session_key, cursor, target)) apply(row);
    cursor = target;
  } catch (err) {
    // One bad row must not end playback: nothing else restarts it.
    console.error("[Replay] Recording tick failed:", err.message);
  }
  timer = setTimeout(() => tick(gen), TICK_MS);
}

function loop() {
  console.log(`[Replay] End of recording ${rec.session_key} — looping`);
  const broadcast = broadcastFn;
  const state = stateRef;
  stopRecordingReplay();
  for (const key of Object.keys(state)) delete state[key];
  broadcast("reset", {});
  startRecordingReplay(broadcast, state);
}

export function startRecordingReplay(broadcast, state) {
  if (running) return true;
  const best = bestRecording();
  if (!best) {
    console.warn(`[Replay] Not replaying a recording — ${lastSkipReason}`);
    return false;
  }
  if (lastSkipReason) console.warn(`[Replay] ${lastSkipReason}`);

  rec = best.rec;
  broadcastFn = broadcast;
  stateRef = state;
  windowStart = best.start;
  windowEnd = best.end;

  running = true;
  const gen = ++generation;
  rebuildAt(windowStart);
  broadcastFn("initial", stateRef);
  console.log(
    `[Replay] Playing recording ${rec.session_key} (${rec.name ?? "?"} ${rec.location ?? ""}) — ` +
      `${Math.round((windowEnd - windowStart) / 60000)} min from the live feed`,
  );
  timer = setTimeout(() => tick(gen), TICK_MS);
  return true;
}

export function stopRecordingReplay() {
  running = false;
  generation++;
  clearTimeout(timer);
  timer = null;
  processor?.stop();
  processor = null;
  rec = null;
}

export function isRecordingReplayRunning() {
  return running;
}

export function recordingReplayKey() {
  return running ? rec.session_key : null;
}

export function getRecordingReplayStatus() {
  if (!running) return null;
  return {
    sessionKey: rec.session_key,
    currentOffsetMs: Math.max(0, cursor - windowStart),
    totalMs: windowEnd - windowStart,
    dbMode: true,
    speed: 1,
    source: "signalr-recording",
  };
}

export function seekRecordingReplay(targetOffsetMs) {
  if (!running) return false;
  const target = windowStart + Math.min(Math.max(0, targetOffsetMs), windowEnd - windowStart);
  clearTimeout(timer);
  const gen = ++generation;
  try {
    rebuildAt(target);
    broadcastFn("reset", {});
    broadcastFn("initial", stateRef);
    const min = Math.floor((target - windowStart) / 60000);
    const sec = String(Math.floor(((target - windowStart) % 60000) / 1000)).padStart(2, "0");
    console.log(`[Replay] Seeked recording to ${min}:${sec}`);
    return true;
  } catch (err) {
    console.error("[Replay] Seek error:", err.message);
    return false;
  } finally {
    timer = setTimeout(() => tick(gen), TICK_MS);
  }
}
