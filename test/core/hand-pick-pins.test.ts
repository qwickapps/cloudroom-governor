// Review blocker on #21/#23: a model chosen by hand (Choose model, or any threadMove change) is an
// explicit choice, so it pins the thread: its preset doesn't move it back at the next dispatch, and
// without a preset it doesn't go "home" after the return checks. Undo puts back what was before.
import { describe, expect, it } from 'vitest';
import { applyNew, undo } from '../../src/core/changes.js';
import { explainThread } from '../../src/core/insight.js';
import { upsertPolicy } from '../../src/core/policies.js';
import { upsertPreset } from '../../src/core/presets.js';
import { updateSettings } from '../../src/core/settings.js';
import { input, setup } from '../helpers.js';

const HOUR = 3_600_000;
const cl = (id: string, o = {}) => input(id, { providerId: 'claude-code', model: 'claude-sonnet-5-5', initiator: 'agent', parentThreadId: 'lead', ...o });
const cx = (id: string, o = {}) => input(id, { providerId: 'codex', model: 'gpt-6-astra', initiator: 'agent', parentThreadId: 'lead', ...o });
const byHand = (threadId: string, provider: string, model: string) =>
  ({ title: 'by hand', ops: [{ kind: 'threadMove' as const, threadId, provider, model }], note: null, who: 'you' as const, source: 'page' as const });

function fleet() {
  const ctx = setup();
  for (const id of ['claude-code', 'codex']) upsertPolicy(ctx.db, { id, min_launch_interval_ms: 0 }, ctx.clock.t);
  updateSettings(ctx.db, { return_ticks: 1, min_dwell_ms: 0 });
  const state = (id: string) => ({
    pinned: (ctx.db.prepare(`SELECT pinned FROM thread_class WHERE thread_id = ?`).get(id) as { pinned: number }).pinned,
    home: ctx.db.prepare(`SELECT home_provider, current_provider FROM thread_lanes WHERE thread_id = ?`).get(id) ?? null,
  });
  /** Hours of control loop, in which a moved thread's home gets its return checks. */
  const wait = async () => {
    for (let i = 0; i < 12; i++) {
      ctx.clock.advance(HOUR / 4);
      await ctx.core.tick();
    }
  };
  return { ...ctx, state, wait };
}

describe('a model chosen by hand stays', () => {
  it('is not moved back by the preset of the thread', async () => {
    const { core, cloud, db, clock, state, wait } = fleet();
    upsertPreset(db, { id: 'two', lanes: 'codex:gpt-6-astra, claude-code:claude-sonnet-5-5' }, clock.t);
    core.setThreadPreset('t', 'two');
    expect((await core.decide(cx('t'))).action).toBe('proceed');
    await core.threadEnded('t', 'thread idle');
    await applyNew(core, byHand('t', 'claude-code', 'claude-sonnet-5-5'));
    expect(cloud.moved).toHaveLength(1);
    await wait();
    expect((await core.decide(cl('t'))).action).toBe('proceed');
    expect(cloud.moved).toHaveLength(1);
    expect(state('t')).toEqual({ pinned: 1, home: null });
    expect((await explainThread(core, 't')).pinned).toBe(true);
    // Giving it a preset afterwards hands the choice back to Optimus.
    await core.threadEnded('t', 'thread idle');
    core.setThreadPreset('t', 'two');
    await core.decide(cl('t'));
    expect(cloud.moved.at(-1)).toMatchObject({ providerId: 'codex' });
  });

  it('does not go back home after the return checks, without a preset', async () => {
    const { core, cloud, state, wait } = fleet();
    expect((await core.decide(cl('t'))).action).toBe('proceed');
    await core.threadEnded('t', 'thread idle');
    await applyNew(core, byHand('t', 'codex', 'gpt-6-astra'));
    await wait();
    expect((await core.decide(cx('t'))).action).toBe('proceed');
    expect(cloud.moved).toEqual([{ threadId: 't', providerId: 'codex', model: 'gpt-6-astra' }]);
    expect(state('t')).toEqual({ pinned: 1, home: null });
  });

  it('pins a thread whose current model is the one chosen, without a move', async () => {
    const { core, cloud, state } = fleet();
    await core.decide(cl('t'));
    await applyNew(core, byHand('t', 'claude-code', 'claude-sonnet-5-5'));
    expect(cloud.moved).toEqual([]);
    expect(state('t').pinned).toBe(1);
  });

  it('is undone to what it was: not pinned, with the same home', async () => {
    const { core, db, clock, state } = fleet();
    await core.decide(cl('t'));
    await core.threadEnded('t', 'thread idle');
    // Optimus had it on Codex, away from its home on Claude.
    db.prepare(`UPDATE thread_class SET provider = 'codex', model = 'gpt-6-astra' WHERE thread_id = 't'`).run();
    db.prepare(
      `INSERT INTO thread_lanes (thread_id, home_provider, home_model, current_provider, current_model, since, return_ok_ticks, last_tick_at)
       VALUES ('t', 'claude-code', 'claude-sonnet-5-5', 'codex', 'gpt-6-astra', ?, 0, 0)`,
    ).run(clock.t);
    const before = state('t');
    const change = await applyNew(core, byHand('t', 'opencode', 'qwen3-coder-30b'));
    expect(state('t')).toEqual({ pinned: 1, home: null });
    await undo(core, change.id);
    expect(state('t')).toEqual(before);
    expect(core.threadLane('t')).toEqual({ provider: 'codex', model: 'gpt-6-astra' });
  });
});
