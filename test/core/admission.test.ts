import { describe, expect, it } from 'vitest';
import { admit, allows } from '../../src/core/admission.js';
import { policy } from '../helpers.js';

const idle = { active: 0, activeP0: 0, utilization: 0, msSinceLastLaunch: 1e9, providerHoldMs: 0 };

describe('admit', () => {
  it('lets every tier start on an idle policy', () => {
    const a = admit(policy(), idle);
    expect(a.p0).toBe(true);
    for (const p of [0, 1, 2, 3] as const) expect(allows(a, p)).toBe(true);
    expect(a.holdReason).toBeNull();
  });

  it('keeps the reserved slot for P0 once the shared slots are full', () => {
    const a = admit(policy({ max_concurrent: 4, reserved_slots: 1 }), { ...idle, active: 3 });
    expect(allows(a, 0)).toBe(true);
    expect(allows(a, 1)).toBe(false);
    expect(a.holdReason).toContain('3 of 3 shared slots');
  });

  it('does not count running P0 threads against the shared slots', () => {
    const a = admit(policy({ max_concurrent: 4, reserved_slots: 1 }), { ...idle, active: 3, activeP0: 1 });
    expect(allows(a, 2)).toBe(true);
  });

  it('holds everyone, P0 included, when every slot is taken', () => {
    const a = admit(policy(), { ...idle, active: 4 });
    expect(a.p0).toBe(false);
    expect(a.maxNonP0Priority).toBe(-1);
    expect(a.holdReason).toBe('4 of 4 threads running');
  });

  it('pauses P3 then P2 as the budget fills, and keeps the reserve for P0', () => {
    const p = policy({ p3_pause_pct: 0.55, p2_pause_pct: 0.7, reserved_budget_pct: 0.2 });
    expect(admit(p, { ...idle, utilization: 0.6 }).maxNonP0Priority).toBe(2);
    expect(admit(p, { ...idle, utilization: 0.75 }).maxNonP0Priority).toBe(1);
    const reserve = admit(p, { ...idle, utilization: 0.85 });
    expect(reserve.maxNonP0Priority).toBe(-1);
    expect(reserve.p0).toBe(true);
  });

  it('stops everything at the hard stop and during a provider hold', () => {
    const hard = admit(policy(), { ...idle, utilization: 0.99 });
    expect(hard.p0).toBe(false);
    expect(hard.holdReason).toContain('hard stop');
    const held = admit(policy(), { ...idle, providerHoldMs: 42_000 });
    expect(held.p0).toBe(false);
    expect(held.retryInMs).toBe(42_000);
    expect(held.holdReason).toContain('rate limited for 42 s');
  });

  it('paces non-P0 launches and says when the next one may start', () => {
    const a = admit(policy({ min_launch_interval_ms: 2000 }), { ...idle, msSinceLastLaunch: 500 });
    expect(allows(a, 0)).toBe(true);
    expect(allows(a, 1)).toBe(false);
    expect(a.retryInMs).toBe(1500);
  });
});
