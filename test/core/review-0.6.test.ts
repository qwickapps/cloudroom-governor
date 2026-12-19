// Raaj's review of 0.6.0 on his install: model moves refused by Cloudroom (HTTP 400), a throttled
// usage check dropping to the token budget, harness lanes asked "which account", harness lanes
// listed as not governed, and models shown as unusable for no visible reason.
import { describe, expect, it } from 'vitest';
import { applyNew, undo } from '../../src/core/changes.js';
import { upsertPolicy } from '../../src/core/policies.js';
import { knownContext, laneFits, listPresets } from '../../src/core/presets.js';
import type { QuotaReading } from '../../src/core/quota.js';
import { updateSettings } from '../../src/core/settings.js';
import { snapshot } from '../../src/core/stats.js';
import { getSource, listSources, sourceOf } from '../../src/core/upstreams.js';
import { input, setup } from '../helpers.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const week = (used: number, resetsAt: number): QuotaReading => ({ status: 'ok', windows: [{ label: '7d', usedPercent: used, resetsAt }], account: null });
const agent = (id: string, o = {}) => input(id, { initiator: 'agent', parentThreadId: 'lead', ...o });
const events = (core: ReturnType<typeof setup>['core'], kind: string) =>
  core.db.prepare(`SELECT * FROM governor_events WHERE kind = ? ORDER BY id`).all(kind) as { detail: string; thread_id: string }[];

describe('model moves name the model', () => {
  it("reproduces Cloudroom's 400 for a pick with no model, and moves with the provider's default model", async () => {
    const { core, cloud, clock } = setup();
    // Claude is over its weekly line on day 3; Codex has room. The fallback lane is provider-only ("codex").
    const reset = clock.t + 4 * DAY;
    cloud.quota.set('claude-code', week(60, reset));
    cloud.quota.set('codex', week(5, reset));
    await core.pollQuotas(clock.t, undefined, true);
    await expect(cloud.updateThread('x', 'codex', null)).rejects.toThrow(/HTTP 400: An idle-session model pick needs a harness and model and cannot resend/);
    const d = await core.decide(agent('w', { providerId: 'claude-code', model: 'claude-opus-5-5' }));
    expect(d).toMatchObject({ action: 'wait', reason: expect.stringContaining('moved to codex (gpt-6-astra)') });
    expect(cloud.moved).toEqual([{ threadId: 'w', providerId: 'codex', model: 'gpt-6-astra' }]);
    expect(events(core, 'reroute_failed')).toEqual([]);
  });

  it("doesn't call Cloudroom when no model is known for the lane, and says why", async () => {
    const { core, cloud, clock } = setup();
    cloud.catalog.set('codex', []);
    const reset = clock.t + 4 * DAY;
    cloud.quota.set('claude-code', week(60, reset));
    cloud.quota.set('codex', week(5, reset));
    await core.pollQuotas(clock.t, undefined, true);
    await core.decide(agent('w', { providerId: 'claude-code', model: 'claude-opus-5-5' }));
    expect(cloud.moved).toEqual([]);
    expect(events(core, 'reroute_failed')[0]!.detail).toMatch(/to codex: its model list hasn't been read yet/);
  });
});

describe('a throttled usage check', () => {
  it('keeps the last good reading, backs off that provider, and reads the others alone', async () => {
    const { core, cloud, clock, db } = setup();
    updateSettings(db, { quota_poll_ms: 60_000 });
    const reset = clock.t + 4 * DAY;
    cloud.quota.set('claude-code', week(30, reset));
    cloud.quota.set('codex', week(10, reset));
    await core.pollQuotas(clock.t, undefined, true);
    cloud.quota.set('claude-code', { status: 'unavailable', error: 'Anthropic temporarily throttled this usage check. This does not mean your Claude limit is exhausted. Try again later.' });
    clock.advance(60_000);
    await core.pollQuotas(clock.t, undefined, true);
    expect(events(core, 'quota_unavailable')).toEqual([]);
    expect(events(core, 'quota_paused').map((e) => e.detail)).toEqual([
      "Claude Code: the provider paused usage checks for a while. This doesn't mean the limit is used up. Optimus is using the reading from 1 min ago and checks again in 2 min. Nothing running was stopped.",
    ]);
    // Twenty minutes on, past quota_stale_ms: still the account's reading, not the token budget.
    cloud.quotaReads.length = 0;
    for (let i = 0; i < 20; i++) {
      clock.advance(60_000);
      await core.pollQuotas(clock.t, undefined, true);
    }
    const p = snapshot(core).policies.find((x) => x.policy.id === 'claude-code')!;
    expect(p.quota).toMatchObject({ state: 'ok', throttled: true });
    expect(p.budgetSource).toBe('account');
    // While it rests, Codex is read on its own; Claude is asked again only when its backoff ends.
    expect(cloud.quotaReads.filter((r) => r === '*:codex').length).toBeGreaterThan(5);
    expect(cloud.quotaReads.filter((r) => r === '*').length).toBeLessThan(6);
    // A good reading clears it.
    cloud.quota.set('claude-code', week(31, reset));
    clock.advance(31 * 60_000);
    await core.pollQuotas(clock.t, undefined, true);
    expect(snapshot(core).policies.find((x) => x.policy.id === 'claude-code')!.quota).toMatchObject({ state: 'ok', throttled: false });
  });

  it('a failure that is not a throttle still falls back after quota_stale_ms', async () => {
    const { core, cloud, clock } = setup();
    cloud.quota.set('claude-code', week(30, clock.t + 4 * DAY));
    await core.pollQuotas(clock.t, undefined, true);
    cloud.quota.set('claude-code', { status: 'unavailable', error: 'not signed in' });
    clock.advance(16 * 60_000);
    await core.pollQuotas(clock.t, undefined, true);
    expect(snapshot(core).policies.find((x) => x.policy.id === 'claude-code')!.quota).toMatchObject({ state: 'stale', throttled: false });
  });
});

describe('model sources, not harness accounts', () => {
  it('reads the source from the model id', () => {
    expect(sourceOf('codex', 'gpt-6-astra')).toBeNull();
    expect(sourceOf('acp-opencode-mac', 'opencode/flint-v1.1-free')).toBe('opencode-free');
    expect(sourceOf('acp-opencode-mac', 'opencode/big-pickle')).toBe('opencode');
    expect(sourceOf('acp-opencode', 'anthropic/claude-sonnet-5-5')).toBe('anthropic');
    expect(sourceOf('acp-hermes-lead', 'custom:qwen4-think:default_model')).toBe('custom:qwen4-think');
    expect(sourceOf('acp-antigravity', 'gemini-4-hydrogen')).toBe('acp-antigravity');
  });

  it('notes sources from catalogs, guesses free tiers, and a source set to an account shares its budget across harnesses', async () => {
    const { core, cloud, db, clock } = setup();
    cloud.ready = ['claude-code', 'codex', 'acp-opencode-mac', 'acp-opencode-rupa'];
    cloud.catalog.set('acp-opencode-mac', [{ model: 'opencode/flint-v1.1-free' }, { model: 'anthropic/claude-sonnet-5-5' }]);
    cloud.catalog.set('acp-opencode-rupa', [{ model: 'anthropic/claude-sonnet-5-5' }]);
    await core.syncProviders();
    expect(getSource(db, 'opencode-free')).toMatchObject({ kind: 'free' });
    expect(getSource(db, 'anthropic')).toMatchObject({ kind: 'unknown' });
    expect(listSources(db).find((u) => u.source.id === 'anthropic')!.routes.map((r) => r.provider)).toEqual(['acp-opencode-mac', 'acp-opencode-rupa']);
    expect(core.laneKind({ provider: 'acp-opencode-mac', model: 'opencode/flint-v1.1-free' })).toBe('local');
    expect(core.laneKind({ provider: 'acp-opencode-mac', model: 'anthropic/claude-sonnet-5-5' })).toBe('unverified');

    const c = await applyNew(core, { title: 'Anthropic is my Claude account', ops: [{ kind: 'source', id: 'anthropic', sourceKind: 'account', quota_provider: 'claude-code' }], who: 'you', source: 'page' });
    expect(c.lines).toEqual([{ label: 'Anthropic: spent from', before: 'not set', after: 'your Claude Code account' }]);
    expect(core.laneKind({ provider: 'acp-opencode-rupa', model: 'anthropic/claude-sonnet-5-5' })).toBe('account');
    expect(core.policiesFor('acp-opencode-rupa', 'anthropic/claude-sonnet-5-5').map((p) => p.id)).toContain('claude-code');
    // A thread through either harness now counts against the Claude account's budget.
    cloud.quota.set('claude-code', week(99, clock.t + 4 * DAY));
    await core.pollQuotas(clock.t, undefined, true);
    expect((await core.decide(agent('h', { providerId: 'acp-opencode-rupa', model: 'anthropic/claude-sonnet-5-5' }))).action).toBe('wait');
    await undo(core, c.id);
    expect(getSource(db, 'anthropic')).toMatchObject({ kind: 'unknown' });
  });

  it("doesn't list a harness as not governed once its route covers it, even for threads seen before", async () => {
    const { core, db, clock } = setup();
    updateSettings(db, { auto_policies: false });
    await core.decide(agent('o1', { providerId: 'acp-opencode-mac', model: 'opencode/flint-v1.1-free' }));
    expect(snapshot(core).ungoverned.map((u) => u.provider)).toEqual(['acp-opencode-mac']);
    upsertPolicy(db, { id: 'auto-acp-opencode-mac', provider: 'acp-opencode-mac', model_pattern: '*' }, clock.t);
    expect(snapshot(core).ungoverned).toEqual([]);
  });
});

describe("why a model can't be used", () => {
  it('knows the context of well-known families, so Super Smart can use Claude Opus and GPT', async () => {
    const { core, cloud, db } = setup();
    cloud.catalog.set('claude-code', [{ model: 'claude-opus-5-5' }, { model: 'claude-sonnet-5-5', isDefault: true }]);
    cloud.catalog.set('codex', [{ model: 'gpt-6-astra', isDefault: true }]);
    await core.syncProviders();
    expect(knownContext('claude-opus-5-5')).toBe(200_000);
    expect(knownContext('qwen4-think')).toBeNull();
    expect(laneFits(db, { provider: 'claude-code', model: 'claude-opus-5-5' }, ['long_context']).ok).toBe(true);
    const superSmart = listPresets(db).find((p) => p.id === 'super-smart')!;
    expect(core.presetCandidates(superSmart).filter((c) => !c.stepDown).every((c) => c.usable)).toBe(true);
  });
});

describe('review of build 53f68b4', () => {
  const THROTTLE = 'Anthropic temporarily throttled this usage check. This does not mean your Claude limit is exhausted. Try again later.';
  const signedIn = (used: number, resetsAt: number, account: string): QuotaReading => ({ status: 'ok', windows: [{ label: '7d', usedPercent: used, resetsAt }], account });

  it("says when a machine's own paused check is tried again, not another machine's", async () => {
    const { core, cloud, clock, db } = setup();
    updateSettings(db, { quota_poll_ms: 60_000 });
    const reset = clock.t + 4 * DAY;
    cloud.quota.set('claude-code', signedIn(30, reset, 'me@example.com'));
    cloud.hostQuota.set('mac', new Map([['claude-code', signedIn(10, reset, 'work@example.com')]]));
    await core.decide(agent('t', { hostId: 'mac', providerId: 'claude-code', model: 'claude-opus-5-5' }));
    await core.pollQuotas(clock.t, undefined, true);
    // The server's own check is paused for a long while (its backoff has grown)…
    cloud.quota.set('claude-code', { status: 'unavailable', error: THROTTLE });
    for (let i = 0; i < 40; i++) {
      clock.advance(60_000);
      await core.pollQuotas(clock.t, undefined, true);
    }
    // …then the Mac's is paused for the first time: its own backoff is 2 minutes.
    cloud.hostQuota.set('mac', new Map([['claude-code', { status: 'unavailable', error: THROTTLE }]]));
    clock.advance(60_000);
    await core.pollQuotas(clock.t, undefined, true);
    const mac = events(core, 'quota_paused').find((e) => e.detail!.startsWith('Claude Code (work@example.com)'));
    expect(mac?.detail).toBe(
      "Claude Code (work@example.com): the provider paused usage checks for a while. This doesn't mean the limit is used up. Optimus is using the reading from 1 min ago and checks again in 2 min. Nothing running was stopped.",
    );
  });

  it('counts Fable, Haiku and 1M-context models as long context when their list is silent', () => {
    expect(knownContext('claude-fable-5-2')).toBeGreaterThanOrEqual(200_000);
    expect(knownContext('claude-haiku-5-5')).toBeGreaterThanOrEqual(200_000);
    expect(knownContext('claude-opus-5-5[1m]')).toBe(1_000_000);
    expect(knownContext('qwen4-think')).toBeNull();
  });
});

describe('usage checks for one account on two machines (Raaj, Dec 19)', () => {
  const THROTTLE = 'Anthropic temporarily throttled this usage check. This does not mean your Claude limit is exhausted. Try again later.';
  const me = (used: number, resetsAt: number): QuotaReading => ({ status: 'ok', windows: [{ label: '7d', usedPercent: used, resetsAt }], account: 'raaj@example.com' });

  function twoMachines() {
    const ctx = setup();
    const reset = ctx.clock.t + 4 * DAY;
    ctx.cloud.quota.set('claude-code', me(30, reset));
    ctx.cloud.hostQuota.set('rupa', new Map([['claude-code', me(30, reset)]]));
    return { ...ctx, reset };
  }

  it('asks once a round for an account signed in on the server and a machine, under one name', async () => {
    const { core, cloud, clock, db } = twoMachines();
    await core.decide(agent('t', { hostId: 'rupa', providerId: 'claude-code', model: 'claude-opus-5-5' }));
    await core.pollQuotas(clock.t, undefined, true); // learns who is signed in on rupa
    cloud.quotaReads.length = 0;
    for (let i = 0; i < 5; i++) {
      clock.advance(5 * 60_000);
      await core.pollQuotas(clock.t);
    }
    // Five rounds: the server is read each time, rupa's Claude account isn't asked again.
    expect(cloud.quotaReads.filter((r) => r.startsWith('rupa')).filter((r) => r === 'rupa' || r.endsWith(':claude-code'))).toEqual([]);
    // The server's check paused: rupa's same account still has one name, not a second pool.
    cloud.quota.set('claude-code', { status: 'unavailable', error: THROTTLE });
    clock.advance(7 * 3_600_000); // past the 6-hour recheck, so rupa is asked again
    await core.pollQuotas(clock.t, undefined, true);
    const names = (db.prepare(`SELECT provider FROM quota_state WHERE provider LIKE 'claude-code%'`).all() as { provider: string }[]).map((r) => r.provider);
    expect(names).toEqual(['claude-code']);
  });

  it('backs off a check that keeps getting paused, instead of starting over after each good reading, and says so once an hour', async () => {
    const { core, cloud, clock } = twoMachines();
    const waits: number[] = [];
    let askedAt = clock.t;
    for (let i = 0; i < 24; i++) {
      // The provider answers every other time it is asked.
      const before = cloud.quotaReads.length;
      cloud.quota.set('claude-code', i % 2 ? me(30, clock.t + 3 * DAY) : { status: 'unavailable', error: THROTTLE });
      await core.pollQuotas(clock.t);
      if (cloud.quotaReads.length > before) {
        waits.push(Math.round((clock.t - askedAt) / 60_000));
        askedAt = clock.t;
      }
      clock.advance(5 * 60_000);
    }
    // Asked at most every 5 minutes, and less often while it keeps pausing.
    expect(Math.min(...waits.slice(1))).toBeGreaterThanOrEqual(5);
    expect(waits.slice(1).some((w) => w > 5)).toBe(true);
    expect(events(core, 'quota_paused').length).toBeLessThanOrEqual(2);
  });

  it('reads usage every 5 minutes by default', () => {
    const { core } = setup();
    expect(core.settings().quota_poll_ms).toBe(300_000);
  });
});
