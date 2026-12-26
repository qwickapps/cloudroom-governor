import { waitInfo } from './waitkind.js';
import { nameMachines } from './machines.js';
import { admit, allows, slotRoom } from './admission.js';
import type { GovernorCore } from './governor.js';
import { governsProvider, listPolicies } from './policies.js';
import { accountDayBurn, quotaView, type QuotaView } from './quota.js';
import { resetAdvice, resetHook } from './resets.js';
import { getSettings } from './settings.js';
import type { DB } from './schema.js';
import { getSource, sourceOf } from './upstreams.js';
import type { GovernorEvent, ModelPolicy, Priority } from './types.js';
import type { HoldKind } from './admission.js';

export interface PolicyStats {
  policy: ModelPolicy;
  active: number;
  activeByPriority: [number, number, number, number];
  preempting: number;
  sharedCap: number;
  waitingByPriority: [number, number, number, number];
  oldestWaitingMs: number | null;
  windowTokens: number;
  /** Budget use, 0..1: account usage (stricter window) when budgetSource is 'account', else window tokens / budget. */
  utilization: number;
  budgetSource: 'account' | 'tokens';
  /** Why the token budget is used although the policy names a quota provider, if it does. */
  budgetNote: string | null;
  /** The account usage windows, with pace forecast, for a policy with a quota provider. */
  quota: QuotaView | null;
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
  /** The account the budget is read from (its own setting, or found by itself). */
  quotaProvider: string | null;
  /** The tightest window's pace line, in percent; null without one. */
  pace: { label: string; used: number; allowance: number; slack: number; committed: number; minSlack: number; opensAt: number | null; intervalFactor: number } | null;
  /** Points of the account's longest window used today, and the daily cap. */
  today: { pct: number; cap: number; endsAt: number } | null;
  /** Added by the governor for a provider nothing covered. */
  auto: boolean;
  /** The source its models are spent from, when someone set one (Settings, Ask, a change), and who. */
  source: { id: string; kind: string; setBy: string | null } | null;
  /** What routing does with it: false only when its account is unknown (runs only when picked). */
  routable: boolean;
  /** What the policy's work is spent from: an account, a local machine, its own token budget, or an unknown upstream. */
  poolKind: 'account' | 'local' | 'tokens' | 'unverified';
  /** How many slots are busy with non-P0 work (the shared pool minus P0 holds). */
  sharedBusy: number;
  /** How many slots are open to all tiers (held only for Urgent when urgentOnly is positive). */
  openSlots: number;
  /** How many open slots are kept for Urgent only. */
  urgentOnlySlots: number;
  /** The kind of hold on this lane, or null when its tiers may start. */
  holdKind: HoldKind | null;
  /** Whether each priority (0..3) may start under this lane's admission. */
  admits: [boolean, boolean, boolean, boolean];
}

export interface LaneRow {
  thread_id: string;
  title: string | null;
  home: string;
  current: string;
  since: number;
  returnTicks: number;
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
  /** Held, but not for capacity: it needs a resend or a pick (its move was refused, or its queued message asks for another model). */
  stuck?: boolean;
  /** Cloudroom refused a switch: Optimus asks again by itself (not stuck). */
  retry?: boolean;
  tokens: number;
  /** The thread's preset, when it has one. */
  preset: string | null;
  /** The harness and model it runs on now (where Optimus moved it, if it did). */
  provider: string | null;
  model: string | null;
}

/** A usage reset as the page shows it, with what Optimus advises about it now. */
export interface ResetRow {
  id: string;
  account: string;
  expiresAt: number;
  note: string | null;
  usedAt: number | null;
  /** push: pacing is off, work uses the quota; use_now: press the reset; used, expired, off. */
  state: 'push' | 'use_now' | 'used' | 'expired' | 'off';
  why: string;
  howTo: string;
  /** Whether Optimus can press it itself (a provider hook with a supported way). */
  automatic: boolean;
}

export interface StatusSnapshot {
  generatedAt: number;
  /** Usage resets entered, newest expiry last; used or expired ones for a day after. */
  resets: ResetRow[];
  /** Accounts a reset can be entered for (those Optimus reads usage of). */
  resetAccounts: string[];
  /** Machines short of room, where new agent work waits. */
  busyHosts: { hostId: string | null; name: string; why: string; since: number }[];
  /** How old the provider names and lists are, and the machines the latest refresh could not read. */
  providers?: { at: number | null; missed: string[] };
  policies: PolicyStats[];
  running: ThreadRow[];
  waiting: ThreadRow[];
  recentEvents: GovernorEvent[];
  /** Threads moved off their home model, and how close each is to going back. */
  lanes: LaneRow[];
  /** Providers (offered by the host, or seen in the last 24 h) that no policy covers for every model. */
  ungoverned: { provider: string; models: string[] }[];
  totals: { running: number; waiting: number; admitted24h: number; preempted24h: number; rateLimited24h: number };
}

const DAY = 86_400_000;

export function snapshot(gov: GovernorCore, opts: { eventsLimit?: number; hostProviders?: string[] } = {}): StatusSnapshot {
  const { db } = gov;
  const now = gov.clock.now();
  const settings = getSettings(db);
  const stale = now - settings.waiter_stale_ms;
  const policies: PolicyStats[] = [];

  for (const policy of listPolicies(db)) {
    const activeByPriority: [number, number, number, number] = [0, 0, 0, 0];
    for (const r of db
      .prepare(`SELECT l.priority, COUNT(*) AS n FROM leases l JOIN lease_policies lp ON lp.thread_id = l.thread_id WHERE lp.policy_id = ? GROUP BY l.priority`)
      .all(policy.id) as { priority: number; n: number }[])
      activeByPriority[r.priority as 0] = r.n;
    const waitingByPriority: [number, number, number, number] = [0, 0, 0, 0];
    let oldest: number | null = null;
    for (const r of db
      .prepare(`SELECT priority, COUNT(*) AS n, MIN(first_seen_at) AS oldest FROM waiters WHERE policy_id = ? AND last_asked_at >= ? AND stuck = 0 GROUP BY priority`)
      .all(policy.id, stale) as { priority: number; n: number; oldest: number }[]) {
      waitingByPriority[r.priority as 0] = r.n;
      oldest = oldest === null ? r.oldest : Math.min(oldest, r.oldest);
    }
    const preempting = (
      db.prepare(`SELECT COUNT(*) AS n FROM leases l JOIN lease_policies lp ON lp.thread_id = l.thread_id WHERE lp.policy_id = ? AND l.status = 'preempting'`).get(policy.id) as { n: number }
    ).n;
    const load = gov.load(policy, now, settings);
    const budget = gov.budget(policy, now, settings);
    const windowTokens = gov.windowTokens(policy, now);
    const recent = (db.prepare(`SELECT COALESCE(SUM(tokens_used),0) AS t FROM usage_ledger WHERE policy_id = ? AND recorded_at >= ?`).get(policy.id, now - 15 * 60_000) as { t: number }).t;
    const burnRatePerHour = recent * 4;
    const remaining = policy.window_token_budget * policy.hard_stop_pct - windowTokens;
    const adm = admit(policy, load, now);
    const room = slotRoom(policy, load);
    const qp = gov.quotaProviderFor(policy);
    const day = qp && budget.source === 'account' ? accountDayBurn(db, qp, now) : null;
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

    // The source of its models as routing sees it (laneKind), and who set it.
    const laneModel = policy.model_pattern === '*' ? null : policy.model_pattern;
    const srcId = sourceOf(policy.provider, laneModel);
    const srcRow = srcId ? getSource(db, srcId) : undefined;
    const source = srcRow && srcRow.kind !== 'unknown' ? { id: srcRow.id, kind: srcRow.kind, setBy: sourceSetBy(db, srcRow.id) } : null;
    const routable = gov.laneKind({ provider: policy.provider, model: laneModel }, null) !== 'unverified';
    policies.push({
      policy,
      source,
      routable,
      active: load.active,
      activeByPriority,
      preempting,
      sharedCap: policy.max_concurrent - policy.reserved_slots,
      waitingByPriority,
      oldestWaitingMs: oldest === null ? null : now - oldest,
      windowTokens,
      utilization: budget.peak ?? budget.utilization,
      budgetSource: budget.source,
      budgetNote: budget.fallbackReason ?? (budget.inflight ? `includes ${Math.round(budget.inflight * 100)} points reserved for threads started since the last reading` : null),
      quota: budget.quota,
      burnRatePerHour,
      projectedHardStopMs:
        budget.source === 'account'
          ? (() => {
              const t = (budget.quota?.windows ?? []).map((w) => w.limitAt).filter((x): x is number => x !== null);
              return t.length ? Math.max(0, Math.min(...t) - now) : null;
            })()
          : burnRatePerHour > 0 && remaining > 0
            ? Math.round((remaining / burnRatePerHour) * 3_600_000)
            : null,
      providerHoldMs: load.providerHoldMs,
      holdReason: policy.enabled ? adm.holdReason : 'policy disabled',
      admitted24h: count('admitted'),
      preempted24h: count('preempted'),
      rateLimited24h: count('rate_limited'),
      usageSeries,
      quotaProvider: qp,
      pace:
        load.slack !== null && load.slack !== undefined && load.slackUsed !== null && load.slackUsed !== undefined
          ? {
              label: load.slackLabel ?? '',
              used: load.slackUsed,
              allowance: load.slackAllowance ?? 0,
              slack: load.slack,
              committed: load.slackCommitted ?? 0,
              minSlack: settings.min_slack_pct,
              opensAt: load.opensAt ?? null,
              intervalFactor: load.intervalFactor ?? 1,
            }
          : null,
      today: day ? { pct: day.pct, cap: settings.account_day_cap_pct, endsAt: day.day.endsAt } : null,
      auto: !!db.prepare(`SELECT 1 FROM auto_policy_seen WHERE policy_id = ?`).get(policy.id),
      poolKind: gov.poolKind(policy),
      sharedBusy: room.sharedBusy,
      openSlots: room.open,
      urgentOnlySlots: room.urgentOnly,
      holdKind: policy.enabled ? adm.kind : null,
      admits: policy.enabled ? ([0, 1, 2, 3].map((p) => allows(adm, p as Priority)) as [boolean, boolean, boolean, boolean]) : [false, false, false, false],
    });
  }

  const running = db
    .prepare(
      `SELECT l.thread_id, l.policy_id, l.priority, l.role, c.title, c.project_id, l.acquired_at AS since, l.status, NULL AS reason, c.preset,
              COALESCE(tl.current_provider, c.provider) AS provider, CASE WHEN tl.thread_id IS NOT NULL THEN tl.current_model ELSE c.model END AS model,
              (SELECT COALESCE(SUM(u.tokens_used), 0) FROM usage_ledger u WHERE u.thread_id = l.thread_id AND u.policy_id = l.policy_id) AS tokens
       FROM leases l LEFT JOIN thread_class c ON c.thread_id = l.thread_id LEFT JOIN thread_lanes tl ON tl.thread_id = l.thread_id
       ORDER BY l.priority, l.acquired_at`,
    )
    .all() as ThreadRow[];
  const waiting = db
    .prepare(
      `SELECT w.thread_id, w.policy_id, w.priority, w.role, c.title, c.project_id, w.first_seen_at AS since, 'waiting' AS status, w.reason, w.stuck AS stuck, c.preset,
              COALESCE(tl.current_provider, c.provider) AS provider, CASE WHEN tl.thread_id IS NOT NULL THEN tl.current_model ELSE c.model END AS model,
              (SELECT COALESCE(SUM(u.tokens_used), 0) FROM usage_ledger u WHERE u.thread_id = w.thread_id AND u.policy_id = w.policy_id) AS tokens
       FROM waiters w LEFT JOIN thread_class c ON c.thread_id = w.thread_id LEFT JOIN thread_lanes tl ON tl.thread_id = w.thread_id
       WHERE w.last_asked_at >= ?
       ORDER BY w.priority, w.first_seen_at LIMIT 500`,
    )
    .all(stale) as ThreadRow[];
  const kinds = waitInfo(db, now - stale, now);
  for (const w of waiting) {
    const k = kinds.get(w.thread_id)?.kind;
    w.stuck = k === 'stuck';
    w.retry = k === 'retry';
  }
  // Details written before a machine's name was known are named now: an id never shows.
  const recentEvents = (db.prepare(`SELECT * FROM governor_events ORDER BY id DESC LIMIT ?`).all(opts.eventsLimit ?? 50) as GovernorEvent[]).map((e) => (e.detail ? { ...e, detail: nameMachines(e.detail, gov.machines) } : e));
  const sum = (f: (p: PolicyStats) => number) => policies.reduce((a, p) => a + f(p), 0);

  const enabled = listPolicies(db, { enabledOnly: true });
  // Threads seen in the last day on a lane no policy covers now (one first seen before its lane
  // was added is covered now, and is not listed).
  const seen = (
    db.prepare(`SELECT DISTINCT provider, model FROM thread_class WHERE provider IS NOT NULL AND first_seen_at >= ?`).all(now - DAY) as { provider: string; model: string | null }[]
  ).filter((r) => gov.policiesFor(r.provider, r.model, enabled).length === 0);
  const byProvider = new Map<string, Set<string>>();
  for (const p of opts.hostProviders ?? []) if (!governsProvider(enabled, p)) byProvider.set(p, new Set());
  for (const r of seen) {
    const set = byProvider.get(r.provider) ?? new Set<string>();
    if (r.model) set.add(r.model);
    byProvider.set(r.provider, set);
  }
  const ungoverned = [...byProvider.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([provider, models]) => ({ provider, models: [...models].sort() }));

  const laneRows = db
    .prepare(
      `SELECT t.*, c.title FROM thread_lanes t LEFT JOIN thread_class c ON c.thread_id = t.thread_id ORDER BY t.since`,
    )
    .all() as { thread_id: string; title: string | null; home_provider: string; home_model: string | null; current_provider: string; current_model: string | null; since: number; return_ok_ticks: number }[];
  const lanes: LaneRow[] = laneRows.map((r) => ({
    thread_id: r.thread_id,
    title: r.title,
    home: r.home_model ? `${r.home_provider} (${r.home_model})` : r.home_provider,
    current: r.current_model ? `${r.current_provider} (${r.current_model})` : r.current_provider,
    since: r.since,
    returnTicks: r.return_ok_ticks,
  }));

  const resets: ResetRow[] = settings.usage_resets
    .filter((r) => (r.usedAt ?? r.expiresAt) > now - 24 * 3_600_000)
    .sort((a, b) => a.expiresAt - b.expiresAt)
    .map((r) => {
      const hook = resetHook(r.account);
      const base = { ...r, howTo: hook.howTo, automatic: !!hook.trigger };
      if (r.usedAt !== null) return { ...base, state: 'used' as const, why: 'Used. Pacing is back on for this account.' };
      if (r.expiresAt <= now) return { ...base, state: 'expired' as const, why: 'Expired before it was used.' };
      if (!settings.use_resets) return { ...base, state: 'off' as const, why: 'Using quota fully for resets is off in Settings, so this account is paced as usual.' };
      const view = quotaView(db, r.account, now, settings);
      const w = view.state === 'ok' ? view.windows.reduce<{ label: string; used: number } | null>((m, x) => (!m || x.used > m.used ? { label: x.label, used: x.used } : m), null) : null;
      return { ...base, ...resetAdvice(r, w, now, settings) };
    });
  // Accounts by provider id: one read on another machine (claude-code@host_…) is the same kind of
  // account, and a reset entered for the provider covers it too (openReset).
  const resetAccounts = [...new Set((db.prepare(`SELECT provider FROM quota_state ORDER BY provider`).all() as { provider: string }[]).map((r) => r.provider.split('@')[0]!))];

  return {
    generatedAt: now,
    resets,
    resetAccounts,
    providers: gov.providerAge(),
    busyHosts: [...gov.busyHosts.entries()].map(([k, v]) => ({ hostId: k || null, name: gov.roomName(k), why: v.why, since: v.since })),
    policies,
    running,
    waiting,
    recentEvents,
    lanes,
    ungoverned,
    totals: {
      running: running.length,
      waiting: waiting.length,
      admitted24h: sum((p) => p.admitted24h),
      preempted24h: sum((p) => p.preempted24h),
      rateLimited24h: sum((p) => p.rateLimited24h),
    },
  };
}

/** Who last set a source by a change (Settings, Ask, an agent), or null when none did. */
function sourceSetBy(db: DB, id: string): string | null {
  const rows = db.prepare(`SELECT who, ops FROM changes WHERE status = 'applied' AND ops LIKE ? ORDER BY id DESC`).all(`%${JSON.stringify(id)}%`) as { who: string; ops: string }[];
  for (const r of rows) {
    try {
      if ((JSON.parse(r.ops) as { kind?: string; id?: string }[]).some((o) => o.kind === 'source' && o.id === id)) return r.who;
    } catch {
      // not a change this can read
    }
  }
  return null;
}
