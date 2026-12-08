"use client";

import { useCallback, useEffect, useState } from "react";

export const BROADCAST_DELAY_MAX_S = 60;

export const BROADCAST_DELAY_PRESETS = [0, 15, 30, 45, 60] as const;

const STORAGE_KEY = "f1-dashboard-broadcast-delay";

function sanitise(raw: string | null): number | null {
  if (raw === null) return null;
  const seconds = Number(raw);
  if (!Number.isFinite(seconds)) return null;
  return Math.min(Math.max(Math.round(seconds), 0), BROADCAST_DELAY_MAX_S);
}

export interface BroadcastDelay {
  seconds: number;
  delayMs: number;
  /** False until the stored preference is read: connecting live first would show the seconds the delay is meant to hide. */
  ready: boolean;
  setSeconds: (seconds: number) => void;
}

export function useBroadcastDelay(): BroadcastDelay {
  const [seconds, setStored] = useState(0);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    try {
      const saved = sanitise(window.localStorage.getItem(STORAGE_KEY));
      if (saved !== null) setStored(saved);
    } catch {
    }
    setReady(true);
  }, []);

  const setSeconds = useCallback((next: number) => {
    const clamped = Math.min(
      Math.max(Math.round(next), 0),
      BROADCAST_DELAY_MAX_S,
    );
    setStored(clamped);
    try {
      window.localStorage.setItem(STORAGE_KEY, String(clamped));
    } catch {
    }
  }, []);

  return { seconds, delayMs: seconds * 1000, ready, setSeconds };
}
