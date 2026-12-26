// The review of #53 reproduced with REAL second-lane moves (the first lane's account is used up, so the thread is moved to the second lane
// and the same queued message, which asks for an unlisted model, keeps coming back). Sanitized: generic ids, no thread content.
import { describe, expect, it } from 'vitest';
import { upsertPolicy } from '../../src/core/policies.js';
import { upsertPreset } from '../../src/core/presets.js';
import type { QuotaReading } from '../../src/core/quota.js';
import { input, setup } from '../helpers.js';

const DAY = 24 * 3_600_000;
const week = (used: number, resetsAt: number): QuotaReading => ({ status: 'ok', windows: [{ label: '7d', usedPercent: used, resetsAt }], account: null });

async function fleet() {
  const w = setup();
  w.cloud.ready = ['claude-code', 'codex'];
  w.cloud.catalog.set('claude-code', [{ model: 'claude-opus-5-6' }, { model: 'claude-haiku-5-5' }]);
  w.cloud.catalog.set('codex', [{ model: 'gpt-6-astra' }]);
  await w.core.syncProviders();
  for (const id of ['claude-code', 'codex']) upsertPolicy(w.db, { id, min_launch_interval_ms: 0, max_concurrent: 8 }, w.clock.t);
  upsertPreset(w.db, { id: 'two', name: 'Two', lanes: 'claude-code:claude-haiku-5-5, codex:gpt-6-astra', mode: 'manual' }, w.clock.t);
  w.cloud.quota.set('claude-code', week(99.5, w.clock.t + 4.5 * DAY));
  w.cloud.quota.set('codex', week(5, w.clock.t + 4.5 * DAY));
  await w.core.pollQuotas(w.clock.t, undefined, true);
  w.core.setThreadPreset('wi', 'two');
  return w;
}
const stale = (id = 'wi') => input(id, { providerId: 'claude-code', model: 'claude-opus-5-6', initiator: 'agent', parentThreadId: 'lead' }); // unlisted
const listed = (id = 'wi') => input(id, { providerId: 'codex', model: 'gpt-6-astra', initiator: 'agent', parentThreadId: 'lead' });
const state = (w: Awaited<ReturnType<typeof fleet>>, id = 'wi') => ({
  pinned: (w.db.prepare('SELECT pinned FROM thread_class WHERE thread_id = ?').get(id) as { pinned: number }).pinned,
  preset: w.core.threadPreset(id),
  opusTurns: (w.db.prepare(`SELECT COUNT(*) AS n FROM governor_events WHERE kind = 'admitted' AND thread_id = ? AND detail LIKE '%opus%'`).get(id) as { n: number }).n,
});
async function secondLaneMove(w: Awaited<ReturnType<typeof fleet>>) {
  w.clock.advance(6_000);
  const d = await w.core.decide(stale());
  expect(d).toMatchObject({ action: 'wait', reason: expect.stringMatching(/moved to codex \(gpt-6-astra\)/) }); // a real move to the SECOND lane
  expect(w.db.prepare(`SELECT current_model FROM thread_lanes WHERE thread_id = 'wi'`).get()).toMatchObject({ current_model: 'gpt-6-astra' });
}

describe('a stale queued message on a preset thread moved to the second lane: never pinned, never started off preset', () => {
  it('a) a newer message runs first (an ordinary admission clears the scratch records)', async () => {
    const w = await fleet();
    await secondLaneMove(w);
    w.clock.advance(2_000);
    expect((await w.core.decide(listed())).action).toBe('proceed'); // the newer message, on the thread's lane
    w.db.prepare(`DELETE FROM leases WHERE thread_id = 'wi'`).run(); // its turn ends
    for (let i = 0; i < 3; i++) {
      w.clock.advance(6_000);
      expect((await w.core.decide(stale())).action).toBe('wait');
    }
    expect(state(w)).toEqual({ pinned: 0, preset: 'two', opusTurns: 0 });
  });

  it('b) a failed model-list read between two re-asks', async () => {
    const w = await fleet();
    await secondLaneMove(w);
    Object.assign(w.cloud, { threadCatalog: async () => { throw new Error('model list unavailable'); } });
    w.clock.advance(6_000);
    expect((await w.core.decide(stale())).action).toBe('wait');
    delete (w.cloud as { threadCatalog?: unknown }).threadCatalog;
    for (let i = 0; i < 3; i++) {
      w.clock.advance(6_000);
      expect((await w.core.decide(stale())).action).toBe('wait');
    }
    expect(w.cloud.tried).toBe(1);
    expect(state(w)).toEqual({ pinned: 0, preset: 'two', opusTurns: 0 });
  });

  it('c) the unchanged request replayed after a gap longer than ten minutes, and at three hours, is never inferred as a pin and never starts off preset', async () => {
    const w = await fleet();
    await secondLaneMove(w);
    for (const gap of [11 * 60_000, 45 * 60_000, 3 * 3_600_000, 3 * 3_600_000 + 1_000, 40 * 86_400_000]) {
      w.clock.advance(gap);
      for (let i = 0; i < 2; i++) {
        expect((await w.core.decide(stale())).action).toBe('wait');
        w.clock.advance(6_000);
      }
      expect(w.cloud.tried).toBe(1);
      expect(state(w)).toEqual({ pinned: 0, preset: 'two', opusTurns: 0 });
      expect(w.db.prepare(`SELECT COUNT(*) AS n FROM leases WHERE thread_id = 'wi'`).get()).toMatchObject({ n: 0 });
    }
    expect(w.db.prepare(`SELECT COUNT(*) AS n FROM governor_events WHERE kind = 'lane_manual' AND thread_id = 'wi'`).get()).toMatchObject({ n: 0 });
  });

  it('only an explicit pick pins such a thread', async () => {
    const w = await fleet();
    await secondLaneMove(w);
    w.clock.advance(6_000);
    // The pick is the person's own choice: it pins the thread (and still waits for its account's room: claude is used up here).
    expect((await w.core.decide({ ...stale(), pinned: true })).action).toBe('wait');
    expect(state(w).pinned).toBe(1);
  });
});

describe('the other findings', () => {
  it('a stale off-preset message does not ride along while another turn of the thread is running', async () => {
    const w = await fleet();
    await secondLaneMove(w);
    w.clock.advance(2_000);
    expect((await w.core.decide(listed())).action).toBe('proceed'); // a turn is now running on the thread's lane
    for (let i = 0; i < 2; i++) {
      w.clock.advance(6_000);
      expect(await w.core.decide(stale())).toMatchObject({ action: 'wait', reason: expect.stringMatching(/a turn is running on this thread.*does not list/) });
    }
    // also with the model lists unreadable
    Object.assign(w.cloud, { threadCatalog: async () => { throw new Error('model list unavailable'); } });
    expect((await w.core.decide(stale())).action).toBe('wait');
    expect(state(w)).toEqual({ pinned: 0, preset: 'two', opusTurns: 0 });
    expect(w.db.prepare(`SELECT turn_model FROM leases WHERE thread_id = 'wi'`).get()).toMatchObject({ turn_model: 'gpt-6-astra' });
  });

  it('a message for a LISTED first lane, moved to the second and asked again, is not stuck and starts when its lane has room', async () => {
    const w = await fleet();
    const first = () => input('wi', { providerId: 'claude-code', model: 'claude-haiku-5-5', initiator: 'agent', parentThreadId: 'lead' });
    w.clock.advance(6_000);
    expect(await w.core.decide(first())).toMatchObject({ action: 'wait', reason: expect.stringMatching(/moved to codex/) });
    for (let i = 0; i < 3; i++) {
      w.clock.advance(6_000);
      const d = await w.core.decide(first());
      expect(d.action).toBe('wait');
      expect(w.db.prepare(`SELECT stuck FROM waiters WHERE thread_id = 'wi'`).get()).not.toMatchObject({ stuck: 1 }); // a capacity wait, not stuck
    }
    // Room returns on the first lane: it starts there, once, and was never pinned.
    w.cloud.quota.set('claude-code', week(10, w.clock.t + 4.5 * DAY));
    await w.core.pollQuotas(w.clock.t, undefined, true);
    w.clock.advance(6_000);
    expect((await w.core.decide(first())).action).toBe('proceed');
    expect(w.db.prepare(`SELECT COUNT(*) AS n FROM leases WHERE thread_id = 'wi'`).get()).toMatchObject({ n: 1 });
    expect(state(w).pinned).toBe(0);
  });
});

describe('the running-turn hold is only as broad as preset routing', () => {
  const running = async () => {
    const w = await fleet();
    await secondLaneMove(w);
    w.clock.advance(2_000);
    expect((await w.core.decide(listed())).action).toBe('proceed'); // a turn is running on the thread's lane
    return w;
  };
  it('a pinned message, a pinned thread, a message with no model and a run with rerouting off are not held', async () => {
    const w = await running();
    w.clock.advance(6_000);
    expect(((await w.core.decide({ ...stale(), pinned: true })) as { reason?: string }).reason ?? '').not.toMatch(/a turn is running on this thread/); // this message is an explicit pick
    w.db.prepare(`UPDATE thread_class SET pinned = 1 WHERE thread_id = 'wi'`).run();
    w.clock.advance(6_000);
    expect(((await w.core.decide(stale())) as { reason?: string }).reason ?? '').not.toMatch(/a turn is running on this thread/); // the thread is now pinned
    const w2 = await running();
    w2.clock.advance(6_000);
    expect(((await w2.core.decide({ ...stale(), model: null })) as { reason?: string }).reason ?? '').not.toMatch(/a turn is running on this thread/); // no model named
    const w3 = await running();
    w3.db.prepare(`INSERT OR REPLACE INTO governor_settings (key, value) VALUES ('reroute_enabled', 'false')`).run();
    w3.clock.advance(6_000);
    expect(((await w3.core.decide(stale())) as { reason?: string }).reason ?? '').not.toMatch(/a turn is running on this thread/);
  });
});
