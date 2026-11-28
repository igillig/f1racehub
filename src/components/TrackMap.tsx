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
  // "openf1-gps" when the proxy generated the outline from a real lap
  // (circuit missing from multiviewer) — shown to the user as a caveat.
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
  /**
   * Increments when the data stream (re)connects. A reconnect serves a fresh
   * snapshot, so the GPS playback buffer has to be reset here too — otherwise
   * it keeps playing the pre-reconnect positions against the rewound stream.
   */
  streamEpoch?: number;
}

const SPACE = 1000;
const ROTATION_FIX = 90;

interface TargetPosition {
  targetIndex: number;
  inPit: boolean;
  hasFix: boolean;
  // Raw GPS fix this target came from (absent for mini-sector/estimate
  // targets). A change in x/y marks a new sample for the playback buffer.
  gps?: { x: number; y: number; t?: number };
  // Every fix from this update, already projected onto the track. Present when
  // the proxy delivered its queue; falls back to the single `gps` sample when
  // the source doesn't queue (replay) or nothing new arrived.
  fixes?: { t: number; idx: number }[];
}

// GPS playback runs this far behind the newest fix, on the DATA's clock (the
// timestamp each fix carries), never on arrival time. Arrival is useless for
// timing: the feed delivers ~2 Hz fixes in bursts — two 100 ms apart, then ~900 ms
// of silence — so a speed derived from arrival gaps came out several times too
// high and the extrapolation below would fire a car around the circuit.
const GPS_RENDER_DELAY_MS = 750;
// If the buffer runs dry (fix gap longer than the delay), keep rolling at the
// last measured speed for at most this long before holding.
const GPS_MAX_EXTRAPOLATION_MS = 1500;
// Hard ceiling on extrapolated speed, in track indices per ms, as a multiple of
// the car's own recent average. A safety net: even on the data clock, one odd
// pair of samples should never launch a car down the track.
const GPS_MAX_SPEED_FACTOR = 2;
// Drop buffered samples older than this
const GPS_BUFFER_MAX_AGE_MS = 5000;
// Gap between the playback head and the newest fix beyond which we stop easing
// and just snap — a feed restart, a seek, or the first fix of a session.
const GPS_HEAD_SNAP_MS = 4000;
// The head converges on its target by running slightly fast or slow, never by
// being moved: a position correction lurches the clock every time a fix lands
// (the target only advances in ~250 ms steps), and a lurching clock is the
// accelerate-and-brake this is meant to remove. An error of GPS_HEAD_TRIM_SCALE
// ms buys the full trim, so 250 ms of drift is corrected at 5% — invisible, and
// gone within a few seconds.
const GPS_HEAD_MAX_TRIM = 0.05;
const GPS_HEAD_TRIM_SCALE = 5000;

interface GpsSample {
  t: number; // the fix's own timestamp (epoch ms), NOT arrival time
  idx: number; // fractional track index
}

// Same resolution as useF1DataSSE: direct proxy URL if baked in, else the
// same-origin Next.js rewrite.
const PROXY_URL = process.env.NEXT_PUBLIC_PROXY_URL || "/api/proxy";
// New circuits missing from multiviewer get an outline built by the proxy from
// a real GPS lap — it needs a completed lap first, so poll until it appears.
const PROXY_MAP_RETRY_MS = 30_000;

// Helper functions
const rad = (deg: number) => deg * (Math.PI / 180);

/**
 * Ground point to screen, for the isometric view.
 *
 * Spin turns the circuit on the ground, tilt lays the ground away from the
 * viewer by squashing the depth axis. There is no height term because there is
 * no elevation in the data: multiviewer ships two arrays of x/y, and so does
 * the outline the proxy builds from GPS. A real 3D scene would be this same
 * flat plane tilted in space.
 *
 * Applied to the points rather than as a transform on the SVG, so text, car
 * markers and stroke widths stay in screen space — upright labels and an even
 * line weight.
 */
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

/**
 * Asphalt in the isometric view.
 *
 * The slab's flank is a darkened copy of the track, and the map panel sits on
 * a near-black background — a dark edge under an already near-black ribbon
 * reads as nothing at all. Lifting the asphalt here gives the flank somewhere
 * to go without touching the panel's own colour. The top-down view keeps the
 * original zinc, where there is no flank to separate from.
 */
const ISO_EDGE = "#53535e";
const ISO_EDGE_RGB: [number, number, number] = [83, 83, 94];
const ISO_SURFACE = "#3a3a44";
const CASING_EDGE = "#8F8E8E";
const CASING_SURFACE = "#4C4C50";
/** #ffb900, the yellow the map has always painted flagged sectors with. */
const YELLOW_FLAG_RGB: readonly [number, number, number] = [255, 185, 0];
/**
 * And the panel lifts off the near-black page, so the cast shadow has
 * something to darken. Only in the isometric view — "Cenital" is meant to be
 * the map exactly as it was.
 *
 * 0 is the page's own colour, so no lift at all; 100 a light slate.
 */
const BACKDROP_FROM: readonly [number, number, number] = [9, 9, 11];
const BACKDROP_TO: readonly [number, number, number] = [45, 49, 62];

const backdropColour = (level: number) => {
  const k = Math.min(Math.max(level, 0), 100) / 100;
  const channel = (i: number) =>
    Math.round(BACKDROP_FROM[i] + (BACKDROP_TO[i] - BACKDROP_FROM[i]) * k);
  return `rgb(${channel(0)}, ${channel(1)}, ${channel(2)})`;
};

/**
 * 2/2 twill carbon, after the reference the user picked: every tow floats over
 * two cells, so the weave reads as short bricks — lighter horizontal ones and
 * darker vertical ones — stepping diagonally. Each float is drawn as one
 * merged rectangle with a 1px dark seam around it, and carries 1px fibre lines
 * along its own direction for the fine grain of the real thing.
 *
 * All coordinates are whole CSS px: fractional ones smeared at non-integer DPR.
 */
const CARBON_CELL = 6;
const CARBON_TILE_PX = CARBON_CELL * 4;

const carbonFloats = (): string[] => {
  const S = CARBON_CELL;
  const T = CARBON_TILE_PX;
  const out: string[] = [];
  // Drawn at every wrap offset so floats that cross the tile edge continue
  // seamlessly on the other side; the SVG viewport clips the rest.
  const wraps = [-T, 0, T];
  for (let i = 0; i < 4; i++) {
    // Row i: horizontal float starting at column i.
    // Column i: vertical float starting at row (i + 1) % 4.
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
  // Tow shading across its width: dark edges, lit middle.
  '<linearGradient id="h" x1="0" y1="0" x2="0" y2="1">',
  '<stop offset="0" stop-color="#1a1a1d"/><stop offset=".45" stop-color="#2a2a2e"/>',
  '<stop offset="1" stop-color="#161619"/></linearGradient>',
  '<linearGradient id="v" x1="0" y1="0" x2="1" y2="0">',
  '<stop offset="0" stop-color="#0f0f11"/><stop offset=".5" stop-color="#18181b"/>',
  '<stop offset="1" stop-color="#0e0e10"/></linearGradient>',
  // Fibre grain: a faint 1px line every 2px, along the tow.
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
  // Soft vignette, so the edges fall away and the track sits in light.
  "radial-gradient(ellipse 100% 90% at 50% 45%, rgba(0,0,0,0) 55%, rgba(0,0,0,0.4) 100%)",
  // Satin sheen across the whole panel (from the user's first carbon SVG):
  // lit top-left, a second soft reflection past the middle, dark bottom-right.
  "linear-gradient(135deg, rgba(255,255,255,0.08) 0%, rgba(255,255,255,0) 45%, rgba(255,255,255,0.05) 70%, rgba(0,0,0,0.35) 100%)",
  `url("data:image/svg+xml,${encodeURIComponent(CARBON_TILE)}")`,
].join(", ");

const SPORT_SIZES = `100% 100%, 100% 100%, ${CARBON_TILE_PX}px ${CARBON_TILE_PX}px`;
const SPORT_POSITIONS = "0 0, 0 0, 0 0";
const SPORT_REPEAT = "no-repeat, no-repeat, repeat";

/**
 * The isometric view lifts the panel off near-black so the flank and the cast
 * shadow have something to darken against; the top-down view has neither, and
 * its backdrop slider is hidden, so the sport backdrop there is laid straight
 * onto the page colour instead of onto a slider value nobody can see.
 */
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
}: TrackMapProps) {
  const { t } = useLanguage();
  const { view, update: updateView, reset: resetView } = useMapView();

  // Every world coordinate in this component goes through here: the track
  // polyline, the corner markers and the GPS fixes. Keeping it in one place is
  // what makes the car positions land on the track in either view.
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
  const [error, setError] = useState<string | null>(null);

  // True when at least one driver has real GPS coordinates (SignalR Position.z)
  const hasGpsData = useMemo(
    () => drivers.some((d) => d.trackX != null && d.trackX !== 0 && d.trackY != null && d.trackY !== 0),
    [drivers],
  );
  const showGpsFallbackBanner = isSessionActive && !hasGpsData;
  const isGeneratedOutline = mapData?.source === "openf1-gps";
  // One caveat strip above the map; both notices share it when they coincide
  const mapNotices = [
    ...(showGpsFallbackBanner ? [t("map.gpsFallback")] : []),
    ...(isGeneratedOutline ? [t("map.generatedOutline")] : []),
  ];

  useEffect(() => {
    // Don't attempt fetch until we have a real circuit key
    if (!circuitKey) {
      setMapData(null);
      setLoading(false);
      return;
    }

    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;

    const fetchMap = async () => {
      setError(null);

      // Try years from current down to 2024 — circuit layouts are stable
      // across seasons so an older year is always a valid fallback.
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
          // Network error on this year — try the next
        }
      }

      // Fallback: outline generated by the proxy from live GPS data
      // (circuits multiviewer doesn't know yet, e.g. Madring 2026).
      if (!data) {
        try {
          const response = await fetch(`${PROXY_URL}/api/circuit/${circuitKey}`);
          if (response.ok) data = await response.json();
        } catch {
          // Proxy unreachable — handled by the retry below
        }
      }

      if (cancelled) return;
      if (data) {
        setMapData(data);
      } else {
        setError("Circuit map unavailable");
        setMapData(null);
        retryTimer = setTimeout(fetchMap, PROXY_MAP_RETRY_MS);
      }
      setLoading(false);
    };

    // Clear animated positions when circuit changes to force recalculation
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

  // Clear animated positions when session changes (Q1→Q2→Q3 or session restart)
  // or when the stream reconnects (a fresh snapshot rewinds the data, so the
  // GPS playback clock must restart from it rather than keep the live state).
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

  // Get mini sector boundaries from mapData
  // miniSectorsIndexes tells us where each mini sector ends in the track points array
  const miniSectorBoundaries = useMemo(() => {
    if (!points || points.length === 0 || !mapData?.miniSectorsIndexes)
      return null;

    const indexes = mapData.miniSectorsIndexes;
    const boundaries: { start: number; end: number }[] = [];

    // Each index in miniSectorsIndexes is the END of that mini sector
    // Mini sector 1 goes from 0 to indexes[0]
    // Mini sector 2 goes from indexes[0] to indexes[1], etc.
    for (let i = 0; i < indexes.length; i++) {
      const start = i === 0 ? 0 : indexes[i - 1];
      const end = indexes[i];
      boundaries.push({ start, end });
    }

    // Last mini sector wraps around to start
    if (indexes.length > 0) {
      boundaries.push({
        start: indexes[indexes.length - 1],
        end: points.length,
      });
    }

    return boundaries;
  }, [points, mapData]);

  // Fallback sector boundaries computed from marshalSectors arc lengths.
  // Every circuit from multiviewer has marshalSectors even when miniSectorsIndexes
  // is absent (e.g. Spielberg). Each sector's `length` is the cumulative arc
  // distance from points[0] to the marshal post, so we can binary-search for the
  // nearest point index and slice the track array per sector.
  const marshalSectorBoundaries = useMemo(() => {
    if (!points || points.length === 0 || !mapData?.marshalSectors?.length)
      return null;
    // Cumulative arc lengths along the track points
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
    // Sort by arc length so adjacent entries give us the sector span.
    // Each marshal post marks the ENTRY of the sector it guards: drivers see
    // the flag AT the post and the hazard lies AHEAD (from this post to the next).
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

  // Check track status flags
  const isRedFlag = trackStatus?.status === 5;
  const isYellowFlag = trackStatus?.status === 2;
  const isGreenFlag = trackStatus?.status === 1;

  // Detect yellow flag sectors from race control messages.
  // Uses flag-transition logic (YELLOW → add, CLEAR/GREEN → remove) so it works
  // correctly in both live mode and replay (where message timestamps are historical
  // and a time-based window would incorrectly discard all messages).
  const yellowFlagSectors = useMemo(() => {
    // If green flag is active, no yellow sectors should show
    if (isGreenFlag) return new Set<number>();

    const sectors = new Set<number>();

    // Sort messages by time (oldest first) to replay transitions in order
    const sortedMessages = [...raceControlMessages].sort(
      (a, b) => new Date(a.utc).getTime() - new Date(b.utc).getTime(),
    );

    sortedMessages.forEach((msg) => {
      const isYellow = msg.flag === "YELLOW" || msg.flag === "DOUBLE YELLOW";

      // Check if it's a yellow flag message with sector info
      if (isYellow && msg.sector) {
        sectors.add(msg.sector);
      }

      // Also parse sector from message text (e.g. "YELLOW IN TRACK SECTOR 15")
      if (isYellow && msg.message) {
        const sectorMatch =
          msg.message.match(/YELLOW.*SECTOR\s*(\d+)/i) ||
          msg.message.match(/SECTOR\s*(\d+).*YELLOW/i);
        if (sectorMatch) {
          sectors.add(parseInt(sectorMatch[1]));
        }
      }

      // Clear sector when an explicit CLEAR/GREEN comes for that sector
      if ((msg.flag === "CLEAR" || msg.flag === "GREEN") && msg.sector) {
        sectors.delete(msg.sector);
      }

      // Clear all sectors on a full green / track clear message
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

  // Animation state - store current position and velocity for smooth movement
  const animatedPositionsRef = useRef<
    Map<string, { currentIndex: number; inPit: boolean; velocity: number }>
  >(new Map());
  const animationFrameRef = useRef<number | null>(null);
  const lastFrameTimeRef = useRef<number>(performance.now());
  // Playback head, in the GPS data clock (epoch ms). Null until the first fix.
  const gpsHeadRef = useRef<number | null>(null);
  // Per-driver GPS playback buffer (see GPS_RENDER_DELAY_MS)
  const gpsBufferRef = useRef<
    Map<string, { samples: GpsSample[]; lastX: number; lastY: number }>
  >(new Map());
  const [animatedPositions, setAnimatedPositions] = useState<
    Map<string, { x: number; y: number; inPit: boolean }>
  >(new Map());
  const [failedPhotos, setFailedPhotos] = useState<Set<string>>(new Set());

  // Calculate target positions based on driver data (this is the "goal" for animation)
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

      // Trust SignalR exclusively — no heuristics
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

      // Primary: GPS coordinates (SignalR Position.z live, OpenF1 location in replay)
      if (!hasNoLocationData) {
        // Project a raw GPS coordinate onto the track polyline, returning a
        // fractional index — snapping to whole points (~15m apart) turns a
        // smooth feed into visible steps.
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
          // Every fix delivered in this update, so the playback buffer gets the
          // whole ~3.7 Hz stream instead of whichever single fix survived the
          // proxy's flush window. Without these the buffer had ~800 ms holes
          // and cars moved in stop-and-go.
          fixes: driver.trackFixes?.length
            ? driver.trackFixes.map((f) => ({
                t: f.t,
                idx: project(f.x, f.y),
              }))
            : undefined,
        });
        return;
      }

      // Fallback 1: mini-sectors from SignalR with circuit boundary data (~4s granularity)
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

      // Fallback 2: trackProgress from live segment fraction (no miniSectorsIndexes needed)
      // This uses how far through the current lap the car is, updated each time SignalR
      // sends a new segment status (~2-4s). Better than pure position order.
      if ((driver.trackProgress ?? 0) > 0) {
        targets.set(driver.driverNumber, {
          targetIndex: Math.floor((driver.trackProgress ?? 0) * totalPoints),
          inPit: false,
          hasFix: true,
        });
        return;
      }

      // Fallback 3: position order — no real data available.
      // hasFix=false tells the animation loop to keep drifting at base speed so
      // cars don't freeze on screen when we have no live position information.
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

  // Helper to interpolate between two track points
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

  // Feed a GPS target into the driver's buffer and return the fractional
  // track index to draw at (now - GPS_RENDER_DELAY_MS), or null if there is
  // nothing to play yet.
  const playGpsBuffer = useCallback(
    (driverNumber: string, target: TargetPosition, renderTime: number) => {
      if (!points || !target.gps) return null;
      const totalPoints = points.length;
      let buf = gpsBufferRef.current.get(driverNumber);
      if (!buf) {
        buf = { samples: [], lastX: NaN, lastY: NaN };
        gpsBufferRef.current.set(driverNumber, buf);
      }

      // Ingest whatever this update brought. Only samples strictly newer than
      // the buffer's newest are taken, which also makes this idempotent — the
      // animation loop calls it every frame with the same target until the next
      // SSE update replaces it. A fix with no timestamp has nothing to be
      // played back against, so it is dropped rather than poison the clock;
      // an empty buffer falls through to the estimate path.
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

      // Forward-only distance between two indices; a step backwards is GPS
      // noise, not a reversal, so it plays as a hold.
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

      // Buffer starved: extrapolate briefly at the last measured speed
      const last = samples[samples.length - 1];
      const prev = samples.length > 1 ? samples[samples.length - 2] : null;
      const overrun = Math.min(renderTime - last.t, GPS_MAX_EXTRAPOLATION_MS);
      if (!prev || last.t - prev.t <= 0) return last.idx;
      let speed = forward(prev.idx, last.idx) / (last.t - prev.t); // idx per ms

      // Never extrapolate much faster than the car has actually been going
      // across the whole buffer. On the data clock the last-pair speed is
      // already sane; this only guards against a freak pair.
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

  // Animation loop for smooth movement along track points
  const animate = useCallback(() => {
    if (!points || points.length === 0) {
      animationFrameRef.current = requestAnimationFrame(animate);
      return;
    }

    const now = performance.now();
    const deltaTime = Math.min((now - lastFrameTimeRef.current) / 1000, 0.1); // seconds, capped at 100ms
    lastFrameTimeRef.current = now;

    // Advance the GPS playback head. It lives on the data's clock and moves
    // with wall time, easing toward (newest fix - render delay). Driving every
    // car off one shared head keeps them consistent with each other, and the
    // easing absorbs the burstiness of the feed without any visible jump.
    let newestFix = 0;
    gpsBufferRef.current.forEach((buf) => {
      const newest = buf.samples[buf.samples.length - 1];
      if (newest && newest.t > newestFix) newestFix = newest.t;
    });
    if (newestFix > 0) {
      const aim = newestFix - GPS_RENDER_DELAY_MS;
      const head = gpsHeadRef.current;
      // First fix, a seek, or a feed restart: no point easing across that gap.
      if (head === null || Math.abs(aim - head) > GPS_HEAD_SNAP_MS) {
        gpsHeadRef.current = aim;
      } else {
        const error = aim - head; // positive = playback is running behind
        const trim = Math.max(
          -GPS_HEAD_MAX_TRIM,
          Math.min(GPS_HEAD_MAX_TRIM, error / GPS_HEAD_TRIM_SCALE),
        );
        gpsHeadRef.current = head + deltaTime * 1000 * (1 + trim);
      }
    }

    const totalPoints = points.length;
    // Base speed: complete a lap in ~85 seconds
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
        // Initialize at target position
        current = {
          currentIndex: target.targetIndex,
          inPit: target.inPit,
          velocity: baseSpeed,
        };
        animatedPositionsRef.current.set(driverNumber, current);
      }

      // 1. If the driver is in pit, snap them instantly to their pit box coordinate (no transitions, sliding or floating)
      if (target.inPit) {
        gpsBufferRef.current.delete(driverNumber);
        if (!current.inPit || current.currentIndex !== target.targetIndex) {
          current.inPit = true;
          current.currentIndex = target.targetIndex;
          hasChanges = true;
        }
      } else {
        // 2. If transitioning from pit to track, snap to starting track position
        if (current.inPit) {
          current.inPit = false;
          current.currentIndex = target.targetIndex;
          hasChanges = true;
        }

        // 3a. GPS: delayed playback. Buffer fixes as they arrive and render
        // the position at (now - delay), interpolating between the two
        // samples around that instant. No chasing, no catch-up stalls.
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

        // 3b. Non-GPS targets: animate using circular shortest-path interpolation
        // This solves GPS fluctuations, finish line wrap-arounds, and backward steps mathematically
        let diff = target.targetIndex - current.currentIndex;
        diff = (diff + totalPoints / 2) % totalPoints;
        if (diff < 0) diff += totalPoints;
        diff -= totalPoints / 2;

        // On-track cars only ever advance around the lap; a target that sits
        // behind the car is GPS/estimate noise, not a real reversal (pit rejoins
        // are handled by the snap above). Never reverse — hold the position until
        // the target is ahead again. Lap wrap-around already resolves to a
        // forward path above, so this doesn't break the finish-line crossing.
        if (diff < 0) diff = 0;

        const absDiff = Math.abs(diff);

        let targetVelocity = baseSpeed;
        if (absDiff > totalPoints * 0.1) {
          targetVelocity = baseSpeed * 4; // Catch up fast for large jumps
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
          // No real position fix — keep drifting at base speed so cars appear
          // to be racing rather than frozen. Target updates override the drift
          // when real data arrives (GPS, mini-sectors, or trackProgress).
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
  // Start animation loop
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

  // Build car positions for rendering from animated state
  const carPositions = useMemo(() => {
    return drivers.map((driver) => {
      const pos = animatedPositions.get(driver.driverNumber);
      if (pos) {
        return { driver, x: pos.x, y: pos.y, inPit: pos.inPit };
      }
      // Fallback if no animated position yet
      const target = targetPositions.get(driver.driverNumber);
      if (target && points && points.length > 0) {
        const point = points[Math.floor(target.targetIndex) % points.length];
        return { driver, x: point.x, y: point.y, inPit: target.inPit };
      }
      return { driver, x: 0, y: 0, inPit: false };
    });
  }, [drivers, animatedPositions, targetPositions, points]);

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

  // Helper to get SVG path for a specific yellow-flag sector.
  // Tries miniSectorBoundaries (from miniSectorsIndexes) first; falls back to
  // marshalSectorBoundaries (computed from marshalSectors arc lengths — always
  // available from multiviewer even when miniSectorsIndexes is absent).
  const getMiniSectorPath = (sectorNum: number) => {
    if (!points) return "";

    // Primary: miniSectorsIndexes-based boundaries (array, 0-indexed internally)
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

    // Fallback: marshalSectors arc-length boundaries (Map keyed by sector number)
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

  // Every width scales off the outer ribbon, so one slider keeps the outline,
  // the surface, the flag overlays and the start/finish line in proportion.
  const widthScale = view.width / 300;
  // Thickness is stored as a share of the ribbon's width, so the two stay in
  // proportion however wide the track is set.
  const slabDepth = (view.width * view.depthPct) / 100;
  const trackPath = `M${points[0].x},${points[0].y} ${points
    .map((point) => `L${point.x},${point.y}`)
    .join(" ")} Z`;

  // The flank of the slab: one copy of the ribbon per step, painted deepest
  // first. Colour and opacity both ramp down so the body dissolves into the
  // shadow instead of ending on a hard edge.
  const flankFor = ([r, g, b]: readonly [number, number, number]) => {
    if (!view.iso || slabDepth <= 0) return [];
    const steps = Math.min(32, Math.max(8, Math.round(slabDepth / 4)));
    return Array.from({ length: steps }, (_, i) => {
      const k = (i + 1) / steps; // 1 = deepest
      const shade = (c: number) => Math.round(c * (0.62 - 0.5 * k));
      return {
        dy: slabDepth * k,
        fill: `rgb(${shade(r)}, ${shade(g)}, ${shade(b)})`,
        opacity: 1 - 0.6 * k * k,
      };
    }).reverse();
  };

  // A full-lap flag is drawn as a translucent wash over the whole ribbon, so
  // the slab's flank has to pick up the colour the surface ends up with —
  // otherwise the lap is orange on top and grey down the side.
  const fullLapWash = (() => {
    if (isRedFlag) return null; // red already repaints the surface itself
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
  // A flagged sector needs its own flank, or the colour reads as tape stuck on
  // a grey slab instead of a stretch of track that is actually yellow.
  const yellowFlank = flankFor(YELLOW_FLAG_RGB);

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
      <MapViewSettings view={view} update={updateView} reset={resetView} />
      <svg
        viewBox={`${minX} ${minY} ${widthX} ${widthY}`}
        className="w-full h-full"
        xmlns="http://www.w3.org/2000/svg"
      >
        {/* Clip paths for driver avatar popups */}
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
            {/* Cast shadow: one blurred copy of the ribbon dropped below the
                slab. This is what makes the track read as lifted rather than
                as a wall ending in a hard line. */}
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

        {/* Flank of the slab */}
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

        {/* Track fill - changes color on red flag */}
        <path
          strokeWidth={0}
          fill={isRedFlag ? "rgba(255, 0, 0, 0.25)" : "transparent"}
          className={isRedFlag ? "red-flag-fill" : ""}
          d={`M${points[0].x},${points[0].y} ${points
            .map((point) => `L${point.x},${point.y}`)
            .join(" ")} Z`}
        />

        {/* Track outline */}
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
          d={`M${points[0].x},${points[0].y} ${points
            .map((point) => `L${point.x},${point.y}`)
            .join(" ")} Z`}
        />

        {/* Track surface */}
        <path
          stroke={
            view.casing ? CASING_SURFACE : view.iso ? ISO_SURFACE : undefined
          }
          className={view.casing || view.iso ? "" : "stroke-zinc-800"}
          strokeWidth={200 * widthScale}
          strokeLinejoin="round"
          strokeLinecap="round"
          fill="transparent"
          d={`M${points[0].x},${points[0].y} ${points
            .map((point) => `L${point.x},${point.y}`)
            .join(" ")} Z`}
        />

        {/* Start/finish line — perpendicular to track at points[0] */}
        {(() => {
          const p0 = points[0];
          const p1 = points[1];
          const dx = p1.x - p0.x;
          const dy = p1.y - p0.y;
          const len = Math.sqrt(dx * dx + dy * dy) || 1;
          // Perpendicular unit vector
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

        {/* Yellow flag mini sectors overlay */}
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

        {/* Full track yellow flag when status is yellow but no specific sector,
            OR when we have sector data but neither boundary source can paint them */}
        {isYellowFlag && (yellowFlagSectors.size === 0 || (!miniSectorBoundaries && !marshalSectorBoundaries)) && (
          <path
            stroke="#ffb900"
            strokeWidth={220 * widthScale}
            strokeLinejoin="round"
            strokeLinecap="round"
            fill="transparent"
            opacity={0.5}
            d={`M${points[0].x},${points[0].y} ${points
              .map((point) => `L${point.x},${point.y}`)
              .join(" ")} Z`}
          />
        )}

        {/* Full track VSC overlay (status 6) */}
        {trackStatus?.status === 6 && (
          <path
            stroke="#ffb900"
            strokeWidth={220 * widthScale}
            strokeLinejoin="round"
            strokeLinecap="round"
            fill="transparent"
            opacity={0.45}
            d={`M${points[0].x},${points[0].y} ${points
              .map((point) => `L${point.x},${point.y}`)
              .join(" ")} Z`}
          />
        )}

        {/* Full track SC overlay (status 4) */}
        {trackStatus?.status === 4 && (
          <path
            stroke="#FFA500"
            strokeWidth={220 * widthScale}
            strokeLinejoin="round"
            strokeLinecap="round"
            fill="transparent"
            opacity={0.5}
            d={`M${points[0].x},${points[0].y} ${points
              .map((point) => `L${point.x},${point.y}`)
              .join(" ")} Z`}
          />
        )}

        {corners.map((corner) =>
          view.casing ? (
            <g key={`corner.${corner.number}`}>
              <circle
                cx={corner.labelPos.x}
                cy={corner.labelPos.y}
                r={178}
                // Graphite, not white: a white pill out-shone the cars and
                // fought every driver tag that crossed it.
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

        {/* Car dots — hovered driver rendered last so it appears on top */}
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
            // Local /drivers/<TLA>.png first (curated crops), then the
            // official headshot from the feed, then the TLA in text.
            const localFailed = failedPhotos.has(driver.code);
            const photoHref = !localFailed
              ? `/drivers/${driver.code}.png`
              : driver.headshotUrl && !failedPhotos.has(driver.headshotUrl)
                ? driver.headshotUrl
                : null;
            const hasPhoto = photoHref !== null;

            return (
              <g
                key={`car.${driver.driverNumber}`}
                transform={`translate(${x}, ${y})`}
              >
                {/* Label — hides on hover */}
                <text
                  fontWeight="bold"
                  fontSize={300}
                  fill={teamColor}
                  x={150}
                  y={-120}
                  style={{
                    opacity: isHovered ? 0 : 1,
                    transition: "opacity 0.15s ease",
                  }}
                >
                  {driver.code}
                </text>

                {/* Avatar popup — fixed position above the dot, fades in on hover */}
                <g
                  style={{
                    opacity: isHovered ? 1 : 0,
                    transition: "opacity 0.2s ease",
                    pointerEvents: "none",
                  }}
                >
                  {/* Team color border ring */}
                  <circle r={876} cy={-1400} fill={teamColor} />
                  {/* White background */}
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
                  {/* Small caret pointing down toward the dot */}
                  <polygon
                    points="-180,-524 180,-524 0,-324"
                    fill={teamColor}
                  />
                </g>

                {/* Always-visible dot — renders above the avatar so it stays visible */}
                <circle
                  r={120}
                  fill={teamColor}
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
  );
}

// Generate a simple oval track for demo mode
