"use client";

import { useEffect, useRef, useState } from "react";

export type GapPrimary = "gap" | "interval";

export function useGapPrimary(sessionName?: string) {
  const isRace = /^(Race|Sprint)$/i.test(sessionName || "");

  const [gapPrimary, setGapPrimary] = useState<GapPrimary>(
    isRace ? "interval" : "gap",
  );

  const appliedForRef = useRef<boolean | null>(sessionName ? isRace : null);

  useEffect(() => {
    if (!sessionName || appliedForRef.current === isRace) return;
    appliedForRef.current = isRace;
    setGapPrimary(isRace ? "interval" : "gap");
  }, [isRace, sessionName]);

  const toggle = () =>
    setGapPrimary((current) => (current === "gap" ? "interval" : "gap"));

  return { gapPrimary, toggle };
}
