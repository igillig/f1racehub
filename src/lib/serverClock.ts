// Proxy clock estimate: the minimum of recent local - server samples (latency only ever inflates a sample).
const SAMPLE_TTL_MS = 120_000;

const MAX_SAMPLES = 240;

export interface ServerClock {
  sample(serverTs: number): void;
  now(): number;
}

export function createServerClock(): ServerClock {
  const offsets: number[] = [];
  const takenAt: number[] = [];

  return {
    sample(serverTs: number) {
      if (!Number.isFinite(serverTs) || serverTs <= 0) return;
      const at = Date.now();
      offsets.push(at - serverTs);
      takenAt.push(at);
      // A backlog replayed on connect gives wildly inflated samples.
      while (takenAt.length > 0 && at - takenAt[0] > SAMPLE_TTL_MS) {
        takenAt.shift();
        offsets.shift();
      }
      while (offsets.length > MAX_SAMPLES) {
        takenAt.shift();
        offsets.shift();
      }
    },

    now() {
      if (offsets.length === 0) return Date.now();
      let smallest = offsets[0];
      for (const offset of offsets) {
        if (offset < smallest) smallest = offset;
      }
      return Date.now() - smallest;
    },
  };
}
