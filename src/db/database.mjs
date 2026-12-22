import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { logger } from '../logger.mjs';

const MIGRATIONS = [
  {
    version: 1,
    sql: `
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY,
        username TEXT,
        first_name TEXT,
        last_name TEXT,
        language_code TEXT,
        is_blocked INTEGER NOT NULL DEFAULT 0,
        block_reason TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        requests_count INTEGER NOT NULL DEFAULT 0,
        downloads_count INTEGER NOT NULL DEFAULT 0,
        failed_count INTEGER NOT NULL DEFAULT 0,
        videos_count INTEGER NOT NULL DEFAULT 0,
        photos_count INTEGER NOT NULL DEFAULT 0,
        audios_count INTEGER NOT NULL DEFAULT 0,
        items_count INTEGER NOT NULL DEFAULT 0,
        bytes_total INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS quota_usage (
        user_id INTEGER NOT NULL,
        day TEXT NOT NULL,
        used INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (user_id, day)
      );

      CREATE TABLE IF NOT EXISTS jobs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        chat_id INTEGER NOT NULL,
        status TEXT NOT NULL,
        url TEXT NOT NULL,
        normalized_url TEXT NOT NULL,
        platform TEXT NOT NULL,
        mode TEXT NOT NULL,
        cache_key TEXT NOT NULL,
        parent_job_id INTEGER,
        priority INTEGER NOT NULL DEFAULT 0,
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 3,
        quota_day TEXT,
        refunded INTEGER NOT NULL DEFAULT 0,
        status_message_id INTEGER,
        progress REAL NOT NULL DEFAULT 0,
        progress_text TEXT,
        media_type TEXT,
        item_count INTEGER NOT NULL DEFAULT 0,
        total_bytes INTEGER NOT NULL DEFAULT 0,
        videos_count INTEGER NOT NULL DEFAULT 0,
        photos_count INTEGER NOT NULL DEFAULT 0,
        audios_count INTEGER NOT NULL DEFAULT 0,
        result_json TEXT,
        error_code TEXT,
        error_type TEXT,
        error_message TEXT,
        created_at INTEGER NOT NULL,
        started_at INTEGER,
        finished_at INTEGER,
        duration_ms INTEGER,
        next_attempt_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status, next_attempt_at, id);
      CREATE INDEX IF NOT EXISTS idx_jobs_cache ON jobs(cache_key, status);
      CREATE INDEX IF NOT EXISTS idx_jobs_user ON jobs(user_id, status, id);
      CREATE INDEX IF NOT EXISTS idx_jobs_finished ON jobs(finished_at);

      CREATE TABLE IF NOT EXISTS media_cache (
        cache_key TEXT PRIMARY KEY,
        url TEXT NOT NULL,
        normalized_url TEXT NOT NULL,
        platform TEXT NOT NULL,
        mode TEXT NOT NULL,
        media_type TEXT,
        items_json TEXT NOT NULL,
        caption TEXT,
        item_count INTEGER NOT NULL DEFAULT 0,
        total_bytes INTEGER NOT NULL DEFAULT 0,
        videos_count INTEGER NOT NULL DEFAULT 0,
        photos_count INTEGER NOT NULL DEFAULT 0,
        audios_count INTEGER NOT NULL DEFAULT 0,
        has_video INTEGER NOT NULL DEFAULT 0,
        has_audio INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        hits INTEGER NOT NULL DEFAULT 0,
        last_hit_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_cache_expires ON media_cache(expires_at);

      CREATE TABLE IF NOT EXISTS pending_requests (
        id TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL,
        chat_id INTEGER NOT NULL,
        url TEXT NOT NULL,
        normalized_url TEXT NOT NULL,
        platform TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        used_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_pending_expires ON pending_requests(expires_at);

      CREATE TABLE IF NOT EXISTS required_chats (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_id INTEGER NOT NULL UNIQUE,
        title TEXT,
        username TEXT,
        invite_link TEXT,
        added_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS admin_sessions (
        admin_id INTEGER PRIMARY KEY,
        state TEXT NOT NULL,
        data TEXT,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS error_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        created_at INTEGER NOT NULL,
        user_id INTEGER,
        job_id INTEGER,
        platform TEXT,
        code TEXT,
        type TEXT,
        message TEXT,
        context TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_errors_created ON error_logs(created_at);

      CREATE TABLE IF NOT EXISTS platform_stats (
        platform TEXT PRIMARY KEY,
        jobs_done INTEGER NOT NULL DEFAULT 0,
        jobs_failed INTEGER NOT NULL DEFAULT 0,
        videos INTEGER NOT NULL DEFAULT 0,
        photos INTEGER NOT NULL DEFAULT 0,
        audios INTEGER NOT NULL DEFAULT 0,
        items INTEGER NOT NULL DEFAULT 0,
        bytes INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS daily_stats (
        day TEXT PRIMARY KEY,
        new_users INTEGER NOT NULL DEFAULT 0,
        jobs_done INTEGER NOT NULL DEFAULT 0,
        jobs_failed INTEGER NOT NULL DEFAULT 0,
        videos INTEGER NOT NULL DEFAULT 0,
        photos INTEGER NOT NULL DEFAULT 0,
        audios INTEGER NOT NULL DEFAULT 0,
        bytes INTEGER NOT NULL DEFAULT 0,
        cache_hits INTEGER NOT NULL DEFAULT 0
      );

      PRAGMA user_version = 1;
    `,
  },
  {
    version: 2,
    sql: `
      ALTER TABLE users ADD COLUMN language TEXT;
      PRAGMA user_version = 2;
    `,
  },
  {
    version: 3,
    sql: `
      ALTER TABLE media_cache ADD COLUMN description TEXT;
      ALTER TABLE media_cache ADD COLUMN meta_json TEXT;
      PRAGMA user_version = 3;
    `,
  },
  {
    version: 4,
    sql: `
      ALTER TABLE pending_requests ADD COLUMN media_kind TEXT;
      ALTER TABLE pending_requests ADD COLUMN has_audio INTEGER;
      ALTER TABLE pending_requests ADD COLUMN item_count INTEGER NOT NULL DEFAULT 0;
      PRAGMA user_version = 4;
    `,
  },
];

function migrate(raw) {
  const current = Number(raw.prepare('PRAGMA user_version').get()?.user_version || 0);
  for (const migration of MIGRATIONS) {
    if (migration.version <= current) continue;
    raw.exec('BEGIN IMMEDIATE');
    try {
      raw.exec(migration.sql);
      raw.exec('COMMIT');
    } catch (err) {
      try {
        raw.exec('ROLLBACK');
      } catch {
        /* ignore */
      }
      throw err;
    }
  }
}

/**
 * Thin synchronous wrapper around Node's built-in SQLite (node:sqlite).
 * Opened once per process; all helpers are synchronous by design.
 */
export function openDatabase(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const raw = new DatabaseSync(file);
  raw.exec('PRAGMA busy_timeout = 5000;');
  if (file !== ':memory:') raw.exec('PRAGMA journal_mode = WAL;');
  raw.exec('PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA temp_store = MEMORY;');
  migrate(raw);

  let txDepth = 0;
  const db = {
    raw,
    file,
    exec(sql) {
      raw.exec(sql);
    },
    run(sql, ...params) {
      return raw.prepare(sql).run(...params);
    },
    get(sql, ...params) {
      return raw.prepare(sql).get(...params);
    },
    all(sql, ...params) {
      return raw.prepare(sql).all(...params);
    },
    /** Synchronous transaction helper (do not use with async functions). */
    tx(fn) {
      const savepoint = txDepth > 0 ? `sp_${txDepth}` : null;
      raw.exec(savepoint ? `SAVEPOINT ${savepoint}` : 'BEGIN IMMEDIATE');
      txDepth += 1;
      try {
        const result = fn();
        txDepth -= 1;
        raw.exec(savepoint ? `RELEASE ${savepoint}` : 'COMMIT');
        return result;
      } catch (err) {
        txDepth -= 1;
        try {
          raw.exec(savepoint ? `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}` : 'ROLLBACK');
        } catch {
          /* ignore */
        }
        throw err;
      }
    },
    close() {
      try {
        raw.close();
      } catch (err) {
        logger.warn('Error closing database', { error: err.message });
      }
    },
  };
  return db;
}
