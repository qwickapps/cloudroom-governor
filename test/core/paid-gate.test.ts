// Regression tests for the paid-key gate: it holds with or without a route, on lease moves, for hand-set priorities,
// right after turns finish, for lanes with no policy, and a key edit or removal never loses what was set or spent.
import { describe, expect, it } from 'vitest';
import { deleteKey, estimateReading, getKey, recordEstimatedSpend, saveReading, setKey, type KeyReading } from '../../src/core/keys.js';
import { upsertPolicy } from '../../src/core/policies.js';
import { setRoute } from '../../src/core/routes.js';
import { input, setup } from '../helpers.js';

const MIN = 60_000;
const reading = (at: number, o: Partial<KeyReading> = {}): KeyReading => ({
  key_id: 'k', at, origin: 'provider', usage_daily: 0, usage_weekly: 0, usage_monthly: 0, limit: null, limit_remaining: null, limit_reset: null, effective_remaining: null,
  effective_scope: null, effective_resets_at: null, is_free_tier: null, free_requests_used: null, free_requests_limit: null, error: null, ...o,
});
const waited = (d: { action: string; reason?: string }) => (d.action === 'wait' ? d.reason! : null);

function world() {
  const w = setup({ seed: false });
  for (const [id, provider] of [['p-free', 'acp-free-local'], ['p-pay', 'pay-api']] as const)
    upsertPolicy(w.db, { id, display_name: id, provider, model_pattern: '*', max_concurrent: 4, reserved_slots: 0 }, w.clock.t);
  const go = async (id: string, provider: string, over: Record<string, unknown> = {}) => {
    w.clock.advance(MIN / 2);
    return waited(await w.core.decide(input(id, { providerId: provider, model: 'model-x', projectId: 'proj-a', ...over })));
  };
  const fresh = (o: Partial<KeyReading> = {}) => saveReading(w.db, reading(w.clock.t, { key_id: 'k', ...o }));
  return { ...w, go, fresh };
}

describe('paid keys hold on every path', () => {
  it('1: a spent key holds its lane with no route at all', async () => {
    const w = world();
    setKey(w.db, { id: 'k', label: 'Key', source: 'pay-api', daily_usd: 1, reader: 'none' }, w.clock.t);
    w.fresh({ usage_daily: 1 });
    expect(await w.go('t1', 'pay-api')).toMatch(/Key.*daily cap/);
    w.fresh({ usage_daily: 0.2 });
    expect(await w.go('t2', 'pay-api')).toBeNull();
  });

  it('2: a thread running on a free lane cannot move to a spent paid lane, or outside an exclusive route', async () => {
    const w = world();
    setKey(w.db, { id: 'k', label: 'Key', source: 'pay-api', daily_usd: 1, reader: 'none' }, w.clock.t);
    w.fresh({ usage_daily: 1 });
    expect(await w.go('t1', 'acp-free-local')).toBeNull(); // running now, holds a lease
    expect(await w.go('t1', 'pay-api')).toMatch(/daily cap/);
    setRoute(w.db, { id: 'r', label: 'Free only', project: 'proj-a', exclusive: true, steps: [{ label: 'free', kind: 'normal', provider: 'acp-free-local' }] }, w.clock.t);
    w.fresh({ usage_daily: 0 });
    expect(await w.go('t1', 'pay-api')).toMatch(/not on this route/);
    expect(await w.go('t1', 'acp-free-local')).toBeNull(); // the lane it runs on is unchanged
  });

  it('3: a hand-set priority still scopes a project key and counts its running turns', async () => {
    const w = world();
    setKey(w.db, { id: 'k', label: 'Key', source: 'pay-api', project: 'proj-a', daily_usd: 1, turn_reserve_usd: 0.5, reader: 'none' }, w.clock.t);
    w.fresh();
    for (const t of ['h1', 'h2', 'h3']) w.core.setThreadPriority(t, 0, 'director');
    expect(await w.go('h1', 'pay-api')).toBeNull();
    expect(await w.go('h2', 'pay-api')).toMatch(/cap/);
    expect(await w.go('h3', 'pay-api')).toMatch(/cap/);
  });

  it('4: a finished turn counts at once, and recorded estimated spend is read live', async () => {
    const w = world();
    setKey(w.db, { id: 'k', label: 'Key', source: 'pay-api', daily_usd: 1, turn_reserve_usd: 0.4, reader: 'none' }, w.clock.t);
    w.fresh();
    const waits: (string | null)[] = [];
    for (const t of ['a', 'b', 'c', 'd']) {
      waits.push(await w.go(t, 'pay-api'));
      await w.core.threadEnded(t, 'thread idle');
    }
    expect(waits.map((x) => x === null)).toEqual([true, true, false, false]);
    const e = world();
    setKey(e.db, { id: 'e', label: 'Estimated', source: 'est-api', daily_usd: 1, reader: 'estimate', price_per_mtok_usd: 10 }, e.clock.t);
    upsertPolicy(e.db, { id: 'p-est', display_name: 'p-est', provider: 'est-api', model_pattern: '*', max_concurrent: 4, reserved_slots: 0 }, e.clock.t);
    expect(await e.go('x', 'est-api')).toBeNull();
    recordEstimatedSpend(e.db, 'e', 500_000, e.clock.t); // $5, no poll in between
    expect(await e.go('y', 'est-api')).toMatch(/daily cap/);
  });

  it('5: a lane with no policy still holds a reserve, and cannot hide estimated spend', async () => {
    const w = setup({ seed: false });
    setKey(w.db, { id: 'k', label: 'Key', source: 'nopolicy-api', daily_usd: 1, turn_reserve_usd: 0.6, reader: 'none' }, w.clock.t);
    saveReading(w.db, reading(w.clock.t, { key_id: 'k' }));
    const go = async (id: string) => { w.clock.advance(MIN / 2); return waited(await w.core.decide(input(id, { providerId: 'nopolicy-api', model: 'm', projectId: 'proj-a' }))); };
    expect(await go('a')).toBeNull();
    expect(await go('b')).toMatch(/cap/);
    setKey(w.db, { id: 'e', label: 'Estimated', source: 'nopolicy-api2', daily_usd: 1, reader: 'estimate', price_per_mtok_usd: 10 }, w.clock.t);
    w.clock.advance(MIN / 2);
    expect(waited(await w.core.decide(input('c', { providerId: 'nopolicy-api2', model: 'm', projectId: 'proj-a' })))).toMatch(/no policy, so Optimus cannot count its tokens/);
  });

  it('6: editing one field keeps the others, as the preview shows', () => {
    const w = world();
    setKey(w.db, { id: 'k', label: 'Key', source: 'pay-api', daily_usd: 1, weekly_usd: 3, monthly_usd: 9, turn_reserve_usd: 0.2, reader: 'openrouter', secret_slot: 'paid_key_secret_1' }, w.clock.t);
    const k = setKey(w.db, { id: 'k', source: 'pay-api', monthly_usd: 8 }, w.clock.t);
    expect([k.daily_usd, k.weekly_usd, k.monthly_usd, k.turn_reserve_usd, k.reader, k.secret_slot]).toEqual([1, 3, 8, 0.2, 'openrouter', 'paid_key_secret_1']);
    expect(setKey(w.db, { id: 'k', source: 'pay-api', daily_usd: null }, w.clock.t).daily_usd).toBeNull(); // an explicit null clears
  });

  it('7: removing a key keeps its spend, so re-adding it does not reset it', () => {
    const w = world();
    const def = { id: 'k', label: 'Key', source: 'est-api', daily_usd: 9, reader: 'estimate' as const, price_per_mtok_usd: 10 };
    setKey(w.db, def, w.clock.t);
    recordEstimatedSpend(w.db, 'k', 500_000, w.clock.t);
    deleteKey(w.db, 'k');
    expect(getKey(w.db, 'k')).toBeUndefined();
    setKey(w.db, def, w.clock.t);
    expect(estimateReading(w.db, 'k', w.clock.t).usage_daily).toBe(5);
  });

  it('8: a step that cannot take work (no policy, not ready, or a machine only) does not hold up later work', async () => {
    const w = world();
    setRoute(w.db, { id: 'r', label: 'Route', project: 'proj-a', exclusive: false, steps: [
      { label: 'missing', kind: 'normal', provider: 'not-installed' },
      { label: 'machine only', kind: 'normal', machine: 'host-9' },
      { label: 'free', kind: 'normal', provider: 'acp-free-local' },
    ] }, w.clock.t);
    expect(await w.go('t1', 'acp-free-local')).toBeNull();
  });
});
