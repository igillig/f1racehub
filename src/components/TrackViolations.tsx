"use client";

import { RaceControlMessage, Driver } from "@/types/f1";
import { useLanguage } from "@/contexts/LanguageContext";
import DriverTag from "./DriverTag";

interface TrackViolationsProps {
  messages: RaceControlMessage[];
  drivers: Driver[];
  sessionName?: string;
}

function extractCarNumber(message: string): string | null {
  const match = message.match(/CAR (\d+)/);
  return match ? match[1] : null;
}

export default function TrackViolations({
  messages,
  drivers,
  sessionName,
}: TrackViolationsProps) {
  const { t } = useLanguage();

  const isQualifying = sessionName
    ? /qualifying|sprint.?quali/i.test(sessionName)
    : false;

  const violations: Record<string, number> = {};

  messages.forEach((msg) => {
    if (
      msg.category === "TrackLimits" ||
      msg.message.includes("TRACK LIMITS")
    ) {
      const carNum = msg.driverNumber || extractCarNumber(msg.message);
      if (carNum) {
        violations[carNum] = (violations[carNum] || 0) + 1;
      }
    }
  });

  const driversWithViolations = Object.entries(violations)
    .sort(([, a], [, b]) => b - a)
    .map(([carNum, count]) => {
      const driver = drivers.find((d) => d.driverNumber === carNum);
      return {
        carNum,
        count,
        code: driver?.code || carNum,
        team: driver?.team || "",
      };
    });

  return (
    <div className="flex flex-col h-full">
      <div className="flex-1 overflow-y-auto p-2 space-y-1">
        {driversWithViolations.length > 0 ? (
          driversWithViolations.map(({ carNum, count, code, team }) => {
            return (
              <div
                key={carNum}
                className="flex items-center justify-between p-2 rounded-lg hover:bg-zinc-800/50 transition-colors"
              >
                <DriverTag code={code} team={team} size="sm" showLogo={false} />
                <span className="text-sm text-zinc-300">
                  {count}{" "}
                  {isQualifying
                    ? count === 1
                      ? t("violations.deleted")
                      : t("violations.deletedPlural")
                    : count === 1
                      ? t("violations.violation")
                      : t("violations.violations")}
                </span>
              </div>
            );
          })
        ) : (
          <div className="flex flex-col items-center justify-center h-full text-zinc-500 text-sm">
            <p>{t("violations.noViolations")}</p>
          </div>
        )}
      </div>
    </div>
  );
}
