"use client";

import { memo } from "react";
import { motion } from "framer-motion";
import { Map, Flag, AlertTriangle, Radio } from "lucide-react";
import { useLanguage } from "@/contexts/LanguageContext";

export type PanelTab = "map" | "control" | "violations" | "radio";

interface PanelTabsProps {
  activeTab: PanelTab;
  compact: boolean;
  onSelect: (tab: PanelTab) => void;
}

// Memoized: a layoutId element measures the page on every render, and the dashboard renders 10 times a second.
function PanelTabs({ activeTab, compact, onSelect }: PanelTabsProps) {
  const { t } = useLanguage();
  const tabs = [
    { id: "map" as const, label: t("tab.map"), icon: Map, color: "#38bdf8" },
    { id: "control" as const, label: t("tab.control"), icon: Flag, color: "#facc15" },
    { id: "violations" as const, label: t("tab.limits"), icon: AlertTriangle, color: "#f97316" },
    { id: "radio" as const, label: t("tab.radio"), icon: Radio, color: "#a78bfa" },
  ];

  return (
    <div className="flex shrink-0 border-b border-zinc-800 bg-zinc-950/40">
      {tabs.map((tab) => (
        <button
          key={tab.id}
          onClick={() => onSelect(tab.id)}
          className={`relative flex items-center gap-1.5 px-3 py-2 text-xs font-semibold uppercase tracking-wider transition-colors flex-1 justify-center lg:flex-none lg:justify-start ${
            activeTab === tab.id ? "text-zinc-100" : "text-zinc-500 hover:text-zinc-300"
          }`}
        >
          <tab.icon size={13} style={{ color: tab.color }} />
          <span className={compact ? "inline lg:hidden" : "inline"}>{tab.label}</span>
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
  );
}

export default memo(PanelTabs);
