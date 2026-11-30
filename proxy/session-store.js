/**
 * SQLite-backed session archive.
 *
 * Stores complete OpenF1 sessions locally so replay can run without hitting
 * the OpenF1 API (no rate limits, works offline). One row per OpenF1 record,
 * keyed by (session_key, topic) with a numeric timestamp for window queries.
 *
 * Completeness is tracked PER TOPIC (session_topics): a session recorded from
 * a live feed may lack topics (e.g. location, which OpenF1 doesn't deliver
 * live) — those get backfilled later by the downloader's verify pass.
 */

import Database from "better-sqlite3";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DB_PATH =
  process.env.DB_PATH || path.join(__dirname, "data", "f1-sessions.db");

let db = null;

export function getDB() {
  if (db) return db;
  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
  db = new Database(DB_PATH);
  db.pragma("journal_mode = WAL");
  db.pragma("busy_timeout = 5000");
  // Flush WAL to main file every 5 min so a plain .db copy is always safe.
  setInterval(() => {
    try { db.pragma("wal_checkpoint(PASSIVE)"); } catch { /* ignore */ }
  }, 5 * 60 * 1000).unref();
  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      session_key INTEGER PRIMARY KEY,
      date_start TEXT NOT NULL,
      date_end TEXT,
      payload TEXT NOT NULL,
      complete INTEGER NOT NULL DEFAULT 0,
      downloaded_at TEXT
    );
    CREATE TABLE IF NOT EXISTS session_topics (
      session_key INTEGER NOT NULL,
      topic TEXT NOT NULL,
      row_count INTEGER NOT NULL DEFAULT 0,
      attempts INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT,
      PRIMARY KEY (session_key, topic)
    );
    CREATE TABLE IF NOT EXISTS session_events (
      session_key INTEGER NOT NULL,
      topic TEXT NOT NULL,
      ts INTEGER,
      payload TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_events_lookup
      ON session_events (session_key, topic, ts);
    -- Time windows across topics: what a recording replay reads every tick.
    CREATE INDEX IF NOT EXISTS idx_events_time
      ON session_events (session_key, ts);
    -- One row per session recorded from the live feed (rows "signalr:*" in
    -- session_events). Independent of the OpenF1 \`sessions\` table: the
    -- replay of a recording needs nothing from OpenF1.
    CREATE TABLE IF NOT EXISTS recordings (
      session_key INTEGER PRIMARY KEY,
      name TEXT,
      type TEXT,
      meeting TEXT,
      location TEXT,
      date_start TEXT,
      date_end TEXT,
      first_ts INTEGER,
      last_ts INTEGER,
      finalised_ts INTEGER,
      has_snapshot INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT
    );
    -- Last good OpenF1 REST bodies, keyed by path+query, so a restarted proxy
    -- can still answer while OpenF1 is down or locked (401 during sessions).
    -- Pruned by pruneOpenF1Cache, not by the session retention.
    CREATE TABLE IF NOT EXISTS openf1_cache (
      key TEXT PRIMARY KEY,
      pathname TEXT NOT NULL,
      body TEXT NOT NULL,
      ts INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_openf1_cache_path
      ON openf1_cache (pathname, ts DESC);
    -- Speech-to-text per team radio clip, keyed by URL so a replay loop or a
    -- restart never pays twice. Not touched by the session retention.
    CREATE TABLE IF NOT EXISTS radio_transcripts (
      url TEXT PRIMARY KEY,
      session_key INTEGER,
      driver_number INTEGER,
      utc TEXT,
      text TEXT,
      model TEXT,
      status TEXT NOT NULL DEFAULT 'ok',
      attempts INTEGER NOT NULL DEFAULT 0,
      created_at TEXT
    );
  `);
  // Added after the table shipped: an existing archive needs the columns.
  const radioCols = db
    .prepare(`PRAGMA table_info(radio_transcripts)`)
    .all()
    .map((c) => c.name);
  if (!radioCols.includes("text_en"))
    db.exec(`ALTER TABLE radio_transcripts ADD COLUMN text_en TEXT`);
  if (!radioCols.includes("text_es"))
    db.exec(`ALTER TABLE radio_transcripts ADD COLUMN text_es TEXT`);
  if (!radioCols.includes("segments"))
    db.exec(`ALTER TABLE radio_transcripts ADD COLUMN segments TEXT`);
  console.log(`[session-db] SQLite open at ${DB_PATH}`);
  return db;
}

export function getSessionMeta(sessionKey) {
  const row = getDB()
    .prepare(`SELECT * FROM sessions WHERE session_key = ?`)
    .get(sessionKey);
  if (!row) return null;
  return { ...row, payload: JSON.parse(row.payload) };
}

export function upsertSessionMeta(session) {
  getDB()
    .prepare(
      `INSERT INTO sessions (session_key, date_start, date_end, payload, complete)
       VALUES (?, ?, ?, ?, 0)
       ON CONFLICT(session_key) DO UPDATE SET
         date_start = excluded.date_start,
         date_end = excluded.date_end,
         payload = excluded.payload`,
    )
    .run(
      session.session_key,
      session.date_start,
      session.date_end || null,
      JSON.stringify(session),
    );
}

export function markComplete(sessionKey) {
  getDB()
    .prepare(
      `UPDATE sessions SET complete = 1, downloaded_at = ? WHERE session_key = ?`,
    )
    .run(new Date().toISOString(), sessionKey);
}

export function isComplete(sessionKey) {
  const row = getDB()
    .prepare(`SELECT complete FROM sessions WHERE session_key = ?`)
    .get(sessionKey);
  return row?.complete === 1;
}

// Replace all rows for one topic atomically. dateField is the row property
// holding the event timestamp (null for static topics like stints/drivers).
export function replaceTopic(sessionKey, topic, rows, dateField) {
  const database = getDB();
  const del = database.prepare(
    `DELETE FROM session_events WHERE session_key = ? AND topic = ?`,
  );
  const ins = database.prepare(
    `INSERT INTO session_events (session_key, topic, ts, payload) VALUES (?, ?, ?, ?)`,
  );
  const upsertTopic = database.prepare(
    `INSERT INTO session_topics (session_key, topic, row_count, attempts, updated_at)
     VALUES (?, ?, ?, 1, ?)
     ON CONFLICT(session_key, topic) DO UPDATE SET
       row_count = excluded.row_count,
       attempts = attempts + 1,
       updated_at = excluded.updated_at`,
  );
  database.transaction(() => {
    del.run(sessionKey, topic);
    for (const row of rows) {
      const raw = dateField ? row[dateField] : null;
      const ts = raw ? Date.parse(raw) : null;
      ins.run(sessionKey, topic, Number.isFinite(ts) ? ts : null, JSON.stringify(row));
    }
    upsertTopic.run(sessionKey, topic, rows.length, new Date().toISOString());
  })();
}

export function getTopicRows(sessionKey, topic) {
  return getDB()
    .prepare(
      `SELECT payload FROM session_events
       WHERE session_key = ? AND topic = ?
       ORDER BY ts ASC`,
    )
    .all(sessionKey, topic)
    .map((r) => JSON.parse(r.payload));
}

// Rows with start <= ts < end (Date objects or epoch ms)
export function getTopicWindow(sessionKey, topic, start, end) {
  const s = start instanceof Date ? start.getTime() : start;
  const e = end instanceof Date ? end.getTime() : end;
  return getDB()
    .prepare(
      `SELECT payload FROM session_events
       WHERE session_key = ? AND topic = ? AND ts >= ? AND ts < ?
       ORDER BY ts ASC`,
    )
    .all(sessionKey, topic, s, e)
    .map((r) => JSON.parse(r.payload));
}

// Time coverage of a topic: {min, max, count} in epoch ms (min/max null if empty)
export function getTopicTimeBounds(sessionKey, topic) {
  return getDB()
    .prepare(
      `SELECT MIN(ts) AS min, MAX(ts) AS max, COUNT(*) AS count
       FROM session_events
       WHERE session_key = ? AND topic = ? AND ts IS NOT NULL`,
    )
    .get(sessionKey, topic);
}

// Topic status rows for a session: [{topic, row_count, attempts, updated_at}]
export function getTopicStatus(sessionKey) {
  return getDB()
    .prepare(`SELECT * FROM session_topics WHERE session_key = ?`)
    .all(sessionKey);
}

/** Drops a session's OpenF1 archive. Its live recording has its own retention. */
export function deleteSession(sessionKey) {
  const database = getDB();
  database.transaction(() => {
    database
      .prepare(
        `DELETE FROM session_events WHERE session_key = ? AND topic NOT LIKE 'signalr:%'`,
      )
      .run(sessionKey);
    database
      .prepare(`DELETE FROM session_topics WHERE session_key = ?`)
      .run(sessionKey);
    database
      .prepare(`DELETE FROM sessions WHERE session_key = ?`)
      .run(sessionKey);
  })();
}

// Newest first
export function listSessions() {
  return getDB()
    .prepare(`SELECT * FROM sessions ORDER BY date_start DESC`)
    .all()
    .map((r) => ({ ...r, payload: JSON.parse(r.payload) }));
}

// Keep the `keep` newest complete sessions; drop older complete ones and any
// stale incomplete leftovers (aborted downloads from a previous run).
export function pruneSessions(keep = 3) {
  const sessions = listSessions();
  const complete = sessions.filter((s) => s.complete === 1);
  const toDelete = [
    ...complete.slice(keep),
    // incomplete rows older than the newest complete one are zombies
    ...sessions.filter(
      (s) =>
        s.complete !== 1 &&
        complete.length > 0 &&
        s.date_start < complete[0].date_start,
    ),
  ];
  for (const s of toDelete) {
    console.log(
      `[session-db] Pruning session ${s.session_key} (${s.payload.session_name} ${s.payload.location}, ${s.date_start?.slice(0, 10)})`,
    );
    deleteSession(s.session_key);
  }
  if (toDelete.length > 0) getDB().exec("VACUUM");
  return toDelete.length;
}

// Newest complete session meta, or null
export function newestCompleteSession() {
  const sessions = listSessions();
  return sessions.find((s) => s.complete === 1) || null;
}

// ── Live feed recordings ──────────────────────────────────────────────────────
// Every SignalR message, as received, in session_events under "signalr:<Topic>",
// plus the whole Subscribe snapshot under "signalr:__snapshot" on every
// connect. Replaying = apply a snapshot, then the deltas after it, in order.

const RECORDING_PREFIX = "signalr:";
const SNAPSHOT_TOPIC = `${RECORDING_PREFIX}__snapshot`;
const FLUSH_INTERVAL_MS = 2000;

// Written in batches: one transaction every couple of seconds instead of a
// synchronous INSERT per message on the thread that feeds every viewer.
let pendingEvents = [];
let flushTimer = null;

const stmtCache = new Map();
function stmt(sql) {
  let s = stmtCache.get(sql);
  if (!s) {
    s = getDB().prepare(sql);
    stmtCache.set(sql, s);
  }
  return s;
}

export function queueSignalREvent(sessionKey, topic, ts, payload) {
  pendingEvents.push([sessionKey, `${RECORDING_PREFIX}${topic}`, ts, payload]);
  if (!flushTimer) {
    flushTimer = setTimeout(flushSignalREvents, FLUSH_INTERVAL_MS);
    flushTimer.unref?.();
  }
}

/** Write everything queued. Called by the timer, on stop and on shutdown. */
export function flushSignalREvents() {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (pendingEvents.length === 0) return 0;
  const batch = pendingEvents;
  pendingEvents = [];
  const insert = stmt(
    `INSERT INTO session_events (session_key, topic, ts, payload) VALUES (?, ?, ?, ?)`,
  );
  const touch = stmt(
    `UPDATE recordings SET last_ts = MAX(COALESCE(last_ts, 0), ?),
       first_ts = COALESCE(first_ts, ?) WHERE session_key = ?`,
  );
  const lastTs = new Map();
  getDB().transaction(() => {
    for (const row of batch) {
      insert.run(...row);
      lastTs.set(row[0], { first: lastTs.get(row[0])?.first ?? row[2], last: row[2] });
    }
    for (const [key, { first, last }] of lastTs) touch.run(last, first, key);
  })();
  return batch.length;
}

/** `meta` = sessionInfoMeta() of the feed's SessionInfo (recordings.js). */
export function upsertRecording(sessionKey, meta) {
  stmt(
    `INSERT INTO recordings (session_key, name, type, meeting, location, date_start, date_end, updated_at)
     VALUES (@key, @name, @type, @meeting, @location, @date_start, @date_end, @now)
     ON CONFLICT(session_key) DO UPDATE SET
       name = COALESCE(excluded.name, name),
       type = COALESCE(excluded.type, type),
       meeting = COALESCE(excluded.meeting, meeting),
       location = COALESCE(excluded.location, location),
       date_start = COALESCE(excluded.date_start, date_start),
       date_end = COALESCE(excluded.date_end, date_end),
       updated_at = excluded.updated_at`,
  ).run({
    key: sessionKey,
    name: meta.name ?? null,
    type: meta.type ?? null,
    meeting: meta.meeting ?? null,
    location: meta.location ?? null,
    date_start: meta.date_start ?? null,
    date_end: meta.date_end ?? null,
    now: new Date().toISOString(),
  });
}

export function setRecordingBounds(sessionKey, firstTs, lastTs, finalisedTs) {
  stmt(
    `UPDATE recordings SET first_ts = ?, last_ts = MAX(COALESCE(last_ts, 0), ?),
       finalised_ts = COALESCE(finalised_ts, ?) WHERE session_key = ?`,
  ).run(firstTs, lastTs, finalisedTs, sessionKey);
}

export function markRecordingSnapshot(sessionKey) {
  stmt(`UPDATE recordings SET has_snapshot = 1 WHERE session_key = ?`).run(sessionKey);
}

export function markRecordingFinalised(sessionKey, ts) {
  stmt(
    `UPDATE recordings SET finalised_ts = COALESCE(finalised_ts, ?) WHERE session_key = ?`,
  ).run(ts, sessionKey);
}

export function getRecording(sessionKey) {
  return stmt(`SELECT * FROM recordings WHERE session_key = ?`).get(sessionKey) ?? null;
}

/**
 * Drop what was recorded more than `graceMs` after each session was finalised
 * (heartbeats and reconnect snapshots of a session the feed kept serving).
 * The live client no longer records those; this cleans up recordings made
 * before it stopped. Returns the number of rows deleted.
 */
export function trimRecordingTails(graceMs) {
  const database = getDB();
  let deleted = 0;
  for (const rec of listRecordings()) {
    if (rec.finalised_ts == null) continue;
    const cutoff = rec.finalised_ts + graceMs;
    if ((rec.last_ts ?? 0) <= cutoff) continue;
    database.transaction(() => {
      deleted += database
        .prepare(
          `DELETE FROM session_events
           WHERE session_key = ? AND topic LIKE 'signalr:%' AND ts > ?`,
        )
        .run(rec.session_key, cutoff).changes;
      database
        .prepare(
          `UPDATE recordings SET last_ts = (
             SELECT MAX(ts) FROM session_events
             WHERE session_key = ? AND topic LIKE 'signalr:%')
           WHERE session_key = ?`,
        )
        .run(rec.session_key, rec.session_key);
    })();
  }
  return deleted;
}

/** Newest first. */
export function listRecordings() {
  return stmt(`SELECT * FROM recordings ORDER BY date_start DESC`).all();
}

/**
 * Recordings a replay could start from, newest first: they have a snapshot,
 * actually went green, and are over (finalised, or silent for 30 min).
 * signalr-replay.js still checks each one has a playable window.
 */
export function usableRecordings(now = Date.now()) {
  return listRecordings().filter((rec) => {
    if (!rec.has_snapshot) return false;
    const over = rec.finalised_ts != null || (rec.last_ts ?? 0) < now - 30 * 60_000;
    if (!over) return false;
    return firstStatusTs(rec.session_key, "Started") != null;
  });
}

/** Recorded rows with fromTs < ts <= toTs, in arrival order. */
export function getRecordingWindow(sessionKey, fromTs, toTs) {
  return stmt(
    `SELECT topic, ts, payload FROM session_events
     WHERE session_key = ? AND ts > ? AND ts <= ? AND topic LIKE 'signalr:%'
     ORDER BY ts, rowid`,
  )
    .all(sessionKey, fromTs, toTs)
    .map((r) => ({
      topic: r.topic.slice(RECORDING_PREFIX.length),
      ts: r.ts,
      data: JSON.parse(r.payload),
    }));
}

/** The newest snapshot recorded at or before `ts`, or null. */
export function getRecordingSnapshot(sessionKey, ts = Number.MAX_SAFE_INTEGER) {
  const row = stmt(
    `SELECT ts, payload FROM session_events
     WHERE session_key = ? AND topic = ? AND ts <= ?
     ORDER BY ts DESC LIMIT 1`,
  ).get(sessionKey, SNAPSHOT_TOPIC, ts);
  return row ? { ts: row.ts, data: JSON.parse(row.payload) } : null;
}

/** The oldest snapshot recorded at or after `ts`, or null. */
export function getFirstRecordingSnapshotAfter(sessionKey, ts) {
  const row = stmt(
    `SELECT ts, payload FROM session_events
     WHERE session_key = ? AND topic = ? AND ts >= ?
     ORDER BY ts LIMIT 1`,
  ).get(sessionKey, SNAPSHOT_TOPIC, ts);
  return row ? { ts: row.ts, data: JSON.parse(row.payload) } : null;
}

/** When SessionData first reported `status` (e.g. "Started"), or null. */
export function firstStatusTs(sessionKey, status) {
  const row = stmt(
    `SELECT ts FROM session_events
     WHERE session_key = ? AND topic = 'signalr:SessionData' AND payload LIKE ?
     ORDER BY ts LIMIT 1`,
  ).get(sessionKey, `%"SessionStatus":"${status}"%`);
  return row?.ts ?? null;
}

/** Session keys with recorded rows but no snapshot (recorded before it was kept). */
export function recordingsWithoutSnapshot() {
  return stmt(
    `SELECT session_key, MIN(ts) AS first_ts, MAX(ts) AS last_ts
     FROM session_events WHERE topic LIKE 'signalr:%'
     GROUP BY session_key
     HAVING SUM(topic = '${SNAPSHOT_TOPIC}') = 0`,
  ).all();
}

/** Every recorded payload of one topic for a session, oldest first. */
export function getRecordedTopic(sessionKey, topic) {
  return stmt(
    `SELECT ts, payload FROM session_events
     WHERE session_key = ? AND topic = ? ORDER BY ts, rowid`,
  )
    .all(sessionKey, `${RECORDING_PREFIX}${topic}`)
    .map((r) => ({ ts: r.ts, data: JSON.parse(r.payload) }));
}

export function insertRecordedRow(sessionKey, topic, ts, data) {
  stmt(
    `INSERT INTO session_events (session_key, topic, ts, payload) VALUES (?, ?, ?, ?)`,
  ).run(sessionKey, `${RECORDING_PREFIX}${topic}`, ts, JSON.stringify(data));
}

/** Keep the `keep` newest recordings (a full race weekend by default). */
export function pruneRecordings(keep = 6) {
  const doomed = listRecordings().slice(keep);
  const database = getDB();
  for (const rec of doomed) {
    console.log(
      `[session-db] Pruning recording ${rec.session_key} (${rec.name ?? "?"} ${rec.location ?? ""}, ${rec.date_start?.slice(0, 10) ?? "?"})`,
    );
    database.transaction(() => {
      database
        .prepare(`DELETE FROM session_events WHERE session_key = ? AND topic LIKE 'signalr:%'`)
        .run(rec.session_key);
      database.prepare(`DELETE FROM recordings WHERE session_key = ?`).run(rec.session_key);
    })();
  }
  return doomed.length;
}

// ── Team radio transcripts ────────────────────────────────────────────────────
// One row per clip URL. `status`: ok (text available), empty (no speech in the
// clip), failed (transcription gave up — `attempts` stops the retry loop).
// `text` is the verbatim transcript in whatever language was spoken; text_en /
// text_es are the two renderings the UI picks from by viewer language.

export function getRadioTranscript(url) {
  return (
    getDB()
      .prepare(`SELECT * FROM radio_transcripts WHERE url = ?`)
      .get(url) || null
  );
}

export function saveRadioTranscript({
  url,
  sessionKey = null,
  driverNumber = null,
  utc = null,
  text = "",
  textEn = null,
  textEs = null,
  segments = null,
  model = null,
  status = "ok",
  attempts = 1,
}) {
  getDB()
    .prepare(
      `INSERT INTO radio_transcripts
         (url, session_key, driver_number, utc, text, text_en, text_es,
          segments, model, status, attempts, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(url) DO UPDATE SET
         session_key = excluded.session_key,
         driver_number = excluded.driver_number,
         utc = excluded.utc,
         text = excluded.text,
         -- A translation pass that failed must not wipe one we already have.
         text_en = COALESCE(excluded.text_en, radio_transcripts.text_en),
         text_es = COALESCE(excluded.text_es, radio_transcripts.text_es),
         segments = COALESCE(excluded.segments, radio_transcripts.segments),
         model = excluded.model,
         status = excluded.status,
         attempts = radio_transcripts.attempts + excluded.attempts,
         created_at = excluded.created_at`,
    )
    .run(
      url,
      sessionKey,
      driverNumber,
      utc,
      text,
      textEn,
      textEs,
      segments ? JSON.stringify(segments) : null,
      model,
      status,
      attempts,
      new Date().toISOString(),
    );
}

export function countRadioTranscripts() {
  return (
    getDB()
      .prepare(
        `SELECT
           COUNT(*) AS total,
           SUM(status = 'ok') AS ok,
           SUM(status = 'empty') AS empty,
           SUM(status = 'failed') AS failed,
           SUM(status = 'ok' AND text_en IS NOT NULL AND text_es IS NOT NULL)
             AS translated
         FROM radio_transcripts`,
      )
      .get() || { total: 0, ok: 0, empty: 0, failed: 0, translated: 0 }
  );
}

// ── OpenF1 REST fallback cache ────────────────────────────────────────────────
// The landing's sessions query carries a date filter (`date_start>=<yesterday>`)
// so its key rolls over every midnight. Exact-key hits are preferred, but for
// endpoints the client re-filters by date anyway (sessions, meetings) the newest
// stored body of the same endpoint is a valid fallback: it is a superset shifted
// by a day, and the client drops anything already finished.

const OPENF1_CACHE_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

export function readOpenF1Cache(key) {
  const row = getDB()
    .prepare(`SELECT body, ts FROM openf1_cache WHERE key = ?`)
    .get(key);
  return row || null;
}

/** Newest stored body for an endpoint, whatever its query string was. */
export function readOpenF1CacheNewestForPath(pathname) {
  const row = getDB()
    .prepare(
      `SELECT body, ts FROM openf1_cache WHERE pathname = ?
       ORDER BY ts DESC LIMIT 1`,
    )
    .get(pathname);
  return row || null;
}

export function writeOpenF1Cache(key, pathname, body) {
  getDB()
    .prepare(
      `INSERT INTO openf1_cache (key, pathname, body, ts) VALUES (?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET body = excluded.body, ts = excluded.ts`,
    )
    .run(key, pathname, body, Date.now());
}

/** Drops rows older than two weeks so the daily sessions key can't pile up. */
export function pruneOpenF1Cache() {
  const cutoff = Date.now() - OPENF1_CACHE_MAX_AGE_MS;
  return getDB()
    .prepare(`DELETE FROM openf1_cache WHERE ts < ?`)
    .run(cutoff).changes;
}
