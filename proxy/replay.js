// The demo when nothing is on air: a recorded feed session, replayed through the same processor as the
// live client at its original pace. Downstream it is indistinguishable from live, so it doubles as a
// test of the live path.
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
// Set from the dev replay bar: play this recording instead of the newest one.
let pinnedKey = null;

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

function bestRecording() {
  const reasons = [];
  const usable = store.usableRecordings();
  const pinned = usable.find((r) => r.session_key === pinnedKey);
  for (const candidate of pinned ? [pinned, ...usable] : usable) {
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

export function replayNote() {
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
  stopPlayback();
  for (const key of Object.keys(state)) delete state[key];
  broadcast("reset", {});
  startReplay(broadcast, state);
}

export function startReplay(broadcast, state) {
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
  try {
    rebuildAt(windowStart);
  } catch (err) {
    console.error(`[Replay] Recording ${rec.session_key} failed to start:`, err.message);
    stopPlayback();
    return false;
  }
  broadcastFn("initial", stateRef);
  console.log(
    `[Replay] Playing recording ${rec.session_key} (${rec.name ?? "?"} ${rec.location ?? ""}) — ` +
      `${Math.round((windowEnd - windowStart) / 60000)} min from the live feed`,
  );
  timer = setTimeout(() => tick(gen), TICK_MS);
  return true;
}

function stopPlayback() {
  running = false;
  generation++;
  clearTimeout(timer);
  timer = null;
  processor?.stop();
  processor = null;
  rec = null;
}

export function stopReplay() {
  const wasRunning = running;
  stopPlayback();
  if (wasRunning) console.log("[Replay] Replay stopped");
}

export function isReplayRunning() {
  return running;
}

export function replayHasNewerSource() {
  if (!running || pinnedKey != null) return false;
  const best = bestRecording();
  return best != null && best.rec.session_key !== rec.session_key;
}

export function listReplayable() {
  return store
    .usableRecordings()
    .filter((r) => !playbackWindow(r).reason)
    .map((r) => ({
      sessionKey: r.session_key,
      name: r.name,
      meeting: r.meeting,
      location: r.location,
      date: r.date_start?.slice(0, 10) ?? null,
      source: r.source,
    }));
}

export function pinReplay(sessionKey) {
  pinnedKey = sessionKey;
}

export function getReplayStatus() {
  if (!running) return null;
  return {
    sessionKey: rec.session_key,
    currentOffsetMs: Math.max(0, cursor - windowStart),
    totalMs: windowEnd - windowStart,
  };
}

export function seekReplay(targetOffsetMs) {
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
