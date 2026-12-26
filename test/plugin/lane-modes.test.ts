// presets.list with a mode request: each lane says which mode to enqueue with, and the preset names a pick or a reason to wait.
import { createFakePluginHost } from '@cloudroom-dev/plugin-sdk/testing';
import { describe, expect, it } from 'vitest';
import { createPlugin } from '../../server.js';
import { FakeClock } from '../helpers.js';
import { TEST_POLICIES } from '../fixtures/example-policies.js';

const ALL = ['accept-edits', 'auto', 'full'];
const MODES: Record<string, string[]> = { 'acp-opencode': ['full'], 'acp-opencode-rupa': ['accept-edits', 'full'], 'claude-code': ['accept-edits', 'auto', 'full'] };

type Lane = { lane: { provider: string }; modes: string[] | null; start?: { mode: string | null; ok: boolean; why: string | null } };
type Preset = { id: string; pick?: { lane: { provider: string; model: string }; mode: string | null } | null; wait?: string | null; lanes_detail: Lane[] };
type Row = { presets: Preset[] };

async function load() {
  const clock = new FakeClock();
  const host = createFakePluginHost({
    pluginId: 'usage-governor',
    sdk: {
      threads: { get: () => ({}), list: () => [], update: () => ({ ok: true }), stop: () => ({ ok: true }), send: () => ({ ok: true }), events: { list: () => [] }, getPluginMetadata: () => ({}) } as never,
      providers: {
        list: () => Object.entries(MODES).map(([id, permissionModes]) => ({ id, displayName: id, capabilities: { permissionModes } })),
        models: ({ providerId }: { providerId: string }) => ({
          providers: [{ id: providerId, available: true, capabilities: { permissionModes: MODES[providerId] } }],
          models: [{ model: providerId === 'claude-code' ? 'claude-haiku-5-5' : 'opencode/hy4-flash-free', isDefault: true }],
          selectedOnlyModels: [],
          modelLoadError: null,
        }),
      } as never,
      system: { providerStates: () => ({ providers: Object.keys(MODES).map((providerId) => ({ providerId, status: 'ready' })) }), usageLimits: () => ({}) } as never,
    },
  });
  await createPlugin({ clock, complete: null, seedPolicies: TEST_POLICIES, hostRoom: null })(host.bb);
  const rpc = (m: string, input: unknown) => host.harness.callRpc(m, input) as Promise<never>;
  const tick = async () => {
    const svc = host.harness.runService('control-loop');
    await new Promise((r) => setTimeout(r, 20));
    svc.controller.abort();
    await svc.done;
  };
  await tick();
  // A Lightweight preset with Full-only and mixed free lanes, then the paid lane.
  await rpc('presets.upsert', { id: 'lightweight', name: 'Lightweight', description: '', lanes: 'acp-opencode:opencode/hy4-flash-free, acp-opencode-rupa:opencode/hy4-flash-free, claude-code:claude-haiku-5-5', effort: 'low', needs: '', step_down: null });
  const list = async (req: unknown): Promise<Preset> => ((await rpc('presets.list', req)) as Row).presets.find((p) => p.id === 'lightweight')!;
  return { list };
}

describe('presets.list with a mode request', () => {
  it('without a request nothing changes except each lane reporting its harness modes', async () => {
    const { list } = await load();
    const p = await list(null);
    expect(p.pick).toBeUndefined();
    expect(p.lanes_detail.map((l: Lane) => l.modes)).toEqual([['full'], ['accept-edits', 'full'], ['accept-edits', 'auto', 'full']]);
    expect(p.lanes_detail[0]!.start).toBeUndefined();
  });

  it('flexible under a Full parent starts on the Full-only free lane in Full, ahead of the paid lane', async () => {
    const { list } = await load();
    const p = await list({ mode: 'flexible', parentMode: 'full', launcherModes: ALL });
    expect(p.pick).toEqual({ lane: { provider: 'acp-opencode', model: 'opencode/hy4-flash-free' }, mode: 'full' });
    expect(p.wait).toBeNull();
  });

  it('flexible under an Auto parent skips Full-only lanes, uses accept-edits on the mixed lane', async () => {
    const { list } = await load();
    const p = await list({ mode: 'flexible', parentMode: 'auto', launcherModes: ALL });
    expect(p.lanes_detail[0]!.start).toMatchObject({ mode: null, ok: false, why: expect.stringContaining('parent (auto)') });
    expect(p.pick).toEqual({ lane: { provider: 'acp-opencode-rupa', model: 'opencode/hy4-flash-free' }, mode: 'accept-edits' });
  });

  it('an explicit Auto request keeps Auto: only the Auto-capable lane qualifies', async () => {
    const { list } = await load();
    const p = await list({ mode: 'auto', parentMode: 'full', launcherModes: ALL });
    expect(p.pick).toEqual({ lane: { provider: 'claude-code', model: 'claude-haiku-5-5' }, mode: 'auto' });
    expect(p.lanes_detail[0]!.start!.why).toMatch(/does not support auto/);
  });

  it('a flexible request with no launcher list never gets Full, and an old caller still gets the plain list', async () => {
    const { list } = await load();
    const p = await list({ mode: 'flexible', parentMode: 'full' });
    expect(p.lanes_detail[0]!.start).toMatchObject({ mode: null, ok: false });
    expect(p.pick?.mode).toBe('accept-edits');
    expect((await list(null)).lanes_detail).toHaveLength(3);
  });

  it('a launcher allowing only Auto leaves nothing but the paid lane; none at all gives a reason to wait', async () => {
    const { list } = await load();
    expect((await list({ mode: 'flexible', parentMode: 'full', launcherModes: ['auto'] })).pick!.lane.provider).toBe('claude-code');
    const none = await list({ mode: 'full', parentMode: 'accept-edits' });
    expect(none.pick).toBeNull();
    expect(none.wait).toMatch(/No lane can start now.*parent \(accept-edits\)/);
  });
});
