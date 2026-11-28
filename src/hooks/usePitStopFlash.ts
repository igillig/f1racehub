import { useEffect, useRef, useState } from "react";
import type { PitStop } from "@/types/f1";

/** How long the stop time replaces PIT/OUT in the badge. */
export const PIT_STOP_FLASH_MS = 5000;

/**
 * The pit stop time (stationary, e.g. "2.4") to show in the PIT/OUT badge, or
 * null.
 *
 * Returns it for PIT_STOP_FLASH_MS after a *new* stop arrives (a different
 * duration or lap). The stop already present on mount is not shown: opening
 * the page a minute after a stop shouldn't flash it, and the proxy keeps the
 * last stop per driver for the whole session.
 */
export function usePitStopFlash(pitStop: PitStop | undefined): string | null {
  const key = pitStop ? `${pitStop.duration}|${pitStop.lap ?? ""}` : null;
  const seenKey = useRef<string | null | undefined>(undefined);
  const [shown, setShown] = useState<string | null>(null);

  useEffect(() => {
    const first = seenKey.current === undefined;
    const changed = seenKey.current !== key;
    seenKey.current = key;
    if (first || !changed || !pitStop) return;

    setShown(pitStop.duration.toFixed(1));
    const timer = setTimeout(() => setShown(null), PIT_STOP_FLASH_MS);
    return () => clearTimeout(timer);
    // key captures everything that matters about pitStop
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  return shown;
}
