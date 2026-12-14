"use client";

import { Menu } from "lucide-react";
import { SessionInfo, TrackStatusInfo } from "@/types/f1";
import { TRACK_STATUS } from "@/lib/constants";
import { useLanguage } from "@/contexts/LanguageContext";
import BroadcastDelayControl from "@/components/BroadcastDelayControl";
import { getCountryCode, sessionLabel, trackStatusText } from "@/components/TopBar";

export interface ModeBadge {
  label: string;
  title?: string;
}

interface MobileHeaderProps {
  session: SessionInfo;
  trackStatus: TrackStatusInfo;
  onMenuOpen: () => void;
  delaySeconds: number;
  onDelayChange: (seconds: number) => void;
  delaySyncing: boolean;
}

const CHEQUERED_STRIPE =
  "repeating-linear-gradient(90deg, #f4f4f5 0 6px, #18181b 6px 12px)";

export default function MobileHeader({
  session,
  trackStatus,
  onMenuOpen,
  delaySeconds,
  onDelayChange,
  delaySyncing,
}: MobileHeaderProps) {
  const { t } = useLanguage();
  const status = TRACK_STATUS[trackStatus.status] || TRACK_STATUS[1];
  const chequered = (trackStatus.message || "").toUpperCase() === "CHEQUERED";
  const isRace = session.type === "Race" || session.type === "Sprint";
  const hasSession = !!session.name && session.name !== "No Active Session";
  const place = hasSession
    ? session.name.replace(/\s+Grand Prix$/i, "")
    : t("session.noActive");

  // The lap (race) or the time left (practice, qualy) is what the eye looks for first.
  const lapShown = isRace && session.currentLap > 0;
  const progress = lapShown
    ? `${session.currentLap}${session.totalLaps > 0 ? `/${session.totalLaps}` : ""}`
    : session.remainingTime || null;

  return (
    <header className="shrink-0 bg-zinc-950 pt-[env(safe-area-inset-top)]">
      <div className="flex items-center gap-2 pl-1 pr-3 py-2">
        <button
          onClick={onMenuOpen}
          className="w-11 h-11 flex items-center justify-center rounded-md text-zinc-300 active:bg-zinc-800 shrink-0"
          aria-label={t("menu.open")}
        >
          <Menu size={22} />
        </button>

        <div className="flex-1 min-w-0 flex flex-col">
          <div className="flex items-center gap-2 min-w-0">
            {hasSession && (
              <img
                src={`https://flagcdn.com/w40/${getCountryCode(session.country)}.png`}
                alt=""
                className="h-4 w-auto rounded-[2px] shrink-0"
                onError={(e) => {
                  e.currentTarget.style.display = "none";
                }}
              />
            )}
            <span className="text-lg leading-tight font-bold text-zinc-50 truncate">
              {place}
              {hasSession && session.type && (
                <span className="text-[15px] font-semibold text-zinc-300">
                  {" · "}
                  {sessionLabel(session, t)}
                  {session.qualifyingPart ? ` Q${session.qualifyingPart}` : ""}
                </span>
              )}
            </span>
          </div>
          <div className="flex items-center gap-1.5 text-[13px] whitespace-nowrap overflow-hidden">
            {progress && (
              <>
                {lapShown && (
                  <span className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                    {t("topbar.laps")}
                  </span>
                )}
                <span className="text-lg leading-tight font-data font-bold tabular-nums text-white">
                  {progress}
                </span>
                <span className="text-zinc-500">·</span>
              </>
            )}
            <span
              className="font-semibold truncate"
              style={{ color: chequered ? "#f4f4f5" : status.color }}
            >
              {trackStatusText(trackStatus, t)}
            </span>
          </div>
        </div>


        <BroadcastDelayControl
          seconds={delaySeconds}
          onChange={onDelayChange}
          syncing={delaySyncing}
        />
      </div>
      <div
        aria-hidden="true"
        className="h-[3px]"
        style={{ background: chequered ? CHEQUERED_STRIPE : status.color }}
      />
    </header>
  );
}
