import { describe, expect, it } from 'vitest';
import { reconcileLeases } from '../../src/reconciler.js';
import { updateSettings } from '../../src/settings.js';
import { activeLeases, harness, QWEN } from '../helpers.js';

async function oneRunning() {
  const h = harness();
  h.gov.enqueue(h.req({ priority: 2 }));
  await h.gov.tick();
  const t = h.room.threads[0]!;
  return { h, t };
}

const ledgerTotal = (h: ReturnType<typeof harness>) =>
  (h.db.prepare('SELECT COALESCE(SUM(tokens_used),0) AS n FROM usage_ledger').get() as { n: number }).n;

describe('reconcileLeases', () => {
  it('records token deltas, not cumulative totals', async () => {
    const { h, t } = await oneRunning();
    t.tokens = 1000;
    expect((await reconcileLeases(h.gov)).tokensRecorded).toBe(1000);
    t.tokens = 1500;
    expect((await reconcileLeases(h.gov)).tokensRecorded).toBe(500);
    expect(await reconcileLeases(h.gov)).toMatchObject({ tokensRecorded: 0 });
    expect(ledgerTotal(h)).toBe(1500);
  });

  it('resets the baseline when a counter goes backwards', async () => {
    const { h, t } = await oneRunning();
    t.tokens = 1000;
    await reconcileLeases(h.gov);
    t.tokens = 200; // counter reset (e.g. context compaction)
    await reconcileLeases(h.gov);
    t.tokens = 450;
    await reconcileLeases(h.gov);
    expect(ledgerTotal(h)).toBe(1250);
  });

  it('records the final tokens and releases when the thread reaches a terminal status', async () => {
    const { h, t } = await oneRunning();
    t.tokens = 700;
    t.status = 'Completed';
    const r = await reconcileLeases(h.gov);
    expect(r.released).toEqual([{ threadId: t.id, reason: 'thread Completed' }]);
    expect(ledgerTotal(h)).toBe(700);
    expect(activeLeases(h.db)).toHaveLength(0);
  });

  it('keeps busy and unknown statuses running and updates the heartbeat', async () => {
    const { h, t } = await oneRunning();
    t.status = 'reading the task';
    h.clock.advance(5000);
    await reconcileLeases(h.gov);
    const row = h.db.prepare('SELECT status, heartbeat_at FROM active_leases').get() as { status: string; heartbeat_at: number };
    expect(row).toEqual({ status: 'running', heartbeat_at: h.clock.now() });
  });

  it('releases a vanished thread only after the grace period', async () => {
    const { h } = await oneRunning();
    h.room.threads = [];
    let r = await reconcileLeases(h.gov);
    expect(r.missing).toHaveLength(1);
    expect(r.released).toHaveLength(0);
    h.clock.advance(29_999);
    r = await reconcileLeases(h.gov);
    expect(r.released).toHaveLength(0);
    h.clock.advance(1);
    r = await reconcileLeases(h.gov);
    expect(r.released).toEqual([{ threadId: 't1', reason: 'thread no longer listed' }]);
  });

  it('clears the missing marker when the thread comes back', async () => {
    const { h, t } = await oneRunning();
    const saved = h.room.threads;
    h.room.threads = [];
    await reconcileLeases(h.gov);
    h.room.threads = saved;
    h.clock.advance(40_000);
    await reconcileLeases(h.gov);
    h.room.threads = [];
    await reconcileLeases(h.gov);
    expect(activeLeases(h.db)).toHaveLength(1);
    expect(t.status).toBe('running');
  });

  it('releases immediately with missing_grace_ms = 0', async () => {
    const { h } = await oneRunning();
    updateSettings(h.db, { missing_grace_ms: 0 });
    h.room.threads = [];
    expect((await reconcileLeases(h.gov)).released).toHaveLength(1);
  });

  it('throws without touching leases when room-cli list fails', async () => {
    const { h } = await oneRunning();
    h.room.listFails = true;
    await expect(reconcileLeases(h.gov)).rejects.toThrow(/unreachable/);
    expect(activeLeases(h.db)).toHaveLength(1);
  });

  it('keeps counting tokens a preempted thread used before it stopped', async () => {
    const h = harness();
    for (let i = 0; i < 3; i++) {
      h.gov.enqueue(h.req({ priority: 2 }));
      await h.gov.tick();
      h.clock.advance(2000);
    }
    h.gov.enqueue(h.req({ priority: 0 }));
    h.gov.enqueue(h.req({ priority: 0 }));
    await h.gov.tick();
    const victim = h.room.threads.find((t) => t.status === 'stopped')!;
    victim.tokens = 900;
    await reconcileLeases(h.gov);
    expect(ledgerTotal(h)).toBe(900);
    const lease = h.db.prepare('SELECT status, usage_final FROM active_leases WHERE thread_id = ?').get(victim.id);
    expect(lease).toEqual({ status: 'preempted', usage_final: 1 });
    victim.tokens = 1200; // no further counting once final
    await reconcileLeases(h.gov);
    expect(ledgerTotal(h)).toBe(900);
  });

  it('uses the configured terminal statuses', async () => {
    const { h, t } = await oneRunning();
    updateSettings(h.db, { terminal_statuses: ['finished'] });
    t.status = 'idle';
    expect((await reconcileLeases(h.gov)).released).toHaveLength(0);
    t.status = 'finished';
    expect((await reconcileLeases(h.gov)).released).toHaveLength(1);
  });

  it('does nothing (and makes no room-cli call) with no live leases', async () => {
    const h = harness();
    h.room.listFails = true;
    await expect(reconcileLeases(h.gov)).resolves.toMatchObject({ checked: 0 });
  });
});

it('a released slot is reused on the next tick', async () => {
  const h = harness();
  for (let i = 0; i < 4; i++) h.gov.enqueue(h.req({ priority: 1 }));
  for (let i = 0; i < 4; i++) {
    await h.gov.tick();
    h.clock.advance(2000);
  }
  expect(h.room.running(QWEN)).toHaveLength(3);
  h.room.complete(h.room.threads[0]!.id);
  await reconcileLeases(h.gov);
  await h.gov.tick();
  expect(h.room.running(QWEN)).toHaveLength(3);
  expect(h.room.spawnCalls).toHaveLength(4);
});
