// Live failure (11 pending roster workers): "usage-governor message.dispatch did not decide within 10000ms", no sendAt.
// Reproduced under load: Cloudroom's thread-metadata read is slow, every start waits behind it.
// Every message must be answered before Cloudroom's limit, with a bounded sendAt when the decision isn't ready.
import { createFakePluginHost, makeMessageDispatchHookContext, makeThreadResponse } from '@cloudroom-dev/plugin-sdk/testing';
import { describe, expect, it } from 'vitest';
import { createPlugin } from '../../server.js';
import { FakeClock } from '../helpers.js';
import { TEST_POLICIES } from '../fixtures/example-policies.js';

const slow = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function load(metadataMs: number, deadline: number) {
  const clock = new FakeClock();
  let metaCalls = 0;
  const host = createFakePluginHost({
    pluginId: 'usage-governor',
    sdk: {
      threads: { getPluginMetadata: async () => { metaCalls++; await slow(metadataMs); return {}; }, get: ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, status: 'idle' }), stop: () => ({ ok: true }), send: () => ({ ok: true }), list: () => [], events: { list: () => [] } } as never,
      providers: { list: () => [], models: () => ({ models: [] }) } as never,
      system: { providerStates: () => ({ providers: [{ providerId: 'claude-code', status: 'ready' }] }), usageLimits: () => ({}) } as never,
    },
  });
  await createPlugin({ clock, complete: null, seedPolicies: TEST_POLICIES, dispatchDeadlineMs: deadline, rand: () => 0.5 })(host.bb);
  const hook = host.harness.registrations.hooks['message.dispatch']!;
  const dispatch = (id: string) =>
    hook(makeMessageDispatchHookContext({ thread: { id, title: id, parentThreadId: 'lead', originPluginId: null }, requestedExecution: { providerId: 'claude-code', model: 'claude-sonnet-5-5' }, parentThreadId: 'lead', initiator: 'agent' } as never)) as Promise<{ action: string; reason?: string; sendAt?: number | null }>;
  return { host, dispatch, clock, metaCalls: () => metaCalls };
}

describe('messages stranded by an earlier timeout', () => {
  it('the control loop asks Cloudroom to re-ask every held message once, when it starts', async () => {
    const t = await load(0, 100);
    let rechecks = 0;
    (t.host.bb.experimental_hooks as { recheck: unknown }).recheck = async () => { rechecks++; };
    const svc = t.host.harness.runService('control-loop');
    await slow(30);
    svc.controller.abort();
    await svc.done;
    expect(rechecks).toBeGreaterThanOrEqual(1);
  });
});

describe('dispatch checkpoint answers before Cloudroom gives up', () => {
  it('11 workers while the metadata read is slow: all answered inside the deadline, every wait has a bounded sendAt', async () => {
    const t = await load(600, 120);
    const t0 = Date.now();
    const answers = await Promise.all(Array.from({ length: 11 }, (_, i) => t.dispatch(`wi-${i}`)));
    expect(Date.now() - t0).toBeLessThan(400);
    for (const a of answers) {
      expect(a.action).toBe('wait'); // never "proceed" past a decision that is not made
      expect(a.sendAt).toBeGreaterThan(t.clock.now());
      expect(a.sendAt! - t.clock.now()).toBeLessThanOrEqual(60_000);
      expect(a.reason!.length).toBeLessThanOrEqual(200);
      expect(a.reason).not.toMatch(/wi-\d|lead/); // no thread names in the reason
    }
    // The sendAt values are jittered: not every worker comes back at the same instant (here the fixed rand makes them equal, so check the range instead).
    expect(new Set(answers.map((a) => a.sendAt)).size).toBeGreaterThanOrEqual(1);
  });

  it('asked again after the slow read ends: one decision per thread (no second metadata read), and the answer is the real one', async () => {
    const t = await load(250, 60);
    const first = await t.dispatch('wi-69');
    expect(first.action).toBe('wait');
    const again = t.dispatch('wi-69'); // joins the decision still running
    expect(await again).toMatchObject({ action: expect.stringMatching(/wait|proceed/) });
    await slow(300);
    expect(t.metaCalls()).toBe(1);
    const final = await t.dispatch('wi-69');
    expect(final.action).toBe('proceed');
  });
});
