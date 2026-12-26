// Dec 25, 04:22-04:40 UTC: Claude's rate limit hold ran to 04:40 (the 5-hour window's end) although the person used the free reset at 04:26.
// A hold is released early only when the person says "I used it", only if one subscription window made it, and once. Readings never release a hold.
import { describe, expect, it } from 'vitest';
import { GovernorCore } from '../../src/core/governor.js';
import { upsertPolicy } from '../../src/core/policies.js';
import type { QuotaReading } from '../../src/core/quota.js';
import { getSettings, updateSettings } from '../../src/core/settings.js';
import { input, setup } from '../helpers.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const cl = (id: string, o = {}) => input(id, { providerId: 'claude-code', model: 'claude-x', parentThreadId: 'lead', ...o });
/** A person's own thread (P1): the pace line holds agent work at the start of a fresh window, and this test is about the provider hold. */
const cl1 = (id: string) => input(id, { providerId: 'claude-code', model: 'claude-x' });
const read = (session: number, sessionEnd: number | null, weekly: number, weekEnd: number): Extract<QuotaReading, { status: 'ok' }> => ({
  status: 'ok',
  windows: [
    { label: '5h', usedPercent: session, resetsAt: sessionEnd },
    { label: '7d', usedPercent: weekly, resetsAt: weekEnd },
  ],
});
const events = (db: ReturnType<typeof setup>['db'], kind: string) => db.prepare(`SELECT policy_id, detail FROM governor_events WHERE kind = ? ORDER BY id`).all(kind) as { policy_id: string | null; detail: string }[];
const holdUntil = (db: ReturnType<typeof setup>['db'], policy = 'claude-code') => (db.prepare(`SELECT provider_hold_until AS u FROM model_state WHERE policy_id = ?`).get(policy) as { u: number } | undefined)?.u ?? 0;
/** What marking the reset used on the page does: the setting, and the core told the person did it. */
const declare = (db: ReturnType<typeof setup>['db'], usedAt: number, core?: { noteResetDeclared(a: string, n?: number): unknown }) => {
  updateSettings(db, { usage_resets: [{ id: 'r1', account: 'claude-code', expiresAt: usedAt + 30 * DAY, note: null, usedAt }] });
  core?.noteResetDeclared('claude-code', usedAt);
};

/** A turn failure's report of one full subscription window (the plugin names it only for subscription windows). */
const block = (resetsAtMs: number | null, quotaWindow: string | null = 'five_hour') => ({ status: 'blocked', resetsAtMs, quotaWindow });

/** The Dec 25 morning: session 95% ending at +18 min, weekly 46%, a rate limit holding until the session window ends. */
async function morning() {
  const t = setup();
  const { core, cloud, clock } = t;
  updateSettings(t.db, { reroute_enabled: false, pace_line_enabled: false }); // this is about the provider hold, not the pace line
  const sessionEnd = clock.t + 18 * MIN;
  const weekEnd = clock.t + 3 * DAY;
  cloud.quota.set('claude-code', read(40, sessionEnd, 46, weekEnd));
  await core.pollQuotas(clock.t, undefined, true);
  expect((await core.decide(cl('t'))).action).toBe('proceed');
  clock.advance(10_000);
  cloud.quota.set('claude-code', read(95, sessionEnd, 46, weekEnd)); // the session window fills while it works
  await core.pollQuotas(clock.t, undefined, true);
  core.rateLimited('t', [block(sessionEnd)]);
  expect(holdUntil(t.db)).toBe(sessionEnd);
  return { ...t, sessionEnd, weekEnd };
}
const accepted = (db: ReturnType<typeof setup>['db'], label: string) => (db.prepare(`SELECT accepted_pct FROM quota_window_state WHERE provider = 'claude-code' AND label = ?`).get(label) as { accepted_pct: number }).accepted_pct;

describe('"I used it" releases the hold the account\'s window made', () => {
  it('REPRO: the hold ends at once, the old readings are replaced on the first read, and held work starts', async () => {
    const { core, cloud, clock, db, weekEnd } = await morning();
    await core.threadEnded('t', 'thread failed');
    clock.advance(10_000);
    expect((await core.decide(cl1('x'))).action).toBe('wait');
    clock.advance(4 * MIN);
    declare(db, clock.t, core);
    expect(holdUntil(db)).toBe(0); // no reading needed
    expect(events(db, 'provider_hold_lifted')[0]!.detail).toMatch(/claude-code usage reset.*five_hour.*held until/);
    cloud.quota.set('claude-code', read(0, clock.t + 4.5 * HOUR, 1, weekEnd));
    await core.pollQuotas(clock.t, undefined, true);
    expect(accepted(db, '7d')).toBe(1); // the weekly fall 46 -> 1 did not wait for three reads
    clock.advance(6000);
    // The budget level still wants its usual second reading; the rate limit is no longer what holds.
    expect(await core.decide(cl1('x'))).toMatchObject({ action: 'wait', reason: expect.not.stringContaining('rate limited') });
    await core.pollQuotas(clock.t, undefined, true);
    clock.advance(6000);
    expect((await core.decide(cl1('x'))).action).toBe('proceed');
  });

  it('the hold keeps its window across a restart, and the same window reported twice is still that window', async () => {
    const t = await morning();
    t.core.rateLimited('t', [block(t.sessionEnd)]);
    const restarted = new GovernorCore(t.db, t.cloud, t.clock, () => undefined, () => 0.5);
    restarted.noteResetDeclared('claude-code');
    expect(holdUntil(t.db)).toBe(0);
  });

  it('once: a later throttle is not touched by stale, repeated or rolled-over readings', async () => {
    const t = await morning();
    t.clock.advance(MIN);
    declare(t.db, t.clock.t, t.core);
    t.core.rateLimited('t', [block(t.sessionEnd)]); // a real new throttle
    for (const session of [0, 95, 0, 0, 0]) {
      t.clock.advance(MIN);
      t.cloud.quota.set('claude-code', read(session, t.sessionEnd, 1, t.weekEnd));
      await t.core.pollQuotas(t.clock.t, undefined, true);
    }
    expect(holdUntil(t.db)).toBe(t.sessionEnd);
    expect(events(t.db, 'provider_hold_lifted')).toHaveLength(1);
  });
});

describe('readings alone release nothing', () => {
  it('a window rolled over to 0% with a later reset keeps the hold', async () => {
    const t = await morning();
    t.clock.advance(MIN);
    t.cloud.quota.set('claude-code', read(0, t.clock.t + 4.5 * HOUR, 1, t.weekEnd));
    await t.core.pollQuotas(t.clock.t, undefined, true);
    expect(holdUntil(t.db)).toBe(t.sessionEnd);
  });

  it('a fall confirmed by three reads keeps the hold', async () => {
    const t = await morning();
    for (let i = 0; i < 3; i++) {
      t.clock.advance(MIN);
      t.cloud.quota.set('claude-code', read(i / 2, t.sessionEnd, 46, t.weekEnd));
      await t.core.pollQuotas(t.clock.t, undefined, true);
    }
    expect(accepted(t.db, '5h')).toBe(1);
    expect(holdUntil(t.db)).toBe(t.sessionEnd);
  });
});

describe('holds that "I used it" must keep', () => {
  const kept = async (reports: (t: Awaited<ReturnType<typeof morning>>) => ReturnType<typeof block>[][]) => {
    const t = await morning();
    t.db.prepare(`DELETE FROM model_state`).run();
    for (const r of reports(t)) t.core.rateLimited('t', r);
    const until = holdUntil(t.db);
    t.clock.advance(MIN);
    declare(t.db, t.clock.t, t.core);
    t.cloud.quota.set('claude-code', read(0, t.clock.t + 4.5 * HOUR, 1, t.weekEnd)); // the reading after the reset
    await t.core.pollQuotas(t.clock.t, undefined, true);
    expect(holdUntil(t.db)).toBe(until);
    expect(events(t.db, 'provider_hold_lifted')).toHaveLength(0);
  };

  it('a request throttle that ends when the session window does', () => kept((t) => [[block(t.sessionEnd, null)]]));
  it('a fallback hold with no reset time', () => kept(() => [[block(null)]]));
  it('two full windows at once', () => kept((t) => [[block(t.sessionEnd), block(t.weekEnd, 'seven_day')]]));
  it('a request throttle on top of a window hold', () => kept((t) => [[block(t.sessionEnd)], [block(null, null)]]));
  it('a window hold on top of a request throttle', () => kept((t) => [[block(null, null)], [block(t.sessionEnd)]]));
  it('a second window on top of the first', () => kept((t) => [[block(t.weekEnd, 'seven_day')], [block(t.sessionEnd)]]));

  it('a window hold made after an old hold ran out is releasable again', async () => {
    const t = await morning();
    t.core.rateLimited('t', [block(null, null)]);
    t.clock.advance(DAY);
    t.core.rateLimited('t', [block(t.clock.t + HOUR)]);
    declare(t.db, t.clock.t, t.core);
    expect(holdUntil(t.db)).toBe(0);
  });

  it("another account's hold, on the same policy from another machine", async () => {
    const { core, cloud, clock, db } = setup();
    updateSettings(db, { reroute_enabled: false, pace_line_enabled: false });
    const end = clock.t + 18 * MIN;
    const week = clock.t + 3 * DAY;
    expect((await core.decide(cl('remote', { hostId: 'host_x' }))).action).toBe('proceed');
    cloud.hostQuota.set('host_x', new Map([['claude-code', { ...read(95, end, 46, week), account: 'remote@example.org' }]]));
    cloud.quota.set('claude-code', { ...read(95, end, 46, week), account: 'local@example.org' });
    await core.pollQuotas(clock.t, undefined, true);
    core.rateLimited('remote', [block(end)]);
    declare(db, clock.t, core);
    expect(holdUntil(db)).toBe(end);
  });

  it("another provider's hold, and the rest of the released policy's state stays", async () => {
    const t = await morning();
    upsertPolicy(t.db, { id: 'other', provider: 'codex', model_pattern: '*', quota_provider: 'codex', max_concurrent: 4 } as never, t.clock.t);
    await t.core.decide(input('c', { providerId: 'codex', model: 'gpt-x' }));
    t.core.rateLimited('c', [block(t.sessionEnd, 'primary')]);
    const codex = () => (t.db.prepare(`SELECT COUNT(*) AS n FROM model_state WHERE policy_id != 'claude-code' AND provider_hold_until = ?`).get(t.sessionEnd) as { n: number }).n;
    expect(codex()).toBeGreaterThan(0);
    const state = () => t.db.prepare(`SELECT last_launch_at, avg_turn_ms FROM model_state WHERE policy_id = 'claude-code'`).get();
    const before = state();
    declare(t.db, t.clock.t, t.core);
    expect(holdUntil(t.db)).toBe(0);
    expect(codex()).toBeGreaterThan(0);
    expect(state()).toEqual(before);
  });

  it('the weekly budget level stays through a session reset', async () => {
    const t = await morning();
    const level = () => t.db.prepare("SELECT level FROM budget_levels WHERE policy_id = 'claude-code'").get();
    t.clock.advance(MIN);
    t.cloud.quota.set('claude-code', read(95, t.sessionEnd, 99, t.weekEnd));
    await t.core.pollQuotas(t.clock.t, undefined, true);
    expect(level()).toEqual({ level: 4 });
    t.clock.advance(MIN);
    declare(t.db, t.clock.t, t.core);
    t.cloud.quota.set('claude-code', read(0, t.sessionEnd, 97, t.weekEnd));
    await t.core.pollQuotas(t.clock.t, undefined, true);
    expect(level()).toEqual({ level: 4 });
  });
});

describe('a partial reading', () => {
  it('that lost the weekly row does not drop the weekly hard stop on one read', async () => {
    const t = await morning();
    t.clock.advance(MIN);
    t.cloud.quota.set('claude-code', read(99, t.sessionEnd, 99, t.weekEnd));
    await t.core.pollQuotas(t.clock.t, undefined, true);
    t.clock.advance(MIN);
    declare(t.db, t.clock.t, t.core);
    t.cloud.quota.set('claude-code', { status: 'ok', windows: [{ label: '5h', usedPercent: 0, resetsAt: t.clock.t + 4.5 * HOUR }] });
    await t.core.pollQuotas(t.clock.t, undefined, true);
    expect(t.db.prepare("SELECT level FROM budget_levels WHERE policy_id = 'claude-code'").get()).toEqual({ level: 4 });
  });
});

describe('the declared reset and the readings', () => {
  it('a fall inside a window needs three reads unless the person just declared the reset used', async () => {
    const a = await morning();
    a.cloud.quota.set('claude-code', read(95, a.sessionEnd, 1, a.weekEnd));
    await a.core.pollQuotas(a.clock.t, undefined, true);
    expect(accepted(a.db, '7d')).toBe(46);
    declare(a.db, a.clock.t, a.core);
    await a.core.pollQuotas(a.clock.t, undefined, true);
    expect(accepted(a.db, '7d')).toBe(1);
  });

  it("the person's word covers the first fall only", async () => {
    const t = await morning();
    declare(t.db, t.clock.t, t.core);
    for (const session of [0, 95, 0]) {
      t.clock.advance(MIN);
      t.cloud.quota.set('claude-code', read(session, t.sessionEnd, 46, t.weekEnd));
      await t.core.pollQuotas(t.clock.t, undefined, true);
    }
    expect(accepted(t.db, '5h')).toBe(95);
  });

  it('the fall it explains does not also mark a second reset used', async () => {
    const t = await morning();
    declare(t.db, t.clock.t, t.core);
    updateSettings(t.db, { usage_resets: [...getSettings(t.db).usage_resets, { id: 'r2', account: 'claude-code', expiresAt: t.clock.t + 30 * DAY, note: null, usedAt: null }] });
    t.cloud.quota.set('claude-code', read(95, t.sessionEnd, 1, t.weekEnd));
    await t.core.pollQuotas(t.clock.t, undefined, true);
    expect(getSettings(t.db).usage_resets[1]!.usedAt).toBeNull();
  });

  it('is accepted at once only for the shared account and for 15 minutes', async () => {
    const t = await morning();
    declare(t.db, t.clock.t, t.core);
    const c = t.core as unknown as { resetDeclaredUsed(a: string, n: number): boolean };
    expect(c.resetDeclaredUsed('claude-code', t.clock.t)).toBe(true);
    expect(c.resetDeclaredUsed('claude-code@host_x', t.clock.t)).toBe(false);
    expect(c.resetDeclaredUsed('claude-code', t.clock.t + 16 * MIN)).toBe(false);
  });

  it('two polls at once run one after the other, so one reading is never half-processed twice', async () => {
    const t = await morning();
    const log: string[] = [];
    const original = t.cloud.usageLimits.bind(t.cloud);
    t.cloud.usageLimits = async (...a: Parameters<typeof original>) => {
      log.push('start');
      await new Promise((r) => setTimeout(r, 15));
      const out = await original(...a);
      log.push('end');
      return out;
    };
    t.clock.advance(MIN);
    await Promise.all([t.core.pollQuotas(t.clock.t, undefined, true), t.core.pollQuotas(t.clock.t, undefined, true)]);
    expect(log.filter((x) => x === 'start').length).toBe(log.filter((x) => x === 'end').length);
    for (let i = 0; i + 1 < log.length; i += 2) expect([log[i], log[i + 1]]).toEqual(['start', 'end']); // never start, start
  });
});
