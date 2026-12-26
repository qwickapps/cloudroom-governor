// Adaptive pacing, daily caps, lanes, the Director and automatic policies: the fleet's
// route_lead / pacing.py rules running inside the governor's queue.
import { describe, expect, it } from 'vitest';
import { GovernorCore } from '../../src/core/governor.js';
import { deletePolicy, listPolicies } from '../../src/core/policies.js';
import { quotaView, type QuotaReading } from '../../src/core/quota.js';
import { getSettings, updateSettings } from '../../src/core/settings.js';
import { snapshot } from '../../src/core/stats.js';
import { input, setup } from '../helpers.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const cl = (id: string, o = {}) => input(id, { providerId: 'claude-code', model: 'claude-x', initiator: 'agent', ...o });
const cx = (id: string, o = {}) => input(id, { providerId: 'codex', model: 'gpt-6-astra', initiator: 'agent', ...o });
const P0 = { originPluginId: 'director' };
const P2 = { parentThreadId: 'lead' };
const week = (used: number, resetsAt: number, label = '7d'): QuotaReading => ({ status: 'ok', windows: [{ label, usedPercent: used, resetsAt }] });
const events = (core: GovernorCore, kind: string) =>
  (core.db.prepare(`SELECT thread_id, detail FROM governor_events WHERE kind = ? ORDER BY id`).all(kind) as { thread_id: string; detail: string }[]);

/** Day 3 of a 7-day window: the pace line allows 3 x 90 / 7 = 38.6% by now. */
function day3() {
  const ctx = setup();
  const reset = ctx.clock.t + 4.5 * DAY;
  return { ...ctx, reset, start: reset - 7 * DAY };
}

describe('pace line (route_lead): admission follows the stepped allowance', () => {
  it('holds P2/P3 over the line until the next step opens, and lets P1 through', async () => {
    const { core, cloud, clock, db, start } = day3();
    updateSettings(db, { reroute_enabled: false });
    cloud.quota.set('claude-code', week(40, start + 7 * DAY));
    await core.pollQuotas(clock.t, undefined, true);
    const d = await core.decide(cl('sub', P2));
    // 40% is over day 3's 38.6%; day 4 (51.4%) opens at the start of day 4.
    expect(d).toMatchObject({ action: 'wait', reason: expect.stringContaining('pace line allows 38.6%') });
    expect((d as { sendAt: number }).sendAt).toBe(start + 3 * DAY);
    expect((await core.decide(cl('loop', { originPluginId: 'automations' }))).action).toBe('wait');
    expect((await core.decide(cl('chat', { initiator: 'user' }))).action).toBe('proceed');
    // When day 4 opens, the held thread is let through on its retry: no one has to resume it.
    clock.t = start + 3 * DAY;
    await core.pollQuotas(clock.t, undefined, true);
    expect((await core.decide(cl('sub', P2))).action).toBe('proceed');
  });

  it('spaces starts out further as slack shrinks (dynamic admission rate)', async () => {
    const { core, cloud, clock, db, start } = day3();
    updateSettings(db, { reroute_enabled: false });
    cloud.quota.set('claude-code', week(33, start + 7 * DAY)); // 5.6 points of slack: about 2.7x the interval
    await core.pollQuotas(clock.t, undefined, true);
    expect((await core.decide(cl('a', P2))).action).toBe('proceed');
    clock.advance(6000); // Claude Code's interval is 5 s; at this slack it is about 13.6 s
    expect(await core.decide(cl('b', P2))).toMatchObject({ action: 'wait', reason: expect.stringMatching(/2\.7x slower near the pace line/) });
    clock.advance(8000);
    expect((await core.decide(cl('b', P2))).action).toBe('proceed');
    // With plenty of slack the interval is the policy's own (a drop is believed after 3 readings).
    for (let i = 0; i < 3; i++) {
      cloud.quota.set('claude-code', week(10, start + 7 * DAY));
      await core.pollQuotas(clock.t, undefined, true);
    }
    clock.advance(5000);
    expect((await core.decide(cl('c', P2))).action).toBe('proceed');
  });

  it('paces 5-hour windows by the hour', async () => {
    const { core, cloud, clock, db } = setup();
    updateSettings(db, { reroute_enabled: false });
    // Hour 2 of 5: allows 2 x 90 / 5 = 36%.
    cloud.quota.set('claude-code', week(37, clock.t + 3.5 * HOUR, '5h'));
    await core.pollQuotas(clock.t, undefined, true);
    const d = await core.decide(cl('sub', P2));
    expect(d).toMatchObject({ action: 'wait', reason: expect.stringContaining('5h window is at 37%') });
    expect((d as { sendAt: number }).sendAt).toBe(clock.t + 3.5 * HOUR - 5 * HOUR + 2 * HOUR);
  });
});

describe('readings are never guessed (pacing.py _reading)', () => {
  it('drops windows that are out of range or reset too far out, and refuses a reading with none left', async () => {
    const { core, cloud, clock, db } = setup();
    const s = getSettings(db);
    cloud.quota.set('claude-code', {
      status: 'ok',
      windows: [
        { label: '5h', usedPercent: 150, resetsAt: clock.t + HOUR },
        { label: 'weird', usedPercent: Number.NaN, resetsAt: clock.t + HOUR },
        { label: 'far', usedPercent: 10, resetsAt: clock.t + 36 * DAY },
        { label: '7d late', usedPercent: 10, resetsAt: clock.t + 9 * DAY },
        { label: 'past', usedPercent: 10, resetsAt: clock.t - 1 },
        { label: '7d', usedPercent: 20, resetsAt: clock.t + 3 * DAY },
      ],
    });
    await core.pollQuotas(clock.t, undefined, true);
    expect(quotaView(db, 'claude-code', clock.t, s).windows.map((w) => w.label)).toEqual(['7d']);
    cloud.quota.set('codex', { status: 'ok', windows: [{ label: '5h', usedPercent: -3, resetsAt: clock.t + HOUR }] });
    await core.pollQuotas(clock.t, undefined, true);
    const codex = quotaView(db, 'codex', clock.t, s);
    expect(codex.state).toBe('unavailable');
    expect(codex.error).toMatch(/refused reading for 5h/);
  });

  it('binds a policy to its provider account by itself when the provider reports usage', async () => {
    const { core, cloud, clock, db } = setup();
    cloud.ready.push('acp-antigravity');
    await core.tick();
    const pol = listPolicies(db).find((p) => p.id === 'auto-acp-antigravity')!;
    expect(core.budget(pol).source).toBe('tokens');
    cloud.quota.set('acp-antigravity', week(50, clock.t + 3 * DAY));
    await core.pollQuotas(clock.t, undefined, true);
    const b = core.budget(pol);
    expect(b.source).toBe('account');
    expect(b.quotaProvider).toBe('acp-antigravity');
    expect(b.peak).toBeCloseTo(0.5);
  });
});

describe('daily caps (route_lead HARNESS_DAY_CAP and LEAD_DAY_CAP)', () => {
  it('holds P2/P3 for the rest of the day once an account used its daily cap', async () => {
    const { core, cloud, clock, db, start } = day3();
    updateSettings(db, { reroute_enabled: false });
    cloud.quota.set('claude-code', week(10, start + 7 * DAY));
    await core.pollQuotas(clock.t, undefined, true);
    clock.advance(HOUR);
    cloud.quota.set('claude-code', week(25, start + 7 * DAY)); // +15 points today; the cap is 14
    await core.pollQuotas(clock.t, undefined, true);
    const d = await core.decide(cl('sub', P2));
    expect(d).toMatchObject({ action: 'wait', reason: expect.stringContaining('daily cap 14') });
    expect((d as { sendAt: number }).sendAt).toBe(start + 3 * DAY);
    expect((await core.decide(cl('chat', { initiator: 'user' }))).action).toBe('proceed');
  });

  it('holds one agent thread that used its daily share, while others carry on', async () => {
    const { core, cloud, clock, db, start } = day3();
    updateSettings(db, { reroute_enabled: false });
    cloud.quota.set('claude-code', week(10, start + 7 * DAY));
    await core.pollQuotas(clock.t, undefined, true);
    expect((await core.decide(cl('hog', P2))).action).toBe('proceed');
    clock.advance(30 * 60_000);
    cloud.quota.set('claude-code', week(17, start + 7 * DAY)); // the only running thread: all 7 points are its own
    await core.pollQuotas(clock.t, undefined, true);
    await core.threadEnded('hog', 'idle');
    const d = await core.decide(cl('hog', P2));
    expect(d).toMatchObject({ action: 'wait', reason: expect.stringContaining('its daily share is 6') });
    expect((d as { sendAt: number }).sendAt).toBe(start + 3 * DAY);
    expect((await core.decide(cl('other', P2))).action).toBe('proceed');
    // A message a person types to that thread is not capped (it runs as P1: the forecast of
    // 'other' running now leaves too little slack for P2, not for P1).
    clock.advance(25_000);
    expect(await core.decide(cl('hog', { ...P2, initiator: 'user', fromComposer: true }))).toEqual({ action: 'proceed' });
  });
});

describe('lanes: held work keeps moving on an eligible alternative', () => {
  it('a move Cloudroom refuses (HTTP 409, first turn still pending) is asked again after a minute, not at every check, and logged once', async () => {
    // rupa, Dec 24: three held cards asked to move to codex every few seconds, each refused with a 409
    const { core, cloud, clock, start } = day3();
    cloud.quota.set('claude-code', week(40, start + 7 * DAY));
    cloud.quota.set('codex', week(10, start + 7 * DAY));
    await core.pollQuotas(clock.t, undefined, true);
    cloud.failUpdate = true;
    cloud.failWith = 'HTTP 409: Wait until the agent finishes, then switch.';
    for (let i = 0; i < 13; i++) {
      await core.decide(cl('w', P2));
      clock.advance(5_000); // a minute in all
    }
    expect(cloud.tried).toBe(2); // at the start and once a minute later, not 13 times
    expect(events(core, 'reroute_failed')).toHaveLength(1);
    expect(cloud.moved).toEqual([]);
    // once the thread can be switched, it moves
    cloud.failUpdate = false;
    clock.advance(5 * 60_000);
    await core.pollQuotas(clock.t, undefined, true);
    await core.decide(cl('w', P2));
    expect(cloud.moved).toEqual([{ threadId: 'w', providerId: 'codex', model: 'gpt-6-astra' }]);
  });

  it('the waits after a refused move grow: a minute, then 5, then 15 minutes, and never shrink back to every check', async () => {
    const { core, cloud, clock, start } = day3();
    cloud.quota.set('claude-code', week(40, start + 7 * DAY));
    cloud.quota.set('codex', week(10, start + 7 * DAY));
    await core.pollQuotas(clock.t, undefined, true);
    cloud.failUpdate = true;
    cloud.failWith = 'HTTP 409: Wait until the agent finishes, then switch.';
    const tries: number[] = [];
    let last = 0;
    for (let sec = 0; sec <= 3 * 3600; sec += 5) {
      if (sec % 60 === 0) {
        cloud.quota.set('claude-code', week(40, start + 7 * DAY));
        cloud.quota.set('codex', week(10, start + 7 * DAY));
        await core.pollQuotas(clock.t, undefined, true); // readings stay fresh, as the control loop keeps them
      }
      await core.decide(cl('w', P2));
      if (cloud.tried > last) { tries.push(sec); last = cloud.tried; }
      clock.advance(5_000);
    }
    const gaps = tries.slice(1).map((t, i) => t - tries[i]!);
    expect(gaps.slice(0, 3)).toEqual([60, 300, 900]);
    expect(gaps.slice(2).every((g) => g >= 900)).toBe(true);
    expect(tries.length).toBeLessThanOrEqual(14); // three hours: about one try a quarter hour, not 2,160
    expect(events(core, 'reroute_failed')).toHaveLength(1);
  });

  it('moves agent work off a lane over its pace line to the fallback, and runs it there', async () => {
    const { core, cloud, clock, start } = day3();
    cloud.quota.set('claude-code', week(40, start + 7 * DAY));
    cloud.quota.set('codex', week(10, start + 7 * DAY));
    await core.pollQuotas(clock.t, undefined, true);
    const d = await core.decide(cl('w', P2));
    expect(d).toMatchObject({ action: 'wait', reason: expect.stringContaining('moved to codex') });
    expect((d as { sendAt: number }).sendAt).toBe(clock.t + 1000);
    expect(cloud.moved).toEqual([{ threadId: 'w', providerId: 'codex', model: 'gpt-6-astra' }]);
    expect(events(core, 'rerouted')[0]!.detail).toMatch(/claude-code \(claude-x\) → codex \(gpt-6-astra\): this lane has no budget to spare/);
    // Its retry arrives on Codex (Cloudroom takes the provider from the thread) and runs.
    expect((await core.decide(cx('w', P2))).action).toBe('proceed');
    const snap = snapshot(core);
    expect(snap.lanes).toMatchObject([{ thread_id: 'w', home: 'claude-code (claude-x)', current: 'codex (gpt-6-astra)', returnTicks: 0 }]);
    expect(snap.policies.find((p) => p.policy.id === 'claude-code')!.pace).toMatchObject({ label: 'claude-code 7d', used: 40 });
  });

  it('never moves a model someone picked, or a message a person sent', async () => {
    const { core, cloud, clock, start } = day3();
    cloud.quota.set('claude-code', week(40, start + 7 * DAY));
    cloud.quota.set('codex', week(10, start + 7 * DAY));
    await core.pollQuotas(clock.t, undefined, true);
    expect((await core.decide(cl('pinned', { ...P2, pinned: true }))).action).toBe('wait');
    expect((await core.decide(cl('typed', { ...P2, initiator: 'user' }))).action).toBe('wait');
    expect((await core.decide(cl('composer', { ...P2, fromComposer: true }))).action).toBe('proceed'); // composer is P1
    expect(cloud.moved).toEqual([]);
  });

  it('only moves to a lane that is itself eligible, and waits when none is', async () => {
    const { core, cloud, clock, start } = day3();
    cloud.quota.set('claude-code', week(40, start + 7 * DAY));
    cloud.quota.set('codex', week(45, start + 7 * DAY)); // also over its line
    await core.pollQuotas(clock.t, undefined, true);
    expect((await core.decide(cl('w', P2))).action).toBe('wait');
    expect(cloud.moved).toEqual([]);
  });

  it('does not move for a full queue: slots are a queue, not a reason to change models', async () => {
    const { core, cloud, clock, db, start } = day3();
    updateSettings(db, { preemption_enabled: false });
    cloud.quota.set('claude-code', week(5, start + 7 * DAY));
    cloud.quota.set('codex', week(5, start + 7 * DAY));
    await core.pollQuotas(clock.t, undefined, true);
    for (const id of ['a', 'b', 'c', 'd', 'e']) {
      expect((await core.decide(cl(id, P2))).action).toBe('proceed');
      clock.advance(60_000);
    }
    expect(await core.decide(cl('f', P2))).toMatchObject({ action: 'wait', reason: expect.stringContaining('shared slots') });
    expect(cloud.moved).toEqual([]);
  });

  it('goes home after the home lane is eligible for return_ticks checks and min_dwell_ms', async () => {
    const { core, cloud, clock, db, start } = day3();
    cloud.quota.set('claude-code', week(40, start + 7 * DAY));
    cloud.quota.set('codex', week(10, start + 7 * DAY));
    await core.pollQuotas(clock.t, undefined, true);
    await core.decide(cl('w', P2));
    expect((await core.decide(cx('w', P2))).action).toBe('proceed');
    await core.threadEnded('w', 'idle');
    // Day 4 opens: Claude is under its line again.
    clock.t = start + 3 * DAY;
    cloud.quota.set('claude-code', week(40, start + 7 * DAY));
    await core.tick();
    clock.advance(60_000);
    await core.tick(); // less than return_tick_gap_ms after the last: does not count
    let row = db.prepare(`SELECT return_ok_ticks FROM thread_lanes WHERE thread_id = 'w'`).get() as { return_ok_ticks: number };
    expect(row.return_ok_ticks).toBe(1);
    clock.advance(4 * 60_000);
    await core.tick();
    row = db.prepare(`SELECT return_ok_ticks FROM thread_lanes WHERE thread_id = 'w'`).get() as { return_ok_ticks: number };
    expect(row.return_ok_ticks).toBe(2);
    const back = await core.decide(cx('w', P2));
    expect(back).toMatchObject({ action: 'wait', reason: expect.stringContaining('going back to claude-code (claude-x)') });
    expect(cloud.moved.at(-1)).toEqual({ threadId: 'w', providerId: 'claude-code', model: 'claude-x' });
    expect(db.prepare(`SELECT 1 FROM thread_lanes WHERE thread_id = 'w'`).get()).toBeUndefined();
    expect(events(core, 'returned')).toHaveLength(1);
  });

  it('stays on the alternative until min_dwell_ms has passed', async () => {
    const { core, cloud, clock, db, start } = day3();
    updateSettings(db, { min_dwell_ms: 2 * HOUR });
    cloud.quota.set('claude-code', week(40, start + 7 * DAY));
    cloud.quota.set('codex', week(10, start + 7 * DAY));
    await core.pollQuotas(clock.t, undefined, true);
    await core.decide(cl('w', P2));
    cloud.quota.set('claude-code', week(20, start + 7 * DAY));
    for (let i = 0; i < 3; i++) {
      clock.advance(5 * 60_000);
      await core.tick();
    }
    expect((await core.decide(cx('w', P2))).action).toBe('proceed'); // eligible home, but too soon
    expect(cloud.moved).toHaveLength(1);
  });

  it('holds as usual when the thread cannot be switched', async () => {
    const { core, cloud, clock, start } = day3();
    cloud.failUpdate = true;
    cloud.quota.set('claude-code', week(40, start + 7 * DAY));
    cloud.quota.set('codex', week(10, start + 7 * DAY));
    await core.pollQuotas(clock.t, undefined, true);
    expect(await core.decide(cl('w', P2))).toMatchObject({ action: 'wait', reason: expect.stringContaining('pace line') });
    expect(events(core, 'reroute_failed')[0]!.detail).toMatch(/thread is busy/);
  });

  it('moves a thread over its daily share to another account', async () => {
    const { core, cloud, clock, start } = day3();
    cloud.quota.set('claude-code', week(10, start + 7 * DAY));
    cloud.quota.set('codex', week(10, start + 7 * DAY));
    await core.pollQuotas(clock.t, undefined, true);
    expect((await core.decide(cl('hog', P2))).action).toBe('proceed');
    clock.advance(30 * 60_000);
    cloud.quota.set('claude-code', week(17, start + 7 * DAY));
    await core.pollQuotas(clock.t, undefined, true);
    await core.threadEnded('hog', 'idle');
    expect(await core.decide(cl('hog', P2))).toMatchObject({ reason: expect.stringContaining('its daily share of this account is used') });
    expect(cloud.moved).toEqual([{ threadId: 'hog', providerId: 'codex', model: 'gpt-6-astra' }]);
  });
});

describe('the Director is governed too', () => {
  it('moves P0 to a lane with budget rather than spend a lane\'s reserve', async () => {
    const { core, cloud, clock } = setup();
    cloud.quota.set('claude-code', week(98.5, clock.t + 2 * HOUR, '5h')); // past the 98% hard stop
    cloud.quota.set('codex', week(10, clock.t + 3 * DAY));
    await core.pollQuotas(clock.t, undefined, true);
    expect(await core.decide(cl('boss', P0))).toMatchObject({ reason: expect.stringContaining('moved to codex (gpt-6-astra) because this lane is down to its P0 reserve') });
    expect((await core.decide(cx('boss', P0))).action).toBe('proceed');
  });

  it('uses the reserve when no other lane can take it, and stops at the provider\'s limit', async () => {
    const { core, cloud, clock } = setup();
    cloud.quota.set('claude-code', week(98.5, clock.t + 2 * HOUR, '5h'));
    cloud.quota.set('codex', week(97, clock.t + 3 * DAY)); // above codex's shared budget
    await core.pollQuotas(clock.t, undefined, true);
    expect((await core.decide(cl('boss', P0))).action).toBe('proceed');
    await core.threadEnded('boss', 'idle');
    cloud.quota.set('claude-code', week(99.5, clock.t + 2 * HOUR, '5h'));
    await core.pollQuotas(clock.t, undefined, true);
    const d = await core.decide(cl('boss', P0));
    expect(d).toMatchObject({ action: 'wait', reason: expect.stringContaining('5h window is used up') });
    expect((d as { sendAt: number }).sendAt).toBe(clock.t + 2 * HOUR);
  });

  it('leaves a model you picked for the Director where it is', async () => {
    const { core, cloud, clock } = setup();
    cloud.quota.set('claude-code', week(98.5, clock.t + 2 * HOUR, '5h'));
    cloud.quota.set('codex', week(10, clock.t + 3 * DAY));
    await core.pollQuotas(clock.t, undefined, true);
    expect((await core.decide(cl('boss', { ...P0, initiator: 'user' }))).action).toBe('proceed');
    expect(cloud.moved).toEqual([]);
  });

  it('the operator hold stops new non-P0 work, not the Director', async () => {
    const { core, db } = setup();
    updateSettings(db, { hold_new_work: true });
    expect(await core.decide(cl('w', P2))).toMatchObject({ reason: expect.stringContaining('operator switch') });
    expect((await core.decide(cl('boss', P0))).action).toBe('proceed');
  });
});

describe('providers nothing covers get a policy by themselves', () => {
  it('adds a policy for each ready provider and each provider a thread ran on', async () => {
    const { core, cloud, db } = setup();
    cloud.ready.push('acp-antigravity', 'acp-opencode', 'acp-opencode-review', 'acp-opencode-rupa');
    await core.decide(input('t', { providerId: 'pi', model: 'm' })); // ran before any policy covered it
    await core.tick();
    const ids = listPolicies(db).map((p) => p.id);
    expect(ids).toEqual(expect.arrayContaining(['auto-acp-antigravity', 'auto-acp-opencode', 'auto-acp-opencode-review', 'auto-acp-opencode-rupa', 'auto-opencode', 'auto-pi']));
    const p = listPolicies(db).find((x) => x.id === 'auto-acp-opencode-review')!;
    expect(p).toMatchObject({ provider: 'acp-opencode-review', model_pattern: '*', max_concurrent: 4, reserved_slots: 1 });
    expect(events(core, 'auto_policy').length).toBeGreaterThanOrEqual(6);
    // Its threads are now queued and counted like any other.
    expect((await core.decide(input('n', { providerId: 'acp-opencode-review', model: 'opencode/nemotron-3.5-lightning-free' }))).action).toBe('proceed');
    expect(core.lease('n')?.policy_id).toBe('auto-acp-opencode-review');
  });

  it('does not add back a policy the operator deleted, or any when switched off', async () => {
    const { core, cloud, db, clock } = setup();
    cloud.ready.push('acp-antigravity');
    await core.tick();
    deletePolicy(db, 'auto-acp-antigravity');
    clock.advance(10 * 60_000);
    await core.tick();
    expect(listPolicies(db).some((p) => p.id === 'auto-acp-antigravity')).toBe(false);
    const fresh = setup();
    updateSettings(fresh.db, { auto_policies: false });
    fresh.cloud.ready.push('acp-antigravity');
    await fresh.core.tick();
    expect(listPolicies(fresh.db).some((p) => p.id.startsWith('auto-'))).toBe(false);
  });
});
