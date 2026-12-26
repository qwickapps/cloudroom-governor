// Presets whose move Cloudroom refuses (a thread with a pending or running turn answers HTTP 409) or whose queued message keeps
// asking for another model: nothing may start off the preset, nobody may be held up behind it, and eligible work starts exactly once.
// Sanitized: generic ids, no thread content.
import { describe, expect, it } from 'vitest';
import { upsertPolicy } from '../../src/core/policies.js';
import { upsertPreset } from '../../src/core/presets.js';
import { input, setup } from '../helpers.js';

const count = (w: ReturnType<typeof setup>, kind: string, thread?: string) =>
  (w.db.prepare(`SELECT COUNT(*) AS n FROM governor_events WHERE kind = ?${thread ? ' AND thread_id = ?' : ''}`).get(...(thread ? [kind, thread] : [kind])) as { n: number }).n;
const leases = (w: ReturnType<typeof setup>) => (w.db.prepare(`SELECT thread_id FROM leases`).all() as { thread_id: string }[]).map((r) => r.thread_id).sort();

async function fleet() {
  const w = setup();
  w.cloud.ready = ['claude-code'];
  w.cloud.catalog.set('claude-code', [{ model: 'claude-opus-5-6' }, { model: 'claude-haiku-5-5' }]);
  await w.core.syncProviders();
  upsertPolicy(w.db, { id: 'claude-code', min_launch_interval_ms: 2_000, max_concurrent: 6 }, w.clock.t);
  upsertPreset(w.db, { id: 'lightweight', lanes: 'claude-code:claude-haiku-5-5', mode: 'auto' }, w.clock.t);
  return w;
}
const agent = (id: string, model: string) => input(id, { providerId: 'claude-code', model, initiator: 'agent', parentThreadId: 'lead' });
const step = async (w: ReturnType<typeof setup>, ms = 6_000) => {
  w.clock.advance(ms);
};

describe('a move Cloudroom refuses (HTTP 409: the thread has a pending or running turn)', () => {
  it('never starts the message off its preset, says why, and does not retry or log every few seconds', async () => {
    const w = await fleet();
    w.cloud.failUpdate = true;
    w.cloud.failWith = 'HTTP 409: Wait until the agent finishes, then switch.';
    w.core.setThreadPreset('a', 'lightweight');
    const decisions = [];
    for (let i = 0; i < 62; i++) { // six minutes of checks, including the third refusal
      await step(w);
      decisions.push(await w.core.decide(agent('a', 'claude-opus-5-6')));
    }
    expect(leases(w)).toEqual([]); // Opus is not in Lightweight: it never ran there
    expect(decisions.every((d) => d.action === 'wait')).toBe(true);
    expect(decisions.at(-1)).toMatchObject({ reason: expect.stringMatching(/Cloudroom will not switch a thread while its turn is pending/) });
    expect(w.cloud.tried).toBe(3);
    expect(count(w, 'reroute_failed', 'a')).toBe(1);
    expect(count(w, 'reroute_stuck', 'a')).toBe(1); // and asks for a pick once
  });

  it('is not held up behind it: eligible work starts exactly once, on its own lane', async () => {
    const w = await fleet();
    w.cloud.failUpdate = true;
    w.core.setThreadPreset('a', 'lightweight');
    w.core.setThreadPreset('ok', 'lightweight');
    await step(w);
    await w.core.decide(agent('a', 'claude-opus-5-6')); // earlier, stuck
    await step(w);
    const d = await w.core.decide(agent('ok', 'claude-haiku-5-5')); // later, eligible
    expect(d.action).toBe('proceed');
    expect(leases(w)).toEqual(['ok']);
    for (let i = 0; i < 6; i++) {
      await step(w);
      await w.core.decide(agent('a', 'claude-opus-5-6'));
      await w.core.decide(agent('ok', 'claude-haiku-5-5')); // a repeated check of a running thread does not start it twice
    }
    expect(count(w, 'admitted', 'ok')).toBe(1);
    expect(leases(w)).toEqual(['ok']);
  });

  it('moves once the thread is free, and the message then starts exactly once', async () => {
    const w = await fleet();
    w.cloud.failUpdate = true;
    w.core.setThreadPreset('a', 'lightweight');
    for (let i = 0; i < 3; i++) {
      await step(w);
      await w.core.decide(agent('a', 'claude-opus-5-6'));
    }
    w.cloud.failUpdate = false; // the turn is over: Cloudroom accepts the switch
    await step(w, 300_000);
    expect((await w.core.decide(agent('a', 'claude-opus-5-6'))).action).toBe('wait'); // moved; the message is asked again
    expect(w.cloud.moved).toHaveLength(1);
    await step(w);
    expect((await w.core.decide(agent('a', 'claude-haiku-5-5'))).action).toBe('proceed');
    expect(count(w, 'admitted', 'a')).toBe(1);
  });
});

describe('a queued message that keeps asking for another model after the thread was moved', () => {
  it('does not hold up other work while it waits, and says plainly what it needs', async () => {
    const w = await fleet();
    w.core.setThreadPreset('q', 'lightweight');
    w.core.setThreadPreset('ok', 'lightweight');
    for (let i = 0; i < 8; i++) {
      await step(w);
      await w.core.decide(agent('q', 'claude-opus-5-6')); // the thread is on Haiku now; the queued message still says Opus
    }
    expect(w.cloud.moved).toHaveLength(1);
    expect(count(w, 'reroute_stuck', 'q')).toBe(1);
    const d = await w.core.decide(agent('ok', 'claude-haiku-5-5'));
    expect(d.action).toBe('proceed');
    expect(count(w, 'admitted', 'ok')).toBe(1);
    expect(leases(w)).toEqual(['ok']);
    const last = await w.core.decide(agent('q', 'claude-opus-5-6'));
    expect(last).toMatchObject({ action: 'wait', reason: expect.stringMatching(/remove it and send it again: the thread is set to .*haiku-5-5.*this queued message asks for .*opus-5-6.*Cloudroom cannot change it/) });
  });
});

describe('fairness and exactly-once starts after an unblock', () => {
  it('a thread that was stuck keeps its place when it is freed: it starts before later arrivals, once, and nobody is starved or started twice', async () => {
    const w = await fleet();
    upsertPolicy(w.db, { id: 'claude-code', min_launch_interval_ms: 0, max_concurrent: 1, reserved_slots: 0 }, w.clock.t);
    w.cloud.failUpdate = true;
    for (const id of ['a', 'b', 'c', 'd']) w.core.setThreadPreset(id, 'lightweight');
    await step(w);
    expect((await w.core.decide(agent('a', 'claude-opus-5-6'))).action).toBe('wait'); // stuck first, earliest
    await step(w);
    expect((await w.core.decide(agent('b', 'claude-haiku-5-5'))).action).toBe('proceed'); // runs
    await step(w);
    expect((await w.core.decide(agent('c', 'claude-haiku-5-5'))).action).toBe('wait'); // waits for capacity behind b
    w.cloud.failUpdate = false; // unblocked
    await step(w, 300_000);
    expect((await w.core.decide(agent('a', 'claude-opus-5-6'))).action).toBe('wait'); // moved to Haiku
    await step(w);
    expect((await w.core.decide(agent('a', 'claude-haiku-5-5'))).action).toBe('wait'); // now waits for capacity, not stuck
    expect(w.db.prepare(`SELECT stuck FROM waiters WHERE thread_id = 'a'`).get()).toMatchObject({ stuck: 0 });
    await step(w);
    expect((await w.core.decide(agent('d', 'claude-haiku-5-5'))).action).toBe('wait'); // arrives last
    await w.core.threadEnded('b', 'thread idle');
    await step(w);
    expect((await w.core.decide(agent('c', 'claude-haiku-5-5'))).action).toBe('wait'); // a was first
    expect((await w.core.decide(agent('a', 'claude-haiku-5-5'))).action).toBe('proceed');
    await w.core.threadEnded('a', 'thread idle');
    await step(w);
    expect((await w.core.decide(agent('c', 'claude-haiku-5-5'))).action).toBe('proceed'); // then c (earlier than d)
    await w.core.threadEnded('c', 'thread idle');
    await step(w);
    expect((await w.core.decide(agent('d', 'claude-haiku-5-5'))).action).toBe('proceed');
    for (const id of ['a', 'b', 'c', 'd']) expect(count(w, 'admitted', id)).toBe(1);
    expect(w.cloud.moved.map((m) => m.model)).toEqual(['claude-haiku-5-5']); // one move, never an off-preset start
  });
});

describe('recovery is not assumed: an idle thread, a pending first turn and a thread with no stored model are different', () => {
  it('an idle thread is moved once, but a message that still carries the old model stays stuck: a resend does not inherit the thread\'s model by itself', async () => {
    const w = await fleet();
    w.core.setThreadPreset('i', 'lightweight');
    expect((await w.core.decide(agent('i', 'claude-opus-5-6'))).action).toBe('wait');
    expect(w.cloud.moved).toHaveLength(1);
    for (let k = 0; k < 4; k++) {
      await step(w);
      // The resend carries the model the client remembered (the old one), not the thread's.
      expect(await w.core.decide(agent('i', 'claude-opus-5-6'))).toMatchObject({ action: 'wait' });
    }
    expect(leases(w)).toEqual([]);
    expect(count(w, 'admitted', 'i')).toBe(0);
    // Only a message that carries the preset's model starts, once.
    await step(w);
    expect((await w.core.decide(agent('i', 'claude-haiku-5-5'))).action).toBe('proceed');
    expect(count(w, 'admitted', 'i')).toBe(1);
  });

  it('a pending first turn with no stored model is held while Cloudroom refuses the switch, moves once it accepts, and starts exactly once on the new model', async () => {
    const w = await fleet();
    w.cloud.failUpdate = true;
    w.core.setThreadPreset('p', 'lightweight');
    const noModel = { ...agent('p', 'claude-opus-5-6'), model: null as string | null };
    for (let k = 0; k < 3; k++) {
      await step(w);
      expect((await w.core.decide(noModel)).action).toBe('wait');
    }
    expect(leases(w)).toEqual([]);
    w.cloud.failUpdate = false;
    await step(w, 300_000);
    expect((await w.core.decide(noModel)).action).toBe('wait'); // moved
    expect(w.cloud.moved).toHaveLength(1);
    await step(w);
    expect((await w.core.decide(agent('p', 'claude-haiku-5-5'))).action).toBe('proceed');
    expect(count(w, 'admitted', 'p')).toBe(1);
  });

  it('an explicit pick is the operator\'s own cost decision: it is never moved, and nothing here sets or overrides one', async () => {
    const w = await fleet();
    w.core.setThreadPreset('x', 'lightweight');
    const picked = { ...agent('x', 'claude-opus-5-6'), pinned: true };
    expect((await w.core.decide(picked)).action).toBe('proceed');
    expect(w.cloud.moved).toEqual([]);
  });
});

describe('a held thread whose first turn has not run (rupa, Dec 24: a move to codex every few seconds, each an HTTP 409)', () => {
  it('asks again after a minute, then less and less often, and logs the refusal once', async () => {
    const w = setup();
    w.cloud.ready = ['claude-code'];
    w.cloud.catalog.set('claude-code', [{ model: 'claude-opus-5-6' }, { model: 'claude-haiku-5-5' }]);
    await w.core.syncProviders();
    upsertPolicy(w.db, { id: 'claude-code', min_launch_interval_ms: 2_000, max_concurrent: 6 }, w.clock.t);
    // the thread sits on the second lane; the first has room, so the governor moves it there
    upsertPreset(w.db, { id: 'smart', lanes: 'claude-code:claude-haiku-5-5,claude-code:claude-opus-5-6', mode: 'auto' }, w.clock.t);
    w.cloud.failUpdate = true;
    w.cloud.failWith = 'HTTP 409: Wait until the agent finishes, then switch.';
    w.core.setThreadPreset('a', 'smart');
    for (let i = 0; i < 20; i++) {
      await step(w, 5_000); // the old 5 s rhythm, for 100 s
      await w.core.decide(agent('a', 'claude-opus-5-6'));
    }
    expect(w.cloud.tried).toBeLessThanOrEqual(2); // at the start and after a minute, not 20 times
    expect(count(w, 'reroute_failed', 'a')).toBe(1);
  });
});
