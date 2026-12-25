// The burn-rate projection doesn't hold work on a window of days that has a pace line: the line guards it.
// Dec 25: claude-code was 26% used of 51% allowed and P2 was held for a projected 153%.
import { describe, expect, it } from 'vitest';
import { simulate } from '../../src/core/insight.js';
import { quotaView, type QuotaReading } from '../../src/core/quota.js';
import { getSettings, updateSettings } from '../../src/core/settings.js';
import { input, setup } from '../helpers.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const sub = () => input('sub', { providerId: 'claude-code', model: 'claude-x', initiator: 'agent', parentThreadId: 'lead' });

/** Day 4 of a week: well under the pace line, but burning fast enough to project past 125%. */
async function burst(paceLine: boolean) {
  const ctx = setup();
  const { core, cloud, clock, db } = ctx;
  updateSettings(db, { reroute_enabled: false, pace_line_enabled: paceLine });
  const reset = clock.t + 3.5 * DAY;
  const week = (used: number): QuotaReading => ({ status: 'ok', windows: [{ label: '7d', usedPercent: used, resetsAt: reset }] });
  for (const used of [20, 26]) {
    cloud.quota.set('claude-code', week(used));
    await core.pollQuotas(clock.t, undefined, true);
    if (used === 20) clock.advance(4 * HOUR);
  }
  return { ...ctx, reset, view: () => quotaView(db, 'claude-code', clock.t, getSettings(db)) };
}

describe('projection and the pace line', () => {
  it('does not hold P2 on a window under its pace line, and keeps the forecast visible', async () => {
    const { core, view } = await burst(true);
    const v = view();
    expect(v.windows[0]!.pace!.slack).toBeGreaterThan(3);
    expect(v.windows[0]!.projected).toBeGreaterThan(1.25);
    expect(v.windows[0]).toMatchObject({ holdsP2: false, holdsP3: false });
    expect(v.paceMaxPriority).toBe(3);
    expect((await core.decide(sub())).action).toBe('proceed');
  });

  it('still holds a short session window, where a burst would fill it', async () => {
    const { core, cloud, clock, db } = setup();
    const reset = clock.t + 4 * HOUR;
    for (const used of [10, 35]) {
      cloud.quota.set('claude-code', { status: 'ok', windows: [{ label: '5h', usedPercent: used, resetsAt: reset }] });
      await core.pollQuotas(clock.t, undefined, true);
      if (used === 10) clock.advance(HOUR / 2);
    }
    expect(quotaView(db, 'claude-code', clock.t, getSettings(db)).windows[0]).toMatchObject({ holdsP2: true });
  });

  it('still holds with the pace line off, and says the reset date', async () => {
    const { core, view, reset } = await burst(false);
    const date = new Date(reset).toISOString();
    const month = new Date(reset).toLocaleString('en-US', { month: 'short', timeZone: 'UTC' });
    expect(view().paceReason).toContain(`before it resets at ${month} ${Number(date.slice(8, 10))} ${date.slice(11, 16)} UTC`);
    expect((await core.decide(sub())).action).toBe('wait');
  });

  it('simulate forecasts a changed projection threshold, and changes nothing', async () => {
    const { core, view } = await burst(false);
    await core.decide(sub());
    const r = simulate(core, { settings: { pace_p2_at_pct: 1000, pace_p3_at_pct: 1000 } });
    expect(r.effects.starts).toEqual(['sub']);
    expect(view().windows[0]).toMatchObject({ holdsP2: true, holdsP3: true });
  });
});
