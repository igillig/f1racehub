import { offsetToMs, feedDateToMs } from "./signalr-processor.js";

// Row metadata for the recordings table, from the feed's SessionInfo (dates are circuit-local).
export function sessionInfoMeta(info) {
  if (!info) return {};
  const offsetMs = offsetToMs(info.GmtOffset);
  const iso = (naive) => {
    const ms = feedDateToMs(naive, offsetMs);
    return ms == null ? null : new Date(ms).toISOString();
  };
  return {
    name: info.Name ?? info.Type ?? null,
    type: info.Type ?? null,
    meeting: info.Meeting?.Name ?? null,
    location: info.Meeting?.Location ?? null,
    date_start: iso(info.StartDate),
    date_end: iso(info.EndDate),
  };
}
