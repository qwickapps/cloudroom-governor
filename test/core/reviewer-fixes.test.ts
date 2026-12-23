// Findings of the independent review of #53, as tests. Sanitized: generic ids, no thread content.
import { describe, expect, it } from 'vitest';
import { explain } from '../../src/core/insight.js';
import { upsertPolicy } from '../../src/core/policies.js';
import { upsertPreset } from '../../src/core/presets.js';
import { waitInfo } from '../../src/core/waitkind.js';
import { input, setup } from '../helpers.js';

async function fleet(lanes = 'claude-code:claude-haiku-5-5, claude-code:claude-sonnet-5-5') {
  const w = setup();
  w.cloud.ready = ['claude-code'];
  w.cloud.catalog.set('claude-code', [{ model: 'claude-opus-5-6' }, { model: 'claude-haiku-5-5' }, { model: 'claude-sonnet-5-5' }]);
  await w.core.syncProviders();
  upsertPolicy(w.db, { id: 'claude-code', min_launch_interval_ms: 0, max_concurrent: 8 }, w.clock.t);
  // The preset's first model has one slot; a second model and an unlisted one have room.
  upsertPolicy(w.db, { id: 'haiku', display_name: 'haiku', provider: 'claude-code', model_pattern: 'claude-haiku-5-5', max_concurrent: 1, reserved_slots: 0, min_launch_interval_ms: 0 }, w.clock.t);
  upsertPreset(w.db, { id: 'two', name: 'Two', lanes, mode: 'auto' }, w.clock.t);
  return w;
}
const asks = (id: string, model: string, over: Record<string, unknown> = {}) => ({ ...input(id, { providerId: 'claude-code', model, initiator: 'agent', parentThreadId: 'lead' }), ...over });
const leased = (w: Awaited<ReturnType<typeof fleet>>) => (w.db.prepare('SELECT thread_id FROM leases').all() as { thread_id: string }[]).map((r) => r.thread_id).sort();

describe('a stale queued message never pins the thread or starts it off its preset', () => {
  it('thread moved to the preset\'s second model; the same message asks again (twice, over minutes): not pinned, preset kept, never started on the unlisted model, even after room returns', async () => {
    const w = await fleet();
    w.core.setThreadPreset('wi', 'two');
    w.clock.advance(6_000);
    expect(await w.core.decide(asks('wi', 'claude-opus-5-6'))).toMatchObject({ action: 'wait', reason: expect.stringMatching(/moved to claude-code \(claude-haiku-5-5\)/) });
    // The state Optimus leaves when the first model had no room and it moved the thread to the second one.
    w.db.prepare(`UPDATE reroute_guard SET target = 'claude-code:claude-sonnet-5-5', last_at = ? WHERE thread_id = 'wi'`).run(w.clock.now());
    w.db.prepare(`INSERT INTO thread_lanes (thread_id, home_provider, home_model, current_provider, current_model, since, return_ok_ticks, last_tick_at) VALUES ('wi', 'claude-code', 'claude-haiku-5-5', 'claude-code', 'claude-sonnet-5-5', ?, 0, 0)`).run(w.clock.now());
    w.db.prepare(`UPDATE thread_class SET set_provider = 'claude-code', set_model = 'claude-sonnet-5-5' WHERE thread_id = 'wi'`).run();
    for (let i = 0; i < 4; i++) {
      w.clock.advance(i === 3 ? 120_000 : 6_000);
      expect((await w.core.decide(asks('wi', 'claude-opus-5-6'))).action).toBe('wait'); // the same queued message, asked again
    }
    expect(w.db.prepare(`SELECT pinned FROM thread_class WHERE thread_id = 'wi'`).get()).toMatchObject({ pinned: 0 });
    expect(w.core.threadPreset('wi')).toBe('two');
    expect(w.db.prepare(`SELECT COUNT(*) AS n FROM governor_events WHERE kind = 'lane_manual' AND thread_id = 'wi'`).get()).toMatchObject({ n: 0 });
    expect(leased(w)).toEqual([]); // never started on the unlisted model
    // Without the fix this thread was pinned and then started on the unlisted model once room returned.
    w.clock.advance(60_000);
    expect((await w.core.decide(asks('wi', 'claude-opus-5-6'))).action).toBe('wait');
    expect(leased(w)).toEqual([]);
  });
});

describe('the other review findings', () => {
  it('a refused move on a message whose model the preset lists is not held, not marked stuck and not told "does not list"', async () => {
    const w = await fleet();
    w.cloud.failUpdate = true; // every switch is refused
    w.core.setThreadPreset('wi', 'two');
    w.clock.advance(6_000);
    // It asks the second preset model while the first has room: the move to the first is refused, so it runs where it is (allowed).
    const first = await w.core.decide(asks('wi', 'claude-sonnet-5-5'));
    expect(first.action).toBe('proceed');
    w.db.prepare(`DELETE FROM leases WHERE thread_id = 'wi'`).run();
    w.clock.advance(1_000); // inside the backoff
    const again = await w.core.decide(asks('wi', 'claude-sonnet-5-5'));
    expect(again.action).toBe('proceed');
    expect(w.db.prepare(`SELECT COUNT(*) AS n FROM waiters WHERE thread_id = 'wi' AND stuck = 1`).get()).toMatchObject({ n: 0 });
  });

  it('a normal switch is "moving", not stuck, in Explain; only a repeat of the stale message makes it stuck, and the advice survives the length limit', async () => {
    const w = await fleet();
    w.core.setThreadPreset('wi', 'two');
    w.clock.advance(6_000);
    await w.core.decide(asks('wi', 'claude-opus-5-6')); // moved
    expect(waitInfo(w.db, 600_000, w.clock.now()).get('wi')).toMatchObject({ kind: 'moving' });
    const ex = explain(w.core, 'wi');
    expect(ex.waiting).toMatchObject({ stuck: false });
    expect(ex.summary).not.toMatch(/will not start by itself/);
    expect(ex.summary).toMatch(/just switched its thread to its preset's model/);
    w.clock.advance(6_000);
    const stale = await w.core.decide(asks('wi', 'claude-opus-5-6'));
    expect(stale).toMatchObject({ action: 'wait', reason: expect.stringMatching(/remove it and send it again \(before picking a model, which pins the thread\)/) });
    expect(waitInfo(w.db, 600_000, w.clock.now()).get('wi')).toMatchObject({ kind: 'stuck' });
    expect(explain(w.core, 'wi').summary).toMatch(/will not start by itself: remove the message and send it again \(before picking a model, which pins the thread\)/);
  });

  it('stuck messages are not counted in a lane\'s waiting total', async () => {
    const w = await fleet();
    w.core.setThreadPreset('wi', 'two');
    w.clock.advance(6_000);
    await w.core.decide(asks('wi', 'claude-opus-5-6'));
    w.clock.advance(6_000);
    await w.core.decide(asks('wi', 'claude-opus-5-6'));
    const n = (w.db.prepare(`SELECT COUNT(*) AS n FROM waiters WHERE stuck = 0`).get() as { n: number }).n;
    expect(n).toBe(0);
  });
});
