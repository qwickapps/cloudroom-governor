// Lead's routing scope for #19: an unpinned thread may still be placed on an eligible preset model
// of its own machine at its next start; viewing or editing presets changes no thread; an unavailable
// model or a failed catalog never moves it. A move only ever names a provider and model
// (threads.update): there is no machine or environment in it to change.
import { describe, expect, it } from 'vitest';
import { sdkPort } from '../../server.js';
import { applyNew } from '../../src/core/changes.js';
import { explainThread } from '../../src/core/insight.js';
import { upsertPolicy } from '../../src/core/policies.js';
import { getPreset, upsertPreset } from '../../src/core/presets.js';
import { input, setup } from '../helpers.js';
import { backend } from '../app/fake-backend.js';

type Row = { model: string; isDefault?: boolean };
type Seen = { environmentId?: string; hostId?: string; providerId: string };

async function fleet() {
  const ctx = setup();
  const { cloud, core, clock, db } = ctx;
  cloud.ready = ['claude-code', 'codex'];
  cloud.catalog.set('claude-code', [{ model: 'claude-sonnet-5-5' }]);
  cloud.catalog.set('codex', [{ model: 'gpt-6-astra', isDefault: true }, { model: 'codex-mini' }]);
  await core.syncProviders();
  for (const id of ['claude-code', 'codex']) upsertPolicy(db, { id, min_launch_interval_ms: 0 }, clock.t);
  upsertPreset(db, { id: 'two', lanes: 'codex:gpt-6-astra, claude-code:claude-sonnet-5-5' }, clock.t);
  core.setThreadPreset('t', 'two');
  return ctx;
}

/** The real sdkPort.threadCatalog over a fake SDK for one thread environment. */
function envCatalog(per: (id: string) => { models?: Row[]; error?: boolean; throws?: boolean }, seen: Seen[]) {
  return sdkPort({
    sdk: {
      threads: { get: async () => ({ environmentId: 'env-t', projectId: 'p' }) },
      providers: {
        models: async (a: Seen) => {
          seen.push(a);
          const r = per(a.providerId);
          if (r.throws) throw new Error('catalog unreachable');
          return { providers: [{ id: a.providerId, available: true }], models: r.models ?? [], selectedOnlyModels: [], modelLoadError: r.error ? { providerId: a.providerId, code: 'timeout' } : null };
        },
      },
    },
  } as never).threadCatalog!;
}

const start = () => input('t', { providerId: 'codex', model: 'gpt-6-astra', initiator: 'agent', parentThreadId: 'lead', hostId: 'host-t' });

describe('routing scope (#19)', () => {
  it('places an unpinned thread on an eligible preset model of its own machine at its next start', async () => {
    const { core, cloud } = await fleet();
    const seen: Seen[] = [];
    // Its machine has the preset's second model, not the first.
    // A real list that leaves gpt-6-astra out (an empty list proves nothing: see guessed-lists.test.ts).
    Object.assign(cloud, { threadCatalog: envCatalog((id) => (id === 'codex' ? { models: [{ model: 'codex-mini' }] } : { models: [{ model: 'claude-sonnet-5-5', isDefault: true }] }), seen) });
    await core.decide(start());
    expect(cloud.moved).toEqual([{ threadId: 't', providerId: 'claude-code', model: 'claude-sonnet-5-5' }]);
    // Eligibility came from that thread's own environment, never another machine.
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((s) => s.environmentId === 'env-t' && s.hostId === undefined)).toBe(true);
  });

  it('does not move a thread when no preset model is on its machine', async () => {
    const { core, cloud } = await fleet();
    Object.assign(cloud, { threadCatalog: envCatalog(() => ({ models: [] }), []) });
    const d = await core.decide(start());
    expect(d.action).toBe('proceed');
    expect(cloud.moved).toEqual([]);
  });

  for (const [label, per] of [
    ['every list fails to load', () => ({ error: true })],
    ['the catalog cannot be reached', () => ({ throws: true })],
  ] as const)
    it(`does not move a thread when ${label}`, async () => {
      const { core, cloud } = await fleet();
      Object.assign(cloud, { threadCatalog: envCatalog(per, []) });
      await core.decide(start());
      expect(cloud.moved).toEqual([]);
    });

  it('changes no thread when presets are viewed or edited', async () => {
    const { core, cloud, db } = await fleet();
    Object.assign(cloud, { threadCatalog: envCatalog((id) => (id === 'codex' ? { models: [{ model: 'gpt-6-astra', isDefault: true }] } : { models: [] }), []) });
    await core.decide(start());
    expect(cloud.moved).toEqual([]);
    // Viewing: the explanation and the preset's candidates on the thread's machine.
    await explainThread(core, 't');
    core.presetCandidates(getPreset(db, 'two')!, 'host-t');
    // Editing: reorder the preset from the page, then let the governor recheck.
    await applyNew(core, { title: 'Edit preset', ops: [{ kind: 'preset', input: { id: 'two', lanes: 'claude-code:claude-sonnet-5-5, codex:gpt-6-astra' } }], who: 'you', source: 'page' });
    await core.recheck();
    expect(cloud.moved).toEqual([]);
  });

  it("never falls back to the global model lists when the thread's own catalog can't be read", async () => {
    const { core, cloud, db, clock } = await fleet();
    // Claude first: by the global lists it is an earlier model with room, so a fallback would move there.
    upsertPreset(db, { id: 'two', lanes: 'claude-code:claude-sonnet-5-5, codex:gpt-6-astra' }, clock.t);
    const unreadable = sdkPort({ sdk: { threads: { get: async () => { throw new Error('thread lookup failed'); } }, providers: { models: async () => ({}) } } } as never).threadCatalog!;
    Object.assign(cloud, { threadCatalog: unreadable });
    await core.decide(start());
    expect(cloud.moved).toEqual([]);
  });

  it('control: with its machine\'s catalog read, the same thread does move to the earlier model there', async () => {
    const { core, cloud, db, clock } = await fleet();
    upsertPreset(db, { id: 'two', lanes: 'claude-code:claude-sonnet-5-5, codex:gpt-6-astra' }, clock.t);
    Object.assign(cloud, { threadCatalog: envCatalog((id) => ({ models: id === 'codex' ? [{ model: 'gpt-6-astra', isDefault: true }] : [{ model: 'claude-sonnet-5-5', isDefault: true }] }), []) });
    await core.decide(start());
    expect(cloud.moved).toEqual([{ threadId: 't', providerId: 'claude-code', model: 'claude-sonnet-5-5' }]);
  });

  it("reading presets, a thread's preset fit, its explanation and the machines changes no thread", async () => {
    const actions: unknown[][] = [];
    const b = await backend({ machine: true, actions });
    await b.dispatch('worker');
    await b.rpc['presets.upsert']({ id: 'mixed', name: 'Mixed', lanes: 'codex:codex-mini, gateway:litellm/qwen' });
    await b.rpc['threads.setPreset']({ threadId: 'worker', preset: 'mixed' });
    actions.length = 0;
    await b.rpc['presets.forThread']({ threadId: 'worker' });
    await b.rpc['machines.catalog']({});
    await b.rpc['machines.catalog']({ refresh: true });
    await b.rpc['presets.list'](null);
    await b.rpc['models.list'](null);
    await b.rpc['threads.explain']({ threadId: 'worker' });
    expect(actions.filter((a) => a[0] === 'update')).toEqual([]);
  });
});
