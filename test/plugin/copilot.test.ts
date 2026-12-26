// GitHub Copilot ACP through the real message.dispatch hook, from the sanitized facts in
// test/fixtures/copilot-facts.json: listed on rupa (model 'auto', which Cloudroom lists twice) and
// not on minibox (its CLI isn't installed: 'Could not verify', never 'absent'); permission modes
// accept-edits and full only, so an auto-mode thread is never routed to it.
import { createFakePluginHost, makeHostResponse, makeMessageDispatchHookContext, makeThreadResponse } from '@cloudroom-dev/plugin-sdk/testing';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createPlugin } from '../../server.js';
import { FakeClock } from '../helpers.js';
import { TEST_POLICIES } from '../fixtures/example-policies.js';

const FACTS = JSON.parse(readFileSync(new URL('../fixtures/copilot-facts.json', import.meta.url), 'utf8')) as {
  provider: { id: string; capabilities: Record<string, unknown> };
  machines: Record<'rupa' | 'minibox', { hostId: string; models: { model: string }[]; error: { code: string; detail: string } | null }>;
};
const RUPA = FACTS.machines.rupa.hostId;
const MACMINI = FACTS.machines.minibox.hostId;
const DAY = 86_400_000;
const ALL = ['accept-edits', 'auto', 'full'];
const CP = FACTS.provider.id;
const nextMonth = (t: number) => {
  const d = new Date(t);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)).toISOString();
};

async function load(o: { preset?: string; spread?: string; usage?: boolean | 'error'; policyQuota?: boolean; source?: 'free' | null; codexUsed?: number } = {}) {
  const clock = new FakeClock();
  const reset = clock.t + 4.5 * DAY;
  const moves: { threadId: string; providerId: string; model: string }[] = [];
  // 'error': read once, then it fails.
  let failing = false;
  const week = (used: number) => ({ status: 'ok', accountEmail: null, planLabel: null, windows: [{ label: '7d', usedPercent: used, resetsAt: new Date(reset).toISOString() }] });
  const models = (providerId: string, hostId?: string) => {
    if (providerId === CP) {
      const m = Object.values(FACTS.machines).find((x) => x.hostId === hostId);
      if (!m || m.error) return { providers: [], models: [], selectedOnlyModels: [], modelLoadError: m?.error ? { providerId, code: m.error.code, detail: m.error.detail } : { providerId, code: 'failed' } };
      return { providers: [{ id: CP, available: true, capabilities: FACTS.provider.capabilities }], models: m.models.map((x) => ({ ...x, isDefault: true })), selectedOnlyModels: [], modelLoadError: null };
    }
    const list: Record<string, string[]> = { 'claude-code': ['claude-sonnet-5-5'], codex: ['gpt-6-astra'] };
    return { providers: [{ id: providerId, available: true, capabilities: { permissionModes: ALL, modelCatalogScope: 'host' } }], models: (list[providerId] ?? []).map((model) => ({ model, isDefault: true })), selectedOnlyModels: [], modelLoadError: null };
  };
  const host = createFakePluginHost({
    pluginId: 'usage-governor',
    sdk: {
      threads: {
        getPluginMetadata: () => ({}),
        get: ({ threadId }: { threadId: string }) => ({ ...makeThreadResponse({ id: threadId, status: 'idle' }), projectId: 'p' }),
        update: (a: { threadId: string; providerId: string; model: string }) => {
          moves.push({ threadId: a.threadId, providerId: a.providerId, model: a.model });
          return { ok: true };
        },
        stop: () => ({ ok: true }),
        send: () => ({ ok: true }),
        list: () => [],
        events: { list: () => [] },
      } as never,
      hosts: { list: async () => [makeHostResponse({ id: RUPA, name: 'rupa' }), makeHostResponse({ id: MACMINI, name: 'minibox' })] } as never,
      providers: {
        models: ({ providerId, hostId }: { providerId: string; hostId?: string }) => models(providerId, hostId),
        list: () => [{ id: 'claude-code', displayName: 'Claude Code' }, { id: 'codex', displayName: 'Codex' }, { id: CP, displayName: 'GitHub Copilot' }],
      } as never,
      system: {
        providerStates: () => ({ providers: ['claude-code', 'codex', CP].map((providerId) => ({ providerId, status: 'ready' })) }),
        // Claude over its pace line and Codex nearly full: held agent work looks for another lane.
        usageLimits: () => ({
          'claude-code': week(40),
          codex: week(o.codexUsed ?? 95),
          // Copilot's one monthly window, resetting at the first second of next month.
          ...(o.usage === 'error' && failing ? { [CP]: { status: 'error', message: 'usage endpoint failed' } } : o.usage ? { [CP]: { status: 'ok', accountEmail: null, planLabel: null, windows: [{ label: 'Chat messages', usedPercent: 2.9, resetsAt: nextMonth(clock.t) }] } } : {}),
        }),
      } as never,
    },
  });
  await createPlugin({ clock, complete: null, seedPolicies: TEST_POLICIES, hostRoom: null })(host.bb);
  const rpc = (m: string, input: unknown) => host.harness.callRpc(m, input) as Promise<Record<string, unknown>>;
  // The owner's setting: Copilot's models are free (change #24), left as it is.
  if (o.source !== null) expect(await rpc('changes.apply', { title: 'copilot free', ops: [{ kind: 'source', id: CP, sourceKind: 'free' }] })).toMatchObject({ ok: true });
  if (o.spread) expect(await rpc('settings.update', { spread_lanes: o.spread })).toMatchObject({ ok: true });
  if (o.policyQuota) expect(await rpc('policies.upsert', { id: 'auto-acp-gh-copilot', provider: CP, model_pattern: '*', quota_provider: CP })).toMatchObject({ ok: true });
  if (o.preset) expect(await rpc('presets.upsert', { id: 'cp', name: 'Copilot first', lanes: o.preset })).toMatchObject({ ok: true });
  const tick = async () => {
    const svc = host.harness.runService('control-loop');
    await new Promise((r) => setTimeout(r, 20));
    svc.controller.abort();
    await svc.done;
  };
  await tick();
  const hook = host.harness.registrations.hooks['message.dispatch']!;
  const dispatch = (id: string, hostId: string, mode: 'accept-edits' | 'auto' | 'full') =>
    hook(
      makeMessageDispatchHookContext({
        thread: { id, title: id, parentThreadId: 'lead', originPluginId: null },
        requestedExecution: { providerId: 'claude-code', model: 'claude-sonnet-5-5', permissionMode: mode },
        parentThreadId: 'lead',
        initiator: 'agent',
        host: makeHostResponse({ id: hostId }),
      } as never),
    );
  // A thread seen on each machine first, so the next read covers that machine's accounts.
  for (const [id, h] of [['seen-r', RUPA], ['seen-m', MACMINI]] as const) {
    await dispatch(id, h, 'full');
    await host.harness.emitThreadEvent('thread.idle', { thread: makeThreadResponse({ id, status: 'idle' }) } as never);
  }
  clock.advance(10 * 60_000);
  await tick();
  if (o.usage === 'error') {
    failing = true;
    clock.advance(30 * 60_000);
    await tick();
  }
  moves.length = 0;
  const events = (kind: string) =>
    (host.bb.storage.database().prepare(`SELECT thread_id, detail FROM governor_events WHERE kind = ? ORDER BY id`).all(kind) as { thread_id: string; detail: string }[]);
  return { rpc, dispatch, moves, events, host };
}

describe('Copilot as a preset lane', () => {
  const lanes = `${CP}:auto, codex:gpt-6-astra`;
  it('takes accept-edits work on rupa, where it is listed', async () => {
    const t = await load({ preset: lanes });
    await t.rpc('threads.setPreset', { threadId: 'r', preset: 'cp' });
    await t.dispatch('r', RUPA, 'accept-edits');
    expect(t.moves).toEqual([{ threadId: 'r', providerId: CP, model: 'auto' }]);
  });

  it("is 'Could not verify' on minibox, where its CLI isn't installed, and the thread goes to the next lane that has room", async () => {
    const t = await load({ preset: lanes, codexUsed: 30 });
    await t.rpc('threads.setPreset', { threadId: 'm', preset: 'cp' });
    await t.dispatch('m', MACMINI, 'accept-edits');
    expect(t.moves).toEqual([{ threadId: 'm', providerId: 'codex', model: 'gpt-6-astra' }]);
    const e = (await t.rpc('threads.explain', { threadId: 'm' })) as { preset: { lanes: { lane: { provider: string }; usable: boolean; why: string | null }[] } };
    expect(e.preset.lanes.find((l) => l.lane.provider === CP)).toMatchObject({ usable: false, why: 'Could not verify availability on this thread’s machine' });
  });

  it('never takes an auto-mode thread', async () => {
    const t = await load({ preset: lanes, codexUsed: 30 }); // codex has room, so the thread goes there; a full codex would be skipped
    await t.rpc('threads.setPreset', { threadId: 'a', preset: 'cp' });
    await t.dispatch('a', RUPA, 'auto');
    expect(t.moves).toEqual([{ threadId: 'a', providerId: 'codex', model: 'gpt-6-astra' }]);
    const e = (await t.rpc('threads.explain', { threadId: 'a' })) as { preset: { lanes: { lane: { provider: string }; why: string | null }[] } };
    expect(e.preset.lanes.find((l) => l.lane.provider === CP)!.why).toBe('its harness does not support auto permission');
  });
});

describe('Copilot as a spread lane', () => {
  it('takes held accept-edits work on rupa, is unverified on minibox, and never takes auto', async () => {
    const t = await load({ spread: `${CP}:auto` });
    await t.dispatch('r', RUPA, 'accept-edits');
    expect(t.moves).toEqual([{ threadId: 'r', providerId: CP, model: 'auto' }]);
    await t.dispatch('m', MACMINI, 'accept-edits');
    await t.dispatch('a', RUPA, 'auto');
    expect(t.moves).toHaveLength(1);
    const noLane = (id: string) => t.events('no_lane').find((e) => e.thread_id === id)!.detail;
    expect(noLane('m')).toMatch(/acp-gh-copilot \(auto\): its model list could not be read on this thread’s machine/);
    expect(noLane('a')).toMatch(/acp-gh-copilot \(auto\): its harness does not support auto permission/);
  });
});

describe('Copilot listed twice by Cloudroom', () => {
  it('is one model on rupa, in the machine catalog and in Choose model', async () => {
    const t = await load();
    const m = ((await t.rpc('machines.catalog', {})) as { machines: { id: string; providers: { id: string; models: { model: string }[] }[] }[] }).machines.find((x) => x.id === RUPA)!;
    expect(m.providers.find((p) => p.id === CP)!.models.map((x) => x.model)).toEqual(['auto']);
    await t.dispatch('c', RUPA, 'accept-edits');
    const r = (await t.rpc('threads.modelChoices', { threadId: 'c' })) as { choices: { provider: string; model: string }[] };
    expect(r.choices.filter((c) => c.provider === CP)).toHaveLength(1);
  });
});

describe("the Copilot lane status (the owner's configuration: source free, automatic policy)", () => {
  const lane = (status: string) => status.slice(status.search(/^auto-acp-gh-copilot /m)).split(/\n(?=\S)/)[0]!;
  const statusOf = async (t: Awaited<ReturnType<typeof load>>) => lane((await t.host.harness.runCli(['status'])).stdout ?? '');

  it('with the monthly reading: metered by the account, the source shown, no claim it runs only when picked', async () => {
    const t = await load({ usage: true });
    const status = await statusOf(t);
    console.log(`STATUS owner config, reading 2.9%:\n${status}`);
    expect(status.split('\n')[0]).toBe('auto-acp-gh-copilot (acp-gh-copilot / *) · added automatically · source free (set by you)');
    expect(status).toMatch(/^ {2}budget {3}account usage 2\.9% \(Chat messages 3% used\)$/m);
    const snap = JSON.parse((await t.host.harness.runCli(['status', '--json'])).stdout ?? '{}') as { policies: { policy: { id: string }; source: unknown; routable: boolean }[] };
    expect(snap.policies.find((p) => p.policy.id === 'auto-acp-gh-copilot')).toMatchObject({ source: { id: CP, kind: 'free', setBy: 'you' }, routable: true });
  });

  it("when the reading can't be read: the fallback names Optimus's own token cap, its size and window", async () => {
    const t = await load({ usage: 'error' });
    const status = await statusOf(t);
    console.log(`STATUS owner config, reading unavailable:\n${status}`);
    expect(status).toMatch(/^ {2}budget {3}0\/20\.00M tokens \(0\.0%\) per 18000s · .*account usage (unavailable \(usage endpoint failed\)|last read \d+ min ago); nothing running is stopped, and new work follows Optimus's own token cap of 20\.00M per 5 h, not GitHub Copilot's$/m);
  });

  it('control: with the source unknown and no reading, the old header stays', async () => {
    const t = await load({ source: null });
    expect((await statusOf(t)).split('\n')[0]).toBe('auto-acp-gh-copilot (acp-gh-copilot / *) · added automatically · account unknown: runs only when picked, never a fallback');
  });

  it('policy quota_provider set: metered by the real monthly reading', async () => {
    const t = await load({ usage: true, policyQuota: true });
    const status = await statusOf(t);
    expect(status).toMatch(/budget +account usage 2\.9%/);
    expect(status).not.toMatch(/refused reading/);
  });
});
