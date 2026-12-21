// PR #10 review (stack blocker, still at e362c6a): a model list guessed from threads, or an empty
// list a harness reports without an error, is not the harness's real list. Cloudroom's
// providers.models returns models: [] with no modelLoadError when it resolves no host
// (gui/apps/server/src/services/system/execution-options.ts at 1e88bd8), so an empty list proves
// nothing: unknown, never absent, and never a reason to move a thread.
import { describe, expect, it } from 'vitest';
import { sdkPort } from '../../server.js';
import { shortTitle } from '../../src/core/labels.js';
import { upsertPolicy } from '../../src/core/policies.js';
import { getPreset, laneFits, upsertPreset } from '../../src/core/presets.js';
import { input, setup } from '../helpers.js';

describe('a model list guessed from threads', () => {
  it('does not reject a preset model the harness never listed', async () => {
    const { core, cloud, db, clock } = setup();
    cloud.ready = ['claude-code', 'codex', 'opencode'];
    // opencode reports no models; one thread runs m-y on it.
    Object.assign(cloud, { listThreads: async () => [{ id: 't1', title: null, status: 'idle', providerId: 'opencode', model: 'm-y' }] });
    await core.syncProviders();
    upsertPreset(db, { id: 'p', lanes: 'opencode:m-x' }, clock.t);
    expect(laneFits(db, { provider: 'opencode', model: 'm-x' }, []).ok).toBe(true);
    expect(core.presetCandidates(getPreset(db, 'p')!)[0]).toMatchObject({ usable: true, why: null });
  });
});

describe('a model list made from threads, over time (review of d49d066)', () => {
  it('follows what threads run now, while the harness reports no list of its own', async () => {
    const { core, cloud, db } = setup();
    cloud.ready = ['claude-code', 'codex', 'opencode'];
    let model = 'm-y';
    Object.assign(cloud, { listThreads: async () => [{ id: 't1', title: null, status: 'idle', providerId: 'opencode', model }] });
    await core.syncProviders();
    model = 'm-z';
    await core.syncProviders();
    const listed = (db.prepare(`SELECT model FROM model_caps WHERE provider = 'opencode' AND in_catalog = 1`).all() as { model: string }[]).map((r) => r.model);
    expect(listed).toEqual(['m-z']);
  });
});

describe("an empty list from the thread's own machine", () => {
  it('never moves the thread', async () => {
    const { core, cloud, db, clock } = setup();
    cloud.ready = ['claude-code', 'codex', 'opencode'];
    await core.syncProviders();
    for (const id of ['codex']) upsertPolicy(db, { id, min_launch_interval_ms: 0 }, clock.t);
    upsertPreset(db, { id: 'two', lanes: 'opencode:m-x, codex:gpt-6-astra' }, clock.t);
    core.setThreadPreset('t', 'two');
    const threadCatalog = sdkPort({
      sdk: {
        threads: { get: async () => ({ environmentId: 'env-t', projectId: 'p' }) },
        providers: {
          // opencode: an empty list and no error. codex: a real list.
          models: async (a: { providerId: string }) => ({
            providers: [{ id: a.providerId, available: true }],
            models: a.providerId === 'codex' ? [{ model: 'gpt-6-astra', isDefault: true }] : [],
            selectedOnlyModels: [],
            modelLoadError: null,
          }),
        },
      },
    } as never).threadCatalog!;
    Object.assign(cloud, { threadCatalog });
    await core.decide(input('t', { providerId: 'opencode', model: 'm-x', initiator: 'agent', parentThreadId: 'lead' }));
    expect(cloud.moved).toEqual([]);
    const lane = core.presetCandidates(getPreset(db, 'two')!, null, await core.catalogForPreset('t', getPreset(db, 'two')!), { provider: 'opencode', model: 'm-x' })[0]!;
    expect(lane.why).toBe('Could not verify availability on this thread’s machine');
  });
});

describe('short titles', () => {
  it('keep underscores, paths and abbreviations', () => {
    expect(shortTitle('Fix thread_class migration')).toBe('Fix thread_class migration');
    expect(shortTitle('Rename max_concurrent_slots and src/**/*.ts')).toBe('Rename max_concurrent_slots and src/**/*.ts');
    expect(shortTitle('Check the parser, e.g. the lane parser')).toBe('Check the parser, e.g. the lane parser');
  });
  it('drop emphasis that starts the title (review of d49d066)', () => {
    expect(shortTitle('**Fix the flaky test**')).toBe('Fix the flaky test');
    expect(shortTitle('**Important:** fix the login')).toBe('Important: fix the login');
    expect(shortTitle('*Note*: check the cache')).toBe('Note: check the cache');
  });
  it('still drop markdown emphasis and keep the first sentence', () => {
    expect(shortTitle('**Fix** the _flaky_ test. Then open a PR.')).toBe('Fix the flaky test');
  });
});
