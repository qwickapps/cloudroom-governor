// Presets list every suitable model, never the current limits: Optimus picks by availability. A lane that is rate limited, at its hard stop or past
// its pace line for the thread's tier is skipped and the next lane of the preset is taken; with no lane free the thread waits where it is, nothing is
// moved to a lane that cannot take it, and nothing starts off its preset. (Held rows on the Optimus page, Dec 25: moves to a rate limited lane and
// to a lane past its line, every few seconds.) Sanitized: generic ids.
import { describe, expect, it } from 'vitest';
import { explain } from '../../src/core/insight.js';
import { upsertPolicy } from '../../src/core/policies.js';
import { upsertPreset } from '../../src/core/presets.js';
import { updateSettings } from '../../src/core/settings.js';
import { input, setup } from '../helpers.js';

const count = (w: ReturnType<typeof setup>, kind: string, thread?: string) =>
  (w.db.prepare(`SELECT COUNT(*) AS n FROM governor_events WHERE kind = ?${thread ? ' AND thread_id = ?' : ''}`).get(...(thread ? [kind, thread] : [kind])) as { n: number }).n;
const rateLimit = (w: ReturnType<typeof setup>, policy: string, ms = 3 * 86_400_000) =>
  w.db.prepare(`INSERT INTO model_state (policy_id, provider_hold_until, provider_hold_reason) VALUES (?, ?, 'rate limited') ON CONFLICT(policy_id) DO UPDATE SET provider_hold_until = excluded.provider_hold_until, provider_hold_reason = 'rate limited'`).run(policy, w.clock.t + ms);

/** Four lanes: a (first in the preset), b, c, and 'home' which the preset does not list. */
async function fleet(mode: 'manual' | 'auto') {
  const w = setup();
  w.cloud.ready = ['pa', 'pb', 'pc', 'home'];
  for (const [p, m] of [['pa', 'ma'], ['pb', 'mb'], ['pc', 'mc'], ['home', 'mh']] as const) w.cloud.catalog.set(p, [{ model: m }]);
  await w.core.syncProviders();
  for (const p of ['pa', 'pb', 'pc', 'home']) upsertPolicy(w.db, { id: p, provider: p, model_pattern: '*', max_concurrent: 4, min_launch_interval_ms: 0 }, w.clock.t);
  upsertPreset(w.db, { id: 'build', lanes: 'pa:ma, pb:mb, pc:mc', mode }, w.clock.t);
  return w;
}
const agent = (id: string) => input(id, { providerId: 'home', model: 'mh', initiator: 'agent', parentThreadId: 'lead' });
const pastLine = (w: ReturnType<typeof setup>, policy: string) => upsertPolicy(w.db, { id: policy, p2_pause_pct: 0, p3_pause_pct: 0 }, w.clock.t); // P2 and P3 are held at any use

describe.each(['auto', 'manual'] as const)('%s preset takes the first listed lane that has room', (mode) => {
  it('skips a rate limited lane and a lane past its line, and moves to the next one that can take it, once', async () => {
    const w = await fleet(mode);
    rateLimit(w, 'pa');
    pastLine(w, 'pb');
    w.core.setThreadPreset('t', 'build');
    await w.core.decide(agent('t'));
    expect(w.cloud.moved).toEqual([{ threadId: 't', providerId: 'pc', model: 'mc' }]);
    expect(w.cloud.tried).toBe(1);
  });

  it('keeps the 409 retry deadline when every lane fills and frees up again', async () => {
    const w = await fleet(mode);
    w.core.setThreadPreset('t', 'build');
    w.cloud.failUpdate = true;
    w.cloud.failWith = 'HTTP 409: Wait until the agent finishes, then switch.';
    const retryAt = w.clock.t + 60_000;
    expect(await w.core.decide(agent('t'))).toMatchObject({ action: 'wait', sendAt: retryAt });
    for (const p of ['pa', 'pb', 'pc']) rateLimit(w, p, 10_000);
    for (const gap of [5_000, 10_000]) {
      w.clock.advance(gap);
      expect(await w.core.decide(agent('t'))).toMatchObject({ action: 'wait', sendAt: retryAt });
    }
    expect(w.cloud.tried).toBe(1);
    w.clock.t = retryAt;
    expect(await w.core.decide(agent('t'))).toMatchObject({ action: 'wait', sendAt: retryAt + 300_000 });
    expect(w.cloud.tried).toBe(2);
    expect(count(w, 'reroute_failed')).toBe(1);
  });

  it('with no lane free it moves nothing, starts nothing, says why, and is asked again on a timer', async () => {
    const w = await fleet(mode);
    for (const p of ['pa', 'pb', 'pc']) rateLimit(w, p);
    w.core.setThreadPreset('t', 'build');
    const first = await w.core.decide(agent('t'));
    expect(first.action).toBe('wait');
    if (first.action === 'wait') {
      expect(first.reason).toMatch(/no build model has room now/);
      expect(first.reason).toMatch(/rate limited/);
      expect(first.reason).toMatch(/not started on home/);
      expect(first.sendAt! - w.clock.t).toBe(30_000);
    }
    for (let i = 0; i < 40; i++) {
      w.clock.advance(5_000);
      await w.core.decide(agent('t'));
    }
    expect(w.cloud.tried).toBe(0); // never asked Cloudroom to move it
    expect(w.cloud.moved).toEqual([]);
    expect(w.db.prepare(`SELECT COUNT(*) AS n FROM leases`).get()).toEqual({ n: 0 }); // never started
    expect(count(w, 'reroute_failed')).toBe(0);
    expect(count(w, 'held', 't')).toBe(1); // said once
    const g = w.db.prepare(`SELECT reason, count FROM reroute_guard WHERE thread_id = 't'`).get() as { reason: string; count: number };
    expect(g.reason).toBe('noroom');
    expect(g.count).toBeLessThanOrEqual(3); // 200 s: the timer ran out at 30 s and at 90 s (then 120 s), not at every check
  });

  it('Explain and the Threads page call it a capacity wait that starts by itself, not a stuck message to resend', async () => {
    const w = await fleet(mode);
    for (const p of ['pa', 'pb', 'pc']) rateLimit(w, p);
    w.core.setThreadPreset('t', 'build');
    await w.core.decide(agent('t'));
    const e = explain(w.core, 't');
    expect(e.waiting).toMatchObject({ kind: 'capacity', stuck: false });
    expect(e.summary).toMatch(/starts by itself/);
    expect(e.summary).not.toMatch(/will not start by itself|remove/);
  });

  it('a thread with no lane free holds nobody up: later work on its current lane still starts', async () => {
    const w = await fleet(mode);
    for (const p of ['pa', 'pb', 'pc']) rateLimit(w, p);
    upsertPolicy(w.db, { id: 'home', max_concurrent: 2 }, w.clock.t); // one shared slot and one for P0: a queue matters
    w.core.setThreadPreset('blocked', 'build');
    expect((await w.core.decide(agent('blocked'))).action).toBe('wait');
    w.clock.advance(1_000);
    const later = await w.core.decide(agent('later'));
    expect(later.action).toBe('proceed');
  });

  it('moves as soon as one lane has room again, and the waiting record goes', async () => {
    const w = await fleet(mode);
    for (const p of ['pa', 'pb', 'pc']) rateLimit(w, p);
    w.core.setThreadPreset('t', 'build');
    await w.core.decide(agent('t'));
    w.db.prepare(`UPDATE model_state SET provider_hold_until = 0 WHERE policy_id = 'pb'`).run();
    w.clock.advance(31_000);
    await w.core.decide(agent('t'));
    expect(w.cloud.moved).toEqual([{ threadId: 't', providerId: 'pb', model: 'mb' }]);
    expect(w.db.prepare(`SELECT COUNT(*) AS n FROM reroute_guard WHERE thread_id = 't' AND reason = 'noroom'`).get()).toEqual({ n: 0 });
  });

  it('an urgent (P0) start may use the reserve of a lane that only takes P0 now, but never a rate limited lane (the words and the rule)', async () => {
    const w = await fleet(mode);
    rateLimit(w, 'pa');
    expect(w.core.laneWhyNot({ provider: 'pa', model: null }, 't', 2, w.clock.t, w.core.settings(), null, true)).toMatch(/rate limited/);
    expect(w.core.laneWhyNot({ provider: 'pb', model: null }, 't', 2, w.clock.t, w.core.settings(), null, true)).toBeNull();
    updateSettings(w.db, { hold_new_work: true }); // every lane takes only P0 now
    const s = w.core.settings();
    const room = (lane: string, priority: 0 | 2) => w.core.laneCapacity({ provider: lane, model: null }, 't', priority, w.clock.t, s, null, true).ok;
    const p0 = (lane: string) => w.core.laneOpensP0({ provider: lane, model: null }, 't', w.clock.t, s, null, true);
    expect(room('pb', 2)).toBe(false); // an ordinary thread is not sent there
    expect(p0('pb')).toBe(true); // an urgent one may
    expect(p0('pa')).toBe(false); // a rate limited lane takes nothing, urgent or not
    expect(w.core.laneWhyNot({ provider: 'pb', model: null }, 't', 2, w.clock.t, s, null, true)).toMatch(/hold/);
  });

  it('a thread already on a lane of its preset is not moved by this check (it waits for room on its own lane)', async () => {
    const w = await fleet(mode);
    w.core.setThreadPreset('t', 'build');
    rateLimit(w, 'pa');
    const d = await w.core.decide(input('t', { providerId: 'pa', model: 'ma', initiator: 'agent', parentThreadId: 'lead' }));
    expect(['wait', 'proceed']).toContain(d.action);
    expect(w.cloud.moved.map((x) => x.providerId)).not.toContain('pa');
  });
});
