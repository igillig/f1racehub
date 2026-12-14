"use client";

import { useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import AlertStrip, { type AlertData } from "@/components/AlertStrip";

const SHOW_MS = 8000;
// Covers the viewer's broadcast delay (up to 60 s) plus a margin.
const FRESH_WINDOW_MS = 90_000;

// Only fresh clips pop up: opening the page shouldn't replay the last radio.
export default function MobileToast({ alert }: { alert: AlertData | null }) {
  const key = alert ? `${alert.time}|${alert.text}` : null;
  const seen = useRef<string | null>(null);
  const [shown, setShown] = useState<AlertData | null>(null);
  const [holding, setHolding] = useState(false);

  useEffect(() => {
    if (seen.current === key) return;
    seen.current = key;
    if (!alert || Date.now() - Date.parse(alert.time) > FRESH_WINDOW_MS) return;
    setShown(alert);
  }, [key, alert]);

  useEffect(() => {
    if (!shown || holding) return;
    const timer = setTimeout(() => setShown(null), SHOW_MS);
    return () => clearTimeout(timer);
  }, [shown, holding]);

  return (
    <AnimatePresence>
      {shown && (
        <motion.div
          key={`${shown.time}|${shown.text}`}
          initial={{ y: "100%" }}
          animate={{ y: 0 }}
          exit={{ y: "100%" }}
          transition={{ type: "spring", stiffness: 420, damping: 38 }}
          drag="y"
          dragConstraints={{ top: 0, bottom: 0 }}
          dragElastic={{ top: 0, bottom: 0.6 }}
          onDragEnd={(_, info) => {
            if (info.offset.y > 40) setShown(null);
          }}
          onPointerDown={() => setHolding(true)}
          onPointerUp={() => setHolding(false)}
          onPointerCancel={() => setHolding(false)}
          className="absolute inset-x-0 bottom-0 z-30 touch-none"
        >
          <AlertStrip alert={shown} toast />
        </motion.div>
      )}
    </AnimatePresence>
  );
}
