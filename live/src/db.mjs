/**
 * SQLite storage (node:sqlite, WAL). One database file under DATA_DIR.
 */
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS teams (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL COLLATE NOCASE UNIQUE,
  created_at TEXT NOT NULL,
  created_by_user_id INTEGER,
  merged_into_id INTEGER,
  deleted_at TEXT
);

CREATE TABLE IF NOT EXISTS retired_team_names (
  name TEXT PRIMARY KEY COLLATE NOCASE,
  retired_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  public_id TEXT NOT NULL UNIQUE,
  wakatime_user_id TEXT,
  wakatime_username TEXT COLLATE NOCASE,
  username_verified INTEGER NOT NULL DEFAULT 0,
  display_name TEXT,
  team_id INTEGER REFERENCES teams(id),
  opted_out INTEGER NOT NULL DEFAULT 0,
  hidden_by_admin INTEGER NOT NULL DEFAULT 0,
  show_project INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_wt_username
  ON users(wakatime_username) WHERE wakatime_username IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_wt_id
  ON users(wakatime_user_id) WHERE wakatime_user_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS wakatime_accounts (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  access_token_enc TEXT NOT NULL,
  refresh_token_enc TEXT,
  scopes TEXT,
  token_type TEXT,
  expires_at INTEGER,
  last_sync_at INTEGER,
  last_sync_ok_at INTEGER,
  last_error TEXT,
  needs_reconnect INTEGER NOT NULL DEFAULT 0,
  stale INTEGER NOT NULL DEFAULT 0,
  refresh_failures INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  csrf_token TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

CREATE TABLE IF NOT EXISTS oauth_states (
  state TEXT PRIMARY KEY,
  redirect_uri TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS user_stats (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  total_seconds REAL NOT NULL DEFAULT 0,
  editors_json TEXT NOT NULL DEFAULT '[]',
  latest_editor TEXT,
  latest_editor_end REAL,
  heartbeat_time REAL,
  heartbeat_project TEXT,
  heartbeat_language TEXT,
  heartbeat_category TEXT,
  last_good_at INTEGER,
  updated_at TEXT NOT NULL
);
`;

export function openDb(dbPath) {
  if (dbPath !== ":memory:") {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec(SCHEMA);
  return db;
}

export function get(db, sql, ...params) {
  return db.prepare(sql).get(...params);
}

export function all(db, sql, ...params) {
  return db.prepare(sql).all(...params);
}

export function run(db, sql, ...params) {
  const result = db.prepare(sql).run(...params);
  return { changes: Number(result.changes), lastInsertRowid: Number(result.lastInsertRowid) };
}

export function transaction(db, fn) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* ignore rollback failure */
    }
    throw err;
  }
}

export function nowIso(nowMs = Date.now()) {
  return new Date(nowMs).toISOString();
}

// ---- small queries used by several modules ---------------------------

export function userBySession(db, sessionIdHash, nowMs = Date.now()) {
  return get(
    db,
    `SELECT s.id AS session_id, s.csrf_token, s.expires_at AS session_expires_at,
            u.*
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.id = ? AND s.expires_at > ?`,
    sessionIdHash,
    nowMs,
  );
}

export function userWithAccount(db, userId) {
  return get(
    db,
    `SELECT u.*, a.user_id AS account_user_id, a.access_token_enc, a.refresh_token_enc,
            a.scopes, a.token_type, a.expires_at, a.last_sync_at, a.last_sync_ok_at,
            a.last_error, a.needs_reconnect, a.stale, a.refresh_failures, a.next_attempt_at
       FROM users u LEFT JOIN wakatime_accounts a ON a.user_id = u.id
      WHERE u.id = ?`,
    userId,
  );
}

export function teamName(db, teamId) {
  if (!teamId) return null;
  const row = get(db, "SELECT name FROM teams WHERE id = ? AND deleted_at IS NULL", teamId);
  return row ? row.name : null;
}

export function activeTeams(db) {
  return all(
    db,
    `SELECT id, name, created_at, created_by_user_id
       FROM teams
      WHERE deleted_at IS NULL
      ORDER BY name COLLATE NOCASE ASC`,
  );
}
