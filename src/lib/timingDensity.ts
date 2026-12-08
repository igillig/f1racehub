// What the timing table gives up as the divider narrows it. TimingBoard and DriverRow both build their grid here.
export const DENSITY_LEVELS = [0, 1, 2, 3, 4] as const;

export type Density = (typeof DENSITY_LEVELS)[number];

export interface DensityLevel {
  bar: number;
  driver: number;
  pit: boolean;
  tire: boolean;
}

export const DENSITY: Record<Density, DensityLevel> = {
  0: { bar: 16, driver: 92, pit: true, tire: true },
  1: { bar: 9, driver: 92, pit: true, tire: true },
  2: { bar: 9, driver: 88, pit: true, tire: true },
  3: { bar: 9, driver: 88, pit: false, tire: true },
  4: { bar: 9, driver: 88, pit: false, tire: false },
};

const SEGMENT_GAP = 4;
const COLUMN_GAP = 12;
const ROW_PADDING = 24;

const GAP_COLUMN = 72;
const LAST_COLUMN = 90;
const PIT_COLUMN = 47;
const TIRE_COLUMN = 99;
const POSITION_COLUMN = 32;
export const PLACES_COLUMN = 46;

export interface SectorCounts {
  s1: number;
  s2: number;
  s3: number;
  places?: boolean;
}

export function sectorCounts(driver?: {
  sector1SegmentCount?: number;
  sector2SegmentCount?: number;
  sector3SegmentCount?: number;
}): SectorCounts {
  return {
    s1: driver?.sector1SegmentCount || 6,
    s2: driver?.sector2SegmentCount || 6,
    s3: driver?.sector3SegmentCount || 6,
  };
}

export function segmentWidth(level: Density): number {
  return DENSITY[level].bar + SEGMENT_GAP;
}

export function maxBarWidth(level: Density): number {
  return DENSITY[level].bar + 10;
}

function columnWidths(level: Density, counts: SectorCounts): number[] {
  const { driver, pit, tire } = DENSITY[level];
  const segment = segmentWidth(level);

  return [
    POSITION_COLUMN,
    driver + (counts.places ? PLACES_COLUMN : 0),
    ...(pit ? [PIT_COLUMN] : []),
    ...(tire ? [TIRE_COLUMN] : []),
    GAP_COLUMN,
    LAST_COLUMN,
    counts.s1 * segment,
    counts.s2 * segment,
    counts.s3 * segment,
  ];
}

export function gridColumns(level: Density, counts: SectorCounts): string {
  const { driver, pit, tire } = DENSITY[level];
  const segment = segmentWidth(level);

  return [
    `${POSITION_COLUMN}px`,
    `${driver + (counts.places ? PLACES_COLUMN : 0)}px`,
    ...(pit ? [`${PIT_COLUMN}px`] : []),
    ...(tire ? [`${TIRE_COLUMN}px`] : []),
    `${GAP_COLUMN}px`,
    `${LAST_COLUMN}px`,
    `minmax(${counts.s1 * segment}px, 1fr)`,
    `minmax(${counts.s2 * segment}px, 1fr)`,
    `minmax(${counts.s3 * segment}px, 1fr)`,
  ].join(" ");
}

export function placesExtraWidth(counts: SectorCounts): number {
  return counts.places ? PLACES_COLUMN : 0;
}

export function tableWidth(level: Density, counts: SectorCounts): number {
  const widths = columnWidths(level, counts);
  const total = widths.reduce((sum, w) => sum + w, 0);
  return total + COLUMN_GAP * (widths.length - 1) + ROW_PADDING;
}

export function densityForWidth(width: number, counts: SectorCounts): Density {
  for (const level of DENSITY_LEVELS) {
    if (tableWidth(level, counts) <= width) return level;
  }
  return 4;
}

export function minTableWidth(counts: SectorCounts): number {
  return tableWidth(4, counts);
}

export function fullTableWidth(counts: SectorCounts): number {
  return tableWidth(0, counts);
}
