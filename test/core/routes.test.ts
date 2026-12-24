// Project routes, proved with the two required policies. Generic, sanitized names only: a lane named
// "free-local" is any free local model, "sub-a" and "sub-b" are subscription accounts, "paid-api" is a
// pay-per-use API key. Amounts are examples chosen for the tests.
import { describe, expect, it } from 'vitest';
import { evaluateRoute, listRoutes, routeFor, setRoute, stepMatches, type LaneRef, type Route, type RouteContext, type RouteStep, type StepState } from '../../src/core/routes.js';
import { memoryDb } from '../helpers.js';

const lane = (provider: string, model: string | null = null, machine: string | null = null, source: string | null = null): LaneRef => ({ provider, model, machine, source });
const step = (pos: number, o: Partial<RouteStep>): RouteStep => ({ pos, label: o.label ?? `Step ${pos + 1}`, kind: 'normal', provider: null, model: null, source: null, machine: null, key_id: null, account: null, ...o });
const route = (o: Partial<Route>, steps: RouteStep[]): Route => ({ id: 'r', label: 'Project route', project: 'proj-a', preset: null, exclusive: false, enabled: true, updated_at: 0, steps, ...o });

/** A world: which steps are capable and have room, and which keys permit. */
function world(o: { capable?: string[]; room?: string[]; permits?: Record<string, boolean | string>; urgent?: boolean; on: LaneRef }): RouteContext {
  return {
    lane: o.on,
    urgent: o.urgent ?? false,
    state: (s): StepState => ({ capable: !o.capable || o.capable.includes(s.label), room: !o.room || o.room.includes(s.label), why: null }),
    budget: (s) => {
      if (!s.key_id) return { permits: true };
      const p = o.permits?.[s.key_id];
      return p === true ? { permits: true } : { permits: false, why: typeof p === 'string' ? p : `${s.key_id}'s budget does not permit it` };
    },
  };
}

describe('matching a lane to a step', () => {
  it('by provider, model (exact or prefix), source and machine', () => {
    const s = step(0, { provider: 'acme', model: 'small-*', source: 'src', machine: 'm1' });
    expect(stepMatches(s, lane('acme', 'small-7b', 'm1', 'src'))).toBe(true);
    expect(stepMatches(s, lane('acme', 'big-70b', 'm1', 'src'))).toBe(false);
    expect(stepMatches(s, lane('other', 'small-7b', 'm1', 'src'))).toBe(false);
    expect(stepMatches(s, lane('acme', 'small-7b', 'm2', 'src'))).toBe(false);
    expect(stepMatches(s, lane('acme', 'small-7b', 'm1', 'elsewhere'))).toBe(false);
  });
});

describe('policy 1: free when capable, then subscriptions, then paid API only for explicitly urgent work with budget', () => {
  const steps = [
    step(0, { label: 'free-local', provider: 'local-free' }),
    step(1, { label: 'sub-a', provider: 'sub-a' }),
    step(2, { label: 'sub-b', provider: 'sub-b' }),
    step(3, { label: 'paid-api', kind: 'emergency-only', provider: 'paid-api', key_id: 'k-paid' }),
  ];
  const r = route({ exclusive: true }, steps);
  const ev = (on: LaneRef, o: Parameters<typeof world>[0] extends infer T ? Omit<Extract<T, object>, 'on'> : never) => evaluateRoute(r, world({ ...o, on }));

  it('uses the free lane when it is capable and has room; a later step waits behind it', () => {
    expect(ev(lane('local-free'), {})).toMatchObject({ action: 'allow' });
    const v = ev(lane('sub-a'), {});
    expect(v).toMatchObject({ action: 'wait' });
    expect((v as { reason: string }).reason).toMatch(/free-local can take this work, so it goes there first/);
  });

  it('goes to a subscription when the free lane is not capable of the work, or has no room', () => {
    expect(ev(lane('sub-a'), { capable: ['sub-a', 'sub-b', 'paid-api'] })).toMatchObject({ action: 'allow' });
    expect(ev(lane('sub-a'), { room: ['sub-a', 'sub-b', 'paid-api'] })).toMatchObject({ action: 'allow' });
    // The second subscription waits behind the first while the first can take it.
    expect(ev(lane('sub-b'), { capable: ['sub-a', 'sub-b'] })).toMatchObject({ action: 'wait', step: { label: 'sub-a' } });
    expect(ev(lane('sub-b'), { capable: ['sub-a', 'sub-b'], room: ['sub-b'] })).toMatchObject({ action: 'allow' });
  });

  it('routine work never reaches the paid API: it waits, with the reason', () => {
    const none = { room: [] as string[], permits: { 'k-paid': true } };
    const v = ev(lane('paid-api'), { ...none, urgent: false });
    expect(v).toMatchObject({ action: 'wait', step: { label: 'paid-api' } });
    expect((v as { reason: string }).reason).toMatch(/explicitly urgent work only; routine work waits/);
  });

  it('explicitly urgent work reaches the paid API only when no earlier route can take it AND the budget permits', () => {
    const noEarlier = { room: ['paid-api'] };
    expect(ev(lane('paid-api'), { ...noEarlier, urgent: true, permits: { 'k-paid': true } })).toMatchObject({ action: 'allow', step: { label: 'paid-api' } });
    // Budget does not permit (spent, stale or unknown): it waits, and says the budget is why.
    const spent = ev(lane('paid-api'), { ...noEarlier, urgent: true, permits: { 'k-paid': 'Key: its daily cap has $0.00 left' } });
    expect(spent).toMatchObject({ action: 'wait' });
    expect((spent as { reason: string }).reason).toMatch(/daily cap has \$0.00 left/);
    expect(ev(lane('paid-api'), { ...noEarlier, urgent: true, permits: {} })).toMatchObject({ action: 'wait' });
    // An earlier route can take it: urgent work goes there first.
    const earlier = ev(lane('paid-api'), { room: ['sub-b', 'paid-api'], urgent: true, permits: { 'k-paid': true } });
    expect(earlier).toMatchObject({ action: 'wait', step: { label: 'sub-b' } });
  });

  it('a lane the route does not name is outside it (the caller holds it, since the route is exclusive)', () => {
    for (const on of [lane('personal-sub'), lane('opencode', 'x-free'), lane('pi', 'openrouter/acme/model:free')]) expect(ev(on, {})).toEqual({ action: 'outside' });
  });
});

describe('policy 2: allowlist local Qwen4, then enterprise Claude with a monthly allowance, nothing else', () => {
  const steps = [
    step(0, { label: 'local-qwen4', provider: 'local', model: 'qwen4*' }),
    step(1, { label: 'enterprise-claude', kind: 'last-resort', provider: 'claude-code', machine: 'ent-host', key_id: 'k-ent' }),
  ];
  const r = route({ exclusive: true }, steps);
  const ev = (on: LaneRef, w: Omit<Parameters<typeof world>[0], 'on'>) => evaluateRoute(r, world({ ...w, on }));
  const enterprise = lane('claude-code', 'any', 'ent-host');

  it('runs on Qwen4 while it is capable; enterprise waits behind it', () => {
    expect(ev(lane('local', 'qwen4-think'), {})).toMatchObject({ action: 'allow' });
    expect(ev(enterprise, { permits: { 'k-ent': true } })).toMatchObject({ action: 'wait', step: { label: 'local-qwen4' } });
  });

  it('uses enterprise Claude when Qwen4 is insufficient, within the monthly allowance', () => {
    expect(ev(enterprise, { capable: ['enterprise-claude'], permits: { 'k-ent': true } })).toMatchObject({ action: 'allow', step: { label: 'enterprise-claude' } });
  });

  it('when the allowance is used up it waits: no personal, free external or other fallback exists', () => {
    const used = ev(enterprise, { capable: ['enterprise-claude'], permits: { 'k-ent': 'Enterprise key: its monthly cap has $0.00 left' } });
    expect(used).toMatchObject({ action: 'wait', step: { label: 'enterprise-claude' } });
    expect((used as { reason: string }).reason).toMatch(/monthly cap has \$0.00 left/);
    // Every other lane is outside the exclusive route, whatever happened to the allowance.
    for (const on of [lane('claude-code', 'any', 'personal-host'), lane('claude-code', 'any', null), lane('codex'), lane('opencode', 'model-free'), lane('pi', 'openrouter/acme/x:free'), lane('local', 'other-7b')])
      expect(ev(on, { capable: ['enterprise-claude'], permits: { 'k-ent': true } }), JSON.stringify(on)).toEqual({ action: 'outside' });
  });
});

describe('a route that is not exclusive only orders and gates the lanes it names', () => {
  it('leaves a lane it does not name alone (outside), and still gates the ones it does', () => {
    const r = route({ exclusive: false }, [step(0, { label: 'a', provider: 'a' }), step(1, { label: 'b', provider: 'b' })]);
    expect(evaluateRoute(r, world({ on: lane('z') }))).toEqual({ action: 'outside' });
    expect(evaluateRoute(r, world({ on: lane('b') }))).toMatchObject({ action: 'wait' });
  });
});

describe('storage and scoping', () => {
  it('saves a route with its steps, and the most specific scope governs', () => {
    const db = memoryDb();
    setRoute(db, { id: 'all', label: 'Anything', steps: [{ provider: 'x' }] }, 1);
    setRoute(db, { id: 'proj', label: 'Project', project: 'proj-a', steps: [{ provider: 'y' }] }, 1);
    setRoute(db, { id: 'proj-preset', label: 'Project + preset', project: 'proj-a', preset: 'smart', steps: [{ provider: 'z', kind: 'emergency-only', key_id: 'k' }], exclusive: true }, 1);
    expect(routeFor(db, 'proj-a', 'smart')?.id).toBe('proj-preset');
    expect(routeFor(db, 'proj-a', 'average')?.id).toBe('proj');
    expect(routeFor(db, 'proj-b', null)?.id).toBe('all');
    expect(listRoutes(db).find((r) => r.id === 'proj-preset')).toMatchObject({ exclusive: true, steps: [{ pos: 0, kind: 'emergency-only', key_id: 'k', provider: 'z' }] });
    setRoute(db, { id: 'proj', label: 'Project', project: 'proj-a', enabled: false, steps: [{ provider: 'y' }] }, 2);
    expect(routeFor(db, 'proj-a', 'average')?.id).toBe('all');
  });

  it('refuses a route with no steps, a step naming no lane, or an unknown kind', () => {
    const db = memoryDb();
    expect(() => setRoute(db, { id: 'r', steps: [] }, 1)).toThrow(/at least one step/);
    expect(() => setRoute(db, { id: 'r', steps: [{ label: 'nothing' }] }, 1)).toThrow(/names no lane/);
    expect(() => setRoute(db, { id: 'r', steps: [{ provider: 'p', kind: 'whenever' as never }] }, 1)).toThrow(/step kind/);
  });
});

describe('a lane that more than one step covers', () => {
  it('is judged by every matching step, and the most restrictive wins', () => {
    const r = route({}, [step(0, { label: 'normal', provider: 'acme' }), step(1, { label: 'urgent only', kind: 'emergency-only', provider: 'acme', model: 'big-*' })]);
    // The first step alone would allow this; the urgent-only step that also covers it does not.
    const routine = evaluateRoute(r, world({ on: lane('acme', 'big-70b') }));
    expect(routine).toMatchObject({ action: 'wait' });
    expect(evaluateRoute(r, world({ on: lane('acme', 'big-70b'), urgent: true }))).toMatchObject({ action: 'allow' }); // urgent work may use the urgent-only step; the step that covers the same lane is not "earlier" for it
    const budgeted = route({}, [step(0, { label: 'broad', provider: 'acme' }), step(1, { label: 'paid', provider: 'acme', model: 'big-*', key_id: 'k' })]);
    expect(evaluateRoute(budgeted, world({ on: lane('acme', 'big-70b'), permits: { k: false }, room: [] }))).toMatchObject({ action: 'wait', reason: expect.stringMatching(/k's budget/) });
    expect(evaluateRoute(budgeted, world({ on: lane('acme', 'big-70b'), permits: { k: true }, room: [] }))).toMatchObject({ action: 'allow' });
  });
});

describe('model patterns', () => {
  it('may only end in *: anything else would silently match nothing, so it is refused', () => {
    const db = memoryDb();
    const base = { id: 'r', project: 'proj-a', steps: [{ label: 's', provider: 'acme', model: '*qwen4*' }] };
    expect(() => setRoute(db, base, 1)).toThrow(/may only end in \*/);
    expect(() => setRoute(db, { ...base, steps: [{ label: 's', provider: 'acme', model: 'q*wen' }] }, 1)).toThrow(/may only end in \*/);
    expect(setRoute(db, { ...base, steps: [{ label: 's', provider: 'acme', model: 'qwen4*' }] }, 1).steps[0]!.model).toBe('qwen4*');
  });
});
