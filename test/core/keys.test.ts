// Paid keys (per-key daily, weekly and monthly USD controls). Generic, sanitized values only: no real
// key, no real spend, and the amounts below are examples chosen for the tests, not defaults.
import { describe, expect, it } from 'vitest';
import { estimateReading, getKey, getReading, keyStatus, listKeys, nextReset, parseOpenRouterKey, readOpenRouterKey, recordEstimatedSpend, saveReading, setKey, windowStart, type FetchLike, type KeyReading, type PaidKey } from '../../src/core/keys.js';
import { upsertPolicy } from '../../src/core/policies.js';
import { input, memoryDb, setup } from '../helpers.js';

const MIN = 60_000;
const NOW = Date.UTC(2026, 11, 23, 15, 30); // Wednesday
const key = (o: Partial<PaidKey> = {}): PaidKey => ({
  id: 'k1', label: 'Key one', source: 'openrouter', machine: null, project: null, daily_usd: 2, weekly_usd: 10, monthly_usd: 30, turn_reserve_usd: 0.5,
  reader: 'openrouter', price_per_mtok_usd: null, secret_slot: 'paid_key_secret_1', enabled: true, updated_at: NOW, ...o,
});
const reading = (o: Partial<KeyReading> = {}): KeyReading => ({
  key_id: 'k1', at: NOW - MIN, origin: 'provider', usage_daily: 0.4, usage_weekly: 3, usage_monthly: 9, limit: null, limit_remaining: null, limit_reset: null,
  effective_remaining: null, effective_scope: null, effective_resets_at: null, is_free_tier: null, free_requests_used: null, free_requests_limit: null, error: null, ...o,
});
const st = (k: PaidKey, r: KeyReading | undefined, inflight = 0) => keyStatus(k, r, NOW, { inflight, staleMs: 15 * MIN });

describe('windows reset in UTC', () => {
  it('the day, the Monday week and the month', () => {
    expect(new Date(windowStart('daily', NOW)).toISOString()).toBe('2026-12-23T00:00:00.000Z');
    expect(new Date(windowStart('weekly', NOW)).toISOString()).toBe('2026-12-21T00:00:00.000Z');
    expect(new Date(windowStart('monthly', NOW)).toISOString()).toBe('2026-12-01T00:00:00.000Z');
    expect(new Date(nextReset('daily', NOW)).toISOString()).toBe('2026-12-24T00:00:00.000Z');
    expect(new Date(nextReset('weekly', NOW)).toISOString()).toBe('2026-12-28T00:00:00.000Z');
    expect(new Date(nextReset('monthly', NOW)).toISOString()).toBe('2027-01-01T00:00:00.000Z');
  });
});

describe('the tightest cap decides, and running turns reserve against every cap', () => {
  it('admits when every cap has money left, and names the tightest', () => {
    const s = st(key(), reading());
    expect(s.admits).toBe(true);
    expect(s.caps.map((c) => [c.window, c.cap, c.used])).toEqual([['daily', 2, 0.4], ['weekly', 10, 3], ['monthly', 30, 9]]);
    // daily: 2 - 0.4 - 0.5 reserve for this turn = 1.1; weekly 6.5; monthly 20.5.
    expect(s.tightest).toEqual({ by: 'daily', remaining: 1.1, enforcedBy: 'optimus' });
    expect(s.origin).toBe('provider');
  });

  it('the weekly cap can be the tight one even when the daily one is open', () => {
    const s = st(key(), reading({ usage_weekly: 9.2 }));
    expect(s.tightest?.by).toBe('weekly');
    expect(s.admits).toBe(true);
    expect(st(key(), reading({ usage_weekly: 9.6 })).admits).toBe(false);
  });

  it('turns already running share the cap: each holds a reserve, so parallel starts cannot all pass', () => {
    const r = reading({ usage_daily: 0.4 });
    // 1.6 left in the day; each turn reserves 0.5 (the new one too): 2 running + 1 new = 1.5 -> open, 3 running + 1 new = 2.0 -> closed.
    expect(st(key(), r, 2).admits).toBe(true);
    const full = st(key(), r, 3);
    expect(full.admits).toBe(false);
    expect(full.reserveUsd).toBe(2);
    expect(full.reason).toMatch(/daily cap/);
  });

  it("the provider's own limit counts too, and is marked as the provider's to enforce", () => {
    const s = st(key(), reading({ limit: 5, limit_remaining: 0.7, limit_reset: 'weekly' }));
    expect(s.tightest).toEqual({ by: 'provider', remaining: expect.closeTo(0.2, 5), enforcedBy: 'provider' });
    expect(s.provider).toMatchObject({ limit: 5, remaining: 0.7, reset: 'weekly' });
    const spent = st(key(), reading({ limit: 5, limit_remaining: 0.3 }));
    expect(spent.admits).toBe(false);
    expect(spent.reason).toMatch(/provider's own limit/);
  });

  it('the budget that blocks first (effective_budget) counts', () => {
    const s = st(key(), reading({ effective_remaining: 0.4, effective_scope: 'workspace' }));
    expect(s.admits).toBe(false);
    expect(s.tightest?.by).toBe('provider');
  });

  it('a key with no reserve known reserves nothing, and says so through reserveUsd', () => {
    const s = st(key({ turn_reserve_usd: null }), reading(), 4);
    expect(s.reserveUsd).toBe(0);
  });
});

describe('unknown never counts as permitting', () => {
  it('no reading, a failed reading, a stale reading and a missing window all refuse, with the reason', () => {
    expect(st(key(), undefined)).toMatchObject({ admits: false, origin: 'none', reason: expect.stringMatching(/no spend reading/) });
    expect(st(key(), reading({ error: 'the provider could not be reached' }))).toMatchObject({ admits: false, reason: expect.stringMatching(/couldn't be read/) });
    const stale = st(key(), reading({ at: NOW - 40 * MIN }));
    expect(stale).toMatchObject({ admits: false, fresh: false, ageMs: 40 * MIN });
    expect(stale.reason).toMatch(/40 min old/);
    const partial = st(key(), reading({ usage_weekly: null }));
    expect(partial.admits).toBe(false);
    expect(partial.reason).toMatch(/weekly spend isn't reported/);
  });

  it('a key with no cap and no provider limit has no budget to permit; a switched-off key refuses', () => {
    expect(st(key({ daily_usd: null, weekly_usd: null, monthly_usd: null }), reading()).reason).toMatch(/no cap set/);
    expect(st(key({ enabled: false }), reading()).reason).toMatch(/switched off/);
  });
});

describe('OpenRouter GET /api/v1/key', () => {
  const doc = {
    data: {
      label: 'sk-or-v1-0e6…1c96', limit: 500, limit_reset: 'weekly', limit_remaining: 406.54, include_byok_in_limit: false,
      effective_budget: { scope: 'key_limit', limit_usd: 500, spend_usd: 93.46, remaining_usd: 406.54, reset_interval: 'weekly', resets_at: '2026-12-28T00:00:00.000Z', include_byok: false },
      usage: 420, usage_daily: 93.46, usage_weekly: 93.46, usage_monthly: 420, byok_usage: 0, is_free_tier: false,
      free_model_daily_requests: { used: 4, limit: 1000, remaining: 996 },
    },
  };

  it('is read into the fields Optimus shows', () => {
    const r = parseOpenRouterKey(doc, 'k1', NOW);
    expect(r).toMatchObject({ origin: 'provider', usage_daily: 93.46, usage_weekly: 93.46, usage_monthly: 420, limit: 500, limit_remaining: 406.54, limit_reset: 'weekly', effective_remaining: 406.54, effective_scope: 'key_limit', is_free_tier: false, free_requests_used: 4, free_requests_limit: 1000, error: null });
    expect(r.effective_resets_at).toBe(Date.parse('2026-12-28T00:00:00.000Z'));
  });

  it('is fetched with the key in the Authorization header only, and the key never reaches a result or an error', async () => {
    const secret = 'sk-or-v1-test-secret-value';
    const seen: { url: string; headers: Record<string, string> }[] = [];
    const ok: FetchLike = async (url, init) => { seen.push({ url, headers: init.headers }); return { ok: true, status: 200, json: async () => doc }; };
    const r = await readOpenRouterKey(ok, secret, 'k1', NOW);
    expect(seen[0]).toMatchObject({ url: 'https://openrouter.ai/api/v1/key', headers: { Authorization: `Bearer ${secret}` } });
    expect(JSON.stringify(r)).not.toContain(secret);
    const refused = await readOpenRouterKey(async () => ({ ok: false, status: 401, json: async () => ({}) }), secret, 'k1', NOW);
    expect(refused.error).toMatch(/refused the key \(HTTP 401\)/);
    const down = await readOpenRouterKey(async () => { throw new Error(`connect failed for Bearer ${secret}`); }, secret, 'k1', NOW);
    expect(down.error).toBe('the provider could not be reached');
    for (const x of [refused, down]) expect(JSON.stringify(x)).not.toContain(secret);
    const odd = await readOpenRouterKey(async () => ({ ok: true, status: 200, json: async () => ({}) }), secret, 'k1', NOW);
    expect(odd.error).toMatch(/no data/);
    expect(st(key(), refused).admits).toBe(false);
  });
});

describe('a provider that reports no spend: Optimus estimates from tokens, and says so', () => {
  it('records estimated spend at the owner price and reads it back per window', () => {
    const db = memoryDb();
    setKey(db, { id: 'est', source: 'acme', reader: 'estimate', price_per_mtok_usd: 4, turn_reserve_usd: 0.1, daily_usd: 1, monthly_usd: 20 }, NOW);
    expect(recordEstimatedSpend(db, 'est', 250_000, NOW - 60 * MIN)).toBeCloseTo(1, 5);
    // Yesterday: counts for the month, not the day.
    recordEstimatedSpend(db, 'est', 500_000, NOW - 24 * 60 * MIN);
    const r = estimateReading(db, 'est', NOW);
    expect(r).toMatchObject({ origin: 'estimate', usage_daily: expect.closeTo(1, 5), usage_monthly: expect.closeTo(3, 5) });
    const s = keyStatus(getKey(db, 'est')!, r, NOW, { inflight: 0, staleMs: MIN });
    expect(s.origin).toBe('estimate');
    // The daily cap is used up by the estimate; the weekly window has no cap set, so it is not asked.
    expect(s.admits).toBe(false);
    expect(s.reason).toMatch(/daily cap/);
  });

  it('a key with no price or reader gets no estimate at all', () => {
    const db = memoryDb();
    setKey(db, { id: 'none', source: 'acme', reader: 'none', daily_usd: 1 }, NOW);
    expect(recordEstimatedSpend(db, 'none', 1_000_000, NOW)).toBe(0);
    expect(() => setKey(db, { id: 'bad', source: 'acme', reader: 'estimate' }, NOW)).toThrow(/price per million tokens/);
  });
});

describe('one inference key has one budget', () => {
  it('refuses to declare the same secret again for another scope, which would hand it a fresh budget', () => {
    const db = memoryDb();
    setKey(db, { id: 'a', label: 'Key A', source: 'openrouter', reader: 'openrouter', secret_slot: 'paid_key_secret_1', project: 'proj-a', daily_usd: 1 }, NOW);
    expect(() => setKey(db, { id: 'b', source: 'openrouter', reader: 'openrouter', secret_slot: 'paid_key_secret_1', project: 'proj-b', daily_usd: 9 }, NOW)).toThrow(/Key A already uses that secret: one key has one budget/);
    // Editing the same key is fine, and another slot is another key.
    expect(setKey(db, { id: 'a', label: 'Key A', source: 'openrouter', reader: 'openrouter', secret_slot: 'paid_key_secret_1', daily_usd: 2 }, NOW).daily_usd).toBe(2);
    expect(setKey(db, { id: 'c', source: 'openrouter', reader: 'openrouter', secret_slot: 'paid_key_secret_2', project: 'proj-b' }, NOW).id).toBe('c');
  });
});

describe('storage', () => {
  it('saves, lists and reads back a key and its reading, and validates amounts', () => {
    const db = memoryDb();
    const k = setKey(db, { id: 'k1', label: 'Key one', source: 'openrouter', daily_usd: 2, reader: 'openrouter', secret_slot: 'paid_key_secret_1', project: 'proj-a' }, NOW);
    expect(k).toMatchObject({ id: 'k1', daily_usd: 2, weekly_usd: null, project: 'proj-a', enabled: true, secret_slot: 'paid_key_secret_1' });
    saveReading(db, reading({ limit: 5, is_free_tier: true }));
    expect(getReading(db, 'k1')).toMatchObject({ usage_daily: 0.4, limit: 5, is_free_tier: true });
    expect(listKeys(db)).toHaveLength(1);
    expect(() => setKey(db, { id: 'x', source: 's', daily_usd: -1 }, NOW)).toThrow(/amount of USD/);
    expect(() => setKey(db, { id: 'Bad Id', source: 's' }, NOW)).toThrow(/lowercase/);
  });
});

describe('estimated spend follows the tokens a thread uses', () => {
  it("is recorded on the key that pays for the thread's lane, within its project scope, and nowhere else", async () => {
    const { core, cloud, db, clock } = setup({ seed: false });
    upsertPolicy(db, { id: 'p-pay', display_name: 'p-pay', provider: 'pay-api', model_pattern: '*', max_concurrent: 4, reserved_slots: 0 }, clock.t);
    setKey(db, { id: 'mine', source: 'pay-api', reader: 'estimate', price_per_mtok_usd: 10, turn_reserve_usd: 0.1, project: 'proj-a', daily_usd: 5 }, clock.t);
    setKey(db, { id: 'other-project', source: 'pay-api', reader: 'estimate', price_per_mtok_usd: 10, turn_reserve_usd: 0.1, project: 'proj-b', daily_usd: 5 }, clock.t);
    setKey(db, { id: 'other-source', source: 'someone-else', reader: 'estimate', price_per_mtok_usd: 10, turn_reserve_usd: 0.1, daily_usd: 5 }, clock.t);
    cloud.tokens.set('t1', 0);
    await core.decide(input('t1', { providerId: 'pay-api', model: 'model-x', projectId: 'proj-a' }));
    cloud.tokens.set('t1', 200_000);
    await core.tick();
    // 200,000 tokens at $10 per million tokens is $2.00, on the one key that pays for it.
    expect(estimateReading(db, 'mine', clock.t).usage_daily).toBeCloseTo(2, 5);
    expect(estimateReading(db, 'other-project', clock.t).usage_daily).toBe(0);
    expect(estimateReading(db, 'other-source', clock.t).usage_daily).toBe(0);
  });
});

describe('no turn reserve', () => {
  it('runs turns on the key one at a time, since a running turn\'s spend is unknown until it ends', () => {
    const key = { id: 'k', label: 'Key', source: 's', daily_usd: 1, weekly_usd: null, monthly_usd: null, turn_reserve_usd: null } as never;
    const reading = { key_id: 'k', at: NOW, origin: 'provider', usage_daily: 0, usage_weekly: null, usage_monthly: null, limit: null, limit_remaining: null, limit_reset: null, effective_remaining: null, effective_scope: null, effective_resets_at: null, is_free_tier: null, free_requests_used: null, free_requests_limit: null, error: null } as never;
    expect(keyStatus({ ...(key as object), enabled: true } as never, reading, NOW, { inflight: 0, staleMs: 60_000 }).admits).toBe(true);
    expect(keyStatus({ ...(key as object), enabled: true } as never, reading, NOW, { inflight: 1, staleMs: 60_000 })).toMatchObject({ admits: false, reason: expect.stringMatching(/no turn reserve is set, so turns on this key run one at a time/) });
  });
});
