export interface Driver {
  position: number;
  driverNumber: string;
  code: string;
  name: string;
  team: string;
  teamColor?: string;
  headshotUrl?: string;
  gap: string;
  interval: string;
  lastLap: string;
  bestLap: string;
  sector1: string;
  sector2: string;
  sector3: string;
  bestSector1?: string;
  bestSector2?: string;
  bestSector3?: string;
  hasSector1Record?: boolean;
  hasSector2Record?: boolean;
  hasSector3Record?: boolean;
  sector1Status: SectorStatus;
  sector2Status: SectorStatus;
  sector3Status: SectorStatus;
  miniSectors?: SectorStatus[];
  sector1SegmentCount?: number;
  sector2SegmentCount?: number;
  sector3SegmentCount?: number;
  tire: TireInfo;
  inPit: boolean;
  isPitOutLap?: boolean;
  pitCount: number;
  pitStop?: PitStop;
  retired: boolean;
  knockedOut: boolean;
  currentLap?: number;
  gridPosition?: number;
  overtakeState?: number;
  lastLapPersonalBest?: boolean;
  lastLapOverallFastest?: boolean;
  bestLapOverallFastest?: boolean;
  trackProgress?: number;
  trackX?: number;
  trackY?: number;
  trackT?: number;
  trackFixes?: { x: number; y: number; t: number }[];
}

export interface TireInfo {
  compound: string;
  age: number;
  isNew: boolean;
}

export type SectorStatus = "purple" | "green" | "yellow" | "blue" | "none";

export interface SessionInfo {
  type: string;
  name: string;
  sessionName: string;
  track: string;
  country: string;
  remainingTime: string;
  currentLap: number;
  totalLaps: number;
  circuitKey?: number;
  isLive: boolean;
  qualifyingPart?: number;
}

export interface TrackStatusInfo {
  status: number;
  message: string;
}

export interface WeatherData {
  airTemp: number;
  humidity: number;
  pressure: number;
  rainfall: boolean;
  trackTemp: number;
  windDirection: number;
  windSpeed: number;
}

export interface RadioSegment {
  speaker: "driver" | "engineer" | "unknown";
  en: string;
  es: string;
}

export interface RadioCapture {
  utc: string;
  racingNumber: string;
  path: string;
  /** Arrives seconds after the clip: absent means "not yet". Read through radioCaption(). */
  transcript?: string;
  transcriptEn?: string;
  transcriptEs?: string;
  transcriptSegments?: RadioSegment[];
}

export interface RaceControlMessage {
  utc: string;
  message: string;
  category?: string;
  flag?: string;
  lap?: number;
  driverNumber?: string;
  sector?: number;
}

export interface OpenF1Session {
  session_key: number;
  session_name: string;
  session_type: string;
  circuit_key: number;
  circuit_short_name: string;
  country_name: string;
  country_code: string;
  date_start: string;
  date_end: string | null;
  location: string;
  meeting_name: string;
  qualifying_part?: number;
}

export interface OpenF1Driver {
  driver_number: number;
  name_acronym: string;
  full_name: string;
  team_name: string;
  team_colour: string;
  headshot_url?: string | null;
}

export interface OpenF1TimingEntry {
  position: number | null;
  gap_to_leader: number | string | null;
  interval: number | string | null;
  last_lap: number | null;
  best_lap: number | null;
  last_lap_is_pb: boolean;
  lap_number: number;
  sector_1: number | null;
  sector_2: number | null;
  sector_3: number | null;
  segments_1: number[];
  segments_2: number[];
  segments_3: number[];
  compound: string;
  tyre_age: number;
  stint_number: number;
  in_pit: boolean;
  pit_count: number;
  retired: boolean;
  knocked_out: boolean;
  is_pit_out_lap: boolean;
  pit_stop?: PitStop | null;
  grid_position?: number | null;
  overtake_state?: number;
  best_sector_1: number | null;
  best_sector_2: number | null;
  best_sector_3: number | null;
}

export interface PitStop {
  duration: number;
  lap: number | null;
  lane: number | null;
}

export interface OpenF1Weather {
  air_temperature: number;
  track_temperature: number;
  humidity: number;
  pressure: number;
  rainfall: boolean;
  wind_speed: number;
  wind_direction: number;
}

export interface OpenF1RaceControlMessage {
  date: string;
  message: string;
  flag: string | null;
  category: string;
  scope: string | null;
  sector: number | null;
  driver_number: number | null;
  lap_number: number | null;
}

export interface OpenF1TeamRadio {
  date: string;
  driver_number: number;
  recording_url: string;
  transcript?: string;
  transcript_en?: string;
  transcript_es?: string;
  transcript_segments?: RadioSegment[];
}

export interface GpsFix {
  x: number;
  y: number;
  t: number;
}

export interface CarData {
  brake: number;
  throttle: number;
  rpm: number;
  speed: number;
  n_gear: number;
  drs: number;
  date?: string;
}

/** `update` frames carry only changed keys (and changed drivers in `timing`): absent means no news, never cleared. */
export interface ProxyState {
  session?: OpenF1Session | null;
  drivers?: Record<string, Partial<OpenF1Driver>>;
  timing?: Record<string, Partial<OpenF1TimingEntry>>;
  location?: Record<string, { x: number; y: number; t?: number }>;
  location_fixes?: Record<string, GpsFix[]>;
  car_data?: Record<string, CarData>;
  lap_count?: { current: number; total: number };
  track_status?: { flag: string };
  weather?: OpenF1Weather | null;
  race_control_messages?: OpenF1RaceControlMessage[];
  team_radio?: OpenF1TeamRadio[];
  clock?: { remaining: string; utc: string; extrapolating?: boolean };
}
