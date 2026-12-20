import { describe, expect, it } from 'vitest';
import { getChange, undo } from '../../src/core/changes.js';
import { upsertPolicy, getPolicy } from '../../src/core/policies.js';
import { getPreset, upsertPreset } from '../../src/core/presets.js';
import { replacementFor } from '../../src/core/repoint.js';
import { sdkPort } from '../../server.js';
import { setup } from '../helpers.js';

const QWEN = 'custom:qwen4-think:default_model';

function world(all: string[]) {
  const ctx = setup();
  ctx.cloud.catalog.set('acp-hermes-agent', [{ model: QWEN }]);
  ctx.cloud.allProviders = async () => all;
  upsertPreset(ctx.db, { id: 'average', lanes: `acp-hermes-lead:${QWEN}, codex:gpt-6-astra` }, ctx.clock.t);
  upsertPolicy(ctx.db, { id: 'codex', fallbacks: `claude-code, acp-hermes-lead:${QWEN}` }, ctx.clock.t);
  return ctx;
}

describe('a harness removed from Cloudroom', () => {
  it.each(['connected', 'disconnected'])('keeps a shared lane when the other machine is %s', async status => {
    const { core, cloud, db } = world(['codex','acp-hermes-agent']);
    const models = (id: string) => [{ id, available: true }];
    const port = sdkPort({ sdk: {
      hosts: { list: async () => [{id:'A',status:'connected'},{id:'B',status}] },
      providers: { list: async ({hostId}: {hostId: string}) => {
        if (hostId === 'B' && status === 'disconnected') throw new Error('offline');
        return models(hostId === 'B' ? 'acp-hermes-lead' : 'acp-hermes-agent');
      } },
      system: { providerStates: async () => ({providers:[{providerId:'acp-hermes-agent',status:'ready'}]}) },
    } } as never);
    Object.assign(cloud, { fleetProviders: port.fleetProviders });
    const before = getPreset(db, 'average')!.lanes;
    await core.syncProviders();
    await core.syncProviders();
    expect(getPreset(db, 'average')!.lanes).toBe(before);
    expect(getPolicy(db, 'codex')!.fallbacks).toContain('acp-hermes-lead');
  });

  it('moves presets and fallbacks to the harness that offers the same model, as a change you can undo', async () => {
    const { core, cloud, db } = world(['claude-code', 'codex', 'opencode', 'acp-hermes-agent']);
    await core.syncProviders();
    expect(getPreset(db, 'average')!.lanes).toBe(`acp-hermes-agent:${QWEN}, codex:gpt-6-astra`);
    expect(getPolicy(db, 'codex')!.fallbacks).toBe(`claude-code, acp-hermes-agent:${QWEN}`);
    const c = db.prepare(`SELECT id FROM changes WHERE who = 'optimus'`).get() as { id: number };
    expect(getChange(core, c.id)!.title).toBe('Moved models off a removed harness (Qwen4 Think: Hermes lead → Hermes agent)');
    // Once is enough: the next sync finds nothing to move.
    await core.syncProviders();
    expect((db.prepare(`SELECT COUNT(*) AS n FROM changes`).get() as { n: number }).n).toBe(1);
    await undo(core, c.id);
    expect(getPreset(db, 'average')!.lanes).toBe(`acp-hermes-lead:${QWEN}, codex:gpt-6-astra`);
    void cloud;
  });

  it('leaves a harness that is only not ready (still listed) alone, and says which is which', async () => {
    const { core, db } = world(['claude-code', 'codex', 'opencode', 'acp-hermes-agent', 'acp-hermes-lead']);
    await core.syncProviders();
    expect(getPreset(db, 'average')!.lanes).toBe(`acp-hermes-lead:${QWEN}, codex:gpt-6-astra`);
    expect(core.presetCandidates(getPreset(db, 'average')!)[0]!.why).toBe('acp-hermes-lead is not ready');
  });

  it('says a lane is on a removed harness when nothing offers its model', async () => {
    const { core, cloud, db } = world(['claude-code', 'codex', 'opencode', 'acp-hermes-agent']);
    cloud.catalog.set('acp-hermes-agent', [{ model: 'custom:other:default_model' }]);
    await core.syncProviders();
    expect(getPreset(db, 'average')!.lanes).toContain('acp-hermes-lead');
    expect(core.presetCandidates(getPreset(db, 'average')!)[0]!.why).toBe('acp-hermes-lead was removed from Cloudroom');
  });

  it('picks only a sibling harness, and none when two fit equally', () => {
    const lane = { provider: 'acp-hermes-lead', model: QWEN };
    const ready = new Set(['acp-hermes-agent', 'acp-hermes-other', 'acp-opencode']);
    expect(replacementFor(lane, [{ provider: 'acp-opencode', model: QWEN }], ready)).toBeNull();
    expect(
      replacementFor(
        lane,
        [
          { provider: 'acp-hermes-agent', model: QWEN },
          { provider: 'acp-hermes-other', model: QWEN },
        ],
        ready,
      ),
    ).toBeNull();
    expect(
      replacementFor(
        lane,
        [
          { provider: 'acp-hermes-agent', model: QWEN },
          { provider: 'acp-opencode', model: QWEN },
        ],
        ready,
      ),
    ).toEqual({ provider: 'acp-hermes-agent', model: QWEN });
  });
});

describe('a harness Cloudroom lists but does not call ready (Raaj, Dec 19: local Qwen4 from Hermes missing)', () => {
  it('still reads its model list, so the picker shows its models marked not ready', async () => {
    const ctx = setup();
    ctx.cloud.ready = ['claude-code', 'codex'];
    ctx.cloud.catalog.set('acp-hermes', [{ model: QWEN, displayName: 'Qwen4 Think' }]);
    ctx.cloud.allProviders = async () => ['claude-code', 'codex', 'acp-hermes'];
    await ctx.core.syncProviders();
    const row = ctx.db.prepare(`SELECT in_catalog FROM model_caps WHERE provider = 'acp-hermes' AND model = ?`).get(QWEN) as { in_catalog: number } | undefined;
    expect(row?.in_catalog).toBe(1);
    expect(ctx.core.readyProviderList()).not.toContain('acp-hermes');
  });
});
