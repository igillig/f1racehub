"use client";

import { memo } from "react";
import { Activity, Flag, AlertTriangle, Radio } from "lucide-react";
import { useLanguage } from "@/contexts/LanguageContext";
import type { PanelTab } from "@/components/PanelTabs";

interface MobileTabBarProps {
  activeTab: PanelTab;
  onSelect: (tab: PanelTab) => void;
}

function MobileTabBar({ activeTab, onSelect }: MobileTabBarProps) {
  const { t } = useLanguage();
  const tabs = [
    { id: "map" as const, label: t("tab.live"), icon: Activity },
    { id: "control" as const, label: t("tab.control"), icon: Flag },
    { id: "violations" as const, label: t("tab.limits"), icon: AlertTriangle },
    { id: "radio" as const, label: t("tab.radio"), icon: Radio },
  ];

  return (
    <nav
      aria-label="Secciones"
      className="shrink-0 grid grid-cols-4 border-t border-zinc-800 bg-zinc-950 px-1 pt-1 pb-[max(0.25rem,env(safe-area-inset-bottom))]"
    >
      {tabs.map((tab) => {
        const active = activeTab === tab.id;
        return (
          <button
            key={tab.id}
            onClick={() => onSelect(tab.id)}
            aria-current={active ? "page" : undefined}
            className={`min-h-12 flex flex-col items-center justify-center gap-0.5 text-[11px] font-semibold transition-colors ${
              active ? "text-zinc-50" : "text-zinc-400"
            }`}
          >
            <tab.icon size={20} strokeWidth={active ? 2.4 : 2} />
            {tab.label}
          </button>
        );
      })}
    </nav>
  );
}

export default memo(MobileTabBar);
