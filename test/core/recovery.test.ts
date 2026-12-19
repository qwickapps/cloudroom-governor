import { describe, expect, it } from 'vitest';
import type { GovernorCore } from '../../src/core/governor.js';
import { backoffMs, classifyFailure, type FailedTurn } from '../../src/core/recovery.js';
import { updateSettings } from '../../src/core/settings.js';
import { input, setup } from '../helpers.js';

const events = (core: GovernorCore, kind: string) =>
  core.db.prepare(`SELECT thread_id, detail FROM governor_events WHERE kind = ? ORDER BY id`).all(kind) as { thread_id: string; detail: string }[];

const fail = (over: Partial<FailedTurn> = {}): FailedTurn => ({
  threadId: 't1',
  requestId: 'req-1',
  category: 'connection-failed',
  httpStatus: null,
  inputAccepted: false,
  attemptNumber: 1,
  interruptionReason: null,
  turnStartedBeforeBoot: false,
  ...over,
});

/** A subagent (P2) on the local Qwen policy that ran, then failed. */
async function failedAgent(over: { parent?: string | null; origin?: string | null } = {}) {
  const ctx = setup();
  const d = await ctx.core.decide(input('t1', { parentThreadId: over.parent === undefined ? 'lead' : over.parent, originPluginId: over.origin ?? null }));
  expect(d).toEqual({ action: 'proceed' });
  ctx.cloud.status.set('t1', 'error');
  return ctx;
}

describe('classifyFailure', () => {
  it.each([
    ['connection-failed', 'transient', true],
    ['stream-disconnected', 'transient', true],
    ['overloaded', 'transient', true],
    ['internal', 'transient', true],
    ['rate-limit', 'rate-limit', true],
    ['context-window-exceeded', 'context', true],
    ['unauthorized', 'fatal', false],
    ['billing', 'fatal', false],
    ['bad-request', 'fatal', false],
    ['too-many-failed-attempts', 'fatal', false],
    ['something-new', 'unknown', true],
  ])('%s is %s (retry: %s)', (category, cls, retry) => {
    const v = classifyFailure(fail({ category }));
    expect(v.cls).toBe(cls);
    expect(v.retry).toBe(retry);
  });

  it('goes by the HTTP status when there is no category', () => {
    expect(classifyFailure(fail({ category: null, httpStatus: 503 })).cls).toBe('transient');
    expect(classifyFailure(fail({ category: null, httpStatus: 429 })).cls).toBe('rate-limit');
    expect(classifyFailure(fail({ category: null, httpStatus: 401 })).cls).toBe('fatal');
    expect(classifyFailure(fail({ category: null, httpStatus: null })).cls).toBe('unknown');
  });

  it('resumes after an app restart, but not a turn that began before the machine last booted', () => {
    expect(classifyFailure(fail({ category: null, interruptionReason: 'host-daemon-restarted' })).retry).toBe(true);
    expect(classifyFailure(fail({ category: null, interruptionReason: 'host-daemon-restarted', turnStartedBeforeBoot: true })).retry).toBe(false);
  });

  it('allows one retry for a full context and an unknown failure', () => {
    expect(classifyFailure(fail({ category: 'context-window-exceeded' })).maxRetries).toBe(1);
    expect(classifyFailure(fail({ category: 'something-new' })).maxRetries).toBe(1);
  });
});

describe('backoffMs', () => {
  it('doubles from the base, caps at the max, and jitters ±20%', () => {
    const mid = () => 0.5;
    expect(backoffMs(1, 30_000, 900_000, mid)).toBe(30_000);
    expect(backoffMs(2, 30_000, 900_000, mid)).toBe(60_000);
    expect(backoffMs(3, 30_000, 900_000, mid)).toBe(120_000);
    expect(backoffMs(10, 30_000, 900_000, mid)).toBe(900_000);
    expect(backoffMs(1, 30_000, 900_000, () => 0)).toBe(24_000);
    expect(backoffMs(1, 30_000, 900_000, () => 1)).toBe(36_000);
    expect(backoffMs(10, 30_000, 900_000, () => 1)).toBe(900_000);
  });
});

describe('turnFailed', () => {
  it('queues a retry of the failed request after the backoff, through the checkpoint', async () => {
    const { core, cloud, clock } = await failedAgent();
    await core.turnFailed(fail());
    expect(cloud.retries).toEqual([{ threadId: 't1', turnRequestId: 'req-1', sendAt: clock.t + 30_000, reason: expect.stringContaining('retry 1') }]);
    expect(events(core, 'retry_scheduled')[0]!.detail).toMatch(/connection-failed.*retry 1 of 3 in 30 s/);
  });

  it('waits longer for each further retry', async () => {
    const { core, cloud, clock } = await failedAgent();
    await core.turnFailed(fail({ requestId: 'req-2', attemptNumber: 3 }));
    expect(cloud.retries[0]!.sendAt).toBe(clock.t + 120_000);
    expect(events(core, 'retry_scheduled')[0]!.detail).toMatch(/retry 3 of 3/);
  });

  it('handles each failed request once, even if the event arrives twice', async () => {
    const { core, cloud } = await failedAgent();
    await core.turnFailed(fail());
    await core.turnFailed(fail());
    expect(cloud.retries).toHaveLength(1);
  });

  it('gives up past the retry cap and leaves it for a person', async () => {
    const { core, cloud } = await failedAgent();
    await core.turnFailed(fail({ attemptNumber: 4 }));
    expect(cloud.retries).toEqual([]);
    expect(events(core, 'recovery_escalated')[0]!.detail).toMatch(/gave up after 4 tries/);
  });

  it("doesn't retry a failure a retry can't fix", async () => {
    const { core, cloud } = await failedAgent();
    await core.turnFailed(fail({ category: 'unauthorized' }));
    expect(cloud.retries).toEqual([]);
    expect(events(core, 'recovery_escalated')[0]!.detail).toMatch(/not retried: retrying won't help \(unauthorized\)/);
  });

  it("leaves a person's own thread (P1) alone unless allowed", async () => {
    const { core, cloud, db } = await failedAgent({ parent: null });
    expect(core.threadPriority('t1')).toBe(1);
    await core.turnFailed(fail());
    expect(cloud.retries).toEqual([]);
    expect(events(core, 'recovery_escalated')).toEqual([]);
    updateSettings(db, { recovery_retry_interactive: true });
    await core.turnFailed(fail({ requestId: 'req-again' }));
    expect(cloud.retries).toHaveLength(1);
  });

  it('retries the Director (P0) like any agent work', async () => {
    const { core, cloud } = await failedAgent({ parent: null, origin: 'director' });
    expect(core.threadPriority('t1')).toBe(0);
    await core.turnFailed(fail());
    expect(cloud.retries).toHaveLength(1);
  });

  it('stops a retry storm: past the hourly limit per policy, failures go to a person', async () => {
    const { core, cloud, db } = await failedAgent();
    updateSettings(db, { recovery_storm_limit: 3 });
    for (let i = 0; i < 5; i++) await core.turnFailed(fail({ requestId: `req-${i}` }));
    expect(cloud.retries).toHaveLength(3);
    expect(events(core, 'recovery_escalated')).toHaveLength(2);
    expect(events(core, 'recovery_escalated')[0]!.detail).toMatch(/3 retries and restarts on local-qwen in the last hour \(limit 3\)/);
  });

  it('counts stall restarts towards the storm limit too (they share it)', async () => {
    const { core, cloud, clock, db } = await failedAgent();
    updateSettings(db, { recovery_storm_limit: 3 });
    const restart = db.prepare(
      `INSERT INTO recovery_attempts (request_id, thread_id, policy_id, attempt, failure, action, due_at, at, detail)
       VALUES (?, ?, 'local-qwen', 1, 'stall', 'restart', ?, ?, 'no progress for 10 min')`,
    );
    restart.run('stall:x:1', 'x', clock.t, clock.t - 1000);
    restart.run('stall:y:1', 'y', clock.t, clock.t - 1000);
    await core.turnFailed(fail({ requestId: 'a' }));
    await core.turnFailed(fail({ requestId: 'b' }));
    expect(cloud.retries.map((r) => r.turnRequestId)).toEqual(['a']);
    expect(events(core, 'recovery_escalated')[0]!.detail).toMatch(/^not retried: 3 retries and restarts on local-qwen in the last hour \(limit 3\)/);
  });

  it('the storm limit counts the last hour only', async () => {
    const { core, cloud, clock, db } = await failedAgent();
    updateSettings(db, { recovery_storm_limit: 1 });
    await core.turnFailed(fail({ requestId: 'a' }));
    clock.advance(3_600_001);
    await core.turnFailed(fail({ requestId: 'b' }));
    expect(cloud.retries).toHaveLength(2);
  });

  it('compacts a full context before its one retry', async () => {
    const { core, cloud } = await failedAgent();
    await core.turnFailed(fail({ category: 'context-window-exceeded' }));
    expect(cloud.compacted).toEqual(['t1']);
    expect(cloud.retries).toHaveLength(1);
    await core.turnFailed(fail({ requestId: 'req-again', category: 'context-window-exceeded', attemptNumber: 2 }));
    expect(cloud.retries).toHaveLength(1);
    expect(events(core, 'recovery_escalated')).toHaveLength(1);
  });

  it('leaves it for a person when compacting fails', async () => {
    const { core, cloud } = await failedAgent();
    cloud.failCompact = true;
    await core.turnFailed(fail({ category: 'context-window-exceeded' }));
    expect(cloud.retries).toEqual([]);
    expect(events(core, 'recovery_escalated')[0]!.detail).toMatch(/compacting the context failed/);
  });

  it("doesn't resume a turn that began before the machine last booted", async () => {
    const { core, cloud } = await failedAgent();
    await core.turnFailed(fail({ category: null, interruptionReason: 'host-daemon-restarted', turnStartedBeforeBoot: true }));
    expect(cloud.retries).toEqual([]);
    expect(events(core, 'recovery_escalated')[0]!.detail).toMatch(/machine restarted/);
  });

  it('retries a rate-limited turn once the provider lifts the limit, and still holds the policy', async () => {
    const { core, cloud, clock } = await failedAgent();
    await core.turnFailed(fail({ category: 'rate-limit' }), [{ status: 'blocked', resetsAtMs: clock.t + 600_000 }]);
    expect(cloud.retries[0]!.sendAt).toBe(clock.t + 600_000);
    const d = await core.decide(input('t2', { parentThreadId: 'lead' }));
    expect(d).toMatchObject({ action: 'wait', reason: expect.stringContaining('rate limited') });
  });

  it('does nothing for a thread that is gone or already running again', async () => {
    const { core, cloud } = await failedAgent();
    cloud.status.set('t1', null);
    await core.turnFailed(fail({ requestId: 'gone' }));
    cloud.status.set('t1', 'active');
    await core.turnFailed(fail({ requestId: 'running' }));
    expect(cloud.retries).toEqual([]);
    expect(events(core, 'recovery_escalated')).toEqual([]);
    const rows = core.db.prepare(`SELECT request_id, action FROM recovery_attempts ORDER BY request_id`).all();
    expect(rows).toEqual([
      { request_id: 'gone', action: 'gone' },
      { request_id: 'running', action: 'superseded' },
    ]);
  });

  it('leaves it for a person when the retry cannot be queued', async () => {
    const { core, cloud } = await failedAgent();
    cloud.failRetry = true;
    await core.turnFailed(fail());
    expect(events(core, 'recovery_escalated')[0]!.detail).toMatch(/retry failed to queue \(retry refused\)/);
  });

  it('does nothing when recovery is off, but a rate limit still holds the policy', async () => {
    const { core, cloud, clock, db } = await failedAgent();
    updateSettings(db, { recovery_enabled: false });
    await core.turnFailed(fail({ category: 'rate-limit' }), [{ status: 'blocked', resetsAtMs: clock.t + 600_000 }]);
    expect(cloud.retries).toEqual([]);
    expect(events(core, 'rate_limited')).toHaveLength(1);
  });
});
