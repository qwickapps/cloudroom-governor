import { admit } from './admission.js';
import type { GovernorCore } from './governor.js';
import { listPolicies } from './policies.js';
import { getSettings } from './settings.js';
import type { GovernorEvent, ModelPolicy } from './types.js';

export interface PolicyStats {
  policy: ModelPolicy;
  active: number;
  activeByPriority: [number, number, number, number];
  preempting: number;
  sharedCap: number;
  waitingByPriority: [number, number, number, number];
  oldestWaitingMs: number | null;
  windowTokens: number;
  utilization: number;
  /** Tokens per hour over the last 15 minutes. */
  burnRatePerHour: number;
  /** At the current burn rate, ms until the hard stop. Null when idle or already there. */
  projectedHardStopMs: number | null;
  providerHoldMs: number;
  holdReason: string | null;
  admitted24h: number;
  preempted24h: number;
  rateLimited24h: number;
  /** Token use per time bucket across the window, oldest first (about 24 buckets). */
  usageSeries: { at: number; tokens: number }[];
}

export interface ThreadRow {
  thread_id: string;
  policy_id: string;
  priority: number;
  role: string;
  title: string | null;
  project_id: string | null;
  since: number;
  status: string;
  reason: string | null;
  tokens: number;
}

export interface StatusSnapshot {
  generatedAt: number;
  policies: PolicyStats[];
  running: ThreadRow[];
  waiting: ThreadRow[];
  recentEvents: GovernorEvent[];
  totals: { running: number; waiting: number; admitted24h: number; preempted24h: number; rateLimited24h: number };
}

const DAY = 86_400_000;

export function snapshot(gov: GovernorCore, opts: { eventsLimit?: number } = {}): StatusSnapshot {
  const { db } = gov;
  const now = gov.clock.now();
  const stale = now - getSettings(db).waiter_stale_ms;
  const policies: PolicyStats[] = [];

  for (const policy of listPolicies(db)) {
    const activeByPriority: [number, number, number, number] = [0, 0, 0, 0];
    for (const r of db.prepare(`SELECT priority, COUNT(*) AS n FROM leases WHERE policy_id = ? GROUP BY priority`).all(policy.id) as { priority: number; n: number }[])
      activeByPriority[r.priority as 0] = r.n;
    const waitingByPriority: [number, number, number, number] = [0, 0, 0, 0];
    let oldest: number | null = null;
    for (const r of db
      .prepare(`SELECT priority, COUNT(*) AS n, MIN(first_seen_at) AS oldest FROM waiters WHERE policy_id = ? AND last_asked_at >= ? GROUP BY priority`)
      .all(policy.id, stale) as { priority: number; n: number; oldest: number }[]) {
      waitingByPriority[r.priority as 0] = r.n;
      oldest = oldest === null ? r.oldest : Math.min(oldest, r.oldest);
    }
    const preempting = (db.prepare(`SELECT COUNT(*) AS n FROM leases WHERE policy_id = ? AND status = 'preempting'`).get(policy.id) as { n: number }).n;
    const load = gov.load(policy, now);
    const windowTokens = gov.windowTokens(policy, now);
    const recent = (db.prepare(`SELECT COALESCE(SUM(tokens_used),0) AS t FROM usage_ledger WHERE policy_id = ? AND recorded_at >= ?`).get(policy.id, now - 15 * 60_000) as { t: number }).t;
    const burnRatePerHour = recent * 4;
    const remaining = policy.window_token_budget * policy.hard_stop_pct - windowTokens;
    const adm = admit(policy, load);
    const count = (kind: string) =>
      (db.prepare(`SELECT COUNT(*) AS n FROM governor_events WHERE policy_id = ? AND kind = ? AND at >= ?`).get(policy.id, kind, now - DAY) as { n: number }).n;

    const windowMs = policy.window_seconds * 1000;
    const bucketMs = Math.max(60_000, Math.ceil(windowMs / 24 / 60_000) * 60_000);
    const nBuckets = Math.max(1, Math.ceil(windowMs / bucketMs));
    const start = now - windowMs;
    const usageSeries = Array.from({ length: nBuckets }, (_, i) => ({ at: start + i * bucketMs, tokens: 0 }));
    for (const s of db
      .prepare(`SELECT CAST((recorded_at - ?) / ? AS INTEGER) AS b, SUM(tokens_used) AS t FROM usage_ledger WHERE policy_id = ? AND recorded_at >= ? GROUP BY b`)
      .all(start, bucketMs, policy.id, start) as { b: number; t: number }[])
      usageSeries[Math.min(Math.max(s.b, 0), nBuckets - 1)]!.tokens += s.t;

    policies.push({
      policy,
      active: load.active,
      activeByPriority,
      preempting,
      sharedCap: policy.max_concurrent - policy.reserved_slots,
      waitingByPriority,
      oldestWaitingMs: oldest === null ? null : now - oldest,
      windowTokens,
      utilization: windowTokens / policy.window_token_budget,
      burnRatePerHour,
      projectedHardStopMs: burnRatePerHour > 0 && remaining > 0 ? Math.round((remaining / burnRatePerHour) * 3_600_000) : null,
      providerHoldMs: load.providerHoldMs,
      holdReason: policy.enabled ? adm.holdReason : 'policy disabled',
      admitted24h: count('admitted'),
      preempted24h: count('preempted'),
      rateLimited24h: count('rate_limited'),
      usageSeries,
    });
  }

  const running = db
    .prepare(
      `SELECT l.thread_id, l.policy_id, l.priority, l.role, c.title, c.project_id, l.acquired_at AS since, l.status, NULL AS reason,
              COALESCE(t.tokens_seen, 0) AS tokens
       FROM leases l LEFT JOIN thread_class c ON c.thread_id = l.thread_id LEFT JOIN thread_tokens t ON t.thread_id = l.thread_id
       ORDER BY l.priority, l.acquired_at`,
    )
    .all() as ThreadRow[];
  const waiting = db
    .prepare(
      `SELECT w.thread_id, w.policy_id, w.priority, w.role, c.title, c.project_id, w.first_seen_at AS since, 'waiting' AS status, w.reason,
              COALESCE(t.tokens_seen, 0) AS tokens
       FROM waiters w LEFT JOIN thread_class c ON c.thread_id = w.thread_id LEFT JOIN thread_tokens t ON t.thread_id = w.thread_id
       WHERE w.last_asked_at >= ?
       ORDER BY w.priority, w.first_seen_at LIMIT 500`,
    )
    .all(stale) as ThreadRow[];
  const recentEvents = db.prepare(`SELECT * FROM governor_events ORDER BY id DESC LIMIT ?`).all(opts.eventsLimit ?? 50) as GovernorEvent[];
  const sum = (f: (p: PolicyStats) => number) => policies.reduce((a, p) => a + f(p), 0);

  return {
    generatedAt: now,
    policies,
    running,
    waiting,
    recentEvents,
    totals: {
      running: running.length,
      waiting: waiting.length,
      admitted24h: sum((p) => p.admitted24h),
      preempted24h: sum((p) => p.preempted24h),
      rateLimited24h: sum((p) => p.rateLimited24h),
    },
  };
}
