// Two distinct unstarted messages (models A and B), then an explicit pick of a third model C: neither stale ask may ever start, in either order,
// after intervening traffic and after cancelling just one of them; fresh work still starts exactly once. Sanitized: generic ids and models.
import { describe, expect, it } from 'vitest';
import { upsertPolicy } from '../../src/core/policies.js';
import { upsertPreset } from '../../src/core/presets.js';
import { input, setup } from '../helpers.js';

const A = 'claude-opus-5-6';
const B = 'claude-sonnet-5-6';
const C = 'claude-haiku-5-5';
const asks = (id: string, model: string, over: Record<string, unknown> = {}) => ({ ...input(id, { providerId: 'claude-code', model, initiator: 'agent', parentThreadId: 'lead' }), ...over });
const leased = (w: Awaited<ReturnType<typeof fleet>>) => (w.db.prepare('SELECT thread_id FROM leases').all() as { thread_id: string }[]).map((r) => r.thread_id).sort();
const reasonOf = (d: unknown) => String((d as { reason?: string }).reason ?? '');

async function fleet() {
  const w = setup();
  w.cloud.ready = ['claude-code'];
  w.cloud.catalog.set('claude-code', [{ model: A }, { model: B }, { model: C }]);
  await w.core.syncProviders();
  upsertPolicy(w.db, { id: 'claude-code', min_launch_interval_ms: 0, max_concurrent: 8 }, w.clock.t);
  upsertPreset(w.db, { id: 'lightweight', name: 'Lightweight', lanes: `claude-code:${C}`, mode: 'auto' }, w.clock.t);
  w.core.setThreadPreset('wi', 'lightweight');
  return w;
}
/** Two different unstarted messages, each held, with distinct queued-message ids as Cloudroom gives them. */
async function queueTwo(w: Awaited<ReturnType<typeof fleet>>, order: [string, string]) {
  for (const model of order) {
    w.clock.advance(6_000);
    await w.core.decide(asks('wi', model, { queuedMessageId: `qm-${model}` }));
    w.clock.advance(6_000);
    expect((await w.core.decide(asks('wi', model, { queuedMessageId: `qm-${model}` }))).action).toBe('wait'); // stuck on its model
  }
}
const pickC = async (w: Awaited<ReturnType<typeof fleet>>, how: 'hand' | 'composer') => {
  if (how === 'hand') await w.core.moveThread('wi', { provider: 'claude-code', model: C }, 'you');
  else {
    w.clock.advance(6_000);
    expect((await w.core.decide({ ...asks('wi', C, { queuedMessageId: 'qm-pick' }), pinned: true, fromComposer: true, initiator: 'user' })).action).toBe('proceed');
    w.db.prepare(`DELETE FROM leases WHERE thread_id = 'wi'`).run();
  }
};
const heldByPick = async (w: Awaited<ReturnType<typeof fleet>>, model: string) => {
  w.clock.advance(6_000);
  const d = await w.core.decide(asks('wi', model, { queuedMessageId: `qm-${model}` }));
  expect(d.action, `${model} must stay held`).toBe('wait');
  expect(reasonOf(d)).toMatch(/by a pick/);
};

describe.each([
  ['A then B', [A, B]],
  ['B then A', [B, A]],
] as const)('two unstarted messages, %s, then an explicit pick of C', (_n, order) => {
  describe.each(['hand', 'composer'] as const)('pick by %s', (how) => {
    it('neither stale ask ever gets a lease, replayed in both orders and after intervening traffic', async () => {
      const w = await fleet();
      await queueTwo(w, [...order] as [string, string]);
      await pickC(w, how);
      for (const replay of [[A, B], [B, A]]) {
        for (const model of replay) await heldByPick(w, model);
        // Intervening traffic: a fresh message on the picked model starts and ends; a fresh one on another model is its own request.
        w.clock.advance(6_000);
        expect((await w.core.decide(asks('wi', C, { queuedMessageId: `fresh-${replay[0]}` }))).action).toBe('proceed');
        w.db.prepare(`DELETE FROM leases WHERE thread_id = 'wi'`).run();
      }
      expect(w.db.prepare(`SELECT COUNT(*) AS n FROM governor_events WHERE kind = 'admitted' AND detail LIKE '%opus%'`).get()).toMatchObject({ n: 0 });
      expect(leased(w)).toEqual([]);
    });
    it('cancelling just one leaves the other held; a new message for the cancelled one is a new request that starts once', async () => {
      const w = await fleet();
      await queueTwo(w, [...order] as [string, string]);
      await pickC(w, how);
      w.core.messageCancelled('wi', { id: `qm-${A}`, model: A });
      await heldByPick(w, B); // B is still queued and still overtaken
      // A fresh message for A (a new queued message id) is a new request: it proceeds, exactly once.
      w.clock.advance(6_000);
      const fresh = await w.core.decide(asks('wi', A, { queuedMessageId: 'qm-fresh-A' }));
      expect(reasonOf(fresh)).not.toMatch(/by a pick/);
      expect(fresh.action).toBe('proceed');
      expect(leased(w)).toEqual(['wi']);
      w.clock.advance(6_000);
      expect(reasonOf(await w.core.decide(asks('wi', A, { queuedMessageId: 'qm-fresh-A' })))).toBe(''); // the same running message rides its own slot, no second lease
      expect(leased(w)).toEqual(['wi']);
      // Cancelling the second one releases the thread entirely.
      w.db.prepare(`DELETE FROM leases WHERE thread_id = 'wi'`).run();
      w.core.messageCancelled('wi', { id: `qm-${B}`, model: B });
      w.clock.advance(6_000);
      expect(reasonOf(await w.core.decide(asks('wi', B, { queuedMessageId: 'qm-fresh-B' })))).not.toMatch(/by a pick/);
    });
  });
});

describe('the identity the host gives', () => {
  it('when a message arrives with no queued id, asks identify it; a cancel with only a model removes only that model\'s id-less ask', async () => {
    const w = await fleet();
    for (const model of [A, B]) {
      w.clock.advance(6_000);
      await w.core.decide(asks('wi', model));
      w.clock.advance(6_000);
      await w.core.decide(asks('wi', model));
    }
    await w.core.moveThread('wi', { provider: 'claude-code', model: C }, 'you');
    w.core.messageCancelled('wi', { id: 'unknown-id', model: A });
    w.clock.advance(6_000);
    expect(reasonOf(await w.core.decide(asks('wi', B)))).toMatch(/by a pick/);
    w.clock.advance(6_000);
    expect(reasonOf(await w.core.decide(asks('wi', A)))).not.toMatch(/by a pick/);
  });
});
