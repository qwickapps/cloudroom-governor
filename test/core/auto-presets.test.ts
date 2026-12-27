// Auto presets: the reproduction of the Smart / Sonnet 5.5 -> 5.6 loop first, then each behavior. Fixtures only:
// providers and models here are generic stand-ins, and nothing is a real account, key or prompt.
import { describe, expect, it } from 'vitest';
import { autoLanes, compareVersion, effective, failureKind, parseModel, recordCompleted, recordFailure, recordReport, statsFor } from '../../src/core/auto.js';
import { upsertPolicy } from '../../src/core/policies.js';
import { saveReading, setKey } from '../../src/core/keys.js';
import { setRoute } from '../../src/core/routes.js';
import { getPreset, upsertPreset } from '../../src/core/presets.js';
import { input, setup } from '../helpers.js';

const MIN = 60_000;
const rerouted = (db: ReturnType<typeof setup>['db'], thread: string) =>
  (db.prepare(`SELECT COUNT(*) AS n FROM governor_events WHERE kind = 'rerouted' AND thread_id = ?`).get(thread) as { n: number }).n;

/** Smart lists claude-sonnet-5-5 first; the catalog then replaces it with 5.6 (as a provider update does). */
async function afterReplacement() {
  const w = setup();
  w.cloud.ready = ['claude-code', 'codex', 'acp-hermes-lead'];
  w.cloud.catalog.set('claude-code', [{ model: 'claude-opus-5-5', contextWindow: 1_000_000, vision: true }, { model: 'claude-sonnet-5-5', contextWindow: 200_000, vision: true }, { model: 'claude-haiku-5-5', contextWindow: 200_000 }]);
  w.cloud.catalog.set('codex', [{ model: 'gpt-6-astra', contextWindow: 400_000 }]);
  w.cloud.catalog.set('acp-hermes-lead', [{ model: 'custom:qwen4-think:default_model' }, { model: 'custom:qwen4-local:default_model' }]);
  await w.core.syncProviders();
  for (const id of ['claude-code', 'codex']) upsertPolicy(w.db, { id, min_launch_interval_ms: 0 }, w.clock.t);
  // The provider update: 5.5 is gone, 5.6 is there.
  w.cloud.catalog.set('claude-code', [{ model: 'claude-opus-5-5', contextWindow: 1_000_000, vision: true }, { model: 'claude-sonnet-5-6', contextWindow: 200_000, vision: true }, { model: 'claude-haiku-5-5', contextWindow: 200_000 }]);
  await w.core.syncProviders();
  w.core.setThreadPreset('t', 'smart');
  return w;
}
const agent = (provider: string, model: string, id = 't') => input(id, { providerId: provider, model, initiator: 'agent', parentThreadId: 'lead' });

describe('reproduction: Smart loses Sonnet 5.5 to 5.6', () => {
  it('a thread on the replacement model is kept on it (it is Smart\'s successor), not moved off the preset', async () => {
    const w = await afterReplacement();
    const d = await w.core.decide(agent('claude-code', 'claude-sonnet-5-6'));
    expect(d.action).toBe('proceed');
    expect(w.cloud.moved).toEqual([]);
    expect(rerouted(w.db, 't')).toBe(0);
  });

  it('a stale provider/model pair is never re-issued in a loop: one move, then backed-off holds and one "stuck" event', async () => {
    const w = await afterReplacement();
    // The queued message keeps asking for the model it was sent with, whatever lane the thread is moved to.
    for (let i = 0; i < 6; i++) {
      w.clock.advance(2_000);
      await w.core.decide(agent('codex', 'claude-sonnet-5-6'));
    }
    expect(w.cloud.moved.length).toBeLessThanOrEqual(1);
    expect(rerouted(w.db, 't')).toBeLessThanOrEqual(1);
    expect((w.db.prepare(`SELECT COUNT(*) AS n FROM governor_events WHERE kind = 'reroute_stuck' AND thread_id = 't'`).get() as { n: number }).n).toBe(1);
    void MIN;
  });
});

const DAY = 86_400_000;
const lanesOf = (w: ReturnType<typeof setup>, id: string, catalog?: Map<string, { model: string }[]>) =>
  autoLanes(w.db, getPreset(w.db, id)!, catalog as never).map((a) => `${a.lane.provider}:${a.lane.model}|${a.origin}`);

describe('model families', () => {
  it('splits an id into family and version, ignoring snapshot dates', () => {
    expect(parseModel('claude-sonnet-5-5')).toEqual({ stem: 'claude|sonnet', version: [5, 5], variant: null, snapshot: null });
    expect(parseModel('claude-sonnet-5-6-20260101')).toMatchObject({ stem: 'claude|sonnet', version: [5, 6], snapshot: '20260101' });
    expect(parseModel('claude-opus-5-6[1m]')).toMatchObject({ version: [5, 6], variant: '1m' });
    // A dated snapshot is not a newer version: gpt-5-2025-08-07 is version 5, older than gpt-5.1.
    expect(parseModel('gpt-5-2025-08-07')).toMatchObject({ stem: 'gpt', version: [5], snapshot: '2025-08-07' });
    expect(compareVersion(parseModel('gpt-5.1').version!, parseModel('gpt-5-2025-08-07').version!)).toBeGreaterThan(0);
    expect(parseModel('gpt-6-astra').stem).not.toBe(parseModel('gpt-6-sol').stem);
    expect(parseModel('custom:qwen4-think:default_model').version).toBeNull();
    expect(compareVersion([5, 6], [5, 5])).toBeGreaterThan(0);
    expect(compareVersion([5, 10], [5, 9])).toBeGreaterThan(0);
  });
});

describe('catalog maintenance', () => {
  it('replaces a retired model by its newest same-family model and adds newer ones after their incumbent', async () => {
    const w = await afterReplacement();
    expect(lanesOf(w, 'smart')).toContain('claude-code:claude-sonnet-5-6|successor');
    expect(lanesOf(w, 'smart')).not.toContain('claude-code:claude-sonnet-5-5|base');
    // A newer family member while the incumbent is still listed joins as a peer right after it.
    w.cloud.catalog.set('claude-code', [{ model: 'claude-opus-5-5' }, { model: 'claude-sonnet-5-6' }, { model: 'claude-sonnet-5-7' }, { model: 'claude-haiku-5-5' }]);
    await w.core.syncProviders();
    const l = lanesOf(w, 'smart');
    expect(l.indexOf('claude-code:claude-sonnet-5-7|successor')).toBe(0); // 5-5 is gone: the newest replaces it
    w.cloud.catalog.set('claude-code', [{ model: 'claude-opus-5-5' }, { model: 'claude-sonnet-5-5' }, { model: 'claude-sonnet-5-6' }, { model: 'claude-haiku-5-5' }]);
    await w.core.syncProviders();
    const l2 = lanesOf(w, 'smart');
    expect(l2.slice(0, 2)).toEqual(['claude-code:claude-sonnet-5-5|base', 'claude-code:claude-sonnet-5-6|peer']);
  });

  it('a failed or empty catalog read retires nothing, and the read is recorded', async () => {
    const w = await afterReplacement();
    w.cloud.catalog.set('claude-code', []); // an empty answer proves nothing
    await w.core.syncProviders();
    const l = autoLanes(w.db, getPreset(w.db, 'smart')!, new Map([['claude-code', []]]));
    expect(l.find((x) => x.lane.model === 'claude-sonnet-5-5')).toMatchObject({ origin: 'base', note: expect.stringMatching(/not read/) });
    expect(l.some((x) => x.origin === 'successor')).toBe(false);
  });

  it('never adds a model of another source on a harness, so discovery cannot widen an account or paid path', () => {
    const w = setup();
    upsertPreset(w.db, { id: 'h', lanes: 'acp-hermes-lead:custom:qwen4-think:default_model', mode: 'auto' }, w.clock.t);
    const catalog = new Map([['acp-hermes-lead', [{ model: 'openrouter/vendor/qwen4-think-2' }, { model: 'custom:qwen4-think:v2' }]]]);
    expect(autoLanes(w.db, getPreset(w.db, 'h')!, catalog as never).every((a) => a.origin !== 'successor' && a.origin !== 'peer')).toBe(true);
  });
});

describe('operator control', () => {
  it('ordered overrides go first, exclusions are never used, manual mode keeps the list as written, and custom lists stay manual', async () => {
    const w = await afterReplacement();
    upsertPreset(w.db, { id: 'smart', auto_order: 'codex:gpt-6-astra', auto_exclude: 'claude-code:claude-sonnet-5-6' }, w.clock.t);
    const l = lanesOf(w, 'smart');
    expect(l[0]).toBe('codex:gpt-6-astra|override');
    expect(l.some((x) => x.includes('sonnet-5-6'))).toBe(false);
    upsertPreset(w.db, { id: 'smart', mode: 'manual' }, w.clock.t);
    expect(lanesOf(w, 'smart').every((x) => x.endsWith('|base'))).toBe(true);
    expect(upsertPreset(w.db, { id: 'mine', lanes: 'codex:gpt-6-astra' }, w.clock.t).mode).toBe('manual');
    expect(getPreset(w.db, 'average')!.mode).toBe('auto'); // seeded and unedited
  });
});

describe('outcome ranking', () => {
  const peers = (w: ReturnType<typeof setup>) => {
    upsertPreset(w.db, { id: 'p', lanes: 'claude-code:claude-sonnet-5-5, codex:gpt-6-astra', mode: 'auto' }, w.clock.t);
    return getPreset(w.db, 'p')!;
  };
  const order = (w: ReturnType<typeof setup>, task: string | null = 'worker') => effective(w.db, peers(w), undefined, task, w.clock.t).map((a) => a.lane.model);
  let seq = 0;
  // Each signal is a report from its own thread, as real evidence is: one thread cannot move a model.
  const signals = (w: ReturnType<typeof setup>, model: string, provider: string, up: number, down: number) => {
    const one = (kind: 'tests-pass' | 'tests-fail') => recordReport(w.db, { threadId: `t${seq++}`, provider, model, task: 'worker', kind, ref: 'r', reporter: 'operator', now: w.clock.t });
    for (let i = 0; i < up; i++) one('tests-pass');
    for (let i = 0; i < down; i++) one('tests-fail');
  };

  it('keeps the configured order at a cold start and with too few signals', () => {
    const w = setup();
    expect(order(w)).toEqual(['claude-sonnet-5-5', 'gpt-6-astra']);
    signals(w, 'gpt-6-astra', 'codex', 5, 0);
    expect(order(w)).toEqual(['claude-sonnet-5-5', 'gpt-6-astra']); // 5 < MIN_EVIDENCE
  });

  it('moves a model above a peer on real quality signals, shows why, and ranks per task type', () => {
    const w = setup();
    signals(w, 'gpt-6-astra', 'codex', 14, 1);
    signals(w, 'claude-sonnet-5-5', 'claude-code', 3, 3);
    expect(order(w)).toEqual(['claude-sonnet-5-5', 'gpt-6-astra']); // sonnet has too few signals to be compared yet
    signals(w, 'claude-sonnet-5-5', 'claude-code', 3, 3);
    const ranked = effective(w.db, peers(w), undefined, 'worker', w.clock.t);
    expect(ranked.map((a) => a.lane.model)).toEqual(['gpt-6-astra', 'claude-sonnet-5-5']);
    expect(ranked[0]!.rank).toMatch(/above claude-sonnet-5-5: \d+% from \d+ signals vs \d+% from \d+ signals/);
    expect(order(w, 'director')).toEqual(['claude-sonnet-5-5', 'gpt-6-astra']); // other task: no evidence
  });

  it('demotes a model with poor evidence behind peers with none, and it recovers as the signals age', () => {
    const w = setup();
    signals(w, 'claude-sonnet-5-5', 'claude-code', 1, 12);
    const first = effective(w.db, peers(w), undefined, 'worker', w.clock.t);
    expect(first.map((a) => a.lane.model)).toEqual(['gpt-6-astra', 'claude-sonnet-5-5']);
    expect(first[1]!.rank).toMatch(/demoted/);
    expect(effective(w.db, peers(w), undefined, 'worker', w.clock.t + 60 * DAY).map((a) => a.lane.model)).toEqual(['claude-sonnet-5-5', 'gpt-6-astra']);
    // New good evidence recovers it sooner.
    signals(w, 'claude-sonnet-5-5', 'claude-code', 30, 0);
    expect(order(w)).toEqual(['claude-sonnet-5-5', 'gpt-6-astra']);
  });

  it('never scores refusals, cancellations, outages, quota or plain completion; model faults count half', () => {
    const w = setup();
    for (let i = 0; i < 40; i++) {
      recordCompleted(w.db, 'claude-code', 'claude-sonnet-5-5', 'worker', w.clock.t, 100_000);
      recordFailure(w.db, 'claude-code', 'claude-sonnet-5-5', 'worker', failureKind('policy', null), w.clock.t);
      recordFailure(w.db, 'claude-code', 'claude-sonnet-5-5', 'worker', failureKind('overloaded', null), w.clock.t);
      recordFailure(w.db, 'claude-code', 'claude-sonnet-5-5', 'worker', failureKind('rate-limit', null), w.clock.t);
      recordFailure(w.db, 'claude-code', 'claude-sonnet-5-5', 'worker', failureKind('internal', 'manual-stop'), w.clock.t);
    }
    const st = statsFor(w.db, 'claude-code', 'claude-sonnet-5-5', 'worker', w.clock.t);
    expect(st).toMatchObject({ completed: 40, excludedPolicy: 40, excludedOther: 120, failedModel: 0, evidence: 0, score: null });
    expect(order(w)).toEqual(['claude-sonnet-5-5', 'gpt-6-astra']);
    recordFailure(w.db, 'claude-code', 'claude-sonnet-5-5', 'worker', failureKind('context-window-exceeded', null), w.clock.t);
    expect(statsFor(w.db, 'claude-code', 'claude-sonnet-5-5', 'worker', w.clock.t).negative).toBeCloseTo(0.5, 5);
  });

  it('shows the observed peak context against what the catalog advertises, and stores no text', () => {
    const w = setup();
    w.db.prepare(`INSERT OR REPLACE INTO model_caps (provider, model, in_catalog, context_window) VALUES ('codex', 'gpt-6-astra', 1, 400000)`).run();
    recordCompleted(w.db, 'codex', 'gpt-6-astra', 'worker', w.clock.t, 150_000);
    recordCompleted(w.db, 'codex', 'gpt-6-astra', 'worker', w.clock.t, 90_000);
    const st = statsFor(w.db, 'codex', 'gpt-6-astra', 'worker', w.clock.t);
    expect(st).toMatchObject({ maxContext: 150_000, advertisedContext: 400_000, depthShare: 0.375 });
    const cols = (w.db.prepare(`PRAGMA table_info(model_outcomes)`).all() as { name: string }[]).map((c) => c.name);
    expect(cols.some((c) => /(^|_)(prompt|title|text|secret|message|name)($|_)/.test(c))).toBe(false);
  });
});

describe('what auto presets never do', () => {
  it('leaves an explicit pick alone, and a spent paid key still holds a lane the preset lists', async () => {
    const w = await afterReplacement();
    // An explicit model pick pins the thread: it is not moved even though that model is outside the preset.
    const pinned = { ...agent('claude-code', 'claude-haiku-5-5', 'pin'), pinned: true };
    w.core.setThreadPreset('pin', 'smart');
    expect((await w.core.decide(pinned)).action).toBe('proceed');
    expect(w.cloud.moved.filter((m) => m.threadId === 'pin')).toEqual([]);
  });
});

describe('per-machine catalogs and the two route policies from #49', () => {
  it('the same preset resolves differently on machines whose catalogs differ', () => {
    const w = setup();
    const a = new Map([['claude-code', [{ model: 'claude-sonnet-5-6' }, { model: 'claude-opus-5-5' }]]]);
    const b = new Map([['claude-code', [{ model: 'claude-sonnet-5-5' }, { model: 'claude-opus-5-5' }]]]);
    const names = (m: typeof a) => autoLanes(w.db, getPreset(w.db, 'smart')!, m as never).map((x) => x.lane.model);
    expect(names(a)).toContain('claude-sonnet-5-6');
    expect(names(b)).toContain('claude-sonnet-5-5');
    expect(names(b)).not.toContain('claude-sonnet-5-6');
  });

  it('policy 1: a lane auto adds inherits the route and the paid key: urgent-only waits for routine work, and a spent key holds P0', async () => {
    const w = setup();
    for (const [id, provider] of [['p-free', 'acp-free-local'], ['p-paid', 'pay-api']] as const) upsertPolicy(w.db, { id, display_name: id, provider, model_pattern: '*', max_concurrent: 4, reserved_slots: 0, min_launch_interval_ms: 0 }, w.clock.t);
    setKey(w.db, { id: 'k', label: 'Key', source: 'pay-api', daily_usd: 1, turn_reserve_usd: 0.1, reader: 'none' }, w.clock.t);
    setRoute(w.db, { id: 'r', label: 'Free then paid', project: 'proj-a', exclusive: false, steps: [{ label: 'free', kind: 'normal', provider: 'acp-free-local' }, { label: 'paid', kind: 'emergency-only', provider: 'pay-api', key_id: 'k' }] }, w.clock.t);
    upsertPreset(w.db, { id: 'pp', lanes: 'pay-api:paid-1', mode: 'auto' }, w.clock.t);
    const newer = new Map([['pay-api', [{ model: 'paid-1' }, { model: 'paid-2' }]]]);
    expect(autoLanes(w.db, getPreset(w.db, 'pp')!, newer as never).map((x) => `${x.lane.model}|${x.origin}`)).toEqual(['paid-1|base', 'paid-2|peer']);
    const on = (id: string, model: string) => ({ ...input(id, { providerId: 'pay-api', model, projectId: 'proj-a', initiator: 'agent', parentThreadId: 'lead' }), pinned: true });
    w.clock.advance(MIN);
    expect((await w.core.decide(on('routine', 'paid-2')))).toMatchObject({ action: 'wait', reason: expect.stringMatching(/free can take this work|urgent work only/) });
    w.core.setThreadPriority('urgent', 0, 'director');
    saveReading(w.db, { key_id: 'k', at: w.clock.t, origin: 'provider', usage_daily: 1, usage_weekly: null, usage_monthly: null, limit: null, limit_remaining: null, limit_reset: null, effective_remaining: null, effective_scope: null, effective_resets_at: null, is_free_tier: null, free_requests_used: null, free_requests_limit: null, error: null });
    w.clock.advance(MIN);
    expect((await w.core.decide(on('urgent', 'paid-2')))).toMatchObject({ action: 'wait' });
  });

  it('policy 2: with an exclusive allowlist, a personal lane auto would list is still refused, even at P0', async () => {
    const w = setup();
    for (const [id, provider] of [['p-local', 'acp-hermes-lead'], ['p-ent', 'claude-code'], ['p-personal', 'codex']] as const) upsertPolicy(w.db, { id, display_name: id, provider, model_pattern: '*', max_concurrent: 4, reserved_slots: 0, min_launch_interval_ms: 0 }, w.clock.t);
    setRoute(w.db, { id: 'r', label: 'Allowlist', project: 'proj-a', exclusive: true, steps: [{ label: 'local', kind: 'normal', provider: 'acp-hermes-lead', model: 'custom:qwen4*' }, { label: 'enterprise', kind: 'last-resort', provider: 'claude-code' }] }, w.clock.t);
    upsertPreset(w.db, { id: 'mixed', lanes: 'acp-hermes-lead:custom:qwen4-think:default_model, claude-code:claude-opus-5-5, codex:gpt-6-astra', mode: 'auto' }, w.clock.t);
    expect(autoLanes(w.db, getPreset(w.db, 'mixed')!).some((x) => x.lane.provider === 'codex')).toBe(true); // auto lists it...
    w.core.setThreadPriority('p0', 0, 'director');
    w.clock.advance(MIN);
    const d = await w.core.decide({ ...input('p0', { providerId: 'codex', model: 'gpt-6-astra', projectId: 'proj-a', initiator: 'agent', parentThreadId: 'lead' }), pinned: true });
    expect(d).toMatchObject({ action: 'wait', reason: expect.stringMatching(/not on this route/) }); // ...the route still refuses it
  });
});

describe('reviewer findings on #51', () => {
  it('auto never replaces or adds where a route step or a policy names the old id exactly', async () => {
    const w = setup();
    upsertPolicy(w.db, { id: 'p-opus', display_name: 'Opus', provider: 'claude-code', model_pattern: 'claude-opus-5-5', max_concurrent: 1, reserved_slots: 0 }, w.clock.t);
    const catalog = new Map([['claude-code', [{ model: 'claude-opus-5-6' }, { model: 'claude-sonnet-5-5' }, { model: 'claude-sonnet-5-6' }]]]);
    const lanes = autoLanes(w.db, getPreset(w.db, 'super-smart')!, catalog as never);
    expect(lanes.some((l) => l.lane.model === 'claude-opus-5-6')).toBe(false); // the cap of 1 names opus-5-5
    expect(lanes.find((l) => l.lane.model === 'claude-opus-5-5')!.note).toMatch(/is not used because a route step or a lane limit names claude-opus-5-5 exactly/);
    // The same holds for a route step that makes the old id urgent-only.
    const w2 = setup();
    setRoute(w2.db, { id: 'r', label: 'R', project: 'proj-a', exclusive: false, steps: [{ label: 'urgent', kind: 'emergency-only', provider: 'claude-code', model: 'claude-opus-5-5' }] }, w2.clock.t);
    expect(autoLanes(w2.db, getPreset(w2.db, 'super-smart')!, catalog as never).some((l) => l.lane.model === 'claude-opus-5-6')).toBe(false);
    // A policy or step that covers both (a prefix) lets the successor in.
    const w3 = setup();
    setRoute(w3.db, { id: 'r', label: 'R', project: 'proj-a', exclusive: false, steps: [{ label: 'urgent', kind: 'emergency-only', provider: 'claude-code', model: 'claude-opus-*' }] }, w3.clock.t);
    expect(autoLanes(w3.db, getPreset(w3.db, 'super-smart')!, catalog as never).some((l) => l.lane.model === 'claude-opus-5-6')).toBe(true);
  });

  it('treats dates and [1m] as variants of one version: exclusions reach them, a variant is not picked over the plain model, a date is not newer', () => {
    const w = setup();
    const catalog = new Map([['claude-code', [{ model: 'claude-opus-5-5' }, { model: 'claude-sonnet-5-6' }, { model: 'claude-sonnet-5-6-20261201' }, { model: 'claude-sonnet-5-6[1m]' }, { model: 'claude-haiku-5-5' }]]]);
    upsertPreset(w.db, { id: 'smart', auto_exclude: 'claude-code:claude-sonnet-5-6' }, w.clock.t);
    const models = (c: typeof catalog) => autoLanes(w.db, getPreset(w.db, 'smart')!, c as never).map((l) => l.lane.model);
    expect(models(catalog).some((m) => /sonnet-5-6/.test(m ?? ''))).toBe(false); // the exclusion covers the snapshot and the variant
    upsertPreset(w.db, { id: 'smart', auto_exclude: '' }, w.clock.t);
    const picked = models(catalog).find((m) => /sonnet-5-6/.test(m ?? ''));
    expect(picked).toBe('claude-sonnet-5-6'); // plain, not the [1m] tier and not the dated snapshot
    const gpt = new Map([['codex', [{ model: 'gpt-5-2025-08-07' }, { model: 'gpt-5.1' }]]]);
    upsertPreset(w.db, { id: 'x', lanes: 'codex:gpt-5-2024-01-01', mode: 'auto' }, w.clock.t);
    expect(autoLanes(w.db, getPreset(w.db, 'x')!, gpt as never).find((l) => l.origin === 'successor')?.lane.model).toBe('gpt-5.1');
  });

  it('a message that keeps asking for a listed second lane while the first has room is not looped and not stuck: it takes its normal checks on its own (listed) lane', async () => {
    const w = await afterReplacement();
    upsertPreset(w.db, { id: 'smart', mode: 'auto' }, w.clock.t);
    w.core.setThreadPreset('t', 'smart');
    for (let i = 0; i < 8; i++) {
      w.clock.advance(2_000);
      await w.core.decide(agent('codex', 'gpt-6-astra'));
    }
    expect(w.cloud.moved.length).toBeLessThanOrEqual(1);
    expect((w.db.prepare(`SELECT COUNT(*) AS n FROM governor_events WHERE kind = 'reroute_stuck' AND thread_id = 't'`).get() as { n: number }).n).toBe(0);
    expect(w.db.prepare(`SELECT thread_id FROM leases WHERE thread_id = 't'`).get()).toBeTruthy(); // it started on the lane it asked for, which its preset lists
  });

  it('one thread, or one agent, cannot move a model: scores need signals from at least three different threads', () => {
    const w = setup();
    for (let i = 0; i < 12; i++) recordReport(w.db, { threadId: 'same', provider: 'codex', model: 'gpt-6-astra', task: 'worker', kind: 'tests-fail', ref: `t${i}`, reporter: 'operator', now: w.clock.t });
    const st = statsFor(w.db, 'codex', 'gpt-6-astra', 'worker', w.clock.t);
    expect(st).toMatchObject({ recentSignals: 12, reportingThreads: 1, score: null });
    expect(effective(w.db, getPreset(w.db, 'smart')!, undefined, 'worker', w.clock.t).map((a) => a.lane.model)[0]).toBe('claude-sonnet-5-5');
  });

  it('a demotion from exactly the minimum signals lasts while they are recent, and failures alone never demote', () => {
    const w = setup();
    for (let i = 0; i < 8; i++) recordReport(w.db, { threadId: `u${i}`, provider: 'codex', model: 'gpt-6-astra', task: 'worker', kind: 'tests-fail', ref: 'r', reporter: 'operator', now: w.clock.t });
    expect(statsFor(w.db, 'codex', 'gpt-6-astra', 'worker', w.clock.t + DAY).score).not.toBeNull(); // the next day, still counted
    for (let i = 0; i < 16; i++) recordFailure(w.db, 'claude-code', 'claude-sonnet-5-5', 'worker', failureKind('context-window-exceeded', null), w.clock.t, 'one-thread');
    expect(statsFor(w.db, 'claude-code', 'claude-sonnet-5-5', 'worker', w.clock.t).score).toBeNull();
  });

  it('outcomes belong to the model the thread was let run on, not to a message that was only held', async () => {
    const w = await afterReplacement();
    w.core.setThreadPreset('o', null);
    expect((await w.core.decide(agent('claude-code', 'claude-sonnet-5-6', 'o'))).action).toBe('proceed');
    setRoute(w.db, { id: 'r', label: 'Free only', project: 'proj-a', exclusive: true, steps: [{ label: 'free', kind: 'normal', provider: 'acp-free-local' }] }, w.clock.t);
    w.clock.advance(60_000);
    await w.core.decide({ ...agent('codex', 'gpt-6-astra', 'o'), projectId: 'proj-a' }); // held: never ran
    await w.core.turnFailed({ threadId: 'o', requestId: 'r1', category: 'structured-output-retries', httpStatus: null, inputAccepted: true, attemptNumber: 1, interruptionReason: null, turnStartedBeforeBoot: false });
    expect(statsFor(w.db, 'claude-code', 'claude-sonnet-5-6', null, w.clock.t).failedModel).toBe(1);
    expect(statsFor(w.db, 'codex', 'gpt-6-astra', null, w.clock.t).failedModel).toBe(0);
  });

  it('move, run, move again: the loop guard ends when the thread runs, so a later off-preset message is moved too', async () => {
    const w = await afterReplacement();
    w.core.setThreadPreset('m', 'smart');
    const off = () => agent('claude-code', 'claude-haiku-5-5', 'm'); // a lane Smart does not list
    w.clock.advance(60_000);
    expect((await w.core.decide(off())).action).toBe('wait'); // moved to the first Smart lane
    expect(w.cloud.moved).toHaveLength(1);
    w.clock.advance(60_000);
    expect((await w.core.decide(agent('claude-code', 'claude-sonnet-5-6', 'm'))).action).toBe('proceed'); // runs there
    await w.core.threadEnded('m', 'thread idle');
    w.clock.advance(60_000);
    expect((await w.core.decide(off())).action).toBe('wait'); // off the preset again: moved again, not held as "already set"
    expect(w.cloud.moved).toHaveLength(2);
  });

  it('one agent cannot move a model through its own children: agents need two different reporters, or the operator', () => {
    const w = setup();
    for (let i = 0; i < 9; i++) recordReport(w.db, { threadId: `child${i}`, provider: 'codex', model: 'gpt-6-astra', task: 'worker', kind: 'tests-fail', ref: 'r', reporter: 'lead-1', now: w.clock.t });
    expect(statsFor(w.db, 'codex', 'gpt-6-astra', 'worker', w.clock.t)).toMatchObject({ reportingThreads: 5, agentReporters: 1, score: null }); // the daily cap stops it at 5 anyway
    for (let i = 0; i < 4; i++) recordReport(w.db, { threadId: `other${i}`, provider: 'codex', model: 'gpt-6-astra', task: 'worker', kind: 'tests-fail', ref: 'r', reporter: 'lead-2', now: w.clock.t });
    expect(statsFor(w.db, 'codex', 'gpt-6-astra', 'worker', w.clock.t).score).not.toBeNull();
  });

  it('a four-digit release stamp is not a version: deepseek-v3-0324 is not newer than v3-1, mistral-large-2411 not newer than large-3', () => {
    expect(parseModel('deepseek-v3-0324')).toMatchObject({ stem: 'deepseek', version: [3], snapshot: '0324' });
    expect(compareVersion(parseModel('deepseek-v3-1').version!, parseModel('deepseek-v3-0324').version!)).toBeGreaterThan(0);
    expect(parseModel('mistral-large-2411').snapshot).toBe('2411');
    expect(parseModel('mistral-large-3').version).toEqual([3]);
    expect(parseModel('mistral-large-2411')).toMatchObject({ stem: 'mistral|large', version: null });
  });

  it('a turn admitted on another model ends the run on the first, even if it never completes or reports a failure', async () => {
    const w = setup();
    w.cloud.ready = ['claude-code'];
    const on = (model: string) => input('z', { providerId: 'claude-code', model });
    for (let i = 0; i < 2; i++) {
      w.clock.advance(60_000);
      await w.core.decide(on('claude-sonnet-5-5'));
      await w.core.threadEnded('z', 'thread idle');
    }
    expect(w.db.prepare(`SELECT run FROM thread_streaks WHERE thread_id = 'z'`).get()).toMatchObject({ run: 2 });
    w.clock.advance(60_000);
    await w.core.decide(on('claude-opus-5-5')); // admitted on another model; the turn never ends
    expect(w.db.prepare(`SELECT run FROM thread_streaks WHERE thread_id = 'z'`).get()).toBeUndefined();
  });
});
