// Live bug: Cloudroom fails a message whose message.dispatch 'wait' reason is over 200 characters.
// A pace-line hold on a long-named account and policy gives one. Every wait reason Optimus returns
// is at most 200 characters; the full reason stays in the waiter row, the log and threads.explain.
import { createFakePluginHost, makeMessageDispatchHookContext, makeThreadResponse } from '@cloudroom-dev/plugin-sdk/testing';
import { describe, expect, it } from 'vitest';
import { createPlugin } from '../../server.js';
import { FakeClock } from '../helpers.js';
import { TEST_POLICIES } from '../fixtures/example-policies.js';

const DAY = 86_400_000;

async function load() {
  const clock = new FakeClock();
  const reset = clock.t + 4.5 * DAY;
  const host = createFakePluginHost({
    pluginId: 'usage-governor',
    sdk: {
      threads: { getPluginMetadata: () => ({}), get: ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, status: 'idle' }), stop: () => ({ ok: true }), send: () => ({ ok: true }), list: () => [], events: { list: () => [] } } as never,
      providers: { list: () => [], models: () => ({ models: [] }) } as never,
      system: {
        providerStates: () => ({ providers: [{ providerId: 'claude-code', status: 'ready' }] }),
        usageLimits: () => ({
          'claude-code': {
            status: 'ok',
            accountEmail: 'engineering-shared-subscription-account@example-company.com',
            planLabel: null,
            windows: [{ label: '7d', usedPercent: 40, resetsAt: new Date(reset).toISOString() }],
          },
        }),
      } as never,
    },
  });
  await createPlugin({ clock, complete: null, seedPolicies: TEST_POLICIES, hostRoom: null })(host.bb);
  const rpc = (m: string, input: unknown) => host.harness.callRpc(m, input) as Promise<Record<string, unknown>>;
  expect(await rpc('policies.upsert', { id: 'claude-code', display_name: 'Claude Code Max subscription (shared engineering team account)', provider: 'claude-code', model_pattern: '*', quota_provider: 'claude-code' })).toMatchObject({ ok: true });
  const svc = host.harness.runService('control-loop');
  await new Promise((r) => setTimeout(r, 20));
  svc.controller.abort();
  await svc.done;
  const hook = host.harness.registrations.hooks['message.dispatch']!;
  const dispatch = (id: string) =>
    hook(
      makeMessageDispatchHookContext({
        thread: { id, title: id, parentThreadId: 'lead', originPluginId: null },
        requestedExecution: { providerId: 'claude-code', model: 'claude-sonnet-5-5' },
        parentThreadId: 'lead',
        initiator: 'agent',
      } as never),
    );
  return { rpc, dispatch, host };
}

describe('wait reasons fit Cloudroom (at most 200 characters)', () => {
  it('clips a long pace-line hold to 200, and keeps the full reason in explain and the log', async () => {
    const t = await load();
    const d = (await t.dispatch('w')) as { action: string; reason?: string };
    expect(d.action).toBe('wait');
    const explain = (await t.rpc('threads.explain', { threadId: 'w' })) as { waiting: { reason: string } | null };
    const full = explain.waiting!.reason;
    // The case of the live bug: the full reason, with the Optimus prefix, is over 200.
    expect(`Optimus: ${full}`.length).toBeGreaterThan(200);
    expect(d.reason!.length).toBeLessThanOrEqual(200);
    expect(d.reason).toMatch(/^Optimus: /);
    expect(d.reason!.endsWith('…')).toBe(true);
    const logs = (await t.rpc('logs.query', { groups: ['waits'] })) as { events?: { detail: string }[]; rows?: { detail: string }[] };
    const details = (logs.events ?? logs.rows ?? []).map((e) => e.detail);
    expect(details.some((x) => x === full)).toBe(true);
  });
});

describe('clipReason', () => {
  it('keeps a reason of 200 or less, and cuts a longer one to 200 at a word, ending in …', async () => {
    const { clipReason } = await import('../../src/core/governor.js');
    const at200 = 'x'.repeat(200);
    expect(clipReason(at200)).toBe(at200);
    const words = Array.from({ length: 60 }, (_, i) => `word${i}`).join(' ');
    const c = clipReason(words);
    expect(c.length).toBeLessThanOrEqual(200);
    expect(c.endsWith('…')).toBe(true);
    expect(words.startsWith(c.slice(0, -1))).toBe(true);
    expect(c.slice(0, -1).endsWith(' ')).toBe(false);
    // No space to cut at, and characters outside the basic plane (2 in a string's length), still fit, unsplit.
    expect(clipReason('é'.repeat(300)).length).toBe(200);
    const emoji = clipReason('🙂'.repeat(300));
    expect(emoji.length).toBeLessThanOrEqual(200);
    expect(emoji).toBe(`${'🙂'.repeat(99)}…`);
  });
});
