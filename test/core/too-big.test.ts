import { describe, expect, it, vi } from 'vitest';
import { GovernorCore } from '../../src/core/governor.js';
import { promptLimit, promptSize, recordRefusal } from '../../src/core/context.js';
import { upsertPolicy } from '../../src/core/policies.js';
import { upsertPreset, recordCatalog } from '../../src/core/presets.js';
import { classifyFailure, countsAsOutage, type FailedTurn } from '../../src/core/recovery.js';
import { queryLogs } from '../../src/core/logs.js';
import { input, setup } from '../helpers.js';

const DAY = 86_400_000;
const fail = (over: Partial<FailedTurn> = {}): FailedTurn => ({ threadId: 't', requestId: 'req', category: null, httpStatus: null, inputAccepted: false, attemptNumber: 1, interruptionReason: null, turnStartedBeforeBoot: false, text: 'prompt is too long: 150 tokens > 100 maximum', ...over });
const flush = () => new Promise<void>(resolve => setImmediate(resolve));

async function fleet() {
  const w = setup();
  w.cloud.ready = ['oc'];
  w.cloud.catalog.set('oc', [{ model: 'small', contextWindow: 100 }, { model: 'medium', contextWindow: 200 }, { model: 'large', contextWindow: 400 }]);
  await w.core.syncProviders();
  upsertPolicy(w.db, { id: 'oc', provider: 'oc', model_pattern: '*', max_concurrent: 8, reserved_slots: 0, min_launch_interval_ms: 0, quota_provider: null, upstream: 'local' }, w.clock.t);
  upsertPreset(w.db, { id: 'build', lanes: 'oc:small,oc:medium,oc:large' }, w.clock.t);
  w.core.setThreadPreset('t', 'build');
  w.cloud.parents.set('t', 'lead');
  const start = (model = 'small', messageTokens = 0) => w.core.decide(input('t', { providerId: 'oc', model, initiator: 'agent', parentThreadId: 'lead', messageTokens }));
  return { ...w, start };
}

describe('whole-conversation size admission', () => {
  it('adds new input to the whole conversation and takes the next model that fits', async () => {
    const w = await fleet();
    w.cloud.context.set('t', 90);
    const result = await w.start('small', 11);
    expect(result.action).toBe('wait');
    expect(promptSize(w.db, 't')).toBe(101);
    expect(w.cloud.moved).toEqual([{ threadId: 't', providerId: 'oc', model: 'medium' }]);
    const stale = await w.start('small', 11);
    expect('reason' in stale && stale.reason).toContain('cannot follow');
    expect(w.cloud.moved).toHaveLength(1);
    expect(w.core.lease('t')).toBeUndefined();
    expect((await w.start('medium', 11)).action).toBe('proceed');
    expect(promptSize(w.db, 't')).toBe(101); // rechecking never adds the new message twice
    expect(w.cloud.compacted).toEqual([]);
  });

  it('allows the exact prompt limit and refuses one token over it', async () => {
    const a = await fleet();
    a.cloud.context.set('t', 90);
    expect((await a.start('small', 10)).action).toBe('proceed');
    const b = await fleet();
    b.cloud.context.set('t', 90);
    await b.start('small', 11);
    expect(b.cloud.moved[0]!.model).toBe('medium');
  });

  it('holds when the whole conversation cannot be read, then recovers without sending a partial estimate', async () => {
    const w = await fleet();
    const read = w.cloud.contextUsage.bind(w.cloud);
    w.cloud.contextUsage = async () => { throw new Error('history unavailable'); };
    expect(await w.start('small', 1)).toMatchObject({ action: 'wait', reason: expect.stringContaining('whole conversation size') });
    expect(w.core.lease('t')).toBeUndefined();
    expect(w.cloud.moved).toEqual([]);
    w.cloud.contextUsage = read;
    w.cloud.context.set('t', 150);
    await w.start('small', 1);
    expect(w.cloud.moved[0]!.model).toBe('medium');
  });

  it('uses the machine listing even when the global model listing says something larger', async () => {
    const w = await fleet();
    w.cloud.context.set('t', 150);
    Object.assign(w.cloud, { threadCatalog: async () => new Map([['oc', [{ model: 'small', contextWindow: 80 }, { model: 'medium', contextWindow: 120 }, { model: 'large', contextWindow: 400 }]]]) });
    await w.start();
    expect(w.cloud.moved[0]!.model).toBe('large');
  });

  it('does not move a fitting conversation onto an earlier model that is too small', async () => {
    const w = await fleet();
    w.cloud.context.set('t', 150);
    expect((await w.start('medium')).action).toBe('proceed');
    expect(w.cloud.moved).toEqual([]);
    await expect(w.core.moveThread('t', { provider: 'oc', model: 'small' }, 'test')).rejects.toThrow(/conversation needs/);
    expect(w.cloud.moved).toEqual([]);
  });

  it('skips a fitting model with no free slots and takes the next fitting free model', async () => {
    const w = await fleet();
    upsertPolicy(w.db, { id: 'medium-only', provider: 'oc', model_pattern: 'medium', max_concurrent: 1, reserved_slots: 0, min_launch_interval_ms: 0 }, w.clock.t);
    expect((await w.core.decide(input('other', { providerId: 'oc', model: 'medium' }))).action).toBe('proceed');
    w.cloud.context.set('t', 150);
    w.clock.advance(5_000);
    await w.start();
    expect(w.cloud.moved[0]!.model).toBe('large');
  });

  it('holds with the opening time when fitting models are rate limited', async () => {
    const w = await fleet();
    w.cloud.context.set('t', 150);
    const until = w.clock.t + 3_600_000;
    w.db.prepare('UPDATE model_state SET provider_hold_until = ? WHERE policy_id = ?').run(until, 'oc');
    // model_state is not present until the first start.
    w.db.prepare('INSERT OR REPLACE INTO model_state (policy_id, provider_hold_until) VALUES (?, ?)').run('oc', until);
    const held = await w.start();
    expect(held).toMatchObject({ action: 'wait', sendAt: until });
    expect('reason' in held && held.reason).toContain('opens at');
    expect(w.cloud.moved).toEqual([]);
    await flush();
    expect(w.cloud.sent).toEqual([]);
    expect(queryLogs(w.db, { text: 'context_give_up' }).total).toBe(0);
  });

  it('tells the parent once when all allowed models are too small and emits one daily-countable event', async () => {
    const w = await fleet();
    w.cloud.context.set('t', 401);
    for (let n = 0; n < 3; n++) {
      expect(await w.start()).toMatchObject({ action: 'wait', sendAt: null });
      await flush();
    }
    expect(w.cloud.moved).toEqual([]);
    expect(w.cloud.sent).toEqual([{ threadId: 'lead', text: expect.stringContaining('too long for every allowed model, start a fresh helper with a short brief') }]);
    const events = w.db.prepare("SELECT date(at / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM governor_events WHERE kind = 'context_give_up' GROUP BY day").all();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ n: 1 });
    expect(queryLogs(w.db, { groups: ['retries'], text: 'context_give_up' }).total).toBe(1);
    const restarted = new GovernorCore(w.db, w.cloud, w.clock);
    await restarted.decide(input('t', { providerId: 'oc', model: 'small', messageTokens: 0 }));
    await flush();
    expect(w.cloud.sent).toHaveLength(1);
    expect(queryLogs(w.db, { text: 'context_give_up' }).total).toBe(1);
  });

  it('checks starts with no matching policy, and joins of an already running turn', async () => {
    const w = setup({ seed: false });
    recordCatalog(w.db, 'custom', [{ model: 'tiny', contextWindow: 100 }], w.clock.t);
    const result = await w.core.decide(input('new', { providerId: 'custom', model: 'tiny', messageTokens: 101 }));
    expect(result).toMatchObject({ action: 'wait', sendAt: null });
    const running = await fleet();
    expect((await running.start('small', 90)).action).toBe('proceed');
    running.cloud.context.set('t', 100);
    running.core.setThreadPreset('t', null);
    const joined = await running.core.decide(input('t', { providerId: 'oc', model: 'small', attempt: 'join-turn', messageTokens: 1, pinned: true }));
    expect(joined).toMatchObject({ action: 'wait', sendAt: null });
  });
});

describe('size facts and failed-turn recovery', () => {
  it('uses the fixed Pi Qwen prompt limit and family fallbacks', () => {
    const { db, clock } = setup();
    recordCatalog(db, 'pi', [{ model: 'qwickapps/macstudio/qwen4', contextWindow: 1_000_000 }], clock.t);
    expect(promptLimit(db, { provider: 'pi', model: 'qwickapps/macstudio/qwen4' })).toBe(131_000);
    expect(promptLimit(db, { provider: 'codex', model: 'gpt-6-astra' })).toBe(400_000);
    expect(promptLimit(db, { provider: 'custom', model: 'unknown' })).toBeNull();
  });

  it('remembers the smallest refused size for unknown models, across catalog refreshes', () => {
    const { db, clock } = setup();
    const lane = { provider: 'oc', model: 'unknown' };
    recordRefusal(db, lane, 180);
    recordRefusal(db, lane, 200);
    recordCatalog(db, 'oc', [{ model: 'unknown' }], clock.t);
    expect(promptLimit(db, lane)).toBe(179);
    recordRefusal(db, lane, 160);
    expect(promptLimit(db, lane)).toBe(159);
  });

  it('learns a refusal and retries on a larger fitting model without closing or degrading the old one', async () => {
    const w = await fleet();
    expect((await w.start('small', 90)).action).toBe('proceed');
    w.cloud.status.set('t', 'error');
    w.clock.advance(5_000);
    await w.core.turnFailed(fail({ category: 'rate-limit' }));
    expect(w.cloud.moved[0]!.model).toBe('medium');
    expect(w.cloud.retries).toHaveLength(1);
    expect(promptLimit(w.db, { provider: 'oc', model: 'small' })).toBe(100); // listing is the stricter bound
    expect(w.db.prepare('SELECT * FROM lane_blocks').all()).toEqual([]);
    expect(w.db.prepare('SELECT * FROM provider_health').all()).toEqual([]);
    expect(w.db.prepare('SELECT provider_hold_until FROM model_state WHERE policy_id = ?').get('oc')).toEqual({ provider_hold_until: 0 });
    expect(w.cloud.compacted).toEqual([]);
    expect(w.db.prepare('SELECT COUNT(*) AS n FROM model_outcomes').get()).toEqual({ n: 0 });
    expect((await w.core.decide(input('short', { providerId: 'oc', model: 'small', messageTokens: 50 }))).action).toBe('proceed');
  });

  it('reports a launch with no retryable request after moving it, rather than pretending a retry is queued', async () => {
    const w = await fleet();
    await w.start('small', 90);
    w.cloud.status.set('t', 'error');
    w.clock.advance(5_000);
    await w.core.turnFailed(fail({ noRequest: true }));
    expect(w.cloud.moved[0]!.model).toBe('medium');
    expect(w.cloud.retries).toEqual([]);
    expect(w.cloud.sent).toEqual([{ threadId: 'lead', text: expect.stringContaining('send the message again') }]);
    expect(w.db.prepare('SELECT action FROM recovery_attempts WHERE request_id = ?').get('req')).toEqual({ action: 'moved' });
  });

  it('records an unknown model refusal even with recovery off', async () => {
    const w = await fleet();
    recordCatalog(w.db, 'oc', [{ model: 'unknown' }], w.clock.t);
    w.core.setThreadPreset('t', null);
    await w.start('unknown', 50);
    w.db.prepare("INSERT OR REPLACE INTO governor_settings (key, value) VALUES ('recovery_enabled', 'false')").run();
    await w.core.turnFailed(fail({ text: 'prompt is too long: 150 tokens > 100 maximum' }));
    expect(promptLimit(w.db, { provider: 'oc', model: 'unknown' })).toBe(149);
  });

  it('a too-big error is a size fact even when also reported as an outage or idle stop', () => {
    for (const f of [fail({ category: 'overloaded' }), fail({ interruptionReason: 'provider-turn-idle' })]) {
      expect(classifyFailure(f)).toMatchObject({ cls: 'too-big', compact: false });
      expect(countsAsOutage(f)).toBe(false);
    }
  });
});

describe('sleeping machine warning frequency', () => {
  it('warns once per UTC day per machine, including after a restart', async () => {
    const w = setup();
    w.cloud.machines = [{ id: 'a', name: 'Sleeping A' }, { id: 'b', name: 'Sleeping B' }];
    w.cloud.silent = new Set(['a', 'b']);
    const log = vi.fn();
    const core = new GovernorCore(w.db, w.cloud, w.clock, log);
    for (let i = 0; i < 3; i++) { await core.syncProviders(); w.clock.advance(5 * 60_000); }
    const warnings = () => log.mock.calls.filter(c => String(c[1]).includes('listing providers on'));
    expect(warnings()).toHaveLength(2);
    const restarted = new GovernorCore(w.db, w.cloud, w.clock, log);
    await restarted.syncProviders();
    expect(warnings()).toHaveLength(2);
    w.clock.advance(DAY);
    await restarted.syncProviders();
    expect(warnings()).toHaveLength(4);
  });
});
