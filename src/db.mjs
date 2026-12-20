import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN (
    'pending_confirmation','cancelled','sending','sent','partially_sent','send_failed','delivery_unknown'
  )),
  current_revision INTEGER NOT NULL DEFAULT 1,
  approved_revision INTEGER,
  approved_by TEXT,
  approved_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  source_group_id TEXT NOT NULL,
  source_group_name TEXT,
  source_msg_id TEXT NOT NULL,
  source_sender_id TEXT,
  source_sent_at TEXT,
  source_text TEXT NOT NULL,
  title TEXT NOT NULL,
  issuer TEXT,
  published_at TEXT,
  deadline_at TEXT,
  deadline_text TEXT,
  audiences_json TEXT NOT NULL,
  actions_json TEXT NOT NULL,
  uncertainties_json TEXT NOT NULL,
  model_json TEXT NOT NULL,
  adapter_kind TEXT NOT NULL,
  review_token_hash TEXT UNIQUE,
  UNIQUE (source_group_id, source_msg_id)
);

CREATE TABLE IF NOT EXISTS revisions (
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL,
  snapshot_json TEXT NOT NULL,
  snapshot_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  PRIMARY KEY (task_id, revision)
);

CREATE TABLE IF NOT EXISTS approvals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('approved','cancelled','edited','retry_requested')),
  actor TEXT NOT NULL,
  source TEXT NOT NULL,
  created_at TEXT NOT NULL,
  detail_json TEXT
);

CREATE TABLE IF NOT EXISTS send_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL,
  target_group_id TEXT NOT NULL,
  target_group_name TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  adapter TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('sending','sent','failed','unknown')),
  body TEXT NOT NULL,
  body_hash TEXT NOT NULL,
  approved_by TEXT,
  operator TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  sent_at TEXT,
  msg_id TEXT,
  error_code TEXT,
  error_message TEXT,
  error_detail_json TEXT,
  retryable INTEGER NOT NULL DEFAULT 0,
  UNIQUE (task_id, target_group_id, attempt)
);

CREATE UNIQUE INDEX IF NOT EXISTS send_log_one_success
  ON send_log(task_id, target_group_id) WHERE status = 'sent';
CREATE INDEX IF NOT EXISTS send_log_task ON send_log(task_id, id);
CREATE INDEX IF NOT EXISTS tasks_status ON tasks(status);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  level TEXT NOT NULL,
  event TEXT NOT NULL,
  task_id TEXT,
  detail_json TEXT
);
`;

export function openDatabase(file) {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA busy_timeout = 8000');
  db.exec('PRAGMA foreign_keys = ON');
  if (file !== ':memory:') {
    try { db.exec('PRAGMA journal_mode = WAL'); db.exec('PRAGMA synchronous = NORMAL'); } catch { /* 某些只读/受限文件系统退回默认 */ }
  }
  db.exec(SCHEMA);
  return db;
}

export function inTransaction(db, fn, { immediate = false } = {}) {
  db.exec(immediate ? 'BEGIN IMMEDIATE' : 'BEGIN');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* 已自动回滚 */ }
    throw error;
  }
}

export function addEvent(db, { level = 'info', event, taskId = null, detail = undefined, at = new Date().toISOString() }) {
  db.prepare('INSERT INTO events (at, level, event, task_id, detail_json) VALUES (?, ?, ?, ?, ?)')
    .run(at, level, event, taskId, detail === undefined ? null : JSON.stringify(detail));
}
