"use client";

import { useEffect, useState, useRef, useCallback } from "react";

interface ReplayStatus {
  sessionKey: number;
  currentOffsetMs: number;
  totalMs: number;
}

interface Recording {
  sessionKey: number;
  name: string | null;
  location: string | null;
  date: string | null;
}

function recordingLabel(r: Recording): string {
  return [r.date, r.location, r.name].filter(Boolean).join(" · ");
}

interface ReplayBarProps {
  proxyMode: string | null;
  sessionName?: string;
}

function formatTime(ms: number): string {
  const totalSecs = Math.floor(ms / 1000);
  const h = Math.floor(totalSecs / 3600);
  const m = Math.floor((totalSecs % 3600) / 60);
  const s = totalSecs % 60;
  if (h > 0)
    return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  return `${m}:${String(s).padStart(2, "0")}`;
}

export default function ReplayBar({ proxyMode, sessionName }: ReplayBarProps) {
  const [status, setStatus] = useState<ReplayStatus | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [dragValue, setDragValue] = useState(0);
  const [seeking, setSeeking] = useState(false);
  const [recordings, setRecordings] = useState<Recording[]>([]);
  const [switching, setSwitching] = useState(false);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const fetchRecordings = useCallback(async () => {
    try {
      const res = await fetch("/api/proxy/replay/recordings");
      if (res.ok) setRecordings(await res.json());
    } catch {
    }
  }, []);

  const fetchStatus = useCallback(async () => {
    if (seeking) return;
    try {
      const res = await fetch("/api/proxy/replay/status");
      if (!res.ok) return;
      const data: ReplayStatus = await res.json();
      if (data.currentOffsetMs !== undefined) {
        setStatus(data);
        if (!isDragging) setDragValue(data.currentOffsetMs);
      }
    } catch {
    }
  }, [isDragging, seeking]);

  useEffect(() => {
    if (proxyMode !== "replay") return;
    fetchRecordings();
    const id = setInterval(fetchRecordings, 60_000);
    return () => clearInterval(id);
  }, [proxyMode, fetchRecordings]);

  useEffect(() => {
    if (proxyMode !== "replay") return;
    fetchStatus();
    pollRef.current = setInterval(fetchStatus, 2000);
    return () => {
      if (pollRef.current) clearInterval(pollRef.current);
    };
  }, [proxyMode, fetchStatus]);

  // Dev only: the seek endpoint is also blocked in production, since it moves the clock for everyone.
  if (process.env.NODE_ENV !== "development" || proxyMode !== "replay") {
    return null;
  }

  const total = status?.totalMs || 1;
  const current = isDragging ? dragValue : (status?.currentOffsetMs ?? 0);

  async function handleSeek(targetMs: number) {
    setSeeking(true);
    try {
      await fetch("/api/proxy/replay/seek", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ targetMs }),
      });
      setTimeout(() => {
        setSeeking(false);
        fetchStatus();
      }, 600);
    } catch {
      setSeeking(false);
    }
  }

  async function handleSelect(sessionKey: number) {
    setSwitching(true);
    try {
      await fetch("/api/proxy/replay/select", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionKey }),
      });
    } catch {
    }
    setTimeout(() => {
      setSwitching(false);
      fetchStatus();
    }, 1500);
  }

  const canSeek = status != null && !seeking && !switching;

  return (
    <div className="flex items-center gap-3 border-t border-zinc-700/60 bg-zinc-950/95 px-4 py-2 text-xs font-mono shrink-0">
      <span className="shrink-0 rounded bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-bold tracking-wider text-amber-400">
        DEV REPLAY
      </span>

      {recordings.length > 0 ? (
        <select
          value={status?.sessionKey ?? ""}
          disabled={switching}
          onChange={(e) => handleSelect(Number(e.target.value))}
          className="max-w-[260px] shrink-0 cursor-pointer truncate rounded border border-zinc-700 bg-zinc-900 px-1.5 py-0.5 text-zinc-300 disabled:opacity-40"
        >
          {status && !recordings.some((r) => r.sessionKey === status.sessionKey) && (
            <option value={status.sessionKey}>{sessionName ?? status.sessionKey}</option>
          )}
          {recordings.map((r) => (
            <option key={r.sessionKey} value={r.sessionKey}>
              {recordingLabel(r)}
            </option>
          ))}
        </select>
      ) : (
        sessionName && (
          <span className="max-w-[180px] shrink-0 truncate text-zinc-400">
            {sessionName}
          </span>
        )
      )}

      <div className="flex flex-1 items-center gap-2">
        <span className="w-14 shrink-0 text-right tabular-nums text-zinc-300">
          {formatTime(current)}
        </span>

        <input
          type="range"
          min={0}
          max={total}
          value={current}
          disabled={!canSeek}
          className="h-1 flex-1 cursor-pointer accent-amber-400 disabled:cursor-not-allowed disabled:opacity-40"
          onChange={(e) => {
            setIsDragging(true);
            setDragValue(Number(e.target.value));
          }}
          onMouseUp={(e) => {
            setIsDragging(false);
            handleSeek(Number((e.target as HTMLInputElement).value));
          }}
          onTouchEnd={(e) => {
            setIsDragging(false);
            handleSeek(Number((e.target as HTMLInputElement).value));
          }}
        />

        <span className="w-14 shrink-0 tabular-nums text-zinc-500">
          {formatTime(total)}
        </span>
      </div>

      {(seeking || switching) && (
        <span className="shrink-0 animate-pulse text-amber-400">
          {switching ? "loading…" : "seeking…"}
        </span>
      )}
    </div>
  );
}
