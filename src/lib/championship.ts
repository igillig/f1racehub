export interface DriverStanding {
  position: number;
  positionStart: number;
  driverNumber: number;
  points: number;
  pointsStart: number;
  firstName: string;
  lastName: string;
  fullName: string;
  acronym: string;
  teamName: string;
  teamColour: string;
  headshotUrl: string | null;
}

export interface TeamStanding {
  position: number;
  positionStart: number;
  teamName: string;
  points: number;
  pointsStart: number;
  teamColour: string;
}

export interface ChampionshipSnapshot {
  drivers: DriverStanding[];
  teams: TeamStanding[];
  meetingName: string | null;
  year: number | null;
}

interface RawStanding {
  meeting_key: number;
  session_key: number;
  driver_number?: number;
  team_name?: string;
  position_start: number;
  position_current: number;
  points_start: number;
  points_current: number;
}

interface RawDriver {
  driver_number: number;
  first_name: string;
  last_name: string;
  full_name: string;
  name_acronym: string;
  team_name: string;
  team_colour: string | null;
  headshot_url: string | null;
}

interface RawMeeting {
  meeting_key: number;
  meeting_name: string;
  date_start?: string;
  year?: number;
}

const OPENF1 = "https://api.openf1.org/v1";

export const STANDINGS_REVALIDATE = 3600;

export const STANDINGS_TAG = "standings";

const isServer = typeof window === "undefined";

// The rewrite only exists for the browser; on the server, call the proxy container directly.
const proxyBase = () =>
  isServer
    ? `${process.env.INTERNAL_PROXY_URL || "http://f1-prod-api:4000"}/api`
    : "/api/proxy/api";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const cacheOpts = {
  next: { revalidate: STANDINGS_REVALIDATE, tags: [STANDINGS_TAG] },
} as RequestInit;

function createFetcher() {
  let preferProxy = false;

  const viaProxy = async <T,>(path: string): Promise<T> => {
    const r = await fetch(`${proxyBase()}/${path}`, cacheOpts);
    if (r.status === 404) return [] as unknown as T;
    if (!r.ok) throw new Error(`proxy ${r.status}`);
    return (await r.json()) as T;
  };

  return async function fetchJSON<T>(path: string, retries = 2): Promise<T> {
    if (preferProxy) return viaProxy<T>(path);
    for (let attempt = 0; ; attempt++) {
      try {
        const r = await fetch(`${OPENF1}/${path}`, cacheOpts);
        if (r.status === 429 && attempt < retries) {
          await sleep(700 * (attempt + 1));
          continue;
        }
        if (r.status === 404) return [] as unknown as T;
        if (r.status === 503 || r.status === 401 || r.status === 403) {
          preferProxy = true;
          return viaProxy<T>(path);
        }
        if (!r.ok) throw new Error(`${r.status}`);
        return (await r.json()) as T;
      } catch (err) {
        if (attempt < retries) {
          await sleep(700 * (attempt + 1));
          continue;
        }
        try {
          return await viaProxy<T>(path);
        } catch {
          throw err;
        }
      }
    }
  };
}

export async function fetchChampionship(): Promise<ChampionshipSnapshot | null> {
  const fetchJSON = createFetcher();
  try {
    const rawMeetings = await fetchJSON<RawMeeting[]>(
      "meetings?meeting_key=latest",
    );
    let meeting: RawMeeting | undefined = rawMeetings[0];
    let rawDrivers = await fetchJSON<RawStanding[]>(
      "championship_drivers?meeting_key=latest",
    );

    // During a GP weekend `latest` has no standings yet: walk back to the last scored meeting.
    if (rawDrivers.length === 0 && meeting?.date_start) {
      const seasonYear =
        meeting.year ?? new Date(meeting.date_start).getFullYear();
      const season = await fetchJSON<RawMeeting[]>(
        `meetings?year=${seasonYear}`,
      );
      const previous = season
        .filter(
          (m) =>
            m.meeting_key !== meeting!.meeting_key &&
            m.date_start &&
            m.date_start < meeting!.date_start!,
        )
        .sort((a, b) => (a.date_start! < b.date_start! ? 1 : -1))
        .slice(0, 3);
      for (const m of previous) {
        rawDrivers = await fetchJSON<RawStanding[]>(
          `championship_drivers?meeting_key=${m.meeting_key}`,
        );
        if (rawDrivers.length > 0) {
          meeting = m;
          break;
        }
      }
    }
    if (rawDrivers.length === 0 || !meeting) return null;

    const rawTeams = await fetchJSON<RawStanding[]>(
      `championship_teams?meeting_key=${meeting.meeting_key}`,
    );
    const rawInfo = await fetchJSON<RawDriver[]>(
      `drivers?meeting_key=${meeting.meeting_key}`,
    );

    // Sprint + Race return one row per driver per session: keep the latest session's.
    const latestSession = (rows: RawStanding[]) => {
      if (rows.length === 0) return rows;
      const max = Math.max(...rows.map((r) => r.session_key));
      return rows.filter((r) => r.session_key === max);
    };
    const driverRows = latestSession(rawDrivers);
    const teamRows = latestSession(rawTeams);

    const infoByNumber = new Map<number, RawDriver>();
    for (const d of rawInfo) {
      if (!infoByNumber.has(d.driver_number)) {
        infoByNumber.set(d.driver_number, d);
      }
    }

    // A driver who sat out the last GP isn't in its entry list: take their latest entry of the season.
    const missing = driverRows
      .map((r) => r.driver_number!)
      .filter((n) => n != null && !infoByNumber.has(n));
    if (missing.length > 0) {
      try {
        const year = meeting.year ?? new Date(meeting.date_start ?? Date.now()).getFullYear();
        const season = await fetchJSON<RawMeeting[]>(`meetings?year=${year}`);
        const firstKey = Math.min(...season.map((m) => m.meeting_key));
        if (Number.isFinite(firstKey)) {
          for (const n of missing) {
            const rows = await fetchJSON<RawDriver[]>(
              `drivers?driver_number=${n}&meeting_key>=${firstKey}`,
            );
            const last = rows[rows.length - 1];
            if (last) infoByNumber.set(n, last);
          }
        }
      } catch {
        // Missing names fall back to "#<number>".
      }
    }

    const colourByTeam = new Map<string, string>();
    for (const d of rawInfo) {
      if (d.team_name && d.team_colour && !colourByTeam.has(d.team_name)) {
        colourByTeam.set(d.team_name, d.team_colour);
      }
    }

    const drivers: DriverStanding[] = driverRows
      .map((s) => {
        const info = infoByNumber.get(s.driver_number!);
        return {
          position: s.position_current,
          positionStart: s.position_start,
          driverNumber: s.driver_number!,
          points: s.points_current,
          pointsStart: s.points_start,
          firstName: info?.first_name ?? "",
          lastName: info?.last_name ?? "",
          fullName: info?.full_name ?? `#${s.driver_number}`,
          acronym: info?.name_acronym ?? "",
          teamName: info?.team_name ?? "",
          teamColour: info?.team_colour ?? "9C9FA2",
          headshotUrl: info?.headshot_url ?? null,
        };
      })
      .sort((a, b) => a.position - b.position);

    const teams: TeamStanding[] = teamRows
      .map((s) => ({
        position: s.position_current,
        positionStart: s.position_start,
        teamName: s.team_name!,
        points: s.points_current,
        pointsStart: s.points_start,
        teamColour: colourByTeam.get(s.team_name!) ?? "9C9FA2",
      }))
      .sort((a, b) => a.position - b.position);

    const year = meeting.year
      ? meeting.year
      : meeting.date_start
        ? new Date(meeting.date_start).getFullYear()
        : null;

    return {
      drivers,
      teams,
      meetingName: meeting.meeting_name ?? null,
      year,
    };
  } catch {
    return null;
  }
}
