// Failed threads (1.1.8). The error shapes are the ones seen on a live install; see the fixture.
import { describe, expect, it } from 'vitest';
import type { GovernorCore } from '../../src/core/governor.js';
import { upsertPolicy } from '../../src/core/policies.js';
import { upsertPreset } from '../../src/core/presets.js';
import { classifyFailure, type FailedTurn } from '../../src/core/recovery.js';
import { COPILOT_EMPTY, SHAPES, type FailedShape } from '../fixtures/failed-turns.js';
import { input, setup } from '../helpers.js';

const fail = (over: Partial<FailedTurn> = {}): FailedTurn => ({
  threadId: 't1',
  requestId: 'req-1',
  category: null,
  httpStatus: null,
  inputAccepted: false,
  attemptNumber: 1,
  interruptionReason: null,
  turnStartedBeforeBoot: false,
  ...over,
});
const shaped = (s: FailedShape, over: Partial<FailedTurn> = {}) => fail({ category: s.category, httpStatus: s.httpStatus, text: s.text, ...over });
const events = (core: GovernorCore, kind: string) =>
  core.db.prepare(`SELECT thread_id, detail FROM governor_events WHERE kind = ? ORDER BY id`).all(kind) as { thread_id: string; detail: string }[];
const attempt = (core: GovernorCore, requestId = 'req-1') =>
  core.db.prepare(`SELECT action, detail FROM recovery_attempts WHERE request_id = ?`).get(requestId) as { action: string; detail: string };

/** Three harnesses and a preset over them; `pa` also has a second model. */
async function fleet(lanes = 'pa:ma, pb:mb, pc:mc') {
  const w = setup();
  w.cloud.ready = ['pa', 'pb', 'pc', 'acp-gh-copilot'];
  for (const [p, m] of [['pa', 'ma'], ['pb', 'mb'], ['pc', 'mc'], ['acp-gh-copilot', 'gpt']] as const) w.cloud.catalog.set(p, [{ model: m }, { model: `${m}2` }]);
  await w.core.syncProviders();
  for (const p of ['pa', 'pb', 'pc', 'acp-gh-copilot']) upsertPolicy(w.db, { id: p, provider: p, model_pattern: '*', max_concurrent: 8, min_launch_interval_ms: 0, quota_provider: p === 'acp-gh-copilot' ? p : null }, w.clock.t);
  upsertPreset(w.db, { id: 'build', lanes }, w.clock.t);
  /** Start a subagent of 'lead' on a lane and let it fail. */
  const start = async (id: string, providerId = 'pa', model = 'ma', preset: string | null = 'build') => {
    if (preset) w.core.setThreadPreset(id, preset);
    w.clock.advance(5_000); // past the launch pacing of a new lane
    const d = await w.core.decide(input(id, { providerId, model, initiator: 'agent', parentThreadId: 'lead', hostId: 'host-a' }));
    expect(d).toEqual({ action: 'proceed' });
    w.cloud.status.set(id, 'error');
    w.cloud.parents.set(id, 'lead');
  };
  const agent = (id: string, providerId = 'pa', model = 'ma', hostId = 'host-a') => w.core.decide(input(id, { providerId, model, initiator: 'agent', parentThreadId: 'lead', hostId }));
  /** As Cloudroom reports it: the thread fails (its slot is freed), then the turn. */
  const fails = async (f: FailedTurn) => {
    await w.core.threadEnded(f.threadId, 'thread failed');
    await w.core.turnFailed(f);
  };
  return { ...w, start, agent, fails };
}
const toParent = (w: Awaited<ReturnType<typeof fleet>>) => w.cloud.sent.filter((m) => m.threadId === 'lead').map((m) => m.text);

describe('what each real error shape is', () => {
  it.each([
    ['accountTimeout', 'start'],
    ['freeRateLimit', 'rate-limit'],
    ['startTimeout', 'start'],
    ['promptTooBig', 'too-big'],
    ['emptyInternal', 'start'],
    ['internalTimeout', 'start'],
  ] as const)('%s is %s', (name, cls) => {
    expect(classifyFailure(shaped(SHAPES[name])).cls).toBe(cls);
  });

  it('reads signed out, a model that is gone and an empty monthly quota', () => {
    expect(classifyFailure(fail({ category: 'unauthorized' })).cls).toBe('signed-out');
    expect(classifyFailure(fail({ httpStatus: 401 })).cls).toBe('signed-out');
    expect(classifyFailure(fail({ httpStatus: 404 })).cls).toBe('model-gone');
    expect(classifyFailure(fail({ providerCode: 'model_not_found' })).cls).toBe('model-gone');
    expect(classifyFailure(fail({ text: COPILOT_EMPTY })).cls).toBe('quota-out');
    expect(classifyFailure(fail({ category: 'rate-limit', httpStatus: 429, text: COPILOT_EMPTY })).cls).toBe('quota-out');
  });

  it('does not retry an error it can read but does not know; with no text at all it still tries once', () => {
    expect(classifyFailure(fail({ text: 'Command thread.start failed: something odd' }))).toMatchObject({ retry: false });
    expect(classifyFailure(fail({ text: null }))).toMatchObject({ cls: 'unknown', retry: true, maxRetries: 1 });
  });
});

describe('(1) it did not start: again after 2 and then 10 minutes, the second time on another model', () => {
  it('retries twice, moves before the second, then tells the parent once', async () => {
    const w = await fleet();
    await w.start('t1');
    await w.fails(shaped(SHAPES.startTimeout));
    expect(w.cloud.retries).toEqual([expect.objectContaining({ turnRequestId: 'req-1', sendAt: w.clock.t + 120_000 })]);
    expect(w.cloud.moved).toEqual([]);

    await w.fails(shaped(SHAPES.startTimeout, { requestId: 'req-2', attemptNumber: 2 }));
    expect(w.cloud.moved).toEqual([{ threadId: 't1', providerId: 'pb', model: 'mb' }]);
    expect(w.cloud.retries[1]).toMatchObject({ turnRequestId: 'req-2', sendAt: w.clock.t + 600_000 });
    expect(toParent(w)).toEqual([]);

    await w.fails(shaped(SHAPES.startTimeout, { requestId: 'req-3', attemptNumber: 3 }));
    await w.fails(shaped(SHAPES.startTimeout, { requestId: 'req-4', attemptNumber: 4 }));
    expect(w.cloud.retries).toHaveLength(2);
    expect(toParent(w)).toHaveLength(1);
    expect(toParent(w)[0]).toMatch(/@thread:t1 failed/);
  });

  it('with no other harness to move to, retries where it is', async () => {
    const w = await fleet('pa:ma, pa:ma2');
    await w.start('t1');
    await w.fails(shaped(SHAPES.accountTimeout, { requestId: 'req-2', attemptNumber: 2 }));
    expect(w.cloud.moved).toEqual([]);
    expect(w.cloud.retries).toHaveLength(1);
  });
});

describe('(2) the prompt is too big', () => {
  it('is not retried, and the parent is told once what to do', async () => {
    const w = await fleet();
    await w.start('t1');
    await w.fails(shaped(SHAPES.promptTooBig));
    await w.fails(shaped(SHAPES.promptTooBig, { requestId: 'req-2' }));
    expect(w.cloud.retries).toEqual([]);
    expect(toParent(w)).toEqual([expect.stringMatching(/split the job or use a bigger model/i)]);
    expect(attempt(w.core).detail).toMatch(/too big/);
  });
});

describe('(3) signed out', () => {
  const signedOut = (over: Partial<FailedTurn> = {}) => fail({ category: 'unauthorized', ...over });

  it('holds new agent starts on that model and machine, tells the parent once, and resumes once a try works', async () => {
    const w = await fleet();
    await w.start('t1', 'pa', 'ma', null);
    await w.start('t2', 'pa', 'ma', null);
    await w.fails(signedOut());
    await w.fails(signedOut({ threadId: 't2', requestId: 'req-2' }));
    expect(toParent(w)).toEqual([expect.stringMatching(/signed out/)]);
    expect(w.cloud.retries.map((r) => r.turnRequestId)).toEqual(['req-1', 'req-2']);
    w.clock.advance(5_000);
    expect(await w.agent('t3')).toMatchObject({ action: 'wait', reason: expect.stringMatching(/signed out/) });
    expect((await w.agent('elsewhere', 'pa', 'ma', 'host-b')).action).toBe('proceed');
    w.clock.advance(5_000);
    const person = await w.core.decide(input('mine', { providerId: 'pa', model: 'ma', fromComposer: true, initiator: 'user', hostId: 'host-a' }));
    expect(person.action).toBe('proceed');
    expect(w.core.blockLines()).toEqual([expect.stringMatching(/signed out/)]);

    w.clock.advance(w.cloud.retries[0]!.sendAt - w.clock.t + 1);
    expect((await w.agent('t1')).action).toBe('proceed'); // the one try
    expect((await w.agent('t3')).action).toBe('wait');
    await w.core.threadEnded('t1', 'thread idle');
    w.clock.advance(5_000);
    expect((await w.agent('t3')).action).toBe('proceed');
    expect(w.core.blockLines()).toEqual([]);
  });

  it('keeps trying for hours, without a second alert', async () => {
    const w = await fleet();
    await w.start('t1', 'pa', 'ma', null);
    await w.fails(signedOut());
    await w.fails(signedOut({ requestId: 'req-9', attemptNumber: 9 }));
    expect(w.cloud.retries).toHaveLength(2);
    await w.fails(signedOut({ requestId: 'req-99', attemptNumber: 99 }));
    expect(w.cloud.retries).toHaveLength(2);
    expect(toParent(w)).toHaveLength(1);
  });

  it('a turn that began before the sign-out does not clear it', async () => {
    const w = await fleet();
    await w.start('early', 'pa', 'ma', null);
    await w.start('t1', 'pa', 'ma', null);
    w.clock.advance(1_000);
    await w.fails(signedOut());
    await w.core.threadEnded('early', 'thread idle');
    w.clock.advance(5_000);
    expect(await w.agent('t3')).toMatchObject({ action: 'wait', reason: expect.stringMatching(/signed out/) });
  });
});

describe('(4) the model is gone', () => {
  const gone = fail({ httpStatus: 404 });

  it('is left out of the choice and the thread moves and runs again', async () => {
    const w = await fleet();
    await w.start('t1');
    await w.fails(gone);
    expect(w.core.laneWhyNot({ provider: 'pa', model: 'ma' }, 'other', 2, w.clock.t, w.core.settings(), 'host-a')).toMatch(/gone/);
    expect(w.cloud.moved).toEqual([{ threadId: 't1', providerId: 'pb', model: 'mb' }]);
    expect(w.cloud.retries).toHaveLength(1);
    expect(toParent(w)).toEqual([]);
  });

  it('on the same harness Cloudroom would replay the old model: moved, and the parent sends it again', async () => {
    const w = await fleet('pa:ma, pa:ma2');
    await w.start('t1');
    await w.fails(gone);
    expect(w.cloud.moved).toEqual([{ threadId: 't1', providerId: 'pa', model: 'ma2' }]);
    expect(w.cloud.retries).toEqual([]);
    expect(toParent(w)).toEqual([expect.stringMatching(/send .* again/i)]);
  });
});

describe('an empty monthly quota closes the lane, whatever the meter says', () => {
  const empty = fail({ text: COPILOT_EMPTY });

  it('closes it until the reset, retries on another model of the preset and says which account and until when', async () => {
    const w = await fleet('acp-gh-copilot:gpt, pb:mb');
    await w.start('t1', 'acp-gh-copilot', 'gpt');
    w.cloud.quota.set('acp-gh-copilot', { status: 'ok', windows: [{ label: 'Chat messages', usedPercent: 84, resetsAt: Date.UTC(2027, 0, 5) }] });
    await w.core.pollQuotas(w.clock.t, w.core.settings(), true);
    await w.fails(empty);
    expect(w.cloud.moved).toEqual([{ threadId: 't1', providerId: 'pb', model: 'mb' }]);
    expect(w.cloud.retries).toHaveLength(1);
    expect(w.cloud.retries[0]!.sendAt).toBeLessThan(w.clock.t + 120_000);
    expect(w.core.blockLines()).toEqual([expect.stringMatching(/^GitHub Copilot.* is out of monthly quota until Jan 5/)]);
    // Every model and machine of it: the account is empty.
    expect((await w.agent('t3', 'acp-gh-copilot', 'gpt2', 'host-b')).action).toBe('wait');
    w.clock.advance(Date.UTC(2027, 0, 5) - w.clock.t + 1);
    expect(w.core.blockLines()).toEqual([]);
  });

  it('tells the parent again when the next month runs out too', async () => {
    const w = await fleet('acp-gh-copilot:gpt');
    await w.start('t1', 'acp-gh-copilot', 'gpt');
    await w.fails(empty);
    w.clock.advance(Date.UTC(2027, 0, 2) - w.clock.t);
    await w.fails({ ...empty, requestId: 'req-2' });
    expect(toParent(w).at(-1)).toMatch(/until Feb 1/);
    expect(toParent(w)).toHaveLength(2);
  });

  it('with nowhere to move, queues no retry weeks ahead and tells the parent', async () => {
    const w = await fleet('acp-gh-copilot:gpt');
    await w.start('t1', 'acp-gh-copilot', 'gpt');
    await w.fails(empty);
    expect(w.cloud.retries).toEqual([]); // nothing may wake a thread that was replaced meanwhile
    expect(toParent(w)).toEqual([expect.stringMatching(/out of monthly quota until Jan 1/)]);
  });
});

describe('(5) anything else, and Cloudroom\'s own retries', () => {
  it('tells the parent once about an error it does not know', async () => {
    const w = await fleet();
    await w.start('t1');
    await w.fails(fail({ text: 'Command thread.start failed: something odd' }));
    expect(w.cloud.retries).toEqual([]);
    expect(toParent(w)).toHaveLength(1);
    expect(events(w.core, 'recovery_escalated')).toHaveLength(1);
  });

  it('leaves it alone when a retry already waits (provider-retry got there first)', async () => {
    const w = await fleet();
    await w.start('t1');
    w.cloud.retryError = 'HTTP 409: Turn req-1 already has a retry waiting on thread t1';
    await w.fails(fail({ category: 'overloaded' }));
    expect(attempt(w.core).action).toBe('left');
    expect(events(w.core, 'recovery_escalated')).toEqual([]);
    expect(toParent(w)).toEqual([]);
  });

  it('still asks for the retry when the thread cannot be read', async () => {
    const w = await fleet();
    await w.start('t1');
    w.cloud.failStatus = true;
    await w.fails(shaped(SHAPES.startTimeout));
    expect(w.cloud.retries).toHaveLength(1);
  });
});

describe('real error texts and old threads (1.1.8)', () => {
  it('reads the Codex sign-out as signed out', () => {
    expect(classifyFailure(shaped(SHAPES.codexSignedOut)).cls).toBe('signed-out');
  });

  it('a Copilot quota reply closes the account, moves the thread and asks it to carry on, once', async () => {
    const w = await fleet('acp-gh-copilot:gpt, pb:mb');
    await w.start('t1', 'acp-gh-copilot', 'gpt');
    w.cloud.status.set('t1', 'idle');
    await w.core.threadEnded('t1', 'thread idle');
    await w.core.quotaReply('t1', 'ev1');
    await w.core.quotaReply('t1', 'ev1');
    expect(w.cloud.moved).toEqual([{ threadId: 't1', providerId: 'pb', model: 'mb' }]);
    expect(w.cloud.retries).toHaveLength(0);
    expect(events(w.core, 'lane_closed')).toHaveLength(1);
    expect((await w.agent('t2', 'acp-gh-copilot', 'gpt')).action).toBe('wait');
  });

  it('a used-up or gone model is never retried on the same model', async () => {
    for (const bad of [fail({ text: COPILOT_EMPTY }), fail({ providerCode: 'model_not_found' })]) {
      const w = await fleet('acp-gh-copilot:gpt');
      await w.start('t1', 'acp-gh-copilot', 'gpt');
      await w.fails(bad);
      expect(w.cloud.retries).toHaveLength(0);
      expect(w.cloud.moved).toEqual([]);
      expect(attempt(w.core).action).toBe('escalated');
    }
  });

  it('never wakes a thread that is archived or was stopped by a person', async () => {
    const w = await fleet();
    await w.start('t1');
    w.cloud.status.delete('t1');
    await w.fails(shaped(SHAPES.startTimeout));
    await w.start('t2');
    await w.fails(shaped(SHAPES.startTimeout, { threadId: 't2', requestId: 'req-2', interruptionReason: 'manual-stop' }));
    expect(w.cloud.retries).toHaveLength(0);
    expect(w.cloud.moved).toEqual([]);
  });
});

describe('a person\'s or lead\'s own thread (1.1.9)', () => {
  it('is run again when its agent never started, and left to them for any other error', async () => {
    const w = await fleet();
    for (const [id, f] of [['t1', shaped(SHAPES.startTimeout)], ['t2', fail({ threadId: 't2', requestId: 'req-2', text: 'Command thread.start failed: something odd' })]] as const) {
      await w.start(id);
      w.core.setThreadPriority(id, 1);
      await w.fails(f);
    }
    expect(w.cloud.retries.map((r) => r.threadId)).toEqual(['t1']);
    expect(attempt(w.core, 'req-2').action).toBe('left');
  });
});

describe('a failure whose handling was cut off (1.1.10)', () => {
  it('is told to the parent after three minutes, once, and only while the thread is still failed', async () => {
    const w = await fleet();
    await w.start('t1');
    await w.start('t2');
    for (const [id, req] of [['t1', 'r1'], ['t2', 'r2']])
      w.db.prepare(`INSERT INTO recovery_attempts (request_id, thread_id, policy_id, attempt, failure, action, due_at, at, detail) VALUES (?, ?, 'pa', 1, 'restart', 'pending', NULL, ?, 'the app restarted during the turn')`).run(req, id, w.clock.t);
    w.cloud.status.set('t2', 'idle');
    await w.core.tick();
    expect(toParent(w)).toEqual([]);
    w.clock.advance(3 * 60_000);
    await w.core.tick();
    await w.core.tick();
    expect(toParent(w)).toEqual([expect.stringMatching(/t1.*the app restarted during the turn\. Optimus did not finish handling it/)]);
    expect(attempt(w.core, 'r1').action).toBe('escalated');
    expect(attempt(w.core, 'r2').action).toBe('superseded');
    expect(w.cloud.retries).toEqual([]);
  });
});
