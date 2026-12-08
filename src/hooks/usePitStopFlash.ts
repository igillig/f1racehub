import { useEffect, useRef, useState } from "react";
import type { PitStop } from "@/types/f1";

export const PIT_STOP_FLASH_MS = 5000;

// Only a stop that arrives after mount flashes; the proxy keeps the last stop all session.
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  return shown;
}
