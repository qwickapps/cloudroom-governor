// Dec 25, 04:22-04:40 UTC: Claude's rate limit hold ran to 04:40 (the 5-hour window's end) although the person used the free reset at 04:26 and the
// account read 0%. A hold made for a window that a fresh reading of the SAME account shows has reset is over; real throttles stay.
import { describe, expect, it } from 'vitest';
import { listPolicies, upsertPolicy } from '../../src/core/policies.js';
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
const declare = (db: ReturnType<typeof setup>['db'], usedAt: number, core?: { noteResetDeclared(a: string, n?: number): void }) => {
  updateSettings(db, { usage_resets: [{ id: 'r1', account: 'claude-code', expiresAt: usedAt + 30 * DAY, note: null, usedAt }] });
  core?.noteResetDeclared('claude-code', usedAt);
};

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
  core.rateLimited('t', [{ status: 'blocked', resetsAtMs: sessionEnd }]);
  expect(holdUntil(t.db)).toBe(sessionEnd);
  return { ...t, sessionEnd, weekEnd };
}

describe('a rate-limit hold made for a window that has reset is lifted', () => {
  it('REPRO: the person uses the free reset; a fresh reading of the account shows the windows empty; the hold ends and held work starts', async () => {
    const { core, cloud, clock, db, sessionEnd, weekEnd } = await morning();
    await core.threadEnded('t', 'thread failed');
    clock.advance(10_000);
    expect((await core.decide(cl1('x'))).action).toBe('wait'); // held by the provider hold
    clock.advance(4 * MIN);
    declare(db, clock.t, core); // 04:26: "used the reset"
    cloud.quota.set('claude-code', read(0, clock.t + 4.5 * HOUR, 1, weekEnd)); // the new session window, the weekly window emptied inside itself
    const rechecks = cloud.rechecks;
    await core.pollQuotas(clock.t, undefined, true);
    expect(events(db, 'provider_hold_lifted')).toHaveLength(1);
    expect(events(db, 'provider_hold_lifted')[0]!.detail).toMatch(/5h window fell from 95% to 0%.*held until/);
    expect(holdUntil(db)).toBe(0);
    expect(cloud.rechecks).toBe(rechecks + 1);
    clock.advance(6000);
    expect((await core.decide(cl1('x'))).action).toBe('proceed');
    expect(sessionEnd).toBeGreaterThan(clock.t); // still before the old end: it did not wait for it
  });

  it('a fall inside a window needs three reads, unless the person just declared the reset used (the weekly window 46 -> 1)', async () => {
    const a = await morning();
    a.clock.advance(MIN);
    a.cloud.quota.set('claude-code', read(95, a.sessionEnd, 1, a.weekEnd));
    await a.core.pollQuotas(a.clock.t, undefined, true);
    expect([...(a.db.prepare(`SELECT accepted_pct FROM quota_window_state WHERE provider = 'claude-code' AND label = '7d'`).all() as { accepted_pct: number }[])][0]!.accepted_pct).toBe(46); // held back
    const b = await morning();
    b.clock.advance(MIN);
    declare(b.db, b.clock.t, b.core);
    b.cloud.quota.set('claude-code', read(95, b.sessionEnd, 1, b.weekEnd));
    await b.core.pollQuotas(b.clock.t, undefined, true);
    expect([...(b.db.prepare(`SELECT accepted_pct FROM quota_window_state WHERE provider = 'claude-code' AND label = '7d'`).all() as { accepted_pct: number }[])][0]!.accepted_pct).toBe(1); // accepted at once
    expect(events(b.db, 'provider_hold_lifted')).toHaveLength(0); // the session window itself is still near full: the hold stays
    expect(holdUntil(b.db)).toBe(b.sessionEnd);
  });
});

describe('real throttles and unrelated limits stay', () => {
  it('no fall: the same reading again keeps the hold', async () => {
    const { core, cloud, clock, db, sessionEnd, weekEnd } = await morning();
    clock.advance(MIN);
    cloud.quota.set('claude-code', read(96, sessionEnd, 46, weekEnd));
    await core.pollQuotas(clock.t, undefined, true);
    expect(events(db, 'provider_hold_lifted')).toHaveLength(0);
    expect(holdUntil(db)).toBe(sessionEnd);
  });

  it('a window that fell but is not the one the hold ends with keeps the hold (a burst throttle with a different end)', async () => {
    const t = await morning();
    t.db.prepare(`UPDATE model_state SET provider_hold_until = ? WHERE policy_id = 'claude-code'`).run(t.sessionEnd + 40 * MIN);
    t.clock.advance(MIN);
    declare(t.db, t.clock.t, t.core);
    t.cloud.quota.set('claude-code', read(0, t.clock.t + 4.5 * HOUR, 1, t.weekEnd));
    await t.core.pollQuotas(t.clock.t, undefined, true);
    expect(events(t.db, 'provider_hold_lifted')).toHaveLength(0);
    expect(holdUntil(t.db)).toBe(t.sessionEnd + 40 * MIN);
  });

  it('a window of the account still at its limit keeps the hold', async () => {
    const t = await morning();
    t.clock.advance(MIN);
    declare(t.db, t.clock.t, t.core);
    t.cloud.quota.set('claude-code', read(0, t.clock.t + 4.5 * HOUR, 100, t.weekEnd)); // session reset, weekly still full
    await t.core.pollQuotas(t.clock.t, undefined, true);
    expect(events(t.db, 'provider_hold_lifted')).toHaveLength(0);
    expect(holdUntil(t.db)).toBe(t.sessionEnd);
  });

  it('a hold made after the reset reading is not touched by that reading, and a hold with no reset time (fallback) is kept', async () => {
    const t = await morning();
    t.clock.advance(MIN);
    declare(t.db, t.clock.t, t.core);
    t.cloud.quota.set('claude-code', read(0, t.clock.t + 4.5 * HOUR, 1, t.weekEnd));
    await t.core.pollQuotas(t.clock.t, undefined, true); // lifts the old hold
    t.core.rateLimited('t', [{ status: 'blocked', resetsAtMs: null }]); // a new throttle, no window end: fallback hold
    const until = holdUntil(t.db);
    expect(until).toBeGreaterThan(t.clock.t);
    t.clock.advance(MIN);
    t.cloud.quota.set('claude-code', read(1, t.clock.t + 4.5 * HOUR, 1, t.weekEnd));
    await t.core.pollQuotas(t.clock.t, undefined, true);
    expect(holdUntil(t.db)).toBe(until);
    expect(events(t.db, 'provider_hold_lifted')).toHaveLength(1); // only the first
  });

  it('another account is untouched, and so are the launch interval and the other model state of the lifted policy', async () => {
    const t = await morning();
    t.db.prepare(`INSERT INTO model_state (policy_id, provider_hold_until, provider_hold_reason) VALUES ('codex', ?, 'rate limited') ON CONFLICT(policy_id) DO UPDATE SET provider_hold_until = excluded.provider_hold_until, provider_hold_reason = 'rate limited'`).run(t.sessionEnd);
    const before = t.db.prepare(`SELECT last_launch_at, avg_turn_ms FROM model_state WHERE policy_id = 'claude-code'`).get();
    t.clock.advance(MIN);
    declare(t.db, t.clock.t, t.core);
    t.cloud.quota.set('claude-code', read(0, t.clock.t + 4.5 * HOUR, 1, t.weekEnd));
    await t.core.pollQuotas(t.clock.t, undefined, true);
    expect(holdUntil(t.db, 'claude-code')).toBe(0);
    expect(holdUntil(t.db, 'codex')).toBe(t.sessionEnd);
    expect(t.db.prepare(`SELECT last_launch_at, avg_turn_ms FROM model_state WHERE policy_id = 'claude-code'`).get()).toEqual(before);
    expect(listPolicies(t.db).find((p) => p.id === 'claude-code')).toBeDefined();
  });

  it('no duplicate starts: the lift re-asks once, a repeat of the same reading does nothing more, each held thread starts once', async () => {
    const t = await morning();
    await t.core.threadEnded('t', 'thread failed');
    for (const id of ['x', 'y']) {
      t.clock.advance(6000);
      expect((await t.core.decide(cl1(id))).action).toBe('wait');
    }
    t.clock.advance(4 * MIN);
    declare(t.db, t.clock.t, t.core);
    t.cloud.quota.set('claude-code', read(0, t.clock.t + 4.5 * HOUR, 1, t.weekEnd));
    const rc = t.cloud.rechecks;
    await t.core.pollQuotas(t.clock.t, undefined, true);
    t.clock.advance(6000);
    await t.core.pollQuotas(t.clock.t, undefined, true); // the same reading again
    expect(t.cloud.rechecks).toBe(rc + 1);
    expect(events(t.db, 'provider_hold_lifted')).toHaveLength(1);
    const started: string[] = [];
    for (const id of ['x', 'y']) {
      t.clock.advance(6000);
      if ((await t.core.decide(cl1(id))).action === 'proceed') started.push(id);
    }
    expect(started.sort()).toEqual(['x', 'y']);
    expect(t.db.prepare(`SELECT COUNT(*) AS n FROM leases WHERE thread_id IN ('x','y')`).get()).toEqual({ n: 2 });
    expect(getSettings(t.db).usage_resets[0]!.usedAt).not.toBeNull();
  });
});

describe('guards found in review of 78b52af', () => {
  it('a declared reset and a one-reading dip (95 to 88) is noise: the hold and the budget level stay', async () => {
    const t = await morning();
    t.clock.advance(MIN);
    declare(t.db, t.clock.t, t.core);
    const level = () => (t.db.prepare(`SELECT COUNT(*) AS n FROM budget_levels WHERE policy_id = 'claude-code' AND level > 0`).get() as { n: number }).n;
    const before = level();
    t.cloud.quota.set('claude-code', read(88, t.sessionEnd, 46, t.weekEnd));
    await t.core.pollQuotas(t.clock.t, undefined, true);
    expect(events(t.db, 'provider_hold_lifted')).toHaveLength(0);
    expect(holdUntil(t.db)).toBe(t.sessionEnd);
    expect(level()).toBe(before);
  });

  it('a declared reset is accepted at once only for the shared account, not an account read per machine', async () => {
    const t = await morning();
    declare(t.db, t.clock.t, t.core);
    const c = t.core as unknown as { resetDeclaredUsed(a: string, n: number): boolean };
    expect(c.resetDeclaredUsed('claude-code', t.clock.t)).toBe(true);
    expect(c.resetDeclaredUsed('claude-code@host_x', t.clock.t)).toBe(false);
    expect(c.resetDeclaredUsed('claude-code', t.clock.t + 16 * MIN)).toBe(false); // older than 15 minutes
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

describe('guards found in review of fa90b30', () => {
  it('a reset noticed in the readings (usedAt set by Optimus, not by the person) does not make a fall acceptable at once', async () => {
    const t = await morning();
    t.clock.advance(MIN);
    declare(t.db, t.clock.t); // the setting only: no core.noteResetDeclared, as when a poll marks a reset used
    const c = t.core as unknown as { resetDeclaredUsed(a: string, n: number): boolean };
    expect(c.resetDeclaredUsed('claude-code', t.clock.t)).toBe(false);
    t.cloud.quota.set('claude-code', read(95, t.sessionEnd, 1, t.weekEnd)); // a same-window fall of the weekly window
    await t.core.pollQuotas(t.clock.t, undefined, true);
    const wk = t.db.prepare(`SELECT accepted_pct FROM quota_window_state WHERE provider = 'claude-code' AND label = '7d'`).get() as { accepted_pct: number };
    expect(wk.accepted_pct).toBe(46); // still waiting for three reads
  });

  it("a reset of one model's window releases the budget level of the policy that names those models, not another model's policy and not the '*' policy", async () => {
    const t = await morning();
    upsertPolicy(t.db, { id: 'claude-y', provider: 'claude-code', model_pattern: 'claude-y*', quota_provider: 'claude-code', max_concurrent: 4 } as never, t.clock.t);
    t.db.prepare(`INSERT OR REPLACE INTO budget_levels (policy_id, level, below) VALUES ('claude-y', 2, 0)`).run();
    upsertPolicy(t.db, { id: 'claude-xs', provider: 'claude-code', model_pattern: 'claude-x*', quota_provider: 'claude-code', max_concurrent: 4 } as never, t.clock.t);
    t.db.prepare(`INSERT OR REPLACE INTO budget_levels (policy_id, level, below) VALUES ('claude-xs', 2, 0)`).run();
    t.db.prepare(`INSERT OR REPLACE INTO budget_levels (policy_id, level, below) VALUES ('claude-code', 2, 0)`).run();
    t.clock.advance(MIN);
    declare(t.db, t.clock.t, t.core);
    // The 5h window carries claude-x's own usage: it fell, and only a policy matching claude-x may follow it.
    t.cloud.quota.set('claude-code', {
      status: 'ok',
      windows: [
        { label: '5h', usedPercent: 0, resetsAt: t.clock.t + 4.5 * HOUR, model: 'claude-x' },
        { label: '7d', usedPercent: 1, resetsAt: t.weekEnd },
      ],
    });
    await t.core.pollQuotas(t.clock.t, undefined, true);
    const level = (id: string) => (t.db.prepare(`SELECT COUNT(*) AS n FROM budget_levels WHERE policy_id = ? AND level > 0`).get(id) as { n: number }).n;
    expect(level('claude-y')).toBe(1); // another model's policy keeps its latch
    expect(level('claude-xs')).toBe(0); // the policy that names claude-x follows its window
    expect(level('claude-code')).toBe(1); // the '*' policy reads account-wide windows only, as quotaView does
  });
});

describe('guards found in review of b248e75', () => {
  it("the person's word covers the first fall only: a stale snapshot and a flap afterwards need the usual three reads, so a new throttle is not lifted", async () => {
    const t = await morning();
    t.clock.advance(MIN);
    declare(t.db, t.clock.t, t.core);
    t.cloud.quota.set('claude-code', read(0, t.sessionEnd, 1, t.weekEnd)); // the reset reading, same window end as the old hold
    await t.core.pollQuotas(t.clock.t, undefined, true);
    expect(events(t.db, 'provider_hold_lifted')).toHaveLength(1);
    t.clock.advance(MIN);
    t.core.rateLimited('t', [{ status: 'blocked', resetsAtMs: t.sessionEnd }]); // a real new throttle
    expect(holdUntil(t.db)).toBe(t.sessionEnd);
    t.clock.advance(MIN);
    t.cloud.quota.set('claude-code', read(95, t.sessionEnd, 1, t.weekEnd)); // a stale pre-reset snapshot: a rise
    await t.core.pollQuotas(t.clock.t, undefined, true);
    t.clock.advance(MIN);
    t.cloud.quota.set('claude-code', read(0, t.sessionEnd, 1, t.weekEnd)); // the real reading again: one read, not three
    await t.core.pollQuotas(t.clock.t, undefined, true);
    expect(events(t.db, 'provider_hold_lifted')).toHaveLength(1); // still only the first
    expect(holdUntil(t.db)).toBe(t.sessionEnd);
    const acc = (t.db.prepare(`SELECT accepted_pct FROM quota_window_state WHERE provider = 'claude-code' AND label = '5h'`).get() as { accepted_pct: number }).accepted_pct;
    expect(acc).toBe(95); // the lone low reading is waiting for confirmation
  });
});

describe('guards found in review of 01052ee', () => {
  it("a policy's hold is matched only against windows that policy follows: another model's window ending at the same time lifts nothing", async () => {
    const t = setup();
    const { core, cloud, clock, db } = t;
    updateSettings(db, { reroute_enabled: false, pace_line_enabled: false });
    const end = clock.t + 18 * MIN;
    const weekEnd = clock.t + 3 * DAY;
    const reading = (xUsed: number, xEnd: number): QuotaReading => ({
      status: 'ok',
      windows: [
        { label: '7d', usedPercent: 50, resetsAt: weekEnd },
        { label: '5h claude-x', usedPercent: xUsed, resetsAt: xEnd, model: 'claude-x' },
      ],
    });
    cloud.quota.set('claude-code', reading(95, end));
    await core.pollQuotas(clock.t, undefined, true);
    upsertPolicy(db, { id: 'claude-y', provider: 'claude-code', model_pattern: 'claude-y*', quota_provider: 'claude-code', max_concurrent: 4 } as never, clock.t);
    upsertPolicy(db, { id: 'claude-xs', provider: 'claude-code', model_pattern: 'claude-x*', quota_provider: 'claude-code', max_concurrent: 4 } as never, clock.t);
    for (const model of ['claude-y', 'claude-x']) {
      await core.decide(cl(model, { model }));
      core.rateLimited(model, [{ status: 'blocked', resetsAtMs: end }]);
    }
    expect(holdUntil(db, 'claude-xs')).toBe(end);
    expect(holdUntil(db, 'claude-y')).toBe(end);
    clock.advance(MIN);
    declare(db, clock.t, core);
    cloud.quota.set('claude-code', reading(0, clock.t + 4.5 * HOUR)); // claude-x's own 5h window reset
    await core.pollQuotas(clock.t, undefined, true);
    expect(holdUntil(db, 'claude-xs')).toBe(0); // the policy that names claude-x follows it
    expect(holdUntil(db, 'claude-y')).toBe(end); // another model's policy does not
  });

  it('a verified fall (three matching reads, no declaration) lifts the hold too: the lift needs a verified fresh reset, not a click', async () => {
    const t = await morning();
    for (let i = 0; i < 3; i++) {
      t.clock.advance(MIN);
      t.cloud.quota.set('claude-code', read(i / 2, t.sessionEnd, 46, t.weekEnd)); // distinct observations within one point
      await t.core.pollQuotas(t.clock.t, undefined, true);
      if (i < 2) expect(holdUntil(t.db)).toBe(t.sessionEnd); // still waiting for confirmation
    }
    expect(holdUntil(t.db)).toBe(0);
    expect(events(t.db, 'provider_hold_lifted')).toHaveLength(1);
  });
});

describe('a reset must explain the hold it releases', () => {
  it('keeps the hold from a different account using the same policy on another machine', async () => {
    const { core, cloud, clock, db } = setup();
    updateSettings(db, { reroute_enabled: false, pace_line_enabled: false });
    const end = clock.t + 18 * MIN;
    const week = clock.t + 3 * DAY;
    const remote = { ...read(95, end, 46, week), account: 'remote@example.org' };
    expect((await core.decide(cl('remote', { hostId: 'host_x' }))).action).toBe('proceed');
    cloud.hostQuota.set('host_x', new Map([['claude-code', remote]]));
    cloud.quota.set('claude-code', { ...read(95, end, 46, week), account: 'local@example.org' });
    await core.pollQuotas(clock.t, undefined, true);
    expect(core.accountOf(listPolicies(db).find((p) => p.id === 'claude-code')!, 'host_x')).toBe('claude-code:remote@example.org');
    core.rateLimited('remote', [{ status: 'blocked', resetsAtMs: end }]);
    expect(holdUntil(db)).toBe(end);
    clock.advance(MIN);
    declare(db, clock.t, core);
    cloud.quota.set('claude-code', { ...read(0, end, 1, week), account: 'local@example.org' });
    await core.pollQuotas(clock.t, undefined, true);
    expect(holdUntil(db)).toBe(end);
  });

  it('keeps a fallback throttle even when its deadline equals the reset time', async () => {
    const t = await morning();
    updateSettings(t.db, { rate_limit_hold_ms: t.sessionEnd - t.clock.t });
    t.core.rateLimited('t', [{ status: 'blocked', resetsAtMs: null }]);
    t.clock.advance(MIN);
    declare(t.db, t.clock.t, t.core);
    t.cloud.quota.set('claude-code', read(0, t.sessionEnd, 1, t.weekEnd));
    await t.core.pollQuotas(t.clock.t, undefined, true);
    expect(holdUntil(t.db)).toBe(t.sessionEnd);
  });

  it('keeps the earlier blocked window when only the later one resets', async () => {
    const t = await morning();
    t.core.rateLimited('t', [
      { status: 'blocked', resetsAtMs: t.sessionEnd },
      { status: 'blocked', resetsAtMs: t.weekEnd },
    ]);
    expect(holdUntil(t.db)).toBe(t.weekEnd);
    t.clock.advance(MIN);
    t.cloud.quota.set('claude-code', read(95, t.sessionEnd, 96, t.weekEnd));
    await t.core.pollQuotas(t.clock.t, undefined, true);
    t.clock.advance(MIN);
    declare(t.db, t.clock.t, t.core);
    t.cloud.quota.set('claude-code', read(95, t.sessionEnd, 1, t.weekEnd));
    await t.core.pollQuotas(t.clock.t, undefined, true);
    expect(holdUntil(t.db)).toBeGreaterThanOrEqual(t.sessionEnd);
  });

  it('a single zero with no reset time cannot prove a window rolled over', async () => {
    const t = await morning();
    t.clock.advance(MIN);
    t.cloud.quota.set('claude-code', read(0, null, 46, t.weekEnd));
    await t.core.pollQuotas(t.clock.t, undefined, true);
    expect(holdUntil(t.db)).toBe(t.sessionEnd);
    expect(t.db.prepare("SELECT accepted_pct FROM quota_window_state WHERE label = '5h'").get()).toEqual({ accepted_pct: 95 });
  });

  it('three polls of a cached low snapshot cannot clear a new throttle after a stale rise', async () => {
    const t = await morning();
    const low = read(0, t.sessionEnd, 1, t.weekEnd);
    t.clock.advance(MIN);
    declare(t.db, t.clock.t, t.core);
    t.cloud.quota.set('claude-code', low);
    await t.core.pollQuotas(t.clock.t, undefined, true);
    expect(holdUntil(t.db)).toBe(0);
    t.clock.advance(MIN);
    t.core.rateLimited('t', [{ status: 'blocked', resetsAtMs: t.sessionEnd }]);
    t.cloud.quota.set('claude-code', read(95, t.sessionEnd, 1, t.weekEnd));
    await t.core.pollQuotas(t.clock.t, undefined, true);
    for (let i = 0; i < 3; i++) {
      t.clock.advance(MIN);
      t.cloud.quota.set('claude-code', structuredClone(low));
      await t.core.pollQuotas(t.clock.t, undefined, true);
    }
    expect(holdUntil(t.db)).toBe(t.sessionEnd);
    expect(events(t.db, 'provider_hold_lifted')).toHaveLength(1);
    expect(t.db.prepare("SELECT accepted_pct FROM quota_window_state WHERE label = '5h'").get()).toEqual({ accepted_pct: 95 });
  });

  it('a cached zero cannot confirm even the original near-limit hold', async () => {
    const t = await morning();
    for (let i = 0; i < 4; i++) {
      t.clock.advance(MIN);
      t.cloud.quota.set('claude-code', read(0, t.sessionEnd, 46, t.weekEnd));
      await t.core.pollQuotas(t.clock.t, undefined, true);
    }
    expect(holdUntil(t.db)).toBe(t.sessionEnd);
    expect(t.db.prepare("SELECT pending_count FROM quota_window_state WHERE label = '5h'").get()).toEqual({ pending_count: 1 });
  });

  it('a session reset preserves the weekly hard stop inside its resume gap', async () => {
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
