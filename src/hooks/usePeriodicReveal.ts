"use client";

import { useEffect, useState } from "react";

const FADE_MS = 300;

export interface Reveal {
  open: boolean;
  shown: boolean;
}

export function usePeriodicReveal(enabled: boolean, everyMs: number, forMs: number): Reveal {
  const [open, setOpen] = useState(false);
  const [shown, setShown] = useState(false);

  useEffect(() => {
    setOpen(false);
    setShown(false);
    if (!enabled) return;
    const timeouts: ReturnType<typeof setTimeout>[] = [];
    const later = (fn: () => void, ms: number) => timeouts.push(setTimeout(fn, ms));
    const cycle = () => {
      setOpen(true);
      later(() => setShown(true), FADE_MS);
      later(() => setShown(false), FADE_MS + forMs);
      later(() => setOpen(false), 2 * FADE_MS + forMs);
    };
    const timer = setInterval(cycle, everyMs);
    return () => {
      clearInterval(timer);
      timeouts.forEach(clearTimeout);
    };
  }, [enabled, everyMs, forMs]);

  return { open, shown };
}
