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

describe('cancellation never clears a hold it cannot identify', () => {
  /** Two unstarted messages that ask the SAME model on two providers, each noted without a queued id, then a pick of C. */
  async function sameModelTwoProviders(model: string) {
    const w = await fleet();
    for (const providerId of ['claude-code', 'codex']) {
      w.clock.advance(6_000);
      await w.core.decide(asks('wi', model, { providerId }));
      w.clock.advance(6_000);
      await w.core.decide(asks('wi', model, { providerId }));
    }
    await pickC(w, 'hand');
    return w;
  }
  const heldBoth = async (w: Awaited<ReturnType<typeof fleet>>, model: string) => {
    for (const providerId of ['claude-code', 'codex']) {
      w.clock.advance(6_000);
      const d = await w.core.decide(asks('wi', model, { providerId }));
      expect(d.action, `${providerId} ${model}`).toBe('wait');
      expect(reasonOf(d), `${providerId} ${model}`).toMatch(/by a pick/);
    }
    expect(leased(w)).toEqual([]);
  };

  it('the same model on two providers and no queued id: a cancel that carries only a model (or an id this thread has no row for, or nothing) clears neither', async () => {
    const w = await sameModelTwoProviders('shared-model');
    await heldBoth(w, 'shared-model');
    w.core.messageCancelled('wi', { model: 'shared-model' }); // the model alone: which provider? ambiguous
    await heldBoth(w, 'shared-model');
    w.core.messageCancelled('wi', { id: 'never-seen', model: 'shared-model' }); // an id we hold no row for
    await heldBoth(w, 'shared-model');
    w.core.messageCancelled('wi', {}); // nothing identifies it
    w.core.messageCancelled('wi');
    await heldBoth(w, 'shared-model');
  });
  it.each([
    ['an underscore', 'qwen_a', 'qwenXa'],
    ['a percent sign', 'qwen%a', 'qwenZZa'],
  ])('model ids with %s are never read as patterns: cancelling one does not clear another', async (_n, literal, lookalike) => {
    const w = await fleet();
    for (const model of [literal, lookalike]) {
      w.clock.advance(6_000);
      await w.core.decide(asks('wi', model));
      w.clock.advance(6_000);
      await w.core.decide(asks('wi', model));
    }
    await pickC(w, 'hand');
    w.core.messageCancelled('wi', { model: literal });
    w.core.messageCancelled('wi', { id: 'no-row', model: literal });
    for (const model of [literal, lookalike]) {
      w.clock.advance(6_000);
      const d = await w.core.decide(asks('wi', model)); // noted without a queued id, so replayed without one
      expect(d.action, model).toBe('wait');
      expect(reasonOf(d), model).toMatch(/by a pick/);
    }
    expect(leased(w)).toEqual([]);
  });
  it('an exact queued id clears only that message, even when two queued messages ask the same model', async () => {
    const w = await fleet();
    for (const id of ['qm-1', 'qm-2']) {
      w.clock.advance(6_000);
      await w.core.decide(asks('wi', A, { queuedMessageId: id }));
      w.clock.advance(6_000);
      await w.core.decide(asks('wi', A, { queuedMessageId: id }));
    }
    await pickC(w, 'hand');
    w.core.messageCancelled('wi', { id: 'qm-1', model: A });
    w.clock.advance(6_000);
    expect(reasonOf(await w.core.decide(asks('wi', A, { queuedMessageId: 'qm-2' })))).toMatch(/by a pick/); // the other message is still overtaken
    w.clock.advance(6_000);
    const fresh = await w.core.decide(asks('wi', A, { queuedMessageId: 'qm-3' })); // a new message for the same model
    expect(fresh.action).toBe('proceed');
    expect(leased(w)).toEqual(['wi']);
    // The cancelled one, replayed under its old id (a host replay after its own cancel), is a new row and proceeds as a request of its own.
    w.db.prepare(`DELETE FROM leases WHERE thread_id = 'wi'`).run();
    w.core.messageCancelled('wi', { id: 'qm-2', model: A });
    w.clock.advance(6_000);
    expect(reasonOf(await w.core.decide(asks('wi', A, { queuedMessageId: 'qm-4' })))).not.toMatch(/by a pick/);
  });
});
