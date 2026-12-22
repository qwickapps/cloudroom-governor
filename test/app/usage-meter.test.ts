// #22: the Overview's account rows say which account, machine, window, reset, read time and source a
// reading is; never show an unknown or stale reading, or a reset that moves with each read, as 0%;
// never round small use down to 0%; and label local start counts apart from account quota.
import { describe, expect, it } from 'vitest';
import { accountRows, headline } from '../../src/ui/Overview.js';
import type { StatusSnapshot } from '../../src/core/stats.js';

const NOW = Date.now();
const win = (over: Record<string, unknown> = {}) => ({
  label: '7d', used: 0.4, resetsAt: NOW + 3 * 86_400_000, ratePerHour: null, projected: null, limitAt: null, unconfirmedDrop: null,
  holdsP3: false, holdsP2: false, model: null, applies: true, lengthMs: 7 * 86_400_000, pace: null, noUseRecorded: false, ...over,
});
const quota = (over: Record<string, unknown> = {}) => ({
  provider: 'claude-code', state: 'ok', observedAt: NOW - 5 * 60_000, error: null, windows: [win()], utilization: 0.4, unpacedUtilization: 0.4,
  paceMaxPriority: 3, paceReason: null, tightest: null, throttled: false, email: 'work@example.com', machines: ['', 'host_mac1'], ...over,
});
const policy = (over: Record<string, unknown> = {}) =>
  ({
    policy: { id: 'claude-code', display_name: 'Claude Code', enabled: 1, max_concurrent: 6, reserved_slots: 1, window_seconds: 18000, provider: 'claude-code', model_pattern: '*', quota_provider: 'claude-code', upstream: null },
    active: 1, poolKind: 'account', utilization: 0, budgetNote: null, holdReason: null, quota: quota(), sharedBusy: 1, openSlots: 4, urgentOnlySlots: 1, holdKind: null,
    admits: [true, true, true, true], ...over,
  }) as never;
// Machines by name (#36): ids never show.
const rows = (...p: unknown[]) => accountRows({ policies: p } as unknown as StatusSnapshot, [{ id: 'host_mac1', name: 'mac-1', online: true }]);

describe('usage meter rows (#22)', () => {
  it('shows account, machine, window, reset, read time and source', () => {
    const r = rows(policy())[0]!;
    expect(r.name).toMatch(/this week/);
    expect(r.who).toMatch(/work@example\.com/);
    expect(r.sub).toMatch(/Cloudroom server and mac-1/);
    expect(r.sub).toMatch(/read 5m ago/);
    expect(r.sub).toMatch(/reported by Cloudroom/);
    expect(r.reset).toMatch(/^Resets /);
  });

  it('shows a reset that moves with each read as no use recorded, not 0%', () => {
    const r = rows(policy({ quota: quota({ windows: [win({ used: 0, noUseRecorded: true })] }) }))[0]!;
    expect(r.left).toBe('No use recorded');
    expect(r.state).toBe('No use recorded');
    expect(r.reset).toBe('Reset moves with each read');
    expect(`${r.left} ${r.state}`).not.toMatch(/0%/);
  });

  it('does not show a stale reading as a measured value', () => {
    const r = rows(policy({ quota: quota({ state: 'stale', observedAt: NOW - 3 * 3_600_000, windows: [win({ used: 0 })] }) }))[0]!;
    expect(r.state).toBe('Reading out of date');
    // Never "0% used": what it is now isn't known.
    expect(r.left).toBe('Use now unknown; last read 3.0h ago');
    expect(r.known).toBe(false);
    const was = rows(policy({ quota: quota({ state: 'stale', observedAt: NOW - 3 * 3_600_000 }) }))[0]!;
    expect(was.left).toBe('Use now unknown; it was at 40% 3.0h ago');
  });

  it('does not round small use to 0% in the headline', () => {
    const snap = { policies: [policy({ quota: quota({ windows: [win({ used: 0.003, projected: 0.004 })] }) })], totals: { running: 0, waiting: 0 } } as unknown as StatusSnapshot;
    const { lead } = headline(snap, accountRows(snap), 0);
    expect(lead).toMatch(/busiest account this week at <1%, and at this pace it ends the week near <1%\./);
  });

  it('does not show an account it could not read as 0%', () => {
    const r = rows(policy({ quota: quota({ state: 'unavailable', observedAt: null, windows: [], error: 'not signed in' }) }))[0]!;
    expect(r.left).toBe('Usage unknown');
    expect(r.state).toBe('Not read: not signed in');
    expect(r.known).toBe(false);
    expect(`${r.left} ${r.state} ${r.sub}`).not.toMatch(/\b0%/);
  });

  it('never rounds small use down to 0%', () => {
    expect(rows(policy({ quota: quota({ windows: [win({ used: 0.003 })] }) }))[0]!.left).toMatch(/^<1% used/);
    expect(rows(policy({ quota: quota({ windows: [win({ used: 0 })] }) }))[0]!.left).toMatch(/^0% used/);
  });

  it('labels local start counts apart from account quota', () => {
    const local = rows(policy({ policy: { id: 'q', display_name: 'Local Qwen', enabled: 1, max_concurrent: 4, reserved_slots: 0, window_seconds: 3600, provider: '*', model_pattern: '*qwen*', quota_provider: null, upstream: 'local' }, poolKind: 'local', quota: null }))[0]!;
    expect(local.sub).toMatch(/starts counted by Optimus, not account quota/);
    expect(rows(policy())[0]!.sub).toMatch(/Account quota/);
  });
});
