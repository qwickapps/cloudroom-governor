// PR 2 acceptance: one pool per upstream account whatever the lane, reservations shared by every
// lane on it, unverified ACP lanes that are never free capacity, and read-only explain/simulate.
import { describe, expect, it } from 'vitest';
import { GovernorCore } from '../../src/core/governor.js';
import { explain, pools, simulate } from '../../src/core/insight.js';
import { getPolicy, listPolicies, upsertPolicy } from '../../src/core/policies.js';
import type { QuotaReading } from '../../src/core/quota.js';
import { getSettings, updateSettings } from '../../src/core/settings.js';
import { input, setup } from '../helpers.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const week = (used: number, resetsAt: number, account: string | null = null): QuotaReading => ({ status: 'ok', windows: [{ label: '7d', usedPercent: used, resetsAt }], account });
const cl = (id: string, o = {}) => input(id, { providerId: 'claude-code', model: 'claude-x', initiator: 'agent', parentThreadId: 'lead', ...o });
const viaHermes = (id: string, o = {}) => input(id, { providerId: 'acp-hermes-agent', model: 'claude-opus-4-5', initiator: 'agent', parentThreadId: 'lead', ...o });

/**
 * Claude read at 20% on day 3 of its week, Codex at 10%, and a Hermes policy that declares it
 * spends the Claude account. The learned rate is set so one turn uses 60% of the spare slack:
 * one start fits, a second does not, whichever lane it comes through.
 */
async function sharedAccount() {
  const ctx = setup();
  const { db, clock, cloud, core } = ctx;
  updateSettings(db, { reroute_enabled: false });
  upsertPolicy(db, { id: 'hermes-claude', display_name: 'Hermes on Claude', provider: 'acp-hermes-agent', model_pattern: '*claude*', quota_provider: 'claude-code', min_launch_interval_ms: 0 }, clock.t);
  upsertPolicy(db, { id: 'claude-code', min_launch_interval_ms: 0 }, clock.t);
  const reset = clock.t + 4.5 * DAY;
  cloud.quota.set('claude-code', week(30, reset));
  cloud.quota.set('codex', week(10, reset));
  await core.pollQuotas(clock.t, undefined, true);
  const s = getSettings(db);
  const raw = core.load(getPolicy(db, 'claude-code')!, clock.t, s).slack!;
  const turn = s.turn_estimate_ms;
  const perTurn = (raw - s.min_slack_pct) * 0.6;
  const rate = perTurn / (turn / 60_000);
  for (const acct of ['claude-code', 'codex']) {
    db.prepare(`INSERT OR REPLACE INTO window_rates (provider, label, per_thread_per_min) VALUES (?, '7d', ?)`).run(acct, rate);
  }
  return { ...ctx, perTurn, raw };
}

describe('one pool per upstream account', () => {
  it('a direct start takes forecast budget from the Hermes lane on the same account, and not from another account', async () => {
    const { core, db, clock, perTurn } = await sharedAccount();
    const hermes = getPolicy(db, 'hermes-claude')!;
    const codex = getPolicy(db, 'codex')!;
    const before = { hermes: core.load(hermes).slack!, codex: core.load(codex).slack! };
    expect((await core.decide(cl('direct'))).action).toBe('proceed');
    expect(core.load(hermes).slack!).toBeCloseTo(before.hermes - perTurn, 5);
    expect(core.load(codex).slack!).toBeCloseTo(before.codex, 5);
    // The second start on the account waits, though it comes through another lane.
    clock.advance(1000);
    expect(await core.decide(viaHermes('hermes'))).toMatchObject({ action: 'wait', reason: expect.stringContaining('claude-code 7d window') });
    expect((await core.decide(input('c', { providerId: 'codex', model: 'gpt-5', initiator: 'agent', parentThreadId: 'lead' }))).action).toBe('proceed');
  });

  it('two starts at the same moment on two lanes of one account never both pass', async () => {
    const { core } = await sharedAccount();
    const [a, b] = await Promise.all([core.decide(cl('direct')), core.decide(viaHermes('hermes'))]);
    expect([a.action, b.action].sort()).toEqual(['proceed', 'wait']);
  });

  it('ten starts at once across both lanes take only what the forecast allows', async () => {
    const { core } = await sharedAccount();
    const starts = Array.from({ length: 10 }, (_, i) => (i % 2 ? viaHermes(`h${i}`) : cl(`d${i}`)));
    const ds = await Promise.all(starts.map((x) => core.decide(x)));
    expect(ds.filter((d) => d.action === 'proceed')).toHaveLength(1);
  });

  it('a turn that ends releases its reservation, and the next start fits again', async () => {
    const { core, db, clock } = await sharedAccount();
    expect((await core.decide(cl('direct'))).action).toBe('proceed');
    clock.advance(1000);
    expect((await core.decide(viaHermes('hermes'))).action).toBe('wait');
    clock.advance(60_000);
    await core.threadEnded('direct', 'thread idle');
    expect(db.prepare(`SELECT COUNT(*) AS n FROM reservations`).get()).toEqual({ n: 0 });
    expect((await core.decide(viaHermes('hermes'))).action).toBe('proceed');
  });

  it('a restart keeps the reservations, and the pool is as full as before', async () => {
    const { core, db, clock, cloud } = await sharedAccount();
    expect((await core.decide(cl('direct'))).action).toBe('proceed');
    const hermes = getPolicy(db, 'hermes-claude')!;
    const slack = core.load(hermes).slack!;
    // A new process on the same database.
    const again = new GovernorCore(db, cloud, clock);
    await again.pollQuotas(clock.t, undefined, true);
    expect(again.load(hermes).slack!).toBeCloseTo(slack, 5);
    clock.advance(1000);
    expect((await again.decide(viaHermes('hermes'))).action).toBe('wait');
  });

  it('a reservation whose lease is gone is cleared on the next check', async () => {
    const { core, db } = await sharedAccount();
    expect((await core.decide(cl('direct'))).action).toBe('proceed');
    db.prepare(`DELETE FROM leases WHERE thread_id = 'direct'`).run();
    await core.tick();
    expect(db.prepare(`SELECT COUNT(*) AS n FROM reservations`).get()).toEqual({ n: 0 });
  });

  it('what is left of a running turn is reserved, never less than a quarter of a turn', async () => {
    const { core, clock } = await sharedAccount();
    const turn = getSettings(core.db).turn_estimate_ms;
    expect((await core.decide(cl('direct'))).action).toBe('proceed');
    expect(core.reservedTurns('claude-code')).toBe(turn);
    clock.advance(turn / 2);
    expect(core.reservedTurns('claude-code')).toBe(turn / 2);
    clock.advance(turn * 2);
    expect(core.reservedTurns('claude-code')).toBe(turn / 4);
  });
});

describe('unverified ACP lanes', () => {
  it('an ACP provider with no account is unverified, runs where it was picked, and is never a fallback', async () => {
    const { core, db, cloud, clock } = setup();
    cloud.ready = ['claude-code', 'codex', 'acp-opencode-review'];
    await core.syncProviders();
    const auto = listPolicies(db).find((p) => p.provider === 'acp-opencode-review')!;
    expect(core.poolKind(auto)).toBe('unverified');
    expect(db.prepare(`SELECT detail FROM governor_events WHERE kind = 'auto_policy' AND policy_id = ?`).get(auto.id)).toMatchObject({ detail: expect.stringContaining('never a fallback') });
    // Claude is over its pace line; its only fallback is the unverified lane: the work waits.
    upsertPolicy(db, { id: 'claude-code', fallbacks: 'acp-opencode-review' }, clock.t);
    const reset = clock.t + 4.5 * DAY;
    cloud.quota.set('claude-code', week(45, reset));
    await core.pollQuotas(clock.t, undefined, true);
    expect((await core.decide(cl('w'))).action).toBe('wait');
    expect(cloud.moved).toEqual([]);
    expect(explain(core, 'w').alternatives).toEqual([
      expect.objectContaining({ lane: { provider: 'acp-opencode-review', model: null }, kind: 'unverified', ok: false }),
    ]);
    // Picked on purpose, it runs.
    expect((await core.decide(input('picked', { providerId: 'acp-opencode-review', model: 'nemotron', pinned: true }))).action).toBe('proceed');
  });

  it('a lane on a local model is a fine fallback, and a declared upstream makes an ACP lane an account', async () => {
    const { core, db, cloud, clock } = setup();
    upsertPolicy(db, { id: 'claude-code', fallbacks: 'acp-hermes-agent:qwen4-local' }, clock.t);
    expect(core.laneKind({ provider: 'acp-hermes-agent', model: 'qwen4-local' })).toBe('local'); // the seeded local-qwen policy covers it
    // The seeded hermes policy names no account: unverified until one is declared.
    expect(core.laneKind({ provider: 'acp-hermes-agent', model: 'claude-opus' })).toBe('unverified');
    upsertPolicy(db, { id: 'hermes-claude', provider: 'acp-hermes-agent', model_pattern: '*claude*', quota_provider: 'claude-code' }, clock.t);
    expect(core.laneKind({ provider: 'acp-hermes-agent', model: 'claude-opus' })).toBe('account');
    const reset = clock.t + 4.5 * DAY;
    cloud.quota.set('claude-code', week(45, reset));
    await core.pollQuotas(clock.t, undefined, true);
    expect((await core.decide(cl('w'))).action).toBe('wait');
    expect(cloud.moved).toEqual([{ threadId: 'w', providerId: 'acp-hermes-agent', model: 'qwen4-local' }]);
  });
});

describe('the pool registry', () => {
  it('lists each account with every lane that draws on it, local lanes on their own, and no harness routes', async () => {
    const { core, db, clock, cloud } = setup();
    upsertPolicy(db, { id: 'hermes-claude', display_name: 'Hermes on Claude', provider: 'acp-hermes-agent', model_pattern: '*claude*', quota_provider: 'claude-code' }, clock.t);
    cloud.quota.set('claude-code', week(30, clock.t + DAY, 'me@example.com'));
    await core.pollQuotas(clock.t, undefined, true);
    const ps = pools(core);
    const claude = ps.find((p) => p.key === 'claude-code')!;
    expect(claude).toMatchObject({ kind: 'account', email: 'me@example.com', reading: { state: 'ok' } });
    expect(claude.lanes.map((l) => l.id).sort()).toEqual(['claude-code', 'hermes-claude']);
    expect(ps.find((p) => p.key === 'local:local-qwen')).toMatchObject({ kind: 'local' });
    // A harness's catch-all lane is a route to many sources, not a pool of its own.
    expect(ps.find((p) => p.key === 'unverified:hermes')).toBeUndefined();
  });

  it('a machine signed in to another account is a pool of its own', async () => {
    const { core, cloud, clock } = setup();
    cloud.quota.set('claude-code', week(30, clock.t + DAY, 'me@example.com'));
    cloud.hostQuota.set('mac', new Map([['claude-code', week(5, clock.t + DAY, 'work@example.com')]]));
    await core.decide(cl('t', { hostId: 'mac' }));
    await core.pollQuotas(clock.t, undefined, true);
    const keys = pools(core).filter((p) => p.kind === 'account' && p.provider === 'claude-code').map((p) => p.key);
    expect(keys.sort()).toEqual(['claude-code', 'claude-code:work@example.com']);
  });
});

describe('explain and simulate are read-only', () => {
  it('explains a held thread: why, until when, and what it counts against', async () => {
    const { core, db, clock } = setup();
    upsertPolicy(db, { id: 'claude-code', max_concurrent: 1, reserved_slots: 0, fallbacks: '' }, clock.t);
    await core.decide(cl('a'));
    clock.advance(10_000);
    await core.decide(cl('b', { pinned: true }));
    const e = explain(core, 'b');
    expect(e).toMatchObject({ state: 'waiting', pinned: true, waiting: { reason: expect.stringContaining('1 of 1 threads running') } });
    expect(e.policies).toEqual([expect.objectContaining({ id: 'claude-code', kind: 'account', pool: 'claude-code', admits: false, hold: 'slots' })]);
    expect(e.summary).toContain('never moved');
    expect(explain(core, 'a').state).toBe('running');
    expect(explain(core, 'nobody').state).toBe('unknown');
  });

  it('simulates a change, reports what it would start, and leaves everything as it was', async () => {
    const { core, db, clock } = setup();
    upsertPolicy(db, { id: 'claude-code', max_concurrent: 1, reserved_slots: 0, fallbacks: '' }, clock.t);
    await core.decide(cl('a'));
    clock.advance(10_000);
    await core.decide(cl('b'));
    const events = (db.prepare(`SELECT COUNT(*) AS n FROM governor_events`).get() as { n: number }).n;
    const r = simulate(core, { policies: [{ id: 'claude-code', max_concurrent: 2 }] });
    expect(r).toMatchObject({ ok: true, effects: { starts: ['b'], held: [], stops: [] } });
    expect(getPolicy(db, 'claude-code')!.max_concurrent).toBe(1);
    expect((db.prepare(`SELECT COUNT(*) AS n FROM governor_events`).get() as { n: number }).n).toBe(events);
    const held = simulate(core, { settings: { hold_new_work: true } });
    expect(held.after!.waiting).toEqual([expect.objectContaining({ threadId: 'b', starts: false })]);
    expect(getSettings(db).hold_new_work).toBe(false);
  });

  it('a change that is not valid is refused and changes nothing', () => {
    const { core, db } = setup();
    const r = simulate(core, { settings: { inflight_reserve: 7 }, policies: [{ id: 'codex', max_concurrent: 3 }] });
    expect(r).toMatchObject({ ok: false, after: null, error: expect.stringContaining('inflight_reserve') });
    expect(getPolicy(db, 'codex')!.max_concurrent).toBe(8);
  });

  it('simulates a hard stop it would cause', async () => {
    const { core, db, cloud, clock } = setup();
    cloud.quota.set('claude-code', week(50, clock.t + 2 * DAY));
    await core.pollQuotas(clock.t, undefined, true);
    updateSettings(db, { reroute_enabled: false });
    expect((await core.decide(input('p1', { providerId: 'claude-code', model: 'claude-x' }))).action).toBe('proceed');
    db.prepare(`UPDATE leases SET priority = 2 WHERE thread_id = 'p1'`).run();
    const r = simulate(core, { policies: [{ id: 'claude-code', hard_stop_pct: 0.5, reserved_budget_pct: 0.5, p2_pause_pct: 0.45, p3_pause_pct: 0.4 }] });
    expect(r.effects.stops).toEqual(['p1']);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM leases WHERE thread_id = 'p1'`).get()).toEqual({ n: 1 });
  });
});

describe('upgrading an install from 0.3', () => {
  it('marks the seeded local Qwen policy local, keeps edited ones as they are, and starts with no reservations', async () => {
    const { default: Database } = await import('better-sqlite3');
    const { MIGRATIONS } = await import('../../src/core/schema.js');
    const db = new Database(':memory:');
    const at = MIGRATIONS.findIndex((m) => m.includes('ADD COLUMN upstream'));
    for (const m of MIGRATIONS.slice(0, at)) db.exec(m);
    const ins = db.prepare(
      `INSERT INTO policies (id, display_name, provider, model_pattern, max_concurrent, reserved_slots, window_seconds, window_token_budget, reserved_budget_pct, min_launch_interval_ms, quota_provider, updated_at)
       VALUES (?, ?, ?, ?, 4, 1, 3600, 2000000, 0.25, 2000, ?, 0)`,
    );
    ins.run('local-qwen', 'Local Qwen', '*', '*qwen*', null);
    ins.run('qwen-paid', 'Qwen on an account', '*', '*qwen-max*', 'dashscope');
    for (const m of MIGRATIONS.slice(at)) db.exec(m);
    expect(getPolicy(db, 'local-qwen')!.upstream).toBe('local');
    expect(getPolicy(db, 'qwen-paid')!.upstream).toBeNull();
    expect(db.prepare(`SELECT COUNT(*) AS n FROM reservations`).get()).toEqual({ n: 0 });
  });
});
