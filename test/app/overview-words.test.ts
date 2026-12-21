// Review of 26869d8: the Overview's lane words name the tiers that are really held, and count slots.
import { describe, expect, it } from 'vitest';
import { accountRows } from '../../src/ui/Overview.js';
import type { StatusSnapshot } from '../../src/core/stats.js';

const lane = (over: Record<string, unknown>) =>
  ({
    policy: { id: 'l', display_name: 'Lane', enabled: 1, max_concurrent: 6, reserved_slots: 2, window_seconds: 3600, p2_pause_pct: 0.7, provider: 'x', model_pattern: 'y', quota_provider: null, upstream: null },
    active: 2,
    poolKind: 'tokens',
    utilization: 0.6,
    budgetNote: null,
    holdReason: null,
    quota: null,
    sharedBusy: 2,
    openSlots: 2,
    urgentOnlySlots: 2,
    holdKind: null,
    admits: [true, true, true, true],
    ...over,
  }) as never;
const rowFor = (over: Record<string, unknown>) => accountRows({ policies: [lane(over)] } as unknown as StatusSnapshot)[0]!;

describe('Overview lane words', () => {
  it('says only Low is held when Background may still start', () => {
    expect(rowFor({ admits: [true, true, true, false], holdKind: 'budget' }).state).toBe('Room for Normal work · Low held');
  });
  it('says Background and Low are held when both are', () => {
    expect(rowFor({ admits: [true, true, false, false], holdKind: 'budget' }).state).toBe('Room for Normal work · Background and Low held');
  });
  it('counts more than one slot kept for Urgent in the plural', () => {
    expect(rowFor({ poolKind: 'local', openSlots: 0, urgentOnlySlots: 2, sharedBusy: 4 }).left).toBe('4 of 4 shared slots busy · 2 free slots kept for Urgent');
  });
});
