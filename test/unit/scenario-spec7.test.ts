import { describe, expect, it } from 'vitest';
import { reconcileLeases } from '../../src/reconciler.js';
import { activeLeases, harness, queued, QWEN } from '../helpers.js';

/**
 * Spec Section 7, step 6: enqueue 6 tasks on local/qwen4-35b-a3b (4x P2 + 2x P0) and confirm
 *  - at most 4 threads run at once,
 *  - 1 slot stays reserved for P0,
 *  - P0 preempts P2/P3 when all 4 slots are taken.
 * The same scenario runs end to end against the real CLI and daemon in test/e2e.
 */
describe('spec 7.6: 4x P2 + 2x P0 on local qwen', () => {
  it('holds the caps, reserves the P0 slot and preempts for the second P0', async () => {
    const h = harness();
    const samples: { total: number; p2: number }[] = [];
    const sample = () => {
      const l = activeLeases(h.db);
      samples.push({ total: l.length, p2: l.filter((x) => x.priority === 2).length });
      expect(h.room.running(QWEN).length).toBeLessThanOrEqual(4);
    };

    for (let i = 0; i < 4; i++) h.gov.enqueue(h.req({ priority: 2, prompt: `p2-${i}` }));
    // Run the control loop at the daemon's 5 s cadence until the P2s settle.
    for (let i = 0; i < 4; i++) {
      await reconcileLeases(h.gov);
      await h.gov.tick();
      sample();
      h.clock.advance(5000);
    }
    // Shared pool full: 3 P2 running, the 4th waits, the reserved slot is empty.
    expect(activeLeases(h.db).map((l) => l.priority)).toEqual([2, 2, 2]);
    expect(queued(h.db).map((q) => q.priority)).toEqual([2]);

    h.gov.enqueue(h.req({ priority: 0, prompt: 'p0-a' }));
    h.gov.enqueue(h.req({ priority: 0, prompt: 'p0-b' }));
    const r = await h.gov.tick();
    sample();

    // First P0 takes the reserved slot; the second preempts the newest P2.
    expect(r.dispatched.map((d) => d.priority)).toEqual([0, 0]);
    expect(r.preempted).toHaveLength(1);
    expect(h.room.stopCalls).toEqual([h.room.byPrompt('p2-2')!.id]);
    expect(activeLeases(h.db).map((l) => l.priority).sort()).toEqual([0, 0, 2, 2]);
    const waiting = queued(h.db);
    expect(waiting).toHaveLength(2);
    expect(waiting[0]!.prompt).toMatch(/^\[RESUMED AFTER P0 PREEMPTION - previous thread t3\] p2-2$/);
    expect(waiting[1]!.prompt).toBe('p2-3');

    // Drain: finish everything as it runs and check the caps hold the whole way.
    for (let i = 0; i < 30 && (queued(h.db).length > 0 || h.room.running().length > 0); i++) {
      h.clock.advance(5000);
      for (const t of h.room.running(QWEN)) h.room.complete(t.id);
      await reconcileLeases(h.gov);
      await h.gov.tick();
      sample();
    }
    expect(queued(h.db)).toHaveLength(0);
    expect(h.room.peakByModel[QWEN]).toBe(4);
    expect(Math.max(...samples.map((s) => s.total))).toBe(4);
    expect(Math.max(...samples.map((s) => s.p2))).toBe(3); // P2 never takes the reserved slot
    // Every original task ran to completion exactly once, plus one resumed run.
    const ran = h.room.threads.filter((t) => t.status === 'completed').map((t) => t.req.prompt.replace(/^\[RESUMED.*?\] /, ''));
    expect(ran.sort()).toEqual(['p0-a', 'p0-b', 'p2-0', 'p2-1', 'p2-2', 'p2-3']);
  });
});
