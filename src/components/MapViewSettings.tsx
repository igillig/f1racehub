"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Settings, RotateCcw } from "lucide-react";
import { useLanguage } from "@/contexts/LanguageContext";
import {
  MAP_VIEW_LIMITS,
  type MapView,
  type MapTexture,
} from "@/hooks/useMapView";

interface Props {
  view: MapView;
  update: (patch: Partial<MapView>) => void;
  reset: () => void;
  // Mobile: bottom-right, beside the expand button, opening upwards.
  bottom?: boolean;
}

export default function MapViewSettings({ view, update, reset, bottom = false }: Props) {
  const { t } = useLanguage();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  return (
    <div
      ref={rootRef}
      className={
        bottom
          ? "absolute bottom-2 right-14 z-30 flex items-center"
          : "absolute top-2 right-2 z-20 flex h-[58px] items-center"
      }
    >
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        title={t("map.view")}
        aria-label={t("map.view")}
        aria-expanded={open}
        className={`flex h-10 w-10 lg:h-12 lg:w-12 items-center justify-center rounded-lg border shadow-lg shadow-black/40 transition-colors ${
          open
            ? "border-zinc-500 bg-zinc-800 text-white"
            : "border-zinc-700 bg-zinc-900 text-zinc-300 hover:border-zinc-500 hover:bg-zinc-800 hover:text-white"
        }`}
      >
        <Settings size={24} className="h-5 w-5 lg:h-6 lg:w-6" />
      </button>

      {open && (
        <div className={`absolute ${bottom ? "bottom-full mb-1 max-h-[calc(32svh-4rem)] overflow-y-auto" : "top-full mt-1"} right-0 w-56 rounded-lg border border-zinc-800 bg-zinc-950/95 p-3 shadow-xl backdrop-blur-sm`}>
          <div className="flex items-center justify-between mb-2.5">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
              {t("map.view")}
            </span>
            <button
              type="button"
              onClick={reset}
              title={t("map.reset")}
              aria-label={t("map.reset")}
              className="text-zinc-500 hover:text-zinc-200 transition-colors"
            >
              <RotateCcw size={12} />
            </button>
          </div>

          <div className="mb-3 flex rounded border border-zinc-800 overflow-hidden text-[11px]">
            {[
              { iso: false, label: t("map.viewTop") },
              { iso: true, label: t("map.viewIso") },
            ].map((option) => (
              <button
                key={String(option.iso)}
                type="button"
                onClick={() => update({ iso: option.iso })}
                className={`flex-1 py-1 transition-colors ${
                  view.iso === option.iso
                    ? "bg-zinc-800 text-zinc-100"
                    : "text-zinc-500 hover:text-zinc-300"
                }`}
              >
                {option.label}
              </button>
            ))}
          </div>

          <div className="mb-3 flex rounded border border-zinc-800 overflow-hidden text-[11px]">
            {(
              [
                { texture: "plain", label: t("map.texturePlain") },
                { texture: "sport", label: t("map.textureSport") },
              ] as { texture: MapTexture; label: string }[]
            ).map((option) => (
              <button
                key={option.texture}
                type="button"
                onClick={() => update({ texture: option.texture })}
                className={`flex-1 py-1 transition-colors ${
                  view.texture === option.texture
                    ? "bg-zinc-800 text-zinc-100"
                    : "text-zinc-500 hover:text-zinc-300"
                }`}
              >
                {option.label}
              </button>
            ))}
          </div>

          <label className="mb-3 flex items-center justify-between gap-2 text-[11px] text-zinc-400 cursor-pointer">
            {t("map.casing")}
            <input
              type="checkbox"
              checked={view.casing}
              onChange={(e) => update({ casing: e.target.checked })}
              className="h-3.5 w-3.5 accent-red-500"
            />
          </label>

          <div className="flex flex-col gap-2.5">
            {view.iso && (
              <>
                <Slider
                  label={t("map.tilt")}
                  field="tilt"
                  value={view.tilt}
                  unit="°"
                  update={update}
                />
                <Slider
                  label={t("map.spin")}
                  field="spin"
                  value={view.spin}
                  unit="°"
                  update={update}
                />
                <Slider
                  label={t("map.thickness")}
                  field="depthPct"
                  value={view.depthPct}
                  unit="%"
                  update={update}
                />
                <Slider
                  label={t("map.shadow")}
                  field="shadow"
                  value={view.shadow}
                  update={update}
                />
                <Slider
                  label={t("map.backdrop")}
                  field="backdrop"
                  value={view.backdrop}
                  update={update}
                />
              </>
            )}
            <Slider
              label={t("map.trackWidth")}
              field="width"
              value={view.width}
              step={5}
              update={update}
            />
          </div>
        </div>
      )}
    </div>
  );
}

function Slider({
  label,
  field,
  value,
  unit = "",
  step = 1,
  update,
}: {
  label: string;
  field: keyof typeof MAP_VIEW_LIMITS;
  value: number;
  unit?: string;
  step?: number;
  update: (patch: Partial<MapView>) => void;
}) {
  const [min, max] = MAP_VIEW_LIMITS[field];

  // A range input fires faster than paint and every change reprojects the map: update it at most once per frame.
  const [local, setLocal] = useState(value);
  const frame = useRef(0);
  const pending = useRef<number | null>(null);

  useEffect(() => {
    if (!frame.current) setLocal(value);
  }, [value]);

  useEffect(() => () => {
    if (frame.current) cancelAnimationFrame(frame.current);
  }, []);

  const onChange = useCallback(
    (next: number) => {
      setLocal(next);
      pending.current = next;
      if (frame.current) return;
      frame.current = requestAnimationFrame(() => {
        frame.current = 0;
        if (pending.current !== null) update({ [field]: pending.current });
      });
    },
    [field, update],
  );

  return (
    <label className="flex flex-col gap-1 text-[11px]">
      <span className="flex justify-between text-zinc-400">
        {label}
        <span className="tabular-nums text-zinc-600">
          {local}
          {unit}
        </span>
      </span>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={local}
        onChange={(e) => onChange(Number(e.target.value))}
        className="h-1 accent-red-500"
      />
    </label>
  );
}
