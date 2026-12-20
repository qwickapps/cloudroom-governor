// #21 lane spreading. Diagnosis (2026-12-20): a held Claude review could move only to its
// policy's fallback (codex), which was at its daily cap, so it waited while a local Qwen lane and
// Antigravity (0% used) sat idle. spread_lanes lists further lanes agent work may move to. A
// healthy local lane comes first, then other spare capacity; each alternative is checked on the
// thread's own machine (model listed, list readable, permission mode supported) and the reason
// any one fails is recorded. Pinned or hand-picked threads never move, and nothing changes machine.
import { describe, expect, it } from 'vitest';
import { GovernorCore } from '../../src/core/governor.js';
import { upsertPolicy } from '../../src/core/policies.js';
import type { CatalogModel } from '../../src/core/presets.js';
import type { QuotaReading } from '../../src/core/quota.js';
import { getSettings, updateSettings } from '../../src/core/settings.js';
import { input, setup } from '../helpers.js';

const DAY = 86_400_000;
const QWEN = 'acp-hermes-agent:custom:qwen4-think';
const AG = 'acp-antigravity:gemini-3-pro';
const week = (used: number, resetsAt: number): QuotaReading => ({ status: 'ok', windows: [{ label: '7d', usedPercent: used, resetsAt }] });
const events = (core: GovernorCore, kind: string) =>
  core.db.prepare(`SELECT thread_id, detail FROM governor_events WHERE kind = ? ORDER BY id`).all(kind) as { thread_id: string; detail: string }[];
const review = (id: string, o = {}) =>
  input(id, { providerId: 'claude-code', model: 'claude-x', initiator: 'agent', parentThreadId: 'lead', hostId: 'mac-1', permissionMode: 'auto', ...o });

type Machine = Record<string, CatalogModel[] | 'error'>;
const HEALTHY: Machine = {
  'acp-hermes-agent': [{ model: 'custom:qwen4-think', permissionModes: ['accept-edits', 'auto', 'full'] }],
  'acp-antigravity': [{ model: 'gemini-3-pro', isDefault: true, permissionModes: ['accept-edits', 'auto', 'full'] }],
  codex: [{ model: 'gpt-6-astra', isDefault: true, permissionModes: ['accept-edits', 'auto', 'full'] }],
};

/** Day 3 of the week: Claude is over its pace line and Codex at its cap, as in the diagnosis. */
async function held(machine: Machine = HEALTHY, spread = `${QWEN}, ${AG}`, codex = 95) {
  const ctx = setup();
  const { core, cloud, clock, db } = ctx;
  const reset = clock.t + 4.5 * DAY;
  cloud.ready = ['claude-code', 'codex', 'acp-hermes-agent', 'acp-antigravity'];
  upsertPolicy(db, { id: 'antigravity', provider: 'acp-antigravity', model_pattern: '*', quota_provider: 'acp-antigravity', max_concurrent: 4 }, clock.t);
  cloud.quota.set('claude-code', week(40, reset));
  cloud.quota.set('codex', week(codex, reset));
  cloud.quota.set('acp-antigravity', week(0, reset));
  // The governor reads a machine's accounts once a thread there has been seen.
  await core.decide(input('seen', { hostId: 'mac-1' }));
  await core.threadEnded('seen', 'thread idle');
  await core.pollQuotas(clock.t, undefined, true);
  updateSettings(db, { spread_lanes: spread });
  const asked: { threadId: string; providers: string[]; hostId: string | null | undefined }[] = [];
  Object.assign(cloud, {
    threadCatalog: async (threadId: string, providers: string[], hostId?: string | null) => {
      asked.push({ threadId, providers, hostId });
      const out = new Map<string, CatalogModel[]>();
      for (const p of providers) {
        const m = machine[p];
        if (m && m !== 'error') out.set(p, m);
      }
      return out;
    },
  });
  return { ...ctx, asked };
}

describe('lane spreading (#21)', () => {
  it('is off until spread_lanes names lanes: work waits on its fallbacks as before', async () => {
    expect(getSettings(setup().db).spread_lanes).toBe('');
    const { core, cloud } = await held(HEALTHY, '');
    expect((await core.decide(review('r'))).action).toBe('wait');
    expect(cloud.moved).toEqual([]);
  });

  it('moves held agent work to a healthy local Qwen lane first, and says why the others did not qualify', async () => {
    const { core, cloud } = await held();
    expect(await core.decide(review('r'))).toMatchObject({ action: 'wait', reason: expect.stringContaining('moved to acp-hermes-agent') });
    expect(cloud.moved).toEqual([{ threadId: 'r', providerId: 'acp-hermes-agent', model: 'custom:qwen4-think' }]);
    const detail = events(core, 'rerouted')[0]!.detail;
    expect(detail).toMatch(/→ acp-hermes-agent \(custom:qwen4-think\)/);
    expect(detail).toMatch(/codex \(gpt-6-astra\): no budget to spare/);
    expect(detail).toMatch(/acp-antigravity \(gemini-3-pro\): qualifies/);
  });

  it('uses other spare capacity when local Qwen is not healthy on this machine', async () => {
    const { core, cloud } = await held({ ...HEALTHY, 'acp-hermes-agent': 'error' });
    await core.decide(review('r'));
    expect(cloud.moved).toEqual([{ threadId: 'r', providerId: 'acp-antigravity', model: 'gemini-3-pro' }]);
    expect(events(core, 'rerouted')[0]!.detail).toMatch(/acp-hermes-agent \(custom:qwen4-think\): its model list could not be read on this thread’s machine/);
  });

  it("rejects a lane that lacks the thread's permission mode, with that reason", async () => {
    const { core, cloud } = await held({
      ...HEALTHY,
      'acp-hermes-agent': 'error',
      'acp-antigravity': [{ model: 'gemini-3-pro', isDefault: true, permissionModes: ['accept-edits', 'full'] }],
    });
    expect((await core.decide(review('r'))).action).toBe('wait');
    expect(cloud.moved).toEqual([]);
    expect(events(core, 'no_lane')[0]!.detail).toMatch(/acp-antigravity \(gemini-3-pro\): its harness does not support auto permission/);
    // The same lane takes a thread whose mode it supports.
    expect((await core.decide(review('s', { permissionMode: 'full' }))).action).toBe('wait');
    expect(cloud.moved).toEqual([{ threadId: 's', providerId: 'acp-antigravity', model: 'gemini-3-pro' }]);
  });

  it("applies the #23 rule when the thread's permission mode isn't known: only a harness with every mode", async () => {
    const { core, cloud } = await held({
      ...HEALTHY,
      'acp-hermes-agent': 'error',
      'acp-antigravity': [{ model: 'gemini-3-pro', isDefault: true, permissionModes: ['accept-edits', 'full'] }],
    });
    expect((await core.decide(review('r', { permissionMode: null }))).action).toBe('wait');
    expect(cloud.moved).toEqual([]);
    expect(events(core, 'no_lane')[0]!.detail).toMatch(/acp-antigravity \(gemini-3-pro\): its harness supports only accept-edits and full permission, and this thread’s mode isn’t known/);
  });

  it("rejects a lane whose model is not on the thread's machine, with that reason", async () => {
    const { core, cloud } = await held({ ...HEALTHY, 'acp-hermes-agent': [{ model: 'custom:qwen4-local' }], 'acp-antigravity': [] });
    expect((await core.decide(review('r'))).action).toBe('wait');
    expect(cloud.moved).toEqual([]);
    const detail = events(core, 'no_lane')[0]!.detail;
    expect(detail).toMatch(/acp-hermes-agent \(custom:qwen4-think\): not available on this thread’s machine/);
    expect(detail).toMatch(/acp-antigravity \(gemini-3-pro\): not available on this thread’s machine/);
  });

  it('never moves a pinned or hand-switched thread, and never asks about another machine', async () => {
    const { core, cloud, asked } = await held();
    expect((await core.decide(review('pinned', { pinned: true }))).action).toBe('wait');
    expect(cloud.moved).toEqual([]);
    await core.decide(review('r'));
    // Switched back to Claude by hand: kept there.
    expect((await core.decide(review('r'))).action).toBe('wait');
    expect(cloud.moved).toHaveLength(1);
    expect(events(core, 'lane_manual')).toHaveLength(1);
    // Only the thread's own machine was asked, and a move names no machine.
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.every((a) => a.hostId === 'mac-1')).toBe(true);
    expect(Object.keys(cloud.moved[0]!).sort()).toEqual(['model', 'providerId', 'threadId']);
  });

  it('does not count a local model seen only on hand-started threads as proof the lane works', async () => {
    const { core, cloud, db, clock } = await held();
    // No machine catalog: only what the governor has recorded.
    Object.assign(cloud, { threadCatalog: undefined });
    cloud.ready = ['claude-code', 'codex', 'acp-hermes-agent'];
    // As a policy fallback (judged without the machine); a spread lane would need the machine's list.
    updateSettings(db, { spread_lanes: '' });
    upsertPolicy(db, { id: 'claude-code', fallbacks: `codex, ${QWEN}` }, clock.t);
    // Hermes reports no model list; someone started a thread on local Qwen by hand.
    cloud.catalog.set('acp-hermes-agent', []);
    Object.assign(cloud, { listThreads: async () => [{ id: 'hand', providerId: 'acp-hermes-agent', model: 'custom:qwen4-think' }] });
    await core.syncProviders();
    clock.advance(1000);
    expect((await core.decide(review('r'))).action).toBe('wait');
    expect(cloud.moved).toEqual([]);
    expect(events(core, 'no_lane')[0]!.detail).toMatch(/acp-hermes-agent \(custom:qwen4-think\): seen only on threads started by hand/);
  });

  for (const [label, catalog] of [
    ["the thread's machine can't be asked (an empty answer)", async () => new Map()],
    ['the machine catalog fails', async () => { throw new Error('unreachable'); }],
    ['there is no machine catalog at all', undefined],
  ] as const)
    it(`never chooses a spread lane it can't verify on the thread's machine: ${label}`, async () => {
      const { core, cloud } = await held();
      Object.assign(cloud, { threadCatalog: catalog });
      expect((await core.decide(review('r'))).action).toBe('wait');
      expect(cloud.moved).toEqual([]);
      const detail = events(core, 'no_lane')[0]!.detail;
      expect(detail).toMatch(/acp-hermes-agent \(custom:qwen4-think\): could not be verified on this thread’s machine/);
      expect(detail).toMatch(/acp-antigravity \(gemini-3-pro\): could not be verified on this thread’s machine/);
    });

  it("still judges a policy's own fallbacks as before when the thread has no machine to ask", async () => {
    const { core, cloud } = await held(HEALTHY, `${QWEN}, ${AG}`, 10);
    Object.assign(cloud, { threadCatalog: async () => new Map() });
    await core.decide(review('r', { hostId: null }));
    expect(cloud.moved).toEqual([{ threadId: 'r', providerId: 'codex', model: 'gpt-6-astra' }]);
  });

  it('does not choose its only fallback blindly when the list of that harness fails on the machine', async () => {
    const { core, cloud } = await held({ codex: 'error' }, '', 10);
    expect((await core.decide(review('r'))).action).toBe('wait');
    expect(cloud.moved).toEqual([]);
    expect(events(core, 'no_lane')[0]!.detail).toMatch(/codex: its model list could not be read on this thread’s machine/);
  });

  it('uses the list it last read there for its own fallback, permission mode included, when a later read fails', async () => {
    const machine: Machine = { codex: [{ model: 'gpt-6-astra', isDefault: true, permissionModes: ['accept-edits', 'auto'] }] };
    const { core, cloud } = await held(machine, '', 10);
    await core.decide(review('r'));
    expect(cloud.moved).toHaveLength(1);
    machine.codex = 'error';
    await core.decide(review('s'));
    expect(cloud.moved[1]).toEqual({ threadId: 's', providerId: 'codex', model: 'gpt-6-astra' });
    await core.decide(review('u', { permissionMode: 'full' }));
    expect(cloud.moved).toHaveLength(2);
    expect(events(core, 'no_lane').at(-1)!.detail).toMatch(/its harness does not support full permission/);
  });
});
