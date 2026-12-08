// Every broadcast frame plus periodic snapshots, so a viewer behind live starts from the past, not the present.
// Records even with no clients connected: that is what makes the first page load spoiler-free.
export const MAX_DELAY_MS = 60_000;

const SNAPSHOT_INTERVAL_MS = 10_000;

const MAX_BYTES = 8 * 1024 * 1024;

export function createStreamBuffer({
  maxDelayMs = MAX_DELAY_MS,
  snapshotIntervalMs = SNAPSHOT_INTERVAL_MS,
  maxBytes = MAX_BYTES,
} = {}) {
  // Stitched by seq, not timestamp: a control event can share a millisecond with a frame.
  const frames = [];
  const snapshots = [];
  let seq = 0;
  let bytes = 0;
  let lastSnapshotTs = 0;

  function release(entry) {
    if (entry) bytes -= entry.frame.length;
  }

  function dropOldestSegment() {
    if (snapshots.length === 0) {
      release(frames.shift());
      return;
    }
    release(snapshots.shift());
    const floor = snapshots.length > 0 ? snapshots[0].seq : Infinity;
    while (frames.length > 0 && frames[0].seq <= floor) release(frames.shift());
  }

  function prune(now) {
    while (
      snapshots.length > 1 &&
      snapshots[0].ts < now - maxDelayMs - snapshotIntervalMs
    ) {
      dropOldestSegment();
    }
    if (snapshots.length === 0) {
      const floor = now - maxDelayMs - snapshotIntervalMs;
      while (frames.length > 0 && frames[0].ts < floor) release(frames.shift());
    }
    // Never drop the last snapshot: it is the only base left to replay onto.
    while (bytes > maxBytes) {
      if (snapshots.length > 1) dropOldestSegment();
      else if (frames.length > 0) release(frames.shift());
      else break;
    }
  }

  return {
    record(frame, ts) {
      seq += 1;
      frames.push({ seq, ts, frame });
      bytes += frame.length;
      prune(ts);
    },

    snapshotDue(ts) {
      return ts - lastSnapshotTs >= snapshotIntervalMs;
    },

    recordSnapshot(frame, ts) {
      lastSnapshotTs = ts;
      snapshots.push({ seq, ts, frame });
      bytes += frame.length;
      prune(ts);
    },

    backlogFor(delayMs, now = Date.now()) {
      const cutoff = now - delayMs;
      let base = null;
      for (const snapshot of snapshots) {
        if (snapshot.ts > cutoff) break;
        base = snapshot;
      }
      if (!base) base = snapshots[0] ?? null;
      if (!base) return null;

      const tail = [];
      for (const frame of frames) {
        if (frame.seq > base.seq) tail.push(frame.frame);
      }
      return {
        snapshot: base.frame,
        snapshotTs: base.ts,
        frames: tail,
        coverageMs: now - base.ts,
      };
    },

    stats(now = Date.now()) {
      const oldest = snapshots[0]?.ts ?? frames[0]?.ts ?? now;
      return {
        maxDelayMs,
        coverageMs: now - oldest,
        frames: frames.length,
        snapshots: snapshots.length,
        kb: Math.round(bytes / 1024),
      };
    },
  };
}
