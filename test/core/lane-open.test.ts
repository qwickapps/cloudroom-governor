// #19: a free slot kept for Urgent is not room for Normal or Background work. laneCapacity (budget
// only, for routing) is unchanged; what the page and Ask say comes from laneOpen.
import { describe, expect, it } from 'vitest';
import { explain, laneOpen } from '../../src/core/insight.js';
import { listPolicies, upsertPolicy } from '../../src/core/policies.js';
import { upsertPreset } from '../../src/core/presets.js';
import { input, setup } from '../helpers.js';

const LOCAL = { provider: 'opencode', model: 'qwen3-coder-30b' };

async function fleet(busy: string[]) {
  const ctx = setup();
  const { core, db, cloud, clock } = ctx;
  cloud.ready = ['claude-code', 'codex', 'opencode'];
  await core.syncProviders();
  for (const p of listPolicies(db)) upsertPolicy(db, { id: p.id, min_launch_interval_ms: 0 }, clock.t);
  upsertPreset(db, { id: 'mix', lanes: 'codex:gpt-6-astra, opencode:qwen3-coder-30b' }, clock.t);
  // Background subagents on the local lane (4 slots, 1 kept for Urgent).
  for (const id of busy) {
    expect((await core.decide(input(id, { initiator: 'agent', parentThreadId: 'lead' }))).action).toBe('proceed');
    clock.advance(1000);
  }
  core.setThreadPreset('x', 'mix');
  await core.decide(input('x', { providerId: 'codex', model: 'gpt-6-astra', initiator: 'agent', parentThreadId: 'lead' }));
  return ctx;
}

describe('laneOpen (#19)', () => {
  it('does not offer a lane whose only free slot is kept for Urgent', async () => {
    const { core } = await fleet(['a', 'b', 'c']);
    expect(core.laneCapacity(LOCAL, 'x', 2).ok).toBe(true); // budget alone: unchanged, for routing
    expect(laneOpen(core, LOCAL, '', 1, null)).toEqual({ ok: false, why: 'no shared slot is open now; the free slot is kept for Urgent' });
    expect(explain(core, 'x').alternatives.find((a) => a.lane.provider === 'opencode')).toMatchObject({ ok: false, why: 'no shared slot is open now; the free slot is kept for Urgent' });
  });

  it('still offers a lane with a shared slot open', async () => {
    const { core } = await fleet(['a', 'b']);
    expect(laneOpen(core, LOCAL, '', 1, null)).toEqual({ ok: true, why: 'has room now' });
    expect(explain(core, 'x').alternatives.find((a) => a.lane.provider === 'opencode')).toMatchObject({ ok: true, why: 'has room now' });
  });

  it('lets Urgent work use the kept slot', async () => {
    const { core } = await fleet(['a', 'b', 'c']);
    expect(laneOpen(core, LOCAL, '', 0, null).ok).toBe(true);
  });
});
