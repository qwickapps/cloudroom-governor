import { describe, expect, it } from 'vitest';
import { GovernorCore } from '../../src/core/governor.js';
import { explain } from '../../src/core/insight.js';
import { upsertPolicy } from '../../src/core/policies.js';
import { upsertPreset } from '../../src/core/presets.js';
import { waitInfo } from '../../src/core/waitkind.js';
import { heldLine } from '../../src/ui/Threads.js';
import { input, setup } from '../helpers.js';

const provider = 'claude-code';
const ask = (model = 'old') => input('t', { providerId: provider, model, initiator: 'agent', parentThreadId: 'lead' });

async function fleet() {
  const w = setup();
  w.cloud.ready = [provider];
  const models = ['old', 'a', 'b'].map(model => ({ model }));
  w.cloud.catalog.set(provider, models);
  await w.core.syncProviders();
  upsertPolicy(w.db, { id: provider, min_launch_interval_ms: 0, max_concurrent: 6 }, w.clock.t);
  upsertPreset(w.db, { id: 'both', lanes: 'claude-code:a, claude-code:b', mode: 'manual' }, w.clock.t);
  w.core.setThreadPreset('t', 'both');
  const list = (...names: string[]) => Object.assign(w.cloud, { threadCatalog: async () => new Map([[provider, models.filter(m => names.includes(m.model))]]) });
  list('a', 'b');
  const reload = () => new GovernorCore(w.db, w.cloud, w.clock, () => undefined, () => 0.5);
  const moves = () => w.cloud.moved.map(m => m.model);
  const failures = () => w.db.prepare("SELECT COUNT(*) AS n FROM governor_events WHERE kind = 'reroute_failed' AND thread_id = 't'").get();
  return { ...w, list, reload, moves, failures };
}

describe('queued work after routing changes', () => {
  it('never admits a listed but unavailable model after moving to the only machine model', async () => {
    const w = await fleet();
    w.list('b');
    expect(await w.core.decide(ask('a'))).toMatchObject({ action: 'wait' });
    expect(w.moves()).toEqual(['b']);
    w.clock.advance(6_000);
    expect(await w.core.decide(ask('a'))).toMatchObject({ action: 'wait', reason: expect.stringContaining('remove it and send it again') });
    expect(w.moves()).toEqual(['b']);
    expect(await w.core.decide(ask('b'))).toEqual({ action: 'proceed' });
  });

  it('remembers a request held by host pressure before a later hand pick', async () => {
    const w = await fleet();
    w.core.busyHosts.set('', { why: 'low memory', since: w.clock.t });
    expect(await w.core.decide(ask('a'))).toMatchObject({ action: 'wait', reason: expect.stringContaining('short of room') });
    w.clock.advance(1_000);
    await w.core.moveThread('t', { provider, model: 'b' }, 'you');
    w.core.busyHosts.clear();
    w.clock.advance(30_000);
    expect(await w.core.decide(ask('a'))).toMatchObject({ action: 'wait', reason: expect.stringContaining('the pick of') });
    expect(await w.core.decide(ask('b'))).toEqual({ action: 'proceed' });
  });

  it.each(['cancel', 'reassign'])('clears a successful move on %s so fresh work can move once', async how => {
    const w = await fleet();
    await w.core.decide(ask());
    expect(w.moves()).toEqual(['a']);
    if (how === 'cancel') w.core.messageCancelled('t');
    else {
      upsertPreset(w.db, { id: 'second', lanes: 'claude-code:b' }, w.clock.t);
      w.core.setThreadPreset('t', 'second');
    }
    w.clock.advance(1_000);
    const next = how === 'cancel' ? 'a' : 'b';
    expect(await w.core.decide(ask())).toMatchObject({ action: 'wait', reason: expect.stringContaining('moved to') });
    expect(w.moves()).toEqual(['a', next]);
    expect(await w.core.decide(ask())).toMatchObject({ action: 'wait', reason: expect.stringContaining('remove it and send it again') });
    expect(w.moves()).toEqual(['a', next]);
  });

  it('a failed destination does not block another healthy destination during its retry delay', async () => {
    const w = await fleet();
    w.cloud.failUpdate = true;
    w.cloud.failWith = 'model unavailable';
    expect(await w.core.decide(ask())).toMatchObject({ action: 'wait', sendAt: w.clock.t + 5_000 });
    w.cloud.failUpdate = false;
    w.list('b');
    w.clock.advance(1_000);
    await w.reload().decide(ask());
    expect(w.moves()).toEqual(['b']);
  });

  it('a failed destination stays a model failure on recheck, including in Explain', async () => {
    const w = await fleet();
    w.cloud.failUpdate = true;
    w.cloud.failWith = 'model unavailable';
    const retryAt = w.clock.t + 5_000;
    await w.core.decide(ask());
    w.clock.advance(1_000);
    const core = w.reload();
    const d = await core.decide(ask());
    expect(d).toMatchObject({ action: 'wait', sendAt: retryAt, reason: expect.stringContaining('failed') });
    expect(explain(core, 't').summary).not.toMatch(/pending|running/);
    expect(explain(core, 't').waiting).toMatchObject({ kind: 'retry', stuck: false });
    const info = waitInfo(w.db, 60_000, w.clock.t).get('t')!;
    expect(heldLine({ governed: 'waiting', since: w.clock.t, provider, model: 'old', retry: info.kind === 'retry', refusals: info.refusals, retryAt: info.nextAt }, w.clock.t)).toMatch(/Model switch failed/);
    expect(w.cloud.tried).toBe(1);
  });

  it('a capacity wait spanning a 409 deadline preserves the 1, 5, 15 minute retry sequence and one log', async () => {
    const w = await fleet();
    w.cloud.failUpdate = true;
    w.cloud.failWith = 'HTTP 409: Wait until the agent finishes, then switch.';
    const start = w.clock.t;
    expect(await w.core.decide(ask())).toMatchObject({ action: 'wait', sendAt: start + 60_000 });
    w.db.prepare("INSERT INTO model_state (policy_id, provider_hold_until, provider_hold_reason) VALUES (?, ?, 'rate limited') ON CONFLICT(policy_id) DO UPDATE SET provider_hold_until = excluded.provider_hold_until").run(provider, start + 80_000);
    w.clock.advance(61_000);
    expect(await w.core.decide(ask())).toMatchObject({ action: 'wait', reason: expect.stringContaining('has room now') });
    expect(explain(w.core, 't').waiting).toMatchObject({ kind: 'capacity', stuck: false });
    w.clock.advance(5_000);
    expect(await w.core.decide(ask())).toMatchObject({ action: 'wait', sendAt: start + 91_000 });
    w.clock.advance(25_000);
    const core = w.reload();
    expect(await core.decide(ask())).toMatchObject({ action: 'wait', sendAt: w.clock.t + 300_000 });
    w.clock.advance(300_000);
    expect(await core.decide(ask())).toMatchObject({ action: 'wait', sendAt: w.clock.t + 900_000 });
    expect(w.cloud.tried).toBe(3);
    expect(w.failures()).toEqual({ n: 1 });
  });
});
