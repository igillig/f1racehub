"use client";

import { useEffect, useState } from "react";

interface Props {
  iso: string;
  locale?: "es" | "en";
  withDate?: boolean;
}

export default function ViewerTime({ iso, locale = "es", withDate }: Props) {
  const [text, setText] = useState<string | null>(null);

  useEffect(() => {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return;
    setText(
      new Intl.DateTimeFormat(locale === "es" ? "es-ES" : "en-GB", {
        ...(withDate ? { weekday: "short", day: "numeric", month: "short" } : {}),
        hour: "2-digit",
        minute: "2-digit",
      }).format(d),
    );
  }, [iso, locale, withDate]);

  if (!text) return null;
  return <>{text}</>;
}
