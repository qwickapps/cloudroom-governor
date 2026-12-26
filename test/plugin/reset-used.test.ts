// Marking a usage reset used reads the account at once (Dec 25: the page kept the old 95/46/14% for minutes, and the old rate-limit hold ran on),
// and the change line reads as words.
import { createFakePluginHost } from '@cloudroom-dev/plugin-sdk/testing';
import { describe, expect, it } from 'vitest';
import { createPlugin } from '../../server.js';
import { FakeClock } from '../helpers.js';
import { TEST_POLICIES } from '../fixtures/example-policies.js';

type Settings = { settings: { usage_resets: { id: string; usedAt: number | null }[] } };

async function load() {
  const clock = new FakeClock();
  let reads = 0;
  const host = createFakePluginHost({
    pluginId: 'usage-governor',
    sdk: {
      threads: { get: () => ({}), list: () => [], update: () => ({ ok: true }), stop: () => ({ ok: true }), send: () => ({ ok: true }), events: { list: () => [] }, getPluginMetadata: () => ({}) } as never,
      providers: { models: ({ providerId }: { providerId: string }) => ({ providers: [{ id: providerId, available: true }], models: [], selectedOnlyModels: [], modelLoadError: null }), list: () => [] } as never,
      system: {
        providerStates: () => ({ providers: [{ providerId: 'claude-code', status: 'ready' }] }),
        usageLimits: () => {
          reads++;
          return { 'claude-code': { status: 'ok', accountEmail: null, planLabel: null, windows: [{ label: '5h', usedPercent: 10, resetsAt: new Date(clock.t + 3 * 3_600_000).toISOString() }] } };
        },
      } as never,
    },
  });
  await createPlugin({ clock, complete: null, seedPolicies: TEST_POLICIES })(host.bb);
  const rpc = (m: string, input: unknown) => host.harness.callRpc(m, input) as Promise<never>;
  return { rpc, reads: () => reads, clock, db: () => host.bb.storage.database() };
}

describe('resets.used', () => {
  it('reads the account at once instead of waiting for the next five-minute poll', async () => {
    const t = await load();
    await t.rpc('resets.add', { account: 'claude-code', expiresAt: t.clock.t + 20 * 86_400_000, note: null });
    const id = ((await t.rpc('settings.get', null)) as Settings).settings.usage_resets[0]!.id;
    const before = t.reads();
    expect((await t.rpc('resets.used', { id })) as { ok: boolean }).toMatchObject({ ok: true });
    expect(t.reads()).toBeGreaterThan(before);
    expect(((await t.rpc('settings.get', null)) as Settings).settings.usage_resets[0]!.usedAt).not.toBeNull();
  });

  it('a repeated use of the same reset leaves its timestamp and poll count unchanged', async () => {
    const t = await load();
    await t.rpc('resets.add', { account: 'claude-code', expiresAt: t.clock.t + 20 * 86_400_000, note: null });
    const reset = async () => ((await t.rpc('settings.get', null)) as Settings).settings.usage_resets[0]!;
    const { id } = await reset();
    await t.rpc('resets.used', { id });
    const first = await reset();
    expect(first.usedAt).toBe(t.clock.t);
    const reads = t.reads();
    t.clock.advance(16 * 60_000);
    await t.rpc('resets.used', { id });
    expect(await reset()).toEqual(first);
    expect(t.reads()).toBe(reads);
  });

  it('an expiry no date can show is refused, not thrown at a RangeError', async () => {
    const t = await load();
    expect(await t.rpc('resets.add', { account: 'claude-code', expiresAt: 1e20, note: null })).toMatchObject({ ok: false, error: expect.stringMatching(/too far away/) });
    await expect(t.rpc('resets.add', { account: 'claude-code', expiresAt: Infinity, note: null })).rejects.toThrow(); // the schema refuses it before the handler
  });

  it('the change line names the reset, not [object Object]', async () => {
    const t = await load();
    await t.rpc('resets.add', { account: 'claude-code', expiresAt: Date.UTC(2027, 0, 15), note: null });
    const id = ((await t.rpc('settings.get', null)) as Settings).settings.usage_resets[0]!.id;
    await t.rpc('resets.used', { id });
    const rows = t.db().prepare(`SELECT detail FROM changes ORDER BY id DESC LIMIT 2`).all() as { detail: string }[];
    const text = rows.map((r) => r.detail).join(' ');
    expect(text).not.toMatch(/object Object/);
    expect(text).toMatch(/claude-code, expires 2027-01-15, used/);
  });
});
