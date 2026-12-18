// The repros from the review of 8e4e283 (PR #1), each turned into a test of the fix.
import { describe, expect, it } from 'vitest';
import { GovernorCore } from '../../src/core/governor.js';
import { listPolicies, matchPolicies, matchPolicy } from '../../src/core/policies.js';
import { quotaView, type QuotaReading } from '../../src/core/quota.js';
import { getSettings, updateSettings } from '../../src/core/settings.js';
import { snapshot } from '../../src/core/stats.js';
import type { ModelPolicy } from '../../src/core/types.js';
import { input, setup } from '../helpers.js';

const cl = (id: string, o = {}) => input(id, { providerId: 'claude-code', model: 'claude-x', ...o });
const pol = (core: GovernorCore, id: string) => listPolicies(core.db).find((p) => p.id === id) as ModelPolicy;
const P0 = { originPluginId: 'director' };
const P2 = { parentThreadId: 'lead' };

async function fill(core: GovernorCore, clock: { advance(ms: number): number }) {
  for (const i of ['a', 'b', 'c']) {
    await core.decide(input(i, P2));
    clock.advance(5000);
  }
  await core.decide(input('p0a', P0));
}

describe('1 lifetime usage is not charged on first sight', () => {
  it('charges only growth after the thread is first admitted', async () => {
    const { core, cloud, clock } = setup();
    cloud.tokens.set('old', 50_000_000); // used before the plugin was installed
    await core.decide(cl('old'));
    await core.tick();
    expect(core.windowTokens(pol(core, 'claude-code'))).toBe(0);
    cloud.tokens.set('old', 50_001_000);
    await core.tick();
    expect(core.windowTokens(pol(core, 'claude-code'))).toBe(1000);
    clock.advance(5000); // pacing
    expect((await core.decide(cl('new'))).action).toBe('proceed');
  });

  it('sets a new baseline after the counter row is pruned, and keeps it across a restart', async () => {
    const { core, cloud, db, clock } = setup();
    cloud.tokens.set('t', 1000);
    await core.decide(cl('t'));
    await core.threadEnded('t', 'idle');
    db.prepare(`DELETE FROM thread_tokens`).run(); // as if pruned
    cloud.tokens.set('t', 9_000_000);
    clock.advance(10_000);
    await core.decide(cl('t'));
    const restarted = new GovernorCore(db, cloud, clock);
    cloud.tokens.set('t', 9_000_500);
    await restarted.threadEnded('t', 'idle');
    expect(restarted.windowTokens(pol(restarted, 'claude-code'))).toBe(500);
  });
});

describe('2 a failed resume is retried, once', () => {
  it('keeps the pending resume and delivers exactly one on the next pass', async () => {
    const { core, cloud, db, clock } = setup();
    await fill(core, clock);
    await core.decide(input('p0', P0));
    const victim = cloud.stopped[0]!;
    const send = cloud.sendMessage.bind(cloud);
    cloud.sendMessage = async () => {
      throw new Error('boom');
    };
    await core.threadEnded(victim, 'idle');
    expect((db.prepare('SELECT COUNT(*) AS n FROM resume_pending').get() as { n: number }).n).toBe(1);
    cloud.sendMessage = send;
    cloud.status.set(victim, 'idle');
    await core.tick();
    await core.tick();
    expect(cloud.sent.filter((m) => m.threadId === victim)).toHaveLength(1);
    expect((db.prepare('SELECT COUNT(*) AS n FROM resume_pending').get() as { n: number }).n).toBe(0);
  });
});

describe('3 a failed stop never lets an extra thread run', () => {
  it('keeps the slot counted while the thread is active, asks again, sends no resume', async () => {
    const { core, cloud, clock } = setup();
    await fill(core, clock);
    cloud.failStop = true;
    await core.decide(input('p0', P0));
    clock.advance(31_000);
    await core.tick();
    expect((await core.decide(input('p0', P0))).action).toBe('wait');
    expect(cloud.sent).toEqual([]);
    expect(core.load(pol(core, 'local-qwen')).active).toBe(4);
    expect(snapshot(core).recentEvents.some((e) => e.kind === 'stop_failed')).toBe(true);
  });
});

describe('4 and 5 policy coverage', () => {
  it('a Qwen model run by the Hermes agent counts against both the Hermes and the Qwen caps', async () => {
    const { core, db, clock } = setup();
    expect(matchPolicies(listPolicies(db), 'acp-hermes-agent', 'custom:qwen4').map((p) => p.id)).toEqual(['hermes', 'local-qwen']);
    for (const id of ['h1', 'h2', 'h3']) {
      expect((await core.decide(input(id, { providerId: 'acp-hermes-agent', model: 'custom:qwen4', ...P2 }))).action).toBe('proceed');
      clock.advance(2000);
    }
    // The Qwen shared slots are full, though Hermes has room.
    const d = await core.decide(input('h4', { providerId: 'acp-hermes-agent', model: 'custom:qwen4', ...P2 }));
    expect(d).toMatchObject({ action: 'wait', reason: expect.stringContaining('Local Qwen') });
    expect(core.load(pol(core, 'hermes')).active).toBe(3);
    expect(core.load(pol(core, 'local-qwen')).active).toBe(3);
  });

  it('lists providers no policy covers, offered by the host or seen running', async () => {
    const { core, db } = setup();
    for (const p of ['acp-hermes-lead', 'acp-opencode-x', 'pi', 'opencode']) expect(matchPolicy(listPolicies(db), p, 'some-model')).toBeUndefined();
    await core.decide(input('x', { providerId: 'pi', model: 'gpt-5' }));
    const s = snapshot(core, { hostProviders: ['claude-code', 'codex', 'acp-hermes-lead', 'opencode'] });
    expect(s.ungoverned).toEqual([
      { provider: 'acp-hermes-lead', models: [] },
      { provider: 'opencode', models: [] },
      { provider: 'pi', models: ['gpt-5'] },
    ]);
  });
});

describe('6 a hand-set tier does not expire', () => {
  it('is still P0 after the retention period', async () => {
    const { core, db, clock } = setup();
    core.setThreadPriority('dir', 0, 'director');
    clock.advance(15 * 86_400_000);
    await core.tick();
    expect(db.prepare(`SELECT priority FROM thread_class WHERE thread_id = 'dir'`).get()).toEqual({ priority: 0 });
  });
});

describe('7 and 8 usage attribution', () => {
  it('charges usage after a model switch to the new policy', async () => {
    const { core, cloud, clock } = setup();
    await core.decide(cl('t'));
    cloud.tokens.set('t', 10);
    await core.threadEnded('t', 'idle');
    clock.advance(10_000);
    await core.decide(input('t', { providerId: 'codex', model: 'm' }));
    cloud.tokens.set('t', 1010);
    await core.threadEnded('t', 'idle');
    expect(core.windowTokens(pol(core, 'codex'))).toBe(1000);
    expect(core.windowTokens(pol(core, 'claude-code'))).toBe(10);
  });

  it('counts a restarted counter from zero', async () => {
    const { core, cloud, clock } = setup();
    await core.decide(cl('t'));
    cloud.tokens.set('t', 1000);
    await core.threadEnded('t', 'idle');
    clock.advance(10_000);
    await core.decide(cl('t'));
    cloud.tokens.set('t', 900);
    await core.threadEnded('t', 'idle');
    expect(core.windowTokens(pol(core, 'claude-code'))).toBe(1900);
  });

  it('weights cached input by cache_read_weight', async () => {
    const { core, cloud, db, clock } = setup();
    await core.decide(cl('t'));
    cloud.tokens.set('t', 10_000);
    cloud.cached.set('t', 9000);
    await core.threadEnded('t', 'idle');
    expect(core.windowTokens(pol(core, 'claude-code'))).toBe(1900); // 1000 + 10% of 9000
    clock.advance(5000);
    updateSettings(db, { cache_read_weight: 0 });
    await core.decide(cl('u'));
    cloud.tokens.set('u', 10_000);
    cloud.cached.set('u', 9000);
    await core.threadEnded('u', 'idle');
    expect(core.windowTokens(pol(core, 'claude-code'))).toBe(1900 + 1000); // cache reads excluded
  });
});

describe('9 at the hard stop', () => {
  it('stops running P2/P3 threads, asks them to carry on later, and still lets P0 start', async () => {
    const { core, cloud, clock } = setup();
    await core.decide(input('w', P2));
    clock.advance(2000);
    await core.decide(input('chat'));
    core.recordUsage('local-qwen', 'x', 'worker', 1_990_000); // 99.5% of the token budget
    await core.tick();
    expect(cloud.stopped).toEqual(['w']);
    expect(core.lease('chat')?.status).toBe('running'); // P1 is never stopped
    expect((await core.decide(input('w2', P2))).action).toBe('wait');
    expect(await core.decide(input('boss', P0))).toEqual({ action: 'proceed' });
    cloud.status.set('w', 'idle');
    await core.tick();
    expect(cloud.sent.map((m) => m.threadId)).toEqual(['w']);
    expect((await core.decide(input('w', P2))).action).toBe('wait');
  });
});

describe('rate-limit reset times', () => {
  it('holds until the reset of the blocked window, not the first window listed', async () => {
    const { core, clock } = setup();
    await core.decide(cl('t'));
    core.rateLimited('t', [
      { status: 'allowed', resetsAtMs: clock.t + 7 * 86_400_000 },
      { status: 'blocked', resetsAtMs: clock.t + 2 * 3_600_000 },
    ]);
    expect(core.load(pol(core, 'claude-code')).providerHoldMs).toBe(2 * 3_600_000);
  });

  it('with several blocked windows, holds until the latest reset', async () => {
    const { core, clock } = setup();
    await core.decide(cl('t'));
    core.rateLimited('t', [
      { status: 'blocked', resetsAtMs: clock.t + 3_600_000 },
      { status: 'blocked', resetsAtMs: clock.t + 3 * 86_400_000 },
    ]);
    expect(core.load(pol(core, 'claude-code')).providerHoldMs).toBe(3 * 86_400_000);
  });

  it('without a blocked window, holds for rate_limit_hold_ms', async () => {
    const { core, clock } = setup();
    await core.decide(cl('t'));
    core.rateLimited('t', [{ status: 'unknown', resetsAtMs: clock.t + 86_400_000 }]);
    expect(core.load(pol(core, 'claude-code')).providerHoldMs).toBe(60_000);
  });
});

describe('budget from the account usage windows', () => {
  const ok = (fiveH: number, week: number, reset5h: number, resetWeek: number): QuotaReading => ({
    status: 'ok',
    windows: [
      { label: '5h', usedPercent: fiveH, resetsAt: reset5h },
      { label: 'weekly', usedPercent: week, resetsAt: resetWeek },
    ],
  });

  it('reads the 5h and weekly windows, and the stricter one wins', async () => {
    const { core, cloud, clock } = setup();
    cloud.quota.set('claude-code', ok(40, 85, clock.t + 3_600_000, clock.t + 3 * 86_400_000));
    await core.pollQuotas(clock.t, undefined, true);
    const b = core.budget(pol(core, 'claude-code'));
    expect(b.source).toBe('account');
    expect(b.utilization).toBeCloseTo(0.85);
    // 85% is past the 80% shared ceiling (20% kept for P0).
    expect((await core.decide(cl('w'))).action).toBe('wait');
    expect((await core.decide(cl('boss', P0))).action).toBe('proceed');
  });

  it('usage from outside governed threads moves the decision', async () => {
    const { core, cloud, clock } = setup();
    cloud.quota.set('claude-code', ok(10, 10, clock.t + 3_600_000, clock.t + 86_400_000));
    await core.pollQuotas(clock.t, undefined, true);
    expect((await core.decide(cl('a'))).action).toBe('proceed');
    await core.threadEnded('a', 'idle');
    clock.advance(10_000);
    cloud.quota.set('claude-code', ok(82, 10, clock.t + 3_600_000, clock.t + 86_400_000)); // used elsewhere, past the 80% shared ceiling
    await core.pollQuotas(clock.t, undefined, true);
    expect((await core.decide(cl('a'))).action).toBe('wait');
  });

  it('a pace that would use the window up before it resets holds P3 and P2 while use is still low', async () => {
    const { core, cloud, clock } = setup();
    const reset = clock.t + 4 * 3_600_000;
    cloud.quota.set('claude-code', ok(10, 5, reset, clock.t + 5 * 86_400_000));
    await core.pollQuotas(clock.t, undefined, true);
    clock.advance(30 * 60_000);
    cloud.quota.set('claude-code', ok(35, 6, reset, clock.t + 5 * 86_400_000));
    await core.pollQuotas(clock.t, undefined, true);
    const q = quotaView(core.db, 'claude-code', clock.t, getSettings(core.db));
    expect(q.utilization).toBeCloseTo(0.35);
    // 50%/h: the 5h window is used up in 1.3 h, under half of the 3.5 h left before it resets.
    expect(q.paceMaxPriority).toBe(1);
    expect(q.paceReason).toContain('5h window is used up');
    expect((await core.decide(cl('loop', { originPluginId: 'automations' }))).action).toBe('wait');
    expect((await core.decide(cl('sub', P2))).action).toBe('wait');
    expect((await core.decide(cl('chat'))).action).toBe('proceed');
  });

  it('falls back to the token budget, visibly, when account usage is unavailable or stale', async () => {
    const { core, cloud, clock } = setup();
    await core.pollQuotas(clock.t, undefined, true); // not signed in
    let b = core.budget(pol(core, 'claude-code'));
    expect(b.source).toBe('tokens');
    expect(b.fallbackReason).toMatch(/account usage unavailable \(not signed in\); using the token budget/);
    cloud.quota.set('claude-code', ok(50, 50, clock.t + 3_600_000, clock.t + 86_400_000));
    await core.pollQuotas(clock.t, undefined, true);
    expect(core.budget(pol(core, 'claude-code')).source).toBe('account');
    // A failed read soon after keeps using the good reading.
    cloud.quota.delete('claude-code');
    clock.advance(60_000);
    await core.pollQuotas(clock.t, undefined, true);
    expect(core.budget(pol(core, 'claude-code')).source).toBe('account');
    clock.advance(16 * 60_000);
    b = core.budget(pol(core, 'claude-code'));
    expect(b.source).toBe('tokens');
    expect(b.fallbackReason).toMatch(/last read 17 min ago/);
    const card = snapshot(core).policies.find((p) => p.policy.id === 'claude-code')!;
    expect(card.budgetNote).toBe(b.fallbackReason);
  });
});

describe('upgrade from 0.2.0', () => {
  it('clears the lifetime-charged ledger, resets baselines, carries leases over and sets quota providers', async () => {
    const Database = (await import('better-sqlite3')).default;
    const { MIGRATIONS, seedPolicies } = await import('../../src/core/schema.js');
    const db = new Database(':memory:');
    const firstNew = MIGRATIONS.findIndex((m) => m.includes('lease_policies'));
    db.exec('CREATE TABLE _governor_migrations (id INTEGER PRIMARY KEY)');
    MIGRATIONS.slice(0, firstNew).forEach((sql, i) => {
      db.exec(sql);
      db.prepare('INSERT INTO _governor_migrations (id) VALUES (?)').run(i);
    });
    // 0.2.0 seeding had no quota_provider column.
    for (const [id, provider] of [['claude-code', 'claude-code'], ['codex', 'codex'], ['local-qwen', '*']]) {
      db.prepare(`INSERT INTO policies (id, display_name, provider, model_pattern, max_concurrent, window_token_budget) VALUES (?, ?, ?, '*', 4, 1000)`).run(id, id, provider);
    }
    db.prepare(`INSERT INTO governor_settings (key, value) VALUES ('seeded', 'true')`).run();
    db.prepare(`INSERT INTO leases (thread_id, policy_id, priority, role, acquired_at) VALUES ('t', 'codex', 2, 'worker', 1)`).run();
    db.prepare(`INSERT INTO thread_tokens (thread_id, policy_id, role, tokens_seen, updated_at) VALUES ('t', 'codex', 'worker', 50000000, 1)`).run();
    db.prepare(`INSERT INTO usage_ledger (policy_id, thread_id, role, tokens_used, recorded_at) VALUES ('codex', 't', 'worker', 50000000, 1)`).run();
    const { runMigrations } = await import('../../src/core/schema.js');
    runMigrations(db);
    seedPolicies(db, 2);
    expect(db.prepare('SELECT COUNT(*) AS n FROM usage_ledger').get()).toEqual({ n: 0 });
    expect(db.prepare('SELECT tokens_seen FROM thread_tokens').get()).toEqual({ tokens_seen: -1 });
    expect(db.prepare('SELECT thread_id, policy_id FROM lease_policies').all()).toEqual([{ thread_id: 't', policy_id: 'codex' }]);
    expect(db.prepare(`SELECT id, quota_provider FROM policies ORDER BY id`).all()).toEqual([
      { id: 'claude-code', quota_provider: 'claude-code' },
      { id: 'codex', quota_provider: 'codex' },
      { id: 'local-qwen', quota_provider: null },
    ]);
  });
});
