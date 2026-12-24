// The route gate inside the governor's dispatch decision, proved end to end with generic lanes:
// "acp-free-local" is a free local model, "claude-code" and "codex" are subscriptions, "pay-api" is a
// pay-per-use API key. Nothing here is a real account, key or amount.
import { describe, expect, it } from 'vitest';
import { saveReading, setKey, type KeyReading } from '../../src/core/keys.js';
import { upsertPolicy } from '../../src/core/policies.js';
import { upsertPreset } from '../../src/core/presets.js';
import { setRoute } from '../../src/core/routes.js';
import { setSource } from '../../src/core/upstreams.js';
import { getSettings } from '../../src/core/settings.js';
import { input, setup } from '../helpers.js';

const MIN = 60_000;
const reading = (at: number, o: Partial<KeyReading> = {}): KeyReading => ({
  key_id: 'k', at, origin: 'provider', usage_daily: 0, usage_weekly: 0, usage_monthly: 0, limit: null, limit_remaining: null, limit_reset: null, effective_remaining: null,
  effective_scope: null, effective_resets_at: null, is_free_tier: null, free_requests_used: null, free_requests_limit: null, error: null, ...o,
});
const lane = (provider: string, over = {}) => ({ providerId: provider, model: 'model-x', projectId: 'proj-a', ...over });
const waited = (d: { action: string; reason?: string }) => (d.action === 'wait' ? d.reason! : null);

function world() {
  const w = setup({ seed: false });
  for (const [id, provider] of [['p-free', 'acp-free-local'], ['p-sub-a', 'claude-code'], ['p-sub-b', 'codex'], ['p-pay', 'pay-api'], ['p-other', 'opencode']] as const)
    upsertPolicy(w.db, { id, display_name: id, provider, model_pattern: '*', max_concurrent: 1, reserved_slots: 0 }, w.clock.t);
  return w;
}

describe('policy 1: free when capable -> subscriptions -> paid API only for explicitly urgent work with budget', () => {
  function policy1() {
    const w = world();
    setKey(w.db, { id: 'k-paid', label: 'Paid API key', source: 'pay-api', daily_usd: 3, reader: 'none', turn_reserve_usd: 0.5 }, w.clock.t);
    setRoute(w.db, {
      id: 'qwick', label: 'Project A route', project: 'proj-a', exclusive: true,
      steps: [
        { label: 'free-local', provider: 'acp-free-local' },
        { label: 'sub-a', provider: 'claude-code' },
        { label: 'sub-b', provider: 'codex' },
        { label: 'paid-api', kind: 'emergency-only', provider: 'pay-api', key_id: 'k-paid' },
      ],
    }, w.clock.t);
    return w;
  }

  it('free first; a subscription only when the free lane has no room; paid never for routine work', async () => {
    const { core } = policy1();
    // The free lane has room: a subscription start waits behind it, with the reason.
    expect(waited(await core.decide(input('s1', lane('claude-code'))))).toMatch(/free-local can take this work, so it goes there first/);
    expect(await core.decide(input('f1', lane('acp-free-local')))).toEqual({ action: 'proceed' });
    // The free lane is now full: the subscription may start.
    expect(await core.decide(input('s1', lane('claude-code')))).toEqual({ action: 'proceed' });
    // The second subscription waits behind the first while the first has... no room: both are full, so it may start.
    expect(waited(await core.decide(input('s2', lane('codex'))))).toBeNull();
    // Everything earlier is full. Routine work on the paid API waits, and says it is for urgent work only.
    expect(waited(await core.decide(input('r1', lane('pay-api'))))).toMatch(/explicitly urgent work only; routine work waits/);
  });

  it('urgent work reaches the paid API only with budget that permits: fresh reading, cap left; never unknown, stale or spent', async () => {
    const { core, db, clock } = policy1();
    for (const id of ['f1', 's1', 's2']) await core.decide(input(id, lane(id === 'f1' ? 'acp-free-local' : id === 's1' ? 'claude-code' : 'codex')));
    core.setThreadPriority('u1', 0, 'director');
    // No spend reading at all: the budget cannot be shown to permit it.
    expect(waited(await core.decide(input('u1', lane('pay-api'))))).toMatch(/no spend reading/);
    // A fresh reading with money left: it runs.
    saveReading(db, reading(clock.t - MIN, { key_id: 'k-paid', usage_daily: 1 }));
    expect(await core.decide(input('u1', lane('pay-api')))).toEqual({ action: 'proceed' });
    // The key's daily cap is spent: it waits, naming the cap.
    saveReading(db, reading(clock.t - MIN, { key_id: 'k-paid', usage_daily: 3 }));
    core.setThreadPriority('u2', 0, 'director');
    expect(waited(await core.decide(input('u2', lane('pay-api'))))).toMatch(/daily cap/);
    // A reading that is too old is not trusted.
    saveReading(db, reading(clock.t - 60 * MIN, { key_id: 'k-paid', usage_daily: 0 }));
    expect(waited(await core.decide(input('u2', lane('pay-api'))))).toMatch(/min old/);
  });

  it('threads that start together share the key: each running turn holds a reserve, so the second cannot also pass', async () => {
    const w = world();
    upsertPolicy(w.db, { id: 'p-pay', display_name: 'p-pay', provider: 'pay-api', model_pattern: '*', max_concurrent: 4, reserved_slots: 0 }, w.clock.t);
    // A $1.00 daily cap and $0.50 held per turn: one turn running leaves room for no second one.
    setKey(w.db, { id: 'k-paid', label: 'Paid API key', source: 'pay-api', daily_usd: 1, reader: 'none', turn_reserve_usd: 0.5 }, w.clock.t);
    setRoute(w.db, { id: 'only-paid', label: 'Paid only', project: 'proj-a', exclusive: true, steps: [{ label: 'paid-api', kind: 'emergency-only', provider: 'pay-api', key_id: 'k-paid' }] }, w.clock.t);
    saveReading(w.db, reading(w.clock.t - MIN, { key_id: 'k-paid', usage_daily: 0 }));
    w.core.setThreadPriority('u1', 0, 'director');
    w.core.setThreadPriority('u2', 0, 'director');
    const [a, b] = await Promise.all([w.core.decide(input('u1', lane('pay-api'))), w.core.decide(input('u2', lane('pay-api')))]);
    expect([a.action, b.action].sort()).toEqual(['proceed', 'wait']);
    const held = [a, b].find((d) => d.action === 'wait') as { reason: string };
    expect(held.reason).toMatch(/daily cap/);
    expect(held.reason).toMatch(/held for running work/);
  });

  it('urgent work still goes to an earlier step that can take it', async () => {
    const { core, db, clock } = policy1();
    saveReading(db, reading(clock.t - MIN, { key_id: 'k-paid', usage_daily: 0 }));
    core.setThreadPriority('u1', 0, 'director');
    // Only the free lane has room; the paid lane is for when nothing earlier can take it.
    expect(waited(await core.decide(input('u1', lane('pay-api'))))).toMatch(/can take this work, so it goes there first/);
  });

  it('keeps the accounts isolated: lanes outside the route wait, whether picked by hand, retried, or from another provider', async () => {
    const { core } = policy1();
    const picked = input('x1', { providerId: 'opencode', model: 'model-free', projectId: 'proj-a', fromComposer: true });
    expect(waited(await core.decide(picked))).toMatch(/not on this route, and the route allows no other lane/);
    // A retry is the same decision.
    expect(waited(await core.decide({ ...picked, attempt: 'start-turn' }))).toMatch(/not on this route/);
    // Other projects are not under this route.
    expect(await core.decide(input('y1', lane('opencode', { projectId: 'proj-b' })))).toEqual({ action: 'proceed' });
  });
});

describe('policy 2: allowlist local Qwen4 -> enterprise Claude with a monthly allowance, nothing else', () => {
  function policy2() {
    const w = world();
    upsertPolicy(w.db, { id: 'p-qwen', display_name: 'Local Qwen', provider: 'acp-hermes-agent', model_pattern: '*qwen4*', max_concurrent: 4, reserved_slots: 0 }, w.clock.t);
    // $100 a month for the enterprise account; the daily and weekly caps are not set.
    setKey(w.db, { id: 'k-ent', label: 'Enterprise allowance', source: 'claude-code', machine: 'ent-host', monthly_usd: 100, reader: 'none', turn_reserve_usd: 2 }, w.clock.t);
    setRoute(w.db, {
      id: 'ent', label: 'Enterprise route', project: 'proj-a', exclusive: true,
      steps: [
        { label: 'local-qwen4', provider: 'acp-hermes-agent', model: 'qwen4*' },
        { label: 'enterprise-claude', kind: 'last-resort', provider: 'claude-code', machine: 'ent-host', key_id: 'k-ent' },
      ],
    }, w.clock.t);
    // "Heavy" work: a preset whose lanes are Claude only, so Qwen4 is not capable of it.
    upsertPreset(w.db, { id: 'heavy', name: 'Heavy', lanes: 'claude-code', effort: 'high' }, w.clock.t);
    return w;
  }
  const ent = (id: string, over = {}) => input(id, { providerId: 'claude-code', model: 'model-x', projectId: 'proj-a', hostId: 'ent-host', ...over });

  it('stays on Qwen4 while Qwen4 is capable; enterprise waits behind it', async () => {
    const { core } = policy2();
    expect(await core.decide(input('q1', { providerId: 'acp-hermes-agent', model: 'qwen4-think', projectId: 'proj-a' }))).toEqual({ action: 'proceed' });
    expect(waited(await core.decide(ent('e1')))).toMatch(/local-qwen4 can take this work/);
  });

  it('uses enterprise Claude when Qwen4 is insufficient for the work, within the allowance, and shows why when it is used up', async () => {
    const { core, db, clock } = policy2();
    core.setThreadPreset('e1', 'heavy', 'you');
    saveReading(db, reading(clock.t - MIN, { key_id: 'k-ent', usage_monthly: 40 }));
    // $0.. daily/weekly caps are unset, so only the monthly allowance is asked; it has money left.
    expect(await core.decide(ent('e1'))).toEqual({ action: 'proceed' });
    // The allowance is used up: it waits, naming the monthly cap, and nothing else is offered.
    saveReading(db, reading(clock.t - MIN, { key_id: 'k-ent', usage_monthly: 99 }));
    core.setThreadPreset('e2', 'heavy', 'you');
    expect(waited(await core.decide(ent('e2')))).toMatch(/monthly cap/);
  });

  it('never falls back to a personal, free external or other account, even when the allowance is exhausted', async () => {
    const { core, db, clock } = policy2();
    saveReading(db, reading(clock.t - MIN, { key_id: 'k-ent', usage_monthly: 100 }));
    core.setThreadPreset('e3', 'heavy', 'you');
    const outside = [
      input('o1', { providerId: 'claude-code', model: 'model-x', projectId: 'proj-a', hostId: 'personal-host' }),
      input('o2', { providerId: 'claude-code', model: 'model-x', projectId: 'proj-a' }),
      input('o3', { providerId: 'codex', model: 'model-x', projectId: 'proj-a' }),
      input('o4', { providerId: 'opencode', model: 'model-free', projectId: 'proj-a', fromComposer: true }),
      input('o5', { providerId: 'pi', model: 'openrouter/acme/x:free', projectId: 'proj-a' }),
    ];
    for (const i of outside) expect(waited(await core.decide(i)), i.threadId).toMatch(/not on this route, and the route allows no other lane/);
    // And a retry of any of them is the same.
    expect(waited(await core.decide({ ...outside[0]!, attempt: 'start-turn' }))).toMatch(/not on this route/);
  });
});

// The key mapping is the owner's, so a missing, ambiguous or borrowed mapping, an unconfirmed enterprise
// identity, stale usage and an exhausted cap each stop automatic paid use, even for explicitly urgent (P0) work.
describe('acceptance: no automatic paid use on a mapping or identity Optimus cannot confirm, even for P0', () => {
  function paidOnly(step: Record<string, unknown> = {}) {
    const w = world();
    upsertPolicy(w.db, { id: 'p-pay', display_name: 'p-pay', provider: 'pay-api', model_pattern: '*', max_concurrent: 4, reserved_slots: 0 }, w.clock.t);
    setRoute(w.db, { id: 'only-paid', label: 'Paid only', project: 'proj-a', exclusive: true, steps: [{ label: 'paid-api', kind: 'emergency-only', provider: 'pay-api', ...step }] }, w.clock.t);
    w.core.setThreadPriority('u1', 0, 'director');
    return w;
  }
  const urgent = (id = 'u1') => input(id, lane('pay-api'));

  it('a pay-per-use lane with no budget key mapped waits', async () => {
    const w = paidOnly();
    setSource(w.db, { id: 'pay-api', kind: 'api' }, w.clock.t);
    expect(waited(await w.core.decide(urgent()))).toMatch(/pay-per-use and no budget key is mapped to pay-api/);
  });

  it('a step naming a key that does not exist waits', async () => {
    const w = paidOnly({ key_id: 'nope' });
    expect(waited(await w.core.decide(urgent()))).toMatch(/its budget key is missing/);
  });

  it('two keys that could both pay make the mapping ambiguous, so it waits, whichever is named', async () => {
    const w = paidOnly({ key_id: 'k-a' });
    for (const id of ['k-a', 'k-b']) setKey(w.db, { id, label: `Key ${id}`, source: 'pay-api', daily_usd: 5, reader: 'none' }, w.clock.t);
    saveReading(w.db, reading(w.clock.t - MIN, { key_id: 'k-a' }));
    saveReading(w.db, reading(w.clock.t - MIN, { key_id: 'k-b' }));
    expect(waited(await w.core.decide(urgent()))).toMatch(/more than one key could pay for it \(Key k-a, Key k-b\), so its budget is ambiguous/);
  });

  it("a key declared for another project is never borrowed: this project gets no fresh budget from it", async () => {
    const w = paidOnly({ key_id: 'k-b' });
    setKey(w.db, { id: 'k-b', label: 'Key for project B', source: 'pay-api', project: 'proj-b', daily_usd: 5, reader: 'none' }, w.clock.t);
    saveReading(w.db, reading(w.clock.t - MIN, { key_id: 'k-b' }));
    expect(waited(await w.core.decide(urgent()))).toMatch(/Key for project B is not for this project/);
    // Without naming it, the only key declared for the source is the other project's: still no budget here.
    const unnamed = paidOnly();
    setKey(unnamed.db, { id: 'k-b', label: 'Key for project B', source: 'pay-api', project: 'proj-b', daily_usd: 5, reader: 'none' }, unnamed.clock.t);
    saveReading(unnamed.db, reading(unnamed.clock.t - MIN, { key_id: 'k-b' }));
    expect(waited(await unnamed.core.decide(urgent()))).toMatch(/declared for another project or machine/);
  });

  it('automatic moves (preset routing and fallbacks) respect the key as well: no key for the scope, no reading or no cap left means no move', () => {
    const { core, db, clock } = world();
    const settings = getSettings(db);
    const paid = { providerId: 'pay-api', model: 'model-x' };
    const to = { provider: 'pay-api', model: 'model-x' };
    expect(core.keyAllows(input('t', { ...paid, projectId: 'proj-a' }), to, clock.t, settings)).toBe(true); // no key declared for it: unchanged
    setKey(db, { id: 'k-b', label: 'Key B', source: 'pay-api', project: 'proj-b', daily_usd: 5, reader: 'none' }, clock.t);
    expect(core.keyAllows(input('t', { ...paid, projectId: 'proj-a' }), to, clock.t, settings)).toBe(false); // declared for another project
    expect(core.keyAllows(input('t', { ...paid, projectId: 'proj-b' }), to, clock.t, settings)).toBe(false); // no reading
    saveReading(db, reading(clock.t - MIN, { key_id: 'k-b', usage_daily: 1 }));
    expect(core.keyAllows(input('t', { ...paid, projectId: 'proj-b' }), to, clock.t, settings)).toBe(true);
    saveReading(db, reading(clock.t - MIN, { key_id: 'k-b', usage_daily: 5 }));
    expect(core.keyAllows(input('t', { ...paid, projectId: 'proj-b' }), to, clock.t, settings)).toBe(false); // spent
  });

  it('enterprise work waits unless the account it would run as on that machine is confirmed to be the one named, P0 included', async () => {
    const w = world();
    w.core.setThreadPriority('e-1', 0, 'director'); w.core.setThreadPriority('e-2', 0, 'director'); w.core.setThreadPriority('e-3', 0, 'director'); w.core.setThreadPriority('e-4', 0, 'director');
    upsertPolicy(w.db, { id: 'p-claude', display_name: 'Claude', provider: 'claude-code', model_pattern: '*', max_concurrent: 4, reserved_slots: 0 }, w.clock.t);
    setRoute(w.db, { id: 'ent', label: 'Enterprise route', project: 'proj-a', exclusive: true, steps: [{ label: 'enterprise-claude', kind: 'last-resort', provider: 'claude-code', account: 'enterprise-acct' }] }, w.clock.t);
    for (const t of ['e-1', 'e-2', 'e-3']) w.core.setThreadPriority(t, 0, 'director'); // P0 too
    const ask = (id: string) => w.core.decide(input(id, lane('claude-code', { hostId: 'host-1' })));
    const say = (account: string) => w.db.prepare(`INSERT OR REPLACE INTO host_accounts (provider, host, account, email, at) VALUES ('claude-code', 'host-1', ?, NULL, ?)`).run(account, w.clock.t);
    // Nothing says which account that machine is signed in to: unconfirmed, so it waits (P0 too).
    expect(waited(await ask('e-1'))).toMatch(/the account it runs as can't be confirmed, and it must be enterprise-acct/);
    // The machine is signed in to a different account: it waits, and says so.
    say('personal-acct');
    expect(waited(await ask('e-2'))).toMatch(/runs as a different account than enterprise-acct/);
    // The named account: it may run.
    say('enterprise-acct');
    expect(waited(await ask('e-3'))).toBeNull();
    // Confirmed long ago is not confirmed: the machine may have signed in to another account since.
    await w.core.threadEnded('e-3', 'thread idle');
    w.clock.advance(13 * 3_600_000);
    expect(waited(await ask('e-4'))).toMatch(/last confirmed over 12 hours ago/);
  });
});

// With the Pi fix: Pi's OpenRouter models are a source of their own, paid unless the model id is free.
describe('routing with the Pi model sources', () => {
  let w: ReturnType<typeof setup>;
  const go = async (id: string, model: string) => { w.clock.advance(MIN); return waited(await w.core.decide(input(id, pi(model)))); };
  const pi = (model: string) => ({ providerId: 'pi', model, projectId: 'proj-a' });

  it('a paid OpenRouter model on Pi needs a mapped key, and a free one does not', async () => {
    w = setup({ seed: false });
    for (const [id, provider] of [['p-pi', 'pi']] as const) upsertPolicy(w.db, { id, display_name: id, provider, model_pattern: '*', max_concurrent: 4, reserved_slots: 0 }, w.clock.t);
    w.core.setThreadPriority('u1', 0, 'director');
    setRoute(w.db, { id: 'pi-route', label: 'Pi route', project: 'proj-a', exclusive: true, steps: [
      { label: 'free-models', kind: 'normal', provider: 'pi', source: 'openrouter-free' },
      { label: 'paid-models', kind: 'emergency-only', provider: 'pi', source: 'openrouter' },
    ] }, w.clock.t);
    expect(await go('f1', 'openrouter/vendor/model-x:free')).toBeNull();
    expect(await go('f2', 'openrouter/openrouter/free')).toBeNull();
    // Paid: while a free model can take the work, paid waits, even for urgent work.
    expect(await go('p1', 'openrouter/vendor/model-x')).toMatch(/free-models can take this work/);
    expect(await go('u0', 'openrouter/vendor/model-x')).toMatch(/free-models can take this work/);
    // With only the paid step left on the route, urgent work still needs a key mapped to openrouter.
    setRoute(w.db, { id: 'pi-route', label: 'Pi route', project: 'proj-a', exclusive: true, steps: [{ label: 'paid-models', kind: 'emergency-only', provider: 'pi', source: 'openrouter' }] }, w.clock.t);
    w.core.setThreadPriority('p1', 1, 'director');
    expect(await go('p1', 'openrouter/vendor/model-x')).toMatch(/emergency|urgent/i);
    expect(await go('u1', 'openrouter/vendor/model-x')).toMatch(/no budget key is mapped to openrouter/);
    // With a key that has budget left, the urgent paid model may run; the free ones never touch that key.
    for (const t of ['u2', 'u3']) w.core.setThreadPriority(t, 0, 'director');
    setKey(w.db, { id: 'k-or', label: 'OpenRouter key', source: 'openrouter', daily_usd: 5, reader: 'none' }, w.clock.t);
    saveReading(w.db, reading(w.clock.t - MIN, { key_id: 'k-or', usage_daily: 1 }));
    expect(await go('u2', 'openrouter/vendor/model-x')).toBeNull();
    await w.core.threadEnded('u2', 'thread idle'); // with no turn reserve, turns on a key run one at a time
    saveReading(w.db, reading(w.clock.t - MIN, { key_id: 'k-or', usage_daily: 5 }));
    expect(await go('u3', 'openrouter/vendor/model-x')).toMatch(/spent|cap/i);
    expect(await go('f3', 'openrouter/vendor/model-x:free')).toMatch(/not on this route/); // the paid-only route does not include free ids
  });

  it('Pi sent no model: held while a paid key could apply (P0 too), whatever it ran before; an explicit free model is the control', async () => {
    const w = setup({ seed: false });
    upsertPolicy(w.db, { id: 'p-pi', display_name: 'p-pi', provider: 'pi', model_pattern: '*', max_concurrent: 4, reserved_slots: 0 }, w.clock.t);
    setKey(w.db, { id: 'k-or', label: 'OpenRouter key', source: 'openrouter', daily_usd: 5, turn_reserve_usd: 0.1, reader: 'none' }, w.clock.t);
    saveReading(w.db, reading(w.clock.t, { key_id: 'k-or', usage_daily: 5 }));
    for (const t of ['n1', 'n2', 'n3']) w.core.setThreadPriority(t, 0, 'director');
    const go = async (id: string, model: string | null) => { w.clock.advance(MIN); return waited(await w.core.decide(input(id, { providerId: 'pi', model, projectId: 'proj-a' }))); };
    expect(await go('n1', null)).toMatch(/no model chosen yet/);
    expect(await go('n2', 'openrouter/vendor/model-x:free')).toBeNull(); // explicit free control
    // A model admitted earlier proves nothing about the next default: free -> omitted with a changed paid default and a spent key, at P0.
    saveReading(w.db, reading(w.clock.t, { key_id: 'k-or', usage_daily: 0 }));
    expect(await go('n3', 'openrouter/vendor/model-x:free')).toBeNull();
    await w.core.threadEnded('n3', 'thread idle');
    saveReading(w.db, reading(w.clock.t, { key_id: 'k-or', usage_daily: 5 }));
    expect(await go('n3', null)).toMatch(/no model chosen yet/);
    expect(await go('n3', 'openrouter/vendor/model-x:free')).toBeNull(); // pinned to the free model: runs
    // A Pi reservation names no model either: it is held while a paid key could apply.
    upsertPolicy(w.db, { id: 'p-pi', display_name: 'p-pi', provider: 'pi', model_pattern: '*', max_concurrent: 4, reserved_slots: 0, quota_provider: 'pi-pool' }, w.clock.t);
    expect(await w.core.reserve({ pool: 'pi-pool', minutes: 5, holder: 'hermes:coder', project: 'proj-a', priority: 0 })).toMatchObject({ ok: false, reason: expect.stringMatching(/no model chosen yet/) });
  });
});
