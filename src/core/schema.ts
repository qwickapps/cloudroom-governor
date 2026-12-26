import type Database from 'better-sqlite3';

export type DB = Database.Database;

/**
 * Append-only migrations, run with the plugin host's `bb.storage.migrate`
 * (or `runMigrations` in tests). Never edit or reorder a shipped statement.
 */
export const MIGRATIONS: string[] = [
  `CREATE TABLE IF NOT EXISTS policies (
    id TEXT PRIMARY KEY,
    display_name TEXT NOT NULL,
    provider TEXT NOT NULL,
    model_pattern TEXT NOT NULL DEFAULT '*',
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
  )`,
  `CREATE TABLE IF NOT EXISTS model_state (
    policy_id TEXT PRIMARY KEY,
    last_launch_at INTEGER NOT NULL DEFAULT 0,
    provider_hold_until INTEGER NOT NULL DEFAULT 0,
    provider_hold_reason TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS thread_class (
    thread_id TEXT PRIMARY KEY,
    policy_id TEXT,
    priority INTEGER NOT NULL,
    role TEXT NOT NULL,
    source TEXT NOT NULL,
    title TEXT,
    project_id TEXT,
    provider TEXT,
    model TEXT,
    first_seen_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS leases (
    thread_id TEXT PRIMARY KEY,
    policy_id TEXT NOT NULL,
    priority INTEGER NOT NULL,
    role TEXT NOT NULL,
    acquired_at INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'running',
    preempt_requested_at INTEGER,
    preempted_for TEXT,
    missing_since INTEGER
  )`,
  `CREATE TABLE IF NOT EXISTS waiters (
    thread_id TEXT PRIMARY KEY,
    policy_id TEXT NOT NULL,
    priority INTEGER NOT NULL,
    role TEXT NOT NULL,
    first_seen_at INTEGER NOT NULL,
    last_asked_at INTEGER NOT NULL,
    reason TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS resume_pending (
    thread_id TEXT PRIMARY KEY,
    requested_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS thread_tokens (
    thread_id TEXT PRIMARY KEY,
    policy_id TEXT NOT NULL,
    role TEXT NOT NULL,
    tokens_seen INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS usage_ledger (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    policy_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    role TEXT NOT NULL,
    tokens_used INTEGER NOT NULL,
    recorded_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS governor_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    kind TEXT NOT NULL,
    policy_id TEXT,
    thread_id TEXT,
    priority INTEGER,
    detail TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS governor_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_leases_policy ON leases(policy_id, status)`,
  `CREATE INDEX IF NOT EXISTS idx_waiters_policy ON waiters(policy_id, priority, first_seen_at)`,
  `CREATE INDEX IF NOT EXISTS idx_ledger_window ON usage_ledger(policy_id, recorded_at)`,
  `CREATE INDEX IF NOT EXISTS idx_events_at ON governor_events(at)`,
  `CREATE INDEX IF NOT EXISTS idx_events_kind_at ON governor_events(kind, at)`,
  // 0.2.1 — review fixes.
  // A thread can count against several policies at once (e.g. a provider cap and a model cap).
  `CREATE TABLE IF NOT EXISTS lease_policies (
    thread_id TEXT NOT NULL,
    policy_id TEXT NOT NULL,
    PRIMARY KEY (thread_id, policy_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_lease_policies_policy ON lease_policies(policy_id)`,
  `INSERT OR IGNORE INTO lease_policies (thread_id, policy_id) SELECT thread_id, policy_id FROM leases`,
  // Budget from the provider account's own usage windows (5h, weekly, ...), when the provider reports them.
  `ALTER TABLE policies ADD COLUMN quota_provider TEXT`,
  `CREATE TABLE IF NOT EXISTS quota_samples (
    provider TEXT NOT NULL,
    label TEXT NOT NULL,
    at INTEGER NOT NULL,
    used_pct REAL NOT NULL,
    resets_at INTEGER,
    PRIMARY KEY (provider, label, at)
  )`,
  `CREATE TABLE IF NOT EXISTS quota_state (
    provider TEXT PRIMARY KEY,
    status TEXT NOT NULL,
    observed_at INTEGER NOT NULL,
    error TEXT
  )`,
  // Token counters: -1 means "no baseline yet"; the first read sets it and records nothing.
  // Earlier versions charged a thread's whole lifetime usage on first sight, so drop that ledger.
  `DELETE FROM usage_ledger`,
  `UPDATE thread_tokens SET tokens_seen = -1`,
  `UPDATE policies SET quota_provider = provider WHERE id IN ('claude-code', 'codex') AND provider IN ('claude-code', 'codex')`,
  // Per account-usage window: the last accepted reading, an unconfirmed drop, and the pace latches.
  `CREATE TABLE IF NOT EXISTS quota_window_state (
    provider TEXT NOT NULL,
    label TEXT NOT NULL,
    accepted_pct REAL,
    accepted_resets_at INTEGER,
    pending_pct REAL,
    pending_count INTEGER NOT NULL DEFAULT 0,
    projected_pct REAL,
    rate_per_min REAL,
    latch_p3 INTEGER NOT NULL DEFAULT 0,
    latch_p3_count INTEGER NOT NULL DEFAULT 0,
    latch_p2 INTEGER NOT NULL DEFAULT 0,
    latch_p2_count INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (provider, label)
  )`,
  // Budget level per policy with hysteresis: up at once, down only after several readings below.
  `ALTER TABLE quota_window_state ADD COLUMN model TEXT`,
  `CREATE TABLE IF NOT EXISTS budget_levels (
    policy_id TEXT PRIMARY KEY,
    level INTEGER NOT NULL DEFAULT 0,
    below INTEGER NOT NULL DEFAULT 0
  )`,
  // Daily burn of each account's longest window, and its share per thread (split equally among the
  // threads running on that account when the usage rose), for the daily caps.
  `CREATE TABLE IF NOT EXISTS quota_day_burn (
    provider TEXT NOT NULL,
    day TEXT NOT NULL,
    pct REAL NOT NULL DEFAULT 0,
    PRIMARY KEY (provider, day)
  )`,
  `CREATE TABLE IF NOT EXISTS thread_day_burn (
    thread_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    day TEXT NOT NULL,
    pct REAL NOT NULL DEFAULT 0,
    PRIMARY KEY (thread_id, provider, day)
  )`,
  // Lanes: a thread moved off its home model to an alternative, and when it may go back.
  `CREATE TABLE IF NOT EXISTS thread_lanes (
    thread_id TEXT PRIMARY KEY,
    home_provider TEXT NOT NULL,
    home_model TEXT,
    current_provider TEXT NOT NULL,
    current_model TEXT,
    since INTEGER NOT NULL,
    return_ok_ticks INTEGER NOT NULL DEFAULT 0,
    last_tick_at INTEGER NOT NULL DEFAULT 0,
    switching INTEGER NOT NULL DEFAULT 0
  )`,
  `ALTER TABLE policies ADD COLUMN fallbacks TEXT NOT NULL DEFAULT ''`,
  `UPDATE policies SET fallbacks = 'codex' WHERE id = 'claude-code' AND fallbacks = ''`,
  `UPDATE policies SET fallbacks = 'claude-code' WHERE id = 'codex' AND fallbacks = ''`,
  // Providers the governor has added a policy for by itself (or found one already covered), so a
  // policy the operator deletes is not added again.
  `CREATE TABLE IF NOT EXISTS auto_policy_seen (
    provider TEXT PRIMARY KEY,
    policy_id TEXT,
    created_at INTEGER NOT NULL
  )`,
  // Forecast inputs: how much of a window one running thread uses per minute (learned from
  // readings), and how long a turn on a policy lasts (learned from leases).
  `CREATE TABLE IF NOT EXISTS window_rates (
    provider TEXT NOT NULL,
    label TEXT NOT NULL,
    per_thread_per_min REAL NOT NULL,
    PRIMARY KEY (provider, label)
  )`,
  `ALTER TABLE model_state ADD COLUMN avg_turn_ms REAL`,
  // A thread whose provider or model was picked (at spawn, in a message, or by switching it by
  // hand) is never moved to another lane, for its whole life.
  `ALTER TABLE thread_class ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0`,
  // The machine a thread runs on, for the account its usage is read from.
  `ALTER TABLE thread_class ADD COLUMN host_id TEXT`,
  // Which account each provider is signed in to on each host ('' = the server's own reading).
  `CREATE TABLE IF NOT EXISTS host_accounts (
    provider TEXT NOT NULL,
    host TEXT NOT NULL,
    account TEXT NOT NULL,
    email TEXT,
    at INTEGER NOT NULL,
    PRIMARY KEY (provider, host)
  )`,
  // Where a policy's work is spent when no account reports it: 'local' (a machine of yours, no
  // quota). Null: the policy's account (quota_provider), else its own token budget; an ACP lane
  // with neither is unverified (its upstream account is unknown).
  `ALTER TABLE policies ADD COLUMN upstream TEXT`,
  `UPDATE policies SET upstream = 'local' WHERE id = 'local-qwen' AND quota_provider IS NULL AND upstream IS NULL`,
  // Forecast reservations: one per running thread and account pool, taken in the same step as its
  // slots and kept until its turn ends, so a restart and every lane on the account see it.
  `CREATE TABLE IF NOT EXISTS reservations (
    thread_id TEXT NOT NULL,
    pool TEXT NOT NULL,
    made_at INTEGER NOT NULL,
    turn_ms REAL NOT NULL,
    PRIMARY KEY (thread_id, pool)
  )`,
  // When a held message is expected to be sent again (null: when capacity frees).
  `ALTER TABLE waiters ADD COLUMN send_at INTEGER`,
  // Recovery: one row per failed turn (by its request id, so a repeated event is handled once),
  // with what the governor did about it.
  `CREATE TABLE IF NOT EXISTS recovery_attempts (
    request_id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    policy_id TEXT,
    attempt INTEGER NOT NULL,
    failure TEXT NOT NULL,
    action TEXT NOT NULL,
    due_at INTEGER,
    at INTEGER NOT NULL,
    detail TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS recovery_attempts_by_time ON recovery_attempts (at)`,
  // Presets: how capable a thread's model must be, as an ordered list of lanes. Seeded as examples.
  // Shipped: never edit these two statements (Cloudroom records each one's hash). Hermes lead was
  // since removed from the fleet; repoint.ts moves seeded lanes to the harness that offers the model.
  `CREATE TABLE IF NOT EXISTS presets (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    lanes TEXT NOT NULL,
    effort TEXT,
    needs TEXT NOT NULL DEFAULT '',
    step_down TEXT,
    position INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
  )`,
  `INSERT OR IGNORE INTO presets (id, name, description, lanes, effort, needs, step_down, position, updated_at) VALUES
    ('super-smart', 'Super Smart', 'Hard design, tricky bugs, big refactors', 'claude-code:claude-opus-5-5, codex:gpt-6-astra', 'high', 'long_context', NULL, 0, 0),
    ('smart', 'Smart', 'Most coding and reviews', 'claude-code:claude-sonnet-5-5, codex:gpt-6-astra, claude-code:claude-opus-5-5', 'medium', '', NULL, 1, 0),
    ('average', 'Average', 'Tests, triage, routine edits', 'acp-hermes-lead:custom:qwen4-think:default_model, codex:gpt-6-astra', NULL, '', NULL, 2, 0),
    ('lightweight', 'Lightweight', 'Docs, notes, summaries', 'acp-hermes-lead:custom:qwen4-local:default_model, claude-code:claude-haiku-5-5', 'low', '', NULL, 3, 0)`,
  // A thread's preset, and why its priority was set by hand.
  `ALTER TABLE thread_class ADD COLUMN preset TEXT`,
  `ALTER TABLE thread_class ADD COLUMN priority_reason TEXT`,
  // What each provider's catalog says of a model, and tags you set (vision, long_context, ...).
  `CREATE TABLE IF NOT EXISTS model_caps (
    provider TEXT NOT NULL,
    model TEXT NOT NULL,
    in_catalog INTEGER NOT NULL DEFAULT 0,
    vision INTEGER,
    context_window INTEGER,
    local_only INTEGER,
    efforts TEXT,
    tags TEXT NOT NULL DEFAULT '',
    observed_at INTEGER,
    PRIMARY KEY (provider, model)
  )`,
  // Reservations made outside a thread (a Hermes child call): who holds them and when they lapse.
  `ALTER TABLE reservations ADD COLUMN holder TEXT`,
  `ALTER TABLE reservations ADD COLUMN expires_at INTEGER`,
  // 0.6.0 — the change log: every change from the page, Ask or an agent, with what undoes it.
  `CREATE TABLE IF NOT EXISTS changes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    title TEXT NOT NULL,
    detail TEXT,
    note TEXT,
    who TEXT NOT NULL,
    source TEXT NOT NULL,
    thread_id TEXT,
    status TEXT NOT NULL,
    ops TEXT NOT NULL,
    undo_ops TEXT,
    forecast TEXT,
    decided_at INTEGER,
    undone_at INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS idx_changes_at ON changes(at)`,
  `CREATE INDEX IF NOT EXISTS idx_events_thread_at ON governor_events(thread_id, at)`,
  // 0.6.0 — model sources: where a harness model is really spent (an account, a machine, a free tier, an API key).
  `CREATE TABLE IF NOT EXISTS upstreams (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    quota_provider TEXT,
    updated_at INTEGER NOT NULL
  )`,
  `ALTER TABLE model_caps ADD COLUMN display_name TEXT`,
  `ALTER TABLE model_caps ADD COLUMN is_default INTEGER`,
  // Provider outages: transient failures in a row per provider, while it counts as down, and the
  // one turn that tries it after a pause (trial_thread, until trial_until).
  `CREATE TABLE IF NOT EXISTS provider_health (
    provider TEXT PRIMARY KEY,
    failures INTEGER NOT NULL DEFAULT 0,
    first_failure_at INTEGER NOT NULL DEFAULT 0,
    down_until INTEGER NOT NULL DEFAULT 0,
    opened INTEGER NOT NULL DEFAULT 0,
    reason TEXT,
    trial_thread TEXT,
    trial_until INTEGER NOT NULL DEFAULT 0
  )`,
  // 0.6.3: a new install no longer starts with presets on one person's local Hermes harness. Only a
  // preset still exactly as seeded, on an install that has never seen a thread, is changed.
  `UPDATE presets SET lanes = 'codex:gpt-6-astra'
     WHERE id = 'average' AND updated_at = 0 AND lanes = 'acp-hermes-lead:custom:qwen4-think:default_model, codex:gpt-6-astra'
       AND NOT EXISTS (SELECT 1 FROM thread_class)`,
  `UPDATE presets SET lanes = 'claude-code:claude-haiku-5-5'
     WHERE id = 'lightweight' AND updated_at = 0 AND lanes = 'acp-hermes-lead:custom:qwen4-local:default_model, claude-code:claude-haiku-5-5'
       AND NOT EXISTS (SELECT 1 FROM thread_class)`,
  // 0.6.5: a model list made from the models a harness's threads run on (an ACP agent that reports
  // none), so the real list replaces it as soon as the harness reports one.
  `ALTER TABLE model_caps ADD COLUMN observed_from TEXT`,
  // A thread's class, kept when its thread_class row is removed (archive, retention prune), so a
  // thread that comes back keeps it and its metadata is not read again. Cleared when it is deleted.
  `CREATE TABLE IF NOT EXISTS thread_seen (
    thread_id TEXT PRIMARY KEY,
    priority INTEGER NOT NULL,
    role TEXT NOT NULL,
    source TEXT NOT NULL,
    preset TEXT,
    priority_reason TEXT,
    pinned INTEGER NOT NULL DEFAULT 0,
    saved_at INTEGER NOT NULL
  )`,
  // 1.1.8: lanes closed by what a turn answered there (blocks.ts), and what a parent was already told.
  `CREATE TABLE IF NOT EXISTS lane_blocks (
    provider TEXT NOT NULL,
    model TEXT NOT NULL DEFAULT '',
    host_id TEXT NOT NULL DEFAULT '',
    account TEXT NOT NULL,
    kind TEXT NOT NULL,
    until INTEGER NOT NULL,
    strikes INTEGER NOT NULL DEFAULT 1,
    since INTEGER NOT NULL,
    PRIMARY KEY (provider, model, host_id)
  )`,
  `CREATE TABLE IF NOT EXISTS parent_told (key TEXT PRIMARY KEY, at INTEGER NOT NULL)`,
  // Paid keys: the owner's per-key USD caps, readings of their spend, and estimated spend (paid-keys feature).
  `CREATE TABLE IF NOT EXISTS paid_keys (
    id TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    source TEXT NOT NULL,
    machine TEXT,
    project TEXT,
    daily_usd REAL,
    weekly_usd REAL,
    monthly_usd REAL,
    turn_reserve_usd REAL,
    reader TEXT NOT NULL DEFAULT 'none',
    price_per_mtok_usd REAL,
    secret_slot TEXT,
    enabled INTEGER NOT NULL DEFAULT 1,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS key_readings (
    key_id TEXT PRIMARY KEY,
    at INTEGER NOT NULL,
    origin TEXT NOT NULL,
    usage_daily REAL,
    usage_weekly REAL,
    usage_monthly REAL,
    limit_usd REAL,
    limit_remaining REAL,
    limit_reset TEXT,
    effective_remaining REAL,
    effective_scope TEXT,
    effective_resets_at INTEGER,
    is_free_tier INTEGER,
    free_requests_used REAL,
    free_requests_limit REAL,
    error TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS key_spend (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    key_id TEXT NOT NULL,
    at INTEGER NOT NULL,
    usd REAL NOT NULL,
    tokens INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS key_spend_by_key ON key_spend (key_id, at)`,
  // Project routes: ordered steps per scope, with last-resort and emergency-only kinds.
  `CREATE TABLE IF NOT EXISTS routes (
    id TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    project TEXT,
    preset TEXT,
    exclusive INTEGER NOT NULL DEFAULT 0,
    enabled INTEGER NOT NULL DEFAULT 1,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS route_steps (
    route_id TEXT NOT NULL,
    pos INTEGER NOT NULL,
    label TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'normal',
    provider TEXT,
    model TEXT,
    source TEXT,
    machine TEXT,
    key_id TEXT,
    PRIMARY KEY (route_id, pos)
  )`,
  // Turns running on a paid key, whether or not a lease holds them, so every one holds a reserve until it ends.
  `CREATE TABLE IF NOT EXISTS key_turns (
    thread_id TEXT PRIMARY KEY,
    key_id TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    measured INTEGER NOT NULL DEFAULT 0
  )`,
  // The lane each running turn was admitted on, so a message that moves it (even within one policy) is a new start.
  `CREATE TABLE IF NOT EXISTS turn_lanes (
    thread_id TEXT PRIMARY KEY,
    provider TEXT,
    model TEXT,
    host_id TEXT,
    project_id TEXT
  )`,
  `ALTER TABLE route_steps ADD COLUMN account TEXT`,
  `ALTER TABLE key_readings ADD COLUMN secret_fp TEXT`,
  `ALTER TABLE key_turns ADD COLUMN tokens INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE key_turns ADD COLUMN price REAL`,
  `ALTER TABLE key_turns ADD COLUMN reserve REAL`,
  // Auto presets: a preset keeps its own list (manual) or has its lanes maintained from the catalogs (auto), with ordered
  // overrides first and exclusions removed. Seeded presets nobody has edited since (updated_at 0) become auto; edited or
  // custom ones stay manual.
  `ALTER TABLE presets ADD COLUMN mode TEXT NOT NULL DEFAULT 'manual'`,
  `ALTER TABLE presets ADD COLUMN auto_order TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE presets ADD COLUMN auto_exclude TEXT NOT NULL DEFAULT ''`,
  `UPDATE presets SET mode = 'auto' WHERE id IN ('super-smart', 'smart', 'average', 'lightweight') AND updated_at = 0`,
  // Every read of a provider's model list on a machine: ok, empty or failed. Only an ok read can retire a model.
  `CREATE TABLE IF NOT EXISTS catalog_reads (
    provider TEXT NOT NULL,
    host TEXT NOT NULL DEFAULT '',
    at INTEGER NOT NULL,
    status TEXT NOT NULL,
    models INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (provider, host)
  )`,
  // Local aggregate outcomes per model id and task type, in daily buckets (counts only: no prompts, titles or secrets).
  `CREATE TABLE IF NOT EXISTS model_outcomes (
    provider TEXT NOT NULL,
    model TEXT NOT NULL,
    task TEXT NOT NULL,
    day INTEGER NOT NULL,
    completed INTEGER NOT NULL DEFAULT 0,
    failed_model INTEGER NOT NULL DEFAULT 0,
    excluded_policy INTEGER NOT NULL DEFAULT 0,
    excluded_other INTEGER NOT NULL DEFAULT 0,
    fb_up INTEGER NOT NULL DEFAULT 0,
    fb_down INTEGER NOT NULL DEFAULT 0,
    tests_pass INTEGER NOT NULL DEFAULT 0,
    tests_fail INTEGER NOT NULL DEFAULT 0,
    review_ok INTEGER NOT NULL DEFAULT 0,
    review_changes INTEGER NOT NULL DEFAULT 0,
    max_context INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (provider, model, task, day)
  )`,
  // The one reroute per thread and target: the guard that stops a stale message from bouncing a thread forever.
  `CREATE TABLE IF NOT EXISTS reroute_guard (
    thread_id TEXT PRIMARY KEY,
    target TEXT NOT NULL,
    count INTEGER NOT NULL,
    first_at INTEGER NOT NULL,
    last_at INTEGER NOT NULL,
    stuck INTEGER NOT NULL DEFAULT 0
  )`,
  // The longest run of consecutive completed turns seen on one thread for one model (a lower bound: earlier history is unknown),
  // kept apart from peak tokens and from quality.
  `ALTER TABLE model_outcomes ADD COLUMN max_streak INTEGER NOT NULL DEFAULT 0`,
  `CREATE TABLE IF NOT EXISTS thread_streaks (
    thread_id TEXT PRIMARY KEY,
    provider TEXT NOT NULL,
    model TEXT NOT NULL,
    run INTEGER NOT NULL
  )`,
  // Who reported which quality signal for which turn, so a repeat is counted once and one reporter cannot flood a model.
  `CREATE TABLE IF NOT EXISTS outcome_reports (
    thread_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    ref TEXT NOT NULL,
    reporter TEXT NOT NULL,
    provider TEXT NOT NULL,
    model TEXT NOT NULL,
    at INTEGER NOT NULL,
    PRIMARY KEY (thread_id, kind, ref)
  )`,
  // What a catalog says about a model beyond context and vision, and the operator's correction of its grade.
  `ALTER TABLE model_caps ADD COLUMN parameters TEXT`,
  `ALTER TABLE model_caps ADD COLUMN creator TEXT`,
  `CREATE TABLE IF NOT EXISTS model_grades (
    provider TEXT NOT NULL,
    model TEXT NOT NULL,
    grade TEXT NOT NULL,
    at INTEGER NOT NULL,
    PRIMARY KEY (provider, model)
  )`,
  // The lane each thread was last let run on (a held or moved message never changes it): outcomes and reports are about it.
  `CREATE TABLE IF NOT EXISTS last_admitted (
    thread_id TEXT PRIMARY KEY,
    provider TEXT,
    model TEXT
  )`,
  // Why a thread is held off a reroute: its move was already made ('moved') or Cloudroom refused it ('refused', retried after next_at).
  `ALTER TABLE reroute_guard ADD COLUMN reason TEXT`,
  `ALTER TABLE reroute_guard ADD COLUMN next_at INTEGER`,
  // A held message that is not waiting for capacity (its move was refused, or its queued message asks for another model): it
  // needs a resend or a pick, never counts as earlier work for anyone else, and the page says so.
  `ALTER TABLE waiters ADD COLUMN stuck INTEGER NOT NULL DEFAULT 0`,
  // The lane each admitted turn was requested on: it can differ from the lane its thread is set to (a refused or skipped move),
  // and the page says which is which.
  `ALTER TABLE leases ADD COLUMN turn_provider TEXT`,
  `ALTER TABLE leases ADD COLUMN turn_model TEXT`,
  // The lane Optimus last set the thread to (a move, or a pick by hand): what its NEXT message runs on, as opposed to the lane the
  // last message asked for.
  `ALTER TABLE thread_class ADD COLUMN set_provider TEXT`,
  `ALTER TABLE thread_class ADD COLUMN set_model TEXT`,
  // When a pick (by hand or an explicit pick) last set the lane: a queued message first seen after it is a newer request, not one the pick overtook.
  `ALTER TABLE thread_class ADD COLUMN set_at INTEGER`,
  // The ask (provider|model) a held queued message carries, and when it was first seen: it outlives the waiter row (swept after minutes unasked), so a message queued before a pick is still recognised after a long gap.
  `ALTER TABLE thread_class ADD COLUMN queued_ask TEXT`,
  `ALTER TABLE thread_class ADD COLUMN queued_at INTEGER`,
  // While a catalog or capacity timer uses count, retain the preceding refusal streak for target.
  `ALTER TABLE reroute_guard ADD COLUMN refusal_count INTEGER NOT NULL DEFAULT 0`,
];

/**
 * The same steps in the order an install built from main recorded them. rupa installed lane_blocks and parent_told (steps 63 and 64 above) before
 * main's later steps existed there; main had those later steps at 63 on. Frozen at step 103: whatever is appended from now on follows in both.
 */
export const MAIN_ORDER: string[] = [...MIGRATIONS.slice(0, 63), ...MIGRATIONS.slice(65, 103), ...MIGRATIONS.slice(63, 65), ...MIGRATIONS.slice(103)];

/** One policy as seeded. */
export interface SeedPolicy {
  id: string;
  display_name: string;
  provider: string;
  model_pattern: string;
  max_concurrent: number;
  reserved_slots: number;
  window_seconds: number;
  window_token_budget: number;
  reserved_budget_pct: number;
  min_launch_interval_ms: number;
  quota_provider: string | null;
  upstream: string | null;
  fallbacks: string;
}

/**
 * Default policies, seeded once on a new install: the two subscription accounts every Cloudroom
 * has. Every other provider (a harness, a local model server) gets a policy of its own when
 * Optimus first sees it (auto_policies), so nothing here assumes one person's setup.
 */
export const SEED_POLICIES: readonly SeedPolicy[] = [
  {
    id: 'claude-code',
    display_name: 'Claude Code',
    provider: 'claude-code',
    model_pattern: '*',
    max_concurrent: 6,
    reserved_slots: 1,
    window_seconds: 18000,
    window_token_budget: 1_500_000,
    reserved_budget_pct: 0.2,
    min_launch_interval_ms: 5000,
    quota_provider: 'claude-code',
    upstream: null,
    fallbacks: 'codex',
  },
  {
    id: 'codex',
    display_name: 'OpenAI Codex',
    provider: 'codex',
    model_pattern: '*',
    max_concurrent: 8,
    reserved_slots: 2,
    window_seconds: 18000,
    window_token_budget: 2_500_000,
    reserved_budget_pct: 0.2,
    min_launch_interval_ms: 4000,
    quota_provider: 'codex',
    upstream: null,
    fallbacks: 'claude-code',
  },
];

/** Apply migrations the way the plugin host's `bb.storage.migrate` does (used outside the host). */
export function runMigrations(db: DB): void {
  db.exec('CREATE TABLE IF NOT EXISTS _governor_migrations (id INTEGER PRIMARY KEY)');
  const done = new Set((db.prepare('SELECT id FROM _governor_migrations').all() as { id: number }[]).map((r) => r.id));
  db.transaction(() => {
    MIGRATIONS.forEach((sql, i) => {
      if (done.has(i)) {
        // Migrations are kept by number. Two branches that each added a migration at the same
        // number would leave one of them unrun, so the safe kinds (creating a table or index,
        // adding a column) are checked again every start; anything else runs once.
        repair(db, sql);
        return;
      }
      if (!repair(db, sql)) db.exec(sql);
      db.prepare('INSERT INTO _governor_migrations (id) VALUES (?)').run(i);
    });
  })();
}

/** Runs a migration that is safe to run again; false when sql isn't one of those. */
function repair(db: DB, sql: string): boolean {
  const text = sql.trim();
  if (/^CREATE (UNIQUE )?(TABLE|INDEX) IF NOT EXISTS\b/i.test(text)) {
    db.exec(text);
    return true;
  }
  const add = /^ALTER TABLE (\w+) ADD COLUMN (\w+)\b/i.exec(text);
  if (add) {
    const cols = db.prepare(`PRAGMA table_info(${add[1]})`).all() as { name: string }[];
    if (!cols.some((c) => c.name === add[2])) db.exec(text);
    return true;
  }
  return false;
}

export function seedPolicies(db: DB, now: number, policies: readonly SeedPolicy[] = SEED_POLICIES): void {
  const seeded = db.prepare(`SELECT value FROM governor_settings WHERE key = 'seeded'`).get();
  if (seeded) return;
  const insert = db.prepare(`
    INSERT OR IGNORE INTO policies
      (id, display_name, provider, model_pattern, max_concurrent, reserved_slots, window_seconds,
       window_token_budget, reserved_budget_pct, min_launch_interval_ms, quota_provider, upstream, fallbacks, updated_at)
    VALUES (@id, @display_name, @provider, @model_pattern, @max_concurrent, @reserved_slots, @window_seconds,
            @window_token_budget, @reserved_budget_pct, @min_launch_interval_ms, @quota_provider, @upstream, @fallbacks, @now)
  `);
  db.transaction(() => {
    for (const p of policies) insert.run({ ...p, now });
    // Seed once, so a policy the user deletes stays deleted.
    db.prepare(`INSERT OR REPLACE INTO governor_settings (key, value) VALUES ('seeded', 'true')`).run();
  })();
}
