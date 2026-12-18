import type { ModelPolicy, Priority } from './types.js';

export interface ModelLoad {
  /** Leases in 'starting' or 'running' state. */
  active: number;
  /** Of those, how many are P0. */
  activeP0: number;
  /** Tokens used in the rolling window / window_token_budget. */
  utilization: number;
  /** ms since the last launch of any priority on this model. */
  msSinceLastLaunch: number;
}

export interface Admission {
  /** A P0 task could start now (a slot is free and the budget isn't at the hard stop). */
  p0: boolean;
  /** Highest priority number (least important) a non-P0 task may have to start now; -1 = none. */
  maxNonP0Priority: Priority | -1;
  /** Why non-P0 work is held, for the dashboard. Null when it isn't. */
  holdReason: string | null;
}

/**
 * Pure admission rule for one model. Changes from the spec's sample code:
 *  - Reserved slots are counted against non-P0 leases (the "3 shared, 1 P0" reading of
 *    Section 4). The spec closed the shared pool whenever free slots <= reserved_slots,
 *    which kept the reserve closed even while a P0 already held it.
 *  - Budget tiers and pacing are combined into one answer instead of overwriting each other.
 */
export function admit(policy: ModelPolicy, load: ModelLoad): Admission {
  const free = policy.max_concurrent - load.active;
  if (load.utilization >= policy.hard_stop_pct) {
    return { p0: false, maxNonP0Priority: -1, holdReason: `budget at hard stop (${pct(load.utilization)})` };
  }
  const p0 = free > 0;

  let byBudget: Priority | 0 = 3;
  let budgetReason: string | null = null;
  if (load.utilization >= 1 - policy.reserved_budget_pct) {
    byBudget = 0;
    budgetReason = `shared budget used (${pct(load.utilization)}); reserve is P0-only`;
  } else if (load.utilization >= policy.p2_pause_pct) {
    byBudget = 1;
    budgetReason = `P2/P3 paused at ${pct(load.utilization)} utilization`;
  } else if (load.utilization >= policy.p3_pause_pct) {
    byBudget = 2;
    budgetReason = `P3 paused at ${pct(load.utilization)} utilization`;
  }

  const sharedCap = policy.max_concurrent - policy.reserved_slots;
  const nonP0Active = load.active - load.activeP0;
  if (free <= 0) return { p0, maxNonP0Priority: -1, holdReason: `all ${policy.max_concurrent} slots in use` };
  if (nonP0Active >= sharedCap)
    return { p0, maxNonP0Priority: -1, holdReason: `shared slots full (${nonP0Active}/${sharedCap}); ${policy.reserved_slots} reserved for P0` };
  if (byBudget === 0) return { p0, maxNonP0Priority: -1, holdReason: budgetReason };
  if (load.msSinceLastLaunch < policy.min_launch_interval_ms)
    return { p0, maxNonP0Priority: -1, holdReason: `pacing (${policy.min_launch_interval_ms - load.msSinceLastLaunch} ms left)` };
  return { p0, maxNonP0Priority: byBudget as Priority, holdReason: budgetReason };
}

function pct(x: number): string {
  return `${Math.round(x * 1000) / 10}%`;
}

/** Exponential backoff with a cap: base * 2^(attempt-1). */
export function backoffMs(attempt: number, baseMs: number, maxMs: number): number {
  const n = Math.max(1, attempt);
  return Math.min(maxMs, baseMs * 2 ** Math.min(n - 1, 30));
}
