"use client";

import { useState, useEffect, useCallback, useRef } from "react";
import {
  Driver,
  SessionInfo,
  TrackStatusInfo,
  SectorStatus,
  TireInfo,
  WeatherData,
  RadioCapture,
  RaceControlMessage,
  CarData,
  OpenF1TimingEntry,
  ProxyState,
} from "@/types/f1";
import { CIRCUIT_TO_COUNTRY } from "@/lib/constants";
import { createServerClock } from "@/lib/serverClock";
import {
  createFrameQueue,
  type StreamEventName,
} from "@/lib/frameQueue";

const PROXY_URL =
  process.env.NEXT_PUBLIC_PROXY_URL ||
  (typeof window !== "undefined"
    ? "/api/proxy"
    : process.env.INTERNAL_PROXY_URL || "http://localhost:4000");

// Optional public origin for the SSE stream alone, so it bypasses Next.js (two sockets and a double write per viewer).
const STREAM_URL = process.env.NEXT_PUBLIC_STREAM_URL || PROXY_URL;

// Jittered: after a deploy every viewer reconnects at once, and each reconnect costs a full snapshot.
const RECONNECT_BASE_MS = 2000;
const RECONNECT_MAX_MS = 30_000;
function reconnectDelay(attempt: number): number {
  const ceiling = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** attempt);
  return Math.round(ceiling * (0.5 + Math.random()));
}

const STATUS_POLL_MS = 60_000;

interface ProxyStatus {
  status?: string;
  mode?: string;
  signalrRunning?: boolean;
  viewers?: number;
}

interface F1DataState {
  drivers: Driver[];
  sessionInfo: SessionInfo;
  trackStatus: TrackStatusInfo;
  weather?: WeatherData;
  teamRadios: RadioCapture[];
  raceControlMessages: RaceControlMessage[];
  carData: Record<string, CarData>;
  isConnected: boolean;
  error: string | null;
  proxyMode: string | null;
  signalrDegraded: boolean;
  viewers: number;
  delaySyncing: boolean;
  streamEpoch: number;
}

const defaultSessionInfo: SessionInfo = {
  type: "Unknown",
  name: "No Active Session",
  sessionName: "",
  track: "",
  country: "",
  remainingTime: "--:--",
  currentLap: 0,
  totalLaps: 0,
  circuitKey: undefined,
  isLive: false,
  qualifyingPart: undefined,
};

const defaultTrackStatus: TrackStatusInfo = {
  status: 1,
  message: "",
};

const FLAG_TO_STATUS: Record<string, number> = {
  GREEN: 1,
  YELLOW: 2,
  SC: 4,
  RED: 5,
  VSC: 6,
  CHEQUERED: 7,
  "VSC ENDING": 8,
};

function formatLapTime(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || seconds <= 0) return "";
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  const secsStr = secs.toFixed(3).padStart(6, "0");
  return mins > 0 ? `${mins}:${secsStr}` : secsStr;
}

function formatGap(value: number | string | null | undefined): string {
  if (value === null || value === undefined || value === 0) return "";
  if (typeof value === "string") return value;
  return `+${value.toFixed(3)}`;
}

function segmentStatus(code: number): SectorStatus {
  if (code === 2051) return "purple";
  if (code === 2049) return "green";
  if (code === 2064) return "blue";
  if (code === 2048) return "yellow";
  return "none";
}

function computeSectorTimeStatus(
  current: number | null | undefined,
  personal: number | null | undefined,
  sessionBest: number,
): SectorStatus {
  if (current == null) return "none";
  if (sessionBest < Infinity && current <= sessionBest) return "purple";
  if (personal == null || current <= personal) return "green";
  return "yellow";
}

interface StreamOptions {
  delayMs?: number;
  ready?: boolean;
}

export function useF1DataSSE({
  delayMs = 0,
  ready = true,
}: StreamOptions = {}): F1DataState {
  const [drivers, setDrivers] = useState<Driver[]>([]);
  const [sessionInfo, setSessionInfo] =
    useState<SessionInfo>(defaultSessionInfo);
  const [trackStatus, setTrackStatus] =
    useState<TrackStatusInfo>(defaultTrackStatus);
  const [weather, setWeather] = useState<WeatherData | undefined>(undefined);
  const [teamRadios, setTeamRadios] = useState<RadioCapture[]>([]);
  const [raceControlMessages, setRaceControlMessages] = useState<
    RaceControlMessage[]
  >([]);
  const [carData, setCarData] = useState<Record<string, CarData>>({});
  const [isConnected, setIsConnected] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [proxyMode, setProxyMode] = useState<string | null>(null);
  const [signalrDegraded, setSignalrDegraded] = useState(false);
  const [delaySyncing, setDelaySyncing] = useState(false);
  // Bumped on every (re)connect so the map's GPS buffer resets with the fresh snapshot.
  const [streamEpoch, setStreamEpoch] = useState(0);
  const [viewers, setViewers] = useState(1);
  const reconnectAttemptRef = useRef(0);

  const queueRef = useRef(createFrameQueue());
  const serverClockRef = useRef(createServerClock());
  const delayMsRef = useRef(delayMs);
  delayMsRef.current = delayMs;
  const readyRef = useRef(ready);
  readyRef.current = ready;
  const startWhenReadyRef = useRef(false);
  const lastAppliedTsRef = useRef<number | null>(null);

  const eventSourceRef = useRef<EventSource | null>(null);
  const reconnectTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const healthCheckIntervalRef = useRef<NodeJS.Timeout | null>(null);
  const statusPollIntervalRef = useRef<NodeJS.Timeout | null>(null);
  const clockIntervalRef = useRef<NodeJS.Timeout | null>(null);
  const isConnectedRef = useRef(false);
  // A half-dead socket buffers writes without firing onerror: reconnect when the stream goes quiet.
  const lastSseEventRef = useRef<number>(Date.now());
  const staleWatchdogRef = useRef<NodeJS.Timeout | null>(null);
  const STALE_EVENT_MS = 45000;
  const WATCHDOG_CHECK_MS = 10000;

  const clockRef = useRef<{ utc: string; remaining: string; extrapolating?: boolean } | null>(null);

  const driverListRef = useRef<
    Record<
      string,
      {
        name: string;
        team: string;
        code: string;
        teamColor: string;
        headshotUrl: string;
      }
    >
  >({});

  const carDataRef = useRef<
    Record<string, { x: number; y: number; t?: number }>
  >({});
  // Frames carry only the drivers that changed, so rows are built from the accumulated state.
  const timingRef = useRef<Record<string, Partial<OpenF1TimingEntry>>>({});

  const maxSegCounts = useRef<{ s1: number; s2: number; s3: number }>({
    s1: 6,
    s2: 6,
    s3: 6,
  });

  const sessionTypeRef = useRef<string>("Race");
  const sessionStartRef = useRef<number | null>(null);

  const sessionFastestLapRef = useRef<number>(Infinity);
  const sessionFastestDriverRef = useRef<string | null>(null);

  const qualifyingPartRef = useRef<number | undefined>(undefined);

  const signalrOwnsPositionRef = useRef(false);

  const applyStatus = useCallback((data: ProxyStatus) => {
    if (data.mode) setProxyMode(data.mode);
    const signalrLive = data.mode === "signalr-live";
    signalrOwnsPositionRef.current = signalrLive && data.signalrRunning === true;
    setSignalrDegraded(signalrLive && data.signalrRunning === false);
    if (typeof data.viewers === "number") setViewers(Math.max(1, data.viewers));
  }, []);

  const processData = useCallback((data: ProxyState) => {
    if (!data) return;

    try {
      const driversData = data.drivers;
      if (driversData && typeof driversData === "object") {
        Object.entries(driversData).forEach(([num, d]) => {
          if (d && typeof d === "object") {
            driverListRef.current[num] = {
              name: d.full_name || `Driver ${num}`,
              team: d.team_name || "",
              code: d.name_acronym || num,
              teamColor: d.team_colour ? `#${d.team_colour}` : "",
              headshotUrl: d.headshot_url || "",
            };
          }
        });
      }

      const locationData = data.location;
      if (locationData && typeof locationData === "object") {
        Object.entries(locationData).forEach(([num, loc]) => {
          if (loc?.x !== undefined && loc?.y !== undefined) {
            carDataRef.current[num] = { x: loc.x, y: loc.y, t: loc.t };
          }
        });
      }

      const sessionData = data.session;
      const lapCount = data.lap_count;

      if (sessionData || lapCount) {
        const sessionType = sessionData?.session_type;
        if (sessionType) sessionTypeRef.current = sessionType;

        if (sessionData?.date_start) {
          const started = new Date(sessionData.date_start).getTime();
          sessionStartRef.current = Number.isFinite(started)
            ? started - 10 * 60 * 1000
            : null;
        }

        const circuitShortName = sessionData?.circuit_short_name;
        const countryName =
          sessionData?.country_name ||
          (circuitShortName ? CIRCUIT_TO_COUNTRY[circuitShortName] : undefined);
        const dateEnd = sessionData?.date_end;

        setSessionInfo((prev) => ({
          ...prev,
          type: sessionType || prev.type,
          name: sessionData?.meeting_name || prev.name,
          sessionName: sessionData?.session_name || prev.sessionName,
          track: circuitShortName || prev.track,
          country: countryName || prev.country,
          currentLap: lapCount?.current || prev.currentLap,
          totalLaps: lapCount?.total || prev.totalLaps,
          circuitKey: sessionData?.circuit_key || prev.circuitKey,
          qualifyingPart: sessionData?.qualifying_part ?? prev.qualifyingPart,
          isLive: dateEnd
            ? new Date(dateEnd) > new Date(Date.now() - 30 * 60 * 1000)
            : true,
        }));

        const newPart = sessionData?.qualifying_part;
        if (
          newPart != null &&
          qualifyingPartRef.current != null &&
          newPart > qualifyingPartRef.current
        ) {
          sessionFastestLapRef.current = Infinity;
          sessionFastestDriverRef.current = null;
        }
        if (newPart != null) qualifyingPartRef.current = newPart;
      }

      const clockData = data.clock;
      if (clockData?.remaining && clockData?.utc) {
        clockRef.current = {
          remaining: clockData.remaining,
          utc: clockData.utc,
          extrapolating: clockData.extrapolating,
        };
      }

      const trackStatusData = data.track_status;
      if (trackStatusData?.flag) {
        setTrackStatus((prev) => {
          const next = FLAG_TO_STATUS[trackStatusData.flag] ?? 1;
          // Once CHEQUERED shows, a late yellow must not downgrade it.
          const qualiPart = qualifyingPartRef.current;
          const isEndOfSession = qualiPart === undefined || qualiPart >= 3;
          if (prev.status === 7 && isEndOfSession && next !== 7) return prev;
          return { status: next, message: trackStatusData.flag };
        });
      }

      const weatherData = data.weather;
      if (weatherData) {
        setWeather({
          airTemp: weatherData.air_temperature ?? 0,
          humidity: weatherData.humidity ?? 0,
          pressure: weatherData.pressure ?? 0,
          rainfall: weatherData.rainfall === true,
          trackTemp: weatherData.track_temperature ?? 0,
          windDirection: weatherData.wind_direction ?? 0,
          windSpeed: weatherData.wind_speed ?? 0,
        });
      }

      const teamRadioData = data.team_radio;
      const str = (v: unknown): string | undefined =>
        typeof v === "string" && v ? v : undefined;
      if (Array.isArray(teamRadioData) && teamRadioData.length > 0) {
        setTeamRadios((prev) => {
          const newCaptures: RadioCapture[] = teamRadioData
            .filter((r) => r?.recording_url)
            .map((r) => ({
              utc: r.date,
              racingNumber: String(r.driver_number),
              path: r.recording_url,
              transcript: str(r.transcript),
              transcriptEn: str(r.transcript_en),
              transcriptEs: str(r.transcript_es),
              transcriptSegments: Array.isArray(r.transcript_segments)
                ? r.transcript_segments
                : undefined,
            }));
          const byPath = new Map<string, RadioCapture>();
          for (const capture of [...prev, ...newCaptures]) {
            const existing = byPath.get(capture.path);
            byPath.set(
              capture.path,
              existing
                ? {
                    ...existing,
                    ...capture,
                    // A later frame without a caption (proxy restart) must not erase one we already have.
                    transcript: capture.transcript ?? existing.transcript,
                    transcriptEn:
                      capture.transcriptEn ?? existing.transcriptEn,
                    transcriptEs:
                      capture.transcriptEs ?? existing.transcriptEs,
                    transcriptSegments:
                      capture.transcriptSegments ?? existing.transcriptSegments,
                  }
                : capture,
            );
          }
          // A tab left open across a session change would keep the previous session's clips.
          const cutoff = sessionStartRef.current;
          const unique = Array.from(byPath.values()).filter((c) => {
            if (!cutoff) return true;
            const t = new Date(c.utc).getTime();
            return !Number.isFinite(t) || t >= cutoff;
          });
          unique.sort(
            (a, b) => new Date(b.utc).getTime() - new Date(a.utc).getTime(),
          );
          return unique.slice(0, 20);
        });
      }

      const raceControlData = data.race_control_messages;
      if (Array.isArray(raceControlData) && raceControlData.length > 0) {
        setRaceControlMessages((prev) => {
          const newMessages: RaceControlMessage[] = raceControlData
            .filter((m) => m?.message)
            .map((m) => ({
              utc: m.date,
              message: m.message,
              category: m.category,
              flag: m.flag ?? undefined,
              lap: m.lap_number ?? undefined,
              driverNumber:
                m.driver_number != null ? String(m.driver_number) : undefined,
              sector: m.sector ?? undefined,
            }));
          const merged = [...newMessages, ...prev];
          const unique = merged.filter(
            (m, i) =>
              merged.findIndex(
                (x) => x.utc === m.utc && x.message === m.message,
              ) === i,
          );
          unique.sort(
            (a, b) => new Date(b.utc).getTime() - new Date(a.utc).getTime(),
          );
          return unique.slice(0, 200);
        });
      }

      const carDataRaw = data.car_data;
      if (carDataRaw && typeof carDataRaw === "object") {
        setCarData(carDataRaw);
      }

      const locationFixes = data.location_fixes;

      if (data.timing) {
        Object.entries(data.timing).forEach(([num, entry]) => {
          timingRef.current[num] = { ...timingRef.current[num], ...entry };
        });
      }
      const timingData = timingRef.current;
      if (Object.keys(timingData).length === 0) return;

      // Session best = lowest personal best on the board, not the lowest seen since page load.
      // Knocked-out drivers are excluded: their best is from an earlier segment.
      sessionFastestLapRef.current = Infinity;
      sessionFastestDriverRef.current = null;
      Object.entries(timingData).forEach(([num, entry]) => {
        const best = entry?.best_lap;
        if (entry?.knocked_out) return;
        if (best != null && best > 0 && best < sessionFastestLapRef.current) {
          sessionFastestLapRef.current = best;
          sessionFastestDriverRef.current = num;
        }
      });
      const sessionFastest = sessionFastestLapRef.current;
      // Replay lap times are OpenF1 floats: compare with a margin.
      const sameLap = (a: unknown, b: number) =>
        typeof a === "number" && a > 0 && Math.abs(a - b) < 0.0005;

      const overallBestSectors = { s1: Infinity, s2: Infinity, s3: Infinity };
      Object.values(timingData).forEach((entry) => {
        if (
          entry.best_sector_1 != null &&
          entry.best_sector_1 < overallBestSectors.s1
        )
          overallBestSectors.s1 = entry.best_sector_1;
        if (
          entry.best_sector_2 != null &&
          entry.best_sector_2 < overallBestSectors.s2
        )
          overallBestSectors.s2 = entry.best_sector_2;
        if (
          entry.best_sector_3 != null &&
          entry.best_sector_3 < overallBestSectors.s3
        )
          overallBestSectors.s3 = entry.best_sector_3;
      });

      setDrivers((prev) => {
        const driversMap = new Map(prev.map((d) => [d.driverNumber, d]));

        Object.entries(timingData).forEach(([num, entry]) => {
          const existing = driversMap.get(num);

          const apiInfo = driverListRef.current[num];
          const driverInfo = {
            name: apiInfo?.name || `Driver ${num}`,
            team: apiInfo?.team || "Unknown",
            code: apiInfo?.code || num,
            teamColor: apiInfo?.teamColor || "",
            headshotUrl: apiInfo?.headshotUrl || "",
          };

          const tire: TireInfo = {
            compound: entry.compound || existing?.tire?.compound || "UNKNOWN",
            age: entry.tyre_age ?? existing?.tire?.age ?? 0,
            isNew: false,
          };

          const segs1: number[] = Array.isArray(entry.segments_1)
            ? entry.segments_1
            : [];
          const segs2: number[] = Array.isArray(entry.segments_2)
            ? entry.segments_2
            : [];
          const segs3: number[] = Array.isArray(entry.segments_3)
            ? entry.segments_3
            : [];

          if (segs1.length > maxSegCounts.current.s1)
            maxSegCounts.current.s1 = segs1.length;
          if (segs2.length > maxSegCounts.current.s2)
            maxSegCounts.current.s2 = segs2.length;
          if (segs3.length > maxSegCounts.current.s3)
            maxSegCounts.current.s3 = segs3.length;

          const s1Count =
            maxSegCounts.current.s1 || existing?.sector1SegmentCount || 6;
          const s2Count =
            maxSegCounts.current.s2 || existing?.sector2SegmentCount || 6;
          const s3Count =
            maxSegCounts.current.s3 || existing?.sector3SegmentCount || 6;

          const padNone = (arr: SectorStatus[], n: number): SectorStatus[] => {
            const r = arr.slice(0, n);
            while (r.length < n) r.push("none");
            return r;
          };
          const hasSegs =
            segs1.some((s) => s !== 0) ||
            segs2.some((s) => s !== 0) ||
            segs3.some((s) => s !== 0);
          const miniSectors: SectorStatus[] = hasSegs
            ? [
                ...padNone(segs1.map(segmentStatus), s1Count),
                ...padNone(segs2.map(segmentStatus), s2Count),
                ...padNone(segs3.map(segmentStatus), s3Count),
              ]
            : existing?.miniSectors || [];

          const allSegs = [...segs1, ...segs2, ...segs3];
          const trackProgress =
            allSegs.length > 0
              ? allSegs.filter((s) => s !== 0).length / allSegs.length
              : 0;

          const s1Status =
            entry.sector_1 != null
              ? computeSectorTimeStatus(
                  entry.sector_1,
                  entry.best_sector_1,
                  overallBestSectors.s1,
                )
              : existing?.sector1Status || "none";
          const s2Status =
            entry.sector_2 != null
              ? computeSectorTimeStatus(
                  entry.sector_2,
                  entry.best_sector_2,
                  overallBestSectors.s2,
                )
              : existing?.sector2Status || "none";
          const s3Status =
            entry.sector_3 != null
              ? computeSectorTimeStatus(
                  entry.sector_3,
                  entry.best_sector_3,
                  overallBestSectors.s3,
                )
              : existing?.sector3Status || "none";

          const driver: Driver = {
            position: entry.position ?? existing?.position ?? 0,
            driverNumber: num,
            code: driverInfo.code,
            name: driverInfo.name,
            team: driverInfo.team,
            teamColor: driverInfo.teamColor || existing?.teamColor,
            headshotUrl: driverInfo.headshotUrl || existing?.headshotUrl,
            gap:
              entry.gap_to_leader !== undefined
                ? formatGap(entry.gap_to_leader)
                : (existing?.gap ?? ""),
            interval:
              entry.interval !== undefined
                ? formatGap(entry.interval)
                : (existing?.interval ?? ""),
            lastLap:
              entry.last_lap !== undefined
                ? formatLapTime(entry.last_lap)
                : (existing?.lastLap ?? ""),
            // The live feed never sets last_lap_is_pb, so a last lap equal to the best is the PB.
            lastLapPersonalBest:
              entry.last_lap_is_pb === true ||
              (typeof entry.best_lap === "number" &&
                sameLap(entry.last_lap, entry.best_lap)),
            lastLapOverallFastest:
              num === sessionFastestDriverRef.current &&
              sameLap(entry.last_lap, sessionFastest),
            bestLapOverallFastest:
              num === sessionFastestDriverRef.current &&
              sameLap(entry.best_lap, sessionFastest),
            bestLap:
              entry.best_lap !== undefined
                ? formatLapTime(entry.best_lap)
                : (existing?.bestLap ?? ""),
            sector1:
              entry.sector_1 !== undefined
                ? formatLapTime(entry.sector_1)
                : (existing?.sector1 ?? ""),
            sector2:
              entry.sector_2 !== undefined
                ? formatLapTime(entry.sector_2)
                : (existing?.sector2 ?? ""),
            sector3:
              entry.sector_3 !== undefined
                ? formatLapTime(entry.sector_3)
                : (existing?.sector3 ?? ""),
            bestSector1:
              entry.best_sector_1 !== undefined
                ? formatLapTime(entry.best_sector_1)
                : (existing?.bestSector1 ?? ""),
            bestSector2:
              entry.best_sector_2 !== undefined
                ? formatLapTime(entry.best_sector_2)
                : (existing?.bestSector2 ?? ""),
            bestSector3:
              entry.best_sector_3 !== undefined
                ? formatLapTime(entry.best_sector_3)
                : (existing?.bestSector3 ?? ""),
            hasSector1Record:
              entry.best_sector_1 != null &&
              overallBestSectors.s1 < Infinity &&
              entry.best_sector_1 === overallBestSectors.s1,
            hasSector2Record:
              entry.best_sector_2 != null &&
              overallBestSectors.s2 < Infinity &&
              entry.best_sector_2 === overallBestSectors.s2,
            hasSector3Record:
              entry.best_sector_3 != null &&
              overallBestSectors.s3 < Infinity &&
              entry.best_sector_3 === overallBestSectors.s3,
            sector1Status: s1Status,
            sector2Status: s2Status,
            sector3Status: s3Status,
            miniSectors,
            sector1SegmentCount: s1Count,
            sector2SegmentCount: s2Count,
            sector3SegmentCount: s3Count,
            tire,
            inPit:
              entry.in_pit !== undefined
                ? entry.in_pit
                : (existing?.inPit ?? false),
            // The OUT badge only matters in Practice/Qualifying; in a race the out-lap is a racing lap.
            isPitOutLap:
              (sessionTypeRef.current !== "Race" && sessionTypeRef.current !== "Sprint")
                ? (entry.is_pit_out_lap !== undefined
                    ? entry.is_pit_out_lap
                    : (existing?.isPitOutLap ?? false))
                : false,
            pitCount: entry.pit_count ?? existing?.pitCount ?? 0,
            pitStop: entry.pit_stop ?? existing?.pitStop,
            retired:
              entry.retired !== undefined
                ? entry.retired
                : (existing?.retired ?? false),
            knockedOut:
              entry.knocked_out !== undefined
                ? entry.knocked_out
                : (existing?.knockedOut ?? false),
            currentLap: entry.lap_number || existing?.currentLap,
            gridPosition:
              sessionTypeRef.current === "Race" || sessionTypeRef.current === "Sprint"
                ? (entry.grid_position ?? existing?.gridPosition)
                : undefined,
            overtakeState: entry.overtake_state ?? existing?.overtakeState,
            trackProgress,
            trackX: carDataRef.current[num]?.x ?? existing?.trackX,
            trackY: carDataRef.current[num]?.y ?? existing?.trackY,
            trackT: carDataRef.current[num]?.t ?? existing?.trackT,
            trackFixes: locationFixes?.[num],
          };

          driversMap.set(num, driver);
        });

        const parseLapTime = (lapTime: string | undefined): number => {
          if (!lapTime || lapTime === "" || lapTime === "---") return Infinity;
          const parts = lapTime.split(/[:.]/).map(Number);
          if (parts.length === 3)
            return parts[0] * 60000 + parts[1] * 1000 + parts[2];
          if (parts.length === 2) return parts[0] * 1000 + parts[1];
          return Infinity;
        };

        const isPracticeOrQualy =
          sessionTypeRef.current === "Practice" ||
          sessionTypeRef.current === "Qualifying" ||
          sessionTypeRef.current?.includes("Practice") ||
          sessionTypeRef.current?.includes("Qualifying");

        const sessionDriverNums = Object.keys(driverListRef.current);
        if (sessionDriverNums.length > 0) {
          for (const num of Array.from(driversMap.keys())) {
            if (!sessionDriverNums.includes(num)) driversMap.delete(num);
          }
        }

        const sortedDrivers = Array.from(driversMap.values())
          .filter((d) => d.driverNumber)
          .sort((a, b) => {
            if (a.retired && !b.retired) return 1;
            if (!a.retired && b.retired) return -1;
            if (a.retired && b.retired) {
              return (b.currentLap || 0) - (a.currentLap || 0);
            }
            if (a.knockedOut && !b.knockedOut) return 1;
            if (!a.knockedOut && b.knockedOut) return -1;

            if (isPracticeOrQualy) {
              const timeA = parseLapTime(a.bestLap);
              const timeB = parseLapTime(b.bestLap);
              if (timeA === Infinity && timeB === Infinity) {
                return (a.position || 99) - (b.position || 99);
              }
              if (timeA === Infinity) return 1;
              if (timeB === Infinity) return -1;
              return timeA - timeB;
            } else {
              // Without the live feed (replay), sort by gap: OpenF1 positions only fire on changes and lag.
              const parseGap = (g: string) => {
                if (!g) return 0;
                if (g.toUpperCase().includes("LAP")) {
                  const laps = parseInt(g, 10) || 1;
                  return 9000 + laps * 1000;
                }
                if (g.startsWith("+")) return parseFloat(g.slice(1)) || 0;
                return 99999;
              };

              // Gaps drift from the running order under VSC and pit stops; the feed's position doesn't.
              if (signalrOwnsPositionRef.current && a.position > 0 && b.position > 0) {
                if (a.position !== b.position) return a.position - b.position;
                return parseGap(a.gap) - parseGap(b.gap);
              }

              const aHasGap = a.gap !== "" || a.position === 1;
              const bHasGap = b.gap !== "" || b.position === 1;
              if (aHasGap && bHasGap) {
                const gapDiff = parseGap(a.gap) - parseGap(b.gap);
                if (gapDiff !== 0) {
                  // Trust position over a 3+ place contradiction: a stopped driver's gap freezes.
                  const posA = a.position;
                  const posB = b.position;
                  if (
                    posA > 0 &&
                    posB > 0 &&
                    Math.sign(gapDiff) !== Math.sign(posA - posB) &&
                    Math.abs(posA - posB) >= 3
                  ) {
                    return posA - posB;
                  }
                  return gapDiff;
                }
                const posA = a.position;
                const posB = b.position;
                if (posA > 0 && posB > 0) return posA - posB;
                return 0;
              }
              const posA = a.position;
              const posB = b.position;
              if (posA > 0 && posB > 0) return posA - posB;
              if (posA > 0) return -1;
              if (posB > 0) return 1;
              return 0;
            }
          });

        const fastestTime = isPracticeOrQualy
          ? Math.min(...sortedDrivers.map((d) => parseLapTime(d.bestLap)))
          : 0;

        return sortedDrivers.map((driver, index) => {
          let gap = driver.gap;
          let interval = driver.interval;

          if (isPracticeOrQualy && driver.bestLap) {
            const driverTime = parseLapTime(driver.bestLap);
            if (index === 0) {
              gap = "";
              interval = "";
            } else if (driverTime !== Infinity) {
              const gapMs = driverTime - fastestTime;
              gap = gapMs > 0 ? `+${(gapMs / 1000).toFixed(3)}` : "";

              const prevDriver = sortedDrivers[index - 1];
              const prevTime = parseLapTime(prevDriver?.bestLap);
              if (prevTime !== Infinity) {
                const intervalMs = driverTime - prevTime;
                interval =
                  intervalMs > 0 ? `+${(intervalMs / 1000).toFixed(3)}` : "";
              }
            }
          }

          return { ...driver, position: index + 1, gap, interval };
        });
      });
    } catch (err) {
      console.error("Error processing data:", err);
    }
  }, []);

  const clearSessionState = useCallback(() => {
    setDrivers([]);
    driverListRef.current = {};
    timingRef.current = {};
    maxSegCounts.current = { s1: 6, s2: 6, s3: 6 };
    sessionFastestLapRef.current = Infinity;
    sessionFastestDriverRef.current = null;
    qualifyingPartRef.current = undefined;
  }, []);

  const applyFrame = useCallback(
    (frame: { ts: number; event: StreamEventName; raw: string }) => {
      lastAppliedTsRef.current = frame.ts;

      if (frame.event === "reset") {
        console.log("[SSE] Session reset — clearing state");
        clearSessionState();
        carDataRef.current = {};
        setRaceControlMessages([]);
        setTeamRadios([]);
        return;
      }

      const data: ProxyState = JSON.parse(frame.raw);

      if (frame.event === "initial") {
        // Locations are kept on reset, so a mid-session reconnect doesn't dump every car into the pit lane.
        clearSessionState();
      }

      if (Object.keys(data).length > 0) processData(data);
    },
    [processData, clearSessionState],
  );

  const drainDueFrames = useCallback(() => {
    const delay = delayMsRef.current;
    // No delay: due on arrival, bypassing the clock estimate and its latency.
    const until =
      delay === 0 ? Infinity : serverClockRef.current.now() - delay;
    for (const frame of queueRef.current.drainUpTo(until)) applyFrame(frame);
  }, [applyFrame]);

  const connectedDelayRef = useRef(delayMs);

  const connect = useCallback(() => {
    if (eventSourceRef.current) {
      eventSourceRef.current.close();
    }
    // onerror may have a reconnect pending that would tear this connection down.
    if (reconnectTimeoutRef.current) {
      clearTimeout(reconnectTimeoutRef.current);
      reconnectTimeoutRef.current = null;
    }

    setStreamEpoch((e) => e + 1);

    console.log(`[SSE] Connecting to ${STREAM_URL}/api/sse`);

    let clientId = localStorage.getItem("f1_client_id");
    if (!clientId) {
      clientId = crypto.randomUUID();
      localStorage.setItem("f1_client_id", clientId);
    }

    const requestedDelay = delayMsRef.current;
    connectedDelayRef.current = requestedDelay;
    queueRef.current.clear();

    const eventSource = new EventSource(
      `${STREAM_URL}/api/sse?clientId=${clientId}&delay=${requestedDelay}`,
    );
    eventSourceRef.current = eventSource;

    eventSource.onopen = () => {
      console.log("[SSE] Connected");
      reconnectAttemptRef.current = 0;
      lastSseEventRef.current = Date.now();
      setIsConnected(true);
      isConnectedRef.current = true;
      setError(null);
      if (healthCheckIntervalRef.current) {
        clearInterval(healthCheckIntervalRef.current);
        healthCheckIntervalRef.current = null;
      }
    };

    const receive =
      (name: StreamEventName) => (message: MessageEvent<string>) => {
        lastSseEventRef.current = Date.now();
        const ts = Number(message.lastEventId) || Date.now();
        serverClockRef.current.sample(ts);

        if (name === "initial") {
          console.log(
            `[SSE] Received initial state (${(Date.now() - ts) / 1000}s old)`,
          );
          // A snapshot replaces the stream and is shown at once: it is never newer than the delay asked for.
          queueRef.current.clear();
          applyFrame({ ts, event: name, raw: message.data });
          return;
        }

        queueRef.current.push({ ts, event: name, raw: message.data });
        drainDueFrames();
      };

    eventSource.addEventListener("initial", receive("initial"));
    eventSource.addEventListener("reset", receive("reset"));
    eventSource.addEventListener("update", receive("update"));
    eventSource.addEventListener("status", (message: MessageEvent<string>) => {
      lastSseEventRef.current = Date.now();
      try {
        applyStatus(JSON.parse(message.data) as ProxyStatus);
      } catch {
      }
    });

    eventSource.onerror = (err) => {
      console.error("[SSE] Error:", err);
      setIsConnected(false);
      isConnectedRef.current = false;
      setError("RECONNECTING");
      eventSource.close();
      const delay = reconnectDelay(reconnectAttemptRef.current++);
      reconnectTimeoutRef.current = setTimeout(() => {
        connect();
      }, delay);
    };

    if (staleWatchdogRef.current) clearInterval(staleWatchdogRef.current);
    staleWatchdogRef.current = setInterval(() => {
      if (eventSourceRef.current !== eventSource) return;
      if (Date.now() - lastSseEventRef.current > STALE_EVENT_MS) {
        console.warn(
          `[SSE] No data for ${STALE_EVENT_MS / 1000}s — forcing reconnect`,
        );
        connect();
      }
    }, WATCHDOG_CHECK_MS);
  }, [applyFrame, drainDueFrames, applyStatus]);

  const startStream = useCallback(() => {
    if (!readyRef.current) {
      startWhenReadyRef.current = true;
      return;
    }
    connect();
  }, [connect]);

  useEffect(() => {
    const interval = setInterval(drainDueFrames, 100);
    return () => clearInterval(interval);
  }, [drainDueFrames]);

  useEffect(() => {
    if (!ready) return;
    if (startWhenReadyRef.current) {
      startWhenReadyRef.current = false;
      connect();
      return;
    }
    if (!isConnectedRef.current) return;
    if (connectedDelayRef.current === delayMs) return;
    console.log(`[SSE] Broadcast delay changed to ${delayMs / 1000}s`);
    connect();
  }, [ready, delayMs, connect]);

  useEffect(() => {
    if (delayMs === 0) {
      setDelaySyncing(false);
      return;
    }
    const check = () => {
      const applied = lastAppliedTsRef.current;
      if (applied === null) {
        setDelaySyncing(false);
        return;
      }
      setDelaySyncing(serverClockRef.current.now() - applied < delayMs - 3000);
    };
    check();
    const interval = setInterval(check, 1000);
    return () => clearInterval(interval);
  }, [delayMs]);

  useEffect(() => {
    const updateClock = () => {
      const clock = clockRef.current;
      if (!clock) return;

      const remainingParts = clock.remaining.split(":").map(Number);
      let totalSeconds: number;
      if (remainingParts.length === 3) {
        totalSeconds =
          remainingParts[0] * 3600 + remainingParts[1] * 60 + remainingParts[2];
      } else if (remainingParts.length === 2) {
        totalSeconds = remainingParts[0] * 60 + remainingParts[1];
      } else {
        return;
      }

      if (clock.extrapolating !== false) {
        // Against the data's timeline, not Date.now(): with a delay the clock would run ahead of the table.
        const elapsed = Math.floor(
          (serverClockRef.current.now() -
            delayMsRef.current -
            new Date(clock.utc).getTime()) /
            1000,
        );
        totalSeconds = Math.max(0, totalSeconds - elapsed);
      }

      const hours = Math.floor(totalSeconds / 3600);
      const minutes = Math.floor((totalSeconds % 3600) / 60);
      const seconds = totalSeconds % 60;
      const formatted =
        hours > 0
          ? `${hours}:${minutes.toString().padStart(2, "0")}:${seconds.toString().padStart(2, "0")}`
          : `${minutes.toString().padStart(2, "0")}:${seconds.toString().padStart(2, "0")}`;

      setSessionInfo((prev) => ({ ...prev, remainingTime: formatted }));

      // Clock at 0 and stopped = session over, except Q1/Q2 where only the segment ends.
      const qualiPart = qualifyingPartRef.current;
      const isIntermediateQualy = qualiPart !== undefined && qualiPart < 3;
      if (totalSeconds === 0 && clock.extrapolating === false && !isIntermediateQualy) {
        setTrackStatus((prev) =>
          prev.status === 7
            ? prev
            : { status: 7, message: "CHEQUERED" },
        );
      }
    };

    updateClock();
    clockIntervalRef.current = setInterval(updateClock, 1000);

    return () => {
      if (clockIntervalRef.current) clearInterval(clockIntervalRef.current);
    };
  }, []);

  useEffect(() => {
    const tryConnect = () => {
      fetch(`${PROXY_URL}/status`)
        .then((res) => res.json())
        .then((data: ProxyStatus) => {
          console.log(`[SSE] Status: status=${data.status} mode=${data.mode}`);
          if (data.status === "ok") {
            setError(null);
            applyStatus(data);
            if (healthCheckIntervalRef.current) {
              clearInterval(healthCheckIntervalRef.current);
              healthCheckIntervalRef.current = null;
            }
            startStream();
          } else {
            throw new Error("Proxy not ok");
          }
        })
        .catch(() => {
          console.log("[SSE] Proxy offline, retrying every 10s");
          setError("OFFLINE");
          if (!healthCheckIntervalRef.current) {
            healthCheckIntervalRef.current = setInterval(() => {
              if (isConnectedRef.current) return;
              fetch(`${PROXY_URL}/status`)
                .then((res) => res.json())
                .then((data: ProxyStatus) => {
                  if (data.status === "ok" && !isConnectedRef.current) {
                    setError(null);
                    clearInterval(healthCheckIntervalRef.current!);
                    healthCheckIntervalRef.current = null;
                    startStream();
                  }
                })
                .catch(() => {});
            }, 10000);
          }
        });
    };

    tryConnect();

    return () => {
      if (eventSourceRef.current) eventSourceRef.current.close();
      if (reconnectTimeoutRef.current)
        clearTimeout(reconnectTimeoutRef.current);
      if (healthCheckIntervalRef.current)
        clearInterval(healthCheckIntervalRef.current);
      if (staleWatchdogRef.current) clearInterval(staleWatchdogRef.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const pollStatus = () => {
      fetch(`${PROXY_URL}/status`)
        .then((res) => res.json())
        .then((data: ProxyStatus) => {
          if (data.status === "ok") applyStatus(data);
        })
        .catch(() => {});
    };

    statusPollIntervalRef.current = setInterval(pollStatus, STATUS_POLL_MS);

    return () => {
      if (statusPollIntervalRef.current)
        clearInterval(statusPollIntervalRef.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return {
    drivers,
    sessionInfo,
    trackStatus,
    weather,
    teamRadios,
    raceControlMessages,
    carData,
    isConnected,
    error,
    proxyMode,
    signalrDegraded,
    viewers,
    delaySyncing,
    streamEpoch,
  };
}
