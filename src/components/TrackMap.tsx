"use client";

import {
  useEffect,
  useState,
  useMemo,
  useRef,
  useCallback,
  type CSSProperties,
} from "react";
import {
  Driver,
  TrackStatusInfo,
  RaceControlMessage,
  WeatherData,
} from "@/types/f1";
import { TEAM_COLORS } from "@/lib/constants";
import { useLanguage } from "@/contexts/LanguageContext";
import { useMapView, type MapView } from "@/hooks/useMapView";
import MapViewSettings from "./MapViewSettings";
import WeatherOverlay from "@/components/WeatherOverlay";

interface MarshalSector {
  number: number;
  length: number;
  angle: number;
  trackPosition: { x: number; y: number };
}

interface MapData {
  x: number[];
  y: number[];
  rotation: number;
  miniSectorsIndexes?: number[];
  marshalSectors?: MarshalSector[];
  corners: {
    number: number;
    angle: number;
    trackPosition: { x: number; y: number };
  }[];
  source?: string;
}

interface TrackMapProps {
  drivers: Driver[];
  circuitKey?: number;
  trackStatus?: TrackStatusInfo;
  raceControlMessages?: RaceControlMessage[];
  isSessionActive?: boolean;
  qualifyingPart?: number;
  hoveredDriverNumber?: string | null;
  weather?: WeatherData;
  streamEpoch?: number;
  markerScale?: number;
  defaultTrackWidth?: number;
  settingsBottom?: boolean;
}

const SPACE = 1000;
const ROTATION_FIX = 90;

interface TargetPosition {
  targetIndex: number;
  inPit: boolean;
  hasFix: boolean;
  gps?: { x: number; y: number; t?: number };
  fixes?: { t: number; idx: number }[];
}

// GPS plays back on the data's own timestamps, never arrival time: fixes come in bursts,
// and arrival-based speeds came out several times too high.
const GPS_RENDER_DELAY_MS = 750;
const GPS_MAX_EXTRAPOLATION_MS = 1500;
const GPS_MAX_SPEED_FACTOR = 2;
const GPS_BUFFER_MAX_AGE_MS = 5000;
const GPS_HEAD_SNAP_MS = 4000;
// The head converges by running slightly fast or slow, never by jumping: a jump makes cars lurch.
const GPS_HEAD_MAX_TRIM = 0.05;
const GPS_HEAD_TRIM_SCALE = 5000;

interface GpsSample {
  t: number;
  idx: number;
}

const PROXY_URL = process.env.NEXT_PUBLIC_PROXY_URL || "/api/proxy";
const PROXY_MAP_RETRY_MS = 30_000;

const rad = (deg: number) => deg * (Math.PI / 180);

// Isometric projection applied to points, not as an SVG transform, so labels and stroke widths stay in screen space.
const isoProject = (
  x: number,
  y: number,
  spin: number,
  tilt: number,
  px: number,
  py: number,
) => {
  const c = Math.cos(rad(spin));
  const s = Math.sin(rad(spin));
  const dx = x - px;
  const dy = y - py;
  return {
    x: px + dx * c - dy * s,
    y: py + (dx * s + dy * c) * Math.cos(rad(tilt)),
  };
};

const ISO_EDGE = "#53535e";
const ISO_EDGE_RGB: [number, number, number] = [83, 83, 94];
const ISO_SURFACE = "#3a3a44";
const CASING_EDGE = "#8F8E8E";
const CASING_SURFACE = "#4C4C50";
const YELLOW_FLAG_RGB: readonly [number, number, number] = [255, 185, 0];
const BACKDROP_FROM: readonly [number, number, number] = [9, 9, 11];
const BACKDROP_TO: readonly [number, number, number] = [45, 49, 62];

const backdropColour = (level: number) => {
  const k = Math.min(Math.max(level, 0), 100) / 100;
  const channel = (i: number) =>
    Math.round(BACKDROP_FROM[i] + (BACKDROP_TO[i] - BACKDROP_FROM[i]) * k);
  return `rgb(${channel(0)}, ${channel(1)}, ${channel(2)})`;
};

const CARBON_CELL = 6;
const CARBON_TILE_PX = CARBON_CELL * 4;

const carbonFloats = (): string[] => {
  const S = CARBON_CELL;
  const T = CARBON_TILE_PX;
  const out: string[] = [];
  const wraps = [-T, 0, T];
  for (let i = 0; i < 4; i++) {
    const hx = i * S;
    const hy = i * S;
    const vx = i * S;
    const vy = ((i + 1) % 4) * S;
    for (const dx of wraps) {
      for (const dy of wraps) {
        out.push(
          `<rect x="${hx + dx}" y="${hy + dy}" width="${2 * S - 1}" height="${S - 1}" fill="url(#h)"/>`,
          `<rect x="${hx + dx}" y="${hy + dy}" width="${2 * S - 1}" height="${S - 1}" fill="url(#fh)"/>`,
          `<rect x="${vx + dx}" y="${vy + dy}" width="${S - 1}" height="${2 * S - 1}" fill="url(#v)"/>`,
          `<rect x="${vx + dx}" y="${vy + dy}" width="${S - 1}" height="${2 * S - 1}" fill="url(#fv)"/>`,
        );
      }
    }
  }
  return out;
};

const CARBON_TILE = [
  `<svg xmlns="http://www.w3.org/2000/svg" width="${CARBON_TILE_PX}" height="${CARBON_TILE_PX}" shape-rendering="crispEdges">`,
  "<defs>",
  '<linearGradient id="h" x1="0" y1="0" x2="0" y2="1">',
  '<stop offset="0" stop-color="#1a1a1d"/><stop offset=".45" stop-color="#2a2a2e"/>',
  '<stop offset="1" stop-color="#161619"/></linearGradient>',
  '<linearGradient id="v" x1="0" y1="0" x2="1" y2="0">',
  '<stop offset="0" stop-color="#0f0f11"/><stop offset=".5" stop-color="#18181b"/>',
  '<stop offset="1" stop-color="#0e0e10"/></linearGradient>',
  '<pattern id="fh" width="2" height="2" patternUnits="userSpaceOnUse">',
  '<rect width="2" height="1" fill="#fff" fill-opacity=".035"/></pattern>',
  '<pattern id="fv" width="2" height="2" patternUnits="userSpaceOnUse">',
  '<rect width="1" height="2" fill="#fff" fill-opacity=".025"/></pattern>',
  "</defs>",
  `<rect width="${CARBON_TILE_PX}" height="${CARBON_TILE_PX}" fill="#08080a"/>`,
  ...carbonFloats(),
  "</svg>",
].join("");

const SPORT_LAYERS = [
  "radial-gradient(ellipse 100% 90% at 50% 45%, rgba(0,0,0,0) 55%, rgba(0,0,0,0.4) 100%)",
  "linear-gradient(135deg, rgba(255,255,255,0.08) 0%, rgba(255,255,255,0) 45%, rgba(255,255,255,0.05) 70%, rgba(0,0,0,0.35) 100%)",
  `url("data:image/svg+xml,${encodeURIComponent(CARBON_TILE)}")`,
].join(", ");

const SPORT_SIZES = `100% 100%, 100% 100%, ${CARBON_TILE_PX}px ${CARBON_TILE_PX}px`;
const SPORT_POSITIONS = "0 0, 0 0, 0 0";
const SPORT_REPEAT = "no-repeat, no-repeat, repeat";

const backdropStyle = (view: MapView): CSSProperties | undefined => {
  const sport = view.texture === "sport";
  if (!view.iso && !sport) return undefined;
  const base = view.iso
    ? backdropColour(view.backdrop)
    : `rgb(${BACKDROP_FROM.join(", ")})`;
  return sport
    ? {
        backgroundColor: base,
        backgroundImage: SPORT_LAYERS,
        backgroundSize: SPORT_SIZES,
        backgroundPosition: SPORT_POSITIONS,
        backgroundRepeat: SPORT_REPEAT,
      }
    : { backgroundColor: base };
};

const rotate = (x: number, y: number, a: number, px: number, py: number) => {
  const c = Math.cos(rad(a));
  const s = Math.sin(rad(a));

  x -= px;
  y -= py;

  const newX = x * c - y * s;
  const newY = y * c + x * s;

  return { y: newX + px, x: newY + py };
};

export default function TrackMap({
  drivers,
  circuitKey,
  trackStatus,
  raceControlMessages = [],
  isSessionActive = false,
  qualifyingPart,
  hoveredDriverNumber,
  weather,
  streamEpoch = 0,
  markerScale = 1,
  defaultTrackWidth,
  settingsBottom = false,
}: TrackMapProps) {
  const { t } = useLanguage();
  const { view, update: updateView, reset: resetView } = useMapView(defaultTrackWidth);

  const toScreen = useCallback(
    (x: number, y: number, a: number, px: number, py: number) => {
      const flat = rotate(x, y, a, px, py);
      if (!view.iso) return flat;
      return isoProject(flat.x, flat.y, view.spin, view.tilt, px, py);
    },
    [view.iso, view.spin, view.tilt],
  );
  const [mapData, setMapData] = useState<MapData | null>(null);
  const [loading, setLoading] = useState(false);

  const hasGpsData = useMemo(
    () => drivers.some((d) => d.trackX != null && d.trackX !== 0 && d.trackY != null && d.trackY !== 0),
    [drivers],
  );
  const showGpsFallbackBanner = isSessionActive && !hasGpsData;
  const isGeneratedOutline =
    mapData?.source === "feed-gps" || mapData?.source === "openf1-gps";
  const mapNotices = [
    ...(showGpsFallbackBanner ? [t("map.gpsFallback")] : []),
    ...(isGeneratedOutline ? [t("map.generatedOutline")] : []),
  ];

  useEffect(() => {
    if (!circuitKey) {
      setMapData(null);
      setLoading(false);
      return;
    }

    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;

    const fetchMap = async () => {
      const currentYear = new Date().getFullYear();
      let data: MapData | null = null;
      for (let year = currentYear; year >= 2024; year--) {
        try {
          const response = await fetch(
            `https://api.multiviewer.app/api/v1/circuits/${circuitKey}/${year}`,
          );
          if (response.ok) {
            data = await response.json();
            break;
          }
        } catch {
        }
      }

      if (!data) {
        try {
          const response = await fetch(`${PROXY_URL}/api/circuit/${circuitKey}`);
          if (response.ok) data = await response.json();
        } catch {
        }
      }

      if (cancelled) return;
      if (data) {
        setMapData(data);
      } else {
        setMapData(null);
        retryTimer = setTimeout(fetchMap, PROXY_MAP_RETRY_MS);
      }
      setLoading(false);
    };

    animatedPositionsRef.current.clear();
    gpsBufferRef.current.clear();
    gpsHeadRef.current = null;
    setAnimatedPositions(new Map());

    setLoading(true);
    fetchMap();
    return () => {
      cancelled = true;
      if (retryTimer) clearTimeout(retryTimer);
    };
  }, [circuitKey]);

  useEffect(() => {
    animatedPositionsRef.current.clear();
    gpsBufferRef.current.clear();
    gpsHeadRef.current = null;
    setAnimatedPositions(new Map());
  }, [qualifyingPart, isSessionActive, streamEpoch]);

  const { points, bounds, rotation, centerX, centerY, corners } =
    useMemo(() => {
      if (!mapData)
        return {
          points: null,
          bounds: null,
          rotation: 0,
          centerX: 0,
          centerY: 0,
          corners: [],
        };

      const cx =
        (Math.max(...mapData.x) - Math.min(...mapData.x)) / 2 +
        Math.min(...mapData.x);
      const cy =
        (Math.max(...mapData.y) - Math.min(...mapData.y)) / 2 +
        Math.min(...mapData.y);
      const fixedRotation = (mapData.rotation || 0) + ROTATION_FIX;

      const rotatedPoints = mapData.x.map((x, index) =>
        toScreen(x, mapData.y[index], fixedRotation, cx, cy),
      );

      const pointsX = rotatedPoints.map((item) => item.x);
      const pointsY = rotatedPoints.map((item) => item.y);

      const minX = Math.min(...pointsX) - SPACE;
      const minY = Math.min(...pointsY) - SPACE;
      const widthX = Math.max(...pointsX) - minX + SPACE * 2;
      const widthY = Math.max(...pointsY) - minY + SPACE * 2;

      const cornerPositions =
        mapData.corners?.map((corner) => ({
          number: corner.number,
          pos: toScreen(
            corner.trackPosition.x,
            corner.trackPosition.y,
            fixedRotation,
            cx,
            cy,
          ),
          labelPos: toScreen(
            corner.trackPosition.x + 540 * Math.cos(rad(corner.angle)),
            corner.trackPosition.y + 540 * Math.sin(rad(corner.angle)),
            fixedRotation,
            cx,
            cy,
          ),
        })) || [];

      return {
        points: rotatedPoints,
        bounds: [minX, minY, widthX, widthY],
        rotation: fixedRotation,
        centerX: cx,
        centerY: cy,
        corners: cornerPositions,
      };
    }, [mapData, toScreen]);

  const miniSectorBoundaries = useMemo(() => {
    if (!points || points.length === 0 || !mapData?.miniSectorsIndexes)
      return null;

    const indexes = mapData.miniSectorsIndexes;
    const boundaries: { start: number; end: number }[] = [];

    for (let i = 0; i < indexes.length; i++) {
      const start = i === 0 ? 0 : indexes[i - 1];
      const end = indexes[i];
      boundaries.push({ start, end });
    }

    if (indexes.length > 0) {
      boundaries.push({
        start: indexes[indexes.length - 1],
        end: points.length,
      });
    }

    return boundaries;
  }, [points, mapData]);

  // Some circuits have marshalSectors but no miniSectorsIndexes: derive sector spans from arc length.
  const marshalSectorBoundaries = useMemo(() => {
    if (!points || points.length === 0 || !mapData?.marshalSectors?.length)
      return null;
    const cumLen: number[] = new Array(points.length);
    cumLen[0] = 0;
    for (let i = 1; i < points.length; i++) {
      const dx = points[i].x - points[i - 1].x;
      const dy = points[i].y - points[i - 1].y;
      cumLen[i] = cumLen[i - 1] + Math.sqrt(dx * dx + dy * dy);
    }
    const findIdx = (len: number) => {
      let lo = 0,
        hi = points.length - 1;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (cumLen[mid] < len) lo = mid + 1;
        else hi = mid;
      }
      return lo;
    };
    // Each marshal post guards the stretch from it to the next one.
    const sorted = [...mapData.marshalSectors].sort((a, b) => a.length - b.length);
    const totalArcLen = cumLen[points.length - 1];
    const map = new Map<number, { start: number; end: number }>();
    for (let i = 0; i < sorted.length; i++) {
      const startLen = sorted[i].length;
      const endLen =
        i + 1 < sorted.length ? sorted[i + 1].length : totalArcLen;
      map.set(sorted[i].number, {
        start: findIdx(startLen),
        end: findIdx(endLen),
      });
    }
    return map;
  }, [points, mapData]);

  const isRedFlag = trackStatus?.status === 5;
  const isYellowFlag = trackStatus?.status === 2;
  const isGreenFlag = trackStatus?.status === 1;

  // Flag transitions (YELLOW adds, CLEAR/GREEN removes), not a time window: replay timestamps are historical.
  const yellowFlagSectors = useMemo(() => {
    if (isGreenFlag) return new Set<number>();

    const sectors = new Set<number>();

    const sortedMessages = [...raceControlMessages].sort(
      (a, b) => new Date(a.utc).getTime() - new Date(b.utc).getTime(),
    );

    sortedMessages.forEach((msg) => {
      const isYellow = msg.flag === "YELLOW" || msg.flag === "DOUBLE YELLOW";

      if (isYellow && msg.sector) {
        sectors.add(msg.sector);
      }

      if (isYellow && msg.message) {
        const sectorMatch =
          msg.message.match(/YELLOW.*SECTOR\s*(\d+)/i) ||
          msg.message.match(/SECTOR\s*(\d+).*YELLOW/i);
        if (sectorMatch) {
          sectors.add(parseInt(sectorMatch[1]));
        }
      }

      if ((msg.flag === "CLEAR" || msg.flag === "GREEN") && msg.sector) {
        sectors.delete(msg.sector);
      }

      if (
        msg.flag === "GREEN" ||
        msg.message?.includes("GREEN LIGHT") ||
        msg.message?.includes("TRACK CLEAR") ||
        msg.message?.includes("ALL CLEAR")
      ) {
        sectors.clear();
      }
    });

    return sectors;
  }, [raceControlMessages, isGreenFlag]);

  const animatedPositionsRef = useRef<
    Map<string, { currentIndex: number; inPit: boolean; velocity: number }>
  >(new Map());
  const animationFrameRef = useRef<number | null>(null);
  const lastFrameTimeRef = useRef<number>(performance.now());
  const gpsHeadRef = useRef<number | null>(null);
  const gpsBufferRef = useRef<
    Map<string, { samples: GpsSample[]; lastX: number; lastY: number }>
  >(new Map());
  const [animatedPositions, setAnimatedPositions] = useState<
    Map<string, { x: number; y: number; inPit: boolean }>
  >(new Map());
  const [failedPhotos, setFailedPhotos] = useState<Set<string>>(new Set());

  const targetPositions = useMemo(() => {
    if (!points || points.length === 0 || !bounds)
      return new Map<string, TargetPosition>();

    const miniSectorIndexes = mapData?.miniSectorsIndexes || [];
    const totalPoints = points.length;
    const pitLaneEndIndex = Math.min(Math.floor(totalPoints * 0.05), 50);

    const targets = new Map<string, TargetPosition>();
    let pitIndex = 0;
    const pitDriverCount = Math.max(
      20,
      drivers.filter((d) => d.inPit || (!d.bestLap && !d.lastLap)).length,
    );

    drivers.forEach((driver) => {
      const hasNoLocationData =
        (!driver.trackX && !driver.trackY) ||
        (driver.trackX === 0 && driver.trackY === 0);

      if (driver.inPit || driver.retired) {
        const trackIdx = Math.floor(
          (pitIndex / pitDriverCount) * pitLaneEndIndex,
        );
        pitIndex++;
        targets.set(driver.driverNumber, {
          targetIndex: trackIdx,
          inPit: true,
          hasFix: true,
        });
        return;
      }

      if (!hasNoLocationData) {
        // Fractional index: snapping to whole points (~15 m apart) turns smooth motion into steps.
        const project = (gx: number, gy: number) => {
          const rotated = toScreen(gx, gy, rotation, centerX, centerY);
          let minDist = Infinity;
          let nearestIdx = 0;
          for (let i = 0; i < totalPoints; i++) {
            const dx = points[i].x - rotated.x;
            const dy = points[i].y - rotated.y;
            const dist = dx * dx + dy * dy;
            if (dist < minDist) {
              minDist = dist;
              nearestIdx = i;
            }
          }
          let fractionalIdx = nearestIdx;
          let bestSegDist = Infinity;
          for (const dir of [-1, 1]) {
            const a = points[nearestIdx];
            const b = points[(nearestIdx + dir + totalPoints) % totalPoints];
            const abx = b.x - a.x;
            const aby = b.y - a.y;
            const len2 = abx * abx + aby * aby;
            if (len2 === 0) continue;
            const tRaw =
              ((rotated.x - a.x) * abx + (rotated.y - a.y) * aby) / len2;
            const tSeg = Math.max(0, Math.min(1, tRaw));
            const px = a.x + abx * tSeg;
            const py = a.y + aby * tSeg;
            const d = (px - rotated.x) ** 2 + (py - rotated.y) ** 2;
            if (d < bestSegDist) {
              bestSegDist = d;
              fractionalIdx =
                (nearestIdx + dir * tSeg + totalPoints) % totalPoints;
            }
          }
          return fractionalIdx;
        };

        targets.set(driver.driverNumber, {
          targetIndex: project(driver.trackX!, driver.trackY!),
          inPit: false,
          hasFix: true,
          gps: { x: driver.trackX!, y: driver.trackY!, t: driver.trackT },
          fixes: driver.trackFixes?.length
            ? driver.trackFixes.map((f) => ({
                t: f.t,
                idx: project(f.x, f.y),
              }))
            : undefined,
        });
        return;
      }

      if (
        driver.miniSectors &&
        driver.miniSectors.length > 0 &&
        miniSectorIndexes.length > 0
      ) {
        const completedMiniSectors = driver.miniSectors.filter(
          (s) => s !== "none",
        ).length;

        if (
          completedMiniSectors > 0 &&
          completedMiniSectors <= miniSectorIndexes.length
        ) {
          targets.set(driver.driverNumber, {
            targetIndex: miniSectorIndexes[completedMiniSectors - 1] || 0,
            inPit: false,
            hasFix: true,
          });
          return;
        }
      }

      if ((driver.trackProgress ?? 0) > 0) {
        targets.set(driver.driverNumber, {
          targetIndex: Math.floor((driver.trackProgress ?? 0) * totalPoints),
          inPit: false,
          hasFix: true,
        });
        return;
      }

      const pos = driver.position || 99;
      const progress = 1 - (pos - 1) / Math.max(drivers.length, 1);
      targets.set(driver.driverNumber, {
        targetIndex: Math.floor(progress * totalPoints),
        inPit: false,
        hasFix: false,
      });
    });

    return targets;
  }, [drivers, points, bounds, mapData, rotation, centerX, centerY, toScreen]);

  const getInterpolatedPoint = useCallback(
    (index: number) => {
      if (!points || points.length === 0) return { x: 0, y: 0 };

      const totalPoints = points.length;
      const normalizedIndex =
        ((index % totalPoints) + totalPoints) % totalPoints;
      const floorIndex = Math.floor(normalizedIndex);
      const ceilIndex = (floorIndex + 1) % totalPoints;
      const fraction = normalizedIndex - floorIndex;

      const p1 = points[floorIndex];
      const p2 = points[ceilIndex];

      return {
        x: p1.x + (p2.x - p1.x) * fraction,
        y: p1.y + (p2.y - p1.y) * fraction,
      };
    },
    [points],
  );

  const playGpsBuffer = useCallback(
    (driverNumber: string, target: TargetPosition, renderTime: number) => {
      if (!points || !target.gps) return null;
      const totalPoints = points.length;
      let buf = gpsBufferRef.current.get(driverNumber);
      if (!buf) {
        buf = { samples: [], lastX: NaN, lastY: NaN };
        gpsBufferRef.current.set(driverNumber, buf);
      }

      // Only samples newer than the buffer's newest, which makes this idempotent across frames.
      const incoming =
        target.fixes ??
        (target.gps.x !== buf.lastX || target.gps.y !== buf.lastY
          ? target.gps.t !== undefined
            ? [{ t: target.gps.t, idx: target.targetIndex }]
            : []
          : []);

      if (incoming.length > 0) {
        buf.lastX = target.gps.x;
        buf.lastY = target.gps.y;
        for (const fix of incoming) {
          const newest = buf.samples[buf.samples.length - 1];
          if (!newest || fix.t > newest.t) {
            buf.samples.push({ t: fix.t, idx: fix.idx });
          }
        }
        const newestT = buf.samples[buf.samples.length - 1]?.t;
        while (
          buf.samples.length > 1 &&
          newestT - buf.samples[0].t > GPS_BUFFER_MAX_AGE_MS
        ) {
          buf.samples.shift();
        }
      }

      const samples = buf.samples;
      if (samples.length === 0) return null;

      // A step backwards is GPS noise, not a reversal: it plays as a hold.
      const forward = (from: number, to: number) => {
        const d = (to - from + totalPoints) % totalPoints;
        return d > totalPoints / 2 ? 0 : d;
      };

      if (renderTime <= samples[0].t) return samples[0].idx;

      for (let i = 0; i < samples.length - 1; i++) {
        const a = samples[i];
        const b = samples[i + 1];
        if (renderTime >= a.t && renderTime < b.t) {
          const f = (renderTime - a.t) / (b.t - a.t);
          return (a.idx + forward(a.idx, b.idx) * f) % totalPoints;
        }
      }

      const last = samples[samples.length - 1];
      const prev = samples.length > 1 ? samples[samples.length - 2] : null;
      const overrun = Math.min(renderTime - last.t, GPS_MAX_EXTRAPOLATION_MS);
      if (!prev || last.t - prev.t <= 0) return last.idx;
      let speed = forward(prev.idx, last.idx) / (last.t - prev.t);

      const span = last.t - samples[0].t;
      if (samples.length > 2 && span > 0) {
        let travelled = 0;
        for (let i = 0; i < samples.length - 1; i++) {
          travelled += forward(samples[i].idx, samples[i + 1].idx);
        }
        const average = travelled / span;
        if (average > 0) {
          speed = Math.min(speed, average * GPS_MAX_SPEED_FACTOR);
        }
      }

      return (last.idx + speed * overrun) % totalPoints;
    },
    [points],
  );

  const animate = useCallback(() => {
    if (!points || points.length === 0) {
      animationFrameRef.current = requestAnimationFrame(animate);
      return;
    }

    const now = performance.now();
    const deltaTime = Math.min((now - lastFrameTimeRef.current) / 1000, 0.1);
    lastFrameTimeRef.current = now;

    let newestFix = 0;
    gpsBufferRef.current.forEach((buf) => {
      const newest = buf.samples[buf.samples.length - 1];
      if (newest && newest.t > newestFix) newestFix = newest.t;
    });
    if (newestFix > 0) {
      const aim = newestFix - GPS_RENDER_DELAY_MS;
      const head = gpsHeadRef.current;
      if (head === null || Math.abs(aim - head) > GPS_HEAD_SNAP_MS) {
        gpsHeadRef.current = aim;
      } else {
        const error = aim - head;
        const trim = Math.max(
          -GPS_HEAD_MAX_TRIM,
          Math.min(GPS_HEAD_MAX_TRIM, error / GPS_HEAD_TRIM_SCALE),
        );
        gpsHeadRef.current = head + deltaTime * 1000 * (1 + trim);
      }
    }

    const totalPoints = points.length;
    const baseSpeed = totalPoints / 85;

    const pitOffset = 500;

    const newPositions = new Map<
      string,
      { x: number; y: number; inPit: boolean }
    >();
    let hasChanges = false;

    targetPositions.forEach((target, driverNumber) => {
      let current = animatedPositionsRef.current.get(driverNumber);

      if (!current) {
        current = {
          currentIndex: target.targetIndex,
          inPit: target.inPit,
          velocity: baseSpeed,
        };
        animatedPositionsRef.current.set(driverNumber, current);
      }

      if (target.inPit) {
        gpsBufferRef.current.delete(driverNumber);
        if (!current.inPit || current.currentIndex !== target.targetIndex) {
          current.inPit = true;
          current.currentIndex = target.targetIndex;
          hasChanges = true;
        }
      } else {
        if (current.inPit) {
          current.inPit = false;
          current.currentIndex = target.targetIndex;
          hasChanges = true;
        }

        if (target.gps) {
          const playback = playGpsBuffer(driverNumber, target, gpsHeadRef.current ?? 0);
          if (playback !== null) {
            if (Math.abs(playback - current.currentIndex) > 0.001) {
              current.currentIndex = playback;
              hasChanges = true;
            }
            const interpolatedGps = getInterpolatedPoint(current.currentIndex);
            newPositions.set(driverNumber, {
              x: interpolatedGps.x,
              y: interpolatedGps.y,
              inPit: false,
            });
            return;
          }
        } else {
          gpsBufferRef.current.delete(driverNumber);
        }

        let diff = target.targetIndex - current.currentIndex;
        diff = (diff + totalPoints / 2) % totalPoints;
        if (diff < 0) diff += totalPoints;
        diff -= totalPoints / 2;

        // On-track cars never reverse; a target behind the car is noise, so hold until it is ahead.
        if (diff < 0) diff = 0;

        const absDiff = Math.abs(diff);

        let targetVelocity = baseSpeed;
        if (absDiff > totalPoints * 0.1) {
          targetVelocity = baseSpeed * 4;
        } else if (absDiff > totalPoints * 0.03) {
          targetVelocity = baseSpeed * 2;
        } else if (absDiff < 2) {
          targetVelocity = baseSpeed * 0.8;
        }

        current.velocity +=
          (targetVelocity - current.velocity) * Math.min(deltaTime * 3, 1);

        if (absDiff > 0.1) {
          const stepSign = diff > 0 ? 1 : -1;
          const step =
            stepSign * Math.min(current.velocity * deltaTime, absDiff);
          current.currentIndex =
            (current.currentIndex + step + totalPoints) % totalPoints;
          hasChanges = true;
        } else if (!target.hasFix) {
          // No real position: keep drifting at base speed rather than freeze.
          current.currentIndex =
            (current.currentIndex + baseSpeed * deltaTime + totalPoints) %
            totalPoints;
          hasChanges = true;
        }
      }

      const interpolated = getInterpolatedPoint(current.currentIndex);
      let x = interpolated.x;
      let y = interpolated.y;

      if (current.inPit) {
        const idx = Math.floor(current.currentIndex) % totalPoints;
        const nextIdx = (idx + 1) % totalPoints;
        const dx = points[nextIdx].x - points[idx].x;
        const dy = points[nextIdx].y - points[idx].y;
        const len = Math.sqrt(dx * dx + dy * dy) || 1;
        x = interpolated.x + (dy / len) * pitOffset;
        y = interpolated.y - (dx / len) * pitOffset;
      }

      newPositions.set(driverNumber, { x, y, inPit: current.inPit });
    });

    if (hasChanges || newPositions.size !== animatedPositions.size) {
      setAnimatedPositions(newPositions);
    }

    animationFrameRef.current = requestAnimationFrame(animate);
  }, [
    points,
    targetPositions,
    getInterpolatedPoint,
    playGpsBuffer,
    animatedPositions.size,
  ]);
  useEffect(() => {
    if (points && points.length > 0) {
      lastFrameTimeRef.current = performance.now();
      animationFrameRef.current = requestAnimationFrame(animate);
    }

    return () => {
      if (animationFrameRef.current) {
        cancelAnimationFrame(animationFrameRef.current);
      }
    };
  }, [animate, points]);

  const carPositions = useMemo(() => {
    return drivers.map((driver) => {
      const pos = animatedPositions.get(driver.driverNumber);
      if (pos) {
        return { driver, x: pos.x, y: pos.y, inPit: pos.inPit };
      }
      const target = targetPositions.get(driver.driverNumber);
      if (target && points && points.length > 0) {
        const point = points[Math.floor(target.targetIndex) % points.length];
        return { driver, x: point.x, y: point.y, inPit: target.inPit };
      }
      return { driver, x: 0, y: 0, inPit: false };
    });
  }, [drivers, animatedPositions, targetPositions, points]);

  // Memoized: the car animation re-renders this component every frame, and the circuit doesn't move.
  const getMiniSectorPath = (sectorNum: number) => {
    if (!points) return "";

    if (miniSectorBoundaries) {
      let index = sectorNum;
      if (index < 0 || index >= miniSectorBoundaries.length)
        index = sectorNum - 1;
      if (index >= 0 && index < miniSectorBoundaries.length) {
        const boundary = miniSectorBoundaries[index];
        const sectorPoints = points.slice(boundary.start, boundary.end + 1);
        if (sectorPoints.length > 0) {
          return `M${sectorPoints[0].x},${sectorPoints[0].y} ${sectorPoints
            .map((p) => `L${p.x},${p.y}`)
            .join(" ")}`;
        }
      }
    }

    if (marshalSectorBoundaries) {
      const boundary = marshalSectorBoundaries.get(sectorNum);
      if (boundary) {
        const sectorPoints = points.slice(boundary.start, boundary.end + 1);
        if (sectorPoints.length > 0) {
          return `M${sectorPoints[0].x},${sectorPoints[0].y} ${sectorPoints
            .map((p) => `L${p.x},${p.y}`)
            .join(" ")}`;
        }
      }
    }

    return "";
  };

  const trackLayer = useMemo(() => {
    if (!points) return null;
    const widthScale = view.width / 300;
    const slabDepth = (view.width * view.depthPct) / 100;
    const trackPath = `M${points[0].x},${points[0].y} ${points
      .map((point) => `L${point.x},${point.y}`)
      .join(" ")} Z`;

    const flankFor = ([r, g, b]: readonly [number, number, number]) => {
      if (!view.iso || slabDepth <= 0) return [];
      const steps = Math.min(32, Math.max(8, Math.round(slabDepth / 4)));
      return Array.from({ length: steps }, (_, i) => {
        const k = (i + 1) / steps;
        const shade = (c: number) => Math.round(c * (0.62 - 0.5 * k));
        return {
          dy: slabDepth * k,
          fill: `rgb(${shade(r)}, ${shade(g)}, ${shade(b)})`,
          opacity: 1 - 0.6 * k * k,
        };
      }).reverse();
    };

    const fullLapWash = (() => {
      if (isRedFlag) return null;
      if (trackStatus?.status === 4) return { rgb: [255, 165, 0] as const, alpha: 0.5 };
      if (trackStatus?.status === 6) return { rgb: [255, 185, 0] as const, alpha: 0.45 };
      if (
        isYellowFlag &&
        (yellowFlagSectors.size === 0 ||
          (!miniSectorBoundaries && !marshalSectorBoundaries))
      )
        return { rgb: [255, 185, 0] as const, alpha: 0.5 };
      return null;
    })();

    const slabBase: readonly [number, number, number] = isRedFlag
      ? [255, 68, 68]
      : fullLapWash
        ? (ISO_EDGE_RGB.map((c, i) =>
            Math.round(fullLapWash.rgb[i] * fullLapWash.alpha + c * (1 - fullLapWash.alpha)),
          ) as unknown as [number, number, number])
        : ISO_EDGE_RGB;

    const slabLayers = flankFor(slabBase);
    const yellowFlank = flankFor(YELLOW_FLAG_RGB);

    return (
      <>
        {view.iso && view.shadow > 0 && (
          <>
            <defs>
              <filter
                id="track-cast-shadow"
                x="-20%"
                y="-20%"
                width="140%"
                height="140%"
              >
                <feGaussianBlur stdDeviation={Math.max(1, view.shadow * 0.22)} />
              </filter>
            </defs>
            <path
              d={trackPath}
              transform={`translate(0 ${slabDepth + view.shadow * 0.55})`}
              fill="none"
              stroke="#000"
              strokeOpacity={0.5}
              strokeWidth={view.width * 1.1}
              strokeLinejoin="round"
              strokeLinecap="round"
              filter="url(#track-cast-shadow)"
            />
          </>
        )}

        {slabLayers.map((layer, i) => (
          <path
            key={`slab-${i}`}
            d={trackPath}
            transform={`translate(0 ${layer.dy})`}
            fill="none"
            stroke={layer.fill}
            strokeOpacity={layer.opacity}
            strokeWidth={view.width}
            strokeLinejoin="round"
            strokeLinecap="round"
          />
        ))}

        <path
          strokeWidth={0}
          fill={isRedFlag ? "rgba(255, 0, 0, 0.25)" : "transparent"}
          className={isRedFlag ? "red-flag-fill" : ""}
          d={trackPath}
        />

        <path
          stroke={
            isRedFlag
              ? "#ff4444"
              : view.casing
                ? CASING_EDGE
                : view.iso
                  ? ISO_EDGE
                  : undefined
          }
          className={isRedFlag || view.casing || view.iso ? "" : "stroke-zinc-700"}
          strokeWidth={view.width}
          strokeLinejoin="round"
          strokeLinecap="round"
          fill="transparent"
          style={{ transition: "stroke 0.5s ease" }}
          d={trackPath}
        />

        <path
          stroke={
            view.casing ? CASING_SURFACE : view.iso ? ISO_SURFACE : undefined
          }
          className={view.casing || view.iso ? "" : "stroke-zinc-800"}
          strokeWidth={200 * widthScale}
          strokeLinejoin="round"
          strokeLinecap="round"
          fill="transparent"
          d={trackPath}
        />

        {(() => {
          const p0 = points[0];
          const p1 = points[1];
          const dx = p1.x - p0.x;
          const dy = p1.y - p0.y;
          const len = Math.sqrt(dx * dx + dy * dy) || 1;
          const px = -dy / len;
          const py = dx / len;
          const half = 350 * widthScale;
          return (
            <line
              x1={p0.x + px * half}
              y1={p0.y + py * half}
              x2={p0.x - px * half}
              y2={p0.y - py * half}
              stroke="white"
              strokeWidth={20 * widthScale}
              strokeLinecap="round"
              opacity={0.9}
            />
          );
        })()}

        {Array.from(yellowFlagSectors).map((sectorNum) => (
          <g key={`yellow-sector-${sectorNum}`} className="yellow-flag-sector">
            {yellowFlank.map((layer, i) => (
              <path
                key={i}
                d={getMiniSectorPath(sectorNum)}
                transform={`translate(0 ${layer.dy})`}
                fill="none"
                stroke={layer.fill}
                strokeOpacity={layer.opacity}
                strokeWidth={220 * widthScale}
                strokeLinejoin="round"
                strokeLinecap="round"
              />
            ))}
            <path
              stroke="#ffb900"
              strokeWidth={220 * widthScale}
              strokeLinejoin="round"
              strokeLinecap="round"
              fill="transparent"
              d={getMiniSectorPath(sectorNum)}
            />
          </g>
        ))}

        {isYellowFlag && (yellowFlagSectors.size === 0 || (!miniSectorBoundaries && !marshalSectorBoundaries)) && (
          <path
            stroke="#ffb900"
            strokeWidth={220 * widthScale}
            strokeLinejoin="round"
            strokeLinecap="round"
            fill="transparent"
            opacity={0.5}
            d={trackPath}
          />
        )}

        {trackStatus?.status === 6 && (
          <path
            stroke="#ffb900"
            strokeWidth={220 * widthScale}
            strokeLinejoin="round"
            strokeLinecap="round"
            fill="transparent"
            opacity={0.45}
            d={trackPath}
          />
        )}

        {trackStatus?.status === 4 && (
          <path
            stroke="#FFA500"
            strokeWidth={220 * widthScale}
            strokeLinejoin="round"
            strokeLinecap="round"
            fill="transparent"
            opacity={0.5}
            d={trackPath}
          />
        )}

        {corners.map((corner) =>
          view.casing ? (
            <g key={`corner.${corner.number}`}>
              <circle
                cx={corner.labelPos.x}
                cy={corner.labelPos.y}
                r={178}
                fill="#1f1f24"
                stroke="#52525b"
                strokeWidth={14}
              />
              <text
                x={corner.labelPos.x}
                y={corner.labelPos.y}
                fill="#a1a1aa"
                fontSize={190}
                fontWeight="bold"
                textAnchor="middle"
                dominantBaseline="central"
              >
                {String(corner.number).padStart(2, "0")}
              </text>
            </g>
          ) : (
            <text
              key={`corner.${corner.number}`}
              x={corner.labelPos.x}
              y={corner.labelPos.y}
              className="fill-zinc-600"
              fontSize={280}
              fontWeight="semibold"
              textAnchor="middle"
              dominantBaseline="middle"
            >
              {corner.number}
            </text>
          ),
        )}
      </>
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps -- getMiniSectorPath only reads listed deps
  }, [points, view, trackStatus?.status, isRedFlag, isYellowFlag, yellowFlagSectors, miniSectorBoundaries, marshalSectorBoundaries, corners]);

  if (loading) {
    return (
      <div className="h-full w-full flex items-center justify-center">
        <div className="h-full w-full animate-pulse rounded-lg bg-zinc-800" />
      </div>
    );
  }

  if (!points || !bounds) {
    return (
      <div className="h-full w-full flex items-center justify-center text-muted-foreground">
        <p>{t("map.notAvailable")}</p>
      </div>
    );
  }

  const [minX, minY, widthX, widthY] = bounds;



  return (
    <div className="relative h-full w-full flex flex-col">
      {mapNotices.length > 0 && (
        <div
          className="flex items-center justify-center gap-2 px-3 py-1.5 text-xs font-medium text-amber-400/90 bg-amber-950/40 border-b border-amber-800/30 shrink-0"
          title={isGeneratedOutline ? t("map.generatedOutlineHint") : undefined}
        >
          <span className="inline-block w-2 h-2 rounded-full bg-amber-400/70" />
          {mapNotices.join(" · ")}
        </div>
      )}
      <div
        className="relative flex-1 min-h-0 flex items-center justify-center py-0 px-1"
        style={backdropStyle(view)}
      >
      {weather && <WeatherOverlay weather={weather} />}
      <MapViewSettings view={view} update={updateView} reset={resetView} bottom={settingsBottom} />
      <div className="relative w-full h-full">
      <svg
        viewBox={`${minX} ${minY} ${widthX} ${widthY}`}
        className="absolute inset-0 w-full h-full"
        xmlns="http://www.w3.org/2000/svg"
      >
        {trackLayer}
      </svg>
      {/* Own compositor layer: a moving car would otherwise repaint the blurred, layered circuit under it. */}
      <svg
        viewBox={`${minX} ${minY} ${widthX} ${widthY}`}
        className="absolute inset-0 w-full h-full"
        style={{ willChange: "transform" }}
        xmlns="http://www.w3.org/2000/svg"
      >
        <defs>
          {carPositions.map(({ driver }) => (
            <clipPath
              key={`cp-avatar-${driver.driverNumber}`}
              id={`clip-avatar-${driver.driverNumber}`}
            >
              <circle r={818} cx={0} cy={-1400} />
            </clipPath>
          ))}
        </defs>

        {[...carPositions]
          .sort((a, b) =>
            a.driver.driverNumber === hoveredDriverNumber
              ? 1
              : b.driver.driverNumber === hoveredDriverNumber
                ? -1
                : 0,
          )
          .map(({ driver, x, y }) => {
            const teamColor =
              driver.teamColor || TEAM_COLORS[driver.team] || "#666666";
            const isHovered = driver.driverNumber === hoveredDriverNumber;
            const localFailed = failedPhotos.has(driver.code);
            const photoHref = !localFailed
              ? `/drivers/${driver.code}.webp`
              : driver.headshotUrl && !failedPhotos.has(driver.headshotUrl)
                ? driver.headshotUrl
                : null;
            const hasPhoto = photoHref !== null;

            return (
              <g
                key={`car.${driver.driverNumber}`}
                transform={`translate(${x}, ${y}) scale(${markerScale})`}
              >
                <text
                  fontWeight="bold"
                  fontSize={300}
                  fill={teamColor}
                  stroke="#0b0b0c"
                  strokeWidth={45}
                  paintOrder="stroke"
                  strokeLinejoin="round"
                  x={150}
                  y={-120}
                  style={{
                    opacity: isHovered ? 0 : 1,
                    transition: "opacity 0.15s ease",
                  }}
                >
                  {driver.code}
                </text>

                <g
                  style={{
                    opacity: isHovered ? 1 : 0,
                    transition: "opacity 0.2s ease",
                    pointerEvents: "none",
                  }}
                >
                  <circle r={876} cy={-1400} fill={teamColor} />
                  <circle r={818} cy={-1400} fill="white" />
                  {hasPhoto ? (
                    <image
                      key={photoHref}
                      href={photoHref}
                      x={-818}
                      y={-2218}
                      width={1636}
                      height={1636}
                      clipPath={`url(#clip-avatar-${driver.driverNumber})`}
                      preserveAspectRatio="xMidYMin slice"
                      onError={() =>
                        setFailedPhotos((prev) => {
                          const s = new Set(prev);
                          s.add(localFailed ? photoHref : driver.code);
                          return s;
                        })
                      }
                    />
                  ) : (
                    <text
                      textAnchor="middle"
                      dominantBaseline="middle"
                      fontSize={694}
                      fill={teamColor}
                      fontWeight="bold"
                      y={-1400}
                    >
                      {driver.code}
                    </text>
                  )}
                  <polygon
                    points="-180,-524 180,-524 0,-324"
                    fill={teamColor}
                  />
                </g>

                <circle
                  r={120}
                  fill={teamColor}
                  stroke="#0b0b0c"
                  strokeWidth={28}
                  style={{
                    transform: isHovered ? "scale(1.4)" : "scale(1)",
                    transformBox: "fill-box",
                    transformOrigin: "center",
                    transition: "transform 0.15s ease",
                  }}
                />
              </g>
            );
          })}
      </svg>
      </div>
      </div>
    </div>
  );
}
