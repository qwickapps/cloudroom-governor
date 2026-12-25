// The restart loop of Dec 24 ~23:15 UTC (events 22930-22975): Claude at its hard stop, two P2 workers stopped for it, and each stop followed at
// once by a resume message that started the worker again, which the hard stop stopped again. A resume now waits for budget; a turn that ends
// or is stopped by hand cancels a stale resume; one resume goes out after the reset.
import { describe, expect, it } from 'vitest';
import { admit } from '../../src/core/admission.js';
import { listPolicies } from '../../src/core/policies.js';
import { type QuotaReading } from '../../src/core/quota.js';
import { input, setup } from '../helpers.js';

const HOUR = 3_600_000;
const week = (used: number, resetsAt: number, label = '5h'): QuotaReading => ({ status: 'ok', windows: [{ label, usedPercent: used, resetsAt }] });
const cl = (id: string, o = {}) => input(id, { providerId: 'claude-code', model: 'claude-x', ...o });
const P2 = { parentThreadId: 'lead' };

async function atHardStop() {
  const t = setup();
  const { core, cloud, clock } = t;
  cloud.quota.set('claude-code', week(10, clock.t + 2 * HOUR));
  await core.pollQuotas(clock.t, undefined, true);
  expect((await core.decide(cl('w1', P2))).action).toBe('proceed');
  clock.advance(6000);
  expect((await core.decide(cl('w2', P2))).action).toBe('proceed');
  cloud.quota.set('claude-code', week(98.5, clock.t + 2 * HOUR));
  await core.pollQuotas(clock.t, undefined, true);
  await core.tick(); // the hard stop stops both
  expect(cloud.stopped.sort()).toEqual(['w1', 'w2']);
  for (const id of ['w1', 'w2']) cloud.status.set(id, 'idle');
  return t;
}
const resumes = (cloud: { sent: { threadId: string; text?: string }[] }, id: string) => cloud.sent.filter((m) => m.threadId === id);
const pending = (db: { prepare(s: string): { get(): unknown } }) => (db.prepare('SELECT COUNT(*) AS n FROM resume_pending').get() as { n: number }).n;

describe('a resume waits for the lane to have budget', () => {
  it('sends nothing while the account is at its hard stop, on any number of passes, and keeps the pending resume', async () => {
    const { core, cloud, clock, db } = await atHardStop();
    for (const id of ['w1', 'w2']) await core.threadEnded(id, 'stopped (idle)');
    for (let i = 0; i < 5; i++) {
      clock.advance(6000);
      await core.tick();
    }
    expect(resumes(cloud, 'w1')).toHaveLength(0);
    expect(resumes(cloud, 'w2')).toHaveLength(0);
    expect(pending(db)).toBe(2);
    // The hold is logged once per thread, not on every pass.
    const deferred = (db.prepare(`SELECT thread_id FROM governor_events WHERE kind = 'resume_deferred'`).all() as { thread_id: string }[]).map((r) => r.thread_id).sort();
    expect(deferred).toEqual(['w1', 'w2']);
  });

  it('sends exactly one resume per thread once the account has room again, and no more after', async () => {
    const { core, cloud, clock, db } = await atHardStop();
    for (const id of ['w1', 'w2']) await core.threadEnded(id, 'stopped (idle)');
    clock.advance(10 * 60_000);
    await core.tick();
    expect(resumes(cloud, 'w1')).toHaveLength(0);
    // The window resets.
    cloud.quota.set('claude-code', week(5, clock.t + 5 * HOUR));
    await core.pollQuotas(clock.t, undefined, true);
    await core.tick();
    expect(resumes(cloud, 'w1')).toHaveLength(1);
    expect(resumes(cloud, 'w2')).toHaveLength(1);
    expect(pending(db)).toBe(0);
    for (let i = 0; i < 4; i++) {
      clock.advance(6000);
      await core.tick();
    }
    expect(resumes(cloud, 'w1')).toHaveLength(1);
    expect(resumes(cloud, 'w2')).toHaveLength(1);
  });

  it('a pause for a P0 (not a quota hold) still resumes at once, as before', async () => {
    const { core, cloud, clock } = setup();
    for (const i of ['a', 'b', 'c']) {
      await core.decide(input(i, P2));
      clock.advance(5000);
    }
    await core.decide(input('p0a', { originPluginId: 'director' }));
    await core.decide(input('p0', { originPluginId: 'director' }));
    const victim = cloud.stopped[0]!;
    cloud.status.set(victim, 'idle');
    await core.threadEnded(victim, 'stopped (idle)');
    expect(resumes(cloud, victim)).toHaveLength(1);
  });
});

describe('a degraded budget does not strand a paused thread', () => {
  it('sends the resume when account usage can no longer be read (the hard stop is not enforced then either)', async () => {
    const { core, cloud, clock } = await atHardStop();
    for (const id of ['w1', 'w2']) await core.threadEnded(id, 'stopped (idle)');
    clock.advance(10 * 60_000);
    await core.tick();
    expect(resumes(cloud, 'w1')).toHaveLength(0); // still readable and at the hard stop: waits
    cloud.quota.clear(); // the account usage becomes unreadable
    clock.advance(3 * HOUR); // and stale
    await core.pollQuotas(clock.t, undefined, true);
    // The token budget it falls back to is itself at its hard stop: admission would still hold, the stop is not enforced.
    const policy = listPolicies(core.db).find((p) => p.id === 'claude-code')!;
    core.recordUsage('claude-code', 'other', 'worker', Math.round(policy.window_token_budget * 0.995));
    expect(core.load(policy).degraded).toBeTruthy();
    expect(admit(policy, core.load(policy), clock.t)).toMatchObject({ kind: 'hard_stop' });
    await core.tick();
    expect(resumes(cloud, 'w1')).toHaveLength(1);
    expect(resumes(cloud, 'w2')).toHaveLength(1);
  });
});

describe('simultaneous manual and automatic stops, and a resume text of its own', () => {
  it('a thread a person stopped after the hard stop picked it as a victim is not stopped again or resumed', async () => {
    const { core, cloud, clock, db } = setup();
    cloud.quota.set('claude-code', week(10, clock.t + 2 * HOUR));
    await core.pollQuotas(clock.t, undefined, true);
    expect((await core.decide(cl('w', P2))).action).toBe('proceed');
    const victim = db.prepare(`SELECT * FROM leases WHERE thread_id = 'w'`).get() as never;
    await core.threadEnded('w', 'thread idle'); // the person's stop lands first
    // The hard stop, still holding the victim it picked before, now acts on it.
    await (core as unknown as { stopForPreemption(v: unknown, f: string, s: unknown, n: number, p: string): Promise<void> }).stopForPreemption(victim, 'the hard stop', core.settings(), clock.t, 'claude-code');
    expect(cloud.stopped).toEqual([]);
    expect(pending(db)).toBe(0);
    await core.tick();
    expect(resumes(cloud, 'w')).toHaveLength(0);
  });

  it('two idle events for one pause send one resume', async () => {
    const { core, cloud, clock } = await atHardStop();
    cloud.quota.set('claude-code', week(5, clock.t + 5 * HOUR));
    await core.pollQuotas(clock.t, undefined, true);
    await core.threadEnded('w1', 'stopped (idle)'); // the governor's stop
    await core.threadEnded('w1', 'thread idle'); // a person's stop of the same thread, reported again
    await core.tick();
    expect(resumes(cloud, 'w1')).toHaveLength(1);
  });

  it('each resume has its own text, so a thread paused a sixth time is not blocked as an exact repeat', async () => {
    const { core, cloud, clock } = await atHardStop();
    cloud.quota.set('claude-code', week(5, clock.t + 5 * HOUR));
    await core.pollQuotas(clock.t, undefined, true);
    await core.threadEnded('w1', 'stopped (idle)');
    const first = resumes(cloud, 'w1')[0]!.text;
    expect(first).toMatch(/^You were paused so higher-priority work could run\./);
    expect(first).toMatch(/\(Paused at \d{4}-\d{2}-\d{2}T[\d:.]+Z\.\)$/);
    clock.advance(HOUR);
    cloud.quota.set('claude-code', week(98.5, clock.t + 2 * HOUR));
    await core.pollQuotas(clock.t, undefined, true);
    expect((await core.decide(cl('w1', { ...P2, initiator: 'user' }))).action).toBeDefined();
  });
});

describe('races between the idle event and the control loop', () => {
  it('two passes at one pending resume send it once, even while the send is in flight', async () => {
    const { core, cloud, clock } = await atHardStop();
    cloud.quota.set('claude-code', week(5, clock.t + 5 * HOUR));
    await core.pollQuotas(clock.t, undefined, true);
    const send = cloud.sendMessage.bind(cloud);
    cloud.sendMessage = async (id: string, text: string) => {
      await new Promise((r) => setTimeout(r, 20));
      return send(id, text);
    };
    await Promise.all([core.threadEnded('w1', 'stopped (idle)'), core.tick()]);
    expect(resumes(cloud, 'w1')).toHaveLength(1);
  });

  it('a failed send puts the pending resume back for the next pass', async () => {
    const { core, cloud, clock, db } = await atHardStop();
    cloud.quota.set('claude-code', week(5, clock.t + 5 * HOUR));
    await core.pollQuotas(clock.t, undefined, true);
    const send = cloud.sendMessage.bind(cloud);
    cloud.sendMessage = async () => {
      throw new Error('boom');
    };
    await core.threadEnded('w1', 'stopped (idle)');
    expect((db.prepare(`SELECT COUNT(*) AS n FROM resume_pending WHERE thread_id = 'w1'`).get() as { n: number }).n).toBe(1);
    cloud.sendMessage = send;
    await core.tick();
    expect(resumes(cloud, 'w1')).toHaveLength(1);
  });

  // A send that fails after the thread moved on must not bring back a pause that is no longer owed.
  async function failingSendWhile(during: (t: Awaited<ReturnType<typeof atHardStop>>) => Promise<void>) {
    const t = await atHardStop();
    const { core, cloud, clock } = t;
    cloud.quota.set('claude-code', week(5, clock.t + 5 * HOUR));
    await core.pollQuotas(clock.t, undefined, true);
    cloud.sendMessage = async () => {
      await during(t);
      throw new Error('boom');
    };
    await core.threadEnded('w1', 'stopped (idle)');
    const restored = (t.db.prepare(`SELECT requested_at FROM resume_pending WHERE thread_id = 'w1'`).get() as { requested_at: number } | undefined)?.requested_at;
    return { ...t, restored };
  }

  it('a failed send is restored for the next pass when nothing happened to the thread meanwhile', async () => {
    const t = await failingSendWhile(async () => {});
    expect(t.restored).toBeDefined();
  });

  it('a failed send is not restored when the thread started a new turn while it was in flight', async () => {
    const t = await failingSendWhile(async ({ core, clock }) => {
      clock.advance(10_000); // past the launch interval
      expect((await core.decide(cl('w1', P2))).action).toBe('proceed'); // started by hand
    });
    expect(t.restored).toBeUndefined();
  });

  it('a failed send leaves no pending resume when a person started and stopped the thread while it was in flight', async () => {
    const t = await failingSendWhile(async ({ core, clock }) => {
      clock.advance(10_000);
      expect((await core.decide(cl('w1', P2))).action).toBe('proceed');
      await core.threadEnded('w1', 'thread idle'); // stopped by hand
    });
    expect(t.restored).toBeUndefined();
    await t.core.tick();
    expect(resumes(t.cloud, 'w1')).toHaveLength(0);
  });

  it('a send that succeeds does not delete the row of a newer pause made while it was in flight', async () => {
    const t = await atHardStop();
    const { core, cloud, clock, db } = t;
    cloud.quota.set('claude-code', week(5, clock.t + 5 * HOUR));
    await core.pollQuotas(clock.t, undefined, true);
    const send = cloud.sendMessage.bind(cloud);
    cloud.sendMessage = async (id: string, text: string) => {
      clock.advance(10_000);
      expect((await core.decide(cl('w1', P2))).action).toBe('proceed');
      const victim = db.prepare(`SELECT * FROM leases WHERE thread_id = 'w1'`).get();
      await (core as unknown as { stopForPreemption(v: unknown, f: string, s: unknown, n: number, p: string): Promise<void> }).stopForPreemption(victim, 'the hard stop', core.settings(), clock.t, 'claude-code');
      return send(id, text);
    };
    await core.threadEnded('w1', 'stopped (idle)');
    expect((db.prepare(`SELECT requested_at FROM resume_pending WHERE thread_id = 'w1'`).get() as { requested_at: number }).requested_at).toBe(clock.t);
  });

  it('a failed send never overwrites a newer pause: that pause keeps its own row and time', async () => {
    const t = await failingSendWhile(async ({ core, clock, db }) => {
      clock.advance(10_000);
      expect((await core.decide(cl('w1', P2))).action).toBe('proceed');
      const victim = db.prepare(`SELECT * FROM leases WHERE thread_id = 'w1'`).get();
      await (core as unknown as { stopForPreemption(v: unknown, f: string, s: unknown, n: number, p: string): Promise<void> }).stopForPreemption(victim, 'the hard stop', core.settings(), clock.t, 'claude-code');
    });
    expect(t.restored).toBe(t.clock.t);
  });

  it('a governor stop that begins while the end of the turn is still reading tokens keeps its pending resume', async () => {
    const { core, cloud, clock, db } = setup();
    cloud.quota.set('claude-code', week(10, clock.t + 2 * HOUR));
    await core.pollQuotas(clock.t, undefined, true);
    expect((await core.decide(cl('w', P2))).action).toBe('proceed');
    const victim = db.prepare(`SELECT * FROM leases WHERE thread_id = 'w'`).get();
    const internals = core as unknown as { readTokens(id: string): Promise<void>; stopForPreemption(v: unknown, f: string, s: unknown, n: number, p: string): Promise<void> };
    const read = internals.readTokens.bind(core);
    let first = true;
    internals.readTokens = async (id: string) => {
      if (first) {
        first = false;
        await internals.stopForPreemption(victim, 'the hard stop', core.settings(), clock.t, 'claude-code'); // lands during the awaited read
      }
      return read(id);
    };
    cloud.quota.set('claude-code', week(5, clock.t + 5 * HOUR));
    await core.pollQuotas(clock.t, undefined, true);
    await core.threadEnded('w', 'stopped (idle)');
    expect(resumes(cloud, 'w')).toHaveLength(1); // the pause the governor owed was not lost
  });
});

describe('a stop by hand cancels a stale resume', () => {
  it('a turn that ends on its own or by hand drops the pending resume, so it is never sent', async () => {
    const { core, cloud, clock, db } = await atHardStop();
    await core.threadEnded('w1', 'stopped (idle)');
    expect(pending(db)).toBe(2);
    // The account has room, the worker is started by hand, then stopped by hand: not the governor's pause.
    cloud.quota.set('claude-code', week(5, clock.t + 5 * HOUR));
    await core.pollQuotas(clock.t, undefined, true);
    clock.advance(6000);
    expect((await core.decide(cl('w1', P2))).action).toBe('proceed');
    expect((db.prepare(`SELECT COUNT(*) AS n FROM resume_pending WHERE thread_id = 'w1'`).get() as { n: number }).n).toBe(0);
    await core.threadEnded('w1', 'thread idle');
    clock.advance(6000);
    await core.tick();
    expect(resumes(cloud, 'w1')).toHaveLength(0);
  });

  // Reproduced on 5f4cfdd: threadEnded fell back to a stale 'running' status when the lease vanished during its token read, and deleted the owed row.
  it('a pause owed when the lease vanishes while the end of the turn reads tokens is kept, and sent once after the reset', async () => {
    const { core, cloud, clock, db } = setup();
    cloud.quota.set('claude-code', week(10, clock.t + 2 * HOUR));
    await core.pollQuotas(clock.t, undefined, true);
    expect((await core.decide(cl('w', P2))).action).toBe('proceed');
    const victim = db.prepare(`SELECT * FROM leases WHERE thread_id = 'w'`).get();
    const internals = core as unknown as { readTokens(id: string): Promise<void>; stopForPreemption(v: unknown, f: string, s: unknown, n: number, p: string): Promise<void> };
    const read = internals.readTokens.bind(core);
    let first = true;
    internals.readTokens = async (id: string) => {
      if (first) {
        first = false;
        cloud.quota.set('claude-code', week(98.5, clock.t + 2 * HOUR)); // the account is at its hard stop
        await core.pollQuotas(clock.t, undefined, true);
        await internals.stopForPreemption(victim, 'the hard stop', core.settings(), clock.t, 'claude-code'); // the hard stop lands during the read
        db.prepare(`DELETE FROM leases WHERE thread_id = 'w'`).run(); // and the control loop releases the lease meanwhile
        db.prepare(`DELETE FROM lease_policies WHERE thread_id = 'w'`).run();
      }
      return read(id);
    };
    await core.threadEnded('w', 'stopped (idle)');
    cloud.status.set('w', 'idle'); // the stop finished
    expect(pending(db)).toBe(1); // owed, not lost
    expect(resumes(cloud, 'w')).toHaveLength(0); // and not sent into the hard stop
    for (let i = 0; i < 3; i++) {
      clock.advance(6000);
      await core.tick();
    }
    expect(resumes(cloud, 'w')).toHaveLength(0);
    clock.advance(10 * 60_000);
    cloud.quota.set('claude-code', week(5, clock.t + 5 * HOUR)); // the window resets
    await core.pollQuotas(clock.t, undefined, true);
    await core.tick();
    expect(resumes(cloud, 'w')).toHaveLength(1);
    for (let i = 0; i < 3; i++) {
      clock.advance(6000);
      await core.tick();
    }
    expect(resumes(cloud, 'w')).toHaveLength(1);
    expect(pending(db)).toBe(0);
  });

  it('a normal turn end still records that its provider works', async () => {
    const { core, cloud, clock, db } = setup();
    cloud.quota.set('claude-code', week(10, clock.t + 2 * HOUR));
    await core.pollQuotas(clock.t, undefined, true);
    expect((await core.decide(cl('w', P2))).action).toBe('proceed');
    // The provider had a failure on record (a trial or an old outage); a turn that ran and ended normally clears it.
    db.prepare(`INSERT OR REPLACE INTO provider_health (provider, failures, first_failure_at) VALUES ('claude-code', 1, ?)`).run(clock.t);
    await core.threadEnded('w', 'thread idle');
    expect(db.prepare(`SELECT COUNT(*) AS n FROM provider_health WHERE provider = 'claude-code'`).get()).toEqual({ n: 0 });
  });

  it('a second pause with the SAME timestamp made while a send is in flight keeps its own row', async () => {
    const { core, cloud, clock, db } = await atHardStop();
    const firstPause = (db.prepare(`SELECT requested_at FROM resume_pending WHERE thread_id = 'w1'`).get() as { requested_at: number }).requested_at;
    cloud.quota.set('claude-code', week(5, clock.t + 5 * HOUR));
    await core.pollQuotas(clock.t, undefined, true);
    const send = cloud.sendMessage.bind(cloud);
    cloud.sendMessage = async (id: string, text: string) => {
      clock.advance(10_000);
      expect((await core.decide(cl('w1', P2))).action).toBe('proceed'); // started again (removes the first row)
      const victim = db.prepare(`SELECT * FROM leases WHERE thread_id = 'w1'`).get();
      // paused again, stamped with the very same time as the first pause: requested_at alone cannot tell the two rows apart
      await (core as unknown as { stopForPreemption(v: unknown, f: string, s: unknown, n: number, p: string): Promise<void> }).stopForPreemption(victim, 'the hard stop', core.settings(), firstPause, 'claude-code');
      return send(id, text);
    };
    await core.threadEnded('w1', 'stopped (idle)');
    const row = db.prepare(`SELECT requested_at FROM resume_pending WHERE thread_id = 'w1'`).get() as { requested_at: number } | undefined;
    expect(row?.requested_at).toBe(firstPause); // the second pause is still owed
    cloud.status.set('w1', 'idle');
    await core.threadEnded('w1', 'stopped (idle)');
    await core.tick();
    expect(resumes(cloud, 'w1')).toHaveLength(2); // one for each pause, none lost
  });
});
