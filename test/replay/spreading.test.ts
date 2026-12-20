// #21 in the replay: three days of the fleet with Claude's fallback (Codex) busy with loops, a
// local Qwen lane and Antigravity spare. With spread_lanes the held agent work spreads across
// the local lane and Antigravity instead of queuing; without it, it waits. A thread someone put
// on local Qwen by hand runs there but is never counted as a move the governor made.
import { beforeAll, describe, expect, it } from 'vitest';
import { fleetWeek, replay, type Result, type Scenario } from './sim.js';

function scenario(): Scenario {
  const s = fleetWeek({ local: true });
  s.days = 3;
  s.providers.push({ id: 'acp-antigravity', defaultModel: 'gemini-3-pro', windows: [{ label: '7d', lengthMs: 7 * 86_400_000, perStep: 0.03 }] });
  s.threads.push({ id: 'hand-local', kind: 'agent', provider: 'acp-hermes-lead', model: 'qwen4-think', turnSteps: 4, idleSteps: 0, pinned: true });
  return s;
}
const policies = [{ id: 'antigravity', provider: 'acp-antigravity', model_pattern: '*', quota_provider: 'acp-antigravity', max_concurrent: 4 }];
const r = {} as { off: Result; on: Result };

beforeAll(async () => {
  r.off = await replay(scenario(), 'full', { policies });
  r.on = await replay(scenario(), 'full', { policies, settings: { spread_lanes: 'acp-hermes-lead:qwen4-think, acp-antigravity:gemini-3-pro' } });
  const line = (n: string, x: Result) => `${n.padEnd(10)} done ${x.completedSteps}  by provider ${JSON.stringify(x.completedByProvider)}  routed ${JSON.stringify(x.routed)}`;
  console.log(['', line('no spread', r.off), line('spread', r.on)].join('\n'));
}, 120_000);

describe('lane spreading in the replay (#21)', () => {
  it('spreads held work across the local lane and Antigravity, not only the fallback', () => {
    expect(r.off.routed['acp-hermes-lead'] ?? 0).toBe(0);
    expect(r.off.routed['acp-antigravity'] ?? 0).toBe(0);
    expect(r.on.routed['acp-hermes-lead']).toBeGreaterThan(0);
    expect(r.on.routed['acp-antigravity']).toBeGreaterThan(0);
    expect(r.on.completedByTier.P2!).toBeGreaterThan(r.off.completedByTier.P2!);
  });

  it('prefers the local lane: more moves go there than to Antigravity', () => {
    expect(r.on.routed['acp-hermes-lead']!).toBeGreaterThan(r.on.routed['acp-antigravity']!);
  });

  it('never moves the hand-picked local thread, nor counts its work as routing', () => {
    expect(r.on.routedThreads).not.toContain('hand-local');
    expect(r.on.completedByProvider['acp-hermes-lead']).toBeGreaterThan(0);
  });

  it('still never lets an account run out', () => {
    for (const x of [r.off, r.on]) expect(Object.keys(x.exhaustedSteps)).toEqual([]);
  });
});
