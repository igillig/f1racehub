// F1's static live-timing archive: the full feed of every finished session, in the same shape the live
// client records. Once a session is archived there, it replaces whatever was recorded live.
import { getFeedToken } from "./f1-auth.js";
import * as store from "./session-store.js";
import { sessionInfoMeta } from "./recordings.js";
import { toUtcISO } from "./state-utils.js";
import { SUBSCRIBE_TOPICS } from "./signalr-client.js";

const TAG = "[archive]";
const BASE = "https://livetiming.formula1.com/static";
// What the server sends when a stream opens is the session's starting state: it becomes the snapshot.
const SNAPSHOT_WINDOW_MS = 60_000;
const RETRY_AFTER_MS = 6 * 60 * 60_000;
const FETCH_TIMEOUT_MS = 120_000;

let syncing = false;
let lastSync = null;
const failedAt = new Map();

async function authHeaders() {
  const token = await getFeedToken();
  if (!token?.subscriptionToken) return null;
  return { Authorization: `Bearer ${token.subscriptionToken}`, "User-Agent": "BestHTTP" };
}

async function fetchText(path, headers) {
  const res = await fetch(`${BASE}/${path}`, {
    headers,
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (res.status === 404 || res.status === 403) return null;
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
  return (await res.text()).replace(/^﻿/, "");
}

async function fetchJSON(path, headers) {
  const text = await fetchText(path, headers);
  return text == null ? null : JSON.parse(text);
}

// Lines are "HH:MM:SS.mmm<json>", offsets from the moment the stream opened.
function parseStream(text) {
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^(\d+):(\d\d):(\d\d)\.(\d{3})(.*)$/.exec(line);
    if (!m || !m[5]) continue;
    try {
      const offset = ((+m[1] * 60 + +m[2]) * 60 + +m[3]) * 1000 + +m[4];
      out.push({ offset, data: JSON.parse(m[5]) });
    } catch {
    }
  }
  return out;
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

// Heartbeat carries the server's clock: its Utc minus its offset is when the stream opened.
function streamOrigin(heartbeat) {
  const samples = heartbeat
    .map((h) => Date.parse(toUtcISO(h.data?.Utc) ?? "") - h.offset)
    .filter(Number.isFinite);
  return samples.length ? median(samples) : null;
}

function statusUtc(sessionData, status) {
  for (const { data } of sessionData) {
    const series = data?.StatusSeries;
    if (!series) continue;
    for (const entry of Array.isArray(series) ? series : Object.values(series)) {
      if (entry?.SessionStatus !== status) continue;
      const ms = Date.parse(toUtcISO(entry.Utc) ?? "");
      if (Number.isFinite(ms)) return ms;
    }
  }
  return null;
}

export async function importSession(session, headers) {
  const index = await fetchJSON(`${session.Path}Index.json`, headers);
  if (!index?.Feeds) throw new Error("no feed index");
  const topics = SUBSCRIBE_TOPICS.filter((t) => index.Feeds[t]);

  const streams = {};
  for (const topic of new Set([...topics, "Heartbeat"])) {
    const feed = index.Feeds[topic];
    if (!feed?.StreamPath) continue;
    const text = await fetchText(`${session.Path}${feed.StreamPath}`, headers);
    if (text) streams[topic] = parseStream(text);
  }

  const origin = streamOrigin(streams.Heartbeat ?? []);
  if (origin == null) throw new Error("no Heartbeat to anchor the stream");
  if (!streams["Position.z"]?.length) throw new Error("no Position.z (subscription token?)");

  const snapshot = {};
  const rows = [];
  for (const [topic, lines] of Object.entries(streams)) {
    lines.forEach((line, i) => {
      if (i === 0 && line.offset <= SNAPSHOT_WINDOW_MS) snapshot[topic] = line.data;
      else rows.push([origin + line.offset, topic, JSON.stringify(line.data)]);
    });
  }
  // Names, teams and colours never change during a session, so the end-of-session keyframe is safe.
  for (const topic of ["SessionInfo", "DriverList"]) {
    if (snapshot[topic] || !index.Feeds[topic]?.KeyFramePath) continue;
    const keyframe = await fetchJSON(`${session.Path}${index.Feeds[topic].KeyFramePath}`, headers);
    if (keyframe) snapshot[topic] = keyframe;
  }
  if (!snapshot.SessionInfo) throw new Error("no SessionInfo");
  rows.sort((a, b) => a[0] - b[0]);

  const finalised = statusUtc(streams.SessionData ?? [], "Finalised");
  const writeStart = Date.now();
  store.replaceRecording(session.Key, {
    meta: sessionInfoMeta(snapshot.SessionInfo),
    snapshot: JSON.stringify(snapshot),
    snapshotTs: origin,
    rows,
    lastTs: rows.length ? rows[rows.length - 1][0] : origin,
    finalisedTs: finalised,
  });
  return { rows: rows.length, writeMs: Date.now() - writeStart };
}

async function seasonSessions(year, headers) {
  const index = await fetchJSON(`${year}/Index.json`, headers);
  const sessions = [];
  for (const meeting of index?.Meetings ?? []) {
    for (const s of meeting.Sessions ?? []) {
      if (!s.Path) continue;
      const offsetMs = parseGmtOffset(s.GmtOffset);
      const start = Date.parse(`${s.StartDate}Z`) - offsetMs;
      sessions.push({ ...s, meeting: meeting.Name, startMs: start });
    }
  }
  return sessions;
}

function parseGmtOffset(value) {
  const m = /^(-)?(\d+):(\d\d)/.exec(value ?? "");
  if (!m) return 0;
  return (m[1] ? -1 : 1) * (+m[2] * 60 + +m[3]) * 60_000;
}

function label(s) {
  return `${s.Key} (${s.meeting} ${s.Name})`;
}

// Brings every archived session inside the retention window into the store. One at a time, and it
// stops as soon as shouldStop() says a live session is on air: each import holds the database.
export async function syncStaticArchive({ retentionMs, shouldStop = () => false, onImported, force = false } = {}) {
  if (syncing) return null;
  syncing = true;
  const result = { checked: 0, imported: 0, failed: 0, stopped: false };
  try {
    const headers = await authHeaders();
    if (!headers) {
      result.error = "no subscription token";
      return result;
    }
    const now = Date.now();
    const thisYear = new Date(now).getUTCFullYear();
    const candidates = [];
    for (const year of [thisYear - 1, thisYear]) {
      for (const s of await seasonSessions(year, headers)) {
        if (s.startMs < now - retentionMs || s.startMs > now) continue;
        candidates.push(s);
      }
    }
    candidates.sort((a, b) => b.startMs - a.startMs);
    const recorded = new Map(store.listRecordings().map((r) => [r.session_key, r]));

    for (const s of candidates) {
      if (shouldStop()) {
        result.stopped = true;
        break;
      }
      result.checked++;
      if (recorded.get(s.Key)?.source === "archive") continue;
      if (!force && now - (failedAt.get(s.Key) ?? 0) < RETRY_AFTER_MS) continue;
      try {
        const status = await fetchJSON(`${s.Path}ArchiveStatus.json`, headers);
        if (status?.Status !== "Complete") continue;
        const started = Date.now();
        const { rows, writeMs } = await importSession(s, headers);
        failedAt.delete(s.Key);
        result.imported++;
        console.log(
          `${TAG} ${label(s)}: imported ${rows} rows in ${((Date.now() - started) / 1000).toFixed(1)}s (write ${writeMs} ms)`,
        );
        onImported?.(s.Key);
      } catch (err) {
        failedAt.set(s.Key, Date.now());
        result.failed++;
        console.warn(`${TAG} ${label(s)}: import failed — ${err.message}`);
      }
    }
    return result;
  } catch (err) {
    result.error = err.message;
    console.warn(`${TAG} Sync failed: ${err.message}`);
    return result;
  } finally {
    syncing = false;
    lastSync = { at: new Date().toISOString(), ...result };
  }
}

export async function importSessionByKey(key) {
  const headers = await authHeaders();
  if (!headers) throw new Error("no subscription token");
  const thisYear = new Date().getUTCFullYear();
  for (let year = thisYear; year >= thisYear - 5; year--) {
    const session = (await seasonSessions(year, headers)).find((s) => s.Key === key);
    if (!session) continue;
    const { rows, writeMs } = await importSession(session, headers);
    console.log(`${TAG} ${label(session)}: imported ${rows} rows (write ${writeMs} ms)`);
    return session;
  }
  throw new Error(`session ${key} not in the archive of the last 6 seasons`);
}

export function archiveSyncStatus() {
  return { running: syncing, last: lastSync };
}
