import { describe, expect, it } from 'vitest';
import { admit, backoffMs } from '../../src/admission.js';
import type { ModelPolicy } from '../../src/types.js';

const qwen: ModelPolicy = {
  model_id: 'local/qwen4-35b-a3b',
  display_name: 'Qwen',
  provider: 'opencode',
  cli_model: null,
  max_concurrent: 4,
  reserved_slots: 1,
  window_seconds: 3600,
  window_token_budget: 2_000_000,
  reserved_budget_pct: 0.25,
  min_launch_interval_ms: 2000,
  p2_pause_pct: 0.7,
  p3_pause_pct: 0.55,
  hard_stop_pct: 0.98,
  enabled: 1,
  updated_at: 0,
};
const idle = { active: 0, activeP0: 0, utilization: 0, msSinceLastLaunch: 1e9 };

describe('admit', () => {
  it('admits every tier on an idle model', () => {
    expect(admit(qwen, idle)).toEqual({ p0: true, maxNonP0Priority: 3, holdReason: null });
  });

  it('keeps the reserved slot for P0 once the shared slots are full', () => {
    const a = admit(qwen, { ...idle, active: 3 });
    expect(a.p0).toBe(true);
    expect(a.maxNonP0Priority).toBe(-1);
    expect(a.holdReason).toMatch(/shared slots full \(3\/3\)/);
  });

  it('lets non-P0 work use a shared slot while a P0 holds the reserve (spec bug fix)', () => {
    // 1 P0 + 2 P2 running: 1 slot free and it is a shared one.
    const a = admit(qwen, { ...idle, active: 3, activeP0: 1 });
    expect(a.maxNonP0Priority).toBe(3);
  });

  it('closes everything when all slots are in use', () => {
    const a = admit(qwen, { ...idle, active: 4, activeP0: 1 });
    expect(a).toMatchObject({ p0: false, maxNonP0Priority: -1 });
    expect(a.holdReason).toMatch(/all 4 slots/);
  });

  it('paces non-P0 launches but not P0', () => {
    const a = admit(qwen, { ...idle, msSinceLastLaunch: 500 });
    expect(a).toMatchObject({ p0: true, maxNonP0Priority: -1 });
    expect(a.holdReason).toMatch(/pacing \(1500 ms left\)/);
  });

  it.each([
    [0.54, 3],
    [0.55, 2],
    [0.69, 2],
    [0.7, 1],
    [0.749, 1],
    [0.75, -1],
    [0.97, -1],
  ])('budget tiers at %s utilization allow up to P%s', (u, max) => {
    expect(admit(qwen, { ...idle, utilization: u }).maxNonP0Priority).toBe(max);
  });

  it('lets P0 draw on the reserved budget but not past the hard stop', () => {
    expect(admit(qwen, { ...idle, utilization: 0.9 }).p0).toBe(true);
    const stop = admit(qwen, { ...idle, utilization: 0.98 });
    expect(stop).toMatchObject({ p0: false, maxNonP0Priority: -1 });
    expect(stop.holdReason).toMatch(/hard stop/);
  });

  it('treats reserved_slots = max_concurrent as a P0-only model', () => {
    const p0only = { ...qwen, max_concurrent: 2, reserved_slots: 2 };
    expect(admit(p0only, idle)).toMatchObject({ p0: true, maxNonP0Priority: -1 });
  });
});

describe('backoffMs', () => {
  it('doubles per attempt up to the cap', () => {
    expect([1, 2, 3, 4].map((n) => backoffMs(n, 15_000, 100_000))).toEqual([15_000, 30_000, 60_000, 100_000]);
    expect(backoffMs(0, 1000, 10_000)).toBe(1000);
    expect(backoffMs(500, 1000, 10_000)).toBe(10_000);
  });
});
