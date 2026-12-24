// PR 3 acceptance: presets choose the model, priority stays separate, picks are kept, nothing
// steps down unless allowed, and work outside threads (Hermes child calls) reserves its budget.
import { describe, expect, it } from 'vitest';
import { explain } from '../../src/core/insight.js';
import { upsertPolicy } from '../../src/core/policies.js';
import { getPreset, laneFits, listPresets, tagModel, upsertPreset } from '../../src/core/presets.js';
import type { QuotaReading } from '../../src/core/quota.js';
import { updateSettings } from '../../src/core/settings.js';
import { input, setup } from '../helpers.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const week = (used: number, resetsAt: number): QuotaReading => ({ status: 'ok', windows: [{ label: '7d', usedPercent: used, resetsAt }], account: null });

/** Catalogs for Claude Code and Codex, both ready; day 3 of a week with Claude at `claude`% and Codex at `codex`%. */
async function fleet(claude = 10, codex = 10) {
  const ctx = setup();
  const { cloud, core, clock, db } = ctx;
  cloud.ready = ['claude-code', 'codex', 'acp-hermes-lead'];
  cloud.catalog.set('claude-code', [
    { model: 'claude-opus-5-5', contextWindow: 1_000_000, vision: true },
    { model: 'claude-sonnet-5-5', contextWindow: 200_000, vision: true },
    { model: 'claude-haiku-5-5', contextWindow: 200_000 },
  ]);
  cloud.catalog.set('codex', [{ model: 'gpt-6-astra', contextWindow: 400_000 }]);
  cloud.catalog.set('acp-hermes-lead', [{ model: 'custom:qwen4-think:default_model' }, { model: 'custom:qwen4-local:default_model' }]);
  await core.syncProviders();
  const reset = clock.t + 4.5 * DAY;
  cloud.quota.set('claude-code', week(claude, reset));
  cloud.quota.set('codex', week(codex, reset));
  await core.pollQuotas(clock.t, undefined, true);
  // Faster checks for the tests: no launch spacing.
  for (const id of ['claude-code', 'codex']) upsertPolicy(db, { id, min_launch_interval_ms: 0 }, clock.t);
  return ctx;
}
const on = (provider: string, model: string, id: string, o = {}) => input(id, { providerId: provider, model, initiator: 'agent', parentThreadId: 'lead', ...o });

describe('presets', () => {
  it('four presets are there to start with, and a bad one is refused', () => {
    const { db, clock } = setup();
    expect(listPresets(db).map((p) => p.id)).toEqual(['super-smart', 'smart', 'average', 'lightweight']);
    expect(() => upsertPreset(db, { id: 'x', lanes: 'codex', effort: 'turbo' as never }, clock.t)).toThrow(/effort/);
    expect(() => upsertPreset(db, { id: 'x', lanes: 'codex', step_down: 'nope' }, clock.t)).toThrow(/step_down/);
    expect(() => upsertPreset(db, { id: 'smart', step_down: 'smart' }, clock.t)).toThrow(/itself/);
    expect(() => upsertPreset(db, { id: 'x', lanes: '' }, clock.t)).toThrow(/lanes/);
  });

  it('reads each provider catalog, and a model missing a need is never chosen for it', async () => {
    const { db } = await fleet();
    expect(laneFits(db, { provider: 'claude-code', model: 'claude-opus-5-5' }, ['long_context', 'vision']).ok).toBe(true);
    expect(laneFits(db, { provider: 'codex', model: 'gpt-6-astra' }, ['vision'])).toMatchObject({ ok: false, why: expect.stringContaining('vision') });
    expect(laneFits(db, { provider: 'claude-code', model: 'claude-fable-9' }, [])).toMatchObject({ ok: false, why: expect.stringContaining('not in') });
    expect(laneFits(db, { provider: 'codex', model: null }, ['vision']).ok).toBe(false);
    tagModel(db, 'codex', 'gpt-6-astra', ['vision']);
    expect(laneFits(db, { provider: 'codex', model: 'gpt-6-astra' }, ['vision']).ok).toBe(true);
  });
});

describe('the resolver', () => {
  it('skips another machine’s model and routes to a registered LiteLLM model', async () => {
    const { core, cloud, db, clock } = await fleet();
    Object.assign(cloud, { threadCatalog: async () => new Map([
      ['claude-code', []], ['gateway', [{ model: 'litellm/qwen' }]],
    ]) });
    upsertPreset(db, { id: 'mixed', lanes: 'claude-code:claude-sonnet-5-5, gateway:litellm/qwen' }, clock.t);
    core.setThreadPreset('t', 'mixed');
    await core.decide(on('codex', 'gpt-6-astra', 't', { hostId: 'machine-b' }));
    expect(cloud.moved).toEqual([{ threadId: 't', providerId: 'gateway', model: 'litellm/qwen' }]);
    await expect(core.moveThread('t', { provider: 'claude-code', model: 'claude-sonnet-5-5' }, 'page')).rejects.toThrow(/machine/);
  });

  it('moves a thread onto its preset, at the preset effort, and lets it start there', async () => {
    const { core, cloud } = await fleet();
    core.setThreadPreset('t', 'smart');
    const d = await core.decide(on('codex', 'gpt-6-astra', 't'));
    expect(d).toMatchObject({ action: 'wait', reason: expect.stringContaining('earlier Smart model with room') });
    expect(cloud.moved).toEqual([{ threadId: 't', providerId: 'claude-code', model: 'claude-sonnet-5-5' }]);
    expect(cloud.efforts).toEqual(['medium']);
    expect((await core.decide(on('claude-code', 'claude-sonnet-5-5', 't'))).action).toBe('proceed');
  });

  it('moves a thread on a model its preset does not list onto the preset', async () => {
    const { core, cloud } = await fleet();
    core.setThreadPreset('t', 'smart');
    expect(await core.decide(on('claude-code', 'claude-haiku-5-5', 't'))).toMatchObject({ action: 'wait', reason: expect.stringContaining('its preset is Smart') });
    expect(cloud.moved).toEqual([{ threadId: 't', providerId: 'claude-code', model: 'claude-sonnet-5-5' }]);
  });

  it('takes the next model in the preset order when the first has no room, not the one with most slack', async () => {
    const { core, cloud, db, clock } = await fleet(40, 10); // Claude over its day-3 line, Codex well under
    upsertPreset(db, { id: 'ordered', lanes: 'claude-code:claude-sonnet-5-5, claude-code:claude-opus-5-5, codex:gpt-6-astra' }, clock.t);
    // A second Claude policy for Opus with room of its own would be another account; here both
    // Claude models share one account, so the resolver goes past Opus to Codex.
    core.setThreadPreset('t', 'ordered');
    await core.decide(on('claude-code', 'claude-sonnet-5-5', 't'));
    expect(cloud.moved).toEqual([{ threadId: 't', providerId: 'codex', model: 'gpt-6-astra' }]);
  });

  it('never steps down to another preset unless the preset allows it', async () => {
    const { core, cloud, db, clock } = await fleet(40, 40);
    core.setThreadPreset('t', 'super-smart');
    const d = await core.decide(on('claude-code', 'claude-opus-5-5', 't'));
    expect(d.action).toBe('wait');
    expect(cloud.moved).toEqual([]);
    // An example fleet whose Average preset starts on a local model behind Hermes.
    upsertPreset(db, { id: 'average', lanes: 'acp-hermes-lead:custom:qwen4-think:default_model, codex:gpt-6-astra' }, clock.t);
    upsertPreset(db, { id: 'super-smart', step_down: 'average' }, clock.t);
    clock.advance(1000);
    expect((await core.decide(on('claude-code', 'claude-opus-5-5', 't'))).action).toBe('wait');
    expect(cloud.moved).toEqual([{ threadId: 't', providerId: 'acp-hermes-lead', model: 'custom:qwen4-think:default_model' }]);
  });

  it('a model someone picked is used as is, preset or not', async () => {
    const { core, cloud } = await fleet();
    core.setThreadPreset('t', 'smart');
    expect((await core.decide(on('codex', 'gpt-6-astra', 't', { pinned: true }))).action).toBe('proceed');
    expect(cloud.moved).toEqual([]);
    expect(explain(core, 't').pinned).toBe(true);
    // Choosing a preset again hands the choice back to the governor.
    core.setThreadPreset('t', 'smart');
    expect(explain(core, 't').pinned).toBe(false);
  });

  it('goes back to the first model once it has had room for long enough', async () => {
    const { core, cloud, clock, db } = await fleet(40, 10);
    updateSettings(db, { return_ticks: 2, return_tick_gap_ms: 60_000, min_dwell_ms: 10 * 60_000 });
    core.setThreadPreset('t', 'smart');
    await core.decide(on('claude-code', 'claude-sonnet-5-5', 't'));
    expect(cloud.moved.at(-1)).toMatchObject({ providerId: 'codex' });
    expect((await core.decide(on('codex', 'gpt-6-astra', 't'))).action).toBe('proceed');
    await core.threadEnded('t', 'thread idle');
    // A new week: Claude has room again.
    clock.advance(5 * DAY);
    cloud.quota.set('claude-code', week(1, clock.t + 6 * DAY));
    cloud.quota.set('codex', week(1, clock.t + 6 * DAY));
    for (let i = 0; i < 3; i++) {
      await core.tick();
      clock.advance(5 * 60_000);
    }
    await core.decide(on('codex', 'gpt-6-astra', 't'));
    expect(cloud.moved.at(-1)).toEqual({ threadId: 't', providerId: 'claude-code', model: 'claude-sonnet-5-5' });
  });

  it('a person typing in a thread with a preset is resolved too, and is held (never run off the preset) when no preset model can be verified', async () => {
    const { core, cloud, db, clock } = await fleet();
    core.setThreadPreset('p', 'smart');
    await core.decide(on('codex', 'gpt-6-astra', 'p', { initiator: 'user', fromComposer: true }));
    expect(cloud.moved).toEqual([{ threadId: 'p', providerId: 'claude-code', model: 'claude-sonnet-5-5' }]);
    upsertPreset(db, { id: 'gone', lanes: 'claude-code:claude-fable-9' }, clock.t);
    core.setThreadPreset('q', 'gone');
    expect(await core.decide(on('codex', 'gpt-6-astra', 'q'))).toMatchObject({ action: 'wait', reason: expect.stringMatching(/not started: no gone model can be verified/) });
    expect(cloud.moved).toHaveLength(1);
    // An explicit pick keeps its normal checks and starts.
    expect((await core.decide({ ...on('codex', 'gpt-6-astra', 'q'), pinned: true })).action).toBe('proceed');
  });

  it('new threads get the default preset when one is set', async () => {
    const { core, db } = await fleet();
    updateSettings(db, { default_preset: 'lightweight' });
    await core.decide(on('codex', 'gpt-6-astra', 'n'));
    expect(core.threadPreset('n')).toBe('lightweight');
  });
});

describe('priority is separate from the preset', () => {
  it('changing the priority never changes the preset or model, and the reason is kept', async () => {
    const { core, cloud } = await fleet();
    core.setThreadPreset('t', 'smart');
    expect((await core.decide(on('claude-code', 'claude-sonnet-5-5', 't'))).action).toBe('proceed');
    core.setThreadPriority('t', 3, undefined, 'nightly batch, can wait');
    expect(core.threadPreset('t')).toBe('smart');
    expect(cloud.moved).toEqual([]);
    expect(explain(core, 't')).toMatchObject({ priority: 3, prioritySource: 'set by hand', priorityReason: 'nightly batch, can wait', preset: { id: 'smart' } });
    core.setThreadPreset('t', 'lightweight');
    expect(core.threadPriority('t')).toBe(3);
  });

  it('explains a preset thread: its models in order and which can be used', async () => {
    const { core } = await fleet(40, 10);
    core.setThreadPreset('t', 'super-smart');
    await core.decide(on('claude-code', 'claude-opus-5-5', 't'));
    const e = explain(core, 't');
    expect(e.preset!.lanes.map((l) => [l.lane.model, l.usable])).toEqual([
      ['claude-opus-5-5', true],
      ['gpt-6-astra', true],
    ]);
  });
});

describe('reservations from outside a thread (Hermes child calls)', () => {
  it('reserves when the account has room, and the thread starts after see it', async () => {
    const { core, db } = await fleet();
    const r = await core.reserve({ pool: 'claude-code', minutes: 10, holder: 'hermes:coder' });
    expect(r).toMatchObject({ ok: true, id: expect.stringMatching(/^ext:hermes-coder:/) });
    expect(core.reservedTurns('claude-code')).toBe(10 * 60_000);
    expect(core.releaseReservation((r as { id: string }).id)).toBe(true);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM reservations`).get()).toEqual({ n: 0 });
  });

  it('refuses when the account has no room, with the reason, and lapses when never released', async () => {
    const { core, cloud, clock } = await fleet();
    cloud.quota.set('codex', week(99.5, clock.t + DAY));
    await core.pollQuotas(clock.t, undefined, true);
    expect(await core.reserve({ pool: 'codex', minutes: 5, holder: 'hermes' })).toMatchObject({ ok: false, reason: expect.stringContaining('used up') });
    expect(await core.reserve({ pool: 'nowhere', minutes: 5, holder: 'hermes' })).toMatchObject({ ok: false, reason: expect.stringContaining('no enabled policy') });
    const r = await core.reserve({ pool: 'claude-code', minutes: 5, holder: 'hermes' });
    expect(r.ok).toBe(true);
    await core.tick();
    expect(core.reservedTurns('claude-code')).toBeGreaterThan(0); // kept: not a thread's, not lapsed
    clock.advance(11 * 60_000);
    await core.tick();
    expect(core.reservedTurns('claude-code')).toBe(0);
  });

  it('a reservation and a thread start arriving together never both take the last room', async () => {
    const { core, db, clock } = await fleet(30, 10);
    const s = core.settings();
    const raw = core.load(listPolicyById(db, 'claude-code'), clock.t, s).slack!;
    const perTurn = (raw - s.min_slack_pct) * 0.6;
    db.prepare(`INSERT OR REPLACE INTO window_rates (provider, label, per_thread_per_min) VALUES ('claude-code', '7d', ?)`).run(perTurn / (s.turn_estimate_ms / 60_000));
    const minutes = s.turn_estimate_ms / 60_000;
    const [a, b] = await Promise.all([core.reserve({ pool: 'claude-code', minutes, holder: 'hermes' }), core.decide(on('claude-code', 'claude-sonnet-5-5', 't'))]);
    expect([a.ok, b.action === 'proceed'].filter(Boolean)).toHaveLength(1);
  });
});

function listPolicyById(db: Parameters<typeof getPreset>[0], id: string) {
  return db.prepare(`SELECT * FROM policies WHERE id = ?`).get(id) as import('../../src/core/types.js').ModelPolicy;
}

describe('a model list made from threads (review on #10)', () => {
  it('adds models to pick but never rules one out', async () => {
    const { db } = setup();
    const { recordCatalog } = await import('../../src/core/presets.js');
    // opencode reports no list; one thread runs m-y.
    recordCatalog(db, 'opencode', [{ model: 'm-y' }], 1, 'threads');
    expect(laneFits(db, { provider: 'opencode', model: 'm-x' }, [])).toEqual({ ok: true, why: null });
    expect(laneFits(db, { provider: 'opencode', model: 'm-y' }, [])).toEqual({ ok: true, why: null });
    // A real list does rule a model out.
    recordCatalog(db, 'opencode', [{ model: 'm-y' }], 2);
    expect(laneFits(db, { provider: 'opencode', model: 'm-x' }, []).ok).toBe(false);
  });
});
