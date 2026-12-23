// An unpinned message for a lane its preset does not list is never started because model data is missing: a failed, empty or
// partial catalog leaves no verified eligible preset destination, so it is held (outside the queue), asked again, and nobody waits
// behind it. Allowed lanes and explicit picks keep their normal checks. Sanitized: generic ids, no thread content.
import { describe, expect, it } from 'vitest';
import { explain } from '../../src/core/insight.js';
import { upsertPolicy } from '../../src/core/policies.js';
import { upsertPreset } from '../../src/core/presets.js';
import { waitInfo } from '../../src/core/waitkind.js';
import { heldLine } from '../../src/ui/Threads.js';
import { input, setup } from '../helpers.js';

async function fleet() {
  const w = setup();
  w.cloud.ready = ['claude-code'];
  w.cloud.catalog.set('claude-code', [{ model: 'claude-opus-5-6' }, { model: 'claude-haiku-5-5' }]);
  await w.core.syncProviders();
  upsertPolicy(w.db, { id: 'claude-code', min_launch_interval_ms: 0, max_concurrent: 6 }, w.clock.t);
  upsertPreset(w.db, { id: 'lightweight', name: 'Lightweight', lanes: 'claude-code:claude-haiku-5-5', mode: 'auto' }, w.clock.t);
  return w;
}
const asks = (id: string, model: string, over: Record<string, unknown> = {}) => ({ ...input(id, { providerId: 'claude-code', model, initiator: 'agent', parentThreadId: 'lead' }), ...over });
const leased = (w: Awaited<ReturnType<typeof fleet>>) => (w.db.prepare('SELECT thread_id FROM leases').all() as { thread_id: string }[]).map((r) => r.thread_id).sort();
const guardOf = (w: Awaited<ReturnType<typeof fleet>>, id: string) => w.db.prepare('SELECT reason, count, next_at FROM reroute_guard WHERE thread_id = ?').get(id) as { reason: string; count: number; next_at: number } | undefined;
const outage = {
  failed: () => { throw new Error('model list unavailable'); },
  empty: async () => new Map([['claude-code', []]]),
  partial: async () => new Map([['claude-code', [{ model: 'claude-opus-5-6' }]]]), // the preset's own model is missing from the list
};

describe('no verified preset destination: hold, never fall back to the requested lane', () => {
  for (const kind of ['failed', 'empty', 'partial'] as const) {
    it(`${kind} model list: an unpinned off-preset message is held with why and when, retried with a growing delay, and never started`, async () => {
      const w = await fleet();
      w.core.setThreadPreset('wi', 'lightweight');
      Object.assign(w.cloud, { threadCatalog: kind === 'failed' ? async () => outage.failed() : outage[kind] });
      const first = await w.core.decide(asks('wi', 'claude-opus-5-6'));
      expect(first).toMatchObject({ action: 'wait', reason: expect.stringMatching(/not started: no Lightweight model can be verified.*claude-code \(claude-opus-5-6\) is not on it\. Asking again in 15 s/) });
      expect(leased(w)).toEqual([]);
      expect(guardOf(w, 'wi')).toMatchObject({ reason: 'unverified', count: 1 });
      const delays: number[] = [];
      for (let i = 0; i < 3; i++) {
        w.clock.advance(61_000);
        const d = await w.core.decide(asks('wi', 'claude-opus-5-6'));
        expect(d.action).toBe('wait');
        delays.push(guardOf(w, 'wi')!.next_at - w.clock.now());
      }
      expect(delays).toEqual([30_000, 60_000, 60_000]);
      expect(leased(w)).toEqual([]);
      expect(w.db.prepare(`SELECT COUNT(*) AS n FROM governor_events WHERE kind = 'reroute_failed' AND thread_id = 'wi'`).get()).toMatchObject({ n: 1 }); // logged once, not every pass
      // The page and Explain say what it is and when it asks again.
      const info = waitInfo(w.db, 600_000, w.clock.now()).get('wi')!;
      expect(info).toMatchObject({ kind: 'unverified' });
      expect(heldLine({ governed: 'waiting', since: w.clock.now() - 300_000, provider: 'claude-code', model: 'claude-opus-5-6', unverified: true, retryAt: info.nextAt }, w.clock.now())).toMatch(/^Held 5 min: its preset's models can't be verified, so it does not start on the model it asked for; asking again at \d\d:\d\d UTC$/);
      expect(explain(w.core, 'wi').summary).toMatch(/can't be verified right now, so it does not start on the model it asked for \(a missing model list is never permission\)\. It is asked again at \d\d:\d\d UTC and holds nobody else up/);
      expect(explain(w.core, 'wi').waiting).toMatchObject({ stuck: false });
    });
  }

  it('allowed lanes and explicit picks keep their normal checks during the outage; the held message holds nobody up', async () => {
    const w = await fleet();
    w.core.setThreadPreset('held', 'lightweight');
    w.core.setThreadPreset('ok', 'lightweight');
    Object.assign(w.cloud, { threadCatalog: async () => outage.failed() });
    expect((await w.core.decide(asks('held', 'claude-opus-5-6'))).action).toBe('wait'); // earliest
    w.clock.advance(1_000);
    expect((await w.core.decide(asks('ok', 'claude-haiku-5-5'))).action).toBe('proceed'); // on the preset: starts, not queued behind it
    w.core.setThreadPreset('picked', 'lightweight');
    w.clock.advance(1_000);
    expect((await w.core.decide(asks('picked', 'claude-opus-5-6', { pinned: true }))).action).toBe('proceed'); // an explicit pick
    expect(leased(w)).toEqual(['ok', 'picked']);
    expect(w.db.prepare(`SELECT stuck FROM waiters WHERE thread_id = 'held'`).get()).toMatchObject({ stuck: 1 }); // set aside: never earlier work for anyone
  });

  it('recovery: the lists come back, the thread is moved to the preset, and the resent message starts exactly once', async () => {
    const w = await fleet();
    w.core.setThreadPreset('wi', 'lightweight');
    Object.assign(w.cloud, { threadCatalog: async () => outage.failed() });
    expect((await w.core.decide(asks('wi', 'claude-opus-5-6'))).action).toBe('wait');
    delete (w.cloud as { threadCatalog?: unknown }).threadCatalog; // readable again
    w.clock.advance(61_000);
    expect(await w.core.decide(asks('wi', 'claude-opus-5-6'))).toMatchObject({ action: 'wait', reason: expect.stringMatching(/moved to claude-code \(claude-haiku-5-5\)/) });
    expect(guardOf(w, 'wi')).toMatchObject({ reason: 'moved' }); // the unverified hold is gone
    expect(leased(w)).toEqual([]);
    for (let i = 0; i < 3; i++) {
      w.clock.advance(20_000);
      expect((await w.core.decide(asks('wi', 'claude-haiku-5-5'))).action).toBe(i === 0 ? 'proceed' : 'proceed');
    }
    expect(leased(w)).toEqual(['wi']);
    expect(w.db.prepare(`SELECT COUNT(*) AS n FROM governor_events WHERE kind = 'admitted' AND thread_id = 'wi'`).get()).toMatchObject({ n: 1 }); // a repeated check of a running thread never starts it twice
  });
});
