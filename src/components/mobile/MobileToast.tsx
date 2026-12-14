"use client";

import { useCallback, useEffect, useRef, useState } from "react";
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
  const [playing, setPlaying] = useState(false);
  const [readMs, setReadMs] = useState(0);
  const onReadTime = useCallback((ms: number) => setReadMs(ms), []);
  const playingRef = useRef(false);
  const pending = useRef<AlertData | null>(null);

  useEffect(() => {
    if (seen.current === key) return;
    seen.current = key;
    if (!alert || Date.now() - Date.parse(alert.time) > FRESH_WINDOW_MS) return;
    if (playingRef.current) {
      pending.current = alert;
      return;
    }
    setReadMs(0);
    setShown(alert);
  }, [key, alert]);

  // A clip that arrives mid-playback waits instead of cutting the audio.
  useEffect(() => {
    playingRef.current = playing;
    if (playing || !pending.current) return;
    const next = pending.current;
    pending.current = null;
    setReadMs(0);
    setShown(next);
  }, [playing]);

  // Stays while the clip plays, and long enough for the text to scroll through once.
  useEffect(() => {
    if (!shown || holding || playing) return;
    const timer = setTimeout(() => setShown(null), Math.max(SHOW_MS, readMs + 1500));
    return () => clearTimeout(timer);
  }, [shown, holding, playing, readMs]);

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
            if (info.offset.y > 40) {
              setPlaying(false);
              setShown(null);
            }
          }}
          onPointerDown={() => setHolding(true)}
          onPointerUp={() => setHolding(false)}
          onPointerCancel={() => setHolding(false)}
          className="absolute inset-x-0 bottom-0 z-30 touch-none"
        >
          <AlertStrip alert={shown} toast onPlayingChange={setPlaying} onReadTime={onReadTime} />
        </motion.div>
      )}
    </AnimatePresence>
  );
}
