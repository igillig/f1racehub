"use client";

import { useCallback, useEffect, useState } from "react";

export interface MapView {
  iso: boolean;
  tilt: number;
  spin: number;
  depthPct: number;
  shadow: number;
  width: number;
  backdrop: number;
  texture: MapTexture;
  casing: boolean;
}

export type MapTexture = "plain" | "sport";

export const MAP_TEXTURES: readonly MapTexture[] = ["plain", "sport"];

export const DEFAULT_MAP_VIEW: MapView = {
  iso: true,
  tilt: 58,
  spin: 34,
  depthPct: 42,
  shadow: 150,
  width: 120,
  backdrop: 35,
  texture: "sport",
  casing: true,
};

export const MAP_VIEW_LIMITS = {
  tilt: [0, 75],
  spin: [-180, 180],
  depthPct: [0, 150],
  shadow: [0, 400],
  width: [40, 320],
  backdrop: [0, 100],
} as const satisfies Record<string, readonly [number, number]>;

const STORAGE_KEY = "f1-dashboard-map-view";

// Stored views are untrusted and a NaN in the viewBox blanks the map: check every field.
function sanitise(raw: unknown): Partial<MapView> {
  if (!raw || typeof raw !== "object") return {};
  const stored = raw as Record<string, unknown>;
  const clean: Partial<MapView> = {};

  if (typeof stored.iso === "boolean") clean.iso = stored.iso;
  if (typeof stored.casing === "boolean") clean.casing = stored.casing;
  if (MAP_TEXTURES.includes(stored.texture as MapTexture))
    clean.texture = stored.texture as MapTexture;

  for (const [key, [min, max]] of Object.entries(MAP_VIEW_LIMITS)) {
    const value = stored[key];
    if (typeof value !== "number" || !Number.isFinite(value)) continue;
    clean[key as keyof typeof MAP_VIEW_LIMITS] = Math.min(
      Math.max(value, min),
      max,
    );
  }

  return clean;
}

export function useMapView(defaultWidth = DEFAULT_MAP_VIEW.width) {
  const [view, setView] = useState<MapView>(() => ({ ...DEFAULT_MAP_VIEW, width: defaultWidth }));

  useEffect(() => {
    try {
      const raw = window.localStorage.getItem(STORAGE_KEY);
      if (!raw) return;
      setView((current) => ({ ...current, ...sanitise(JSON.parse(raw)) }));
    } catch {
    }
  }, []);

  const update = useCallback((patch: Partial<MapView>) => {
    setView((current) => {
      const next = { ...current, ...patch };
      try {
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
      } catch {
      }
      return next;
    });
  }, []);

  const reset = useCallback(() => {
    setView({ ...DEFAULT_MAP_VIEW, width: defaultWidth });
    try {
      window.localStorage.removeItem(STORAGE_KEY);
    } catch {
    }
  }, [defaultWidth]);

  return { view, update, reset };
}
