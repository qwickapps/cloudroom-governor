// Paid keys through the plugin: set up as an undoable change, read from a fake provider with the secret
// held only on the server, shown with spend, what is left, resets, source and freshness, and honest when
// there is no secret or the provider fails. No real key or call: the HTTP client is a fake, the key is a placeholder.
import { createFakePluginHost, makeHostResponse, makeMessageDispatchHookContext } from '@cloudroom-dev/plugin-sdk/testing';
import { describe, expect, it } from 'vitest';
import { createPlugin } from '../../server.js';
import type { FetchLike } from '../../src/core/keys.js';
import { FakeClock } from '../helpers.js';
import { TEST_POLICIES } from '../fixtures/example-policies.js';

const SECRET = 'placeholder-secret-not-a-real-key';
const DOC = { data: { limit: 50, limit_reset: 'monthly', limit_remaining: 41.5, usage_daily: 0.8, usage_weekly: 2.1, usage_monthly: 8.5, is_free_tier: false,
  effective_budget: { scope: 'key_limit', limit_usd: 50, spend_usd: 8.5, remaining_usd: 41.5, reset_interval: 'monthly', resets_at: '2027-01-01T00:00:00.000Z', include_byok: false },
  free_model_daily_requests: { used: 3, limit: 1000, remaining: 997 } } };

async function load(o: { secret?: string | undefined; fetch?: FetchLike; secrets?: () => Record<string, string | undefined>; fail?: boolean } = {}) {
  const clock = new FakeClock();
  const calls: { url: string; auth: string }[] = [];
  const keyFetch: FetchLike =
    o.fetch ?? (async (url, init) => { calls.push({ url, auth: init.headers.Authorization ?? '' }); return { ok: true, status: 200, json: async () => DOC }; });
  const host = createFakePluginHost({
    pluginId: 'usage-governor',
    sdk: {
      threads: { getPluginMetadata: () => ({}), get: () => ({}), list: () => [], update: () => ({ ok: true }), stop: () => ({ ok: true }), send: () => ({ ok: true }), events: { list: () => [] } } as never,
      hosts: { list: async () => [makeHostResponse({ id: 'h1', name: 'Machine A' })] } as never,
      providers: { list: () => [], models: () => ({ providers: [], models: [], selectedOnlyModels: [], modelLoadError: null }) } as never,
      system: { providerStates: () => ({ providers: [] }), usageLimits: () => ({}) } as never,
    },
  });
  await createPlugin({ clock, complete: null, seedPolicies: TEST_POLICIES, hostRoom: null, keySecret: (slot: string) => { if (o.fail) throw new Error('boom'); return Promise.resolve(o.secrets ? o.secrets()[slot] : o.secret); }, keyFetch })(host.bb);
  const rpc = (m: string, input: unknown = null) => host.harness.callRpc(m, input) as Promise<Rec>;
  const hook = host.harness.registrations.hooks['message.dispatch']!;
  const dispatch = (id: string, providerId: string, model: string) =>
    hook(makeMessageDispatchHookContext({ thread: { id, title: id, parentThreadId: 'lead', originPluginId: null }, requestedExecution: { providerId, model, permissionMode: 'accept-edits' }, parentThreadId: 'lead', initiator: 'agent', host: makeHostResponse({ id: 'h1' }) } as never));
  return { rpc, clock, calls, dispatch, host };
}

type Rec = Record<string, never> & Record<string, unknown> & { keys: KeyListRow[]; routes: RouteRow[]; change: { id: number } };
interface KeyListRow { key: { id: string }; status: Record<string, unknown> & { caps: { window: string; cap: number; used: number | null; remaining: number | null; resetsAt: unknown }[] }; reading: Record<string, unknown> }
interface RouteRow { id: string }
const KEY = { id: 'k1', label: 'Example key', source: 'openrouter', daily_usd: 2, weekly_usd: 10, monthly_usd: 30, turn_reserve_usd: 0.25, reader: 'openrouter', secret_slot: 'paid_key_secret_1' };

describe('paid keys in the plugin', () => {
  it('are set as an undoable change, with a before and after, and refuse bad amounts', async () => {
    const { rpc } = await load();
    const preview = await rpc('changes.preview', { ops: [{ kind: 'paidKey', input: KEY }] });
    expect(JSON.stringify(preview)).toContain('daily $2, weekly $10, monthly $30');
    const applied = await rpc('changes.apply', { title: 'Add a paid key', ops: [{ kind: 'paidKey', input: KEY }] });
    expect(applied).toMatchObject({ ok: true });
    expect((await rpc('keys.list')).keys.map((k) => k.key.id)).toEqual(['k1']);
    const undone = await rpc('changes.undo', { id: applied.change.id });
    expect(undone).toMatchObject({ ok: true });
    expect((await rpc('keys.list')).keys).toEqual([]);
    expect(await rpc('changes.apply', { title: 'bad', ops: [{ kind: 'paidKey', input: { ...KEY, daily_usd: -3 } }] })).toMatchObject({ ok: false, error: expect.stringMatching(/amount of USD/) });
  });

  it('read the provider with the secret in the request header only, and show spend, left, resets, source and freshness', async () => {
    const { rpc, calls } = await load({ secret: SECRET });
    await rpc('changes.apply', { title: 'Add a paid key', ops: [{ kind: 'paidKey', input: KEY }] });
    expect(await rpc('keys.refresh', { id: 'k1' })).toEqual({ ok: true, error: null });
    expect(calls).toEqual([{ url: 'https://openrouter.ai/api/v1/key', auth: `Bearer ${SECRET}` }]);
    const listed = await rpc('keys.list');
    const k = listed.keys[0]!;
    expect(k.status).toMatchObject({ admits: true, origin: 'provider', fresh: true, ageMs: 0 });
    expect(k.status.caps.map((c) => [c.window, c.cap, c.used, c.remaining])).toEqual([['daily', 2, 0.8, 0.95], ['weekly', 10, 2.1, 7.65], ['monthly', 30, 8.5, 21.25]]);
    expect(k.status.caps.every((c) => typeof c.resetsAt === 'number')).toBe(true);
    expect(k.status.provider).toMatchObject({ limit: 50, remaining: 41.5, reset: 'monthly' });
    expect(k.reading).toMatchObject({ effective_scope: 'key_limit', free_requests_used: 3 });
    // Nothing the page gets carries the secret.
    expect(JSON.stringify(listed)).not.toContain(SECRET);
  });

  it('say so when there is no secret, or the provider refuses, instead of guessing', async () => {
    const none = await load({ secret: undefined });
    await none.rpc('changes.apply', { title: 'k', ops: [{ kind: 'paidKey', input: KEY }] });
    await none.rpc('keys.refresh', { id: 'k1' });
    const a = (await none.rpc('keys.list')).keys[0]!;
    expect(a.status).toMatchObject({ admits: false, reason: expect.stringMatching(/couldn't be read \(no secret is set in Optimus's paid_key_secret_1 setting\)/) });
    const refused = await load({ secret: SECRET, fetch: async () => ({ ok: false, status: 401, json: async () => ({}) }) });
    await refused.rpc('changes.apply', { title: 'k', ops: [{ kind: 'paidKey', input: KEY }] });
    await refused.rpc('keys.refresh', { id: 'k1' });
    const b = (await refused.rpc('keys.list')).keys[0]!;
    expect(b.status).toMatchObject({ admits: false, reason: expect.stringMatching(/refused the key \(HTTP 401\)/) });
    expect(JSON.stringify(b)).not.toContain(SECRET);
  });
});

describe('routes through the plugin', () => {
  it('are set as an undoable change and listed', async () => {
    const { rpc } = await load();
    const route = { id: 'r1', label: 'Example route', project: 'proj-a', exclusive: true, steps: [{ label: 'Local', provider: 'acp-free-local' }, { label: 'Paid', kind: 'emergency-only', provider: 'pay-api', key_id: 'k1' }] };
    const applied = await rpc('changes.apply', { title: 'Add a route', ops: [{ kind: 'route', input: route }] });
    expect(applied).toMatchObject({ ok: true });
    expect((await rpc('routes.list')).routes[0]).toMatchObject({ id: 'r1', exclusive: true, steps: [{ label: 'Local' }, { label: 'Paid', kind: 'emergency-only', key_id: 'k1' }] });
    await rpc('changes.undo', { id: applied.change.id });
    expect((await rpc('routes.list')).routes).toEqual([]);
    expect(await rpc('changes.apply', { title: 'bad', ops: [{ kind: 'route', input: { id: 'r2', steps: [{ label: 'Nothing' }] } }] })).toMatchObject({ ok: false, error: expect.stringMatching(/names no lane/) });
  });

  it('two slots holding the same actual key are one key: neither spends as if it had its own budget', async () => {
    const same = await load({ secrets: () => ({ paid_key_secret_1: 'fake-secret-one', paid_key_secret_2: 'fake-secret-one' }) });
    await same.rpc('changes.apply', { title: 'two keys', ops: [{ kind: 'paidKey', input: KEY }, { kind: 'paidKey', input: { ...KEY, id: 'k2', label: 'Second key', project: 'proj-b', secret_slot: 'paid_key_secret_2' } }] });
    for (const id of ['k1', 'k2']) await same.rpc('keys.refresh', { id });
    for (const row of (await same.rpc('keys.list')).keys) expect(row.status).toMatchObject({ admits: false, reason: expect.stringMatching(/holds the same inference key as/) });
    const apart = await load({ secrets: () => ({ paid_key_secret_1: 'fake-secret-one', paid_key_secret_2: 'fake-secret-two' }) });
    await apart.rpc('changes.apply', { title: 'two keys', ops: [{ kind: 'paidKey', input: KEY }, { kind: 'paidKey', input: { ...KEY, id: 'k2', label: 'Second key', project: 'proj-b', secret_slot: 'paid_key_secret_2' } }] });
    for (const id of ['k1', 'k2']) await apart.rpc('keys.refresh', { id });
    for (const row of (await apart.rpc('keys.list')).keys) expect(row.status).toMatchObject({ admits: true });
  });

  it('a changed secret never reuses the old reading', async () => {
    let secret: string | undefined = 'fake-secret-one';
    const t = await load({ secrets: () => ({ paid_key_secret_1: secret }) });
    await t.rpc('changes.apply', { title: 'k', ops: [{ kind: 'paidKey', input: KEY }] });
    await t.rpc('keys.refresh', { id: 'k1' });
    expect((await t.rpc('keys.list')).keys[0]!.status).toMatchObject({ admits: true });
    secret = 'fake-secret-two';
    expect((await t.rpc('keys.list')).keys[0]!.status).toMatchObject({ admits: false, reason: expect.stringMatching(/secret changed since the last reading/) });
    secret = undefined;
    expect((await t.rpc('keys.list')).keys[0]!.status).toMatchObject({ admits: false, reason: expect.stringMatching(/can't be verified/) });
    secret = 'fake-secret-two';
    await t.rpc('keys.refresh', { id: 'k1' });
    expect((await t.rpc('keys.list')).keys[0]!.status).toMatchObject({ admits: true });
  });

  it('a dispatch error holds work a route or paid key governs (any tier), and lets other work through', async () => {
    const t = await load({ fail: true });
    await t.rpc('changes.apply', { title: 'k', ops: [{ kind: 'paidKey', input: { ...KEY, source: 'acme-api' } }] });
    // The key governs this lane; the check cannot run, so it waits and is asked again.
    expect(await t.dispatch('governed', 'acme-api', 'model-x')).toMatchObject({ action: 'wait', reason: expect.stringMatching(/could not be checked/) });
    // A lane no route or key decides still fails open.
    expect(await t.dispatch('plain', 'claude-code', 'claude-sonnet-5-5')).toMatchObject({ action: 'proceed' });
  });

  it('reads keys more often than they go stale, whatever the poll setting says', async () => {
    const t = await load({ secret: SECRET });
    await t.rpc('settings.update', { quota_poll_ms: 3_600_000, quota_stale_ms: 120_000 });
    await t.rpc('changes.apply', { title: 'k', ops: [{ kind: 'paidKey', input: KEY }] });
    const tick = async () => { const svc = t.host.harness.runService('control-loop'); await new Promise((r) => setTimeout(r, 30)); svc.controller.abort(); await svc.done; };
    await tick();
    const first = t.calls.length;
    t.clock.advance(70_000); // past half the stale limit, far below the poll setting
    await tick();
    expect(t.calls.length).toBeGreaterThan(first);
  });
});
