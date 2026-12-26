// Dec 25, 12:18 to 14:19 UTC: after a preset changed, queued messages still carried a model the preset no longer lists. Optimus moved each thread to the
// preset's model, the queued message kept its old one (the hook cannot rewrite it), so it moved the thread again every few seconds and never started it.
// Meanwhile the held message was counted as "earlier work", so everything behind it on the lane waited for over an hour. Sanitized: generic ids.
import { describe, expect, it } from 'vitest';
import { upsertPolicy } from '../../src/core/policies.js';
import { upsertPreset } from '../../src/core/presets.js';
import { input, setup } from '../helpers.js';

const count = (w: ReturnType<typeof setup>, kind: string, thread: string) =>
  (w.db.prepare(`SELECT COUNT(*) AS n FROM governor_events WHERE kind = ? AND thread_id = ?`).get(kind, thread) as { n: number }).n;

async function fleet() {
  const w = setup();
  w.cloud.ready = ['claude-code'];
  w.cloud.catalog.set('claude-code', [{ model: 'claude-sonnet-5-6' }, { model: 'claude-sonnet-5-5' }]);
  await w.core.syncProviders();
  upsertPolicy(w.db, { id: 'claude-code', min_launch_interval_ms: 0, max_concurrent: 6 }, w.clock.t);
  upsertPreset(w.db, { id: 'leader', lanes: 'claude-code:claude-sonnet-5-6' }, w.clock.t);
  return w;
}
const msg = (id: string, model: string) => input(id, { providerId: 'claude-code', model, initiator: 'agent', parentThreadId: 'boss' });

/** The same queued message asked again and again, as Cloudroom does; its model never changes. */
async function askForAWhile(w: Awaited<ReturnType<typeof fleet>>, id: string, times = 40) {
  const out = [];
  for (let i = 0; i < times; i++) {
    out.push(await w.core.decide(msg(id, 'claude-sonnet-5-5')));
    w.clock.advance(5_000);
  }
  return out;
}

describe('a queued message whose model its preset no longer lists', () => {
  it('moves the thread once, never starts that message, and says what to do instead of moving again and again', async () => {
    const w = await fleet();
    w.core.setThreadPreset('lead', 'leader');
    const out = await askForAWhile(w, 'lead');
    expect(w.cloud.tried).toBe(1);
    expect(count(w, 'rerouted', 'lead')).toBe(1);
    expect(out.every((d) => d.action === 'wait')).toBe(true);
    const last = out.at(-1)!;
    if (last.action === 'wait') {
      expect(last.reason).toMatch(/remove it and send it again/);
      expect(last.sendAt! - w.clock.t).toBeGreaterThan(60_000 - 5_000); // asked rarely, not every few seconds
    }
  });

  it('holds up nobody: once asked again, later work on the same lane starts while it is held', async () => {
    const w = await fleet();
    upsertPolicy(w.db, { id: 'claude-code', max_concurrent: 2 }, w.clock.t); // one shared slot and one for P0: a queue matters
    w.core.setThreadPreset('lead', 'leader');
    await w.core.decide(msg('lead', 'claude-sonnet-5-5'));
    w.clock.advance(1_000);
    await w.core.decide(msg('lead', 'claude-sonnet-5-5')); // Cloudroom asks again at the time it was given: the message still cannot start
    const first = await w.core.decide(msg('later', 'claude-sonnet-5-6'));
    expect(first.action).toBe('proceed');
  });

  it('a moved thread Cloudroom never asks about again stops holding the lane after a few minutes', async () => {
    const w = await fleet();
    upsertPolicy(w.db, { id: 'claude-code', max_concurrent: 2 }, w.clock.t);
    w.core.setThreadPreset('lead', 'leader');
    await w.core.decide(msg('lead', 'claude-sonnet-5-5'));
    w.clock.advance(1_000);
    expect((await w.core.decide(msg('later', 'claude-sonnet-5-6'))).action).toBe('wait');
    w.clock.advance(6 * 60_000);
    expect((await w.core.decide(msg('later', 'claude-sonnet-5-6'))).action).toBe('proceed');
  });

  it('a message sent again with the listed model starts', async () => {
    const w = await fleet();
    w.core.setThreadPreset('lead', 'leader');
    await askForAWhile(w, 'lead', 3);
    const d = await w.core.decide(msg('lead', 'claude-sonnet-5-6'));
    expect(d.action).toBe('proceed');
  });

  it('a move for lack of room is different: the message asks for a listed model, so it waits for that and starts there, not stuck and not moved again', async () => {
    const w = await fleet();
    w.cloud.ready = ['claude-code', 'codex'];
    w.cloud.catalog.set('codex', [{ model: 'gpt-x' }]);
    await w.core.syncProviders();
    upsertPolicy(w.db, { id: 'codex', provider: 'codex', model_pattern: '*', min_launch_interval_ms: 0, max_concurrent: 6 }, w.clock.t);
    upsertPreset(w.db, { id: 'leader', lanes: 'claude-code:claude-sonnet-5-6, codex:gpt-x' }, w.clock.t);
    w.core.setThreadPreset('lead', 'leader');
    upsertPolicy(w.db, { id: 'claude-code', quota_provider: null, p2_pause_pct: 0, p3_pause_pct: 0 }, w.clock.t); // no budget for background work
    const held = await w.core.decide(msg('lead', 'claude-sonnet-5-6'));
    expect(held.action).toBe('wait');
    expect(w.cloud.moved.map((m) => m.providerId)).toEqual(['codex']);
    w.clock.advance(70_000);
    upsertPolicy(w.db, { id: 'claude-code', p2_pause_pct: 0.8, p3_pause_pct: 0.7 }, w.clock.t); // budget again
    const d = await w.core.decide(msg('lead', 'claude-sonnet-5-6'));
    expect(d.action).toBe('proceed');
    expect(w.cloud.tried).toBe(1);
  });

  it('is not moved back and forth when room shifts between two listed lanes: one move, then it says to send it again', async () => {
    const w = await fleet();
    w.cloud.ready = ['claude-code', 'codex'];
    w.cloud.catalog.set('codex', [{ model: 'gpt-x' }]);
    await w.core.syncProviders();
    upsertPolicy(w.db, { id: 'codex', provider: 'codex', model_pattern: '*', min_launch_interval_ms: 0, max_concurrent: 6 }, w.clock.t);
    upsertPreset(w.db, { id: 'leader', lanes: 'claude-code:claude-sonnet-5-6, codex:gpt-x' }, w.clock.t);
    w.core.setThreadPreset('lead', 'leader');
    const limit = (policy: string, ms: number) => w.db.prepare(`INSERT INTO model_state (policy_id, provider_hold_until, provider_hold_reason) VALUES (?, ?, 'rate limited') ON CONFLICT(policy_id) DO UPDATE SET provider_hold_until = excluded.provider_hold_until`).run(policy, w.clock.t + ms);
    await w.core.decide(msg('lead', 'claude-sonnet-5-5'));
    limit('claude-code', 60_000);
    w.clock.advance(6_000);
    const d = await w.core.decide(msg('lead', 'claude-sonnet-5-5'));
    limit('codex', 60_000); // neither lane has room now
    w.clock.advance(6_000);
    expect(await w.core.decide(msg('lead', 'claude-sonnet-5-5'))).toMatchObject({ action: 'wait', reason: expect.stringContaining('No lane has room now. Start a new thread when one opens') });
    limit('claude-code', 0);
    w.clock.advance(6_000);
    await w.core.decide(msg('lead', 'claude-sonnet-5-5'));
    expect(w.cloud.tried).toBe(1);
    expect(d.action === 'wait' && d.reason).toMatch(/new thread on codex/);
  });

  it('stays put for an hour of asking: still one move, never moved again while it is being asked', async () => {
    const w = await fleet();
    w.core.setThreadPreset('lead', 'leader');
    await askForAWhile(w, 'lead', 720);
    expect(w.cloud.tried).toBe(1);
  });

  it('names an open lane when a new preset thread on a full account cannot switch its first turn', async () => {
    const w = await fleet();
    w.cloud.ready = ['claude-code', 'codex'];
    w.cloud.catalog.set('codex', [{ model: 'gpt-x' }]);
    await w.core.syncProviders();
    upsertPolicy(w.db, { id: 'claude-code', max_concurrent: 1, reserved_slots: 0 }, w.clock.t);
    upsertPreset(w.db, { id: 'leader', lanes: 'claude-code:claude-sonnet-5-6, codex:gpt-x' }, w.clock.t);
    expect((await w.core.decide(msg('busy', 'claude-sonnet-5-6'))).action).toBe('proceed');
    w.core.setThreadPreset('lead', 'leader');
    w.cloud.failUpdate = true;
    w.cloud.failWith = "the thread hasn't started its first turn";
    for (const d of await askForAWhile(w, 'lead', 2)) {
      expect(d).toMatchObject({ action: 'wait', reason: expect.stringMatching(/new thread on codex \(gpt-x\).*first turn.*recheck/i) });
    }
    expect(w.cloud.tried).toBe(1);
  });

  it('when Cloudroom refuses the switch (first message still waiting), a dropped model never starts, and it holds nobody up', async () => {
    const w = await fleet();
    upsertPolicy(w.db, { id: 'claude-code', max_concurrent: 2 }, w.clock.t);
    w.core.setThreadPreset('lead', 'leader');
    w.cloud.failUpdate = true;
    w.cloud.failWith = 'HTTP 409: Wait until the agent finishes, then switch.';
    const out = await askForAWhile(w, 'lead', 30);
    expect(out.every((d) => d.action === 'wait')).toBe(true);
    const last = out.at(-1)!;
    if (last.action === 'wait') expect(last.reason).toMatch(/new thread on .*sonnet-5-6.*is not on its .* preset/);
    expect(count(w, 'held', 'lead')).toBe(2); // once per deadline, never a new log for every countdown tick
    expect(w.cloud.tried).toBe(2); // asked again after 1 and 5 minutes, not at every check
    const later = await w.core.decide(msg('later', 'claude-sonnet-5-6'));
    expect(later.action).toBe('proceed');
  });

  it('with no preset, a stale message is not bounced between fallback lanes as their room changes', async () => {
    const w = await fleet();
    w.cloud.ready = ['claude-code', 'codex', 'pi'];
    w.cloud.catalog.set('codex', [{ model: 'gpt-x' }]);
    w.cloud.catalog.set('pi', [{ model: 'q' }]);
    await w.core.syncProviders();
    for (const p of ['codex', 'pi']) upsertPolicy(w.db, { id: p, provider: p, model_pattern: '*', min_launch_interval_ms: 0, max_concurrent: 6 }, w.clock.t);
    upsertPolicy(w.db, { id: 'claude-code', quota_provider: null, fallbacks: 'codex,pi' }, w.clock.t);
    const limit = (policy: string, ms: number) => w.db.prepare(`INSERT INTO model_state (policy_id, provider_hold_until, provider_hold_reason) VALUES (?, ?, 'rate limited') ON CONFLICT(policy_id) DO UPDATE SET provider_hold_until = excluded.provider_hold_until`).run(policy, w.clock.t + ms);
    limit('claude-code', 3_600_000);
    for (let i = 0; i < 12; i++) {
      limit('codex', i % 2 ? 3_600_000 : 0);
      limit('pi', i % 2 ? 0 : 3_600_000);
      await w.core.decide(msg('solo', 'claude-sonnet-5-5'));
      w.clock.advance(6_000);
    }
    // Moved once; the next ask of the same message reads as a switch back by hand, so it stays on its own lane and waits there.
    expect(w.cloud.tried).toBe(1);
  });
});
