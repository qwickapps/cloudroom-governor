// Usage resets (Dec 24): while an account has a reset available, quota the reset would throw away
// is used instead of saved. No pace line, no pace holds and no daily caps; the hard stop stays.
// Optimus asks for the reset when a window is nearly full or the reset is about to expire, and
// notices on its own when the reset was used (usage falls within the same window).
import { describe, expect, it } from 'vitest';
import { quotaView, type QuotaReading } from '../../src/core/quota.js';
import { openReset, resetAdvice, validResets } from '../../src/core/resets.js';
import { getSettings, updateSettings } from '../../src/core/settings.js';
import { snapshot } from '../../src/core/stats.js';
import { input, setup } from '../helpers.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const cl = (id: string, o = {}) => input(id, { providerId: 'claude-code', model: 'claude-x', initiator: 'agent', ...o });
const P2 = { parentThreadId: 'lead' };
const week = (used: number, resetsAt: number): QuotaReading => ({ status: 'ok', windows: [{ label: '7d', usedPercent: used, resetsAt }] });

function day3() {
  const ctx = setup();
  const reset = ctx.clock.t + 4.5 * DAY;
  updateSettings(ctx.db, { reroute_enabled: false });
  return { ...ctx, start: reset - 7 * DAY, weekEnd: reset };
}

const addReset = (db: ReturnType<typeof setup>['db'], expiresAt: number, account = 'claude-code') =>
  updateSettings(db, { usage_resets: [...getSettings(db).usage_resets, { id: `r${expiresAt}`, account, expiresAt, note: null, usedAt: null }] });

describe('usage resets', () => {
  it('stops pacing an account while it has a reset, so P2/P3 work runs instead of waiting', async () => {
    const { core, cloud, clock, db, weekEnd } = day3();
    cloud.quota.set('claude-code', week(40, weekEnd));
    await core.pollQuotas(clock.t, undefined, true);
    // Paced: 40% is over day 3's line, so agent work waits.
    expect((await core.decide(cl('sub', P2))).action).toBe('wait');
    addReset(db, clock.t + 8 * HOUR);
    await core.pollQuotas(clock.t, undefined, true);
    const v = quotaView(db, 'claude-code', clock.t, getSettings(db));
    expect(v.reset).not.toBeNull();
    expect(v.tightest).toBeNull();
    expect(v.windows[0]!.pace).toBeNull();
    expect((await core.decide(cl('sub', P2))).action).toBe('proceed');
  });

  it('still stops at the hard stop, and paces again once the reset expires or is turned off', async () => {
    const { core, cloud, clock, db, weekEnd } = day3();
    addReset(db, clock.t + 2 * HOUR);
    cloud.quota.set('claude-code', week(100, weekEnd));
    await core.pollQuotas(clock.t, undefined, true);
    expect((await core.decide(cl('full', P2))).action).toBe('wait');
    // A reset turned off, or past its expiry, no longer counts.
    expect(openReset({ ...getSettings(db), use_resets: false }, 'claude-code', clock.t)).toBeNull();
    expect(openReset(getSettings(db), 'claude-code', clock.t + 3 * HOUR)).toBeNull();
    expect(openReset(getSettings(db), 'codex', clock.t)).toBeNull();
  });

  it('asks for the reset when a window is nearly full, or the reset is about to expire', () => {
    const s = getSettings(setup().db);
    const now = 1_000_000_000_000;
    const r = { id: 'r', account: 'claude-code', expiresAt: now + 6 * HOUR, note: null, usedAt: null };
    expect(resetAdvice(r, { label: '7d', used: 0.5 }, now, s).state).toBe('push');
    expect(resetAdvice(r, { label: '7d', used: 0.93 }, now, s)).toMatchObject({ state: 'use_now', why: expect.stringContaining('93% used') });
    expect(resetAdvice({ ...r, expiresAt: now + 20 * 60_000 }, { label: '7d', used: 0.4 }, now, s)).toMatchObject({
      state: 'use_now',
      why: expect.stringContaining('expires in 20 min'),
    });
  });

  it('sees the reset used when usage falls within the same window, and paces again', async () => {
    const { core, cloud, clock, db, weekEnd } = day3();
    addReset(db, clock.t + 8 * HOUR);
    cloud.quota.set('claude-code', week(95, weekEnd));
    await core.pollQuotas(clock.t, undefined, true);
    expect(snapshot(core).resets[0]).toMatchObject({ state: 'use_now', automatic: false, howTo: expect.stringContaining('Settings > Usage') });
    // The reset clears usage; the reset time stays. A drop is believed after three readings.
    cloud.quota.set('claude-code', week(0, weekEnd));
    for (let i = 0; i < 3; i++) {
      clock.advance(60_000);
      await core.pollQuotas(clock.t, undefined, true);
    }
    expect(getSettings(db).usage_resets[0]!.usedAt).not.toBeNull();
    expect(openReset(getSettings(db), 'claude-code', clock.t)).toBeNull();
    expect(snapshot(core).resets[0]).toMatchObject({ state: 'used' });
    expect(quotaView(db, 'claude-code', clock.t, getSettings(db)).tightest).not.toBeNull();
  });

  it('skips the daily caps while a reset is available', async () => {
    const { core, cloud, clock, db, weekEnd } = day3();
    updateSettings(db, { account_day_cap_pct: 5 });
    cloud.quota.set('claude-code', week(10, weekEnd));
    await core.pollQuotas(clock.t, undefined, true);
    cloud.quota.set('claude-code', week(20, weekEnd));
    clock.advance(60_000);
    await core.pollQuotas(clock.t, undefined, true);
    expect((await core.decide(cl('a', P2))).action).toBe('wait');
    addReset(db, clock.t + 8 * HOUR);
    expect((await core.decide(cl('a', P2))).action).toBe('proceed');
  });

  it('checks what is stored', () => {
    expect(validResets([{ id: 'r1', account: 'claude-code', expiresAt: 1, note: null, usedAt: null }])).toBeNull();
    expect(validResets([{ id: 'r1', account: 'claude-code', expiresAt: 'soon', note: null, usedAt: null }])).toMatch(/expiry/);
    expect(validResets('x')).toMatch(/list/);
    expect(getSettings(setup().db).use_resets).toBe(true);
  });
});
