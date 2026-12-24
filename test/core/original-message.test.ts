// The ORIGINAL queued request, unchanged, after the model lists recover (the earlier recovery test used a resend). A queued message keeps
// the model it was queued with and Cloudroom cannot change it, so it cannot follow the move: it must show the real blocker and the supported
// next action, never start off the preset, never start twice and never hold a bystander up. Explicit picks stay under the normal gates.
// Sanitized: generic ids, no thread content.
import { describe, expect, it } from 'vitest';
import { explain } from '../../src/core/insight.js';
import { saveReading, setKey } from '../../src/core/keys.js';
import { upsertPolicy } from '../../src/core/policies.js';
import { upsertPreset } from '../../src/core/presets.js';
import { setRoute } from '../../src/core/routes.js';
import { waitInfo } from '../../src/core/waitkind.js';
import { heldLine } from '../../src/ui/Threads.js';
import { input, setup } from '../helpers.js';

async function fleet() {
  const w = setup();
  w.cloud.ready = ['claude-code'];
  w.cloud.catalog.set('claude-code', [{ model: 'claude-opus-5-6' }, { model: 'claude-haiku-5-5' }]);
  await w.core.syncProviders();
  upsertPolicy(w.db, { id: 'claude-code', min_launch_interval_ms: 0, max_concurrent: 8 }, w.clock.t);
  upsertPreset(w.db, { id: 'lightweight', name: 'Lightweight', lanes: 'claude-code:claude-haiku-5-5', mode: 'auto' }, w.clock.t);
  return w;
}
const asks = (id: string, model: string, over: Record<string, unknown> = {}) => ({ ...input(id, { providerId: 'claude-code', model, initiator: 'agent', parentThreadId: 'lead' }), ...over });
const leased = (w: Awaited<ReturnType<typeof fleet>>) => (w.db.prepare('SELECT thread_id FROM leases').all() as { thread_id: string }[]).map((r) => r.thread_id).sort();
const reasonOf = (d: unknown) => String((d as { reason?: string }).reason ?? '');
const outage = (w: Awaited<ReturnType<typeof fleet>>) => Object.assign(w.cloud, { threadCatalog: async () => { throw new Error('model list unavailable'); } });
const recover = (w: Awaited<ReturnType<typeof fleet>>) => void delete (w.cloud as { threadCatalog?: unknown }).threadCatalog;

describe('the original queued request after the model lists recover', () => {
  it('cannot follow the move: it is marked stuck with the real blocker and the supported next action, and nothing is promised', async () => {
    const w = await fleet();
    w.core.setThreadPreset('wi', 'lightweight');
    w.core.setThreadPreset('bystander', 'lightweight');
    outage(w);
    expect(reasonOf(await w.core.decide(asks('wi', 'claude-opus-5-6')))).toMatch(/not started: no Lightweight model can be verified/);
    recover(w);
    w.clock.advance(61_000);
    // The lists are back: the thread is moved to the preset's model; the ORIGINAL message (still asking for Opus) cannot follow.
    const moved = await w.core.decide(asks('wi', 'claude-opus-5-6'));
    expect(reasonOf(moved)).toMatch(/moved to claude-code \(claude-haiku-5-5\)/);
    const copy = explain(w.core, 'wi').summary;
    expect(copy).toMatch(/cannot follow a switch/);
    expect(copy).toMatch(/marked stuck and needs a resend/);
    expect(copy).not.toMatch(/starts when|will start|recover/i);
    expect(heldLine({ governed: 'waiting', since: w.clock.now() - 4_000, provider: 'claude-code', model: 'claude-haiku-5-5', moving: true }, w.clock.now())).toMatch(/cannot follow a model change.*marked stuck if it still asks for another model/);
    // Asked again, unchanged, over minutes (and after a long gap): stuck, with the blocker and the supported action.
    for (const gap of [6_000, 6_000, 6_000, 15 * 60_000, 6_000]) {
      w.clock.advance(gap);
      let d = await w.core.decide(asks('wi', 'claude-opus-5-6'));
      if (gap > 600_000) {
        // After a long gap the guard has expired: Optimus checks the move again (the thread is already there), then the same message is stuck again.
        expect(reasonOf(d)).toMatch(/moved to claude-code/);
        w.clock.advance(6_000);
        d = await w.core.decide(asks('wi', 'claude-opus-5-6'));
      }
      expect(d.action).toBe('wait');
      expect(reasonOf(d)).toMatch(/remove it and send it again: the thread is set to claude-code \(claude-haiku-5-5\), this queued message asks for claude-code \(claude-opus-5-6\) and Cloudroom cannot change it/);
      // A bystander on the preset starts at once, exactly once, and is never held up behind it.
      w.clock.advance(1_000);
      const by = await w.core.decide(asks('bystander', 'claude-haiku-5-5'));
      expect(by.action).toBe('proceed');
    }
    expect(waitInfo(w.db, 600_000, w.clock.now()).get('wi')).toMatchObject({ kind: 'stuck' });
    expect(explain(w.core, 'wi').summary).toMatch(/will not start by itself: remove the message and send it again/);
    expect(explain(w.core, 'wi').waiting).toMatchObject({ stuck: true });
    // Never started off the preset, never pinned, never twice.
    expect(leased(w)).toEqual(['bystander']);
    expect(w.db.prepare(`SELECT COUNT(*) AS n FROM governor_events WHERE kind = 'admitted' AND detail LIKE '%opus%'`).get()).toMatchObject({ n: 0 });
    expect(w.db.prepare(`SELECT COUNT(*) AS n FROM governor_events WHERE kind = 'admitted' AND thread_id = 'bystander'`).get()).toMatchObject({ n: 1 });
    expect(w.db.prepare(`SELECT pinned FROM thread_class WHERE thread_id = 'wi'`).get()).toMatchObject({ pinned: 0 });
    // The supported next actions work: a resend that carries the preset's model starts once; a pick pins and goes through its own gates.
    w.clock.advance(6_000);
    expect((await w.core.decide(asks('wi', 'claude-haiku-5-5'))).action).toBe('proceed');
    expect(leased(w)).toEqual(['bystander', 'wi']);
    expect(w.db.prepare(`SELECT COUNT(*) AS n FROM governor_events WHERE kind = 'admitted' AND thread_id = 'wi'`).get()).toMatchObject({ n: 1 });
  });
});

describe('explicit model choices keep the normal gates, outage or not', () => {
  it('a spent key holds an explicit pick on a paid source, and a route that does not list its lane holds it with the route reason', async () => {
    const w = await fleet();
    w.core.setThreadPreset('pick1', 'lightweight');
    w.core.setThreadPreset('pick2', 'lightweight');
    w.core.setThreadPreset('bystander', 'lightweight');
    outage(w);
    setKey(w.db, { id: 'k', label: 'Key', source: 'claude-code', daily_usd: 1, turn_reserve_usd: 0.1, reader: 'none' }, w.clock.t);
    saveReading(w.db, { key_id: 'k', at: w.clock.t, origin: 'provider', usage_daily: 1, usage_weekly: null, usage_monthly: null, limit: null, limit_remaining: null, limit_reset: null, effective_remaining: null, effective_scope: null, effective_resets_at: null, is_free_tier: null, free_requests_used: null, free_requests_limit: null, error: null } as never);
    const spent = await w.core.decide(asks('pick1', 'claude-opus-5-6', { pinned: true }));
    expect(spent.action).toBe('wait'); // spend gate: the explicit pick is not exempt
    expect(w.db.prepare(`SELECT COUNT(*) AS n FROM leases WHERE thread_id = 'pick1'`).get()).toMatchObject({ n: 0 });
    // A route that lists only another lane: an explicit pick off it is held with the route's reason.
    setRoute(w.db, { id: 'r', label: 'Local only', project: 'proj-x', exclusive: true, steps: [{ label: 'local', kind: 'normal', provider: 'codex' }] }, w.clock.t);
    const off = await w.core.decide(asks('pick2', 'claude-opus-5-6', { pinned: true, projectId: 'proj-x' }));
    expect(off).toMatchObject({ action: 'wait', reason: expect.stringMatching(/not on this route/) });
    w.clock.advance(1_000);
    expect((await w.core.decide(asks('bystander', 'claude-haiku-5-5'))).action).toBe('wait'); // the key is spent for every claude lane here
    expect(leased(w)).toEqual([]);
  });
});

describe('a hand pick after the original message is stuck', () => {
  it('pinning the thread to the pick never lets the old message start on a third model: it waits to be removed, and the pick is honoured', async () => {
    const w = await fleet();
    w.core.setThreadPreset('wi', 'lightweight');
    w.clock.advance(6_000);
    expect(reasonOf(await w.core.decide(asks('wi', 'claude-opus-5-6')))).toMatch(/moved to claude-code \(claude-haiku-5-5\)/);
    w.clock.advance(6_000);
    expect(reasonOf(await w.core.decide(asks('wi', 'claude-opus-5-6')))).toMatch(/remove it and send it again/); // stuck
    // A person picks a model by hand (the path Choose model and a thread move use): it pins the thread to the pick.
    await w.core.moveThread('wi', { provider: 'claude-code', model: 'claude-haiku-5-5' }, 'you');
    expect(w.db.prepare('SELECT pinned FROM thread_class WHERE thread_id = ?').get('wi')).toMatchObject({ pinned: 1 });
    for (const gap of [6_000, 60_000, 20 * 60_000]) {
      w.clock.advance(gap);
      const d = await w.core.decide(asks('wi', 'claude-opus-5-6')); // the ORIGINAL message, unchanged, asked again
      expect(d.action).toBe('wait');
      expect(reasonOf(d)).toMatch(/remove it and send it again: the thread was set to claude-code \(claude-haiku-5-5\) by a pick, and this queued message asks for claude-code \(claude-opus-5-6\), which Cloudroom cannot change/);
    }
    expect(leased(w)).toEqual([]);
    expect(w.db.prepare(`SELECT COUNT(*) AS n FROM governor_events WHERE kind = 'admitted'`).get()).toMatchObject({ n: 0 });
    // After removing it, a message that follows the pick starts once; a message that is itself an explicit pick keeps its own gates.
    w.clock.advance(6_000);
    expect((await w.core.decide(asks('wi', 'claude-haiku-5-5'))).action).toBe('proceed');
    expect(leased(w)).toEqual(['wi']);
  });
  it('only the message already waiting when the pick was made is held: a newer message on another model, or on no model, is not blocked by the pick', async () => {
    for (const how of ['hand', 'explicit'] as const) {
      const w = await fleet();
      w.cloud.catalog.set('claude-code', [{ model: 'claude-opus-5-6' }, { model: 'claude-haiku-5-5' }, { model: 'claude-sonnet-5-6' }]);
      await w.core.syncProviders();
      w.core.setThreadPreset('wi', 'lightweight');
      w.clock.advance(6_000);
      if (how === 'hand') {
        await w.core.decide(asks('wi', 'claude-haiku-5-5')); // the thread is seen
        await w.core.moveThread('wi', { provider: 'claude-code', model: 'claude-haiku-5-5' }, 'you');
      } else {
        expect((await w.core.decide({ ...asks('wi', 'claude-haiku-5-5'), pinned: true })).action).toBe('proceed');
        w.db.prepare('DELETE FROM leases WHERE thread_id = ?').run('wi'); // that turn ended
        w.db.prepare('DELETE FROM waiters WHERE thread_id = ?').run('wi');
      }
      w.db.prepare('DELETE FROM waiters WHERE thread_id = ?').run('wi'); // the pick was made with nothing queued
      w.clock.advance(6_000);
      for (const model of ['claude-sonnet-5-6', null]) {
        w.db.prepare('DELETE FROM leases WHERE thread_id = ?').run('wi');
        w.db.prepare('DELETE FROM waiters WHERE thread_id = ?').run('wi');
        w.clock.advance(6_000);
        const d = await w.core.decide(asks('wi', model as string));
        expect(reasonOf(d), `${how} ${model}`).not.toMatch(/by a pick/);
      }
    }
  });
  it('a pick ends the move or outage record: the held message is not labelled switching or unverified afterwards', async () => {
    const w = await fleet();
    w.core.setThreadPreset('wi', 'lightweight');
    w.clock.advance(6_000);
    expect(reasonOf(await w.core.decide(asks('wi', 'claude-opus-5-6')))).toMatch(/moved to claude-code \(claude-haiku-5-5\)/);
    expect(w.db.prepare('SELECT reason FROM reroute_guard WHERE thread_id = ?').get('wi')).toMatchObject({ reason: 'moved' });
    await w.core.moveThread('wi', { provider: 'claude-code', model: 'claude-haiku-5-5' }, 'you');
    expect(w.db.prepare('SELECT COUNT(*) AS n FROM reroute_guard WHERE thread_id = ?').get('wi')).toMatchObject({ n: 0 });
    w.clock.advance(25 * 3_600_000);
    const d = await w.core.decide(asks('wi', 'claude-opus-5-6'));
    expect(reasonOf(d)).toMatch(/remove it and send it again: the thread was set to/);
    const info = waitInfo(w.db, 60_000, w.clock.now()).get('wi');
    expect(info?.kind).not.toBe('moving');
    expect(explain(w.core, 'wi').summary).not.toMatch(/has just switched/);
    expect(leased(w)).toEqual([]);
  });
  it('a person who picked in Cloudroom (an explicit pick on a message) is not blocked by their own earlier choice', async () => {
    const w = await fleet();
    w.core.setThreadPreset('wi', 'lightweight');
    w.clock.advance(6_000);
    expect((await w.core.decide({ ...asks('wi', 'claude-opus-5-6'), pinned: true })).action).toBe('proceed'); // an explicit pick sets the thread
    w.db.prepare(`DELETE FROM leases WHERE thread_id = 'wi'`).run();
    w.clock.advance(6_000);
    expect((await w.core.decide(asks('wi', 'claude-opus-5-6'))).action).toBe('proceed'); // the thread's default now is the pick, so a follow-up carries it
  });
});

describe('the message a pick overtook stays held, whatever else happens on the thread (round 3 repros)', () => {
  /** A Lightweight thread whose Opus message was moved off and is now stuck, still queued. */
  async function stuck() {
    const w = await fleet();
    w.cloud.catalog.set('claude-code', [{ model: 'claude-opus-5-6' }, { model: 'claude-haiku-5-5' }, { model: 'claude-sonnet-5-6' }]);
    await w.core.syncProviders();
    w.core.setThreadPreset('wi', 'lightweight');
    w.clock.advance(6_000);
    expect(reasonOf(await w.core.decide(asks('wi', 'claude-opus-5-6')))).toMatch(/moved to claude-code \(claude-haiku-5-5\)/);
    w.clock.advance(6_000);
    expect(reasonOf(await w.core.decide(asks('wi', 'claude-opus-5-6')))).toMatch(/remove it and send it again/);
    return w;
  }
  const endTurn = (w: Awaited<ReturnType<typeof fleet>>) => void w.db.prepare(`DELETE FROM leases WHERE thread_id = 'wi'`).run();
  const opusStillHeld = async (w: Awaited<ReturnType<typeof fleet>>, gap = 6_000, idle = true) => {
    w.clock.advance(gap);
    const d = await w.core.decide(asks('wi', 'claude-opus-5-6'));
    expect(d.action).toBe('wait');
    expect(reasonOf(d)).toMatch(/by a pick/);
    if (idle) expect(leased(w)).toEqual([]);
    expect(w.db.prepare(`SELECT turn_model FROM leases WHERE thread_id = 'wi'`).get()).not.toMatchObject({ turn_model: 'claude-opus-5-6' }); // it never started on Opus
  };

  it('a) a newer message on the picked model starts; the Opus message is still held', async () => {
    const w = await stuck();
    await w.core.moveThread('wi', { provider: 'claude-code', model: 'claude-haiku-5-5' }, 'you');
    w.clock.advance(6_000);
    expect((await w.core.decide(asks('wi', 'claude-haiku-5-5'))).action).toBe('proceed');
    endTurn(w);
    await opusStillHeld(w);
  });
  it('b) the same with an explicit pick sent from the composer', async () => {
    const w = await stuck();
    w.clock.advance(6_000);
    expect((await w.core.decide({ ...asks('wi', 'claude-haiku-5-5'), pinned: true, fromComposer: true, initiator: 'user' })).action).toBe('proceed');
    endTurn(w);
    await opusStillHeld(w);
  });
  it('c) a newer message on another model, held or not, does not release it', async () => {
    const w = await stuck();
    await w.core.moveThread('wi', { provider: 'claude-code', model: 'claude-haiku-5-5' }, 'you');
    w.clock.advance(6_000);
    await w.core.decide(asks('wi', 'claude-sonnet-5-6')); // a Sonnet turn runs, or waits: either way the Opus message is not released
    await opusStillHeld(w, 6_000, false);
    w.clock.advance(6_000);
    await w.core.decide({ ...asks('wi', 'claude-haiku-5-5'), pinned: true });
    endTurn(w);
    await opusStillHeld(w);
  });
  it('d) an Opus message waiting behind a running turn is held after a pick too', async () => {
    const w = await fleet();
    w.cloud.catalog.set('claude-code', [{ model: 'claude-opus-5-6' }, { model: 'claude-haiku-5-5' }, { model: 'claude-sonnet-5-6' }]);
    await w.core.syncProviders();
    w.core.setThreadPreset('wi', 'lightweight');
    w.clock.advance(6_000);
    expect((await w.core.decide(asks('wi', 'claude-haiku-5-5'))).action).toBe('proceed'); // a turn is running on Haiku
    w.clock.advance(6_000);
    expect(reasonOf(await w.core.decide(asks('wi', 'claude-opus-5-6')))).toMatch(/a turn is running/);
    await w.core.moveThread('wi', { provider: 'claude-code', model: 'claude-sonnet-5-6' }, 'you');
    endTurn(w);
    await opusStillHeld(w);
  });
  it('e) a pick made while the Opus message was held for the route, an outage or a day cap does not lose it either', async () => {
    const w = await stuck();
    w.db.prepare(`DELETE FROM waiters WHERE thread_id = 'wi'`).run(); // the waiter row is gone, as those holds leave it
    await w.core.moveThread('wi', { provider: 'claude-code', model: 'claude-haiku-5-5' }, 'you');
    await opusStillHeld(w, 3 * 3_600_000);
  });
  it('f) an explicit pick of the model Optimus already set still overtakes the Opus message', async () => {
    const w = await stuck();
    w.clock.advance(6_000);
    expect((await w.core.decide({ ...asks('wi', 'claude-haiku-5-5'), pinned: true })).action).toBe('proceed'); // Optimus had set Haiku already
    endTurn(w);
    await opusStillHeld(w);
  });
  it('removing the message ends the hold: a new Opus message later is a new request (the host identifies the message it cancels by its queued id)', async () => {
    const w = await fleet();
    w.cloud.catalog.set('claude-code', [{ model: 'claude-opus-5-6' }, { model: 'claude-haiku-5-5' }]);
    await w.core.syncProviders();
    w.core.setThreadPreset('wi', 'lightweight');
    const opus = asks('wi', 'claude-opus-5-6', { queuedMessageId: 'qm-opus' });
    w.clock.advance(6_000);
    await w.core.decide(opus);
    w.clock.advance(6_000);
    await w.core.decide(opus);
    await w.core.moveThread('wi', { provider: 'claude-code', model: 'claude-haiku-5-5' }, 'you');
    w.clock.advance(6_000);
    expect(reasonOf(await w.core.decide(opus))).toMatch(/by a pick/);
    w.core.messageCancelled('wi', { id: 'qm-opus', model: 'claude-opus-5-6' });
    w.clock.advance(3_600_000);
    expect(reasonOf(await w.core.decide(asks('wi', 'claude-opus-5-6', { queuedMessageId: 'qm-opus-2' })))).not.toMatch(/by a pick/);
  });
});

