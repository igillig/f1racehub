"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  densityForWidth,
  fullTableWidth,
  minTableWidth,
  placesExtraWidth,
  type Density,
  type SectorCounts,
} from "@/lib/timingDensity";

const MIN_MAP_WIDTH = 280;

const DEFAULT_TABLE_SHARE = 0.6;

// Stored as a share, not pixels: a pixel width shrunk on a small monitor stuck when moving back to a wide one.
const STORAGE_KEY = "f1-dashboard-timing-share";

const readStoredShare = (): number | null => {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 && parsed < 1 ? parsed : null;
  } catch {
    return null;
  }
};

const storeShare = (share: number) => {
  try {
    window.localStorage.setItem(STORAGE_KEY, String(share));
  } catch {
  }
};

interface Split {
  /** Callback ref: the row doesn't exist on mount (loading screen until the first frame). */
  containerRef: (node: HTMLDivElement | null) => void;
  width: number | null;
  density: Density;
  onPointerDown: (event: React.PointerEvent) => void;
  dragging: boolean;
  reset: () => void;
}

export function useTimingSplit(counts: SectorCounts): Split {
  const [share, setShare] = useState<number | null>(null);
  const [dragWidth, setDragWidth] = useState<number | null>(null);
  const [dragging, setDragging] = useState(false);

  const [available, setAvailable] = useState<number | null>(null);

  const observerRef = useRef<ResizeObserver | null>(null);

  const containerRef = useCallback((node: HTMLDivElement | null) => {
    observerRef.current?.disconnect();
    observerRef.current = null;
    if (!node) return;

    const observer = new ResizeObserver(([entry]) => {
      setAvailable(entry.contentRect.width);
    });
    observer.observe(node);
    observerRef.current = observer;
  }, []);

  const clamp = useCallback(
    (value: number, containerWidth: number) => {
      const min = minTableWidth(counts);
      // The map's minimum wins on a narrow window: the table can scroll, the map cannot.
      const max = Math.max(min, containerWidth - MIN_MAP_WIDTH);
      return Math.min(Math.max(value, min), max);
    },
    [counts],
  );

  useEffect(() => {
    if (share === null) setShare(readStoredShare() ?? DEFAULT_TABLE_SHARE);
  }, [share]);

  const extra = placesExtraWidth(counts);
  const width =
    available === null || share === null
      ? null
      : (dragWidth ?? clamp(share * available + extra, available));

  const onPointerDown = useCallback(
    (event: React.PointerEvent) => {
      if (width === null || available === null) return;

      event.preventDefault();
      const startX = event.clientX;
      const startWidth = width;
      const container = available;

      setDragging(true);

      // One update per frame: pointermove outruns paint.
      let frame = 0;
      const move = (e: PointerEvent) => {
        const next = clamp(startWidth + (e.clientX - startX), container);
        if (frame) return;
        frame = requestAnimationFrame(() => {
          frame = 0;
          setDragWidth(next);
        });
      };

      const up = (e: PointerEvent) => {
        if (frame) cancelAnimationFrame(frame);
        const final = clamp(startWidth + (e.clientX - startX), container);
        const nextShare = (final - extra) / container;
        setShare(nextShare);
        setDragWidth(null);
        setDragging(false);
        storeShare(nextShare);
        window.removeEventListener("pointermove", move);
        window.removeEventListener("pointerup", up);
        window.removeEventListener("pointercancel", up);
      };

      window.addEventListener("pointermove", move);
      window.addEventListener("pointerup", up);
      window.addEventListener("pointercancel", up);
    },
    [width, available, clamp, extra],
  );

  const reset = useCallback(() => {
    setShare(DEFAULT_TABLE_SHARE);
    storeShare(DEFAULT_TABLE_SHARE);
  }, []);

  return {
    containerRef,
    width,
    density: densityForWidth(width ?? fullTableWidth(counts), counts),
    onPointerDown,
    dragging,
    reset,
  };
}
