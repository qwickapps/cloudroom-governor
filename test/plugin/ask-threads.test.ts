// #34: Ask finds the thread a person names, idle ones too, by its exact or normalised name (case,
// hyphens, spacing) across every thread they can see; asks which one when a name fits several (an
// archived match is listed, never offered); shows the thread's actual model against its configured
// and requested settings, warning when a preset would end a model picked by hand; proposes priority
// and preset as ONE change; and reads the saved values back on Apply. Sanitized fixture: made-up
// titles and ids (the case is design/case-wall-e-lead.md).
import { createFakePluginHost, makeMessageDispatchHookContext, makeThreadResponse } from '@cloudroom-dev/plugin-sdk/testing';
import { describe, expect, it } from 'vitest';
import { createPlugin } from '../../server.js';
import type { Complete } from '../../src/core/ask.js';
import { FakeClock } from '../helpers.js';
import { TEST_POLICIES } from '../fixtures/example-policies.js';

const LEAD = 'thr_lead01';
const SWEEP = 'thr_sweep2';
const OLD = 'thr_old003';

async function load(o: { complete?: 'propose' | 'reply' | null } = {}) {
  const prompts: string[] = [];
  const complete: Complete | null =
    o.complete === null
      ? null
      : async (a) => {
          prompts.push(a.prompt);
          if (o.complete === 'reply') return { reply: 'It is idle.', threadId: LEAD, change: null };
          return {
            reply: 'Smart and Normal for Wall E Lead, in one change.',
            threadId: LEAD,
            change: {
              title: 'Wall E Lead: Smart, Normal',
              tradeoff: 'Its next start leaves the model picked by hand.',
              ops: [
                { kind: 'threadPriority', json: JSON.stringify({ threadId: LEAD, priority: 1, reason: 'Asked in Ask' }) },
                { kind: 'threadPreset', json: JSON.stringify({ threadId: LEAD, preset: 'smart' }) },
              ],
            },
          };
        };
  const live = [
    { ...makeThreadResponse({ id: LEAD, title: 'Wall E Lead', status: 'idle' }), providerId: 'opencode', model: 'qwen3-coder-30b', lastActivityAt: 30 },
    { ...makeThreadResponse({ id: SWEEP, title: 'Wall-E review sweep', status: 'idle' }), providerId: 'codex', model: 'gpt-6-astra', lastActivityAt: 20 },
    ...Array.from({ length: 40 }, (_, i) => ({ ...makeThreadResponse({ id: `busy${i}`, title: `Busy task ${i}`, status: 'active' }), lastActivityAt: 10 })),
  ];
  const archived = [{ ...makeThreadResponse({ id: OLD, title: 'Wall E Lead (old)', status: 'idle' }), archivedAt: 1 }];
  const host = createFakePluginHost({
    pluginId: 'usage-governor',
    sdk: {
      threads: {
        getPluginMetadata: () => ({}),
        get: ({ threadId }: { threadId: string }) => ({ ...makeThreadResponse({ id: threadId, status: 'idle' }), projectId: 'p' }),
        update: () => ({ ok: true }),
        list: ({ archived: a, offset }: { archived?: boolean; offset?: number }) => ((offset ?? 0) > 0 ? [] : a ? archived : live),
        events: { list: () => [] },
      } as never,
      providers: { list: () => [], models: () => ({ models: [] }) } as never,
      system: { providerStates: () => ({ providers: ['opencode', 'codex'].map((providerId) => ({ providerId, status: 'ready' })) }), usageLimits: () => ({}) } as never,
    },
  });
  await createPlugin({ clock: new FakeClock(), complete, seedPolicies: TEST_POLICIES })(host.bb);
  // Wall E Lead ran once, in full permission, on a model picked by hand; it is idle now.
  const hook = host.harness.registrations.hooks['message.dispatch']!;
  await hook(
    makeMessageDispatchHookContext({
      thread: { id: LEAD, title: 'Wall E Lead', parentThreadId: null, originPluginId: null },
      requestedExecution: { providerId: 'opencode', model: 'qwen3-coder-30b', permissionMode: 'full' },
      executionSources: { providerId: 'explicit', model: 'explicit' },
    } as never),
  );
  await host.harness.emitThreadEvent('thread.idle', { thread: makeThreadResponse({ id: LEAD, status: 'idle' }) } as never);
  const rpc = (m: string, input: unknown) => host.harness.callRpc(m, input) as Promise<Record<string, unknown>>;
  return { rpc, prompts };
}

type Target = { threadId: string; title: string; actual: { model: string | null; permissionMode: string | null }; configured: { priority: string | null; preset: string | null; pinned: boolean }; requested: { priority: string | null; preset: string | null }; warnings: string[] };

describe('Ask finds threads by name, idle ones too (#34)', () => {
  it('resolves an idle thread by its exact name and gives the model its record', async () => {
    const t = await load();
    await t.rpc('ask', { text: 'Set Wall E Lead to the Smart preset and Normal priority' });
    const p = t.prompts[0]!;
    expect(p).toMatch(new RegExp(`${LEAD} "Wall E Lead": idle`));
    expect(p).toMatch(/model picked by hand/);
    expect(p).toMatch(/full permission/);
  });

  it('resolves by a normalised name: case, hyphens and spacing ignored', async () => {
    for (const text of ['set wall-e lead to smart', 'Make WALL  E   LEAD normal priority', 'what is wall_e lead doing?']) {
      const t = await load({ complete: 'reply' });
      await t.rpc('ask', { text });
      expect(t.prompts[0]).toMatch(new RegExp(`Threads the person named[\\s\\S]*${LEAD}`));
    }
  });

  it('lists idle threads it can see, not only running and waiting ones', async () => {
    const t = await load({ complete: 'reply' });
    await t.rpc('ask', { text: 'Which threads are idle?' });
    expect(t.prompts[0]).toMatch(/Other threads you can see[\s\S]*Wall-E review sweep/);
  });

  it('asks which one when a name fits several, lists an archived match apart, and never guesses', async () => {
    const t = await load();
    const a = (await t.rpc('ask', { text: 'What is Wall E doing?' })) as { reply: string; change: unknown; choices: { threadId: string; title: string }[]; archived: string[] };
    expect(t.prompts).toHaveLength(0);
    expect(a.change).toBeNull();
    expect(a.reply).toMatch(/Which one/);
    expect(a.choices.map((c) => c.threadId).sort()).toEqual([LEAD, SWEEP].sort());
    expect(a.archived).toEqual(['Wall E Lead (old)']);
    // A pick resolves it.
    await t.rpc('ask', { text: 'What is Wall E doing?', pickedId: SWEEP });
    expect(t.prompts[0]).toMatch(new RegExp(`Threads the person named[\\s\\S]*${SWEEP}`));
  });

  it('with no model, answers from the record instead of saying it does not exist', async () => {
    const t = await load({ complete: null });
    const a = (await t.rpc('ask', { text: 'What is going on with Wall E Lead?' })) as { reply: string; threadId: string | null };
    expect(a.threadId).toBe(LEAD);
    expect(a.reply).toMatch(/Wall E Lead/);
    expect(a.reply).toMatch(/idle/i);
    expect(a.reply).not.toMatch(/does not exist|can't find|couldn't find/i);
  });
});

describe('Ask shows actual, configured and requested, then applies once with a readback (#34)', () => {
  it('proposes priority and preset as one change, with the comparison and the hand-pick warning', async () => {
    const t = await load();
    const a = (await t.rpc('ask', { text: 'Set Wall E Lead to the Smart preset and Normal priority' })) as { change: { id: number; ops: { kind: string }[] } | null; targets: Target[] };
    expect(a.change?.ops.map((o) => o.kind).sort()).toEqual(['threadPreset', 'threadPriority']);
    expect(a.targets).toHaveLength(1);
    const x = a.targets[0]!;
    expect(x).toMatchObject({ threadId: LEAD, title: 'Wall E Lead', actual: { model: 'opencode:qwen3-coder-30b', permissionMode: 'full' }, configured: { preset: null, pinned: true }, requested: { priority: 'Normal', preset: 'Smart' } });
    expect(x.warnings.join(' ')).toMatch(/picked by hand/);
  });

  it('reads the saved priority and preset back after Apply', async () => {
    const t = await load();
    const a = (await t.rpc('ask', { text: 'Set Wall E Lead to the Smart preset and Normal priority' })) as { change: { id: number } };
    const r = (await t.rpc('changes.apply', { id: a.change.id })) as { ok: boolean; readback: { threadId: string; title: string; priority: string | null; preset: string | null }[] };
    expect(r.ok).toBe(true);
    expect(r.readback).toEqual([{ threadId: LEAD, title: 'Wall E Lead', priority: 'Normal', preset: 'Smart' }]);
  });
});
