// Compatibility of #21-#24 with Roster's tier metadata (compat/21-24-roster), through the real
// message.dispatch hook. FIXTURES is a copy of Jarvis's cloudroom-roster 139ba52
// test/fixtures/first-dispatch-metadata.json, read only. Roster spawns with `pluginMetadata`, which
// Cloudroom stores in Roster's own namespace and stamps Roster as the thread's origin; its plugin id
// is assumed to be its package name, cloudroom-roster (139ba52 has no live spawn adapter yet).
import { createFakePluginHost, makeMessageDispatchHookContext, makeThreadResponse } from '@cloudroom-dev/plugin-sdk/testing';
import { describe, expect, it } from 'vitest';
import { createPlugin } from '../../server.js';
import { FakeClock } from '../helpers.js';
import { TEST_POLICIES } from '../fixtures/example-policies.js';

const ROSTER = 'cloudroom-roster';
const FIXTURES: Record<string, { priority: 1 | 2; role?: string; preset?: string }> = {
  super_smart_priority_0: { priority: 1, role: 'coder', preset: 'super-smart' },
  smart_priority_1: { priority: 1, role: 'coder', preset: 'smart' },
  average_priority_2: { priority: 2, role: 'reviewer', preset: 'average' },
  lightweight_priority_3: { priority: 2, role: 'ops', preset: 'lightweight' },
  unknown_preset_omitted: { priority: 2, role: 'coder' },
  missing_preset_omitted: { priority: 1, role: 'coder' },
  missing_role_omitted: { priority: 2, preset: 'smart' },
};

const DAY = 86_400_000;
const MODES = ['accept-edits', 'auto', 'full'];

/**
 * A plugin in the SDK's fake host. Day 3 of the week: Claude Code is over its pace line, Codex has
 * used its daily cap, Antigravity is unused, and local Qwen (a Hermes model) is on the machine.
 */
async function load() {
  const clock = new FakeClock();
  const reset = clock.t + 4.5 * DAY;
  const metadata = new Map<string, Record<string, unknown>>();
  const reads: string[] = [];
  const moves: { threadId: string; providerId: string; model: string }[] = [];
  const week = (used: number) => ({ status: 'ok', accountEmail: null, planLabel: null, windows: [{ label: '7d', usedPercent: used, resetsAt: new Date(reset).toISOString() }] });
  const catalog: Record<string, string[]> = { codex: ['gpt-6-astra'], 'acp-hermes-agent': ['custom:qwen4-think'], 'acp-antigravity': ['gemini-3-pro'], 'claude-code': ['claude-x'] };
  const host = createFakePluginHost({
    pluginId: 'usage-governor',
    sdk: {
      threads: {
        getPluginMetadata: ({ threadId, pluginId }: { threadId: string; pluginId?: string }) => {
          reads.push(`${threadId}:${pluginId ?? 'usage-governor'}`);
          return (pluginId === ROSTER ? metadata.get(threadId) : undefined) ?? {};
        },
        get: ({ threadId }: { threadId: string }) => ({ ...makeThreadResponse({ id: threadId, status: 'idle' }), environmentId: 'env-1', projectId: 'p' }),
        update: (a: { threadId: string; providerId: string; model: string }) => {
          moves.push({ threadId: a.threadId, providerId: a.providerId, model: a.model });
          return { ok: true };
        },
        stop: () => ({ ok: true }),
        send: () => ({ ok: true }),
        list: () => [],
        events: { list: () => [] },
      } as never,
      providers: {
        models: ({ providerId }: { providerId: string }) => ({
          providers: [{ id: providerId, available: true, capabilities: { permissionModes: MODES } }],
          models: (catalog[providerId] ?? []).map((model, i) => ({ model, isDefault: i === 0 })),
          selectedOnlyModels: [],
          modelLoadError: null,
        }),
        list: () => [],
      } as never,
      system: {
        providerStates: () => ({ providers: ['claude-code', 'codex', 'acp-hermes-agent', 'acp-antigravity'].map((providerId) => ({ providerId, status: 'ready' })) }),
        usageLimits: () => ({ 'claude-code': week(40), codex: week(95), 'acp-antigravity': week(0) }),
      } as never,
    },
  });
  await createPlugin({ clock, complete: null, seedPolicies: TEST_POLICIES, hostRoom: null })(host.bb);
  const rpc = (m: string, input: unknown) => host.harness.callRpc(m, input) as Promise<Record<string, unknown>>;
  expect(await rpc('settings.update', { tier_metadata_plugins: [ROSTER] })).toMatchObject({ ok: true });
  const hook = host.harness.registrations.hooks['message.dispatch']!;
  const dispatch = (id: string, providerId = 'claude-code', model = 'claude-x') =>
    hook(
      makeMessageDispatchHookContext({
        thread: { id, title: id, parentThreadId: 'lead', originPluginId: ROSTER },
        requestedExecution: { providerId, model, permissionMode: 'auto' },
        parentThreadId: 'lead',
        initiator: 'agent',
      } as never),
    );
  const row = (id: string) =>
    host.bb.storage.database().prepare(`SELECT priority, role, preset, source FROM thread_class WHERE thread_id = ?`).get(id) as
      | { priority: number; role: string; preset: string | null; source: string }
      | undefined;
  const tick = async () => {
    const svc = host.harness.runService('control-loop');
    await new Promise((r) => setTimeout(r, 20));
    svc.controller.abort();
    await svc.done;
  };
  const event = (name: 'thread.idle' | 'thread.archived', id: string) => host.harness.emitThreadEvent(name, { thread: makeThreadResponse({ id, status: 'idle' }) } as never);
  return { host, clock, rpc, metadata, reads, moves, dispatch, row, tick, event };
}

describe('Roster fixtures through the dispatch hook (compat 21-24 + roster)', () => {
  for (const [name, meta] of Object.entries(FIXTURES))
    it(`first dispatch takes priority and preset from ${name}`, async () => {
      const t = await load();
      const defaults = ((await t.rpc('settings.get', null)) as { settings: { default_preset: string } }).settings;
      t.metadata.set('a', { ...meta });
      await t.dispatch('a');
      const r = t.row('a')!;
      expect(r.priority).toBe(meta.priority);
      expect(r.preset).toBe(meta.preset ?? (defaults.default_preset || null));
      expect(r.source).toBe(`metadata from ${ROSTER}`);
      // Contract: Roster's roles (coder, reviewer, ops, pm) are not Optimus roles; they become worker.
      expect(r.role).toBe('worker');
      expect(t.reads.filter((x) => x === `a:${ROSTER}`)).toHaveLength(1);
    });
});

describe('manual overrides survive lane spreading (compat 21-24 + roster)', () => {
  it('a manual P3 is moved by spreading to local Qwen, and stays P3 by hand there and after archive', async () => {
    const t = await load();
    expect(await t.rpc('settings.update', { spread_lanes: 'acp-hermes-agent:custom:qwen4-think, acp-antigravity:gemini-3-pro' })).toMatchObject({ ok: true });
    expect(await t.rpc('policies.upsert', { id: 'antigravity', provider: 'acp-antigravity', model_pattern: '*', quota_provider: 'acp-antigravity', max_concurrent: 4 })).toMatchObject({ ok: true });
    await t.tick(); // reads the accounts
    t.metadata.set('m', { priority: 1, preset: 'smart' });
    await t.rpc('threads.setPriority', { threadId: 'm', priority: 3, reason: 'by hand' });
    const d = await t.dispatch('m');
    expect(d).toMatchObject({ action: 'wait', reason: expect.stringContaining('moved to acp-hermes-agent') });
    expect(t.moves).toEqual([{ threadId: 'm', providerId: 'acp-hermes-agent', model: 'custom:qwen4-think' }]);
    expect(t.row('m')).toMatchObject({ priority: 3, source: 'set by hand', preset: null });
    // Its next start, on the new lane, runs.
    expect(await t.dispatch('m', 'acp-hermes-agent', 'custom:qwen4-think')).toMatchObject({ action: 'proceed' });
    await t.event('thread.archived', 'm');
    expect(t.row('m')).toBeUndefined();
    await t.dispatch('m', 'acp-hermes-agent', 'custom:qwen4-think');
    expect(t.row('m')).toMatchObject({ priority: 3, source: 'set by hand', preset: null });
    expect(t.reads.filter((x) => x.startsWith('m:'))).toEqual([]);
  });

  it('a manual preset keeps its preset (priority from Roster) with spreading on, and after the retention prune', async () => {
    const t = await load();
    expect(await t.rpc('settings.update', { spread_lanes: 'acp-hermes-agent:custom:qwen4-think' })).toMatchObject({ ok: true });
    await t.tick();
    t.metadata.set('p', { priority: 2, preset: 'smart', role: 'coder' });
    await t.rpc('threads.setPreset', { threadId: 'p', preset: 'lightweight' });
    await t.dispatch('p');
    expect(t.row('p')).toMatchObject({ priority: 2, preset: 'lightweight', source: `metadata from ${ROSTER}` });
    await t.event('thread.idle', 'p');
    t.metadata.set('p', { priority: 1, preset: 'super-smart' });
    t.clock.advance(15 * DAY);
    await t.tick();
    expect(t.row('p')).toBeUndefined();
    const before = t.reads.length;
    await t.dispatch('p');
    expect(t.row('p')).toMatchObject({ priority: 2, preset: 'lightweight' });
    expect(t.reads.slice(before)).toEqual([]);
  });

  it('a model picked with Choose model stays, against its preset and after archive', async () => {
    const t = await load();
    expect(await t.rpc('policies.upsert', { id: 'antigravity', provider: 'acp-antigravity', model_pattern: '*', quota_provider: 'acp-antigravity', max_concurrent: 4 })).toMatchObject({ ok: true });
    expect(await t.rpc('presets.upsert', { id: 'smart', lanes: 'acp-hermes-agent:custom:qwen4-think, acp-antigravity:gemini-3-pro' })).toMatchObject({ ok: true });
    await t.tick();
    t.metadata.set('c', { priority: 2, preset: 'smart' });
    await t.dispatch('c');
    expect(t.moves).toEqual([{ threadId: 'c', providerId: 'acp-hermes-agent', model: 'custom:qwen4-think' }]);
    expect(await t.rpc('threads.chooseModel', { threadId: 'c', provider: 'acp-antigravity', model: 'gemini-3-pro' })).toMatchObject({ ok: true });
    expect(t.moves).toHaveLength(2);
    const again = () => t.dispatch('c', 'acp-antigravity', 'gemini-3-pro');
    expect(await again()).toMatchObject({ action: 'proceed' });
    await t.event('thread.archived', 'c');
    t.clock.advance(60_000); // past the gap between starts
    expect(await again()).toMatchObject({ action: 'proceed' });
    expect(t.moves).toHaveLength(2);
    expect(t.row('c')).toMatchObject({ priority: 2, preset: 'smart' });
  });
});

describe('presets.list says which lanes have room for an agent\'s work (rupa, Dec 24)', () => {
  it('a lane over its pace line has no room for agent work, even where a person\'s message could still start', async () => {
    const t = await load();
    await t.tick(); // reads the accounts' use
    const { presets } = (await t.rpc('presets.list', null)) as { presets: { id: string; lanes_detail: { lane: { provider: string }; room: boolean; room_agent: boolean }[] }[] };
    const lanes = presets.flatMap((p) => p.lanes_detail);
    expect(lanes.length).toBeGreaterThan(0);
    const codex = lanes.filter((l) => l.lane.provider === 'codex');
    expect(codex.length).toBeGreaterThan(0);
    expect(codex.every((l) => !l.room_agent)).toBe(true); // codex is at 95% of its week on day 3
  });
});
