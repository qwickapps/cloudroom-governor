// Two different unstarted messages (models A and B) and then an explicit pick of C, through the real plugin (server.ts hook and event handler) in the SDK's fake host.
// A fixture, not a live queue: the dispatch contexts are SDK-shaped (makeMessageDispatchHookContext, including queuedMessage.id) and the cancel is the SDK's
// message.cancelled event. Neither stale message may start; fresh work starts exactly once.
import { createFakePluginHost, makeMessageDispatchHookContext, makeThreadResponse } from '@cloudroom-dev/plugin-sdk/testing';
import { describe, expect, it } from 'vitest';
import { createPlugin } from '../../server.js';
import { FakeClock } from '../helpers.js';
import { TEST_POLICIES } from '../fixtures/example-policies.js';

const [A, B, C] = ['qwen-a', 'qwen-b', 'qwen-c'];

async function plugin() {
  const clock = new FakeClock();
  const idle = new Set<string>();
  const host = createFakePluginHost({
    pluginId: 'usage-governor',
    sdk: {
      threads: {
        get: ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, status: idle.has(threadId) ? 'idle' : 'active', providerId: 'pi' }),
        stop: () => ({ ok: true }),
        send: () => ({ ok: true }),
        getPluginMetadata: () => ({}),
        events: { list: () => [] },
        update: () => ({ ok: true }),
      } as never,
      providers: { models: () => ({ models: [] }) } as never,
      system: { usageLimits: () => ({}), providerStates: () => ({ providers: [{ providerId: 'pi', status: 'ready' }] }) } as never,
    },
  });
  await createPlugin({ clock, seedPolicies: TEST_POLICIES })(host.bb);
  const hook = host.harness.registrations.hooks['message.dispatch']!;
  const started: string[] = [];
  /** One dispatch of a queued message: `explicit` is the person's own pick sent with the message. */
  const dispatch = async (threadId: string, messageId: string, model: string, explicit = false) => {
    clock.advance(3_000); // past the launch pacing
    const d = await hook(
      makeMessageDispatchHookContext({
        attempt: 'start-turn',
        thread: { id: threadId, title: threadId, parentThreadId: 'lead', originPluginId: null },
        requestedExecution: { providerId: 'pi', model },
        executionSources: { providerId: explicit ? 'explicit' : null, model: explicit ? 'explicit' : null, reasoningLevel: null, serviceTier: null, permissionMode: null },
        initiator: explicit ? 'user' : 'agent',
        fromComposer: explicit,
        parentThreadId: 'lead',
        queuedMessage: { id: messageId },
      } as never),
    );
    if (d.action === 'proceed') started.push(`${threadId}:${messageId}:${model}`);
    return d;
  };
  const end = async (threadId: string) => {
    idle.add(threadId);
    await host.harness.emitThreadEvent('thread.idle', { thread: makeThreadResponse({ id: threadId, status: 'idle' }) } as never);
  };
  const cancel = (threadId: string, id: string, model: string) =>
    host.harness.emitThreadEvent('message.cancelled', { entry: { id, threadId, model, waitingOn: { kind: 'plugin', pluginId: 'usage-governor' } } } as never);
  return { clock, dispatch, end, cancel, started };
}
const why = (d: { action: string; reason?: string }) => (d.action === 'wait' ? (d.reason ?? '') : 'proceed');

/** The Local Qwen pool has three shared slots: fill them, so the thread's own messages are all unstarted. */
async function full(p: Awaited<ReturnType<typeof plugin>>) {
  for (const f of ['f1', 'f2', 'f3']) expect((await p.dispatch(f, `m-${f}`, A)).action).toBe('proceed');
}

describe.each([
  ['A then B', [A, B]],
  ['B then A', [B, A]],
] as const)('two unstarted messages (%s) and an explicit pick of C', (_n, order) => {
  it('neither stale message ever starts, in either replay order, after the pool frees and after intervening traffic; fresh work starts once', async () => {
    const p = await plugin();
    await full(p);
    for (const m of order) expect(why(await p.dispatch('wi', `q-${m}`, m))).toMatch(/slot|capacity|full|busy|waiting/i); // held for room, unstarted
    expect(why(await p.dispatch('wi', 'q-pick', C, true))).not.toBe('proceed'); // the person picks C: held for room too, but the pick is registered
    for (const replay of [[A, B], [B, A]]) for (const m of replay) expect(why(await p.dispatch('wi', `q-${m}`, m))).toMatch(/by a pick/);
    for (const f of ['f1', 'f2', 'f3']) await p.end(f); // room frees up
    for (const replay of [[A, B], [B, A]]) for (const m of replay) expect(why(await p.dispatch('wi', `q-${m}`, m))).toMatch(/by a pick/);
    expect(p.started.filter((s) => s.startsWith('wi:'))).toEqual([]);
    // The pick itself starts, once; then a fresh message on C (a new queued id) rides or starts its own turn without a second lease for the same message.
    expect((await p.dispatch('wi', 'q-pick', C, true)).action).toBe('proceed');
    await p.end('wi');
    expect((await p.dispatch('wi', 'q-fresh-c', C)).action).toBe('proceed');
    expect(p.started.filter((s) => s.startsWith('wi:'))).toEqual([`wi:q-pick:${C}`, `wi:q-fresh-c:${C}`]);
    await p.end('wi');
    for (const m of order) expect(why(await p.dispatch('wi', `q-${m}`, m))).toMatch(/by a pick/); // still held after all that
  });

  it('cancelling just one releases only it: the other stays held; a new message for the cancelled model is a new request', async () => {
    const p = await plugin();
    await full(p);
    for (const m of order) await p.dispatch('wi', `q-${m}`, m);
    await p.dispatch('wi', 'q-pick', C, true);
    for (const f of ['f1', 'f2', 'f3']) await p.end(f);
    await p.cancel('wi', `q-${A}`, A);
    expect(why(await p.dispatch('wi', `q-${B}`, B))).toMatch(/by a pick/);
    await p.cancel('wi', 'an-id-we-never-saw', B); // not ours, and a model alone is not an identity: B stays held
    expect(why(await p.dispatch('wi', `q-${B}`, B))).toMatch(/by a pick/);
    expect((await p.dispatch('wi', 'q-new-a', A)).action).toBe('proceed'); // a new request, once
    expect(p.started.filter((s) => s.startsWith('wi:'))).toEqual([`wi:q-new-a:${A}`]);
    await p.end('wi');
    await p.cancel('wi', `q-${B}`, B);
    expect((await p.dispatch('wi', 'q-new-b', B)).action).toBe('proceed');
  });
});
