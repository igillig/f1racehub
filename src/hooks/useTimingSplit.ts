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

/** The map panel never gets narrower than this, however far the divider goes. */
const MIN_MAP_WIDTH = 280;

/** A share, not the table's full width: that balance holds on a laptop and a
 *  wide monitor alike, and the surplus goes into the minisector columns. */
const DEFAULT_TABLE_SHARE = 0.6;

/**
 * Stored as a share of the row, not in pixels. A pixel width broke when the
 * window moved between monitors: on the smaller one the resize clamp shrank
 * the table and kept the shrunk value, so back on the wide one the table stayed
 * narrow and the map swallowed all the extra width. The old pixel key
 * ("f1-dashboard-timing-width") is simply ignored.
 */
const STORAGE_KEY = "f1-dashboard-timing-share";

const readStoredShare = (): number | null => {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 && parsed < 1 ? parsed : null;
  } catch {
    // Private mode, or site data blocked.
    return null;
  }
};

const storeShare = (share: number) => {
  try {
    window.localStorage.setItem(STORAGE_KEY, String(share));
  } catch {
    // The split still works for this session.
  }
};

interface Split {
  /**
   * Callback ref, not an object ref: the dashboard shows a loading screen until
   * the first SSE frame, so the row does not exist on mount and a one-shot
   * effect would observe nothing.
   */
  containerRef: (node: HTMLDivElement | null) => void;
  /** Explicit table width, or null until the container has been measured. */
  width: number | null;
  /** Which columns the table can still afford at that width. */
  density: Density;
  /** Attach to the divider. */
  onPointerDown: (event: React.PointerEvent) => void;
  dragging: boolean;
  /** Back to the default split. */
  reset: () => void;
}

/**
 * The draggable split between the timing table and the map. Not CSS: the width
 * is clamped against two moving targets (the table's minimum, which follows the
 * circuit's minisector count, and the map's) and the density level derives from
 * it. Persisted per browser. Desktop only — mobile stacks the two.
 */
export function useTimingSplit(counts: SectorCounts): Split {
  // What the viewer chose, as a share of the row. The pixel width is derived
  // on every render and clamped there, never written back, so a temporary
  // squeeze (smaller monitor, narrow window) does not stick.
  const [share, setShare] = useState<number | null>(null);
  const [dragWidth, setDragWidth] = useState<number | null>(null);
  const [dragging, setDragging] = useState(false);

  // Client-only: reading storage or the container during render would not
  // match what the server rendered.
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
      // The map's minimum wins on a narrow window: the table can scroll, the
      // map cannot.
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

      // One update per frame: pointermove outruns paint, and each update
      // re-renders twenty rows on top of what the SSE stream is pushing.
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
