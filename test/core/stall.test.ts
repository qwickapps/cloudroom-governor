import { describe, expect, it } from 'vitest';
import type { GovernorCore } from '../../src/core/governor.js';
import { updateSettings } from '../../src/core/settings.js';
import { classifyFailure, type FailedTurn } from '../../src/core/recovery.js';
import { newWatch, observe, stallReason, type TurnActivity } from '../../src/core/stall.js';
import { input, setup, T0 } from '../helpers.js';

const MIN = 60_000;

const events = (core: GovernorCore, kind: string) =>
  core.db.prepare(`SELECT thread_id, priority, detail FROM governor_events WHERE kind = ? ORDER BY id`).all(kind) as {
    thread_id: string;
    priority: number | null;
    detail: string;
  }[];

const attempts = (core: GovernorCore) =>
  core.db.prepare(`SELECT thread_id, attempt, failure, action FROM recovery_attempts ORDER BY at, request_id`).all() as {
    thread_id: string;
    attempt: number;
    failure: string;
    action: string;
  }[];

const lease = (core: GovernorCore, id = 't1') =>
  core.db.prepare(`SELECT acquired_at, status FROM leases WHERE thread_id = ?`).get(id) as { acquired_at: number; status: string } | undefined;

const rows = (core: GovernorCore) =>
  core.db.prepare(`SELECT request_id, action, detail FROM recovery_attempts ORDER BY at, request_id`).all() as { request_id: string; action: string; detail: string }[];

const failed = (over: Partial<FailedTurn> = {}): FailedTurn => ({
  threadId: 't1',
  requestId: 'req-idle',
  category: null,
  httpStatus: null,
  inputAccepted: true,
  attemptNumber: 1,
  interruptionReason: 'provider-turn-idle',
  turnStartedBeforeBoot: false,
  ...over,
});

/** Its newest progress event was written before the turn started: nothing since. */
const quiet = (seq = 7): TurnActivity => ({ progressSeq: seq, progressAt: T0 - 1000, watchdog: null });

/** A running thread on local Qwen (a subagent by default) whose turn writes no progress. */
async function running(id = 't1', over: { parent?: string | null; origin?: string | null } = {}) {
  const ctx = setup();
  await start(ctx, id, over);
  return ctx;
}

async function start(ctx: ReturnType<typeof setup>, id: string, over: { parent?: string | null; origin?: string | null } = {}) {
  const d = await ctx.core.decide(input(id, { parentThreadId: over.parent === undefined ? 'lead' : over.parent, originPluginId: over.origin ?? null }));
  expect(d).toEqual({ action: 'proceed' });
  ctx.cloud.status.set(id, 'active');
  ctx.cloud.activity.set(id, quiet());
}

/** The stalled turn was stopped, went idle and its restart was dispatched: a new turn runs. */
async function restarted(ctx: ReturnType<typeof setup>, id = 't1') {
  ctx.cloud.status.set(id, 'idle');
  await ctx.core.threadEnded(id, 'thread idle');
  ctx.clock.advance(1000);
  expect(await ctx.core.decide(input(id, { parentThreadId: 'lead' }))).toEqual({ action: 'proceed' });
  ctx.cloud.status.set(id, 'active');
}

describe('stall detection', () => {
  it('waits for stall_after_ms with no progress, reading the thread at most once a minute', async () => {
    const { core, cloud, clock } = await running();
    clock.advance(30_000);
    await core.tick();
    expect(cloud.activityReads).toEqual([]); // too soon to read
    clock.advance(9 * MIN - 30_000);
    await core.tick();
    expect(cloud.activityReads).toEqual(['t1']);
    clock.advance(30_000);
    await core.tick();
    expect(cloud.activityReads).toEqual(['t1']); // read a minute ago
    expect(cloud.stopped).toEqual([]);
    clock.advance(30_000); // 10 min since the turn started
    await core.tick();
    expect(cloud.stopped).toEqual(['t1']);
    expect(cloud.restarts).toHaveLength(1);
    expect(events(core, 'stall_restarted')[0]!.detail).toMatch(/^no progress for 10 min; stopped it and queued restart 1 of 2$/);
  });

  it('starts the clock again on a new progress event', async () => {
    const { core, cloud, clock } = await running();
    clock.advance(5 * MIN);
    await core.tick(); // reads seq 7
    cloud.activity.set('t1', { progressSeq: 8, progressAt: T0 + 8 * MIN, watchdog: null });
    clock.advance(5 * MIN);
    await core.tick();
    expect(cloud.stopped).toEqual([]);
    clock.advance(7 * MIN); // 9 min after the progress at minute 8
    await core.tick();
    expect(cloud.stopped).toEqual([]);
    clock.advance(1 * MIN);
    await core.tick();
    expect(cloud.stopped).toEqual(['t1']);
  });

  it('counts progress after the last reading even when the event carries an older time', async () => {
    const { core, cloud, clock } = await running();
    clock.advance(9 * MIN);
    await core.tick();
    cloud.activity.set('t1', { progressSeq: 9, progressAt: T0 - 5 * MIN, watchdog: null }); // a clock behind ours
    clock.advance(2 * MIN);
    await core.tick();
    expect(cloud.stopped).toEqual([]);
  });

  it('counts token growth as progress', async () => {
    const { core, cloud, clock } = await running();
    cloud.tokens.set('t1', 0);
    clock.advance(9 * MIN);
    cloud.tokens.set('t1', 5000);
    await core.tick();
    clock.advance(2 * MIN);
    await core.tick();
    expect(cloud.stopped).toEqual([]);
  });

  it("acts on Cloudroom's idle watchdog when nothing happened after it fired", async () => {
    const { core, cloud, clock } = await running();
    cloud.activity.set('t1', { progressSeq: 7, progressAt: T0 + 30_000, watchdog: { firedAt: T0 + 3 * MIN + 30_000, lastActivitySeq: 7, thresholdMs: 3 * MIN } });
    clock.advance(4 * MIN);
    await core.tick();
    expect(cloud.stopped).toEqual(['t1']);
    expect(events(core, 'stall_restarted')[0]!.detail).toMatch(/^Cloudroom's watchdog saw no activity for \d+ min/);
  });

  it('ignores a watchdog that fired before this turn, or with progress after it', () => {
    const w = observe(newWatch(T0), { progressSeq: 7, progressAt: T0 + 1000, watchdog: null }, T0 + 2 * MIN);
    const before = { progressSeq: 7, progressAt: T0 + 1000, watchdog: { firedAt: T0 - 1, lastActivitySeq: 7, thresholdMs: MIN } };
    const progressed = { progressSeq: 9, progressAt: T0 + 1000, watchdog: { firedAt: T0 + MIN, lastActivitySeq: 7, thresholdMs: MIN } };
    expect(stallReason(w, before, T0 + 2 * MIN, 10 * MIN)).toBeNull();
    expect(stallReason(w, progressed, T0 + 2 * MIN, 10 * MIN)).toBeNull();
  });

  it('treats a turn waiting on a person or on background work as waiting, not stalled', async () => {
    const { core, cloud, clock } = await running();
    cloud.waitingOn.set('t1', 'a question or approval waiting for a person');
    clock.advance(10 * MIN);
    await core.tick();
    expect(cloud.stopped).toEqual([]);
    cloud.waitingOn.delete('t1');
    clock.advance(9 * MIN); // the clock started again when it was last seen waiting
    await core.tick();
    expect(cloud.stopped).toEqual([]);
    clock.advance(1 * MIN);
    await core.tick();
    expect(cloud.stopped).toEqual(['t1']);
  });

  it('does nothing when stall recovery is off', async () => {
    const { core, cloud, clock, db } = await running();
    updateSettings(db, { stall_enabled: false });
    clock.advance(30 * MIN);
    await core.tick();
    expect(cloud.activityReads).toEqual([]);
    expect(cloud.stopped).toEqual([]);
    expect(attempts(core)).toEqual([]);
  });

  it('honours stall_after_ms', async () => {
    const { core, cloud, clock, db } = await running();
    updateSettings(db, { stall_after_ms: 20 * MIN });
    clock.advance(15 * MIN);
    await core.tick();
    expect(cloud.stopped).toEqual([]);
    clock.advance(5 * MIN);
    await core.tick();
    expect(cloud.stopped).toEqual(['t1']);
  });
});

describe('stall restart', () => {
  it("stops the turn and queues it again now, restating the thread's goal", async () => {
    const { core, cloud, clock } = await running();
    cloud.goals.set('t1', 'Ship the parser fix\nand open a PR');
    clock.advance(10 * MIN);
    await core.tick();
    expect(cloud.restarts).toEqual([
      { threadId: 't1', turnRequestId: 'req-t1', sendAt: clock.t, reason: 'Optimus: restart 1 of 2 after no progress for 10 min; goal: Ship the parser fix and open a PR' },
    ]);
    expect(events(core, 'stall_restarted')).toEqual([
      { thread_id: 't1', priority: 2, detail: 'no progress for 10 min; stopped it and queued restart 1 of 2, restating its goal' },
    ]);
    expect(attempts(core)).toEqual([{ thread_id: 't1', attempt: 1, failure: 'stall', action: 'restart' }]);
  });

  it('handles a stalled turn once', async () => {
    const { core, cloud, clock } = await running();
    clock.advance(10 * MIN);
    await core.tick();
    cloud.status.set('t1', 'active'); // say the stop is slow to show
    clock.advance(2 * MIN);
    await core.tick();
    expect(cloud.stopped).toEqual(['t1']);
    expect(cloud.restarts).toHaveLength(1);
  });

  it('tells the parent once at the restart limit when there is no preset to move to', async () => {
    const ctx = await running();
    const { core, cloud, clock } = ctx;
    cloud.parents.set('t1', 'lead');
    clock.advance(10 * MIN);
    await core.tick();
    await restarted(ctx);
    clock.advance(10 * MIN);
    await core.tick();
    expect(cloud.restarts.map((r) => r.reason)).toEqual([expect.stringContaining('restart 1 of 2'), expect.stringContaining('restart 2 of 2')]);
    await restarted(ctx);
    clock.advance(10 * MIN);
    await core.tick();
    expect(cloud.stopped).toEqual(['t1', 't1']); // the third stalled turn is left running
    expect(cloud.restarts).toHaveLength(2);
    expect(events(core, 'stall_escalated')).toEqual([
      { thread_id: 't1', priority: 2, detail: 'not restarted: 2 restarts in the last 24 h (limit 2); no progress for 10 min' },
    ]);
    clock.advance(5 * MIN);
    await core.tick();
    expect(events(core, 'stall_escalated')).toHaveLength(1); // once per turn
    expect(cloud.sent).toEqual([{ threadId: 'lead', text: expect.stringContaining('2 restarts') }]);
    expect(attempts(core).map((a) => a.action)).toEqual(['restart', 'restart', 'escalated']);
  });

  it('counts restarts over the last 24 hours only', async () => {
    const ctx = await running();
    const { core, cloud, clock, db } = ctx;
    updateSettings(db, { stall_max_restarts: 1 });
    clock.advance(10 * MIN);
    await core.tick();
    await restarted(ctx);
    clock.advance(25 * 60 * MIN);
    await core.tick();
    expect(cloud.restarts).toHaveLength(2);
  });

  it('only detects with stall_max_restarts 0', async () => {
    const { core, cloud, clock, db } = await running();
    updateSettings(db, { stall_max_restarts: 0 });
    clock.advance(10 * MIN);
    await core.tick();
    expect(cloud.stopped).toEqual([]);
    expect(events(core, 'stall_escalated')[0]!.detail).toMatch(/0 restarts in the last 24 h \(limit 0\)/);
  });

  it('stops a retry and restart storm: past the hourly limit per policy, stalls go to a person', async () => {
    const ctx = await running('t1');
    const { core, cloud, clock, db } = ctx;
    clock.advance(2000); // the launch interval
    await start(ctx, 't2');
    updateSettings(db, { recovery_storm_limit: 1 });
    clock.advance(11 * MIN);
    await core.tick();
    expect(cloud.restarts.map((r) => r.threadId)).toEqual(['t1']);
    expect(events(core, 'stall_escalated')).toEqual([
      { thread_id: 't2', priority: 2, detail: 'not restarted: 1 retries and restarts on local-qwen in the last hour (limit 1); no progress for 11 min' },
    ]);
  });

  it('asks again when the stop fails, and leaves it for a person when it fails twice', async () => {
    const { core, cloud, clock } = await running();
    cloud.failStop = true;
    clock.advance(10 * MIN);
    await core.tick();
    expect(cloud.restarts).toEqual([]);
    expect(events(core, 'stop_failed')[0]!.detail).toBe('stalled (no progress for 10 min): stop refused; will try again');
    expect(attempts(core)[0]!.action).toBe('stop_failed');
    clock.advance(1 * MIN);
    await core.tick();
    expect(cloud.stopped).toEqual(['t1', 't1']);
    expect(cloud.restarts).toEqual([]);
    expect(events(core, 'stall_escalated')[0]!.detail).toBe('stopping it failed twice (stop refused); no progress for 11 min');
  });

  it('restarts once a stop that failed works on the next check', async () => {
    const { core, cloud, clock } = await running();
    cloud.failStop = true;
    clock.advance(10 * MIN);
    await core.tick();
    cloud.failStop = false;
    clock.advance(1 * MIN);
    await core.tick();
    expect(cloud.restarts).toHaveLength(1);
    expect(attempts(core)).toEqual([{ thread_id: 't1', attempt: 1, failure: 'stall', action: 'restart' }]);
  });

  it('sends a message to carry on when Cloudroom will not queue the turn again', async () => {
    const { core, cloud, clock } = await running();
    cloud.failRestart = true;
    cloud.goals.set('t1', 'Ship the parser fix');
    clock.advance(10 * MIN);
    await core.tick();
    expect(cloud.sent).toEqual([
      {
        threadId: 't1',
        text: 'The usage governor stopped your last turn: no progress for 10 min. Carry on with your task from where you stopped (your goal: Ship the parser fix); check your last steps before redoing anything.',
      },
    ]);
    expect(events(core, 'stall_restarted')[0]!.detail).toMatch(/queued restart 1 of 2 as a message, restating its goal/);
  });

  it('leaves it for a person when neither the restart nor the message can be queued', async () => {
    const { core, cloud, clock } = await running();
    cloud.failRestart = true;
    cloud.failSend = true;
    clock.advance(10 * MIN);
    await core.tick();
    expect(events(core, 'stall_escalated')[0]!.detail).toBe("stopped, but the restart couldn't be queued (turn not retryable; send refused); no progress for 10 min");
  });
});

describe('thread gone or finished', () => {
  it('leaves a thread that is gone alone', async () => {
    const { core, cloud, clock } = await running();
    cloud.status.set('t1', null);
    clock.advance(10 * MIN);
    await core.tick();
    expect(cloud.activityReads).toEqual([]);
    expect(cloud.stopped).toEqual([]);
  });

  it('leaves a turn that finished by itself just before the stop', async () => {
    const { core, cloud, clock } = await running();
    let reads = 0;
    cloud.threadStatus = async () => (++reads === 1 ? 'active' : 'idle');
    clock.advance(10 * MIN);
    await core.tick();
    expect(reads).toBe(2);
    expect(cloud.stopped).toEqual([]);
    expect(attempts(core)).toEqual([]);
  });

  it('skips a thread whose events cannot be read, and tries again next minute', async () => {
    const { core, cloud, clock } = await running();
    cloud.failActivity = true;
    clock.advance(10 * MIN);
    await core.tick();
    expect(cloud.stopped).toEqual([]);
    cloud.failActivity = false;
    clock.advance(1 * MIN);
    await core.tick();
    expect(cloud.stopped).toEqual(['t1']);
  });

  it('does not check a turn being stopped for a P0', async () => {
    const { core, cloud, clock, db } = await running();
    db.prepare(`UPDATE leases SET status = 'preempting', preempt_requested_at = ? WHERE thread_id = 't1'`).run(clock.t);
    clock.advance(10 * MIN);
    await core.tick();
    expect(cloud.activityReads).toEqual([]);
  });
});

describe('the Director', () => {
  it('is restarted, with a director_stalled event for the dashboard', async () => {
    const { core, cloud, clock } = await running('boss', { parent: null, origin: 'director' });
    expect(core.threadPriority('boss')).toBe(0);
    clock.advance(10 * MIN);
    await core.tick();
    expect(cloud.restarts.map((r) => r.threadId)).toEqual(['boss']);
    expect(events(core, 'director_stalled')).toEqual([{ thread_id: 'boss', priority: 0, detail: 'no progress for 10 min' }]);
  });

  it("is restarted while a person's own (P1) thread is left for them", async () => {
    const ctx = await running('boss', { parent: null, origin: 'director' });
    const { core, cloud, clock } = ctx;
    clock.advance(2000); // the launch interval
    await start(ctx, 'mine', { parent: null });
    expect(core.threadPriority('mine')).toBe(1);
    clock.advance(11 * MIN);
    await core.tick();
    expect(cloud.stopped).toEqual(['boss']);
    expect(events(core, 'stall_escalated')).toEqual([]);
    expect(attempts(core).find((a) => a.thread_id === 'mine')?.action).toBe('left');
    clock.advance(5 * MIN);
    await core.tick();
    expect(cloud.stopped).toEqual(['boss']);
  });

  it("restarts a person's own thread when recovery_retry_interactive is on", async () => {
    const { core, cloud, clock, db } = await running('mine', { parent: null });
    updateSettings(db, { recovery_retry_interactive: true });
    clock.advance(10 * MIN);
    await core.tick();
    expect(cloud.stopped).toEqual(['mine']);
    expect(events(core, 'director_stalled')).toEqual([]);
  });

  it('gets director_stalled and stall_escalated past the cap', async () => {
    const { core, cloud, clock, db } = await running('boss', { parent: null, origin: 'director' });
    updateSettings(db, { stall_max_restarts: 0 });
    clock.advance(10 * MIN);
    await core.tick();
    expect(cloud.stopped).toEqual([]);
    expect(events(core, 'director_stalled')).toHaveLength(1);
    expect(events(core, 'stall_escalated')[0]).toMatchObject({ thread_id: 'boss', priority: 0 });
  });
});

describe('the slot of a stalled turn', () => {
  it('is freed at the stop, so the restart goes through admission and gets its own lease and stall check (restart dispatched before the idle)', async () => {
    const ctx = await running();
    const { core, cloud, clock } = ctx;
    const first = lease(core)!.acquired_at;
    let dispatched: unknown = null;
    cloud.onRestart = async (id) => {
      // Cloudroom dispatches the queued restart before the stopped turn's idle reaches the plugin.
      expect(lease(core, id)).toBeUndefined(); // released before the retry was queued
      clock.advance(1000);
      dispatched = await core.decide(input(id, { parentThreadId: 'lead' }));
      cloud.status.set(id, 'active');
    };
    clock.advance(10 * MIN);
    await core.tick();
    expect(dispatched).toEqual({ action: 'proceed' });
    const second = lease(core)!.acquired_at;
    expect(second).toBeGreaterThan(first);
    expect(events(core, 'admitted')).toHaveLength(2); // the restart was admitted, not waved through
    expect(events(core, 'released').map((e) => e.detail)).toEqual(['stalled; stopped to restart (no progress for 10 min)']);

    // The stopped turn's idle arrives late: it must not free the restarted turn's slot.
    await core.threadEnded('t1', 'thread idle');
    expect(lease(core)).toEqual({ acquired_at: second, status: 'running' });

    // The restarted turn is watched like any other: it stalls too, and the cap counts both.
    cloud.onRestart = null;
    clock.advance(10 * MIN);
    await core.tick();
    expect(cloud.stopped).toEqual(['t1', 't1']);
    expect(cloud.restarts.map((r) => r.reason)).toEqual([expect.stringContaining('restart 1 of 2'), expect.stringContaining('restart 2 of 2')]);
  });

  it("is not freed twice when the stopped turn's idle comes before the restart, and the restarted turn's own end frees it", async () => {
    const { core, cloud, clock } = await running();
    clock.advance(10 * MIN);
    await core.tick();
    expect(lease(core)).toBeUndefined();
    cloud.status.set('t1', 'idle');
    await core.threadEnded('t1', 'thread idle'); // the stopped turn's idle: nothing to free
    expect(events(core, 'released')).toHaveLength(1);
    clock.advance(1000);
    expect(await core.decide(input('t1', { parentThreadId: 'lead' }))).toEqual({ action: 'proceed' });
    cloud.status.set('t1', 'active');
    expect(lease(core)?.status).toBe('running');
    await core.threadEnded('t1', 'thread idle'); // the restarted turn finished
    expect(lease(core)).toBeUndefined();
    expect(events(core, 'released')).toHaveLength(2);
  });

  it('frees the slot of a thread that is archived after the stop', async () => {
    const { core, cloud, clock } = await running();
    cloud.onRestart = async (id) => {
      clock.advance(1000);
      await core.decide(input(id, { parentThreadId: 'lead' }));
    };
    clock.advance(10 * MIN);
    await core.tick();
    expect(lease(core)?.status).toBe('running');
    await core.threadEnded('t1', 'thread archived', { gone: true });
    expect(lease(core)).toBeUndefined();
  });

  it('does not learn turn length from a stalled turn', async () => {
    const { core, clock, db } = await running();
    clock.advance(10 * MIN);
    await core.tick();
    expect(db.prepare(`SELECT avg_turn_ms FROM model_state WHERE policy_id = 'local-qwen'`).get()).toMatchObject({ avg_turn_ms: null });
  });
});

describe('long steps', () => {
  const open = (over: Partial<TurnActivity> = {}): TurnActivity => ({ ...quiet(), openItem: { id: 'cmd-1', kind: 'commandExecution', startedAt: T0 + 1000 }, ...over });

  it('treats a turn with a tool call or command still open as waiting until stall_open_item_ms', async () => {
    const { core, cloud, clock } = await running();
    cloud.activity.set('t1', open());
    clock.advance(10 * MIN);
    await core.tick();
    expect(cloud.stopped).toEqual([]);
    clock.advance(49 * MIN);
    await core.tick();
    expect(cloud.stopped).toEqual([]);
    clock.advance(1 * MIN); // an hour with the command open and nothing else
    await core.tick();
    expect(cloud.stopped).toEqual(['t1']);
    expect(events(core, 'stall_restarted')[0]!.detail).toMatch(/^no progress for 60 min while a command ran; stopped it/);
  });

  it('honours stall_open_item_ms, and never uses a limit shorter than stall_after_ms', () => {
    const w = newWatch(T0);
    expect(stallReason(w, open(), T0 + 20 * MIN, 10 * MIN, 20 * MIN)).toBe('no progress for 20 min while a command ran');
    expect(stallReason(w, open(), T0 + 19 * MIN, 10 * MIN, 20 * MIN)).toBeNull();
    expect(stallReason(w, open(), T0 + 9 * MIN, 10 * MIN, 5 * MIN)).toBeNull();
    expect(stallReason(w, open({ openItem: { id: 'x', kind: 'toolCall', startedAt: null } }), T0 + 10 * MIN, 10 * MIN, 5 * MIN)).toBe(
      'no progress for 10 min while a tool call ran',
    );
  });

  it("ignores Cloudroom's watchdog while a step is open", () => {
    const w = observe(newWatch(T0), quiet(), T0 + MIN);
    const a = open({ watchdog: { firedAt: T0 + 5 * MIN, lastActivitySeq: 7, thresholdMs: 3 * MIN } });
    expect(stallReason(w, a, T0 + 6 * MIN, 10 * MIN, 60 * MIN)).toBeNull();
  });

  it('counts a step that completed: the turn is quiet again', async () => {
    const { core, cloud, clock } = await running();
    cloud.activity.set('t1', open());
    clock.advance(5 * MIN);
    await core.tick();
    cloud.activity.set('t1', { progressSeq: 9, progressAt: T0 + 5 * MIN, watchdog: null, openItem: null });
    clock.advance(1 * MIN);
    await core.tick();
    clock.advance(9 * MIN); // 10 min after the step finished, at minute 5
    await core.tick();
    expect(cloud.stopped).toEqual(['t1']);
  });
});

describe('which turn is restarted', () => {
  it("asks Cloudroom to re-run the stalled turn's own request and records it", async () => {
    const { core, cloud, clock } = await running();
    cloud.turnRequests.set('t1', 'req-42');
    clock.advance(10 * MIN);
    await core.tick();
    expect(cloud.restarts[0]).toMatchObject({ threadId: 't1', turnRequestId: 'req-42' });
    expect(rows(core)[0]!.detail).toBe('no progress for 10 min; stopped it and queued restart 1 of 2; turn req-42');
    expect(events(core, 'stall_restarted')[0]!.detail).toBe('no progress for 10 min; stopped it and queued restart 1 of 2');
  });

  it('records the turn Cloudroom queued when it differs from the one asked for', async () => {
    const { core, cloud, clock } = await running();
    cloud.restartAnswer = 'req-chain-start';
    clock.advance(10 * MIN);
    await core.tick();
    expect(rows(core)[0]!.detail).toMatch(/; turn req-t1, queued by Cloudroom as req-chain-start$/);
  });

  it("falls back to Cloudroom's pick when the request id can't be read, and says so", async () => {
    const { core, cloud, clock } = await running();
    cloud.failTurnRequest = true;
    clock.advance(10 * MIN);
    await core.tick();
    expect(cloud.restarts[0]).toMatchObject({ threadId: 't1', turnRequestId: null });
    expect(rows(core)[0]!.detail).toMatch(/; its turn request couldn't be read, so Cloudroom picked turn req-picked$/);
    expect(events(core, 'stall_restarted')[0]!.detail).toMatch(/\(its turn request couldn't be read, so Cloudroom picked turn req-picked\)$/);
  });

  it('falls back the same way when the thread has no turn request', async () => {
    const { core, cloud, clock } = await running();
    cloud.turnRequests.set('t1', null);
    cloud.restartAnswer = null;
    clock.advance(10 * MIN);
    await core.tick();
    expect(cloud.restarts[0]!.turnRequestId).toBeNull();
    expect(rows(core)[0]!.detail).toMatch(/Cloudroom picked turn \(not reported\)$/);
  });
});

describe("Cloudroom's watchdog", () => {
  it('is stale once the governor saw progress after it fired', () => {
    // Token growth at minute 4 is newer than the watchdog that fired at minute 3.
    const w = { ...observe(newWatch(T0), quiet(), T0 + MIN), lastProgressAt: T0 + 4 * MIN };
    const a: TurnActivity = { progressSeq: 7, progressAt: T0 - 1000, watchdog: { firedAt: T0 + 3 * MIN, lastActivitySeq: 7, thresholdMs: 3 * MIN } };
    expect(stallReason(w, a, T0 + 5 * MIN, 10 * MIN)).toBeNull();
    expect(stallReason({ ...w, lastProgressAt: T0 + 2 * MIN }, a, T0 + 5 * MIN, 10 * MIN)).toMatch(/^Cloudroom's watchdog saw no activity/);
  });

  it('a stall the governor already restarted is not retried again when Cloudroom also stopped it for idling', async () => {
    const { core, cloud, clock } = await running();
    clock.advance(10 * MIN);
    await core.tick();
    expect(cloud.restarts).toHaveLength(1);
    clock.advance(2 * MIN);
    await core.turnFailed(failed());
    expect(cloud.retries).toEqual([]);
    expect(rows(core).map((r) => r.action)).toEqual(['restart']);
  });

  it("Cloudroom's own idle stop is otherwise retried as a stall", async () => {
    const { core, cloud, clock } = await running();
    cloud.status.set('t1', 'error');
    clock.advance(1000);
    await core.turnFailed(failed());
    expect(cloud.retries.map((r) => r.turnRequestId)).toEqual(['req-idle']);
    expect(attempts(core)).toEqual([{ thread_id: 't1', attempt: 1, failure: 'stall', action: 'retry' }]);
    expect(classifyFailure(failed())).toMatchObject({ cls: 'stall', retry: true });
  });

  it('and so is one long after the last stall restart', async () => {
    const { core, cloud, clock } = await running();
    clock.advance(10 * MIN);
    await core.tick();
    cloud.status.set('t1', 'error');
    clock.advance(6 * MIN);
    await core.turnFailed(failed());
    expect(cloud.retries).toHaveLength(1);
  });
});

describe('loose ends', () => {
  it('handles a stall left pending for minutes again, like a stop that failed', async () => {
    const { core, cloud, clock, db } = await running();
    clock.advance(10 * MIN);
    // The plugin stopped right after claiming this turn.
    db.prepare(
      `INSERT INTO recovery_attempts (request_id, thread_id, policy_id, attempt, failure, action, due_at, at, detail)
       VALUES (?, 't1', 'local-qwen', 0, 'stall', 'pending', NULL, ?, 'no progress for 10 min')`,
    ).run(`stall:t1:${T0}`, clock.t);
    await core.tick();
    expect(cloud.stopped).toEqual([]); // still being handled
    clock.advance(5 * MIN);
    await core.tick();
    expect(cloud.stopped).toEqual(['t1']);
    expect(attempts(core).map((a) => a.action)).toEqual(['restart']);
  });

  it('escalates a stale pending stall whose stop fails', async () => {
    const { core, cloud, clock, db } = await running();
    cloud.failStop = true;
    clock.advance(10 * MIN);
    db.prepare(
      `INSERT INTO recovery_attempts (request_id, thread_id, policy_id, attempt, failure, action, due_at, at, detail)
       VALUES (?, 't1', 'local-qwen', 0, 'stall', 'pending', NULL, ?, 'no progress for 10 min')`,
    ).run(`stall:t1:${T0}`, clock.t - 6 * MIN);
    await core.tick();
    expect(events(core, 'stall_escalated')[0]!.detail).toMatch(/^stopping it failed twice \(stop refused\)/);
  });

  it("shows a person's own stalled thread on the dashboard with stall_left", async () => {
    const { core, cloud, clock } = await running('mine', { parent: null });
    clock.advance(10 * MIN);
    await core.tick();
    expect(cloud.stopped).toEqual([]);
    expect(events(core, 'stall_left')).toEqual([{ thread_id: 'mine', priority: 1, detail: "no progress for 10 min; a person's thread, left for them" }]);
    clock.advance(5 * MIN);
    await core.tick();
    expect(events(core, 'stall_left')).toHaveLength(1);
  });
});

describe('a stop is not a failure', () => {
  it("doesn't retry a turn that was stopped on purpose", async () => {
    const { core, cloud, clock } = await running();
    cloud.status.set('t1', 'error');
    clock.advance(1000);
    await core.turnFailed({
      threadId: 't1',
      requestId: 'req-stopped',
      category: null,
      httpStatus: null,
      inputAccepted: true,
      attemptNumber: 1,
      interruptionReason: 'manual-stop',
      turnStartedBeforeBoot: false,
    });
    expect(cloud.retries).toEqual([]);
    expect(attempts(core)).toEqual([]);
  });
});
