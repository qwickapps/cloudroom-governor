import { describe, expect, it } from 'vitest';
import { upsertPolicy } from '../../src/core/policies.js';
import { upsertPreset } from '../../src/core/presets.js';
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
  const moves = () => w.cloud.moved.map(m => m.model);
  return { ...w, list, moves };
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
    expect(await w.core.decide(ask('a'))).toMatchObject({ action: 'wait', reason: expect.stringContaining('by a pick') });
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
});
