"use client";

import { useRef, useEffect, useState, useCallback } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { Maximize2, Minimize2 } from "lucide-react";
import AlertStrip from "@/components/AlertStrip";
import Image from "next/image";
import TopBar, { FiaBanner } from "@/components/TopBar";
import TimingBoard from "@/components/TimingBoard";
import MobileTimingBoard from "@/components/MobileTimingBoard";
import TrackMap from "@/components/TrackMap";
import PanelTabs, { type PanelTab } from "@/components/PanelTabs";
import MobileHeader, { type ModeBadge } from "@/components/mobile/MobileHeader";
import MobileTabBar from "@/components/mobile/MobileTabBar";
import MobileToast from "@/components/mobile/MobileToast";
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
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { translateRaceControl } from "@/lib/raceControlText";
import { radioTurns } from "@/lib/radioText";
import { useTimingSplit } from "@/hooks/useTimingSplit";
import { sectorCounts } from "@/lib/timingDensity";

const PLACES_EVERY_MS = (Number(process.env.NEXT_PUBLIC_PLACES_EVERY_MIN) || 5) * 60_000;
const PLACES_FOR_MS = 8_000;

export default function DashboardPage() {
  const { t, language } = useLanguage();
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

  // Tailwind's lg: only the board that fits is rendered; both until the browser answers.
  const isDesktop = useMediaQuery("(min-width: 1024px)");
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<PanelTab>("map");
  const [mapSmall, setMapSmall] = useState(false);
  const selectTab = useCallback((tab: PanelTab) => setActiveTab(tab), []);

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

  const alertAccent = (m: string): string => {
    if (m.includes("RED FLAG")) return "#ef4444";
    if (m.includes("CHEQUERED")) return "#e4e4e7";
    if (m.includes("SAFETY CAR") || m.includes("VSC") || m.includes("YELLOW"))
      return "#facc15";
    if (m.includes("GREEN")) return "#22c55e";
    return "#a1a1aa";
  };

  const radioAlert = (() => {
    const radio = teamRadios[0];
    if (!radio) return null;
    const driver = drivers.find((d) => d.driverNumber === radio.racingNumber);
    const who = driver ? driver.code : `#${radio.racingNumber}`;
    const turns = radioTurns(radio, language);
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
      text: spoken || who,
      time: radio.utc,
      icon: "📻" as string | null,
      color: "text-purple-400",
      audio: radio.path,
      accent: driver?.teamColor || "#a78bfa",
    };
  })();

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

    // A fresh radio holds the strip for a few seconds; otherwise race control buries it instantly.
    const RADIO_DWELL_MS = 20_000;
    const majorMessage = (m: string) =>
      /RED FLAG|SAFETY CAR|CHEQUERED|SUSPENDED|SESSION WILL|RESTART|GREEN LIGHT|ABORT/i.test(
        m,
      );
    const radioIsFresh =
      !!radio &&
      Date.now() - radioTime < RADIO_DWELL_MS &&
      !(msg && majorMessage(msg.message));

    if (radio && (radioTime > msgTime || radioIsFresh)) return radioAlert;

    if (!msg) return null;
    const m = msg.message;
    const isViolation = m.toUpperCase().includes("TRACK LIMITS");
    return {
      label: isViolation ? t("alert.violations") : t("alert.raceControl"),
      color: isViolation ? "text-orange-400" : "text-zinc-400",
      accent: isViolation ? "#f97316" : alertAccent(m),
      text: translateRaceControl(msg.message, language),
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

  const activeNum = hoveredDriverNumber ?? pinnedDriverNumber;
  const activeDriver = activeNum ? drivers.find((d) => d.driverNumber === activeNum) : null;
  const activeTelemetry = activeNum ? carData[activeNum] : null;

  const trackMap = (markerScale?: number, defaultTrackWidth?: number, settingsBottom?: boolean) => (
    <TrackMap
      markerScale={markerScale}
      defaultTrackWidth={defaultTrackWidth}
      settingsBottom={settingsBottom}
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
  );

  const telemetry = () => (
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
  );

  const otherTab =
    activeTab === "control" ? (
      <RaceControl messages={raceControlMessages} />
    ) : activeTab === "violations" ? (
      <TrackViolations
        messages={raceControlMessages}
        drivers={drivers}
        sessionName={sessionInfo.sessionName}
      />
    ) : activeTab === "radio" ? (
      <TeamRadios radios={teamRadios} drivers={drivers} />
    ) : null;

  const modeBadge: ModeBadge | null = signalrDegraded
    ? { label: t("mode.degradedShort"), title: t("mode.signalrDegradedDesc") }
    : proxyMode === "replay"
      ? { label: t("mode.demoShort"), title: t("mode.replayDesc") }
      : error === "RECONNECTING"
        ? { label: t("mode.reconnectingShort") }
        : null;

  const drawer = <AppDrawer open={drawerOpen} onClose={() => setDrawerOpen(false)} />;
  const closeDrawer = drawerOpen ? () => setDrawerOpen(false) : undefined;

  return (
    <div
      translate="no"
      className="h-dvh overflow-hidden bg-background flex flex-col"
    >
      {isDesktop !== true && (
        <div className="flex lg:hidden flex-1 min-h-0 flex-col font-ui">
          <MobileHeader
            session={sessionInfo}
            trackStatus={trackStatus}
            onMenuOpen={() => setDrawerOpen((v) => !v)}
            delaySeconds={delay.seconds}
            onDelayChange={delay.setSeconds}
            delaySyncing={delaySyncing}
          />
          <div className="flex-1 min-h-0 flex overflow-hidden">
            {drawer}
            <main className="relative flex-1 min-w-0 min-h-0 flex flex-col overflow-hidden" onClick={closeDrawer}>
              {activeTab === "map" ? (
                <>
                  <section
                    className="relative shrink-0 border-b border-zinc-800 transition-[height] duration-300"
                    style={{ height: mapSmall ? "20svh" : "32svh" }}
                  >
                    {trackMap(1.5, 260, true)}
                    {modeBadge && (
                      <span
                        className="absolute left-2 top-2 z-10 rounded px-1.5 py-0.5 text-[10px] font-bold tracking-wider text-yellow-300 border border-yellow-500/40 bg-zinc-950/80"
                        title={modeBadge.title}
                      >
                        {modeBadge.label}
                      </span>
                    )}
                    <div className="absolute inset-x-0 top-0 z-20 overflow-hidden">
                      <AnimatePresence mode="wait">
                        {latestRaceControlMessage && (
                          <motion.div
                            key={latestRaceControlMessage.message}
                            initial={{ y: "-100%" }}
                            animate={{ y: 0 }}
                            exit={{ y: "-100%" }}
                            transition={{ type: "spring", stiffness: 380, damping: 36 }}
                          >
                            <FiaBanner message={latestRaceControlMessage} onComplete={hideBanner} edge />
                          </motion.div>
                        )}
                      </AnimatePresence>
                    </div>
                    <button
                      onClick={() => setMapSmall((v) => !v)}
                      aria-label={t(mapSmall ? "map.grow" : "map.shrink")}
                      className="absolute right-2 bottom-2 z-10 w-10 h-10 rounded-lg bg-zinc-900/90 border border-zinc-700 text-zinc-300 flex items-center justify-center active:bg-zinc-800"
                    >
                      {mapSmall ? <Maximize2 size={16} /> : <Minimize2 size={16} />}
                    </button>
                  </section>
                  <div className="flex-1 min-h-0">
                    <MobileTimingBoard
                      drivers={drivers}
                      sessionName={sessionInfo.sessionName}
                      qualifyingPart={sessionInfo.qualifyingPart}
                      pinnedDriverNumber={pinnedDriverNumber}
                      onDriverPin={setPinnedDriverNumber}
                      onDriverHover={setHoveredDriverNumber}
                      carData={carData}
                      placesShown={places.shown}
                    />
                  </div>
                </>
              ) : (
                <div className="flex-1 min-h-0 overflow-hidden">{otherTab}</div>
              )}
              {activeTab !== "radio" && <MobileToast alert={radioAlert} />}
            </main>
          </div>
          <MobileTabBar activeTab={activeTab} onSelect={selectTab} />
        </div>
      )}

      {isDesktop !== false && (
        <div className="hidden lg:flex flex-1 min-h-0 flex-col">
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
            {drawer}

            <main
              className="flex-1 min-w-0 min-h-0 flex flex-col overflow-hidden"
              onClick={closeDrawer}
            >
              <StatusBanner banner={activeBanner} />

              <div
                ref={split.containerRef}
                className={`flex-1 min-h-0 flex flex-row gap-2 p-2 ${split.dragging ? "select-none" : ""}`}
              >
                <div
                  className="flex-none min-h-0 overflow-x-auto"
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

                <div
                  role="separator"
                  aria-orientation="vertical"
                  aria-label={t("split.resize")}
                  title={t("split.resize")}
                  onPointerDown={split.onPointerDown}
                  onDoubleClick={split.reset}
                  className={`flex w-2 shrink-0 cursor-col-resize items-center justify-center rounded-full transition-colors ${
                    split.dragging ? "bg-primary/40" : "hover:bg-zinc-700/60"
                  }`}
                >
                  <div
                    className={`h-10 w-[3px] rounded-full transition-colors ${
                      split.dragging ? "bg-primary" : "bg-zinc-700"
                    }`}
                  />
                </div>

                <div className="flex-1 min-h-0 flex flex-col gap-1" style={{ minWidth: 220 }}>
                  <div className="border border-zinc-800 rounded-lg bg-zinc-900/50 overflow-hidden flex flex-col flex-1 min-h-0">
                    <PanelTabs activeTab={activeTab} compact={false} onSelect={selectTab} />
                    <div className="flex-1 min-h-0 overflow-hidden">
                      {activeTab === "map" ? (
                        <div className="h-full flex flex-col">
                          <div className="flex-1 min-h-0">{trackMap()}</div>
                          {telemetry()}
                        </div>
                      ) : (
                        otherTab
                      )}
                    </div>
                  </div>

                  {latestAlert && <AlertStrip alert={latestAlert} />}
                </div>
              </div>
            </main>
          </div>

          <Footer />
        </div>
      )}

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
