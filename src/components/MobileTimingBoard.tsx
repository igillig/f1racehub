"use client";

import { memo, useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { sameRowProps } from "@/lib/driverEquality";
import { motion, AnimatePresence } from "framer-motion";
import { CarData, Driver, SectorStatus } from "@/types/f1";
import CarTelemetry from "@/components/CarTelemetry";
import { TEAM_COLORS } from "@/lib/constants";
import { cn } from "@/lib/utils";
import { useLanguage } from "@/contexts/LanguageContext";
import { useGapPrimary, type GapPrimary } from "@/hooks/useGapPrimary";
import { usePitStopFlash } from "@/hooks/usePitStopFlash";
import { Pin, ArrowUpDown } from "lucide-react";
import { PlacesBadge, hasPlaces } from "@/components/DriverRow";

interface Props {
  drivers: Driver[];
  sessionName?: string;
  qualifyingPart?: number;
  hoveredDriverNumber?: string | null;
  onDriverHover?: (n: string | null) => void;
  carData?: Record<string, CarData>;
  pinnedDriverNumber?: string | null;
  onDriverPin?: (n: string | null) => void;
  placesShown?: boolean;
}

const SECTOR_COLORS: Record<SectorStatus, string> = {
  purple: "bg-[oklch(.541_.281_293.009)]",
  green:  "bg-[oklch(.696_.17_162.48)]",
  yellow: "bg-[oklch(.795_.184_86.047)]",
  blue:   "bg-[#2b7fff]",
  none:   "bg-zinc-700",
};

const SECTOR_TEXT: Record<SectorStatus, string> = {
  purple: "text-[#c084fc]",
  green:  "text-[#4ade80]",
  yellow: "text-white",
  blue:   "text-[#2b7fff]",
  none:   "text-zinc-400",
};

const HEADER_BLOCK_H = 26;

const BEST_LAP_COL = "hidden min-[390px]:block w-[66px] flex-shrink-0 text-right pr-2";

const TIRE_IMAGES: Record<string, string> = {
  soft:         "/images/tires/soft.svg",
  medium:       "/images/tires/medium.svg",
  hard:         "/images/tires/hard.svg",
  intermediate: "/images/tires/intermediate.svg",
  wet:          "/images/tires/wet.svg",
};

function SectorGroup({
  label,
  segments,
  time,
  status,
}: {
  label: string;
  segments: SectorStatus[];
  time?: string;
  status: SectorStatus;
}) {
  const labelClass = status !== "none" ? SECTOR_TEXT[status] : "text-zinc-600";
  return (
    <div className="flex-1 flex flex-col gap-1 min-w-0">
      <span className={cn("text-[9px] font-bold uppercase", labelClass)}>{label}</span>
      <div className="flex gap-[2px]">
        {(segments.length ? segments : (Array(6).fill("none") as SectorStatus[])).map((s, i) => (
          <div key={i} className={cn("flex-1 min-w-0 h-[5px] rounded-[2px]", SECTOR_COLORS[s])} />
        ))}
      </div>
      <span className={cn("font-data text-[11px] tabular-nums", SECTOR_TEXT[status])}>
        {time || "--.---"}
      </span>
    </div>
  );
}

function DriverRowMobile({
  driver,
  eliminationCutoff,
  isExpanded,
  isPinned,
  hasFastestLap,
  gapPrimary,
  docked = false,
  placesShown = false,
  onToggle,
  onPin,
  telemetry,
}: {
  driver: Driver;
  eliminationCutoff: number | null;
  isExpanded: boolean;
  isPinned: boolean;
  hasFastestLap: boolean;
  gapPrimary: GapPrimary;
  docked?: boolean;
  placesShown?: boolean;
  onToggle: (driverNumber: string) => void;
  onPin: (driverNumber: string) => void;
  telemetry?: CarData;
}) {
  const { t } = useLanguage();
  const teamColor = driver.teamColor || TEAM_COLORS[driver.team] || "#888";
  const eliminated = driver.knockedOut;
  const inElimZone = eliminationCutoff != null && !eliminated && driver.position >= eliminationCutoff;
  const tireKey = (driver.tire.compound || "medium").toLowerCase();
  const tireSrc = TIRE_IMAGES[tireKey] || TIRE_IMAGES.medium;

  const lastLapColor =
    driver.lastLapOverallFastest ? SECTOR_TEXT.purple
    : driver.lastLapPersonalBest ? SECTOR_TEXT.green
    : "text-zinc-300";

  const bestLapColor = hasFastestLap ? SECTOR_TEXT.purple : "text-zinc-400";

  const gapText =
    gapPrimary === "interval"
      ? driver.interval || "–"
      : driver.position === 1
        ? "–"
        : driver.gap || "–";
  const inPit = driver.inPit;
  const pitOut = !inPit && driver.isPitOutLap;
  const stopTime = usePitStopFlash(driver.pitStop);

  const s1c = driver.sector1SegmentCount || 6;
  const s2c = driver.sector2SegmentCount || 6;
  const allSegs = driver.miniSectors || [];
  const seg1 = allSegs.slice(0, s1c);
  const seg2 = allSegs.slice(s1c, s1c + s2c);
  const seg3 = allSegs.slice(s1c + s2c);

  return (
    <div
      className={cn(
        "relative border-b border-zinc-800/60 last:border-0 transition-colors",
        inElimZone && "bg-red-950/20",
        eliminated && "opacity-40",
      )}
      data-pinned-row={isPinned && !docked ? "true" : undefined}
    >
      {/* Inset from the edge: flush against it, iPhone bezels and cases swallow it. */}
      {(isPinned || isExpanded) && (
        <span
          aria-hidden="true"
          className="absolute left-0.5 top-1 bottom-1 z-10 w-[3px] rounded-full pointer-events-none"
          style={{ backgroundColor: teamColor }}
        />
      )}
      <button
        className="w-full flex items-center gap-0 px-2 py-2.5 text-left active:bg-zinc-800/30 transition-colors"
        onClick={() => onToggle(driver.driverNumber)}
      >
        <span className="w-5 text-center text-[13px] font-data font-semibold text-zinc-300 tabular-nums flex-shrink-0">
          {driver.position}
        </span>

        <div className="w-12 flex-shrink-0 mx-1">
          <div
            className="rounded py-0.5 text-center text-sm font-bold leading-tight tracking-wide text-white"
            style={{ backgroundColor: eliminated ? "#3f3f46" : teamColor, textShadow: "0 1px 2px rgba(0,0,0,.45)" }}
          >
            {driver.code}
          </div>
        </div>

        <div className="relative w-11 flex-shrink-0 mx-1">
          <div
            className={cn(
              "flex items-center gap-1 transition-opacity duration-300",
              placesShown && hasPlaces(driver) ? "opacity-0" : "opacity-100",
            )}
          >
            <img src={tireSrc} alt={tireKey} className="w-5 h-5 flex-shrink-0" />
            <span className="text-xs text-zinc-300 font-data tabular-nums">{driver.tire.age}</span>
          </div>
          {hasPlaces(driver) && (
            <div
              className={cn(
                "absolute inset-0 flex items-center justify-center transition-opacity duration-300",
                placesShown ? "opacity-100" : "opacity-0",
              )}
            >
              <PlacesBadge driver={driver} />
            </div>
          )}
        </div>

        <span className="w-8 flex-shrink-0 flex justify-center">
          <span
            className={cn(
              "text-[9px] font-bold leading-none px-1 py-0.5 rounded border",
              stopTime
                ? "text-red-400 border-red-500 bg-red-500/15 tracking-tighter"
                : inPit
                  ? "text-cyan-400 border-cyan-500"
                  : pitOut
                    ? "text-yellow-400 border-yellow-400"
                    : "text-zinc-600 border-zinc-700",
            )}
            title={
              stopTime
                ? t("driver.pitStopTime", { time: stopTime })
                : inPit
                  ? t("driver.inPit")
                  : pitOut
                    ? t("driver.pitOut")
                    : undefined
            }
          >
            {stopTime ?? (pitOut ? "OUT" : "PIT")}
          </span>
        </span>

        <span className="flex-1 text-[13px] text-zinc-100 font-data tabular-nums text-right pr-2 truncate">
          {gapText}
        </span>

        <span className={cn(BEST_LAP_COL, "text-[13px] font-data tabular-nums", bestLapColor)}>
          {driver.bestLap || "–:–-.–––"}
        </span>

        <span className={cn("w-[68px] flex-shrink-0 text-right text-[13px] font-data tabular-nums", lastLapColor)}>
          {driver.lastLap || "–:–-.–––"}
        </span>

        <span className={cn("w-4 flex-shrink-0 text-center text-zinc-600 text-[10px] transition-transform duration-200", isExpanded && "rotate-180")}>
          ▾
        </span>
      </button>

      <AnimatePresence initial={false}>
        {isExpanded && (
          <motion.div
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.18, ease: "easeOut" }}
            className="overflow-hidden"
          >
            <div className="bg-zinc-900/50 border-t border-zinc-800/60">
              <div className="px-3 pt-2 pb-2 flex items-start gap-2">
                <SectorGroup label="S1" segments={seg1} time={driver.sector1} status={driver.sector1Status} />
                <div className="w-px self-stretch bg-zinc-800 flex-shrink-0" />
                <SectorGroup label="S2" segments={seg2} time={driver.sector2} status={driver.sector2Status} />
                <div className="w-px self-stretch bg-zinc-800 flex-shrink-0" />
                <SectorGroup label="S3" segments={seg3} time={driver.sector3} status={driver.sector3Status} />

                <div className="flex flex-col items-end gap-1 shrink-0 pl-1">
                  <div className="flex flex-col items-end min-[390px]:hidden">
                    <span className="text-[9px] text-zinc-400 uppercase">{t("timing.bestLap")}</span>
                    <span className={cn("font-data text-xs tabular-nums", bestLapColor)}>
                      {driver.bestLap || "–:–-.–––"}
                    </span>
                  </div>
                  <span className="text-[10px] text-zinc-400 font-data">PIT×{driver.pitCount}</span>
                  <button
                    onClick={(e) => { e.stopPropagation(); onPin(driver.driverNumber); }}
                    className={cn(
                      "-mr-2 w-10 h-10 flex items-center justify-center rounded-md transition-colors active:bg-zinc-800",
                      isPinned ? "text-white" : "text-zinc-400",
                    )}
                    style={isPinned ? { color: teamColor } : undefined}
                    title={isPinned ? t("map.unpin") : t("map.pin")}
                    aria-label={isPinned ? t("map.unpin") : t("map.pin")}
                  >
                    <Pin size={18} className={isPinned ? "fill-current" : ""} />
                  </button>
                </div>
              </div>
              {telemetry && <CarTelemetry driver={driver} data={telemetry} compact />}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

const MemoDriverRowMobile = memo(DriverRowMobile, sameRowProps);

export default function MobileTimingBoard({
  drivers,
  sessionName,
  qualifyingPart,
  pinnedDriverNumber,
  onDriverPin,
  onDriverHover,
  carData,
  placesShown = false,
}: Props) {
  const { t } = useLanguage();
  const { gapPrimary, toggle: toggleGapPrimary } = useGapPrimary(sessionName);
  const [expandedDriver, setExpandedDriver] = useState<string | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const [pinnedPos, setPinnedPos] = useState<"visible" | "above" | "below">("visible");
  const [cardBounds, setCardBounds] = useState<{
    top: number;
    bottom: number;
    left: number;
    width: number;
  } | null>(null);

  const eliminationCutoff = (() => {
    if (!qualifyingPart || qualifyingPart === 3) return null;
    const active = drivers.filter((d) => !d.knockedOut).length;
    // Q3 always has 10 cars: with <= 10 left there is no red zone, even if qualifyingPart went stale.
    if (active <= 10) return null;
    return active - 6 + 1;
  })();

  const hasFastestLap = (d: Driver) => d.bestLapOverallFastest === true;

  // The expanded row is the one highlighted on the map.
  useEffect(() => {
    onDriverHover?.(expandedDriver);
  }, [expandedDriver, onDriverHover]);
  useEffect(() => () => onDriverHover?.(null), [onDriverHover]);

  const toggleExpand = useCallback((num: string) => {
    setExpandedDriver((prev) => (prev === num ? null : num));
  }, []);

  const togglePin = useCallback(
    (num: string) => onDriverPin?.(pinnedDriverNumber === num ? null : num),
    [onDriverPin, pinnedDriverNumber],
  );

  // The pinned driver keeps its real position; a copy docks to the edge it scrolled past.
  const sortedDrivers = drivers;

  const pinnedDriver = pinnedDriverNumber
    ? drivers.find((d) => d.driverNumber === pinnedDriverNumber)
    : undefined;

  useEffect(() => {
    if (!pinnedDriverNumber) {
      setPinnedPos("visible");
      return;
    }

    let frame: number | null = null;

    const update = () => {
      const card = cardRef.current;
      if (!card) return;
      const r = card.getBoundingClientRect();
      setCardBounds({ top: r.top, bottom: r.bottom, left: r.left, width: r.width });

      const row = card.querySelector<HTMLElement>('[data-pinned-row="true"]');
      if (!row) return;
      const rect = row.getBoundingClientRect();
      const top = Math.max(r.top + HEADER_BLOCK_H, 0);
      const bottom = Math.min(r.bottom, window.innerHeight);
      if (rect.bottom < top) setPinnedPos("above");
      else if (rect.top > bottom) setPinnedPos("below");
      else setPinnedPos("visible");
    };

    const schedule = () => {
      if (frame !== null) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        update();
      });
    };

    // Capture: scroll doesn't bubble.
    window.addEventListener("scroll", schedule, true);
    window.addEventListener("resize", schedule, { passive: true });
    const observer = cardRef.current ? new ResizeObserver(schedule) : null;
    if (cardRef.current && observer) observer.observe(cardRef.current);
    update();

    return () => {
      if (frame !== null) cancelAnimationFrame(frame);
      window.removeEventListener("scroll", schedule, true);
      window.removeEventListener("resize", schedule);
      observer?.disconnect();
    };
  }, [pinnedDriverNumber]);

  const dockedStyle = (): CSSProperties | null => {
    if (pinnedPos === "visible" || !pinnedDriver || !cardBounds) return null;
    const base: CSSProperties = {
      position: "fixed",
      left: cardBounds.left,
      width: cardBounds.width,
      zIndex: 30,
    };
    if (pinnedPos === "above") {
      return { ...base, top: Math.max(0, cardBounds.top + HEADER_BLOCK_H) };
    }
    return {
      ...base,
      bottom: Math.max(0, window.innerHeight - Math.min(cardBounds.bottom, window.innerHeight)),
    };
  };

  return (
    <div
      ref={cardRef}
      className="h-full flex flex-col bg-zinc-950 overflow-hidden"
    >
      <div className="flex items-center gap-0 px-2 py-1 border-b border-zinc-800/80 bg-zinc-950/60 shrink-0">
        <span className="w-5 flex-shrink-0 text-center text-[11px] font-semibold tracking-wider text-zinc-400 uppercase">#</span>
        <span className="w-12 flex-shrink-0 text-center text-[11px] font-semibold tracking-wider text-zinc-400 uppercase mx-1">
          {t("timing.driver") || "PILOTO"}
        </span>
        <span className="relative w-11 flex-shrink-0 text-center text-[11px] font-semibold tracking-wider text-zinc-400 uppercase mx-1 truncate">
          <span className={cn("transition-opacity duration-300", placesShown ? "opacity-0" : "opacity-100")}>
            {t("timing.tireShort")}
          </span>
          <span className={cn("absolute inset-0 transition-opacity duration-300", placesShown ? "opacity-100" : "opacity-0")}>
            +/-
          </span>
        </span>
        <span className="w-8 flex-shrink-0 text-center text-[11px] font-semibold tracking-wider text-zinc-400 uppercase">
          {t("timing.pit")}
        </span>
        <button
          type="button"
          onClick={toggleGapPrimary}
          title={t(
            gapPrimary === "gap"
              ? "timing.gapToggleTooltip"
              : "timing.intervalToggleTooltip",
          )}
          className="flex-1 min-w-0 flex items-center justify-end gap-1 pr-2 text-[11px] font-semibold tracking-wider text-zinc-400 uppercase active:text-zinc-300 transition-colors"
        >
          <span className="truncate">
            {t(gapPrimary === "gap" ? "timing.gapShort" : "timing.intervalShort")}
          </span>
          <ArrowUpDown size={8} className="opacity-60 shrink-0" />
        </button>
        <span className={cn(BEST_LAP_COL, "text-[11px] font-semibold tracking-wider text-zinc-400 uppercase whitespace-nowrap overflow-hidden")}>
          {t("timing.bestLap")}
        </span>
        <span className="w-[68px] flex-shrink-0 text-right text-[11px] font-semibold tracking-wider text-zinc-400 uppercase whitespace-nowrap overflow-hidden">
          {t("timing.lastLapShort")}
        </span>
        <span className="w-4 flex-shrink-0" />
      </div>

      <div className="flex-1 overflow-y-auto">
        {sortedDrivers.length === 0 ? (
          <div className="flex items-center justify-center h-full text-zinc-600 text-xs">
            {t("timing.waitingData")}
          </div>
        ) : (
          sortedDrivers.map((d) => (
            <MemoDriverRowMobile
              key={d.driverNumber}
              driver={d}
              eliminationCutoff={eliminationCutoff}
              isExpanded={expandedDriver === d.driverNumber}
              isPinned={pinnedDriverNumber === d.driverNumber}
              hasFastestLap={hasFastestLap(d)}
              gapPrimary={gapPrimary}
              placesShown={placesShown}
              onToggle={toggleExpand}
              onPin={togglePin}
              telemetry={expandedDriver === d.driverNumber ? carData?.[d.driverNumber] : undefined}
            />
          ))
        )}
      </div>

      {pinnedDriver && dockedStyle() && (
        <div
          style={dockedStyle() as CSSProperties}
          className="bg-zinc-900 border-y border-zinc-700 shadow-lg shadow-black/50"
        >
          <DriverRowMobile
            driver={pinnedDriver}
            eliminationCutoff={eliminationCutoff}
            isExpanded={false}
            isPinned
            hasFastestLap={hasFastestLap(pinnedDriver)}
            gapPrimary={gapPrimary}
            placesShown={placesShown}
            docked
            onToggle={() => {
              const row = cardRef.current?.querySelector<HTMLElement>(
                '[data-pinned-row="true"]',
              );
              row?.scrollIntoView({ behavior: "smooth", block: "center" });
            }}
            onPin={togglePin}
          />
        </div>
      )}
    </div>
  );
}
