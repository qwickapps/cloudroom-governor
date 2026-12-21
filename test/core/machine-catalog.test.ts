import { describe, expect, it } from 'vitest';
import { sdkPort } from '../../server.js';
import { upsertPolicy } from '../../src/core/policies.js';
import { upsertPreset } from '../../src/core/presets.js';
import { input, setup } from '../helpers.js';

async function fleet(ready = ['claude-code', 'codex']) {
  const ctx = setup();
  const { cloud, core, clock, db } = ctx;
  cloud.ready = ready;
  cloud.catalog.set('claude-code', [{ model: 'claude-sonnet-5-5' }]);
  cloud.catalog.set('codex', [{ model: 'gpt-6-astra', isDefault: true }, { model: 'codex-mini' }]);
  await core.syncProviders();
  for (const id of ['claude-code', 'codex']) upsertPolicy(db, { id, min_launch_interval_ms: 0 }, clock.t);
  return ctx;
}
const on = (p: string, m: string) => input('t', { providerId: p, model: m, initiator: 'agent', parentThreadId: 'lead', hostId: 'host-b' });
type Row = { model: string; isDefault?: boolean };
/** The real sdkPort.threadCatalog over a fake SDK. */
function real(env: string | null, per: (id: string) => { models?: Row[]; selected?: Row[]; error?: boolean }, seen: unknown[] = []) {
  return sdkPort({ sdk: {
    threads: { get: async () => ({ environmentId: env, projectId: 'p' }) },
    providers: { models: async (a: { providerId: string }) => { seen.push(a); const r = per(a.providerId); return {
      providers: [{ id: a.providerId, available: true }], models: r.models ?? [], selectedOnlyModels: r.selected ?? [],
      modelLoadError: r.error ? { providerId: a.providerId, code: 'timeout' } : null }; } },
  } } as never).threadCatalog!;
}
const all = (id: string) => ({ models: id === 'codex' ? [{ model: 'gpt-6-astra', isDefault: true }, { model: 'codex-mini' }] : [{ model: 'claude-sonnet-5-5', isDefault: true }] });

describe('thread-scoped preset routing', () => {
  it('no environment yet', async () => {
    const { core, cloud, db, clock } = await fleet();
    const seen: unknown[] = [];
    Object.assign(cloud, { threadCatalog: real(null, all, seen) });
    upsertPreset(db, { id: 'only', lanes: 'claude-code:claude-sonnet-5-5' }, clock.t);
    core.setThreadPreset('t', 'only');
    const d = await core.decide(on('codex', 'gpt-6-astra'));
    expect(d.action).toBe('wait');
    expect(seen).toContainEqual(expect.objectContaining({ hostId: 'host-b', providerId: 'claude-code' }));
    expect(cloud.moved[0]?.providerId).toBe('claude-code');
  });
  it('current provider catalog times out', async () => {
    const { core, cloud, db, clock } = await fleet();
    Object.assign(cloud, { threadCatalog: real('env', id => id === 'codex' ? { error: true, models: all('codex').models } : all(id)) });
    upsertPreset(db, { id: 'two', lanes: 'codex:gpt-6-astra, claude-code:claude-sonnet-5-5' }, clock.t);
    core.setThreadPreset('t', 'two');
    const d = await core.decide(on('codex', 'gpt-6-astra'));
    expect(d.action).toBe('proceed');
    expect(cloud.moved).toEqual([]);
  });
  it('moves when a successful catalog confirms the current model is absent', async () => {
    const { core, cloud, db, clock } = await fleet();
    // A real list that leaves the model out (an empty list proves nothing: see guessed-lists.test.ts).
    Object.assign(cloud, { threadCatalog: real('env', id => id === 'codex' ? { models: [{ model: 'codex-mini' }] } : all(id)) });
    upsertPreset(db, { id: 'two', lanes: 'codex:gpt-6-astra, claude-code:claude-sonnet-5-5' }, clock.t);
    core.setThreadPreset('t', 'two');
    await core.decide(on('codex', 'gpt-6-astra'));
    expect(cloud.moved[0]?.providerId).toBe('claude-code');
  });

  it('lane without a model', async () => {
    const { core, cloud, db, clock } = await fleet();
    Object.assign(cloud, { threadCatalog: real('env', all) });
    upsertPreset(db, { id: 'any', lanes: 'codex' }, clock.t);
    core.setThreadPreset('t', 'any');
    const d = await core.decide(on('codex', 'codex-mini'));
    expect(d.action).toBe('proceed');
    expect(cloud.moved).toEqual([]);
  });
  it('current model is selected-only', async () => {
    const { core, cloud, db, clock } = await fleet();
    Object.assign(cloud, { threadCatalog: real('env', id => id === 'codex' ? { models: [], selected: [{ model: 'gpt-old' }] } : all(id)) });
    upsertPreset(db, { id: 'old', lanes: 'codex:gpt-old, claude-code:claude-sonnet-5-5' }, clock.t);
    core.setThreadPreset('t', 'old');
    const d = await core.decide(on('codex', 'gpt-old'));
    expect(d.action).toBe('proceed');
    expect(cloud.moved).toEqual([]);
  });
  for (const [label, ready] of [['ready only on thread machine', ['codex']], ['control: ready on server too (returns)', ['codex', 'gateway']]] as const)
    it(`return home, ${label}`, async () => {
      const { core, cloud, db, clock } = await fleet([...ready]);
      Object.assign(cloud, { threadCatalog: real('env', id => id === 'gateway' ? { models: [{ model: 'litellm/qwen', isDefault: true }] } : all(id)) });
      upsertPreset(db, { id: 'home', lanes: 'gateway:litellm/qwen, codex:gpt-6-astra' }, clock.t);
    core.setThreadPreset('t', 'home');
      await core.decide(on('gateway', 'litellm/qwen'));
      // As if Optimus had placed it there (a move by hand pins the thread, so it would never return).
      await core.moveThread('t', { provider: 'codex', model: 'gpt-6-astra' }, 'page', { pinned: false, home: { provider: 'gateway', model: 'litellm/qwen' } });
      for (let i = 0; i < 40; i++) { clock.t += 120_000; await core.tick(); }
      await core.threadEnded('t', 'thread idle');
      clock.t += 3_600_000;
      cloud.moved.length = 0;
      await core.decide(on('codex', 'gpt-6-astra'));
      expect(cloud.moved).toEqual([{ threadId: 't', providerId: 'gateway', model: 'litellm/qwen' }]);
    });
});
