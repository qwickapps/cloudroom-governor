// #21 permission criterion, for presets: a preset may move a thread only to a lane whose harness
// supports the thread's permission mode on its machine. Cloudroom (main 91d488e) narrows a saved
// mode the new harness lacks to the widest one it offers that is no wider (auto on Antigravity runs
// as accept-edits) and refuses the move when there is none (accept-edits on a full-only harness):
// either way the thread's permission would change or the move fails. A thread whose mode isn't
// known takes only a harness that supports every mode (the #23 rule). Optimus never sets a mode.
import { describe, expect, it } from 'vitest';
import { applyNew, ChangeError } from '../../src/core/changes.js';
import { GovernorCore } from '../../src/core/governor.js';
import { explain } from '../../src/core/insight.js';
import { upsertPolicy } from '../../src/core/policies.js';
import { upsertPreset, type CatalogModel } from '../../src/core/presets.js';
import { setSource } from '../../src/core/upstreams.js';
import { input, setup } from '../helpers.js';

const ALL = ['accept-edits', 'auto', 'full'];
const MACHINE: Record<string, CatalogModel[]> = {
  'acp-antigravity': [{ model: 'gemini-helium', isDefault: true, permissionModes: ['accept-edits', 'full'] }],
  'acp-opencode': [{ model: 'opencode/flash-free', isDefault: true, permissionModes: ['full'] }],
  codex: [{ model: 'gpt-6-astra', isDefault: true, permissionModes: ALL }],
  'claude-code': [{ model: 'claude-sonnet-5-5', isDefault: true, permissionModes: ALL }],
};

async function fleet(lanes: string) {
  const ctx = setup();
  const { core, cloud, clock, db } = ctx;
  cloud.ready = ['claude-code', 'codex', 'acp-antigravity', 'acp-opencode'];
  upsertPolicy(db, { id: 'antigravity', provider: 'acp-antigravity', model_pattern: '*', quota_provider: 'acp-antigravity', max_concurrent: 4 }, clock.t);
  for (const id of ['claude-code', 'codex']) upsertPolicy(db, { id, min_launch_interval_ms: 0 }, clock.t);
  // OpenCode's free models are known as free (so their account is not 'unknown').
  setSource(db, { id: 'opencode-free', kind: 'free' }, clock.t);
  Object.assign(cloud, {
    threadCatalog: async (_t: string, providers: string[]) => new Map(providers.filter((p) => MACHINE[p]).map((p) => [p, MACHINE[p]!])),
  });
  upsertPreset(db, { id: 'p', name: 'P', lanes }, clock.t);
  core.setThreadPreset('t', 'p');
  return ctx;
}
const start = (mode: string | null) => input('t', { providerId: 'claude-code', model: 'claude-sonnet-5-5', initiator: 'agent', parentThreadId: 'lead', hostId: 'mac', permissionMode: mode });

describe('preset routing respects the thread permission mode (#21)', () => {
  it('skips a harness lacking auto for an auto thread, and takes it for a full thread', async () => {
    let { core, cloud } = await fleet('acp-antigravity:gemini-helium, codex:gpt-6-astra');
    await core.decide(start('auto'));
    expect(cloud.moved).toEqual([{ threadId: 't', providerId: 'codex', model: 'gpt-6-astra' }]);
    ({ core, cloud } = await fleet('acp-antigravity:gemini-helium, codex:gpt-6-astra'));
    await core.decide(start('full'));
    expect(cloud.moved).toEqual([{ threadId: 't', providerId: 'acp-antigravity', model: 'gemini-helium' }]);
  });

  it('never escalates: an accept-edits thread skips a full-only harness', async () => {
    const { core, cloud } = await fleet('acp-opencode:opencode/flash-free, codex:gpt-6-astra');
    await core.decide(start('accept-edits'));
    expect(cloud.moved).toEqual([{ threadId: 't', providerId: 'codex', model: 'gpt-6-astra' }]);
  });

  it('takes only a harness with every mode when the thread mode is unknown', async () => {
    const { core, cloud } = await fleet('acp-antigravity:gemini-helium, codex:gpt-6-astra');
    await core.decide(start(null));
    expect(cloud.moved).toEqual([{ threadId: 't', providerId: 'codex', model: 'gpt-6-astra' }]);
  });

  it('does not move a thread when no preset lane supports its mode', async () => {
    const { core, cloud } = await fleet('acp-antigravity:gemini-helium, acp-opencode:opencode/flash-free');
    await core.decide(start('auto'));
    expect(cloud.moved).toEqual([]);
  });

  it("says why in the preset's lanes for the thread", async () => {
    const { core, db } = await fleet('acp-antigravity:gemini-helium, codex:gpt-6-astra');
    await core.decide(start('auto'));
    const catalog = await core.catalogForPreset('t', (await import('../../src/core/presets.js')).getPreset(db, 'p')!);
    const e = explain(core, 't', core.clock.now(), catalog);
    expect(e.preset!.lanes.find((l) => l.lane.provider === 'acp-antigravity')).toMatchObject({ usable: false, why: 'its harness does not support auto permission' });
  });

  it('refuses a move by hand to a harness lacking the thread mode, and allows one that has it', async () => {
    const { core, cloud } = await fleet('codex:gpt-6-astra, acp-antigravity:gemini-helium');
    await core.decide(start('auto'));
    expect(cloud.moved).toEqual([{ threadId: 't', providerId: 'codex', model: 'gpt-6-astra' }]);
    await expect(applyNew(core, { title: 'by hand', ops: [{ kind: 'threadMove', threadId: 't', provider: 'acp-antigravity', model: 'gemini-helium' }], note: null, who: 'you', source: 'page' })).rejects.toThrow(
      ChangeError,
    );
    await expect(applyNew(core, { title: 'by hand', ops: [{ kind: 'threadMove', threadId: 't', provider: 'acp-antigravity', model: 'gemini-helium' }], note: null, who: 'you', source: 'page' })).rejects.toThrow(
      /does not support auto permission/,
    );
    expect(cloud.moved).toHaveLength(1);
    await applyNew(core, { title: 'by hand', ops: [{ kind: 'threadMove', threadId: 't', provider: 'claude-code', model: 'claude-sonnet-5-5' }], note: null, who: 'you', source: 'page' });
    expect(cloud.moved.at(-1)).toEqual({ threadId: 't', providerId: 'claude-code', model: 'claude-sonnet-5-5' });
  });

  it('checks a move by hand of a thread without a preset too', async () => {
    const { core, cloud } = await fleet('codex:gpt-6-astra');
    core.setThreadPreset('t', null);
    await core.decide(start('auto'));
    const move = (provider: string, model: string) => applyNew(core, { title: 'by hand', ops: [{ kind: 'threadMove', threadId: 't', provider, model }], note: null, who: 'you', source: 'page' });
    await expect(move('acp-antigravity', 'gemini-helium')).rejects.toThrow(/does not support auto permission/);
    await expect(move('codex', 'not-there')).rejects.toThrow(/unavailable on this thread’s machine/);
    expect(cloud.moved).toEqual([]);
    await move('codex', 'gpt-6-astra');
    expect(cloud.moved).toEqual([{ threadId: 't', providerId: 'codex', model: 'gpt-6-astra' }]);
  });

  it("leaves a hand move to Cloudroom when the thread's mode isn't known (after a reload)", async () => {
    const { core, cloud, db, clock } = await fleet('codex:gpt-6-astra');
    await core.decide(start('auto'));
    // A reload forgets the modes (kept in memory); the thread hasn't been dispatched since.
    const reloaded = new GovernorCore(db, cloud, clock);
    const move = (provider: string, model: string) => applyNew(reloaded, { title: 'by hand', ops: [{ kind: 'threadMove', threadId: 't', provider, model }], note: null, who: 'you', source: 'page' });
    await move('acp-antigravity', 'gemini-helium');
    expect(cloud.moved.at(-1)).toEqual({ threadId: 't', providerId: 'acp-antigravity', model: 'gemini-helium' });
    // The machine is still checked: a model it doesn't list is refused.
    await expect(move('codex', 'not-there')).rejects.toThrow(/unavailable on this thread’s machine/);
  });

  it('never sets a permission mode: a move names only provider, model and effort', async () => {
    const { core, cloud } = await fleet('codex:gpt-6-astra');
    const calls: unknown[][] = [];
    const update = cloud.updateThread.bind(cloud);
    cloud.updateThread = async (...args: Parameters<typeof cloud.updateThread>) => {
      calls.push(args);
      return update(...args);
    };
    await core.decide(start('auto'));
    expect(calls).toHaveLength(1);
    expect(calls[0]!.length).toBeLessThanOrEqual(4);
    expect(JSON.stringify(calls[0])).not.toMatch(/auto|accept-edits|full/);
  });
});
