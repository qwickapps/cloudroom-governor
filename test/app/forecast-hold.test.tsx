// @vitest-environment jsdom
// The short-burst forecast hold, as a person sees it and as the scheduler applies it. Replays: the exact case that held two threads at once
// (16% used, a 25.7% pace line, a 239% forecast), a sustained overrun, and a real near-cap. Priorities, caps and reservations are unchanged.
import { describe, expect, it } from 'vitest';
import { listPolicies } from '../../src/core/policies.js';
import type { QuotaReading } from '../../src/core/quota.js';
import { projection, quotaView } from '../../src/core/quota.js';
import { getSettings, updateSettings } from '../../src/core/settings.js';
import { snapshot } from '../../src/core/stats.js';
import { accountCards, accountRows } from '../../src/ui/Overview.js';
import { input, setup } from '../helpers.js';

const H = 3_600_000;
const cl = (id: string, o = {}) => input(id, { providerId: 'claude-code', model: 'claude-x', ...o });
const P2 = { parentThreadId: 'lead' };
const P0 = { originPluginId: 'director' };
const reading = (week: number, weekReset: number, session = 20, sessionReset = 0): QuotaReading => ({
  status: 'ok',
  windows: [
    { label: 'Current session', usedPercent: session, resetsAt: sessionReset },
    { label: 'Weekly limit', usedPercent: week, resetsAt: weekReset },
  ],
});

/** Feed hourly readings of a weekly window: the used values, the last one now; the window resets `hoursToReset` after the last. */
async function feed(used: number[], hoursToReset: number) {
  const w = setup();
  updateSettings(w.db, { reroute_enabled: false }); // a held thread waits here instead of moving to another lane: this file is about the hold
  const reset = w.clock.t + (used.length - 1) * H + hoursToReset * H;
  for (let i = 0; i < used.length; i++) {
    w.cloud.quota.set('claude-code', reading(used[i]!, reset, 20, w.clock.t + 4 * H));
    await w.core.pollQuotas(w.clock.t, undefined, true);
    if (i < used.length - 1) w.clock.advance(H);
  }
  return { ...w, reset };
}
const weekly = (w: Awaited<ReturnType<typeof feed>>) => {
  const q = quotaView(w.core.db, 'claude-code', w.clock.t, getSettings(w.core.db));
  return { q, win: q.windows.find((x) => x.label === 'Weekly limit')! };
};
const rowOf = (w: Awaited<ReturnType<typeof feed>>) => {
  const all = accountRows(snapshot(w.core));
  const rows = all.filter((r) => r.kind === 'window' && r.key.includes('Weekly limit'));
  if (!rows.length) throw new Error(`no weekly row: ${JSON.stringify(all.map((r) => [r.key, r.window, r.name, r.kind]))}`);
  return rows[0]!;
};

describe('the exact case: 16% used, pace line 25.7%, forecast 239%', () => {
  // A six-hour burst (rates 0.6, 0.8, 1.6, 2.5, 1.6 points an hour) after a quiet day and a half, on day 2 of 7 with 132 hours to the reset.
  const burst = [8.9, 9.5, 10.3, 11.9, 14.4, 16.0];

  it('the stored forecast is about 239%, used 16% is under its pace line, and P2 and P3 are held', async () => {
    const w = await feed(burst, 132);
    const { q, win } = weekly(w);
    expect(win.used).toBeCloseTo(0.16);
    expect(win.projected!).toBeGreaterThan(2.2);
    expect(win.projected!).toBeLessThan(2.6);
    expect(win.pace!.allowance).toBeGreaterThan(20);
    expect(win.pace!.slack).toBeGreaterThan(5); // use is well under the pace line
    expect(win.holdsP2 && win.holdsP3).toBe(true);
    expect(q.paceMaxPriority).toBe(1);
    expect(q.paceReason).toMatch(/Weekly limit window reaches 2\d\d% before it resets at .*\(now 16%, pace line 2\d%\); P2\/P3 wait, rechecked ~\d\d:\d\d UTC/);
  });

  it('the page says the true forecast in words, caps only the drawn bar, and tells the hold, its release and the next reading', async () => {
    const w = await feed(burst, 132);
    const r = rowOf(w);
    expect(r.left).toMatch(/16% used · pace line 2\d% · short-burst forecast 2\d\d% by the reset/);
    expect(r.left).not.toMatch(/150%|120%/); // the words are not capped
    expect(r.forecast).toBeCloseTo(1.2); // the bar is
    expect(r.state).toBe('Holding background and low-priority work (short-burst forecast)');
    const text = r.notes.join(' ');
    expect(text).toMatch(/Use now is 16%; the pace line allows 2\d% by now, so it is \d+ points under it/);
    expect(text).toMatch(/the last 6 hours used \d\.\d points an hour/);
    expect(text).toMatch(/A burst can overstate the week; the pace line is the steadier signal/);
    expect(text).toMatch(/holding P2 and P3 \(background and low-priority\) work on this account\. The short-burst forecast reached 125% and is now 2\d\d%\. This hold does not touch P0 and P1\./);
    expect(text).toMatch(/3 usage readings in a row put the forecast under 112\.5% \(0 of 3 so far\)\. New use raises the forecast again, so this is not a promise of when it lifts/);
    expect(text).toMatch(/Usage is read about every 5 minutes; the next reading is due about .+, and held work is checked again then\./); // the date format follows the viewer's locale
  });

  it('held work is asked again at the next reading, bounded, with no promise; P0 and P1 start and the pacing, caps and reservations are as before', async () => {
    const w = await feed(burst, 132);
    const s = getSettings(w.core.db);
    const load = w.core.load(listPolicies(w.core.db).find((p) => p.id === 'claude-code')!, w.clock.t, s);
    expect(load.paceRetryMs!).toBeGreaterThanOrEqual(5_000);
    expect(load.paceRetryMs!).toBeLessThanOrEqual(s.quota_poll_ms);
    const held = await w.core.decide(cl('sub', P2));
    expect(held).toMatchObject({ action: 'wait', reason: expect.stringContaining('P2/P3 wait') });
    const sendAt = (held as { sendAt?: number | null }).sendAt!;
    expect(sendAt - w.clock.t).toBeGreaterThanOrEqual(5_000);
    expect(sendAt - w.clock.t).toBeLessThanOrEqual(s.quota_poll_ms);
    expect((await w.core.decide(cl('chat'))).action).toBe('proceed'); // P1
    expect((await w.core.decide(cl('boss', P0))).action).toBe('proceed'); // P0
  });

  it('the hold lifts only after three readings in a row under 112%, and the page counts them', async () => {
    const w = await feed(burst, 132);
    // Nothing used for hours: the rate decays toward 0; the held tiers return only after the third reading under 112.5%.
    let lifted = -1;
    const counts: number[] = [];
    for (let i = 0; i < 40 && lifted < 0; i++) {
      w.clock.advance(H / 2);
      w.cloud.quota.set('claude-code', reading(16.0, w.reset, 20, w.clock.t + 4 * H));
      await w.core.pollQuotas(w.clock.t, undefined, true);
      const { win } = weekly(w);
      counts.push(win.releaseReadsP2);
      if (!win.holdsP2) lifted = i;
    }
    expect(lifted).toBeGreaterThan(2); // not at once
    expect(Math.max(...counts)).toBe(2); // it counted 1, 2 before letting go on the third
  });
});

describe('review fixes', () => {
  const burst = [8.9, 9.5, 10.3, 11.9, 14.4, 16.0];
  it('while the hold is counting down the page does not say the forecast is still over the line', async () => {
    const w = await feed(burst, 132);
    for (let i = 0; i < 40; i++) {
      w.clock.advance(H / 2);
      w.cloud.quota.set('claude-code', reading(16.0, w.reset, 20, w.clock.t + 4 * H));
      await w.core.pollQuotas(w.clock.t, undefined, true);
      const { win } = weekly(w);
      if (win.holdsP2 && win.releaseReadsP2 >= 1) {
        const text = rowOf(w).notes.join(' ');
        expect(win.projected!).toBeLessThan(1.125);
        expect(text).toMatch(new RegExp(`reached 125% and is now ${Math.round(win.projected! * 100)}%\\. This hold does not touch P0 and P1\\.`));
        expect(text).toMatch(/\(\d of 3 so far\)/);
        expect(text).not.toMatch(/is at or above/);
        return;
      }
    }
    throw new Error('the hold never started counting down');
  });
  it('an overdue reading is not retried every few seconds: held work waits up to a minute for it', async () => {
    const w = await feed(burst, 132);
    const s = getSettings(w.core.db);
    const pol = listPolicies(w.core.db).find((p) => p.id === 'claude-code')!;
    w.clock.advance(s.quota_poll_ms + 2 * 60_000); // the next reading is 2 minutes late, but the last one is still fresh enough to use
    expect(w.core.load(pol, w.clock.t, s).paceRetryMs).toBe(60_000);
    w.clock.advance(-s.quota_poll_ms + 1_000);
    const soon = w.core.load(pol, w.clock.t, s).paceRetryMs!;
    expect(soon).toBeGreaterThanOrEqual(5_000);
    expect(soon).toBeLessThanOrEqual(s.quota_poll_ms);
  });
});

describe('a sustained overrun', () => {
  it('says the true forecast, runs out before the reset, and holds P2 and P3', async () => {
    const w = await feed([34, 37, 40, 43, 46, 49], 100); // 3 points an hour, steadily, 49% used 68 hours in
    const { win } = weekly(w);
    expect(win.projected!).toBeGreaterThan(3);
    const r = rowOf(w);
    expect(r.left).toMatch(/short-burst forecast [3-9]\d\d% by the reset/);
    expect(r.forecast).toBeCloseTo(1.2);
    expect(r.notes.join(' ')).toMatch(/running out /);
    expect(r.state).toMatch(/Holding/);
    expect((await w.core.decide(cl('sub', P2))).action).toBe('wait');
  });
});

describe('a real near-cap', () => {
  it('holds P3 only when the forecast is just over 100%, and says so', async () => {
    const w = await feed([89, 89.4, 89.8, 90.2, 90.6, 91.0], 30); // 0.4 points an hour, 91% used 30 hours before the reset: about 103%
    const { win, q } = weekly(w);
    expect(win.projected!).toBeGreaterThan(1.0);
    expect(win.projected!).toBeLessThan(1.25);
    expect(win.holdsP3).toBe(true);
    expect(win.holdsP2).toBe(false);
    expect(q.paceMaxPriority).toBe(2);
    const r = rowOf(w);
    expect(r.notes.join(' ')).toMatch(/holding P3 \(low-priority\) work on this account\. The short-burst forecast reached 100% and is now 10\d%\. This hold does not touch P0 and P1\. It lifts after 3 usage readings in a row put the forecast under 90%/);
  });
});

describe('a held row with no hold says nothing extra', () => {
  it('a window well inside its pace line has no notes', async () => {
    const w = await feed([10, 10.1, 10.2, 10.3, 10.4, 10.5], 100);
    expect(rowOf(w).notes).toEqual([]);
    expect(accountCards([rowOf(w)])[0]!.notes).toEqual([]);
  });
});

describe('burst sensitivity of the forecast (characterisation; nothing here changes policy)', () => {
  const samples = (used: number[]) => used.map((u, i) => ({ at: i * H, used: u }));
  const at = 5 * H;
  const reset = at + 132 * H;
  const lookback = 6 * H;
  const proj = (used: number[]) => projection(samples(used), used[used.length - 1]!, reset, at, 0.5, lookback / 6).projected;
  it('the same 16% used reads 77%, 148% or 239% depending only on when in the last six hours it was spent', () => {
    const steady = proj([13.5, 14, 14.5, 15, 15.5, 16]); // exactly 0.5 points an hour
    const lastHour = proj([14, 14, 14, 14, 14, 16]); // two points in the last hour only
    const burst = proj([8.9, 9.5, 10.3, 11.9, 14.4, 16]); // the real shape
    // projection() answers in percent.
    expect(steady).toBeGreaterThan(78);
    expect(steady).toBeLessThan(86);
    expect(lastHour).toBeGreaterThan(125); // one busy hour alone latches the P2 hold (125%) although use is far under its pace line
    expect(lastHour).toBeLessThan(170);
    expect(burst).toBeGreaterThan(220);
    expect(burst).toBeLessThan(260);
    // Averaged over the whole window instead (16% in 36 of 168 hours): about 75%, the figure the pace line is built on.
    expect(16 + (16 / 36) * 132).toBeCloseTo(0.75 * 100, -1);
  });
});
