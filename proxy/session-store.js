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
  // Flush the WAL every 5 min so a plain .db copy is always safe.
  setInterval(() => {
    try { db.pragma("wal_checkpoint(PASSIVE)"); } catch { }
  }, 5 * 60 * 1000).unref();
  db.exec(`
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
    -- session_events).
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
    -- Pruned by pruneOpenF1Cache, not by the recording retention.
    CREATE TABLE IF NOT EXISTS openf1_cache (
      key TEXT PRIMARY KEY,
      pathname TEXT NOT NULL,
      body TEXT NOT NULL,
      ts INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_openf1_cache_path
      ON openf1_cache (pathname, ts DESC);
    -- Speech-to-text per team radio clip, keyed by URL so a replay loop or a
    -- restart never pays twice. Not touched by the recording retention.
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
  const recordingCols = db
    .prepare(`PRAGMA table_info(recordings)`)
    .all()
    .map((c) => c.name);
  // 'live' = recorded from the feed, 'archive' = replaced by F1's static archive.
  if (!recordingCols.includes("source"))
    db.exec(`ALTER TABLE recordings ADD COLUMN source TEXT NOT NULL DEFAULT 'live'`);
  dropOpenF1Archive(db);
  console.log(`[session-db] SQLite open at ${DB_PATH}`);
  return db;
}

// Databases from before the replay ran only on feed recordings still hold the OpenF1 session archive.
function dropOpenF1Archive(database) {
  const legacy = database
    .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sessions'`)
    .get();
  if (!legacy) return;
  const rows = database
    .prepare(`DELETE FROM session_events WHERE topic NOT LIKE 'signalr:%'`)
    .run().changes;
  database.exec(`DROP TABLE sessions; DROP TABLE IF EXISTS session_topics;`);
  database.exec("VACUUM");
  database.pragma("wal_checkpoint(TRUNCATE)");
  console.log(`[session-db] Dropped the OpenF1 session archive (${rows} rows)`);
}

const RECORDING_PREFIX = "signalr:";
const SNAPSHOT_TOPIC = `${RECORDING_PREFIX}__snapshot`;
const FLUSH_INTERVAL_MS = 2000;

// Batched into one transaction every couple of seconds, off the path that feeds every viewer.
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

export function listRecordings() {
  return stmt(`SELECT * FROM recordings ORDER BY date_start DESC`).all();
}

export function usableRecordings(now = Date.now()) {
  return listRecordings().filter((rec) => {
    if (!rec.has_snapshot) return false;
    const over = rec.finalised_ts != null || (rec.last_ts ?? 0) < now - 30 * 60_000;
    if (!over) return false;
    return firstStatusTs(rec.session_key, "Started") != null;
  });
}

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

export function getRecordingSnapshot(sessionKey, ts = Number.MAX_SAFE_INTEGER) {
  const row = stmt(
    `SELECT ts, payload FROM session_events
     WHERE session_key = ? AND topic = ? AND ts <= ?
     ORDER BY ts DESC LIMIT 1`,
  ).get(sessionKey, SNAPSHOT_TOPIC, ts);
  return row ? { ts: row.ts, data: JSON.parse(row.payload) } : null;
}

export function getFirstRecordingSnapshotAfter(sessionKey, ts) {
  const row = stmt(
    `SELECT ts, payload FROM session_events
     WHERE session_key = ? AND topic = ? AND ts >= ?
     ORDER BY ts LIMIT 1`,
  ).get(sessionKey, SNAPSHOT_TOPIC, ts);
  return row ? { ts: row.ts, data: JSON.parse(row.payload) } : null;
}

export function firstStatusTs(sessionKey, status) {
  const row = stmt(
    `SELECT ts FROM session_events
     WHERE session_key = ? AND topic = 'signalr:SessionData' AND payload LIKE ?
     ORDER BY ts LIMIT 1`,
  ).get(sessionKey, `%"SessionStatus":"${status}"%`);
  return row?.ts ?? null;
}

export function getRecordedTopic(sessionKey, topic) {
  return stmt(
    `SELECT ts, payload FROM session_events
     WHERE session_key = ? AND topic = ? ORDER BY ts, rowid`,
  )
    .all(sessionKey, `${RECORDING_PREFIX}${topic}`)
    .map((r) => ({ ts: r.ts, data: JSON.parse(r.payload) }));
}

export function pruneRecordings(maxAgeMs) {
  const cutoff = Date.now() - maxAgeMs;
  const doomed = listRecordings().filter(
    (r) => (Date.parse(r.date_start ?? "") || r.first_ts || 0) < cutoff,
  );
  const database = getDB();
  for (const rec of doomed) {
    console.log(
      `[session-db] Pruning recording ${rec.session_key} (${rec.name ?? "?"} ${rec.location ?? ""}, ${rec.date_start?.slice(0, 10) ?? "?"})`,
    );
    database.transaction(() => {
      stmt(`DELETE FROM session_events WHERE session_key = ?`).run(rec.session_key);
      stmt(`DELETE FROM recordings WHERE session_key = ?`).run(rec.session_key);
    })();
  }
  return doomed.length;
}

// rows: [ts, topic, payloadJSON] without the "signalr:" prefix. One transaction: a reader never
// sees half a session.
export function replaceRecording(sessionKey, { meta, snapshot, snapshotTs, rows, lastTs, finalisedTs }) {
  const insert = stmt(
    `INSERT INTO session_events (session_key, topic, ts, payload) VALUES (?, ?, ?, ?)`,
  );
  getDB().transaction(() => {
    stmt(`DELETE FROM session_events WHERE session_key = ?`).run(sessionKey);
    insert.run(sessionKey, SNAPSHOT_TOPIC, snapshotTs, snapshot);
    for (const [ts, topic, payload] of rows) {
      insert.run(sessionKey, `${RECORDING_PREFIX}${topic}`, ts, payload);
    }
    upsertRecording(sessionKey, meta);
    stmt(
      `UPDATE recordings SET first_ts = ?, last_ts = ?, finalised_ts = ?, has_snapshot = 1,
         source = 'archive' WHERE session_key = ?`,
    ).run(snapshotTs, lastTs, finalisedTs, sessionKey);
  })();
}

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

const OPENF1_CACHE_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

export function readOpenF1Cache(key) {
  const row = getDB()
    .prepare(`SELECT body, ts FROM openf1_cache WHERE key = ?`)
    .get(key);
  return row || null;
}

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

export function pruneOpenF1Cache() {
  const cutoff = Date.now() - OPENF1_CACHE_MAX_AGE_MS;
  return getDB()
    .prepare(`DELETE FROM openf1_cache WHERE ts < ?`)
    .run(cutoff).changes;
}
