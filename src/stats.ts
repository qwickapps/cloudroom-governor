import { admit } from './admission.js';
import type { UsageGovernor } from './governor.js';
import { listPolicies } from './policies.js';
import type { GovernorEvent, LeaseRow, ModelPolicy, QueueRow } from './types.js';

export interface ModelStats {
  policy: ModelPolicy;
  active: number;
  activeByPriority: [number, number, number, number];
  sharedCap: number;
  queuedByPriority: [number, number, number, number];
  oldestQueuedMs: number | null;
  windowTokens: number;
  utilization: number;
  /** Utilization over the last 15 minutes, projected to a full window. */
  burnRatePerHour: number;
  projectedExhaustionMs: number | null;
  holdReason: string | null;
  preemptions24h: number;
  dispatches24h: number;
  failures24h: number;
  /** Token usage per time bucket across the window (oldest first, about 24 buckets). */
  usageSeries: { at: number; tokens: number }[];
}

export interface StatusSnapshot {
  generatedAt: number;
  models: ModelStats[];
  leases: Pick<LeaseRow, 'lease_id' | 'thread_id' | 'model_id' | 'priority' | 'role' | 'project_id' | 'title' | 'acquired_at' | 'tokens_seen' | 'status'>[];
  queue: Pick<QueueRow, 'queue_id' | 'model_id' | 'priority' | 'role' | 'project_id' | 'title' | 'enqueued_at' | 'not_before' | 'attempts' | 'last_error' | 'resumed_from_thread'>[];
  recentEvents: GovernorEvent[];
  totals: { active: number; queued: number; preemptions24h: number; dispatches24h: number; failures24h: number };
}

const DAY = 86_400_000;

export function snapshot(gov: UsageGovernor, opts: { eventsLimit?: number } = {}): StatusSnapshot {
  const { db, clock } = gov;
  const now = clock.now();
  const models: ModelStats[] = [];

  for (const policy of listPolicies(db)) {
    const activeRows = db
      .prepare(`SELECT priority, COUNT(*) AS n FROM active_leases WHERE model_id = ? AND status IN ('starting','running') GROUP BY priority`)
      .all(policy.model_id) as { priority: number; n: number }[];
    const queuedRows = db
      .prepare(`SELECT priority, COUNT(*) AS n, MIN(enqueued_at) AS oldest FROM dispatch_queue WHERE model_id = ? AND status IN ('queued','dispatching') GROUP BY priority`)
      .all(policy.model_id) as { priority: number; n: number; oldest: number }[];
    const activeByPriority: [number, number, number, number] = [0, 0, 0, 0];
    for (const r of activeRows) activeByPriority[r.priority as 0] = r.n;
    const queuedByPriority: [number, number, number, number] = [0, 0, 0, 0];
    let oldest: number | null = null;
    for (const r of queuedRows) {
      queuedByPriority[r.priority as 0] = r.n;
      oldest = oldest === null ? r.oldest : Math.min(oldest, r.oldest);
    }
    const active = activeByPriority.reduce((a, b) => a + b, 0);
    const windowTokens = gov.windowTokens(policy, now);
    const utilization = windowTokens / policy.window_token_budget;
    const recent = (
      db.prepare(`SELECT COALESCE(SUM(tokens_used),0) AS t FROM usage_ledger WHERE model_id = ? AND recorded_at >= ?`).get(policy.model_id, now - 15 * 60_000) as { t: number }
    ).t;
    const burnRatePerHour = recent * 4;
    const remaining = policy.window_token_budget * policy.hard_stop_pct - windowTokens;
    const projectedExhaustionMs = burnRatePerHour > 0 && remaining > 0 ? Math.round((remaining / burnRatePerHour) * 3_600_000) : null;
    const last = db.prepare(`SELECT last_launch_at FROM model_state WHERE model_id = ?`).get(policy.model_id) as { last_launch_at: number } | undefined;
    const adm = admit(policy, {
      active,
      activeP0: activeByPriority[0],
      utilization,
      msSinceLastLaunch: now - (last?.last_launch_at ?? 0),
    });
    const countEvents = (kind: string) =>
      (db.prepare(`SELECT COUNT(*) AS n FROM governor_events WHERE model_id = ? AND kind = ? AND at >= ?`).get(policy.model_id, kind, now - DAY) as { n: number }).n;

    const bucketMs = Math.max(60_000, Math.ceil((policy.window_seconds * 1000) / 24 / 60_000) * 60_000);
    const start = now - policy.window_seconds * 1000;
    const series = db
      .prepare(
        `SELECT CAST((recorded_at - ?) / ? AS INTEGER) AS b, SUM(tokens_used) AS t FROM usage_ledger
         WHERE model_id = ? AND recorded_at >= ? GROUP BY b ORDER BY b`,
      )
      .all(start, bucketMs, policy.model_id, start) as { b: number; t: number }[];
    const nBuckets = Math.ceil((policy.window_seconds * 1000) / bucketMs);
    const usageSeries = Array.from({ length: nBuckets }, (_, i) => ({ at: start + i * bucketMs, tokens: 0 }));
    for (const s of series) usageSeries[Math.min(Math.max(s.b, 0), nBuckets - 1)]!.tokens += s.t;

    models.push({
      policy,
      active,
      activeByPriority,
      sharedCap: policy.max_concurrent - policy.reserved_slots,
      queuedByPriority,
      oldestQueuedMs: oldest === null ? null : now - oldest,
      windowTokens,
      utilization,
      burnRatePerHour,
      projectedExhaustionMs,
      holdReason: policy.enabled ? adm.holdReason : 'policy disabled',
      preemptions24h: countEvents('preempted'),
      dispatches24h: countEvents('dispatched'),
      failures24h: countEvents('spawn_failed') + countEvents('gave_up'),
      usageSeries,
    });
  }

  const leases = db
    .prepare(
      `SELECT lease_id, thread_id, model_id, priority, role, project_id, title, acquired_at, tokens_seen, status
       FROM active_leases WHERE status IN ('starting','running') ORDER BY priority, acquired_at`,
    )
    .all() as StatusSnapshot['leases'];
  const queue = db
    .prepare(
      `SELECT queue_id, model_id, priority, role, project_id, title, enqueued_at, not_before, attempts, last_error, resumed_from_thread
       FROM dispatch_queue WHERE status IN ('queued','dispatching') ORDER BY model_id, priority, enqueued_at LIMIT 500`,
    )
    .all() as StatusSnapshot['queue'];
  const recentEvents = db
    .prepare(`SELECT * FROM governor_events ORDER BY id DESC LIMIT ?`)
    .all(opts.eventsLimit ?? 50) as GovernorEvent[];

  return {
    generatedAt: now,
    models,
    leases,
    queue,
    recentEvents,
    totals: {
      active: models.reduce((a, m) => a + m.active, 0),
      queued: models.reduce((a, m) => a + m.queuedByPriority.reduce((x, y) => x + y, 0), 0),
      preemptions24h: models.reduce((a, m) => a + m.preemptions24h, 0),
      dispatches24h: models.reduce((a, m) => a + m.dispatches24h, 0),
      failures24h: models.reduce((a, m) => a + m.failures24h, 0),
    },
  };
}
