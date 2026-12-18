import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeEnv, startDaemon, waitFor, type Daemon, type Env, type StatusBody } from './support.js';

const QWEN = 'local/qwen4-35b-a3b';

/**
 * Spec Section 7, step 6, end to end: the real CLI and daemon processes, with the fake
 * room-cli standing in for Cloudroom. scripts/validate-live.sh runs the same steps against a
 * real Cloudroom.
 */
describe('e2e: 4x P2 + 2x P0 on local qwen', () => {
  let e: Env;
  let d: Daemon | null = null;
  beforeEach(() => {
    e = makeEnv();
  });
  afterEach(async () => {
    await d?.stop();
    d = null;
    e.cleanup();
  });

  it('caps at 4, keeps 1 slot for P0, and preempts a P2 for the second P0', async () => {
    expect(e.cli(['init']).code).toBe(0);
    expect(e.cli(['settings', 'set', 'tick_interval_ms', '250']).code).toBe(0);
    expect(e.cli(['settings', 'set', 'missing_grace_ms', '0']).code).toBe(0);
    expect(e.cli(['settings', 'set', 'resume_delay_ms', '300']).code).toBe(0);
    expect(e.cli(['policy', 'set', QWEN, '--min-launch-interval-ms', '200']).code).toBe(0);
    d = await startDaemon(e);

    // Sample the live status the whole time and check the invariants on every sample.
    const violations: string[] = [];
    let samples = 0;
    let sampling = true;
    const sampler = (async () => {
      while (sampling) {
        try {
          const s = await d!.api<StatusBody>('/api/status');
          const m = s.models.find((x) => x.policy.model_id === QWEN)!;
          samples += 1;
          if (m.active > 4) violations.push(`active ${m.active}`);
          if (m.activeByPriority[2]! > 3) violations.push(`P2 in reserved slot: ${m.activeByPriority.join(',')}`);
        } catch {
          // daemon stopping
        }
        await new Promise((r) => setTimeout(r, 40));
      }
    })();

    for (let i = 0; i < 4; i++) {
      const r = e.cli(['enqueue', '--model', QWEN, '--priority', '2', '--role', 'worker', '--title', `p2-${i}`, '--prompt', `P2 task ${i}`, '--json']);
      expect(r.code, r.stderr).toBe(0);
      expect(JSON.parse(r.stdout)).toMatchObject({ status: 'queued' });
    }

    const status = () => d!.api<StatusBody>('/api/status');
    const qwen = (s: StatusBody) => s.models.find((x) => x.policy.model_id === QWEN)!;

    // 3 P2 run in the shared slots; the 4th waits even though a slot is free.
    await waitFor('3 P2 running', async () => qwen(await status()).activeByPriority[2] === 3);
    await new Promise((r) => setTimeout(r, 600));
    let s = await status();
    expect(qwen(s).active).toBe(3);
    expect(qwen(s).queuedByPriority[2]).toBe(1);
    expect(qwen(s).holdReason).toMatch(/shared slots full \(3\/3\); 1 reserved for P0/);
    expect(e.fakeState().threads.filter((t) => t.status === 'running')).toHaveLength(3);

    // Two P0s: the first takes the reserved slot, the second preempts the newest P2.
    for (const name of ['p0-a', 'p0-b']) {
      const r = e.cli(['enqueue', '--model', QWEN, '--priority', '0', '--role', 'director', '--title', name, '--prompt', `P0 ${name}`]);
      expect(r.code, r.stderr).toBe(0);
    }
    await waitFor('2 P0 running', async () => qwen(await status()).activeByPriority[0] === 2);
    s = await status();
    expect(qwen(s).active).toBe(4);
    expect(qwen(s).activeByPriority).toEqual([2, 0, 2, 0]);
    expect(s.totals.preemptions24h).toBe(1);
    const fake = e.fakeState();
    const stops = fake.log.filter((l) => l.op === 'stop');
    expect(stops).toHaveLength(1);
    const victim = fake.threads.find((t) => t.id === stops[0]!.id)!;
    expect(victim.title).toMatch(/p2-2$/); // newest P2
    expect(s.queue.filter((q) => q.resumed_from_thread === victim.id)).toHaveLength(1);

    // Let the work finish and drain the queue; caps must hold throughout.
    await waitFor(
      'queue drained',
      async () => {
        e.room(['fake', 'complete-all']);
        const st = await status();
        return st.totals.queued === 0 && st.totals.active === 0;
      },
      30_000,
      150,
    );
    sampling = false;
    await sampler;

    const final = e.fakeState();
    expect(violations).toEqual([]);
    expect(samples).toBeGreaterThan(10);
    expect(final.peak.byModel[QWEN]).toBe(4);
    const resumed = final.threads.find((t) => t.prompt.startsWith('[RESUMED AFTER P0 PREEMPTION'));
    expect(resumed?.prompt).toBe(`[RESUMED AFTER P0 PREEMPTION - previous thread ${victim.id}] P2 task 2`);
    expect(final.threads.map((t) => t.title?.replace(/^\[gov:\w+\] /, '')).sort()).toEqual(['p0-a', 'p0-b', 'p2-0', 'p2-1', 'p2-2', 'p2-2', 'p2-3']);
    for (const t of final.threads) expect(t.title).toMatch(/^\[gov:[0-9a-f]{8}\] /);
  });
});
