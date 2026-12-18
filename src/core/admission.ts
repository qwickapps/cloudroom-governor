import type { ModelPolicy, Priority } from './types.js';

export interface ModelLoad {
  /** Threads holding a slot (running or being preempted). */
  active: number;
  /** Of those, how many are P0. */
  activeP0: number;
  /** Tokens used in the rolling window / window_token_budget. */
  utilization: number;
  /** ms since the last admitted start on this policy. */
  msSinceLastLaunch: number;
  /** ms left on a provider rate-limit hold; 0 when none. */
  providerHoldMs: number;
}

export interface Admission {
  /** A P0 thread could start now. */
  p0: boolean;
  /** Least important tier (highest number) a non-P0 thread may start at now; -1 = none. */
  maxNonP0Priority: Priority | -1;
  /** Why non-P0 work is held, in words for the dashboard and the queued card. Null when it isn't. */
  holdReason: string | null;
  /** When the hold is a timer (pacing or a provider hold): ms until it may clear. */
  retryInMs: number | null;
}

/**
 * The admission rule for one policy. Pure, so the scheduler, the dashboard and tests share it.
 *
 *  - Hard stop or provider rate-limit hold: nothing starts, P0 included.
 *  - P0: any free slot.
 *  - Non-P0: a free *shared* slot (max - reserved, counted against non-P0 threads only),
 *    the shared budget (below 1 - reserved_budget_pct), the pacing interval, and the tier's
 *    own budget threshold (P3 below p3_pause_pct, P2 below p2_pause_pct).
 */
export function admit(policy: ModelPolicy, load: ModelLoad): Admission {
  if (load.providerHoldMs > 0) {
    return { p0: false, maxNonP0Priority: -1, holdReason: `provider is rate limited for ${secs(load.providerHoldMs)}`, retryInMs: load.providerHoldMs };
  }
  if (load.utilization >= policy.hard_stop_pct) {
    return { p0: false, maxNonP0Priority: -1, holdReason: `budget at the hard stop (${pct(load.utilization)} used)`, retryInMs: null };
  }
  const free = policy.max_concurrent - load.active;
  const p0 = free > 0;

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

  const sharedCap = policy.max_concurrent - policy.reserved_slots;
  const nonP0Active = load.active - load.activeP0;
  if (free <= 0) return { p0, maxNonP0Priority: -1, holdReason: `${load.active} of ${policy.max_concurrent} threads running`, retryInMs: null };
  if (nonP0Active >= sharedCap)
    return {
      p0,
      maxNonP0Priority: -1,
      holdReason: `${nonP0Active} of ${sharedCap} shared slots in use; ${policy.reserved_slots} kept for P0`,
      retryInMs: null,
    };
  if (byBudget === 0) return { p0, maxNonP0Priority: -1, holdReason: budgetReason, retryInMs: null };
  if (load.msSinceLastLaunch < policy.min_launch_interval_ms) {
    const left = policy.min_launch_interval_ms - load.msSinceLastLaunch;
    return { p0, maxNonP0Priority: -1, holdReason: `pacing launches; next start in ${secs(left)}`, retryInMs: left };
  }
  return { p0, maxNonP0Priority: byBudget, holdReason: budgetReason, retryInMs: null };
}

/** Whether a thread of this priority may start under this admission. */
export function allows(adm: Admission, priority: Priority): boolean {
  return priority === 0 ? adm.p0 : adm.maxNonP0Priority >= priority;
}

function pct(x: number): string {
  return `${Math.round(x * 1000) / 10}%`;
}

function secs(ms: number): string {
  return ms < 1000 ? `${ms} ms` : `${Math.ceil(ms / 1000)} s`;
}
