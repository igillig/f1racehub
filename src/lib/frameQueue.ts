// Frames not due yet. Raw JSON is kept: parsing on arrival would hold every object for the length of the delay.
export type StreamEventName = "initial" | "update" | "reset";

export interface PendingFrame {
  ts: number;
  event: StreamEventName;
  raw: string;
}

export interface FrameQueue {
  push(frame: PendingFrame): void;
  drainUpTo(ts: number): PendingFrame[];
  clear(): void;
  readonly size: number;
}

export function createFrameQueue(): FrameQueue {
  const pending: PendingFrame[] = [];

  return {
    push(frame: PendingFrame) {
      pending.push(frame);
    },

    drainUpTo(ts: number) {
      let due = 0;
      while (due < pending.length && pending[due].ts <= ts) due += 1;
      return due > 0 ? pending.splice(0, due) : [];
    },

    clear() {
      pending.length = 0;
    },

    get size() {
      return pending.length;
    },
  };
}
