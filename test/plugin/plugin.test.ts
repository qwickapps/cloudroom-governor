import { createFakePluginHost, makeMessageDispatchHookContext, makeThreadResponse, makeTurnFailedEvent } from '@cloudroom-dev/plugin-sdk/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { createPlugin } from '../../server.js';
import type { StatusSnapshot } from '../../src/core/stats.js';
import { FakeClock } from '../helpers.js';

type Status = 'active' | 'idle' | 'error';

/**
 * Load the plugin into the SDK's fake host, with the real `bb.sdk` port. The fake thread
 * store answers `threads.get`, `threads.stop`, `threads.send` and token events.
 */
async function load() {
  const clock = new FakeClock();
  const threads = new Map<string, { status: Status; tokens: number | null; metadata: Record<string, unknown> }>();
  const sent: { threadId: string; text: string }[] = [];
  const thread = (id: string) => {
    if (!threads.has(id)) threads.set(id, { status: 'active', tokens: null, metadata: {} });
    return threads.get(id)!;
  };
  const host = createFakePluginHost({
    pluginId: 'usage-governor',
    sdk: {
      threads: {
        get: ({ threadId }) => makeThreadResponse({ id: threadId, status: thread(threadId).status }),
        stop: ({ threadId }) => {
          thread(threadId).status = 'idle';
          return { ok: true };
        },
        send: (args) => {
          const a = args as { threadId: string; input: { text: string }[] };
          sent.push({ threadId: a.threadId, text: a.input[0]!.text });
          return { ok: true };
        },
        getPluginMetadata: ({ threadId }) => thread(threadId).metadata,
        events: {
          list: ({ threadId }) => {
            const n = thread(threadId).tokens;
            return n === null ? [] : [{ data: { tokenUsage: { total: { totalTokens: n } } } }];
          },
        },
        spawn: (args) => ({ id: `spawned-${(args as { title?: string }).title ?? 'x'}` }),
      },
    },
  });
  await createPlugin({ clock })(host.bb);
  const hook = host.harness.registrations.hooks['message.dispatch'];
  if (!hook) throw new Error('dispatch hook not registered');
  const dispatch = async (id: string, over: { parent?: string; origin?: string; provider?: string; model?: string; join?: boolean } = {}) =>
    hook(
      makeMessageDispatchHookContext({
        attempt: over.join ? 'join-turn' : 'start-turn',
        thread: { id, title: id, parentThreadId: over.parent ?? null, originPluginId: over.origin ?? null },
        requestedExecution: { providerId: over.provider ?? 'opencode', model: over.model ?? 'qwen3-coder-30b' },
        parentThreadId: over.parent ?? null,
        originPluginId: over.origin ?? null,
      }),
    );
  const idle = async (id: string) => {
    thread(id).status = 'idle';
    await host.harness.emitThreadEvent('thread.idle', { thread: makeThreadResponse({ id, status: 'idle' }) } as never);
  };
  const status = async () => (await host.harness.callRpc('status')) as StatusSnapshot;
  return { host, harness: host.harness, clock, threads, thread, sent, dispatch, idle, status };
}

let disposers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const d of disposers) await d();
  disposers = [];
});
async function plugin() {
  const p = await load();
  disposers.push(() => p.harness.dispose());
  return p;
}

describe('plugin registration', () => {
  it('registers the checkpoint, lifecycle events, the control loop, rpc and the CLI', async () => {
    const { harness } = await plugin();
    const r = harness.registrations;
    expect(r.hooks['message.dispatch']).toBeTypeOf('function');
    expect(r.threadEventHandlers['thread.idle']).toBe(1);
    expect(r.threadEventHandlers['turn.failed']).toBe(1);
    expect(r.services.map((s) => s.name)).toContain('control-loop');
    expect(r.rpcMethods).toEqual(expect.arrayContaining(['status', 'policies.upsert', 'settings.update', 'threads.setPriority']));
    expect(r.cli?.name).toBe('usage-governor');
  });

  it('seeds the spec policies on first load and keeps state across a reload', async () => {
    const { harness, dispatch } = await plugin();
    expect(((await harness.callRpc('policies.list')) as { policies: { id: string }[] }).policies.map((p) => p.id)).toEqual([
      'claude-code',
      'codex',
      'hermes',
      'local-qwen',
    ]);
    await dispatch('t1');
    const next = await harness.reload(createPlugin());
    const s = (await next.harness.callRpc('status')) as StatusSnapshot;
    expect(s.running.map((t) => t.thread_id)).toEqual(['t1']);
  });
});

describe('spec 7.6 through Cloudroom\'s checkpoint: 4x P2 + 2x P0 on local Qwen', () => {
  it('caps at 4, keeps 1 for P0, preempts the newest P2 and resumes it', async () => {
    const { dispatch, clock, idle, sent, harness, status, thread } = await plugin();
    const actions: string[] = [];
    for (const id of ['p2-1', 'p2-2', 'p2-3', 'p2-4']) {
      actions.push((await dispatch(id, { parent: 'lead' })).action);
      clock.advance(2000);
    }
    expect(actions).toEqual(['proceed', 'proceed', 'proceed', 'wait']);

    expect((await dispatch('p0-1', { origin: 'director' })).action).toBe('proceed');
    const held = await dispatch('p0-2', { origin: 'director' });
    expect(held).toMatchObject({ action: 'wait', reason: expect.stringContaining('stopping a P2 thread') });
    expect(harness.sdk.callsTo('threads.stop')).toEqual([[{ threadId: 'p2-3' }]]);
    expect(thread('p2-3').status).toBe('idle');

    const rechecksBefore = harness.recheckCount;
    await idle('p2-3');
    expect(harness.recheckCount).toBeGreaterThan(rechecksBefore);
    expect(sent.map((m) => m.threadId)).toEqual(['p2-3']);
    expect((await dispatch('p0-2', { origin: 'director' })).action).toBe('proceed');
    expect((await dispatch('p2-3', { parent: 'lead' })).action).toBe('wait');

    const s = await status();
    const qwen = s.policies.find((p) => p.policy.id === 'local-qwen')!;
    expect(qwen.active).toBe(4);
    expect(qwen.activeByPriority).toEqual([2, 0, 2, 0]);
    expect(s.waiting.map((w) => w.thread_id).sort()).toEqual(['p2-3', 'p2-4']);
    expect(harness.realtimeSignals.some((r) => r.channel === 'changed')).toBe(true);
  });
});

describe('checkpoint details', () => {
  it('lets joins and ungoverned providers through', async () => {
    const { dispatch } = await plugin();
    expect(await dispatch('t1', { join: true })).toEqual({ action: 'proceed' });
    expect(await dispatch('t2', { provider: 'pi', model: 'gpt-5' })).toEqual({ action: 'proceed' });
  });

  it('reads the tier from thread metadata the first time it sees a thread', async () => {
    const { dispatch, thread, status } = await plugin();
    thread('loop-1').metadata = { priority: 3 };
    await dispatch('loop-1');
    expect((await status()).running[0]).toMatchObject({ thread_id: 'loop-1', priority: 3, role: 'loop' });
  });

  it('fails open when its own decision throws', async () => {
    const { dispatch, harness, host } = await plugin();
    host.bb.storage.database().exec('DROP TABLE leases');
    expect(await dispatch('t1')).toEqual({ action: 'proceed' });
    expect(harness.logEntries.some((l) => l.level === 'error' && /letting the message through/.test(l.message))).toBe(true);
  });

  it('holds the policy after a rate-limited turn', async () => {
    const { dispatch, harness, clock } = await plugin();
    await dispatch('t1');
    await harness.emitThreadEvent(
      'turn.failed',
      makeTurnFailedEvent({
        threadId: 't1',
        errorInfo: { category: 'rate-limit' } as never,
        rateLimits: { windows: [{ resetsAtMs: clock.t + 60_000 }] } as never,
      }),
    );
    clock.advance(5000);
    const d = await dispatch('boss', { origin: 'director' });
    expect(d).toMatchObject({ action: 'wait', reason: expect.stringContaining('rate limited'), sendAt: clock.t + 55_000 });
  });

  it('releases the slot when a thread is archived', async () => {
    const { dispatch, harness, status } = await plugin();
    await dispatch('t1');
    await harness.emitThreadEvent('thread.archived', { thread: makeThreadResponse({ id: 't1' }) } as never);
    expect((await status()).running).toEqual([]);
  });
});

describe('control loop', () => {
  it('reads token use and frees slots of threads that went idle quietly', async () => {
    const { dispatch, harness, clock, thread, status } = await plugin();
    await dispatch('t1');
    thread('t1').tokens = 12_345;
    const svc = harness.runService('control-loop');
    await new Promise((r) => setTimeout(r, 20));
    svc.controller.abort();
    await svc.done;
    let s = await status();
    expect(s.policies.find((p) => p.policy.id === 'local-qwen')!.windowTokens).toBe(12_345);
    expect(s.running).toHaveLength(1);

    thread('t1').status = 'idle';
    clock.advance(31_000);
    const again = harness.runService('control-loop');
    await new Promise((r) => setTimeout(r, 20));
    again.controller.abort();
    await again.done;
    s = await status();
    expect(s.running).toEqual([]);
  });
});

describe('rpc', () => {
  it('validates policy changes and reports errors as data', async () => {
    const { harness } = await plugin();
    const bad = (await harness.callRpc('policies.upsert', { id: 'local-qwen', max_concurrent: 2, reserved_slots: 3 })) as { ok: boolean; error: string };
    expect(bad.ok).toBe(false);
    expect(bad.error).toMatch(/reserved_slots/);
    const good = (await harness.callRpc('policies.upsert', { id: 'local-qwen', max_concurrent: 6 })) as { ok: boolean; policy: { max_concurrent: number } };
    expect(good).toMatchObject({ ok: true, policy: { max_concurrent: 6 } });
  });

  it('changes settings and a thread tier', async () => {
    const { harness, dispatch, status } = await plugin();
    expect(await harness.callRpc('settings.update', { preemption_enabled: false })).toMatchObject({ ok: true, settings: { preemption_enabled: false } });
    expect(await harness.callRpc('settings.update', { tick_interval_ms: 1 })).toMatchObject({ ok: false });
    await harness.callRpc('threads.setPriority', { threadId: 't9', priority: 0 });
    await dispatch('t9');
    expect((await status()).running[0]).toMatchObject({ thread_id: 't9', priority: 0 });
  });
});

describe('room-cli usage-governor', () => {
  it('prints status and policies', async () => {
    const { harness, dispatch } = await plugin();
    await dispatch('t1');
    const st = await harness.runCli(['status']);
    expect(st.exitCode).toBe(0);
    expect(st.stdout).toContain('local-qwen');
    expect(st.stdout).toMatch(/slots\s+1\/4/);
    const js = await harness.runCli(['status', '--json']);
    expect(JSON.parse(js.stdout).totals.running).toBe(1);
    expect((await harness.runCli(['policy', 'list'])).stdout).toContain('hermes');
  });

  it('sets a policy and refuses a bad one', async () => {
    const { harness } = await plugin();
    const ok = await harness.runCli(['policy', 'set', 'gpt', '--provider', 'codex', '--model', 'gpt-5*', '--max-concurrent', '3']);
    expect(ok.exitCode).toBe(0);
    expect(JSON.parse(ok.stdout)).toMatchObject({ id: 'gpt', max_concurrent: 3 });
    const bad = await harness.runCli(['policy', 'set', 'gpt', '--max-concurrent', 'many']);
    expect(bad.exitCode).not.toBe(0);
  });

  it('sets the calling thread\'s tier with "self"', async () => {
    const { harness, dispatch, status } = await plugin();
    const r = await harness.runCli(['priority', 'self', '2'], { threadId: 't5', projectId: 'proj' });
    expect(r.exitCode).toBe(0);
    await dispatch('t5');
    expect((await status()).running[0]).toMatchObject({ thread_id: 't5', priority: 2 });
    expect((await harness.runCli(['priority', 'self', '2'])).exitCode).not.toBe(0);
  });

  it('spawns a thread at a chosen tier with a tag', async () => {
    const { harness } = await plugin();
    const r = await harness.runCli(
      ['spawn', '--provider', 'opencode', '--model', 'qwen3', '--priority', '2', '--title', 'w1', '--prompt', 'hello', '--tag', 'e2e'],
      { projectId: 'proj' },
    );
    expect(r.exitCode).toBe(0);
    const call = harness.sdk.callsTo('threads.spawn')[0]![0] as { pluginMetadata: Record<string, unknown>; providerId: string };
    expect(call.providerId).toBe('opencode');
    expect(call.pluginMetadata).toMatchObject({ priority: 2, tag: 'e2e' });
  });
});
