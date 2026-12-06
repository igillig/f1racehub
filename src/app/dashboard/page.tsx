"use client";

import { useRef, useEffect, useState, useCallback } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { Map, Flag, AlertTriangle, Radio } from "lucide-react";
import AlertStrip from "@/components/AlertStrip";
import Image from "next/image";
import TopBar from "@/components/TopBar";
import TimingBoard from "@/components/TimingBoard";
import MobileTimingBoard from "@/components/MobileTimingBoard";
import TrackMap from "@/components/TrackMap";
import TeamRadios from "@/components/TeamRadios";
import RaceControl from "@/components/RaceControl";
import TrackViolations from "@/components/TrackViolations";
import CarTelemetry from "@/components/CarTelemetry";
import Footer from "@/components/Footer";
import StatusBanner, { BannerConfig } from "@/components/StatusBanner";
import ReplayBar from "@/components/ReplayBar";
import AppDrawer from "@/components/AppDrawer";
import FeatureTour from "@/components/FeatureTour";
import { useF1DataSSE } from "@/hooks/useF1DataSSE";
import { useBroadcastDelay } from "@/hooks/useBroadcastDelay";
import { usePeriodicReveal } from "@/hooks/usePeriodicReveal";
import { useLanguage } from "@/contexts/LanguageContext";
import { radioTurns } from "@/lib/radioText";
import { useTimingSplit } from "@/hooks/useTimingSplit";
import { sectorCounts } from "@/lib/timingDensity";

const PLACES_EVERY_MS = (Number(process.env.NEXT_PUBLIC_PLACES_EVERY_MIN) || 5) * 60_000;
const PLACES_FOR_MS = 8_000;

export default function DashboardPage() {
  const { t, language } = useLanguage();
  // How far behind live this viewer wants to be. It belongs to the browser, so
  // it is read here and handed to the stream rather than decided inside it.
  const delay = useBroadcastDelay();
  const {
    drivers,
    sessionInfo,
    trackStatus,
    weather,
    teamRadios,
    raceControlMessages,
    carData,
    error,
    proxyMode,
    signalrDegraded,
    viewers,
    delaySyncing,
    streamEpoch,
  } = useF1DataSSE({ delayMs: delay.delayMs, ready: delay.ready });

  const [drawerOpen, setDrawerOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<
    "map" | "control" | "violations" | "radio"
  >("map");
  const [tableExpanded, setTableExpanded] = useState(false);

  // Desktop split between the timing table and the map. The circuit's
  // minisector count sets the table's floor, so the counts come from the data.
  const places = usePeriodicReveal(
    drivers.some((d) => d.gridPosition),
    PLACES_EVERY_MS,
    PLACES_FOR_MS,
  );
  const split = useTimingSplit({ ...sectorCounts(drivers[0]), places: places.open });
  const [hoveredDriverNumber, setHoveredDriverNumber] = useState<string | null>(
    null,
  );
  const [pinnedDriverNumber, setPinnedDriverNumber] = useState<string | null>(
    null,
  );
  const [latestRaceControlMessage, setLatestRaceControlMessage] = useState<
    { category?: string; message: string } | undefined
  >();
  const lastShownMessageRef = useRef<string | null>(null);

  useEffect(() => {
    if (raceControlMessages.length > 0) {
      const newestMessage = raceControlMessages[0];
      if (
        newestMessage &&
        newestMessage.message !== lastShownMessageRef.current
      ) {
        const isRace = /^(Race|Sprint)$/i.test(sessionInfo.sessionName);
        const isInterestingMessage =
          !newestMessage.message.includes("CLEAR IN TRACK SECTOR") &&
          !newestMessage.message.includes("TRACK SURFACE SLIPPERY") &&
          !newestMessage.message.includes("WAVED BLUE FLAG") &&
          !newestMessage.message.includes("BLUE FLAG") &&
          // In race/sprint, "time deleted" notices are not actionable for viewers
          !(isRace && newestMessage.message.includes("DELETED")) &&
          !(isRace && newestMessage.message.includes("WILL BE REINSTATED"));
        if (isInterestingMessage) {
          lastShownMessageRef.current = newestMessage.message;
          setLatestRaceControlMessage({
            category: newestMessage.category,
            message: newestMessage.message,
          });
        }
      }
    }
  }, [raceControlMessages, sessionInfo.sessionName]);

  const hideBanner = useCallback(
    () => setLatestRaceControlMessage(undefined),
    [],
  );

  // Colour the alert strip flashes in. Mirrors the icon chain below: a red
  // flag should not announce itself in the same colour as a track limits note.
  const alertAccent = (m: string): string => {
    if (m.includes("RED FLAG")) return "#ef4444";
    if (m.includes("CHEQUERED")) return "#e4e4e7";
    if (m.includes("SAFETY CAR") || m.includes("VSC") || m.includes("YELLOW"))
      return "#facc15";
    if (m.includes("GREEN")) return "#22c55e";
    return "#a1a1aa";
  };

  const latestAlert = (() => {
    const isRace = /^(Race|Sprint)$/i.test(sessionInfo.sessionName);
    const allMsgs = raceControlMessages.filter(
      (m) =>
        !m.message.includes("CLEAR IN TRACK SECTOR") &&
        !m.message.includes("WAVED BLUE FLAG") &&
        !m.message.includes("BLUE FLAG") &&
        !(isRace && m.message.includes("DELETED")) &&
        !(isRace && m.message.includes("WILL BE REINSTATED")),
    );
    const msg = allMsgs[0];
    const radio = teamRadios[0];
    const msgTime = msg ? new Date(msg.utc).getTime() : 0;
    const radioTime = radio ? new Date(radio.utc).getTime() : 0;

    if (!msg && !radio) return null;

    // Strict recency alone buries every radio: race control talks constantly
    // (pit lane clear, track limits, notes), so a clip that lands between two
    // of those messages was on screen for a second or not at all. A fresh
    // radio holds the strip for a few seconds unless something that actually
    // changes the race arrives on top of it.
    const RADIO_DWELL_MS = 20_000;
    const majorMessage = (m: string) =>
      /RED FLAG|SAFETY CAR|CHEQUERED|SUSPENDED|SESSION WILL|RESTART|GREEN LIGHT|ABORT/i.test(
        m,
      );
    const radioIsFresh =
      !!radio &&
      Date.now() - radioTime < RADIO_DWELL_MS &&
      !(msg && majorMessage(msg.message));

    if (radio && (radioTime > msgTime || radioIsFresh)) {
      const driver = drivers.find((d) => d.driverNumber === radio.racingNumber);
      const who = driver ? driver.code : `#${radio.racingNumber}`;
      const turns = radioTurns(radio, language);
      // One voice: `HAM: "…"`. Two: each turn gets its own tag, so the strip
      // reads like the exchange it is.
      const spoken =
        turns.length > 1
          ? turns
              .map((turn) => {
                const tag =
                  turn.speaker === "driver"
                    ? `${who}:`
                    : turn.speaker === "engineer"
                      ? t("teamRadios.engineer")
                      : "";
                return `${tag} “${turn.text}”`.trim();
              })
              .join(" · ")
          : turns[0]
            ? `${who}: “${turns[0].text}”`
            : "";
      return {
        label: t("alert.radio"),
        // The caption lands a few seconds after the clip, so the strip shows
        // the driver first and the words as soon as they exist.
        text: spoken || who,
        time: radio.utc,
        icon: "📻" as string | null,
        color: "text-purple-400",
        audio: radio.path,
        accent: driver?.teamColor || "#a78bfa",
      };
    }

    if (!msg) return null;
    const m = msg.message;
    const isViolation = m.toUpperCase().includes("TRACK LIMITS");
    return {
      label: isViolation ? t("alert.violations") : t("alert.raceControl"),
      color: isViolation ? "text-orange-400" : "text-zinc-400",
      accent: isViolation ? "#f97316" : alertAccent(m),
      text: msg.message,
      time: msg.utc,
      icon: m.includes("CHEQUERED")
        ? "🏁"
        : m.includes("BLACK AND WHITE")
          ? "⚑"
          : m.includes("DOUBLE YELLOW")
            ? "🟡"
            : m.includes("YELLOW")
              ? "🟡"
              : m.includes("RED FLAG")
                ? "🔴"
                : m.includes("GREEN")
                  ? "🟢"
                  : m.includes("BLUE FLAG")
                    ? "🔵"
                    : m.includes("SAFETY CAR")
                      ? "🚗"
                      : m.includes("VSC")
                        ? "🟡"
                        : null,
    };
  })();

  // Priority order: signalrDegraded > replay > standby > reconnecting
  // Only one banner is shown at a time; standby/replay suppress the generic reconnecting message.
  const activeBanner: BannerConfig | null = (() => {
    if (signalrDegraded)
      return {
        id: "signalr",
        bg: "bg-yellow-500/10",
        border: "border-yellow-500/30",
        text: "text-yellow-200",
        dot: "bg-yellow-400",
        label: t("mode.signalrDegradedLabel"),
        desc: t("mode.signalrDegradedDesc"),
      };
    if (proxyMode === "replay")
      return {
        id: "replay",
        bg: "bg-yellow-500/10",
        border: "border-yellow-500/30",
        text: "text-yellow-200",
        dot: "bg-yellow-400",
        label: t("mode.replayLabel"),
        desc: t("mode.replayDesc"),
      };
    if (proxyMode === "standby")
      return {
        id: "standby",
        bg: "bg-blue-500/10",
        border: "border-blue-500/30",
        text: "text-blue-200",
        dot: "bg-blue-400",
        label: t("mode.standbyLabel"),
        desc: t("mode.standbyDesc"),
      };
    if (error === "RECONNECTING")
      return {
        id: "reconnecting",
        bg: "bg-yellow-500/10",
        border: "border-yellow-500/30",
        text: "text-yellow-200",
        dot: "bg-yellow-400",
        label: t("error.reconnecting"),
      };
    return null;
  })();

  if (error === "OFFLINE") {
    return (
      <div className="min-h-screen bg-black flex flex-col items-center justify-center gap-10">
        <Image
          src="/images/logo.png"
          alt="F1 Dashboard"
          width={180}
          height={60}
          className="opacity-90"
          priority
        />
        <div className="w-20 h-0.5 bg-primary" />
        <div className="text-center space-y-3">
          <p
            className="text-foreground text-2xl tracking-widest uppercase"
            style={{
              fontFamily: "'Formula1 Display', sans-serif",
              fontWeight: 700,
            }}
          >
            {t("error.offline")}
          </p>
          <p className="text-muted-foreground text-sm tracking-wide">
            {t("error.retrying")}
          </p>
        </div>
        <div className="flex items-center gap-2 text-muted-foreground/50 text-xs tracking-widest uppercase">
          <span className="w-1.5 h-1.5 rounded-full bg-primary animate-pulse" />
          {t("error.offlineBadge")}
        </div>
      </div>
    );
  }

  return (
    <div
      translate="no"
      className="h-dvh overflow-hidden bg-background flex flex-col"
    >
      <TopBar
        session={sessionInfo}
        trackStatus={trackStatus}
        latestRaceControlMessage={latestRaceControlMessage}
        onBannerComplete={hideBanner}
        onMenuOpen={() => setDrawerOpen((v) => !v)}
        delaySeconds={delay.seconds}
        onDelayChange={delay.setSeconds}
        delaySyncing={delaySyncing}
        viewers={viewers}
      />

      <div className="flex-1 min-h-0 flex overflow-hidden">
        <AppDrawer open={drawerOpen} onClose={() => setDrawerOpen(false)} />

        <main
          className="flex-1 min-w-0 min-h-0 flex flex-col overflow-hidden"
          onClick={drawerOpen ? () => setDrawerOpen(false) : undefined}
        >
          <StatusBanner banner={activeBanner} />

          <div
            ref={split.containerRef}
            className={`flex-1 min-h-0 flex flex-col lg:flex-row gap-2 p-2 ${
              tableExpanded ? "overflow-y-auto lg:overflow-visible" : ""
            } ${split.dragging ? "select-none" : ""}`}
          >
          {/* Mobile timing board */}
          <div
            className={`lg:hidden ${
              tableExpanded ? "shrink-0" : "flex-[60] min-h-0"
            }`}
          >
            <MobileTimingBoard
              drivers={drivers}
              sessionName={sessionInfo.sessionName}
              qualifyingPart={sessionInfo.qualifyingPart}
              hoveredDriverNumber={hoveredDriverNumber}
              onDriverHover={setHoveredDriverNumber}
              pinnedDriverNumber={pinnedDriverNumber}
              onDriverPin={setPinnedDriverNumber}
              expanded={tableExpanded}
              onToggleExpand={() => setTableExpanded((v) => !v)}
              placesShown={places.shown}
            />
          </div>

          {/* Desktop timing board — explicit width so the divider can trade it
              against the map. Until the container is measured there is no width
              and the table falls back to its intrinsic size. */}
          <div
            className="hidden lg:block lg:flex-none min-h-0 overflow-x-auto"
            style={{
              width: split.width ?? undefined,
              transition: split.dragging ? undefined : "width 300ms ease",
            }}
          >
            <TimingBoard
              drivers={drivers}
              sessionName={sessionInfo.sessionName}
              qualifyingPart={sessionInfo.qualifyingPart}
              hoveredDriverNumber={hoveredDriverNumber}
              onDriverHover={setHoveredDriverNumber}
              pinnedDriverNumber={pinnedDriverNumber}
              onDriverPin={setPinnedDriverNumber}
              density={split.density}
              showPlaces={places.open}
              placesShown={places.shown}
            />
          </div>

          {/* Divider. Double-click restores the full table. */}
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label={t("split.resize")}
            title={t("split.resize")}
            onPointerDown={split.onPointerDown}
            onDoubleClick={split.reset}
            className={`hidden lg:flex w-2 shrink-0 cursor-col-resize items-center justify-center rounded-full transition-colors ${
              split.dragging ? "bg-primary/40" : "hover:bg-zinc-700/60"
            }`}
          >
            <div
              className={`h-10 w-[3px] rounded-full transition-colors ${
                split.dragging ? "bg-primary" : "bg-zinc-700"
              }`}
            />
          </div>

          {/* Tab panel — full when split, icon-only strip when tableExpanded */}
          {(() => {
            const tabs = [
              { id: "map"        as const, label: t("tab.map"),     icon: Map,           color: "#38bdf8" },
              { id: "control"    as const, label: t("tab.control"), icon: Flag,          color: "#facc15" },
              { id: "violations" as const, label: t("tab.limits"),  icon: AlertTriangle, color: "#f97316" },
              { id: "radio"      as const, label: t("tab.radio"),   icon: Radio,         color: "#a78bfa" },
            ];

            return (
              <div
                // Expanded, the column scrolls and this gets pushed below
                // the fold instead of squashed to a bar of headers.
                className={`${
                  tableExpanded
                    ? "min-h-[320px] shrink-0 lg:min-h-0 lg:flex-1"
                    : "flex-[40] min-h-0 lg:flex-1"
                } flex flex-col gap-1`}
                style={{ minWidth: tableExpanded ? undefined : 220 }}
              >
                <div className="border border-zinc-800 rounded-lg bg-zinc-900/50 overflow-hidden flex flex-col flex-1 min-h-0">
                  {/* Tab bar */}
                  <div className="flex shrink-0 border-b border-zinc-800 bg-zinc-950/40">
                    {tabs.map((tab) => (
                      <button
                        key={tab.id}
                        onClick={() => {
                          setActiveTab(tab.id);
                          if (tableExpanded) setTableExpanded(false);
                        }}
                        className={`relative flex items-center gap-1.5 px-3 py-2 text-xs font-semibold uppercase tracking-wider transition-colors flex-1 justify-center lg:flex-none lg:justify-start ${
                          activeTab === tab.id ? "text-zinc-100" : "text-zinc-500 hover:text-zinc-300"
                        }`}
                      >
                        <tab.icon size={13} style={{ color: tab.color }} />
                        <span
                          className={
                            tableExpanded ? "inline lg:hidden" : "inline"
                          }
                        >
                          {tab.label}
                        </span>
                        {activeTab === tab.id && (
                          <motion.div
                            layoutId="tab-indicator"
                            className="absolute bottom-0 left-0 right-0 h-0.5"
                            style={{ backgroundColor: tab.color }}
                            transition={{ type: "spring", stiffness: 400, damping: 35 }}
                          />
                        )}
                      </button>
                    ))}
                  </div>

                  {/* Tab content */}
                  <div className="flex-1 min-h-0 overflow-hidden">
                      {activeTab === "map" &&
                        (() => {
                          const activeNum = hoveredDriverNumber ?? pinnedDriverNumber;
                          const activeDriver = activeNum ? drivers.find((d) => d.driverNumber === activeNum) : null;
                          const activeTelemetry = activeNum ? carData[activeNum] : null;
                          return (
                            <div className="h-full flex flex-col">
                              <div className="flex-1 min-h-0">
                                <TrackMap
                                  drivers={drivers}
                                  circuitKey={sessionInfo.circuitKey}
                                  trackStatus={trackStatus}
                                  raceControlMessages={raceControlMessages}
                                  isSessionActive={sessionInfo.isLive}
                                  qualifyingPart={sessionInfo.qualifyingPart}
                                  hoveredDriverNumber={activeNum}
                                  weather={weather}
                                  streamEpoch={streamEpoch}
                                />
                              </div>
                              <AnimatePresence>
                                {activeDriver && activeTelemetry && (
                                  <motion.div
                                    key="car-telemetry"
                                    initial={{ height: 0, opacity: 0 }}
                                    animate={{ height: 80, opacity: 1 }}
                                    exit={{ height: 0, opacity: 0 }}
                                    transition={{ duration: 0.15 }}
                                    className="shrink-0 overflow-hidden"
                                  >
                                    <CarTelemetry driver={activeDriver} data={activeTelemetry} />
                                  </motion.div>
                                )}
                              </AnimatePresence>
                            </div>
                          );
                        })()}
                      {activeTab === "control" && <RaceControl messages={raceControlMessages} />}
                      {activeTab === "violations" && (
                        <TrackViolations
                          messages={raceControlMessages}
                          drivers={drivers}
                          sessionName={sessionInfo.sessionName}
                        />
                      )}
                    {activeTab === "radio" && <TeamRadios radios={teamRadios} drivers={drivers} />}
                  </div>
                </div>

                {latestAlert && <AlertStrip alert={latestAlert} />}
              </div>
            );
          })()}
          </div>
        </main>
      </div>

      <Footer />
      <ReplayBar
        proxyMode={proxyMode}
        sessionName={
          sessionInfo
            ? `${sessionInfo.sessionName} · ${sessionInfo.track}`
            : undefined
        }
      />
      <FeatureTour />
    </div>
  );
}
