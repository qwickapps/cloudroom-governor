// Held delivery: a held message, including one the governor moves to another lane, is
// delivered exactly once, on the intended provider and model.
//
// This is a fixture, not a live install. The real plugin (server.ts, its bb.sdk port and the
// governor) runs in the SDK's fake host; the fake host has no message queue, so this file adds
// one that does what Cloudroom's queue is documented to do: a held message stays queued, is
// dispatched again on recheck or at its sendAt, takes its provider and model from the thread at
// drain unless the sender picked them, and is delivered once when the hook says proceed.
import { createFakePluginHost, makeMessageDispatchHookContext, makeThreadResponse } from '@cloudroom-dev/plugin-sdk/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { createPlugin } from '../../server.js';
import { FakeClock } from '../helpers.js';
import { TEST_POLICIES } from '../fixtures/example-policies.js';

const DAY = 86_400_000;

interface SimThread {
  status: 'active' | 'idle';
  provider: string;
  model: string;
}
interface Queued {
  id: string;
  threadId: string;
  /** The sender picked the provider and model (sent with the message). */
  picked: { provider: string; model: string } | null;
  sendAt: number | null;
  attempts: number;
}

async function harness() {
  const clock = new FakeClock();
  const threads = new Map<string, SimThread>();
  const usage: Record<string, unknown> = {};
  const delivered: { messageId: string; threadId: string; provider: string; model: string }[] = [];
  const queue: Queued[] = [];
  let rechecks = 0;
  const defaults: Record<string, string> = { 'claude-code': 'opus', codex: 'gpt-5' };
  const updates: { threadId: string; providerId?: string; model?: string | null; idleSessionOnly?: true; resend?: boolean }[] = [];
  const host = createFakePluginHost({
    pluginId: 'usage-governor',
    sdk: {
      threads: {
        get: ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, status: threads.get(threadId)?.status ?? 'idle', providerId: threads.get(threadId)?.provider ?? 'claude-code' } as never),
        stop: ({ threadId }: { threadId: string }) => {
          threads.get(threadId)!.status = 'idle';
          return { ok: true };
        },
        send: () => ({ ok: true }),
        getPluginMetadata: () => ({}),
        events: { list: () => [] },
        update: (args: { threadId: string; providerId?: string; model?: string | null; idleSessionOnly?: true; resend?: boolean }) => {
          updates.push(args);
          const t = threads.get(args.threadId)!;
          if (args.idleSessionOnly && t.status !== 'idle') throw new Error('409 thread is busy');
          // As Cloudroom does: the idle-session shortcut only changes the model within the thread's harness.
          if (args.idleSessionOnly && args.providerId && args.providerId !== t.provider) throw new Error('HTTP 409: The thread changed. Choose a model from its current harness.');
          // A harness switch moves the thread in place, once it has stopped.
          if (!args.idleSessionOnly && args.providerId !== t.provider && t.status !== 'idle') throw new Error('HTTP 409: Wait until the agent finishes, then switch.');
          // As Cloudroom does: an idle-session pick needs the harness and the model together.
          if (args.idleSessionOnly && (!args.providerId || !args.model)) throw new Error('HTTP 400: An idle-session model pick needs a harness and model and cannot resend.');
          if (args.providerId) t.provider = args.providerId;
          t.model = args.model ?? defaults[t.provider]!;
          return { ok: true };
        },
      } as never,
      providers: {
        models: ({ providerId }: { providerId: string }) => ({ models: defaults[providerId] ? [{ model: defaults[providerId], displayName: defaults[providerId], isDefault: true }] : [] }),
      } as never,
      system: {
        usageLimits: () => ({ ...usage }),
        providerStates: () => ({ providers: ['claude-code', 'codex'].map((providerId) => ({ providerId, status: 'ready' })) }),
      } as never,
    },
  });
  host.bb.experimental_hooks.recheck = (async () => {
    rechecks++;
  }) as never;
  await createPlugin({ clock, seedPolicies: TEST_POLICIES, hostRoom: null })(host.bb);
  const hook = host.harness.registrations.hooks['message.dispatch']!;

  /** Dispatch one queued message the way Cloudroom drains it. */
  const drainOne = async (m: Queued) => {
    const t = threads.get(m.threadId)!;
    m.attempts++;
    const provider = m.picked?.provider ?? t.provider;
    const model = m.picked?.model ?? t.model;
    const d = await hook(
      makeMessageDispatchHookContext({
        attempt: 'start-turn',
        thread: { id: m.threadId, title: m.threadId, parentThreadId: 'lead', originPluginId: null },
        requestedExecution: { providerId: provider, model },
        executionSources: { providerId: m.picked ? 'explicit' : null, model: m.picked ? 'explicit' : null, reasoningLevel: null, serviceTier: null, permissionMode: null },
        initiator: 'agent',
        parentThreadId: 'lead',
      } as never),
    );
    if (d.action === 'proceed') {
      queue.splice(queue.indexOf(m), 1);
      delivered.push({ messageId: m.id, threadId: m.threadId, provider, model });
      t.status = 'active';
    } else if (d.action === 'wait') {
      m.sendAt = d.sendAt ?? null;
    }
    return d;
  };
  /** Advance time and drain everything due, until nothing more is due. */
  const run = async (ms: number) => {
    clock.advance(ms);
    for (let pass = 0; pass < 10; pass++) {
      const due = queue.filter((m) => m.sendAt === null || m.sendAt <= clock.t);
      if (!due.length) break;
      for (const m of [...due]) if (queue.includes(m)) await drainOne(m);
    }
  };
  const send = async (id: string, threadId: string, picked: Queued['picked'] = null) => {
    const m: Queued = { id, threadId, picked, sendAt: null, attempts: 0 };
    queue.push(m);
    return drainOne(m);
  };
  const end = async (threadId: string) => {
    threads.get(threadId)!.status = 'idle';
    await host.harness.emitThreadEvent('thread.idle', { thread: makeThreadResponse({ id: threadId, status: 'idle' }) } as never);
  };
  const tick = async () => {
    const svc = host.harness.runService('control-loop');
    await new Promise((r) => setTimeout(r, 20));
    svc.controller.abort();
    await svc.done;
  };
  return { host, clock, threads, usage, delivered, queue, send, run, end, tick, updates, rechecks: () => rechecks };
}

let disposers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const d of disposers) await d();
  disposers = [];
});

/** Day 3 of a week: Claude over its pace line, Codex well under. */
async function overLine() {
  const h = await harness();
  disposers.push(() => h.host.harness.dispose());
  await h.host.harness.callRpc('settings.update', { quota_poll_ms: 60_000 }); // read every minute, to step through it
  const reset = new Date(h.clock.t + 4.5 * DAY).toISOString();
  h.usage['claude-code'] = { status: 'ok', accountEmail: null, planLabel: null, windows: [{ label: '7d', usedPercent: 40, resetsAt: reset }] };
  h.usage.codex = { status: 'ok', accountEmail: null, planLabel: null, windows: [{ label: '7d', usedPercent: 10, resetsAt: reset }] };
  await h.tick();
  return h;
}

describe('held delivery (fixture of Cloudroom\'s queue, not a live install)', () => {
  it('a message moved to another lane is delivered once, on the new lane', async () => {
    const h = await overLine();
    h.threads.set('w', { status: 'idle', provider: 'claude-code', model: 'opus' });
    const first = await h.send('m1', 'w');
    expect(first).toMatchObject({ action: 'wait', reason: expect.stringContaining('moved to codex') });
    expect(h.threads.get('w')).toMatchObject({ provider: 'codex', model: 'gpt-5' });
    // Another harness: moved in place as Cloudroom's picker does, without the idle-session shortcut,
    // which refuses a harness change with 409 "The thread changed" (Raaj, Dec 19).
    expect(h.updates[0]).toEqual({ threadId: 'w', providerId: 'codex', model: 'gpt-5' });
    await h.run(1000);
    await h.run(60_000); // later rechecks find nothing left to deliver
    expect(h.delivered).toEqual([{ messageId: 'm1', threadId: 'w', provider: 'codex', model: 'gpt-5' }]);
    expect(h.queue).toEqual([]);
  });

  it('a message held on its own lane is delivered once, when the line opens, on that lane', async () => {
    const h = await overLine();
    // Codex over its line too: no lane to move to.
    h.usage.codex = { status: 'ok', accountEmail: null, planLabel: null, windows: [{ label: '7d', usedPercent: 45, resetsAt: new Date(h.clock.t + 4.5 * DAY).toISOString() }] };
    h.clock.advance(61_000);
    await h.tick();
    h.threads.set('w', { status: 'idle', provider: 'claude-code', model: 'opus' });
    const d = await h.send('m1', 'w');
    expect(d.action).toBe('wait');
    const opens = d.action === 'wait' ? d.sendAt! : 0;
    expect(opens).toBeGreaterThan(h.clock.t);
    await h.run(opens - h.clock.t - 60_000); // not yet
    expect(h.delivered).toEqual([]);
    await h.tick();
    await h.run(60_000);
    await h.run(60_000);
    expect(h.delivered).toEqual([{ messageId: 'm1', threadId: 'w', provider: 'claude-code', model: 'opus' }]);
  });

  it('a message whose model was picked is delivered once, on the picked model, never moved', async () => {
    const h = await overLine();
    h.threads.set('w', { status: 'idle', provider: 'claude-code', model: 'opus' });
    const d = await h.send('m1', 'w', { provider: 'claude-code', model: 'opus' });
    expect(d.action).toBe('wait');
    expect(h.threads.get('w')).toMatchObject({ provider: 'claude-code', model: 'opus' });
    // A later message without a pick doesn't move the thread either.
    await h.send('m2', 'w');
    expect(h.threads.get('w')!.provider).toBe('claude-code');
    expect(h.delivered).toEqual([]);
  });

  it('two held messages on one thread are each delivered once, in order, on the new lane', async () => {
    const h = await overLine();
    h.threads.set('w', { status: 'idle', provider: 'claude-code', model: 'opus' });
    await h.send('m1', 'w');
    await h.run(1000);
    expect(h.delivered.map((d) => d.messageId)).toEqual(['m1']);
    await h.send('m2', 'w'); // sent while m1's turn runs: the thread already holds its slot
    await h.end('w');
    await h.run(10_000);
    await h.run(60_000);
    expect(h.delivered).toEqual([
      { messageId: 'm1', threadId: 'w', provider: 'codex', model: 'gpt-5' },
      { messageId: 'm2', threadId: 'w', provider: 'codex', model: 'gpt-5' },
    ]);
  });
});
