import { createFakePluginHost, makeHostResponse, makeMessageDispatchHookContext, makeThreadResponse, makeTurnFailedEvent } from '@cloudroom-dev/plugin-sdk/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { createPlugin, goalFrom, openItemFrom, turnActivityFrom, turnRequestIdFrom, waitingOnFrom } from '../../server.js';
import type { StatusSnapshot } from '../../src/core/stats.js';
import { FakeClock } from '../helpers.js';
import { TEST_POLICIES } from '../fixtures/example-policies.js';

type Status = 'active' | 'idle' | 'error';

/**
 * Load the plugin into the SDK's fake host, with the real `bb.sdk` port. The fake thread
 * store answers `threads.get`, `threads.stop`, `threads.send` and token events.
 */
async function load() {
  const clock = new FakeClock();
  const threads = new Map<
    string,
    { status: Status; context?: number; history?: { seq: number; text: string }[]; parent?: string; error?: string; reply?: string; queued?: number; dispatching?: number; tokens: number | null; cached: number; metadata: Record<string, unknown>; goal?: string; requestId?: string; openItem?: { id: string; type: string } }
  >();
  const reads: string[] = [];
  const sent: { threadId: string; text: string }[] = [];
  const retries: { threadId: string; turnRequestId?: string; sendAt?: number; reason?: string }[] = [];
  const usage: Record<string, unknown> = {};
  const hostProviders: string[] = ['claude-code', 'codex', 'opencode', 'pi'];
  const thread = (id: string) => {
    if (!threads.has(id)) threads.set(id, { status: 'active', tokens: null, cached: 0, metadata: {} });
    return threads.get(id)!;
  };
  const host = createFakePluginHost({
    pluginId: 'usage-governor',
    sdk: {
      threads: {
        get: ({ threadId }) => {
          reads.push(threadId);
          const t = thread(threadId);
          return makeThreadResponse({ id: threadId, status: t.status, parentThreadId: t.parent ?? null, updatedAt: clock.t, lastActivityAt: clock.t, queuedMessageCount: t.queued ?? 0, dispatchingMessageCount: t.dispatching ?? 0 });
        },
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
          list: ({ threadId, types, afterSeq }) => {
            const t = thread(threadId);
            if (types?.includes('thread/contextWindowUsage/updated')) return t.context !== undefined ? [{ type: 'thread/contextWindowUsage/updated', seq: 100, createdAt: clock.t, data: { contextWindowUsage: { snapshot: { categories: [{ kind: 'used', tokens: t.context }] } } } }] : [];
            if (types?.includes('item/completed') && t.history) return t.history.filter(e => e.seq > Number(afterSeq ?? 0)).slice(0, 100).map(e => ({ type: 'item/completed', seq: e.seq, createdAt: clock.t, data: { item: { type: 'agentMessage', text: e.text } } }));
            if (types?.includes('system/error') && t.error) return [{ type: 'system/error', createdAt: clock.t, data: { message: 'Command thread.start failed', detail: t.error } }];
            if (types?.includes('item/completed') && t.reply) return [{ type: 'item/completed', id: 'answer', createdAt: clock.t, data: { item: { type: 'agentMessage', text: t.reply } } }];
            if (types?.includes('thread/goal/updated')) {
              return t.goal ? [{ type: 'thread/goal/updated', seq: 3, createdAt: 0, data: { objective: t.goal, status: 'active' } }] : [];
            }
            if (types?.length === 1 && types[0] === 'client/turn/requested') {
              return t.requestId ? [{ type: 'client/turn/requested', seq: 2, createdAt: 0, data: { requestId: t.requestId, target: { kind: 'new-turn' } } }] : [];
            }
            if (types?.length === 1 && types[0] === 'item/started') {
              return t.openItem ? [{ type: 'item/started', seq: 5, createdAt: clock.t, data: { item: t.openItem } }] : [];
            }
            if (types?.length === 1 && types[0] === 'item/completed') return [];
            return t.tokens === null ? [] : [{ data: { tokenUsage: { total: { totalTokens: t.tokens, cachedInputTokens: t.cached, cacheReadInputTokens: t.cached } } } }];
          },
        },
        interactions: { list: () => [] },
        spawn: (args) => ({ id: `spawned-${(args as { title?: string }).title ?? 'x'}` }),
        retry: (args) => {
          retries.push(args as { threadId: string; turnRequestId?: string; sendAt?: number; reason?: string });
          return { ok: true, delivery: 'queued', attempt: 2, queuedMessageId: 'q1', sendAt: (args as { sendAt?: number }).sendAt ?? null, turnRequestId: 'r2', waitingOn: { kind: 'time' } } as never;
        },
      },
      system: {
        usageLimits: (args?: { providerId?: string }) => {
          const providerId = args?.providerId;
          if (!providerId) return { ...usage };
          return usage[providerId] ? { [providerId]: usage[providerId] } : {};
        },
        providerStates: () => ({ providers: hostProviders.map((providerId) => ({ providerId, status: 'ready' })) }),
      } as never,
    },
  });
  await createPlugin({ clock, seedPolicies: TEST_POLICIES, hostRoom: null })(host.bb);
  const hook = host.harness.registrations.hooks['message.dispatch'];
  if (!hook) throw new Error('dispatch hook not registered');
  const dispatch = async (id: string, over: { host?: string; parent?: string; origin?: string; provider?: string; model?: string; join?: boolean; text?: string } = {}) =>
    hook(
      makeMessageDispatchHookContext({
        attempt: over.join ? 'join-turn' : 'start-turn',
        input: { text: over.text ?? '', blocks: [{ type: 'text', text: over.text ?? '', mentions: [] }] },
        thread: { id, title: id, parentThreadId: over.parent ?? null, originPluginId: over.origin ?? null },
        ...(over.host ? { host: makeHostResponse({ id: over.host }) } : {}),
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
  return { host, harness: host.harness, clock, threads, thread, reads, sent, retries, dispatch, idle, status, usage, hostProviders };
}

/** One pass of the control loop. */
async function loop(harness: Awaited<ReturnType<typeof load>>['harness']) {
  const svc = harness.runService('control-loop');
  await new Promise((r) => setTimeout(r, 20));
  svc.controller.abort();
  await svc.done;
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

describe('conversation size through the real dispatch boundary', () => {
  it('adds characters / 4 to reported context, including joins', async () => {
    const w = await plugin();
    w.thread('fits').context = 399_999;
    expect((await w.dispatch('fits', { provider: 'codex', model: 'gpt-6-astra', text: '1234' })).action).toBe('proceed');
    w.thread('too-long').context = 399_999;
    expect(await w.dispatch('too-long', { provider: 'codex', model: 'gpt-6-astra', text: '12345' })).toMatchObject({ action: 'wait', sendAt: null });
    w.thread('fits').context = 400_000;
    expect(await w.dispatch('fits', { provider: 'codex', model: 'gpt-6-astra', text: 'x', join: true })).toMatchObject({ action: 'wait', sendAt: null });
  });

  it('measures all pages of history when no usage report exists', async () => {
    const w = await plugin();
    w.thread('long-history').history = [
      ...Array.from({ length: 100 }, (_, i) => ({ seq: i + 1, text: 'a'.repeat(15_600) })),
      { seq: 101, text: 'b'.repeat(80_000) },
    ];
    expect(await w.dispatch('long-history', { provider: 'codex', model: 'gpt-6-astra', text: 'new input' })).toMatchObject({ action: 'wait', sendAt: null });
  });

  it('includes completed items newer than the last usage snapshot', async () => {
    const w = await plugin();
    w.thread('new-output').context = 399_999;
    w.thread('new-output').history = [{ seq: 90, text: 'already counted' }, { seq: 101, text: 'new output' }];
    expect(await w.dispatch('new-output', { provider: 'codex', model: 'gpt-6-astra' })).toMatchObject({ action: 'wait', sendAt: null });
  });
});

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
    const next = await harness.reload(createPlugin({ hostRoom: null }));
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
        rateLimits: {
          windows: [
            { status: 'allowed', resetsAtMs: clock.t + 86_400_000, label: 'weekly', providerKey: null },
            { status: 'blocked', resetsAtMs: clock.t + 600_000, label: '5h', providerKey: null },
          ],
        } as never,
      }),
    );
    clock.advance(5000);
    const d = await dispatch('boss', { origin: 'director' });
    expect(d).toMatchObject({ action: 'wait', reason: expect.stringContaining('rate limited'), sendAt: clock.t + 595_000 });
  });

  it.each([['Error: You have exceeded your monthly quota (Request ID: abc)', 0], ['Done', 1]] as const)('scores Copilot reply %s correctly (#96)', async (reply, completed) => {
    const { dispatch, harness, host, thread, clock } = await plugin();
    const providerId = 'acp-gh-copilot';
    await harness.callRpc('policies.upsert', { id: 'cp', provider: providerId, model_pattern: '*' });
    expect(await dispatch('cp1', { parent: 'lead', provider: providerId, model: 'auto' })).toEqual({ action: 'proceed' });
    thread('cp1').reply = reply;
    thread('cp1').status = 'idle';
    await harness.emitThreadEvent('thread.idle', { thread: makeThreadResponse({ id: 'cp1', providerId, status: 'idle', updatedAt: clock.t }), lastAssistantText: reply } as never);
    const db = host.bb.storage.database();
    expect(db.prepare('SELECT COALESCE(SUM(completed),0) AS n FROM model_outcomes WHERE provider = ?').get(providerId)).toEqual({ n: completed });
    expect(db.prepare('SELECT COUNT(*) AS n FROM lane_blocks WHERE provider = ?').get(providerId)).toEqual({ n: 1 - completed });
  });

  it('finds silent errors through the SDK and distinguishes a retry from an unrelated queued message', async () => {
    const clock = new FakeClock();
    const at = clock.t;
    const children = ['silent', 'retry', 'stopped', 'old', 'archived'];
    const get = (id: string) => makeThreadResponse({ id, parentThreadId: id === 'lead' ? null : 'lead',
      status: id === 'lead' ? 'idle' : 'error', lastActivityAt: id === 'old' ? at - 1 : at, updatedAt: clock.t,
      archivedAt: id === 'archived' ? at : null, queuedMessageCount: 1 });
    const messages: string[] = [];
    const host = createFakePluginHost({ pluginId: 'usage-governor', sdk: { threads: {
      list: ({ status }: { status?: string }) => status === 'error' ? children.map(get) : [],
      get: ({ threadId }: { threadId: string }) => get(threadId),
      queuedMessages: { list: ({ threadId }: { threadId: string }) => [{ payload: { kind: threadId === 'retry' ? 'retry' : 'inline' } }] },
      events: { list: ({ threadId }: { threadId: string }) => threadId === 'stopped' ? [{ type: 'system/thread/interrupted', data: { reason: 'manual-stop' } }] : [] },
      send: ({ input }: { input: { text: string }[] }) => { messages.push(input[0]!.text); return { ok: true }; },
    } as never, system: { providerStates: () => ({ providers: [] }), usageLimits: () => ({}) } as never } });
    await createPlugin({ clock, hostRoom: null })(host.bb);
    clock.advance(600000);
    await loop(host.harness);
    await loop(host.harness);
    expect(messages).toEqual([expect.stringContaining('@thread:silent')]);
  });

  it('handles an ENOENT reported only by thread.failed and closes every model there', async () => {
    const { dispatch, harness, host, thread, sent, retries, clock } = await plugin();
    await dispatch('enoent', { parent: 'lead', host: 'host-rupa' });
    thread('enoent').parent = 'lead';
    thread('enoent').status = 'error';
    const error = 'Command thread.start failed: Failed to launch ACP agent opencode mac: spawn opencode ENOENT';
    await harness.emitThreadEvent('thread.failed', { error, thread: makeThreadResponse({ id: 'enoent', status: 'error', providerId: 'opencode', lastActivityAt: clock.t, updatedAt: clock.t }) } as never);
    expect(host.bb.storage.database().prepare("SELECT model, kind FROM lane_blocks WHERE provider = 'opencode'").get()).toEqual({ model: '', kind: 'missing' });
    expect(sent).toEqual([{ threadId: 'lead', text: expect.stringContaining('another lane') }]);
    expect(retries).toEqual([]);
  });

  it('reads a locked database from the ACP exit detail on the failed turn', async () => {
    const { dispatch, harness, clock, thread, retries } = await plugin();
    await dispatch('t1', { parent: 'lead' });
    thread('t1').status = 'error';
    thread('t1').error = 'ACP agent exited with code 1: database is locked';
    await harness.emitThreadEvent('turn.failed', makeTurnFailedEvent({ threadId: 't1', requestId: 'req-1' }));
    expect(retries).toEqual([expect.objectContaining({ turnRequestId: 'req-1', sendAt: clock.t + 120000 })]);
  });

  it('queues a retry of a turn that failed on the network', async () => {
    const { dispatch, harness, clock, thread, retries } = await plugin();
    await dispatch('t1', { parent: 'lead' });
    thread('t1').status = 'error';
    await harness.emitThreadEvent('turn.failed', makeTurnFailedEvent({ threadId: 't1', requestId: 'req-1', errorInfo: { category: 'connection-failed', httpStatusCode: null, providerCode: null } as never }));
    expect(retries).toHaveLength(1);
    expect(retries[0]).toMatchObject({ threadId: 't1', turnRequestId: 'req-1' });
    expect(retries[0]!.sendAt).toBeGreaterThanOrEqual(clock.t + 24_000);
    expect(retries[0]!.sendAt).toBeLessThanOrEqual(clock.t + 36_000);
  });

  it('releases the slot when a thread is archived', async () => {
    const { dispatch, harness, status } = await plugin();
    await dispatch('t1');
    await harness.emitThreadEvent('thread.archived', { thread: makeThreadResponse({ id: 't1' }) } as never);
    expect((await status()).running).toEqual([]);
  });
});

describe('control loop', () => {
  it('drops paced waiters that started by steer or emptied their queue and keeps the next queued thread', async () => {
    const { dispatch, harness, clock, thread, status } = await plugin();
    await dispatch('first');
    for (const id of ['steered', 'empty', 'next']) {
      clock.advance(10);
      thread(id).status = 'idle';
      thread(id).queued = 1;
      expect(await dispatch(id)).toMatchObject({ action: 'wait', reason: expect.stringContaining('pacing launches') });
    }
    thread('steered').status = 'active';
    thread('steered').queued = 0;
    expect(await dispatch('steered', { join: true })).toEqual({ action: 'proceed' });
    thread('empty').queued = 0;
    clock.advance(5000);
    expect(await dispatch('next')).toMatchObject({ reason: expect.stringContaining('waiting behind earlier work') });

    await loop(harness);
    expect((await status()).waiting.map(w => w.thread_id)).toEqual(['next']);
    expect(await dispatch('next')).toEqual({ action: 'proceed' });
  });

  it.each([
    { status: 'idle', queued: 0, dispatching: 1 },
    { status: 'active', queued: 1, dispatching: 0 },
  ] as const)('keeps FIFO when $status with $queued queued and $dispatching claimed', async state => {
    const { dispatch, harness, clock, thread } = await plugin();
    await dispatch('first');
    Object.assign(thread('held'), state);
    expect((await dispatch('held')).action).toBe('wait');
    clock.advance(10);
    thread('later').status = 'idle';
    thread('later').queued = 1;
    expect((await dispatch('later')).action).toBe('wait');

    clock.advance(5000);
    await loop(harness);
    thread('held').status = 'idle';
    expect(await dispatch('held')).toEqual({ action: 'proceed' });
  });

  it('checks at most eight waiters per tick and reaches the rest on the next pass', async () => {
    const { dispatch, harness, clock, thread, reads } = await plugin();
    await dispatch('first');
    for (let i = 0; i < 12; i++) {
      const id = `held-${i}`;
      thread(id).status = 'idle';
      thread(id).queued = 1;
      expect((await dispatch(id)).action).toBe('wait');
    }
    reads.length = 0;
    const probes = () => reads.filter(id => id.startsWith('held-'));
    clock.advance(5000);
    await loop(harness);
    const first = probes();
    expect(first.length).toBeLessThanOrEqual(8);
    reads.length = 0;
    clock.advance(5000);
    await loop(harness);
    expect(probes().length).toBeLessThanOrEqual(8);
    expect(new Set([...first, ...probes()]).size).toBe(12);
  });

  it('reads token use and frees slots of threads that went idle quietly', async () => {
    const { dispatch, harness, clock, thread, status } = await plugin();
    thread('t1').tokens = 1_000_000; // used before: not charged
    await dispatch('t1');
    thread('t1').tokens = 1_012_345;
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

describe('stalled turns', () => {
  it('stops a turn that makes no progress and queues it again through threads.retry, restating its goal', async () => {
    const { dispatch, harness, clock, thread, retries, status } = await plugin();
    await dispatch('stuck', { parent: 'lead' });
    thread('stuck').goal = 'Fix the flaky test';
    clock.advance(10 * 60_000);
    const svc = harness.runService('control-loop');
    await new Promise((r) => setTimeout(r, 20));
    svc.controller.abort();
    await svc.done;
    expect(harness.sdk.callsTo('threads.stop')).toEqual([[{ threadId: 'stuck' }]]);
    expect(retries).toEqual([{ threadId: 'stuck', sendAt: clock.t, reason: 'Optimus: restart 1 of 2 after no output at all for 10 min; goal: Fix the flaky test' }]);
    expect((await status()).recentEvents.find((e) => e.kind === 'stall_restarted')).toMatchObject({ thread_id: 'stuck', priority: 2 });
  });

  it("names the stalled turn's request, and the stopped turn's late idle doesn't free the restarted turn's slot", async () => {
    const { dispatch, harness, clock, thread, retries, status } = await plugin();
    await dispatch('stuck', { parent: 'lead' });
    thread('stuck').requestId = 'req-stuck';
    clock.advance(10 * 60_000);
    await loop(harness);
    expect(retries).toEqual([expect.objectContaining({ threadId: 'stuck', turnRequestId: 'req-stuck' })]);
    expect((await status()).running).toEqual([]); // the slot was freed at the stop
    clock.advance(1000);
    thread('stuck').status = 'active';
    expect(await dispatch('stuck', { parent: 'lead' })).toEqual({ action: 'proceed' }); // the restart, through admission
    await harness.emitThreadEvent('thread.idle', { thread: makeThreadResponse({ id: 'stuck', status: 'idle' }) } as never); // the stopped turn's
    expect((await status()).running.map((t) => t.thread_id)).toEqual(['stuck']);
  });

  it('waits on a command that is still running, up to stall_open_item_ms', async () => {
    const { dispatch, harness, clock, thread } = await plugin();
    await dispatch('build', { parent: 'lead' });
    thread('build').openItem = { id: 'cmd-1', type: 'commandExecution' };
    clock.advance(10 * 60_000);
    await loop(harness);
    expect(harness.sdk.callsTo('threads.stop')).toEqual([]);
    clock.advance(50 * 60_000);
    await loop(harness);
    expect(harness.sdk.callsTo('threads.stop')).toEqual([[{ threadId: 'build' }]]);
  });

  it("reads open steps and the turn's request id from Cloudroom's shapes", () => {
    const started = { type: 'item/started', seq: 10, createdAt: 5000, data: { item: { id: 'cmd-1', type: 'commandExecution' } } };
    expect(openItemFrom(started, [])).toEqual({ id: 'cmd-1', kind: 'commandExecution', startedAt: 5000 });
    expect(openItemFrom(started, [{ type: 'item/completed', seq: 11, data: { item: { id: 'other' } } }])).toEqual({ id: 'cmd-1', kind: 'commandExecution', startedAt: 5000 });
    expect(openItemFrom(started, [{ type: 'item/completed', seq: 12, data: { item: { id: 'cmd-1' } } }])).toBeNull();
    expect(openItemFrom({ ...started, data: { item: { id: 'm1', type: 'agentMessage' } } }, [])).toBeNull(); // the model's own output is no step to wait on
    expect(openItemFrom({ type: 'item/started', data: {} }, [])).toBeNull();
    expect(openItemFrom(undefined, [])).toBeNull();

    const req = (requestId: string, kind: string) => ({ type: 'client/turn/requested', data: { requestId, target: { kind } } });
    expect(turnRequestIdFrom([req('r3', 'steer'), req('r2', 'new-turn'), req('r1', 'thread-start')])).toBe('r2');
    expect(turnRequestIdFrom([req('r4', 'auto')])).toBe('r4');
    expect(turnRequestIdFrom([req('r3', 'steer')])).toBeNull();
    expect(turnRequestIdFrom([])).toBeNull();
    expect(turnRequestIdFrom(undefined)).toBeNull();
  });

  it('reads progress, the watchdog, waits and the goal from Cloudroom\'s shapes', () => {
    expect(
      turnActivityFrom(
        { type: 'item/completed', seq: 41, createdAt: 1000 },
        { type: 'system/provider-turn-watchdog', seq: 42, createdAt: 2000, data: { firedAt: 2000, lastActivityEventSequence: 41, thresholdMs: 300_000 } },
      ),
    ).toEqual({ progressSeq: 41, progressAt: 1000, watchdog: { firedAt: 2000, lastActivitySeq: 41, thresholdMs: 300_000 } });
    expect(turnActivityFrom(undefined, { type: 'thread/tokenUsage/updated', data: {} })).toEqual({ progressSeq: null, progressAt: null, watchdog: null });

    expect(waitingOnFrom({ runtime: { displayStatus: 'active' }, activeBackgroundAgentCount: 0 }, [])).toBeNull();
    expect(waitingOnFrom({ runtime: { displayStatus: 'active' } }, [{ id: 'i1' }])).toBe('a question or approval waiting for a person');
    expect(waitingOnFrom({ runtime: { displayStatus: 'host-reconnecting' } }, [])).toBe('its machine is reconnecting');
    expect(waitingOnFrom({ runtime: { displayStatus: 'active' }, activeBackgroundAgentCount: 2, activeBackgroundCommandCount: 1 }, [])).toBe(
      'waiting on 2 background agents, 1 background command',
    );

    expect(goalFrom({ type: 'thread/goal/updated', data: { objective: ' Ship it ', status: 'active' } })).toBe('Ship it');
    expect(goalFrom({ type: 'thread/goal/updated', data: { objective: 'Ship it', status: 'complete' } })).toBeNull();
    expect(goalFrom({ type: 'thread/goal/cleared', data: {} })).toBeNull();
    expect(goalFrom(undefined)).toBeNull();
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
  it('sets account pacing, explains it, and refuses invalid input', async () => {
    const { harness } = await plugin();
    const value = '{"codex":{"ahead":true,"keep_pct":20}}';
    expect((await harness.runCli(['settings', 'set', 'account_pace', value])).exitCode).toBe(0);
    expect((await harness.runCli(['settings', 'get', 'account_pace'])).stdout).toContain('codex: may run ahead of the pace; keep 20% for emergencies');
    expect((await harness.runCli(['changes'])).stdout).toContain('codex: may run ahead of the pace; keep 20% for emergencies');
    expect(await harness.callRpc('settings.get')).toMatchObject({ settings: { account_pace: JSON.parse(value) } });
    expect((await harness.runCli(['settings', 'set', 'account_pace', '{bad'])).exitCode).not.toBe(0);
    expect((await harness.runCli(['settings', 'set', 'account_pace', '{"codex":{"ahead":true,"keep_pct":51}}'])).exitCode).not.toBe(0);
  });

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

  it('lists pools, explains a thread and simulates a change without applying it', async () => {
    const { harness, dispatch } = await plugin();
    await dispatch('t1');
    const ps = await harness.runCli(['pools']);
    expect(ps.exitCode).toBe(0);
    expect(ps.stdout).toContain('local:local-qwen · local');
    expect(ps.stdout).not.toContain('unverified:hermes');
    const ex = await harness.runCli(['explain', 't1']);
    expect(ex.exitCode).toBe(0);
    expect(ex.stdout).toContain('Running on');
    expect(await harness.callRpc('threads.explain', { threadId: 't1' })).toMatchObject({ state: 'running' });
    const sim = await harness.runCli(['simulate', '--change', JSON.stringify({ policies: [{ id: 'local-qwen', max_concurrent: '6' }] })]);
    expect(sim.exitCode).toBe(0);
    expect(sim.stdout).toContain('Nothing was applied');
    expect((await harness.runCli(['simulate', '--change', '{"settings":{"tick_interval_ms":1}}'])).exitCode).not.toBe(0);
    expect(await harness.callRpc('simulate', { policies: [{ id: 'local-qwen', max_concurrent: 6 }] })).toMatchObject({ ok: true });
    expect(JSON.parse((await harness.runCli(['policy', 'show', 'local-qwen'])).stdout)).toMatchObject({ max_concurrent: 4, upstream: 'local' });
    expect(await harness.callRpc('pools', null)).toMatchObject({ pools: expect.arrayContaining([expect.objectContaining({ key: 'local:local-qwen' })]) });
  });

  it('shows the log, applies a change an agent makes at once, and keeps undo for the operator', async () => {
    const { harness, dispatch } = await plugin();
    await dispatch('t1');
    const logs = await harness.runCli(['logs', '--group', 'starts']);
    expect(logs.exitCode).toBe(0);
    expect(logs.stdout).toMatch(/admitted/);
    const inThread = { threadId: 't1', projectId: 'proj' };
    const p = await harness.runCli(['propose', '--title', 'More Qwen room', '--ops', '[{"kind":"policy","input":{"id":"local-qwen","max_concurrent":6}}]', '--why', 'faster docs'], inThread);
    expect(p.exitCode).toBe(0);
    expect(p.stdout).toMatch(/^Applied #\d+: More Qwen room/);
    expect(JSON.parse((await harness.runCli(['policy', 'show', 'local-qwen'])).stdout)).toMatchObject({ max_concurrent: 6 });
    const list = (await harness.callRpc('changes.list', { status: ['applied'] })) as { changes: { id: number; who: string }[] };
    expect(list.changes[0]).toMatchObject({ who: 'agent' });
    // A delete waits for the owner.
    const d = await harness.runCli(['propose', '--title', 'Drop the lightweight preset', '--ops', '[{"kind":"presetDelete","id":"lightweight"}]'], inThread);
    expect(d.stdout).toContain('waits on the Optimus page');
    expect((await harness.runCli(['undo', String(list.changes[0]!.id)], inThread)).exitCode).not.toBe(0);
    expect((await harness.runCli(['undo', String(list.changes[0]!.id)])).exitCode).toBe(0);
    expect(JSON.parse((await harness.runCli(['policy', 'show', 'local-qwen'])).stdout)).toMatchObject({ max_concurrent: 4 });
    expect((await harness.runCli(['changes'])).stdout).toContain('Undo: More Qwen room');
    const a = await harness.runCli(['ask', 'how busy is it?']);
    expect(a.exitCode).toBe(0);
    expect(a.stdout).toMatch(/running/);
  });

  it('lists presets, sets a thread preset within limits, and reserves for work outside a thread', async () => {
    const { harness } = await plugin();
    const list = await harness.runCli(['preset', 'list']);
    expect(list.exitCode).toBe(0);
    expect(list.stdout).toContain('smart · Smart');
    expect((await harness.runCli(['preset', 'set', 'smart', '--effort', 'turbo'])).exitCode).not.toBe(0);
    expect((await harness.runCli(['preset', 'set', 'fast', '--lanes', 'codex', '--effort', 'low'])).exitCode).toBe(0);
    const inThread = { threadId: 'w1', projectId: 'proj' };
    // A thread may move itself to a less capable preset, not to a more capable one.
    expect((await harness.runCli(['thread-preset', 'w1', 'smart'])).exitCode).toBe(0);
    expect((await harness.runCli(['thread-preset', 'self', 'lightweight'], inThread)).exitCode).toBe(0);
    expect((await harness.runCli(['thread-preset', 'self', 'super-smart'], inThread)).exitCode).not.toBe(0);
    expect((await harness.runCli(['preset', 'set', 'smart', '--lanes', 'codex'], inThread)).exitCode).not.toBe(0);
    expect(await harness.callRpc('threads.setPreset', { threadId: 'w2', preset: 'nope' })).toMatchObject({ ok: false });
    expect(await harness.callRpc('threads.setPriority', { threadId: 'w2', priority: 3, reason: 'batch' })).toMatchObject({ ok: true });
    expect(await harness.callRpc('threads.explain', { threadId: 'w2' })).toMatchObject({ priorityReason: 'batch' });
    const r = await harness.runCli(['reserve', '--pool', 'claude-code', '--minutes', '5', '--holder', 'hermes:coder']);
    expect(r.exitCode).toBe(0);
    const id = (JSON.parse(r.stdout) as { id: string }).id;
    expect((await harness.runCli(['release', id])).stdout).toContain('released');
    expect((await harness.runCli(['reserve', '--pool', 'claude-code', '--minutes', '5', '--holder', 'x', '--priority', '0'], inThread)).exitCode).not.toBe(0);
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

  it('picks before the first turn, skipping a full or unlisted lane and refusing a full preset', async () => {
    const { harness, dispatch, clock } = await plugin();
    for (const id of ['a', 'b', 'c']) {
      expect((await dispatch(id, { parent: 'lead' })).action).toBe('proceed');
      clock.advance(2000);
    }
    const full = 'opencode:qwen3-coder-30b';
    const preset = async (lanes: string) => expect(await harness.callRpc('presets.upsert', { id: 'work', name: 'Work', lanes })).toMatchObject({ ok: true });
    const spawn = (...args: string[]) => harness.runCli(['spawn', '--preset', 'work', '--priority', '2', '--prompt', 'task', ...args], { projectId: 'proj' });
    await preset(full + ', claude-code:claude-haiku-5-5');
    for (const args of [['--provider', 'opencode', '--model', 'qwen3-coder-30b'], [], ['--provider', 'other']]) {
      expect((await spawn(...args)).exitCode).toBe(0);
      expect(harness.sdk.callsTo('threads.spawn').at(-1)?.[0]).toMatchObject({ providerId: 'claude-code', model: 'claude-haiku-5-5', pluginMetadata: { priority: 2, preset: 'work' } });
    }
    await preset('claude-code');
    expect((await spawn('--provider', 'claude-code', '--model', 'claude-haiku-5-5')).exitCode).toBe(0);
    expect(harness.sdk.callsTo('threads.spawn').at(-1)?.[0]).toMatchObject({ providerId: 'claude-code', model: 'claude-haiku-5-5' });
    await preset(full);
    const blocked = await spawn('--provider', 'opencode');
    expect(blocked.exitCode).not.toBe(0);
    expect(blocked.stderr).toMatch(/P2.*slot.*retry in/i);
    expect((await harness.runCli(['spawn', '--priority', '2', '--prompt', 'task'], { projectId: 'proj' })).stderr).toMatch(/--provider/);
    expect(harness.sdk.callsTo('threads.spawn')).toHaveLength(4);
    const urgent = await harness.runCli(['spawn', '--preset', 'work', '--priority', '0', '--prompt', 'urgent'], { projectId: 'proj' });
    expect(urgent.exitCode).toBe(0); // the reserved slot
    expect(harness.sdk.callsTo('threads.spawn').at(-1)?.[0]).toMatchObject({ providerId: 'opencode', model: 'qwen3-coder-30b' });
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

describe('review fixes through the plugin', () => {
  it('takes the budget from the account usage windows and shows them, and lists ungoverned providers', async () => {
    const { harness, usage, status, dispatch, clock } = await plugin();
    usage['claude-code'] = {
      status: 'ok',
      accountEmail: null,
      planLabel: 'Max',
      windows: [
        { label: '5h', usedPercent: 30, resetsAt: new Date(clock.t + 3_600_000).toISOString() },
        { label: 'weekly', usedPercent: 85, resetsAt: new Date(clock.t + 3 * 86_400_000).toISOString() },
      ],
    };
    const svc = harness.runService('control-loop');
    await new Promise((r) => setTimeout(r, 20));
    svc.controller.abort();
    await svc.done;
    const s = await status();
    const card = s.policies.find((p) => p.policy.id === 'claude-code')!;
    expect(card.budgetSource).toBe('account');
    expect(card.utilization).toBeCloseTo(0.85);
    expect(card.quota?.windows.map((w) => w.label)).toEqual(['5h', 'weekly']);
    expect(s.policies.find((p) => p.policy.id === 'codex')!.budgetNote).toMatch(/account usage unavailable/);
    // Providers no policy covered got one of their own, so nothing runs ungoverned.
    expect(s.ungoverned).toEqual([]);
    expect(s.policies.map((p) => p.policy.id)).toEqual(expect.arrayContaining(['auto-opencode', 'auto-pi']));
    expect((await dispatch('w', { provider: 'claude-code', model: 'opus' })).action).toBe('wait');
    expect((await dispatch('boss', { provider: 'claude-code', model: 'opus', origin: 'director' })).action).toBe('proceed');
  });

  it('weights cached input from the token usage report', async () => {
    const { dispatch, thread, idle, status } = await plugin();
    thread('t').tokens = 0;
    await dispatch('t');
    thread('t').tokens = 10_000;
    thread('t').cached = 9000;
    await idle('t');
    expect((await status()).policies.find((p) => p.policy.id === 'local-qwen')!.windowTokens).toBe(1900);
  });

  it('refuses P0, policy and setting changes from inside a thread', async () => {
    const { harness } = await plugin();
    const inThread = { threadId: 'agent-1', projectId: 'proj' };
    for (const argv of [
      ['priority', 'self', '0'],
      ['policy', 'set', 'local-qwen', '--max-concurrent', '9'],
      ['policy', 'delete', 'hermes'],
      ['settings', 'set', 'trust_metadata_p0', 'true'],
      ['priority', 'other-thread', '3'],
      ['spawn', '--provider', 'opencode', '--priority', '0', '--prompt', 'x'],
    ]) {
      const r = await harness.runCli(argv, inThread);
      expect(r.exitCode, argv.join(' ')).not.toBe(0);
      expect(r.stderr ?? '', argv.join(' ')).toMatch(/not allowed from inside a thread/);
    }
    // Lowering its own tier is fine; raising it back is not.
    expect((await harness.runCli(['priority', 'self', '3'], inThread)).exitCode).toBe(0);
    expect((await harness.runCli(['priority', 'self', '2'], inThread)).exitCode).not.toBe(0);
    // From a terminal (no thread), the operator can.
    expect((await harness.runCli(['priority', 'agent-1', '0'])).exitCode).toBe(0);
    expect((await harness.runCli(['policy', 'set', 'local-qwen', '--max-concurrent', '6'])).exitCode).toBe(0);
    expect((await harness.runCli(['settings', 'set', 'cache_read_weight', '0'])).exitCode).toBe(0);
  });
});

describe('another installed plugin', () => {
  const OTHER = { kind: 'plugin', pluginId: 'someone-else' } as const;

  it("can read Optimus but can't change it or use Ask", async () => {
    const { harness } = await load();
    const writes: [string, unknown][] = [
      ['settings.update', { retention_days: 3 }],
      ['policies.upsert', { id: 'codex', max_concurrent: 1 }],
      ['policies.delete', { id: 'codex' }],
      ['presets.upsert', { id: 'smart', lanes: 'codex' }],
      ['presets.delete', { id: 'smart' }],
      ['threads.setPriority', { threadId: 't', priority: 0 }],
      ['threads.setPreset', { threadId: 't', preset: 'smart' }],
      ['models.tag', { provider: 'codex', model: 'm', tags: ['vision'] }],
      ['changes.apply', { title: 'x', ops: [{ kind: 'settings', patch: { retention_days: 3 } }] }],
      ['changes.discard', { id: 1 }],
      ['changes.undo', { id: 1 }],
      ['ask', { text: 'lower the reserve' }],
    ];
    for (const [method, input] of writes) {
      await expect(harness.callRpc(method as never, input as never, { experimental_caller: OTHER } as never), method).rejects.toThrow(/not for other plugins/);
    }
    expect(((await harness.callRpc('settings.get', null as never, { experimental_caller: OTHER } as never)) as { settings: { retention_days: number } }).settings.retention_days).toBe(14);
    expect(await harness.callRpc('status', null as never, { experimental_caller: OTHER } as never)).toBeTruthy();
    // Optimus's own page (a client) still can.
    await harness.callRpc('settings.update' as never, { retention_days: 3 } as never, { experimental_caller: { kind: 'client' } } as never);
    expect(((await harness.callRpc('settings.get')) as { settings: { retention_days: number } }).settings.retention_days).toBe(3);
  });
});
