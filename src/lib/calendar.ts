import { unstable_noStore as noStore } from "next/cache";

export type Locale = "es" | "en";

export interface SessionSlot {
  sessionKey: number;
  name: string;
  type: string;
  dateStart: string;
  dateEnd: string | null;
}

export interface Meeting {
  meetingKey: number;
  slug: string;
  name: string;
  location: string;
  countryName: string;
  countryCode: string;
  circuitShortName: string;
  circuitKey: number;
  dateStart: string;
  dateEnd: string;
  gmtOffset: string;
  year: number;
}

export interface MeetingDetail extends Meeting {
  sessions: SessionSlot[];
}

interface RawMeeting {
  meeting_key: number;
  meeting_name: string;
  location: string;
  country_name: string;
  country_code: string;
  circuit_short_name: string;
  circuit_key: number;
  gmt_offset: string;
  date_start: string;
  date_end: string;
  year: number;
  is_cancelled: boolean;
}

interface RawSession {
  session_key: number;
  session_name: string;
  session_type: string;
  date_start: string;
  date_end: string | null;
  meeting_key: number;
  is_cancelled: boolean;
}

const OPENF1 = "https://api.openf1.org/v1";

export const CALENDAR_REVALIDATE = 21600;

export const CALENDAR_TAG = "calendar";

export function slugify(input: string): string {
  return input
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

// Not OpenF1's meeting_name: it has data errors and is English-only.
const MEETING_NAMES: Record<string, { es: string; en: string }> = {
  melbourne: { es: "GP de Australia", en: "Australian GP" },
  shanghai: { es: "GP de China", en: "Chinese GP" },
  suzuka: { es: "GP de Japón", en: "Japanese GP" },
  sakhir: { es: "GP de Baréin", en: "Bahrain GP" },
  jeddah: { es: "GP de Arabia Saudita", en: "Saudi Arabian GP" },
  "miami-gardens": { es: "GP de Miami", en: "Miami GP" },
  montreal: { es: "GP de Canadá", en: "Canadian GP" },
  "monte-carlo": { es: "GP de Mónaco", en: "Monaco GP" },
  barcelona: { es: "GP de Barcelona", en: "Barcelona GP" },
  spielberg: { es: "GP de Austria", en: "Austrian GP" },
  silverstone: { es: "GP de Gran Bretaña", en: "British GP" },
  "spa-francorchamps": { es: "GP de Bélgica", en: "Belgian GP" },
  budapest: { es: "GP de Hungría", en: "Hungarian GP" },
  zandvoort: { es: "GP de Países Bajos", en: "Dutch GP" },
  monza: { es: "GP de Italia", en: "Italian GP" },
  madrid: { es: "GP de España", en: "Spanish GP" },
  baku: { es: "GP de Azerbaiyán", en: "Azerbaijan GP" },
  "kuala-lumpur": { es: "GP de Kuala Lumpur", en: "Kuala Lumpur GP" },
  "marina-bay": { es: "GP de Singapur", en: "Singapore GP" },
  austin: { es: "GP de Estados Unidos", en: "United States GP" },
  "mexico-city": { es: "GP de Ciudad de México", en: "Mexico City GP" },
  "sao-paulo": { es: "GP de São Paulo", en: "São Paulo GP" },
  "las-vegas": { es: "GP de Las Vegas", en: "Las Vegas GP" },
  lusail: { es: "GP de Qatar", en: "Qatar GP" },
  "yas-marina": { es: "GP de Abu Dabi", en: "Abu Dhabi GP" },
};

const SESSION_LABELS: Record<string, { es: string; en: string }> = {
  "Practice 1": { es: "Práctica 1", en: "Practice 1" },
  "Practice 2": { es: "Práctica 2", en: "Practice 2" },
  "Practice 3": { es: "Práctica 3", en: "Practice 3" },
  Qualifying: { es: "Clasificación", en: "Qualifying" },
  Race: { es: "Carrera", en: "Race" },
  Sprint: { es: "Sprint", en: "Sprint" },
  "Sprint Qualifying": { es: "Clasificación Sprint", en: "Sprint Qualifying" },
  "Sprint Shootout": { es: "Sprint Shootout", en: "Sprint Shootout" },
};

// OpenF1 labels Sprint and Race both session_type "Race"; only session_name tells them apart.
export function isGrandPrix(session: SessionSlot): boolean {
  return session.name === "Race";
}

export function sessionLabel(name: string, locale: Locale): string {
  return SESSION_LABELS[name]?.[locale] ?? name;
}

export function meetingName(location: string, locale: Locale): string {
  const mapped = MEETING_NAMES[slugify(location)];
  if (mapped) return mapped[locale];
  return locale === "es" ? `GP de ${location}` : `${location} GP`;
}

export function meetingSlug(location: string, year: number): string {
  return `${slugify(location)}-${year}`;
}

const cacheOpts = {
  next: { revalidate: CALENDAR_REVALIDATE, tags: [CALENDAR_TAG] },
} as RequestInit;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const PROXY_PASSTHROUGH = ["meetings", "sessions"];

const proxyBase = () =>
  `${process.env.INTERNAL_PROXY_URL || "http://f1-prod-api:4000"}/api`;

// OpenF1 locks its REST with 401 for every live session; pinning the proxy route avoids paying that per request.
let proxyPinnedUntil = 0;
const PROXY_PIN_MS = 10 * 60 * 1000;

async function viaProxy<T>(path: string): Promise<T | null> {
  if (!PROXY_PASSTHROUGH.includes(path.split("?")[0])) return null;

  try {
    const r = await fetch(`${proxyBase()}/${path}`, cacheOpts);
    if (r.status === 404) return [] as unknown as T;
    if (!r.ok) {
      console.warn(`[calendar] proxy ${r.status} on ${path}`);
      return null;
    }
    return (await r.json()) as T;
  } catch (err) {
    console.warn(
      `[calendar] proxy unreachable on ${path} (${
        err instanceof Error ? err.message : err
      })`,
    );
    return null;
  }
}

// [] = no results (OpenF1 answers 404), null = failed. A 429 read as "no sessions" would bake empty pages into the cache.
async function openf1<T>(path: string, attempts = 4): Promise<T | null> {
  if (Date.now() < proxyPinnedUntil) {
    const pinned = await viaProxy<T>(path);
    if (pinned !== null) return pinned;
  }

  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const r = await fetch(`${OPENF1}/${path}`, cacheOpts);
      if (r.status === 404) return [] as unknown as T;
      if (r.ok) return (await r.json()) as T;

      if (r.status === 401 || r.status === 403) {
        console.warn(`[calendar] OpenF1 ${r.status} on ${path} — trying proxy`);
        proxyPinnedUntil = Date.now() + PROXY_PIN_MS;
        return viaProxy<T>(path);
      }

      if (r.status === 429 || r.status >= 500) {
        if (attempt < attempts - 1) {
          await sleep(900 * (attempt + 1) + Math.random() * 400);
          continue;
        }
      }
      console.warn(`[calendar] OpenF1 ${r.status} on ${path} — trying proxy`);
      return viaProxy<T>(path);
    } catch (err) {
      if (attempt < attempts - 1) {
        await sleep(900 * (attempt + 1) + Math.random() * 400);
        continue;
      }
      console.warn(
        `[calendar] OpenF1 unreachable on ${path} (${
          err instanceof Error ? err.message : err
        }) — trying proxy`,
      );
      return viaProxy<T>(path);
    }
  }
  return null;
}

function toMeeting(raw: RawMeeting, locale: Locale): Meeting {
  return {
    meetingKey: raw.meeting_key,
    slug: meetingSlug(raw.location, raw.year),
    name: meetingName(raw.location, locale),
    location: raw.location,
    countryName: raw.country_name,
    countryCode: raw.country_code,
    circuitShortName: raw.circuit_short_name,
    circuitKey: raw.circuit_key,
    dateStart: raw.date_start,
    dateEnd: raw.date_end,
    gmtOffset: raw.gmt_offset,
    year: raw.year,
  };
}

export async function fetchSeason(
  year: number,
  locale: Locale = "es",
): Promise<Meeting[]> {
  const raw = await openf1<RawMeeting[]>(`meetings?year=${year}`);
  // Throw rather than return []: one transient failure would cache a 404 GP page.
  if (raw === null) {
    throw new Error(`OpenF1 meetings unavailable for season ${year}`);
  }

  const bySlug = new Map<string, Meeting>();
  for (const m of raw) {
    if (m.is_cancelled) continue;
    if (!/grand prix/i.test(m.meeting_name)) continue;
    const meeting = toMeeting(m, locale);
    const seen = bySlug.get(meeting.slug);
    if (!seen || meeting.dateStart < seen.dateStart) {
      bySlug.set(meeting.slug, meeting);
    }
  }

  return Array.from(bySlug.values()).sort((a, b) =>
    a.dateStart < b.dateStart ? -1 : 1,
  );
}

export async function fetchSeasonSafe(
  year: number,
  locale: Locale = "es",
): Promise<Meeting[]> {
  try {
    return await fetchSeason(year, locale);
  } catch {
    noStore();
    return [];
  }
}

export async function currentSeasonYear(): Promise<number> {
  const raw = await openf1<RawMeeting[]>("meetings?meeting_key=latest");
  return raw?.[0]?.year ?? new Date().getUTCFullYear();
}

export async function fetchMeeting(
  slug: string,
  locale: Locale = "es",
): Promise<MeetingDetail | null> {
  const year = Number(slug.slice(-4));
  if (!Number.isFinite(year)) return null;

  const season = await fetchSeason(year, locale);
  const meeting = season.find((m) => m.slug === slug);
  if (!meeting) return null;

  const sessions = await fetchSeasonSessions(year);
  return {
    ...meeting,
    sessions: sessions.get(meeting.meetingKey) ?? [],
  };
}

// One request for the whole season: one per round trips the free tier's 30/min limit during a build.
async function fetchSeasonSessions(
  year: number,
): Promise<Map<number, SessionSlot[]>> {
  const raw = await openf1<RawSession[]>(`sessions?year=${year}`);
  if (raw === null) {
    throw new Error(`OpenF1 sessions unavailable for season ${year}`);
  }

  const byMeeting = new Map<number, SessionSlot[]>();
  for (const s of raw) {
    if (s.is_cancelled) continue;
    const slot: SessionSlot = {
      sessionKey: s.session_key,
      name: s.session_name,
      type: s.session_type,
      dateStart: s.date_start,
      dateEnd: s.date_end,
    };
    const list = byMeeting.get(s.meeting_key);
    if (list) list.push(slot);
    else byMeeting.set(s.meeting_key, [slot]);
  }

  byMeeting.forEach((list) =>
    list.sort((a, b) => (a.dateStart < b.dateStart ? -1 : 1)),
  );
  return byMeeting;
}

export function formatInTrackTime(
  iso: string,
  gmtOffset: string,
  locale: Locale,
  options: Intl.DateTimeFormatOptions,
): string {
  // OpenF1 omits the sign on positive offsets.
  const m = /^([+-]?)(\d{2}):(\d{2})/.exec(gmtOffset);
  const sign = m?.[1] === "-" ? -1 : 1;
  const offsetMinutes = m ? sign * (Number(m[2]) * 60 + Number(m[3])) : 0;

  const shifted = new Date(new Date(iso).getTime() + offsetMinutes * 60_000);
  return new Intl.DateTimeFormat(locale === "es" ? "es-ES" : "en-GB", {
    ...options,
    timeZone: "UTC",
  }).format(shifted);
}
