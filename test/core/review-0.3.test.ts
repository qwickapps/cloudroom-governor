// Regression tests for Raaj's review of 719a111 (0.3.0): pins that last, manual switches that
// stick, a held thread that blocks only what it competes with, no stops on a missing reading,
// and accounts shared through Hermes or kept apart across machines.
import { describe, expect, it } from 'vitest';
import type { GovernorCore } from '../../src/core/governor.js';
import { upsertPolicy } from '../../src/core/policies.js';
import type { QuotaReading } from '../../src/core/quota.js';
import { updateSettings } from '../../src/core/settings.js';
import { input, setup } from '../helpers.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const P2 = { parentThreadId: 'lead', initiator: 'agent' as const };
const cl = (id: string, o = {}) => input(id, { providerId: 'claude-code', model: 'claude-x', initiator: 'agent', ...o });
const cx = (id: string, o = {}) => input(id, { providerId: 'codex', model: 'gpt-6-astra', initiator: 'agent', ...o });
const week = (used: number, resetsAt: number, account?: string, label = '7d'): QuotaReading => ({ status: 'ok', windows: [{ label, usedPercent: used, resetsAt }], account: account ?? null });
const events = (core: GovernorCore, kind: string) => core.db.prepare(`SELECT thread_id, detail FROM governor_events WHERE kind = ? ORDER BY id`).all(kind) as { thread_id: string; detail: string }[];

/** Day 3 of a week: the line allows 38.6%. Claude over it, Codex well under. */
async function claudeOverLine() {
  const ctx = setup();
  const start = ctx.clock.t + 4.5 * DAY - 7 * DAY;
  ctx.cloud.quota.set('claude-code', week(40, start + 7 * DAY));
  ctx.cloud.quota.set('codex', week(10, start + 7 * DAY));
  await ctx.core.pollQuotas(ctx.clock.t, undefined, true);
  return { ...ctx, start };
}

describe('1. a model picked at spawn stays picked for the thread\'s life', () => {
  it('a later agent message never moves a thread whose first message pinned its model', async () => {
    const ctx = setup();
    const { core, cloud, clock } = ctx;
    // Spawned on an explicit model while Claude had room.
    cloud.quota.set('claude-code', week(5, clock.t + 4.5 * DAY));
    cloud.quota.set('codex', week(5, clock.t + 4.5 * DAY));
    await core.pollQuotas(clock.t, undefined, true);
    expect((await core.decide(cl('pinned', { ...P2, pinned: true }))).action).toBe('proceed');
    await core.threadEnded('pinned', 'idle');
    // Claude runs out; the next messages carry no explicit choice.
    cloud.quota.set('claude-code', week(45, clock.t + 4.5 * DAY));
    for (let i = 0; i < 5; i++) {
      clock.advance(10 * 60_000);
      await core.tick();
      const d = await core.decide(cl('pinned', P2));
      expect(d.action).toBe('wait');
      expect(d.action === 'wait' && d.reason).toMatch(/Claude Code/);
    }
    expect(cloud.moved).toEqual([]);
  });

  it('an explicit pick after a move replaces the lane state too', async () => {
    const { core, cloud, db } = await claudeOverLine();
    await core.decide(cl('w', P2));
    expect(cloud.moved).toHaveLength(1);
    await core.decide(cx('w', { ...P2, pinned: true }));
    expect(db.prepare(`SELECT 1 FROM thread_lanes WHERE thread_id = 'w'`).get()).toBeUndefined();
  });
});

describe('2. a model switched by hand is never undone', () => {
  it('a switch to a third model after a move replaces the stored lane, and the old home is never restored', async () => {
    const { core, cloud, clock, db, start } = await claudeOverLine();
    updateSettings(db, { min_dwell_ms: 0 });
    await core.decide(cl('w', P2)); // governor: Claude → Codex
    expect((await core.decide(cx('w', P2))).action).toBe('proceed');
    await core.threadEnded('w', 'idle');
    // The user switches the thread to Hermes; the next message is an agent's.
    const hermes = (o = {}) => input('w', { providerId: 'acp-hermes-agent', model: 'gpt-oss-120b', ...P2, ...o });
    expect((await core.decide(hermes())).action).toBe('proceed');
    expect(events(core, 'lane_manual')[0]!.detail).toMatch(/switched to acp-hermes-agent \(gpt-oss-120b\) by hand/);
    expect(db.prepare(`SELECT 1 FROM thread_lanes WHERE thread_id = 'w'`).get()).toBeUndefined();
    await core.threadEnded('w', 'idle');
    // Claude has room again for days; ticks and messages never send it back.
    clock.t = start + 4 * DAY;
    cloud.quota.set('claude-code', week(10, start + 7 * DAY));
    for (let i = 0; i < 6; i++) {
      clock.advance(10 * 60_000);
      await core.tick();
      expect((await core.decide(hermes())).action).toBe('proceed');
      await core.threadEnded('w', 'idle');
    }
    expect(cloud.moved).toEqual([{ threadId: 'w', providerId: 'codex', model: 'gpt-6-astra' }]);
  });

  it('a switch to another model of the same provider counts as a switch by hand', async () => {
    const { core, cloud, db } = await claudeOverLine();
    await core.decide(cl('w', P2));
    expect((await core.decide(cx('w', P2))).action).toBe('proceed'); // got gpt-5 on Codex
    await core.threadEnded('w', 'idle');
    await core.decide(cx('w', { ...P2, model: 'gpt-5-mini' }));
    expect(events(core, 'lane_manual')).toHaveLength(1);
    expect(db.prepare(`SELECT 1 FROM thread_lanes WHERE thread_id = 'w'`).get()).toBeUndefined();
    expect(cloud.moved).toHaveLength(1);
  });
});

describe('3. a held thread holds up only work it competes with', () => {
  /** Fill local Qwen's three shared slots with opencode Qwen threads. */
  async function qwenFull() {
    const ctx = setup();
    updateSettings(ctx.db, { reroute_enabled: false });
    for (const id of ['q1', 'q2', 'q3']) {
      expect((await ctx.core.decide(input(id, { providerId: 'opencode', model: 'qwen3-coder-30b', ...P2 }))).action).toBe('proceed');
      ctx.clock.advance(3000);
    }
    return ctx;
  }
  const hermes = (id: string, model: string, o = {}) => input(id, { providerId: 'acp-hermes-agent', model, ...P2, ...o });

  it('a Hermes thread waiting on the Qwen cap does not hold a Hermes thread on another model', async () => {
    const { core, clock } = await qwenFull();
    expect(await core.decide(hermes('hq', 'qwen3-coder-30b'))).toMatchObject({ action: 'wait', reason: expect.stringContaining('Local Qwen') });
    clock.advance(3000);
    expect(await core.decide(hermes('ho', 'gpt-oss-120b'))).toEqual({ action: 'proceed' });
  });

  it('under a secondary policy, the thread held longer still goes first when a slot frees', async () => {
    const { core, clock } = await qwenFull();
    expect((await core.decide(hermes('hq', 'qwen3-coder-30b'))).action).toBe('wait'); // Qwen is its secondary policy
    clock.advance(1000);
    expect((await core.decide(input('late', { providerId: 'opencode', model: 'qwen3-coder-30b', ...P2 }))).action).toBe('wait');
    await core.threadEnded('q1', 'idle');
    clock.advance(3000);
    expect(await core.decide(input('late', { providerId: 'opencode', model: 'qwen3-coder-30b', ...P2 }))).toMatchObject({ reason: expect.stringContaining('waiting behind earlier work on Local Qwen') });
    expect((await core.decide(hermes('hq', 'qwen3-coder-30b'))).action).toBe('proceed');
  });

  it('a more important held thread still goes first, and a less important one never does', async () => {
    const { core, clock } = await qwenFull();
    expect((await core.decide(hermes('hq3', 'qwen3-coder-30b', { originPluginId: 'automations', parentThreadId: null }))).action).toBe('wait'); // P3, held first
    clock.advance(1000);
    expect((await core.decide(hermes('hq1', 'qwen3-coder-30b', { parentThreadId: null }))).action).toBe('wait'); // P1, held later
    await core.threadEnded('q1', 'idle');
    clock.advance(3000);
    expect((await core.decide(hermes('hq3', 'qwen3-coder-30b', { originPluginId: 'automations', parentThreadId: null }))).action).toBe('wait');
    expect((await core.decide(hermes('hq1', 'qwen3-coder-30b', { parentThreadId: null }))).action).toBe('proceed');
  });
});

describe('4. a missing or stale reading never stops running work', () => {
  it('holds new work by the token budget, stops nothing, shows why, and recovers by itself', async () => {
    const { core, cloud, clock, db } = setup();
    updateSettings(db, { quota_poll_ms: 60_000 }); // read every minute here, to step through it
    const reset = clock.t + 4.5 * DAY;
    cloud.quota.set('claude-code', week(30, reset, undefined, 'spend'));
    await core.pollQuotas(clock.t, undefined, true);
    expect((await core.decide(cl('sub', P2))).action).toBe('proceed');
    // Usage can't be read any more, and the token budget is past its hard stop.
    cloud.quota.set('claude-code', { status: 'unavailable', error: 'usage endpoint timed out' });
    core.recordUsage('claude-code', 'sub', 'worker', 1_500_000);
    clock.advance(16 * 60_000); // past quota_stale_ms
    await core.tick();
    expect(cloud.stopped).toEqual([]);
    const b = core.budget(listClaude(core));
    expect(b.source).toBe('tokens');
    expect(b.fallbackReason).toMatch(/nothing running is stopped/);
    expect(events(core, 'quota_unavailable')[0]!.detail).toMatch(/^Claude Code: usage endpoint timed out\. The last reading is from 16 min ago, so new work follows the token budget until usage can be read again\. Nothing running was stopped\.$/);
    expect(await core.decide(cl('new', P2))).toMatchObject({ action: 'wait', reason: expect.stringContaining('nothing running is stopped') });
    // A real reading at the hard stop still stops P2 as before.
    cloud.quota.set('claude-code', week(99, reset, undefined, 'spend'));
    clock.advance(60_000);
    await core.tick();
    expect(cloud.stopped).toEqual(['sub']);
    // When usage drops again new work starts, with nothing to do by hand (a big drop is believed
    // after 3 matching readings; budget levels step down after 2 readings clearly below each).
    for (let i = 0; i < 10; i++) {
      cloud.quota.set('claude-code', { status: 'ok', windows: [{ label: 'spend', usedPercent: 20, resetsAt: reset + DAY }] });
      clock.advance(60_000);
      await core.pollQuotas(clock.t, undefined, true);
    }
    db.prepare(`DELETE FROM usage_ledger`).run();
    expect(await core.decide(cl('new', P2))).toEqual({ action: 'proceed' }); // the thread held during the outage goes first
  });
});

const listClaude = (core: GovernorCore) => core.db.prepare(`SELECT * FROM policies WHERE id = 'claude-code'`).get() as never;

describe('accounts: the same account through Hermes, separate accounts kept apart', () => {
  async function hermesOnClaude() {
    const ctx = setup();
    updateSettings(ctx.db, { reroute_enabled: false });
    // Hermes runs Claude models on the same Claude account: say so with a policy.
    upsertPolicy(ctx.db, { id: 'hermes-claude', display_name: 'Hermes on Claude', provider: 'acp-hermes-agent', model_pattern: '*claude*', quota_provider: 'claude-code' }, ctx.clock.t);
    return ctx;
  }
  const viaHermes = (id: string, model = 'claude-opus-4-5') => input(id, { providerId: 'acp-hermes-agent', model, initiator: 'agent' });

  it('direct and Hermes use of one account are held and released by the same reading', async () => {
    const { core, cloud, clock } = await hermesOnClaude();
    const reset = clock.t + 2 * HOUR;
    cloud.quota.set('claude-code', week(99.5, reset, undefined, '5h'));
    await core.pollQuotas(clock.t, undefined, true);
    expect(await core.decide(cl('direct'))).toMatchObject({ action: 'wait', reason: expect.stringContaining('claude-code 5h window is used up') });
    expect(await core.decide(viaHermes('hermes'))).toMatchObject({ action: 'wait', reason: expect.stringContaining('claude-code 5h window is used up') });
    expect((await core.decide(viaHermes('other', 'gpt-oss-120b'))).action).toBe('proceed'); // not a Claude model
    // The window resets: both start.
    clock.t = reset + 1000;
    cloud.quota.set('claude-code', week(2, reset + 5 * HOUR, undefined, '5h'));
    await core.pollQuotas(clock.t, undefined, true);
    expect((await core.decide(cl('direct'))).action).toBe('proceed');
    clock.advance(6000);
    expect((await core.decide(viaHermes('hermes'))).action).toBe('proceed');
  });

  it('a used-up account never holds or charges work on another, directly or through Hermes', async () => {
    const { core, cloud, clock, db } = setup();
    updateSettings(db, { reroute_enabled: false });
    const reset = clock.t + 4.5 * DAY;
    cloud.quota.set('codex', week(99.5, reset));
    cloud.quota.set('claude-code', week(10, reset));
    await core.pollQuotas(clock.t, undefined, true);
    expect((await core.decide(cx('c'))).action).toBe('wait');
    expect((await core.decide(cl('direct'))).action).toBe('proceed');
    // Hermes with no account named runs on its own budget: Claude's rise is not charged to it.
    expect((await core.decide(viaHermes('h'))).action).toBe('proceed');
    clock.advance(30 * 60_000);
    cloud.quota.set('claude-code', week(16, reset));
    await core.pollQuotas(clock.t, undefined, true);
    const charged = db.prepare(`SELECT thread_id FROM thread_day_burn WHERE provider = 'claude-code'`).all() as { thread_id: string }[];
    expect(charged.map((r) => r.thread_id)).toEqual(['direct']);
  });

  it('two machines signed in to different accounts are read and held apart', async () => {
    const { core, cloud, clock, db } = setup();
    updateSettings(db, { reroute_enabled: false });
    const reset = clock.t + 2 * HOUR;
    cloud.quota.set('claude-code', week(10, reset, 'raaj@server', '5h')); // the server's own account
    cloud.hostQuota.set('macmini', new Map([['claude-code', week(99.5, reset, 'other@mac', '5h')]]));
    // A thread on the Mac: its machine is read on the next tick.
    expect((await core.decide(cl('mac-1', { hostId: 'macmini' }))).action).toBe('proceed'); // not read yet: token budget
    await core.tick();
    expect(cloud.quotaReads).toContain('macmini');
    await core.threadEnded('mac-1', 'idle');
    expect(await core.decide(cl('mac-1', { hostId: 'macmini' }))).toMatchObject({ action: 'wait', reason: expect.stringContaining('claude-code:other@mac 5h window is used up') });
    clock.advance(6000);
    expect((await core.decide(cl('server-1'))).action).toBe('proceed');
  });

  it('the same account on two machines is one account', async () => {
    const { core, cloud, clock, db } = setup();
    updateSettings(db, { reroute_enabled: false });
    const reset = clock.t + 2 * HOUR;
    cloud.quota.set('claude-code', week(99.5, reset, 'raaj@x', '5h'));
    cloud.hostQuota.set('macmini', new Map([['claude-code', week(99.5, reset, 'raaj@x', '5h')]]));
    await core.decide(cl('mac-1', { hostId: 'macmini' }));
    await core.tick();
    expect(db.prepare(`SELECT account FROM host_accounts WHERE host = 'macmini'`).get()).toEqual({ account: 'claude-code' });
    await core.threadEnded('mac-1', 'idle');
    expect(await core.decide(cl('mac-1', { hostId: 'macmini' }))).toMatchObject({ reason: expect.stringContaining('claude-code 5h window is used up') });
  });
});
