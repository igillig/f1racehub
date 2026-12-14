"use client";

import { Menu } from "lucide-react";
import { SessionInfo, TrackStatusInfo } from "@/types/f1";
import { Badge } from "@/components/ui/badge";
import { TRACK_STATUS, COUNTRY_CODES } from "@/lib/constants";
import { useLanguage } from "@/contexts/LanguageContext";
import { raceControlCategory, translateRaceControl } from "@/lib/raceControlText";
import ScrollingText from "./ScrollingText";
import BroadcastDelayControl from "./BroadcastDelayControl";

type Translate = (key: string, params?: Record<string, string | number>) => string;

export function trackStatusText(trackStatus: TrackStatusInfo, t: Translate): string {
  const statusInfo = TRACK_STATUS[trackStatus.status] || TRACK_STATUS[1];
  if (trackStatus.message) {
    const messageUpper = trackStatus.message.toUpperCase().trim();
    if (messageUpper === "CHEQUERED") return t("status.chequered");
    if (messageUpper === "ALLCLEAR" || messageUpper === "ALL CLEAR") return t("status.allClear");
    if (messageUpper.includes("GREEN")) return t("status.green");
    if (messageUpper.includes("YELLOW")) return t("status.yellow");
    if (messageUpper.includes("RED")) return t("status.red");
    if (messageUpper.includes("SC DEPLOYED") || messageUpper.includes("SAFETY CAR")) return t("status.scDeployed");
    if (messageUpper.includes("VSC DEPLOYED")) return t("status.vscDeployed");
    if (messageUpper.includes("VSC ENDING")) return t("status.vscEnding");
    return trackStatus.message;
  }
  return t(`status.${statusInfo.key}`);
}

export function sessionLabel(session: SessionInfo, t: Translate): string {
  if (session.sessionName) {
    return session.sessionName
      .replace("Practice", t("session.practice"))
      .replace("Qualifying", t("session.qualifying"))
      .replace("Sprint Qualifying", t("session.sprintQualifying"))
      .replace("Sprint", t("session.sprint"))
      .replace("Race", t("session.race"));
  }
  switch (session.type) {
    case "Practice": return t("session.practice");
    case "Qualifying": return t("session.qualifying");
    case "Race": return t("session.race");
    case "Sprint": return t("session.sprint");
    case "Sprint Qualifying": return t("session.sprintQualifying");
    default: return session.type;
  }
}

export function FiaBanner({
  message,
  onComplete,
  edge = false,
}: {
  message: { category?: string; message: string };
  onComplete?: () => void;
  // Mobile: flush with the top of the map, full width, square corners.
  edge?: boolean;
}) {
  const { t, language } = useLanguage();
  const text = `${raceControlCategory(message.category, t)}: ${translateRaceControl(message.message, language)}`;
  return (
    <div
      className={
        edge
          ? "text-black flex items-stretch w-full shadow-lg overflow-hidden"
          : "text-black rounded flex items-stretch max-w-3xl w-full shadow-lg overflow-hidden transform-gpu animate-in fade-in slide-in-from-top-2 duration-500"
      }
    >
      <div className={`flex-shrink-0 bg-[#003063] px-3 lg:px-4 flex items-center justify-center ${edge ? "" : "rounded-l"}`}>
        <img
          src="/images/fia-footer-logo.png"
          alt="FIA"
          className="h-5 lg:h-7 w-auto object-contain brightness-0 invert"
        />
      </div>
      <div
        className={`flex items-center flex-1 min-w-0 px-3 py-2 lg:px-5 lg:py-3 bg-zinc-100 ${edge ? "" : "rounded-r"}`}
        style={{ fontFamily: "'Formula1 Display', sans-serif" }}
      >
        <ScrollingText
          text={text}
          className="text-xs lg:text-sm uppercase tracking-wide w-full"
          pauseSeconds={3}
          onComplete={onComplete}
        />
      </div>
    </div>
  );
}

export function getCountryCode(country: string): string {
  return COUNTRY_CODES[country] || "un";
}

interface TopBarProps {
  session: SessionInfo;
  trackStatus: TrackStatusInfo;
  latestRaceControlMessage?: { category?: string; message: string };
  onBannerComplete?: () => void;
  onMenuOpen?: () => void;
  delaySeconds: number;
  onDelayChange: (seconds: number) => void;
  delaySyncing: boolean;
  viewers: number;
}

export default function TopBar({
  session,
  trackStatus,
  latestRaceControlMessage,
  onBannerComplete,
  onMenuOpen,
  delaySeconds,
  onDelayChange,
  delaySyncing,
  viewers,
}: TopBarProps) {
  const statusInfo = TRACK_STATUS[trackStatus.status] || TRACK_STATUS[1];
  // The message is authoritative; the numeric code can lag behind it.
  const effectiveColor = statusInfo.color;
  const isRace = session.type === "Race" || session.type === "Sprint";
  const { t } = useLanguage();

  const getTrackStatusText = () => trackStatusText(trackStatus, t);

  return (
    <header className="w-full border-b border-zinc-800 bg-zinc-950">
      <div className="flex items-center justify-between px-2 sm:px-4 py-2 sm:py-3 gap-2 sm:gap-4">
        <div className="flex items-center gap-2 sm:gap-4 min-w-0">
          <button
            onClick={onMenuOpen}
            className="p-1.5 rounded-md text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 transition-colors flex-shrink-0"
            aria-label="Abrir menú"
          >
            <Menu size={20} />
          </button>

          <a href="/" className="flex items-center gap-2 flex-shrink-0">
            <img
              src="/images/logo.png"
              alt="F1 RaceHub"
              className="h-10 sm:h-14 w-auto"
            />
            <div className="hidden sm:flex flex-col">
              <span
                className="font-bold tracking-tight text-xl leading-tight"
                style={{ fontFamily: "'Formula1 Display', sans-serif" }}
              >
                F1 RaceHub
              </span>
              <span
                className="text-[11px] font-bold text-amber-400/80 tracking-widest uppercase cursor-default"
                title={t("beta.tooltip")}
              >
                Beta
              </span>
            </div>
          </a>

          <div className="sm:hidden w-px h-7 bg-zinc-700 flex-shrink-0" />

          <div className="flex items-center gap-2 sm:gap-3 text-sm min-w-0">
            <img
              src={`https://flagcdn.com/w80/${getCountryCode(session.country)}.png`}
              alt={session.country}
              className="h-7 sm:h-10 w-auto rounded-sm shadow-md flex-shrink-0"
              title={session.country}
              onError={(e) => {
                e.currentTarget.style.display = "none";
              }}
            />
            <div className="flex flex-col min-w-0">
              <span className="text-white font-bold text-sm sm:text-base truncate">
                {session.name === "No Active Session"
                  ? t("session.noActive")
                  : session.name || t("session.noActive")}
              </span>
              <span className="sm:hidden truncate text-zinc-300 text-xs font-bold tabular-nums">
                {isRace && session.currentLap > 0
                  ? `${t("topbar.laps")} ${String(session.currentLap).padStart(2, "0")}${session.totalLaps > 0 ? ` / ${session.totalLaps}` : ""}`
                  : !isRace && session.remainingTime
                    ? session.remainingTime
                    : null}
              </span>
              <span className="hidden sm:block text-zinc-400 text-sm truncate">
                {session.track || session.country}
              </span>
            </div>
            {session.type && (
              <Badge
                variant="secondary"
                className={`hidden sm:inline-flex text-sm font-bold ml-2 ${
                  session.type === "Race"
                    ? "bg-red-500/20 text-red-400"
                    : session.type === "Qualifying"
                      ? "bg-purple-500/20 text-purple-400"
                      : session.type === "Practice"
                        ? "bg-blue-500/20 text-blue-400"
                        : "bg-zinc-500/20 text-zinc-400"
                }`}
              >
                {sessionLabel(session, t)}
                {session.qualifyingPart && ` · Q${session.qualifyingPart}`}
              </Badge>
            )}
          </div>
        </div>

        {latestRaceControlMessage && (
          <div className="hidden lg:flex flex-1 min-w-0 overflow-hidden items-center justify-center px-4">
            <FiaBanner message={latestRaceControlMessage} onComplete={onBannerComplete} />
          </div>
        )}

        <div className="flex items-center gap-2 sm:gap-4 flex-shrink-0">
          <div className="hidden sm:flex items-center gap-2 sm:gap-3">
            {!isRace && session.remainingTime && (
              <div className="font-mono text-4xl font-bold tabular-nums text-white">
                {session.remainingTime}
              </div>
            )}
            {isRace && session.currentLap > 0 && (
              <span
                className="text-2xl font-extrabold tabular-nums"
                title="Current Lap / Total Laps"
              >
                {t("topbar.laps")} {String(session.currentLap).padStart(2, "0")}
                {session.totalLaps > 0 && ` / ${session.totalLaps}`}
              </span>
            )}
          </div>

          {(trackStatus.message || "").toUpperCase() === "CHEQUERED" ? (
            <div
              className="relative flex items-center justify-center sm:!w-[190px] sm:!h-[50px]"
              style={{ width: 104, height: 28 }}
              title={statusInfo.name}
            >
              <div
                className="absolute inset-0"
                style={{
                  backgroundColor: "#ffffff",
                  maskImage: "url(/images/flag.svg)",
                  maskSize: "contain",
                  maskRepeat: "no-repeat",
                  maskPosition: "center",
                  WebkitMaskImage: "url(/images/flag.svg)",
                  WebkitMaskSize: "contain",
                  WebkitMaskRepeat: "no-repeat",
                  WebkitMaskPosition: "center",
                  filter: "drop-shadow(0 0 8px rgba(255,255,255,0.6))",
                }}
              />
            </div>
          ) : (
            <div
              className="relative flex items-center justify-center sm:!w-[190px] sm:!h-[50px]"
              style={{ width: 104, height: 28 }}
              title={statusInfo.name}
            >
              <div
                className="absolute inset-0"
                style={{
                  backgroundColor: effectiveColor,
                  maskImage: "url(/images/flag.svg)",
                  maskSize: "contain",
                  maskRepeat: "no-repeat",
                  maskPosition: "center",
                  WebkitMaskImage: "url(/images/flag.svg)",
                  WebkitMaskSize: "contain",
                  WebkitMaskRepeat: "no-repeat",
                  WebkitMaskPosition: "center",
                }}
              />
              <span
                className="relative z-10 text-[9px] sm:text-base font-bold uppercase tracking-wide text-white whitespace-nowrap"
                style={{ textShadow: "0 1px 4px rgba(0,0,0,0.9), 0 0 8px rgba(0,0,0,0.7)" }}
              >
                {getTrackStatusText()}
              </span>
            </div>
          )}

          <BroadcastDelayControl
            seconds={delaySeconds}
            onChange={onDelayChange}
            syncing={delaySyncing}
          />

          {viewers > 0 && (
            <div
              className="hidden sm:flex items-center gap-1.5 px-2.5 py-1.5 rounded-md bg-zinc-800/50 border border-zinc-700"
              title={t("viewers.watching") || "Watching now"}
            >
              <svg
                className="w-4 h-4 text-red-500"
                fill="currentColor"
                viewBox="0 0 20 20"
              >
                <path d="M10 12a2 2 0 100-4 2 2 0 000 4z" />
                <path
                  fillRule="evenodd"
                  d="M.458 10C1.732 5.943 5.522 3 10 3s8.268 2.943 9.542 7c-1.274 4.057-5.064 7-9.542 7S1.732 14.057.458 10zM14 10a4 4 0 11-8 0 4 4 0 018 0z"
                  clipRule="evenodd"
                />
              </svg>
              <span className="text-sm font-medium text-zinc-300 tabular-nums">
                {viewers}
              </span>
            </div>
          )}
        </div>
      </div>
    </header>
  );
}
