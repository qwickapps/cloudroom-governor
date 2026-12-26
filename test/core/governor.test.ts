import { describe, expect, it } from 'vitest';
import { snapshot } from '../../src/core/stats.js';
import { updateSettings } from '../../src/core/settings.js';
import { upsertPolicy, coercePolicyInput } from '../../src/core/policies.js';
import { input, setup } from '../helpers.js';

const P2 = { parentThreadId: 'parent' };
const P0 = { originPluginId: 'director' };

describe('GovernorCore.decide', () => {
  it('lets threads no policy governs through untouched', async () => {
    const { core, db } = setup();
    const d = await core.decide(input('t1', { providerId: 'pi', model: 'gpt-5' }));
    expect(d).toEqual({ action: 'proceed' });
    expect(db.prepare('SELECT COUNT(*) AS n FROM leases').get()).toEqual({ n: 0 });
  });

  it('always lets a message join a running turn', async () => {
    const { core } = setup();
    expect(await core.decide(input('t1', { attempt: 'join-turn' }))).toEqual({ action: 'proceed' });
  });

  it('takes a slot on start and keeps it for the next turn while running', async () => {
    const { core, clock } = setup();
    expect(await core.decide(input('t1'))).toEqual({ action: 'proceed' });
    expect(core.lease('t1')?.status).toBe('running');
    clock.advance(10);
    expect(await core.decide(input('t1'))).toEqual({ action: 'proceed' });
  });

  it('paces launches and tells Cloudroom when to ask again', async () => {
    const { core, clock } = setup();
    await core.decide(input('t1'));
    const d = await core.decide(input('t2'));
    expect(d.action).toBe('wait');
    if (d.action === 'wait') {
      expect(d.reason).toMatch(/^Optimus: Local Qwen: pacing launches/);
      expect(d.sendAt).toBe(clock.t + 2000);
    }
    clock.advance(2000);
    expect(await core.decide(input('t2'))).toEqual({ action: 'proceed' });
  });

  it('starts held threads in tier order, then oldest first', async () => {
    const { core, clock } = setup();
    for (const id of ['a', 'b', 'c']) {
      await core.decide(input(id, P2));
      clock.advance(2000);
    }
    // Shared slots (3) are full. A P2 and then a P1 wait.
    await core.decide(input('w-p2', P2));
    clock.advance(10);
    await core.decide(input('w-p1'));
    await core.threadEnded('a', 'thread idle');
    clock.advance(2000);
    // The P2 asks first, but the P1 should get the slot.
    const p2 = await core.decide(input('w-p2', P2));
    expect(p2.action).toBe('wait');
    if (p2.action === 'wait') expect(p2.reason).toContain('waiting behind P1');
    expect(await core.decide(input('w-p1'))).toEqual({ action: 'proceed' });
  });

  it('a message typed in the composer counts as at least P1', async () => {
    const { core, db } = setup();
    await core.decide(input('loop', { originPluginId: 'automations', fromComposer: true }));
    expect((db.prepare('SELECT priority FROM leases WHERE thread_id = ?').get('loop') as { priority: number }).priority).toBe(1);
  });

  it('rate limits hold the policy until the provider resets, P0 included', async () => {
    const { core, clock } = setup();
    await core.decide(input('t1'));
    core.rateLimited('t1', [{ status: 'blocked', resetsAtMs: clock.t + 90_000 }]);
    await core.threadEnded('t1', 'thread failed');
    clock.advance(5000);
    const d = await core.decide(input('boss', P0));
    expect(d.action).toBe('wait');
    if (d.action === 'wait') {
      expect(d.reason).toContain('rate limited');
      expect(d.sendAt).toBe(clock.t + 85_000);
    }
    clock.advance(85_000);
    expect(await core.decide(input('boss', P0))).toEqual({ action: 'proceed' });
  });

  it('holds non-P0 work once the shared budget is used and lets P0 use the reserve', async () => {
    const { core, db, clock } = setup();
    upsertPolicy(db, coercePolicyInput({ id: 'local-qwen', min_launch_interval_ms: '0' }), clock.t);
    core.recordUsage('local-qwen', 'x', 'worker', 1_450_000); // 72.5%: past the P2 pause (70%)
    const d = await core.decide(input('w', P2));
    expect(d.action).toBe('wait');
    if (d.action === 'wait') expect(d.reason).toContain('P2 and P3 held');
    expect(await core.decide(input('chat'))).toEqual({ action: 'proceed' });
    core.recordUsage('local-qwen', 'x', 'worker', 150_000); // 80%: into the 25% kept for P0
    const e = await core.decide(input('chat-2'));
    expect(e.action).toBe('wait');
    if (e.action === 'wait') expect(e.reason).toContain('the rest is kept for P0');
    expect(await core.decide(input('boss', P0))).toEqual({ action: 'proceed' });
  });
});

describe('spec 7.6: 4x P2 + 2x P0 on local Qwen (max 4, 1 kept for P0)', () => {
  it('runs 3 P2, starts the first P0 in the reserve, preempts the newest P2 for the second P0, and resumes it later', async () => {
    const { core, clock, cloud } = setup();
    const p2 = ['p2-1', 'p2-2', 'p2-3', 'p2-4'];
    const results: Record<string, string> = {};
    for (const id of p2) {
      results[id] = (await core.decide(input(id, P2))).action;
      clock.advance(2000);
    }
    expect(results).toEqual({ 'p2-1': 'proceed', 'p2-2': 'proceed', 'p2-3': 'proceed', 'p2-4': 'wait' });

    // First P0 takes the reserved slot straight away.
    expect(await core.decide(input('p0-1', P0))).toEqual({ action: 'proceed' });
    let s = snapshot(core).policies.find((p) => p.policy.id === 'local-qwen')!;
    expect(s.active).toBe(4);
    expect(s.activeByPriority).toEqual([1, 0, 3, 0]);

    // Second P0: no slot left, so the newest P2 is stopped.
    const d = await core.decide(input('p0-2', P0));
    expect(d.action).toBe('wait');
    if (d.action === 'wait') expect(d.reason).toContain('stopping a P2 thread');
    expect(cloud.stopped).toEqual(['p2-3']);
    expect(core.lease('p2-3')?.status).toBe('preempting');
    // Asking again while the stop is in flight does not stop another thread.
    await core.decide(input('p0-2', P0));
    expect(cloud.stopped).toEqual(['p2-3']);
    // The waiting P2 never takes the freed slot ahead of the P0.
    expect((await core.decide(input('p2-4', P2))).action).toBe('wait');

    // p2-3 stops: its slot goes to the P0, and it is asked to carry on.
    clock.advance(1000);
    await core.threadEnded('p2-3', 'thread idle');
    expect(cloud.sent).toEqual([{ threadId: 'p2-3', text: expect.stringMatching(new RegExp(`^${core.settings().resume_message.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\n\\n\\(Paused at .+Z\\.\\)$`)) }]);
    expect(cloud.rechecks).toBeGreaterThan(0);
    expect(await core.decide(input('p0-2', P0))).toEqual({ action: 'proceed' });

    // Never more than 4 running, and the resumed P2 waits its turn.
    s = snapshot(core).policies.find((p) => p.policy.id === 'local-qwen')!;
    expect(s.active).toBe(4);
    expect(s.activeByPriority).toEqual([2, 0, 2, 0]);
    expect((await core.decide(input('p2-3', P2))).action).toBe('wait');

    // As P0 work finishes, the held P2s get their slots back, oldest first.
    await core.threadEnded('p0-1', 'thread idle');
    clock.advance(2000);
    expect((await core.decide(input('p2-3', P2))).action).toBe('wait'); // p2-4 has waited longer
    expect(await core.decide(input('p2-4', P2))).toEqual({ action: 'proceed' });
    // With the P0s done, three P2s fill the shared slots; the fourth slot stays kept for P0.
    await core.threadEnded('p0-2', 'thread idle');
    clock.advance(2000);
    const kept = await core.decide(input('p2-3', P2));
    expect(kept.action).toBe('wait');
    if (kept.action === 'wait') expect(kept.reason).toContain('3 of 3 shared slots in use; 1 kept for P0');
    await core.threadEnded('p2-1', 'thread idle');
    expect(await core.decide(input('p2-3', P2))).toEqual({ action: 'proceed' });

    const kinds = snapshot(core).recentEvents.map((e) => e.kind);
    expect(kinds).toContain('preempted');
    expect(kinds).toContain('resumed');
  });

  it('with preemption off, the second P0 waits for a slot instead', async () => {
    const { core, clock, cloud, db } = setup();
    updateSettings(db, { preemption_enabled: false });
    for (const id of ['a', 'b', 'c']) {
      await core.decide(input(id, P2));
      clock.advance(2000);
    }
    await core.decide(input('p0-1', P0));
    const d = await core.decide(input('p0-2', P0));
    expect(d.action).toBe('wait');
    expect(cloud.stopped).toEqual([]);
  });

  it('never preempts P1 (interactive) threads', async () => {
    const { core, clock, cloud } = setup();
    for (const id of ['a', 'b', 'c']) {
      await core.decide(input(id));
      clock.advance(2000);
    }
    await core.decide(input('p0-1', P0));
    expect((await core.decide(input('p0-2', P0))).action).toBe('wait');
    expect(cloud.stopped).toEqual([]);
  });
});

describe('GovernorCore.tick', () => {
  it('frees the slot of a thread that went idle without an event, after the grace period', async () => {
    const { core, clock, cloud } = setup();
    await core.decide(input('t1'));
    cloud.status.set('t1', 'idle');
    await core.tick();
    expect(core.lease('t1')).toBeDefined(); // too new to trust idle
    clock.advance(30_000);
    const r = await core.tick();
    expect(r.released).toBe(1);
    expect(core.lease('t1')).toBeUndefined();
  });

  it('frees the slot of a thread that no longer exists', async () => {
    const { core, clock, cloud } = setup();
    await core.decide(input('t1'));
    cloud.status.set('t1', null);
    await core.tick();
    expect(core.lease('t1')).toBeDefined();
    clock.advance(30_000);
    await core.tick();
    expect(core.lease('t1')).toBeUndefined();
  });

  it('records token use as it grows', async () => {
    const { core, cloud } = setup();
    cloud.tokens.set('t1', 0);
    await core.decide(input('t1'));
    cloud.tokens.set('t1', 1000);
    expect((await core.tick()).tokens).toBe(1000);
    cloud.tokens.set('t1', 1500);
    expect((await core.tick()).tokens).toBe(500);
    const s = snapshot(core).policies.find((p) => p.policy.id === 'local-qwen')!;
    expect(s.windowTokens).toBe(1500);
  });

  it('keeps a preempted thread counted until it really stops, asks again, then resumes it', async () => {
    const { core, clock, cloud } = setup();
    cloud.failStop = true;
    for (const id of ['a', 'b', 'c']) {
      await core.decide(input(id, P2));
      clock.advance(2000);
    }
    await core.decide(input('p0-1', P0));
    await core.decide(input('p0-2', P0));
    expect(core.lease('c')?.status).toBe('preempting');
    clock.advance(31_000);
    await core.tick(); // still active: slot stays counted, stop is asked again, no resume yet
    expect(core.lease('c')?.status).toBe('preempting');
    expect(cloud.stopped).toEqual(['c', 'c']);
    expect(cloud.sent).toEqual([]);
    expect((await core.decide(input('p0-2', P0))).action).toBe('wait');
    cloud.status.set('c', 'idle');
    await core.tick();
    expect(core.lease('c')).toBeUndefined();
    expect(cloud.sent.map((m) => m.threadId)).toEqual(['c']);
    expect(await core.decide(input('p0-2', P0))).toEqual({ action: 'proceed' });
  });

  it('forgets held messages Cloudroom stopped asking about', async () => {
    const { core, clock } = setup();
    await core.decide(input('t1'));
    await core.decide(input('t2'));
    clock.advance(600_001);
    expect((await core.tick()).waiting).toBe(0);
  });
});

describe('lifecycle', () => {
  it('forgets an archived thread completely', async () => {
    const { core, db } = setup();
    await core.decide(input('t1'));
    await core.threadEnded('t1', 'thread archived', { gone: true });
    expect(core.lease('t1')).toBeUndefined();
    expect(db.prepare('SELECT COUNT(*) AS n FROM thread_class').get()).toEqual({ n: 0 });
  });

  it('lets the tier of a thread be changed by hand', async () => {
    const { core, db } = setup();
    core.setThreadPriority('t1', 0);
    await core.decide(input('t1'));
    expect(db.prepare('SELECT priority, role FROM leases').get()).toEqual({ priority: 0, role: 'emergency' });
  });

  it('drops a cancelled held message', async () => {
    const { core } = setup();
    await core.decide(input('t1'));
    await core.decide(input('t2'));
    core.messageCancelled('t2');
    expect(snapshot(core).waiting).toEqual([]);
  });
});
