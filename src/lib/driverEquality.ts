import type { Driver } from "@/types/f1";

const MAP_ONLY: ReadonlySet<string> = new Set(["trackProgress", "trackX", "trackY", "trackT", "trackFixes"]);

function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => v === b[i]);
  }
  if (a && b && typeof a === "object" && typeof b === "object") {
    const ka = Object.keys(a);
    if (ka.length !== Object.keys(b).length) return false;
    return ka.every((k) => (a as Record<string, unknown>)[k] === (b as Record<string, unknown>)[k]);
  }
  return false;
}

// The hook rebuilds every driver each frame and GPS moves every car: rows only care about the timing fields.
export function sameTimingRow(a: Driver, b: Driver): boolean {
  if (a === b) return true;
  const ra = a as unknown as Record<string, unknown>;
  const rb = b as unknown as Record<string, unknown>;
  const keys = new Set([...Object.keys(ra), ...Object.keys(rb)]);
  for (const k of Array.from(keys)) {
    if (!MAP_ONLY.has(k) && !sameValue(ra[k], rb[k])) return false;
  }
  return true;
}

export function sameRowProps<P extends { driver: Driver }>(prev: P, next: P): boolean {
  for (const k of Object.keys(next) as (keyof P)[]) {
    if (k === "driver") continue;
    if (prev[k] !== next[k]) return false;
  }
  return Object.keys(prev).length === Object.keys(next).length && sameTimingRow(prev.driver, next.driver);
}
