// #36: machines are named in every message the server builds for a person (status, pools, explain,
// logs, events, change lines, Ask). Cloudroom's host ids stay internal: a machine Cloudroom names is
// called by its name, an offline one "name (offline)", one it doesn't list "an unknown machine".
// Sanitized fixture: made-up ids and names.
import { createFakePluginHost, makeHostResponse, makeMessageDispatchHookContext, makeThreadResponse } from '@cloudroom-dev/plugin-sdk/testing';
import { beforeAll, describe, expect, it } from 'vitest';
import { createPlugin } from '../../server.js';
import { FakeClock } from '../helpers.js';
import { TEST_POLICIES } from '../fixtures/example-policies.js';

const STUDIO = 'host_9f2c41';
const BUILD = 'host_77ab02';
const GONE = 'host_dead00';
const HOUR = 3_600_000;
const DAY = 86_400_000;

/** Every string meant for a person in a reply: ids and keys are left out (they stay internal). */
const ID_KEYS = new Set(['id', 'key', 'hostId', 'host_id', 'machines', 'hosts', 'provider', 'quota_provider', 'account', 'pool', 'policy_id', 'thread_id', 'threadId', 'environmentHostId']);
function texts(v: unknown, key = ''): string[] {
  if (ID_KEYS.has(key)) return [];
  if (typeof v === 'string') return [v];
  if (Array.isArray(v)) return v.flatMap((x) => texts(x));
  if (v && typeof v === 'object') return Object.entries(v).flatMap(([k, x]) => texts(x, k));
  return [];
}

const out: Record<string, string> = {};

beforeAll(async () => {
  const clock = new FakeClock();
  let failing = false;
  const week = { status: 'ok', accountEmail: null, planLabel: null, windows: [{ label: '7d', usedPercent: 30, resetsAt: new Date(clock.t + 3 * DAY).toISOString() }] };
  const host = createFakePluginHost({
    pluginId: 'usage-governor',
    sdk: {
      threads: {
        getPluginMetadata: () => ({}),
        get: ({ threadId }: { threadId: string }) => ({ ...makeThreadResponse({ id: threadId, status: 'idle' }), projectId: 'p' }),
        update: () => ({ ok: true }),
        stop: () => ({ ok: true }),
        send: () => ({ ok: true }),
        list: () => [],
        events: { list: () => [] },
      } as never,
      hosts: {
        list: async () => [makeHostResponse({ id: STUDIO, name: 'Studio Mac' }), makeHostResponse({ id: BUILD, name: 'Build Box', status: 'disconnected' as const })],
      } as never,
      providers: { list: () => [], models: () => ({ models: [] }) } as never,
      system: {
        providerStates: () => ({ providers: ['claude-code', 'codex'].map((providerId) => ({ providerId, status: 'ready' })) }),
        // No email: each machine's Codex is its own account ("codex@<host>" inside Optimus).
        usageLimits: ({ hostId }: { hostId?: string } = {}) => ({ codex: failing && hostId ? { status: 'error', message: 'usage endpoint failed' } : week }),
      } as never,
    },
  });
  await createPlugin({
    clock,
    seedPolicies: TEST_POLICIES, hostRoom: null,
    complete: async (a) => {
      out.askPrompt = a.prompt;
      return { reply: 'ok', threadId: null, change: null };
    },
  })(host.bb);
  const tick = async () => {
    const svc = host.harness.runService('control-loop');
    await new Promise((r) => setTimeout(r, 20));
    svc.controller.abort();
    await svc.done;
  };
  const hook = host.harness.registrations.hooks['message.dispatch']!;
  const dispatch = (id: string, hostId: string) =>
    hook(
      makeMessageDispatchHookContext({
        thread: { id, title: `Thread ${id}`, parentThreadId: null, originPluginId: null },
        requestedExecution: { providerId: 'codex', model: 'gpt-6-astra' },
        host: makeHostResponse({ id: hostId }),
      } as never),
    );
  for (const [id, h] of [['on-studio', STUDIO], ['on-build', BUILD], ['on-gone', GONE]] as const) {
    await dispatch(id, h);
    await host.harness.emitThreadEvent('thread.idle', { thread: makeThreadResponse({ id, status: 'idle' }) } as never);
  }
  await tick();
  clock.advance(10 * 60_000);
  await tick();
  // Then each machine's reading fails: the event says which account, by machine name.
  failing = true;
  for (let i = 0; i < 3; i++) {
    clock.advance(HOUR);
    await tick();
  }
  const cli = async (args: string[]) => (await host.harness.runCli(args)).stdout ?? '';
  out.statusCli = await cli(['status']);
  out.poolsCli = await cli(['pools']);
  out.logsCli = await cli(['logs']);
  out.explainCli = (await Promise.all(['on-studio', 'on-build', 'on-gone'].map((t) => cli(['explain', t])))).join('\n');
  const rpc = (m: string, input: unknown) => host.harness.callRpc(m, input);
  out.status = texts(await rpc('status', null)).join('\n');
  out.pools = texts(await rpc('pools', null)).join('\n');
  out.logs = texts(await rpc('logs.query', {})).join('\n');
  out.explain = texts(await Promise.all(['on-studio', 'on-build', 'on-gone'].map((threadId) => rpc('threads.explain', { threadId })))).join('\n');
  out.changes = texts(await rpc('changes.list', {})).join('\n');
  out.ask = texts(await rpc('ask', { text: 'Which machines is Codex read on?' })).join('\n');
});

describe('machine names in server-built messages (#36)', () => {
  const where = ['statusCli', 'poolsCli', 'logsCli', 'explainCli', 'status', 'pools', 'logs', 'explain', 'changes', 'ask', 'askPrompt'];
  for (const w of where)
    it(`${w}: no Cloudroom host id reaches the text`, () => {
      expect(out[w]).toBeDefined();
      expect(out[w]).not.toMatch(/host_/);
    });

  it('names a machine Cloudroom lists, marks an offline one, and says "an unknown machine" for one it does not', () => {
    const all = `${out.poolsCli}\n${out.logs}\n${out.askPrompt}`;
    expect(all).toContain('Studio Mac');
    expect(all).toContain('Build Box (offline)');
    expect(all).toContain('an unknown machine');
  });

  it('says whose usage check failed by the machine name', () => {
    expect(out.logs).toMatch(/Codex on Studio Mac/);
  });
});
