import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';

export type DB = Database.Database;

/**
 * Schema. Changes from the original spec (see docs/DEVIATIONS.md):
 *  - model_policies gains provider, cli_model, per-tier pause thresholds and CHECK constraints.
 *  - model_state persists the last launch per model so pacing survives restarts and
 *    works when the CLI and the daemon are separate processes.
 *  - active_leases: thread_id is nullable (a lease is taken in 'starting' state before
 *    room-cli spawn returns, so concurrent ticks can't over-admit); tokens_seen replaces
 *    the overloaded estimated_tokens; missing_since gives a grace period before release.
 *  - dispatch_queue gains title, attempts, last_error, resumed_from_thread, thread_id.
 *  - governor_events records dispatches, preemptions and releases for the dashboard.
 *  - settings holds global knobs editable from the settings view.
 */
const MIGRATIONS: string[] = [
  `
  CREATE TABLE IF NOT EXISTS model_policies (
    model_id TEXT PRIMARY KEY,
    display_name TEXT NOT NULL,
    provider TEXT NOT NULL DEFAULT 'claude',
    cli_model TEXT,
    max_concurrent INTEGER NOT NULL CHECK (max_concurrent >= 1),
    reserved_slots INTEGER NOT NULL DEFAULT 1 CHECK (reserved_slots >= 0),
    window_seconds INTEGER NOT NULL DEFAULT 18000 CHECK (window_seconds >= 1),
    window_token_budget INTEGER NOT NULL CHECK (window_token_budget >= 1),
    reserved_budget_pct REAL NOT NULL DEFAULT 0.20 CHECK (reserved_budget_pct >= 0 AND reserved_budget_pct < 1),
    min_launch_interval_ms INTEGER NOT NULL DEFAULT 3000 CHECK (min_launch_interval_ms >= 0),
    p2_pause_pct REAL NOT NULL DEFAULT 0.70,
    p3_pause_pct REAL NOT NULL DEFAULT 0.55,
    hard_stop_pct REAL NOT NULL DEFAULT 0.98,
    enabled INTEGER NOT NULL DEFAULT 1,
    updated_at INTEGER NOT NULL DEFAULT 0,
    CHECK (reserved_slots <= max_concurrent)
  );

  CREATE TABLE IF NOT EXISTS model_state (
    model_id TEXT PRIMARY KEY,
    last_launch_at INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS dispatch_queue (
    queue_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    machine TEXT NOT NULL DEFAULT 'local',
    provider TEXT NOT NULL,
    model_id TEXT NOT NULL REFERENCES model_policies(model_id),
    priority INTEGER NOT NULL CHECK (priority BETWEEN 0 AND 3),
    role TEXT NOT NULL,
    parent_thread_id TEXT,
    title TEXT,
    prompt TEXT NOT NULL,
    enqueued_at INTEGER NOT NULL,
    not_before INTEGER NOT NULL DEFAULT 0,
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    resumed_from_thread TEXT,
    status TEXT NOT NULL DEFAULT 'queued',
    dispatched_at INTEGER,
    thread_id TEXT
  );

  CREATE TABLE IF NOT EXISTS active_leases (
    lease_id TEXT PRIMARY KEY,
    queue_id TEXT NOT NULL,
    thread_id TEXT UNIQUE,
    model_id TEXT NOT NULL REFERENCES model_policies(model_id),
    priority INTEGER NOT NULL,
    role TEXT NOT NULL,
    project_id TEXT NOT NULL,
    machine TEXT NOT NULL DEFAULT 'local',
    provider TEXT NOT NULL,
    title TEXT,
    prompt TEXT NOT NULL,
    parent_thread_id TEXT,
    enqueued_at INTEGER NOT NULL,
    acquired_at INTEGER NOT NULL,
    heartbeat_at INTEGER NOT NULL,
    tokens_seen INTEGER NOT NULL DEFAULT 0,
    missing_since INTEGER,
    usage_final INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'starting',
    released_at INTEGER,
    release_reason TEXT
  );

  CREATE TABLE IF NOT EXISTS usage_ledger (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    model_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    role TEXT NOT NULL,
    tokens_used INTEGER NOT NULL,
    recorded_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS governor_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    kind TEXT NOT NULL,
    model_id TEXT,
    queue_id TEXT,
    lease_id TEXT,
    thread_id TEXT,
    priority INTEGER,
    detail TEXT
  );

  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_queue_schedule
    ON dispatch_queue(model_id, status, priority ASC, not_before ASC, enqueued_at ASC);
  CREATE INDEX IF NOT EXISTS idx_leases_model_status ON active_leases(model_id, status);
  CREATE INDEX IF NOT EXISTS idx_ledger_window ON usage_ledger(model_id, recorded_at);
  CREATE INDEX IF NOT EXISTS idx_events_at ON governor_events(at);
  CREATE INDEX IF NOT EXISTS idx_events_kind_at ON governor_events(kind, at);
  `,
];

/** Seed policies from the spec, Section 4. INSERT OR IGNORE keeps user edits. */
export const SEED_POLICIES = [
  {
    model_id: 'local/qwen4-35b-a3b',
    display_name: 'Local Qwen4 35B-A3B',
    provider: 'opencode',
    max_concurrent: 4,
    reserved_slots: 1,
    window_seconds: 3600,
    window_token_budget: 2_000_000,
    reserved_budget_pct: 0.25,
    min_launch_interval_ms: 2000,
  },
  {
    model_id: 'anthropic/claude-opus-4-6',
    display_name: 'Claude Opus 4.6',
    provider: 'claude',
    max_concurrent: 6,
    reserved_slots: 1,
    window_seconds: 18000,
    window_token_budget: 1_500_000,
    reserved_budget_pct: 0.2,
    min_launch_interval_ms: 5000,
  },
  {
    model_id: 'openai/codex',
    display_name: 'OpenAI Codex',
    provider: 'codex',
    max_concurrent: 8,
    reserved_slots: 2,
    window_seconds: 18000,
    window_token_budget: 2_500_000,
    reserved_budget_pct: 0.2,
    min_launch_interval_ms: 4000,
  },
  {
    model_id: 'hermes/default',
    display_name: 'Hermes Free/Cheap Pool',
    provider: 'hermes',
    max_concurrent: 12,
    reserved_slots: 2,
    window_seconds: 3600,
    window_token_budget: 5_000_000,
    reserved_budget_pct: 0.15,
    min_launch_interval_ms: 1500,
  },
] as const;

export interface OpenDbOptions {
  /** Seed the default policies on first open. Default true. */
  seed?: boolean;
}

export function openDb(dbPath: string, opts: OpenDbOptions = {}): DB {
  if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  migrate(db);
  if (opts.seed !== false) seed(db);
  return db;
}

export function migrate(db: DB): void {
  db.exec('CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)');
  const row = db.prepare('SELECT version FROM schema_version LIMIT 1').get() as { version: number } | undefined;
  let version = row?.version ?? 0;
  if (!row) db.prepare('INSERT INTO schema_version (version) VALUES (0)').run();
  for (; version < MIGRATIONS.length; version++) {
    const sql = MIGRATIONS[version]!;
    db.transaction(() => {
      db.exec(sql);
      db.prepare('UPDATE schema_version SET version = ?').run(version + 1);
    })();
  }
}

export function seed(db: DB): void {
  const seeded = db.prepare(`SELECT value FROM settings WHERE key = 'seeded'`).get();
  if (seeded) return;
  const insert = db.prepare(`
    INSERT OR IGNORE INTO model_policies
      (model_id, display_name, provider, max_concurrent, reserved_slots, window_seconds,
       window_token_budget, reserved_budget_pct, min_launch_interval_ms, updated_at)
    VALUES (@model_id, @display_name, @provider, @max_concurrent, @reserved_slots, @window_seconds,
            @window_token_budget, @reserved_budget_pct, @min_launch_interval_ms, 0)
  `);
  db.transaction(() => {
    for (const p of SEED_POLICIES) insert.run(p);
    // Mark seeded so a policy the user deletes doesn't come back on restart.
    db.prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES ('seeded', '"1"')`).run();
  })();
}
