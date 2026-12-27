import type { ModelPolicy, Priority } from './types.js';

export interface ModelLoad {
  /** Threads holding a slot (running or being preempted). */
  active: number;
  /** Of those, how many are P0. */
  activeP0: number;
  /** How full the budget is: account usage when read, else tokens in the window / window_token_budget. */
  utilization: number;
  /** ms since the last admitted start on this policy. */
  msSinceLastLaunch: number;
  /** ms left on a provider rate-limit hold; 0 when none. */
  providerHoldMs: number;
  /**
   * Least important tier the usage projection allows (3 = no limit from it). At the current rate a
   * usage window would reach its limit before it resets: P3 is held; well before: P2 too.
   */
  paceMaxPriority?: Priority;
  paceReason?: string | null;
  /**
   * Points of slack below the stepped pace line of the tightest account window (allowance minus
   * used). Null when no account window with a known length applies.
   */
  slack?: number | null;
  /** That window's label, for the reason. */
  slackLabel?: string | null;
  /** How far it is used and what its pace line allows by now, in percent. */
  slackUsed?: number | null;
  /** Points running work and one more start are forecast to use (already taken off `slack`). */
  slackCommitted?: number | null;
  slackAllowance?: number | null;
  /**
   * The fullest account window (0..1), for the hard stop. `utilization` drives the tier
   * thresholds and, with the pace line on, leaves out windows that have a pace line.
   */
  peak?: number;
  /** Slack plus the pace reserve: P1 may use the line and the reserve, not past it. */
  p1Slack?: number | null;
  /** When that window's pace line next rises above what is used. */
  opensAt?: number | null;
  /** When P1 starts again after use passed the line and the reserve. */
  p1OpensAt?: number | null;
  /** P2/P3 need at least this much slack (min_slack_pct). */
  minSlack?: number;
  /** Multiplier on min_launch_interval_ms as slack shrinks (1 = full speed). */
  intervalFactor?: number;
  /** The account is used up (at p0_stop_pct of a window): nothing starts, P0 included. */
  exhausted?: { reason: string; until: number | null } | null;
  /** The account's daily cap is reached: P2/P3 wait until the day ends. */
  dayCap?: { reason: string; until: number } | null;
  /** An account running ahead keeps this reserve for P0 and interactive turns. */
  ahead?: boolean;
  emergencyReserve?: { reason: string; until: number | null } | null;
  /** The operator's hold on new work. */
  holdNew?: boolean;
  /** Set when the budget fell back to tokens because account usage can't be read; shown with budget holds. */
  degraded?: string | null;
}

/** Why work is held: lets the router tell a capacity hold (worth moving for) from a queue. */
export type HoldKind = 'rate_limit' | 'exhausted' | 'hard_stop' | 'slots' | 'budget' | 'pace' | 'day_cap' | 'interval' | 'operator';

/** Holds that mean this lane has no budget to give, so the work may move to another lane. */
export const CAPACITY_HOLDS: readonly HoldKind[] = ['rate_limit', 'exhausted', 'hard_stop', 'budget', 'pace', 'day_cap'];

export interface Admission {
  /** A P0 thread could start now. */
  p0: boolean;
  /** Running ahead does not let interactive work spend the shared reserve. */
  p1?: false;
  /** Why P0 can't start (null when it can). */
  p0Kind: HoldKind | null;
  /** Least important tier (highest number) a non-P0 thread may start at now; -1 = none. */
  maxNonP0Priority: Priority | -1;
  /** Why non-P0 work is held, in words for the dashboard and the queued card. Null when it isn't. */
  holdReason: string | null;
  /** The kind of hold on the tiers that are held. */
  kind: HoldKind | null;
  /** When the hold is a timer (pacing, a provider hold, the pace line, a day cap): ms until it may clear. */
  retryInMs: number | null;
}

/**
 * The admission rule for one policy. Pure, so the scheduler, the dashboard, the router and tests
 * share it. In order:
 *
 *  - Provider rate-limit hold: nothing starts, P0 included (the provider would refuse it).
 *  - Account used up (p0_stop_pct of a window): nothing starts, P0 included, until the reset.
 *  - Hard stop: only P0 starts (on the reserve). The router first tries to move P0 elsewhere.
 *  - P0: any free slot.
 *  - Operator hold: no non-P0 work.
 *  - Non-P0: a free shared slot, the shared budget, the tier's budget threshold, the account's
 *    daily cap (P2/P3), the pace line (P2/P3 need min_slack_pct of slack; they start again when
 *    the line opens), the projection hold, and the launch interval stretched as slack shrinks.
 */
export function admit(policy: ModelPolicy, load: ModelLoad, now = 0): Admission {
  const held = (kind: HoldKind, reason: string, retryInMs: number | null, p0: boolean, p0Kind: HoldKind | null = null, max: Priority | -1 = -1): Admission => ({
    p0,
    ...(load.ahead && load.utilization >= 1 - policy.reserved_budget_pct ? { p1: false as const } : {}),
    p0Kind: p0 ? null : p0Kind ?? kind,
    maxNonP0Priority: max,
    holdReason: reason,
    kind,
    retryInMs,
  });
  if (load.providerHoldMs > 0) return held('rate_limit', `provider is rate limited for ${secs(load.providerHoldMs)}`, load.providerHoldMs, false);
  if (load.exhausted) {
    const left = load.exhausted.until !== null ? Math.max(1000, load.exhausted.until - now) : null;
    return held('exhausted', load.exhausted.reason, left, false);
  }
  const free = policy.max_concurrent - load.active;
  const p0 = free > 0;
  const p0Kind: HoldKind | null = p0 ? null : 'slots';
  const peak = Math.max(load.peak ?? 0, load.utilization);
  if (peak >= policy.hard_stop_pct) {
    return held('hard_stop', `budget at the hard stop (${pct(peak)} used); only P0 starts${load.degraded ? ` (${load.degraded})` : ''}`, null, p0, p0Kind);
  }
  if (load.holdNew) return held('operator', 'new work is on hold (operator switch)', null, p0, p0Kind);

  let byBudget: Priority = 3;
  let budgetReason: string | null = null;
  if (load.utilization >= 1 - policy.reserved_budget_pct) {
    byBudget = 0;
    budgetReason = `shared budget used (${pct(load.utilization)}); the rest is kept for P0`;
  } else if (load.utilization >= policy.p2_pause_pct) {
    byBudget = 1;
    budgetReason = `P2 and P3 held at ${pct(load.utilization)} of the budget`;
  } else if (load.utilization >= policy.p3_pause_pct) {
    byBudget = 2;
    budgetReason = `P3 held at ${pct(load.utilization)} of the budget`;
  }

  // Per-account ahead work uses its own emergency reserve rather than fixed P2/P3 thresholds.
  if (load.ahead) { byBudget = 3; budgetReason = null; }

  const sharedCap = policy.max_concurrent - policy.reserved_slots;
  const nonP0Active = load.active - load.activeP0;
  if (free <= 0) return held('slots', `${load.active} of ${policy.max_concurrent} threads running`, null, p0, p0Kind);
  if (nonP0Active >= sharedCap) {
    return held('slots', `${nonP0Active} of ${sharedCap} shared slots in use; ${policy.reserved_slots} kept for P0`, null, p0, p0Kind);
  }
  if (budgetReason && load.degraded) budgetReason = `${budgetReason} (${load.degraded})`;
  if (byBudget === 0) return held('budget', budgetReason!, null, p0, p0Kind);

  // Tiers the budget, day cap, pace line and projection allow: the strictest wins.
  const st: { max: Priority; kind: HoldKind | null; reason: string | null; retry: number | null } = {
    max: byBudget,
    kind: budgetReason ? 'budget' : null,
    reason: budgetReason,
    retry: null,
  };
  const tighten = (tier: Priority, k: HoldKind, why: string, retryMs: number | null) => {
    if (tier < st.max) Object.assign(st, { max: tier, kind: k, reason: why, retry: retryMs });
  };
  if (load.emergencyReserve) tighten(1, 'pace', load.emergencyReserve.reason, load.emergencyReserve.until !== null ? Math.max(1000, load.emergencyReserve.until - now) : null);
  if (load.dayCap) tighten(1, 'day_cap', load.dayCap.reason, Math.max(1000, load.dayCap.until - now));
  const minSlack = load.minSlack ?? 0;
  if (load.slack !== null && load.slack !== undefined && load.slack < minSlack) {
    const opens = load.opensAt ?? null;
    tighten(
      1,
      'pace',
      `${load.slackLabel ?? 'usage'} window is at ${round1(load.slackUsed ?? 0)}%${load.slackCommitted ? ` (${round1(load.slackCommitted)} more forecast for running work and this start)` : ''}; its pace line allows ${round1(load.slackAllowance ?? 0)}% by now, less ${minSlack} points kept spare${opens !== null ? `; P2 and P3 start again at ${utcWhen(opens)}` : ''}`,
      opens !== null ? Math.max(1000, opens - now) : null,
    );
  }
  if (load.p1Slack !== null && load.p1Slack !== undefined && load.p1Slack < 0) {
    const opens = load.p1OpensAt ?? null;
    tighten(0, 'pace', `${load.slackLabel ?? 'usage'} window is at ${round1(load.slackUsed ?? 0)}%, past its pace line and the reserve; only P0 starts${opens !== null ? `; P1 starts again at ${utcWhen(opens)}` : ''}${load.opensAt != null ? `, P2 and P3 at ${utcWhen(load.opensAt)}` : ''}`, opens !== null ? Math.max(1000, opens - now) : null);
  }
  const pace = load.paceMaxPriority ?? 3;
  if (pace < st.max) tighten(pace, 'pace', load.paceReason ?? 'usage pace too high', null);
  if (st.max === 0) return held(st.kind ?? 'budget', st.reason ?? 'held', st.retry, p0, p0Kind);

  const interval = policy.min_launch_interval_ms * (load.intervalFactor ?? 1);
  if (load.msSinceLastLaunch < interval) {
    const left = Math.ceil(interval - load.msSinceLastLaunch);
    return held('interval', `pacing launches${(load.intervalFactor ?? 1) > 1 ? ` (${round1(load.intervalFactor!)}x slower near the pace line)` : ''}; next start in ${secs(left)}`, left, p0, p0Kind);
  }
  return { p0, p0Kind, ...(load.ahead && load.utilization >= 1 - policy.reserved_budget_pct ? { p1: false as const } : {}), maxNonP0Priority: st.max, holdReason: st.reason, kind: st.kind, retryInMs: st.retry };
}

/**
 * Free capacity on the policy's shared slot pool: free slots, how many of those are taken by
 * non-P0 threads (sharedBusy), how many are open to all tiers (open), and how many are kept
 * for Urgent only (urgentOnly = free - open).
 */
export function slotRoom(policy: ModelPolicy, load: ModelLoad): { free: number; sharedBusy: number; open: number; urgentOnly: number } {
  const free = Math.max(0, policy.max_concurrent - load.active);
  const sharedBusy = load.active - load.activeP0;
  const open = Math.max(0, Math.min(free, policy.max_concurrent - policy.reserved_slots - sharedBusy));
  return { free, sharedBusy, open, urgentOnly: free - open };
}

/** Whether a thread of this priority may start under this admission. */
export function allows(adm: Admission, priority: Priority): boolean {
  return priority === 0 ? adm.p0 : (priority !== 1 || adm.p1 !== false) && adm.maxNonP0Priority >= priority;
}

/** The kind of hold that stops this priority (null when it may start). */
export function holdKindFor(adm: Admission, priority: Priority): HoldKind | null {
  if (allows(adm, priority)) return null;
  return priority === 0 ? adm.p0Kind : adm.kind;
}

function pct(x: number): string {
  return `${Math.round(x * 1000) / 10}%`;
}

function round1(x: number): number {
  return Math.round(x * 10) / 10;
}

function secs(ms: number): string {
  return ms < 1000 ? `${ms} ms` : `${Math.ceil(ms / 1000)} s`;
}

/** "Dec 29 13:00 UTC": hold messages name the day, not only the time. */
export function utcWhen(t: number): string {
  const d = new Date(t);
  return `${d.toLocaleString('en-US', { month: 'short', timeZone: 'UTC' })} ${d.getUTCDate()} ${d.toISOString().slice(11, 16)} UTC`;
}
