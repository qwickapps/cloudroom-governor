// Regression tests for the paid-key gate: it holds with or without a route, on lease moves, for hand-set priorities,
// right after turns finish, for lanes with no policy, and a key edit or removal never loses what was set or spent.
import { describe, expect, it } from 'vitest';
import { deleteKey, estimateReading, getKey, recordEstimatedSpend, saveReading, setKey, type KeyReading } from '../../src/core/keys.js';
import { upsertPolicy } from '../../src/core/policies.js';
import { setRoute } from '../../src/core/routes.js';
import { setSource } from '../../src/core/upstreams.js';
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
    setKey(e.db, { id: 'e', label: 'Estimated', source: 'est-api', daily_usd: 1, reader: 'estimate', price_per_mtok_usd: 10, turn_reserve_usd: 0.1 }, e.clock.t);
    upsertPolicy(e.db, { id: 'p-est', display_name: 'p-est', provider: 'est-api', model_pattern: '*', max_concurrent: 4, reserved_slots: 0 }, e.clock.t);
    expect(await e.go('x', 'est-api')).toBeNull();
    await e.core.threadEnded('x', 'thread idle');
    recordEstimatedSpend(e.db, 'e', 500_000, e.clock.t); // $5, no poll in between
    expect(await e.go('y', 'est-api')).toMatch(/daily cap/);
  });

  it('5: a lane with no policy still holds a reserve, and an estimate key needs one', async () => {
    const w = setup({ seed: false });
    setKey(w.db, { id: 'k', label: 'Key', source: 'nopolicy-api', daily_usd: 1, turn_reserve_usd: 0.6, reader: 'none' }, w.clock.t);
    saveReading(w.db, reading(w.clock.t, { key_id: 'k' }));
    const go = async (id: string) => { w.clock.advance(MIN / 2); return waited(await w.core.decide(input(id, { providerId: 'nopolicy-api', model: 'm', projectId: 'proj-a' }))); };
    expect(await go('a')).toBeNull();
    expect(await go('b')).toMatch(/cap/);
    // An estimate key without a reserve cannot even be saved: Optimus cannot see a turn's tokens before it ends.
    expect(() => setKey(w.db, { id: 'e', label: 'Estimated', source: 'nopolicy-api2', daily_usd: 1, reader: 'estimate', price_per_mtok_usd: 10 }, w.clock.t)).toThrow(/needs a turn reserve/);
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
    const def = { id: 'k', label: 'Key', source: 'est-api', daily_usd: 9, reader: 'estimate' as const, price_per_mtok_usd: 10, turn_reserve_usd: 0.1 };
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
    (w.core as unknown as { readyProviders: Set<string> }).readyProviders = new Set(['acp-free-local', 'pay-api']);
    expect(await w.go('t1', 'acp-free-local')).toBeNull();
  });

  it('9: a switch inside one policy (another model, another project) is a new start, for routes and for keys', async () => {
    const w = world();
    setRoute(w.db, { id: 'r', label: 'Model A only', project: 'proj-a', exclusive: true, steps: [{ label: 'a', kind: 'normal', provider: 'pay-api', model: 'model-a' }] }, w.clock.t);
    setKey(w.db, { id: 'k', label: 'Key', source: 'pay-api', project: 'proj-a', daily_usd: 5, turn_reserve_usd: 0.1, reader: 'none' }, w.clock.t);
    w.fresh();
    w.core.setThreadPriority('s1', 0, 'director');
    expect(await w.go('s1', 'pay-api', { model: 'model-a' })).toBeNull(); // same policy p-pay throughout
    expect(await w.go('s1', 'pay-api', { model: 'model-b' })).toMatch(/not on this route/);
    expect(await w.go('s1', 'pay-api', { model: 'model-a', projectId: 'proj-b' })).toMatch(/not for this project|declared for another project/);
    expect(await w.go('s1', 'pay-api', { model: 'model-a' })).toBeNull(); // back on the lane it was admitted on
  });

  it('10: with no reserve set, turns on a key run one at a time instead of defeating the cap together', async () => {
    const w = world();
    setKey(w.db, { id: 'k', label: 'Key', source: 'pay-api', daily_usd: 1, reader: 'none' }, w.clock.t);
    w.fresh();
    expect(await w.go('a', 'pay-api')).toBeNull();
    expect(await w.go('b', 'pay-api')).toMatch(/run one at a time/);
    await w.core.threadEnded('a', 'thread idle');
    // What the finished turn spent is unknown until the key is read again, so the cap cannot leak in between.
    expect(await w.go('b', 'pay-api')).toMatch(/spend is unknown|couldn't be read/);
    w.fresh();
    expect(await w.go('b', 'pay-api')).toBeNull();
  });

  describe('a Hermes reservation (reserve) is judged like a start', () => {
    function pool() {
      const w = world();
      upsertPolicy(w.db, { id: 'p-pay', display_name: 'p-pay', provider: 'pay-api', model_pattern: '*', max_concurrent: 4, reserved_slots: 0, quota_provider: 'pay-pool' }, w.clock.t);
      return w;
    }
    it('11: a spent key, or a key it cannot place in a project, refuses it; with budget it holds a reserve until released', async () => {
      const w = pool();
      setKey(w.db, { id: 'k', label: 'Key', source: 'pay-api', project: 'proj-a', daily_usd: 1, turn_reserve_usd: 0.4, reader: 'none' }, w.clock.t);
      w.fresh({ usage_daily: 1 });
      expect(await w.core.reserve({ pool: 'pay-pool', minutes: 5, holder: 'hermes:coder', project: 'proj-a' })).toMatchObject({ ok: false, reason: expect.stringMatching(/daily cap/) });
      w.fresh();
      expect(await w.core.reserve({ pool: 'pay-pool', minutes: 5, holder: 'hermes:coder' })).toMatchObject({ ok: false, reason: expect.stringMatching(/another project or machine/) });
      const r = await w.core.reserve({ pool: 'pay-pool', minutes: 5, holder: 'hermes:coder', project: 'proj-a', priority: 0 });
      expect(r).toMatchObject({ ok: true });
      // It holds a reserve (so a thread start sees less), and releasing it counts the turn's reserve as spent.
      expect((w.db.prepare(`SELECT COUNT(*) AS n FROM key_turns`).get() as { n: number }).n).toBe(1);
      expect(await w.go('t1', 'pay-api', { projectId: 'proj-a' })).toBeNull(); // the reservation holds 0.4, this turn 0.4
      expect(await w.go('t2', 'pay-api', { projectId: 'proj-a' })).toMatch(/cap/); // a third would pass the cap
      await w.core.threadEnded('t1', 'thread idle');
      if (r.ok) expect(w.core.releaseReservation(r.id)).toBe(true);
      expect((w.db.prepare(`SELECT COUNT(*) AS n FROM key_turns`).get() as { n: number }).n).toBe(0);
      expect((w.db.prepare(`SELECT COALESCE(SUM(usd), 0) AS s FROM key_spend WHERE key_id = 'k'`).get() as { s: number }).s).toBeCloseTo(0.8);
    });
    it('12: a project route that does not allow the account refuses it, whatever the tier', async () => {
      const w = pool();
      setRoute(w.db, { id: 'r', label: 'Free only', project: 'proj-a', exclusive: true, steps: [{ label: 'free', kind: 'normal', provider: 'acp-free-local' }] }, w.clock.t);
      expect(await w.core.reserve({ pool: 'pay-pool', minutes: 5, holder: 'hermes:coder', project: 'proj-a', priority: 0 })).toMatchObject({ ok: false, reason: expect.stringMatching(/not on this route/) });
    });
  });

  it('13 (reviewer 1): a paid step waits behind an earlier step it cannot judge, but not behind one that is provably unavailable', async () => {
    const w = world();
    setKey(w.db, { id: 'k', label: 'Key', source: 'pay-api', daily_usd: 5, turn_reserve_usd: 0.1, reader: 'none' }, w.clock.t);
    w.fresh();
    w.core.setThreadPriority('u', 0, 'director');
    // A free step named only by model: Optimus cannot tell whether it can take the work, so paid never goes ahead of it.
    setRoute(w.db, { id: 'r', label: 'Route', project: 'proj-a', exclusive: false, steps: [
      { label: 'free by model', kind: 'normal', model: 'free-*' },
      { label: 'paid', kind: 'emergency-only', provider: 'pay-api', key_id: 'k' },
    ] }, w.clock.t);
    expect(await w.go('u', 'pay-api')).toMatch(/cannot tell, so paid waits/);
    // A free step on a provider that is not ready is provably unavailable: paid may go.
    setRoute(w.db, { id: 'r', label: 'Route', project: 'proj-a', exclusive: false, steps: [
      { label: 'free', kind: 'normal', provider: 'gone-local' },
      { label: 'paid', kind: 'emergency-only', provider: 'pay-api', key_id: 'k' },
    ] }, w.clock.t);
    (w.core as unknown as { readyProviders: Set<string> }).readyProviders = new Set(['acp-free-local', 'pay-api']);
    expect(await w.go('u', 'pay-api')).toBeNull();
  });

  it('14 (reviewer 2): a step cannot borrow another source\'s key budget', async () => {
    const w = world();
    setKey(w.db, { id: 'k-pay', label: 'Pay key', source: 'pay-api', daily_usd: 1, turn_reserve_usd: 0.1, reader: 'none' }, w.clock.t);
    setKey(w.db, { id: 'k-other', label: 'Other key', source: 'other-api', daily_usd: 99, turn_reserve_usd: 0.1, reader: 'none' }, w.clock.t);
    w.fresh({ usage_daily: 1 }); // k (reading row for key 'k') is not used; save both readings below
    saveReading(w.db, reading(w.clock.t, { key_id: 'k-pay', usage_daily: 1 }));
    saveReading(w.db, reading(w.clock.t, { key_id: 'k-other', usage_daily: 0 }));
    setRoute(w.db, { id: 'r', label: 'Route', project: 'proj-a', exclusive: false, steps: [{ label: 'paid', kind: 'emergency-only', provider: 'pay-api', key_id: 'k-other' }] }, w.clock.t);
    w.core.setThreadPriority('u', 0, 'director');
    expect(await w.go('u', 'pay-api')).toMatch(/pays for other-api, not pay-api/);
  });

  it('15 (reviewer 3/4): an unreported turn is never $0: it counts the reserve, or holds the key until it is read again', async () => {
    const w = world();
    setKey(w.db, { id: 'e', label: 'Estimated', source: 'pay-api', daily_usd: 1, reader: 'estimate', price_per_mtok_usd: 10, turn_reserve_usd: 0.4 }, w.clock.t);
    const waits: boolean[] = [];
    for (const t of ['a', 'b', 'c', 'd']) { waits.push((await w.go(t, 'pay-api')) === null); await w.core.threadEnded(t, 'thread idle'); } // no token counts at all
    expect(waits).toEqual([true, true, false, false]);
  });

  it('16 (reviewer 5): switching a key off never lifts its cap', async () => {
    const w = world();
    setKey(w.db, { id: 'k', label: 'Key', source: 'pay-api', daily_usd: 1, turn_reserve_usd: 0.1, reader: 'none', enabled: false }, w.clock.t);
    w.fresh();
    w.core.setThreadPriority('u', 0, 'director');
    expect(await w.go('u', 'pay-api')).toMatch(/switched off/);
  });

  it('17 (reviewer 6): overlapping steps do not make a lane wait for itself', async () => {
    const w = world();
    setRoute(w.db, { id: 'r', label: 'Route', project: 'proj-a', exclusive: true, steps: [
      { label: 'local', kind: 'normal', provider: 'acp-free-local', model: 'local/*' },
      { label: 'any', kind: 'normal', provider: 'acp-free-local' },
    ] }, w.clock.t);
    expect(await w.go('t', 'acp-free-local', { model: 'local/small' })).toBeNull();
  });

  it('18: a same-lane message on an open lease is held once the key is spent', async () => {
    const w = world();
    setKey(w.db, { id: 'k', label: 'Key', source: 'pay-api', daily_usd: 1, turn_reserve_usd: 0.1, reader: 'none' }, w.clock.t);
    w.fresh();
    expect(await w.go('t', 'pay-api')).toBeNull();
    w.fresh({ usage_daily: 1 });
    expect(await w.go('t', 'pay-api')).toMatch(/cap/);
  });

  it('19: a Hermes reservation without a project is refused when an exclusive project route excludes its account', async () => {
    const w = world();
    upsertPolicy(w.db, { id: 'p-pay', display_name: 'p-pay', provider: 'pay-api', model_pattern: '*', max_concurrent: 4, reserved_slots: 0, quota_provider: 'pay-pool' }, w.clock.t);
    setRoute(w.db, { id: 'r', label: 'Free only', project: 'proj-a', exclusive: true, steps: [{ label: 'free', kind: 'normal', provider: 'acp-free-local' }] }, w.clock.t);
    expect(await w.core.reserve({ pool: 'pay-pool', minutes: 5, holder: 'hermes:coder' })).toMatchObject({ ok: false, reason: expect.stringMatching(/name the project/) });
  });

  it('20: a lease released by the tick frees its key reserve', async () => {
    const w = world();
    setKey(w.db, { id: 'k', label: 'Key', source: 'pay-api', daily_usd: 5, turn_reserve_usd: 0.1, reader: 'none' }, w.clock.t);
    w.fresh();
    expect(await w.go('t', 'pay-api')).toBeNull();
    const lease = w.core.lease('t')!;
    (w.core as unknown as { release(l: unknown, why: string): void }).release(lease, 'test');
    expect((w.db.prepare(`SELECT COUNT(*) AS n FROM key_turns`).get() as { n: number }).n).toBe(0);
  });

  it('21: a Hermes model id ("router:vendor/model") is paid by the router key, and a spent key holds it', async () => {
    const w = world();
    upsertPolicy(w.db, { id: 'p-acp', display_name: 'p-acp', provider: 'acp-hermes', model_pattern: '*', max_concurrent: 4, reserved_slots: 0 }, w.clock.t);
    setKey(w.db, { id: 'k', label: 'Router key', source: 'openrouter', daily_usd: 1, turn_reserve_usd: 0.1, reader: 'none' }, w.clock.t);
    w.fresh({ usage_daily: 1 });
    w.core.setThreadPriority('hp', 0, 'director');
    expect(await w.go('hp', 'acp-hermes', { model: 'openrouter:vendor/model-x' })).toMatch(/Router key.*daily cap/);
  });

  it('22: a key names one of the four secret settings, never a pasted key', () => {
    const w = world();
    expect(() => setKey(w.db, { id: 'k', source: 'openrouter', reader: 'openrouter', secret_slot: 'fake-pasted-secret-value' }, w.clock.t)).toThrow(/name the setting, never paste the key here/);
  });

  it('23: moving paid -> free -> paid with the lease open still counts each paid start', async () => {
    const w = world();
    setKey(w.db, { id: 'k', label: 'Key', source: 'pay-api', daily_usd: 1, turn_reserve_usd: 0.4, reader: 'none' }, w.clock.t);
    w.fresh();
    const seen: (string | null)[] = [];
    for (const lane of ['pay-api', 'acp-free-local', 'pay-api', 'acp-free-local', 'pay-api', 'acp-free-local', 'pay-api']) seen.push(await w.go('mv', lane));
    expect(seen.filter((x) => x === null).length).toBeLessThan(seen.length); // the cap stops it before every paid start passes
  });

  it('24 (reviewer 1/2): overlapping turns each count their own tokens; a Hermes id uses the router key\'s token count', async () => {
    const w = world();
    upsertPolicy(w.db, { id: 'p-acp', display_name: 'p-acp', provider: 'acp-hermes', model_pattern: '*', max_concurrent: 4, reserved_slots: 0 }, w.clock.t);
    setKey(w.db, { id: 'e', label: 'Router estimate', source: 'openrouter', daily_usd: 50, reader: 'estimate', price_per_mtok_usd: 10, turn_reserve_usd: 0.4 }, w.clock.t);
    w.cloud.tokens.set('a', 0);
    w.cloud.tokens.set('b', 0);
    await w.go('a', 'acp-hermes', { model: 'openrouter:vendor/model-x' });
    await w.go('b', 'acp-hermes', { model: 'openrouter:vendor/model-x' });
    w.cloud.tokens.set('a', 500_000); // $5 for a; b reports nothing
    await w.core.tick();
    await w.core.threadEnded('a', 'thread idle');
    await w.core.threadEnded('b', 'thread idle');
    // a's $5 from its tokens, b's unreported turn counts its $0.40 reserve (not $0 because a had tokens).
    expect(estimateReading(w.db, 'e', w.clock.t).usage_daily).toBeCloseTo(5.4, 5);
  });

  it('25 (reviewer 3): a paid step with no named key still waits behind an earlier step that cannot be judged', async () => {
    const w = world();
    setKey(w.db, { id: 'k', label: 'Key', source: 'pay-api', daily_usd: 5, turn_reserve_usd: 0.1, reader: 'none' }, w.clock.t);
    w.fresh();
    setRoute(w.db, { id: 'r', label: 'Route', project: 'proj-a', exclusive: false, steps: [
      { label: 'free by model', kind: 'normal', model: 'free-*' },
      { label: 'paid', kind: 'normal', provider: 'pay-api' },
    ] }, w.clock.t);
    expect(await w.go('p', 'pay-api')).toMatch(/cannot tell, so paid waits/);
  });

  it('26 (reviewer 4): a reservation without a project is refused when a project route names or excludes the account', async () => {
    const w = world();
    upsertPolicy(w.db, { id: 'p-pay', display_name: 'p-pay', provider: 'pay-api', model_pattern: '*', max_concurrent: 4, reserved_slots: 0, quota_provider: 'pay-pool' }, w.clock.t);
    setRoute(w.db, { id: 'r', label: 'Ordered', project: 'proj-a', exclusive: false, steps: [{ label: 'free', kind: 'normal', provider: 'acp-free-local' }, { label: 'paid', kind: 'emergency-only', provider: 'pay-api' }] }, w.clock.t);
    expect(await w.core.reserve({ pool: 'pay-pool', minutes: 5, holder: 'hermes:coder' })).toMatchObject({ ok: false, reason: expect.stringMatching(/name the project/) });
  });

  it('27 (reviewer 5): an account step on a provider with no policy waits, and does not crash other lanes', async () => {
    const w = world();
    setRoute(w.db, { id: 'r', label: 'Route', project: 'proj-a', exclusive: false, steps: [{ label: 'ent', kind: 'last-resort', provider: 'no-policy-provider', account: 'ent-acct' }, { label: 'free', kind: 'normal', provider: 'acp-free-local' }] }, w.clock.t);
    expect(await w.go('t', 'acp-free-local')).toBeNull();
  });

  it('28 (reviewer 6): an account confirmed a few hours ago is still confirmed (a second machine is rechecked every 6 hours)', async () => {
    const w = world();
    upsertPolicy(w.db, { id: 'p-claude', display_name: 'Claude', provider: 'claude-code', model_pattern: '*', max_concurrent: 4, reserved_slots: 0 }, w.clock.t);
    setRoute(w.db, { id: 'ent', label: 'Enterprise route', project: 'proj-a', exclusive: true, steps: [{ label: 'enterprise-claude', kind: 'last-resort', provider: 'claude-code', account: 'enterprise-acct' }] }, w.clock.t);
    w.db.prepare(`INSERT OR REPLACE INTO host_accounts (provider, host, account, email, at) VALUES ('claude-code', 'host-1', 'enterprise-acct', NULL, ?)`).run(w.clock.t);
    expect(await w.go('c1', 'claude-code', { hostId: 'host-1' })).toBeNull();
    w.clock.advance(5 * 3_600_000);
    w.db.prepare(`INSERT OR REPLACE INTO host_accounts (provider, host, account, email, at) VALUES ('claude-code', 'host-1', 'enterprise-acct', NULL, ?)`).run(w.clock.t - 5 * 3_600_000);
    expect(await w.go('c2', 'claude-code', { hostId: 'host-1' })).toBeNull();
    w.clock.advance(10 * 3_600_000);
    expect(await w.go('c3', 'claude-code', { hostId: 'host-1' })).toMatch(/last confirmed over 12 hours ago/);
  });

  it('29 (reviewer 7): a step that names a key but no model works when the key pays for the lane it actually runs on', async () => {
    const w = world();
    upsertPolicy(w.db, { id: 'p-acp', display_name: 'p-acp', provider: 'acp-hermes', model_pattern: '*', max_concurrent: 4, reserved_slots: 0 }, w.clock.t);
    setKey(w.db, { id: 'k', label: 'Router key', source: 'openrouter', daily_usd: 5, turn_reserve_usd: 0.1, reader: 'none' }, w.clock.t);
    w.fresh();
    saveReading(w.db, reading(w.clock.t, { key_id: 'k2' }));
    setRoute(w.db, { id: 'r', label: 'Route', project: 'proj-a', exclusive: true, steps: [{ label: 'router', kind: 'normal', provider: 'acp-hermes', key_id: 'k' }] }, w.clock.t);
    expect(await w.go('h', 'acp-hermes', { model: 'openrouter:vendor/model-x' })).toBeNull();
    setKey(w.db, { id: 'k2', label: 'Other key', source: 'someone-else', daily_usd: 5, turn_reserve_usd: 0.1, reader: 'none' }, w.clock.t);
    saveReading(w.db, reading(w.clock.t, { key_id: 'k2' }));
    setRoute(w.db, { id: 'r', label: 'Route', project: 'proj-a', exclusive: true, steps: [{ label: 'router', kind: 'normal', provider: 'acp-hermes', key_id: 'k2' }] }, w.clock.t);
    expect(await w.go('h2', 'acp-hermes', { model: 'openrouter:vendor/model-x' })).toMatch(/pays for someone-else, not openrouter/);
  });

  describe('a harness sent no model (Director check)', () => {
    function harness() {
      const w = world();
      upsertPolicy(w.db, { id: 'p-acp', display_name: 'p-acp', provider: 'acp-hermes', model_pattern: '*', max_concurrent: 4, reserved_slots: 0 }, w.clock.t);
      return w;
    }
    it('30: with no model resolved and a paid key that could apply, it holds, P0 included; a free model is the control', async () => {
      const w = harness();
      setKey(w.db, { id: 'k', label: 'Router key', source: 'openrouter', daily_usd: 5, turn_reserve_usd: 0.1, reader: 'none' }, w.clock.t);
      w.fresh({ usage_daily: 5 });
      w.core.setThreadPriority('p0', 0, 'director');
      expect(await w.go('p0', 'acp-hermes', { model: null })).toMatch(/no model chosen yet/);
      // The control: an explicit free model on an unkeyed source runs.
      expect(await w.go('free', 'acp-hermes', { model: 'freevendor/model-a:free' })).toBeNull();
      // And with no paid key or pay-per-use source anywhere, an omitted model is not held.
      const none = harness();
      expect(await none.go('plain', 'acp-hermes', { model: null })).toBeNull();
    });
    it('31: a previously admitted model never proves what an omitted model runs: free -> omitted with a spent key at P0 is held', async () => {
      const w = harness();
      setKey(w.db, { id: 'k', label: 'Router key', source: 'openrouter', daily_usd: 5, turn_reserve_usd: 0.1, reader: 'none' }, w.clock.t);
      w.fresh();
      w.core.setThreadPriority('t', 0, 'director');
      expect(await w.go('t', 'acp-hermes', { model: 'freevendor/model-a:free' })).toBeNull(); // admitted on a free model
      await w.core.threadEnded('t', 'thread idle');
      w.fresh({ usage_daily: 5 }); // the default may now be a paid model, and the key is spent
      expect(await w.go('t', 'acp-hermes', { model: null })).toMatch(/no model chosen yet/);
      expect(await w.go('t', 'acp-hermes', { model: 'freevendor/model-a:free' })).toBeNull(); // pinned to the free model: runs
    });
  });

  it('32: join-turn cannot start work: it proceeds with a spent key at P0 and takes no slot, reserve, lane or queue place', async () => {
    const w = world();
    setKey(w.db, { id: 'k', label: 'Key', source: 'pay-api', daily_usd: 1, turn_reserve_usd: 0.4, reader: 'none' }, w.clock.t);
    w.fresh({ usage_daily: 1 });
    w.core.setThreadPriority('j', 0, 'director');
    const count = (t: string) => (w.db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n;
    const before = ['leases', 'key_turns', 'turn_lanes', 'waiters', 'key_spend'].map(count);
    w.clock.advance(MIN);
    const d = await w.core.decide(input('j', { providerId: 'pay-api', model: 'model-x', projectId: 'proj-a', attempt: 'join-turn' }));
    expect(d.action).toBe('proceed');
    expect(['leases', 'key_turns', 'turn_lanes', 'waiters', 'key_spend'].map(count)).toEqual(before);
    // The same message as a start is held: a join is not a way around the cap.
    expect(await w.go('j', 'pay-api')).toMatch(/daily cap/);
  });

  describe('final reviewer pass', () => {
    function harness() {
      const w = world();
      upsertPolicy(w.db, { id: 'p-acp', display_name: 'p-acp', provider: 'acp-hermes', model_pattern: '*', max_concurrent: 4, reserved_slots: 0 }, w.clock.t);
      return w;
    }
    it('33 (1): a step naming a key never lets another source\'s key stand in for the lane it really runs on', async () => {
      const w = harness();
      setKey(w.db, { id: 'k', label: 'Router key', source: 'openrouter', daily_usd: 5, turn_reserve_usd: 0.1, reader: 'none' }, w.clock.t);
      w.fresh();
      setSource(w.db, { id: 'unkeyedvendor', kind: 'api' }, w.clock.t);
      setRoute(w.db, { id: 'r', label: 'Route', project: 'proj-a', exclusive: false, steps: [{ label: 's', kind: 'emergency-only', provider: 'acp-hermes', key_id: 'k' }] }, w.clock.t);
      w.core.setThreadPriority('x', 0, 'director');
      for (let i = 0; i < 3; i++) expect(await w.go('x', 'acp-hermes', { model: 'unkeyedvendor/model-y' })).toMatch(/pays for openrouter, not unkeyedvendor/);
    });
    it('34 (2): a normal harness step with no model or key still waits behind an earlier step that cannot be judged', async () => {
      const w = harness();
      setKey(w.db, { id: 'k', label: 'Router key', source: 'openrouter', daily_usd: 5, turn_reserve_usd: 0.1, reader: 'none' }, w.clock.t);
      w.fresh();
      setRoute(w.db, { id: 'r', label: 'Route', project: 'proj-a', exclusive: false, steps: [{ label: 'free by model', kind: 'normal', model: 'free-*' }, { label: 'harness', kind: 'normal', provider: 'acp-hermes' }] }, w.clock.t);
      expect(await w.go('h', 'acp-hermes', { model: 'freevendor/model-a' })).toMatch(/cannot tell, so harness waits/);
    });
    it('35 (3): an omitted model is held whatever the thread ran or was asked for before; a paid model admitted earlier changes nothing', async () => {
      const w = harness();
      setKey(w.db, { id: 'k', label: 'Router key', source: 'openrouter', daily_usd: 5, turn_reserve_usd: 0.1, reader: 'none' }, w.clock.t);
      w.fresh();
      w.core.setThreadPriority('t', 0, 'director');
      expect(await w.go('t', 'acp-hermes', { model: 'openrouter/vendor/model-x' })).toBeNull();
      await w.core.threadEnded('t', 'thread idle');
      w.fresh({ usage_daily: 5 });
      expect(await w.go('t', 'acp-hermes', { model: null })).toMatch(/no model chosen yet/);
    });
    it('36 (4): a turn that ended unseen is counted before a later message replaces it', async () => {
      const w = harness();
      setKey(w.db, { id: 'e', label: 'Router estimate', source: 'openrouter', daily_usd: 50, reader: 'estimate', price_per_mtok_usd: 10, turn_reserve_usd: 0.4 }, w.clock.t);
      w.cloud.tokens.set('a', 0);
      expect(await w.go('a', 'acp-hermes', { model: 'openrouter/vendor/model-x' })).toBeNull();
      w.cloud.tokens.set('a', 500_000); // $5, and the end of the turn is never reported
      w.db.prepare(`DELETE FROM leases WHERE thread_id = 'a'`).run();
      setRoute(w.db, { id: 'r', label: 'Free only', project: 'proj-a', exclusive: true, steps: [{ label: 'free', kind: 'normal', provider: 'acp-free-local' }] }, w.clock.t);
      expect(await w.go('a', 'acp-hermes', { model: 'freevendor/m:free' })).toMatch(/not on this route/);
      expect(estimateReading(w.db, 'e', w.clock.t).usage_daily).toBeCloseTo(5, 5);
    });
    it('38: tokens used so far are counted on the turn\'s own key when the thread moves to another paid key while its lease is open', async () => {
      const w = harness();
      setKey(w.db, { id: 'e1', label: 'Router estimate', source: 'openrouter', daily_usd: 50, reader: 'estimate', price_per_mtok_usd: 10, turn_reserve_usd: 0.4 }, w.clock.t);
      setKey(w.db, { id: 'e2', label: 'Other estimate', source: 'vendor2', daily_usd: 50, reader: 'estimate', price_per_mtok_usd: 10, turn_reserve_usd: 0.4 }, w.clock.t);
      w.cloud.tokens.set('m', 0);
      expect(await w.go('m', 'acp-hermes', { model: 'openrouter/vendor/model-x' })).toBeNull();
      w.cloud.tokens.set('m', 500_000); // $5, not yet read by the background pass
      await w.go('m', 'acp-hermes', { model: 'vendor2/model-y' });
      expect(estimateReading(w.db, 'e1', w.clock.t).usage_daily).toBeCloseTo(5, 5);
      expect(estimateReading(w.db, 'e2', w.clock.t).usage_daily).toBeCloseTo(0, 5);
    });
    it('39: an estimate key switched off or removed mid-turn keeps the turn\'s spend on that key, counted once, so the next start is held at the cap', async () => {
      for (const how of ['disable', 'remove']) {
        const w = harness();
        const def = { id: 'e', label: 'Router estimate', source: 'openrouter', daily_usd: 5, reader: 'estimate' as const, price_per_mtok_usd: 10, turn_reserve_usd: 0.4 };
        setKey(w.db, def, w.clock.t);
        w.cloud.tokens.set('m', 0);
        expect(await w.go('m', 'acp-hermes', { model: 'openrouter/vendor/model-x' })).toBeNull();
        if (how === 'disable') setKey(w.db, { ...def, enabled: false }, w.clock.t);
        else deleteKey(w.db, 'e');
        w.cloud.tokens.set('m', 500_000); // $5 used by the running turn
        await w.core.tick();
        await w.core.threadEnded('m', 'thread idle');
        await w.core.tick(); // a later pass must not count it again
        setKey(w.db, { ...def, enabled: true }, w.clock.t); // re-enabled, or the removal undone
        expect(estimateReading(w.db, 'e', w.clock.t).usage_daily).toBeCloseTo(5, 5);
        expect(await w.go('next', 'acp-hermes', { model: 'openrouter/vendor/model-x' })).toMatch(/daily cap/);
      }
    });
    it('41: removing a key mid-turn still counts the turn\'s reserve when no tokens were reported, so removing and undoing cannot reset a cap', async () => {
      const w = harness();
      const def = { id: 'k', label: 'Key', source: 'openrouter', daily_usd: 1, turn_reserve_usd: 0.4, reader: 'none' as const };
      setKey(w.db, def, w.clock.t);
      w.fresh();
      const ran: (string | null)[] = [];
      for (let i = 0; i < 8; i++) {
        ran.push(await w.go(`t${i}`, 'acp-hermes', { model: 'openrouter/vendor/model-x' }));
        deleteKey(w.db, 'k'); // removed while the turn runs
        await w.core.threadEnded(`t${i}`, 'thread idle');
        setKey(w.db, def, w.clock.t); // undone
      }
      expect(ran.filter((x) => x === null).length).toBeLessThan(8);
    });
    it('40: a reservation that a route step limited by machine or source could govern is refused when eligibility cannot be established, with no paid key configured', async () => {
      for (const limit of [{ machine: 'host-9' }, { source: 'elsewhere' }]) {
        const w = world();
        upsertPolicy(w.db, { id: 'p-pay', display_name: 'p-pay', provider: 'pay-api', model_pattern: '*', max_concurrent: 4, reserved_slots: 0, quota_provider: 'pay-pool' }, w.clock.t);
        setRoute(w.db, { id: 'r', label: 'Urgent only', project: 'proj-a', exclusive: false, steps: [{ label: 'urgent', kind: 'emergency-only', provider: 'pay-api', ...limit }] }, w.clock.t);
        expect(await w.core.reserve({ pool: 'pay-pool', minutes: 5, holder: 'hermes:coder', project: 'proj-a' })).toMatchObject({ ok: false, reason: expect.stringMatching(/depends on a machine, source or model/) });
      }
    });
    it('37 (5): a reservation cannot be judged against a route step that depends on a model, so it is refused', async () => {
      const w = world();
      upsertPolicy(w.db, { id: 'p-pay', display_name: 'p-pay', provider: 'pay-api', model_pattern: '*', max_concurrent: 4, reserved_slots: 0, quota_provider: 'pay-pool' }, w.clock.t);
      setRoute(w.db, { id: 'r', label: 'Model steps', project: 'proj-a', exclusive: false, steps: [{ label: 'urgent claude', kind: 'emergency-only', provider: 'pay-api', model: 'claude*' }] }, w.clock.t);
      for (const project of [undefined, 'proj-a']) {
        expect(await w.core.reserve({ pool: 'pay-pool', minutes: 5, holder: 'hermes:coder', ...(project ? { project } : {}) })).toMatchObject({ ok: false });
      }
    });
  });
});
