"use client";

import { forwardRef, memo, useRef, useEffect, useState, CSSProperties, type ComponentProps } from "react";
import { sameRowProps } from "@/lib/driverEquality";
import { Driver } from "@/types/f1";
import { Card } from "@/components/ui/card";
import DriverRow from "./DriverRow";
import { useLanguage } from "@/contexts/LanguageContext";
import { useGapPrimary } from "@/hooks/useGapPrimary";
import { AnimatePresence, motion } from "framer-motion";
import { ArrowUpDown } from "lucide-react";
import { cn } from "@/lib/utils";

import {
  DENSITY,
  gridColumns,
  type Density,
} from "@/lib/timingDensity";

interface TimingBoardProps {
  density?: Density;
  showPlaces?: boolean;
  placesShown?: boolean;
  drivers: Driver[];
  sessionName?: string;
  qualifyingPart?: number;
  hoveredDriverNumber?: string | null;
  onDriverHover?: (driverNumber: string | null) => void;
  pinnedDriverNumber?: string | null;
  onDriverPin?: (driverNumber: string | null) => void;
}

type PinnedPos = "visible" | "above" | "below";

const HEADER_HEIGHT = 36;

// Memoized with the row: a `layout` element measures itself on every render, and the board renders 10 times a second.
const AnimatedDriverRow = memo(forwardRef<HTMLDivElement, ComponentProps<typeof DriverRow>>(function AnimatedDriverRow(props, ref) {
  return (
    <motion.div
      ref={ref}
      layout
      initial={{ opacity: 0, y: -20 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, y: 20 }}
      transition={{
        layout: { type: "spring", stiffness: 50, damping: 15 },
        opacity: { duration: 0.3 },
      }}
    >
      <DriverRow {...props} />
    </motion.div>
  );
}), sameRowProps);

export default function TimingBoard({
  drivers,
  sessionName,
  qualifyingPart,
  hoveredDriverNumber,
  onDriverHover,
  pinnedDriverNumber,
  onDriverPin,
  density = 0,
  showPlaces = false,
  placesShown = false,
}: TimingBoardProps) {
  const { t } = useLanguage();

  const firstDriver = drivers[0];
  const s1Count = firstDriver?.sector1SegmentCount || 6;
  const s2Count = firstDriver?.sector2SegmentCount || 6;
  const s3Count = firstDriver?.sector3SegmentCount || 6;

  // 6 cars out per segment: the cutoff comes from the count of drivers still running.
  const eliminationCutoff = (() => {
    if (!qualifyingPart || qualifyingPart === 3) return null;
    const activeDrivers = drivers.filter((d) => !d.knockedOut).length;
    // Q3 always has 10 cars: with <= 10 left there is no red zone, even if qualifyingPart went stale.
    if (activeDrivers <= 10) return null;
    return activeDrivers - 6 + 1;
  })();

  const prevPinnedRef = useRef<string | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  const [pinnedPos, setPinnedPos] = useState<PinnedPos>("visible");

  const { gapPrimary, toggle: toggleGapPrimary } = useGapPrimary(sessionName);
  const [cardBounds, setCardBounds] = useState<{
    top: number;
    bottom: number;
    left: number;
    width: number;
  } | null>(null);

  // Scoped to this card: the mobile board's pinned row is only hidden with CSS and measures zero height.
  const getPinnedEl = () =>
    cardRef.current?.querySelector<HTMLElement>('[data-pinned-row="true"]') ??
    null;

  useEffect(() => {
    if (!pinnedDriverNumber) {
      setPinnedPos("visible");
      return;
    }

    let rafId: number | null = null;

    const update = () => {
      if (cardRef.current) {
        const r = cardRef.current.getBoundingClientRect();
        setCardBounds({
          top: r.top,
          bottom: r.bottom,
          left: r.left,
          width: r.width,
        });
      }
      const el = getPinnedEl();
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const containerRect = cardRef.current?.getBoundingClientRect();
      const containerTop = (containerRect?.top ?? 0) + HEADER_HEIGHT;
      const containerBottom = containerRect?.bottom ?? window.innerHeight;
      if (rect.bottom < containerTop) {
        setPinnedPos("above");
      } else if (rect.top > containerBottom) {
        setPinnedPos("below");
      } else {
        setPinnedPos("visible");
      }
    };

    const scheduleUpdate = () => {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        update();
      });
    };

    const listEl = listRef.current;
    if (listEl) listEl.addEventListener("scroll", scheduleUpdate, { passive: true });
    window.addEventListener("resize", scheduleUpdate, { passive: true });

    let ro: ResizeObserver | null = null;
    if (cardRef.current) {
      ro = new ResizeObserver(scheduleUpdate);
      ro.observe(cardRef.current);
    }

    update();

    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      if (listEl) listEl.removeEventListener("scroll", scheduleUpdate);
      window.removeEventListener("resize", scheduleUpdate);
      ro?.disconnect();
    };
  }, [pinnedDriverNumber]);

  useEffect(() => {
    const newPinned = pinnedDriverNumber ?? null;
    if (newPinned && newPinned !== prevPinnedRef.current) {
      setTimeout(() => {
        getPinnedEl()?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      }, 60);
    }
    prevPinnedRef.current = newPinned;
  }, [pinnedDriverNumber]);

  const pinnedDriver = pinnedDriverNumber
    ? drivers.find((d) => d.driverNumber === pinnedDriverNumber)
    : null;

  const getStickyStyle = (): CSSProperties | null => {
    if (pinnedPos === "visible" || !pinnedDriver || !cardBounds) return null;
    const base: CSSProperties = {
      position: "fixed",
      left: cardBounds.left,
      width: cardBounds.width,
      zIndex: 40,
    };
    if (pinnedPos === "above") {
      return { ...base, top: Math.max(0, cardBounds.top + HEADER_HEIGHT) };
    }
    const cardVisibleBottom = Math.min(window.innerHeight, cardBounds.bottom);
    return {
      ...base,
      bottom: Math.max(0, window.innerHeight - cardVisibleBottom),
    };
  };

  const stickyStyle = getStickyStyle();

  const level = DENSITY[density];
  const gridCols = gridColumns(density, {
    s1: s1Count,
    s2: s2Count,
    s3: s3Count,
    places: showPlaces,
  });

  return (
    <>
      <div ref={cardRef} className="h-full flex flex-col">
        <Card className="overflow-hidden flex-1 flex flex-col">
          {/* overflow-y-hidden makes the header a scroll container, so it reserves the same scrollbar gutter as the list. */}
          <div
            className="grid gap-3 px-3 py-2 bg-muted/30 text-xs text-muted-foreground uppercase tracking-wider font-medium border-b border-border overflow-y-hidden [scrollbar-gutter:stable]"
            style={{
              transition: "grid-template-columns 300ms ease",
              gridTemplateColumns: gridCols,
              borderLeft: "3px solid transparent",
            }}
          >
            <div className="text-right">{t("timing.pos")}</div>
            <div className="relative">
              {t("timing.driver")}
              {showPlaces && (
                <span className={cn("absolute right-0 w-[46px] text-center transition-opacity duration-300", placesShown ? "opacity-100" : "opacity-0")}>+/-</span>
              )}
            </div>
            {level.pit && (
              <div className="text-center">{t("timing.pit")}</div>
            )}
            {level.tire && <div>{t("timing.tire")}</div>}
            <button
              className="text-right flex items-center justify-end gap-1 w-full cursor-pointer hover:text-foreground transition-colors"
              title={t(gapPrimary === "gap" ? "timing.gapToggleTooltip" : "timing.intervalToggleTooltip")}
              onClick={toggleGapPrimary}
            >
              {t(gapPrimary === "gap" ? "timing.gap" : "timing.interval")}
              <ArrowUpDown size={9} className="opacity-50 shrink-0" />
            </button>
            <div className="text-right">{t("timing.last")}</div>
            <div className="text-center">{t("timing.s1")}</div>
            <div className="text-center">{t("timing.s2")}</div>
            <div className="text-center">{t("timing.s3")}</div>
          </div>

          <div
            ref={listRef}
            className="relative flex-1 overflow-y-auto [scrollbar-gutter:stable]"
          >
            {drivers.length > 0 ? (
              <AnimatePresence mode="popLayout">
                {drivers.map((driver) => {
                  const isPinned = pinnedDriverNumber === driver.driverNumber;
                  return (
                    <AnimatedDriverRow
                      key={driver.driverNumber}
                      driver={driver}
                      eliminationCutoff={eliminationCutoff}
                      isHovered={hoveredDriverNumber === driver.driverNumber}
                      onHover={onDriverHover}
                      isPinned={isPinned}
                      onPin={onDriverPin}
                      gapPrimary={gapPrimary}
                      density={density}
                      showPlaces={showPlaces}
                      placesShown={placesShown}
                    />
                  );
                })}
              </AnimatePresence>
            ) : (
              <div className="px-4 py-12 text-center text-muted-foreground text-sm">
                {t("timing.waiting")}
              </div>
            )}
          </div>
        </Card>
      </div>

      {stickyStyle && pinnedDriver && (
        <div
          style={{
            ...stickyStyle,
            borderTop:
              pinnedPos === "below"
                ? `2px solid ${pinnedDriver.teamColor || "#888"}`
                : undefined,
            borderBottom:
              pinnedPos === "above"
                ? `2px solid ${pinnedDriver.teamColor || "#888"}`
                : undefined,
          }}
          className="bg-background shadow-lg"
        >
          <DriverRow
            driver={pinnedDriver}
            eliminationCutoff={eliminationCutoff}
            isPinned
            onPin={onDriverPin}
            isHovered={false}
            onHover={() => {}}
            gapPrimary={gapPrimary}
            density={density}
            showPlaces={showPlaces}
            placesShown={placesShown}
          />
        </div>
      )}
    </>
  );
}
