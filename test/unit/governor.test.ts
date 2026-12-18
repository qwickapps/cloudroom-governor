import { describe, expect, it } from 'vitest';
import { EnqueueError } from '../../src/governor.js';
import { upsertPolicy } from '../../src/policies.js';
import { updateSettings } from '../../src/settings.js';
import { activeLeases, harness, queued, QWEN } from '../helpers.js';

describe('enqueue', () => {
  it('queues a valid request and reports its position', () => {
    const h = harness();
    const a = h.gov.enqueue(h.req({ priority: 2 }));
    const b = h.gov.enqueue(h.req({ priority: 1 }));
    expect(a.status).toBe('queued');
    expect(a.position).toBe(1);
    expect(b.position).toBe(1); // P1 goes ahead of the P2
    expect(queued(h.db).map((q) => q.priority)).toEqual([1, 2]);
  });

  it.each([
    [{ modelId: 'nope/model' }, /no policy/],
    [{ priority: 5 }, /priority must be/],
    [{ role: 'boss' }, /role must be/],
    [{ priority: 0, role: 'worker' }, /reserved for roles director and emergency/],
    [{ projectId: '' }, /project is required/],
    [{ prompt: '  ' }, /prompt is required/],
    [{ machine: 'mars' }, /machine must be/],
  ])('rejects %o', (over, msg) => {
    const h = harness();
    expect(() => h.gov.enqueue({ ...h.req({ priority: 2 }), ...(over as object) })).toThrow(msg);
    expect(() => h.gov.enqueue({ ...h.req({ priority: 2 }), ...(over as object) })).toThrow(EnqueueError);
  });

  it('defaults provider from the policy and model from cli_model', async () => {
    const h = harness();
    upsertPolicy(h.db, { model_id: QWEN, cli_model: 'qwen4:35b' }, h.clock.now());
    h.gov.enqueue(h.req({ priority: 1 }));
    await h.gov.tick();
    expect(h.room.spawnCalls[0]).toMatchObject({ provider: 'opencode', model: 'qwen4:35b', projectId: 'proj' });
    expect(h.room.spawnCalls[0]!.title).toMatch(/^\[gov:[0-9a-f]{8}\] task 1$/);
  });

  it('cancels only queued tasks', async () => {
    const h = harness();
    const { queueId } = h.gov.enqueue(h.req({ priority: 2 }));
    expect(h.gov.cancel(queueId)).toBe(true);
    expect(h.gov.cancel(queueId)).toBe(false);
    await h.gov.tick();
    expect(h.room.spawnCalls).toHaveLength(0);
  });
});

describe('tick: caps, pacing and priority order', () => {
  it('starts one non-P0 task per pacing interval', async () => {
    const h = harness();
    for (let i = 0; i < 3; i++) h.gov.enqueue(h.req({ priority: 2 }));
    await h.gov.tick();
    expect(h.room.spawnCalls).toHaveLength(1);
    h.clock.advance(1999);
    await h.gov.tick();
    expect(h.room.spawnCalls).toHaveLength(1);
    h.clock.advance(1);
    await h.gov.tick();
    expect(h.room.spawnCalls).toHaveLength(2);
  });

  it('never runs more than max_concurrent, and keeps the reserved slot for P0', async () => {
    const h = harness();
    for (let i = 0; i < 6; i++) h.gov.enqueue(h.req({ priority: 1 }));
    for (let i = 0; i < 10; i++) {
      await h.gov.tick();
      h.clock.advance(2000);
    }
    expect(h.room.running(QWEN)).toHaveLength(3);
    expect(queued(h.db)).toHaveLength(3);
    h.gov.enqueue(h.req({ priority: 0 }));
    await h.gov.tick();
    expect(h.room.running(QWEN)).toHaveLength(4);
    expect(activeLeases(h.db).filter((l) => l.priority === 0)).toHaveLength(1);
  });

  it('dispatches higher priority first, FIFO within a tier', async () => {
    const h = harness();
    h.gov.enqueue(h.req({ priority: 3, prompt: 'loop' }));
    h.gov.enqueue(h.req({ priority: 2, prompt: 'sub-a' }));
    h.clock.advance(1);
    h.gov.enqueue(h.req({ priority: 2, prompt: 'sub-b' }));
    h.gov.enqueue(h.req({ priority: 1, prompt: 'user' }));
    for (let i = 0; i < 4; i++) {
      await h.gov.tick();
      h.clock.advance(2000);
    }
    expect(h.room.spawnCalls.map((c) => c.prompt)).toEqual(['user', 'sub-a', 'sub-b']);
  });

  it('lets several P0 tasks start in one pass, skipping pacing', async () => {
    const h = harness();
    upsertPolicy(h.db, { model_id: QWEN, reserved_slots: 2 }, h.clock.now());
    h.gov.enqueue(h.req({ priority: 0 }));
    h.gov.enqueue(h.req({ priority: 0, role: 'emergency' }));
    const r = await h.gov.tick();
    expect(r.dispatched).toHaveLength(2);
  });

  it('pacing survives a new governor instance (state is in the database)', async () => {
    const h = harness();
    h.gov.enqueue(h.req({ priority: 2 }));
    h.gov.enqueue(h.req({ priority: 2 }));
    await h.gov.tick();
    const { UsageGovernor } = await import('../../src/governor.js');
    const gov2 = new UsageGovernor(h.db, h.room, h.clock);
    await gov2.tick();
    expect(h.room.spawnCalls).toHaveLength(1);
  });

  it('skips disabled models', async () => {
    const h = harness();
    upsertPolicy(h.db, { model_id: QWEN, enabled: 0 }, h.clock.now());
    h.gov.enqueue(h.req({ priority: 1 }));
    await h.gov.tick();
    expect(h.room.spawnCalls).toHaveLength(0);
  });

  it('serializes overlapping ticks so a slot is never admitted twice', async () => {
    const h = harness();
    upsertPolicy(h.db, { model_id: QWEN, max_concurrent: 2, reserved_slots: 0, min_launch_interval_ms: 0 }, h.clock.now());
    for (let i = 0; i < 5; i++) h.gov.enqueue(h.req({ priority: 1 }));
    let open!: () => void;
    h.room.spawnGate = new Promise((r) => (open = r));
    const ticks = [h.gov.tick(), h.gov.tick(), h.gov.tick()];
    await new Promise((r) => setTimeout(r, 10));
    open();
    await Promise.all(ticks);
    expect(h.room.spawnCalls).toHaveLength(2);
    expect(h.room.peakRunning).toBe(2);
  });

  it('counts a lease while spawn is in flight', async () => {
    const h = harness();
    upsertPolicy(h.db, { model_id: QWEN, max_concurrent: 1, reserved_slots: 0 }, h.clock.now());
    h.gov.enqueue(h.req({ priority: 1 }));
    let open!: () => void;
    h.room.spawnGate = new Promise((r) => (open = r));
    const t = h.gov.tick();
    await new Promise((r) => setTimeout(r, 5));
    expect(activeLeases(h.db)).toEqual([{ priority: 1, thread_id: null, status: 'starting' }]);
    open();
    await t;
    expect(activeLeases(h.db)[0]).toMatchObject({ status: 'running', thread_id: 't1' });
  });
});

describe('tick: rolling budget', () => {
  it('pauses P3 at 55%, P2 at 70%, the shared pool at 75% and everything at 98%', async () => {
    const h = harness();
    upsertPolicy(h.db, { model_id: QWEN, min_launch_interval_ms: 0, max_concurrent: 10, reserved_slots: 1 }, h.clock.now());
    const run = async (tokens: number, priority: 0 | 1 | 2 | 3) => {
      h.db.prepare('DELETE FROM usage_ledger').run();
      h.gov.recordUsage(QWEN, 'x', 'worker', tokens);
      h.db.prepare(`UPDATE dispatch_queue SET status = 'cancelled' WHERE status = 'queued'`).run();
      h.gov.enqueue(h.req({ priority }));
      const r = await h.gov.tick();
      return r.dispatched.length;
    };
    expect(await run(1_090_000, 3)).toBe(1); // 54.5%
    expect(await run(1_100_000, 3)).toBe(0); // 55%
    expect(await run(1_100_000, 2)).toBe(1);
    expect(await run(1_400_000, 2)).toBe(0); // 70%
    expect(await run(1_400_000, 1)).toBe(1);
    expect(await run(1_500_000, 1)).toBe(0); // 75% = 1 - reserved 25%
    expect(await run(1_500_000, 0)).toBe(1);
    expect(await run(1_960_000, 0)).toBe(0); // 98%
  });

  it('only counts usage inside the rolling window', async () => {
    const h = harness();
    h.gov.recordUsage(QWEN, 'x', 'worker', 1_900_000);
    h.clock.advance(3600 * 1000 + 1);
    h.gov.enqueue(h.req({ priority: 3 }));
    const r = await h.gov.tick();
    expect(r.dispatched).toHaveLength(1);
  });
});

describe('P0 preemption', () => {
  async function saturate(h: ReturnType<typeof harness>) {
    // 3 shared slots of P2, then a P0 takes the reserved slot: model full.
    for (let i = 0; i < 3; i++) h.gov.enqueue(h.req({ priority: 2, prompt: `p2-${i}` }));
    for (let i = 0; i < 3; i++) {
      await h.gov.tick();
      h.clock.advance(2000);
    }
    h.gov.enqueue(h.req({ priority: 0, prompt: 'p0-a' }));
    await h.gov.tick();
    expect(h.room.running(QWEN)).toHaveLength(4);
  }

  it('stops the newest P2 for a waiting P0 and requeues it at the front of its tier', async () => {
    const h = harness();
    await saturate(h);
    h.clock.advance(100);
    h.gov.enqueue(h.req({ priority: 2, prompt: 'p2-late' }));
    h.gov.enqueue(h.req({ priority: 0, prompt: 'p0-b' }));
    const r = await h.gov.tick();
    expect(r.preempted).toHaveLength(1);
    const victim = h.room.byPrompt('p2-2')!;
    expect(h.room.stopCalls).toEqual([victim.id]);
    expect(r.dispatched.map((d) => d.priority)).toEqual([0]);
    expect(h.room.running(QWEN)).toHaveLength(4);
    const q = queued(h.db);
    expect(q.map((x) => x.prompt.replace(/\[RESUMED.*?\] /, 'R:'))).toEqual(['R:p2-2', 'p2-late']);
    expect(q[0]!.not_before).toBe(h.clock.now() + 5000);
    const events = h.db.prepare(`SELECT kind FROM governor_events WHERE kind = 'preempted'`).all();
    expect(events).toHaveLength(1);
  });

  it('prefers P3 victims over P2, and never preempts P0 or P1', async () => {
    const h = harness();
    upsertPolicy(h.db, { model_id: QWEN, min_launch_interval_ms: 0 }, h.clock.now());
    h.gov.enqueue(h.req({ priority: 1, prompt: 'p1' }));
    h.gov.enqueue(h.req({ priority: 3, prompt: 'p3' }));
    h.gov.enqueue(h.req({ priority: 2, prompt: 'p2' }));
    for (let i = 0; i < 3; i++) await h.gov.tick();
    h.gov.enqueue(h.req({ priority: 0, prompt: 'p0-a' }));
    h.gov.enqueue(h.req({ priority: 0, prompt: 'p0-b' }));
    await h.gov.tick();
    expect(h.room.stopCalls).toEqual([h.room.byPrompt('p3')!.id]);
    h.gov.enqueue(h.req({ priority: 0, prompt: 'p0-c' }));
    await h.gov.tick();
    expect(h.room.stopCalls).toEqual([h.room.byPrompt('p3')!.id, h.room.byPrompt('p2')!.id]);
    h.gov.enqueue(h.req({ priority: 0, prompt: 'p0-d' }));
    const r = await h.gov.tick();
    expect(r.preempted).toHaveLength(0); // only P0 and P1 left
    expect(h.room.running(QWEN).map((t) => t.req.prompt).sort()).toEqual(['p0-a', 'p0-b', 'p0-c', 'p1']);
  });

  it('does not preempt when the budget is at the hard stop', async () => {
    const h = harness();
    await saturate(h);
    h.gov.recordUsage(QWEN, 'x', 'worker', 1_990_000);
    h.gov.enqueue(h.req({ priority: 0 }));
    const r = await h.gov.tick();
    expect(r.preempted).toHaveLength(0);
    expect(h.room.stopCalls).toHaveLength(0);
  });

  it('respects preemption_enabled = false and preemptible_min_priority', async () => {
    const h = harness();
    await saturate(h);
    updateSettings(h.db, { preemption_enabled: false });
    h.gov.enqueue(h.req({ priority: 0 }));
    expect((await h.gov.tick()).preempted).toHaveLength(0);
    updateSettings(h.db, { preemption_enabled: true, preemptible_min_priority: 3 });
    expect((await h.gov.tick()).preempted).toHaveLength(0); // only P2s running
  });

  it('does not stack the resume prefix when a task is preempted twice', async () => {
    const h = harness();
    await saturate(h);
    h.gov.enqueue(h.req({ priority: 0 }));
    await h.gov.tick();
    // Let the resumed P2 back in by finishing both P0s and waiting out the delay.
    for (const t of h.room.running(QWEN).filter((x) => x.req.prompt.startsWith('task'))) h.room.complete(t.id);
    const { reconcileLeases } = await import('../../src/reconciler.js');
    await reconcileLeases(h.gov);
    h.clock.advance(6000);
    await h.gov.tick();
    const resumed = h.room.threads.find((t) => t.req.prompt.startsWith('[RESUMED') && t.status === 'running')!;
    expect(resumed).toBeDefined();
    // Preempt it again.
    h.gov.enqueue(h.req({ priority: 0 }));
    h.gov.enqueue(h.req({ priority: 0 }));
    await h.gov.tick();
    const prompts = queued(h.db).map((q) => q.prompt);
    for (const p of prompts) expect(p.match(/RESUMED AFTER P0 PREEMPTION/g)).toHaveLength(1);
  });

  it('still frees the slot when room-cli stop fails', async () => {
    const h = harness();
    await saturate(h);
    h.room.stopFails = true;
    h.gov.enqueue(h.req({ priority: 0 }));
    const r = await h.gov.tick();
    expect(r.preempted).toHaveLength(1);
    const ev = h.db.prepare(`SELECT detail FROM governor_events WHERE kind = 'preempted'`).get() as { detail: string };
    expect(ev.detail).toMatch(/stop failed/);
  });
});

describe('spawn failures', () => {
  it('backs off exponentially and gives up after max_spawn_attempts', async () => {
    const h = harness();
    updateSettings(h.db, { max_spawn_attempts: 3, spawn_backoff_ms: 1000, max_backoff_ms: 60_000 });
    upsertPolicy(h.db, { model_id: QWEN, min_launch_interval_ms: 0 }, h.clock.now());
    h.room.failNextSpawns = [{ rateLimited: false }, { rateLimited: false }, { rateLimited: false }];
    const { queueId } = h.gov.enqueue(h.req({ priority: 1 }));
    const row = () => h.db.prepare('SELECT status, attempts, not_before, last_error FROM dispatch_queue WHERE queue_id = ?').get(queueId) as { status: string; attempts: number; not_before: number; last_error: string };
    await h.gov.tick();
    expect(row()).toMatchObject({ status: 'queued', attempts: 1, not_before: h.clock.now() + 1000 });
    expect(activeLeases(h.db)).toHaveLength(0);
    h.clock.advance(1000);
    await h.gov.tick();
    expect(row()).toMatchObject({ status: 'queued', attempts: 2, not_before: h.clock.now() + 2000 });
    h.clock.advance(2000);
    await h.gov.tick();
    expect(row()).toMatchObject({ status: 'failed', attempts: 3 });
    expect(row().last_error).toMatch(/harness crashed/);
    const kinds = (h.db.prepare('SELECT kind FROM governor_events ORDER BY id').all() as { kind: string }[]).map((e) => e.kind);
    expect(kinds).toEqual(['enqueued', 'spawn_failed', 'spawn_failed', 'gave_up']);
  });

  it('uses the longer rate-limit backoff for 429s', async () => {
    const h = harness();
    h.room.failNextSpawns = [{ rateLimited: true }];
    const { queueId } = h.gov.enqueue(h.req({ priority: 1 }));
    await h.gov.tick();
    const r = h.db.prepare('SELECT not_before FROM dispatch_queue WHERE queue_id = ?').get(queueId) as { not_before: number };
    expect(r.not_before).toBe(h.clock.now() + 60_000);
  });
});

describe('crash recovery', () => {
  it('matches a starting lease to a live thread by its title tag, or re-queues it', async () => {
    const h = harness();
    const a = h.gov.enqueue(h.req({ priority: 1 }));
    const b = h.gov.enqueue(h.req({ priority: 1 }));
    // Simulate a crash mid-spawn: leases in 'starting', queue rows 'dispatching'.
    for (const q of [a.queueId, b.queueId]) {
      h.db.prepare(`UPDATE dispatch_queue SET status = 'dispatching' WHERE queue_id = ?`).run(q);
      h.db
        .prepare(`INSERT INTO active_leases (lease_id, queue_id, model_id, priority, role, project_id, provider, prompt, enqueued_at, acquired_at, heartbeat_at, status)
                  VALUES (?, ?, ?, 1, 'worker', 'proj', 'opencode', 'x', 0, 0, 0, 'starting')`)
        .run(`lease-${q}`, q, QWEN);
    }
    const { govTag } = await import('../../src/governor.js');
    const n = h.gov.recoverOrphans([{ id: 'live-1', status: 'running', title: `${govTag(a.queueId)} task`, totalTokens: 0 }]);
    expect(n).toBe(2);
    expect(activeLeases(h.db)).toEqual([{ priority: 1, thread_id: 'live-1', status: 'running' }]);
    expect(queued(h.db)).toHaveLength(1);
  });
});

describe('prune', () => {
  it('drops old events and finished rows but keeps the rolling window', () => {
    const h = harness();
    h.gov.recordUsage(QWEN, 'old', 'worker', 10);
    h.gov.event('dispatched', { model_id: QWEN });
    h.clock.advance(15 * 86_400_000);
    h.gov.recordUsage(QWEN, 'new', 'worker', 10);
    h.gov.prune();
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM usage_ledger').get()).toEqual({ n: 1 });
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM governor_events').get()).toEqual({ n: 0 });
  });
});
