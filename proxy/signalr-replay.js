/**
 * Replay of a recorded live session: the messages the official feed sent,
 * played back through the same processor the live client uses, at the pace
 * they arrived. Downstream — SSE, delay buffer, browser — cannot tell it from
 * a live session, which is the point: it doubles as the way to test the live
 * path outside race weekends.
 *
 * Log tag: [Replay]
 */

import * as store from "./session-store.js";
import { createFeedProcessor, seedState } from "./signalr-processor.js";

const TICK_MS = 100;
// From shortly before the session goes green, so the grid and the
// installation laps are there when it does.
const PRE_START_MS = 2 * 60_000;
// After the result is confirmed, before looping.
const POST_FINAL_MS = 60_000;
const REBUILD_SLICE_MS = 5 * 60_000;

let running = false;
let generation = 0;
let timer = null;
let broadcastFn = null;
let stateRef = null;
let processor = null;
let rec = null; // the recordings row being played
let windowStart = 0; // recorded ms where playback starts
let windowEnd = 0; // recorded ms where it loops
let realStart = 0; // Date.now() matching windowStart + elapsed
let cursor = 0; // recorded ms already applied
// Why the last attempt did not play a recording, for /health.
let lastSkipReason = null;

/**
 * Recorded start/end of the part worth watching, or null with a reason.
 *
 * The start needs a snapshot at or before it to rebuild from — the one that
 * covers the session's start, NOT the newest: the live client keeps
 * recording snapshots into a session long after it ended (the feed serves it
 * for hours), and starting from one of those leaves nothing to play.
 */
function playbackWindow(r) {
  const key = r.session_key;
  const end = r.finalised_ts != null ? r.finalised_ts + POST_FINAL_MS : r.last_ts;
  const started = store.firstStatusTs(key, "Started");
  let start = (started ?? r.first_ts) - PRE_START_MS;
  if (!store.getRecordingSnapshot(key, start)) {
    // Recording began after that point: start at its first snapshot.
    const first = store.getFirstRecordingSnapshotAfter(key, start);
    if (!first) return { reason: `${key}: no snapshot before its end` };
    start = first.ts;
  }
  if (!(end > start)) return { reason: `${key}: empty window` };
  return { start, end };
}

/** The newest recording that can actually be played, with its window. */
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

/** Why the newest recording isn't the one playing, or null. For /health. */
export function recordingReplayNote() {
  return lastSkipReason;
}

function clearState() {
  for (const key of Object.keys(stateRef)) delete stateRef[key];
}

/**
 * Rebuild the state as it was at recorded time `target`: the newest snapshot
 * before it, then every message since — silently, with GPS frames applied at
 * once. Leaves the processor live (broadcasting, GPS spread over time) and the
 * clock mapped so that `target` is now.
 */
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
  // In slices: a seek deep into a race would otherwise parse it all at once.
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
  // A reconnect mid-recording stored a fresh snapshot: the live client applied
  // it as one, so does the replay.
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

/** Start from the newest usable recording. Returns false when there is none. */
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

/** Session key being played, or null. */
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

/** Jump to `targetOffsetMs` from the start of the window. */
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
